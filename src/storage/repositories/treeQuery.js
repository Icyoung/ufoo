"use strict";

const fs = require("fs");
const path = require("path");
const { getDb } = require("../db");
const { CONTROLLER_PROJECT_ID } = require("../home");
const { getTreeRevision } = require("./uiStateRepo");

function parseJsonSafe(raw, fallback = {}) {
  try {
    const parsed = JSON.parse(String(raw || ""));
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Single-query SSOT snapshot of all visible projects and their persistent sessions.
 * Decouples sidebar stability from transient OS process exits, daemon restarts,
 * and cross-directory polling races.
 */
function queryProjectsTreeData(options = {}) {
  const env = options.env || process.env;
  const db = options.db || getDb({ env });
  const revision = getTreeRevision({ db });

  const projectRows = db.prepare(`
    SELECT * FROM projects
    WHERE id != ? AND visibility = 'active'
    ORDER BY
      pinned DESC,
      CASE WHEN pinned = 1 THEN pinned_at ELSE '' END ASC,
      COALESCE(NULLIF(last_active_at, ''), NULLIF(last_opened_at, ''), NULLIF(last_seen_at, ''), created_at) DESC,
      name COLLATE NOCASE ASC,
      root_path ASC
  `).all(CONTROLLER_PROJECT_ID);

  if (projectRows.length === 0) {
    return { revision, projects: [] };
  }

  const projectIds = projectRows.map((p) => p.id);
  const placeholders = projectIds.map(() => "?").join(", ");
  const sessionRows = db.prepare(`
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
    WHERE s.project_id IN (${placeholders})
      AND s.role = 'worker'
      AND s.lifecycle IN ('active', 'archived')
    ORDER BY
      s.pinned DESC,
      CASE WHEN s.pinned = 1 THEN s.pinned_at ELSE '' END ASC,
      COALESCE(NULLIF(s.last_active_at, ''), s.created_at) DESC,
      s.created_at DESC,
      s.id ASC
  `).all(...projectIds);

  const sessionsByProject = new Map();
  for (const row of sessionRows) {
    let bucket = sessionsByProject.get(row.project_id);
    if (!bucket) {
      bucket = { active: [], archived: [] };
      sessionsByProject.set(row.project_id, bucket);
    }
    const extra = parseJsonSafe(row.proc_extra_json, {});
    const isInternal = row.is_external === 0 || row.proc_launch_mode === "internal";
    const runtimeStatus = String(row.proc_runtime_status || "offline");
    const online = runtimeStatus !== "offline";

    if (row.lifecycle === "active") {
      bucket.active.push({
        id: row.id,
        uid: row.uid,
        label: row.title || row.id,
        type: row.engine || "worker",
        internal: isInternal,
        external: !isInternal,
        runtime_status: runtimeStatus,
        online,
        activity_state: online ? String(row.proc_activity_state || "idle") : "offline",
        activity_detail: online ? String(row.proc_activity_detail || "") : "",
        group_id: String(row.group_id || ""),
        group_member_id: String(row.group_member_id || ""),
        group_template_alias: String(row.group_template_alias || ""),
        host_name: String(row.proc_host_name || extra.host_name || ""),
        launch_mode: String(row.proc_launch_mode || (isInternal ? "internal" : "external")),
        worktree_root: String(row.worktree_root || ""),
        worktree_branch: String(row.worktree_branch || ""),
        provider_session_id: String(row.provider_session_id || ""),
        model_provider: String(row.model_provider || ""),
        model: String(row.model || ""),
        thinking_level: String(row.thinking_level || ""),
        permission_mode: String(row.permission_mode || ""),
        pinned: Boolean(row.pinned),
        pinned_at: String(row.pinned_at || ""),
        created_at: String(row.created_at || ""),
        last_active_at: String(row.last_active_at || ""),
      });
    } else if (row.lifecycle === "archived") {
      bucket.archived.push({
        id: row.id,
        uid: row.uid,
        label: row.title || row.id,
        type: row.engine || "worker",
        archived_at: String(row.archived_at || row.updated_at || ""),
        created_at: String(row.created_at || ""),
        last_active_at: String(row.last_active_at || row.archived_at || row.created_at || ""),
        worktree_branch: String(row.worktree_branch || ""),
        recoverable: Boolean(row.provider_session_id || isInternal),
        active: online,
        internal: isInternal,
        provider_session_id: String(row.provider_session_id || ""),
      });
    }
  }

  const projects = projectRows.map((proj) => {
    const bucket = sessionsByProject.get(proj.id) || { active: [], archived: [] };
    const archived = bucket.archived
      .slice()
      .sort((a, b) => (
        String(b.last_active_at || b.archived_at || "").localeCompare(String(a.last_active_at || a.archived_at || ""))
        || a.id.localeCompare(b.id)
      ));
    let available = true;
    try {
      available = fs.existsSync(proj.root_path);
    } catch {
      available = true;
    }
    const maxWorkerActiveAt = bucket.active.reduce((best, w) => {
      const ts = String(w.last_active_at || w.created_at || "");
      return ts > best ? ts : best;
    }, "");
    const baseProjectActiveAt = String(
      proj.last_active_at || proj.last_opened_at || proj.last_seen_at || proj.created_at || ""
    );
    const effectiveLastActiveAt = maxWorkerActiveAt > baseProjectActiveAt
      ? maxWorkerActiveAt
      : baseProjectActiveAt;
    return {
      id: proj.id,
      workspace_key: proj.workspace_key,
      root: proj.root_path,
      label: proj.name || path.basename(proj.root_path) || proj.root_path,
      pinned: Boolean(proj.pinned),
      pinned_at: String(proj.pinned_at || ""),
      last_active_at: effectiveLastActiveAt,
      status: available ? String(proj.runtime_status || "dormant") : "unavailable",
      available,
      conversationId: String(proj.active_main_session_id || "main-default"),
      workers: bucket.active,
      archived,
      // Keep `recoverable` empty because all active sessions stay in `workers`
      // and all archived sessions live in `archived` — single unified model.
      recoverable: [],
    };
  });

  projects.sort((a, b) => (
    (Number(b.pinned) - Number(a.pinned))
    || (a.pinned && b.pinned ? String(a.pinned_at || "").localeCompare(String(b.pinned_at || "")) : 0)
    || String(b.last_active_at || "").localeCompare(String(a.last_active_at || ""))
    || a.label.localeCompare(b.label, undefined, { sensitivity: "base" })
    || a.root.localeCompare(b.root)
  ));

  return { revision, projects };
}

module.exports = {
  queryProjectsTreeData,
};
