"use strict";

const fs = require("fs");
const path = require("path");
const { canonicalProjectRoot, buildProjectId, trimTrailingSlashes } = require("./projectId");
const { getWorkspacePaths } = require("../../storage/paths");
const { getUfooHome, CONTROLLER_PROJECT_ID } = require("../../storage/home");
const { getDb, withTransaction } = require("../../storage/db");
const {
  ensureProject,
  getProjectById,
  getProjectByRoot,
  listProjects,
  updateProjectRuntimeState,
} = require("../../storage/repositories/projectRepo");

const DEFAULT_STALE_TTL_MS = 30 * 1000;

function canonicalizeForRecord(projectRoot) {
  const input = String(projectRoot || "").trim();
  if (!input) throw new Error("projectRoot is required");
  try {
    return canonicalProjectRoot(input);
  } catch {
    return trimTrailingSlashes(path.resolve(input));
  }
}

function resolveRuntimeDir(options = {}) {
  if (options.runtimeDir) return options.runtimeDir;
  if (process.env.UFOO_PROJECT_RUNTIME_DIR) return path.resolve(process.env.UFOO_PROJECT_RUNTIME_DIR);
  return path.join(getUfooHome(), "projects", "runtime");
}

function normalizeIsoTimestamp(value, fallback = new Date().toISOString()) {
  if (!value) return fallback;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return fallback;
  return parsed.toISOString();
}

function parseDaemonPid(value, fallback = null) {
  if (value === null || value === undefined || value === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function isPidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === "EPERM") return true;
    return false;
  }
}

function isSocketAlive(socketPath) {
  if (!socketPath || typeof socketPath !== "string") return false;
  if (!fs.existsSync(socketPath)) return false;
  try {
    return fs.statSync(socketPath).isSocket();
  } catch {
    return false;
  }
}

function projectPathExists(projectRoot) {
  try {
    fs.statSync(projectRoot);
    return true;
  } catch (err) {
    return !["ENOENT", "ENOTDIR"].includes(err.code);
  }
}

function normalizeStatus(value, fallback = "running") {
  const raw = String(value || "").trim().toLowerCase();
  if (["running", "dormant", "failed", "stale", "stopped"].includes(raw)) return raw;
  return fallback;
}

function rowToRuntimeEntry(row) {
  if (!row) return null;
  const paths = getWorkspacePaths(row.root_path);
  return {
    version: 2,
    project_id: row.id,
    workspace_key: row.workspace_key,
    project_root: row.root_path,
    project_name: row.name || path.basename(row.root_path) || row.root_path,
    daemon_pid: parseDaemonPid(row.daemon_pid, null),
    socket_path: String(row.socket_path || paths.ufooSock),
    status: normalizeStatus(row.runtime_status, "dormant"),
    visibility: row.visibility || "active",
    pinned: Boolean(row.pinned),
    last_seen: normalizeIsoTimestamp(row.last_seen_at || row.updated_at),
    last_switch_at: row.last_switch_at ? normalizeIsoTimestamp(row.last_switch_at) : undefined,
  };
}

function resolveRequestProjectRoot(projectId, requestedRoot, defaultRoot) {
  if (!projectId) return requestedRoot;
  if (!/^[0-9a-f]{12}$/.test(projectId)) throw new Error("Invalid project_id");
  let root = requestedRoot;
  if (!root) {
    if (defaultRoot && buildProjectId(defaultRoot) === projectId) {
      root = defaultRoot;
    } else {
      const row = getProjectById(projectId);
      if (row && row.root_path) root = row.root_path;
    }
  }
  if (!root || buildProjectId(root) !== projectId) throw new Error("Project identity mismatch");
  return root;
}

function dbOptionsFrom(options = {}) {
  if (options.db) return { db: options.db };
  const dir = options.runtimeDir || process.env.UFOO_PROJECT_RUNTIME_DIR;
  if (dir) {
    return { dbPath: path.join(path.resolve(dir), "state.db") };
  }
  return {};
}

function upsertProjectRuntime(entry = {}, options = {}) {
  const projectRoot = entry.projectRoot || entry.project_root;
  if (!projectRoot) throw new Error("projectRoot is required");
  const canonical = canonicalizeForRecord(projectRoot);
  const paths = getWorkspacePaths(canonical);
  const dbOpts = dbOptionsFrom(options);
  const db = getDb(dbOpts);

  const existing = getProjectByRoot(canonical, { db });
  const hasPidField = entry.daemonPid !== undefined || entry.daemon_pid !== undefined;
  const row = updateProjectRuntimeState(canonical, {
    projectName: entry.projectName || entry.project_name || (existing ? undefined : path.basename(canonical)),
    ...(hasPidField ? { daemonPid: parseDaemonPid(entry.daemonPid ?? entry.daemon_pid, null) } : {}),
    socketPath: entry.socketPath || entry.socket_path || (existing && existing.socket_path ? undefined : paths.ufooSock),
    status: normalizeStatus(entry.status, "running"),
    lastSeen: normalizeIsoTimestamp(entry.lastSeen || entry.last_seen || new Date().toISOString()),
    lastSwitchAt: entry.lastSwitchAt || entry.last_switch_at,
  }, {
    db,
    explicitAdd: options.explicitAdd === true,
    bumpRevision: options.bumpRevision === true,
  });

  return rowToRuntimeEntry(row);
}

function markProjectStopped(projectRoot, options = {}) {
  if (!projectRoot) return null;
  const canonical = canonicalizeForRecord(projectRoot);
  const db = getDb(dbOptionsFrom(options));
  const row = updateProjectRuntimeState(canonical, {
    status: "stopped",
    lastSeen: new Date().toISOString(),
  }, { db, createIfMissing: false });
  return row ? rowToRuntimeEntry(row) : null;
}

function markProjectDormant(projectRoot, options = {}) {
  if (!projectRoot) return null;
  const canonical = canonicalizeForRecord(projectRoot);
  const db = getDb(dbOptionsFrom(options));
  const row = updateProjectRuntimeState(canonical, {
    status: "dormant",
    daemonPid: process.pid,
    lastSeen: new Date().toISOString(),
  }, { db, createIfMissing: false });
  return row ? rowToRuntimeEntry(row) : null;
}

function validateProjectRuntime(entry = {}, options = {}) {
  if (!entry || typeof entry !== "object") return null;
  const staleTtlMs = Number.isFinite(options.staleTtlMs) ? options.staleTtlMs : DEFAULT_STALE_TTL_MS;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const pidAlive = isPidAlive(parseDaemonPid(entry.daemon_pid, null));
  const socketAlive = isSocketAlive(entry.socket_path);
  const running = pidAlive && socketAlive;

  const parsedLastSeen = new Date(entry.last_seen);
  const lastSeenMs = Number.isNaN(parsedLastSeen.getTime()) ? null : parsedLastSeen.getTime();
  const ageMs = lastSeenMs === null ? null : Math.max(0, nowMs - lastSeenMs);

  const projectExists = projectPathExists(entry.project_root);
  let status = normalizeStatus(entry.status, "dormant");
  if (running) {
    status = "running";
  } else if (status === "stopped" || status === "dormant" || status === "failed") {
    // Preserve explicit lifecycle state
  } else if (socketAlive && projectExists && status === "running") {
    status = "dormant";
  } else if (ageMs === null || ageMs > staleTtlMs) {
    status = "stale";
  }

  return {
    ...entry,
    status,
    validation: {
      project_exists: projectExists,
      pid_alive: pidAlive,
      socket_alive: socketAlive,
      stale_ttl_ms: staleTtlMs,
      age_ms: ageMs,
      validated_at: new Date(nowMs).toISOString(),
    },
  };
}

function listProjectRuntimes(options = {}) {
  const db = getDb(dbOptionsFrom(options));
  const rows = listProjects({
    db,
    includeArchived: options.includeArchived === true,
    includeHidden: options.includeHidden === true,
  });
  const mapped = rows
    .filter((row) => row.id !== CONTROLLER_PROJECT_ID)
    .map((row) => {
      const entry = rowToRuntimeEntry(row);
      return options.validate === false ? entry : validateProjectRuntime(entry, options);
    });
  mapped.sort((a, b) => {
    const aSeen = Date.parse(a.last_seen || 0) || 0;
    const bSeen = Date.parse(b.last_seen || 0) || 0;
    return bSeen - aSeen;
  });
  return mapped;
}

function getCurrentProjectRuntime(projectRoot, options = {}) {
  const db = getDb(dbOptionsFrom(options));
  const row = getProjectByRoot(projectRoot, { db });
  if (!row) return null;
  const entry = rowToRuntimeEntry(row);
  if (options.validate === false) return entry;
  return validateProjectRuntime(entry, options);
}

function archiveMissingProjectRuntimes(options = {}) {
  const db = getDb(dbOptionsFrom(options));
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const allRows = listProjects({ db, includeArchived: false, includeHidden: true });
  const archived = [];
  for (const raw of allRows) {
    const entry = rowToRuntimeEntry(raw);
    const validated = validateProjectRuntime(entry, { ...options, nowMs });
    if (
      validated.validation.project_exists
      || validated.validation.pid_alive
      || validated.validation.socket_alive
      || (validated.validation.age_ms !== null && validated.validation.age_ms <= DEFAULT_STALE_TTL_MS)
    ) {
      continue;
    }
    archived.push(validated);
    if (options.dryRun === false) {
      withTransaction((tx) => {
        tx.prepare("UPDATE projects SET visibility = 'archived', updated_at = ? WHERE id = ?")
          .run(new Date(nowMs).toISOString(), raw.id);
      }, { db });
    }
  }
  return { count: archived.length, archive_dir: "", projects: archived };
}

function runtimeFilePathByProjectId(projectId, options = {}) {
  return path.join(resolveRuntimeDir(options), `${projectId}.json`);
}

function runtimeFilePathByProjectRoot(projectRoot, options = {}) {
  return runtimeFilePathByProjectId(buildProjectId(projectRoot), options);
}

module.exports = {
  DEFAULT_STALE_TTL_MS,
  resolveRuntimeDir,
  resolveRequestProjectRoot,
  runtimeFilePathByProjectId,
  runtimeFilePathByProjectRoot,
  upsertProjectRuntime,
  markProjectStopped,
  markProjectDormant,
  listProjectRuntimes,
  getCurrentProjectRuntime,
  validateProjectRuntime,
  projectPathExists,
  archiveMissingProjectRuntimes,
  ensureProject,
};
