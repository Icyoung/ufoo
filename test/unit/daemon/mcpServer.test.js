"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  buildToolList,
  createUfooMcpServer,
} = require("../../../src/runtime/daemon/mcpServer");
const { getUfooPaths } = require("../../../src/coordination/state/paths");
const { loadAgentsData, saveAgentsData } = require("../../../src/coordination/state/agentsStore");

const tempProjects = [];

function makeTempProject() {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-mcp-test-"));
  tempProjects.push(projectRoot);
  const paths = getUfooPaths(projectRoot);
  fs.mkdirSync(paths.busQueuesDir, { recursive: true });
  fs.mkdirSync(paths.busEventsDir, { recursive: true });
  fs.mkdirSync(paths.busLogsDir, { recursive: true });
  fs.mkdirSync(paths.busOffsetsDir, { recursive: true });
  fs.mkdirSync(paths.agentDir, { recursive: true });
  saveAgentsData(paths.agentsFile, {
    created_at: new Date().toISOString(),
    agents: {},
  });
  return projectRoot;
}

describe("ufoo global MCP server", () => {
  afterAll(() => {
    for (const projectRoot of tempProjects) {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("lists only global bridge tools and selected shared tools", () => {
    const tools = buildToolList();
    const names = tools.map((tool) => tool.name);
    expect(names).toContain("ufoo_mcp_status");
    expect(names).toContain("register_agent");
    expect(names).toContain("wait_for_message");
    expect(names).toContain("read_project_registry");
    expect(names).toContain("read_agent_trace");
    expect(names).toContain("dispatch_message");
    expect(names).not.toContain("launch_agent");
    expect(names).not.toContain("close_agent");
    expect(names).not.toContain("manage_cron");
    const registerAgentTool = tools.find((tool) => tool.name === "register_agent");
    expect(registerAgentTool.description)
      .toContain("no wrapper-provided UFOO_SUBSCRIBER_ID");
    expect(registerAgentTool.description).toContain("assigns the subscriber id and nickname");
    expect(registerAgentTool.description).toContain("cursor:<8-hex> and cursor-N");
    expect(registerAgentTool.inputSchema.properties.agent_type.description)
      .toContain("cursor");
    expect(registerAgentTool.inputSchema.required).toEqual(["project_root", "agent_type"]);
    expect(registerAgentTool.inputSchema.properties).not.toHaveProperty("session_id");
    expect(registerAgentTool.inputSchema.properties).not.toHaveProperty("nickname");
    expect(registerAgentTool.inputSchema.properties).not.toHaveProperty("scoped_nickname");
    expect(tools.find((tool) => tool.name === "update_agent_metadata").inputSchema.properties)
      .not.toHaveProperty("nickname");
    expect(tools.find((tool) => tool.name === "wait_for_message").inputSchema)
      .toMatchObject({
        required: ["project_root", "subscriber", "agent_handle"],
        properties: {
          after_seq: { minimum: 0 },
          timeout_seconds: {
            anyOf: [
              { const: 0 },
              { type: "number", minimum: 1, maximum: 270 },
            ],
            default: 0,
          },
        },
      });
  });

  test("handles initialize and tools/list JSON-RPC requests", async () => {
    const server = createUfooMcpServer({
      autoStart: false,
      validateProjectRoot: false,
    });

    const init = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    expect(init.result.serverInfo.name).toBe("ufoo-global-mcp");
    expect(init.result.capabilities.tools).toEqual({ listChanged: false });

    const listed = await server.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    expect(listed.result.tools.some((tool) => tool.name === "register_agent")).toBe(true);
  });
  test("exposes offline task observation through the project-scoped MCP tool", async () => {
    const projectRoot = makeTempProject();
    const server = createUfooMcpServer({ autoStart: false, validateProjectRoot: false });
    const response = await server.handleRequest({ jsonrpc: "2.0", id: "trace", method: "tools/call", params: {
      name: "read_agent_trace", arguments: { project_root: projectRoot, task_id: "delegated-1" },
    } });
    expect(response.result.structuredContent).toMatchObject({ version: 1, taskId: "delegated-1", events: [], incomplete: false });
  });

  test("routes project-scoped tools through the configured ProjectRuntimeGateway", async () => {
    const call = jest.fn(async (projectRoot, operation, args) => ({
      ok: true,
      project_root: projectRoot,
      operation,
      subscriber: args.subscriber,
    }));
    const server = createUfooMcpServer({
      autoStart: false,
      validateProjectRoot: false,
      projectRuntimeGateway: { call, cancel: () => false },
    });

    const response = await server.handleRequest({
      jsonrpc: "2.0",
      id: "gateway-call",
      method: "tools/call",
      params: {
        name: "heartbeat_agent",
        arguments: {
          project_root: "/tmp/gateway-project",
          subscriber: "codex:gateway",
          agent_handle: "gateway-handle",
        },
      },
    });

    expect(response.result.structuredContent).toMatchObject({
      ok: true,
      operation: "heartbeat_agent",
      subscriber: "codex:gateway",
    });
    expect(call).toHaveBeenCalledWith(
      "/tmp/gateway-project",
      "heartbeat_agent",
      expect.objectContaining({ subscriber: "codex:gateway" }),
      expect.objectContaining({ toolCallId: "gateway-call" })
    );
  });

  test("registers, heartbeats, polls, reports, and unregisters an MCP agent", async () => {
    const projectRoot = makeTempProject();
    const server = createUfooMcpServer({
      autoStart: false,
      validateProjectRoot: false,
    });

    const registered = await server.handleRequest({
      jsonrpc: "2.0",
      id: "register",
      method: "tools/call",
      params: {
        name: "register_agent",
        arguments: {
          project_root: projectRoot,
          agent_type: "codex",
        },
      },
    });
    const registerPayload = registered.result.structuredContent;
    expect(registerPayload.ok).toBe(true);
    expect(registerPayload.session_id).toMatch(/^[0-9a-f]{8}$/);
    expect(registerPayload.subscriber).toBe(`codex:${registerPayload.session_id}`);
    expect(registerPayload.nickname).toMatch(/^codex-\d+$/);
    expect(registerPayload.agent_handle).toEqual(expect.any(String));
    expect(registerPayload.lease_expires_at).toEqual(expect.any(String));
    const subscriber = registerPayload.subscriber;
    const agentHandle = registerPayload.agent_handle;
    const storedRegistry = loadAgentsData(getUfooPaths(projectRoot).agentsFile);
    expect(storedRegistry.agents[subscriber].mcp_agent_handle_hash)
      .toEqual(expect.any(String));
    expect(JSON.stringify(storedRegistry)).not.toContain(agentHandle);

    const heartbeat = await server.handleRequest({
      jsonrpc: "2.0",
      id: "heartbeat",
      method: "tools/call",
      params: {
        name: "heartbeat_agent",
        arguments: {
          project_root: projectRoot,
          subscriber,
          agent_handle: agentHandle,
        },
      },
    });
    expect(heartbeat.result.structuredContent.ok).toBe(true);

    const inbox = await server.handleRequest({
      jsonrpc: "2.0",
      id: "poll",
      method: "tools/call",
      params: {
        name: "poll_inbox",
        arguments: {
          project_root: projectRoot,
          subscriber,
          agent_handle: agentHandle,
        },
      },
    });
    expect(inbox.result.structuredContent).toMatchObject({
      ok: true,
      count: 0,
      messages: [],
    });

    const report = await server.handleRequest({
      jsonrpc: "2.0",
      id: "report",
      method: "tools/call",
      params: {
        name: "report_agent_status",
        arguments: {
          project_root: projectRoot,
          subscriber,
          agent_handle: agentHandle,
          task_id: "task-a",
          phase: "done",
          summary: "done",
        },
      },
    });
    const reportPayload = report.result.structuredContent;
    expect(reportPayload.status).toBe("queued");
    expect(reportPayload.report.agent_id).toBe(subscriber);
    expect(fs.existsSync(getUfooPaths(projectRoot).busDir)).toBe(true);
    expect(fs.readFileSync(
      path.join(getUfooPaths(projectRoot).busDir, "control", "report", "pending.jsonl"),
      "utf8"
    )).toContain("agent_report");

    const unregistered = await server.handleRequest({
      jsonrpc: "2.0",
      id: "unregister",
      method: "tools/call",
      params: {
        name: "unregister_agent",
        arguments: {
          project_root: projectRoot,
          subscriber,
          agent_handle: agentHandle,
        },
      },
    });
    expect(unregistered.result.structuredContent.ok).toBe(true);
  });

  test.each([
    ["session_id", "df41c495-1a21-496c-95d1-182e238dae9d"],
    ["sessionId", "df41c495-1a21-496c-95d1-182e238dae9d"],
    ["nickname", "grok"],
    ["scoped_nickname", "grok"],
    ["scopedNickname", "grok"],
  ])("rejects caller-owned external identity field %s", async (field, value) => {
    const projectRoot = makeTempProject();
    const server = createUfooMcpServer({
      autoStart: false,
      validateProjectRoot: false,
    });

    const response = await server.handleRequest({
      jsonrpc: "2.0",
      id: "caller-session-id",
      method: "tools/call",
      params: {
        name: "register_agent",
        arguments: {
          project_root: projectRoot,
          agent_type: "cursor",
          client_instance_id: "cursor-window-1",
          [field]: value,
        },
      },
    });

    expect(response.error.data.code).toBe("external_identity_field_forbidden");
    expect(response.error.message).toContain(`${field} is server-assigned`);
  });

  test("requires an agent type for canonical external identity allocation", async () => {
    const projectRoot = makeTempProject();
    const server = createUfooMcpServer({
      autoStart: false,
      validateProjectRoot: false,
    });

    const response = await server.handleRequest({
      jsonrpc: "2.0",
      id: "missing-agent-type",
      method: "tools/call",
      params: {
        name: "register_agent",
        arguments: { project_root: projectRoot },
      },
    });

    expect(response.error.data.code).toBe("external_agent_type_required");
  });

  test("recovers a client instance with the same subscriber and rotates its handle", async () => {
    const projectRoot = makeTempProject();
    const server = createUfooMcpServer({
      autoStart: false,
      validateProjectRoot: false,
    });
    const register = (id) => server.handleRequest({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "register_agent",
        arguments: {
          project_root: projectRoot,
          agent_type: "cursor",
          client_instance_id: "cursor-window-1",
        },
      },
    });

    const first = (await register("register-first")).result.structuredContent;
    const second = (await register("register-second")).result.structuredContent;
    expect(first.session_id).toMatch(/^[0-9a-f]{8}$/);
    expect(first.subscriber).toBe(`cursor:${first.session_id}`);
    expect(first.subscriber).not.toContain("cursor-window-1");
    expect(first.nickname).toMatch(/^cursor-\d+$/);
    expect(second).toMatchObject({
      subscriber: first.subscriber,
      client_instance_id: "cursor-window-1",
      recovered: true,
    });
    expect(second.agent_handle).not.toBe(first.agent_handle);

    const staleHandle = await server.handleRequest({
      jsonrpc: "2.0",
      id: "stale-handle",
      method: "tools/call",
      params: {
        name: "heartbeat_agent",
        arguments: {
          project_root: projectRoot,
          subscriber: first.subscriber,
          agent_handle: first.agent_handle,
        },
      },
    });
    expect(staleHandle.error.data.code).toBe("invalid_agent_handle");

    const currentHandle = await server.handleRequest({
      jsonrpc: "2.0",
      id: "current-handle",
      method: "tools/call",
      params: {
        name: "heartbeat_agent",
        arguments: {
          project_root: projectRoot,
          subscriber: second.subscriber,
          agent_handle: second.agent_handle,
        },
      },
    });
    expect(currentHandle.result.structuredContent.lease_expires_at)
      .toEqual(expect.any(String));
  });

  test("migrates a legacy cursor UUID subscriber to the server-assigned short format", async () => {
    const projectRoot = makeTempProject();
    const paths = getUfooPaths(projectRoot);
    const legacySessionId = "df41c495-1a21-496c-95d1-182e238dae9d";
    const legacySubscriber = `cursor:${legacySessionId}`;
    saveAgentsData(paths.agentsFile, {
      created_at: new Date().toISOString(),
      agents: {
        [legacySubscriber]: {
          agent_type: "cursor",
          nickname: "cursor",
          scoped_nickname: "cursor",
          status: "active",
          activity_state: "ready",
          mcp_bridge: true,
          mcp_client_instance_id: legacySessionId,
        },
      },
    });
    const server = createUfooMcpServer({
      autoStart: false,
      validateProjectRoot: false,
    });

    const response = await server.handleRequest({
      jsonrpc: "2.0",
      id: "recover-legacy",
      method: "tools/call",
      params: {
        name: "register_agent",
        arguments: {
          project_root: projectRoot,
          agent_type: "cursor",
          client_instance_id: legacySessionId,
        },
      },
    });

    const registration = response.result.structuredContent;
    expect(registration.session_id).toMatch(/^[0-9a-f]{8}$/);
    expect(registration.subscriber).toBe(`cursor:${registration.session_id}`);
    expect(registration.subscriber).not.toBe(legacySubscriber);
    expect(registration.nickname).toMatch(/^cursor-\d+$/);
    expect(registration.recovered).toBe(false);
    expect(registration.superseded_subscribers).toEqual([legacySubscriber]);

    const registry = loadAgentsData(paths.agentsFile);
    expect(registry.agents[legacySubscriber]).toMatchObject({
      status: "inactive",
      mcp_superseded_by: registration.subscriber,
    });
    expect(registry.agents[legacySubscriber].mcp_revoked_at).toEqual(expect.any(String));
    expect(registry.agents[registration.subscriber]).toMatchObject({
      agent_type: "cursor",
      status: "active",
      nickname: registration.nickname,
    });
  });

  test("wait_for_message retains an explicit bounded compatibility mode", async () => {
    const projectRoot = makeTempProject();
    let now = 0;
    const server = createUfooMcpServer({
      autoStart: false,
      validateProjectRoot: false,
      waitPollIntervalMs: 100,
      waitNow: () => now,
      waitSleep: async (ms) => {
        now += ms;
      },
    });

    const registered = await server.handleRequest({
      jsonrpc: "2.0",
      id: "register-timeout",
      method: "tools/call",
      params: {
        name: "register_agent",
        arguments: {
          project_root: projectRoot,
          agent_type: "codex",
        },
      },
    });
    const registration = registered.result.structuredContent;
    const subscriber = registration.subscriber;
    const agentHandle = registration.agent_handle;

    const waited = await server.handleRequest({
      jsonrpc: "2.0",
      id: "wait-timeout",
      method: "tools/call",
      params: {
        name: "wait_for_message",
        arguments: {
          project_root: projectRoot,
          subscriber,
          agent_handle: agentHandle,
          after_seq: 7,
          timeout_seconds: 1,
        },
      },
    });

    expect(waited.result.structuredContent).toMatchObject({
      ok: true,
      subscriber,
      status: "timeout",
      timed_out: true,
      count: 0,
      messages: [],
      after_seq: 7,
      last_seq: 7,
      waited_ms: 1000,
    });
  });

  test("wait_for_message defaults to until-message without a timeout result", async () => {
    const projectRoot = makeTempProject();
    const server = createUfooMcpServer({
      autoStart: false,
      validateProjectRoot: false,
      waitPollIntervalMs: 10,
    });

    const registered = await server.handleRequest({
      jsonrpc: "2.0",
      id: "register-unbounded",
      method: "tools/call",
      params: {
        name: "register_agent",
        arguments: {
          project_root: projectRoot,
          agent_type: "codex",
        },
      },
    });
    const registration = registered.result.structuredContent;
    const subscriber = registration.subscriber;
    const agentHandle = registration.agent_handle;

    const pending = server.handleRequest({
      jsonrpc: "2.0",
      id: "wait-unbounded",
      method: "tools/call",
      params: {
        name: "wait_for_message",
        arguments: {
          project_root: projectRoot,
          subscriber,
          agent_handle: agentHandle,
          after_seq: 0,
        },
      },
    });
    await new Promise((resolve) => setImmediate(resolve));

    await server.handleRequest({
      jsonrpc: "2.0",
      id: "message-unbounded",
      method: "tools/call",
      params: {
        name: "dispatch_message",
        arguments: {
          project_root: projectRoot,
          subscriber,
          agent_handle: agentHandle,
          target: subscriber,
          message: "wake the unbounded wait",
        },
      },
    });

    await expect(pending).resolves.toMatchObject({
      result: {
        structuredContent: {
          status: "message",
          timed_out: false,
          count: 1,
        },
      },
    });
  });

  test("cancels a pending wait_for_message tool call", async () => {
    const projectRoot = makeTempProject();
    const server = createUfooMcpServer({
      autoStart: false,
      validateProjectRoot: false,
      waitPollIntervalMs: 5000,
    });

    const registered = await server.handleRequest({
      jsonrpc: "2.0",
      id: "register-cancel",
      method: "tools/call",
      params: {
        name: "register_agent",
        arguments: {
          project_root: projectRoot,
          agent_type: "codex",
        },
      },
    });
    const registration = registered.result.structuredContent;
    const subscriber = registration.subscriber;
    const agentHandle = registration.agent_handle;

    const pending = server.handleRequest({
      jsonrpc: "2.0",
      id: "wait-cancel",
      method: "tools/call",
      params: {
        name: "wait_for_message",
        arguments: {
          project_root: projectRoot,
          subscriber,
          agent_handle: agentHandle,
        },
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    const duplicate = await server.handleRequest({
      jsonrpc: "2.0",
      id: "wait-duplicate",
      method: "tools/call",
      params: {
        name: "wait_for_message",
        arguments: {
          project_root: projectRoot,
          subscriber,
          agent_handle: agentHandle,
          timeout_seconds: 1,
        },
      },
    });
    expect(duplicate.error.message).toContain("wait_for_message is already running");

    await server.handleRequest({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: "wait-cancel" },
    });

    await expect(pending).resolves.toMatchObject({
      error: {
        data: { code: "request_cancelled" },
      },
    });

    await server.handleRequest({
      jsonrpc: "2.0",
      id: "message-after-cancel",
      method: "tools/call",
      params: {
        name: "dispatch_message",
        arguments: {
          project_root: projectRoot,
          subscriber,
          agent_handle: agentHandle,
          target: subscriber,
          message: "wake after cancellation",
        },
      },
    });
    const rearmed = await server.handleRequest({
      jsonrpc: "2.0",
      id: "wait-after-cancel",
      method: "tools/call",
      params: {
        name: "wait_for_message",
        arguments: {
          project_root: projectRoot,
          subscriber,
          agent_handle: agentHandle,
          timeout_seconds: 1,
        },
      },
    });
    expect(rearmed.result.structuredContent).toMatchObject({
      status: "message",
      count: 1,
    });
  });

  test("binds an external Codex Desktop thread for active codex_app_server delivery via register_agent and update_agent_metadata", async () => {
    const projectRoot = makeTempProject();
    const threadId = "01a287f2-bf78-7a92-92aa-945856e59e40";
    const probeCodexThread = jest.fn(async ({ threadId: id }) => ({
      ok: true,
      ready: true,
      threadId: id,
      version: "0.179.0",
      status: "idle",
      error: "",
    }));
    const server = createUfooMcpServer({
      autoStart: false,
      validateProjectRoot: false,
      probeCodexThread,
    });

    // Rejects invalid provider_session_id before registering a subscriber
    const bad = await server.handleRequest({
      jsonrpc: "2.0",
      id: "bad-bind",
      method: "tools/call",
      params: {
        name: "register_agent",
        arguments: {
          project_root: projectRoot,
          agent_type: "codex",
          provider_session_id: "not-a-uuid",
          native_delivery: "codex_app_server",
        },
      },
    });
    expect(bad.error.data.code).toBe("invalid_provider_session_id");
    expect(Object.keys(loadAgentsData(getUfooPaths(projectRoot).agentsFile).agents)).toHaveLength(0);

    // Valid binding succeeds and persists native_delivery fields in SQLite
    const bound = await server.handleRequest({
      jsonrpc: "2.0",
      id: "good-bind",
      method: "tools/call",
      params: {
        name: "register_agent",
        arguments: {
          project_root: projectRoot,
          agent_type: "codex",
          client_instance_id: "codex-desktop-chat-1",
          provider_session_id: threadId,
          native_delivery: "codex_app_server",
        },
      },
    });
    const payload = bound.result.structuredContent;
    expect(payload).toMatchObject({
      ok: true,
      provider_session_id: threadId,
      native_delivery: {
        mode: "codex_app_server",
        ready: true,
        thread_id: threadId,
        version: "0.179.0",
        diagnostic: "",
      },
    });
    expect(probeCodexThread).toHaveBeenCalledWith({
      threadId,
      projectRoot: fs.realpathSync(projectRoot),
    });

    const stored = loadAgentsData(getUfooPaths(projectRoot).agentsFile).agents[payload.subscriber];
    expect(stored).toMatchObject({
      mcp_bridge: true,
      provider_session_id: threadId,
      native_delivery: "codex_app_server",
      native_delivery_ready: true,
      native_delivery_version: "0.179.0",
    });

    // Disarming via update_agent_metadata clears native_delivery while keeping the subscriber active
    const disarmed = await server.handleRequest({
      jsonrpc: "2.0",
      id: "disarm",
      method: "tools/call",
      params: {
        name: "update_agent_metadata",
        arguments: {
          project_root: projectRoot,
          subscriber: payload.subscriber,
          agent_handle: payload.agent_handle,
          native_delivery: "none",
        },
      },
    });
    expect(disarmed.result.structuredContent).toMatchObject({
      ok: true,
      native_delivery: { mode: "", ready: false },
    });
    const storedAfter = loadAgentsData(getUfooPaths(projectRoot).agentsFile).agents[payload.subscriber];
    expect(storedAfter.native_delivery).toBe("");
    expect(storedAfter.native_delivery_ready).toBe(false);

    // Re-arming when daemon probe reports unavailable records diagnostic cleanly
    probeCodexThread.mockResolvedValueOnce({
      ok: false,
      ready: false,
      threadId,
      version: "",
      code: "native_not_ready",
      error: "Codex app-server daemon is not running",
    });
    const rearmed = await server.handleRequest({
      jsonrpc: "2.0",
      id: "rearm-offline",
      method: "tools/call",
      params: {
        name: "update_agent_metadata",
        arguments: {
          project_root: projectRoot,
          subscriber: payload.subscriber,
          agent_handle: payload.agent_handle,
          provider_session_id: threadId,
          native_delivery: "codex_queue",
        },
      },
    });
    expect(rearmed.result.structuredContent).toMatchObject({
      ok: true,
      native_delivery: {
        mode: "codex_app_server",
        ready: false,
        thread_id: threadId,
        diagnostic: "Codex app-server daemon is not running",
      },
    });
  });
});
