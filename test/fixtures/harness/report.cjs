"use strict";

// Print only case names, counts and byte totals. Never include project data,
// generated identifiers, paths or model messages in the comparison.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { fingerprint } = require("../mission-coordination/benchmark/summarize.cjs");

const sum = values => values.reduce((a, b) => a + b, 0);

function summarize(directory) {
  const read = name => fs.readFileSync(path.join(directory, name), "utf8").trim();
  const settings = JSON.parse(read("mode.json"));
  assert.equal(settings.mode, "replay", "only compare local replays");
  const rows = read("results.jsonl").split("\n").map(line => JSON.parse(line));
  assert.equal(rows.length, 7, "expected the complete replay suite");
  const cases = {};
  for (const row of rows) {
    assert.equal(row.status, "pass", row.id);
    assert.equal(row.interventions, 0, row.id);
    assert(row.projection, "run the benchmark with projection measurements enabled");
    assert.equal(row.projection.main.length + row.projection.worker.length, row.calls);
    assert.equal(row.missions.length, 1);
    assert.equal(row.missions[0].status, "completed");
    assert(!Object.hasOwn(cases, row.id), "duplicate case " + row.id);
    cases[row.id] = row.calls;
  }
  const role = name => {
    const sizes = rows.flatMap(r => r.projection[name]);
    const fixed = sum(sizes.map(p => p.system + p.tools));
    const messages = sum(sizes.map(p => p.messages));
    return { calls: sizes.length, averageSystemAndToolsBytes: Math.round(fixed / sizes.length), messageBytes: messages, bytes: fixed + messages };
  };
  const main = role("main"), worker = role("worker");
  const tasks = rows.flatMap(row => row.tasks);
  const count = status => tasks.filter(task => task.status === status).length;
  return { settings, source: fingerprint(path.join(directory, "v2")), cases, accepted: count("accepted"), rejected: count("rejected"),
    main, worker, calls: main.calls + worker.calls, bytes: main.bytes + worker.bytes };
}

if (require.main === module) {
  const dirs = process.argv.slice(2);
  if (dirs.length < 1 || dirs.length > 2) throw Error("Pass one or two complete --replay output directories.");
  const [first, second] = dirs.map(summarize);
  if (!second) console.log(JSON.stringify(first, null, 2));
  else {
    assert.deepEqual(first.settings, second.settings);
    assert.deepEqual(Object.keys(first.cases).sort(), Object.keys(second.cases).sort());
    const change = n => Number((100 * n - 100).toFixed(1));
    console.log(JSON.stringify({ first, second, changePercent: {
      calls: change(second.calls / first.calls), bytes: change(second.bytes / first.bytes),
      workerSystemAndTools: change(second.worker.averageSystemAndToolsBytes / first.worker.averageSystemAndToolsBytes),
    } }, null, 2));
  }
}

module.exports = { summarize };
