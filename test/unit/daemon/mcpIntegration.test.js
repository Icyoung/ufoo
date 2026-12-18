"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  createUfooMcpServer,
} = require("../../../src/runtime/daemon/mcpServer");
const { getUfooPaths } = require("../../../src/coordination/state/paths");
const { loadAgentsData, saveAgentsData } = require("../../../src/coordination/state/agentsStore");
const controlPlane = require("../../../src/runtime/daemon/controlPlaneService");

const tempProjects = [];

function makeTempProject() {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-mcp-e2e-"));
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

function call(server, id, name, args) {
  return server.handleRequest({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

describe("MCP external integration (Phase 6)", () => {
  afterAll(() => {
    for (const p of tempProjects) {
      fs.rmSync(p, { recursive: true, force: true });
    }
  });

  test("managed and external Agents share MCP cooperation while retaining distinct lifecycle ownership", async () => {
    const projectRoot = makeTempProject();
    const managed = await controlPlane.registerAgentFull(projectRoot, {
      agent_type: "codex", parentPid: process.pid, launch_mode: "terminal",
    }, { validateParentPid: true, notifyDaemon: false });
    const server = createUfooMcpServer({ autoStart: false, validateProjectRoot: false });
    const registration = await call(server, "external", "register_agent", { project_root: projectRoot, agent_type: "claude" });
    const external = registration.result.structuredContent;
    const identity = { project_root: projectRoot, subscriber: managed.subscriber, agent_handle: managed.agent_handle };
    const sent = await call(server, "send", "dispatch_message", { ...identity, target: external.subscriber, message: "review" });
    expect(sent.result.structuredContent).toMatchObject({ queued: 1, delivered: 0, delivery_status: "queued" });
    const reply = await call(server, "reply", "dispatch_message", {
      project_root: projectRoot, subscriber: external.subscriber, agent_handle: external.agent_handle,
      target: managed.subscriber, message: "review complete",
    });
    const inbox = await call(server, "inbox", "poll_inbox", identity);
    expect(inbox.result.structuredContent.count).toBe(1);
    const ack = await call(server, "ack", "ack_bus", { ...identity, through_seq: reply.result.structuredContent.seq });
    expect(ack.result.structuredContent.acknowledged).toBe(1);
    const report = await call(server, "report", "report_agent_status", { ...identity, task_id: "review", phase: "done", summary: "finished" });
    expect(report.result.structuredContent.status).toBe("queued");
    for (const operation of ["wait_for_message", "publish_activity_state", "unregister_agent"]) {
      const result = await call(server, operation, operation, { ...identity, activity_state: "ready" });
      expect(result.error.data.code).toBe("managed_agent_lifecycle");
    }
    const impersonation = await call(server, "forged", "dispatch_message", {
      ...identity, agent_handle: external.agent_handle, target: external.subscriber, message: "forged",
    });
    expect(impersonation.error.data.code).toBe("invalid_agent_handle");
    const stored = loadAgentsData(getUfooPaths(projectRoot).agentsFile);
    expect(JSON.stringify(stored)).not.toContain(managed.agent_handle);
    expect(stored.agents[managed.subscriber]).toMatchObject({ mcp_bridge: false, status: "active", activity_state: "starting" });
  });

  test("two external agents collaborate via MCP bridge without wrappers", async () => {
    const projectRoot = makeTempProject();
    const server = createUfooMcpServer({
      autoStart: false,
      validateProjectRoot: false,
      waitPollIntervalMs: 50,
    });

    // Agent A registers (simulating raw claude)
    const regA = await call(server, 1, "register_agent", {
      project_root: projectRoot,
      agent_type: "claude",
    });
    const a = regA.result.structuredContent;
    expect(a.ok).toBe(true);
    expect(a.agent_type).toBe("claude-code");
    expect(a.session_id).toMatch(/^[0-9a-f]{8}$/);
    expect(a.subscriber).toBe(`claude-code:${a.session_id}`);
    expect(a.nickname).toMatch(/^claude-\d+$/);
    const subA = a.subscriber;
    const handleA = a.agent_handle;

    // Agent B registers (simulating raw codex)
    const regB = await call(server, 2, "register_agent", {
      project_root: projectRoot,
      agent_type: "codex",
    });
    const b = regB.result.structuredContent;
    expect(b.ok).toBe(true);
    expect(b.session_id).toMatch(/^[0-9a-f]{8}$/);
    expect(b.subscriber).toBe(`codex:${b.session_id}`);
    expect(b.nickname).toMatch(/^codex-\d+$/);
    const subB = b.subscriber;
    const handleB = b.agent_handle;

    // Both appear in bus summary
    const summary = await call(server, 3, "read_bus_summary", {
      project_root: projectRoot,
    });
    const agents = summary.result.structuredContent.active_agents || [];
    expect(agents.some((ag) => ag.id === subA)).toBe(true);
    expect(agents.some((ag) => ag.id === subB)).toBe(true);

    const forged = await call(server, "forged-handle", "dispatch_message", {
      project_root: projectRoot,
      subscriber: subB,
      agent_handle: handleA,
      target: subA,
      message: "forged",
    });
    expect(forged.error.data.code).toBe("invalid_agent_handle");

    // Agent A publishes activity
    const actRes = await call(server, 4, "publish_activity_state", {
      project_root: projectRoot,
      subscriber: subA,
      agent_handle: handleA,
      activity_state: "working",
      detail: "reviewing auth module",
    });
    expect(actRes.result.structuredContent.activity_state).toBe("working");

    // Agent B keeps one MCP tool call pending (Codex App receive path).
    const waiting = call(server, 5, "wait_for_message", {
      project_root: projectRoot,
      subscriber: subB,
      agent_handle: handleB,
      after_seq: 0,
      timeout_seconds: 10,
    });
    await new Promise((resolve) => setImmediate(resolve));

    // Agent A sends a message; the pending tool call returns and wakes Agent B.
    await call(server, 6, "dispatch_message", {
      project_root: projectRoot,
      subscriber: subA,
      agent_handle: handleA,
      source: subA,
      target: subB,
      message: "Please review the auth module.",
    });

    const inbox = await waiting;
    const inboxData = inbox.result.structuredContent;
    expect(inboxData.status).toBe("message");
    expect(inboxData.timed_out).toBe(false);
    expect(inboxData.count).toBeGreaterThan(0);
    expect(inboxData.messages[0].data.message).toContain("auth module");
    expect(inboxData.last_seq).toBeGreaterThan(0);

    // Agent B acks only the returned batch, preserving later arrivals.
    const ack = await call(server, 7, "ack_bus", {
      project_root: projectRoot,
      subscriber: subB,
      agent_handle: handleB,
      through_seq: inboxData.last_seq,
    });
    expect(ack.result.structuredContent.ok).toBe(true);
    expect(ack.result.structuredContent.through_seq).toBe(inboxData.last_seq);

    // After ack, inbox is empty
    const inbox2 = await call(server, 8, "poll_inbox", {
      project_root: projectRoot,
      subscriber: subB,
      agent_handle: handleB,
    });
    expect(inbox2.result.structuredContent.count).toBe(0);

    // Agent B submits a report
    const report = await call(server, 9, "report_agent_status", {
      project_root: projectRoot,
      subscriber: subB,
      agent_handle: handleB,
      task_id: "review-auth",
      phase: "done",
      summary: "Auth module looks good",
    });
    expect(report.result.structuredContent.status).toBe("queued");

    // Agent A updates metadata without changing its server-assigned identity.
    const meta = await call(server, 10, "update_agent_metadata", {
      project_root: projectRoot,
      subscriber: subA,
      agent_handle: handleA,
      metadata: { role: "reviewer" },
    });
    expect(meta.result.structuredContent.nickname).toBe(a.nickname);
    expect(meta.result.structuredContent.metadata.role).toBe("reviewer");

    const forbiddenRename = await call(server, "forbidden-rename", "update_agent_metadata", {
      project_root: projectRoot,
      subscriber: subA,
      agent_handle: handleA,
      nickname: "claude-reviewer",
    });
    expect(forbiddenRename.error.data.code).toBe("external_identity_field_forbidden");

    // Both unregister
    const unA = await call(server, 11, "unregister_agent", {
      project_root: projectRoot, subscriber: subA, agent_handle: handleA,
    });
    const unB = await call(server, 12, "unregister_agent", {
      project_root: projectRoot, subscriber: subB, agent_handle: handleB,
    });
    expect(unA.result.structuredContent.ok).toBe(true);
    expect(unB.result.structuredContent.ok).toBe(true);
  });
});
