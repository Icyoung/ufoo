"use strict";

const { randomUUID } = require("crypto");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { buildProjectId, canonicalProjectRoot } = require("../projects/projectId");
const { createReviewStore } = require("../../coordination/reviews/store");
const { collectCandidates } = require("../../coordination/reviews/commitScope");
const { readCommitIntent } = require("../../coordination/reviews/commitIntent");
const { sensitive, stop } = require("../../coordination/reviews/commitSafety");
const { runReviewWorkflow } = require("../../orchestration/groups/reviewCommitWorkflow");
const { createReviewDispatcher } = require("./reviewCommitDispatch");
const { createReviewPlanner, canPlan } = require("./reviewPlan");

const RUNNING = new Set(["active", "needs_you"]);
// Each dispatch (including a fresh verification) gets its own full hour.
const WORKER_TIMEOUT_MS = 60 * 60 * 1000;
const RETRYABLE = new Set(["launch_failed", "dispatch_failed", "worker_failed", "worker_timeout", "missing_coverage"]);
const reasons = new Set([
  "review_disabled", "wrong_project", "review_busy", "stale_review", "invalid_worktree", "mode_changed",
  "intent_changed", "scope_changed", "no_matching_changes", "git_unavailable", "branch_required", "git_in_progress",
  "worker_failed", "worker_timeout", "worker_blocked", "missing_coverage", "dispatch_failed", "launch_failed",
  "repair_limit", "repair_failed", "sensitive", "unsafe_selection", "mixed_changes", "index_busy",
  "commit_failed", "hook_changed", "restore_required", "index_sync_failed", "invalid_subject", "cancelled",
  "plan_unavailable", "plan_session_changed",
]);
const reason = error => reasons.has(error?.code) ? error.code : "review_unavailable";

function createReviewCommitService({ projectRoot, management, groups, mainAgentHost,
  reviewMode = input => input.mode,
  readIntent = readCommitIntent, timeoutMs = WORKER_TIMEOUT_MS, log = () => {},
} = {}) {
  const project = canonicalProjectRoot(projectRoot);
  const projectId = buildProjectId(project);
  const store = createReviewStore(project);
  const planner = createReviewPlanner({ project, store, mainAgentHost });
  let active;
  let closed = false;

  async function execute(job, selection, input, language, message) {
    const { mode } = job.doc;
    const intent = { mission: input.mission, prompts: input.prompts };
    const id = job.doc.id;
    const signal = job.controller.signal;
    const update = change => {
      job.doc = store.saveCommit({ ...job.doc, ...change, updatedAt: new Date().toISOString() });
    };
    const verify = () => {
      signal.throwIfAborted();
      const current = readIntent(project, job.cache);
      if (closed || active !== job || reviewMode(current) !== mode) stop("mode_changed");
      if (current.version !== input.version) stop("intent_changed");
    };
    const gate = async (changes, pages) => {
      verify();
      const token = randomUUID();
      job.pages = pages;
      update({ status: "needs_you", phase: "gate", gate: { token, changes, pages: pages?.length || 0 } });
      const approved = await new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        job.decide = ids => { signal.removeEventListener("abort", abort); resolve(ids); };
        signal.addEventListener("abort", abort, { once: true });
      });
      verify();
      job.decide = null;
      job.pages = null;
      update({ status: "active", gate: null });
      return approved;
    };
    let directory;
    let launched = false;
    try {
      verify();
      const scope = await collectCandidates(project, selection, signal);
      update({ branch: scope.branch, head: scope.head, worktreeRoot: scope.root });
      if (!scope.units.length) stop("no_matching_changes");
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "ufoo-review-"));
      verify();
      let dispatch;
      if (scope.units.some(unit => !unit.risk)) {
        update({ phase: "launching", changeCount: scope.units.length });
        const result = await groups.runReviewCommitGroup(id, directory);
        if (!result?.ok || result.group?.group_id !== id || result.group.kind !== "review-commit") stop("launch_failed");
        launched = true;
        dispatch = createReviewDispatcher({ management, group: result.group, project, root: scope.root,
          directory, intent, language, signal, timeoutMs });
      }
      const outcome = await runReviewWorkflow({ scope, directory, message, intent, mode, update, verify, signal, gate,
        dispatch: assignment => { verify(); if (!dispatch) stop("unsafe_selection"); return dispatch(assignment); } });
      update({ status: "completed", phase: "completed", ...outcome });
    } catch (error) {
      const failure = signal.aborted ? (closed ? "interrupted" : "cancelled") : reason(error);
      try {
        update({ status: failure === "cancelled" ? "cancelled" : "failed", stoppedAtPhase: job.doc.phase,
          phase: "stopped", gate: null, failure });
      } catch { log("Unable to persist the final review group receipt"); }
      if (mainAgentHost && mode !== "manual" && canPlan(job.doc)) {
        try {
          verify();
          job.doc = planner.submit(job.doc, language);
        } catch { log("Repair plan was not confirmed. The report remains available for handoff."); }
      }
    } finally {
      try { management.withdrawReviewGroup(id); } catch { log("Unable to retire pending review tasks"); }
      if (launched) await groups.stopGroup({ group_id: id }).catch(() => log("Unable to stop the review group"));
      if (directory) await fs.rm(directory, { force: true, recursive: true }).catch(() => log("Review cleanup failed"));
      if (active === job) active = null;
    }
  }

  function start(args) {
    if (args.retryOf) {
      const previous = store.readCommit();
      if (previous?.id !== args.retryOf || previous.status !== "failed" || previous.sha || !RETRYABLE.has(previous.failure)
        || previous.worktreeRoot !== (args.worktreeRoot || project)) stop("stale_review");
    }
    const cache = {};
    const input = readIntent(project, cache);
    const message = String(args.message || "").trim();
    if (sensitive(message)) stop("sensitive");
    if (/[\x00-\x1f\x7f]/.test(message)) stop("invalid_subject");
    const selection = { worktreeRoot: args.worktreeRoot || project, untracked: true };
    const language = ["zh-CN", "zh-TW"].includes(args.language) ? args.language : "en";
    const doc = store.saveCommit({
      id: "review-commit-" + randomUUID(), revision: 0, status: "active", phase: "preparing",
      worktreeRoot: selection.worktreeRoot, mode: reviewMode(input), branch: "", head: "", createdAt: new Date().toISOString(),
      mission: input.mission?.title || "", sessionId: input.sessionId, files: [], choices: [], round: 0,
    }, true);
    const job = { doc, cache, controller: new AbortController() };
    active = job;
    job.done = execute(job, selection, input, language, message);
    return { run: job.doc };
  }

  async function action(args) {
    if (args.project_id !== projectId) stop("wrong_project");
    if (args.operation === "commit_status") return { run: planner.status(active?.doc || store.readCommit()), hasHistory: store.hasHistory() };
    if (args.operation === "commit_plan") {
      if (closed) stop("review_disabled");
      const doc = active?.doc || store.readCommit();
      if (!doc || doc.id !== args.id) stop("stale_review");
      const language = ["zh-CN", "zh-TW"].includes(args.language) ? args.language : "en";
      const run = planner.submit(doc, language, args.retryTaskRunId);
      if (active) active.doc = run;
      return { run };
    }
    if (args.operation === "commit_diff") {
      if (!active?.pages || args.id !== active.doc.id || args.token !== active.doc.gate?.token
        || !Number.isInteger(args.page) || !active.pages[args.page]) stop("stale_review");
      return { content: active.pages[args.page] };
    }
    if (args.operation === "commit_cancel" || args.operation === "commit_decide") {
      if (!active || active.doc.id !== args.id || !RUNNING.has(active.doc.status)
        || active.doc.phase === "committing" || active.controller.signal.aborted) stop("stale_review");
      if (args.operation === "commit_cancel") active.controller.abort();
      else {
        const gate = active.doc.gate;
        if (!active.decide || !gate || gate.token !== args.token) stop("stale_review");
        if (gate.pages && args.confirm !== true) stop("unsafe_selection");
        const eligible = new Set(gate.changes.filter(item => item.action === "clarify").map(item => item.id));
        if (!Array.isArray(args.approved) || args.approved.some(id => !eligible.has(id))) stop("unsafe_selection");
        active.decide(new Set(args.approved));
        active.decide = null;
      }
      return { run: active.doc };
    }
    if (closed) stop("review_disabled");
    if (active) stop("review_busy");
    if (args.operation === "commit_start") return start(args);
    stop("stale_review");
  }

  return {
    async handleOperation(args = {}) {
      try { return { ok: true, projectId, ...await action(args) }; }
      catch (error) { return { ok: false, projectId, code: reason(error), error: "Review unavailable" }; }
    },
    hasActive: () => Boolean(active),
    whenIdle: async () => { await active?.done; },
    recover() {
      const doc = store.readCommit();
      if (!active && RUNNING.has(doc?.status)) {
        store.saveCommit({ ...doc, status: "failed", failure: "interrupted", phase: "stopped", gate: null });
        management.withdrawReviewGroup(doc.id);
        const group = groups.getStatus({ group_id: doc.id })?.group;
        if (group?.kind === "review-commit" && group.project_id === projectId) {
          void groups.stopGroup({ group_id: doc.id }).catch(() => log("Could not stop interrupted review group"));
        }
      }
    },
    close() {
      closed = true;
      if (active?.doc.phase !== "committing") active?.controller.abort();
      return active?.done;
    },
  };
}

module.exports = { createReviewCommitService };
