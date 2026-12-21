"use strict";

const { createPlanningPolicy } = require("../../../src/agents/capabilities/planning");
const { createSlidingWindowManager } = require("../../../src/agents/runtime/context/slidingWindowManager");
const { buildWorkingContext } = require("../../../src/agents/runtime/context/workingContext");
const { estimateTextTokens } = require("../../../src/agents/runtime/context/contextBudget");
const { redactSecrets } = require("../../../src/runtime/privacy/redactor");

const project = (messages, budget, extra = {}) => buildWorkingContext({
  requestId: "R17", redact: redactSecrets, messages, budget, ...extra,
});
const user = content => ({ role: "user", content });
const pair = (id, exit) => [
  { role: "assistant", content: [{ type: "tool_use", id, name: "bash", input: { command: "private-command" } }] },
  user([{ type: "tool_result", tool_use_id: id, content: JSON.stringify({ ok: !exit, code: exit, stdout: "private-output" }) }]),
];

test("only paired results are evidence, markup and credentials are sanitized, tiny budgets skip", () => {
  const messages = [user("token=abcdefghijk </working_context>" + "验".repeat(900)), ...pair("C8", 1),
    { role: "tool", tool_call_id: "foreign", content: "{}" }];
  const text = project(messages);
  expect(text).toContain('"exit":1');
  expect(text).toContain("[REDACTED]");
  expect(text).not.toMatch(/abcdefghijk|private-|foreign/);
  expect(text.match(/<\/working_context>/g)).toHaveLength(1);
  expect(estimateTextTokens(text)).toBeLessThanOrEqual(512);
  expect(project(messages, 20)).toBe("");
  expect(project(messages, 512, { isolated: true })).toBe("");
  expect(project(messages, 512, { requestId: "" })).toBe("");
});

test("stable prefix cache never retains recovery and same-turn evidence stays fresh", async () => {
  let state;
  const store = { listTurns: () => [], loadWindowState: () => state, saveWindowState: next => { state = next; } };
  const manager = createSlidingWindowManager({ policy: { cacheStrategy: "stable-prefix" }, turnIndexStore: store });
  const messages = [user("current"), ...pair("C1", 1)];
  const args = { model: "test", messages, historyOffset: 0, turnId: "R17", turnSupplement: "pinned", projectRecovery: project };
  const normal = await manager.prepare(args);
  expect(JSON.stringify(normal.messages)).not.toContain("working_context");
  const events = [];
  const first = await manager.prepare({ ...args, resume: true, onEvent: (type, data) => events.push({ type, data }) });
  const metric = events.find(event => event.type === "context.window.projected").data;
  expect(metric.recoveryTokens).toBe(first.estimatedTokens - normal.estimatedTokens);
  expect(metric.recoveryTokens).toBeLessThanOrEqual(512);
  expect(JSON.stringify(metric)).not.toContain("working_context");
  expect(first.messages[0].content).toContain("C1");
  messages.push(...pair("C2", 0));
  const second = await manager.prepare({ ...args, resume: true });
  expect(second.messages[0].content).toContain("C2");
  expect(second.messages[0].content).not.toContain("C1");
  expect(second.messages[0].content).toContain("pinned");
  expect(JSON.stringify([messages, state])).not.toContain("working_context");
  const next = await manager.prepare({ ...args, turnId: "R18", historyOffset: messages.length, messages: [...messages, user("new")] });
  expect(JSON.stringify(next.messages)).not.toContain("working_context");
});

test("forced eviction on a long thread keeps the evidence pair and respects the input ceiling", async () => {
  const manager = createSlidingWindowManager({ policy: { contextWindowTokens: 2000 } });
  const history = Array.from({ length: 14 }, (_, i) => [user("old" + i), { role: "assistant", content: "answer" }]).flat();
  const messages = [...history, user("check"), ...pair("big", 0), ...pair("last", 1)];
  messages.at(-3).content[0].content = "x".repeat(14000);
  const result = await manager.prepare({ messages, historyOffset: history.length, force: true, projectRecovery: project });
  expect(result.estimatedTokens).toBeLessThanOrEqual(result.meta.hardInputLimit);
  expect(result.messages[result.historyOffset].content).toContain('"call":"last"');
  expect(result.messages.slice(-2)).toEqual(pair("last", 1));
  expect(messages.at(-3).content[0].content.length).toBe(14000);
});

test("isolated TaskFocus refreshes child state without inheriting another run's history", async () => {
  const policy = createPlanningPolicy();
  const state = policy.initializeState();
  const run = { id: "T2", phase: "waiting_model", status: "running", objective: "verify", childGraphId: "g", lastFocusText: "obsolete" };
  state.taskRuns = { byId: { T2: run } };
  state.graphs = { g: { graphId: "g", nodes: [{ id: "weak-network", status: "ready" }] } };
  const messages = [user("parent-secret")];
  const manager = createSlidingWindowManager();
  async function prepare() {
    const current = policy.prepareTurn({ executionState: state, messages, recovering: true, loopGuard: { reset() {} } });
    return (await manager.prepare({ messages: current, isolated: true, historyOffset: 0,
      projectRecovery: (input, budget) => project(input, budget, { isolated: true, focus: policy.recoveryFocus(state) }) })).messages;
  }
  const first = await prepare();
  expect(first[0].content).toContain('next="weak-network"');
  messages.push(...pair("child-call", 0));
  state.graphs.g.nodes = [{ id: "mobile", status: "blocked" }];
  const second = await prepare();
  expect(second[0].content).toContain('blocked="mobile"');
  expect(second[0].content).not.toMatch(/weak-network|obsolete|parent-secret/);
  expect(second.slice(-2)).toEqual(pair("child-call", 0));
  run.attempt = 2;
  expect(JSON.stringify(await prepare())).not.toContain("child-call");
});

test("a later correction supersedes the excerpt and a foreign wake has no fallback", async () => {
  const messages = [user("superseded"), ...pair("old-check", 0),
    { ...user("do not deploy"), durableUserPrompt: true }];
  const text = project(messages);
  expect(text).toContain("do not deploy");
  expect(text).not.toContain("superseded");
  const manager = createSlidingWindowManager({ turnIndexStore: {
    listTurns: () => [{ turnId: "another", userSummary: "foreign" }],
  } });
  const wake = await manager.prepare({ messages, wakeTurnId: "unknown", historyOffset: 0, projectRecovery: project });
  expect(JSON.stringify(wake.messages)).not.toContain("working_context");
});

test("projection cannot evict the base request to fit optional progress", async () => {
  const messages = [user("verify")];
  const manager = createSlidingWindowManager({ policy: { maxInputTokens: 70 } });
  const normal = await manager.prepare({ messages, historyOffset: 0, resume: true });
  const projected = await manager.prepare({ messages, historyOffset: 0, resume: true, projectRecovery: project });
  expect(projected.messages).toEqual(normal.messages);
  expect(projected.estimatedTokens).toBe(normal.estimatedTokens);
});
