"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { sandbox, plan } = require("../../fixtures/mission-coordination/drive");
const { handleEvent, claimQueuedEvents, retireWorkerQuestion } = require("../../../src/agents/internal/internalRunner");
const { createMissionInspector } = require("../../../src/runtime/daemon/missionQueue");
const { createMissionEngine } = require("../../../src/runtime/daemon/missionEngine");
const { getUfooPaths } = require("../../../src/coordination/state/paths");
const { updateAgentsData } = require("../../../src/coordination/state/agentsStore");
const QueueManager = require("../../../src/coordination/bus/queue");
const { buildMessageData } = require("../../../src/coordination/bus/messageMeta");

describe("worker ownership at the real queue boundary", () => {
  let env, queues, inspect, event, task, queue, meta;
  const nowFn = () => new Date(Date.now() + 300000).toISOString();
  const saveMeta = () => {
    const { agentsFile } = getUfooPaths(env.root);
    updateAgentsData(agentsFile, (data) => {
      data.agents = { [task.workerId]: { ...meta } };
    }, { allowDelete: true });
  };
  const setup = async (args = {}) => {
    env = sandbox({
      engine: { nowFn, inspectWorker: entry => inspect(entry) },
      service: { dispatch: async request => {
        const { target, message, taskId, runtimeContext } = request;
        const seq = env.messages.push(request);
        const data = buildMessageData(message, { source: "ufoo-agent", taskId, data: { runtime_context: runtimeContext } });
        queues.getDeliveryQueue(target).append({
          seq, target, publisher: "ufoo-agent", event: "message", subscriber_id: target, data,
        });
        return { ok: true, receipt: { seq, targets: [target] } };
      } },
    });
    queues = new QueueManager(getUfooPaths(env.root).busDir);
    inspect = createMissionInspector(env.root);
    env.write("api.cjs", "module.exports = () => '';");
    await env.command({ ...plan(), max_workers: 1, ...args });
    task = env.current("api");
    queue = queues.getDeliveryQueue(task.workerId);
    event = queue.readPendingRaw()[0];
    meta = { launch_mode: "internal", agent_type: "codex", pid: 99999999, status: "inactive", mission_claim_version: "1" };
    saveMeta();
  };
  const consume = (sender, runStreamed, row = event, worker = task.workerId) =>
    handleEvent(env.root, "codex", "codex-cli", "test", worker, "worker", row, sender, [], { enabled: true, thread: { runStreamed } });
  const run = () => jest.fn(async function* () { yield { type: "turn_completed", finalText: "done" }; });
  const channel = () => ({ report: jest.fn(), surface: jest.fn(), enqueue: jest.fn(), flush: async () => {} });
  afterEach(() => env.cleanup());

  test("a queued task starts before its asynchronous start report and a restored copy never runs again", async () => {
    await setup();
    const sender = channel();
    const model = run();
    sender.report.mockImplementationOnce(async report => {
      expect(report.phase).toBe("start");
      expect(env.current("api").status).toBe("queued");
      expect(env.read().steps[0].status).toBe("running");
      expect((await consume(sender, model)).code).toBe("duplicate_execution");
    });
    expect((await consume(sender, model)).ok).toBe(true);
    expect(model).toHaveBeenCalledTimes(1);
    expect(sender.report.mock.calls.map(([entry]) => entry.phase)).toEqual(["start", "done"]);
    await env.missions.reconcile();
    expect(env.read().blocker.kind).toBe("delivery_uncertain");
    expect(env.messages).toHaveLength(1);
  });

  test("only the worker pane's answer can resume a native question under the original assignment", async () => {
    await setup();
    const sender = channel();
    let question;
    const worker = task.workerId;
    const thread = {
      get pendingAssignment() { return question; },
      runStreamed: jest.fn(async function* (prompt, options) {
        if (!question) {
          question = options.workerAssignment;
          yield { type: "interaction", interaction: { id: "pick", prompt: "Which delimiter?" } };
          yield { type: "turn_completed", finalText: "Which delimiter?" };
        } else {
          expect(options.userInput).toBe("CSV");
          expect(options.workerAssignment).toEqual(question);
          expect(options.runtimeContext).toMatchObject({ taskId: task.taskId, requestKind: "worker-task", parentSessionId: "owner" });
          question = null;
          yield { type: "turn_completed", finalText: "CSV verified" };
        }
      }),
    };
    const runEvent = row => handleEvent(env.root, "ucode", "ucode", "test", worker, "worker",
      row, sender, [], { enabled: true, thread });
    sender.report.mockImplementation(report => env.manager.report({ ...report, agent_id: worker }));
    const [first] = claimQueuedEvents(queue.pendingFile, thread);
    expect((await runEvent(first.event)).ok).toBe(true);
    queue.completeClaim(first);
    expect(question).toMatchObject({ workerId: worker, taskId: task.taskId, binding: { missionId: "csv", stepId: "api" } });
    const waiting = env.missions.get("csv").digest.steps[0];
    expect(waiting.delivery.waiting_for_user).toBe(true);
    expect(require("../../../src/ui/format/mission").formatMissionStep(waiting)[0]).toContain("waiting for your reply");
    expect(env.current("api").status).toBe("running");
    thread.pendingQuestionAt = "2026-01-01T00:01:00Z";
    const answer = { seq: 40, publisher: "ufoo-agent", event: "message", timestamp: "2026-01-01T00:02:00Z",
      data: { source: "ufoo-desktop-worker", message: "CSV" } };
    queue.append({ ...answer, seq: 21, publisher: "ucode:other" });
    queue.append({ ...answer, seq: 22, data: { ...answer.data, source: "ufoo-desktop-handoff" } });
    queue.append({ ...event, seq: 23 });
    queue.append({ ...answer, seq: 24, timestamp: "2026-01-01T00:00:00Z" });
    expect(claimQueuedEvents(queue.pendingFile, thread)).toHaveLength(0);
    expect((await runEvent({ ...answer, publisher: "ucode:other" })).code).toBe("waiting_input");
    queue.append(answer);
    const [reply] = claimQueuedEvents(queue.pendingFile, thread);
    expect(reply.event.seq).toBe(40);
    expect(queue.readPendingRaw().map(item => item.seq)).toEqual([21, 22, 23, 24]);
    expect((await runEvent(reply.event)).ok).toBe(true);
    queue.completeClaim(reply);
    expect(thread.runStreamed).toHaveBeenCalledTimes(2);
    expect(sender.report.mock.calls.map(([entry]) => entry.phase)).toEqual(["start", "progress", "progress", "done"]);
    expect(env.current("api")).toMatchObject({ taskId: task.taskId, status: "reported", report: { summary: "CSV verified" } });
    expect(env.missions.get("csv").digest.steps[0].delivery.waiting_for_user).toBeUndefined();
  });

  test("an invalidated native question closes without using the reply or replaying earlier writes", async () => {
    await setup();
    const sender = channel();
    const thread = {
      runStreamed: jest.fn(async function* (_prompt, options) {
        thread.pendingAssignment = options.workerAssignment;
        yield { type: "interaction", interaction: { prompt: "Select one" } };
      }),
      dismissWorkerQuestion: jest.fn(id => {
        if (id !== thread.pendingAssignment?.executionId) return false;
        thread.pendingAssignment = null;
        return true;
      }),
    };
    const runEvent = row => handleEvent(env.root, "ucode", "ucode", "test", task.workerId, "worker", row,
      sender, [], { enabled: true, thread });
    sender.report.mockImplementation(report => env.manager.report({ ...report, agent_id: task.workerId }));
    await runEvent(event);
    expect(await retireWorkerQuestion(env.root, thread, task.workerId, sender)).toBe(false);
    await env.missions.pause("csv");
    const answer = { publisher: "ufoo-agent", data: { source: "chat-direct", message: "yes" } };
    expect((await runEvent(answer)).code).toBe("stale_mission");
    expect(thread.runStreamed).toHaveBeenCalledTimes(1);
    expect(thread.pendingAssignment).toBeNull();
    expect(thread.dismissWorkerQuestion).toHaveBeenCalledTimes(1);
    expect(env.current("api").report).toMatchObject({ phase: "error", meta: { cancelled: true } });
    expect((await env.command({ operation: "resume" })).mission.blocker.kind).toBe("delivery_uncertain");
    expect(env.messages).toHaveLength(1);
  });

  test("a pause while reporting start fences the worker before the first tool", async () => {
    await setup();
    const sender = channel();
    const model = run();
    sender.report.mockImplementationOnce(() => env.missions.pause("csv"));
    expect((await consume(sender, model)).code).toBe("stale_mission");
    expect(model).not.toHaveBeenCalled();
    expect(env.read().status).toBe("paused");
  });

  test("withdraws only the exact message and resumes the same task and trace in a fresh authorized turn", async () => {
    await setup();
    queue.append({ seq: 9, event: "message", data: { message: "unrelated" } });
    await Promise.all([env.missions.reconcile(), env.missions.reconcile()]);
    const before = env.read().steps[0];
    expect(before).toMatchObject({ status: "ready", attempt: 1, retry_count: 1, reassignment: { worker_id: task.workerId } });
    const step = env.missions.get("csv").digest.steps[0];
    expect(step.delivery).toMatchObject({ phase: "reassigning", previous_workers: [task.workerId] });
    const { formatMissionStep } = require("../../../src/ui/format/mission");
    expect(formatMissionStep(step).join("\n")).toContain("awaiting reassignment");
    expect(queue.readPendingRaw().map(item => item.seq)).toEqual([9]);
    expect(env.wakes).toHaveLength(1);
    expect(env.wakes[0].kind).toBe("handoff");
    expect(env.messages).toHaveLength(1);
    expect(env.current("api").status).toBe("withdrawn");
    expect(env.missions.checkDelegation({ missionId: "csv", stepId: "api", taskId: "unauthorized" }).code).toBe("reassignment_required");
    expect((await env.report("api", "late")).matched).toBe(false);
    const reopened = createMissionEngine({ projectRoot: env.root });
    expect(reopened.get("csv").mission.steps[0].reassignment.task_id).toBe(task.taskId);
    expect((await env.command({ operation: "advance" })).dispatches[0].ok).toBe(true);
    const next = env.current("api");
    expect(next).toMatchObject({ taskId: task.taskId, traceId: task.traceId, missionAttempt: 1, status: "queued",
      previousAssignments: [{ workerId: task.workerId, attempt: 0, seq: 1 }] });
    expect(next.workerId).not.toBe(task.workerId);
    expect(env.messages[1].message).toContain("Original delivery withdrawn");
    const model = run();
    expect((await consume(channel(), model)).code).toBe("stale_mission");
    expect(model).not.toHaveBeenCalled();
    expect((await env.manager.report({ agent_id: task.workerId, task_id: task.taskId, phase: "done" })).matched).toBe(false);
    const nextEvent = queues.getDeliveryQueue(next.workerId).readPendingRaw()[0];
    expect((await consume(channel(), model, nextEvent, next.workerId)).ok).toBe(true);
    expect(model).toHaveBeenCalledTimes(1);
    expect(env.read().steps[0]).toMatchObject({ status: "running", retry_count: 1, attempt: 1 });
    expect(env.tasks()).toHaveLength(1);
  });

  test("an unclaimed delivery is eligible on the first check and survives pause, reopen and resume", async () => {
    await setup();
    const reopened = createMissionEngine({ projectRoot: env.root, inspectWorker: inspect,
      getDelegatedTask: id => env.manager.snapshot().tasks[id], wake: jest.fn() });
    await reopened.reconcile({ startup: true });
    expect(env.read().steps[0].reassignment.task_id).toBe(task.taskId);
    // The journal did not observe the withdrawal before the simulated exit.
    expect(env.current("api").status).toBe("queued");
    await env.manager.recoverDelegations();
    expect(env.current("api").status).toBe("withdrawn");
    env.missions.pause("csv");
    expect((await env.command({ operation: "advance" })).ok).toBe(false);
    await env.missions.resume("csv");
    const next = await env.command({ operation: "advance" });
    expect(next.dispatches[0]).toMatchObject({ ok: true, task_id: task.taskId });
    expect(env.current("api")).toMatchObject({ missionGeneration: 1, missionAttempt: 1 });
    expect(env.read().steps[0].retry_count).toBe(1);
  });

  test("an offline unclaimed task with a pending change retires only the old objective", async () => {
    await setup();
    const change = await env.command({ operation: "replan", step_id: "api", expected_revision: env.read().revision,
      reason: "User added currency", objective: "Export amount and currency", acceptance_criteria: ["Include currency"] });
    expect(change.decision).toBe("replan_pending");
    await env.missions.reconcile();
    expect(env.current("api").status).toBe("withdrawn");
    expect(queue.readPendingRaw()).toHaveLength(0);
    expect(env.read().pending_replan).toBeUndefined();
    expect(env.read().steps[0]).toMatchObject({ status: "ready", objective: "Export amount and currency", retry_count: 0 });
    expect(env.wakes.map(wake => wake.kind)).toEqual(["step_ready"]);
    await env.command({ operation: "advance" });
    expect(env.messages).toHaveLength(2);
    expect(env.messages[1].message).toContain("Export amount and currency");
    expect(env.current("api").taskId).not.toBe(task.taskId);
    expect((await consume(channel(), run())).code).toBe("stale_mission");
  });

  test("a concurrent change after withdrawal blocks redispatch until the owner rechecks inputs", async () => {
    await setup();
    await env.missions.reconcile();
    env.write("api.cjs", "// concurrent edit");
    expect((await env.command({ operation: "advance" })).dispatches[0]).toMatchObject({ ok: false, code: "stale_reassignment" });
    expect(env.messages).toHaveLength(1);
    expect(env.current("api").status).toBe("withdrawn");
  });

  test("a failed second worker cannot reset the budget with another handoff", async () => {
    await setup({ max_retries: 1 });
    await env.missions.reconcile();
    await env.command({ operation: "advance" });
    task = env.current("api");
    saveMeta();
    await env.missions.reconcile();
    expect(env.read().blocker.reason).toContain("No automatic retries");
    // Attempt two fences the prior receipt even though the user has not
    // authorized a second retry yet.
    expect(env.read().steps[0]).toMatchObject({ retry_count: 1, attempt: 2, status: "needs_you" });
    expect(env.current("api").status).toBe("withdrawn");
    expect(env.messages).toHaveLength(2);
  });

  test("a user-authorized retry after a safe withdrawal keeps the original task ID", async () => {
    await setup({ max_retries: 0 });
    await env.missions.reconcile();
    const blocker = env.read().blocker;
    expect(blocker).toMatchObject({ kind: "retries_exhausted", task_id: task.taskId });
    expect(queue.readPendingRaw()).toHaveLength(0);
    expect(env.wakes).toHaveLength(0);
    await env.missions.resolveBlocker({ mission_id: "csv", step_id: "api", blocker_id: blocker.id, action: "retry", extra_retries: 1 });
    expect((await env.command({ operation: "advance" })).dispatches[0]).toMatchObject({ ok: true, task_id: task.taskId });
    expect(env.read().steps[0]).toMatchObject({ retry_count: 1, max_retries: 1 });
  });

  test("an edit after the new message is sent is caught at the last possible claim", async () => {
    await setup();
    await env.missions.reconcile();
    await env.command({ operation: "advance" });
    const next = env.current("api");
    const queued = queues.getDeliveryQueue(next.workerId).readPendingRaw()[0];
    env.write("api.cjs", "// keep this edit");
    const model = run();
    const sender = channel();
    expect((await consume(sender, model, queued, next.workerId)).code).toBe("stale_input");
    expect(model).not.toHaveBeenCalled();
    expect(sender.report.mock.calls[0][0]).toMatchObject({ phase: "error", meta: { missionAttempt: 1 } });
  });

  test.each(["pid", "legacy", "claimed", "edited", "duplicate", "corrupt", "wrongAttempt", "group", "missing", "wrongOwner", "link"])(
    "holds rather than replaying with incomplete evidence (%s)", async kind => {
      await setup();
      if (kind === "pid") meta.pid = process.pid;
      if (kind === "legacy") delete meta.mission_claim_version;
      if (kind === "group") meta.group_id = "group";
      if (kind === "missing") queue.writePending([]);
      if (kind === "claimed") queue.claimNext();
      if (kind === "edited") env.write("api.cjs", "// work in progress");
      if (kind === "duplicate") queue.append(event);
      if (kind === "corrupt") fs.appendFileSync(queue.pendingFile, "{incomplete");
      if (kind === "wrongAttempt") { event.data.runtime_context.missionAttempt++; queue.writePending([event]); }
      if (kind === "wrongOwner") { event.subscriber_id = "codex:other"; queue.writePending([event]); }
      if (kind === "link") {
        fs.unlinkSync(path.join(env.root, "api.cjs"));
        fs.symlinkSync("button.cjs", path.join(env.root, "api.cjs"));
      }
      saveMeta();
      const pending = queue.readPendingRaw();
      await env.missions.reconcile();
      expect(env.read().blocker).toMatchObject({ kind: "delivery_uncertain", task_id: task.taskId });
      expect(queue.readPendingRaw()).toEqual(pending);
      if (kind === "edited") expect(env.read().blocker.reason).toContain("files changed since dispatch");
      if (["claimed", "wrongAttempt", "wrongOwner"].includes(kind)) {
        expect(await env.missions.handleOperation({ operation: "resolve_blocker", mission_id: "csv", step_id: "api",
          blocker_id: env.read().blocker.id, action: "retry" })).toMatchObject({ code: "delivery_pending" });
      }
      expect(env.messages).toHaveLength(1);
      expect(env.wakes).toHaveLength(0);
    });
});
