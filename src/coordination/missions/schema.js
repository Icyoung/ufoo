"use strict";

const { randomUUID } = require("crypto");
const { normalizeAssignment } = require("./plan");

const MISSION_SCHEMA_VERSION = 1;

const MISSION_STATUSES = Object.freeze([
  "active",
  "paused",
  "needs_you",
  "completed",
  "failed",
  "cancelled",
]);

const STEP_STATUSES = Object.freeze([
  "pending",
  "ready",
  "dispatching",
  "queued",
  "running",
  "verifying",
  "needs_you",
  "done",
  "failed",
  "skipped",
]);

const AUTONOMY_MODES = Object.freeze([
  "continuous",
  "step_confirm",
]);

const TERMINAL_MISSION_STATUSES = new Set(["completed", "failed", "cancelled"]);
const TERMINAL_STEP_STATUSES = new Set(["done", "skipped"]);

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_VERIFY_TIMEOUT_MS = 120000;
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,80}$/;

function asTrimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

function isSafeId(value) {
  return SAFE_ID_RE.test(asTrimmed(value));
}

function isTerminalMissionStatus(status) {
  return TERMINAL_MISSION_STATUSES.has(asTrimmed(status).toLowerCase());
}

function isTerminalStepStatus(status) {
  return TERMINAL_STEP_STATUSES.has(asTrimmed(status).toLowerCase());
}

function normalizeAutonomyMode(value) {
  const mode = asTrimmed(value).toLowerCase();
  if (AUTONOMY_MODES.includes(mode)) return mode;
  return "continuous";
}

function normalizeMaxRetries(value, fallback = DEFAULT_MAX_RETRIES) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.min(parsed, 10);
}

function normalizeVerifyCommands(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (typeof item === "string") {
      const command = item.trim();
      if (command) {
        out.push({
          command,
          cwd: "",
          timeout_ms: DEFAULT_VERIFY_TIMEOUT_MS,
        });
      }
      continue;
    }
    if (item && typeof item === "object") {
      const command = asTrimmed(item.command || item.cmd);
      if (!command) continue;
      const timeout = Number.parseInt(item.timeout_ms ?? item.timeoutMs, 10);
      out.push({
        command,
        cwd: asTrimmed(item.cwd),
        timeout_ms: Number.isFinite(timeout) && timeout >= 1000
          ? Math.min(timeout, 600000)
          : DEFAULT_VERIFY_TIMEOUT_MS,
      });
    }
  }
  return out;
}

function normalizeStringList(list) {
  if (!Array.isArray(list)) return [];
  return Array.from(new Set(list.map((item) => asTrimmed(item)).filter(Boolean)));
}

function normalizeStepInput(raw = {}, index = 0) {
  if (!raw || typeof raw !== "object") {
    throw Object.assign(new Error(`step[${index}] must be an object`), { code: "invalid_arguments" });
  }
  const id = asTrimmed(raw.id) || `step-${index + 1}`;
  if (!isSafeId(id)) {
    throw Object.assign(new Error(`invalid step id: ${id}`), { code: "invalid_arguments" });
  }
  const title = asTrimmed(raw.title) || asTrimmed(raw.objective).slice(0, 64) || id;
  const objective = asTrimmed(raw.objective) || title;
  // Only the engine can grant progress, receipts or approvals. Existing
  // persisted steps are read as-is, never through this creation path.
  return {
    id,
    title,
    objective,
    ...normalizeAssignment(raw),
    status: "pending",
    depends_on: normalizeStringList(raw.depends_on || raw.dependsOn),
    assignee: asTrimmed(raw.assignee),
    delegated_task_id: "",
    delegated_task_ids: [],
    deliveries: [],
    delivery_mode: raw.delivery_mode === "alternatives" ? "alternatives" : "required",
    verify_commands: normalizeVerifyCommands(raw.verify_commands || raw.verifyCommands),
    acceptance_criteria: normalizeStringList(raw.acceptance_criteria || raw.acceptanceCriteria),
    max_retries: normalizeMaxRetries(raw.max_retries ?? raw.maxRetries, DEFAULT_MAX_RETRIES),
    retry_count: 0,
    attempt: 0,
    gate: raw.gate === true,
    summary: asTrimmed(raw.summary),
    notes: asTrimmed(raw.notes),
    last_verify_result: null,
    blocker: null,
    started_at: "",
    completed_at: "",
    updated_at: asTrimmed(raw.updated_at),
  };
}

function generateMissionId(title = "") {
  const slug = asTrimmed(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const suffix = randomUUID().replace(/-/g, "").slice(0, 8);
  return slug ? `m-${slug}-${suffix}` : `m-${suffix}`;
}

function normalizeMissionCreateInput(raw = {}, nowIso = new Date().toISOString()) {
  if (!raw || typeof raw !== "object") {
    throw Object.assign(new Error("mission input must be an object"), { code: "invalid_arguments" });
  }
  const title = asTrimmed(raw.title);
  const goal = asTrimmed(raw.goal || raw.objective || title);
  if (!goal) {
    throw Object.assign(new Error("mission requires goal or title"), { code: "invalid_arguments" });
  }
  const finalTitle = title || goal.split(/[。！？\n]/u)[0].slice(0, 64) || "Mission";
  const id = asTrimmed(raw.id || raw.mission_id) || generateMissionId(finalTitle);
  if (!isSafeId(id)) {
    throw Object.assign(new Error(`invalid mission id: ${id}`), { code: "invalid_arguments" });
  }
  const rawSteps = Array.isArray(raw.steps) && raw.steps.length > 0
    ? raw.steps
    : [{
      id: "step-1",
      title: finalTitle,
      objective: goal,
      verify_commands: raw.verify_commands || raw.verifyCommands || [],
      acceptance_criteria: raw.acceptance_criteria || raw.acceptanceCriteria || [],
      max_retries: raw.max_retries ?? raw.maxRetries,
      gate: raw.gate === true,
    }];

  const managed = rawSteps.some(step => step?.execution === "worker");
  const steps = rawSteps.map((step, idx) => ({
    ...normalizeStepInput(step, idx),
    ...(managed && { max_retries: Math.min(DEFAULT_MAX_RETRIES, normalizeMaxRetries(raw.max_retries ?? raw.maxRetries),
      normalizeMaxRetries(step?.max_retries ?? step?.maxRetries)) }),
    updated_at: nowIso,
  }));

  return {
    schema_version: MISSION_SCHEMA_VERSION,
    generation: 0,
    revision: 1,
    id,
    title: finalTitle,
    goal,
    max_workers: raw.max_workers === 1 ? 1 : 2,
    retry_limit: Math.min(DEFAULT_MAX_RETRIES, normalizeMaxRetries(raw.max_retries ?? raw.maxRetries)),
    coordinated: raw.auto_wake !== false && (managed || Boolean(raw.owner_task_run_id)),
    owner_task_run_id: asTrimmed(raw.owner_task_run_id),
    status: "active",
    autonomy_mode: normalizeAutonomyMode(raw.autonomy_mode || raw.autonomyMode),
    owner_session_id: asTrimmed(raw.owner_session_id || raw.ownerSessionId) || "main-default",
    group_id: asTrimmed(raw.group_id || raw.groupId),
    heartbeat_id: asTrimmed(raw.heartbeat_id || raw.heartbeatId),
    worktree_note: asTrimmed(raw.worktree_note || raw.worktreeNote),
    blocker: null,
    paused_reason: "",
    created_at: nowIso,
    updated_at: nowIso,
    completed_at: "",
    steps,
  };
}

module.exports = {
  MISSION_SCHEMA_VERSION,
  MISSION_STATUSES,
  STEP_STATUSES,
  AUTONOMY_MODES,
  DEFAULT_MAX_RETRIES,
  DEFAULT_VERIFY_TIMEOUT_MS,
  asTrimmed,
  isSafeId,
  isTerminalMissionStatus,
  isTerminalStepStatus,
  normalizeAutonomyMode,
  normalizeMaxRetries,
  normalizeVerifyCommands,
  normalizeStepInput,
  generateMissionId,
  normalizeMissionCreateInput,
};
