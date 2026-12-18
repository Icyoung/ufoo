"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { verificationOutcome } = require("../missions/dag");
const { MISSION_STATUSES } = require("../missions/schema");

const wakeKinds = new Set(["system_wake", "worker-report", "task-result", "wake", "cron", "schedule", "notification"]);
const outcomes = ["completed", "failed", "cancelled", "interrupted", "running", "waiting_user", "queued", "unknown"];
const finished = new Set(outcomes.slice(0, 4));
const ratio = (a, b) => b ? a / b : null;
const count = (list, predicate) => list.filter(predicate).length;
const validId = s => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/.test(s);
const inc = (obj, key) => { obj[key] = (obj[key] || 0) + 1; };

// Only inspect current snapshots linked to an owner. Do not replay events as
// approvals or load titles, checks and other project text into the report.
function readMissionOutcomes(dir, remaining, warnings, assignments) {
  const facts = [];
  const owners = new Map();
  let files;
  try {
    if (!fs.lstatSync(dir).isDirectory()) throw Error();
    files = fs.readdirSync(dir, { withFileTypes: true }).filter(f => f.isFile() && f.name.endsWith(".json"));
  } catch (error) {
    if (error.code !== "ENOENT") warnings.push({ code: "mission_directory_unavailable" });
    return { missions: facts, owners };
  }
  if (files.length > 200) warnings.push({ code: "mission_file_limit", total: files.length });
  for (const file of files.slice(0, 200)) {
    let fd;
    try {
      fd = fs.openSync(path.join(dir, file.name), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > Math.min(remaining, 2 * 1024 * 1024)) {
        warnings.push({ code: "mission_size_limit" });
        continue;
      }
      remaining -= stat.size;
      const buf = Buffer.alloc(stat.size);
      fs.readSync(fd, buf, 0, buf.length, 0);
      const m = JSON.parse(buf);
      if (!validId(m.id) || file.name !== m.id + ".json" || !MISSION_STATUSES.includes(m.status) || !Array.isArray(m.steps)) throw Error();
      if (!validId(m.owner_task_run_id)) continue;
      facts.push({ id: m.id, owner: m.owner_task_run_id, status: m.status, steps: m.steps.length,
        done: count(m.steps, s => s.status === "done"), verified: count(m.steps, s => verificationOutcome(s) === "passed"),
        checkFailures: count(m.steps, s => verificationOutcome(s) === "failed") });
      // A replacement can be dispatched by a later wake. Match both sides
      // of the link, so reusing a mission ID cannot import an unrelated job.
      for (const step of m.steps) {
        const ids = Array.isArray(step.delegated_task_ids) ? step.delegated_task_ids : [];
        for (const id of [...ids, step.delegated_task_id]) {
          if (validId(id) && assignments.get(id)?.missionId === m.id) owners.set(id, m.owner_task_run_id);
        }
      }
    } catch { warnings.push({ code: "mission_unreadable" }); }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  return { missions: facts, owners };
}

function historyFor(events) {
  const inputs = new Map(), seenResponses = new Set(), candidates = new Set(), summaries = new Set();
  const reads = new Map(), latest = new Map();
  const h = { projections: 0, indexed: 0, maxEvictionLevel: null, budgetShrinks: 0, overflowRetries: 0, metadataPages: 0, maxRawTurns: null, maxOutside: null, candidates: 0, included: null,
    responses: 0, observedInputs: 0, mapInputs: 0, cachedInputs: 0, limitedInputs: 0, unavailableInputs: 0,
    searches: 0, searchHits: 0, emptySearches: 0, outsideSearchHits: 0,
    literalLookups: 0, literalDelivered: 0, literalMisses: 0, ambiguous: 0, scanLimits: 0,
    details: 0, rawPages: 0, rawDelivered: 0, outsideDelivered: 0, fallbacks: 0, partial: 0,
    unknownSources: 0, clipped: 0, unconfirmed: 0, errors: 0, pending: 0, artifacts: 0 };
  const max = (key, value) => {
    if (Number.isSafeInteger(value) && value >= 0) h[key] = Math.max(h[key] ?? 0, value);
  };
  for (const e of events) {
    if (e.type === "context.turn_indexed") h.indexed++;
    if (e.type === "context.window.projected") {
      h.projections++;
      max("maxEvictionLevel", e.evictionLevel);
      max("maxRawTurns", e.rawTurnCount);
      max("maxOutside", e.offWindowCount);
    }
    if (e.type === "context.select.completed" && Array.isArray(e.selectedTurnIds)) {
      for (const id of e.selectedTurnIds) if (validId(id)) candidates.add(id);
    }
    if (e.type === "model.started" && e.modelRequestId && e.historyInput) {
      inputs.set(e.modelRequestId, e.historyInput);
      if (e.compressionReason === "input_budget") h.budgetShrinks++;
      if (e.compressionReason === "provider_overflow") h.overflowRetries++;
    }
    if (e.type === "model.completed" && (!e.purpose || e.purpose === "foreground")) {
      if (e.modelRequestId && seenResponses.has(e.modelRequestId)) continue;
      if (e.modelRequestId) seenResponses.add(e.modelRequestId);
      h.responses++;
      const input = inputs.get(e.modelRequestId);
      if (!input) continue;
      if (input.index === "unavailable") h.unavailableInputs++;
      if (input.index === "available" && Array.isArray(input.includedTurnIds)) {
        h.observedInputs++;
        for (const id of input.includedTurnIds) if (validId(id)) summaries.add(id);
        if (input.topicMap) h.mapInputs++;
        if (input.cached) h.cachedInputs++;
      }
      if (input.limitedToolResults > 0) h.limitedInputs++;
      // Repeated prompts and overflow retries count each returned page once.
      if (Array.isArray(input.reads)) for (const item of input.reads) {
        const read = latest.get(e.taskRunId + "/" + item?.toolCallId);
        if (read?.status === "ok" && read.delivery !== "intact") read.delivery = item.intact ? "intact" : "clipped";
      }
    }
    if (!["recall_turn", "artifact_read"].includes(e.toolName) || !e.type.startsWith("tool.")) continue;
    if (!["tool.started", "tool.completed", "tool.failed", "tool.rejected"].includes(e.type)) continue;
    const key = JSON.stringify([e.taskRunId, e.turnId, e.toolCallId || e.id]);
    const read = reads.get(key) || { status: "pending", delivery: null, mode: "unknown" };
    if (read.status !== "pending") continue;
    const info = e.historyRead;
    if (["search", "detail", "artifact"].includes(info?.mode)) read.mode = info.mode;
    if (e.type !== "tool.started") {
      read.status = e.type === "tool.completed" && e.ok === true ? "ok" : "error";
      if (read.status === "ok") {
        read.delivery = "unconfirmed";
        if (["matched", "no_match", "multiple_matches", "scan_limit", "other_page"].includes(info?.lookup)) {
          read.lookup = info.lookup;
        }
        const size = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
        if (read.mode === "search") Object.assign(read, { hits: size(info?.hits), outsideHits: size(info?.outsideHits) });
        if (read.mode === "detail") Object.assign(read, {
          source: ["journal", "runtime", "legacy", "partial", "index", "metadata"].includes(info?.source) ? info.source : "unknown",
          location: ["window", "outside"].includes(info?.location) ? info.location : null,
          turnId: validId(info?.turnId) ? info.turnId : null,
          page: size(info?.page), pages: size(info?.pages), characters: size(info?.characters),
        });
      }
    }
    reads.set(key, read);
    if (e.toolCallId) latest.set(e.taskRunId + "/" + e.toolCallId, read);
  }
  h.candidates = candidates.size;
  if (h.observedInputs) h.included = summaries.size;
  for (const read of reads.values()) {
    if (read.mode === "search") h.searches++;
    if (read.mode === "artifact") h.artifacts++;
    if (read.mode === "detail") h.details++;
    if (read.status !== "ok") { inc(h, read.status === "pending" ? "pending" : "errors"); continue; }
    if (read.delivery !== "intact") inc(h, read.delivery);
    if (read.mode === "search") {
      if (read.hits > 0) h.searchHits++;
      if (read.hits === 0) h.emptySearches++;
      if (read.outsideHits > 0) h.outsideSearchHits++;
    }
    if (read.lookup) {
      h.literalLookups++;
      if (read.lookup === "no_match") h.literalMisses++;
      if (read.lookup === "multiple_matches") h.ambiguous++;
      if (read.lookup === "scan_limit") h.scanLimits++;
    }
    if (read.mode !== "detail") continue;
    if (read.source === "metadata") h.metadataPages++;
    else if (read.source === "index") h.fallbacks++;
    else if (read.source === "partial") h.partial++;
    else if (read.source === "unknown") h.unknownSources++;
    else {
      h.rawPages++;
      if (read.delivery === "intact") {
        h.rawDelivered++;
        if (read.lookup === "matched") h.literalDelivered++;
        if (read.location === "outside") h.outsideDelivered++;
      }
    }
  }
  return { ...h, reads: [...reads.values()].slice(-20) };
}

function harnessOf(run, events) {
  if (run.configuration?.executionKind === "sdk" || run.counts.sdkTurns) return null;
  for (const event of events) {
    const ns = event.source?.match(/(?:^|\/)agent\/([^/]+)\/runtimes\//)?.[1];
    if (ns === "ucode") return "ucode";
    if (ns === "main" || ns === "main-task") return "ufoo";
  }
  if (/^ucode(:|$)/.test(run.agentId)) return "ucode";
  if (run.agentId === "ufoo-agent") return "ufoo";
  return null;
}

function summarizeTasks(tasks, wakes) {
  const execution = Object.fromEntries(outcomes.map(s => [s, count(tasks, t => t.status === s)]));
  const ended = count(tasks, t => finished.has(t.status));
  const { reads, ...empty } = historyFor([]);
  const history = { ...empty, withOutside: 0, withSummary: 0, withRawRead: 0, withOutsideRead: 0, completedAfterOutsideRead: 0,
    withIndex: 0, withInputEvidence: 0 };
  const delivery = {};
  for (const task of tasks) {
    inc(delivery, task.delivery);
    const h = task.history;
    if (h.maxOutside > 0) history.withOutside++;
    if (h.included > 0) history.withSummary++;
    if (h.rawDelivered) history.withRawRead++;
    if (h.indexed) history.withIndex++;
    if (h.observedInputs) history.withInputEvidence++;
    if (h.outsideDelivered) {
      history.withOutsideRead++;
      if (task.status === "completed") history.completedAfterOutsideRead++;
    }
    for (const [key, value] of Object.entries(h)) {
      if (key === "reads") continue;
      if (value === null) history[key] ??= null;
      else if (key.startsWith("max")) history[key] = Math.max(history[key] || 0, value);
      else history[key] = (history[key] || 0) + value;
    }
  }
  history.completedOfOutsideRead = ratio(history.completedAfterOutsideRead, history.withOutsideRead);
  return { tasks: tasks.length, finished: ended, completedOfFinished: ratio(execution.completed, ended), execution,
    delivery, wakeRuns: wakes.length, wakeReads: wakes.reduce((n, h) => n + h.searches + h.details + h.artifacts, 0),
    workers: count(tasks, t => t.kind === "worker"), stale: count(tasks, t => t.stale), history };
}

function deliveryFor(missions, assignments) {
  // A worker finishing a turn, a done report and a controller's acceptance
  // are three different facts. Prefer the owner Mission for the whole job.
  if (missions.length) {
    const status = ["needs_you", "paused", "failed", "cancelled", "active", "completed"]
      .find(s => missions.some(m => m.status === s));
    return "mission_" + status;
  }
  if (!assignments.length) return "untracked";
  if (assignments.every(t => t.status === "accepted")) return "accepted";
  return ["delivery_uncertain", "failed", "rejected", "reported", "withdrawn"]
    .find(s => assignments.some(t => t.status === s)) || "assigned";
}

function buildHarnessMetrics(events, runs, assignments, missions, limit) {
  const byRun = new Map(), settled = new Map(), groups = new Map(), wakes = { ufoo: [], ucode: [] };
  const assignmentById = new Map(assignments.map(t => [t.taskId, t]));
  for (const e of events) {
    if (e.type === "harness.settled") settled.set(e.taskId, e);
    if (!e.taskRunId) continue;
    if (!byRun.has(e.taskRunId)) byRun.set(e.taskRunId, []);
    byRun.get(e.taskRunId).push(e);
  }
  let excludedRuns = 0;
  for (const run of runs) {
    const log = byRun.get(run.taskRunId) || [];
    const harness = harnessOf(run, log);
    if (!harness) { excludedRuns++; continue; }
    const request = log.find(e => e.type === "request.accepted");
    const kind = request?.requestKind || run.configuration?.requestKind;
    if (wakeKinds.has(kind)) { wakes[harness].push(historyFor(log)); continue; }
    const id = run.taskId || run.taskRunId;
    const key = harness + "/" + id;
    if (!groups.has(key)) groups.set(key, { harness, id, parts: [], events: [], kind:
      kind === "worker-task" || (harness === "ucode" && assignmentById.has(id)) ? "worker"
        : kind === "user" ? "user" : kind === "bus-message" ? "message" : "unknown" });
    const group = groups.get(key);
    group.parts.push(run);
    for (const event of log) group.events.push(event);
  }
  const tasks = [];
  for (const { harness, id, parts, events: log, kind } of groups.values()) {
    const runIds = new Set(parts.map(run => run.taskRunId));
    const owned = harness === "ufoo" ? missions.filter(m => runIds.has(m.owner)) : [];
    const jobs = harness === "ucode" ? [assignmentById.get(id)].filter(Boolean)
      : assignments.filter(t => runIds.has(t.missionOwner || t.parentTaskRunId));
    const segments = parts.filter(r => r.taskRunId.startsWith("segment-"));
    const parentIds = new Set(segments.map(r => r.parentTaskRunId));
    const last = parts.find(r => parentIds.has(r.taskRunId)) || parts.at(-1);
    let status = last.status;
    if (segments.length === parts.length) {
      const end = settled.get(id);
      // Old segment-only logs cannot prove the result of the parent.
      if (end && outcomes.includes(end.status) && end.time >= (last.endedAt || last.startedAt || "")) status = end.status;
      else if (last.status === "completed" && end?.status !== "waiting_user") status = "unknown";
    }
    const history = historyFor(log);
    const lastTime = log.reduce((time, e) => Math.max(time, Date.parse(e.time) || 0), 0);
    tasks.push({ harness, taskId: validId(id) ? id : null, kind, status,
      lastActivityAt: lastTime ? new Date(lastTime).toISOString() : null,
      startedAt: parts[0].startedAt, endedAt: finished.has(status) ? last.endedAt : null, runs: parts.length,
      stale: !finished.has(status) && parts.some(r => r.signals.includes("running_without_recent_events")),
      requests: parts.reduce((n, r) => n + r.counts.modelCalls, 0),
      delivery: deliveryFor(owned, jobs), reports: count(jobs, t => t.report?.phase === "done"),
      accepted: count(jobs, t => t.status === "accepted"), assignments: jobs.length,
      missions: owned.map(({ owner, ...facts }) => facts), history });
  }
  tasks.sort((a, b) => String(b.startedAt || "").localeCompare(String(a.startedAt || "")));
  return { version: 1, excludedRuns, ufoo: summarizeTasks(tasks.filter(t => t.harness === "ufoo"), wakes.ufoo),
    ucode: summarizeTasks(tasks.filter(t => t.harness === "ucode"), wakes.ucode), recent: tasks.slice(0, limit) };
}

module.exports = { readMissionOutcomes, buildHarnessMetrics };
