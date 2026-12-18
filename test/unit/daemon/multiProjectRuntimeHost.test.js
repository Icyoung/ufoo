"use strict";

jest.mock("undici", () => ({
  ...jest.requireActual("undici"),
  fetch: (...args) => global.fetch(...args),
}));

const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");

const {
  startDaemon,
} = require("../../../src/runtime/daemon");
const { getUfooPaths } = require("../../../src/coordination/state/paths");
const { saveAgentsData } = require("../../../src/coordination/state/agentsStore");
const { resolveControllerRoot } = require("../../../src/storage/home");
const { closeDb } = require("../../../src/storage/db");

function initializeProject(name, directory) {
  const root = directory || fs.mkdtempSync(path.join(os.tmpdir(), `ufoo-host-${name}-`));
  const paths = getUfooPaths(root);
  fs.mkdirSync(paths.busQueuesDir, { recursive: true });
  fs.mkdirSync(paths.busEventsDir, { recursive: true });
  fs.mkdirSync(paths.busLogsDir, { recursive: true });
  fs.mkdirSync(paths.busOffsetsDir, { recursive: true });
  fs.mkdirSync(paths.agentDir, { recursive: true });
  fs.mkdirSync(paths.runDir, { recursive: true });
  saveAgentsData(paths.agentsFile, {
    created_at: new Date().toISOString(),
    agents: {},
  });
  return root;
}

async function waitForSocket(sockPath, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(sockPath)) {
      const connected = await new Promise((resolve) => {
        const socket = net.createConnection(sockPath);
        socket.once("connect", () => {
          socket.end();
          resolve(true);
        });
        socket.once("error", () => resolve(false));
      });
      if (connected) return;
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`socket did not become ready: ${sockPath}`);
}

describe("multi-project daemon runtime host", () => {
  test("global project handoffs use the main runtime and do not repeat a completed request", async () => {
    const prevUfooHome = process.env.UFOO_HOME;
    const testUfooHome = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-handoff-home-"));
    process.env.UFOO_HOME = testUfooHome;
    const root = initializeProject("handoff-target");
    const controllerRoot = resolveControllerRoot();
    initializeProject("handoff-controller", controllerRoot);
    const previousFetch = global.fetch;
    const previousMcpDisabled = process.env.UFOO_MCP_HTTP_DISABLED;
    const frames = [];
    const socket = { destroyed: false, write: (line) => frames.push(JSON.parse(line)) };
    let projectDaemon;
    let globalDaemon;
    try {
      // This handoff fixture does not use HTTP; leave the user's listener alone.
      process.env.UFOO_MCP_HTTP_DISABLED = "1";
      fs.writeFileSync(getUfooPaths(controllerRoot).configFile, JSON.stringify({
        ucodeProvider: "openai",
        ucodeApiKey: "isolated-handoff-key",
        ucodeModel: "test",
      }));
      global.fetch = jest.fn().mockImplementation(async () => new Response(JSON.stringify({
        choices: [{ message: { content: "Target main completed the task." } }],
      }), { headers: { "content-type": "application/json" } }));
      const options = { provider: "ucode", model: "test", resumeMode: "none", manageProcessState: false, listenProjectSocket: false };
      projectDaemon = startDaemon({ ...options, projectRoot: root });
      const requestProject = jest.fn(async (targetRoot, request) => {
        expect(targetRoot).toBe(root);
        const responses = [];
        await projectDaemon.handleRequest(request, {
          destroyed: false,
          write: (line) => responses.push(JSON.parse(line)),
        });
        const response = responses.find((frame) => frame.type === "response");
        return { ok: Boolean(response), payload: response?.data, opsResults: response?.opsResults };
      });
      globalDaemon = startDaemon({ ...options, projectRoot: controllerRoot, globalRuntimeRouter: { request: requestProject } });
      const request = {
        type: "prompt",
        request_id: "global-handoff-once",
        text: "Implement in the selected project.",
        request_meta: { force_project_root: root, force_project_name: "selected-project" },
      };
      await globalDaemon.handleRequest({ ...request }, socket);
      await globalDaemon.handleRequest({ ...request }, socket);

      expect(frames.filter((frame) => frame.type === "error")).toEqual([]);
      const replies = frames.filter((frame) => frame.type === "response");
      expect(replies).toHaveLength(2);
      expect(replies[0].data).toMatchObject({
        reply: "Target main completed the task.",
        routed_project: { project_root: root, project_name: "selected-project" },
        runtime: { status: "completed" },
      });
      expect(replies[1]).toEqual(replies[0]);
      expect(requestProject).toHaveBeenCalledTimes(1);
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(globalDaemon.runtime.resource("agentHost").snapshot().sessions).toEqual([]);
    } finally {
      for (const daemon of [globalDaemon, projectDaemon]) {
        if (daemon) {
          await daemon.runtime.resource("agentHost").close();
          daemon.cleanup("test-global-handoff");
        }
      }
      await new Promise((resolve) => setImmediate(resolve));
      global.fetch = previousFetch;
      if (previousMcpDisabled === undefined) delete process.env.UFOO_MCP_HTTP_DISABLED;
      else process.env.UFOO_MCP_HTTP_DISABLED = previousMcpDisabled;
      closeDb(path.join(testUfooHome, "state.db"));
      if (prevUfooHome === undefined) delete process.env.UFOO_HOME;
      else process.env.UFOO_HOME = prevUfooHome;
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(testUfooHome, { recursive: true, force: true });
    }
  });

  test("the default prompt and runtime IPC share one durable coding run across client disconnects", async () => {
    const prevUfooHome = process.env.UFOO_HOME;
    const testUfooHome = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-host-home-"));
    process.env.UFOO_HOME = testUfooHome;
    const root = initializeProject("native-ipc");
    const rootPaths = getUfooPaths(root);
    const controllerRoot = resolveControllerRoot();
    const previousFetch = global.fetch;
    let daemon;
    const frames = [];
    const socket = { destroyed: false, write: (line) => frames.push(JSON.parse(line)) };
    try {
      fs.writeFileSync(rootPaths.configFile, JSON.stringify({ controllerMode: "shadow", routerProvider: "claude", routerModel: "unused-router-model", ucodeProvider: "openai", ucodeApiKey: "isolated-test-key", ucodeModel: "test" }));
      fs.writeFileSync(getUfooPaths(controllerRoot).configFile, JSON.stringify({ ucodeProvider: "openai", ucodeApiKey: "isolated-test-key", ucodeModel: "test" }));
      global.fetch = jest.fn().mockImplementation(async () => new Response(JSON.stringify({ choices: [{ message: { content: "IPC native main completed." } }] }), { headers: { "content-type": "application/json" } }));
      fs.writeFileSync(path.join(rootPaths.agentDir, "ufoo-agent.history.jsonl"), JSON.stringify({ prompt: "OLD_CONTROLLER_TRANSCRIPT", reply: "old reply" }) + "\n");
      daemon = startDaemon({ projectRoot: root, provider: "ucode", model: "test", resumeMode: "none", manageProcessState: false, listenProjectSocket: false });
      await daemon.handleRequest({ type: "prompt", request_id: "ipc-native", text: "inspect project" }, socket);
      expect(frames.find((frame) => frame.type === "error")).toBeUndefined();
      expect(frames.find((frame) => frame.type === "response").data.runtime.status).toBe("completed");
      socket.destroyed = true;
      await daemon.handleRequest({ type: "agent_runtime", operation: "submit", request_id: "ipc-background", text: "background task" }, socket);
      const agentHost = daemon.runtime.resource("agentHost");
      const task = Object.values(agentHost.getSession().snapshot().tasks).find((item) => item.request.requestId === "ipc-background");
      expect((await agentHost.getSession().wait(task.taskRunId)).status).toBe("completed");
      socket.destroyed = false;
      await daemon.handleRequest({ type: "agent_runtime", operation: "events", request_id: "ipc-replay", after_sequence: 0 }, socket);
      const replay = frames.find((frame) => frame.request_id === "ipc-replay").data.events;
      expect(replay.filter((event) => event.type === "task.completed")).toHaveLength(2);
      expect(JSON.stringify(replay)).not.toContain("isolated-test-key");
      await daemon.handleRequest({ type: "prompt", request_id: "ipc-native", text: "inspect project" }, socket);
      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(global.fetch.mock.calls.map(([, options]) => options.body).join("\n")).not.toContain("OLD_CONTROLLER_TRANSCRIPT");
    } finally {
      if (daemon) { await daemon.runtime.resource("agentHost").close(); daemon.cleanup("test-native-ipc"); }
      await new Promise((resolve) => setImmediate(resolve));
      global.fetch = previousFetch;
      closeDb(path.join(testUfooHome, "state.db"));
      if (prevUfooHome === undefined) delete process.env.UFOO_HOME;
      else process.env.UFOO_HOME = prevUfooHome;
      fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(testUfooHome, { recursive: true, force: true });
    }
  });
  test("runs two complete project runtimes in one process without shared resources", async () => {
    const rootA = initializeProject("a");
    const rootB = initializeProject("b");
    let hostA;
    let hostB;
    try {
      hostA = startDaemon({
        projectRoot: rootA,
        provider: "codex-cli",
        model: "",
        resumeMode: "none",
      });
      hostB = startDaemon({
        projectRoot: rootB,
        provider: "claude-cli",
        model: "",
        resumeMode: "none",
      });
      await Promise.all([
        waitForSocket(hostA.socket_path),
        waitForSocket(hostB.socket_path),
      ]);

      expect(hostA.context.projectId).not.toBe(hostB.context.projectId);
      expect(hostA.context.projectRoot).toBe(fs.realpathSync(rootA));
      expect(hostB.context.projectRoot).toBe(fs.realpathSync(rootB));
      for (const resource of [
        "processManager",
        "providerSessions",
        "sessionResolveHandles",
        "cronController",
        "groupOrchestrator",
        "ipcServer",
        "busBridge",
        "deliveryScheduler",
        "runtimeControlPlane",
      ]) {
        expect(hostA.runtime.resource(resource)).toBeTruthy();
        expect(hostB.runtime.resource(resource)).toBeTruthy();
        expect(hostA.runtime.resource(resource)).not.toBe(hostB.runtime.resource(resource));
      }
      expect(hostA.status().runtime.project_root).toBe(fs.realpathSync(rootA));
      expect(hostB.status().runtime.project_root).toBe(fs.realpathSync(rootB));

      hostA.cleanup("test-project-a");
      expect(fs.existsSync(hostA.socket_path)).toBe(false);
      expect(fs.existsSync(hostB.socket_path)).toBe(true);
      expect(hostB.runtime.status().state).toBe("active");
    } finally {
      if (hostA) hostA.cleanup("test-finally-a");
      if (hostB) hostB.cleanup("test-finally-b");
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  }, 10000);

  test("global-runtime-dispose marks hosted projects dormant so they stay visible after daemon restart", () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-proj-reg-"));
    const prevRuntimeDir = process.env.UFOO_PROJECT_RUNTIME_DIR;
    process.env.UFOO_PROJECT_RUNTIME_DIR = runtimeDir;
    const rootA = initializeProject("dormant-dispose");
    const { getCurrentProjectRuntime, filterVisibleProjectRuntimes, listProjectRuntimes } = require("../../../src/runtime/projects");
    let host;
    try {
      host = startDaemon({
        projectRoot: rootA,
        provider: "codex-cli",
        model: "",
        resumeMode: "none",
        daemonTopology: "global",
        manageProcessState: false,
        listenProjectSocket: false,
      });
      expect(getCurrentProjectRuntime(rootA)?.status).toBe("running");

      // Global daemon restart disposes hosted runtimes without explicitly closing the project.
      host.cleanup("global-runtime-dispose");
      host = null;

      const after = getCurrentProjectRuntime(rootA);
      expect(after?.status).toBe("dormant");
      const visible = filterVisibleProjectRuntimes(listProjectRuntimes({ runtimeDir }));
      expect(visible.some((row) => row.project_root === fs.realpathSync(rootA))).toBe(true);
    } finally {
      if (host) host.cleanup("test-finally");
      if (prevRuntimeDir === undefined) delete process.env.UFOO_PROJECT_RUNTIME_DIR;
      else process.env.UFOO_PROJECT_RUNTIME_DIR = prevRuntimeDir;
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});
