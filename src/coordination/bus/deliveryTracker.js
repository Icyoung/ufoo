"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { getUfooPaths } = require("../state/paths");
const { withFileLock } = require("../state/fileLock");
const { writeFileAtomic } = require("./utils");
const { buildProjectId } = require("../../runtime/projects/projectId");
const { evaluateAgentStates } = require("./listenerLease");

const MAX_TRACKED_DELIVERIES = 500;
const DEFAULT_QUEUED_STALL_MS = 30 * 1000;
const DEFAULT_ACCEPTED_STALL_MS = 60 * 1000;
const DEFAULT_STARTED_STALL_MS = 10 * 60 * 1000;

function nowIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString();
}

function getDeliveriesFile(projectRoot) {
  return path.join(getUfooPaths(projectRoot).busDir, "deliveries.json");
}

function makeDeliveryId({ projectId = "", busSeq = 0, subscriber = "", messageId = "" } = {}) {
  const seed = `${projectId}:${busSeq}:${subscriber}:${messageId || crypto.randomBytes(6).toString("hex")}`;
  return `dlv_${crypto.createHash("sha256").update(seed).digest("hex").slice(0, 16)}`;
}

function readDeliveriesUnlocked(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { schema_version: 1, deliveries: [] };
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const list = Array.isArray(parsed?.deliveries) ? parsed.deliveries : [];
    return { schema_version: 1, deliveries: list };
  } catch {
    return { schema_version: 1, deliveries: [] };
  }
}

function writeDeliveriesUnlocked(filePath, state) {
  const trimmed = Array.isArray(state.deliveries)
    ? state.deliveries.slice(-MAX_TRACKED_DELIVERIES)
    : [];
  writeFileAtomic(filePath, `${JSON.stringify({ schema_version: 1, deliveries: trimmed }, null, 2)}\n`);
}

function mutateDeliveries(projectRoot, fn) {
  if (!projectRoot) return null;
  const filePath = getDeliveriesFile(projectRoot);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  return withFileLock(filePath, () => {
    const state = readDeliveriesUnlocked(filePath);
    const result = fn(state);
    if (result !== false) {
      writeDeliveriesUnlocked(filePath, state);
    }
    return result;
  });
}

function listDeliveries(projectRoot, options = {}) {
  if (!projectRoot) return [];
  const filePath = getDeliveriesFile(projectRoot);
  const state = readDeliveriesUnlocked(filePath);
  let items = state.deliveries.slice();
  if (options.subscriber) {
    const sub = String(options.subscriber).trim();
    items = items.filter((d) => d.current_subscriber_id === sub || d.original_subscriber_id === sub);
  }
  if (options.task_id) {
    const taskId = String(options.task_id).trim();
    items = items.filter((d) => d.task_id === taskId);
  }
  if (options.delivery_id) {
    const deliveryId = String(options.delivery_id).trim();
    items = items.filter((d) => d.delivery_id === deliveryId);
  }
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 100;
  return items.slice(-limit).map((d) => ({
    ...d,
    stage: deriveDeliveryStage(d),
  }));
}

function deriveDeliveryStage(record = {}) {
  if (record.verified_at) return "verified";
  if (record.completed_at) return "completed";
  if (record.started_at) return "started";
  if (record.received_at || record.host_accepted_at) return "delivered";
  return "queued";
}

function findByIdempotencyKey(projectRoot, { publisher = "", target = "", idempotencyKey = "" } = {}) {
  const key = String(idempotencyKey || "").trim();
  if (!projectRoot || !key) return null;
  const cleanPub = String(publisher || "").trim();
  const cleanTarget = String(target || "").trim();
  const state = readDeliveriesUnlocked(getDeliveriesFile(projectRoot));
  const matches = state.deliveries.filter((d) => (
    d.idempotency_key === key
    && (!cleanPub || d.publisher === cleanPub)
    && (!cleanTarget || d.requested_target === cleanTarget || d.original_subscriber_id === cleanTarget)
  ));
  if (matches.length === 0) return null;
  const first = matches[0];
  return {
    seq: first.bus_seq,
    targets: Array.from(new Set(matches.map((m) => m.current_subscriber_id || m.original_subscriber_id))),
    deliveries: matches.map((m) => ({ ...m, stage: deriveDeliveryStage(m) })),
    deduplicated: true,
  };
}

function recordQueuedDeliveries(projectRoot, {
  busSeq = 0,
  messageId = "",
  publisher = "",
  requestedTarget = "",
  targets = [],
  idempotencyKey = "",
  taskId = "",
  missionId = "",
  attempt = 0,
  requiresExecution = true,
  agents = {},
  nowMs = Date.now(),
} = {}) {
  const projectId = buildProjectId(projectRoot);
  const ts = nowIso(nowMs);
  const cleanTargets = Array.isArray(targets) ? targets.filter(Boolean) : [];
  if (cleanTargets.length === 0) return [];
  return mutateDeliveries(projectRoot, (state) => {
    const created = [];
    for (const sub of cleanTargets) {
      const meta = agents?.[sub] || {};
      const record = {
        delivery_id: makeDeliveryId({ projectId, busSeq, subscriber: sub, messageId }),
        project_id: projectId,
        message_id: String(messageId || `seq:${busSeq}`),
        bus_seq: Number(busSeq) || 0,
        idempotency_key: String(idempotencyKey || "").trim(),
        publisher: String(publisher || "").trim(),
        requested_target: String(requestedTarget || sub).trim(),
        original_subscriber_id: sub,
        current_subscriber_id: sub,
        registration_generation: Number(meta.registration_generation) || 0,
        task_id: String(taskId || "").trim(),
        mission_id: String(missionId || "").trim(),
        attempt: Number(attempt) || 0,
        requires_execution: requiresExecution !== false,
        queued_at: ts,
        host_accepted_at: "",
        resume_requested_at: "",
        resume_failed_at: "",
        received_at: "",
        started_at: "",
        completed_at: "",
        verified_at: "",
        acknowledged_at: "",
        last_error: "",
        wake_failure_reason: "",
      };
      state.deliveries.push(record);
      created.push({ ...record, stage: "queued" });
    }
    return created;
  }) || [];
}

function updateDeliveryBySeq(projectRoot, subscriber, busSeq, updater) {
  const sub = String(subscriber || "").trim();
  const seq = Number(busSeq) || 0;
  if (!projectRoot || !sub || seq <= 0) return null;
  return mutateDeliveries(projectRoot, (state) => {
    const target = state.deliveries.find((d) => (
      (d.current_subscriber_id === sub || d.original_subscriber_id === sub)
      && Number(d.bus_seq) === seq
    ));
    if (!target) return false;
    updater(target);
    return { ...target, stage: deriveDeliveryStage(target) };
  });
}

function recordHostAccepted(projectRoot, subscriber, busSeq, {
  wakeState = "",
  resumeError = "",
  nowMs = Date.now(),
} = {}) {
  const ts = nowIso(nowMs);
  return updateDeliveryBySeq(projectRoot, subscriber, busSeq, (d) => {
    if (!d.host_accepted_at) d.host_accepted_at = ts;
    if (wakeState === "executed") {
      if (!d.resume_requested_at) d.resume_requested_at = ts;
      if (!d.started_at) d.started_at = ts;
      d.resume_failed_at = "";
      d.wake_failure_reason = "";
    } else if (wakeState === "resume_requested") {
      d.resume_requested_at = ts;
      d.resume_failed_at = "";
      d.wake_failure_reason = "";
    } else if (wakeState === "resume_failed") {
      d.resume_failed_at = ts;
      d.wake_failure_reason = String(resumeError || "codex_resume_failed");
      d.last_error = String(resumeError || "codex_resume_failed");
    }
  });
}

function recordMessagesReceived(projectRoot, subscriber, seqs = [], { nowMs = Date.now() } = {}) {
  const sub = String(subscriber || "").trim();
  const seqSet = new Set((Array.isArray(seqs) ? seqs : []).map((n) => Number(n)).filter((n) => n > 0));
  if (!projectRoot || !sub || seqSet.size === 0) return 0;
  const ts = nowIso(nowMs);
  return mutateDeliveries(projectRoot, (state) => {
    let count = 0;
    for (const d of state.deliveries) {
      if ((d.current_subscriber_id === sub || d.original_subscriber_id === sub) && seqSet.has(Number(d.bus_seq))) {
        if (!d.received_at) d.received_at = ts;
        count += 1;
      }
    }
    return count > 0 ? count : false;
  }) || 0;
}

function recordAcknowledged(projectRoot, subscriber, { throughSeq = null, nowMs = Date.now() } = {}) {
  const sub = String(subscriber || "").trim();
  if (!projectRoot || !sub) return 0;
  const ts = nowIso(nowMs);
  const limit = Number.isInteger(throughSeq) && throughSeq > 0 ? throughSeq : null;
  return mutateDeliveries(projectRoot, (state) => {
    let count = 0;
    for (const d of state.deliveries) {
      if (d.current_subscriber_id !== sub && d.original_subscriber_id !== sub) continue;
      if (limit !== null && Number(d.bus_seq) > limit) continue;
      if (!d.acknowledged_at) {
        d.acknowledged_at = ts;
        count += 1;
      }
    }
    return count > 0 ? count : false;
  }) || 0;
}

function recordReportPhase(projectRoot, {
  subscriber = "",
  taskId = "",
  deliveryId = "",
  phase = "",
  error = "",
  nowMs = Date.now(),
} = {}) {
  const cleanSub = String(subscriber || "").trim();
  const cleanTask = String(taskId || "").trim();
  const cleanDelivery = String(deliveryId || "").trim();
  const cleanPhase = String(phase || "").trim().toLowerCase();
  if (!projectRoot || !cleanPhase || (!cleanTask && !cleanDelivery)) return null;
  const ts = nowIso(nowMs);
  return mutateDeliveries(projectRoot, (state) => {
    let matched = false;
    for (const d of state.deliveries) {
      const matchId = (cleanDelivery && d.delivery_id === cleanDelivery)
        || (cleanTask && d.task_id === cleanTask && (!cleanSub || d.current_subscriber_id === cleanSub || d.original_subscriber_id === cleanSub));
      if (!matchId) continue;
      matched = true;
      if (cleanPhase === "start" || cleanPhase === "progress") {
        if (!d.started_at) d.started_at = ts;
      } else if (cleanPhase === "done") {
        if (!d.started_at) d.started_at = ts;
        if (!d.completed_at) d.completed_at = ts;
      } else if (cleanPhase === "error") {
        if (!d.started_at) d.started_at = ts;
        if (!d.completed_at) d.completed_at = ts;
        if (error) d.last_error = String(error);
      }
    }
    return matched ? true : false;
  });
}

function recordVerified(projectRoot, { deliveryId = "", taskId = "", nowMs = Date.now() } = {}) {
  const cleanTask = String(taskId || "").trim();
  const cleanDelivery = String(deliveryId || "").trim();
  if (!projectRoot || (!cleanTask && !cleanDelivery)) return false;
  const ts = nowIso(nowMs);
  return Boolean(mutateDeliveries(projectRoot, (state) => {
    let matched = false;
    for (const d of state.deliveries) {
      if ((cleanDelivery && d.delivery_id === cleanDelivery) || (cleanTask && d.task_id === cleanTask)) {
        if (!d.verified_at) d.verified_at = ts;
        matched = true;
      }
    }
    return matched ? true : false;
  }));
}

function computeStalledDeliveries(projectRoot, {
  agents = {},
  busDir = "",
  nowMs = Date.now(),
  queuedStallMs = DEFAULT_QUEUED_STALL_MS,
  acceptedStallMs = DEFAULT_ACCEPTED_STALL_MS,
  startedStallMs = DEFAULT_STARTED_STALL_MS,
} = {}) {
  const deliveries = listDeliveries(projectRoot, { limit: 200 });
  const alerts = [];
  for (const d of deliveries) {
    if (d.requires_execution === false) continue;
    if (d.completed_at || d.verified_at) continue;
    const sub = d.current_subscriber_id || d.original_subscriber_id;
    const meta = agents?.[sub] || null;
    const states = meta ? evaluateAgentStates(meta, { busDir, subscriber: sub, nowMs }) : null;

    const queuedMs = Date.parse(d.queued_at || "");
    const acceptedMs = Date.parse(d.host_accepted_at || d.received_at || "");
    const startedMs = Date.parse(d.started_at || "");

    // 1. queued_unarmed: still unreceived, unstarted & unacked while target has no active wake channel
    if (!d.host_accepted_at && !d.received_at && !d.started_at && !d.acknowledged_at) {
      const unarmed = !states
        || states.registration_state !== "active"
        || ["unarmed", "stale", "native_not_ready"].includes(states.wake_state);
      const ageMs = Number.isFinite(queuedMs) ? Math.max(0, nowMs - queuedMs) : 0;
      if (unarmed) {
        alerts.push({
          alert_type: "queued_unarmed",
          delivery_id: d.delivery_id,
          bus_seq: d.bus_seq,
          subscriber: sub,
          task_id: d.task_id,
          wake_state: states ? states.wake_state : "unarmed",
          registration_state: states ? states.registration_state : "missing",
          age_ms: ageMs,
          reason: `Queued message seq=${d.bus_seq} has no active wake channel for ${sub} (${states ? states.wake_state : "missing"})`,
        });
        continue;
      }
      if (ageMs >= queuedStallMs) {
        alerts.push({
          alert_type: "queued_unarmed",
          delivery_id: d.delivery_id,
          bus_seq: d.bus_seq,
          subscriber: sub,
          task_id: d.task_id,
          wake_state: states.wake_state,
          registration_state: states.registration_state,
          age_ms: ageMs,
          reason: `Queued message seq=${d.bus_seq} has remained unread for ${Math.round(ageMs / 1000)}s`,
        });
        continue;
      }
    }

    // 2. accepted_not_started: host accepted / resume failed / received, but no start or ack
    if ((d.host_accepted_at || d.received_at) && !d.started_at && !d.acknowledged_at) {
      const ageMs = Number.isFinite(acceptedMs) ? Math.max(0, nowMs - acceptedMs) : 0;
      if (d.resume_failed_at || ageMs >= acceptedStallMs) {
        alerts.push({
          alert_type: "accepted_not_started",
          delivery_id: d.delivery_id,
          bus_seq: d.bus_seq,
          subscriber: sub,
          task_id: d.task_id,
          wake_state: states ? states.wake_state : "unknown",
          age_ms: ageMs,
          reason: d.resume_failed_at
            ? `Host accepted seq=${d.bus_seq} but resume failed: ${d.wake_failure_reason || "unknown"}`
            : `Message seq=${d.bus_seq} was received/accepted ${Math.round(ageMs / 1000)}s ago with no execution start or ack`,
        });
        continue;
      }
    }

    // 3. started_not_completed: started past threshold without completion
    if (d.started_at && !d.completed_at) {
      const ageMs = Number.isFinite(startedMs) ? Math.max(0, nowMs - startedMs) : 0;
      if (ageMs >= startedStallMs) {
        alerts.push({
          alert_type: "started_not_completed",
          delivery_id: d.delivery_id,
          bus_seq: d.bus_seq,
          subscriber: sub,
          task_id: d.task_id,
          age_ms: ageMs,
          reason: `Task seq=${d.bus_seq} started ${Math.round(ageMs / 1000)}s ago without completion`,
        });
      }
    }
  }
  return alerts;
}

module.exports = {
  DEFAULT_QUEUED_STALL_MS,
  DEFAULT_ACCEPTED_STALL_MS,
  DEFAULT_STARTED_STALL_MS,
  getDeliveriesFile,
  makeDeliveryId,
  deriveDeliveryStage,
  listDeliveries,
  findByIdempotencyKey,
  recordQueuedDeliveries,
  recordHostAccepted,
  recordMessagesReceived,
  recordAcknowledged,
  recordReportPhase,
  recordVerified,
  computeStalledDeliveries,
};
