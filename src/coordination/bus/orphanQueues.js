"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { getUfooPaths } = require("../state/paths");
const { loadAgentsData } = require("../state/agentsStore");
const { withFileLock } = require("../state/fileLock");
const { DeliveryQueue } = require("./deliveryQueue");
const { listNativeReceipts } = require("./nativeReceipts");
const { resolveRegistrationState } = require("./listenerLease");
const {
  isPidAlive,
  safeNameToSubscriber,
  subscriberToSafeName,
} = require("./utils");

function readPendingStats(pendingFile) {
  const queue = new DeliveryQueue(pendingFile);
  const rawPending = queue.readPendingRaw();
  const processingFiles = queue.processingFiles();
  let oldestTimestampMs = Infinity;
  for (const ev of rawPending) {
    const ms = Date.parse(String(ev?.timestamp || ""));
    if (Number.isFinite(ms) && ms < oldestTimestampMs) {
      oldestTimestampMs = ms;
    }
  }
  return {
    pendingCount: rawPending.length,
    processingCount: processingFiles.length,
    oldestTimestampMs: Number.isFinite(oldestTimestampMs) ? oldestTimestampMs : null,
  };
}

function findOrphanQueues(projectRoot, options = {}) {
  const paths = getUfooPaths(projectRoot);
  const queuesDir = paths.busQueuesDir;
  if (!queuesDir || !fs.existsSync(queuesDir)) return [];
  const agents = options.agents || loadAgentsData(paths.agentsFile)?.agents || {};
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const safeToSubscriber = new Map();
  for (const id of Object.keys(agents)) {
    safeToSubscriber.set(subscriberToSafeName(id), id);
  }

  const orphans = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(queuesDir);
  } catch {
    return [];
  }

  for (const dirName of dirs) {
    if (!dirName || dirName.startsWith(".")) continue;
    const queueDir = path.join(queuesDir, dirName);
    let stat;
    try {
      stat = fs.statSync(queueDir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    const pendingFile = path.join(queueDir, "pending.jsonl");
    const stats = readPendingStats(pendingFile);
    if (stats.pendingCount === 0 && stats.processingCount === 0) continue;

    const subscriber = safeToSubscriber.get(dirName) || safeNameToSubscriber(dirName);
    if (subscriber === "ufoo-agent") continue;
    const meta = agents[subscriber] || null;
    const regState = meta ? resolveRegistrationState(meta, nowMs) : "missing";
    if (regState === "active") continue;

    orphans.push({
      subscriber,
      safe_name: dirName,
      pending_count: stats.pendingCount,
      processing_count: stats.processingCount,
      oldest_unread_age_ms: stats.oldestTimestampMs !== null
        ? Math.max(0, nowMs - stats.oldestTimestampMs)
        : 0,
      registration_state: regState,
      superseded_by: String(meta?.mcp_superseded_by || ""),
      client_instance_id: String(meta?.mcp_client_instance_id || ""),
    });
  }

  return orphans.sort((a, b) => b.pending_count - a.pending_count || a.subscriber.localeCompare(b.subscriber));
}

function eventDedupKey(event = {}) {
  const seq = Number(event && event.seq);
  const publisher = String(event && event.publisher || "");
  const payload = JSON.stringify(event && event.data || {});
  const hash = crypto.createHash("sha256").update(payload).digest("hex").slice(0, 16);
  return `${Number.isFinite(seq) && seq > 0 ? seq : 0}:${publisher}:${hash}`;
}

function drainOrphanQueue(projectRoot, fromSubscriber, toSubscriber, options = {}) {
  const from = String(fromSubscriber || "").trim();
  const to = String(toSubscriber || "").trim();
  if (!from || !to) {
    throw new Error("drainOrphanQueue requires both fromSubscriber and toSubscriber");
  }
  if (from === to) {
    throw new Error("fromSubscriber and toSubscriber must be different");
  }

  const paths = getUfooPaths(projectRoot);
  const agents = loadAgentsData(paths.agentsFile)?.agents || {};
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const fromMeta = agents[from] || null;
  const toMeta = agents[to] || null;

  const fromState = fromMeta ? resolveRegistrationState(fromMeta, nowMs) : "missing";
  if (fromState === "active") {
    const err = new Error(`Cannot drain active subscriber queue: ${from}`);
    err.code = "source_subscriber_active";
    throw err;
  }
  const toState = toMeta ? resolveRegistrationState(toMeta, nowMs) : "missing";
  if (toState !== "active") {
    const err = new Error(`Destination subscriber is not active: ${to} (${toState})`);
    err.code = "destination_subscriber_inactive";
    throw err;
  }

  // Guard against migrating uncertain native deliveries that might already be in-flight.
  const receipts = listNativeReceipts(projectRoot, from);
  const blockingReceipt = receipts.find((r) => (
    r && (r.state === "unknown" || (r.state === "inflight" && isPidAlive(r.owner_pid)))
  ));
  if (blockingReceipt) {
    const err = new Error(
      `Cannot drain ${from}: unresolved native delivery receipt ${blockingReceipt.id} (${blockingReceipt.state})`
    );
    err.code = "unresolved_native_receipt";
    throw err;
  }

  const fromQueue = DeliveryQueue.forSubscriber(paths.busDir, from);
  const toQueue = DeliveryQueue.forSubscriber(paths.busDir, to);
  fromQueue.ensureQueueDir();
  toQueue.ensureQueueDir();

  // Check for live in-flight processing claims on source before locking.
  for (const procFile of fromQueue.processingFiles()) {
    const info = fromQueue.processingFileInfo(procFile);
    if (info.pid > 0 && isPidAlive(info.pid)) {
      const err = new Error(`Cannot drain ${from}: live in-flight claim held by pid=${info.pid}`);
      err.code = "source_claim_inflight";
      throw err;
    }
  }

  // Acquire locks in deterministic lexicographical order to avoid deadlocks.
  const orderedLocks = [fromQueue.pendingFile, toQueue.pendingFile].sort();
  return withFileLock(orderedLocks[0], () => withFileLock(orderedLocks[1], () => {
    // Recover dead-PID stale claims on source so nothing is dropped.
    const sourceEvents = fromQueue.readPending();
    if (sourceEvents.length === 0) {
      return { ok: true, from, to, migrated: 0, skipped_duplicates: 0 };
    }
    const destEvents = toQueue.readPending();
    const seen = new Set(destEvents.map(eventDedupKey));
    const toAppend = [];
    let skipped = 0;

    for (const ev of sourceEvents) {
      const key = eventDedupKey(ev);
      if (seen.has(key)) {
        skipped += 1;
        continue;
      }
      seen.add(key);
      toAppend.push({
        ...ev,
        subscriber_id: to,
        drained_from: from,
        drained_at: new Date(nowMs).toISOString(),
      });
    }

    if (toAppend.length > 0) {
      toQueue.writePending([...destEvents, ...toAppend]);
    }
    // Clear source pending only AFTER destination write succeeds atomically.
    fromQueue.writePending([]);

    return {
      ok: true,
      from,
      to,
      migrated: toAppend.length,
      skipped_duplicates: skipped,
    };
  }));
}

module.exports = {
  findOrphanQueues,
  drainOrphanQueue,
};
