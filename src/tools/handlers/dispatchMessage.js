const { buildToolError, requireSubscriber, getEventBus } = require("./common");
const { evaluateAgentStates } = require("../../coordination/bus/listenerLease");
const {
  findByIdempotencyKey,
  recordQueuedDeliveries,
} = require("../../coordination/bus/deliveryTracker");

function normalizeDispatchTarget(rawTarget = "") {
  if (rawTarget && typeof rawTarget === "object") {
    if (typeof rawTarget.project_id !== "string" || typeof rawTarget.subscriber_id !== "string") {
      throw buildToolError("invalid_arguments", "Target address requires project_id and subscriber_id");
    }
    return rawTarget;
  }
  const target = String(rawTarget || "").trim();
  if (!target) {
    throw buildToolError("invalid_arguments", "dispatch_message requires target");
  }
  if (target === "*") return "broadcast";
  return target;
}

function normalizeDispatchMode(args = {}) {
  const raw = String(
    args.mode || args.injection_mode || args.injectionMode || "immediate"
  )
    .trim()
    .toLowerCase();
  if (raw === "queued") return "queued";
  if (raw === "immediate") return "immediate";
  throw buildToolError(
    "invalid_arguments",
    "dispatch_message mode must be immediate or queued"
  );
}

function buildTargetStatesAndWarnings(eventBus, targets = []) {
  const agents = eventBus.busData?.agents || {};
  const busDir = eventBus.busDir || "";
  const targetStates = [];
  const warnings = [];
  for (const targetId of targets) {
    const meta = agents[targetId] || null;
    const states = evaluateAgentStates(meta, { busDir, subscriber: targetId });
    let warning = "";
    if (meta && meta.mcp_bridge === true && ["unarmed", "stale", "native_not_ready"].includes(states.wake_state)) {
      warning = `queued_unarmed: target ${targetId} has wake_state=${states.wake_state} (no active wake channel); message is queued and will not auto-wake until a waiter attaches`;
      warnings.push(warning);
    } else if (!meta) {
      warning = `queued_unarmed: target ${targetId} has no registered agent metadata`;
      warnings.push(warning);
    }
    targetStates.push({
      subscriber: targetId,
      registration_state: states.registration_state,
      wake_state: states.wake_state,
      activity_state: states.activity_state,
      has_active_listener: states.has_active_listener,
      ...(warning ? { warning } : {}),
    });
  }
  return { targetStates, warnings };
}

async function dispatchMessageHandler(ctx = {}, args = {}) {
  const subscriber = requireSubscriber(ctx);
  const target = normalizeDispatchTarget(args.target);
  const message = String(args.message || "").trim();
  const source = String(args.source || subscriber).trim();
  const mode = normalizeDispatchMode(args);
  const idempotencyKey = String(args.idempotency_key || args.idempotencyKey || "").trim();
  const taskId = String(args.task_id || args.taskId || "").trim();
  const allowOffline = args.allow_offline === true || args.allowOffline === true;
  const requiresExecution = args.requires_execution !== false && args.requiresExecution !== false;

  if (!message) {
    throw buildToolError("invalid_arguments", "dispatch_message requires message");
  }
  if (source !== subscriber) {
    throw buildToolError(
      "forbidden_source",
      "dispatch_message source must match caller subscriber"
    );
  }

  const targetLabel = typeof target === "object" ? target.subscriber_id : target;
  const eventBus = getEventBus(ctx);

  // Business-level idempotency check: prevent duplicate dispatches when the
  // caller supplies an explicit idempotency_key.
  if (idempotencyKey && ctx.projectRoot) {
    const existing = findByIdempotencyKey(ctx.projectRoot, {
      publisher: subscriber,
      target: targetLabel,
      idempotencyKey,
    });
    if (existing) {
      eventBus.ensureBus();
      eventBus.loadBusData();
      const { targetStates, warnings } = buildTargetStatesAndWarnings(eventBus, existing.targets);
      return {
        ok: true,
        deduplicated: true,
        target: targetLabel,
        source: subscriber,
        mode,
        delivered: 0,
        queued: existing.targets.length,
        delivery_status: "queued",
        targets: existing.targets,
        seq: existing.seq,
        deliveries: existing.deliveries.map((d) => ({
          delivery_id: d.delivery_id,
          subscriber: d.current_subscriber_id || d.original_subscriber_id,
          bus_seq: d.bus_seq,
          stage: d.stage,
        })),
        target_states: targetStates,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }
  }

  let result;
  try {
    const sendOpts = {
      injectionMode: mode,
      source: subscriber,
      silent: true,
      strictAdmission: true,
      allowOffline,
    };
    result = target === "broadcast"
      ? await eventBus.broadcast(message, subscriber, sendOpts)
      : await eventBus.send(target, message, subscriber, sendOpts);
  } catch (err) {
    if (err && err.code === "target_superseded") {
      throw buildToolError("target_superseded", err.message, {
        superseded_by: err.superseded_by || "",
      });
    }
    if (err && (err.code === "target_expired" || err.code === "target_inactive")) {
      throw buildToolError(err.code, err.message, {
        registration_state: err.registration_state || "",
      });
    }
    if (err && (err.code === "invalid_target" || /not found/i.test(String(err.message || "")))) {
      throw buildToolError(
        "invalid_target",
        `dispatch_message target not found: ${targetLabel}`
      );
    }
    throw err;
  }

  let deliveries = [];
  if (ctx.projectRoot) {
    try {
      const recorded = recordQueuedDeliveries(ctx.projectRoot, {
        busSeq: result.seq,
        publisher: subscriber,
        requestedTarget: targetLabel,
        targets: result.targets,
        idempotencyKey,
        taskId,
        requiresExecution,
        agents: eventBus.busData?.agents || {},
      });
      deliveries = recorded.map((d) => ({
        delivery_id: d.delivery_id,
        subscriber: d.current_subscriber_id,
        bus_seq: d.bus_seq,
        stage: d.stage,
      }));
    } catch {
      // observability must never break dispatch
    }
  }

  const { targetStates, warnings } = buildTargetStatesAndWarnings(eventBus, result.targets);

  return {
    ok: true,
    target: targetLabel,
    source: subscriber,
    mode,
    // send/broadcast persist queue entries. The delivery scheduler or the
    // recipient's MCP reader consumes them later, even in immediate mode.
    delivered: 0,
    queued: result.targets.length,
    delivery_status: "queued",
    targets: result.targets,
    seq: result.seq,
    ...(deliveries.length > 0 ? { deliveries } : {}),
    target_states: targetStates,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

module.exports = {
  dispatchMessageHandler,
};
