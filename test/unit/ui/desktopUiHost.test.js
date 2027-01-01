"use strict";

const fs = require("fs");
const os = require("os");
const net = require("net");
const path = require("path");
const { spawnSync } = require("child_process");
const {
  PROTOCOL,
  RAW_MARKDOWN_CAPABILITY,
  DESKTOP_HOST_CAPABILITY,
  COMMAND_NAMES,
  EVENT_NAMES,
  createEnvelope,
  encodeMessage,
  decodeMessage,
} = require("../../../src/runtime/contracts/uiProtocol");
const {
  loadWorkspaceChanges,
  loadWorkspaceDocs,
  readWorkspacePreviewChunk,
  handleWorkspaceContext,
  buildDecisionTidyPrompt,
} = require("../../../src/ui/workspaceInspector");
const {
  buildHandoffUrl,
  parseHandoffUrl,
  createDesktopHandoffServer,
  openInDesktopApp,
  buildCliCommandString,
  installCliShims,
} = require("../../../src/ui/cliHandoff");
const { createDaemonMessageRouter } = require("../../../src/app/chat/daemonMessageRouter");
const { IPC_RESPONSE_TYPES } = require("../../../src/runtime/contracts/eventContract");
const { getUfooPaths } = require("../../../src/coordination/state/paths");
const { saveAgentsData, updateAgentsData } = require("../../../src/coordination/state/agentsStore");
const {
  ensureProject,
  archiveProject,
  restoreProject,
  upsertSession,
  archiveSession,
  unarchiveSession,
  renameSession,
  pinSession,
  deleteSession,
  queryProjectsTreeData,
} = require("../../../src/storage");
const { startDesktopUiHost, readActiveBackgroundTasks } = require("../../../src/ui/desktopUiHost");

function linkControllerDaemonSock(controllerDir, daemonSock) {
  fs.mkdirSync(controllerDir, { recursive: true });
  const sockPath = getUfooPaths(controllerDir).ufooSock;
  fs.mkdirSync(path.dirname(sockPath), { recursive: true });
  try { fs.unlinkSync(sockPath); } catch { /* ignore */ }
  fs.symlinkSync(daemonSock, sockPath);
  return sockPath;
}

function makeTempDir(prefix = "ufd-") {
  const shortBase = process.platform === "darwin" && fs.existsSync("/tmp") ? "/tmp" : os.tmpdir();
  return fs.mkdtempSync(path.join(shortBase, prefix));
}

describe("Desktop GUI Phase 0 Core & Shared UI Host", () => {
  test("task bubbles show only queued and running work from the current conversation", () => {
    const root = makeTempDir();
    try {
      const dir = path.join(getUfooPaths(root).agentDir, "main-control", "runtimes", "control");
      fs.mkdirSync(dir, { recursive: true });
      const job = (taskId, status, parentSessionId = "main") => ({ taskId, status, parentSessionId, title: taskId });
      fs.writeFileSync(path.join(dir, "snapshot.json"), JSON.stringify({ capabilityState: {
        "agent-management": { value: { tasks: { a: job("a", "running"), b: job("b", "reported"), c: job("c", "queued", "other") } } },
        "task-execution": { value: { jobs: { d: job("d", "queued"), e: job("e", "completed") } } },
      } }));
      expect(readActiveBackgroundTasks(root, "main").map(task => [task.id, task.status]))
        .toEqual([["a", "running"], ["d", "queued"]]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("uiProtocol exposes desktop capabilities, commands, and events", () => {
    expect(RAW_MARKDOWN_CAPABILITY).toBe("markdown-raw-v1");
    expect(DESKTOP_HOST_CAPABILITY).toBe("desktop-host-v1");
    for (const cmd of [
      "project.add",
      "project.archive",
      "project.pin",
      "project.delete",
      "session.archive",
      "session.unarchive",
      "session.rename",
      "session.pin",
      "session.delete",
      "side.select",
      "worker.focus_view",
      "worker.launch",
      "worker.resume",
      "workspace.changes",
      "workspace.docs",
      "workspace.context",
      "handoff.to_cli",
      "handoff.open_url",
      "cli.install_shims",
      "daemon.service.status",
      "daemon.service.install",
      "daemon.service.uninstall",
      "daemon.restart",
    ]) {
      expect(COMMAND_NAMES).toContain(cmd);
    }
    for (const evt of [
      "transcript.remove",
      "projects.tree",
      "worker.view.frame",
      "workspace.changes.snapshot",
      "workspace.docs.snapshot",
      "workspace.context.snapshot",
      "handoff.state",
      "host.connection",
    ]) {
      expect(EVENT_NAMES).toContain(evt);
    }
  });

  test("SQLite storage persists project and session visibility, renames, and pins independently", () => {
    const tmp = makeTempDir();
    try {
      const root = path.join(tmp, "project");
      const otherRoot = path.join(tmp, "other-project");
      fs.mkdirSync(root, { recursive: true });
      fs.mkdirSync(otherRoot, { recursive: true });
      const p1 = ensureProject(root);
      const p2 = ensureProject(otherRoot);
      upsertSession(p1.id, "worker-1", { engine: "codex", title: "Codex 1" });
      upsertSession(p2.id, "worker-1", { engine: "codex", title: "Codex Other" });

      archiveSession(root, "worker-1");
      archiveSession(otherRoot, "worker-1");
      archiveProject(root);

      let tree = queryProjectsTreeData();
      expect(tree.projects.some((p) => p.id === p1.id)).toBe(false);
      expect(tree.projects.find((p) => p.id === p2.id)?.archived?.map((s) => s.id)).toContain("worker-1");

      restoreProject(root);
      unarchiveSession(root, "worker-1");
      renameSession(root, "worker-1", "Refactor Auth");
      pinSession(root, "worker-1", true);

      tree = queryProjectsTreeData();
      const node1 = tree.projects.find((p) => p.id === p1.id);
      expect(node1.workers).toHaveLength(1);
      expect(node1.workers[0]).toMatchObject({ id: "worker-1", label: "Refactor Auth", pinned: true });
      expect(tree.projects.find((p) => p.id === p2.id)?.archived?.map((s) => s.id)).toContain("worker-1");

      deleteSession(root, "worker-1");
      tree = queryProjectsTreeData();
      expect(tree.projects.find((p) => p.id === p1.id).workers).toHaveLength(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15000);

  test("Go Window targets a registered terminal session or Codex thread before falling back to an app", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    const run = jest.spyOn(require("child_process"), "spawnSync").mockReturnValue({ status: 0, stdout: "ok" });
    let focusExternalAgentHost;
    try {
      jest.isolateModules(() => {
        ({ focusExternalAgentHost } = require("../../../src/ui/cliHandoff"));
      });
      const root = "/workspace";
      const tty = "/dev/ttys019";
      const terminal = { host_name: "ufoo-mcp", terminal_app: "terminal", tty };
      expect(await focusExternalAgentHost(root, terminal)).toEqual({ ok: true, appName: "Terminal", method: "session" });
      expect(run).toHaveBeenLastCalledWith("osascript", ["-e", expect.stringContaining("set selected tab of w to t"), tty], expect.any(Object));

      const iterm = { ...terminal, terminal_app: "iterm2" };
      expect(await focusExternalAgentHost(root, iterm)).toEqual({ ok: true, appName: "iTerm", method: "session" });
      expect(run).toHaveBeenLastCalledWith("osascript", ["-e", expect.stringContaining("select s"), tty], expect.any(Object));

      const threadId = "01234567-89ab-cdef-0123-456789abcdef";
      const codex = { host_name: "ufoo-mcp", mcp_metadata: { host_name: "codex", provider_session_id: threadId } };
      expect(await focusExternalAgentHost(root, codex)).toEqual({ ok: true, appName: "Codex", method: "deep_link" });
      expect(run).toHaveBeenLastCalledWith("open", [`codex://threads/${threadId}`], expect.any(Object));

      run.mockReturnValueOnce({ status: 0, stdout: "not found" });
      expect(await focusExternalAgentHost(root, terminal)).toEqual({ ok: true, appName: "Terminal", method: "app" });
      expect(run).toHaveBeenLastCalledWith("open", ["-a", "Terminal"], expect.any(Object));
      expect(await focusExternalAgentHost(root, { host_name: "Antigravity" })).toEqual({ ok: true, appName: "Antigravity", method: "app" });
      expect(run).toHaveBeenLastCalledWith("open", ["-a", "Antigravity"], expect.any(Object));

      run.mockClear();
      expect(await focusExternalAgentHost(root, { host_name: "ufoo-mcp" })).toMatchObject({ ok: false });
      expect(run).not.toHaveBeenCalled();
    } finally {
      run.mockRestore();
      Object.defineProperty(process, "platform", platform);
    }
  });

  test("daemonMessageRouter renders peer user prompt bubbles and clears answered interactions without duplicating own requests", () => {
    const logged = [];
    const interactions = [];
    const cleared = [];
    const synced = [];
    const router = createDaemonMessageRouter({
      isOwnRequestId: (id) => id === "own-req-1",
      logMessage: (kind, text) => logged.push({ kind, text }),
      onInteractionRequest: (item) => interactions.push(item),
      onInteractionClear: (item) => cleared.push(item),
      onInteractionsSync: (list) => synced.push(list),
    });

    // Own request must NOT duplicate user bubble
    router.handleMessage({
      type: IPC_RESPONSE_TYPES.RUNTIME_EVENT,
      data: {
        projectId: "p1",
        sessionId: "main-default",
        sequence: 1,
        taskRunId: "run-1",
        agentId: "ufoo-agent",
        type: "request.accepted",
        request: { requestId: "own-req-1", text: "from this client" },
      },
    });
    expect(logged.filter((l) => l.kind === "user")).toHaveLength(0);

    // Peer request (e.g. sent from CLI while GUI is open) MUST render user bubble once
    router.handleMessage({
      type: IPC_RESPONSE_TYPES.RUNTIME_EVENT,
      data: {
        projectId: "p1",
        sessionId: "main-default",
        sequence: 2,
        taskRunId: "run-2",
        agentId: "ufoo-agent",
        type: "request.accepted",
        request: { requestId: "peer-req-2", text: "sent from terminal CLI" },
      },
    });
    expect(logged.filter((l) => l.kind === "user")).toEqual([
      { kind: "user", text: "sent from terminal CLI" },
    ]);

    // Pause -> interaction.request -> answered -> interaction.clear
    router.handleMessage({
      type: IPC_RESPONSE_TYPES.RUNTIME_EVENT,
      data: {
        projectId: "p1",
        sessionId: "main-default",
        sequence: 3,
        taskRunId: "run-2",
        agentId: "ufoo-agent",
        type: "task.paused",
        result: {
          executionState: {
            pendingUserInteraction: {
              id: "int-42",
              prompt: "Approve schema?",
              options: [{ key: "1", label: "Approve" }],
            },
          },
        },
      },
    });
    expect(interactions).toHaveLength(1);
    expect(interactions[0].id).toBe("int-42");

    router.handleMessage({
      type: IPC_RESPONSE_TYPES.RUNTIME_EVENT,
      data: {
        projectId: "p1",
        sessionId: "main-default",
        sequence: 4,
        taskRunId: "run-2",
        agentId: "ufoo-agent",
        type: "interaction.answered",
        interactionId: "int-42",
      },
    });
    expect(cleared).toHaveLength(1);
    expect(cleared[0].id).toBe("int-42");

    // STATUS must ignore non-waiting_user tasks and forward sessionId/taskRunId for live ones
    router.handleMessage({
      type: IPC_RESPONSE_TYPES.STATUS,
      data: {
        agent_runtime: {
          sessions: [{
            sessionId: "main-bus",
            tasks: [
              {
                taskRunId: "run-done",
                status: "running",
                interaction: { id: "int-stale", prompt: "Already answered" },
              },
              {
                taskRunId: "run-wait",
                status: "waiting_user",
                interaction: { id: "int-live", prompt: "Still waiting" },
              },
            ],
          }],
          children: [],
        },
      },
    });
    expect(interactions.map((i) => i.id)).toEqual(["int-42", "int-live"]);
    expect(interactions[1]).toMatchObject({ id: "int-live", sessionId: "main-bus", taskRunId: "run-wait" });
    expect(synced.at(-1).map((i) => i.id)).toEqual(["int-live"]);

    const { shouldSkipChatHistoryEntry } = require("../../../src/app/chat/historyStore");
    const { replayHistory } = require("../../../src/agents/runtime/context/replayHistory");
    expect(shouldSkipChatHistoryEntry("system", "Approve schema?\n\n/answer ui_abc123 <reply>")).toBe(true);
    expect(replayHistory([
      { type: "request.accepted", taskRunId: "t-dismissed", request: { text: "old prompt" } },
      { type: "task.cancelled", taskRunId: "t-dismissed", error: "interaction_dismissed" },
      { type: "request.accepted", taskRunId: "t-ok", request: { text: "real prompt" } },
      { type: "task.completed", taskRunId: "t-ok", result: { text: "real reply" } },
    ])).toEqual([
      { role: "user", content: "real prompt" },
      { role: "assistant", content: "real reply" },
    ]);
  });

  test("inline SVG metadata uses the workspace boundary and pins all chunks to one revision", () => {
    const tmp = makeTempDir("ufoo-image-");
    try {
      const root = path.join(tmp, "project");
      fs.mkdirSync(root);
      const filePath = path.join(root, "figure (2).SVG");
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40"><desc>' + "x".repeat(34000) + "</desc></svg>";
      fs.writeFileSync(filePath, svg);
      const describeImage = filePath => readWorkspacePreviewChunk(root, { filePath, imageInfo: true });
      const info = describeImage(filePath);
      expect(info).toEqual({ mime: "image/svg+xml", revision: expect.any(String), size: Buffer.byteLength(svg) });
      const chunk = offset => readWorkspacePreviewChunk(root, { filePath, offset, revision: info.revision });
      const first = chunk(0);
      const last = chunk(first.nextOffset);
      expect([first, last].map(c => Buffer.from(c.data, "base64").toString()).join("")).toBe(svg);
      fs.appendFileSync(filePath, " ");
      expect(() => chunk(first.nextOffset)).toThrow(/changed/);
      expect(() => readWorkspacePreviewChunk(root, { filePath })).toThrow(/changed/);
      fs.writeFileSync(path.join(root, "page.html"), "html");
      expect(() => describeImage("page.html")).toThrow(/image/i);
      fs.writeFileSync(path.join(tmp, "outside.svg"), svg);
      expect(() => describeImage("../outside.svg")).toThrow(/escapes/);
      fs.symlinkSync(tmp, path.join(root, "escape"), "junction");
      expect(() => describeImage("escape/outside.svg")).toThrow(/escapes/);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  test("workspaceInspector reads git changes, docs with line anchors, decisions, and shared memory", () => {
    const tmp = makeTempDir("ufoo-inspector-");
    try {
      spawnSync("git", ["init", "-b", "main"], { cwd: tmp });
      spawnSync("git", ["config", "user.email", "test@ufoo.dev"], { cwd: tmp });
      spawnSync("git", ["config", "user.name", "Ufoo Test"], { cwd: tmp });
      fs.writeFileSync(path.join(tmp, "README.md"), "# Sample Project\nLine 2\nLine 3\n", "utf8");
      spawnSync("git", ["add", "README.md"], { cwd: tmp });
      spawnSync("git", ["commit", "-m", "init"], { cwd: tmp });

      fs.writeFileSync(path.join(tmp, "README.md"), "# Sample Project\nUpdated Line 2\nLine 3\nNew Line 4\n", "utf8");
      fs.writeFileSync(path.join(tmp, "notes.js"), "const x = 42;\nmodule.exports = x;\n", "utf8");

      const changes = loadWorkspaceChanges(tmp, { filePath: "README.md" });
      expect(changes.isGitRepo).toBe(true);
      expect(changes.branch).toBe("main");
      expect(changes.files.map((f) => f.path)).toEqual(expect.arrayContaining(["README.md", "notes.js"]));
      expect(changes.diff).toContain("+Updated Line 2");

      const docs = loadWorkspaceDocs(tmp, { filePath: "notes.js#L2" });
      expect(docs.document.path).toBe("notes.js");
      expect(docs.document.anchorLine).toBe(2);
      expect(docs.document.language).toBe("javascript");
      expect(docs.document.content).toContain("const x = 42;");

      // Absolute path inside .ufoo/ opens cleanly even when called with a worktreeRoot fallback
      const reportDir = path.join(tmp, ".ufoo", "context");
      const fakeWorktree = path.join(tmp, ".ufoo", "worktrees", "codex-wt");
      fs.mkdirSync(reportDir, { recursive: true });
      fs.mkdirSync(fakeWorktree, { recursive: true });
      const reportAbs = path.join(reportDir, "decision-memory-review.md");
      fs.writeFileSync(reportAbs, "# Decision Review\n\nAll 11 facts verified.\n", "utf8");
      const reportDoc = loadWorkspaceDocs(tmp, { filePath: reportAbs, worktreeRoot: fakeWorktree });
      expect(reportDoc.document.path).toBe(".ufoo/context/decision-memory-review.md");
      expect(reportDoc.document.language).toBe("markdown");
      expect(reportDoc.document.content).toContain("All 11 facts verified.");

      // Relative traversal escape attempts are still rejected safely
      const escaped = loadWorkspaceDocs(tmp, { filePath: "../../etc/passwd" });
      expect(escaped.document.error).toMatch(/escapes workspace root/i);

      // Explicit absolute paths outside workspace open read-only in local desktop mode,
      // while remote mode (allowExternalAbsolute: false) restricts to allowedExternalRoots.
      const siblingDir = makeTempDir("ufoo-sibling-proj-");
      const unapprovedDir = makeTempDir("ufoo-unapproved-");
      try {
        const siblingNotes = path.join(siblingDir, "docs", "notes.md");
        fs.mkdirSync(path.dirname(siblingNotes), { recursive: true });
        fs.writeFileSync(siblingNotes, "# Sibling Notes\n\nCross-project preview works.\n", "utf8");
        const unapprovedFile = path.join(unapprovedDir, "other.txt");
        fs.writeFileSync(unapprovedFile, "outside unapproved\n", "utf8");

        const extAbsDoc = loadWorkspaceDocs(tmp, { filePath: `${siblingNotes}:3` });
        expect(extAbsDoc.document.error).toBeUndefined();
        expect(extAbsDoc.document.external).toBe(true);
        expect(extAbsDoc.document.anchorLine).toBe(3);
        expect(extAbsDoc.document.content).toContain("Cross-project preview works.");

        const siblingShorthand = loadWorkspaceDocs(tmp, {
          filePath: `${path.basename(siblingDir)}/docs/notes.md`,
          allowedExternalRoots: [siblingDir],
        });
        expect(siblingShorthand.document.error).toBeUndefined();
        expect(siblingShorthand.document.external).toBe(true);
        expect(siblingShorthand.document.content).toContain("Cross-project preview works.");

        const remoteAllowed = loadWorkspaceDocs(tmp, {
          filePath: siblingNotes,
          allowExternalAbsolute: false,
          allowedExternalRoots: [siblingDir],
        });
        expect(remoteAllowed.document.error).toBeUndefined();
        expect(remoteAllowed.document.content).toContain("Cross-project preview works.");

        const remoteBlocked = loadWorkspaceDocs(tmp, {
          filePath: unapprovedFile,
          allowExternalAbsolute: false,
          allowedExternalRoots: [siblingDir],
        });
        expect(remoteBlocked.document.error).toMatch(/escapes workspace root/i);
      } finally {
        fs.rmSync(siblingDir, { recursive: true, force: true });
        fs.rmSync(unapprovedDir, { recursive: true, force: true });
      }

      // Context: Decisions + Memory CRUD
      let ctx = handleWorkspaceContext(tmp, {
        operation: "decision.create",
        title: "Adopt Tauri v2 for macOS GUI",
        context: "Need native vibrancy and shared daemon core.",
        decision: "Use Tauri v2 + desktopUiHost.",
      });
      expect(ctx.decisions).toHaveLength(1);
      expect(ctx.openDecisionCount).toBe(1);

      const createdFile = ctx.decisions[0].file;
      ctx = handleWorkspaceContext(tmp, {
        operation: "decision.set_status",
        file: createdFile,
        status: "resolved",
      });
      expect(ctx.openDecisionCount).toBe(0);
      expect(ctx.decisions[0].status).toBe("resolved");

      // Create 2 more open decisions to test tidy prompt, update_decision tool, delete, and clear
      const created2 = handleWorkspaceContext(tmp, {
        operation: "decision.create",
        title: "Temporary migration flag",
        decision: "Drop after rollout.",
      });
      const tempFile = created2.actionResult.file;
      const created3 = handleWorkspaceContext(tmp, {
        operation: "decision.create",
        title: "Keep daemon socket protocol stable",
        decision: "Use versioned IPC envelopes.",
      });
      const keepFile = created3.actionResult.file;

      const tidyPlan = buildDecisionTidyPrompt(tmp);
      expect(tidyPlan.openCount).toBe(2);
      expect(tidyPlan.files).toEqual(expect.arrayContaining([tempFile, keepFile]));
      expect(tidyPlan.prompt).toContain("update_decision");
      expect(tidyPlan.prompt).toContain("ask_user");
      expect(tidyPlan.prompt).toContain("remember");

      // Agent native update_decision tool archives stale decision cleanly
      const { updateDecisionHandler } = require("../../../src/tools/handlers/decisions");
      const toolRes = updateDecisionHandler(
        { projectRoot: tmp, subscriber: "ufoo-agent" },
        { file: tempFile, status: "archived", reason: "Rollout completed" }
      );
      expect(toolRes).toMatchObject({ ok: true, file: tempFile, status: "archived" });

      ctx = handleWorkspaceContext(tmp, { operation: "snapshot" });
      expect(ctx.openDecisionCount).toBe(1);
      expect(ctx.archivedDecisionCount).toBe(1);
      expect(ctx.decisions.find((d) => d.file === tempFile)?.resolution_note).toBe("Rollout completed");

      // Single delete removes only target file
      ctx = handleWorkspaceContext(tmp, { operation: "decision.delete", file: createdFile });
      expect(ctx.decisions.map((d) => d.file)).not.toContain(createdFile);
      expect(ctx.decisions).toHaveLength(2);

      // Clear closed removes archived/resolved while preserving open
      ctx = handleWorkspaceContext(tmp, { operation: "decision.clear", scope: "closed" });
      expect(ctx.decisions.map((d) => d.file)).toEqual([keepFile]);

      // Clear all empties decisions
      ctx = handleWorkspaceContext(tmp, { operation: "decision.clear", scope: "all" });
      expect(ctx.decisions).toHaveLength(0);
      expect(ctx.openDecisionCount).toBe(0);

      ctx = handleWorkspaceContext(tmp, {
        operation: "memory.add",
        title: "GUI Daemon Rule",
        body: "Desktop GUI connects to ~/.ufoo/run/ufoo.sock and never forks daemon state.",
        tags: ["architecture", "gui"],
      });
      expect(ctx.memories).toHaveLength(1);
      expect(ctx.memories[0].tags).toEqual(["architecture", "gui"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15000);

  test("cliHandoff builds/parses deep links, wakes running desktop over socket, and installs CLI shims", async () => {
    const tmp = makeTempDir("ufoo-handoff-");
    const sockPath = path.join(tmp, "handoff.sock");
    const received = [];
    const server = createDesktopHandoffServer({
      socketPath: sockPath,
      onHandoff: (payload) => received.push(payload),
    });
    await server.listen();
    try {
      const url = buildHandoffUrl({
        projectRoot: tmp,
        target: "ucode:1234abcd",
        windowMode: "side",
        docPath: "docs/PROJECT.md",
      });
      const parsed = parseHandoffUrl(url);
      expect(parsed.target).toBe("ucode:1234abcd");
      expect(parsed.windowMode).toBe("side");
      expect(parsed.docPath).toBe("docs/PROJECT.md");

      const res = await openInDesktopApp({
        projectRoot: tmp,
        target: "ucode:1234abcd",
        socketPath: sockPath,
        skipOsActivate: true,
      });
      expect(res.ok).toBe(true);
      expect(res.method).toBe("socket");
      expect(received).toHaveLength(1);
      expect(received[0].target).toBe("ucode:1234abcd");

      const cmdStr = buildCliCommandString({
        projectRoot: tmp,
        windowMode: "multi",
      });
      expect(cmdStr).toContain("chat --project");
      expect(cmdStr).toContain("--window 'multi'");

      const shimDir = path.join(tmp, "bin");
      const shims = installCliShims({
        targetDir: shimDir,
        tuiBinary: "/tmp/fake-ufoo-tui",
      });
      expect(shims.ok).toBe(true);
      expect(fs.existsSync(path.join(shimDir, "ufoo"))).toBe(true);
      expect(fs.existsSync(path.join(shimDir, "ucode"))).toBe(true);
      const ufooShimContent = fs.readFileSync(path.join(shimDir, "ufoo"), "utf8");
      expect(ufooShimContent).toContain("UFOO_NODE_EXECUTABLE=");
    } finally {
      await server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15000);

  test("desktopUiHost authenticates, publishes project+worker tree, switches window modes and worker views", async () => {
    const tmp = makeTempDir("ufoo-dhost-");
    const projectDir = path.join(tmp, "demo-proj");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "README.md"), "# Demo Project\n", "utf8");

    // Mock lightweight fake GlobalDaemon socket so we test desktopUiHost hermetically and fast
    const daemonSock = path.join(tmp, "ufoo.sock");
    const workerSends = [];
    let workerSocket;
    const image = { path: "assets/hero.png", width: 1024, height: 1024, bytes: 4000, revision: "42-4000-1234" };
    const fakeDaemon = net.createServer((socket) => {
      // Switching projects disconnects the previous daemon socket, even if
      // a status response is still in flight.
      socket.on("error", (error) => {
        if (!["EPIPE", "ECONNRESET"].includes(error.code)) throw error;
      });
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() || "";
        for (const line of lines.filter(Boolean)) {
          const req = JSON.parse(line);
          if (req.type === "status") {
            socket.write(`${JSON.stringify({
              type: "status",
              data: {
                projectRoot: req.project_root || projectDir,
                active: ["ucode:a1b2c3d4", "cursor:99887766"],
                active_meta: [
                  {
                    id: "ucode:a1b2c3d4",
                    nickname: "ucode-1",
                    agent_type: "ucode",
                    launch_mode: "internal",
                    activity_state: "working",
                    activity_detail: "Editing cache.js",
                  },
                  {
                    id: "cursor:99887766",
                    nickname: "cursor-1",
                    agent_type: "cursor",
                    launch_mode: "external",
                    mcp_bridge: true,
                    activity_state: "idle",
                    host_name: "Cursor",
                  },
                ],
              },
            })}\n`);
          } else if (req.type === "list_recoverable_agents") {
            socket.write(`${JSON.stringify({
              type: "response",
              data: { recoverable: { recoverable: [], groups: [] } },
            })}\n`);
          } else if (req.type === "bus_send") {
            workerSends.push(req);
            if (req.message === "status ping") workerSocket = socket;
            if (req.message === "denied-choice") {
              socket.write(`${JSON.stringify({ type: "error", request_id: req.request_id, error: "Worker unavailable" })}\n`);
              continue;
            }
            socket.write(`${JSON.stringify({ type: "bus_send_ok", request_id: req.request_id })}\n`);
            socket.write(`${JSON.stringify({
              type: "bus",
              data: {
                event: "message",
                publisher: "ufoo-agent",
                target: req.target,
                source: req.source || "",
                message: req.message || "",
              },
            })}\n`);
          } else if (req.type === "prompt") {
            socket.write(`${JSON.stringify({
              type: "runtime_event",
              data: {
                type: "task.started",
                agentId: "ufoo-agent",
                sessionId: "main-default",
                taskRunId: "run-1",
                sequence: 1,
              },
            })}\n`);
            socket.write(`${JSON.stringify({
              type: "runtime_event",
              data: {
                type: "tool.completed", toolName: "generate_image", toolCallId: "img-1", result: { ok: true },
                generated_image: image, agentId: "ufoo-agent", sessionId: "main-default", taskRunId: "run-1", sequence: 2,
              },
            })}\n`);
          }
        }
      });
    });
    await new Promise((resolve) => fakeDaemon.listen(daemonSock, resolve));

    const controllerDir = path.join(tmp, "controller");
    const prevControllerEnv = process.env.UFOO_GLOBAL_CONTROLLER_ROOT;
    process.env.UFOO_GLOBAL_CONTROLLER_ROOT = controllerDir;
    // Regression: an archived project deleted from disk must never crash startup
    const deletedFolder = path.join(tmp, "deleted-folder-enoent");
    ensureProject(deletedFolder, { visibility: "archived" });
    // Seed SQLite sessions matching what the mock fakeDaemon reports in STATUS
    saveAgentsData(getUfooPaths(projectDir).agentsFile, {
      schema_version: 1,
      agents: {
        "ucode:a1b2c3d4": {
          agent_type: "ucode",
          nickname: "ucode-1",
          status: "active",
          launch_mode: "internal",
          pid: process.pid,
          activity_state: "idle",
        },
        "cursor:99887766": {
          agent_type: "cursor",
          nickname: "cursor-1",
          status: "active",
          launch_mode: "mcp",
          host_name: "cursor",
          activity_state: "idle",
        },
      },
    });
    // Point controller ufoo.sock to our fake daemon via symlink
    linkControllerDaemonSock(controllerDir, daemonSock);

    const uiSock = path.join(tmp, "ui.sock");
    const handoffSock = path.join(tmp, "handoff.sock");

    const cancelWorker = jest.spyOn(require("../../../src/agents/internal/taskControl"), "cancelInternalTask")
      .mockResolvedValue({ ok: true, cancelled: true });
    let hostHandle = null;
    try {
      hostHandle = await startDesktopUiHost({
        controllerRoot: controllerDir,
        initialProjectRoot: projectDir,
        socketPath: uiSock,
        authToken: "secret-test-token-1234",
        handoffSocketPath: handoffSock,
        isRunning: () => true,
        startDaemon: () => {},
        stopDaemon: () => {},
      });

      const envelopes = [];
      const client = net.createConnection(uiSock);
      client.on("error", () => {});
      await new Promise((resolve) => client.once("connect", resolve));

      async function waitForEnvelope(matches, timeoutMs = 3000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const envelope = envelopes.find(matches);
          if (envelope) return envelope;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error("Timed out waiting for a desktop UI envelope");
      }

      let buffer = "";
      client.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        let idx;
        while ((idx = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          const decoded = decodeMessage(line);
          if (decoded.ok) envelopes.push(decoded.envelope);
        }
      });

      client.write(encodeMessage(createEnvelope({
        kind: "hello",
        payload: {
          auth_token: "secret-test-token-1234",
          capabilities: [RAW_MARKDOWN_CAPABILITY, DESKTOP_HOST_CAPABILITY, "multi-frames-v1", "window-modes-v1"],
        },
      })));

      await waitForEnvelope((e) => e.name === "projects.tree" && e.payload.projects.some(
        (p) => p.label === "demo-proj" && p.workers.some((w) => w.label === "cursor-1")
      ));
      expect(envelopes.some((e) => e.kind === "welcome")).toBe(true);
      expect(envelopes.some((e) => e.name === "app.snapshot")).toBe(true);
      const treeEvent = envelopes.filter((e) => e.name === "projects.tree").pop();
      expect(treeEvent).toBeDefined();
      const demoNode = treeEvent.payload.projects.find((p) => p.label === "demo-proj");
      expect(demoNode).toBeDefined();
      expect(demoNode.workers.map((w) => w.label)).toEqual(expect.arrayContaining(["ucode-1", "cursor-1"]));
      expect(demoNode.workers.find((w) => w.label === "ucode-1").internal).toBe(true);
      expect(demoNode.workers.find((w) => w.label === "cursor-1").external).toBe(true);

      // Explicit mentions and selected targets steer only the addressed worker.
      for (const [tag, target, text] of [
        ["mention", "", "@ucode-1 adjust the scope"],
        ["selected", "ucode:a1b2c3d4", "read the result first"],
        ["external", "", "@cursor-1 direct message"],
      ]) {
        client.write(encodeMessage(createEnvelope({ kind: "command", name: "input.submit", requestId: tag,
          payload: { target_agent: target, input_target: target ? "agent" : "main", text, force_send: true } })));
        const receipt = await waitForEnvelope(e => e.kind === "result" && e.request_id === tag);
        expect({ tag, ...receipt.payload }).toMatchObject({ tag, ok: true });
      }
      await waitForEnvelope(() => workerSends.length === 3);
      expect(workerSends).toMatchObject([
        { target: "ucode:a1b2c3d4", message: "adjust the scope", source: "chat-direct", steer_task_run_id: "current" },
        { target: "ucode:a1b2c3d4", message: "read the result first", source: "chat-direct", steer_task_run_id: "current" },
        { target: "cursor:99887766", message: "direct message" },
      ]);
      expect(workerSends[2]).not.toHaveProperty("steer_task_run_id");
      expect(cancelWorker).not.toHaveBeenCalled();

      client.write(encodeMessage(createEnvelope({ kind: "command", name: "workspace.context", requestId: "harness",
        payload: { operation: "harness", projectRoot: projectDir } })));
      const monitor = await waitForEnvelope(e => e.kind === "result" && e.request_id === "harness");
      expect(monitor.payload).toMatchObject({ ok: true, report: { ufoo: { tasks: 0 }, ucode: { tasks: 0 }, recent: [] } });
      expect(JSON.stringify(monitor.payload.report)).not.toContain(projectDir);

      for (const [name, payload] of [
        ["workspace.context", { projectRoot: controllerDir, operation: "harness" }],
        ["session.set_permission", { agent_id: "missing:worker", mode: "full_access" }],
        ["session.set_permission", { mode: "invalid" }],
        ["session.set_permission", { project_root: controllerDir, mode: "full_access" }],
        ["workspace.review", { projectRoot: controllerDir, operation: "preview" }],
        ["settings.set", { project_root: controllerDir, change_review_enabled: false }],
        ["settings.set", { change_review_metrics: true }],
        ["onboarding.complete", { project_root: controllerDir, agent_provider: "claude-cli" }],
      ]) {
        const requestId = "guard-" + name + JSON.stringify(payload).length;
        client.write(encodeMessage(createEnvelope({ kind: "command", name, requestId, payload })));
        const result = await waitForEnvelope(e => e.kind === "result" && e.request_id === requestId);
        expect(result.payload.ok).toBe(false);
      }

      // Switch to Side mode on project root (`ufoo agent`)
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "side.select",
        requestId: "cmd-side",
        payload: { agent_id: "ucode:a1b2c3d4" },
      })));
      const sideResult = await waitForEnvelope((e) => e.kind === "result" && e.request_id === "cmd-side");
      expect(sideResult?.payload?.ok).toBe(true);
      expect(sideResult?.payload?.mode).toBe("side");

      // Switch to 2nd-level Worker Single View (`ucode:a1b2c3d4`)
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "worker.focus_view",
        requestId: "cmd-worker",
        payload: { agent_id: "ucode:a1b2c3d4" },
      })));
      const workerResult = await waitForEnvelope((e) => e.kind === "result" && e.request_id === "cmd-worker");
      expect(workerResult?.payload?.ok).toBe(true);
      expect(workerResult?.payload?.stage_target).toEqual({
        kind: "worker_single",
        agentId: "ucode:a1b2c3d4",
      });
      expect(envelopes.some((e) => e.name === "worker.view.frame" && e.payload.agent_id === "ucode:a1b2c3d4")).toBe(true);

      // Query per-agent models & thinking levels + configure worker runtime
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "worker.models",
        requestId: "cmd-wmodels",
        payload: { agent_id: "ucode:a1b2c3d4" },
      })));
      const wModelsRes = await waitForEnvelope((e) => e.kind === "result" && e.request_id === "cmd-wmodels", 9000);
      expect(wModelsRes?.payload?.ok).toBe(true);
      expect(Array.isArray(wModelsRes?.payload?.thinking_levels)).toBe(true);

      // Ufoo main also supports provider switching in worker.models and worker.configure
      const { saveConfig, loadConfig } = require("../../../src/config");
      saveConfig(projectDir, { agentBaseUrl: "http://127.0.0.1:18080/v1" });
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "worker.models",
        requestId: "cmd-main-models",
        payload: { agent_id: "main", agent_type: "main", provider: "custom" },
      })));
      const mainModelsRes = await waitForEnvelope((e) => e.kind === "result" && e.request_id === "cmd-main-models", 9000);
      expect(mainModelsRes?.payload?.ok).toBe(true);
      expect(mainModelsRes?.payload?.supports_provider_switch).toBe(true);
      expect(mainModelsRes?.payload?.provider).toBe("custom");
      expect(Array.isArray(mainModelsRes?.payload?.available_providers)).toBe(true);
      expect(mainModelsRes?.payload?.available_providers.some((p) => p.id === "custom" && p.ready)).toBe(true);

      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "worker.configure",
        requestId: "cmd-main-bad-prov",
        payload: { agent_id: "main", model_provider: "not-a-provider" },
      })));
      const mainBadProvRes = await waitForEnvelope((e) => e.kind === "result" && e.request_id === "cmd-main-bad-prov");
      expect(mainBadProvRes?.payload?.ok).toBe(false);

      const settingsCountBeforeMainSwitch = envelopes.length;
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "worker.configure",
        requestId: "cmd-main-switch-prov",
        payload: { agent_id: "main", model_provider: "custom", model: "custom-preview-1" },
      })));
      const mainSwitchRes = await waitForEnvelope((e) => e.kind === "result" && e.request_id === "cmd-main-switch-prov", 9000);
      expect(mainSwitchRes?.payload?.ok).toBe(true);
      expect(mainSwitchRes?.payload?.settings).toMatchObject({
        agent_provider: "custom",
        agent_model: "custom-preview-1",
      });
      expect(loadConfig(projectDir)).toMatchObject({
        agentProvider: "custom",
        agentModel: "custom-preview-1",
      });
      const mainSettingsSnap = envelopes.slice(settingsCountBeforeMainSwitch)
        .filter((e) => e.name === "settings.snapshot")
        .at(-1);
      expect(mainSettingsSnap?.payload).toMatchObject({
        agent_provider: "custom",
        agent_model: "custom-preview-1",
      });

      // Changing main's permission mode only overrides Ufoo main (agentPermissionMode),
      // leaving the default permissionMode for new workers intact; chat.clear resets main to default.
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "session.set_permission",
        requestId: "cmd-main-perm",
        payload: { mode: "supervised", agent_id: "", project_root: projectDir },
      })));
      const mainPermRes = await waitForEnvelope((e) => e.kind === "result" && e.request_id === "cmd-main-perm");
      expect(mainPermRes?.payload?.ok).toBe(true);
      expect(mainPermRes?.payload?.settings).toMatchObject({
        permission_mode: "auto_edit",
        agent_permission_mode: "supervised",
      });
      expect(loadConfig(projectDir)).toMatchObject({
        permissionMode: "auto_edit",
        agentPermissionMode: "supervised",
      });

      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "chat.clear",
        requestId: "cmd-main-clear-perm",
        payload: {},
      })));
      const clearPermRes = await waitForEnvelope((e) => e.kind === "result" && e.request_id === "cmd-main-clear-perm");
      expect(clearPermRes?.payload?.ok).toBe(true);
      expect(loadConfig(projectDir)).toMatchObject({
        permissionMode: "auto_edit",
        agentPermissionMode: "",
      });

      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "worker.configure",
        requestId: "cmd-wcfg",
        payload: {
          agent_id: "ucode:a1b2c3d4",
          model: "claude-sonnet-4-6",
          thinking_level: "high",
          permission_mode: "supervised",
        },
      })));
      const wCfgRes = await waitForEnvelope((e) => e.kind === "result" && e.request_id === "cmd-wcfg");
      expect(wCfgRes?.payload?.ok).toBe(true);
      expect(wCfgRes?.payload?.model).toBe("claude-sonnet-4-6");
      expect(wCfgRes?.payload?.thinking_level).toBe("high");
      expect(wCfgRes?.payload?.permission_mode).toBe("supervised");
      const updatedFrame = envelopes.filter((e) => e.name === "worker.view.frame" && e.payload.agent_id === "ucode:a1b2c3d4").at(-1);
      expect(updatedFrame?.payload?.model).toBe("claude-sonnet-4-6");
      expect(updatedFrame?.payload?.thinking_level).toBe("high");
      expect(updatedFrame?.payload?.permission_mode).toBe("supervised");

      // Direct submit inside Worker Single View while worker is working queues cleanly
      // instead of injecting prematurely into transcript; send_now dispatches it and
      // never leaks into ufoo main transcript.
      const mainCountBeforeWorkerSend = envelopes.filter((e) => e.name === "transcript.append").length;
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "multi.raw",
        requestId: "cmd-wsend",
        payload: {
          agent_id: "ucode:a1b2c3d4",
          input: "hello ucode directly",
          cursor: 20,
          input_revision: 1,
          submit: true,
        },
      })));
      const wSendRes = await waitForEnvelope((e) => e.kind === "result" && e.request_id === "cmd-wsend");
      expect(wSendRes?.payload?.ok).toBe(true);
      expect(wSendRes?.payload?.queued).toBe(true);
      const afterQueueFrame = envelopes.filter((e) => e.name === "worker.view.frame" && e.payload.agent_id === "ucode:a1b2c3d4").at(-1);
      expect(afterQueueFrame?.payload?.entries?.some((e) => e.kind === "user" && e.text === "hello ucode directly")).toBe(false);
      const qSnap = envelopes.filter((e) => e.name === "queue.snapshot").at(-1);
      expect(qSnap?.payload?.workers?.["ucode:a1b2c3d4"]?.items?.[0]?.text).toBe("hello ucode directly");

      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "queue.send_now",
        requestId: "cmd-wsend-now",
        payload: {
          scope: "worker",
          agent_id: "ucode:a1b2c3d4",
          id: wSendRes.payload.queue_id,
        },
      })));
      const wSendNowRes = await waitForEnvelope((e) => e.kind === "result" && e.request_id === "cmd-wsend-now");
      expect(wSendNowRes?.payload?.ok).toBe(true);
      const afterSendFrame = envelopes.filter((e) => e.name === "worker.view.frame" && e.payload.agent_id === "ucode:a1b2c3d4").at(-1);
      expect(afterSendFrame?.payload?.entries?.some((e) => e.kind === "user" && e.text === "hello ucode directly")).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 60));
      const leakedMain = envelopes.slice(mainCountBeforeWorkerSend).filter(
        (e) => e.name === "transcript.append" && String(e.payload?.text || "").includes("hello ucode directly")
      );
      expect(leakedMain).toHaveLength(0);
      expect(workerSends.find(req => req.message === "hello ucode directly")).toMatchObject({
        target: "ucode:a1b2c3d4", steer_task_run_id: "current",
      });
      expect(cancelWorker).not.toHaveBeenCalled();

      // Seed SQLite agent metadata so worker.configure persists and survives subsequent thin daemon STATUS refreshes
      saveAgentsData(getUfooPaths(projectDir).agentsFile, {
        schema_version: 1,
        agents: {
          "ucode:a1b2c3d4": {
            agent_type: "ucode",
            nickname: "ucode-1",
            status: "active",
            launch_mode: "internal",
            provider_session_id: "ucode-sess-a1b2c3d4",
            model: "gpt-6.1-sol",
            thinking_level: "medium",
            permission_mode: "auto_edit",
          },
        },
      });

      const frameCountBeforeConfigure = envelopes.length;
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "worker.configure",
        requestId: "cmd-wcfg-persist",
        payload: { agent_id: "ucode:a1b2c3d4", model: "gpt-6.2-sol", thinking_level: "high" },
      })));
      const wCfgPersistRes = await waitForEnvelope((e) => e.kind === "result" && e.request_id === "cmd-wcfg-persist");
      expect(wCfgPersistRes?.payload).toMatchObject({ ok: true, model: "gpt-6.2-sol", thinking_level: "high" });
      const configuredFrame = envelopes.slice(frameCountBeforeConfigure)
        .filter((e) => e.name === "worker.view.frame" && e.payload.agent_id === "ucode:a1b2c3d4")
        .at(-1);
      expect(configuredFrame?.payload).toMatchObject({ model: "gpt-6.2-sol", thinking_level: "high" });

      // Trigger a thin daemon STATUS push (fakeDaemon omits model/thinking_level from active_meta)
      // and verify the worker's configured model is NOT reverted to default.
      const beforeStatusRefresh = envelopes.length;
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "multi.raw",
        requestId: "cmd-trigger-status",
        payload: { agent_id: "ucode:a1b2c3d4", input: "status ping", submit: true, force_send: true },
      })));
      await waitForEnvelope((e) => e.kind === "result" && e.request_id === "cmd-trigger-status");
      await waitForEnvelope((e, idx) => idx >= beforeStatusRefresh && e.name === "agents.snapshot");
      const frameAfterStatus = envelopes
        .filter((e) => e.name === "worker.view.frame" && e.payload.agent_id === "ucode:a1b2c3d4")
        .at(-1);
      expect(frameAfterStatus?.payload).toMatchObject({ model: "gpt-6.2-sol", thinking_level: "high" });
      const treeAfterStatus = envelopes.filter((e) => e.name === "projects.tree").at(-1)?.payload;
      const workerRowAfterStatus = treeAfterStatus?.projects
        ?.find((p) => p.root === fs.realpathSync(projectDir))
        ?.workers?.find((w) => w.id === "ucode:a1b2c3d4");
      expect(workerRowAfterStatus).toMatchObject({ model: "gpt-6.2-sol", thinking_level: "high" });
      await waitForEnvelope(() => workerSends.some(req => req.message === "status ping"));
      expect(workerSends.find(req => req.message === "status ping").steer_task_run_id).toBe("current");
      const workerId = "ucode:a1b2c3d4";
      workerSocket.write(`${JSON.stringify({
        type: "bus", data: { event: "agent_surface", publisher: workerId, data: { surface: {
          type: "interaction", interaction: {
            id: "choice-1", kind: "choice", prompt: "Choose an option",
            options: [{ key: "denied-choice", label: "Try one" }, { key: "retry", label: "Try another" }],
          },
        } } },
      })}\n`);
      await waitForEnvelope(e => e.name === "worker.view.frame" && e.payload.pending_interaction?.id === "choice-1");
      const answerWorker = async (requestId, input) => {
        client.write(encodeMessage(createEnvelope({
          kind: "command", name: "multi.raw", requestId,
          payload: { agent_id: workerId, input, submit: true, force_send: true, interaction_id: "choice-1" },
        })));
        return (await waitForEnvelope(e => e.kind === "result" && e.request_id === requestId)).payload;
      };
      expect(await answerWorker("choice-rejected", "denied-choice")).toMatchObject({ ok: false, error: "Worker unavailable" });
      expect(envelopes.filter(e => e.name === "worker.view.frame").at(-1).payload.pending_interaction.id).toBe("choice-1");
      expect(await answerWorker("choice-accepted", "retry")).toMatchObject({ ok: true, interaction_id: "choice-1" });
      expect(await answerWorker("choice-stale", "retry")).toMatchObject({ ok: false });
      const answers = workerSends.filter(req => req.message === "retry");
      expect(answers).toHaveLength(1);
      expect(answers[0]).not.toHaveProperty("steer_task_run_id");
      expect(cancelWorker).not.toHaveBeenCalled();
      client.write(encodeMessage(createEnvelope({
        kind: "command", name: "multi.cancel", requestId: "explicit-worker-stop", payload: { agent_id: "ucode:a1b2c3d4" },
      })));
      await waitForEnvelope(e => e.request_id === "explicit-worker-stop");
      expect(cancelWorker).toHaveBeenCalledTimes(1);

      // Clear internal worker & clear ufoo main conversation
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "worker.clear",
        requestId: "cmd-wclear",
        payload: { agent_id: "ucode:a1b2c3d4" },
      })));
      const wClearRes = await waitForEnvelope((e) => e.kind === "result" && e.request_id === "cmd-wclear");
      expect(wClearRes?.payload?.ok).toBe(true);
      const clearedFrame = envelopes.filter((e) => e.name === "worker.view.frame" && e.payload.agent_id === "ucode:a1b2c3d4").at(-1);
      expect(clearedFrame?.payload?.entries).toEqual([]);

      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "chat.clear",
        requestId: "cmd-cclear",
        payload: {},
      })));
      const cClearRes = await waitForEnvelope((e) => e.kind === "result" && e.request_id === "cmd-cclear");
      expect(cClearRes?.payload?.ok).toBe(true);
      expect(String(cClearRes?.payload?.conversation_id || "")).toMatch(/^main-/);
      expect(envelopes.some((e) => e.name === "transcript.reset" && Array.isArray(e.payload.entries) && e.payload.entries.length === 0)).toBe(true);

      const latestTree = () => envelopes.filter((e) => e.name === "projects.tree").at(-1).payload;
      let archiveSeq = 0;
      const archiveCommand = async (name, payload) => {
        const reqId = `${name}-${++archiveSeq}`;
        client.write(encodeMessage(createEnvelope({ kind: "command", name, requestId: reqId, payload })));
        const result = await waitForEnvelope((e) => e.kind === "result" && e.request_id === reqId);
        expect(result.payload).toMatchObject({ ok: true });
      };
      const root = fs.realpathSync(projectDir);
      // Rename & Pin before Archive / Unarchive / Delete
      await archiveCommand("session.rename", { root, session_id: "cursor:99887766", label: "Auth Review" });
      expect(latestTree().projects.find((p) => p.root === root).workers.find((w) => w.id === "cursor:99887766")?.label).toBe("Auth Review");

      await archiveCommand("session.pin", { root, session_id: "cursor:99887766", pinned: true });
      const pinnedWorkers = latestTree().projects.find((p) => p.root === root).workers;
      expect(pinnedWorkers[0].id).toBe("cursor:99887766");
      expect(pinnedWorkers[0].pinned).toBe(true);

      // Simulate a new saved turn on ucode:a1b2c3d4 after worker.clear so archiving preserves it as recoverable
      updateAgentsData(getUfooPaths(projectDir).agentsFile, (agentsData) => {
        if (agentsData.agents["ucode:a1b2c3d4"]) {
          agentsData.agents["ucode:a1b2c3d4"].provider_session_id = "ucode-sess-after-clear";
        }
      });

      await archiveCommand("session.archive", { root, session_id: "ucode:a1b2c3d4" });
      expect(latestTree().stage_target.kind).toBe("project_main");

      // Submitting to ufoo main immediately enters busy loading state
      const statusCountBeforeMain = envelopes.filter((e) => e.name === "status.set").length;
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "input.submit",
        requestId: "cmd-main-prompt",
        payload: { text: "check status", target_agent: "", input_target: "main" },
      })));
      const mainSubmitRes = await waitForEnvelope((e) => e.kind === "result" && e.request_id === "cmd-main-prompt");
      expect(mainSubmitRes?.payload?.ok).toBe(true);
      const busyStatusEvents = envelopes.filter((e) => e.name === "status.set").slice(statusCountBeforeMain);
      expect(busyStatusEvents.some((e) => e.payload?.busy === true)).toBe(true);
      const imageEvent = await waitForEnvelope(e => e.name === "tool.result" && e.payload.tool_name === "generate_image");
      expect(imageEvent.payload.generated_image).toEqual(image);
      const history = require("../../../src/app/chat/historyStore").loadChatHistory(root);
      const restored = require("../../../src/ui/desktopUiHost").rawHistoryToEntries(history);
      expect(restored.filter(e => e.generated_image)).toEqual([
        expect.objectContaining({ tool_name: "generate_image", tool_status: "done", generated_image: image }),
      ]);
      expect(latestTree().projects.find((p) => p.root === root).workers.map((w) => w.id)).not.toContain("ucode:a1b2c3d4");
      expect(latestTree().projects.find((p) => p.root === root).archived.map((a) => a.id)).toContain("ucode:a1b2c3d4");

      await archiveCommand("session.unarchive", { root, session_id: "ucode:a1b2c3d4", resume: false });
      expect(latestTree().projects.find((p) => p.root === root).archived.map((a) => a.id)).not.toContain("ucode:a1b2c3d4");

      await archiveCommand("session.delete", { root, session_id: "ucode:a1b2c3d4" });
      expect(latestTree().projects.find((p) => p.root === root).workers.map((w) => w.id)).not.toContain("ucode:a1b2c3d4");
      expect(latestTree().projects.find((p) => p.root === root).archived.map((a) => a.id)).not.toContain("ucode:a1b2c3d4");

      // Archiving an unrecoverable session (no provider_session_id) hides it without leaving a dead entry in archived
      await archiveCommand("session.archive", { root, session_id: "cursor:99887766" });
      expect(latestTree().projects.find((p) => p.root === root).workers.map((w) => w.id)).not.toContain("cursor:99887766");
      expect(latestTree().projects.find((p) => p.root === root).archived.map((a) => a.id)).not.toContain("cursor:99887766");

      await archiveCommand("project.pin", { root, pinned: true });
      expect(latestTree().projects.find(p => p.root === root).pinned).toBe(true);
      await archiveCommand("project.pin", { root, pinned: false });
      expect(latestTree().projects.find(p => p.root === root).pinned).toBe(false);
      await archiveCommand("project.pin", { root, pinned: true });
      await archiveCommand("project.archive", { root });
      expect(latestTree().scope).toBe("controller");
      expect(latestTree().projects.some((p) => p.root === root)).toBe(false);

      await archiveCommand("project.add", { root });
      expect(latestTree().projects.some((p) => p.root === root)).toBe(true);

      expect(latestTree().projects.find(p => p.root === root).pinned).toBe(true);
      await archiveCommand("project.delete", { root });
      expect(latestTree().projects.some((p) => p.root === root)).toBe(false);
      expect(fs.existsSync(getUfooPaths(root).ufooDir)).toBe(true);
      await archiveCommand("project.add", { root });
      expect(latestTree().projects.find(p => p.root === root).pinned).toBe(false);

      // Switching to another project with agent_id: "main" must land directly on project_main on first click
      const secondProjectDir = path.join(tmp, "second-proj");
      fs.mkdirSync(secondProjectDir, { recursive: true });
      const secondRoot = fs.realpathSync(secondProjectDir);
      const beforeCount = envelopes.length;
      await archiveCommand("worker.focus_view", { root: secondRoot, agent_id: "main" });
      const afterEvents = envelopes.slice(beforeCount);
      const switchedSnap = [...afterEvents].reverse().find((m) => m.name === "app.snapshot");
      expect(switchedSnap).toBeTruthy();
      expect(switchedSnap.payload.active_root).toBe(secondRoot);
      expect(switchedSnap.payload.stage_target).toEqual({ kind: "project_main", agentId: "" });
      expect(afterEvents.some((m) => m.name === "worker.view.frame" && m.payload?.agent_id === "main")).toBe(false);

      client.destroy();
    } finally {
      if (prevControllerEnv === undefined) delete process.env.UFOO_GLOBAL_CONTROLLER_ROOT;
      else process.env.UFOO_GLOBAL_CONTROLLER_ROOT = prevControllerEnv;
      cancelWorker.mockRestore();
      if (hostHandle) await hostHandle.close();
      await new Promise((resolve) => fakeDaemon.close(resolve));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30000);

  test("taskControl configure RPC and SDK threads support live model, thinking, and permission updates", async () => {
    const tmp = makeTempDir("ufoo-wctl-");
    const { startTaskControlServer, configureInternalAgent, clearInternalAgent } = require("../../../src/agents/internal/taskControl");
    const { CodexSdkThread } = require("../../../src/agents/providers/codexThreadProvider");
    const { ClaudeApiThread } = require("../../../src/agents/providers/claudeThreadProvider");
    const { getUfooPaths } = require("../../../src/coordination/state/paths");

    const ufooPaths = getUfooPaths(tmp);
    saveAgentsData(ufooPaths.agentsFile, {
      agents: {
        "claude:test1": {
          status: "active",
          pid: process.pid,
          agent_type: "claude",
          launch_mode: "internal",
        },
      },
    });

    const applied = [];
    let clearedCount = 0;
    const server = await startTaskControlServer(tmp, "claude:test1", {
      cancel: () => ({ ok: true, cancelled: false }),
      async configure(patch) {
        applied.push(patch);
        return { ok: true, ...patch };
      },
      async clear() {
        clearedCount += 1;
        return { ok: true, cleared: true, cleared_surface: true };
      },
    });
    try {
      const res = await configureInternalAgent(tmp, "claude:test1", {
        model: "claude-opus-4-6",
        thinking_level: "max",
        permission_mode: "full_access",
      });
      expect(res).toMatchObject({ ok: true, model: "claude-opus-4-6", thinking_level: "max", permission_mode: "full_access" });
      expect(applied).toHaveLength(1);

      const clearRes = await clearInternalAgent(tmp, "claude:test1");
      expect(clearRes).toMatchObject({ ok: true, cleared: true, cleared_surface: true });
      expect(clearedCount).toBe(1);

      const codexThread = new CodexSdkThread({ model: "gpt-5-codex", permissionMode: "auto_edit" });
      codexThread.sdkThread = { fake: true };
      const codexRes = codexThread.configure({ model: "gpt-5.4", thinkingLevel: "xhigh", permissionMode: "supervised" });
      expect(codexRes).toMatchObject({ modelProvider: "codex-cli", model: "gpt-5.4", thinkingLevel: "xhigh", permissionMode: "supervised" });
      expect(codexThread.sdkThread).toBeNull();

      // Cross-provider live switch on Codex harness resets sdk client & session id
      codexThread.codexClient = { fakeClient: true };
      codexThread.id = "old-codex-thread";
      const codexBridged = codexThread.configure({
        modelProvider: "claude-cli",
        model: "claude-opus-5-5",
        thinkingLevel: "high",
        codexOptions: { baseUrl: "http://127.0.0.1:41234/responses/claude-cli/v1", apiKey: "tok" },
      });
      expect(codexBridged).toMatchObject({ modelProvider: "claude-cli", model: "claude-opus-5-5", thinkingLevel: "high" });
      expect(codexThread.codexClient).toBeNull();
      expect(codexThread.id).toBe("");
      expect(codexThread.codexOptions.baseUrl).toBe("http://127.0.0.1:41234/responses/claude-cli/v1");

      const claudeThread = new ClaudeApiThread({ model: "claude-sonnet-4-6", permissionMode: "auto_edit" });
      const claudeRes = claudeThread.configure({ model: "claude-opus-4-6", thinkingLevel: "high", permissionMode: "full_access" });
      expect(claudeRes).toMatchObject({ modelProvider: "claude-cli", model: "claude-opus-4-6", thinkingLevel: "high", permissionMode: "full_access" });
      expect(claudeThread.agentOptions.effort).toBe("high");

      // Cross-provider live switch on Claude harness injects proxy env & clears prior session id
      claudeThread.id = "old-claude-session";
      const claudeBridged = claudeThread.configure({
        modelProvider: "agy-cli",
        model: "gemini-4-carbon-high",
        thinkingLevel: "xhigh",
        env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:41234/anthropic/agy-cli", ANTHROPIC_AUTH_TOKEN: "tok" },
      });
      expect(claudeBridged).toMatchObject({ modelProvider: "agy-cli", model: "gemini-4-carbon-high", thinkingLevel: "xhigh" });
      expect(claudeThread.id).toBe("");
      expect(claudeThread.agentOptions.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:41234/anthropic/agy-cli");
    } finally {
      await server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15000);

  test("resolves historical inactive speaker brands and strips redundant provider activity_detail subtitles", () => {
    const {
      buildProjectSpeakerIndex,
      rawHistoryToEntries,
      sanitizeUiActivityDetail,
    } = require("../../../src/ui/desktopUiHost");
    const tmp = makeTempDir("ufoo-speaker-");
    const projectDir = path.join(tmp, "Neptune");
    fs.mkdirSync(projectDir, { recursive: true });
    saveAgentsData(getUfooPaths(projectDir).agentsFile, {
      schema_version: 1,
      agents: {
        "codex:db12e17d": {
          agent_type: "codex",
          nickname: "neptune-architect",
          scoped_nickname: "neptune-architect",
          status: "inactive",
          group_member_id: "architect",
          last_seen: "2026-11-26T15:08:54.125Z",
        },
      },
    });
    try {
      const index = buildProjectSpeakerIndex(projectDir);
      const entries = rawHistoryToEntries(
        [{ type: "system", text: "architect · 复核新增最高风险", meta: { speaker: "" } }],
        index
      );
      expect(entries[0]).toMatchObject({
        sender_id: "codex:db12e17d",
        sender_type: "codex",
      });

      expect(sanitizeUiActivityDetail("agy-cli")).toBe("");
      expect(sanitizeUiActivityDetail("codex-cli")).toBe("");
      expect(sanitizeUiActivityDetail("claude-cli")).toBe("");
      expect(sanitizeUiActivityDetail("ucode")).toBe("");
      expect(sanitizeUiActivityDetail("runner")).toBe("");
      expect(sanitizeUiActivityDetail("Editing cache.js")).toBe("Editing cache.js");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("session.delete preserves worktrees shared by other group members and workspace.worktree.remove refuses active/dirty worktrees", async () => {
    const { spawnSync } = require("child_process");
    const tmp = makeTempDir("ufoo-shared-wt-");
    const projectDir = path.join(tmp, "repo");
    fs.mkdirSync(projectDir, { recursive: true });
    const git = (cwd, args) => {
      const r = spawnSync("git", args, { cwd, encoding: "utf8" });
      if (r.status !== 0) throw new Error(r.stderr);
    };
    git(projectDir, ["init"]);
    git(projectDir, ["config", "user.email", "test@ufoo.dev"]);
    git(projectDir, ["config", "user.name", "ufoo test"]);
    fs.writeFileSync(path.join(projectDir, "a.txt"), "hello\n", "utf8");
    git(projectDir, ["add", "a.txt"]);
    git(projectDir, ["commit", "-m", "init"]);

    const sharedWt = path.join(getUfooPaths(projectDir).worktreesDir, "group-shared");
    fs.mkdirSync(path.dirname(sharedWt), { recursive: true });
    git(projectDir, ["worktree", "add", "-b", "ufoo/group-shared", sharedWt, "HEAD"]);

    saveAgentsData(getUfooPaths(projectDir).agentsFile, {
      schema_version: 1,
      agents: {
        "codex:m1": {
          agent_type: "codex",
          nickname: "architect",
          status: "inactive",
          launch_mode: "internal",
          worktree_root: sharedWt,
          worktree_branch: "ufoo/group-shared",
          group_id: "g1",
        },
        "codex:m2": {
          agent_type: "codex",
          nickname: "builder",
          status: "active",
          pid: process.pid,
          launch_mode: "internal",
          worktree_root: sharedWt,
          worktree_branch: "ufoo/group-shared",
          group_id: "g1",
        },
      },
    });

    const daemonSock = path.join(tmp, "ufoo.sock");
    const fakeDaemon = net.createServer((socket) => {
      socket.on("error", () => {});
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() || "";
        for (const line of lines.filter(Boolean)) {
          const req = JSON.parse(line);
          if (req.type === "status") {
            socket.write(`${JSON.stringify({
              type: "status",
              data: {
                projectRoot: projectDir,
                active: ["codex:m2"],
                active_meta: [{
                  id: "codex:m2",
                  nickname: "builder",
                  agent_type: "codex",
                  launch_mode: "internal",
                  worktree_root: sharedWt,
                  worktree_branch: "ufoo/group-shared",
                  group_id: "g1",
                }],
              },
            })}\n`);
          } else if (req.type === "list_recoverable_agents") {
            socket.write(`${JSON.stringify({ type: "response", data: { recoverable: { recoverable: [], groups: [] } } })}\n`);
          }
        }
      });
    });
    await new Promise((resolve) => fakeDaemon.listen(daemonSock, resolve));

    const controllerDir = path.join(tmp, "controller");
    const prevControllerEnv = process.env.UFOO_GLOBAL_CONTROLLER_ROOT;
    process.env.UFOO_GLOBAL_CONTROLLER_ROOT = controllerDir;
    linkControllerDaemonSock(controllerDir, daemonSock);
    const uiSock = path.join(tmp, "ui.sock");
    const handoffSock = path.join(tmp, "handoff.sock");
    let hostHandle = null;
    try {
      hostHandle = await startDesktopUiHost({
        controllerRoot: controllerDir,
        initialProjectRoot: projectDir,
        socketPath: uiSock,
        authToken: "wt-secret",
        handoffSocketPath: handoffSock,
        isRunning: () => true,
        startDaemon: () => {},
      });
      const client = net.createConnection(uiSock);
      client.on("error", () => {});
      await new Promise((resolve) => client.once("connect", resolve));
      const envelopes = [];
      let rawBuf = "";
      client.on("data", (chunk) => {
        rawBuf += chunk.toString("utf8");
        const lines = rawBuf.split("\n");
        rawBuf = lines.pop() || "";
        for (const line of lines.filter(Boolean)) envelopes.push(JSON.parse(line));
      });
      const waitFor = (pred, timeoutMs = 4000) => new Promise((resolve, reject) => {
        const start = Date.now();
        const tick = () => {
          const hit = envelopes.find(pred);
          if (hit) return resolve(hit);
          if (Date.now() - start > timeoutMs) return reject(new Error("timeout"));
          setTimeout(tick, 20);
        };
        tick();
      });
      client.write(encodeMessage(createEnvelope({ kind: "hello", name: "hello", payload: { auth_token: "wt-secret" } })));
      await waitFor((e) => e.kind === "welcome");

      // Deleting codex:m1 must NOT remove sharedWt because codex:m2 still uses it
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "session.delete",
        requestId: "cmd-del-m1",
        payload: { root: projectDir, session_id: "codex:m1" },
      })));
      const delRes = await waitFor((e) => e.kind === "result" && e.request_id === "cmd-del-m1");
      expect(delRes.payload.ok).toBe(true);
      expect(delRes.payload.worktree_removed).toBe(false);
      expect(delRes.payload.worktree_shared_by).toContain("builder");
      expect(fs.existsSync(sharedWt)).toBe(true);

      // Direct workspace.worktree.remove must refuse while codex:m2 is active
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "workspace.worktree.remove",
        requestId: "cmd-rm-inuse",
        payload: { projectRoot: projectDir, worktreePath: sharedWt, force: true },
      })));
      const inUseRes = await waitFor((e) => e.kind === "result" && e.request_id === "cmd-rm-inuse");
      expect(inUseRes.payload.ok).toBe(false);
      expect(inUseRes.payload.in_use).toBe(true);
      expect(fs.existsSync(sharedWt)).toBe(true);

      client.destroy();
    } finally {
      if (prevControllerEnv === undefined) delete process.env.UFOO_GLOBAL_CONTROLLER_ROOT;
      else process.env.UFOO_GLOBAL_CONTROLLER_ROOT = prevControllerEnv;
      if (hostHandle) await hostHandle.close();
      await new Promise((resolve) => fakeDaemon.close(resolve));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15000);

  test("rawHistoryToEntries strips @target from direct user sends, populates target metadata, and deduplicates legacy ufoo bus echo", () => {
    const { rawHistoryToEntries } = require("../../../src/ui/desktopUiHost");
    const speakerIndex = new Map([
      ["ufoo", { id: "ufoo-agent", type: "ufoo" }],
      ["ucode-5", { id: "ucode:5", type: "ucode", label: "ucode-5" }],
      ["ucode:5", { id: "ucode:5", type: "ucode", label: "ucode-5" }],
    ]);

    const entries = rawHistoryToEntries([
      { kind: "user", text: "› @ucode-5 再试下 应该可以读了" },
      { kind: "bus", text: "ufoo · 再试下 应该可以读了" },
      { kind: "user", text: "› @Override is a Kotlin annotation" },
    ], speakerIndex);

    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      kind: "user",
      text: "再试下 应该可以读了",
      target_id: "ucode:5",
      target_label: "ucode-5",
      target_type: "ucode",
    });
    expect(entries[1]).toMatchObject({
      kind: "user",
      text: "› @Override is a Kotlin annotation",
    });
    expect(entries[1].target_label).toBeUndefined();
  });

  test("queues follow-ups while main ufoo is busy instead of injecting into transcript, supports remove/clear, and auto-drains on task.completed", async () => {
    const tmp = makeTempDir("ufoo-queue-host-");
    const controllerDir = path.join(tmp, "controller");
    const projectDir = path.join(tmp, "demo-proj");
    fs.mkdirSync(controllerDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    const uiSock = path.join(tmp, "ui.sock");
    const handoffSock = path.join(tmp, "handoff.sock");
    const daemonSock = path.join(tmp, "daemon.sock");
    const daemonSockets = new Set();
    const receivedPrompts = [];
    const cancellations = [];
    const insertions = [];

    const fakeDaemon = net.createServer((sock) => {
      daemonSockets.add(sock);
      sock.on("error", error => {
        if (!["EPIPE", "ECONNRESET"].includes(error.code)) throw error;
      });
      sock.on("close", () => daemonSockets.delete(sock));
      let buf = "";
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() || "";
        for (const line of lines.filter(Boolean)) {
          const req = JSON.parse(line);
          if (req.type === "status") {
            sock.write(`${JSON.stringify({
              type: "status",
              data: { agents: {}, activeCount: 0, cron: { tasks: [] } },
            })}\n`);
          } else if (req.type === "agent_runtime" && req.operation === "cancel") {
            cancellations.push(req.task_run_id);
          } else if (req.type === "prompt" && req.request_meta?.steer_task_run_id) {
            insertions.push(req);
            sock.write(`${JSON.stringify({ type: "response", data: { runtime: { steering: true, taskRunId: "run-1" } } })}\n`);
          } else if (req.type === "prompt") {
            receivedPrompts.push(req);
            const runId = `run-${receivedPrompts.length}`;
            sock.write(`${JSON.stringify({
              type: "runtime_event",
              data: {
                type: "task.started",
                agentId: "ufoo-agent",
                projectRoot: projectDir,
                sessionId: "main-default",
                sequence: receivedPrompts.length * 10 + 1,
                taskRunId: runId,
              },
            })}\n`);
          }
        }
      });
    });
    await new Promise((resolve) => fakeDaemon.listen(daemonSock, resolve));

    const prevControllerEnv = process.env.UFOO_GLOBAL_CONTROLLER_ROOT;
    process.env.UFOO_GLOBAL_CONTROLLER_ROOT = controllerDir;
    let hostHandle = null;
    try {
      linkControllerDaemonSock(controllerDir, daemonSock);

      hostHandle = await startDesktopUiHost({
        controllerRoot: controllerDir,
        initialProjectRoot: projectDir,
        socketPath: uiSock,
        authToken: "queue-secret",
        handoffSocketPath: handoffSock,
        isRunning: () => true,
        stopDaemon: () => {},
        startDaemon: () => {},
      });

      const client = net.createConnection(uiSock);
      client.on("error", () => {});
      await new Promise((resolve) => client.once("connect", resolve));
      const envelopes = [];
      let rawBuf = "";
      client.on("data", (chunk) => {
        rawBuf += chunk.toString("utf8");
        const lines = rawBuf.split("\n");
        rawBuf = lines.pop() || "";
        for (const line of lines.filter(Boolean)) envelopes.push(JSON.parse(line));
      });
      const waitFor = (pred, timeoutMs = 4000) => new Promise((resolve, reject) => {
        const start = Date.now();
        const tick = () => {
          const hit = envelopes.find(pred);
          if (hit) return resolve(hit);
          if (Date.now() - start > timeoutMs) return reject(new Error("timeout"));
          setTimeout(tick, 20);
        };
        tick();
      });

      client.write(encodeMessage(createEnvelope({ kind: "hello", name: "hello", payload: { auth_token: "queue-secret" } })));
      await waitFor((e) => e.kind === "welcome");

      // Select demo project
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "worker.focus_view",
        requestId: "sel-1",
        payload: { root: projectDir, agent_id: "main" },
      })));
      const selected = await waitFor((e) => e.kind === "result" && e.request_id === "sel-1");
      expect(selected.payload.ok).toBe(true);

      // 1. First prompt dispatches immediately while idle
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "input.submit",
        requestId: "sub-1",
        payload: { text: "First task" },
      })));
      const res1 = await waitFor((e) => e.kind === "result" && e.request_id === "sub-1");
      expect(res1.payload.routed).toBe("submit");
      await waitFor(() => receivedPrompts.length === 1);

      // 2. Follow-ups while busy MUST queue instead of injecting into transcript or dispatching PROMPT
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "input.submit",
        requestId: "sub-2",
        payload: { text: "Queued second" },
      })));
      const res2 = await waitFor((e) => e.kind === "result" && e.request_id === "sub-2");
      expect(res2.payload.routed).toBe("queued");
      expect(res2.payload.queued).toBe(true);

      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "input.submit",
        requestId: "sub-3",
        payload: { text: "Queued third" },
      })));
      const res3 = await waitFor((e) => e.kind === "result" && e.request_id === "sub-3");
      expect(res3.payload.routed).toBe("queued");

      expect(receivedPrompts).toHaveLength(1);
      const userTranscriptsBefore = envelopes.filter(
        (e) => e.name === "transcript.append" && e.payload?.kind === "user"
      );
      expect(userTranscriptsBefore.some((e) => e.payload.text.includes("Queued second"))).toBe(false);
      expect(userTranscriptsBefore.some((e) => e.payload.text.includes("Queued third"))).toBe(false);

      // 3. Remove "Queued second" cleanly (Edit/Remove flow)
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "queue.remove",
        requestId: "rm-2",
        payload: { scope: "main", id: res2.payload.queue_id },
      })));
      const rmRes = await waitFor((e) => e.kind === "result" && e.request_id === "rm-2");
      expect(rmRes.payload.ok).toBe(true);
      expect(rmRes.payload.removed?.text).toBe("Queued second");

      // Both shortcuts address the live turn, without tearing down the stream
      // or pulling an ordinary Enter message out of the local queue.
      const send = async (name, requestId, payload) => {
        client.write(encodeMessage(createEnvelope({ kind: "command", name, requestId, payload })));
        return (await waitFor(e => e.kind === "result" && e.request_id === requestId)).payload;
      };
      const runtimeEvent = (type, sequence, text) => {
        for (const sock of daemonSockets) sock.write(`${JSON.stringify({
          type: "runtime_event", data: { type, sequence, text, agentId: "ufoo-agent", projectRoot: projectDir,
            sessionId: "main-default", taskRunId: "run-1" },
        })}\n`);
      };
      runtimeEvent("message.delta", 12, "Working");
      const firstText = await waitFor(e => e.name === "stream.delta" && e.payload.text === "Working");
      const beforeInsert = envelopes.length;
      await send("input.submit", "force", { text: "Correction", force_send: true });
      const picked = await send("input.submit", "pick", { text: "Insert from tray" });
      await send("agent.select", "change-target", { agent_id: "ucode:other" });
      await send("queue.send_now", "promote", { scope: "main", id: picked.queue_id });
      await waitFor(() => insertions.length === 2);
      expect(insertions.map(req => [req.request_meta.steer_task_run_id, req.text]))
        .toEqual([["run-1", "Correction"], ["run-1", "Insert from tray"]]);
      expect(cancellations).toEqual([]);
      expect(envelopes.slice(beforeInsert).some(e => e.name === "stream.done")).toBe(false);
      expect(receivedPrompts).toHaveLength(1);
      runtimeEvent("input.applied", 13);
      runtimeEvent("message.delta", 14, "Revised");
      const revised = await waitFor(e => e.name === "stream.delta" && e.payload.text === "Revised");
      expect(revised.payload.id).not.toBe(firstText.payload.id);
      expect(envelopes.slice(beforeInsert).filter(e => e.name === "stream.done").map(e => e.payload))
        .toEqual([{ id: firstText.payload.id, continuing: true }]);
      expect(envelopes.slice(beforeInsert).some(e => e.name === "status.set" && e.payload.busy === false)).toBe(false);

      // 4. Completing turn 1 automatically drains "Queued third" into PROMPT and transcript
      for (const sock of daemonSockets) {
        sock.write(`${JSON.stringify({
          type: "runtime_event",
          data: {
            type: "task.completed",
            agentId: "ufoo-agent",
            projectRoot: projectDir,
            sessionId: "main-default",
            sequence: 15,
            taskRunId: "run-1",
            result: { text: "First done" },
          },
        })}\n`);
      }

      await waitFor(() => receivedPrompts.length === 2, 4000);
      expect(receivedPrompts[1].text).toBe("Queued third");
      const drainedTranscript = await waitFor(
        (e) => e.name === "transcript.append" && e.payload?.kind === "user" && e.payload.text.includes("Queued third"),
        4000
      );
      expect(drainedTranscript).toBeTruthy();
      await send("task.cancel", "stop", {});
      await waitFor(() => cancellations.length === 1);
      expect(cancellations).toEqual(["run-2"]);

      client.destroy();
    } finally {
      if (prevControllerEnv === undefined) delete process.env.UFOO_GLOBAL_CONTROLLER_ROOT;
      else process.env.UFOO_GLOBAL_CONTROLLER_ROOT = prevControllerEnv;
      if (hostHandle) await hostHandle.close();
      await new Promise((resolve) => fakeDaemon.close(resolve));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15000);

  test("switching projects never blanks live workers even if daemon STATUS is delayed", async () => {
    const tmp = makeTempDir("ufoo-dswitch-");
    const projectA = path.join(tmp, "proj-a");
    const projectB = path.join(tmp, "proj-b");
    fs.mkdirSync(projectA, { recursive: true });
    fs.mkdirSync(projectB, { recursive: true });
    ensureProject(projectA);
    ensureProject(projectB);
    saveAgentsData(getUfooPaths(projectA).agentsFile, {
      schema_version: 1,
      agents: {},
    });
    saveAgentsData(getUfooPaths(projectB).agentsFile, {
      schema_version: 1,
      agents: {
        "ucode:7988e2ff": {
          agent_type: "ucode",
          nickname: "ucode-3",
          status: "active",
          launch_mode: "internal",
          pid: process.pid,
          activity_state: "working",
        },
      },
    });

    const daemonSock = path.join(tmp, "daemon.sock");
    const pendingTimers = new Set();
    const realB = fs.realpathSync(projectB);
    const fakeDaemon = net.createServer((socket) => {
      socket.on("error", () => {});
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const req = JSON.parse(line);
          if (req.type === "status") {
            const targetRoot = req.project_root || projectA;
            // Deliberately delay STATUS for projectB (simulating a busy daemon)
            const delayMs = targetRoot === realB ? 350 : 0;
            const timer = setTimeout(() => {
              pendingTimers.delete(timer);
              if (socket.destroyed || !socket.writable) return;
              const isB = targetRoot === realB;
              try {
                socket.write(`${JSON.stringify({
                  type: "status",
                  data: {
                    projectRoot: targetRoot,
                    active: isB ? ["ucode:7988e2ff"] : [],
                    active_meta: isB
                      ? [{
                          id: "ucode:7988e2ff",
                          nickname: "ucode-3",
                          agent_type: "ucode",
                          launch_mode: "internal",
                          activity_state: "working",
                        }]
                      : [],
                  },
                })}\n`);
              } catch {
                // ignore closed test socket
              }
            }, delayMs);
            pendingTimers.add(timer);
          } else if (req.type === "list_recoverable_agents") {
            try {
              socket.write(`${JSON.stringify({
                type: "response",
                data: { recoverable: { recoverable: [], groups: [] } },
              })}\n`);
            } catch {
              // ignore closed test socket
            }
          }
        }
      });
    });
    await new Promise((resolve) => fakeDaemon.listen(daemonSock, resolve));

    const controllerDir = path.join(tmp, "controller");
    const uiSock = path.join(tmp, "ui.sock");
    const prevControllerEnv = process.env.UFOO_GLOBAL_CONTROLLER_ROOT;
    process.env.UFOO_GLOBAL_CONTROLLER_ROOT = controllerDir;
    linkControllerDaemonSock(controllerDir, daemonSock);

    let hostHandle = null;
    try {
      hostHandle = await startDesktopUiHost({
        controllerRoot: controllerDir,
        initialProjectRoot: projectA,
        socketPath: uiSock,
        authToken: "switch-token-1234",
        enableHandoffServer: false,
        enableRemoteBridge: false,
        isRunning: () => true,
        startDaemon: () => {},
      });

      const envelopes = [];
      const client = net.createConnection(uiSock);
      client.on("error", () => {});
      await new Promise((resolve) => client.once("connect", resolve));
      let buffer = "";
      client.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        let idx;
        while ((idx = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          const decoded = decodeMessage(line);
          if (decoded.ok) envelopes.push(decoded.envelope);
        }
      });
      const waitFor = async (pred, timeoutMs = 3000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const hit = envelopes.find(pred);
          if (hit) return hit;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error("Timed out waiting for envelope");
      };

      client.write(encodeMessage(createEnvelope({
        kind: "hello",
        payload: { auth_token: "switch-token-1234", capabilities: [DESKTOP_HOST_CAPABILITY] },
      })));
      await waitFor((e) => e.name === "projects.tree");

      const startIdx = envelopes.length;
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "worker.focus_view",
        requestId: "switch-b",
        payload: { root: realB, agent_id: "ucode:7988e2ff" },
      })));
      const swRes = await waitFor((e) => e.kind === "result" && e.request_id === "switch-b");
      expect(swRes.payload.ok).toBe(true);

      // Wait until the delayed STATUS also arrives
      await new Promise((resolve) => setTimeout(resolve, 500));

      const treeEventsAfterSwitch = envelopes
        .slice(startIdx)
        .filter((e) => e.name === "projects.tree" || e.name === "app.snapshot");
      expect(treeEventsAfterSwitch.length).toBeGreaterThan(0);

      // Every single snapshot/tree emitted during and after the switch MUST include ucode:7988e2ff (zero flicker!)
      for (const env of treeEventsAfterSwitch) {
        const nodeB = (env.payload?.projects || []).find((p) => p.root === realB);
        expect(nodeB).toBeTruthy();
        expect((nodeB.workers || []).map((w) => w.id)).toContain("ucode:7988e2ff");
      }

      client.destroy();
    } finally {
      for (const timer of pendingTimers) clearTimeout(timer);
      pendingTimers.clear();
      if (prevControllerEnv === undefined) delete process.env.UFOO_GLOBAL_CONTROLLER_ROOT;
      else process.env.UFOO_GLOBAL_CONTROLLER_ROOT = prevControllerEnv;
      if (hostHandle) await hostHandle.close();
      await new Promise((resolve) => fakeDaemon.close(resolve));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15000);

  test("switching projects isolates main busy/thinking state per project without leaking pending state", async () => {
    const tmp = makeTempDir("ufoo-busy-iso-");
    const projectA = path.join(tmp, "proj-a");
    const projectB = path.join(tmp, "proj-b");
    fs.mkdirSync(projectA, { recursive: true });
    fs.mkdirSync(projectB, { recursive: true });
    const realA = fs.realpathSync(projectA);
    const realB = fs.realpathSync(projectB);

    ensureProject(realA, { explicitAdd: true, visibility: "active" });
    ensureProject(realB, { explicitAdd: true, visibility: "active" });
    saveAgentsData(getUfooPaths(realA).agentsFile, { schema_version: 1, agents: {} });
    saveAgentsData(getUfooPaths(realB).agentsFile, { schema_version: 1, agents: {} });

    // Seed project A's durable runtime snapshot with a running main task
    const snapFileA = path.join(getUfooPaths(realA).agentDir, "main", "runtimes", "main-default", "snapshot.json");
    fs.mkdirSync(path.dirname(snapFileA), { recursive: true });
    const taskStartIso = new Date(Date.now() - 4000).toISOString();
    fs.writeFileSync(snapFileA, JSON.stringify({
      tasks: {
        "run-a-1": {
          taskRunId: "run-a-1",
          status: "running",
          startedAt: taskStartIso,
        },
      },
    }), "utf8");

    const daemonSock = path.join(tmp, "daemon.sock");
    const fakeDaemon = net.createServer((socket) => {
      socket.on("error", (error) => {
        if (!["EPIPE", "ECONNRESET"].includes(error.code)) throw error;
      });
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let req;
          try { req = JSON.parse(line); } catch { continue; }
          const targetRoot = req.project_root || realA;
          if (req.type === "status") {
            socket.write(`${JSON.stringify({
              type: "status",
              data: { projectRoot: targetRoot, active: [], active_meta: [] },
            })}\n`);
          } else if (req.type === "prompt") {
            // Simulate a durable runtime turn still in flight (no final RESPONSE yet)
            socket.write(`${JSON.stringify({
              type: "runtime_event",
              data: {
                projectRoot: targetRoot,
                sessionId: "main-default",
                agentId: "ufoo-agent",
                taskRunId: "run-a-1",
                type: "task.started",
                sequence: 1,
                startedAt: taskStartIso,
              },
            })}\n`);
          } else if (req.type === "list_recoverable_agents") {
            socket.write(`${JSON.stringify({
              type: "response",
              data: { recoverable: { recoverable: [], groups: [] } },
            })}\n`);
          }
        }
      });
    });
    await new Promise((resolve) => fakeDaemon.listen(daemonSock, resolve));

    const controllerDir = path.join(tmp, "controller");
    const uiSock = path.join(tmp, "ui.sock");
    const prevControllerEnv = process.env.UFOO_GLOBAL_CONTROLLER_ROOT;
    process.env.UFOO_GLOBAL_CONTROLLER_ROOT = controllerDir;
    linkControllerDaemonSock(controllerDir, daemonSock);

    let hostHandle = null;
    try {
      hostHandle = await startDesktopUiHost({
        controllerRoot: controllerDir,
        initialProjectRoot: projectA,
        socketPath: uiSock,
        authToken: "busy-iso-token-1234",
        enableHandoffServer: false,
        enableRemoteBridge: false,
        isRunning: () => true,
        startDaemon: () => {},
        stopDaemon: () => {},
      });

      const envelopes = [];
      const client = net.createConnection(uiSock);
      client.on("error", () => {});
      await new Promise((resolve) => client.once("connect", resolve));
      let buffer = "";
      client.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        let idx;
        while ((idx = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          const decoded = decodeMessage(line);
          if (decoded.ok) envelopes.push(decoded.envelope);
        }
      });
      const waitFor = async (pred, timeoutMs = 3000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const hit = envelopes.find(pred);
          if (hit) return hit;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error("Timed out waiting for envelope");
      };

      client.write(encodeMessage(createEnvelope({
        kind: "hello",
        payload: { auth_token: "busy-iso-token-1234", capabilities: [DESKTOP_HOST_CAPABILITY] },
      })));
      await waitFor((e) => e.name === "app.snapshot");

      // Submit a prompt in project A so controller.session.pending + mainBusyByRoot are active
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "input.submit",
        requestId: "submit-a",
        payload: { text: "analyze project A", input_target: "main" },
      })));
      const submitRes = await waitFor((e) => e.kind === "result" && e.request_id === "submit-a");
      expect(submitRes.payload.ok).toBe(true);

      // Now switch to idle project B: B must NOT show busy/Thinking, while A stays mainBusy in the sidebar tree
      const beforeSwitchB = envelopes.length;
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "project.switch",
        requestId: "switch-to-b",
        payload: { root: realB },
      })));
      const swB = await waitFor((e) => e.kind === "result" && e.request_id === "switch-to-b");
      expect(swB.payload.ok).toBe(true);

      const snapB = envelopes.slice(beforeSwitchB).filter((e) => e.name === "app.snapshot").at(-1);
      expect(snapB?.payload?.active_root).toBe(realB);
      expect(snapB?.payload?.busy).toBe(false);
      expect(snapB?.payload?.status).toBe("ready");
      const nodeAInB = (snapB?.payload?.projects || []).find((p) => p.root === realA);
      const nodeBInB = (snapB?.payload?.projects || []).find((p) => p.root === realB);
      expect(nodeAInB?.mainBusy).toBe(true);
      expect(nodeBInB?.mainBusy).toBe(false);

      // Switch back to project A while still running: A must still be busy with its real started_at
      const beforeSwitchA1 = envelopes.length;
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "project.switch",
        requestId: "switch-back-a1",
        payload: { root: realA },
      })));
      await waitFor((e) => e.kind === "result" && e.request_id === "switch-back-a1");
      const snapA1 = envelopes.slice(beforeSwitchA1).filter((e) => e.name === "app.snapshot").at(-1);
      expect(snapA1?.payload?.active_root).toBe(realA);
      expect(snapA1?.payload?.busy).toBe(true);
      expect(snapA1?.payload?.status).toBe("Thinking…");
      expect(snapA1?.payload?.started_at).toBeGreaterThan(0);

      // Switch back to B, let A finish in the background on disk, then return to A
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "project.switch",
        requestId: "switch-to-b2",
        payload: { root: realB },
      })));
      await waitFor((e) => e.kind === "result" && e.request_id === "switch-to-b2");

      fs.writeFileSync(snapFileA, JSON.stringify({
        tasks: {
          "run-a-1": {
            taskRunId: "run-a-1",
            status: "completed",
            startedAt: taskStartIso,
            endedAt: new Date().toISOString(),
          },
        },
      }), "utf8");
      // Move past local submit grace window before verifying stale memory cleanup on switch back
      await new Promise((resolve) => setTimeout(resolve, 3100));

      const beforeSwitchA2 = envelopes.length;
      client.write(encodeMessage(createEnvelope({
        kind: "command",
        name: "project.switch",
        requestId: "switch-back-a2",
        payload: { root: realA },
      })));
      await waitFor((e) => e.kind === "result" && e.request_id === "switch-back-a2");
      const snapA2 = envelopes.slice(beforeSwitchA2).filter((e) => e.name === "app.snapshot").at(-1);
      expect(snapA2?.payload?.active_root).toBe(realA);
      expect(snapA2?.payload?.busy).toBe(false);
      expect(snapA2?.payload?.status).toBe("ready");

      client.destroy();
    } finally {
      if (prevControllerEnv === undefined) delete process.env.UFOO_GLOBAL_CONTROLLER_ROOT;
      else process.env.UFOO_GLOBAL_CONTROLLER_ROOT = prevControllerEnv;
      if (hostHandle) await hostHandle.close();
      await new Promise((resolve) => fakeDaemon.close(resolve));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 20000);

  test("resumed internal worker replays prior subscriber lineage history via previous_subscriber_ids and ucode runtime log", async () => {
    const tmp = makeTempDir("ufoo-lineage-");
    const { getUfooPaths } = require("../../../src/coordination/state/paths");
    const { resolveAgentLineageIds, readAgentSurfaceEvents } = require("../../../src/coordination/history/agentSurface");
    const { createAgentSurface } = require("../../../src/ui/agentSurface");

    try {
      const paths = getUfooPaths(tmp);
      fs.mkdirSync(path.dirname(paths.agentsFile), { recursive: true });
      fs.mkdirSync(paths.busEventsDir, { recursive: true });
      const runtimeDir = path.join(paths.ufooDir, "agent", "ucode", "runtimes", "ucode-sess-1");
      fs.mkdirSync(runtimeDir, { recursive: true });

      // Resumed worker metadata with new subscriber_id but same provider_session_id
      saveAgentsData(paths.agentsFile, {
        agents: {
          "ucode:new11111": {
            status: "active",
            pid: process.pid,
            agent_type: "ucode",
            nickname: "ucode-3",
            launch_mode: "internal",
            provider_session_id: "ucode-sess-1",
            previous_subscriber_id: "ucode:mid22222",
            previous_subscriber_ids: ["ucode:mid22222"],
          },
        },
      });

      // Earlier subscriber ID recorded in durable ucode runtime events.jsonl
      fs.writeFileSync(
        path.join(runtimeDir, "events.jsonl"),
        JSON.stringify({ agentId: "ucode:old00000", sessionId: "ucode-sess-1", type: "turn.started" }) + "\n",
        "utf8",
      );

      // Historical agent_surface events published under prior subscriber IDs
      const dayFile = path.join(paths.busEventsDir, "2026-11-27.jsonl");
      fs.writeFileSync(dayFile, [
        JSON.stringify({
          seq: 10,
          event: "agent_surface",
          publisher: "ucode:old00000",
          data: { subscriber: "ucode:old00000", surface: { type: "task_started", task_id: "t1", message: "Audit F04" } },
        }),
        JSON.stringify({
          seq: 11,
          event: "agent_surface",
          publisher: "ucode:mid22222",
          data: { subscriber: "ucode:mid22222", surface: { type: "text_delta", delta: "F04 fixed and verified." } },
        }),
      ].join("\n") + "\n", "utf8");

      const lineage = resolveAgentLineageIds(tmp, "ucode:new11111");
      expect(lineage).toEqual(expect.arrayContaining(["ucode:new11111", "ucode:mid22222", "ucode:old00000"]));

      const events = readAgentSurfaceEvents(tmp, lineage);
      expect(events).toHaveLength(2);
      const surface = createAgentSurface({ rawMarkdown: true });
      for (const evt of events) surface.accept(evt.data.surface);
      const snap = surface.snapshot();
      expect(snap.entries.map((e) => e.kind)).toEqual(["user", "assistant"]);
      expect(snap.entries[0].text).toContain("Audit F04");
      expect(snap.entries[1].text).toContain("F04 fixed and verified.");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
