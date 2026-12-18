"use strict";

// Keep command receipts, trace internals and superseded handoffs in the
// durable journal. A task-specific read can still retrieve the full entry.
function summarizeAssignment(task) {
  const { taskId, workerId, title, objective, status, parentSessionId, missionId, stepId, missionGeneration,
    missionAttempt, acceptanceCriteria, requireEvidence, report, lastError, updatedAt, queuedAt } = task;
  return {
    taskId, workerId, title, status, parentSessionId, updatedAt: updatedAt || queuedAt,
    ...(missionId && { missionId, stepId, missionGeneration, missionAttempt }),
    ...(objective && { objective: objective.slice(0, 600) }),
    ...(task.handoff?.write_scope && { write_scope: task.handoff.write_scope }),
    ...(acceptanceCriteria?.length && { acceptanceCriteria }),
    ...(requireEvidence && { requireEvidence }),
    ...(report?.meta?.waitingForUser && { waitingForUser: true }),
    ...(report && { report: { phase: report.phase, ts: report.ts, summary: String(report.summary || "").slice(0, 600),
      error: String(report.error?.message || report.error || "").slice(0, 300) } }),
    ...(lastError && { lastError }),
    ...(task.acceptance && { acceptance: { outcome: task.acceptance.outcome, reason: task.acceptance.reason } }),
  };
}

// Projection for the main model only. The public tool and its journal keep
// the complete records. The full plan remains available via operation=get.
function presentCoordinationResult(response, args) {
  if (!response?.ok || !response.result) return response;
  const result = response.result;
  if (response.name === "read_task_reports" && !args?.task_id && Array.isArray(result.tasks)) {
    return { ...response, result: { ...result, tasks: result.tasks.map(summarizeAssignment) } };
  }
  if (response.name === "manage_mission" && result.mission && result.digest) {
    const { mission, digest, ...details } = result;
    return { ...response, result: { ...details, mission: args?.operation === "get" ? mission : digest } };
  }
  if (["accept_task", "delegate_task"].includes(response.name) && result.task) {
    return { ...response, result: { ...result, task: summarizeAssignment(result.task) } };
  }
  return response;
}

module.exports = { summarizeAssignment, presentCoordinationResult };
