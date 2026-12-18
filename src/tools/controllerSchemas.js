"use strict";
const { INTERNAL_WORKER_AGENT_PATTERN } = require("../runtime/contracts/agentMode");

const string = { type: "string", minLength: 1 };
const command = { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,100}$" };
const strings = { type: "array", items: string, maxItems: 100 };
const checks = { type: "array", maxItems: 20, items: { anyOf: [string, { type: "object", properties: { command: string, cwd: string, timeout_ms: { type: "integer", minimum: 1000 } }, required: ["command"] }] } };
const missionStep = {
  type: "object",
  properties: {
    id: string, title: string, objective: string, depends_on: strings, acceptance_criteria: strings,
    verify_commands: checks, gate: { type: "boolean" }, max_retries: { type: "integer", minimum: 0, maximum: 10 },
    execution: { type: "string", enum: ["main", "worker", "integrate"], description: "main is direct or manual. worker assigns one internal worker automatically. integrate is final acceptance by the owner. Worker and integration steps require acceptance_criteria." },
    write_scope: { ...strings, maxItems: 50, description: "Literal relative files or directories owned by this step. Required for a writing worker. Avoid overlapping paths." },
    read_only: { type: "boolean", description: "Use for research without file edits instead of write_scope." },
    agent: { type: "string", pattern: INTERNAL_WORKER_AGENT_PATTERN },
    delivery_mode: { type: "string", enum: ["required", "alternatives"], description: "Every report is required by default. alternatives is restricted to manual read-only exploration." },
    notes: string, assignee: string,
  },
};
const schema = (name, description, required, properties) => Object.freeze({ name, description, schema_version: "1.0",
  allowed_tiers: ["controller"], input_schema: { type: "object", required, properties, additionalProperties: false },
  output_schema: { type: "object" } });
const CONTROLLER_TOOL_SCHEMAS = Object.freeze({
  delegate_task: schema("delegate_task", "Assign work with a stable command_id. To create a worker, OMIT target and optionally pass agent (defaults to the configured default worker engine) and nickname. To reuse an active worker, pass its concrete subscriber ID or unique registered nickname in target. Optionally bind mission_id and step_id so worker completion drives the mission automatically. Returns queue persistence, not completion.",
    ["command_id", "objective"], { command_id: command, title: { ...string, description: "Short human-readable task name in the user’s language, e.g. 合成海岸场景. Shown in chat." }, objective: string,
      target: { ...string, description: "Optional EXISTING active worker subscriber ID or unique registered nickname. Omit when creating a worker." },
      agent: { type: "string", pattern: INTERNAL_WORKER_AGENT_PATTERN, description: "Optional internal worker engine to create when target is omitted (codex, claude, ucode, agy, or acp:<id>). Omit to use the configured default worker engine; independent of the main model provider." },
      nickname: { ...string, description: "Optional name for a NEW worker; it is not an existing target." }, acceptance_criteria: strings,
      mission_id: { ...string, description: "Optional Mission ID to link this delegated task to." },
      step_id: { ...string, description: "Optional Mission step ID to link this delegated task to." },
      replaces_task_id: { ...string, description: "Identify the missing delivery this retry replaces when several were rejected." } }),
  read_task_reports: schema("read_task_reports", "Read delegated task ownership, delivery and report status. A terminal report still requires validation and acceptance.", [], { task_id: string }),
  accept_task: schema("accept_task", "Accept or reject an unreviewed terminal worker report. Acceptance requires a completed worker report and a clear reason; for code changes include successful verification toolCallIds in evidence when applicable. Pass defer_step_verify=true when accepting an intermediate or review/audit worker report whose findings still require code fixes before verifying or gating the Mission step.",
    ["task_id", "outcome", "reason"], { task_id: string, outcome: { type: "string", enum: ["accepted", "rejected"] }, reason: string, evidence: strings,
      defer_step_verify: { type: "boolean", description: "Optional: when accepting a worker report (e.g. a review/audit report with fixable code blockers), keep the Mission step running without auto-running verify_step or entering a gate yet." } }),
  resume_agents: schema("resume_agents", "Inspect recoverable worker sessions or resume a selected worker through the project host.",
    ["operation"], { operation: { type: "string", enum: ["inspect", "resume"] }, target: string, command_id: command }),
  manage_group: schema("manage_group", "Validate, start, stop or inspect project groups through the daemon group service. Use command_id for mutations.",
    ["operation"], { operation: { type: "string", enum: ["validate", "start", "stop", "status"] }, command_id: command, target: string, group_id: string }),
  manage_mission: schema("manage_mission", "Coordinate a durable project Mission. create dispatches ready execution=worker steps automatically. Add a dependent execution=integrate step for writing workers. advance picks up eligible worker steps. replan uses a current expected_revision and reason to invalidate the changed step and affected dependents while retaining unrelated results and retry counts. Only the user can resolve a blocker.",
    ["operation"], {
      operation: { type: "string", enum: ["create", "list", "get", "status", "advance", "replan", "update_step", "verify_step", "pause", "resume", "cancel"] },
      command_id: command,
      mission_id: string,
      title: string,
      goal: string,
      autonomy_mode: { type: "string", enum: ["continuous", "step_confirm"] },
      group_id: string,
      heartbeat_id: string,
      worktree_note: string,
      include_completed: { type: "boolean" },
      status: { type: "string", enum: ["active", "paused", "completed", "cancelled", "ready", "running", "needs_you", "done", "failed"], description: "Target step status for update_step (ready|running|needs_you|done|failed) or mission status filter for list (active|paused|needs_you|completed|failed|cancelled). Use 'needs_you' with blocker_reason whenever a step is blocked on a user or architectural decision." },
      step_id: string,
      assignee: string,
      expected_revision: { type: "integer", minimum: 0 },
      max_workers: { type: "integer", minimum: 1, maximum: 2 },
      recheck_steps: { ...strings, description: "replan only. Add steps newly dependent on the changed step, such as a UI using a revised API." },
      resolved_task_ids: { ...strings, description: "verify_step only. For direct owner repairs list every resolved rejected task ID with a summary of the fix." },
      evidence: { ...strings, description: "Successful tool call IDs for the current version when integration has no executable checks." },
      objective: string,
      summary: string,
      notes: string,
      reason: string,
      note: string,
      cwd: string,
      gate: { type: "boolean" },
      max_retries: { type: "integer", minimum: 0, maximum: 10 },
      blocker_reason: string,
      auto_wake: { type: "boolean" },
      verify_commands: checks,
      acceptance_criteria: strings,
      steps: { type: "array", maxItems: 50, items: missionStep },
      add_steps: { type: "array", maxItems: 30, items: missionStep },
    }),
});

module.exports = { CONTROLLER_TOOL_SCHEMAS };
