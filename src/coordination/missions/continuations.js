"use strict";

const { randomUUID } = require("crypto");

function isCurrentContinuation(mission, intent) {
  if (mission.status !== "active" || intent.generation !== (mission.generation || 0)) return false;
  if (!intent.step_id) return true;
  if (mission.pending_replan?.affected.includes(intent.step_id) && !intent.allow_running) return false;
  const step = mission.steps.find(s => s.id === intent.step_id);
  return step && (step.attempt || 0) === intent.attempt
    && (step.status === "ready" || (intent.allow_running && step.status === "running"));
}

function pruneContinuations(mission) {
  if (!mission.continuations?.length) return;
  mission.continuations = mission.continuations.filter(item => isCurrentContinuation(mission, item));
}

// Called inside the same write as the triggering transition. Keep the exact
// request body and ID so a crash after queue acceptance is safe to reconcile.
function scheduleContinuation(mission, { kind, stepId = "", text, allowRunning = false }) {
  const intents = mission.continuations ||= [];
  const existing = intents.find(item => item.step_id === stepId && isCurrentContinuation(mission, item));
  if (existing) return existing;
  const intent = {
    request_id: `mission-${kind}-${randomUUID()}`, kind,
    generation: mission.generation || 0,
    step_id: stepId,
    attempt: mission.steps.find(step => step.id === stepId)?.attempt || 0,
    ...(allowRunning && { allow_running: true }),
    text: text.slice(0, 12000), created_at: mission.updated_at, failures: 0,
  };
  if (!isCurrentContinuation(mission, intent)) return null;
  intents.push(intent);
  return intent;
}

module.exports = { isCurrentContinuation, pruneContinuations, scheduleContinuation };
