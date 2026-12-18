"use strict";

// Offline regressions for mission coordination. The engine, journal and tool
// handlers are real. Dispatch, verification and wake callbacks are local fakes.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRuntimeStore } = require("../../../src/agents/runtime");
const { createAgentManagementService } = require("../../../src/agents/capabilities/agentManagement/service");
const { createMissionEngine } = require("../../../src/runtime/daemon/missionEngine");
const tools = require("../../../src/tools/tier2/runtimeCoordination");

const first = { mission_id: "csv", step_id: "build" };

// Keep the original scripted controller for comparison with drive.js, which
// exercises runtime assignment, workspace changes and executable checks.
async function driveRework({ missions, call, manager, events, product, fixable }) {
  for (let turn = 1; turn <= 4; turn++) {
    const { digest } = missions.get(first.mission_id);
    if (digest.status !== "active") return;
    const step = digest.steps.find(s => s.status === "ready");
    assert.ok(step, "No eligible step after all simulated reports were handled");
    assert.equal(digest.steps.find(s => s.id === "button").status, "done");
    if (step.id === "integrate") {
      const result = await missions.verifyStep({ mission_id: first.mission_id, step_id: step.id });
      events.push({ integration: result.decision });
      return;
    }
    assert.equal(step.id, first.step_id);
    const retry = await call("delegate_task", {
      ...first, target: "api", command_id: "redo-" + turn,
      objective: "Add missing amount column. Keep order_id and the existing UI.",
      acceptance_criteria: ["Header equals order_id,amount"],
    });
    assert.equal(retry.ok, true);
    const id = retry.task.taskId;
    if (fixable) product.header = "order_id,amount";
    await manager.report({ entry_id: "redo-" + turn, task_id: id, agent_id: "api", phase: "done", summary: product.header });
    const valid = product.header === "order_id,amount";
    const decision = await call("accept_task", { task_id: id, outcome: valid ? "accepted" : "rejected",
      reason: valid ? "verified both columns" : "missing CSV column" });
    assert.equal(decision.ok, true);
    events.push({ worker: "api", retry: turn, decision: decision.mission_decision });
  }
  throw new Error("Scripted experiment exceeded its turn limit");
}

async function observe(name, options) {
  const { decisions, rejectDispatch, gate, failWake, split, missingColumn, check = "smoke", proposal } = options;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-coordination-"));
  try {
    const checks = [], wakes = [], events = [];
    const product = { header: missingColumn ? "order_id" : "order_id,amount", button: false };
    let manager, seq = 0;
    const missions = createMissionEngine({
      projectRoot: root,
      getDelegatedTask: id => manager.snapshot().tasks[id],
      wake: async ({ stepId }) => {
        wakes.push({ stepId, threw: Boolean(failWake) });
        if (failWake) throw new Error("synthetic wake failure");
      },
      runVerifyCommand: async ({ command }) => {
        // Both samples contain an ID. Only the targeted check validates the required amount.
        const checksByName = {
          smoke: product.header.startsWith("order_id"),
          button: product.button,
          "csv-columns": product.header === "order_id,amount",
          combined: product.button && product.header === "order_id,amount",
        };
        const ok = checksByName[command];
        assert.equal(typeof ok, "boolean");
        checks.push({ command, ok });
        return { ok, exitCode: ok ? 0 : 1, excerpt: ok ? "ok" : "missing CSV column" };
      },
    });
    manager = createAgentManagementService({
      store: createRuntimeStore({ workspaceRoot: root, namespace: "main-control", sessionId: "control" }),
      checkDelegation: missions.checkDelegation,
      linkDelegation: missions.linkDelegatedTask,
      dispatch: async () => rejectDispatch
        ? { ok: false, code: "dispatch_failed", error: "synthetic failure before delivery" }
        : { ok: true, receipt: { seq: ++seq } },
    });
    const ctx = { callerTier: "controller", sessionId: "demo", requestId: "test", agentManagement: manager, missions };
    const call = (tool, args) => tools.find(def => def.name === tool).handler(ctx, args);
    missions.create({ id: first.mission_id, title: "Export orders", steps: [
      { id: first.step_id, title: split ? "Build export API" : "Build CSV export", gate: Boolean(gate),
        verify_commands: [check], max_retries: 2 },
      ...(split ? [{ id: "button", title: "Render button", verify_commands: ["button"] }] : []),
      { id: "integrate", title: "Run integration", depends_on: split ? [first.step_id, "button"] : [first.step_id],
        verify_commands: ["combined"] },
    ] });

    if (gate) {
      await missions.verifyStep(first);
      const [pending] = missions.listPendingBlockers();
      const approval = await missions.resolveBlocker({ ...first, blocker_id: pending.blocker.id, action: "approve" });
      events.push({ approvalRecorded: approval.ok });
    } else {
      const tasks = {};
      for (const worker of rejectDispatch ? ["api"] : ["api", "ui"]) {
        const result = await call("delegate_task", {
          ...first, step_id: split && worker === "ui" ? "button" : first.step_id,
          target: worker, command_id: worker,
          objective: worker === "api" ? "Export both required columns" : "Render export button",
        });
        if (rejectDispatch) {
          assert.equal(result.ok, false);
          events.push({ dispatch: result.code, task: manager.snapshot().tasks[result.taskId]?.status });
          break;
        }
        assert.equal(result.ok, true);
        tasks[worker] = result.task.taskId;
      }
      for (const [worker, taskId] of Object.entries(tasks)) {
        if (worker === "ui") product.button = true;
        await manager.report({ entry_id: worker, task_id: taskId, agent_id: worker, phase: "done",
          summary: worker === "api" ? product.header : "Export button rendered" });
      }
      for (const [worker, outcome] of decisions || []) {
        const result = await call("accept_task", {
          task_id: tasks[worker], outcome, reason: outcome === "accepted" ? "meets criteria" : "missing CSV column",
        });
        assert.equal(result.ok, true);
        events.push({ worker, outcome, decision: result.mission_decision });
      }
      if (proposal) {
        await driveRework({ missions, call, manager, events, product, fixable: proposal === "fixable" });
      }
    }
    // Read the durable snapshot through a fresh engine, without retrying any operation.
    const reader = createMissionEngine({ projectRoot: root });
    const { digest } = reader.get(first.mission_id);
    if (proposal) {
      assert.equal(digest.status, proposal === "fixable" ? "completed" : "needs_you");
      assert.equal(digest.steps.find(s => s.id === "integrate").status, proposal === "fixable" ? "done" : "pending");
      assert.equal(checks.filter(c => c.command === "button").length, 1);
      assert.equal(checks.filter(c => c.command === "combined" && c.ok).length, proposal === "fixable" ? 1 : 0);
      assert.equal(events.filter(e => e.retry).length, proposal === "fixable" ? 1 : 2);
    } else {
      const needsWork = Boolean(missingColumn || rejectDispatch);
      assert.equal(digest.steps[0].status, needsWork ? "ready" : "done");
      assert.equal(digest.steps.at(-1).status, needsWork ? "pending" : "ready");
      if (split) assert.equal(digest.steps[1].status, "done");
      assert.deepEqual(wakes, [{ stepId: needsWork ? "build" : "integrate", threw: Boolean(failWake) }]);
      assert.equal(digest.pending_wakes, failWake ? 1 : 0);
      assert.equal(digest.wake_retrying, Boolean(failWake));
      assert.equal(reader.listPendingBlockers().length, 0);
    }
    return { name, events, checks, wakes, saved: {
      mission: digest.status, steps: Object.fromEntries(digest.steps.map(s => [s.id, s.status])),
      pendingDecisions: reader.listPendingBlockers().length,
      pendingWakes: digest.pending_wakes, retryingWake: digest.wake_retrying,
    } };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function runCases(proposal = false) {
  const rejectApi = ["api", "rejected"], acceptUi = ["ui", "accepted"];
  const rejectedFirst = { decisions: [rejectApi, acceptUi], missingColumn: true };
  const rejectedLast = { decisions: [acceptUi, rejectApi], missingColumn: true };
  const scenarios = [
    ["both accepted", { decisions: [["api", "accepted"], acceptUi] }],
    ["API rejected first", rejectedFirst],
    ["API rejected last", rejectedLast],
    ["API rejected first, targeted check", { ...rejectedFirst, check: "csv-columns" }],
    ["API rejected first, separate steps", { ...rejectedFirst, split: true }],
    ["API rejected last, separate steps", { ...rejectedLast, split: true }],
    ["dispatch failed", { rejectDispatch: true }],
    ["approval, wake returned", { gate: true }],
    ["approval, wake threw", { gate: true, failWake: true }],
  ];
  const scripted = { split: true, check: "csv-columns", proposal: "fixable" };
  const proposalScenarios = [
    ["simulated main, API rejected first", { ...rejectedFirst, ...scripted }],
    ["simulated main, API rejected last", { ...rejectedLast, ...scripted }],
    ["simulated main, API still incomplete", { ...rejectedLast, ...scripted, proposal: "unresolved" }],
  ];
  const results = [];
  for (const [name, config] of proposal ? proposalScenarios : scenarios) results.push(await observe(name, config));
  return results;
}

module.exports = { runCases };
if (require.main === module) runCases(process.argv.includes("--proposal")).then(results => {
  for (const result of results) console.log(JSON.stringify(result));
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
