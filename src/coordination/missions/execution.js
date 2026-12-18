"use strict";

const { readMission, mutateMission } = require("./store");
const { requireRunnableStep, rejectTransition } = require("./transitions");
const { pendingDeliveries, reflectTransport } = require("./deliveries");
const { snapshotInputs } = require("./versions");

// The report channel is asynchronous. Fence a replayed queue event here,
// before telling the controller about the start or invoking any worker tool.
function claimExecution(root, binding, { workerId, taskId, executionId }) {
  try {
    mutateMission(root, binding.missionId, (doc, now) => {
      const step = requireRunnableStep(doc, binding.stepId, binding.missionGeneration || 0, binding.missionAttempt || 0);
      const entry = pendingDeliveries(step, doc.generation).find(item => item.task_id === taskId);
      if (!entry || entry.worker_id !== workerId || (binding.taskId && binding.taskId !== taskId)
          || step.decided_task_ids?.includes(taskId)) {
        rejectTransition("stale_mission", "This task has no current assignment to this worker");
      }
      if (entry.execution_id || entry.phase === "reported") {
        rejectTransition("duplicate_execution", "This assignment has already been claimed");
      }
      if (doc.pending_replan?.affected.includes(step.id) || !["planning", "queued", "delivered", "running"].includes(entry.phase)) {
        rejectTransition("stale_mission", "This assignment is no longer executable");
      }
      if (entry.versions) {
        const versions = snapshotInputs(root, doc, step);
        if (JSON.stringify(versions) !== JSON.stringify(entry.versions)) {
          rejectTransition("stale_input", "Assigned files changed after dispatch");
        }
      }
      entry.execution_id = executionId;
      entry.phase = "running";
      entry.started_at = entry.updated_at = now;
      reflectTransport(step, doc.generation, now);
    }, { eventType: "mission.worker_started", eventMeta: { step_id: binding.stepId, task_id: taskId, worker_id: workerId } });
    return { ok: true };
  } catch (err) {
    // I/O and lock errors must propagate so the runner restores the queue claim.
    if (["stale_input", "invalid_write_scope"].includes(err.code)) return { ok: false, code: "stale_input" };
    if (err.code === "duplicate_execution") return { ok: false, code: err.code };
    if (!["invalid_mission_state", "mission_not_found", "invalid_arguments", "stale_attempt", "dependencies_pending",
      "step_not_found", "verification_in_progress", "invalid_step_state", "stale_mission"].includes(err.code)) throw err;
    return { ok: false, code: "stale_mission" };
  }
}

function executionState(root, binding, taskId, executionId) {
  const doc = readMission(root, binding.missionId);
  if (!doc) return "blocked";
  if ((doc.generation || 0) !== (binding.missionGeneration || 0) || ["cancelled", "completed", "failed"].includes(doc.status)) {
    return "retired";
  }
  if (binding.stepId) {
    const step = doc.steps.find(item => item.id === binding.stepId);
    if (!step || doc.pending_replan?.affected.includes(step.id) || (binding.missionAttempt || 0) !== (step.attempt || 0)
        || !pendingDeliveries(step, doc.generation).some(item => item.task_id === taskId
          && item.phase === "running" && item.execution_id === executionId)) return "retired";
    if (step.status !== "running") return "blocked";
  }
  return doc.status === "active" ? "current" : "blocked";
}

module.exports = { claimExecution, executionState };
