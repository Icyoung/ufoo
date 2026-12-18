"use strict";

// The task journal owns transport receipts. A step owns its acceptance decisions.
// A delivered message is neither a start report nor an accepted deliverable.
const IN_FLIGHT = new Set(["planning", "queued", "delivered", "running", "reported", "unknown"]);
const MISSING = new Set(["rejected", "not_sent"]);
const ORDER = ["planning", "queued", "delivered", "running", "reported"];

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function currentDeliveries(step, generation = 0) {
  return (step.deliveries || []).filter(item => (item.generation === generation || item.phase === "accepted" || MISSING.has(item.phase))
    && item.attempt >= (step.plan_attempt || 0) && !item.superseded_by);
}

function pendingDeliveries(step, generation) {
  return currentDeliveries(step, generation).filter(item => IN_FLIGHT.has(item.phase)
    && item.attempt === (step.attempt || 0));
}

function missingDeliveries(step, generation) {
  const current = currentDeliveries(step, generation);
  if (step.delivery_mode === "alternatives" && current.some(item => item.phase === "accepted")) return [];
  return current.filter(item => MISSING.has(item.phase));
}

function replacementFor(step, generation, requested = "") {
  const missing = missingDeliveries(step, generation);
  if (requested && !missing.some(item => item.task_id === requested)) {
    fail("stale_replacement", "The requested task no longer needs replacement on this step");
  }
  if (!requested && missing.length > 1 && step.delivery_mode !== "alternatives") {
    fail("replacement_required", "Choose the rejected task using replaces_task_id");
  }
  return missing.find(item => item.task_id === requested) || missing[0] || null;
}

function bindDelivery(step, { taskId, workerId, generation = 0, replaces = "", phase = "planning", nowIso }) {
  const entries = step.deliveries ||= [];
  const existing = entries.find(item => item.task_id === taskId);
  if (existing) {
    if (existing.phase === "reassigning" && step.reassignment?.task_id === taskId
        && existing.generation === generation && existing.attempt === step.attempt) {
      existing.phase = phase;
      existing.updated_at = nowIso;
      delete step.reassignment;
    }
    if (existing.generation !== generation || existing.attempt !== (step.attempt || 0)
        || existing.superseded_by || !IN_FLIGHT.has(existing.phase)) {
      fail("stale_attempt", "This task was already settled or belongs to a different attempt");
    }
    if (workerId && existing.worker_id && existing.worker_id !== workerId) {
      fail("invalid_target", "Cannot change the owner of a linked task");
    }
    if (workerId) existing.worker_id = workerId;
    return existing;
  }
  const prior = replacementFor(step, generation, replaces);
  if (prior) prior.superseded_by = taskId;
  const entry = {
    task_id: taskId, worker_id: workerId || "", generation, attempt: step.attempt || 0,
    phase, ...(prior && { replaces: prior.task_id }), updated_at: nowIso,
  };
  entries.push(entry);
  step.delegated_task_id = taskId;
  const ids = step.delegated_task_ids ||= [];
  if (!ids.includes(taskId)) ids.push(taskId);
  return entry;
}

function updateTransport(entry, phase, nowIso) {
  if (!IN_FLIGHT.has(entry.phase) || !ORDER.includes(phase) || ORDER.indexOf(phase) <= ORDER.indexOf(entry.phase)) return false;
  entry.phase = phase;
  entry.updated_at = nowIso;
  return true;
}

function reflectTransport(step, generation, nowIso) {
  const pending = pendingDeliveries(step, generation);
  if (!pending.length) return;
  if (pending.some(item => ["running", "reported"].includes(item.phase))) {
    step.status = "running";
    if (!step.started_at) step.started_at = nowIso;
  } else {
    step.status = pending.some(item => item.phase !== "planning") ? "queued" : "dispatching";
  }
  step.updated_at = nowIso;
}

function resolveByOwner(step, generation, resolvedIds, summary) {
  const missing = missingDeliveries(step, generation);
  if (!missing.length) return;
  const resolved = new Set(Array.isArray(resolvedIds) ? resolvedIds : []);
  if (!summary || missing.length !== resolved.size || missing.some(item => !resolved.has(item.task_id))) {
    fail("unresolved_deliveries", "Re-delegate missing work or identify every directly repaired task in resolved_task_ids and summarize the fix before verifying");
  }
  for (const item of missing) item.superseded_by = "main";
}

function deliveryDigest(step, generation) {
  const current = currentDeliveries(step, generation);
  if (!current.length) return {};
  const pending = pendingDeliveries(step, generation);
  const missing = missingDeliveries(step, generation);
  const accepted = current.filter(item => item.phase === "accepted");
  const recent = pending.find(item => item.phase === "reported") || pending[0]
    || current.find(item => item.phase === "reassigning") || missing[0] || accepted.at(-1);
  return {
    delivery: {
      phase: recent?.phase || "unknown",
      pending: pending.length,
      ...(pending.some(item => item.phase === "running" && item.waiting_for_user) && { waiting_for_user: true }),
      ...(recent?.withdrawals?.length && { previous_workers: recent.withdrawals.map(item => item.worker_id) }),
      accepted: accepted.length,
      missing: missing.map(item => ({ task_id: item.task_id, worker_id: item.worker_id, reason: item.reason?.slice(0, 300) || "" })),
      ...(recent?.summary && { summary: recent.summary.slice(0, 300) }),
      ...(recent?.evidence?.length && { evidence: recent.evidence.slice(0, 10) }),
    },
  };
}

module.exports = {
  currentDeliveries, pendingDeliveries, missingDeliveries, replacementFor, bindDelivery,
  updateTransport, reflectTransport, resolveByOwner, deliveryDigest,
};
