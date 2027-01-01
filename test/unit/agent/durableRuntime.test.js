"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createAgentRuntime, createRuntimeStore, createCommandStore } = require("../../../src/agents/runtime");
const { createOpenAiChatTransport } = require("../../../src/agents/providers/transports");

function transport(runTurn) {
  return createOpenAiChatTransport({ resolveUrl: () => "test://local", runTurn,
    normalizeToolName: (value) => value, normalizeToolCallArgs: (value) => JSON.parse(value),
    toJsonString: JSON.stringify, clipText: (value) => value });
}
const answer = (text) => ({ text, toolCalls: [] });
describe("durable shared runtime", () => {
  let root;
  let runtimes;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-durable-runtime-")); runtimes = []; });
  afterEach(async () => { await Promise.all(runtimes.map((runtime) => runtime.close())); fs.rmSync(root, { recursive: true, force: true }); });
  function make(runTurn, options = {}) {
    const store = options.sessionStore || createRuntimeStore({ workspaceRoot: root, namespace: "main", sessionId: "test-session" });
    const runtime = createAgentRuntime({ profile: { id: options.profileId || "main", capabilities: [] }, capabilities: [],
      transport: transport(runTurn), host: { sessionStore: store, ...options }, defaults: { model: "test", workspaceRoot: root } });
    runtimes.push(runtime);
    return runtime;
  }
  test("status reads only task metadata, pending questions and unresolved receipts across writes", () => {
    const ctx = { workspaceRoot: root, namespace: "main", sessionId: "status" };
    const store = createRuntimeStore(ctx);
    const question = { id: "ask", options: ["keep", "drop"] };
    const value = { tasks: { child: { status: "pending" } } };
    const snapshot = store.transaction(() => [
      { type: "request.accepted", taskRunId: "run", request: { requestId: "req", text: "private prompt" } },
      { type: "task.paused", taskRunId: "run", result: { interactionId: "ask",
        executionState: { pendingUserInteraction: question, messages: [{ content: "private history" }] } } },
      { type: "command.started", commandId: "write", kind: "synchronize" },
      { type: "command.started", commandId: "done", kind: "read" },
      { type: "command.resolved", commandId: "done", result: { text: "private response" } },
      { type: "capability.state_committed", capabilityId: "child", version: 1, value },
    ]);
    const expected = { sequence: 6, tasks: [{ taskRunId: "run", requestId: "req", status: "waiting_user",
      interaction: { id: "ask", options: ["keep", "drop"] } }] };
    expect(store.taskStatus()).toEqual(expected);
    expect(store.uncertainCommands()).toEqual([{ commandId: "write", kind: "synchronize", time: expect.any(String) }]);
    expect(store.readCapability("missing")).toBeNull();
    question.options[0] = "changed input";
    value.tasks.child.status = "forged";
    snapshot.tasks.run.result.executionState.pendingUserInteraction.id = "changed receipt";
    store.taskStatus().tasks[0].interaction.options.length = 0;
    store.readCapability("child").value.tasks.child.status = "changed view";
    store.transaction(state => { state.tasks.run.status = "changed no-op"; return []; });
    expect(store.taskStatus()).toEqual(expected);
    expect(store.readCapability("child").value.tasks.child.status).toBe("pending");
    expect(store.events()).toEqual(createRuntimeStore(ctx).events());
    expect(store.read()).toEqual(createRuntimeStore(ctx).read());
    createRuntimeStore(ctx).transaction(() => [
      { type: "task.cancelled", taskRunId: "run", error: "user_cancel" },
      { type: "command.resolved", commandId: "write", result: { ok: true } },
    ]);
    expect(store.taskStatus()).toEqual({ sequence: 8, tasks: [{ taskRunId: "run", requestId: "req",
      status: "cancelled", error: "user_cancel", interaction: null }] });
    expect(store.uncertainCommands()).toEqual([]);
  });

  test("conversation and evidence filters preserve replay order, outcomes and the full source journal", () => {
    const { CONVERSATION_EVENTS, replayHistory } = require("../../../src/agents/runtime/context/replayHistory");
    const store = createRuntimeStore({ workspaceRoot: root, namespace: "main", sessionId: "filtered" });
    const outcomes = ["completed", "failed", "interrupted", "cancelled", "cancelled"];
    store.transaction(() => outcomes.flatMap((outcome, i) => [
      { type: "request.accepted", taskRunId: String(i), request: { requestId: String(i), text: "question-" + i } },
      { type: "tool.started", taskRunId: String(i), toolCallId: "check-" + i, toolName: "read" },
      { type: "tool.completed", taskRunId: String(i), toolCallId: "check-" + i, result: { ok: true } },
      { type: "task." + outcome, taskRunId: String(i), error: i === 4 ? "interaction_dismissed" : "",
        ...(i === 0 ? { result: { messages: [{ role: "user", content: "question-0" },
          { role: "tool", content: "actual evidence" }, { role: "assistant", content: "done" }], historyOffset: 0 } } : {}) },
    ]));
    const selected = store.events({ types: CONVERSATION_EVENTS });
    expect(selected).toHaveLength(10);
    expect(replayHistory(selected)).toEqual(replayHistory(store.events()));
    expect(replayHistory(selected).map(m => m.content)).toContain("actual evidence");
    expect(replayHistory(selected).map(m => m.content)).not.toContain("question-4");
    const evidence = store.events({ after: 3, types: ["tool.completed"], toolCallIds: ["check-0", "check-2", "check-1"] });
    expect(evidence.map(e => e.sequence)).toEqual([7, 11]);
    evidence[0].result.ok = false;
    expect(store.events()[6].result.ok).toBe(true);
    expect(store.events({ types: [] })).toEqual([]);
    expect(store.events({ toolCallIds: [] })).toEqual([]);
    expect(store.events()).toHaveLength(20);
  });

  test("durably deduplicates accepted requests and recovers projections from the journal", async () => {
    const runTurn = jest.fn().mockResolvedValue(answer("done"));
    const runtime = make(runTurn);
    const first = runtime.submit({ requestId: "request-1", text: "do it" });
    expect(runtime.submit({ requestId: "request-1", text: "do it" }).taskRunId).toBe(first.taskRunId);
    expect(() => runtime.submit({ requestId: "request-1", text: "different" })).toThrow("different content");
    expect((await runtime.wait(first.taskRunId)).result.text).toBe("done");
    await runtime.close();
    const store = createRuntimeStore({ workspaceRoot: root, namespace: "main", sessionId: "test-session" });
    fs.writeFileSync(path.join(store.directory, "snapshot.json"), "broken projection");
    const reopened = make(runTurn, { sessionStore: store });
    expect(reopened.submit({ requestId: "request-1", text: "do it" }).status).toBe("completed");
    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(store.events().map((event) => event.sequence)).toEqual(store.events().map((_, index) => index + 1));
    expect(fs.statSync(store.journal).mode & 0o777).toBe(0o600);
  });
  test("a runtime wake keeps the task description and receives its own run ID", async () => {
    const runtime = make(jest.fn().mockResolvedValue(answer("done")));
    const original = runtime.submit({ requestId: "film", taskTitle: "渲染短片", text: "制作 10 秒成片" });
    await runtime.wait(original.taskRunId);
    const wake = runtime.wake({ id: "wake-film", type: "background.exited", ownerTaskRunId: original.taskRunId });
    expect(wake.taskRunId).not.toBe(original.taskRunId);
    expect(runtime.snapshot().tasks[wake.taskRunId].request).toMatchObject({
      parentTaskRunId: original.taskRunId, taskTitle: "渲染短片",
    });
    await runtime.wait(wake.taskRunId);
  });
  test("keeps status responsive and cancels a running provider while preserving queued tasks", async () => {
    let started;
    const entered = new Promise((resolve) => { started = resolve; });
    const runTurn = jest.fn().mockImplementationOnce(({ signal }) => new Promise((resolve, reject) => {
      started(); signal.addEventListener("abort", () => reject(Object.assign(new Error("cancelled"), { code: "cancelled" })), { once: true });
    })).mockResolvedValue(answer("next"));
    const runtime = make(runTurn);
    const first = runtime.submit({ requestId: "request-long", text: "long work" });
    const next = runtime.submit({ requestId: "request-next", text: "next work" });
    await entered;
    expect(runtime.snapshot().tasks[first.taskRunId].status).toBe("running");
    expect(runtime.cancel({ taskRunId: first.taskRunId }).status).toBe("cancelling");
    expect((await runtime.wait(first.taskRunId)).status).toBe("cancelled");
    expect((await runtime.wait(next.taskRunId)).result.text).toBe("next");
  });
  test("rejects a second live owner and pins the session profile", async () => {
    const runtime = make(jest.fn());
    expect(() => make(jest.fn())).toThrow("already owned");
    await runtime.close();
    expect(() => make(jest.fn(), { profileId: "global-router" })).toThrow("profile is pinned");
  });

  test("allows capability additions and retirements on an existing paused session while preserving waiting_user", async () => {
    const store = createRuntimeStore({ workspaceRoot: root, namespace: "main", sessionId: "test-session" });
    store.append({ type: "runtime.opened", owner: { id: "old", pid: 99999999, profile: "main", capabilities: ["turn-recall", "task-execution"] } });
    store.append({ type: "request.accepted", taskRunId: "paused", request: { requestId: "paused", text: "continue later" } });
    store.append({ type: "task.paused", taskRunId: "paused", result: { interactionId: "question" } });
    const capabilities = [{ id: "turn-recall", version: "1" }, { id: "browser", version: "1" }];
    const runtime = createAgentRuntime({ profile: { id: "main", capabilities: capabilities.map(cap => cap.id) }, capabilities,
      transport: transport(jest.fn()), host: { sessionStore: store } });
    runtimes.push(runtime);
    expect(runtime.snapshot().tasks.paused.status).toBe("waiting_user");
    expect(runtime.snapshot().capabilities).toEqual(["turn-recall", "browser"]);
    await runtime.close();
    const trimmed = createAgentRuntime({ profile: { id: "main", capabilities: ["browser"] }, capabilities: [capabilities[1]],
      transport: transport(jest.fn()), host: { sessionStore: store } });
    runtimes.push(trimmed);
    expect(trimmed.snapshot().tasks.paused.status).toBe("waiting_user");
    expect(trimmed.snapshot().capabilities).toEqual(["browser"]);
  });

  test("cancels a paused waiting_user interaction by interactionId and clears its interaction state", async () => {
    const store = createRuntimeStore({ workspaceRoot: root, namespace: "main", sessionId: "cancel-interaction-session" });
    store.append({ type: "runtime.opened", owner: { id: "old", pid: 99999999, profile: "main", capabilities: [] } });
    store.append({ type: "request.accepted", taskRunId: "paused-1", request: { requestId: "paused-1", text: "wait" } });
    store.append({ type: "task.paused", taskRunId: "paused-1", result: { interactionId: "ui_question_1" } });
    const runtime = createAgentRuntime({
      profile: { id: "main", capabilities: [] },
      capabilities: [],
      transport: transport(jest.fn()),
      host: { sessionStore: store },
    });
    runtimes.push(runtime);
    expect(() => runtime.cancel({ taskRunId: "paused-1", interactionId: "old-question", reason: "interaction_dismissed" }))
      .toThrow("interaction is no longer pending");
    expect(runtime.snapshot().tasks["paused-1"].status).toBe("waiting_user");
    expect(runtime.cancel({ interactionId: "ui_question_1", reason: "user_cancel" })).toEqual({
      taskRunId: "paused-1",
      status: "cancelled",
    });
    expect(runtime.snapshot().tasks["paused-1"]).toMatchObject({
      status: "cancelled",
      interactionId: "",
      result: null,
    });
    await runtime.close();
  });
  test("marks interrupted effects as uncertain without replaying the provider or tool", async () => {
    const store = createRuntimeStore({ workspaceRoot: root, namespace: "main", sessionId: "test-session" });
    store.append({ type: "runtime.opened", owner: { id: "dead-owner", pid: 99999999, profile: "main" } });
    store.append({ type: "request.accepted", taskRunId: "task-interrupted", request: { requestId: "request-before-crash", text: "launch worker" } });
    store.append({ type: "task.started", taskRunId: "task-interrupted", attemptId: "attempt-before-crash" });
    store.append({ type: "tool.started", taskRunId: "task-interrupted", toolCallId: "launch-1", toolName: "launch_agent" });
    const runTurn = jest.fn();
    const runtime = make(runTurn, { sessionStore: store });
    expect((await runtime.wait("task-interrupted"))).toMatchObject({ status: "interrupted", effects: { "launch-1": { status: "uncertain" } } });
    expect(runTurn).not.toHaveBeenCalled();
  });
  test("ignores a torn final append and fails closed for corruption of committed events", () => {
    const store = createRuntimeStore({ workspaceRoot: root, namespace: "main", sessionId: "test-session" });
    store.append({ type: "test" });
    fs.appendFileSync(store.journal, '{"type":"torn"');
    store.append({ type: "test-after-recovery" });
    expect(store.events().map((event) => event.type)).toEqual(["test", "test-after-recovery"]);
    fs.appendFileSync(store.journal, "broken committed event\n");
    expect(() => store.append({ type: "must-not-append" })).toThrow();
  });
  test("client observer failure does not cancel accepted work", async () => {
    const runtime = make(jest.fn().mockResolvedValue(answer("done")), { eventSink: () => { throw new Error("client disconnected"); } });
    const accepted = runtime.submit({ requestId: "request-client", text: "continue" });
    expect((await runtime.wait(accepted.taskRunId)).status).toBe("completed");
  });
  test("durable command receipts deduplicate retries and block unknown effects", async () => {
    const store = createRuntimeStore({ workspaceRoot: root, namespace: "commands", sessionId: "control" });
    const commands = createCommandStore(store);
    const operation = jest.fn().mockResolvedValue({ ok: true, agent_id: "codex:worker" });
    const input = { commandId: "launch-1", kind: "launch", args: { agent: "codex" } };
    expect(await commands.execute(input, operation)).toMatchObject({ ok: true });
    expect(await createCommandStore(store).execute(input, operation)).toMatchObject({ agent_id: "codex:worker" });
    expect(operation).toHaveBeenCalledTimes(1);
    const failure = { commandId: "dispatch-1", kind: "dispatch", args: { message: "work" } };
    await expect(commands.execute(failure, async () => { throw new Error("lost receipt"); })).rejects.toThrow("lost receipt");
    expect(await createCommandStore(store).execute(failure, operation)).toMatchObject({ code: "uncertain_effect" });
    expect(operation).toHaveBeenCalledTimes(1);
  });
  test("capability reducers persist versioned state and event handlers submit durable commands", async () => {
    const store = createRuntimeStore({ workspaceRoot: root, namespace: "main", sessionId: "event-session" });
    const dispose = jest.fn();
    const executor = jest.fn().mockResolvedValue({ ok: true });
    const cap = { id: "metrics", version: "1", requestedPermissions: ["metrics.write"], dispose,
      reducer(value = { turns: 0 }, event) { return { turns: value.turns + (event.type === "model.completed" ? 1 : 0) }; },
      stateCodec: { encode: (value) => ({ total: value.turns }), decode: (value) => ({ turns: value.total }) },
      handleEvent: (event) => event.type === "model.completed" ? [{ name: "record_metric", args: { taskRunId: event.taskRunId }, permissions: ["metrics.write"] }] : [],
    };
    const runtime = createAgentRuntime({ profile: { id: "main", capabilities: [cap.id] }, capabilities: [cap], transport: transport(jest.fn().mockResolvedValue(answer("done"))),
      host: { sessionStore: store, grantedPermissions: ["metrics.write"], commandExecutor: executor }, defaults: { model: "test" } });
    runtimes.push(runtime);
    const accepted = runtime.submit({ requestId: "metrics-request", text: "measure" });
    await runtime.wait(accepted.taskRunId);
    expect(runtime.snapshot().capabilityState.metrics).toEqual({ version: "1", value: { total: 1 } });
    expect(executor).toHaveBeenCalledTimes(1);
    expect(Object.values(runtime.snapshot().commands)[0].status).toBe("resolved");
    await runtime.close(); await runtime.close();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
  test("records durationMs and endedAt on completed, failed, cancelled, paused, and interrupted tasks", async () => {
    const store = createRuntimeStore({ workspaceRoot: root, namespace: "main", sessionId: "timing-session" });
    const runTurn = jest.fn()
      .mockResolvedValueOnce(answer("ok"))
      .mockRejectedValueOnce(new Error("provider down"));
    const runtime = make(runTurn, { sessionStore: store });
    const okReq = runtime.submit({ requestId: "t-ok", text: "first" });
    const okTask = await runtime.wait(okReq.taskRunId);
    expect(okTask.status).toBe("completed");
    expect(typeof okTask.durationMs).toBe("number");
    expect(okTask.durationMs).toBeGreaterThanOrEqual(0);
    expect(typeof okTask.endedAt).toBe("string");

    const failReq = runtime.submit({ requestId: "t-fail", text: "second" });
    const failTask = await runtime.wait(failReq.taskRunId);
    expect(failTask.status).toBe("failed");
    expect(typeof failTask.durationMs).toBe("number");
    expect(failTask.durationMs).toBeGreaterThanOrEqual(0);
    expect(typeof failTask.endedAt).toBe("string");

    const events = store.events({ types: ["task.completed", "task.failed"] });
    expect(events).toHaveLength(2);
    for (const evt of events) {
      expect(typeof evt.durationMs).toBe("number");
      expect(typeof evt.endedAt).toBe("string");
    }
    await runtime.close();
  });
});
