"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createMissionEngine } = require("../../../src/runtime/daemon/missionEngine");

function makeTmpProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-mission-engine-"));
}

describe("daemon missionEngine deterministic verification and progression", () => {
  const dirs = [];
  afterEach(() => {
    while (dirs.length) {
      fs.rmSync(dirs.pop(), { recursive: true, force: true });
    }
  });

  test("runs verify_commands, auto-reworks on failure, escalates to needs_you after max_retries, and resumes cleanly", async () => {
    const root = makeTmpProject();
    dirs.push(root);
    const wakes = [];
    const events = [];
    const terminals = [];
    let attempt = 0;

    const engine = createMissionEngine({
      projectRoot: root,
      wake: async (payload) => { wakes.push(payload); },
      emit: (evt) => { events.push(evt); },
      onMissionTerminal: (m) => { terminals.push(m.id); },
      runVerifyCommand: async ({ command, cwd }) => {
        attempt += 1;
        // Fail attempts 1 and 2 (max_retries=1 -> attempt 1 triggers rework, attempt 2 exhausts retries)
        if (attempt <= 2) {
          return { ok: false, exitCode: 1, timedOut: false, command, cwd, durationMs: 12, excerpt: `FAIL attempt ${attempt}` };
        }
        return { ok: true, exitCode: 0, timedOut: false, command, cwd, durationMs: 15, excerpt: "PASS" };
      },
    });

    const created = engine.create({
      id: "m-verify",
      title: "Verify Loop",
      goal: "Ship feature with deterministic checks",
      steps: [
        { id: "impl", title: "Implement", objective: "Write code", verify_commands: ["npm test"], max_retries: 1 },
        { id: "docs", title: "Update docs", objective: "Document changes", depends_on: ["impl"] },
      ],
    }, { sessionId: "session-1" });
    expect(created.ok).toBe(true);

    // Attempt 1 fails -> rework wake triggered, retry_count=1/1
    const v1 = await engine.verifyStep({ mission_id: "m-verify", step_id: "impl" });
    expect(v1.ok).toBe(false);
    expect(v1.decision).toBe("rework");
    expect(v1.mission.status).toBe("active");
    expect(wakes).toHaveLength(1);
    expect(wakes[0].kind).toBe("rework");
    expect(wakes[0].text).toContain("FAIL attempt 1");

    // Attempt 2 fails -> retries exhausted (2 > 1) -> escalates to needs_you
    const v2 = await engine.verifyStep({ mission_id: "m-verify", step_id: "impl" });
    expect(v2.ok).toBe(false);
    expect(v2.decision).toBe("needs_you_retries");
    expect(v2.mission.status).toBe("needs_you");
    expect(engine.listPendingBlockers()).toHaveLength(1);
    expect(engine.listPendingBlockers()[0].kind).toBe("mission_blocker");

    // User resolves blocker with retry + note -> mission active and wakes owner session
    const unblocked = await engine.resolveBlocker({
      blocker_id: v2.blocker.id,
      mission_id: "m-verify",
      step_id: "impl",
      action: "retry",
      note: "Check edge case in parser",
      extra_retries: 2,
    });
    expect(unblocked.ok).toBe(true);
    expect(unblocked.mission.status).toBe("active");
    expect(engine.listPendingBlockers()).toHaveLength(0);
    expect(wakes.at(-1).kind).toBe("blocker_resolved");
    expect(wakes.at(-1).text).toContain("Check edge case in parser");

    // Attempt 3 succeeds -> unlocks "docs" and auto-advances via wake
    const v3 = await engine.verifyStep({ mission_id: "m-verify", step_id: "impl" });
    expect(v3.ok).toBe(true);
    expect(v3.decision).toBe("done");
    expect(v3.newly_ready).toEqual(["docs"]);
    expect(wakes.at(-1).kind).toBe("step_ready");
    expect(wakes.at(-1).stepId).toBe("docs");

    // Complete final step -> mission completes and calls onMissionTerminal
    const finalRes = await engine.updateStep({
      mission_id: "m-verify",
      step_id: "docs",
      status: "done",
      summary: "Docs updated",
    });
    expect(finalRes.ok).toBe(true);
    expect(finalRes.mission.status).toBe("completed");
    expect(terminals).toEqual(["m-verify"]);
  });

  test("enforces approval gate and handles delegated task acceptance/rejection", async () => {
    const root = makeTmpProject();
    dirs.push(root);
    const wakes = [];
    const engine = createMissionEngine({
      projectRoot: root,
      wake: async (payload) => { wakes.push(payload); },
      runVerifyCommand: async ({ command, cwd }) => ({
        ok: true, exitCode: 0, timedOut: false, command, cwd, durationMs: 5, excerpt: "ok",
      }),
    });

    engine.create({
      id: "m-gate",
      title: "Gated Release",
      goal: "Ship with human sign-off",
      steps: [
        { id: "migrate", title: "DB Migration", objective: "Run schema change", verify_commands: ["echo ok"], gate: true },
        { id: "deploy", title: "Deploy", objective: "Roll out", depends_on: ["migrate"] },
      ],
    });

    engine.linkDelegatedTask({
      missionId: "m-gate",
      stepId: "migrate",
      taskId: "delegated-1",
      workerId: "codex:abc",
    });

    // Worker task accepted -> verify passes -> pauses at gate_approval
    const dec = await engine.onDelegatedTaskDecision({
      task: { taskId: "delegated-1", missionId: "m-gate", stepId: "migrate", report: { summary: "migration ready" } },
      outcome: "accepted",
      reason: "looks good",
    });
    expect(dec.matched).toBe(true);
    expect(dec.decision).toBe("needs_you_gate");
    expect(dec.mission.status).toBe("needs_you");

    // User approves gate -> marks migrate done, unlocks deploy, wakes main
    const approved = await engine.resolveBlocker({
      blocker_id: dec.blocker.id,
      mission_id: "m-gate",
      step_id: "migrate",
      action: "approve",
    });
    expect(approved.ok).toBe(true);
    expect(approved.newly_ready).toEqual(["deploy"]);
    expect(approved.mission.status).toBe("active");
    expect(wakes.at(-1).stepId).toBe("deploy");
  });

  test("defers auto-verification on multi-worker step until all active sibling delegated tasks settle", async () => {
    const root = makeTmpProject();
    dirs.push(root);
    const wakes = [];
    const verifyCalls = [];
    const tasks = {
      "delegated-a": { taskId: "delegated-a", status: "accepted", missionId: "m-fanout", stepId: "impl" },
      "delegated-b": { taskId: "delegated-b", status: "running", missionId: "m-fanout", stepId: "impl" },
      "delegated-c": { taskId: "delegated-c", status: "reported", missionId: "m-fanout", stepId: "impl" },
    };
    const engine = createMissionEngine({
      projectRoot: root,
      wake: async (w) => wakes.push(w),
      getDelegatedTask: (id) => tasks[id] || null,
      runVerifyCommand: async ({ command }) => {
        verifyCalls.push(command);
        return { ok: true, exitCode: 0, timedOut: false, command, cwd: root, durationMs: 5, excerpt: "ok" };
      },
    });

    engine.create({
      id: "m-fanout",
      title: "Parallel implementation",
      steps: [
        { id: "impl", title: "Implement", objective: "Parallel work", verify_commands: ["cargo test"] },
        { id: "ui", title: "UI", objective: "Frontend", depends_on: ["impl"] },
      ],
    });
    engine.linkDelegatedTask({ missionId: "m-fanout", stepId: "impl", taskId: "delegated-a", workerId: "w1" });
    engine.linkDelegatedTask({ missionId: "m-fanout", stepId: "impl", taskId: "delegated-b", workerId: "w2" });
    engine.linkDelegatedTask({ missionId: "m-fanout", stepId: "impl", taskId: "delegated-c", workerId: "w3" });

    // Accepting first sibling while b & c are active should wait and NOT verify yet
    const first = await engine.onDelegatedTaskDecision({ task: tasks["delegated-a"], outcome: "accepted", reason: "part a ok" });
    expect(first.matched).toBe(true);
    expect(first.decision).toBe("waiting_siblings");
    expect(first.pending_task_ids).toEqual(["delegated-b", "delegated-c"]);
    expect(verifyCalls).toHaveLength(0);

    // Rejecting one sibling while another is still running keeps step running
    tasks["delegated-c"].status = "rejected";
    const rej = await engine.onDelegatedTaskDecision({ task: tasks["delegated-c"], outcome: "rejected", reason: "needs fix" });
    expect(rej.matched).toBe(true);
    expect(rej.mission.steps[0].status).toBe("running");

    // The last acceptance cannot erase a different worker's rejection.
    tasks["delegated-b"].status = "accepted";
    const last = await engine.onDelegatedTaskDecision({ task: tasks["delegated-b"], outcome: "accepted", reason: "all parts wired" });
    expect(last.matched).toBe(true);
    expect(last.decision).toBe("rework");
    expect(verifyCalls).toHaveLength(0);
    expect(last.digest.steps[0].delivery).toMatchObject({ accepted: 2, missing: [{ task_id: "delegated-c" }] });
    expect(wakes.map(item => item.kind)).toEqual(["rework"]);
    const replacement = { taskId: "replacement", missionId: "m-fanout", stepId: "impl", missionAttempt: 1 };
    engine.linkDelegatedTask({ ...replacement, workerId: "w3", replacesTaskId: "delegated-c" });
    const fixed = await engine.onDelegatedTaskDecision({ task: replacement, outcome: "accepted", reason: "part c fixed" });
    expect(fixed.decision).toBe("done");
    expect(verifyCalls).toEqual(["cargo test"]);
    expect(fixed.newly_ready).toEqual(["ui"]);
    expect(wakes.at(-1).stepId).toBe("ui");
  });

  test("supports deferStepVerify on review acceptance and surfaces summary + rework option on gate_approval blockers", async () => {
    const root = makeTmpProject();
    dirs.push(root);
    const verifyCalls = [];
    const engine = createMissionEngine({
      projectRoot: root,
      runVerifyCommand: async ({ command }) => {
        verifyCalls.push(command);
        return { ok: true, exitCode: 0, timedOut: false, command, cwd: root, durationMs: 5, excerpt: "ok" };
      },
    });
    engine.create({
      id: "m-review-loop",
      title: "Reviewed Feature",
      steps: [
        { id: "review", title: "Security Review", objective: "Audit & fix blockers", verify_commands: ["npm test"], gate: true },
      ],
    });
    engine.linkDelegatedTask({ missionId: "m-review-loop", stepId: "review", taskId: "rev-1", workerId: "reviewer" });

    // Accepting a review report with deferStepVerify=true keeps the step running so main can fix blockers first
    const deferred = await engine.onDelegatedTaskDecision({
      task: { taskId: "rev-1", missionId: "m-review-loop", stepId: "review" },
      outcome: "accepted",
      reason: "Review found 2 code blockers; fixing before entering gate",
      deferStepVerify: true,
    });
    expect(deferred.matched).toBe(true);
    expect(deferred.decision).toBe("deferred_verify");
    expect(deferred.mission.status).toBe("active");
    expect(deferred.mission.steps[0].status).toBe("running");
    expect(verifyCalls).toHaveLength(0);

    // Once blockers are fixed, verifyStep enters gate_approval with summary and Request rework option
    const verified = await engine.verifyStep({
      mission_id: "m-review-loop",
      step_id: "review",
      summary: "All 2 blockers fixed; 43/43 tests green.",
    });
    expect(verified.decision).toBe("needs_you_gate");
    const blockers = engine.listPendingBlockers();
    expect(blockers).toHaveLength(1);
    expect(blockers[0].prompt).toContain("All 2 blockers fixed; 43/43 tests green.");
    expect(blockers[0].options.map((o) => o.key)).toEqual(["approve", "retry", "pause"]);
  });

  test("normalizes blocked step status into needs_you and rejects unknown step statuses", async () => {
    const root = makeTmpProject();
    dirs.push(root);
    const engine = createMissionEngine({ projectRoot: root });
    engine.create({
      id: "m-blocked",
      title: "Architecture Decision",
      steps: [{ id: "ios", title: "iOS Install", objective: "Wire devicectl" }],
    });

    const bad = await engine.updateStep({ mission_id: "m-blocked", step_id: "ios", status: "bogus_state" });
    expect(bad.ok).toBe(false);
    expect(bad.code).toBe("invalid_arguments");

    const escalated = await engine.updateStep({
      mission_id: "m-blocked",
      step_id: "ios",
      status: "blocked",
      summary: "Apple devicectl lacks --wifi-only flag; need user decision",
    });
    expect(escalated.ok).toBe(true);
    expect(escalated.mission.status).toBe("needs_you");
    expect(escalated.mission.steps[0].status).toBe("needs_you");
    expect(escalated.mission.blocker.reason).toContain("devicectl lacks --wifi-only");
    expect(engine.listPendingBlockers()).toHaveLength(1);
  });
});
