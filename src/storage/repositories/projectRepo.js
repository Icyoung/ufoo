"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { getDb, withTransaction } = require("../db");
const {
  CONTROLLER_PROJECT_ID,
  canonicalPath,
  getControllerDir,
  getWorkspacesDir,
  isControllerRoot,
  isEphemeralPath,
  projectIdForRoot,
  shouldFilterEphemeralProjects,
  workspaceKeyForRoot,
} = require("../home");
const { bumpTreeRevision } = require("./uiStateRepo");

function nowIso() {
  return new Date().toISOString();
}

function detectGitCommonDir(root) {
  try {
    if (!root || !fs.existsSync(root)) return "";
    const res = spawnSync("git", ["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2500,
    });
    if (res.status === 0 && res.stdout.trim()) {
      return canonicalPath(res.stdout.trim());
    }
  } catch {
    // non-git workspace
  }
  return "";
}

function writeWorkspaceManifest(workspaceDir, record) {
  try {
    fs.mkdirSync(workspaceDir, { recursive: true });
    const manifestPath = path.join(workspaceDir, "workspace.json");
    const tmpPath = `${manifestPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify({
      version: 6,
      id: record.id,
      workspace_key: record.workspace_key,
      root_path: record.root_path,
      name: record.name,
      git_common_dir: record.git_common_dir || "",
      updated_at: record.updated_at,
    }, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, manifestPath);
  } catch {
    // best-effort manifest mirror
  }
}

function ensureControllerProject(options = {}) {
  const env = options.env || process.env;
  const db = options.db || getDb({ env });
  const existing = db.prepare("SELECT * FROM projects WHERE id = ?").get(CONTROLLER_PROJECT_ID);
  if (existing) return existing;
  const controllerDir = canonicalPath(getControllerDir(env));
  const now = nowIso();
  db.prepare(`
    INSERT OR IGNORE INTO projects (
      id, workspace_key, root_path, name, git_common_dir, visibility,
      pinned, pinned_at, sort_order, active_main_session_id,
      runtime_status, daemon_pid, socket_path, last_opened_at, last_seen_at,
      last_switch_at, created_at, updated_at
    ) VALUES (?, 'controller', ?, 'Global Controller', '', 'hidden', 0, '', -1, 'global-default', 'running', ?, '', ?, ?, '', ?, ?)
  `).run(CONTROLLER_PROJECT_ID, controllerDir, process.pid, now, now, now, now);
  return db.prepare("SELECT * FROM projects WHERE id = ?").get(CONTROLLER_PROJECT_ID);
}

function ensureSyntheticProject(scope, options = {}) {
  const env = options.env || process.env;
  const db = options.db || getDb({ env });
  const existing = db.prepare("SELECT * FROM projects WHERE id = ?").get(scope.projectId);
  if (existing) return existing;
  const now = nowIso();
  const rootPath = canonicalPath(scope.projectRoot || path.join(getWorkspacesDir(env), scope.workspaceKey));
  // Avoid root_path conflict with another synthetic scope in the same directory
  const uniqueRoot = db.prepare("SELECT 1 FROM projects WHERE root_path = ?").get(rootPath)
    ? `${rootPath}#${scope.projectId}`
    : rootPath;
  db.prepare(`
    INSERT OR IGNORE INTO projects (
      id, workspace_key, root_path, name, git_common_dir, visibility,
      pinned, pinned_at, sort_order, active_main_session_id,
      runtime_status, daemon_pid, socket_path, last_opened_at, last_seen_at,
      last_switch_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, '', 'hidden', 0, '', 0, 'main-default', 'dormant', NULL, '', '', ?, '', ?, ?)
  `).run(scope.projectId, scope.workspaceKey, uniqueRoot, path.basename(rootPath) || scope.workspaceKey, now, now, now);
  return db.prepare("SELECT * FROM projects WHERE id = ?").get(scope.projectId);
}

function ensureProject(projectRoot, options = {}) {
  const env = options.env || process.env;
  const db = options.db || getDb({ env });
  const raw = String(projectRoot || "").trim();
  if (!raw) throw new Error("projectRoot is required");
  const canonical = canonicalPath(raw);

  if (isControllerRoot(canonical, env)) {
    return ensureControllerProject({ db, env });
  }

  const existing = db.prepare("SELECT * FROM projects WHERE root_path = ?").get(canonical);
  if (existing) {
    const updates = [];
    const params = [];
    if (options.name && options.name !== existing.name) {
      updates.push("name = ?");
      params.push(String(options.name));
    }
    if (options.visibility && options.visibility !== existing.visibility) {
      updates.push("visibility = ?");
      params.push(options.visibility);
    }
    if (options.runtimeStatus && options.runtimeStatus !== existing.runtime_status) {
      updates.push("runtime_status = ?");
      params.push(options.runtimeStatus);
    }
    if (options.daemonPid !== undefined) {
      updates.push("daemon_pid = ?");
      params.push(Number.isFinite(Number(options.daemonPid)) ? Number(options.daemonPid) : null);
    }
    if (options.socketPath) {
      updates.push("socket_path = ?");
      params.push(String(options.socketPath));
    }
    if (options.lastSeenAt) {
      updates.push("last_seen_at = ?");
      params.push(String(options.lastSeenAt));
    }
    if (options.lastSwitchAt) {
      updates.push("last_switch_at = ?");
      params.push(String(options.lastSwitchAt));
    }
    if (options.lastOpenedAt) {
      updates.push("last_opened_at = ?");
      params.push(String(options.lastOpenedAt));
    }
    if (options.lastActiveAt && (!existing.last_active_at || String(options.lastActiveAt) > existing.last_active_at || options.forceLastActiveAt === true)) {
      updates.push("last_active_at = ?");
      params.push(String(options.lastActiveAt));
    }
    if (updates.length > 0) {
      updates.push("updated_at = ?");
      params.push(nowIso());
      params.push(existing.id);
      db.prepare(`UPDATE projects SET ${updates.join(", ")} WHERE id = ?`).run(...params);
      if (options.bumpRevision !== false && (options.visibility || options.name || options.lastActiveAt)) {
        bumpTreeRevision({ db });
      }
      return db.prepare("SELECT * FROM projects WHERE id = ?").get(existing.id);
    }
    return existing;
  }

  const id = options.projectId || projectIdForRoot(canonical);
  const workspaceKey = options.workspaceKey || workspaceKeyForRoot(canonical);
  const name = String(options.name || path.basename(canonical) || canonical);
  const ephemeralHidden = options.explicitAdd !== true
    && shouldFilterEphemeralProjects(env)
    && isEphemeralPath(canonical);
  const visibility = options.visibility || (ephemeralHidden ? "hidden" : "active");
  const gitCommonDir = options.skipGitDetect ? "" : detectGitCommonDir(canonical);
  const now = nowIso();
  const runtimeStatus = options.runtimeStatus || "dormant";
  const daemonPid = Number.isFinite(Number(options.daemonPid)) ? Number(options.daemonPid) : null;
  const socketPath = String(options.socketPath || "");

  db.prepare(`
    INSERT INTO projects (
      id, workspace_key, root_path, name, git_common_dir, visibility,
      pinned, pinned_at, sort_order, active_main_session_id,
      runtime_status, daemon_pid, socket_path, last_opened_at, last_seen_at,
      last_switch_at, last_active_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 0, '', 0, 'main-default', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      root_path = excluded.root_path,
      name = excluded.name,
      runtime_status = excluded.runtime_status,
      daemon_pid = COALESCE(excluded.daemon_pid, projects.daemon_pid),
      socket_path = CASE WHEN excluded.socket_path != '' THEN excluded.socket_path ELSE projects.socket_path END,
      last_seen_at = excluded.last_seen_at,
      last_active_at = CASE WHEN excluded.last_active_at > projects.last_active_at THEN excluded.last_active_at ELSE projects.last_active_at END,
      updated_at = excluded.updated_at
  `).run(
    id, workspaceKey, canonical, name, gitCommonDir, visibility,
    runtimeStatus, daemonPid, socketPath,
    options.lastOpenedAt || now,
    options.lastSeenAt || now,
    options.lastSwitchAt || "",
    options.lastActiveAt || options.lastSeenAt || options.lastOpenedAt || now,
    now, now
  );

  const created = db.prepare("SELECT * FROM projects WHERE id = ?").get(id);
  if (options.writeManifest !== false && created) {
    writeWorkspaceManifest(path.join(getWorkspacesDir(env), created.workspace_key), created);
  }
  if (options.bumpRevision !== false && visibility === "active") {
    bumpTreeRevision({ db });
  }
  return created;
}

function getProjectByRoot(projectRoot, options = {}) {
  const env = options.env || process.env;
  const db = options.db || getDb({ env });
  const raw = String(projectRoot || "").trim();
  if (!raw) return null;
  const canonical = canonicalPath(raw);
  if (isControllerRoot(canonical, env)) {
    return db.prepare("SELECT * FROM projects WHERE id = ?").get(CONTROLLER_PROJECT_ID) || null;
  }
  return db.prepare("SELECT * FROM projects WHERE root_path = ?").get(canonical) || null;
}

function getProjectById(projectId, options = {}) {
  const env = options.env || process.env;
  const db = options.db || getDb({ env });
  if (!projectId) return null;
  return db.prepare("SELECT * FROM projects WHERE id = ?").get(String(projectId)) || null;
}

function listProjects(options = {}) {
  const env = options.env || process.env;
  const db = options.db || getDb({ env });
  const includeHidden = options.includeHidden === true;
  const includeArchived = options.includeArchived === true;
  const vis = ["active"];
  if (includeArchived) vis.push("archived");
  if (includeHidden) vis.push("hidden");
  const placeholders = vis.map(() => "?").join(", ");
  return db.prepare(`
    SELECT * FROM projects
    WHERE id != ? AND visibility IN (${placeholders})
    ORDER BY
      pinned DESC,
      CASE WHEN pinned = 1 THEN pinned_at ELSE '' END ASC,
      COALESCE(NULLIF(last_active_at, ''), NULLIF(last_opened_at, ''), NULLIF(last_seen_at, ''), created_at) DESC,
      name COLLATE NOCASE ASC,
      root_path ASC
  `).all(CONTROLLER_PROJECT_ID, ...vis);
}

function listVisibleProjects(options = {}) {
  return listProjects({ ...options, includeArchived: false, includeHidden: false });
}

function pinProject(projectRoot, pinned, options = {}) {
  const env = options.env || process.env;
  return withTransaction((db) => {
    const project = ensureProject(projectRoot, { db, env, bumpRevision: false });
    const nextPinned = pinned ? 1 : 0;
    const pinnedAt = nextPinned ? (project.pinned_at || nowIso()) : "";
    db.prepare("UPDATE projects SET pinned = ?, pinned_at = ?, updated_at = ? WHERE id = ?")
      .run(nextPinned, pinnedAt, nowIso(), project.id);
    const revision = bumpTreeRevision({ db });
    return { project: db.prepare("SELECT * FROM projects WHERE id = ?").get(project.id), revision };
  }, options);
}

function setProjectVisibility(projectRoot, visibility, options = {}) {
  const env = options.env || process.env;
  return withTransaction((db) => {
    const project = getProjectByRoot(projectRoot, { db, env })
      || (visibility === "active" ? ensureProject(projectRoot, { db, env, explicitAdd: true, visibility: "active", bumpRevision: false }) : null);
    if (!project) return { project: null, revision: bumpTreeRevision({ db }) };
    db.prepare("UPDATE projects SET visibility = ?, updated_at = ? WHERE id = ?")
      .run(visibility, nowIso(), project.id);
    const revision = bumpTreeRevision({ db });
    return { project: db.prepare("SELECT * FROM projects WHERE id = ?").get(project.id), revision };
  }, options);
}

function archiveProject(projectRoot, options = {}) {
  return setProjectVisibility(projectRoot, "archived", options);
}

function restoreProject(projectRoot, options = {}) {
  return setProjectVisibility(projectRoot, "active", options);
}

function deleteProject(projectRoot, options = {}) {
  const env = options.env || process.env;
  return withTransaction((db) => {
    const project = getProjectByRoot(projectRoot, { db, env });
    if (!project || project.id === CONTROLLER_PROJECT_ID) {
      return { deleted: false, project: null, revision: bumpTreeRevision({ db }) };
    }
    if (options.purgeRow === true) {
      db.prepare("DELETE FROM projects WHERE id = ?").run(project.id);
    } else {
      // Remove from sidebar & reset sidebar pin, keeping workspace files on disk
      // (matches Delete project confirmation copy: "Files and chat history stay on disk").
      db.prepare("UPDATE projects SET visibility = 'archived', pinned = 0, pinned_at = '', updated_at = ? WHERE id = ?")
        .run(nowIso(), project.id);
    }
    const revision = bumpTreeRevision({ db });
    return { deleted: true, project, revision };
  }, options);
}

function setActiveMainSession(projectRoot, sessionId, options = {}) {
  const env = options.env || process.env;
  const cleanId = String(sessionId || "").trim() || "main-default";
  return withTransaction((db) => {
    const project = ensureProject(projectRoot, { db, env, bumpRevision: false });
    db.prepare("UPDATE projects SET active_main_session_id = ?, updated_at = ? WHERE id = ?")
      .run(cleanId, nowIso(), project.id);
    const revision = bumpTreeRevision({ db });
    return { projectId: project.id, sessionId: cleanId, revision };
  }, options);
}

function getActiveMainSession(projectRoot, options = {}) {
  const project = getProjectByRoot(projectRoot, options);
  return (project && project.active_main_session_id) || "main-default";
}

function updateProjectRuntimeState(projectRoot, patch = {}, options = {}) {
  const env = options.env || process.env;
  const db = options.db || getDb({ env });
  const canonical = canonicalPath(projectRoot);
  if (isControllerRoot(canonical, env)) {
    return ensureControllerProject({ db, env });
  }
  const existing = getProjectByRoot(canonical, { db, env });
  const shouldCreate = options.createIfMissing !== false;
  if (!existing && !shouldCreate) return null;

  const project = existing || ensureProject(canonical, {
    db,
    env,
    name: patch.projectName || patch.project_name,
    runtimeStatus: patch.status || "running",
    daemonPid: patch.daemonPid ?? patch.daemon_pid,
    socketPath: patch.socketPath || patch.socket_path,
    lastSeenAt: patch.lastSeen || patch.last_seen || nowIso(),
    lastSwitchAt: patch.lastSwitchAt || patch.last_switch_at || "",
    explicitAdd: options.explicitAdd === true,
    bumpRevision: false,
  });

  const nextStatus = patch.status || project.runtime_status || "running";
  const nextPid = patch.daemonPid !== undefined || patch.daemon_pid !== undefined
    ? (Number.isFinite(Number(patch.daemonPid ?? patch.daemon_pid)) ? Number(patch.daemonPid ?? patch.daemon_pid) : null)
    : project.daemon_pid;
  const nextSock = String(patch.socketPath || patch.socket_path || project.socket_path || "");
  const nextName = String(patch.projectName || patch.project_name || project.name || path.basename(canonical));
  const nextSeen = String(patch.lastSeen || patch.last_seen || nowIso());
  const nextSwitch = String(patch.lastSwitchAt || patch.last_switch_at || project.last_switch_at || "");

  db.prepare(`
    UPDATE projects
    SET name = ?, runtime_status = ?, daemon_pid = ?, socket_path = ?,
        last_seen_at = ?, last_switch_at = ?, updated_at = ?
    WHERE id = ?
  `).run(nextName, nextStatus, nextPid, nextSock, nextSeen, nextSwitch, nowIso(), project.id);

  if (options.bumpRevision === true) {
    bumpTreeRevision({ db });
  }
  return db.prepare("SELECT * FROM projects WHERE id = ?").get(project.id);
}

function touchProjectActivityById(projectId, timestamp = "", options = {}) {
  const env = options.env || process.env;
  const db = options.db || getDb({ env });
  const cleanId = String(projectId || "").trim();
  if (!cleanId || cleanId === CONTROLLER_PROJECT_ID) return null;
  const existing = db.prepare("SELECT id, last_active_at FROM projects WHERE id = ?").get(cleanId);
  if (!existing) return null;
  const ts = String(timestamp || nowIso());
  const prev = String(existing.last_active_at || "");
  if (prev && ts <= prev && options.force !== true) return existing;
  db.prepare("UPDATE projects SET last_active_at = ?, updated_at = ? WHERE id = ?")
    .run(ts, nowIso(), cleanId);
  const prevMs = Date.parse(prev);
  const nextMs = Date.parse(ts);
  const movedMeaningfully = !Number.isFinite(prevMs)
    || !Number.isFinite(nextMs)
    || (nextMs - prevMs) >= 10000;
  if (options.bumpRevision === true || (options.bumpRevision !== false && movedMeaningfully)) {
    bumpTreeRevision({ db });
  }
  return db.prepare("SELECT * FROM projects WHERE id = ?").get(cleanId);
}

function touchProjectActivity(projectRoot, timestamp = "", options = {}) {
  const env = options.env || process.env;
  const db = options.db || getDb({ env });
  const raw = String(projectRoot || "").trim();
  if (!raw) return null;
  const canonical = canonicalPath(raw);
  if (isControllerRoot(canonical, env)) return null;
  const existing = getProjectByRoot(canonical, { db, env });
  if (!existing) return null;
  return touchProjectActivityById(existing.id, timestamp, { ...options, db });
}

module.exports = {
  detectGitCommonDir,
  ensureControllerProject,
  ensureSyntheticProject,
  ensureProject,
  getProjectByRoot,
  getProjectById,
  listProjects,
  listVisibleProjects,
  pinProject,
  setProjectVisibility,
  archiveProject,
  restoreProject,
  deleteProject,
  setActiveMainSession,
  getActiveMainSession,
  updateProjectRuntimeState,
  touchProjectActivity,
  touchProjectActivityById,
};
