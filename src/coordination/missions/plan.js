"use strict";

const { INTERNAL_WORKER_AGENT_PATTERN } = require("../../runtime/contracts/agentMode");
const { pendingDeliveries, missingDeliveries } = require("./deliveries");

function invalid(message, code = "invalid_arguments") {
  throw Object.assign(new Error(message), { code });
}

function normalizeScope(scope) {
  if (scope === undefined) return [];
  if (!Array.isArray(scope) || scope.length > 50) invalid("write_scope must list up to 50 files or directories");
  return Array.from(new Set(scope.map(item => {
    const name = typeof item === "string" ? item.trim().replace(/^\.\//, "").replace(/\/$/, "") : "";
    if (!name || /[\\:*?"<>|\x00-\x1f[\]{}]/u.test(name)
        || name.split("/").some(part => ["", ".", "..", ".git", ".ufoo"].includes(part.toLowerCase()))) {
      invalid("Use literal project-relative file or directory names in write_scope");
    }
    return name;
  })));
}

function normalizeAssignment(raw) {
  const execution = raw.execution || "main";
  if (!["main", "worker", "integrate"].includes(execution)) invalid("Unknown step execution mode");
  const write_scope = normalizeScope(raw.write_scope);
  const read_only = raw.read_only === true;
  const agent = String(raw.agent || "").trim();
  if (agent && !new RegExp(INTERNAL_WORKER_AGENT_PATTERN).test(agent)) invalid("Unknown worker engine");
  if (read_only && write_scope.length) invalid("read_only and write_scope cannot both be set");
  if (execution === "worker" && !read_only && !write_scope.length) invalid("A worker step requires write_scope or read_only=true");
  if (raw.delivery_mode !== undefined && !["required", "alternatives"].includes(raw.delivery_mode)) invalid("Unknown delivery mode");
  if (raw.delivery_mode === "alternatives" && (write_scope.length || execution === "worker" || !read_only)) {
    invalid("Alternative reports are for read-only manual exploration only");
  }
  return { execution, write_scope, read_only, ...(agent && { agent }) };
}

function affectedSteps(steps, ids) {
  const affected = new Set(ids);
  let previous;
  do {
    previous = affected.size;
    for (const step of steps) if (step.depends_on?.some(dep => affected.has(dep))) affected.add(step.id);
  } while (affected.size > previous);
  return affected;
}

function validateAssignments(steps) {
  for (const step of steps) {
    if (!["worker", "integrate"].includes(step.execution)) continue;
    if (!step.acceptance_criteria?.length) invalid(`${step.id} needs explicit acceptance_criteria`);
    if (step.execution === "worker" && step.write_scope.length) {
      const downstream = affectedSteps(steps, [step.id]);
      if (!steps.some(item => item.execution === "integrate" && downstream.has(item.id))) {
        invalid(`Add a main-owned execution=integrate step depending on ${step.id} for final acceptance`);
      }
    }
  }
}

function overlaps(a = [], b = []) {
  const fold = name => name.normalize("NFC").toLowerCase() + "/";
  return a.some(first => b.some(second => fold(first).startsWith(fold(second)) || fold(second).startsWith(fold(first))));
}

function requireCapacity(doc, step, taskId, others = []) {
  if (doc.pending_replan?.affected.includes(step.id)) invalid("Waiting for the previous assignment to settle", "replan_pending");
  if (step.execution === "integrate") invalid("Integration belongs to the main agent", "owner_required");
  if (step.reassignment && taskId && taskId !== step.reassignment.task_id) {
    invalid("Use advance to resume the original task", "reassignment_required");
  }
  const pending = pendingDeliveries(step, doc.generation);
  if (pending.some(item => item.task_id === taskId)) return;
  const managed = doc.steps.some(item => item.execution === "worker");
  if (step.execution === "worker" && (step.status !== "ready" || pending.length)) {
    invalid("This worker step already has an owner", "already_assigned");
  }
  if (managed) {
    const count = doc.steps.reduce((total, item) => total + pendingDeliveries(item, doc.generation).length, 0);
    if (count >= (doc.max_workers || 2)) invalid("Wait for another delivery to settle", "worker_limit");
  }
  requireAvailableScope(doc, step, others);
}

function requireAvailableScope(doc, step, others = []) {
  if (!step.write_scope?.length) return;
  for (const other of [doc, ...others]) {
    for (const item of other.steps) {
      if (other.id === doc.id && item.id === step.id && !pendingDeliveries(step, doc.generation).length) continue;
      if (!["dispatching", "queued", "running", "verifying", "needs_you"].includes(item.status)) continue;
      if (overlaps(step.write_scope, item.write_scope)) {
        invalid(`Wait for ${other.id}/${item.id} to release its write scope`, "write_conflict");
      }
    }
  }
}

function buildHandoff(doc, step) {
  const inputs = doc.steps.filter(dep => step.depends_on.includes(dep.id)).map(dep => ({
    step: dep.id, attempt: dep.attempt || 0, status: dep.status, version: dep.version || "",
    summary: dep.summary?.slice(0, 600), checks: dep.last_verify_result?.outcome || "not_run",
    results: dep.last_verify_result?.results?.slice(0, 4).map(item => ({ command: item.command, ok: item.ok })),
  }));
  const rejected = missingDeliveries(step, doc.generation).map(item => ({
    task: item.task_id, owner: item.worker_id, reason: item.reason, previous: item.summary,
  }));
  const failed = step.last_verify_result?.results?.find(item => !item.ok);
  return {
    mission: doc.id, step: step.id, attempt: step.attempt || 0, goal: doc.goal.slice(0, 1200),
    ...(doc.worktree_note && { boundaries: doc.worktree_note.slice(0, 600) }),
    ...(step.read_only && { read_only: true }),
    ...(step.write_scope?.length && { write_scope: step.write_scope }),
    ...(step.notes && { notes: step.notes.slice(-800) }),
    ...(inputs.length && { inputs }),
    ...(step.reassignment && { takeover: { previous_worker: step.reassignment.worker_id,
      prior_attempt: step.reassignment.attempt, reason: step.reassignment.reason,
      instruction: "Review current files and accepted inputs. Complete only the remaining assigned work." } }),
    ...(rejected.length && { rejected }),
    ...(failed && { failure: { command: failed.command, exit: failed.exitCode, output: failed.excerpt?.slice(-1000) } }),
    ...(step.verify_commands?.length && { required_checks: step.verify_commands.map(item => item.command) }),
  };
}

module.exports = { normalizeAssignment, validateAssignments, requireCapacity, requireAvailableScope, affectedSteps, buildHandoff, overlaps };
