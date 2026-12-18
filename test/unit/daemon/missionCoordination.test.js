"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createMissionEngine } = require("../../../src/runtime/daemon/missionEngine");
const { dispatchReady, selectWorker } = require("../../../src/runtime/daemon/missionDispatch");
const { createAgentManagementService } = require("../../../src/agents/capabilities/agentManagement/service");
const { drive, plan, sandbox, api, button, checks } = require("../../fixtures/mission-coordination/drive");

describe("mission delivery and advancement", () => {
  let env;
  const open = overrides => (env = sandbox(overrides));
  const pass = async ({ command }) => ({ ok: true, exitCode: 0, command, excerpt: "ok" });
  const verify = step_id => env.command({ operation: "verify_step", step_id });
  const finish = async id => {
    await env.report(id, "Verified " + id);
    return env.decide(id);
  };
  afterEach(() => { env?.cleanup(); env = null; });

  test("original nine failure cases and three proposed coordination scenarios remain reproducible", async () => {
    const { runCases } = require("../../fixtures/mission-coordination/observe");
    expect(await runCases()).toHaveLength(9);
    expect(await runCases(true)).toHaveLength(3);
  });

  test.each([true, false])("real scoped CSV checks preserve the button and only redo the API (apiFirst=%s)", async apiFirst => {
    expect(await drive({ apiFirst })).toMatchObject({ status: "completed", workers: 2, apiJobs: 2, uiJobs: 1, integration: "passed" });
  });

  test("a failing command can find an error missed by the reviewer", async () => {
    expect(await drive({ apiFirst: false, verificationFailure: true })).toMatchObject({ status: "completed", apiJobs: 2, uiJobs: 1 });
  });

  test("two unsuccessful retries stop before integration", async () => {
    expect(await drive({ apiFirst: true, exhausted: true })).toMatchObject({ status: "needs_you", apiJobs: 3, uiJobs: 1, integration: "not_run" });
  });

  test.each([true, false])("required contributions converge after any report order, even without a journal lookup (%s)", async rejectFirst => {
    open();
    const engine = createMissionEngine({ projectRoot: env.root, wake: jest.fn(), runVerifyCommand: pass });
    engine.create({ id: "csv", title: "orders", steps: [{ id: "impl" }, { id: "review", depends_on: ["impl"] }] });
    const tasks = ["api", "ui"].map(taskId => ({ missionId: "csv", stepId: "impl", taskId }));
    tasks.forEach(task => engine.linkDelegatedTask(task));
    const order = rejectFirst ? tasks : [...tasks].reverse();
    for (const task of order) await engine.onDelegatedTaskDecision({ task, outcome: task.taskId === "api" ? "rejected" : "accepted", reason: task.taskId });
    const [work, integration] = env.read().steps;
    expect(work).toMatchObject({ status: "ready", retry_count: 1, attempt: 1 });
    expect(integration.status).toBe("pending");
    expect(await verify("impl")).toMatchObject({ code: "unresolved_deliveries" });
    expect(await env.command({ operation: "update_step", step_id: "impl", status: "done" })).toMatchObject({ code: "unresolved_deliveries" });
    expect(await engine.onDelegatedTaskDecision({ task: tasks[0], outcome: "accepted" })).toEqual({ matched: false });
    expect(env.read().steps[0].retry_count).toBe(1);
  });

  test("multiple rejected parts need separate replacements without charging another retry for an unchanged part", async () => {
    open();
    const e = env.missions;
    e.create({ id: "csv", title: "all parts" });
    const task = (id, attempt = 0) => ({ missionId: "csv", stepId: "step-1", taskId: id, missionAttempt: attempt });
    for (const id of ["a", "b"]) e.linkDelegatedTask(task(id));
    for (const id of ["b", "a"]) await e.onDelegatedTaskDecision({ task: task(id), outcome: "rejected", reason: "Missing " + id });
    expect(e.linkDelegatedTask(task("unspecified", 1))).toMatchObject({ code: "replacement_required" });
    expect(e.linkDelegatedTask({ ...task("c", 1), replacesTaskId: "a" }).ok).toBe(true);
    await e.onDelegatedTaskDecision({ task: task("c", 1), outcome: "accepted" });
    expect(env.read().steps[0]).toMatchObject({ status: "ready", retry_count: 1, attempt: 2 });
    expect(e.linkDelegatedTask({ ...task("d", 2), replacesTaskId: "a" })).toMatchObject({ code: "stale_replacement" });
    e.linkDelegatedTask({ ...task("d", 2), replacesTaskId: "b" });
    await e.onDelegatedTaskDecision({ task: task("d", 2), outcome: "accepted" });
    expect(env.read().status).toBe("completed");
  });

  test("an alternative needs explicit read-only intent and waits for every active candidate to settle", async () => {
    open();
    const alternatives = { id: "research", delivery_mode: "alternatives" };
    expect((await env.command({ operation: "create", title: "pick one", steps: [alternatives] })).ok).toBe(false);
    await env.command({ operation: "create", title: "pick one", steps: [{ ...alternatives, read_only: true }] });
    const tasks = ["one", "two"].map(taskId => ({ missionId: "csv", stepId: "research", taskId }));
    tasks.forEach(task => env.missions.linkDelegatedTask(task));
    expect((await env.missions.onDelegatedTaskDecision({ task: tasks[0], outcome: "accepted" })).decision).toBe("waiting_siblings");
    expect((await env.missions.onDelegatedTaskDecision({ task: tasks[1], outcome: "rejected" })).decision).toBe("done");
    expect(env.read().steps[0].retry_count).toBe(0);
  });

  test("queue receipts and delivery acknowledgements never claim the worker started", async () => {
    open();
    await env.command(plan());
    const task = env.current("api");
    expect(env.read().steps[0]).toMatchObject({ status: "queued", started_at: "", deliveries: [{ phase: "queued" }] });
    env.manager.delivery({ subscriber: task.workerId, event: task.dispatchReceipt.receipt, status: "ok" });
    expect(env.read().steps[0]).toMatchObject({ status: "queued", deliveries: [{ phase: "delivered" }] });
    await env.report("api", "started", "start");
    expect(env.read().steps[0]).toMatchObject({ status: "running", deliveries: [{ phase: "running" }] });
    await env.report("api", "ready");
    expect(env.read().steps[0].deliveries[0].phase).toBe("reported");
    expect((await verify("api")).code).toBe("waiting_siblings");
    expect((await env.command({ operation: "advance" })).dispatches).toBeUndefined();
    expect(env.messages).toHaveLength(2);
  });

  test.each(["workers", "scope"])("serializes at a worker or file limit (%s) and reuses a free owner", async mode => {
    open({ engine: { runVerifyCommand: pass } });
    const input = plan();
    if (mode === "workers") input.max_workers = 1;
    else {
      input.steps[0].write_scope = ["src/export"];
      input.steps[1].write_scope = ["src/Export/view.js"];
    }
    const result = await env.command(input);
    expect(result.dispatches).toHaveLength(1);
    expect(env.read().steps.map(s => s.status)).toEqual(["queued", "ready", "pending"]);
    expect((await env.command({ operation: "advance" })).dispatches).toBeUndefined();
    await finish("api");
    expect(env.messages).toHaveLength(2);
    expect(env.current("ui").workerId).toBe(env.current("api").workerId);
    expect(env.agents).toHaveLength(1);
  });

  test("automatic assignment never uses an external, busy, grouped, other-session or wrong-engine worker", () => {
    const agents = ["active", "external", "busy", "group", "other", "wrong", "worktree"].map(id => ({ id, agent_type: "codex", launch_mode: "internal", activity_state: "idle" }));
    agents[1].launch_mode = "external";
    agents[2].activity_state = "running";
    agents[3].group_id = "group";
    agents[5].agent_type = "claude";
    agents[6].worktree_root = "/other/checkout";
    const tasks = agents.map(a => ({ workerId: a.id, status: "accepted", parentSessionId: a.id === "other" ? "other" : "owner" }));
    const args = { agent: "codex", mission: { id: "csv", owner_session_id: "owner" }, step: {}, agents, tasks, reserved: new Set() };
    expect(selectWorker(args)).toBe("active");
    agents[0].activity_state = "ready";
    expect(selectWorker(args)).toBe("active");
    expect(selectWorker({ ...args, step: { reassignment: { worker_id: "active" } } })).toBe("");
    expect(selectWorker({ ...args, reserved: new Set(["active"]) })).toBe("");
    tasks.push({ workerId: "active", status: "queued" });
    expect(selectWorker(args)).toBe("");
  });

  test("controller authorization and session ownership are checked before launch", async () => {
    open({ authorize: async () => false });
    const input = await env.command(plan());
    expect(input.dispatches[0].code).toBe("authorization_required");
    expect(env.agents).toHaveLength(0);
    const authorize = jest.fn();
    expect(await dispatchReady({ mission: env.read(), context: { ...env.context, sessionId: "someone-else" }, authorize })).toEqual([]);
    expect(authorize).not.toHaveBeenCalled();
    expect((await verify("api")).code).toBe("delivery_required");
  });

  test("changed files invalidate integration, replan preserves unrelated results and spent retries", async () => {
    open();
    env.write("api.cjs", api);
    env.write("button.cjs", button);
    env.write("check.cjs", checks);
    await env.command(plan());
    await env.report("api", "Forgot amount");
    await env.decide("api", "rejected", "Amount is required");
    await finish("api");
    await finish("ui");
    const before = env.read();
    env.write("api.cjs", api + "\n// Contract edit");
    expect(await verify("combine")).toMatchObject({ code: "stale_input" });
    expect(env.missions.get("csv").digest.steps[0].verification).toBe("stale");
    const replan = { operation: "replan", step_id: "api", reason: "Include zero amounts", expected_revision: env.read().revision };
    const next = await env.command(replan);
    expect(next.affected).toEqual(["api", "combine"]);
    expect(env.read().steps[0]).toMatchObject({ retry_count: 1, attempt: 2, status: "queued" });
    expect(env.read().steps[1]).toEqual(before.steps[1]);
    expect(env.read().steps[2].status).toBe("pending");
    expect(env.messages.at(-1).message).toContain("Include zero amounts");
    expect((await env.command(replan)).code).toBe("stale_mission");
    await finish("api");
    expect((await verify("combine")).decision).toBe("done");
  });

  test("an in-flight scope change survives restart and takes effect after the old report without duplicate work", async () => {
    open({ engine: { runVerifyCommand: pass } });
    await env.command(plan());
    const previous = env.current("api");
    const result = await env.command({ operation: "replan", step_id: "api", expected_revision: env.read().revision,
      reason: "Export the order currency as well", objective: "Serialize order_id, amount and currency",
      acceptance_criteria: ["Include currency"] });
    expect(result).toMatchObject({ ok: true, decision: "replan_pending", affected: ["api", "combine"] });
    expect(env.missions.checkDelegation({ missionId: "csv", stepId: "api" }).code).toBe("replan_pending");
    expect((await verify("api")).code).toBe("replan_pending");
    await finish("ui");
    expect(env.messages).toHaveLength(2);
    const reopened = createMissionEngine({ projectRoot: env.root, getDelegatedTask: id => env.manager.snapshot().tasks[id], runVerifyCommand: pass });
    expect(reopened.get("csv").mission.pending_replan.reason).toContain("currency");
    env.context.missions = reopened;
    await env.report("api", "Old format, two columns");
    expect((await env.decide("api", "rejected", "Replaced by new requirement")).mission_decision).toBe("replanned");
    expect(env.read().pending_replan).toBeUndefined();
    expect(env.read().steps[0]).toMatchObject({ attempt: 1, retry_count: 0, status: "queued", objective: "Serialize order_id, amount and currency" });
    expect(env.messages).toHaveLength(3);
    expect(env.messages[2].message).toContain("Include currency");
    expect(await reopened.onDelegatedTaskDecision({ task: previous, outcome: "accepted" })).toEqual({ matched: false });
    await finish("api");
    expect(env.read().steps.map(s => s.status)).toEqual(["done", "done", "ready"]);
    expect((await verify("combine")).mission.status).toBe("completed");
  });

  test("contract changes transmit just the affected upstream evidence to the downstream worker", async () => {
    open({ engine: { runVerifyCommand: pass } });
    await env.command(plan());
    await finish("api");
    await finish("ui");
    const result = await env.command({ operation: "replan", expected_revision: env.read().revision,
      step_id: "api", recheck_steps: ["ui"], reason: "Add currency to the response" });
    expect(result.affected).toEqual(["api", "ui", "combine"]);
    expect(env.read().steps[1].status).toBe("pending");
    await env.report("api", "Response now includes currency");
    await env.decide("api");
    expect(env.current("ui").handoff.inputs[0]).toMatchObject({ step: "api", attempt: 1, summary: "Response now includes currency", checks: "passed" });
    expect(env.current("ui").handoff.inputs[0].version).toHaveLength(64);
    expect(env.read().steps[2].status).toBe("pending");
  });

  test("scope validation and integration ownership cannot be bypassed", async () => {
    open({ engine: { runVerifyCommand: pass } });
    fs.symlinkSync(os.tmpdir(), path.join(env.root, "outside"));
    for (const name of ["../secret", "/tmp/secret", ".git", ".ufoo/missions", "outside/file", "src/**"]) {
      const input = plan();
      input.steps[0].write_scope = [name];
      expect((await env.command(input)).ok).toBe(false);
    }
    const incomplete = plan();
    incomplete.steps.pop();
    expect((await env.command(incomplete)).ok).toBe(false);
    const valid = plan();
    valid.steps[2].verify_commands = [];
    await env.command(valid);
    await finish("api");
    await finish("ui");
    expect(env.missions.checkDelegation({ missionId: "csv", stepId: "combine" }).code).toBe("owner_required");
    expect((await verify("combine")).code).toBe("evidence_required");
    expect((await env.command({ operation: "update_step", step_id: "combine", status: "done", evidence: ["invented"] })).ok).toBe(false);
    expect(env.read().status).toBe("active");
  });

  test("only explicit user action can raise the retry limit, and an old gate cannot approve modified files", async () => {
    open({ engine: { runVerifyCommand: pass } });
    const input = plan();
    input.steps[0].gate = true;
    input.max_retries = 0;
    await env.command(input);
    expect((await env.command({ operation: "update_step", step_id: "api", max_retries: 2 })).code).toBe("approval_required");
    await finish("api");
    env.write("api.cjs", api);
    const blocker = env.missions.listPendingBlockers()[0];
    expect((await env.command({ operation: "resolve_blocker", action: "approve" })).code).toBe("human_decision_required");
    expect(await env.missions.handleOperation({ operation: "resolve_blocker", action: "approve", mission_id: "csv",
      step_id: "api", blocker_id: blocker.blocker.id })).toMatchObject({ code: "stale_input" });
    expect(env.read().status).toBe("needs_you");
  });

  test("the submitted version and assigning session must match before recording acceptance", async () => {
    open({ engine: { runVerifyCommand: pass } });
    await env.command(plan());
    env.write("api.cjs", api);
    await env.report("api", "Checked");
    const task = env.current("api");
    expect(task.submittedVersion).toHaveLength(64);
    expect(env.manager.accept({ task_id: task.taskId, outcome: "accepted", reason: "Looks good" },
      { sessionId: "different" })).toMatchObject({ ok: false, code: "owner_required" });
    env.write("api.cjs", "// A newer edit");
    expect(await env.decide("api")).toMatchObject({ ok: false, code: "stale_delivery" });
    expect(env.current("api").status).toBe("reported");
    expect((await env.decide("api", "rejected", "Review the new version")).mission_decision).toBe("rework");
    expect(env.current("api").replacesTaskId).toBe(task.taskId);
    expect(env.current("ui").status).toBe("queued");
  });

  test("deferred acceptance cannot verify changed files or reuse the previous attempt", async () => {
    const check = jest.fn().mockResolvedValue({ ok: false, command: "sample", exitCode: 1, excerpt: "regression" });
    open({ engine: { runVerifyCommand: check } });
    await env.command(plan());
    env.write("api.cjs", api);
    await env.report("api", "Tested");
    const result = await env.call("accept_task", { task_id: env.current("api").taskId, outcome: "accepted",
      reason: "Review in a separate turn", defer_step_verify: true });
    expect(result.mission_decision).toBe("deferred_verify");
    env.write("api.cjs", api + "\n");
    expect((await verify("api")).code).toBe("stale_delivery");
    expect(check).not.toHaveBeenCalled();
    env.write("api.cjs", api);
    expect((await env.command({ operation: "verify_step", step_id: "api", auto_wake: false })).decision).toBe("rework");
    expect((await verify("api")).code).toBe("delivery_required");
    expect(check).toHaveBeenCalledTimes(1);
  });

  test.each([{ active: false, pending: true }, { active: true, pending: false }])("a paused writer with outstanding work cannot be replaced (%j)", async observation => {
    open({ engine: { inspectWorker: async () => observation } });
    await env.command({ ...plan(), max_workers: 1 });
    const task = env.current("api");
    env.missions.pause("csv");
    expect(env.read().steps[0].suspended_deliveries).toEqual([task.taskId]);
    await env.missions.resume("csv");
    expect(env.read().status).toBe("needs_you");
    const { id, kind } = env.read().blocker;
    expect(kind).toBe("delivery_uncertain");
    const retry = { operation: "resolve_blocker", action: "retry", mission_id: "csv", step_id: "api", blocker_id: id };
    expect((await env.missions.handleOperation(retry)).code).toBe("delivery_pending");
    await env.report("api", "Late completion");
    expect((await env.decide("api")).code).toBe("stale_attempt");
    await env.missions.reconcile({ startup: true });
    expect(env.messages).toHaveLength(1);
    expect(env.wakes).toHaveLength(0);
  });

  test("pause during launch releases an explicitly unsent message without charging a retry", async () => {
    open({ service: { launch: async () => {
      env.missions.pause("csv");
      return { ok: true, agent_id: "codex:old" };
    } } });
    await env.command({ ...plan(), max_workers: 1 });
    expect(env.current("api").status).toBe("failed");
    expect(env.messages).toHaveLength(0);
    const resumed = await env.missions.resume("csv", "", { autoWake: false });
    expect(resumed.mission.steps[0]).toMatchObject({ status: "ready", attempt: 1, retry_count: 0 });
    await env.missions.reconcile({ startup: true, ownerBusy: () => false });
    expect(env.wakes).toHaveLength(0);
  });

  test("interrupted verification does not orphan a sibling that finishes during the decision", async () => {
    open({ engine: { runVerifyCommand: pass } });
    await env.command(plan());
    const task = env.current("api");
    await env.report("api", "Ready");
    await env.call("accept_task", { task_id: task.taskId, outcome: "accepted", defer_step_verify: true, reason: "Verify later" });
    require("../../../src/coordination/missions").mutateMission(env.root, "csv", doc => {
      Object.assign(doc.steps[0], { status: "verifying", verification_id: "crashed" });
    });
    env.missions.recoverInterruptedVerifications();
    expect(env.read().blocker.kind).toBe("verification_interrupted");
    await env.report("ui", "Ready during decision");
    expect(env.current("ui").submittedVersion).toHaveLength(64);
    await env.missions.resolveBlocker({ mission_id: "csv", action: "retry", step_id: "api", blocker_id: env.read().blocker.id, auto_wake: false });
    await env.missions.reconcile({ startup: true });
    expect((await env.decide("ui")).ok).toBe(true);
    expect(env.read().steps[1].status).toBe("done");
    expect(env.tasks().filter(t => t.stepId === "ui")).toHaveLength(1);
  });

  test("added steps retain the mission retry ceiling and validate new scopes", async () => {
    open();
    await env.command({ ...plan(), max_retries: 1 });
    fs.symlinkSync(os.tmpdir(), path.join(env.root, "elsewhere"));
    const extra = { id: "extra", execution: "worker", read_only: true, acceptance_criteria: ["Find docs"], max_retries: 10 };
    expect((await env.command({ operation: "update_step", add_steps: [{ id: "unsafe", write_scope: ["elsewhere/file"] }] })).ok).toBe(false);
    expect((await env.command({ operation: "update_step", add_steps: [extra] })).ok).toBe(true);
    expect(env.read().steps.at(-1).max_retries).toBe(1);
    expect((await env.command({ operation: "update_step", step_id: "api", status: "failed" })).code).toBe("work_in_flight");
  });

  test("receipt, command and lost wake recovery never replays a user decision", async () => {
    const attempts = [];
    open({ engine: { wake: async job => { attempts.push(job); throw new Error("queue full"); } } });
    env.missions.create({ id: "csv", title: "approval", steps: [{ id: "gate", gate: true }, { id: "next", depends_on: ["gate"] }] }, { sessionId: "owner" });
    const pending = await verify("gate");
    await env.missions.resolveBlocker({ action: "approve", mission_id: "csv", step_id: "gate", blocker_id: pending.blocker.id });
    const approved = env.read();
    expect(approved.steps[0].status).toBe("done");
    expect(approved.continuations).toMatchObject([{ failures: 1, step_id: "next" }]);
    expect(env.missions.listPendingBlockers()).toHaveLength(0);
    const after = createMissionEngine({ projectRoot: env.root, wake: async job => attempts.push(job) });
    await Promise.all([after.reconcile({ startup: true }), after.reconcile({ startup: true })]);
    await after.reconcile({ startup: true });
    expect(attempts).toEqual([attempts[0], attempts[0]]);
    expect(env.read().continuations).toEqual([]);
    expect(env.read().revision).toBe(approved.revision);
  });

  test.each(["pause", "cancel"])("%s retires a failed wake and cannot deliver it to a new generation", async action => {
    const wake = jest.fn().mockResolvedValue({ accepted: false });
    open({ engine: { wake } });
    env.missions.create({ id: "csv", title: "pending", steps: [{ id: "a" }, { id: "b", depends_on: ["a"] }] });
    await verify("a");
    expect(env.read().continuations).toHaveLength(1);
    env.missions[action]("csv");
    if (action === "pause") await env.missions.resume("csv", "", { autoWake: false });
    await env.missions.reconcile({ startup: true });
    expect(wake).toHaveBeenCalledTimes(1);
    expect(env.read().continuations).toHaveLength(0);
  });

  test.each(["launch", "dispatch"])("a confirmed %s failure releases a reservation and wakes its owner", async stage => {
    open({ service: { [stage]: async () => ({ ok: false, code: stage + "_failed", error: "Not sent" }) } });
    await env.command({ ...plan(), max_workers: 1 });
    expect(env.tasks()).toHaveLength(1);
    expect(env.read().steps[0]).toMatchObject({ status: "ready", attempt: 1, retry_count: 1, deliveries: [{ phase: "not_sent" }] });
    expect(env.wakes).toMatchObject([{ stepId: "api", kind: "rework" }]);
  });

  test("an unknown dispatch effect cannot be retried automatically after a lost receipt", async () => {
    const dispatch = jest.fn().mockRejectedValue(new Error("receipt lost"));
    open({ service: { dispatch } });
    await env.command({ ...plan(), max_workers: 1 });
    expect(env.read().status).toBe("needs_you");
    expect(env.read().blocker.kind).toBe("delivery_uncertain");
    expect((await env.command({ operation: "advance" })).ok).toBe(false);
    await env.manager.recoverDelegations();
    await env.missions.reconcile({ startup: true });
    expect(env.wakes).toHaveLength(0);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  test("recovery repairs a task after dispatch commit but before the queue receipt was attached", async () => {
    open();
    await env.command({ ...plan(), max_workers: 1 });
    env.store.transaction(snapshot => {
      const state = snapshot.capabilityState["agent-management"].value;
      const task = Object.values(state.tasks)[0];
      delete task.dispatchReceipt;
      task.status = "planning";
      return [{ type: "capability.state_committed", capabilityId: "agent-management", version: 1, value: state }];
    });
    const manager = createAgentManagementService({ store: env.store, missions: env.missions, dispatch: jest.fn(), launch: jest.fn() });
    await manager.recoverDelegations();
    expect(env.current("api")).toMatchObject({ status: "queued", dispatchReceipt: { receipt: { seq: 1 } } });
    expect(env.messages).toHaveLength(1);
  });

  test("only a confirmed missing worker stops a long-lived task; silence never launches a second writer", async () => {
    let active = true;
    const inspectWorker = jest.fn(async () => ({ active, pending: true }));
    open({ engine: { nowFn: () => new Date(Date.now() + 300000).toISOString(), inspectWorker } });
    await env.command({ ...plan(), max_workers: 1 });
    await env.report("api", "Working", "start");
    await env.missions.reconcile();
    expect(inspectWorker).toHaveBeenCalled();
    expect(env.read().status).toBe("active");
    active = false;
    await env.missions.reconcile();
    expect(env.read().blocker).toMatchObject({ kind: "delivery_uncertain", task_id: env.current("api").taskId });
    expect(env.messages).toHaveLength(1);
    expect(env.wakes).toHaveLength(0);
  });

  test("cross-Mission and main-owned overlapping writes wait until the assigned worker finishes", async () => {
    open({ engine: { runVerifyCommand: pass } });
    await env.command(plan());
    const other = { mission_id: "another", step_id: "review" };
    await env.command({ operation: "create", mission_id: other.mission_id, title: "Another task",
      steps: [{ id: other.step_id, write_scope: ["API.cjs"], verify_commands: ["check-file"] }] });
    expect(env.missions.checkDelegation({ missionId: other.mission_id, stepId: other.step_id }).code).toBe("write_conflict");
    expect((await env.command({ ...other, operation: "update_step", status: "running" })).code).toBe("write_conflict");
    expect((await env.command({ ...other, operation: "verify_step" })).code).toBe("write_conflict");
    expect((await env.command({ operation: "update_step", status: "needs_you", step_id: "api" })).code).toBe("work_in_flight");
    await finish("api");
    expect((await env.command({ ...other, operation: "update_step", status: "running" })).ok).toBe(true);
  });

  test("a saved review without a Mission receipt produces one owner wake and no replay of the command", async () => {
    const check = jest.fn(pass);
    open({ engine: { runVerifyCommand: check } });
    await env.command(plan());
    await env.report("api", "Ready");
    const task = env.current("api");
    expect(env.manager.accept({ task_id: task.taskId, outcome: "accepted", reason: "OK" }, {
      sessionId: "owner", deferMissionHook: true,
    }).ok).toBe(true);
    for (let i = 0; i < 2; i++) await env.missions.reconcile({ ownerBusy: () => false });
    expect(env.wakes).toMatchObject([{ stepId: "api", kind: "follow_up", allowRunning: true }]);
    expect(env.read().steps[0].pending_verification).toBe(true);
    expect(check).not.toHaveBeenCalled();
    await verify("api");
    expect(check).toHaveBeenCalledTimes(1);
    expect(env.read().steps[0].status).toBe("done");
  });

  test("approval after an idle controller returns to review with the original worker and report", async () => {
    open({ engine: { runVerifyCommand: pass } });
    await env.command(plan());
    await env.report("api", "Ready for review");
    const original = env.current("api");
    const event = { missionId: "csv", sessionId: "owner" };
    await env.missions.ownerSettled(event);
    await env.missions.ownerSettled(event);
    const blocker = env.read().blocker;
    expect(blocker.kind).toBe("owner_stalled");
    await env.missions.resolveBlocker({ action: "approve", step_id: "api", mission_id: "csv", blocker_id: blocker.id });
    expect(env.read().steps[0]).toMatchObject({ status: "running", attempt: 0, delegated_task_id: original.taskId });
    expect((await env.decide("api")).mission_decision).toBe("done");
    expect(env.messages).toHaveLength(2);
  });

  test("owner follow-up is bounded, respects active work, and leaves stalled steps in the inbox", async () => {
    open({ authorize: async () => false });
    await env.command(plan());
    const event = { missionId: "csv", sessionId: "owner" };
    await env.missions.ownerSettled({ ...event, busy: true });
    await env.missions.ownerSettled({ ...event, sessionId: "outsider" });
    expect(env.wakes).toHaveLength(0);
    await env.missions.ownerSettled(event);
    await env.missions.reconcile();
    expect(env.wakes).toHaveLength(1);
    await env.missions.ownerSettled(event);
    expect(env.read().blocker.kind).toBe("owner_stalled");
    expect(env.wakes).toHaveLength(1);
  });
});
