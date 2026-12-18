"use strict";

const { asTrimmed, normalizeVerifyCommands } = require("./schema");
const { validateStepDag } = require("./dag");
const { affectedSteps } = require("./plan");
const { pendingDeliveries, missingDeliveries } = require("./deliveries");
const { rejectTransition } = require("./transitions");

function deferChange(doc, args, nowIso) {
  const stepId = asTrimmed(args.step_id);
  if (doc.pending_replan) rejectTransition("replan_pending", "Finish the pending plan change before submitting another one");
  if (!doc.steps.some(step => step.id === stepId)) rejectTransition("step_not_found", "Step to replan was not found");
  const proposed = doc.steps.map(step => ({ ...step, depends_on: [...step.depends_on] }));
  const recheck = [...new Set(args.recheck_steps || [])];
  for (const id of recheck) {
    const downstream = proposed.find(step => step.id === id);
    if (!downstream) rejectTransition("step_not_found", "Step to recheck was not found");
    if (!downstream.depends_on.includes(stepId)) downstream.depends_on.push(stepId);
  }
  validateStepDag(proposed);
  const affected = [...affectedSteps(proposed, [stepId])];
  for (const step of proposed.filter(item => affected.includes(item.id))) {
    if (step.status === "verifying") rejectTransition("verification_in_progress", "Let the current check settle before changing its inputs");
    if (step.status === "skipped") rejectTransition("approval_required", "A user-skipped step cannot be reopened by replanning");
  }
  doc.pending_replan = {
    step_id: stepId, affected, recheck_steps: recheck, requested_at: nowIso,
    reason: asTrimmed(args.reason), goal: asTrimmed(args.goal), objective: asTrimmed(args.objective),
    acceptance_criteria: (args.acceptance_criteria || []).map(asTrimmed).filter(Boolean),
    verify_commands: normalizeVerifyCommands(args.verify_commands), auto_wake: args.auto_wake !== false,
  };
  return doc.pending_replan;
}

// Keep the original graph usable by already running workers. The new input
// edges become visible together only when all affected writers have settled.
function applyPendingChange(doc, nowIso, startNewAttempt) {
  const change = doc.pending_replan;
  if (!change) return false;
  const targets = doc.steps.filter(step => change.affected.includes(step.id));
  if (targets.some(step => pendingDeliveries(step, doc.generation).length || step.status === "needs_you")) return false;
  if (targets.some(step => step.status === "skipped")) {
    delete doc.pending_replan;
    return false;
  }
  for (const step of targets) {
    if (change.recheck_steps.includes(step.id) && !step.depends_on.includes(change.step_id)) step.depends_on.push(change.step_id);
    const archived = { attempt: step.attempt || 0, status: step.status, summary: step.summary,
      version: step.version, verification: step.last_verify_result, reason: change.reason, changed_at: nowIso };
    step.previous_results = [...(step.previous_results || []), archived].slice(-5);
    const hasMissing = missingDeliveries(step, doc.generation).length > 0;
    startNewAttempt(step);
    if (!hasMissing) step.plan_attempt = step.attempt;
    step.status = "pending";
    step.notes = [step.notes, `Plan changed (${change.step_id}): ${change.reason}`].filter(Boolean).join("\n");
    step.summary = "";
    step.last_verify_result = null;
    step.completed_at = "";
    step.updated_at = nowIso;
  }
  const target = targets.find(step => step.id === change.step_id);
  if (change.goal) doc.goal = change.goal;
  if (change.objective) target.objective = change.objective;
  target.acceptance_criteria = [...new Set([...target.acceptance_criteria, ...change.acceptance_criteria])];
  for (const check of change.verify_commands) {
    if (!target.verify_commands.some(prior => JSON.stringify(prior) === JSON.stringify(check))) target.verify_commands.push(check);
  }
  delete doc.pending_replan;
  return true;
}

module.exports = { deferChange, applyPendingChange };
