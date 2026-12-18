"use strict";

const fs = require("fs");
const path = require("path");
const { getStateDbPath } = require("./home");

let cachedDatabaseSync = null;

function getDatabaseSync() {
  if (!cachedDatabaseSync) {
    const originalEmitWarning = process.emitWarning;
    process.emitWarning = function emitWarningFiltered(warning, ...args) {
      const msg = typeof warning === "string" ? warning : warning && warning.message;
      if (msg && msg.includes("SQLite is an experimental feature")) {
        return;
      }
      return originalEmitWarning.call(this, warning, ...args);
    };
    try {
      ({ DatabaseSync: cachedDatabaseSync } = require("node:sqlite"));
    } finally {
      process.emitWarning = originalEmitWarning;
    }
  }
  return cachedDatabaseSync;
}

const SCHEMA_VERSION = 2;
const BUSY_TIMEOUT_MS = 15000;
const dbCache = new Map(); // resolvedDbPath -> DatabaseSync
const txDepthMap = new WeakMap(); // DatabaseSync -> active nested transaction depth
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function isSqliteBusyError(err) {
  if (!err) return false;
  const code = Number(err.errcode);
  if (Number.isFinite(code) && ((code & 0xff) === 5 || (code & 0xff) === 6)) {
    return true;
  }
  const msg = String(err.message || err.errstr || "");
  return /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg);
}

function sleepSync(ms) {
  if (ms > 0) {
    Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
  }
}

function runWithBusyRetry(fn, { maxAttempts = 12, baseDelayMs = 25, maxDelayMs = 250 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return fn();
    } catch (err) {
      if (!isSqliteBusyError(err) || attempt >= maxAttempts) {
        throw err;
      }
      const delay = Math.min(maxDelayMs, baseDelayMs * attempt) + Math.floor(Math.random() * 25);
      sleepSync(delay);
    }
  }
}

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    workspace_key TEXT NOT NULL UNIQUE,
    root_path TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    git_common_dir TEXT NOT NULL DEFAULT '',
    visibility TEXT NOT NULL DEFAULT 'active'
      CHECK (visibility IN ('active', 'archived', 'hidden')),
    pinned INTEGER NOT NULL DEFAULT 0,
    pinned_at TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    active_main_session_id TEXT NOT NULL DEFAULT 'main-default',
    runtime_status TEXT NOT NULL DEFAULT 'dormant'
      CHECK (runtime_status IN ('running', 'dormant', 'stopped', 'failed', 'stale')),
    daemon_pid INTEGER,
    socket_path TEXT NOT NULL DEFAULT '',
    last_opened_at TEXT NOT NULL DEFAULT '',
    last_seen_at TEXT NOT NULL DEFAULT '',
    last_switch_at TEXT NOT NULL DEFAULT '',
    last_active_at TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_projects_visibility
    ON projects(visibility, pinned DESC, pinned_at ASC, sort_order ASC, name COLLATE NOCASE ASC);

  CREATE TABLE IF NOT EXISTS sessions (
    uid TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'worker' CHECK (role IN ('main', 'worker')),
    engine TEXT NOT NULL DEFAULT 'worker',
    title TEXT NOT NULL DEFAULT '',
    title_custom INTEGER NOT NULL DEFAULT 0,
    lifecycle TEXT NOT NULL DEFAULT 'active'
      CHECK (lifecycle IN ('active', 'archived', 'deleted')),
    pinned INTEGER NOT NULL DEFAULT 0,
    pinned_at TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    is_external INTEGER NOT NULL DEFAULT 0,
    provider_session_id TEXT NOT NULL DEFAULT '',
    model_provider TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    thinking_level TEXT NOT NULL DEFAULT '',
    permission_mode TEXT NOT NULL DEFAULT '',
    group_id TEXT NOT NULL DEFAULT '',
    group_member_id TEXT NOT NULL DEFAULT '',
    group_template_alias TEXT NOT NULL DEFAULT '',
    worktree_root TEXT NOT NULL DEFAULT '',
    worktree_branch TEXT NOT NULL DEFAULT '',
    previous_ids_json TEXT NOT NULL DEFAULT '[]',
    meta_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_active_at TEXT NOT NULL DEFAULT '',
    archived_at TEXT NOT NULL DEFAULT '',
    UNIQUE(project_id, id)
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_project_lifecycle
    ON sessions(project_id, role, lifecycle, pinned DESC, pinned_at ASC, sort_order ASC, created_at ASC);

  CREATE TABLE IF NOT EXISTS agent_processes (
    session_uid TEXT PRIMARY KEY REFERENCES sessions(uid) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    subscriber_id TEXT NOT NULL,
    pid INTEGER,
    launch_mode TEXT NOT NULL DEFAULT 'internal',
    runtime_status TEXT NOT NULL DEFAULT 'offline'
      CHECK (runtime_status IN ('running', 'idle', 'sleeping', 'offline', 'error')),
    activity_state TEXT NOT NULL DEFAULT 'idle',
    activity_detail TEXT NOT NULL DEFAULT '',
    activity_since TEXT NOT NULL DEFAULT '',
    agent_handle_hash TEXT NOT NULL DEFAULT '',
    host_name TEXT NOT NULL DEFAULT '',
    host_inject_sock TEXT NOT NULL DEFAULT '',
    wake_adapter TEXT NOT NULL DEFAULT '',
    last_seen_at TEXT NOT NULL DEFAULT '',
    extra_json TEXT NOT NULL DEFAULT '{}',
    UNIQUE(project_id, subscriber_id)
  );
  CREATE INDEX IF NOT EXISTS idx_processes_project_status
    ON agent_processes(project_id, runtime_status);

  CREATE TABLE IF NOT EXISTS groups (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    template_alias TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'stopped',
    meta_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (project_id, id)
  );

  CREATE TABLE IF NOT EXISTS group_members (
    project_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    session_uid TEXT REFERENCES sessions(uid) ON DELETE SET NULL,
    template_agent_id TEXT NOT NULL DEFAULT '',
    role_config_json TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (project_id, group_id, member_id),
    FOREIGN KEY (project_id, group_id) REFERENCES groups(project_id, id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS ui_state (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

function ensureSchemaUpgrades(db) {
  const projCols = db.prepare("PRAGMA table_info(projects)").all();
  if (!projCols.some((c) => c && c.name === "last_active_at")) {
    db.exec("ALTER TABLE projects ADD COLUMN last_active_at TEXT NOT NULL DEFAULT ''");
    db.exec(`
      UPDATE projects
      SET last_active_at = COALESCE(
        NULLIF((SELECT MAX(s.last_active_at) FROM sessions s WHERE s.project_id = projects.id AND s.role = 'worker'), ''),
        NULLIF(last_seen_at, ''),
        NULLIF(last_opened_at, ''),
        created_at
      )
      WHERE last_active_at = ''
    `);
  }
}

function isSchemaReady(db) {
  try {
    const existing = db.prepare("SELECT version FROM schema_migrations WHERE version = ?").get(SCHEMA_VERSION);
    if (!existing) return false;
    const projCols = db.prepare("PRAGMA table_info(projects)").all();
    return projCols.some((c) => c && c.name === "last_active_at");
  } catch (err) {
    if (isSqliteBusyError(err)) throw err;
    return false;
  }
}

function openDatabase(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const DatabaseSync = getDatabaseSync();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
    runWithBusyRetry(() => {
      const modeRow = db.prepare("PRAGMA journal_mode").get();
      if (String(modeRow?.journal_mode || "").toLowerCase() !== "wal") {
        db.exec("PRAGMA journal_mode = WAL;");
      }
    });
    db.exec("PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
    if (!runWithBusyRetry(() => isSchemaReady(db))) {
      runWithBusyRetry(() => {
        db.exec("BEGIN IMMEDIATE");
        try {
          db.exec(SCHEMA_SQL);
          ensureSchemaUpgrades(db);
          db.prepare("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
            .run(SCHEMA_VERSION, new Date().toISOString());
          db.exec("COMMIT");
        } catch (err) {
          try { db.exec("ROLLBACK"); } catch { /* ignore */ }
          throw err;
        }
      });
    }
    return db;
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    throw err;
  }
}

function getDb(options = {}) {
  const dbPath = path.resolve(options.dbPath || getStateDbPath(options.env || process.env));
  let db = dbCache.get(dbPath);
  if (db) {
    // Re-open cleanly if the database file was deleted on disk (e.g. test reset).
    if (!fs.existsSync(dbPath)) {
      try { db.close(); } catch { /* ignore */ }
      dbCache.delete(dbPath);
      db = null;
    }
  }
  if (!db) {
    db = openDatabase(dbPath);
    dbCache.set(dbPath, db);
  }
  return db;
}

function withTransaction(fn, options = {}) {
  const db = options.db || getDb(options);
  const depth = txDepthMap.get(db) || 0;
  const savepoint = depth > 0 ? `ufoo_sp_${depth}` : "";
  if (depth === 0) {
    runWithBusyRetry(() => db.exec("BEGIN IMMEDIATE"));
  } else {
    db.exec(`SAVEPOINT ${savepoint}`);
  }
  txDepthMap.set(db, depth + 1);
  try {
    const result = fn(db);
    if (depth === 0) {
      db.exec("COMMIT");
    } else {
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    }
    return result;
  } catch (err) {
    try {
      if (depth === 0) {
        db.exec("ROLLBACK");
      } else {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      }
    } catch {
      // ignore rollback error if transaction wasn't active
    }
    throw err;
  } finally {
    if (depth === 0) txDepthMap.delete(db);
    else txDepthMap.set(db, depth);
  }
}

function closeDb(dbPath = "") {
  const target = path.resolve(dbPath || getStateDbPath());
  const db = dbCache.get(target);
  if (!db) return;
  dbCache.delete(target);
  try {
    db.close();
  } catch {
    // ignore close errors
  }
}

function closeAllDbs() {
  for (const [key, db] of [...dbCache.entries()]) {
    dbCache.delete(key);
    try {
      db.close();
    } catch {
      // ignore close errors
    }
  }
}

process.once("exit", () => {
  closeAllDbs();
});

module.exports = {
  SCHEMA_VERSION,
  getDb,
  withTransaction,
  closeDb,
  closeAllDbs,
};
