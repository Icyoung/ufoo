"use strict";

const EventBus = require("../../coordination/bus");
const { getToolDefinition, CALLER_TIERS } = require("../../tools");
const { dispatchMessageHandler } = require("../../tools/handlers/dispatchMessage");
const { ackBusHandler } = require("../../tools/handlers/ackBus");
const { isMetaActive } = require("../../coordination/bus/utils");
const { isInternalAgentMeta, normalizeInternalAgentType } = require("../../runtime/contracts/agentMode");

function normalizeObjectArgs(value) {
  if (!value) return {};
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof value === "object" ? value : {};
}

function normalizePositiveInt(value, fallback) {
  const num = Number.parseInt(value, 10);
  if (Number.isFinite(num) && num > 0) return num;
  return fallback;
}

function buildStructuredError(code, message, extra = {}) {
  return {
    code: String(code || "tool_error"),
    message: String(message || "tool execution failed"),
    ...extra,
  };
}

function resolveDispatchTargets(ctx, target) {
  if (ctx.internalAgentsOnly) {
    const eventBus = ctx.eventBus || new EventBus(ctx.projectRoot);
    eventBus.loadBusData();
    const agents = eventBus.busData.agents || {};
    const targets = target === "broadcast"
      ? Object.keys(agents)
      : eventBus.messageManager.resolveTarget(target);
    const active = targets.filter((id) => id !== "ufoo-agent" && (ctx.includeExternalAgents || isInternalAgentMeta(agents[id])) && isMetaActive(agents[id]));
    if (active.length) return active;
    throw buildStructuredError("invalid_target", `dispatch_message target not found among active project agents: ${target}`);
  }
  if (typeof ctx.resolveDispatchTargets === "function") {
    const resolved = ctx.resolveDispatchTargets(target);
    if (Array.isArray(resolved) && resolved.length > 0) return resolved;
  }

  const eventBus = ctx.eventBus || new EventBus(ctx.projectRoot);
  try {
    if (typeof eventBus.ensureBus === "function") eventBus.ensureBus();
    if (typeof eventBus.loadBusData === "function") eventBus.loadBusData();
    const targets = eventBus.messageManager && typeof eventBus.messageManager.resolveTarget === "function"
      ? eventBus.messageManager.resolveTarget(target)
      : [];
    if (Array.isArray(targets) && targets.length > 0) return targets;
  } catch {
    // fall through to conservative fallback
  }

  if (target.includes(":")) return [target];

  throw buildStructuredError("invalid_target", `dispatch_message target not found: ${target}`);
}

async function handleDispatchMessage(ctx, args) {
  const dispatch = async (target, message, publisher, options = {}) => {
    const targets = resolveDispatchTargets(ctx, target);
    const receipts = await ctx.dispatchMessages(ctx.projectRoot, (ctx.internalAgentsOnly ? targets : [target]).map((recipient) => ({
      target: recipient,
      ...(ctx.dispatchId && { dispatch_id: ctx.dispatchId }),
      message,
      injection_mode: options.injectionMode || "immediate",
      source: options.source || publisher,
    })));
    if (typeof ctx.markPending === "function" && target !== "broadcast") {
      for (const recipient of ctx.internalAgentsOnly ? targets : [target]) ctx.markPending(recipient);
    }
    return { ...(receipts?.[0] || { seq: 0 }), targets: receipts?.length ? receipts.flatMap((receipt) => receipt.targets || []) : targets };
  };
  const eventBus = typeof ctx.dispatchMessages === "function"
    ? {
      send: dispatch,
      broadcast: async (message, publisher, options = {}) => {
        if (ctx.internalAgentsOnly) return dispatch("broadcast", message, publisher, options);
        const receipts = await ctx.dispatchMessages(ctx.projectRoot, [{
          target: "broadcast",
          message,
          injection_mode: options.injectionMode || "immediate",
          source: options.source || publisher,
        }]);
        return receipts?.[0] || { seq: 0, targets: ["broadcast"] };
      },
    }
    : new EventBus(ctx.projectRoot);

  const result = await dispatchMessageHandler({
    projectRoot: ctx.projectRoot,
    subscriber: ctx.subscriber,
    eventBus,
  }, args);

  return {
    ...result,
    dispatched: 1,
    target: result.target,
    injection_mode: result.mode,
    source: result.source,
  };
}

async function handleAckBus(ctx, args) {
  const eventBus = typeof ctx.ackBus === "function"
    ? {
      ack: async (subscriber) => {
        await ctx.ackBus(ctx.projectRoot, subscriber);
        return 1;
      },
    }
    : new EventBus(ctx.projectRoot);

  const result = await ackBusHandler({
    projectRoot: ctx.projectRoot,
    subscriber: ctx.subscriber,
    eventBus,
  }, args);

  return {
    acknowledged: true,
    subscriber: result.subscriber,
  };
}

async function handleLaunchAgent(ctx, args = {}) {
  if (typeof ctx.handleOps !== "function") {
    throw buildStructuredError("tool_unavailable", "launch_agent hook is unavailable");
  }

  const { resolveDefaultWorkerAgent } = require("../../config");
  const rawAgent = String(args.agent || "").trim();
  const effectiveAgent = rawAgent || resolveDefaultWorkerAgent(ctx.projectRoot || null);
  const agent = normalizeInternalAgentType(effectiveAgent);
  if (!agent) {
    throw buildStructuredError("invalid_arguments", "launch_agent requires internal codex, claude, ucode, agy or acp:<id>");
  }

  const op = {
    action: "launch",
    internal_only: true,
    agent,
    count: normalizePositiveInt(args.count, 1),
  };
  if (args.nickname) op.nickname = String(args.nickname).trim();
  if (args.prompt_profile) op.prompt_profile = String(args.prompt_profile).trim();

  const opsResults = await ctx.handleOps(ctx.projectRoot, [op], ctx.processManager || null);
  return {
    operation: op,
    ops_results: Array.isArray(opsResults) ? opsResults : [],
  };
}

async function handleSharedRegistryTool(ctx, name, args, audit = {}) {
  const definition = getToolDefinition(name);
  if (!definition || typeof definition.handler !== "function") {
    throw buildStructuredError("unsupported_tool", `unsupported controller tool: ${name}`);
  }
  if (!definition.allowed_tiers.includes(CALLER_TIERS.CONTROLLER)) {
    throw buildStructuredError("forbidden_caller_tier", `controller is not allowed to invoke tool: ${name}`);
  }
  const eventBus = ctx.eventBus || new EventBus(ctx.projectRoot);
  return definition.handler({
    ...ctx,
    projectRoot: ctx.projectRoot,
    subscriber: ctx.subscriber || "ufoo-agent",
    caller_tier: CALLER_TIERS.CONTROLLER,
    eventBus,
    handleOps: ctx.handleOps,
    processManager: ctx.processManager || null,
    turn_id: audit.turn_id || "",
    tool_call_id: audit.tool_call_id || "",
  }, args);
}

async function executeControllerTool(ctx, toolCall = {}) {
  const observer = ctx.observer || { emit: () => {}, audit: () => {} };
  const name = String(toolCall.name || "").trim();
  const args = normalizeObjectArgs(toolCall.arguments);
  const toolCallId = String(
    toolCall.tool_call_id || toolCall.toolCallId || toolCall.id || `${Date.now().toString(36)}`
  ).trim();
  const turnId = String(toolCall.turn_id || toolCall.turnId || ctx.turnId || "").trim();

  observer.emit("tool_call_started", {
    tool_name: name,
    tool_call_id: toolCallId,
    turn_id: turnId,
  });

  try {
    let result;
    if (name === "dispatch_message") {
      result = await handleDispatchMessage(ctx, args);
    } else if (name === "ack_bus") {
      result = await handleAckBus(ctx, args);
    } else if (name === "launch_agent") {
      result = await handleLaunchAgent(ctx, args);
    } else {
      result = await handleSharedRegistryTool(ctx, name, args, {
        turn_id: turnId,
        tool_call_id: toolCallId,
      });
    }

    const ok = result?.ok !== false;
    observer.emit("tool_call_finished", {
      tool_name: name,
      tool_call_id: toolCallId,
      turn_id: turnId,
      ok,
    });
    observer.audit({
      source: "controller_loop",
      kind: "tool_call",
      tool_name: name,
      tool_call_id: toolCallId,
      turn_id: turnId,
      ok,
      result,
    });

    return {
      ok,
      name,
      tool_call_id: toolCallId,
      turn_id: turnId,
      result,
      ...(!ok ? { error: buildStructuredError(result.code || "tool_rejected", typeof result.error === "string" ? result.error : result.error?.message || "tool rejected the request") } : {}),
    };
  } catch (err) {
    const error = err && typeof err === "object" && err.code
      ? { ...err, ...buildStructuredError(err.code, err.message || String(err)) }
      : buildStructuredError("tool_execution_failed", err && err.message ? err.message : String(err || "tool failed"));

    observer.emit("tool_call_finished", {
      tool_name: name,
      tool_call_id: toolCallId,
      turn_id: turnId,
      ok: false,
      error_code: error.code,
    });
    observer.audit({
      source: "controller_loop",
      kind: "tool_call",
      tool_name: name,
      tool_call_id: toolCallId,
      turn_id: turnId,
      ok: false,
      error,
    });

    return {
      ok: false,
      name,
      tool_call_id: toolCallId,
      turn_id: turnId,
      error,
    };
  }
}

module.exports = {
  buildStructuredError,
  executeControllerTool,
};
