"use strict";

const fs = require("fs");
const path = require("path");
const { getUfooPaths } = require("../state/paths");
const { createReviewStore } = require("../reviews/store");

const names = ["project_opened", "entry_shown", "scope_ready", "review_started", "recheck_started", "pass_requested",
  "pass_finished", "review_completed", "review_failed", "review_stopped", "report_opened", "evidence_opened", "report_accepted"];
const validId = id => typeof id === "string" && /^review-[a-f0-9-]{36}$/.test(id);
const fileOf = root => path.join(getUfooPaths(root).reviewsDir, "pilot.jsonl");
const validCount = n => Number.isSafeInteger(n) && n >= 0;

// Opt-in, project-local events only. Accept an allowlist of numeric fields,
// never a general payload or an exception from the provider.
function recordReviewEvent(root, type, time, doc, usage) {
  if (!names.includes(type)) return;
  const row = { type, time };
  if (validId(doc?.taskId)) row.task = doc.taskId;
  if (validId(doc?.id)) row.attempt = doc.id;
  if (type === "pass_finished" && validCount(usage?.input) && validCount(usage?.output)) {
    row.usage = { input: usage.input, output: usage.output };
  }
  createReviewStore(root).withStoreLock(() => {
    const file = fileOf(root);
    const fd = fs.openSync(file, fs.constants.O_APPEND | fs.constants.O_WRONLY | fs.constants.O_CREAT
      | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0), 0o600);
    try {
      if (fs.fstatSync(fd).isFile()) fs.writeSync(fd, JSON.stringify(row) + "\n");
    } finally { fs.closeSync(fd); }
  });
}

function readReviewMetrics(root, { since, until } = {}) {
  const start = since ? Date.parse(since) : -Infinity;
  const end = until ? Date.parse(until) : Infinity;
  if (Number.isNaN(start) || Number.isNaN(end) || start >= end) throw new Error("Expected a valid --since/--until interval");
  const counts = Object.fromEntries(names.map(name => [name, 0]));
  const started = new Set();
  const accepted = new Set();
  const delays = [];
  let readyAt = null, bad = false, input = 0, output = 0, observedPasses = 0;
  const file = fileOf(root);
  let lines = [];
  if (fs.existsSync(file)) {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error("Invalid pilot log");
      lines = fs.readFileSync(file, "utf8").split("\n");
    } catch { bad = true; }
  }
  for (const line of lines) {
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch { bad = true; continue; }
    const stamp = Date.parse(row?.time);
    if (!names.includes(row?.type) || !Number.isFinite(stamp)) { bad = true; continue; }
    if (stamp < start || stamp >= end) continue;
    counts[row.type]++;
    if (row.type === "project_opened" || row.type === "entry_shown") readyAt = null;
    if (row.type === "scope_ready" && readyAt == null) readyAt = stamp;
    if (row.type === "review_started" || row.type === "recheck_started") {
      if (validId(row.task)) started.add(row.task);
      if (readyAt != null && stamp >= readyAt) delays.push(stamp - readyAt);
      readyAt = null;
    }
    if (row.type === "report_accepted" && validId(row.task)) accepted.add(row.task);
    if (row.type === "pass_finished" && validCount(row.usage?.input) && validCount(row.usage?.output)) {
      input += row.usage.input;
      output += row.usage.output;
      observedPasses++;
    }
  }
  delays.sort((a, b) => a - b);
  const mid = Math.floor(delays.length / 2);
  const median = delays.length ? (delays[mid] + delays[Math.floor((delays.length - 1) / 2)]) / 2 : null;
  return {
    version: 1, kind: "change_reviews", incomplete: bad, events: counts, startedTasks: started.size, acceptedTasks: accepted.size,
    previewToStartMs: { samples: delays.length, p50: median },
    usage: { requestedPasses: counts.pass_requested, observedPasses, knownInput: observedPasses ? input : null, knownOutput: observedPasses ? output : null },
  };
}

module.exports = { recordReviewEvent, readReviewMetrics };
