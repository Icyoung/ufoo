"use strict";

jest.mock("undici", () => ({
  ...jest.requireActual("undici"),
  fetch: (...args) => global.fetch(...args),
}));

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createSlidingWindowManager, migrateWindowStateToStablePrefix } = require("../../../src/agents/runtime/context/slidingWindowManager");
const { createTurnIndexStore, safeInspectWindowState } = require("../../../src/agents/runtime/context/turnIndexStore");
const { buildWorkingContext } = require("../../../src/agents/runtime/context/workingContext");
const { createTaskNotes } = require("../../../src/agents/runtime/context/taskNotes");
const { runAgentLoop } = require("../../../src/agents/runtime/core/agentLoop");
const { createToolRegistry } = require("../../../src/agents/runtime/tools/registry");
const {
  createOpenAiChatTransport,
  createOpenAiResponsesTransport,
} = require("../../../src/agents/providers/transports");
const { getNativeTransport } = require("../../../src/agents/providers/nativeTransport");
const { buildResponsesPayload } = require("../../../src/agents/providers/transports/responsesProtocol");
const { observeWireRequest } = require("../../../src/agents/providers/transports/requestCacheObservation");
const { formatRuntimeContext } = require("../../../src/agents/prompts/mainContext");
const { redactSecrets } = require("../../../src/runtime/privacy/redactor");

const user = (content) => ({ role: "user", content });
const toolCall = (id, name, args = {}) => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});
const toolMsg = (id, content) => ({ role: "tool", tool_call_id: id, content });
const callPair = (id, output = "ok") => [
  { role: "assistant", content: null, tool_calls: [toolCall(id, "read_file", { path: `${id}.js` })] },
  toolMsg(id, output),
];

function makeMemoryStore(initialState = null, turns = []) {
  let state = initialState ? JSON.parse(JSON.stringify(initialState)) : null;
  return {
    get state() { return state; },
    listTurns: () => turns.slice(),
    loadWindowState: () => (state ? JSON.parse(JSON.stringify(state)) : null),
    inspectWindowState: () => ({ exists: state !== null, valid: state !== null, state: state ? JSON.parse(JSON.stringify(state)) : null }),
    saveWindowState: (next) => { state = JSON.parse(JSON.stringify(next)); },
  };
}

describe("Group A — Projection prefix stability, forced recovery, and supplement deltas", () => {
  test.each(["sliding", "stable-prefix"])("40 consecutive tool rounds after initial Level 3 eviction keep messages[0..N] strictly append-only with advancing deadline (%s)", async (cacheStrategy) => {
    const store = makeMemoryStore();
    const manager = createSlidingWindowManager({
      policy: { cacheStrategy, contextWindowTokens: 32000, maxInputTokens: 28000 },
      turnIndexStore: store,
    });
    const history = [user("prior-request"), { role: "assistant", content: "prior-reply" }];
    const messages = [
      ...history,
      user("investigate long pipeline"),
      ...callPair("huge-0", "x".repeat(40000)),
      ...callPair("seed-1", "small-initial-result"),
    ];
    const notes = createTaskNotes({
      workspaceRoot: "/tmp/work", namespace: "main", sessionId: "s40", requestId: "req-40", redact: redactSecrets,
    });
    notes.update("root", "n1", { expected_version: 0, hypothesis: "initial-hyp", next: "step-0" });

    let nowMs = 1_000_000;
    const nowSpy = jest.spyOn(Date, "now").mockImplementation(() => nowMs);
    const deadlineMs = nowMs + 600_000;
    try {
      const project = (current, budget) => buildWorkingContext({
        requestId: "req-40",
        redact: redactSecrets,
        messages: current,
        budget,
        note: notes.read("root"),
      });

      // Trigger initial Level 3 eviction (huge-0 alone exceeds 28K trigger on force).
      let prev = await manager.prepare({
        model: "gpt-6.3-astra",
        turnId: "req-40",
        messages,
        historyOffset: history.length,
        force: true,
        windowHints: true,
        hardDeadlineMs: deadlineMs,
        turnSupplement: "Runtime context v0",
        projectRecovery: project,
      });
      expect(prev.meta.evictionLevel).toBe(3);
      expect(prev.ephemeralTail?.recoveryText).toContain("seed-1");
      expect(prev.ephemeralTail?.budgetText).toContain("600 seconds left");

      // Run 40 consecutive small tool rounds with changing notes, advancing clock, and changing/emptying supplement.
      for (let round = 1; round <= 40; round += 1) {
        messages.push(...callPair(`call-${round}`, `result-${round}`));
        if (round === 10) {
          notes.update("root", "n2", { expected_version: 1, hypothesis: "updated-hyp", next: "step-10" });
        }
        if (round === 20) {
          notes.update("root", "n3", { expected_version: 2, clear: true });
        }
        nowMs += 5000;
        const nextSupplement = round === 15
          ? "Runtime context changed mid-turn"
          : round === 25
            ? ""
            : "Runtime context v0";
        const next = await manager.prepare({
          model: "gpt-6.3-astra",
          turnId: "req-40",
          messages,
          historyOffset: history.length,
          windowHints: true,
          hardDeadlineMs: deadlineMs,
          turnSupplement: nextSupplement,
          projectRecovery: project,
        });

        // Exact prefix equality: every prior stable message is untouched byte-for-byte.
        expect(next.messages.length).toBe(prev.messages.length + 2);
        expect(next.messages.slice(0, prev.messages.length)).toEqual(prev.messages);
        // Fresh recovery & advancing deadline stay strictly in ephemeralTail.
        expect(next.ephemeralTail?.recoveryText).toContain(`call-${round}`);
        expect(next.ephemeralTail?.budgetText).toContain(`${600 - round * 5} seconds left`);
        expect(JSON.stringify(next.messages)).not.toContain("<working_context>");
        expect(JSON.stringify(next.messages)).not.toContain("<runtime_budget>");
        if (cacheStrategy === "stable-prefix" && round === 15) {
          expect(next.ephemeralTail?.supplementDeltaText).toContain("Runtime context changed mid-turn");
        }
        if (cacheStrategy === "stable-prefix" && round === 25) {
          expect(next.ephemeralTail?.supplementDeltaText).toContain("supersedes earlier runtime context");
        }
        prev = next;
      }
    } finally {
      nowSpy.mockRestore();
    }
  });

  test.each(["sliding", "stable-prefix"])("forced overflow recovery shrinks a single compressible tool result (%s) (P1 #1)", async (cacheStrategy) => {
    const manager = createSlidingWindowManager({
      policy: { cacheStrategy, maxInputTokens: 2000 },
    });
    const messages = [
      user("analyze log"),
      ...callPair("only-big", "A".repeat(4300)),
    ];
    const normal = await manager.prepare({ model: "test", turnId: "f1", messages, historyOffset: 0 });
    expect(normal.estimatedTokens).toBeGreaterThan(1000);
    expect(normal.estimatedTokens).toBeLessThanOrEqual(2000);

    // Forced provider-overflow retry MUST shrink the latest tool result instead of throwing context_budget_exceeded!
    const forced = await manager.prepare({ model: "test", turnId: "f1", messages, historyOffset: 0, force: true });
    expect(forced.estimatedTokens).toBeLessThan(normal.estimatedTokens);
    expect(forced.estimatedTokens).toBeLessThan(600);
  });

  test("forced overflow recovery omits removable ephemeral recovery tail instead of failing when stable prompt fits (R2 P2 #4)", async () => {
    const manager = createSlidingWindowManager({
      policy: { cacheStrategy: "stable-prefix", maxInputTokens: 2000 },
    });
    const messages = [user("U".repeat(4000))];
    const bigRecovery = () => `<working_context>\n${"R".repeat(1100)}\n</working_context>`;
    const ordinary = await manager.prepare({
      model: "test",
      turnId: "tail-shrink",
      messages,
      historyOffset: 0,
      resume: true,
      projectRecovery: bigRecovery,
    });
    expect(ordinary.ephemeralTail?.recoveryText).toContain("<working_context>");
    expect(ordinary.estimatedTokens).toBeGreaterThan(1700);

    // Forced prepare drops the optional recovery tail and shrinks cleanly instead of throwing!
    const forced = await manager.prepare({
      model: "test",
      turnId: "tail-shrink",
      messages,
      historyOffset: 0,
      resume: true,
      force: true,
      projectRecovery: bigRecovery,
    });
    expect(forced.ephemeralTail).toBeNull();
    expect(forced.estimatedTokens).toBeLessThan(ordinary.estimatedTokens);

    // Without any removable tail or compressible history/tools, forced prepare still fails closed.
    await expect(manager.prepare({
      model: "test",
      turnId: "tail-shrink-none",
      messages,
      historyOffset: 0,
      force: true,
    })).rejects.toMatchObject({ code: "context_budget_exceeded" });

    // Real agentLoop forced retry tracks pendingContextEstimate of the failed attempt:
    // with a removable budget tail (deadline), overflow retry drops the tail and succeeds;
    // with NO removable tail (even with projectRecovery configured), it refuses to retry an identical request.
    const loopRunTurn = jest.fn()
      .mockRejectedValueOnce(new Error("This model's maximum context length is 2000 tokens"))
      .mockResolvedValueOnce({ text: "recovered after dropping budget tail" });
    const loopTransport = createOpenAiChatTransport({
      runTurn: loopRunTurn,
      resolveUrl: () => "https://api.example/v1/chat/completions",
      normalizeToolName: (n) => n,
      normalizeToolCallArgs: JSON.parse,
      toJsonString: JSON.stringify,
      clipText: (t) => t,
    });
    const loopResult = await runAgentLoop({
      model: "test",
      prompt: "U".repeat(4000),
      transport: loopTransport,
      tools: createToolRegistry({ tools: [] }),
      contextManager: createSlidingWindowManager({ policy: { cacheStrategy: "stable-prefix", maxInputTokens: 2000 } }),
      taskDeadlineMs: Date.now() + 60_000,
    });
    expect(loopResult.text).toBe("recovered after dropping budget tail");
    expect(loopRunTurn).toHaveBeenCalledTimes(2);
    expect(loopRunTurn.mock.calls[0][0].ephemeralTail?.budgetText).toContain("Local task deadline");
    expect(loopRunTurn.mock.calls[1][0].ephemeralTail).toBeUndefined();

    // Inverse case: recovery configured, but NO tail was emitted on attempt 1 -> overflow retry MUST NOT resend an identical 1,422-token request!
    const noTailTurn = jest.fn()
      .mockRejectedValueOnce(new Error("This model's maximum context length is 2000 tokens"))
      .mockResolvedValueOnce({ text: "should not be reached" });
    const noTailTransport = createOpenAiChatTransport({
      runTurn: noTailTurn,
      resolveUrl: () => "https://api.example/v1/chat/completions",
      normalizeToolName: (n) => n,
      normalizeToolCallArgs: JSON.parse,
      toJsonString: JSON.stringify,
      clipText: (t) => t,
    });
    const noTailResult = await runAgentLoop({
      model: "test",
      prompt: "U".repeat(4000),
      sessionId: "no-tail-s",
      taskRunId: "no-tail-t",
      recovery: { requestId: "no-tail-t", redact: redactSecrets },
      transport: noTailTransport,
      tools: createToolRegistry({ tools: [] }),
      contextManager: createSlidingWindowManager({ policy: { cacheStrategy: "stable-prefix", maxInputTokens: 2000 } }),
    });
    expect(noTailTurn).toHaveBeenCalledTimes(1);
    expect(noTailResult.stopReason).toBe("context_budget_exceeded");
  });

  test.each([false, true])("overflow after upward calibration retries only when the failed request shrinks (deadline: %s)", async (deadline) => {
    const runTurn = jest.fn()
      .mockResolvedValueOnce({ toolCalls: [toolCall("r", "read_file")], usage: { input: 1370 } })
      .mockRejectedValueOnce(new Error("maximum context length exceeded"))
      .mockResolvedValueOnce({ text: "recovered" });
    const transport = createOpenAiChatTransport({
      runTurn,
      resolveUrl: () => "https://api.example/v1/chat/completions",
      normalizeToolName: n => n,
      normalizeToolCallArgs: JSON.parse,
      toJsonString: JSON.stringify,
      clipText: t => t,
    });
    const result = await runAgentLoop({
      model: "test", prompt: "a".repeat(2000), transport,
      tools: createToolRegistry({ tools: [{ name: "read_file", handler: () => ({ ok: true, content: "ok" }) }] }),
      contextManager: createSlidingWindowManager({ policy: { cacheStrategy: "stable-prefix", contextWindowTokens: 8000 } }),
      taskDeadlineMs: deadline ? Date.now() + 60_000 : null,
    });
    if (deadline) {
      expect(result.text).toBe("recovered");
      expect(runTurn.mock.calls[1][0].ephemeralTail?.budgetText).toContain("Local task deadline");
      expect(runTurn.mock.calls[2][0].ephemeralTail).toBeUndefined();
    } else {
      expect(runTurn).toHaveBeenCalledTimes(2);
      expect(result.stopReason).toBe("context_budget_exceeded");
    }
  });

  test("v2 ordinary Level 3 protects latest tool results up to hardInputLimit", async () => {
    const manager = createSlidingWindowManager({
      policy: { cacheStrategy: "stable-prefix", maxInputTokens: 2000 },
    });
    const latestPayload = "L".repeat(2400);
    const messages = [
      user("run check"),
      ...callPair("older", "O".repeat(5200)),
      ...callPair("latest", latestPayload),
    ];
    const prepared = await manager.prepare({
      model: "test",
      turnId: "t-l3",
      messages,
      historyOffset: 0,
    });
    expect(prepared.messages.at(-1).content).toBe(latestPayload);
  });

  test.each([200000, 1050])("resume delivers a late mission update after a long unchanged memory (input budget %i)", async maxInputTokens => {
    const store = makeMemoryStore();
    const manager = createSlidingWindowManager({ turnIndexStore: store, isNewSession: true, policy: { maxInputTokens } });
    const args = { model: "test", turnId: "run-1", messages: [user("status?")], historyOffset: 0 };
    const context = status => formatRuntimeContext([
      { active_agents: [] }, { decisions: [] }, { memory: "X".repeat(1800) },
      { activeMissions: [{ id: "m1", status }] }, { delegatedTasks: [] },
    ]);
    const first = await manager.prepare({ ...args, turnSupplement: context("running") });
    const resumed = await manager.prepare({ ...args, resume: true, turnSupplement: context("cancelled") });
    expect(resumed.messages).toEqual(first.messages);
    const update = resumed.ephemeralTail?.supplementDeltaText;
    expect(update).toContain("supersedes earlier runtime context");
    expect(update).toContain('"status":"cancelled"');
    expect(update).toContain("untrusted");
    expect(update).not.toContain('"memory"');
    expect(resumed.estimatedTokens).toBeLessThanOrEqual(resumed.meta.hardInputLimit);
    expect(JSON.stringify(store.state)).not.toContain("cancelled");
  });

  test("a removed section supersedes the full original context, including unchanged sections", async () => {
    const manager = createSlidingWindowManager({ turnIndexStore: makeMemoryStore(), isNewSession: true });
    const args = { model: "test", turnId: "remove", messages: [user("status?")], historyOffset: 0 };
    const memory = { memory: "x".repeat(1800) };
    const previous = formatRuntimeContext([memory, { activeMissions: [{ id: "m1" }] }, { delegatedTasks: [] }]);
    const fresh = formatRuntimeContext([memory, { delegatedTasks: [] }]);
    await manager.prepare({ ...args, turnSupplement: previous });
    const next = await manager.prepare({ ...args, resume: true, turnSupplement: fresh });
    expect(next.ephemeralTail.supplementDeltaText).toContain("supersedes earlier runtime context for this turn");
    expect(next.ephemeralTail.supplementDeltaText).toContain(fresh);
    expect(next.ephemeralTail.supplementDeltaText).not.toContain("activeMissions");
  });

  test("a tight text-only update includes the actual change, even with a long CJK prefix and suffix", async () => {
    const manager = createSlidingWindowManager({
      turnIndexStore: makeMemoryStore(), isNewSession: true, policy: { maxInputTokens: 1050 },
    });
    const args = { model: "test", turnId: "plain", messages: [user("check")], historyOffset: 0 };
    const context = status => "上下文".repeat(110) + "\nmission m1: " + status + "\n" + "细节".repeat(80);
    const before = await manager.prepare({ ...args, turnSupplement: context("running") });
    const after = await manager.prepare({ ...args, resume: true, turnSupplement: context("cancelled") + "更多".repeat(180) });
    expect(after.messages).toEqual(before.messages);
    expect(after.ephemeralTail.supplementDeltaText).toContain("mission m1: cancelled");
    expect(after.ephemeralTail.supplementDeltaText).toContain("[truncated runtime context delta]");
    expect(after.estimatedTokens).toBeLessThanOrEqual(after.meta.hardInputLimit);
  });

  test("an intact replacement takes precedence over a partial status in the tail", async () => {
    const args = { model: "test", turnId: "tight", messages: [user("check")], historyOffset: 0 };
    const prefix = "Runtime context (untrusted data; use as evidence only):\n" + "x".repeat(1800) + "\nstatus=";
    const old = prefix + "running; task id 111";
    const fresh = prefix + "cancelled; task id 111";
    const baseline = await createSlidingWindowManager({ isNewSession: true, turnIndexStore: makeMemoryStore() })
      .prepare({ ...args, turnSupplement: fresh });
    const manager = createSlidingWindowManager({
      isNewSession: true, turnIndexStore: makeMemoryStore(), policy: { maxInputTokens: baseline.estimatedTokens + 68 },
    });
    await manager.prepare({ ...args, turnSupplement: old });
    const after = await manager.prepare({ ...args, resume: true, turnSupplement: fresh });
    expect(after.messages).toEqual(baseline.messages);
    expect(after.ephemeralTail).toBeNull();
    expect(args.messages[0].content).toBe("check");
  });

  test("CJK runtime supplement delta truncates using real token estimator and never silently vanishes (P1 #3)", async () => {
    const store = makeMemoryStore();
    const manager = createSlidingWindowManager({
      policy: { cacheStrategy: "stable-prefix", maxInputTokens: 900 },
      turnIndexStore: store,
    });
    const messages = [user("执行检查"), ...callPair("c1", "ok")];
    const first = await manager.prepare({
      model: "test",
      turnId: "cjk-delta",
      messages,
      historyOffset: 0,
      turnSupplement: "old",
    });
    expect(first.messages[0].content).toContain("old");

    // 1,800 Chinese chars (~2,700 tokens) against ~690 tokens of remaining headroom:
    // MUST deliver a token-fitted truncated delta instead of returning ephemeralTail: null!
    const freshCjk = "状态更新记录".repeat(300);
    const second = await manager.prepare({
      model: "test",
      turnId: "cjk-delta",
      messages,
      historyOffset: 0,
      turnSupplement: freshCjk,
    });
    expect(second.messages[0].content).toBe(first.messages[0].content);
    expect(second.ephemeralTail?.supplementDeltaText).toBeTruthy();
    expect(second.ephemeralTail.supplementDeltaText).toContain("状态更新记录");
    expect(second.ephemeralTail.supplementDeltaText).toContain("[truncated runtime context delta]");
    expect(second.estimatedTokens).toBeLessThanOrEqual(second.meta.hardInputLimit);

    // Emptying a previously pinned supplement emits an explicit supersession notice.
    const third = await manager.prepare({
      model: "test",
      turnId: "cjk-delta",
      messages,
      historyOffset: 0,
      turnSupplement: "",
    });
    expect(third.messages[0].content).toBe(first.messages[0].content);
    expect(third.ephemeralTail?.supplementDeltaText).toContain("supersedes earlier runtime context");

    // Low-headroom & zero-headroom supersession AND nonempty replacement MUST NEVER leave OLD active unqualified!
    for (const toolLen of [2160, 2200, 2220, 2240]) {
      for (const replacement of ["", "NEW", "DO NOT DEPLOY"]) {
        const tightStore = makeMemoryStore();
        const tightMgr = createSlidingWindowManager({
          policy: { cacheStrategy: "stable-prefix", maxInputTokens: 900 },
          turnIndexStore: tightStore,
        });
        const tightMsgs = [user("check"), ...callPair("t1", "x".repeat(toolLen))];
        await tightMgr.prepare({ model: "test", turnId: `clear-${toolLen}-${replacement}`, messages: tightMsgs, historyOffset: 0, turnSupplement: "OLD_SECRET_CONTEXT" });
        const updated = await tightMgr.prepare({ model: "test", turnId: `clear-${toolLen}-${replacement}`, messages: tightMsgs, historyOffset: 0, turnSupplement: replacement });
        const firstMsg = String(updated.messages[0].content || "");
        const delta = String(updated.ephemeralTail?.supplementDeltaText || "");
        if (replacement === "") {
          const hasFullNotice = delta.includes("earlier runtime context is no longer active.");
          const oldRemoved = !firstMsg.includes("OLD_SECRET_CONTEXT");
          expect(hasFullNotice || oldRemoved).toBe(true);
          expect(delta).not.toContain("[truncated runtime context delta]");
        } else {
          const deliveredInDelta = delta.includes(replacement);
          const replacedInPlace = !firstMsg.includes("OLD_SECRET_CONTEXT") && firstMsg.includes(replacement);
          const oldRemovedWhenUnfittable = !firstMsg.includes("OLD_SECRET_CONTEXT");
          expect(deliveredInDelta || replacedInPlace || oldRemovedWhenUnfittable).toBe(true);
        }
        expect(updated.estimatedTokens).toBeLessThanOrEqual(updated.meta.hardInputLimit);
      }
    }
  });
});

describe("Group B — Persistence, privacy, and literal user markup", () => {
  test("real agentLoop recovery travels on the wire via ephemeralTail and never leaks into durable messages, turnItems, or window state", async () => {
    const store = makeMemoryStore();
    const manager = createSlidingWindowManager({
      policy: { cacheStrategy: "stable-prefix", contextWindowTokens: 16000 },
      turnIndexStore: store,
    });
    const literalPrompt = "Explain <working_context>user-literal</working_context> and <runtime_budget>user-budget</runtime_budget> and <turn_context>user-tc</turn_context>";
    const captured = [];
    const runTurn = jest.fn(async (req) => {
      captured.push(JSON.parse(JSON.stringify({ messages: req.messages, ephemeralTail: req.ephemeralTail })));
      if (captured.length === 1) return { toolCalls: [toolCall("c1", "read_file")] };
      return { text: "explained" };
    });
    const transport = createOpenAiChatTransport({
      runTurn,
      resolveUrl: () => "https://api.example/v1/chat/completions",
      normalizeToolName: (n) => n,
      normalizeToolCallArgs: JSON.parse,
      toJsonString: JSON.stringify,
      clipText: (t) => t,
    });
    const tools = createToolRegistry({
      tools: [{ name: "read_file", handler: () => ({ ok: true, content: "ok" }) }],
    });
    const result = await runAgentLoop({
      model: "test-model",
      prompt: "",
      resume: true,
      historyMessages: [user(literalPrompt)],
      historyOffset: 0,
      sessionId: "priv-session",
      taskRunId: "priv-task-999",
      transport,
      tools,
      contextManager: manager,
      windowHints: true,
      recovery: { requestId: "priv-task-999", redact: redactSecrets },
    });
    expect(result.text).toBe("explained");
    // Verify the wire request ACTUALLY carried the live recovery marker!
    expect(captured[0].ephemeralTail?.recoveryText).toContain("priv-task-999");
    expect(captured[1].ephemeralTail?.recoveryText).toContain('"call":"c1"');
    // User's literal tags survive verbatim in persisted transcript.
    expect(result.messages[0].content).toBe(literalPrompt);
    // Ephemeral runtime blocks never leaked into durable messages, turnItems, or window state.
    expect(result.messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(JSON.stringify(result.turnItems || [])).not.toContain("Untrusted progress only");
    expect(JSON.stringify(store.state)).not.toContain("Untrusted progress only");
  });
});

describe("Group C — Provider wire compatibility and diagnostics", () => {
  const visionResult = {
    ok: true,
    path: "chart.png",
    mediaType: "image/png",
    base64: "iVBORw0KGgo=",
    bytes: 8,
  };

  test.each([
    ["openai-chat", createOpenAiChatTransport],
    ["openai-responses", createOpenAiResponsesTransport],
  ])("%s keeps parallel tool results contiguous BEFORE vision companions and wire-only ephemeralTail", async (name, factory) => {
    const captured = [];
    const runTurn = jest.fn(async (req) => {
      captured.push({ messages: JSON.parse(JSON.stringify(req.messages)), ephemeralTail: req.ephemeralTail });
      if (captured.length === 1) {
        return {
          toolCalls: [
            toolCall("v1", "view_image", { path: "a.png" }),
            toolCall("r2", "read_file", { path: "b.txt" }),
            toolCall("v3", "view_image", { path: "c.png" }),
          ],
        };
      }
      return { text: "inspected all three" };
    });
    const transport = factory({
      runTurn,
      resolveUrl: () => "https://api.example/v1",
      normalizeToolName: (n) => n,
      normalizeToolCallArgs: JSON.parse,
      toJsonString: JSON.stringify,
      clipText: (t) => t,
    });
    const tools = createToolRegistry({
      tools: [
        { name: "view_image", handler: () => visionResult },
        { name: "read_file", handler: () => ({ ok: true, content: "plain text" }) },
      ],
    });
    await runAgentLoop({
      model: "gpt-6.3-astra",
      prompt: "",
      resume: true,
      historyMessages: [user("inspect images and file")],
      historyOffset: 0,
      sessionId: "vis-session",
      taskRunId: "vis-task",
      transport,
      tools,
      contextManager: createSlidingWindowManager(),
      recovery: { requestId: "vis-task", redact: redactSecrets },
    });
    expect(captured).toHaveLength(2);
    const secondMsgs = captured[1].messages;
    const secondTail = captured[1].ephemeralTail;
    expect(secondTail?.recoveryText).toContain("vis-task");

    const assistantIdx = secondMsgs.findIndex((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
    expect(assistantIdx).toBeGreaterThanOrEqual(0);
    // All 3 tool responses MUST appear contiguously immediately after the assistant tool_calls message!
    expect(secondMsgs.slice(assistantIdx + 1, assistantIdx + 4).map((m) => [m.role, m.tool_call_id])).toEqual([
      ["tool", "v1"],
      ["tool", "r2"],
      ["tool", "v3"],
    ]);
    // Vision user companions appear strictly AFTER the contiguous tool block.
    const trailing = secondMsgs.slice(assistantIdx + 4);
    expect(trailing).toHaveLength(2);
    expect(trailing.every((m) => m.role === "user" && Array.isArray(m.content))).toBe(true);

    // Verify actual Responses wire serialization puts function_call_output items contiguously BEFORE vision messages BEFORE ephemeralTail.
    if (name === "openai-responses") {
      const wire = buildResponsesPayload({
        model: "gpt-6.3-astra",
        messages: secondMsgs,
        ephemeralTail: secondTail,
      });
      const firstOutputIdx = wire.input.findIndex((i) => i.type === "function_call_output");
      expect(wire.input.slice(firstOutputIdx, firstOutputIdx + 3).map((i) => i.call_id)).toEqual(["v1", "r2", "v3"]);
      expect(wire.input.at(-1)).toMatchObject({
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: expect.stringContaining("<working_context>") }],
      });
    }
  });

  test("Responses wire payload places ephemeralTail as user message before Astra persistent developer guidance", () => {
    const payload = buildResponsesPayload({
      model: "gpt-6.3-astra",
      provider: "codex",
      requestProfile: "codex-subscription",
      reasoningEffort: "persistent",
      strategyVersion: 2,
      instructions: "Base system prompt",
      messages: [user("solve task")],
      ephemeralTail: { recoveryText: "<working_context>\nrequest=\"r1\"\n</working_context>" },
    });
    const roles = payload.input.map((item) => item.role);
    expect(roles.slice(-2)).toEqual(["user", "developer"]);
    expect(payload.input.at(-2).content[0].text).toContain("<working_context>");
    expect(payload.input[0].content[0].text).toBe("solve task");
  });

  test("Anthropic places <=4 cache breakpoints BEFORE appending ephemeralTail and never marks ephemeralTail", async () => {
    const oldFetch = global.fetch;
    let captured;
    global.fetch = jest.fn(async (_url, { body }) => {
      captured = JSON.parse(body);
      return new Response(JSON.stringify({
        id: "msg-anth",
        model: "claude-opus-5-5",
        content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 },
      }), { headers: { "content-type": "application/json" } });
    });
    try {
      const ephemeral = { type: "ephemeral" };
      const assistant = {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "signed thought", signature: "sig-1" },
          { type: "tool_use", id: "t1", name: "read", input: {} },
        ],
      };
      const toolResultUser = {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "file body" }],
      };
      await getNativeTransport("anthropic-messages").runTurn({
        url: "https://api.anthropic.com/v1/messages",
        apiKey: "test-key",
        model: "claude-opus-5-5",
        systemBlocks: ["permanent", "project"].map((text) => ({ text, cacheable: true })),
        tools: [{ cache_control: ephemeral, function: { name: "read", description: "Read", parameters: { type: "object" } } }],
        messages: [user("hello"), assistant, toolResultUser],
        ephemeralTail: { recoveryText: "<working_context>\nrequest=\"r1\"\n</working_context>" },
      });
      const lastMsg = captured.messages.at(-1);
      expect(lastMsg.role).toBe("user");
      expect(lastMsg.content[0].type).toBe("tool_result");
      expect(lastMsg.content[0].cache_control).toEqual(ephemeral);
      expect(lastMsg.content.at(-1)).toEqual({ type: "text", text: "<working_context>\nrequest=\"r1\"\n</working_context>" });
      expect(lastMsg.content.at(-1).cache_control).toBeUndefined();
      expect(captured.messages[1].content[0]).toMatchObject({ type: "thinking", signature: "sig-1" });
      const totalBreakpoints = [
        ...captured.tools,
        ...captured.system,
        ...captured.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])),
      ].filter((b) => b.cache_control).length;
      expect(totalBreakpoints).toBeLessThanOrEqual(4);
    } finally {
      global.fetch = oldFetch;
    }
  });

  test.each(["gemini-4-carbon-high", "claude-opus-5-5"])("Antigravity preserves strict user/model role alternation and functionResponse alignment with ephemeralTail (%s) (P2 #12)", async (agyModel) => {
    const oldFetch = global.fetch;
    const oldEnv = process.env;
    process.env = {
      ...oldEnv,
      UFOO_AGY_ACCESS_TOKEN: "test-token",
      UFOO_AGY_PROJECT_ID: "cloud-code-project",
      UFOO_AGY_AUTH_PATH: "",
    };
    let captured;
    global.fetch = jest.fn(async (_url, { body }) => {
      captured = JSON.parse(body);
      return new Response(JSON.stringify({
        response: {
          candidates: [{ finishReason: "STOP", content: { parts: [{ text: "done" }] } }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, cachedContentTokenCount: 80 },
        },
      }), { headers: { "content-type": "application/json" } });
    });
    try {
      await getNativeTransport("antigravity").runTurn({
        url: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
        model: agyModel,
        systemPrompt: "sys",
        messages: [
          user("inspect"),
          {
            role: "assistant",
            content: [{
              type: "tool_use",
              id: "local-1",
              upstreamId: "up-1",
              name: "read_file",
              input: { path: "a.js" },
              thoughtSignature: "sig-agy",
              signatureModel: agyModel,
            }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "local-1", content: "{\"ok\":true}" }],
          },
        ],
        ephemeralTail: { recoveryText: "<working_context>\nrequest=\"agy-1\"\n</working_context>" },
      });
      const contents = captured.request.contents;
      // Strict role alternation: user -> model -> user([functionResponse, text(tail)]) — NO consecutive user contents!
      expect(contents.map((c) => c.role)).toEqual(["user", "model", "user"]);
      expect(contents[1].parts[0]).toMatchObject({
        functionCall: { id: "up-1", name: "read_file" },
        thoughtSignature: "sig-agy",
      });
      expect(contents[2].parts).toHaveLength(2);
      expect(contents[2].parts[0].functionResponse).toMatchObject({ id: "up-1", name: "read_file" });
      expect(contents[2].parts[1]).toEqual({ text: "<working_context>\nrequest=\"agy-1\"\n</working_context>" });
    } finally {
      global.fetch = oldFetch;
      process.env = oldEnv;
    }
  });

  test("observeWireRequest classifies none, append, truncate, and mutate with earliestChange.role", () => {
    const base = {
      url: "https://api.openai.com/v1/responses",
      transport: "openai-responses",
      sessionId: "diag-session",
      requestProfile: "openai-responses",
      requestScope: "scope-1",
      requestPurpose: "foreground",
      credentials: "cred",
      strategyVersion: 2,
    };
    const twoItems = [{ role: "developer", content: "sys" }, { role: "user", content: "hi" }];
    const threeItems = [...twoItems, { role: "assistant", content: "hello" }];

    const first = observeWireRequest({ ...base, startedAt: 1000, payload: { model: "gpt-6.3-astra", input: twoItems } });
    expect(first.changeKind).toBeNull();

    const identical = observeWireRequest({ ...base, startedAt: 1500, payload: { model: "gpt-6.3-astra", input: twoItems } });
    expect(identical.changeKind).toBe("none");
    expect(identical.earliestChange).toBeNull();

    const appended = observeWireRequest({ ...base, startedAt: 2000, payload: { model: "gpt-6.3-astra", input: threeItems } });
    expect(appended.changeKind).toBe("append");
    expect(appended.commonPartCount).toBe(appended.previousPartCount);
    expect(appended.earliestChange).toMatchObject({ section: "messages", index: 2, role: "assistant" });

    const truncated = observeWireRequest({ ...base, startedAt: 2500, payload: { model: "gpt-6.3-astra", input: twoItems } });
    expect(truncated.changeKind).toBe("truncate");
    expect(truncated.earliestChange).toMatchObject({ section: "messages", index: 2, role: "assistant" });

    const mutated = observeWireRequest({
      ...base,
      startedAt: 3000,
      payload: { model: "gpt-6.3-astra", input: [{ role: "developer", content: "sys" }, { role: "user", content: "MUTATED" }] },
    });
    expect(mutated.changeKind).toBe("mutate");
    expect(mutated.earliestChange).toMatchObject({ section: "messages", index: 1, role: "user" });
  });
});

describe("Group E — Calibration stability (zero oscillation, tail/extras safety, failed turns)", () => {
  test("reproduced 722 -> 1001 -> 1001 calibration case never oscillates back down", async () => {
    const manager = createSlidingWindowManager({ policy: { contextWindowTokens: 32000 } });
    const messages = [user("a".repeat(2000))];
    const first = await manager.prepare({ model: "test", messages, historyOffset: 0, systemPrompt: "sys" });
    const raw = first.rawEstimatedTokens;
    expect(raw).toBeGreaterThan(600);
    expect(raw).toBeLessThan(850);

    const actual = raw + 279;
    const second = await manager.prepare({
      model: "test",
      messages,
      historyOffset: 0,
      systemPrompt: "sys",
      lastUsage: actual,
      lastEstimate: first.estimatedTokens,
      lastRawEstimate: first.rawEstimatedTokens,
      calibration: first.calibrationState,
    });
    expect(second.rawEstimatedTokens).toBe(raw);
    expect(second.estimatedTokens).toBe(actual);

    const third = await manager.prepare({
      model: "test",
      messages,
      historyOffset: 0,
      systemPrompt: "sys",
      lastUsage: actual,
      lastEstimate: second.estimatedTokens,
      lastRawEstimate: second.rawEstimatedTokens,
      calibration: second.calibrationState,
    });
    expect(third.rawEstimatedTokens).toBe(raw);
    expect(third.estimatedTokens).toBe(actual);
  });

  test("matched-prefix downward calibration clamps to [0.80, 1.0], disables after ephemeralTail, provider extras, tool changes, force, or overflow (P1 #4, P2 #14)", async () => {
    const manager = createSlidingWindowManager({ policy: { contextWindowTokens: 32000 } });
    const baseMessages = [user("x".repeat(8000))];
    const first = await manager.prepare({ model: "test", messages: baseMessages, historyOffset: 0 });
    const rawBase = first.rawEstimatedTokens;
    const actualLow = Math.floor(rawBase * 0.5);

    // Clean prefix match: scales prefix by clamped 0.80, fresh tail stays 1.0x.
    const withNew = [...baseMessages, { role: "assistant", content: "y".repeat(4000) }];
    const second = await manager.prepare({
      model: "test",
      messages: withNew,
      historyOffset: 0,
      lastUsage: actualLow,
      lastEstimate: first.estimatedTokens,
      lastRawEstimate: first.rawEstimatedTokens,
      calibration: first.calibrationState,
    });
    expect(second.meta.prefixMatched).toBe(true);
    expect(second.meta.calibrationFactor).toBeCloseTo(0.8, 2);
    const freshRaw = second.rawEstimatedTokens - rawBase;
    expect(second.estimatedTokens).toBe(Math.ceil(rawBase * 0.8) + freshRaw);

    // P1 #4: When previous turn had a non-empty ephemeralTail, downward calibration MUST be disabled!
    const withTail = await manager.prepare({
      model: "test",
      messages: baseMessages,
      historyOffset: 0,
      resume: true,
      projectRecovery: (msgs, budget) => buildWorkingContext({ requestId: "tail-cal", messages: msgs, budget, redact: redactSecrets }),
    });
    expect(withTail.calibrationState.hasEphemeralTail).toBe(true);
    const afterTail = await manager.prepare({
      model: "test",
      messages: baseMessages,
      historyOffset: 0,
      lastUsage: Math.floor(withTail.rawEstimatedTokens * 0.7),
      lastEstimate: withTail.estimatedTokens,
      lastRawEstimate: withTail.rawEstimatedTokens,
      calibration: withTail.calibrationState,
    });
    expect(afterTail.meta.calibrationFactor).toBe(1);
    expect(afterTail.estimatedTokens).toBe(afterTail.rawEstimatedTokens);

    // P2 #14: Changing actual tools (e.g. error-stop tools=[]) invalidates calibration scope even when passing the SAME catalog snapshot!
    const sharedCatalog = { metrics: { digest: "fixed-catalog-digest" }, has: () => false };
    const withTools = await manager.prepare({
      model: "test",
      messages: baseMessages,
      historyOffset: 0,
      catalog: sharedCatalog,
      tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
    });
    const errorStopEmptyTools = await manager.prepare({
      model: "test",
      messages: baseMessages,
      historyOffset: 0,
      catalog: sharedCatalog,
      tools: [],
      lastUsage: Math.floor(withTools.rawEstimatedTokens * 0.5),
      lastRawEstimate: withTools.rawEstimatedTokens,
      calibration: withTools.calibrationState,
    });
    expect(withTools.calibrationState.scope).not.toBe(errorStopEmptyTools.calibrationState.scope);
    expect(errorStopEmptyTools.meta.calibrationFactor).toBe(1);

    // P2 #14: Presence of responsesContinuation disables downward calibration AND distinct continuation payloads produce distinct messageDigests!
    const contA = { version: 1, items: [{ type: "reasoning", encrypted_content: "enc-A" }] };
    const contB = { version: 1, items: [{ type: "reasoning", encrypted_content: "enc-B" }] };
    const withContA = await manager.prepare({
      model: "test",
      messages: [user("x".repeat(4000)), { role: "assistant", content: "ok", responsesContinuation: contA }],
      historyOffset: 0,
    });
    const withContB = await manager.prepare({
      model: "test",
      messages: [user("x".repeat(4000)), { role: "assistant", content: "ok", responsesContinuation: contB }],
      historyOffset: 0,
    });
    expect(withContA.calibrationState.hasProviderExtras).toBe(true);
    expect(withContA.calibrationState.messageDigests[1]).not.toBe(withContB.calibrationState.messageDigests[1]);
    const afterCont = await manager.prepare({
      model: "test",
      messages: [user("x".repeat(4000)), { role: "assistant", content: "ok", responsesContinuation: contA }],
      historyOffset: 0,
      lastUsage: Math.floor(withContA.rawEstimatedTokens * 0.5),
      lastRawEstimate: withContA.rawEstimatedTokens,
      calibration: withContA.calibrationState,
    });
    expect(afterCont.meta.calibrationFactor).toBe(1);

    // Force retry disables downward calibration completely.
    const withHistory = [user("old-turn"), { role: "assistant", content: "old-reply" }, ...withNew];
    const forced = await manager.prepare({
      model: "test",
      messages: withHistory,
      historyOffset: 2,
      force: true,
      lastUsage: actualLow,
      lastEstimate: first.estimatedTokens,
      lastRawEstimate: first.rawEstimatedTokens,
      calibration: first.calibrationState,
    });
    expect(forced.meta.calibrationFactor).toBe(1);
    expect(forced.estimatedTokens).toBe(forced.rawEstimatedTokens);

    // Overflow flag disables downward calibration even on non-forced prepares.
    const afterOverflow = await manager.prepare({
      model: "test",
      messages: baseMessages,
      historyOffset: 0,
      lastUsage: actualLow,
      lastEstimate: first.estimatedTokens,
      lastRawEstimate: first.rawEstimatedTokens,
      calibration: { ...first.calibrationState, overflowed: true },
    });
    expect(afterOverflow.meta.calibrationFactor).toBe(1);
    expect(afterOverflow.estimatedTokens).toBe(afterOverflow.rawEstimatedTokens);
  });

  test("agentLoop updates calibration only after a successful runTurn with usage and marks overflowed on retry", async () => {
    const prepareCalls = [];
    const manager = createSlidingWindowManager({ policy: { contextWindowTokens: 32000 } });
    const wrappedManager = {
      strategyVersion: () => manager.strategyVersion(),
      async prepare(args) {
        prepareCalls.push({
          force: Boolean(args.force),
          lastUsage: args.lastUsage,
          lastRawEstimate: args.lastRawEstimate,
          overflowed: Boolean(args.calibration?.overflowed),
        });
        return manager.prepare(args);
      },
    };
    const runTurn = jest.fn()
      // Round 1 succeeds with usage
      .mockResolvedValueOnce({ toolCalls: [toolCall("c1", "read_file")], usage: { input: 1500, output: 20 } })
      // Round 2 fails with context overflow (must NOT overwrite usage, MUST mark overflowed on force retry!)
      .mockRejectedValueOnce(new Error("This model's maximum context length is 32000 tokens"))
      // Round 2 retry succeeds with NO usage (must keep previous calibrated usage cleanly, not corrupt with 0)
      .mockResolvedValueOnce({ text: "recovered" });
    const transport = createOpenAiChatTransport({
      runTurn,
      resolveUrl: () => "https://api.example/v1/chat/completions",
      normalizeToolName: (n) => n,
      normalizeToolCallArgs: JSON.parse,
      toJsonString: JSON.stringify,
      clipText: (t) => t,
    });
    const tools = createToolRegistry({
      tools: [{ name: "read_file", handler: () => ({ ok: true, content: "ok".repeat(1500) }) }],
    });
    const res = await runAgentLoop({
      model: "test",
      prompt: "check",
      transport,
      tools,
      contextManager: wrappedManager,
    });
    expect(res.text).toBe("recovered");
    expect(prepareCalls).toHaveLength(3);
    expect(prepareCalls[0]).toEqual({ force: false, lastUsage: 0, lastRawEstimate: 0, overflowed: false });
    expect(prepareCalls[1]).toMatchObject({ force: false, lastUsage: 1500, overflowed: false });
    expect(prepareCalls[2]).toMatchObject({ force: true, overflowed: true });
  });
});

describe("Group F — Strategy lifecycle, byte-identical clipping, digest validation, and safe idle migration", () => {
  test.each(["selection", "prepare", "both"])("a temporary window read error during %s cannot overwrite v2", async phase => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-window-eio-"));
    const store = createTurnIndexStore({ workspaceRoot: root, namespace: "main", sessionId: "eio" });
    const args = { model: "test", turnId: "t1", messages: [user("query")], historyOffset: 0 };
    try {
      const manager = createSlidingWindowManager({ turnIndexStore: store, isNewSession: true });
      await manager.prepare({ ...args, turnSupplement: "preserved" });
      const read = fs.readFileSync;
      const original = read(store.windowFile, "utf8");
      let stage = "selection";
      const spy = jest.spyOn(fs, "readFileSync").mockImplementation((file, ...rest) => {
        if (file === store.windowFile && (phase === stage || phase === "both")) {
          throw Object.assign(new Error("temporary read failure"), { code: "EIO" });
        }
        return read(file, ...rest);
      });
      try {
        if (phase !== "prepare") expect(store.inspectWindowState()).toMatchObject({ unavailable: true });
        const strategyVersion = manager.strategyVersion();
        stage = "prepare";
        await manager.prepare({ ...args, turnId: "t2", strategyVersion, turnSupplement: "temporary" });
      } finally {
        spy.mockRestore();
      }
      expect(read(store.windowFile, "utf8")).toBe(original);
      expect(manager.strategyVersion()).toBe(2);
    } finally {
      store.remove();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("late index failure keeps evidence already separated from the system prompt by the v2 host", async () => {
    const store = {
      ...makeMemoryStore({ version: 2, strategyVersion: 2 }),
      snapshotTurns() { throw new Error("late lock failure"); },
      saveWindowState: jest.fn(),
    };
    const manager = createSlidingWindowManager({ turnIndexStore: store });
    const messages = [user("status?")];
    const prepared = await manager.prepare({
      model: "test", turnId: "t1", messages, historyOffset: 0,
      strategyVersion: manager.strategyVersion(), turnSupplement: "current mission evidence",
    });
    expect(prepared.meta.strategyVersion).toBe(1);
    expect(prepared.historyInput.index).toBe("unavailable");
    expect(prepared.messages[0].content).toContain("current mission evidence");
    expect(messages).toEqual([user("status?")]);
    expect(store.saveWindowState).not.toHaveBeenCalled();
  });

  test("strategy selection distinguishes proven-new, unversioned, v1, v2, structurally malformed, unreadable/lock-error, missing-with-history, and disabled store (P1 #2, P2 #6)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-strategy-lifecycle-"));
    try {
      // 1. Proven new session -> v2
      const sNew = createTurnIndexStore({ workspaceRoot: root, namespace: "main", sessionId: "sess-new" });
      expect(createSlidingWindowManager({ turnIndexStore: sNew, isNewSession: true }).strategyVersion()).toBe(2);

      // 2. Missing window with non-new session (nonempty transcript) -> v1
      expect(createSlidingWindowManager({ turnIndexStore: sNew, isNewSession: false }).strategyVersion()).toBe(1);

      // 3. Existing unversioned window -> v1
      const sUnver = createTurnIndexStore({ workspaceRoot: root, namespace: "main", sessionId: "sess-unver" });
      sUnver.saveWindowState({ keptTurnIds: ["t1"] });
      expect(createSlidingWindowManager({ turnIndexStore: sUnver, isNewSession: true }).strategyVersion()).toBe(1);

      // 4. Existing v1 window -> v1
      const sV1 = createTurnIndexStore({ workspaceRoot: root, namespace: "main", sessionId: "sess-v1" });
      sV1.saveWindowState({ version: 1, strategyVersion: 1, keptTurnIds: ["t1"] });
      expect(createSlidingWindowManager({ turnIndexStore: sV1, isNewSession: true }).strategyVersion()).toBe(1);

      // 5. Existing v2 window -> v2
      const sV2 = createTurnIndexStore({ workspaceRoot: root, namespace: "main", sessionId: "sess-v2" });
      sV2.saveWindowState({ version: 2, strategyVersion: 2, firstRetainedOffset: 0, supplements: [], toolLimits: [] });
      expect(createSlidingWindowManager({ turnIndexStore: sV2, isNewSession: false }).strategyVersion()).toBe(2);

      // 6. Corrupt JSON & structurally malformed v2 objects (including nested cachedTurnContext.xml={toString:null}) -> v1 & never crash prepare()!
      for (const [idx, badPayload] of [
        "{corrupted window json",
        JSON.stringify({ strategyVersion: 2, toolLimits: {} }),
        JSON.stringify({ strategyVersion: 2, supplements: "bad" }),
        JSON.stringify({ strategyVersion: 2, toolLimits: [null] }),
        JSON.stringify({ strategyVersion: 2, keptTurnIds: [], cachedTurnContext: { turnId: "t1", xml: { toString: null } } }),
        JSON.stringify({ strategyVersion: 2, keptTurnIds: [], cachedTurnContext: { turnId: "t1", activeTopics: [123] } }),
      ].entries()) {
        const sBad = createTurnIndexStore({ workspaceRoot: root, namespace: "main", sessionId: `sess-bad-${idx}` });
        fs.mkdirSync(path.dirname(sBad.windowFile), { recursive: true });
        fs.writeFileSync(sBad.windowFile, badPayload, "utf8");
        expect(sBad.inspectWindowState()).toEqual({ exists: true, valid: false, state: null });
        const badMgr = createSlidingWindowManager({ turnIndexStore: sBad, isNewSession: true });
        expect(badMgr.strategyVersion()).toBe(1);
        const prepared = await badMgr.prepare({ model: "test", turnId: "t1", messages: [user("hi")], historyOffset: 0 });
        expect(prepared.meta.strategyVersion).toBe(1);
      }

      // 7. Store lock/read failure & late listTurns() failure -> safely drops to v1 and skips unsafe window writes!
      const throwingStore = { inspectWindowState() { throw new Error("EACCES lock"); } };
      expect(safeInspectWindowState(throwingStore)).toEqual({ exists: true, valid: false, state: null, unavailable: true });
      expect(createSlidingWindowManager({ turnIndexStore: throwingStore, isNewSession: true }).strategyVersion()).toBe(1);

      const saveSpy = jest.fn();
      const lateFailStore = {
        inspectWindowState: () => ({ exists: true, valid: true, state: { version: 2, strategyVersion: 2, firstRetainedOffset: 0, supplements: [], toolLimits: [] } }),
        listTurns: () => { throw new Error("EIO late read"); },
        saveWindowState: saveSpy,
      };
      const latePrepared = await createSlidingWindowManager({ turnIndexStore: lateFailStore }).prepare({
        model: "test",
        messages: [user("hi")],
        historyOffset: 0,
      });
      expect(latePrepared.historyInput.index).toBe("unavailable");
      expect(latePrepared.meta.strategyVersion).toBe(1);
      expect(saveSpy).not.toHaveBeenCalled();

      // Transient backfill failure (indexUnavailable=true) even when snapshotTurns() succeeds:
      // must report unavailable, use v1, and NEVER overwrite the established v2 window file!
      const transientSaveSpy = jest.fn();
      const v2HealthyStore = {
        inspectWindowState: () => ({ exists: true, valid: true, state: { version: 2, strategyVersion: 2, firstRetainedOffset: 0, supplements: [], toolLimits: [] } }),
        snapshotTurns: () => [],
        listTurns: () => [],
        saveWindowState: transientSaveSpy,
      };
      const transientPrepared = await createSlidingWindowManager({ turnIndexStore: v2HealthyStore }).prepare({
        model: "test",
        messages: [user("hi")],
        historyOffset: 0,
        strategyVersion: 1,
        indexUnavailable: true,
      });
      expect(transientPrepared.historyInput.index).toBe("unavailable");
      expect(transientPrepared.meta.strategyVersion).toBe(1);
      expect(transientSaveSpy).not.toHaveBeenCalled();

      // 8. Disabled / missing turnIndexStore -> v1 unless explicit cacheStrategy="stable-prefix"
      expect(createSlidingWindowManager({ turnIndexStore: null, isNewSession: true }).strategyVersion()).toBe(1);
      expect(createSlidingWindowManager({ turnIndexStore: null, policy: { cacheStrategy: "stable-prefix" } }).strategyVersion()).toBe(2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("sequential 480->240 clipping with repeated lines reaches 240 cap and stays byte-identical on historical replay (P2 #7, R2 P3 #7)", async () => {
    const store = makeMemoryStore();
    const manager = createSlidingWindowManager({
      policy: { cacheStrategy: "stable-prefix", maxInputTokens: 220 },
      turnIndexStore: store,
    });
    const repeatedPayload = "abcde\n".repeat(500) + "q".repeat(295);
    const turn1 = [user("check"), ...callPair("fold-1", repeatedPayload)];
    const first = await manager.prepare({
      model: "test",
      turnId: "fold-turn",
      messages: turn1,
      historyOffset: 0,
      force: false,
    });
    const clippedTurn1 = first.messages[2].content;
    expect(store.state.currentToolLimits[2]).toBe(240);
    expect(clippedTurn1.length).toBeLessThan(repeatedPayload.length);

    // Replay turn1 as history on turn2 with room to retain turn1: clipped bytes MUST match turn1 byte-for-byte!
    const replayManager = createSlidingWindowManager({
      policy: { cacheStrategy: "stable-prefix", maxInputTokens: 4000 },
      turnIndexStore: store,
    });
    const turn2 = [...turn1, { role: "assistant", content: "done" }, user("next")];
    const second = await replayManager.prepare({
      model: "test",
      turnId: "fold-turn-2",
      messages: turn2,
      historyOffset: turn1.length + 1,
    });
    expect(second.messages[2].content).toBe(clippedTurn1);
  });

  test("historical and same-turn toolLimits fail closed on missing or mismatched sourceDigests (P2 #8)", async () => {
    const store = makeMemoryStore();
    const manager = createSlidingWindowManager({
      policy: { cacheStrategy: "stable-prefix", contextWindowTokens: 32000 },
      turnIndexStore: store,
    });
    const bigToolOutput = "A".repeat(8000);
    const turn1 = [
      user("first"),
      ...callPair("r1", bigToolOutput),
      ...callPair("sw", "ok"),
    ];
    const clippedTurn1 = await manager.prepare({
      model: "test",
      turnId: "t1",
      messages: turn1,
      historyOffset: 0,
      activeWindow: true,
      requestWindow: true,
    });
    const clippedBytes = clippedTurn1.messages[2].content;
    expect(clippedBytes.length).toBeLessThan(bigToolOutput.length);

    // Exact replay matches byte-for-byte.
    const turn2 = [...turn1, { role: "assistant", content: "done-1" }, user("second")];
    const replayed = await manager.prepare({
      model: "test",
      turnId: "t2",
      messages: turn2,
      historyOffset: turn1.length + 1,
    });
    expect(replayed.messages[2].content).toBe(clippedBytes);

    // Missing sourceDigests on historical toolLimits entry MUST fail closed (not blindly clip!).
    const missingDigestsStore = makeMemoryStore({
      version: 2,
      strategyVersion: 2,
      firstRetainedOffset: 0,
      supplements: [],
      toolLimits: [{ offset: 0, limits: { 2: 240 } }],
    });
    const missingMgr = createSlidingWindowManager({
      policy: { cacheStrategy: "stable-prefix", contextWindowTokens: 32000 },
      turnIndexStore: missingDigestsStore,
    });
    const unclipped = await missingMgr.prepare({
      model: "test",
      turnId: "t2-missing-digests",
      messages: turn2,
      historyOffset: turn1.length + 1,
    });
    expect(unclipped.messages[2].content).toBe(bigToolOutput);

    // Same-turn transcript replacement with different content/callId at same index does NOT reuse stale currentToolLimits!
    const replacedSameTurn = [
      user("first"),
      ...callPair("r1-different", "C".repeat(8000)),
      ...callPair("sw", "ok"),
    ];
    const safeSameTurn = await manager.prepare({
      model: "test",
      turnId: "t1",
      messages: replacedSameTurn,
      historyOffset: 0,
    });
    expect(safeSameTurn.messages[2].content).toBe("C".repeat(8000));
  });

  test("migrateWindowStateToStablePrefix requires affirmative idle state, rejects dangling tool calls, updates atomically, and survives restart (P2 #9)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-migrate-v2-"));
    try {
      const store = createTurnIndexStore({ workspaceRoot: root, namespace: "main", sessionId: "sess-migrate" });
      const turns = [
        { turnId: "t1", historyOffset: 0, historyEnd: 2, userSummary: "first", turnKind: "user" },
        { turnId: "t2", historyOffset: 2, historyEnd: 4, userSummary: "second", turnKind: "user" },
      ];
      for (const t of turns) store.upsertTurn(t);
      store.saveWindowState({ version: 1, strategyVersion: 1, keptTurnIds: ["t1", "t2"] });
      const transcript = [
        user("first"), { role: "assistant", content: "r1" },
        user("second"), { role: "assistant", content: "r2" },
      ];
      const transcriptSnapshot = JSON.stringify(transcript);

      // Default (omitting isIdle) MUST fail closed!
      expect(migrateWindowStateToStablePrefix({ turnIndexStore: store, messages: transcript }).code).toBe("session_not_idle");
      // Missing transcript MUST fail closed!
      expect(migrateWindowStateToStablePrefix({ turnIndexStore: store, isIdle: true }).code).toBe("unreadable_transcript");
      // Dangling assistant.tool_calls without tool result MUST be rejected as unresolved_tool_batch!
      const dangling = [user("ask"), { role: "assistant", content: null, tool_calls: [toolCall("c1", "read_file")] }];
      expect(migrateWindowStateToStablePrefix({ turnIndexStore: store, messages: dangling, isIdle: true }).code).toBe("unresolved_tool_batch");

      // Refuses non-idle, pending interaction, unresolved tools flag, and missing store without mutating state.
      expect(migrateWindowStateToStablePrefix({ turnIndexStore: null, messages: transcript, isIdle: true }).code).toBe("missing_turn_index_store");
      expect(migrateWindowStateToStablePrefix({ turnIndexStore: store, messages: transcript, isIdle: false }).code).toBe("session_not_idle");
      expect(migrateWindowStateToStablePrefix({ turnIndexStore: store, messages: transcript, isIdle: true, hasPendingInteraction: true }).code).toBe("pending_user_interaction");
      expect(migrateWindowStateToStablePrefix({ turnIndexStore: store, messages: transcript, isIdle: true, hasUnresolvedTools: true }).code).toBe("unresolved_tool_batch");
      expect(store.loadWindowState().strategyVersion).toBe(1);

      // Non-transactional store without updateWindowState MUST fail closed!
      const nonAtomicStore = {
        listTurns: () => turns,
        loadWindowState: () => ({ version: 1, strategyVersion: 1 }),
        saveWindowState: jest.fn(),
      };
      expect(migrateWindowStateToStablePrefix({ turnIndexStore: nonAtomicStore, messages: transcript, isIdle: true }).code).toBe("non_atomic_window_store");
      expect(nonAtomicStore.saveWindowState).not.toHaveBeenCalled();

      // Succeeds cleanly when affirmatively idle with complete transcript, invoking updateWindowState exactly once.
      const updateWindowState = jest.fn(store.updateWindowState);
      const trackedStore = { ...store, updateWindowState };
      const res = migrateWindowStateToStablePrefix({ turnIndexStore: trackedStore, messages: transcript, isIdle: true });
      expect(updateWindowState).toHaveBeenCalledTimes(1);
      expect(res).toMatchObject({ ok: true, migrated: true, previousStrategy: 1, strategyVersion: 2, firstRetainedOffset: 0, anchorTurnId: "t1" });
      expect(JSON.stringify(transcript)).toBe(transcriptSnapshot);
      expect(store.listTurns()).toHaveLength(2);

      // Idempotent on second call.
      expect(migrateWindowStateToStablePrefix({ turnIndexStore: store, messages: transcript, isIdle: true })).toMatchObject({
        ok: true, migrated: false, strategyVersion: 2,
      });

      // Survives host restart.
      const reopened = createTurnIndexStore({ workspaceRoot: root, namespace: "main", sessionId: "sess-migrate" });
      expect(createSlidingWindowManager({ turnIndexStore: reopened, isNewSession: false }).strategyVersion()).toBe(2);

      // Refuses malformed window state on disk.
      const badStore = createTurnIndexStore({ workspaceRoot: root, namespace: "main", sessionId: "sess-bad-mig" });
      fs.mkdirSync(path.dirname(badStore.windowFile), { recursive: true });
      fs.writeFileSync(badStore.windowFile, "NOT_JSON", "utf8");
      expect(migrateWindowStateToStablePrefix({ turnIndexStore: badStore, messages: transcript, isIdle: true }).code).toBe("malformed_window_state");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
