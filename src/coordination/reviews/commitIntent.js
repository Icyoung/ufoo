"use strict";

const { listMissions } = require("../missions");
const { loadConfig } = require("../../config");
const { createRuntimeStore } = require("../../agents/runtime/context/runtimeStore");
const { hash, safeText } = require("./commitSafety");

// Re-use the runtime journal's stamp cache throughout the review. Project only
// accepted user inputs, never worker reports, cron wakes or past tool output.
function readCommitIntent(projectRoot, cache = {}) {
  const config = loadConfig(projectRoot);
  const sessionId = String(config.agentConversationId || "main-default").trim();
  if (!cache.store || cache.sessionId !== sessionId || cache.projectRoot !== projectRoot) {
    cache.store = createRuntimeStore({ workspaceRoot: projectRoot, namespace: "main", sessionId });
    Object.assign(cache, { sessionId, projectRoot });
  }
  const tasks = cache.store.events({ types: ["request.accepted", "request.steered"] }).filter(({ request: item }) =>
    item?.text?.trim() && !item.runtimeEvent && !item.report && !item.parentTaskRunId && !item.taskId
    && (!item.requestMeta?.source || item.requestMeta.source === "chat-dialog"));
  const available = listMissions(projectRoot).filter(item =>
    item.owner_session_id === sessionId && item.status !== "cancelled");
  const current = available.filter(item => item.status !== "completed");
  const selected = available.find(item => item.owner_task_run_id && item.owner_task_run_id === tasks.at(-1)?.taskRunId)
    || (current.length === 1 ? current[0] : null);
  const owner = selected && tasks.find(task => task.taskRunId === selected.owner_task_run_id);
  const prompts = tasks.filter(task => !owner || task.sequence >= owner.sequence).slice(-3);
  if (owner && !prompts.includes(owner)) prompts.unshift(owner);
  const mission = selected ? {
    id: selected.id, title: safeText(selected.title), goal: safeText(selected.goal),
    steps: selected.steps.map(step => ({
      objective: safeText(step.objective),
      acceptance: (step.acceptance_criteria || []).map(safeText),
      paths: (step.write_scope || []).map(safeText),
    })),
  } : null;
  const context = { mission, prompts: prompts.map(task => safeText(task.request.text.trim())).filter(text => text !== "[REDACTED]") };
  const version = hash(JSON.stringify([sessionId, context, selected?.generation, prompts.map(task => task.taskRunId)]));
  return { ...context, version, sessionId, mode: config.changeReviewMode || "ask" };
}

module.exports = { readCommitIntent };
