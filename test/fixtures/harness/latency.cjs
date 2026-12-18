"use strict";

// Synthetic, isolated smoke benchmark. Compare the same Node version and
// machine. Wall clock figures are informational, never CI pass criteria.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const assert = require("node:assert/strict");

async function measure(root, turns = 1000, samples = 11) {
  const load = name => require(path.join(root, "src/agents/runtime/context", name));
  const { createSlidingWindowManager } = load("slidingWindowManager");
  const { createTurnIndexStore } = load("turnIndexStore");
  const { createTopicSelector } = load("topicSelector");
  const { createRuntimeStore } = load("runtimeStore");
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-latency-"));
  const ctx = { workspaceRoot, namespace: "main", sessionId: "test" };
  function median(values) {
    const sorted = values.slice().sort((a, b) => a - b);
    return Number(sorted[Math.floor(sorted.length / 2)].toFixed(2));
  }
  try {
    const index = createTurnIndexStore(ctx);
    const store = createRuntimeStore(ctx);
    const messages = [];
    const lines = [];
    for (let n = 0; n < turns; n++) {
      const topic = "module-" + n % 48;
      const file = "src/" + topic + "/form" + n + ".js";
      const content = "检查账单导出规则，保留汇总结果。Review the cumulative totals in " + file;
      const reply = "Kept the tax rounding rule. " + n;
      lines.push(JSON.stringify({ turnId: "turn-" + n, turnIndex: n, historyOffset: n * 2, historyEnd: n * 2 + 2,
        userSummary: content, rawUserText: content + "\n验收条件如下。".repeat(10), assistantSummary: reply,
        modifiedFiles: [file], topic, turnKind: "user", outcome: "completed" }));
      messages.push({ role: "user", content }, { role: "assistant", content: reply });
    }
    fs.mkdirSync(index.dir, { recursive: true });
    fs.writeFileSync(index.turnsFile, lines.join("\n") + "\n");
    const manager = createSlidingWindowManager({ turnIndexStore: index, topicSelector: createTopicSelector(),
      policy: { rawTurnCount: 5, hardMaxTurns: 5, contextWindowTokens: 32000 } });
    const firstMs = [], repeatedMs = [], eventTailMs = [];
    let reads = 0;
    const originalRead = fs.readFileSync;
    fs.readFileSync = function (p, ...args) {
      if (p === index.turnsFile) reads++;
      return originalRead.call(this, p, ...args);
    };
    try {
      for (let n = -2; n < samples; n++) {
        if (!n) reads = 0;
        const i = (turns / 2 + n) | 0;
        const request = { turnId: "new-" + n, model: "gpt-6.3-astra", historyOffset: messages.length,
          messages: [...messages, { role: "user", content: "继续核对 src/module-" + i % 48 + "/form" + i + ".js" }] };
        const start = performance.now();
        const first = await manager.prepare(request);
        const mid = performance.now();
        const repeated = await manager.prepare(request);
        const end = performance.now();
        assert.equal(first.historyInput.offWindowCount, turns - 5);
        assert.equal(repeated.historyInput.cached, true);
        assert.deepEqual(repeated.messages, first.messages);
        if (n >= 0) {
          firstMs.push(mid - start);
          repeatedMs.push(end - mid);
        }
      }
    } finally {
      fs.readFileSync = originalRead;
    }

    fs.mkdirSync(store.directory, { recursive: true });
    const events = turns * 40;
    fs.writeFileSync(store.journal, Array.from({ length: events }, (_, i) =>
      JSON.stringify({ sequence: i + 1, type: "model.completed" })).join("\n") + "\n");
    const after = events - 1;
    assert.equal(store.events({ after })[0].sequence, events);
    for (let n = 0; n < samples; n++) {
      const start = performance.now();
      for (let i = 0; i < 100; i++) assert.equal(store.events({ after }).length, 1);
      eventTailMs.push(performance.now() - start);
    }
    return { turns, events, samples, indexReads: reads, firstMs: median(firstMs), repeatedMs: median(repeatedMs),
      eventTail100Ms: median(eventTailMs) };
  } finally {
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  }
}

if (require.main === module) {
  measure(path.resolve(process.argv[2] || ".")).then(result => console.log(JSON.stringify(result)));
}
module.exports = { measure };
