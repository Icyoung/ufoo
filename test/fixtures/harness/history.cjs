"use strict";

// Local experiment. No provider, account or existing workspace is involved.
// To compare an older build, pass its package root as the only argument.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");

const cases = [
  { i: 7, query: "请核对 src/billing/vat.ts", anchor: "src/billing/vat.ts", answer: "round after summing" },
  { i: 9, query: "继续修复 parseLedgerDate", anchor: "parseLedgerDate", answer: "keep UTC" },
  { i: 11, query: "继续处理“退款截止日”", anchor: "退款截止日", answer: "延长到次月十五日" },
  { i: 12, query: "Revisit turn_12", anchor: "Billing approval", answer: "requires two signatures" },
  { i: 13, query: "继续落实发票保留规则", anchor: "发票保留规则", answer: "保存七年" },
  { i: 14, query: "Check the earlier ledger_sink", anchor: "ledger_sink", answer: "write once", long: true },
  { i: 2, query: "继续核对 src/orders/vat.ts", anchor: "src/orders/vat.ts", answer: "round per unit", size: 6 },
];
const needle = "outbox watermark";
const evidence = "commit at 63402";

async function measure(root = path.resolve(__dirname, "../../..")) {
  const load = mod => require(path.join(root, "src", "agents", mod));
  const { createTurnIndexStore } = load("runtime/context/turnIndexStore");
  const { createSlidingWindowManager } = load("runtime/context/slidingWindowManager");
  const { createTopicSelector } = load("runtime/context/topicSelector");
  const { createSessionJournal } = load("runtime/context/sessionJournal");
  const { createRuntimeStore } = load("runtime/context/runtimeStore");
  const { createTurnRecallCapability } = load("capabilities/turnRecall");
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-history-harness-"));
  const summary = { policies: {}, details: [] };
  try {
    for (const cacheStrategy of ["stable-prefix", "sliding-window"]) {
      const stats = { selected: 0, visible: 0, repeated: 0, cases: cases.length };
      summary.policies[cacheStrategy] = stats;
      for (const [index, probe] of cases.entries()) {
        const sessionId = cacheStrategy + "-case-" + index;
        const store = createTurnIndexStore({ workspaceRoot, sessionId, namespace: "ucode" });
        const messages = [];
        for (let i = 0; i < (probe.size || 18); i++) {
          const rule = cases.find(entry => entry.i === i);
          const text = rule ? (rule.long ? "Migration notes. ".repeat(32) : "") + rule.anchor + " — " + rule.answer
            : "Inspect ledger module " + i + " for consistency";
          store.upsertTurn({
            turnId: "turn_" + i, turnIndex: i, historyOffset: 2 * i, historyEnd: 2 * i + 2,
            topic: i % 2 ? "payments" : "orders",
            rawUserText: text, userSummary: text.slice(0, 150), assistantSummary: "Recorded " + i,
            modifiedFiles: rule?.anchor.endsWith(".ts") ? [rule.anchor] : [],
          });
          messages.push({ role: "user", content: text }, { role: "assistant", content: "Recorded " + i + (cacheStrategy === "stable-prefix" ? " full output.".repeat(610) : "") });
        }
        const manager = createSlidingWindowManager({ turnIndexStore: store, topicSelector: createTopicSelector(),
          policy: { rawTurnCount: 2, hardMaxTurns: 2, maxTurnContextRatio: 0.01, contextWindowTokens: 12000,
            cacheStrategy } });
        const original = JSON.stringify(messages);
        const request = { messages: [...messages, { role: "user", content: probe.query }], historyOffset: messages.length,
          model: "gpt-6.3-astra", turnId: "request-" + index };
        const result = await manager.prepare(request);
        const repeated = await manager.prepare(request);
        const id = "turn_" + probe.i;
        assert.equal(result.turnLocation(id), "outside");
        assert.equal(JSON.stringify(messages), original);
        const selected = result.historyInput.includedTurnIds.includes(id);
        const visible = selected && JSON.stringify(result.messages.at(-1)).includes(probe.answer);
        const cached = repeated.historyInput.cached && JSON.stringify(repeated.messages) === JSON.stringify(result.messages);
        stats.selected += Number(selected);
        stats.visible += Number(visible);
        stats.repeated += Number(cached);
        if (!visible || !cached) (stats.missed ||= []).push(probe.anchor);
      }
    }

    for (const namespace of ["ucode", "main"]) {
      const sessionId = "detail-" + namespace;
      const ctx = { workspaceRoot, namespace, sessionId };
      const store = createTurnIndexStore(ctx);
      const turnId = "turn_3";
      const messages = [
        { role: "user", content: "Read the report" },
        { role: "assistant", content: "Line item. ".repeat(2800) + needle + " — " + evidence + "\nEnd." },
      ];
      store.upsertTurn({ turnId, turnIndex: 3, historyOffset: 0, historyEnd: 2, topic: "billing",
        rawUserText: messages[0].content, userSummary: messages[0].content });
      if (namespace === "ucode") {
        assert.equal(createSessionJournal({ namespace }).appendTurnMessages(workspaceRoot, sessionId, turnId, messages).ok, true);
      } else {
        createRuntimeStore(ctx).append({ type: "task.completed", taskRunId: turnId, result: { messages, historyOffset: 0 } });
      }
      const { handler } = createTurnRecallCapability({ projectRoot: workspaceRoot, contextNamespace: namespace, sessionId }).tools[0];
      const result = await handler({ mode: "detail", turn_id: turnId, query: needle });
      const byQuery = await handler({ mode: "detail", query: needle });
      const explicit = await handler({ mode: "detail", turn_id: turnId, page: 1, query: needle });
      assert.equal(explicit.page, 1);
      assert(!explicit.content.includes(evidence));
      assert.equal((await handler({ mode: "search", query: needle })).count, 0);
      summary.details.push({ namespace, pages: result.totalPages, firstPageReturned: result.page,
        withId: !!result.content?.includes(evidence), byLiteral: !!byQuery.content?.includes(evidence) });
    }
    return summary;
  } finally {
    fs.rmSync(workspaceRoot, { force: true, recursive: true });
  }
}

if (require.main === module) {
  measure(path.resolve(process.argv[2] || ".")).then(result => console.log(JSON.stringify(result, null, 2)));
}
module.exports = { measure };
