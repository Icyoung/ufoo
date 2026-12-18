"use strict";

// Real controller tools, durable ledgers, assignment policy and shell checks.
// Worker edits and controller judgments are scripted. No credential or model
// is needed. The independent check uses different records from the handoff.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRuntimeStore } = require("../../../src/agents/runtime");
const { createAgentManagementService } = require("../../../src/agents/capabilities/agentManagement/service");
const { createMissionEngine } = require("../../../src/runtime/daemon/missionEngine");
const { dispatchReady } = require("../../../src/runtime/daemon/missionDispatch");
const tools = require("../../../src/tools/tier2/runtimeCoordination");

function plan() {
  return {
    operation: "create", mission_id: "csv", title: "Filtered order export", goal: "Export the selected orders. Do not commit.",
    steps: [
      { id: "api", title: "Serialize orders", execution: "worker", write_scope: ["api.cjs"],
        acceptance_criteria: ["Include order_id and amount"], verify_commands: ["node check.cjs api"] },
      { id: "ui", title: "Export button", execution: "worker", write_scope: ["button.cjs"],
        acceptance_criteria: ["Pass the active filter"], verify_commands: ["node check.cjs ui"] },
      { id: "combine", title: "Export filtered CSV", execution: "integrate", depends_on: ["api", "ui"],
        acceptance_criteria: ["Only paid orders, with both columns"], verify_commands: ["node check.cjs combined"] },
    ],
  };
}

function sandbox(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-orders-"));
  const messages = [], wakes = [], events = [], agents = [];
  const write = (file, data) => fs.writeFileSync(path.join(root, file), data);
  const store = createRuntimeStore({ workspaceRoot: root, namespace: "main-control", sessionId: "control" });
  let manager;
  const missions = createMissionEngine({
    projectRoot: root, wake: async item => wakes.push(item), emit: event => events.push(event),
    getDelegatedTask: id => manager.snapshot().tasks[id], onWithdraw: task => manager.recordWithdrawal(task), ...overrides.engine,
  });
  manager = createAgentManagementService({
    store, missions,
    launch: async ({ agent }) => {
      const id = agent + ":" + (agents.length + 1);
      agents.push({ id, launch_mode: "internal", agent_type: agent, activity_state: "idle" });
      return { ok: true, agent_id: id };
    },
    dispatch: async request => ({ ok: true, receipt: { seq: messages.push(request) } }),
    ...overrides.service,
  });
  const context = { callerTier: "controller", sessionId: "owner", agentManagement: manager, missions,
    dispatchMissionSteps: (mission, ctx) => dispatchReady({ mission, context: ctx, defaultAgent: "codex", getAgents: () => agents,
      authorize: overrides.authorize || (async () => true) }) };
  let calls = 0;
  const call = (name, args) => tools.find(tool => tool.name === name).handler({ ...context, requestId: "turn-" + (++calls) }, args);
  const command = args => call("manage_mission", { mission_id: "csv", ...args });
  const tasks = () => Object.values(manager.snapshot().tasks);
  const current = stepId => tasks().filter(task => task.stepId === stepId).at(-1);
  const report = (stepId, summary, phase = "done") => {
    const task = current(stepId);
    return manager.report({ task_id: task.taskId, agent_id: task.workerId,
      entry_id: phase + "-" + task.taskId, phase, summary });
  };
  const decide = (id, outcome = "accepted", reason = "Acceptance sample inspected") =>
    call("accept_task", { task_id: current(id).taskId, outcome, reason });
  const read = () => missions.get("csv").mission;
  const cleanup = () => fs.rmSync(root, { force: true, recursive: true });
  return { root, store, write, context, call, command, tasks, current, report, decide, read, cleanup, messages, missions, manager, agents, events, wakes };
}

const checks = [
  'const assert = require("node:assert/strict");',
  'const test = process.argv[2];',
  'if (test === "api") assert.equal(require("./api.cjs")([]), "order_id,amount");',
  'if (test === "ui") assert.deepEqual(require("./button.cjs")([{state:"open"},{state:"paid"}],"paid",rows=>rows), [{state:"paid"}]);',
  'if (test === "combined") {',
  '  const rows = [{id:81,amount:3,state:"open"},{id:74,amount:28,state:"paid"},{id:2,amount:0,state:"paid"}];',
  '  const csv = require("./button.cjs")(rows, "paid", require("./api.cjs"));',
  '  assert.equal(csv, "order_id,amount\\n74,28\\n2,0");',
  '}',
].join("\n");
const button = "module.exports = (rows, state, serialize) => serialize(rows.filter(row => row.state === state));";
const api = 'module.exports = rows => ["order_id,amount", ...rows.map(row => row.id + "," + row.amount)].join("\\n");';
const broken = 'module.exports = rows => "order_id";';

async function drive({ apiFirst, exhausted = false, verificationFailure = false }) {
  const env = sandbox();
  try {
    env.write("check.cjs", checks);
    const creation = await env.command(plan());
    assert.equal(creation.dispatches.length, 2);
    assert.ok(creation.dispatches.every(row => row.ok && row.status === "queued"));
    env.write("button.cjs", button);
    env.write("api.cjs", broken);
    const original = env.current("api");
    const uiTask = env.current("ui").taskId;
    for (const id of apiFirst ? ["api", "ui"] : ["ui", "api"]) {
      await env.report(id, id === "api" ? "CSV has order_id" : "The button applies the current filter");
      const reject = id === "api" && !verificationFailure;
      const outcome = await env.decide(id, reject ? "rejected" : "accepted", reject ? "Missing amount column" : "Inspect using required checks");
      assert.equal(outcome.ok, true);
    }
    assert.equal(env.read().steps[1].status, "done");
    assert.equal(env.read().steps[2].status, "pending");
    assert.equal(env.current("api").workerId, original.workerId);
    assert.notEqual(env.current("api").taskId, original.taskId);
    assert.match(env.messages.at(-1).message, /amount/);
    for (let retry = 1; retry <= 2; retry++) {
      if (!exhausted) env.write("api.cjs", api);
      await env.report("api", exhausted ? "Incomplete" : "Both fields serialized in api.cjs");
      await env.decide("api", exhausted ? "rejected" : "accepted", exhausted ? "Still missing amount" : "Fields present");
      if (!exhausted) break;
    }
    assert.equal(env.current("ui").taskId, uiTask);
    assert.equal(env.agents.length, 2);
    if (!exhausted) {
      assert.equal(env.wakes.at(-1)?.stepId, "combine");
      const integrated = await env.command({ operation: "verify_step", step_id: "combine" });
      assert.equal(integrated.decision, "done", integrated.error || JSON.stringify(integrated.verify_result));
      assert.equal(integrated.verify_result.versions.length, 2);
    }
    const result = createMissionEngine({ projectRoot: env.root }).get("csv").digest;
    assert.equal(result.status, exhausted ? "needs_you" : "completed");
    assert.equal(result.steps[2].verification, exhausted ? "not_run" : "passed");
    return { apiFirst, exhausted, verificationFailure, workers: env.agents.length, apiJobs: env.tasks().filter(t => t.stepId === "api").length,
      uiJobs: env.tasks().filter(t => t.stepId === "ui").length, status: result.status, integration: result.steps[2].verification };
  } finally { env.cleanup(); }
}

async function main() {
  for (const options of [{ apiFirst: true }, { apiFirst: false }, { apiFirst: true, verificationFailure: true }, { apiFirst: false, exhausted: true }]) {
    console.log(JSON.stringify(await drive(options)));
  }
}

module.exports = { sandbox, plan, drive, api, button, checks };
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
