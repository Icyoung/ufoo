"use strict";

const { createHash } = require("crypto");
const { isInternalAgentMeta, normalizeInternalAgentType } = require("../contracts/agentMode");
const { overlaps, requireCapacity } = require("../../coordination/missions/plan");

function selectWorker({ mission, step, agent, agents, tasks, reserved }) {
  const active = new Set(tasks.filter(task => !["accepted", "rejected", "failed", "withdrawn"].includes(task.status)).map(task => task.workerId));
  const engine = normalizeInternalAgentType(agent);
  const eligible = agents.filter(item => isInternalAgentMeta(item) && !item.group_id && !item.worktree_root
    && normalizeInternalAgentType(item.agent_type || item.id.split(":")[0]) === engine
    && ["idle", "ready", "waiting"].includes(item.activity_state)
    && item.id !== step.reassignment?.worker_id && !reserved.has(item.id) && !active.has(item.id));
  const score = item => {
    const history = tasks.filter(task => task.workerId === item.id && task.parentSessionId === mission.owner_session_id);
    // Only reuse a worker previously entrusted to this conversation. Idle
    // workers in another user's session, Group or external client stay theirs.
    if (!history.length || ["failed", "withdrawn"].includes(history.at(-1).status)) return -1;
    if (item.id === step.assignee) return 4;
    if (history.some(task => overlaps(step.write_scope, task.handoff?.write_scope))) return 3;
    if (history.some(task => task.missionId === mission.id)) return 2;
    return 1;
  };
  return eligible.map(item => ({ id: item.id, score: score(item) })).filter(row => row.score > 0)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))[0]?.id || "";
}

// Only invoked within an authorized controller tool. Recovery and UI controls
// send the owner an intent; neither can launch a worker by reading a plan file.
async function dispatchReady({ mission, context, authorize, getAgents, defaultAgent }) {
  if (mission.owner_session_id !== context.sessionId || mission.status !== "active") return [];
  const manager = context.agentManagement;
  const candidates = mission.steps.filter(step => step.execution === "worker" && step.status === "ready");
  if (!candidates.length || !manager) return [];
  const tasks = Object.values(manager.snapshot().tasks);
  const agents = getAgents();
  const reserved = new Set();
  const selected = [];
  for (const step of candidates) {
    try {
      requireCapacity(mission, step);
    } catch (err) {
      if (["worker_limit", "write_conflict", "already_assigned", "replan_pending"].includes(err.code)) continue;
      throw err;
    }
    if (selected.some(other => overlaps(step.write_scope, other.write_scope))) continue;
    selected.push(step);
    if (selected.length >= (mission.max_workers || 2)) break;
  }

  return Promise.all(selected.map(async step => {
    const agent = step.agent || step.reassignment?.agent || defaultAgent;
    const target = selectWorker({ mission, step, agent, agents, tasks, reserved });
    if (target) reserved.add(target);
    const key = [mission.id, mission.generation || 0, step.id, step.attempt || 0];
    const command_id = "mission-" + createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 32);
    const request = {
      command_id, mission_id: mission.id, step_id: step.id, title: step.title, objective: step.objective,
      acceptance_criteria: step.acceptance_criteria, ...(target ? { target } : { agent }),
    };
    const permissions = ["agents.manage", ...(step.read_only ? [] : ["workspace.write"])];
    try {
      if (await authorize({ name: "delegate_task", permissions, args: request, context }) !== true) {
        return { step_id: step.id, ok: false, code: "authorization_required" };
      }
      const result = await manager.delegate(request, { ...context,
        managedAssignment: true, recoveryTaskId: step.reassignment?.task_id,
        missionGeneration: mission.generation || 0, missionAttempt: step.attempt || 0 });
      return { step_id: step.id, ok: result.ok, ...(result.ok
        ? { task_id: result.task.taskId, worker_id: result.task.workerId, status: result.task.status }
        : { code: result.code, error: result.error }) };
    } catch (err) {
      return { step_id: step.id, ok: false, code: err.code || "dispatch_interrupted", error: err.message };
    }
  }));
}

module.exports = { dispatchReady, selectWorker };
