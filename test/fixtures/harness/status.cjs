"use strict";

// Time the production status readers over the same synthetic journal. No
// submitted work, provider credentials, network access or existing sessions.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

async function measure(root, turns = 200, samples = 11) {
  const { createAgentHost } = require(path.join(root, "src/runtime/daemon/agentHost"));
  const { createRuntimeStore } = require(path.join(root, "src/agents/runtime/context/runtimeStore"));
  const { replayHistory } = require(path.join(root, "src/agents/runtime/context/replayHistory"));
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-status-"));
  const sessionId = "sample";
  const store = createRuntimeStore({ workspaceRoot, namespace: "main", sessionId });
  const control = createRuntimeStore({ workspaceRoot, namespace: "main-control", sessionId: "control" });
  const content = "record. ".repeat(256);
  const times = { listMs: [], statusMs: [], historyMs: [] };
  let host;
  try {
    host = createAgentHost({ projectRoot: workspaceRoot, provider: "kimi", model: "test",
      resolveProvider: () => { throw Error("unexpected model call"); } });
    host.getSession(sessionId);
    const range = Array.from({ length: turns }, (_, i) => i);
    store.transaction(() => range.flatMap(i => {
      const taskRunId = "run-" + i;
      return [
        { type: "request.accepted", taskRunId, request: { requestId: "req-" + i, text: i + content } },
        { type: "tool.started", taskRunId, toolCallId: "tool-" + i, toolName: "read" },
        { type: "tool.completed", taskRunId, toolCallId: "tool-" + i, result: { ok: true, output: content.repeat(16) } },
        { type: "task.completed", taskRunId, result: { text: content + i } },
      ];
    }));
    control.transaction(() => [...range.flatMap(i => [
      { type: "command.started", commandId: "cmd-" + i, kind: "fixture" },
      { type: "command.resolved", commandId: "cmd-" + i, result: { ok: true, output: content.repeat(2) } },
    ]), { type: "command.started", commandId: "pending", kind: "fixture" }]);
    const types = ["request.accepted", "task.completed", "task.failed", "task.cancelled", "task.interrupted"];
    for (let n = -2; n < samples; n++) {
      const start = performance.now();
      const list = host.listTasks();
      const listed = performance.now();
      const status = host.snapshot();
      const inspected = performance.now();
      const history = replayHistory(store.events({ types }));
      const end = performance.now();
      assert.equal(list.tasks.length, turns);
      assert.equal(list.tasks[0].status, "completed");
      assert.equal(status.sessions[0].tasks.length, turns);
      assert.equal(status.sessions[0].tasks.at(-1).requestId, "req-" + (turns - 1));
      assert.deepEqual(status.uncertainReceipts.map(c => c.commandId), ["pending"]);
      assert.equal(history.length, 2 * turns);
      assert.equal(history.at(-1).content, content + (turns - 1));
      if (n >= 0) {
        times.listMs.push(listed - start);
        times.statusMs.push(inspected - listed);
        times.historyMs.push(end - inspected);
      }
    }
    const median = a => Number(a.sort((x, y) => x - y)[Math.floor(a.length / 2)].toFixed(2));
    return { turns, samples, ...Object.fromEntries(Object.entries(times).map(([k, v]) => [k, median(v)])) };
  } finally {
    await host?.close();
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  }
}

if (require.main === module) {
  measure(path.resolve(process.argv[2] || ".")).then(result => console.log(JSON.stringify(result)));
}
module.exports = { measure };
