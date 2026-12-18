"use strict";

const path = require("path");
const fs = require("fs/promises");
const { randomUUID } = require("crypto");
const { safeText, stop } = require("../../coordination/reviews/commitSafety");

const ROLES = { scope: "planner", review: "reviewer", fix: "fixer" };
const OUTCOMES = {
  scope: ["classified"], review: ["pass", "fix", "blocked", "sensitive"],
  fix: ["fixed", "blocked", "sensitive"],
};

function validateReceipt(input, job, taskId) {
  const coverage = new Set(Array.isArray(input.coverage) ? input.coverage : []);
  if (input.worker !== job.worker || input.taskId !== taskId || input.tree !== job.tree
    || !OUTCOMES[job.kind].includes(input.decision) || !input.summary?.trim()
    || coverage.size !== job.pages.length || !job.pages.every((_, index) => coverage.has(index + 1))) {
    stop("missing_coverage");
  }
  if (job.kind === "scope") {
    const pending = new Set(job.ids);
    if (!Array.isArray(input.choices)) stop("missing_coverage");
    for (const choice of input.choices) {
      if (!pending.delete(choice.id) || !choice.reason?.trim() || !choice.purpose?.trim()
        || !["include", "exclude", "clarify", "mixed", "sensitive"].includes(choice.action)) stop("missing_coverage");
    }
    if (pending.size) stop("missing_coverage");
  }
  const receipt = { ...input, summary: input.decision === "sensitive" ? "" : safeText(input.summary) };
  if (job.kind === "review" && input.decision === "fix") {
    if (!Array.isArray(input.findings) || !input.findings.length
      || input.findings.some(item => !job.ids.includes(item.id) || !item.detail?.trim())) stop("missing_coverage");
    // Derive repair authority solely from findings, never from an arbitrary
    // path list or all files in the assignment.
    receipt.findings = input.findings.map(item => ({ id: item.id, detail: safeText(item.detail) }));
  }
  if (job.kind === "review" && input.decision === "sensitive"
    && (!Array.isArray(input.affected) || !input.affected.length || input.affected.some(id => !job.ids.includes(id)))) {
    stop("missing_coverage");
  }
  return receipt;
}

// Dispatch to exact managed identities. The automatic private report proves
// delivery, while the tool receipt proves coverage and a structured verdict.
function createReviewDispatcher({ management, group, directory, project, root, language, intent, signal, timeoutMs }) {
  const id = group.group_id;
  const workers = new Map(group.members.filter(member => member.managed && member.type === "ucode" && member.subscriber_id)
    .map(member => [member.template_agent_id, member.subscriber_id]));
  if (new Set(workers.values()).size !== 3 || !Object.values(ROLES).every(role => workers.has(role))) stop("launch_failed");

  return async function dispatch(assignment) {
    signal.throwIfAborted();
    const role = ROLES[assignment.kind];
    const worker = workers.get(role);
    const requestId = randomUUID();
    const job = { ...assignment, role, worker, group: id, project, root, intent, language };
    const manifest = path.join(directory, requestId + ".json");
    const receipt = path.join(directory, requestId + ".result");
    await fs.writeFile(manifest, JSON.stringify(job), { flag: "wx", mode: 0o600 });
    const context = { requestId, traceId: id, reviewGroupId: id, managedAssignment: true };
    const result = await management.delegate({
      command_id: assignment.kind, target: worker, title: "Review & commit · " + assignment.kind,
      objective: `Process the bound ${assignment.kind} assignment for ${id}. Read all ${assignment.pages.length} pages.`,
      acceptance_criteria: ["Submit a structured finish_review decision for the exact assigned snapshot."],
    }, context);
    if (!result?.ok || result.task?.workerId !== worker || result.task?.reviewGroupId !== id) stop("dispatch_failed");
    const taskId = result.task.taskId;
    const deadline = AbortSignal.timeout(timeoutMs);
    const completed = await management.waitForReviewTask(taskId, id, AbortSignal.any([signal, deadline]))
      .catch(() => stop(deadline.aborted ? "worker_timeout" : "cancelled"));
    signal.throwIfAborted();
    const report = completed?.report;
    if (completed?.status !== "reported" || report?.phase !== "done" || report.agent_id !== worker
      || !report.meta?.auto || report.meta.traceId !== id) stop("worker_failed");
    const data = await fs.readFile(receipt, "utf8").catch(() => stop("missing_coverage"));
    const verdict = validateReceipt(JSON.parse(data), job, taskId);
    const decision = management.accept({
      task_id: taskId, outcome: "accepted", reason: "Verified group identity, snapshot and complete page coverage.",
    }, context);
    if (!decision?.ok) stop("missing_coverage");
    await Promise.all([fs.unlink(manifest), fs.unlink(receipt)]);
    return verdict;
  };
}

module.exports = { createReviewDispatcher };
