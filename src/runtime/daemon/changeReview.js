"use strict";

const { randomUUID } = require("crypto");
const { isDeepStrictEqual } = require("util");
const { loadConfig } = require("../../config");
const { canonicalProjectRoot, buildProjectId } = require("../projects/projectId");
const { recomputeMissionState } = require("../../coordination/missions");
const { collectReviewScope } = require("../../coordination/reviews/scope");
const { createReviewStore, newReview, reviewSummary } = require("../../coordination/reviews/store");
const { parseReviewResult, completeCoverage } = require("../../coordination/reviews/evidence");
const { resolveReviewEngine } = require("./reviewEngine");
const { recordReviewEvent } = require("../../coordination/history/reviewMetrics");

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const stale = () => fail("stale_review", "The review has changed. Refresh before acting.");
const disabled = () => fail("review_disabled", "New reviews are disabled for this project.");
const PUBLIC_ERRORS = new Set([
  "stale_review", "review_disabled", "review_busy", "review_store_error", "wrong_project", "scope_changed",
  "invalid_worktree", "invalid_selection", "git_unavailable", "missing_parent", "too_many_files", "too_large",
  "no_commit", "invalid_arguments", "engine_unavailable", "engine_changed", "review_unavailable",
]);

function createChangeReviewService({
  projectRoot, resolveEngine = resolveReviewEngine, collect = collectReviewScope,
  enabled = () => loadConfig(projectRoot).changeReviewEnabled !== false,
  measure = () => loadConfig(projectRoot).changeReviewMetrics === true,
  now = () => new Date().toISOString(), onEvent = () => {}, log = () => {},
} = {}) {
  const root = canonicalProjectRoot(projectRoot);
  const projectId = buildProjectId(root);
  const store = createReviewStore(root);
  const previews = new Map();
  let active = null;
  let closed = false;

  function track(type, doc, usage) {
    try { if (measure()) recordReviewEvent(root, type, now(), doc, usage); }
    catch { log("Review metrics unavailable"); }
  }

  function publish(doc) {
    try { onEvent(reviewSummary(doc)); } catch { /* observers do not affect a committed receipt */ }
    return doc;
  }
  function update(expected, change) {
    const doc = store.save(expected, current => {
      if (!current) stale();
      const time = now();
      change(current, time);
      current.revision++;
      recomputeMissionState(current, time);
      return current;
    });
    return publish(doc);
  }

  function interrupt(expected, code) {
    const stopped = update(expected, (doc, time) => {
      if (doc.status !== "active") stale();
      const step = doc.steps.find(item => item.status === "running");
      if (step) step.status = "failed";
      if (code === "cancelled") doc.status = "cancelled";
      doc.completed_at = time;
      doc.failure = code;
    });
    track(code === "cancelled" ? "review_stopped" : "review_failed", stopped);
    return stopped;
  }

  async function freshness(doc) {
    try {
      const current = await collect(root, doc.scope.selection);
      return !current.overLimit && current.version === doc.scope.version
        && isDeepStrictEqual(current.patches, doc.scope.patches) ? "current" : "expired";
    } catch (err) {
      return ["invalid_selection", "scope_changed", "no_commit"].includes(err.code) ? "expired" : "unknown";
    }
  }

  async function execute(job, connection) {
    try {
      const count = job.doc.independent ? 2 : 1;
      for (let i = job.doc.reports.length; i < count; i++) {
        if (active !== job || job.controller.signal.aborted) return;
        if (!enabled()) disabled();
        if (i > 0) {
          if (await freshness(job.doc) !== "current") fail("scope_changed", "Changes have moved since the first review.");
          connection = await resolveEngine(root);
          if (connection.binding !== job.doc.binding) fail("engine_changed", "The model configuration changed. Review the destination again.");
        }
        if (active !== job || job.controller.signal.aborted) return;
        if (!enabled()) disabled();
        track("pass_requested", job.doc);
        const result = await connection.run({
          sessionId: randomUUID(), language: job.doc.language, signal: job.controller.signal,
          patches: job.doc.scope.patches,
        });
        if (active !== job || job.controller.signal.aborted) return;
        const report = parseReviewResult(result, job.doc.scope.patches);
        const complete = completeCoverage(report, job.doc.scope.patches);
        track("pass_finished", job.doc, report.usage);
        job.doc = update(job.doc, (doc, time) => {
          if (doc.status !== "active") stale();
          doc.reports.push({ ...report, completedAt: time });
          if (complete && doc.reports.length === count) {
            doc.steps[1].status = "done";
            doc.steps[1].completed_at = time;
            doc.steps[2].status = "running";
            doc.steps[2].started_at = time;
          }
        });
        if (!complete) {
          job.doc = interrupt(job.doc, "partial_coverage");
          return;
        }
      }
      if (active !== job || job.controller.signal.aborted) return;
      job.doc = update(job.doc, (doc, time) => {
        if (doc.status !== "active") stale();
        doc.steps[2].status = "done";
        doc.steps[2].completed_at = time;
      });
      track("review_completed", job.doc);
    } catch (error) {
      if (active === job && !job.controller.signal.aborted) {
        // Provider diagnostics may contain request data. Retain only safe codes.
        const code = ["invalid_report", "scope_changed", "review_disabled", "engine_changed"].includes(error.code) ? error.code : "provider_error";
        try { job.doc = interrupt(job.doc, code); } catch { log("Could not persist the interrupted review"); }
      }
    } finally {
      if (active === job) active = null;
    }
  }

  async function preview(args) {
    if (!enabled()) disabled();
    const latest = store.get();
    if (latest?.status === "active" || active) fail("review_busy", "A review is running. Open its progress to continue.");
    const previous = args.previousId ? store.get(args.previousId) : null;
    if (previous && (previous.id !== latest?.id || previous.decision.status !== "pending")) stale();
    const options = args.selection || previous?.scope.selection || {};
    const scope = await collect(root, options);
    const independent = args.independent === true;
    const language = ["zh-CN", "zh-TW"].includes(args.language) ? args.language : "en";
    const connection = await resolveEngine(root).catch(() => null);
    const ready = Boolean(connection && scope.patches.length && scope.selectedCount && !scope.overLimit);
    const previewId = ready ? randomUUID() : "";
    const repeat = previous && previous.scope.version === scope.version && isDeepStrictEqual(previous.scope.patches, scope.patches);
    const retainFirst = Boolean(repeat && independent && previous.independent && previous.status === "failed"
      && completeCoverage(previous.reports[0], scope.patches)
      && previous.language === language && connection?.binding === previous.binding);
    if (ready) {
      track("scope_ready");
      while (previews.size >= 16) previews.delete(previews.keys().next().value);
      previews.set(previewId, {
        selection: scope.selection, version: scope.version, binding: connection.binding, language, independent, retainFirst,
        previousId: repeat ? previous.id : "", expected: reviewSummary(latest), expires: Date.now() + 5 * 60 * 1000,
      });
    }
    return { previewId, scope, engine: connection?.engine || null, independent, retainFirst };
  }

  async function start(args) {
    const token = previews.get(args.previewId);
    if (!token || token.expires < Date.now() || args.version !== token.version) stale();
    previews.delete(args.previewId);
    if (active) fail("review_busy", "A review is running.");
    if (!enabled()) disabled();
    const connection = await resolveEngine(root);
    if (!connection || connection.binding !== token.binding) fail("engine_changed", "The model configuration changed. Review the destination again.");
    const scope = await collect(root, token.selection);
    if (scope.version !== token.version || !scope.patches.length || scope.overLimit) {
      fail("scope_changed", "The files changed. Review the new diff before sending.");
    }
    if (closed || !enabled()) disabled();
    const doc = store.save(token.expected, latest => {
      const previous = token.previousId ? latest : null;
      const record = newReview({
        scope, engine: connection.engine, language: token.language, independent: token.independent,
        previous, retained: token.retainFirst ? [previous.reports[0]] : [], now: now(),
      });
      record.binding = token.binding;
      return record;
    });
    const job = { doc, controller: new AbortController() };
    active = job;
    publish(doc);
    track(doc.previousId ? "recheck_started" : "review_started", doc);
    job.done = execute(job, connection);
    return { review: doc, freshness: "checking" };
  }

  async function action(args) {
    if (closed) fail("review_unavailable", "The project runtime is closing.");
    if (args.project_id !== projectId) fail("wrong_project", "The project changed. Reopen the review.");
    switch (args.operation) {
      case "project_opened":
      case "entry_shown":
        if (enabled() && measure()) track(args.operation);
        return {};
      case "report_opened":
      case "evidence_opened": {
        if (measure()) {
          const doc = store.get(args.id);
          if (doc?.reports.length) track(args.operation, doc);
        }
        return {};
      }
      case "status": return { latest: reviewSummary(store.get()), enabled: enabled(), measure: measure() };
      case "history": return { history: store.history(), enabled: enabled() };
      case "preview": return preview(args);
      case "start": return start(args);
      case "get": {
        const doc = store.get(args.id);
        if (!doc) return { review: null, enabled: enabled() };
        const state = doc.status === "active" ? "checking" : await freshness(doc);
        const latest = store.get();
        return { review: doc, freshness: state, latest: reviewSummary(latest), enabled: enabled() };
      }
      case "cancel": {
        const doc = store.get();
        if (!doc || args.id !== doc.id || args.version !== doc.scope.version || doc.status !== "active") stale();
        const stopped = interrupt(doc, "cancelled");
        if (active?.doc.id === doc.id) {
          active.controller.abort();
          active = null;
        }
        return { review: stopped };
      }
      case "accept":
      case "end": {
        const doc = store.get();
        if (!doc || doc.id !== args.id || doc.revision !== args.revision || doc.scope.version !== args.version
          || doc.status === "active" || doc.decision.status !== "pending") stale();
        const accept = args.operation === "accept";
        if (accept) {
          if (doc.status !== "completed" || doc.reports.length !== (doc.independent ? 2 : 1)
            || doc.reports.some(report => !completeCoverage(report, doc.scope.patches))) {
            fail("invalid_arguments", "The review is incomplete. Check the missing patches and retry.");
          }
          if (await freshness(doc) !== "current") fail("scope_changed", "Review the current changes before accepting.");
        }
        const result = update(doc, (current, time) => {
          current.decision = { status: accept ? "accepted" : "closed", at: time, version: current.scope.version };
        });
        if (accept) track("report_accepted", result);
        return { review: result, freshness: accept ? "current" : await freshness(result) };
      }
      default: fail("invalid_arguments", "Unsupported review action.");
    }
  }

  return {
    async handleOperation(args = {}) {
      try {
        const result = await action(args);
        if (result.review) {
          result.enabled ??= enabled();
          result.review = { ...result.review, summary: reviewSummary(result.review) };
        }
        return { ok: true, projectId, ...result };
      }
      catch (error) {
        if (PUBLIC_ERRORS.has(error.code)) return { ok: false, projectId, code: error.code, error: error.message };
        return { ok: false, projectId, code: "review_unavailable", error: "Review unavailable. Check the project and model settings." };
      }
    },
    hasActive: () => Boolean(active),
    whenIdle: async () => { await active?.done; },
    recover() {
      const doc = store.get();
      if (doc?.status === "active" && !active) interrupt(doc, "interrupted");
    },
    close() {
      closed = true;
      previews.clear();
      if (active) {
        active.controller.abort();
        try { interrupt(active.doc, "interrupted"); } catch { log("Review closed without a final receipt"); }
        active = null;
      }
    },
  };
}

module.exports = { createChangeReviewService };
