"use strict";

const { loadConfig } = require("../../config");
const { safeText, stop } = require("../../coordination/reviews/commitSafety");

const causes = new Set(["repair_failed", "repair_limit", "worker_blocked"]);
const retryable = new Set(["failed", "cancelled", "interrupted"]);
const titles = {
  en: "Plan the next steps for this incomplete review",
  "zh-CN": "为这次未完成的审查制定修复计划",
  "zh-TW": "為這次未完成的審查制定修復計畫",
};

function canPlan(doc) {
  const unfinishedRepair = doc?.findings?.length > 0 && ["worker_timeout", "worker_failed", "missing_coverage"].includes(doc.failure);
  return doc?.status === "failed" && doc.phase === "stopped" && !doc.sha && (causes.has(doc.failure) || unfinishedRepair);
}

// Use only the stored report. Never attach patches, user messages, gate
// receipts, the scratch directory or any report supplied by the client.
function reviewPlanRequest(doc, language, attempt) {
  const blocked = doc.choices.filter(row => row.risk).map(row => ({
    path: safeText(row.path), line: row.evidence?.line || row.line, risk: safeText(row.risk),
    ...(row.evidence && { rule: safeText(row.evidence.rule), removed: row.evidence.removed === true }),
  }));
  const report = {
    branch: safeText(doc.branch), mission: safeText(doc.mission), failure: doc.failure, round: doc.round,
    stoppedAtPhase: safeText(doc.stoppedAtPhase), summary: safeText(doc.summary), findings: (doc.findings || []).map(text => safeText(text)),
    proposedFiles: doc.files.map(file => safeText(file)), blocked,
  };
  const text = titles[language] || titles.en;
  return {
    requestId: "plan-" + doc.id + "-" + attempt, runtimeEvent: true, text, taskTitle: text,
    requestMeta: { source: "review_plan", reviewId: doc.id, report },
  };
}

function createReviewPlanner({ project, mainAgentHost, store }) {
  // Read the lightweight task status, without opening sessions or replaying a
  // request on startup. The original review remains a failed review.
  function status(doc) {
    if (!doc?.plan || !mainAgentHost) return doc;
    const { sessionId, taskRunId } = doc.plan;
    const session = mainAgentHost.snapshot().sessions.find(item => item.sessionId === sessionId);
    const task = session?.tasks.find(item => item.taskRunId === taskRunId);
    return task ? { ...doc, plan: { ...doc.plan, status: task.status } } : doc;
  }

  function submit(doc, language, retryTaskRunId) {
    if (!canPlan(doc)) stop("stale_review");
    if (!mainAgentHost) stop("plan_unavailable");
    const sessionId = String(loadConfig(project).agentConversationId || "main-default").trim();
    if ((doc.sessionId || doc.plan?.sessionId || sessionId) !== sessionId) stop("plan_session_changed");
    if (doc.plan) {
      const current = status(doc);
      if (!retryable.has(current.plan.status) || retryTaskRunId !== current.plan.taskRunId) return current;
    }
    const attempt = (doc.plan?.attempt || 0) + 1;
    const request = reviewPlanRequest(doc, language, attempt);
    let receipt;
    try { receipt = mainAgentHost.submit(request, sessionId); }
    catch { stop("plan_unavailable"); }
    if (!receipt?.accepted || !receipt.taskRunId) stop("plan_unavailable");
    const plan = { sessionId, taskRunId: receipt.taskRunId, status: receipt.status, attempt };
    return store.saveCommit({ ...doc, plan, updatedAt: new Date().toISOString() });
  }

  return { status, submit };
}

module.exports = { createReviewPlanner, canPlan, reviewPlanRequest };
