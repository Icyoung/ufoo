"use strict";

const { randomUUID } = require("crypto");
const { deliveryDigest } = require("./deliveries");
const { validateAssignments } = require("./plan");
const {
  isTerminalStepStatus,
  asTrimmed,
} = require("./schema");

function validateStepDag(steps = []) {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw Object.assign(new Error("mission requires at least one step"), { code: "invalid_arguments" });
  }
  const byId = new Map();
  for (const step of steps) {
    const id = asTrimmed(step && step.id);
    if (!id) {
      throw Object.assign(new Error("every mission step requires an id"), { code: "invalid_arguments" });
    }
    if (byId.has(id)) {
      throw Object.assign(new Error(`duplicate mission step id: ${id}`), { code: "invalid_arguments" });
    }
    byId.set(id, step);
  }
  for (const step of steps) {
    for (const dep of step.depends_on || []) {
      if (dep === step.id) {
        throw Object.assign(new Error(`mission step cannot depend on itself: ${step.id}`), { code: "invalid_dag" });
      }
      if (!byId.has(dep)) {
        throw Object.assign(new Error(`mission step ${step.id} depends on unknown step: ${dep}`), { code: "invalid_dag" });
      }
    }
  }
  // 3-color DFS cycle detection: 0 = unvisited, 1 = visiting, 2 = visited
  const color = new Map();
  const visit = (id) => {
    const state = color.get(id) || 0;
    if (state === 1) {
      throw Object.assign(new Error(`cyclic dependency detected involving step: ${id}`), { code: "invalid_dag" });
    }
    if (state === 2) return;
    color.set(id, 1);
    const step = byId.get(id);
    for (const dep of step.depends_on || []) visit(dep);
    color.set(id, 2);
  };
  for (const id of byId.keys()) visit(id);
  validateAssignments(steps);
  return true;
}

function computeProgress(steps = []) {
  const counts = {
    total: steps.length,
    done: 0,
    skipped: 0,
    dispatching: 0,
    queued: 0,
    running: 0,
    verifying: 0,
    ready: 0,
    needs_you: 0,
    failed: 0,
    pending: 0,
  };
  for (const step of steps) {
    const st = asTrimmed(step?.status) || "pending";
    if (Object.prototype.hasOwnProperty.call(counts, st)) counts[st] += 1;
    else counts.pending += 1;
  }
  counts.completed_count = counts.done + counts.skipped;
  return counts;
}

function getReadySteps(mission) {
  const steps = Array.isArray(mission?.steps) ? mission.steps : [];
  return steps.filter((step) => step.status === "ready");
}

function dependenciesSatisfied(steps, step) {
  return (step.depends_on || []).every(id => isTerminalStepStatus(steps.find(dep => dep.id === id)?.status));
}

function recomputeMissionState(mission, nowIso = new Date().toISOString()) {
  if (!mission || typeof mission !== "object") return { mission, newlyReadyStepIds: [] };
  const steps = Array.isArray(mission.steps) ? mission.steps : [];
  validateStepDag(steps);
  const newlyReadyStepIds = [];

  for (const step of steps) {
    // Normalize legacy/hallucinated "blocked" status into canonical "needs_you" so missions can never deadlock silently as active.
    if (["blocked", "waiting_user", "needs_approval"].includes(asTrimmed(step.status).toLowerCase())) {
      step.status = "needs_you";
      if (!step.blocker) {
        step.blocker = {
          kind: "manual_escalation",
          step_id: step.id,
          step_title: step.title || step.id,
          reason: asTrimmed(step.summary || step.notes) || `Step "${step.title || step.id}" is blocked and requires user decision.`,
          created_at: nowIso,
        };
      }
      step.updated_at = nowIso;
    }
    if (step.status === "needs_you" && step.blocker && !step.blocker.id) step.blocker.id = randomUUID();
    if (["cancelled", "paused"].includes(mission.status) || step.status !== "pending") continue;
    if (dependenciesSatisfied(steps, step)) {
      step.status = "ready";
      step.updated_at = nowIso;
      newlyReadyStepIds.push(step.id);
    }
  }

  const progress = computeProgress(steps);
  mission.progress = progress;
  mission.updated_at = nowIso;

  if (mission.status === "cancelled" || mission.status === "paused") {
    return { mission, newlyReadyStepIds };
  }

  const blockedStep = steps.find((step) => step.status === "needs_you") || null;
  if (blockedStep) {
    mission.status = "needs_you";
    mission.blocker = { ...blockedStep.blocker, step_id: blockedStep.id };
    return { mission, newlyReadyStepIds };
  }

  // Clear stale blocker once no step is needs_you
  mission.blocker = null;

  if (progress.total > 0 && progress.completed_count === progress.total) {
    mission.status = "completed";
    if (!mission.completed_at) mission.completed_at = nowIso;
    return { mission, newlyReadyStepIds };
  }

  const hasWorkInFlightOrReady = progress.running + progress.verifying + progress.ready + progress.dispatching + progress.queued > 0;
  if (!hasWorkInFlightOrReady && progress.failed > 0) {
    mission.status = "failed";
    return { mission, newlyReadyStepIds };
  }

  mission.status = "active";
  mission.completed_at = "";
  return { mission, newlyReadyStepIds };
}

function verificationOutcome(step) {
  if (step.stale_input) return "stale";
  const result = step.last_verify_result;
  if (!result || (result.attempt || 0) !== (step.attempt || 0)) return "not_run";
  if (result.outcome === "unknown") return "unknown";
  // Earlier records could set ok=true even when there were no commands.
  if (!(result.command_count > 0 || result.results?.length)) return "not_run";
  if (typeof result.ok !== "boolean") return "unknown";
  return result.ok ? "passed" : "failed";
}

function buildMissionDigest(mission) {
  if (!mission || typeof mission !== "object") return null;
  const steps = Array.isArray(mission.steps) ? mission.steps : [];
  const progress = mission.progress || computeProgress(steps);
  return {
    id: mission.id,
    title: mission.title,
    goal: mission.goal,
    status: mission.status,
    revision: mission.revision || 0,
    generation: mission.generation || 0,
    autonomy_mode: mission.autonomy_mode || "continuous",
    max_workers: mission.max_workers || 2,
    pending_wakes: mission.continuations?.length || 0,
    wake_retrying: Boolean(mission.continuations?.some(item => item.failures > 0)),
    owner_session_id: mission.owner_session_id || "main-default",
    group_id: mission.group_id || "",
    heartbeat_id: mission.heartbeat_id || "",
    progress: `${progress.completed_count}/${progress.total}`,
    counts: progress,
    blocker: mission.blocker || null,
    updated_at: mission.updated_at || "",
    steps: steps.map((step) => ({
      id: step.id,
      title: step.title,
      status: step.status,
      attempt: step.attempt || 0,
      ...(mission.pending_replan?.affected.includes(step.id) && { replan_pending: mission.pending_replan.reason }),
      ...(step.execution && step.execution !== "main" && { execution: step.execution }),
      ...(step.write_scope?.length && { write_scope: step.write_scope }),
      ...(step.read_only && { read_only: true }),
      ...(step.acceptance_criteria?.length && { acceptance_criteria: step.acceptance_criteria.slice(0, 8) }),
      ...(step.version && { version: step.version }),
      depends_on: step.depends_on || [],
      assignee: step.assignee || "",
      delegated_task_id: step.delegated_task_id || "",
      ...deliveryDigest(step, mission.generation || 0),
      retry: `${Math.min(step.retry_count || 0, step.max_retries ?? 2)}/${step.max_retries ?? 2}`,
      gate: Boolean(step.gate),
      has_verify: Array.isArray(step.verify_commands) && step.verify_commands.length > 0,
      verification: verificationOutcome(step),
      ...(step.pending_verification && { pending_verification: true }),
      ...(step.last_verify_result?.results?.length && {
        checks: step.last_verify_result.results.slice(0, 20).map(item => ({
          command: item.command?.slice(0, 240) || "", ok: item.ok, exit: item.exitCode,
        })),
      }),
      ...(step.evidence?.length && { evidence: step.evidence.slice(0, 10) }),
      ...(step.stale_input && { stale_input: step.stale_input }),
      ...(step.summary ? { summary: step.summary.slice(0, 200) } : {}),
      ...(step.blocker ? { blocker: step.blocker } : {}),
    })),
  };
}

function buildActiveMissionsContext(missions = [], { maxMissions = 5, missionId, ownerSessionId } = {}) {
  const priority = { needs_you: 0, active: 1, paused: 2 };
  return (Array.isArray(missions) ? missions : [])
    .filter((mission) => ["active", "needs_you", "paused"].includes(mission?.status))
    .sort((a, b) => {
      const focus = missionId && Number(b.id === missionId) - Number(a.id === missionId);
      if (focus) return focus;
      const owner = ownerSessionId && Number((b.owner_session_id || "main-default") === ownerSessionId)
        - Number((a.owner_session_id || "main-default") === ownerSessionId);
      if (owner) return owner;
      const pa = priority[a.status] ?? 9;
      const pb = priority[b.status] ?? 9;
      if (pa !== pb) return pa - pb;
      return String(b.updated_at || "").localeCompare(String(a.updated_at || ""));
    })
    .slice(0, maxMissions)
    .map((mission) => buildMissionDigest(mission));
}

module.exports = {
  validateStepDag,
  computeProgress,
  getReadySteps,
  dependenciesSatisfied,
  recomputeMissionState,
  verificationOutcome,
  buildMissionDigest,
  buildActiveMissionsContext,
};
