"use strict";

const { getDb, withTransaction } = require("../db");
const { bumpTreeRevision } = require("./uiStateRepo");
const { ensureProject, getProjectByRoot, touchProjectActivityById } = require("./projectRepo");

function nowIso() {
  return new Date().toISOString();
}

function makeSessionUid(projectId, sessionId) {
  return `${String(projectId)}::${String(sessionId)}`;
}

function parseJsonSafe(raw, fallback) {
  try {
    const parsed = JSON.parse(String(raw || ""));
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function normalizeEngine(meta = {}, sessionId = "") {
  const raw = String(meta.engine || meta.agent_type || meta.type || "").trim();
  if (raw) return raw;
  const idx = String(sessionId).indexOf(":");
  return idx > 0 ? String(sessionId).slice(0, idx) : "worker";
}

function upsertSession(projectId, sessionId, fields = {}, options = {}) {
  const db = options.db || getDb(options);
  const cleanProjectId = String(projectId || "").trim();
  const cleanId = String(sessionId || "").trim();
  if (!cleanProjectId || !cleanId) throw new Error("projectId and sessionId are required");

  const uid = makeSessionUid(cleanProjectId, cleanId);
  const existing = db.prepare("SELECT * FROM sessions WHERE uid = ?").get(uid);
  const now = nowIso();

  if (!existing) {
    const role = fields.role === "main" ? "main" : "worker";
    const engine = normalizeEngine(fields, cleanId);
    const title = String(fields.title || fields.display_nickname || fields.nickname || cleanId).trim();
    const titleCustom = fields.title_custom ? 1 : 0;
    const lifecycle = ["active", "archived", "deleted"].includes(fields.lifecycle) ? fields.lifecycle : "active";
    const pinned = fields.pinned ? 1 : 0;
    const pinnedAt = pinned ? String(fields.pinned_at || now) : "";
    const sortOrder = Number.isFinite(Number(fields.sort_order)) ? Number(fields.sort_order) : 0;
    const isExternal = fields.is_external ? 1 : 0;
    const prevIds = Array.isArray(fields.previous_ids) ? fields.previous_ids : [];
    const metaJson = JSON.stringify(fields.meta && typeof fields.meta === "object" ? fields.meta : {});
    const createdAt = String(fields.created_at || now);
    const lastActiveAt = String(fields.last_active_at || createdAt);
    const archivedAt = lifecycle === "archived" ? String(fields.archived_at || now) : "";

    db.prepare(`
      INSERT INTO sessions (
        uid, project_id, id, role, engine, title, title_custom, lifecycle,
        pinned, pinned_at, sort_order, is_external, provider_session_id,
        model_provider, model, thinking_level, permission_mode,
        group_id, group_member_id, group_template_alias,
        worktree_root, worktree_branch, previous_ids_json, meta_json,
        created_at, updated_at, last_active_at, archived_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      uid, cleanProjectId, cleanId, role, engine, title, titleCustom, lifecycle,
      pinned, pinnedAt, sortOrder, isExternal,
      String(fields.provider_session_id || ""),
      String(fields.model_provider || ""),
      String(fields.model || ""),
      String(fields.thinking_level || ""),
      String(fields.permission_mode || ""),
      String(fields.group_id || ""),
      String(fields.group_member_id || ""),
      String(fields.group_template_alias || ""),
      String(fields.worktree_root || ""),
      String(fields.worktree_branch || ""),
      JSON.stringify(prevIds),
      metaJson,
      createdAt, now, lastActiveAt, archivedAt
    );

    if (role === "worker" && lifecycle === "active" && options.touchProject !== false) {
      touchProjectActivityById(cleanProjectId, lastActiveAt, { db, bumpRevision: false });
    }
    if (options.bumpRevision !== false) bumpTreeRevision({ db });
    return db.prepare("SELECT * FROM sessions WHERE uid = ?").get(uid);
  }

  // CRITICAL INVARIANT: Never let automated runtime updates overwrite user-owned
  // lifecycle (archived/active), pin state, or custom title unless explicitly requested.
  const preserveUserTitle = existing.title_custom === 1 && options.forceTitle !== true;
  const nextTitle = preserveUserTitle
    ? existing.title
    : String(fields.title || fields.display_nickname || fields.nickname || existing.title || cleanId).trim();
  const nextTitleCustom = options.forceTitle === true
    ? (fields.title_custom ? 1 : 0)
    : existing.title_custom;
  const nextLifecycle = options.forceLifecycle === true && ["active", "archived", "deleted"].includes(fields.lifecycle)
    ? fields.lifecycle
    : existing.lifecycle;
  const nextPinned = options.forcePin === true ? (fields.pinned ? 1 : 0) : existing.pinned;
  const nextPinnedAt = options.forcePin === true
    ? (nextPinned ? String(fields.pinned_at || existing.pinned_at || now) : "")
    : existing.pinned_at;
  const nextArchivedAt = nextLifecycle === "archived"
    ? String(fields.archived_at || existing.archived_at || now)
    : "";

  const prevIds = Array.from(new Set([
    ...parseJsonSafe(existing.previous_ids_json, []),
    ...(Array.isArray(fields.previous_ids) ? fields.previous_ids : []),
  ].filter(Boolean)));
  const existingMeta = parseJsonSafe(existing.meta_json, {});
  const mergedMeta = fields.meta && typeof fields.meta === "object"
    ? { ...existingMeta, ...fields.meta }
    : existingMeta;

  const incomingLastActive = String(fields.last_active_at || "");
  const existingLastActive = String(existing.last_active_at || "");
  const nextLastActive = options.forceLastActiveAt === true && incomingLastActive
    ? incomingLastActive
    : (incomingLastActive && (!existingLastActive || incomingLastActive > existingLastActive)
      ? incomingLastActive
      : (existingLastActive || now));

  db.prepare(`
    UPDATE sessions SET
      engine = ?,
      title = ?,
      title_custom = ?,
      lifecycle = ?,
      pinned = ?,
      pinned_at = ?,
      is_external = ?,
      provider_session_id = ?,
      model_provider = ?,
      model = ?,
      thinking_level = ?,
      permission_mode = ?,
      group_id = ?,
      group_member_id = ?,
      group_template_alias = ?,
      worktree_root = ?,
      worktree_branch = ?,
      previous_ids_json = ?,
      meta_json = ?,
      updated_at = ?,
      last_active_at = ?,
      archived_at = ?
    WHERE uid = ?
  `).run(
    String(fields.engine || fields.agent_type || existing.engine),
    nextTitle,
    nextTitleCustom,
    nextLifecycle,
    nextPinned,
    nextPinnedAt,
    fields.is_external !== undefined ? (fields.is_external ? 1 : 0) : existing.is_external,
    String(fields.provider_session_id || existing.provider_session_id || ""),
    String(fields.model_provider !== undefined ? fields.model_provider : existing.model_provider),
    String(fields.model !== undefined ? fields.model : existing.model),
    String(fields.thinking_level !== undefined ? fields.thinking_level : existing.thinking_level),
    String(fields.permission_mode !== undefined ? fields.permission_mode : existing.permission_mode),
    String(fields.group_id !== undefined ? fields.group_id : existing.group_id),
    String(fields.group_member_id !== undefined ? fields.group_member_id : existing.group_member_id),
    String(fields.group_template_alias !== undefined ? fields.group_template_alias : existing.group_template_alias),
    String(fields.worktree_root !== undefined ? fields.worktree_root : existing.worktree_root),
    String(fields.worktree_branch !== undefined ? fields.worktree_branch : existing.worktree_branch),
    JSON.stringify(prevIds),
    JSON.stringify(mergedMeta),
    now,
    nextLastActive,
    nextArchivedAt,
    uid
  );

  if (existing.role === "worker" && nextLifecycle === "active" && nextLastActive > existingLastActive && options.touchProject !== false) {
    touchProjectActivityById(cleanProjectId, nextLastActive, { db, bumpRevision: false });
  }
  if (options.bumpRevision === true) bumpTreeRevision({ db });
  return db.prepare("SELECT * FROM sessions WHERE uid = ?").get(uid);
}

function getSession(projectId, sessionId, options = {}) {
  const db = options.db || getDb(options);
  return db.prepare("SELECT * FROM sessions WHERE uid = ?").get(makeSessionUid(projectId, sessionId)) || null;
}

function getSessionByRoot(projectRoot, sessionId, options = {}) {
  const project = getProjectByRoot(projectRoot, options);
  if (!project) return null;
  return getSession(project.id, sessionId, options);
}

function listProjectSessions(projectId, options = {}) {
  const db = options.db || getDb(options);
  const role = options.role || "worker";
  const lifecycles = Array.isArray(options.lifecycles) && options.lifecycles.length > 0
    ? options.lifecycles
    : ["active", "archived"];
  const placeholders = lifecycles.map(() => "?").join(", ");
  return db.prepare(`
    SELECT
      s.*,
      p.subscriber_id AS proc_subscriber_id,
      p.pid AS proc_pid,
      p.launch_mode AS proc_launch_mode,
      p.runtime_status AS proc_runtime_status,
      p.activity_state AS proc_activity_state,
      p.activity_detail AS proc_activity_detail,
      p.activity_since AS proc_activity_since,
      p.host_name AS proc_host_name,
      p.last_seen_at AS proc_last_seen_at,
      p.extra_json AS proc_extra_json
    FROM sessions s
    LEFT JOIN agent_processes p ON p.session_uid = s.uid
    WHERE s.project_id = ? AND s.role = ? AND s.lifecycle IN (${placeholders})
    ORDER BY
      s.pinned DESC,
      CASE WHEN s.pinned = 1 THEN s.pinned_at ELSE '' END ASC,
      COALESCE(NULLIF(s.last_active_at, ''), s.created_at) DESC,
      s.created_at DESC,
      s.id ASC
  `).all(String(projectId), role, ...lifecycles);
}

function renameSession(projectRoot, sessionId, title, options = {}) {
  const env = options.env || process.env;
  const cleanTitle = String(title || "").trim().slice(0, 80);
  if (!cleanTitle) throw new Error("Session name cannot be empty");
  return withTransaction((db) => {
    const project = ensureProject(projectRoot, { db, env, bumpRevision: false });
    const uid = makeSessionUid(project.id, sessionId);
    const existing = db.prepare("SELECT * FROM sessions WHERE uid = ?").get(uid);
    if (!existing) {
      upsertSession(project.id, sessionId, {
        title: cleanTitle,
        title_custom: 1,
      }, { db, forceTitle: true, bumpRevision: false });
    } else {
      db.prepare("UPDATE sessions SET title = ?, title_custom = 1, updated_at = ? WHERE uid = ?")
        .run(cleanTitle, nowIso(), uid);
    }
    const revision = bumpTreeRevision({ db });
    return { session: db.prepare("SELECT * FROM sessions WHERE uid = ?").get(uid), revision };
  }, options);
}

function pinSession(projectRoot, sessionId, pinned, options = {}) {
  const env = options.env || process.env;
  return withTransaction((db) => {
    const project = ensureProject(projectRoot, { db, env, bumpRevision: false });
    const uid = makeSessionUid(project.id, sessionId);
    const existing = db.prepare("SELECT * FROM sessions WHERE uid = ?").get(uid);
    if (!existing) return { session: null, pinned: false, revision: bumpTreeRevision({ db }) };
    const nextPinned = pinned ? 1 : 0;
    const pinnedAt = nextPinned ? (existing.pinned_at || nowIso()) : "";
    db.prepare("UPDATE sessions SET pinned = ?, pinned_at = ?, updated_at = ? WHERE uid = ?")
      .run(nextPinned, pinnedAt, nowIso(), uid);
    const revision = bumpTreeRevision({ db });
    return {
      session: db.prepare("SELECT * FROM sessions WHERE uid = ?").get(uid),
      pinned: Boolean(nextPinned),
      revision,
    };
  }, options);
}

function archiveSession(projectRoot, sessionId, options = {}) {
  const env = options.env || process.env;
  return withTransaction((db) => {
    const project = ensureProject(projectRoot, { db, env, bumpRevision: false });
    const uid = makeSessionUid(project.id, sessionId);
    const existing = db.prepare("SELECT * FROM sessions WHERE uid = ?").get(uid);
    if (!existing) return { session: null, revision: bumpTreeRevision({ db }) };
    const now = nowIso();
    db.prepare(`
      UPDATE sessions
      SET lifecycle = 'archived', pinned = 0, pinned_at = '', archived_at = ?, updated_at = ?
      WHERE uid = ?
    `).run(now, now, uid);
    const revision = bumpTreeRevision({ db });
    return { session: db.prepare("SELECT * FROM sessions WHERE uid = ?").get(uid), revision };
  }, options);
}

function unarchiveSession(projectRoot, sessionId, options = {}) {
  const env = options.env || process.env;
  return withTransaction((db) => {
    const project = ensureProject(projectRoot, { db, env, bumpRevision: false });
    const uid = makeSessionUid(project.id, sessionId);
    const existing = db.prepare("SELECT * FROM sessions WHERE uid = ?").get(uid);
    if (!existing) return { session: null, revision: bumpTreeRevision({ db }) };
    const now = nowIso();
    db.prepare(`
      UPDATE sessions
      SET lifecycle = 'active', archived_at = '', updated_at = ?
      WHERE uid = ?
    `).run(now, uid);
    const revision = bumpTreeRevision({ db });
    return { session: db.prepare("SELECT * FROM sessions WHERE uid = ?").get(uid), revision };
  }, options);
}

function deleteSession(projectRoot, sessionId, options = {}) {
  const env = options.env || process.env;
  return withTransaction((db) => {
    const project = getProjectByRoot(projectRoot, { db, env });
    if (!project) return { deleted: false, session: null, revision: bumpTreeRevision({ db }) };
    const uid = makeSessionUid(project.id, sessionId);
    const existing = db.prepare("SELECT * FROM sessions WHERE uid = ?").get(uid);
    if (!existing) return { deleted: false, session: null, revision: bumpTreeRevision({ db }) };
    // Hard delete cascades to agent_processes; zero possibility of ghost resurrection.
    db.prepare("DELETE FROM sessions WHERE uid = ?").run(uid);
    const revision = bumpTreeRevision({ db });
    return { deleted: true, session: existing, revision };
  }, options);
}

function touchSessionActivity(projectRoot, sessionId, timestamp = "", options = {}) {
  const env = options.env || process.env;
  const db = options.db || getDb({ env });
  const cleanSessionId = String(sessionId || "").trim();
  if (!cleanSessionId) return null;
  const project = getProjectByRoot(projectRoot, { db, env });
  if (!project) return null;
  const uid = makeSessionUid(project.id, cleanSessionId);
  const existing = db.prepare("SELECT * FROM sessions WHERE uid = ?").get(uid);
  const ts = String(timestamp || nowIso());
  if (!existing) {
    touchProjectActivityById(project.id, ts, { db, bumpRevision: options.bumpRevision });
    return null;
  }
  const prev = String(existing.last_active_at || "");
  const shouldUpdate = !prev || ts > prev || options.force === true;
  if (shouldUpdate) {
    db.prepare("UPDATE sessions SET last_active_at = ?, updated_at = ? WHERE uid = ?")
      .run(ts, nowIso(), uid);
    touchProjectActivityById(project.id, ts, { db, bumpRevision: false });
    const prevMs = Date.parse(prev);
    const nextMs = Date.parse(ts);
    const movedMeaningfully = !Number.isFinite(prevMs)
      || !Number.isFinite(nextMs)
      || (nextMs - prevMs) >= 10000;
    if (options.bumpRevision === true || (options.bumpRevision !== false && movedMeaningfully)) {
      bumpTreeRevision({ db });
    }
  }
  return db.prepare("SELECT * FROM sessions WHERE uid = ?").get(uid);
}

module.exports = {
  makeSessionUid,
  upsertSession,
  getSession,
  getSessionByRoot,
  listProjectSessions,
  renameSession,
  pinSession,
  archiveSession,
  unarchiveSession,
  deleteSession,
  touchSessionActivity,
};
