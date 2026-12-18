"use strict";

const { CONTROLLER_TOOL_SCHEMAS } = require("../controllerSchemas");
const { createToolDefinition, CALLER_TIERS, TOOL_TIERS } = require("../types");
const { assertControllerTier, buildToolError } = require("../handlers/common");

const ports = {
  delegate_task: "agentManagement", read_task_reports: "agentManagement", accept_task: "agentManagement",
  resume_agents: "agentLifecycle", manage_group: "groups", manage_mission: "missions",
};
async function execute(name, ctx, args) {
  assertControllerTier(ctx, name);
  const port = ctx[ports[name]];
  if (!port) throw buildToolError("tool_unavailable", `${name} requires a project host port`);
  if (name === "delegate_task") return port.delegate(args, ctx);
  if (name === "read_task_reports") {
    const tasks = Object.values(port.snapshot().tasks);
    return { ok: true, tasks: (args.task_id ? tasks.filter((task) => task.taskId === args.task_id) : tasks).slice(-100) };
  }
  if (name === "accept_task") {
    const result = port.accept(args, { ...ctx, deferMissionHook: Boolean(ctx.missions) });
    if (result?.ok && ctx.missions && typeof ctx.missions.onDelegatedTaskDecision === "function") {
      const missionOutcome = await ctx.missions.onDelegatedTaskDecision({
        task: result.task,
        outcome: args.outcome,
        reason: args.reason,
        evidence: args.evidence,
        deferStepVerify: args.defer_step_verify === true,
        context: ctx,
      });
      if (missionOutcome?.matched) {
        return {
          ...result,
          mission: missionOutcome.digest || null,
          mission_decision: missionOutcome.decision || "",
          ...(missionOutcome.dispatches && { dispatches: missionOutcome.dispatches }),
          ...(missionOutcome.stale_step_id && { stale_step_id: missionOutcome.stale_step_id, warning: missionOutcome.error }),
          ...(missionOutcome.verify_result ? { verify_result: missionOutcome.verify_result } : {}),
          ...(missionOutcome.blocker ? { blocker: missionOutcome.blocker } : {}),
        };
      }
    }
    return result;
  }
  if (name === "manage_mission") {
    const op = String(args.operation || "").trim().toLowerCase();
    if (op === "resolve_blocker") return { ok: false, code: "human_decision_required", error: "Use the approval inbox or /mission for user decisions" };
    if (op === "create" && args.command_id && ctx.agentManagement?.commands) {
      const cid = ctx.requestId
        ? `mission-${require("crypto").createHash("sha256").update(`${ctx.requestId}:${args.command_id}`).digest("hex").slice(0, 32)}`
        : args.command_id;
      return ctx.agentManagement.commands.execute({ commandId: cid, kind: name, args }, () => port.handleOperation(args, ctx));
    }
    return port.handleOperation(args, ctx);
  }
  const commandId = ctx.requestId ? `coord-${require("crypto").createHash("sha256").update(`${ctx.requestId}:${args.command_id}`).digest("hex").slice(0, 32)}` : args.command_id;
  if (name === "resume_agents") {
    if (args.operation === "inspect") return port.inspect(args.target || "");
    return ctx.agentManagement.commands.execute({ commandId, kind: name, args }, () => port.resume(args.target || ""));
  }
  if (args.operation === "validate") return port.validateTemplateTarget(args.target || "");
  if (args.operation === "status") return port.getStatus({ group_id: args.group_id || "" });
  return ctx.agentManagement.commands.execute({ commandId, kind: name, args }, () => args.operation === "start"
    ? port.runGroup({ alias: args.target, ...(ctx.internalAgentsOnly ? { internal_only: true } : {}), instance: args.group_id || `group-${require("crypto").createHash("sha256").update(commandId).digest("hex").slice(0, 16)}` }) : port.stopGroup({ group_id: args.group_id }));
}

module.exports = Object.values(CONTROLLER_TOOL_SCHEMAS).map((schema) => createToolDefinition({
  name: schema.name, description: schema.description, inputSchema: schema.input_schema, outputSchema: schema.output_schema,
  schemaVersion: schema.schema_version, tier: TOOL_TIERS.TIER_2, allowedCallerTiers: [CALLER_TIERS.CONTROLLER],
  requiredPorts: [ports[schema.name], ...(["resume_agents", "manage_group"].includes(schema.name) ? ["agentManagement"] : [])],
  handler: (ctx, args) => execute(schema.name, ctx, args),
}));
