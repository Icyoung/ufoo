"use strict";

const { dependenciesSatisfied } = require("./dag");

function rejectTransition(code, message) {
  throw Object.assign(new Error(message), { code });
}

function requireActive(mission, generation) {
  if (mission.status !== "active" || (generation != null && (mission.generation || 0) !== generation)) {
    rejectTransition("invalid_mission_state", "Mission is inactive or has changed since this work was scheduled");
  }
}

// Check eligibility under the same file lock as the corresponding mutation.
function requireRunnableStep(mission, stepId, generation, attempt) {
  requireActive(mission, generation);
  const step = mission.steps.find(item => item.id === stepId);
  if (!step) rejectTransition("step_not_found", `Step not found: ${stepId}`);
  if (attempt != null && (step.attempt || 0) !== attempt) {
    rejectTransition("stale_attempt", "This step has since started a new attempt");
  }
  if (!dependenciesSatisfied(mission.steps, step)) {
    rejectTransition("dependencies_pending", "Complete dependencies before starting this step");
  }
  if (step.status === "verifying") rejectTransition("verification_in_progress", "Verification already in progress");
  if (!["ready", "running", "dispatching", "queued"].includes(step.status)) {
    rejectTransition("invalid_step_state", `Cannot advance a step in state ${step.status}`);
  }
  return step;
}

function interruptVerification(step, nowIso, reason, { draining = false } = {}) {
  step.status = "needs_you";
  step.updated_at = nowIso;
  step.last_verify_result = { attempt: step.attempt || 0, ok: null, outcome: "unknown", checked_at: nowIso, results: [] };
  step.blocker = {
    kind: "verification_interrupted", reason,
    step_id: step.id, step_title: step.title, created_at: nowIso,
  };
  if (draining) step.blocker.draining = true;
  else delete step.verification_id;
}

function checkBlocker(mission, stepId, blockerId) {
  const step = mission.steps.find(item => item.id === stepId);
  if (mission.status !== "needs_you" || step?.status !== "needs_you"
    || !blockerId || step.blocker?.id !== blockerId) {
    rejectTransition("stale_blocker", "This decision is no longer current. Refresh the mission before responding.");
  }
  if (!dependenciesSatisfied(mission.steps, step)) {
    rejectTransition("dependencies_pending", "This step still has unmet dependencies");
  }
  return step;
}

module.exports = { rejectTransition, requireActive, requireRunnableStep, interruptVerification, checkBlocker };
