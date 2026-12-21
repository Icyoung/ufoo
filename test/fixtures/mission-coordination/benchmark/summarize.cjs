"use strict";

// Produce a public, allow-listed record without messages, checkouts,
// tool arguments, session identifiers or the subscription profile.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const assert = require("node:assert/strict");
const { cases } = require("./cases.cjs");
const { judge } = require("./judge.cjs");
const { sandbox } = require("./sandbox.cjs");
const arms = ["single", "v1", "v2"];

function fingerprint(dir) {
  const hash = createHash("sha256");
  function visit(name) {
    const file = path.join(dir, name);
    if (fs.lstatSync(file).isDirectory()) {
      for (const sub of fs.readdirSync(file).sort()) visit(path.join(name, sub));
    } else {
      hash.update(name).update("\0").update(createHash("sha256").update(fs.readFileSync(file)).digest());
    }
  }
  for (const name of ["src", "templates", "package.json"]) visit(name);
  return hash.digest("hex");
}

function readLines(file) {
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

async function summarize(dir) {
  const rows = readLines(path.join(dir, "results.jsonl"));
  const results = [];
  const hashes = Object.fromEntries(["v1", "v2"].map(arm => [arm, fingerprint(path.join(dir, arm))]));
  for (const row of rows) {
    const { arm, id, status, calls, interventions, elapsedMs, usage, activity, folder } = row;
    const test = cases.find(t => t.id === id);
    assert(test && arms.includes(arm));
    assert(!results.some(r => r.id === id && r.arm === arm));
    assert(folder.startsWith(id + "-" + arm + "-") && /^[a-zA-Z0-9-]+$/.test(folder));
    assert(["pass", "budget", "timeout", "fail", "provider", "quota", "harness", "scope"].includes(status));
    const log = readLines(path.join(dir, folder + ".jsonl"));
    const responses = log.filter(entry => entry.index);
    assert(responses.every(entry => entry.served === "gpt-6.3-astra"), "Only summarize live Astra trials");
    assert(calls <= 36 && usage.covered <= calls);
    assert.equal(responses.filter(entry => entry.usage?.input != null && entry.usage?.output != null).length, usage.covered);
    const tools = responses.flatMap(entry => entry.calls);
    const offline = activity.find(r => r.kind === "offline");
    const replacement = offline && activity.find(r => r.kind === "dispatch" && r.at >= offline.at &&
      r.id !== offline.id && r.taskId === offline.taskId);
    // A post-stop inspection does not change the recorded outcome. It runs
    // the pre-defined code checks without inventing a completion report.
    let postCheck;
    if (["timeout", "budget", "fail", "provider"].includes(status)) {
      const fixture = sandbox(path.join(dir, folder), path.join(dir, arm === "single" ? "v2" : arm));
      const initial = fixture.sync("git", ["rev-list", "--max-parents=0", "HEAD"]).trim();
      const failures = await judge(fixture, test, initial, { codeOnly: true, changed: activity.some(r => r.kind === "change") });
      postCheck = failures.length ? failures : "pass";
    }
    results.push({ id, arm, status, interventions, elapsedMs, calls, covered: usage.covered,
      input: usage.input ?? null, cached: usage.cached ?? null, output: usage.output ?? null,
      workers: activity.filter(r => r.kind === "launch").length,
      dispatches: activity.filter(r => r.kind === "dispatch").length,
      done: activity.filter(r => r.kind === "report" && r.phase === "done").length,
      reportCommands: tools.filter(t => ["bash", "exec_command"].includes(t.name) && /\bufoo report\b/.test(t.args)).length,
      statusReads: tools.filter(t => ["read_task_reports", "read_agent_history", "list_agents", "read_agent_trace", "read_bus_summary",
        "tasks__read_reports", "agents__read_messages", "agents__list", "agents__read_trace", "missions__get", "missions__status"].includes(t.name)
        || (t.name === "manage_mission" && /"operation"\s*:\s*"(get|status)"/.test(t.args))).length,
      ...(offline && { takeoverMs: replacement ? replacement.at - offline.at : null }),
      ...(test.change && { changed: activity.some(r => r.kind === "change") }),
      ...(status === "provider" && { providerError: row.error === "UND_ERR_SOCKET" ? "connection_closed" : "other" }),
      ...(row.firstFailures && { firstFailures: row.firstFailures }),
      ...(row.failures?.length && { failures: row.failures }),
      ...(postCheck && { postCheck }) });
  }
  return { model: "gpt-6.3-astra", effort: "low", budget: { calls: 36, ms: 180000 }, hashes, results };
}

function totals(results) {
  return arms.map(arm => {
    const rows = results.filter(r => r.arm === arm);
    const sum = key => rows.reduce((n, r) => n + (r[key] ?? 0), 0);
    const passed = rows.filter(r => r.status === "pass");
    return { arm, trials: rows.length, independent: passed.filter(r => !r.interventions).length,
      passed: passed.length, interventions: sum("interventions"), elapsedMs: sum("elapsedMs"), workers: sum("workers"),
      calls: sum("calls"), covered: sum("covered"),
      ...(sum("covered") ? { input: sum("input"), cached: sum("cached"), output: sum("output") } : {}) };
  });
}

if (require.main === module) {
  const dir = process.argv[2];
  if (!dir) throw Error("Supply the local directory of a live evaluation");
  summarize(path.resolve(dir)).then(data => {
    console.error(totals(data.results));
    const lines = data.results.map(row => "    " + JSON.stringify(row));
    const { results, ...meta } = data;
    process.stdout.write(JSON.stringify(meta, null, 2).slice(0, -2) + ',\n  "results": [\n' + lines.join(",\n") + "\n  ]\n}\n");
  }).catch(err => { console.error(err.message); process.exitCode = 1; });
}

module.exports = { summarize, totals, fingerprint };
