"use strict";

const crypto = require("crypto");
const path = require("path");
const { updateAgentsData, loadAgentsData } = require("../state/agentsStore");
const { isMetaActive, subscriberToSafeName } = require("./utils");
const { isPollLeaseActive } = require("./poll");
const { isCodexAppServerDeliveryMeta } = require("./codexAppServerDelivery");
const { isWakeMeta } = require("./wakeEndpoint");

const DEFAULT_LISTENER_LEASE_TTL_MS = 45 * 1000;
const DEFAULT_NATIVE_PROBE_TTL_MS = 5 * 60 * 1000;

// In-process listener invalidation hooks: maps listenerKey -> Set<fn(reason)>
// Allows in-process MCP wait_for_message calls to abort cooperatively on
// supersede/replace without ever sending OS signals to any PID.
const inProcessListeners = new Map();

function listenerHookKey(agentsFile, subscriber) {
  return `${path.resolve(String(agentsFile || ""))}::${String(subscriber || "")}`;
}

function registerInProcessListenerHook(agentsFile, subscriber, listenerId, onInvalidate) {
  if (!agentsFile || !subscriber || typeof onInvalidate !== "function") return () => {};
  const key = listenerHookKey(agentsFile, subscriber);
  let entries = inProcessListeners.get(key);
  if (!entries) {
    entries = new Map();
    inProcessListeners.set(key, entries);
  }
  entries.set(listenerId, onInvalidate);
  return () => {
    const current = inProcessListeners.get(key);
    if (!current) return;
    current.delete(listenerId);
    if (current.size === 0) inProcessListeners.delete(key);
  };
}

function notifyInProcessListeners(agentsFile, subscriber, reason, exceptListenerId = "") {
  if (!agentsFile || !subscriber) return;
  const key = listenerHookKey(agentsFile, subscriber);
  const entries = inProcessListeners.get(key);
  if (!entries) return;
  for (const [id, fn] of Array.from(entries.entries())) {
    if (exceptListenerId && id === exceptListenerId) continue;
    try {
      fn(reason);
    } catch {
      // ignore hook callback errors
    }
  }
}

function isListenerRecordActive(listener, meta = {}, nowMs = Date.now()) {
  if (!listener || typeof listener !== "object") return false;
  if (!listener.listener_id) return false;
  const expiresAtMs = Date.parse(String(listener.expires_at || ""));
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) return false;
  const currentGen = Number(meta.registration_generation) || 0;
  const listenerGen = Number(listener.registration_generation) || 0;
  if (currentGen > 0 && listenerGen > 0 && listenerGen !== currentGen) return false;
  const currentEpoch = Number(meta.listener_epoch) || 0;
  const listenerEpoch = Number(listener.listener_epoch) || 0;
  if (currentEpoch > 0 && listenerEpoch > 0 && listenerEpoch !== currentEpoch) return false;
  return true;
}

function resolveRegistrationState(meta, nowMs = Date.now()) {
  if (!meta || typeof meta !== "object") return "missing";
  if (meta.mcp_superseded_by) return "superseded";
  if (meta.mcp_revoked_at) return "revoked";
  if (meta.mcp_bridge === true && meta.mcp_agent_handle_hash) {
    const expiresAtMs = Date.parse(String(meta.mcp_lease_expires_at || ""));
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
      return "expired";
    }
    return meta.status === "active" ? "active" : "inactive";
  }
  return isMetaActive(meta, { nowMs }) ? "active" : "inactive";
}

function evaluateAgentStates(meta, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const registrationState = resolveRegistrationState(meta, nowMs);
  const rawListener = meta && typeof meta.listener === "object" ? meta.listener : null;
  const leaseActive = registrationState === "active" && isListenerRecordActive(rawListener, meta, nowMs);

  let legacyPollActive = false;
  if (!leaseActive && options.busDir && options.subscriber) {
    const pidFile = path.join(
      options.busDir,
      "pids",
      `poll-${subscriberToSafeName(options.subscriber)}.pid`
    );
    legacyPollActive = isPollLeaseActive(pidFile, options);
  }

  const hasActiveListener = leaseActive || legacyPollActive;
  const launchMode = String(meta?.launch_mode || "").trim().toLowerCase();
  const rawActivity = String(meta?.activity_state || "").trim().toLowerCase();

  let wakeState = "unarmed";
  if (registrationState !== "active") {
    wakeState = "unarmed";
  } else if (launchMode === "internal") {
    wakeState = "managed";
  } else if (isWakeMeta(meta)) {
    wakeState = "wake_endpoint";
  } else if (meta?.mcp_bridge === true) {
    if (hasActiveListener) {
      wakeState = "armed";
    } else if (isCodexAppServerDeliveryMeta(meta)) {
      const checkedAtMs = Date.parse(String(meta.native_delivery_checked_at || ""));
      const probeTtlMs = Number.isFinite(options.nativeProbeTtlMs)
        ? options.nativeProbeTtlMs
        : DEFAULT_NATIVE_PROBE_TTL_MS;
      const probeStale = Number.isFinite(checkedAtMs) && (nowMs - checkedAtMs) > probeTtlMs;
      if (meta.native_delivery_ready === true && !meta.native_delivery_resume_failed) {
        wakeState = probeStale ? "stale" : "native_ready";
      } else {
        wakeState = "native_not_ready";
      }
    } else if (rawListener && rawListener.listener_id) {
      wakeState = "stale";
    } else {
      wakeState = "unarmed";
    }
  } else {
    wakeState = "direct_inject";
  }

  // Never let an unarmed external registration masquerade as actively ready/executing.
  const activityState = registrationState !== "active"
    ? ""
    : (rawActivity || (meta?.mcp_bridge === true ? "idle" : "idle"));

  const listener = rawListener
    ? {
      active: leaseActive,
      mode: String(rawListener.mode || ""),
      listener_id: String(rawListener.listener_id || ""),
      epoch: Number(rawListener.listener_epoch) || 0,
      generation: Number(rawListener.registration_generation) || 0,
      pid: Number(rawListener.owner_pid) || 0,
      started_at: String(rawListener.started_at || ""),
      heartbeat_at: String(rawListener.heartbeat_at || ""),
      expires_at: String(rawListener.expires_at || ""),
    }
    : (legacyPollActive
      ? {
        active: true,
        mode: "legacy_poll",
        listener_id: "",
        epoch: 0,
        generation: Number(meta?.registration_generation) || 0,
        pid: 0,
        started_at: "",
        heartbeat_at: String(meta?.last_seen || ""),
        expires_at: "",
      }
      : null);

  return {
    registration_state: registrationState,
    wake_state: wakeState,
    activity_state: activityState,
    has_active_listener: hasActiveListener,
    listener,
  };
}

function leaseError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

function acquireListenerLease(agentsFile, options = {}) {
  const subscriber = String(options.subscriber || "").trim();
  const mode = String(options.mode || "mcp_wait").trim();
  const replace = options.replace === true;
  const ownerPid = Number.isFinite(Number(options.ownerPid)) && Number(options.ownerPid) > 0
    ? Number(options.ownerPid)
    : process.pid;
  const ttlMs = Number.isFinite(Number(options.ttlMs)) && Number(options.ttlMs) >= 1000
    ? Number(options.ttlMs)
    : DEFAULT_LISTENER_LEASE_TTL_MS;
  const nowMs = typeof options.now === "function" ? options.now() : Date.now();
  const expectedGeneration = Number.isInteger(options.expectedGeneration) && options.expectedGeneration > 0
    ? options.expectedGeneration
    : null;
  const listenerId = String(options.listenerId || crypto.randomUUID());

  if (!agentsFile || !subscriber) {
    throw leaseError("invalid_listener_args", "acquireListenerLease requires agentsFile and subscriber");
  }

  const invalidatedTargets = [];
  const acquired = updateAgentsData(agentsFile, (data) => {
    const agents = data.agents || {};
    const meta = agents[subscriber];
    if (!meta) {
      throw leaseError("subscriber_not_found", `subscriber not found: ${subscriber}`);
    }
    const regState = resolveRegistrationState(meta, nowMs);
    if (regState === "superseded") {
      throw leaseError(
        "subscriber_superseded",
        `subscriber ${subscriber} was superseded by ${meta.mcp_superseded_by}`,
        { superseded_by: meta.mcp_superseded_by }
      );
    }
    if (regState === "revoked" || regState === "expired" || regState === "inactive") {
      throw leaseError(
        regState === "expired" ? "agent_lease_expired" : "agent_lease_inactive",
        `subscriber ${subscriber} is ${regState}`
      );
    }

    const currentGen = Number(meta.registration_generation) || 1;
    if (expectedGeneration !== null && currentGen !== expectedGeneration) {
      throw leaseError(
        "registration_generation_mismatch",
        `subscriber ${subscriber} generation mismatch (expected=${expectedGeneration}, current=${currentGen})`,
        { current_generation: currentGen }
      );
    }

    const clientInstanceId = String(meta.mcp_client_instance_id || "").trim();

    // Check subscriber-level uniqueness and client_instance_id-level uniqueness in one transaction.
    const conflicts = [];
    if (isListenerRecordActive(meta.listener, meta, nowMs) && meta.listener.listener_id !== listenerId) {
      conflicts.push({ subscriber, meta, listener: meta.listener });
    }
    if (clientInstanceId) {
      for (const [otherId, otherMeta] of Object.entries(agents)) {
        if (otherId === subscriber || !otherMeta) continue;
        if (String(otherMeta.mcp_client_instance_id || "").trim() !== clientInstanceId) continue;
        if (isListenerRecordActive(otherMeta.listener, otherMeta, nowMs)) {
          conflicts.push({ subscriber: otherId, meta: otherMeta, listener: otherMeta.listener });
        }
      }
    }

    if (conflicts.length > 0 && !replace) {
      const first = conflicts[0];
      const opLabel = String(options.operation || mode || "wait_for_message");
      throw leaseError(
        "listener_already_active",
        `${opLabel} is already running on ${first.subscriber} (mode=${first.listener.mode}, id=${first.listener.listener_id})`,
        {
          existing_subscriber: first.subscriber,
          existing_listener_id: first.listener.listener_id,
          existing_mode: first.listener.mode,
        }
      );
    }

    // Cooperatively invalidate conflicting leases by bumping epoch (never SIGTERM).
    for (const conflict of conflicts) {
      conflict.meta.listener_epoch = (Number(conflict.meta.listener_epoch) || 0) + 1;
      if (conflict.subscriber !== subscriber) {
        delete conflict.meta.listener;
      }
      invalidatedTargets.push({
        subscriber: conflict.subscriber,
        reason: "replaced",
      });
    }

    const nextEpoch = (Number(meta.listener_epoch) || 0) + 1;
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + ttlMs).toISOString();
    meta.registration_generation = currentGen;
    meta.listener_epoch = nextEpoch;
    meta.listener = {
      listener_id: listenerId,
      listener_epoch: nextEpoch,
      registration_generation: currentGen,
      mode,
      owner_pid: ownerPid,
      client_instance_id: clientInstanceId,
      started_at: nowIso,
      heartbeat_at: nowIso,
      expires_at: expiresIso,
    };

    return {
      subscriber,
      listener_id: listenerId,
      listener_epoch: nextEpoch,
      registration_generation: currentGen,
      mode,
      owner_pid: ownerPid,
      started_at: nowIso,
      heartbeat_at: nowIso,
      expires_at: expiresIso,
      replaced_count: conflicts.length,
    };
  }, { source: "bus.listenerLease.acquire" });

  for (const item of invalidatedTargets) {
    notifyInProcessListeners(
      agentsFile,
      item.subscriber,
      item.reason,
      item.subscriber === subscriber ? listenerId : ""
    );
  }

  return acquired;
}

function heartbeatListenerLease(agentsFile, options = {}) {
  const subscriber = String(options.subscriber || "").trim();
  const listenerId = String(options.listenerId || "").trim();
  const listenerEpoch = Number(options.listenerEpoch) || 0;
  const registrationGeneration = Number(options.registrationGeneration) || 0;
  const ttlMs = Number.isFinite(Number(options.ttlMs)) && Number(options.ttlMs) >= 1000
    ? Number(options.ttlMs)
    : DEFAULT_LISTENER_LEASE_TTL_MS;
  const nowMs = typeof options.now === "function" ? options.now() : Date.now();
  const extendMcpLease = options.extendMcpLease === true;
  const mcpLeaseTtlMs = Number.isFinite(Number(options.mcpLeaseTtlMs)) && Number(options.mcpLeaseTtlMs) > 0
    ? Number(options.mcpLeaseTtlMs)
    : 24 * 60 * 60 * 1000;

  return updateAgentsData(agentsFile, (data) => {
    const meta = data.agents?.[subscriber];
    if (!meta) return { ok: false, reason: "inactive" };

    const regState = resolveRegistrationState(meta, nowMs);
    if (regState === "superseded") {
      return { ok: false, reason: "superseded", superseded_by: meta.mcp_superseded_by || "" };
    }
    if (regState !== "active") {
      return { ok: false, reason: regState };
    }
    const currentGen = Number(meta.registration_generation) || 1;
    if (registrationGeneration > 0 && currentGen !== registrationGeneration) {
      return { ok: false, reason: "superseded", current_generation: currentGen };
    }

    const active = meta.listener;
    if (
      !active
      || active.listener_id !== listenerId
      || (listenerEpoch > 0 && Number(active.listener_epoch) !== listenerEpoch)
      || (Number(meta.listener_epoch) > 0 && Number(meta.listener_epoch) !== listenerEpoch)
    ) {
      return { ok: false, reason: "replaced" };
    }

    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + ttlMs).toISOString();
    active.heartbeat_at = nowIso;
    active.expires_at = expiresIso;
    meta.last_seen = nowIso;
    if (extendMcpLease && meta.mcp_bridge === true) {
      meta.mcp_lease_expires_at = new Date(nowMs + mcpLeaseTtlMs).toISOString();
    }
    return {
      ok: true,
      heartbeat_at: nowIso,
      expires_at: expiresIso,
      registration_generation: currentGen,
      listener_epoch: listenerEpoch,
    };
  }, { source: "bus.listenerLease.heartbeat" });
}

function verifyListenerLease(agentsFile, options = {}) {
  const subscriber = String(options.subscriber || "").trim();
  const listenerId = String(options.listenerId || "").trim();
  const listenerEpoch = Number(options.listenerEpoch) || 0;
  const registrationGeneration = Number(options.registrationGeneration) || 0;
  const nowMs = typeof options.now === "function" ? options.now() : Date.now();
  const data = loadAgentsData(agentsFile);
  const meta = data.agents?.[subscriber];
  if (!meta) return { ok: false, reason: "inactive" };
  const regState = resolveRegistrationState(meta, nowMs);
  if (regState === "superseded") {
    return { ok: false, reason: "superseded", superseded_by: meta.mcp_superseded_by || "" };
  }
  if (regState !== "active") {
    return { ok: false, reason: regState };
  }
  const currentGen = Number(meta.registration_generation) || 1;
  if (registrationGeneration > 0 && currentGen !== registrationGeneration) {
    return { ok: false, reason: "superseded", current_generation: currentGen };
  }
  const active = meta.listener;
  if (
    !active
    || active.listener_id !== listenerId
    || (listenerEpoch > 0 && Number(active.listener_epoch) !== listenerEpoch)
    || (Number(meta.listener_epoch) > 0 && Number(meta.listener_epoch) !== listenerEpoch)
  ) {
    return { ok: false, reason: "replaced" };
  }
  const expiresAtMs = Date.parse(String(active.expires_at || ""));
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    return { ok: false, reason: "expired" };
  }
  return { ok: true };
}

function releaseListenerLease(agentsFile, options = {}) {
  const subscriber = String(options.subscriber || "").trim();
  const listenerId = String(options.listenerId || "").trim();
  const listenerEpoch = Number(options.listenerEpoch) || 0;
  if (!agentsFile || !subscriber || !listenerId) return false;
  try {
    return updateAgentsData(agentsFile, (data) => {
      const meta = data.agents?.[subscriber];
      if (!meta || !meta.listener) return false;
      if (meta.listener.listener_id !== listenerId) return false;
      if (listenerEpoch > 0 && Number(meta.listener.listener_epoch) !== listenerEpoch) return false;
      delete meta.listener;
      return true;
    }, { source: "bus.listenerLease.release" });
  } catch {
    return false;
  }
}

function invalidateListenerLeases(agentsFile, { subscribers = [], reason = "superseded" } = {}) {
  const unique = Array.from(new Set(subscribers.map((s) => String(s || "").trim()).filter(Boolean)));
  if (!agentsFile || unique.length === 0) return;
  try {
    updateAgentsData(agentsFile, (data) => {
      let changed = false;
      for (const sub of unique) {
        const meta = data.agents?.[sub];
        if (!meta) continue;
        meta.listener_epoch = (Number(meta.listener_epoch) || 0) + 1;
        if (meta.listener) delete meta.listener;
        changed = true;
      }
      return changed;
    }, { source: "bus.listenerLease.invalidate" });
  } catch {
    // ignore storage errors on best-effort invalidation
  }
  for (const sub of unique) {
    notifyInProcessListeners(agentsFile, sub, reason);
  }
}

function hasActiveListenerLease(meta, options = {}) {
  return evaluateAgentStates(meta, options).has_active_listener;
}

module.exports = {
  DEFAULT_LISTENER_LEASE_TTL_MS,
  DEFAULT_NATIVE_PROBE_TTL_MS,
  registerInProcessListenerHook,
  notifyInProcessListeners,
  isListenerRecordActive,
  resolveRegistrationState,
  evaluateAgentStates,
  acquireListenerLease,
  heartbeatListenerLease,
  verifyListenerLease,
  releaseListenerLease,
  invalidateListenerLeases,
  hasActiveListenerLease,
};
