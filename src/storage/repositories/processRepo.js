"use strict";

const { getDb } = require("../db");
const { makeSessionUid } = require("./sessionRepo");
const { bumpTreeRevision } = require("./uiStateRepo");

function nowIso() {
  return new Date().toISOString();
}

function parseJsonSafe(raw, fallback = {}) {
  try {
    const parsed = JSON.parse(String(raw || ""));
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function upsertProcess(projectId, sessionId, fields = {}, options = {}) {
  const db = options.db || getDb(options);
  const cleanProjectId = String(projectId || "").trim();
  const cleanSessionId = String(sessionId || "").trim();
  const sessionUid = makeSessionUid(cleanProjectId, cleanSessionId);
  const subscriberId = String(fields.subscriber_id || cleanSessionId).trim();
  const existing = db.prepare("SELECT * FROM agent_processes WHERE session_uid = ?").get(sessionUid);
  const now = nowIso();

  const pid = fields.pid !== undefined
    ? (Number.isFinite(Number(fields.pid)) && Number(fields.pid) > 0 ? Number(fields.pid) : null)
    : (existing ? existing.pid : null);
  const runtimeStatus = ["running", "idle", "sleeping", "offline", "error"].includes(fields.runtime_status)
    ? fields.runtime_status
    : (existing ? existing.runtime_status : "running");
  const launchMode = String(fields.launch_mode !== undefined ? fields.launch_mode : (existing?.launch_mode || ""));
  const activityState = String(fields.activity_state !== undefined ? fields.activity_state : (existing?.activity_state || ""));
  const activityDetail = String(fields.activity_detail !== undefined ? fields.activity_detail : (existing?.activity_detail || ""));
  const activitySince = String(fields.activity_since !== undefined ? fields.activity_since : (existing?.activity_since || ""));
  const agentHandleHash = String(fields.agent_handle_hash !== undefined ? fields.agent_handle_hash : (existing?.agent_handle_hash || ""));
  const hostName = String(fields.host_name !== undefined ? fields.host_name : (existing?.host_name || ""));
  const hostInjectSock = String(fields.host_inject_sock !== undefined ? fields.host_inject_sock : (existing?.host_inject_sock || ""));
  const wakeAdapter = String(fields.wake_adapter !== undefined ? fields.wake_adapter : (existing?.wake_adapter || ""));
  const lastSeenAt = String(fields.last_seen_at || existing?.last_seen_at || now);

  const prevExtra = parseJsonSafe(existing?.extra_json, {});
  const nextExtra = fields.extra && typeof fields.extra === "object"
    ? (options.replaceExtra ? { ...fields.extra } : { ...prevExtra, ...fields.extra })
    : prevExtra;

  // Ensure subscriber_id uniqueness within project before upsert
  db.prepare("DELETE FROM agent_processes WHERE project_id = ? AND subscriber_id = ? AND session_uid != ?")
    .run(cleanProjectId, subscriberId, sessionUid);

  db.prepare(`
    INSERT INTO agent_processes (
      session_uid, project_id, subscriber_id, pid, launch_mode, runtime_status,
      activity_state, activity_detail, activity_since, agent_handle_hash,
      host_name, host_inject_sock, wake_adapter, last_seen_at, extra_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_uid) DO UPDATE SET
      subscriber_id = excluded.subscriber_id,
      pid = excluded.pid,
      launch_mode = excluded.launch_mode,
      runtime_status = excluded.runtime_status,
      activity_state = excluded.activity_state,
      activity_detail = excluded.activity_detail,
      activity_since = excluded.activity_since,
      agent_handle_hash = excluded.agent_handle_hash,
      host_name = excluded.host_name,
      host_inject_sock = excluded.host_inject_sock,
      wake_adapter = excluded.wake_adapter,
      last_seen_at = excluded.last_seen_at,
      extra_json = excluded.extra_json
  `).run(
    sessionUid, cleanProjectId, subscriberId, pid, launchMode, runtimeStatus,
    activityState, activityDetail, activitySince, agentHandleHash,
    hostName, hostInjectSock, wakeAdapter, lastSeenAt, JSON.stringify(nextExtra)
  );

  const statusChanged = !existing
    || existing.runtime_status !== runtimeStatus
    || existing.activity_state !== activityState
    || existing.activity_detail !== activityDetail;
  if (options.bumpRevision === true || (options.bumpRevision !== false && statusChanged)) {
    bumpTreeRevision({ db });
  }
  return db.prepare("SELECT * FROM agent_processes WHERE session_uid = ?").get(sessionUid);
}

function markProcessOffline(projectId, sessionId, options = {}) {
  const db = options.db || getDb(options);
  const sessionUid = makeSessionUid(projectId, sessionId);
  const existing = db.prepare("SELECT * FROM agent_processes WHERE session_uid = ?").get(sessionUid);
  if (!existing) return null;
  const changed = existing.runtime_status !== "offline" || existing.activity_state !== "idle";
  db.prepare(`
    UPDATE agent_processes
    SET runtime_status = 'offline', activity_state = 'idle', activity_detail = '', last_seen_at = ?
    WHERE session_uid = ?
  `).run(options.lastSeenAt || existing.last_seen_at || nowIso(), sessionUid);
  if (changed && options.bumpRevision !== false) {
    bumpTreeRevision({ db });
  }
  return db.prepare("SELECT * FROM agent_processes WHERE session_uid = ?").get(sessionUid);
}

function getProcess(projectId, sessionId, options = {}) {
  const db = options.db || getDb(options);
  return db.prepare("SELECT * FROM agent_processes WHERE session_uid = ?")
    .get(makeSessionUid(projectId, sessionId)) || null;
}

function listProjectProcesses(projectId, options = {}) {
  const db = options.db || getDb(options);
  return db.prepare("SELECT * FROM agent_processes WHERE project_id = ?").all(String(projectId));
}

function deleteProcess(projectId, sessionId, options = {}) {
  const db = options.db || getDb(options);
  const res = db.prepare("DELETE FROM agent_processes WHERE session_uid = ?")
    .run(makeSessionUid(projectId, sessionId));
  if (res.changes > 0 && options.bumpRevision !== false) bumpTreeRevision({ db });
  return res.changes > 0;
}

function reconcileDeadProcesses(isPidAliveFn, options = {}) {
  const db = options.db || getDb(options);
  const nowMs = typeof options.now === "function" ? options.now() : Date.now();
  const projectId = options.projectId ? String(options.projectId) : "";
  const rows = projectId
    ? db.prepare("SELECT * FROM agent_processes WHERE project_id = ? AND runtime_status != 'offline'").all(projectId)
    : db.prepare("SELECT * FROM agent_processes WHERE runtime_status != 'offline'").all();
  let updated = 0;
  for (const row of rows) {
    if (row.launch_mode === "wake" && row.wake_adapter) continue;
    const extra = parseJsonSafe(row.extra_json, {});
    const isExternalMcp = extra.mcp_bridge === true
      || (row.launch_mode === "mcp" && Boolean(row.agent_handle_hash));
    if (isExternalMcp) {
      const revoked = Boolean(extra.mcp_revoked_at || extra.mcp_superseded_by);
      const expiresAtMs = Date.parse(String(extra.mcp_lease_expires_at || ""));
      const leaseValid = !revoked && Number.isFinite(expiresAtMs) && expiresAtMs > nowMs;
      if (leaseValid) {
        // Legacy v5.2.0 rows persisted the global daemon's PID on MCP bridge
        // registrations. Heal dead legacy PIDs to NULL instead of taking a
        // live MCP lease offline across daemon restarts.
        const pid = Number(row.pid);
        if (Number.isInteger(pid) && pid > 0 && !isPidAliveFn(pid)) {
          db.prepare("UPDATE agent_processes SET pid = NULL WHERE session_uid = ?")
            .run(row.session_uid);
        }
        continue;
      }
      db.prepare(`
        UPDATE agent_processes
        SET runtime_status = 'offline', activity_state = '', activity_detail = '', pid = NULL
        WHERE session_uid = ?
      `).run(row.session_uid);
      updated += 1;
      continue;
    }
    const pid = Number(row.pid);
    if (Number.isInteger(pid) && pid > 0) {
      if (!isPidAliveFn(pid)) {
        db.prepare(`
          UPDATE agent_processes
          SET runtime_status = 'offline', activity_state = 'idle', activity_detail = ''
          WHERE session_uid = ?
        `).run(row.session_uid);
        updated += 1;
      }
    }
  }
  if (updated > 0 && options.bumpRevision !== false) {
    bumpTreeRevision({ db });
  }
  return updated;
}

module.exports = {
  upsertProcess,
  markProcessOffline,
  getProcess,
  listProjectProcesses,
  deleteProcess,
  reconcileDeadProcesses,
};
