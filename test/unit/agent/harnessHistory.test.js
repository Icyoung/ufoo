"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createTopicSelector } = require("../../../src/agents/runtime/context/topicSelector");
const { createTurnIndexStore } = require("../../../src/agents/runtime/context/turnIndexStore");
const { createSessionJournal } = require("../../../src/agents/runtime/context/sessionJournal");
const { createTurnRecallCapability } = require("../../../src/agents/capabilities/turnRecall");
const { measure } = require("../../fixtures/harness/history.cjs");

test("both window strategies deliver the actual referenced rule, and both hosts seek to long detail", async () => {
  const stats = await measure();
  for (const result of Object.values(stats.policies)) {
    expect(result).toEqual({ cases: 7, selected: 7, visible: 7, repeated: 7 });
  }
  for (const result of stats.details) {
    expect(result).toMatchObject({ pages: 8, firstPageReturned: 8, withId: true, byLiteral: true });
  }
}, 30000);

test("a tight selector budget preserves exact IDs, meaningful continuation and bounded model references", async () => {
  const allTurns = Array.from({ length: 12 }, (_, i) => ({
    turnIndex: i, turnId: "f-" + i, topic: "settings", userSummary: i === 6 ? "Confirm net_due" : "Settings",
  }));
  const runAuxModel = jest.fn(async () => ({ matchedTopics: ["settings"], referencedTurnIds: ["f-8", "other"] }));
  const selector = createTopicSelector({ maxSelectedTurns: 1, enableModelSelector: true, runAuxModel });
  const select = (currentQuery, options) => selector.select({ allTurns, currentQuery, ...options });
  expect((await select("Continue with net_due")).selectedTurns[0].turnId).toBe("f-6");
  expect((await select("Review f-1.")).selectedTurns[0].turnId).toBe("f-1");
  expect((await select("继续")).mode).toBe("bypass");
  expect((await select("f-1", { requestKind: "worker-report" })).mode).toBe("bypass");
  expect((await select("f-1", { resume: true })).mode).toBe("bypass");
  await select("unrelated words", { allTurns: allTurns.slice(0, 6) });
  expect(runAuxModel).not.toHaveBeenCalled();
  expect((await select("unrelated words")).selectedTurns[0].turnId).toBe("f-8");
  expect(runAuxModel).toHaveBeenCalledTimes(1);
});

test("an unresponsive optional selector cannot hang the foreground turn", async () => {
  jest.useFakeTimers();
  try {
    const runAuxModel = jest.fn(() => new Promise(() => {}));
    const selector = createTopicSelector({ enableModelSelector: true, modelTimeoutMs: 200, runAuxModel });
    const allTurns = Array.from({ length: 8 }, (_, i) => ({ turnIndex: i, turnId: "turn-" + i, topic: "ledger" }));
    const selection = selector.select({ allTurns, currentQuery: "unrelated" });
    await jest.advanceTimersByTimeAsync(210);
    expect(runAuxModel.mock.calls[0][0].signal.aborted).toBe(true);
    expect((await selection).mode).toBe("tier1_local");
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

test("tight windows keep a matching result, distinguish similar paths and respect explicit turn IDs", async () => {
  const { buildTurnContextXml } = require("../../../src/agents/runtime/context/slidingWindowManager");
  const { queryFocusTerms } = require("../../../src/agents/runtime/context/topicSelector");
  const allTurns = [
    { turnId: "turn_2", turnIndex: 2, topic: "rules", userSummary: "notes ".repeat(50),
      assistantSummary: "Details. ".repeat(42) + "src/tax/rate.ts must round at checkout." },
    { turnId: "turn_20", turnIndex: 20, topic: "rules", userSummary: "src/tax/rate.tsx", keywords: ["rate.ts", "otherName"] },
  ];
  const selector = createTopicSelector({ maxSelectedTurns: 1 });
  const currentQuery = "继续核对 src/tax/rate.ts";
  const result = await selector.select({ allTurns, currentQuery });
  expect(result.priorityTurnIds).toEqual(["turn_2"]);
  expect(buildTurnContextXml({ selectedTurns: result.selectedTurns, offWindowTurns: allTurns,
    focusTerms: queryFocusTerms(currentQuery), maxCharsPerTurn: 220 })).toContain("must round at checkout");
  expect((await selector.select({ allTurns, currentQuery: "turn_20 mentioned src/tax/rate.ts" })).priorityTurnIds).toEqual(["turn_20"]);
});

describe("literal recall", () => {
  let root;
  const sessionId = "shared-id";
  const namespace = "ucode";
  const journal = createSessionJournal({ namespace });
  const read = (args = {}, ns = namespace, sid = sessionId) => createTurnRecallCapability({
    projectRoot: root, sessionId: sid, contextNamespace: ns,
  }).tools[0].handler({ mode: "detail", ...args });
  function write(id, content, topic = "ledger") {
    const store = createTurnIndexStore({ workspaceRoot: root, sessionId, namespace });
    store.upsertTurn({ turnId: id, turnIndex: store.listTurns().length, topic, rawUserText: "read notes",
      modifiedFiles: ["src/onlyMetadata.ts"] });
    journal.appendTurnMessages(root, sessionId, id, [
      { role: "user", content: "read notes" },
      { role: "tool", tool_call_id: "tool-" + id, content },
    ]);
  }
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-literal-")); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("keeps fixed page boundaries even with an escaped multi-page phrase", async () => {
    const phrase = '甲方.["VAT"]\n+ 8%';
    write("t1", "header\n".repeat(350) + phrase + "\nfinal\n".repeat(61));
    const initial = await read({ turn_id: "t1", page_chars: 400 });
    const pages = [initial.content];
    for (let page = 2; page <= initial.totalPages; page++) {
      pages.push((await read({ turn_id: "t1", query: phrase, page_chars: 400, page })).content);
    }
    const full = pages.join("");
    expect(JSON.parse(full).messages[1].content).toContain(phrase);
    const start = full.indexOf(JSON.stringify(phrase).slice(1, -1));
    const pageChars = start + 3;
    const result = await read({ turn_id: "t1", query: phrase.toLowerCase(), page_chars: pageChars });
    expect(result).toMatchObject({ page: 1, matchPage: 1, matched: true, source: "journal" });
    expect(result.content).toEqual(full.slice(0, pageChars));
    expect(result.matchExcerpt).toContain(JSON.stringify(phrase).slice(1, -1));
    const explicit = await read({ turnId: "t1", query: phrase, page: 1, pageChars: 400 });
    expect(explicit).toMatchObject({ matchPage: Math.floor(start / 400) + 1, page: 1, content: initial.content });
    expect(explicit).not.toHaveProperty("matchExcerpt");
  });

  it("searches sanitized message bodies only, scoped to namespace, session and topic", async () => {
    write("t1", "north * settlement. api_key=syntheticValue987654");
    write("t2", "NORTH * settlement. Other client", "regional");
    for (const query of ["onlyMetadata", "syntheticValue987654", "tool-t1"]) {
      expect(await read({ query })).toMatchObject({ ok: true, mode: "search", count: 0, reason: "no_match" });
    }
    const query = "north * settlement";
    const multiple = await read({ query, limit: 1 });
    expect(multiple).toMatchObject({ reason: "multiple_matches", mode: "search", count: 1 });
    expect(multiple).not.toHaveProperty("content");
    const resolved = await read({ query, topic: "Ledger" });
    expect(resolved).toMatchObject({ mode: "detail", turnId: "t1", matched: true, source: "journal" });
    expect(resolved.content).toContain("[REDACTED]");
    expect(resolved.content).not.toContain("syntheticValue");
    expect(await read({ query }, "main")).toMatchObject({ mode: "search", count: 0 });
    expect(await read({ turn_id: "t1" }, "main")).toMatchObject({ ok: false, code: "turn_not_found" });
    expect(await read({ query }, namespace, "other")).toMatchObject({ mode: "search", count: 0 });
    expect(await read({ turn_id: "t1", query: "never found" })).toMatchObject({ page: 1, matched: false });
  });

  it("seeks past role names and hidden provider state to the actual message body", async () => {
    const { createRuntimeStore } = require("../../../src/agents/runtime/context/runtimeStore");
    const ctx = { workspaceRoot: root, sessionId, namespace: "main" };
    const turnId = "historic";
    createTurnIndexStore(ctx).upsertTurn({ turnId, rawUserText: "read notes" });
    createRuntimeStore(ctx).append({ type: "task.completed", taskRunId: turnId, result: { historyOffset: 0,
      messages: [
        { role: "assistant", content: "body ".repeat(1000), responsesContinuation: { item: "hidden-continuation" } },
        { role: "assistant", reasoning_content: "hidden-detail", content: [
          { type: "thinking", thinking: "hidden-thought" },
          { type: "text", text: "public" },
        ] },
        { role: "tool", content: '{"result":{"api_key":"hidden-nested-key"}}' },
        { role: "user", content: "assistant" },
      ] } });
    const result = await read({ query: "assistant", page_chars: 400 }, "main");
    expect(result.page).toBeGreaterThan(10);
    expect(result.matchExcerpt || result.content).toContain('"content": "assistant"');
    const all = await read({ turn_id: turnId, page_chars: 24000 }, "main");
    expect(all.content).not.toContain("hidden-");
    expect(all.content).toContain("[REDACTED]");
    expect(await read({ query: "hidden-" }, "main")).toMatchObject({ mode: "search", reason: "no_match" });
  });

  it("reads the journal once across candidates, respects scan limits, and never promotes an index fallback", async () => {
    write("t1", "alpha");
    write("t2", "beta");
    const store = createTurnIndexStore({ workspaceRoot: root, sessionId, namespace });
    store.upsertTurn({ turnId: "t3", turnIndex: 2, rawUserText: "index only match" });
    const file = journal.getJournalPath(root, sessionId);
    const readFile = jest.spyOn(fs, "readFileSync");
    try {
      expect(await read({ query: "index only match" })).toMatchObject({ reason: "no_match" });
      expect(readFile.mock.calls.filter(([filePath]) => filePath === file)).toHaveLength(1);
      expect(readFile.mock.calls.filter(([filePath]) => filePath === store.turnsFile)).toHaveLength(1);
    } finally {
      readFile.mockRestore();
    }
    const size = fs.statSync(file).size;
    fs.truncateSync(file, 8 * 1024 * 1024 + 1);
    expect(await read({ query: "alpha" })).toMatchObject({ mode: "search", reason: "scan_limit" });
    fs.truncateSync(file, size);
    expect(await read({ query: "alpha", turn_id: "t1" })).toMatchObject({ mode: "detail", matched: true });
    expect(await read({ query: "over".repeat(90) })).toMatchObject({ ok: false, code: "invalid_arguments" });
  });
});

describe("session snapshots and cursors", () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-snapshot-")); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test("reuses one immutable snapshot and notices other writers, enrichments and deletion", () => {
    const options = { workspaceRoot: root, sessionId: "long", namespace: "main" };
    const a = createTurnIndexStore(options);
    const b = createTurnIndexStore(options);
    a.upsertTurn({ turnId: "first", topic: "ui", modifiedFiles: ["app.js"] });
    const snapshot = a.snapshotTurns();
    expect(a.snapshotTurns()).toBe(snapshot);
    expect(() => snapshot[0].modifiedFiles.push("other")).toThrow();
    expect(() => { snapshot[0].topic = "other"; }).toThrow();
    // A separate process uses the same on-disk contract as this second instance.
    b.upsertTurn({ turnId: "second", topic: "db" });
    expect(a.snapshotTurns()).toHaveLength(2);
    b.upsertTurn({ turnId: "second", topic: "ai", enrichmentVersion: 2 }, { phase: "B" });
    expect(a.snapshotTurns()[1].topic).toBe("ai");
    expect(snapshot).toHaveLength(1);
    const mutable = a.listTurns();
    mutable[0].modifiedFiles.push("internal");
    expect(a.snapshotTurns()[0].modifiedFiles).toEqual(["app.js"]);
    const old = a.snapshotTurns();
    fs.writeFileSync(b.turnsFile + ".replacement", fs.readFileSync(b.turnsFile, "utf8").replace("app.js", "new.js"));
    fs.renameSync(b.turnsFile + ".replacement", b.turnsFile);
    expect(a.snapshotTurns()).not.toBe(old);
    expect(a.snapshotTurns()[0].modifiedFiles).toEqual(["new.js"]);
    b.remove();
    expect(a.snapshotTurns()).toEqual([]);
    b.upsertTurn({ turnId: "replacement", topic: "db" });
    expect(a.snapshotTurns().map(t => t.turnId)).toEqual(["replacement"]);
  });

  test("tail reads follow exclusive sequence cursors and return isolated copies", () => {
    const { createRuntimeStore } = require("../../../src/agents/runtime/context/runtimeStore");
    const ctx = { workspaceRoot: root, sessionId: "cursor", namespace: "main" };
    const store = createRuntimeStore(ctx);
    store.transaction(() => ["first", "second", "third"].map(type => ({ type })));
    const tail = store.events({ after: 2 });
    expect(tail.map(t => t.type)).toEqual(["third"]);
    tail[0].type = "uncommitted";
    expect(store.events({ after: 2 })[0].type).toBe("third");
    expect(store.events({ after: 1.5 }).map(t => t.type)).toEqual(["second", "third"]);
    expect(store.events({ after: -1 })).toHaveLength(3);
    expect(store.events({ after: 4 })).toEqual([]);
    createRuntimeStore(ctx).append({ type: "fourth" });
    expect(store.events({ after: 3 })[0].type).toBe("fourth");
  });

  test("a repeated tool round reuses the same window across a host restart", async () => {
    const { createSlidingWindowManager } = require("../../../src/agents/runtime/context/slidingWindowManager");
    const ctx = { workspaceRoot: root, sessionId: "reuse", namespace: "main" };
    const save = jest.fn();
    const start = () => {
      const store = createTurnIndexStore(ctx);
      return createSlidingWindowManager({
        turnIndexStore: { ...store, saveWindowState: state => { save(state); return store.saveWindowState(state); } },
        policy: { cacheStrategy: "stable-prefix" },
      });
    };
    const first = start();
    const prompt = { role: "user", content: "Check earlier evidence" };
    const request = { model: "test-model", messages: [prompt], turnId: "request", historyOffset: 0, turnSupplement: "Initial evidence" };
    const initial = await first.prepare(request);
    const more = { ...request, messages: [prompt, { role: "assistant", content: "",
      tool_calls: [{ id: "inspect", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "inspect", content: "read result" }] };
    const next = await first.prepare(more);
    const afterRestart = await start().prepare(more);
    expect(save).toHaveBeenCalledTimes(1);
    expect(next.messages[0]).toEqual(initial.messages[0]);
    expect(afterRestart.historyInput.cached).toBe(true);
    expect(afterRestart.messages).toEqual(next.messages);
    await first.prepare({ ...request, turnId: "other" });
    expect(save).toHaveBeenCalledTimes(2);
  });

  test("a single shared character does not turn a multi-character search into a hit", () => {
    const store = createTurnIndexStore({ workspaceRoot: root, sessionId: "zh" });
    store.upsertTurn({ turnId: "t1", rawUserText: "发票复核" });
    expect(store.search("车票")).toHaveLength(0);
    expect(store.search("票")).toHaveLength(1);
    expect(store.search("发票")).toHaveLength(1);
  });
});
