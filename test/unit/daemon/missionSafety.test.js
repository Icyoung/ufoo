"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createMissionEngine } = require("../../../src/runtime/daemon/missionEngine");
const { readMission, mutateMission } = require("../../../src/coordination/missions");

const first = { mission_id: "work", step_id: "build" };
const second = { mission_id: "work", step_id: "review" };
const passed = { ok: true, exitCode: 0, excerpt: "ok" };

describe("Mission execution and decision boundaries", () => {
  let root, wake, runner, engine, finish;
  const current = () => readMission(root, "work");
  const open = () => createMissionEngine({ projectRoot: root, wake, runVerifyCommand: runner });
  function create(options = {}) {
    engine.create({
      id: "work", title: "Ship",
      steps: [
        { id: "build", verify_commands: ["build", "check"], ...options },
        { id: "review", depends_on: ["build"] },
      ],
    });
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-mission-safety-"));
    wake = jest.fn();
    runner = jest.fn(() => new Promise(resolve => { finish = resolve; }));
    engine = open();
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test.each(["pause", "cancel"])("%s fences late successes, failures and further commands", async operation => {
    create();
    const verifying = engine.verifyStep(first);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(open()[operation]("work").ok).toBe(true);
    runner.mockResolvedValue(passed);
    finish(passed);
    expect(await verifying).toMatchObject({ ok: false, code: "verification_interrupted" });
    expect(current().status).toBe(operation === "pause" ? "paused" : "cancelled");
    expect(current().steps[1].status).toBe("pending");
    expect(wake).not.toHaveBeenCalled();
    expect(runner).toHaveBeenCalledTimes(1);
    expect((await engine.handleOperation({ ...first, operation: "verify_step" })).ok).toBe(false);
  });

  test("pause and immediate resume cannot attach an old result to a new run", async () => {
    create();
    const verifying = engine.verifyStep(first);
    engine.pause("work");
    await engine.resume("work");
    finish({ ok: false, exitCode: 1 });
    expect((await verifying).ok).toBe(false);
    expect(current().status).toBe("needs_you");
    expect(current().steps[0].retry_count).toBe(0);
    expect(wake).not.toHaveBeenCalled();
  });

  test("only one engine may claim a verification and charge a retry", async () => {
    create({ verify_commands: ["build"] });
    const a = engine.verifyStep(first);
    const b = open().handleOperation({ ...first, operation: "verify_step" });
    expect(runner).toHaveBeenCalledTimes(1);
    finish({ ok: false, exitCode: 1 });
    expect((await a).decision).toBe("rework");
    expect(await b).toMatchObject({ ok: false, code: "verification_in_progress" });
    expect(current().steps[0].retry_count).toBe(1);
    expect(wake).toHaveBeenCalledTimes(1);
  });

  test("a successful check belongs to its own attempt, including after pausing a subsequent check", async () => {
    create({ gate: true, verify_commands: ["build"] });
    runner.mockResolvedValueOnce(passed);
    await engine.verifyStep(first);
    const outcome = () => engine.get("work").digest.steps[0].verification;
    expect(outcome()).toBe("passed");
    const blocker_id = engine.listPendingBlockers()[0].blocker.id;
    await engine.resolveBlocker({ ...first, action: "retry", blocker_id, auto_wake: false });
    expect(outcome()).toBe("not_run");
    const verifying = engine.verifyStep(first);
    engine.pause("work");
    expect(outcome()).toBe("unknown");
    finish(passed);
    await verifying;
    expect(outcome()).toBe("unknown");
  });

  test("an unknown command outcome cannot schedule a second execution", async () => {
    create();
    runner.mockResolvedValue({ ok: false, timedOut: true, exitCode: -1, excerpt: "timed out" });
    expect(await engine.verifyStep(first)).toMatchObject({ ok: false, code: "verification_interrupted" });
    expect(current().steps[0]).toMatchObject({ status: "needs_you", retry_count: 0, last_verify_result: { outcome: "unknown" } });
    expect(wake).not.toHaveBeenCalled();
  });

  test("an old worker cannot block the next generation or consume a second retry", async () => {
    create({ verify_commands: [] });
    const task = { missionId: "work", stepId: "build", taskId: "old", status: "running" };
    const live = createMissionEngine({ projectRoot: root, wake, getDelegatedTask: id => id === "old" ? task : null });
    live.linkDelegatedTask(task);
    live.pause("work");
    await live.resume("work", "", { autoWake: false });
    expect(await live.onDelegatedTaskDecision({ task, outcome: "accepted" })).toEqual({ matched: false });
    const next = { ...task, taskId: "new", missionGeneration: 1 };
    live.linkDelegatedTask({ ...next, generation: 1 });
    const reject = () => live.onDelegatedTaskDecision({ task: next, outcome: "rejected", reason: "try again" });
    expect((await reject()).matched).toBe(true);
    expect((await reject()).matched).toBe(false);
    expect(current().steps[0]).toMatchObject({ status: "ready", retry_count: 1 });
    expect(await live.handleOperation({ operation: "verify_step", ...first })).toMatchObject({ code: "unresolved_deliveries" });
    expect((await live.handleOperation({ operation: "verify_step", ...first, resolved_task_ids: ["new"],
      summary: "Owner corrected the new submission" })).ok).toBe(true);
  });

  test("step updates and one-off verification cannot remove a required gate or replace checks", async () => {
    create({ gate: true });
    for (const change of [{ gate: false }, { gate: null }, { gate: 0 }, { verify_commands: [] }]) {
      expect(await engine.handleOperation({ operation: "update_step", ...first, ...change })).toMatchObject({ ok: false });
    }
    runner.mockResolvedValue(passed);
    await engine.verifyStep({ ...first, verify_commands: ["extra"] });
    expect(runner.mock.calls.map(([spec]) => spec.command)).toEqual(["build", "check", "extra"]);
    expect(current().status).toBe("needs_you");
  });

  test("rework invalidates only the old attempt, including a worker that is still launching", async () => {
    const old = { missionId: "work", stepId: "build", taskId: "stale", status: "running" };
    const live = createMissionEngine({ projectRoot: root, wake, getDelegatedTask: id => id === "stale" ? old : null });
    live.create({ id: "work", title: "Checks", steps: [{ id: "build" }, { id: "docs" }] });
    const binding = live.checkDelegation(old);
    live.linkDelegatedTask(old);
    live.linkDelegatedTask({ missionId: "work", stepId: "docs", taskId: "other" });
    await live.handleOperation({ operation: "update_step", ...first, status: "needs_you" });
    const blocker_id = live.listPendingBlockers()[0].blocker.id;
    await live.resolveBlocker({ ...first, blocker_id, action: "retry", auto_wake: false });
    expect(live.linkDelegatedTask({ ...old, ...binding, taskId: "late" }).ok).toBe(false);
    expect(await live.onDelegatedTaskDecision({ task: old, outcome: "accepted" })).toEqual({ matched: false });
    const sibling = await live.onDelegatedTaskDecision({ task: { taskId: "other" }, outcome: "accepted" });
    expect(sibling.decision).toBe("done");
    expect(current().steps[0].status).toBe("ready");
    expect((await live.handleOperation({ operation: "verify_step", ...first })).ok).toBe(true);
    expect(current().status).toBe("completed");
  });

  test("unmet dependencies prevent linking, verification, direct completion and manual promotion", async () => {
    create();
    for (const action of [
      { operation: "verify_step" },
      ...["done", "running", "ready", "skipped", "verifying"].map(status => ({ operation: "update_step", status })),
    ]) {
      expect(await engine.handleOperation({ ...second, ...action })).toMatchObject({ ok: false, code: "dependencies_pending" });
    }
    expect(engine.linkDelegatedTask({ missionId: "work", stepId: "review", taskId: "early" }).ok).toBe(false);
    expect(current().steps[1].status).toBe("pending");
    expect(wake).not.toHaveBeenCalled();
  });

  test("no fake completions or verification records through create and add_steps", async () => {
    create({ status: "done", last_verify_result: passed });
    expect(current().steps[0]).toMatchObject({ status: "ready", last_verify_result: null });
    await engine.updateStep({ mission_id: "work", add_steps: [{ id: "ship", status: "done", depends_on: ["review"] }] });
    expect(current().steps[2].status).toBe("pending");
  });

  test("recovery requires reconciliation of unknown command outcomes without replay", async () => {
    create();
    mutateMission(root, "work", doc => { doc.steps[0].status = "verifying"; });
    const restarted = open();
    restarted.recoverInterruptedVerifications();
    expect(current().steps[0]).toMatchObject({ status: "needs_you", blocker: { kind: "verification_interrupted" } });
    expect(current().status).toBe("needs_you");
    const blocker = restarted.listPendingBlockers()[0];
    restarted.recoverInterruptedVerifications();
    expect(restarted.listPendingBlockers()[0].id).toBe(blocker.id);
    expect(runner).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();
  });

  test("a runner exception stops with an unknown outcome instead of replaying a command", async () => {
    create();
    runner.mockRejectedValue(new Error("lost connection"));
    expect(await engine.handleOperation({ ...first, operation: "verify_step" })).toMatchObject({ ok: false });
    expect(current().status).toBe("needs_you");
    expect(runner).toHaveBeenCalledTimes(1);
    expect(wake).not.toHaveBeenCalled();
  });

  test("only the currently displayed decision can approve, and text can only add a note", async () => {
    create({ gate: true, verify_commands: [] });
    const result = await engine.verifyStep({ ...first, bypass_gate: true });
    expect(result.decision).toBe("needs_you_gate");
    expect(result.verify_result).toMatchObject({ ok: null, command_count: 0 });
    const blocker = engine.listPendingBlockers()[0];
    const request = { ...first, operation: "resolve_blocker", blocker_id: blocker.blocker.id };
    expect((await engine.handleOperation({ ...request, note: "先不要继续" })).ok).toBe(false);
    expect((await engine.handleOperation({ ...request, action: "note", note: "approve" })).ok).toBe(true);
    expect(current().status).toBe("needs_you");
    expect(current().steps[0].notes).toContain("approve");
    expect(wake).not.toHaveBeenCalled();
    expect((await engine.handleOperation({ ...request, action: "retry" })).ok).toBe(true);
    await engine.verifyStep(first);
    expect(engine.listPendingBlockers()[0].id).not.toBe(blocker.id);
    expect(await engine.handleOperation({ ...request, action: "approve" })).toMatchObject({ ok: false, code: "stale_blocker" });
    const next = { ...request, action: "approve", blocker_id: engine.listPendingBlockers()[0].blocker.id };
    const decisions = await Promise.all([engine.handleOperation(next), open().handleOperation(next)]);
    expect(decisions.filter(d => d.ok)).toHaveLength(1);
    expect(current().steps[1].status).toBe("ready");
    expect(wake).toHaveBeenCalledTimes(2);
  });

  test("approval IDs are scoped to the project, including IDs containing colons", async () => {
    create({ gate: true, verify_commands: [] });
    await engine.verifyStep(first);
    fs.mkdirSync(path.join(root, "other"));
    const other = createMissionEngine({ projectRoot: path.join(root, "other") });
    other.create({ id: "work", title: "Ship", steps: [{ id: "build", gate: true }] });
    await other.verifyStep(first);
    expect(other.listPendingBlockers()[0].id).not.toBe(engine.listPendingBlockers()[0].id);
  });

  test("no stale task decision, unblocking or direct update can reopen a terminal mission", async () => {
    create({ verify_commands: [] });
    engine.cancel("work");
    for (const action of [
      { operation: "update_step", status: "done" }, { operation: "verify_step" },
      { operation: "resolve_blocker", action: "approve" }, { operation: "resume" }, { operation: "cancel" },
    ]) {
      expect((await engine.handleOperation({ ...first, ...action })).ok).toBe(false);
    }
    expect(current().steps[0].status).toBe("ready");
    expect(current().status).toBe("cancelled");
    expect(engine.summarize()).toMatchObject({
      counts: { cancelled: 1 }, recent_terminal: [{ id: "work", status: "cancelled" }], recent_completed: [],
    });
    expect(wake).not.toHaveBeenCalled();
  });
});
