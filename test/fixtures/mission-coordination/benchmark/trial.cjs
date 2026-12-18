"use strict";

// This file runs in the isolated checkout. The only transport is a narrow
// IPC pipe. Neither this process nor its shell commands have a credential.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const runtime = require("./src/agents/providers/runtimeConfig");
const native = require("./src/agents/providers/nativeTransport");
const projectRoot = process.cwd();
const sessionId = "trial";
const model = "gpt-6.3-astra";
const connection = { provider: "codex", model, transport: "openai-responses",
  requestProfile: "codex-subscription", baseUrl: "https://example.invalid", apiKey: "test", auth: { apiKey: "test" } };
const send = data => process.send(data);
const pending = new Map();
const transport = native.getNativeTransport(connection.transport);
const proxy = { ...transport, async runTurn(options) {
  const id = randomUUID();
  const request = {};
  for (const key of ["messages", "tools", "systemPrompt", "systemBlocks", "toolChoice", "requestScope",
    "requestPurpose", "sessionId", "strategyVersion"]) request[key] = options[key];
  const result = await new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ type: "call", id, request });
  });
  if (result.text) options.onTextDelta?.(result.text);
  return result;
} };
native.getNativeTransport = () => proxy;
runtime.resolveAuthenticatedRuntime = async () => ({ ...connection });
const { createInternalCodingThread } = require("./src/code/internalThread");
const { handleEvent } = require("./src/agents/internal/internalRunner");
const { createAgentHost } = require("./src/runtime/daemon/agentHost");
const { listMissions } = require("./src/coordination/missions");
const { getUfooPaths } = require("./src/coordination/state/paths");
const { buildMessageData } = require("./src/coordination/bus/messageMeta");
const { appendReport, updateReportState, appendControllerInboxEntry } = require("./src/coordination/report/store");
const QueueManager = require("./src/coordination/bus/queue");
const paths = getUfooPaths(projectRoot);
const queues = new QueueManager(paths.busDir);
const agents = {}, running = new Set(), threads = new Map();
let host, direct, seq = 0, fault, lastReply = "", change, changed = false;
const errors = [];
const activity = [];
const note = (kind, data = {}) => {
  const row = { kind, at: Date.now(), ...data };
  activity.push(row);
  send({ type: "activity", row });
};
const canUse = ({ permissions = [], name }) => !permissions.some(p =>
  ["browser.control", "mac.control", "schedules.manage", "groups.manage"].includes(p))
    && !["mac_app", "browser", "schedule", "manage_schedule"].includes(name);
function makeThread() {
  return createInternalCodingThread({ workspaceRoot: projectRoot, modelProvider: "codex", model,
    thinkingLevel: "low", permissionMode: "auto_edit", authorizeTool: call =>
      canUse(call) && !["task", "spawn_agent", "delegate_task", "launch_agent"].includes(call.name) });
}
function persistAgents() {
  fs.mkdirSync(path.dirname(paths.agentsFile), { recursive: true });
  fs.writeFileSync(paths.agentsFile, JSON.stringify({ agents }));
}
async function pump(id) {
  const agent = agents[id];
  if (!agent || agent.status !== "active" || running.has(id)) return;
  running.add(id);
  agent.activity_state = "working";
  persistAgents();
  const queue = queues.getDeliveryQueue(id);
  try {
    for (;;) {
      const claim = queue.claimNext();
      if (!claim) break;
      if (!threads.has(id)) threads.set(id, makeThread());
      const sender = {
        enqueue(target, message, options = {}) {
          if (target === "ufoo-agent") host.receiveWorkerMessage?.({ publisher: id, message, data: options.data });
        },
        flush: async () => {},
        surface: () => {},
        async report(report) {
          const row = { ...report, agent_id: id, entry_id: randomUUID(), ts: new Date().toISOString() };
          note("report", { id, phase: row.phase, taskId: row.task_id });
          appendReport(projectRoot, row);
          updateReportState(projectRoot, row);
          appendControllerInboxEntry(projectRoot, "ufoo-agent", row);
          await host.management.report(row);
        },
      };
      const result = await handleEvent(projectRoot, "ucode", "ucode", model, id, agent.nickname, claim.event,
        sender, [], { enabled: true, thread: threads.get(id) });
      queue.completeClaim(claim);
      if (!result?.ok) note("worker-stop", { id, code: result?.code });
    }
  } catch (err) {
    errors.push(String(err.stack || err).slice(0, 600));
  } finally {
    running.delete(id);
    agent.activity_state = "idle";
    persistAgents();
  }
}
const ports = {
  handleOps: async (root, ops) => ops.map(op => {
    if (op.action !== "launch" || (op.agent && op.agent !== "ucode")) {
      return { action: op.action, ok: false, error: "Only local ucode workers are available" };
    }
    const id = "ucode:" + randomUUID().slice(0, 8);
    agents[id] = { id, launch_mode: "internal", agent_type: "ucode", nickname: op.nickname || id,
      activity_state: "idle", pid: process.pid, status: "active", mission_claim_version: "1" };
    persistAgents();
    note("launch", { id });
    return { action: "launch", ok: true, subscriber_ids: [id], agent_id: id };
  }),
  dispatchMessages: async (root, dispatch) => dispatch.map(item => {
    const target = item.target;
    if (!agents[target] || agents[target].status !== "active") throw Error("No local recipient");
    const data = buildMessageData(item.message, { source: item.source || "ufoo-agent", taskId: item.task_id,
      data: { runtime_context: item.runtime_context, dispatch_id: item.dispatch_id } });
    const event = { seq: ++seq, publisher: "ufoo-agent", event: "message", subscriber_id: target, target, data };
    queues.getDeliveryQueue(target).append(event);
    note("dispatch", { id: target, taskId: item.task_id, step: item.runtime_context?.stepId });
    if (fault) {
      fault = false;
      agents[target].status = "inactive";
      agents[target].pid = 99999999;
      persistAgents();
      note("offline", { id: target, taskId: item.task_id });
    } else {
      setImmediate(() => pump(target));
    }
    return { ok: true, seq, targets: [target] };
  }),
  markPending: id => setImmediate(() => pump(id)),
};

function summary() {
  const snapshot = host?.snapshot();
  const sessions = snapshot?.sessions.flatMap(session => session.tasks) || [];
  const tasks = host ? Object.values(host.getSession(sessionId).snapshot().tasks) : [];
  const latest = tasks.filter(t => t.result?.finalText || t.result?.text).at(-1)?.result;
  const missions = host ? listMissions(projectRoot, { includeCompleted: true }) : [];
  return {
    sessions: sessions.map(s => ({ status: s.status, error: s.error?.message || s.error?.code })),
    workers: Object.keys(agents).length, running: running.size,
    tasks: (snapshot?.delegated || []).map(t => ({ status: t.status, id: t.taskId, step: t.stepId, worker: t.workerId })),
    missions: missions.map(m => ({ status: m.status, blocker: m.blocker?.kind, steps: m.steps.map(s =>
      ({ step: s.id, execution: s.execution, status: s.status, retries: s.retry_count })) })),
    reply: String(latest?.finalText || latest?.text || lastReply).slice(-2400), errors, changed,
  };
}

async function prompt(text) {
  if (direct) {
    for await (const event of direct.runStreamed(text)) {
      if (event.type === "turn_completed") lastReply = event.finalText || "";
    }
  } else {
    const result = await host.runPrompt({ sessionId, prompt: text, requestId: randomUUID() });
    if (!result.ok) errors.push(JSON.stringify(result.error)?.slice(0, 500) || "main turn failed");
    lastReply = result.payload?.reply || "";
  }
}
let chain = Promise.resolve();
let outstanding = 0;
function submit(text) {
  outstanding++;
  chain = chain.then(() => prompt(text)).catch(error => errors.push(String(error.stack || error).slice(0, 800)))
    .finally(() => { outstanding--; });
}

let inspecting = false;
async function inspect() {
  if (inspecting) return;
  inspecting = true;
  try {
    let quiet = 0;
    while (quiet < 3) {
      await delay(180);
      if (outstanding || running.size || pending.size) { quiet = 0; continue; }
      const snapshot = summary();
      if (snapshot.sessions.some(t => ["running", "queued"].includes(t.status))) { quiet = 0; continue; }
      if (activity.some(r => r.kind === "offline") && !activity.some(r => r.kind === "dispatch" && r.at > activity.find(r => r.kind === "offline").at
          && r.taskId === activity.find(r => r.kind === "offline").taskId)
          && Date.now() - activity.find(r => r.kind === "offline").at < 18500
          && snapshot.tasks.some(t => t.status === "queued")) { quiet = 0; continue; }
      if (change && !changed) { changed = true; submit(change); note("change"); continue; }
      quiet++;
    }
    send({ type: "idle", summary: summary() });
  } finally { inspecting = false; }
}

async function receive(msg) {
  if (msg.type === "result") {
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.error) entry.reject(new Error(msg.error));
    else entry.resolve(msg.result);
    return;
  }
  if (msg.type === "init") {
    fault = msg.interrupt;
    change = msg.change;
    persistAgents();
    if (msg.arm === "single") direct = makeThread();
    else {
      host = createAgentHost({ projectRoot, provider: "codex", model, ports, authorizeTool: canUse,
        resolveProvider: async () => ({ ...connection }), transportFactory: () => proxy,
        contextPolicy: { backgroundEnrich: false, enableModelSelector: false },
        log: text => note("host", { text: String(text).slice(0, 200) }),
        onEvent(event) {
          if (event.type === "tool.completed" && event.result?.ok === false) {
            note("tool-error", { name: event.toolName, error: String(event.result.error?.message || event.result.error || event.result.code).slice(0, 220) });
          }
        },
      });
    }
  }
  if (msg.type === "change" && !changed) {
    changed = true;
    note("change");
    submit(change);
  }
  if (msg.prompt) { submit(msg.prompt); await inspect(); }
  if (msg.type === "finish") {
    await host?.close();
    send({ type: "closed" });
  }
}
process.on("message", msg => receive(msg).catch(err => send({ type: "fatal", message: String(err.stack || err).slice(0, 1000) })));
send({ type: "ready" });
