"use strict";

const { createSlidingWindowManager } = require("../../../src/agents/runtime/context/slidingWindowManager");
const { attachResponsesReasoningItems, buildResponsesPayload } = require("../../../src/agents/providers/transports/responsesProtocol");

const model = "gpt-6.3-astra";
const call = (id, name) => ({ id, type: "function", function: { name, arguments: "{}" } });
const tool = (id, content) => ({ role: "tool", tool_call_id: id, content });

test.each(["stable-prefix", "legacy"])("requested window recovers input space without losing Astra replay state (%s)", async cacheStrategy => {
  const items = [
    { type: "reasoning_deadline", deadline: "2026-12-17T00:00:00Z", reason: "activated" },
    { type: "reasoning", encrypted_content: "opaque-reasoning" },
    { type: "current_time_reminder", current_time: "2026-12-16T00:00:01Z" },
    { type: "clock_call", call_id: "a" }, { type: "clock_call_output", call_id: "a", output: "now" },
    { type: "function_call", call_id: "r", name: "read", arguments: "{}" },
  ];
  const history = Array.from({ length: 4 }, (_, i) => [
    { role: "user", content: "earlier" + i }, { role: "assistant", content: "h".repeat(1500) },
  ]).flat();
  const messages = [...history, { role: "user", content: "keep this constraint" },
    attachResponsesReasoningItems({ role: "assistant", tool_calls: [call("r", "read")] }, { output: items }, { model, channel: "openai-responses" }),
    tool("r", "x".repeat(12000)), { role: "user", content: "latest correction", durableUserPrompt: true },
    { role: "assistant", tool_calls: [call("switch", "new_context")] }, tool("switch", '{"ok":true}')];
  const original = JSON.stringify(messages);
  let state;
  const manager = createSlidingWindowManager({ policy: { cacheStrategy, maxInputTokens: 30000 },
    turnIndexStore: { listTurns: () => [], loadWindowState: () => state, saveWindowState: next => { state = next; } } });
  const args = { model, turnId: "one", historyOffset: history.length, messages, windowHints: true };
  const baseline = await manager.prepare(args);
  const reduced = await manager.prepare({ ...args, requestWindow: true });
  expect(reduced.estimatedTokens).toBeLessThan(baseline.estimatedTokens - 3000);
  expect(reduced.meta.compressionReason).toBe("requested_window");
  expect(JSON.stringify(messages)).toBe(original);
  expect(JSON.stringify(state)).not.toContain("runtime_budget");
  const resumed = await manager.prepare({ ...args, messages: JSON.parse(original), resume: true });
  expect(resumed.estimatedTokens).toBeLessThan(baseline.estimatedTokens - 3000);
  for (const projection of [reduced, resumed]) {
    const input = buildResponsesPayload({ provider: "openai", model, requestProfile: "openai-responses",
      reasoningEffort: "persistent", messages: JSON.parse(JSON.stringify(projection.messages)) }).input;
    const index = input.findIndex(i => i.type === "reasoning_deadline");
    expect(input.slice(index, index + items.length)).toEqual(items);
    expect(input.filter(i => i.type === "function_call_output").map(i => i.call_id)).toEqual(["r", "switch"]);
    expect(JSON.stringify(input)).toContain("keep this constraint");
    expect(JSON.stringify(input)).toContain("latest correction");
  }
});

test("small projections fall back to ordinary history and hints never override the hard input limit", async () => {
  const manager = createSlidingWindowManager({ policy: { maxInputTokens: 62 } });
  const base = { messages: [{ role: "user", content: "hi" }], historyOffset: 0 };
  const normal = await manager.prepare(base);
  const result = await manager.prepare({ ...base, requestWindow: true, windowHints: true, hardDeadlineMs: Date.now() });
  expect(result.messages).toEqual(normal.messages);
  expect(result.meta.windowSavedTokens).toBe(0);
});

const { runAgentLoop } = require("../../../src/agents/runtime/core/agentLoop");
const { createToolRegistry } = require("../../../src/agents/runtime/tools/registry");
const { createOpenAiChatTransport } = require("../../../src/agents/providers/transports");
const { newContextTool, requestNewContext } = require("../../../src/agents/capabilities/planning/contextWindow");

function fixture(runTurn, authorize, handler = () => ({ ok: true, data: "content".repeat(1000) })) {
  const transport = createOpenAiChatTransport({ runTurn, resolveUrl: () => "test",
    normalizeToolName: name => name, normalizeToolCallArgs: JSON.parse, toJsonString: JSON.stringify, clipText: text => text });
  const tools = createToolRegistry({ authorize, grantedPermissions: ["context.compact"], tools: [
    newContextTool, { name: "read", handler },
  ] }).withBindings({ new_context: requestNewContext });
  return { transport, tools, model, prompt: "check", sessionId: "s", taskRunId: "task",
    activeWindow: true, windowHints: true, contextManager: createSlidingWindowManager() };
}

test("only a committed standalone request can change the next window", async () => {
  const observations = [];
  const runTurn = jest.fn()
    .mockResolvedValueOnce({ toolCalls: [call("r", "read")] })
    .mockResolvedValueOnce({ toolCalls: [call("n", "new_context")] })
    .mockResolvedValueOnce({ text: "done" });
  const result = await runAgentLoop({ ...fixture(runTurn),
    onConversationUpdate: async ({ messages }) => observations.push(messages.at(-1).tool_call_id),
    onEvent: e => { if (e.windowSavedTokens) observations.push("changed"); } });
  expect(observations.slice(0, 3)).toEqual(["r", "n", "changed"]);
  expect(runTurn.mock.calls[2][0].messages[0].content).toBe("check");
  expect(runTurn.mock.calls[2][0].ephemeralTail.budgetText).toContain("Window reduced");
  expect(result.messages.find(m => m.tool_call_id === "r").content.length).toBeGreaterThan(6000);
  expect(JSON.stringify(result.messages)).not.toContain("runtime_budget");
});

test("failed persistence does not perform the switch", async () => {
  const runTurn = jest.fn().mockResolvedValueOnce({ toolCalls: [call("n", "new_context")] });
  const options = fixture(runTurn);
  const prepare = jest.fn(options.contextManager.prepare);
  options.contextManager = { prepare };
  await expect(runAgentLoop({ ...options, onConversationUpdate: async () => { throw new Error("checkpoint failed"); } }))
    .rejects.toThrow("checkpoint failed");
  expect(prepare).toHaveBeenCalledTimes(1);
});

test("a mixed request rejects the entire batch", async () => {
  const handler = jest.fn();
  const runTurn = jest.fn().mockResolvedValueOnce({ toolCalls: [call("n", "new_context"), call("r", "read")] })
    .mockResolvedValueOnce({ text: "done" });
  const result = await runAgentLoop(fixture(runTurn, null, handler));
  expect(handler).not.toHaveBeenCalled();
  expect(result.messages.filter(m => m.role === "tool").every(m => m.content.includes("NEW_CONTEXT_MUST_BE_ALONE"))).toBe(true);
});

test("provider and tool rounds share the remaining wall-clock budget after resume", async () => {
  const clock = jest.spyOn(Date, "now").mockReturnValue(10000);
  try {
    const runTurn = jest.fn().mockResolvedValueOnce({ toolCalls: [call("r", "read")] }).mockResolvedValueOnce({ text: "done" });
    const result = await runAgentLoop({ ...fixture(runTurn, null, () => {
      clock.mockReturnValue(11250);
      return { ok: true };
    }), resume: true, historyOffset: 0, historyMessages: [{ role: "user", content: "check" }],
    taskDeadlineMs: 90000, executionState: { taskDeadlineMs: 12000 } });
    expect(runTurn.mock.calls.map(([r]) => [r.deadlineMs, r.timeoutMs])).toEqual([[12000, 2000], [12000, 750]]);
    expect(result.executionState.taskDeadlineMs).toBeUndefined();
  } finally { clock.mockRestore(); }
});

test("a deadline expiring during authorization prevents execution", async () => {
  const clock = jest.spyOn(Date, "now").mockReturnValue(10000);
  const handler = jest.fn();
  try {
    const options = fixture(async () => ({ toolCalls: [call("r", "read")] }), async () => {
      clock.mockReturnValue(13000);
      return true;
    }, handler);
    await expect(runAgentLoop({ ...options, taskDeadlineMs: 12000 })).rejects.toMatchObject({ code: "timeout" });
    expect(handler).not.toHaveBeenCalled();
  } finally { clock.mockRestore(); }
});

test("the deadline aborts an in-flight provider request as a timeout, not a user cancellation", async () => {
  jest.useFakeTimers();
  try {
    const options = fixture(({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(Object.assign(new Error("cancelled"), { code: "cancelled" })));
    }));
    const result = expect(runAgentLoop({ ...options, taskDeadlineMs: Date.now() + 1200 })).rejects.toMatchObject({ code: "timeout" });
    await jest.advanceTimersByTimeAsync(1200);
    await result;
    expect(jest.getTimerCount()).toBe(0);
  } finally { jest.useRealTimers(); }
});

test("TaskFocus keeps reduced outputs for the same episode without clipping another child at the same offset", async () => {
  const manager = createSlidingWindowManager();
  const messages = [{ role: "user", content: "child" },
    { role: "assistant", tool_calls: [call("r", "read")] }, tool("r", "x".repeat(12000)),
    { role: "assistant", tool_calls: [call("sw", "new_context")] }, tool("sw", "ok")];
  const args = { isolated: true, isolatedLimits: new WeakMap(), messages, historyOffset: 0 };
  const first = await manager.prepare({ ...args, requestWindow: true });
  const second = await manager.prepare({ ...args, messages: [...messages, { role: "assistant", content: "progress" }] });
  const other = await manager.prepare({ ...args, messages: JSON.parse(JSON.stringify(messages)) });
  expect(first.messages[2].content).toContain("truncated");
  expect(second.messages[2].content).toEqual(first.messages[2].content);
  expect(other.messages[2].content).toHaveLength(12000);
});

test("a user cancellation remains distinct from an outstanding local deadline", async () => {
  const controller = new AbortController();
  const options = fixture(async ({ signal }) => {
    controller.abort();
    expect(signal.aborted).toBe(true);
    throw Object.assign(new Error("cancelled"), { code: "cancelled" });
  });
  await expect(runAgentLoop({ ...options, signal: controller.signal, taskDeadlineMs: Date.now() + 30000 }))
    .rejects.toMatchObject({ code: "cancelled" });
});

test("denying the context permission leaves the window untouched", async () => {
  const authorize = jest.fn(async () => false);
  const runTurn = jest.fn().mockResolvedValueOnce({ toolCalls: [call("n", "new_context")] })
    .mockResolvedValueOnce({ text: "done" });
  const result = await runAgentLoop(fixture(runTurn, authorize));
  expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ permissions: ["context.compact"] }));
  expect(result.messages.find(m => m.tool_call_id === "n").content).toContain("forbidden_tool");
  expect(runTurn.mock.calls[1][0].messages[0].content).not.toMatch(/Window reduced|Existing window retained/);
  expect(String(runTurn.mock.calls[1][0].ephemeralTail?.budgetText || "")).not.toMatch(/Window reduced|Existing window retained/);
});

test.each(["legacy", "stable-prefix"])("restore only reprojects a matching current result after checkpoint replay (%s)", async cacheStrategy => {
  const original = "a".repeat(5000) + "unique evidence" + "b".repeat(5000);
  let state;
  const store = { listTurns: () => [], loadWindowState: () => state,
    saveWindowState: next => { state = JSON.parse(JSON.stringify(next)); } };
  const create = () => createSlidingWindowManager({ policy: { cacheStrategy }, turnIndexStore: store });
  const args = { turnId: "original", historyOffset: 0, activeWindow: true, windowHints: true,
    messages: [{ role: "user", content: "audit" }, { role: "assistant", tool_calls: [call("r", "read")] },
      tool("r", original), { role: "assistant", tool_calls: [call("n", "new_context")] }, tool("n", "ok")] };
  const reduced = await create().prepare({ ...args, requestWindow: true });
  const clipped = reduced.messages[2].content;
  expect(clipped).not.toContain("unique evidence");
  let restore;
  if (cacheStrategy === "stable-prefix") {
    expect(clipped).not.toContain('"restore":');
    restore = reduced.ephemeralTail.restoreHintText.match(/"restore":"([a-f0-9]{12})"/)[1];
  } else {
    restore = clipped.match(/"restore":"([a-f0-9]{12})"/)[1];
  }
  expect(JSON.stringify(state)).not.toContain("unique evidence");
  const denied = await create().prepare({ ...args, restore: "ffffffffffff" });
  expect(denied.meta.restored).toBe(false);
  expect(denied.messages[2].content).toBe(clipped);
  const over = await createSlidingWindowManager({ policy: { cacheStrategy, maxInputTokens: 1500 }, turnIndexStore: store })
    .prepare({ ...args, restore });
  expect(over.meta.restored).toBe(false);
  const restored = await create().prepare({ ...JSON.parse(JSON.stringify(args)), resume: true, restore });
  expect(restored.meta.restored).toBe(true);
  expect(restored.messages[2].content).toBe(original);
  expect((await create().prepare(args)).messages[2].content).toBe(original);
});

test("fold repeated rows in a transport-clipped result without losing unique rows or modifying history", async () => {
  const rows = "healthy\\n".repeat(600);
  const value = '{"content":"' + rows + "exception here\\n" + rows + "...[truncated 100 chars]";
  const messages = [{ role: "user", content: "audit" }, tool("r", value), tool("n", "ok")];
  const result = await createSlidingWindowManager().prepare({ messages, historyOffset: 0, activeWindow: true, requestWindow: true });
  expect(result.messages[1].content).toContain("exception here");
  expect(result.messages[1].content).toContain("truncated 100 chars");
  expect(result.messages[1].content.length).toBeLessThan(480);
  expect(messages[1].content).toBe(value);
});

test("window headroom and private note prompts appear only under relevant pressure", async () => {
  const manager = createSlidingWindowManager({ policy: { maxInputTokens: 2000 } });
  const args = { historyOffset: 0, windowHints: true, messages: [{ role: "user", content: "audit" }] };
  const render = async input => {
    const prepared = await manager.prepare({ ...args, ...input });
    expect(prepared.messages[0].content).toBe("audit");
    return String(prepared.ephemeralTail?.budgetText || "");
  };
  expect(await render({})).toBe("");
  expect(await render({ consecutiveErrors: 2 })).toBe("");
  expect(await render({ suggestNote: true, consecutiveErrors: 1 })).toBe("");
  expect(await render({ suggestNote: true, consecutiveErrors: 2 })).toContain("update_task_note");
  expect(await render({ messages: [...args.messages, tool("r", "x".repeat(4500))] })).toContain("Estimated input tokens");
});

test("a standalone restore request reuses the original result without executing read twice", async () => {
  let state;
  const manager = createSlidingWindowManager({ turnIndexStore: {
    listTurns: () => [], loadWindowState: () => state, saveWindowState: next => { state = next; },
  } });
  const handler = jest.fn(() => ({ ok: true, data: "y".repeat(4000) + "needle" + "z".repeat(4000) }));
  const runTurn = jest.fn()
    .mockResolvedValueOnce({ toolCalls: [call("r", "read")] })
    .mockResolvedValueOnce({ toolCalls: [call("n", "new_context")] })
    .mockImplementationOnce(({ messages }) => {
      const restore = messages.find(m => m.tool_call_id === "r").content.match(/"restore":"(\w+)"/)[1];
      const request = call("restore", "new_context");
      request.function.arguments = JSON.stringify({ restore });
      return { toolCalls: [request] };
    }).mockResolvedValueOnce({ text: "done" });
  await runAgentLoop({ ...fixture(runTurn, null, handler), contextManager: manager });
  expect(handler).toHaveBeenCalledTimes(1);
  expect(runTurn.mock.calls[3][0].messages.find(m => m.tool_call_id === "r").content).toContain("needle");
});
