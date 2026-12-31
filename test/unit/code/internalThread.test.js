"use strict";

jest.mock("../../../src/code/agent", () => ({
  resolveUcodeProviderModel: () => ({ provider: "openai", model: "test-model" }),
  buildNlContext: () => ({}),
  resumeSessionState: jest.fn(),
  persistSessionState: jest.fn(),
  runNaturalLanguageTask: jest.fn(),
  resumeAfterUserInteraction: jest.fn(),
}));

const agent = require("../../../src/code/agent");
const { createInternalCodingThread } = require("../../../src/code/internalThread");
const { getUfooPaths } = require("../../../src/coordination/state/paths");

test("switching file permissions is local to one coding thread", () => {
  const before = process.env.UFOO_PERMISSION_MODE;
  const one = createInternalCodingThread({ permissionMode: "auto_edit" });
  const two = createInternalCodingThread({ permissionMode: "supervised" });
  one.configure({ permissionMode: "full_access" });
  expect(one.permissionMode).toBe("full_access");
  expect(two.permissionMode).toBe("supervised");
  expect(process.env.UFOO_PERMISSION_MODE).toBe(before);
});

test("internal ucode polls the shared inbox only between turns and never answers an interaction", async () => {
  const fs = require("fs"), path = require("path"), os = require("os");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-internal-wake-"));
  let savedState;
  const thread = createInternalCodingThread({ workspaceRoot: root, runTask: async (_input, state) => {
    savedState = state;
    const base = path.join(getUfooPaths(root).bgDir, "bg_test"); fs.mkdirSync(path.dirname(base), { recursive: true });
    fs.writeFileSync(`${base}.json`, JSON.stringify({ status: "exited", exitCode: 0 }));
    state.runtimeHooks.register({ id: "bg_test", source: "background", ownerTaskRunId: "original", spec: { backgroundId: "bg_test", onExit: true, conditions: [] } });
    return { ok: true, summary: "waiting" };
  } });
  try {
    for await (const _event of thread.runStreamed("build")) { /* drain turn */ }
    savedState.executionState = { pendingUserInteraction: { id: "question", status: "pending", type: "ask_user" } };
    const deliver = jest.fn(async (_event, claim) => claim());
    await thread.pollWakes(deliver); expect(deliver).not.toHaveBeenCalled();
    savedState.executionState = {};
    await thread.pollWakes(deliver); await thread.pollWakes(deliver);
    expect(deliver).toHaveBeenCalledTimes(1);
  } finally { await thread.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("native phases, live context meter and plan callbacks survive the headless adapter", async () => {
  const thread = createInternalCodingThread({ runTask: async (input, state, callbacks) => {
    state.executionState = require("../../../src/code/context/executionSegment").emptyExecutionState();
    require("../../../src/code/context/planGraphService").runPlanGraphCommand({ operation: "create",
      graph: { objective: "fix", nodes: [{ id: "inspect", type: "task", title: "Inspect code" }] } },
      { executionState: state.executionState, autoAdvance: false });
    callbacks.onPhase({ type: "request_start" });
    callbacks.onPhase({ type: "tool_request", name: "read" });
    callbacks.onContextUsage({ label: "10K / 200K" });
    callbacks.onToolEvent({ phase: "start", tool: "read", args: { path: "a.js" } });
    callbacks.onToolEvent({ phase: "end", tool: "read", args: { path: "a.js" }, result: { content: "hello" } });
    return { ok: true, usage: { input: 10000, output: 8 }, contextMeter: { label: "10K / 200K" } };
  } });
  const events = [];
  for await (const event of thread.runStreamed("task")) events.push(event);
  expect(events).toContainEqual({ type: "phase", phase: { type: "request_start" } });
  expect(events).toContainEqual({ type: "context_usage", meter: { label: "10K / 200K" } });
  expect(events.some(event => event.type === "plan" && event.lines.join("\n").includes("Inspect code"))).toBe(true);
  expect(events.at(-1)).toMatchObject({ type: "turn_completed", usage: { input: 10000, output: 8 } });
  await thread.close();
});

test("native thread yields partial output before task finishes, and repeated tools keep distinct identities", async () => {
  let finish;
  const paused = new Promise((resolve) => { finish = resolve; });
  const thread = createInternalCodingThread({ workspaceRoot: "/tmp/ucode-surface", runTask: async (input, state, callbacks) => {
    expect(input).toBe("task");
    callbacks.onDelta("partial");
    await paused;
    for (let n = 1; n <= 2; n++) {
      callbacks.onToolEvent({ phase: "start", tool: "bash", args: { command: "ls" } });
      callbacks.onToolEvent({ phase: "end", tool: "bash", args: { command: "ls" }, result: { stdout: `output-${n}` } });
    }
    return { ok: true, streamed: true, summary: "partial", finalText: "Done. Checked both files." };
  } });
  const stream = thread.runStreamed("task");
  expect((await stream.next()).value.type).toBe("turn_started");
  expect((await stream.next()).value).toEqual({ type: "text_delta", delta: "partial" });
  finish();
  const events = [];
  for await (const event of stream) events.push(event);
  const calls = events.filter((event) => event.type === "tool_call");
  const results = events.filter((event) => event.type === "tool_result");
  expect(calls).toHaveLength(2);
  expect(calls[0].toolCallId).not.toBe(calls[1].toolCallId);
  expect(results.map((event) => event.toolCallId)).toEqual(calls.map((event) => event.toolCallId));
  expect(events.at(-1)).toMatchObject({ type: "turn_completed", finalText: "Done. Checked both files." });
  expect(events.filter((event) => event.type === "text_delta")).toHaveLength(0);
  await thread.close();
});

test("native thread cancellation reaches the runner and permits another turn", async () => {
  const cancelled = jest.fn();
  const thread = createInternalCodingThread({ runTask: async (input, state, callbacks) => {
    callbacks.onDelta(input);
    await new Promise((resolve) => callbacks.signal.addEventListener("abort", () => { cancelled(); resolve(); }, { once: true }));
    return { ok: true, streamed: true };
  } });
  const stream = thread.runStreamed("first");
  await stream.next(); await stream.next();
  await stream.return();
  expect(cancelled).toHaveBeenCalledTimes(1);
  const again = thread.runStreamed("second");
  await again.next();
  expect((await again.next()).value.delta).toBe("second");
  await again.return();
  expect(cancelled).toHaveBeenCalledTimes(2);
  expect(agent.persistSessionState).not.toHaveBeenCalled();
});

test("a pending native question receives the literal reply without bootstrap/task framing", async () => {
  agent.resumeSessionState.mockImplementationOnce((state) => {
    state.executionState = { pendingUserInteraction: { id: "ask", kind: "choice", prompt: "Pick one", status: "pending" } };
  });
  agent.resumeAfterUserInteraction.mockImplementationOnce(async (answer, state) => {
    state.executionState.pendingUserInteraction = null;
    return { ok: true, summary: "accepted", streamed: false };
  });
  const thread = createInternalCodingThread({ sessionId: "resume-ask" });
  const events = [];
  for await (const event of thread.runStreamed("bootstrap + memory + framed answer", { userInput: "1" })) events.push(event);
  expect(agent.resumeAfterUserInteraction).toHaveBeenCalledWith("1", expect.any(Object), expect.any(Object));
  expect(events).toContainEqual({ type: "text_delta", delta: "accepted" });
  await thread.close();
});

test("internal ucode thread with resume:false starts fresh without loading a snapshot, and supervised mode denies write/exec tools", async () => {
  agent.resumeSessionState.mockClear();
  const thread = createInternalCodingThread({ sessionId: "fresh-acp-1", resume: false, permissionMode: "supervised" });
  expect(thread.id).toBe("fresh-acp-1");
  expect(thread.permissionMode).toBe("supervised");
  expect(agent.resumeSessionState).not.toHaveBeenCalled();
  await thread.close();

  const { createPermissionAuthorizer } = require("../../../src/code/nativeRunner");
  const auth = createPermissionAuthorizer({ permissionMode: "supervised" });
  expect(typeof auth).toBe("function");
  expect(await auth({ name: "read", permissions: ["workspace.read"] })).toBe(true);
  expect(await auth({ name: "ask_user", permissions: ["interaction.request"] })).toBe(true);
  expect(await auth({ name: "write", permissions: ["workspace.write"] })).toBe(false);
  expect(await auth({ name: "bash", permissions: ["workspace.execute"] })).toBe(false);
  expect(createPermissionAuthorizer({ permissionMode: "auto_edit" })).toBeNull();
});

test("a delegated question retains its assignment through invalid answers and a restored session", async () => {
  const workerAssignment = { workerId: "ucode:a", taskId: "task-1", binding: { missionId: "m" } };
  agent.runNaturalLanguageTask.mockImplementationOnce(async (input, state) => {
    state.executionState = { pendingUserInteraction: { id: "ask", kind: "choice", prompt: "Delimiter?" } };
    return { ok: true, summary: "pick one" };
  });
  const thread = createInternalCodingThread({ sessionId: "pending", resume: false });
  for await (const _ of thread.runStreamed("job", { workerAssignment })) { /* retain question */ }
  expect(thread.pendingAssignment).toEqual(workerAssignment);
  const saved = JSON.parse(JSON.stringify(agent.persistSessionState.mock.calls.at(-1)[0].executionState));
  await thread.close();
  agent.resumeSessionState.mockImplementationOnce(state => { state.executionState = saved; });
  agent.resumeAfterUserInteraction.mockResolvedValueOnce({ ok: false, waitingUserInteraction: true, error: "Invalid choice" })
    .mockImplementationOnce(async (value, state) => {
      state.executionState.pendingUserInteraction = null;
      return { ok: true, summary: "accepted" };
    });
  const resumed = createInternalCodingThread({ sessionId: "pending" });
  expect(resumed.pendingAssignment).toEqual(workerAssignment);
  const events = [];
  for await (const event of resumed.runStreamed("no", { workerAssignment })) events.push(event);
  expect(events).toContainEqual(expect.objectContaining({ type: "interaction" }));
  expect(resumed.pendingAssignment).toEqual(workerAssignment);
  for await (const _ of resumed.runStreamed("CSV", { workerAssignment })) { /* drain */ }
  expect(resumed.pendingAssignment).toBeNull();
  await resumed.close();
});
