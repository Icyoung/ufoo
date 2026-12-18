#!/usr/bin/env node
"use strict";

/**
 * One-click migration from legacy project-local `<project>/.ufoo` + scattered
 * `~/.ufoo/projects/runtime/*.json` to user-level `$UFOO_HOME` (default `~/.ufoo`):
 *   - `~/.ufoo/state.db` (SQLite WAL SSOT)
 *   - `~/.ufoo/workspaces/<slug>-<8hex>/`
 *   - `~/.ufoo/controller/`
 *
 * Usage:
 *   node scripts/migrate-to-user-home.js --dry-run
 *   node scripts/migrate-to-user-home.js --apply
 *   node scripts/migrate-to-user-home.js --apply --scan-dir ~/Code --scan-dir ~/Homelab
 *   node scripts/migrate-to-user-home.js --apply --cleanup-legacy
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const {
  canonicalPath,
  getUfooHome,
  getControllerDir,
  getWorkspacesDir,
  getRunDir,
  projectIdForRoot,
  workspaceKeyForRoot,
  isEphemeralPath,
  safeSessionDirName,
} = require("../src/storage/home");
const { getDb, withTransaction, closeAllDbs } = require("../src/storage/db");
const { getWorkspacePaths } = require("../src/storage/paths");
const {
  ensureControllerProject,
  ensureProject,
  pinProject,
  archiveProject,
  setActiveMainSession,
} = require("../src/storage/repositories/projectRepo");
const { upsertSession } = require("../src/storage/repositories/sessionRepo");
const { upsertProcess } = require("../src/storage/repositories/processRepo");
const { setUiState, bumpTreeRevision } = require("../src/storage/repositories/uiStateRepo");

const JUNK_BASENAMES = new Set([
  ".DS_Store",
  "daemon.lock",
  "ufoo-daemon.pid",
  "ufoo.sock",
  "all-agents.json",
]);

// Runtime-only legacy entries inside `<project>/.ufoo/` that are safe to delete
// during `--cleanup-legacy`. Declarative repo directories like `skills/`,
// `templates/`, `prompt-profiles/`, or custom user files are preserved.
const LEGACY_PROJECT_RUNTIME_ENTRIES = [
  "agent",
  "bus",
  "chat",
  "context",
  "daemon",
  "docs",
  "groups",
  "history",
  "mac",
  "browser",
  "online",
  "memory",
  "missions",
  "reviews",
  "reports",
  "run",
  "attachments",
  "bg",
  "sessions",
  "logs",
  "config.json",
  "mcp.json",
  "skills.json",
  "desktop-workflow-layout.json",
  "workflow-layout.json",
  "cron.json",
  ".DS_Store",
];

// Legacy controller directories dumped directly at `~/.ufoo/` root when
// `controllerRoot` previously equaled `os.homedir()`.
const LEGACY_CONTROLLER_ROOT_DIRS = [
  "agent",
  "bus",
  "chat",
  "context",
  "daemon",
  "groups",
  "history",
  "memory",
  "missions",
  "reviews",
  "attachments",
  "bg",
  "reports",
];

function expandHome(p) {
  if (!p) return "";
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function parseArgs(argv) {
  const opts = {
    apply: false,
    cleanupLegacy: false,
    scanDirs: [],
    ufooHome: "",
    quiet: false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") opts.apply = true;
    else if (arg === "--dry-run") opts.apply = false;
    else if (arg === "--cleanup-legacy") opts.cleanupLegacy = true;
    else if (arg === "--quiet") opts.quiet = true;
    else if (arg === "--scan-dir" && argv[i + 1]) {
      opts.scanDirs.push(path.resolve(expandHome(argv[++i])));
    } else if (arg === "--home" && argv[i + 1]) {
      opts.ufooHome = path.resolve(expandHome(argv[++i]));
    } else if (arg === "-h" || arg === "--help") {
      opts.help = true;
    }
  }
  return opts;
}

function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function detectGitCommonDir(root) {
  try {
    const res = spawnSync("git", ["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    });
    if (res.status === 0 && res.stdout.trim()) return canonicalPath(res.stdout.trim());
  } catch {
    // non-git project
  }
  return "";
}

function stopRunningDaemon(ufooHome) {
  const pidFiles = [
    path.join(ufooHome, "run", "ufoo-daemon.pid"),
    path.join(ufooHome, "daemon", "daemon.pid"),
  ];
  for (const pidFile of pidFiles) {
    if (!fs.existsSync(pidFile)) continue;
    const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
    try {
      process.kill(pid, "SIGTERM");
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0);
        } catch {
          break;
        }
      }
    } catch {
      // already stopped
    }
  }
}

function discoverLegacyProjects(ufooHome, scanDirs = [], options = {}) {
  const homeRoot = canonicalPath(options.homeDir || os.homedir());
  const controllerDir = canonicalPath(path.join(ufooHome, "controller"));
  const filterEphemeral = options.filterEphemeral !== false;
  const byRoot = new Map();
  let filteredEphemeralCount = 0;
  let missingCount = 0;

  const register = (rawRoot, meta = {}) => {
    if (!rawRoot) return;
    const root = canonicalPath(rawRoot);
    if (!root || root === homeRoot || root === controllerDir) return;
    if (filterEphemeral && isEphemeralPath(root)) {
      filteredEphemeralCount += 1;
      return;
    }
    if (!fs.existsSync(root)) {
      missingCount += 1;
      return;
    }
    const prev = byRoot.get(root) || {};
    byRoot.set(root, {
      root,
      name: meta.name || prev.name || path.basename(root) || root,
      lastSeen: [meta.lastSeen, prev.lastSeen].filter(Boolean).sort().pop() || "",
      hasLegacyDir: fs.existsSync(path.join(root, ".ufoo")),
    });
  };

  // 1. Read ~/.ufoo/projects/runtime/*.json
  const runtimeDir = path.join(ufooHome, "projects", "runtime");
  if (fs.existsSync(runtimeDir)) {
    for (const file of fs.readdirSync(runtimeDir).filter((f) => f.endsWith(".json"))) {
      const rec = readJsonSafe(path.join(runtimeDir, file));
      if (!rec || !rec.project_root) continue;
      register(rec.project_root, {
        name: rec.project_name || rec.name,
        lastSeen: rec.last_seen || rec.updated_at || "",
      });
    }
  }

  // 2. Also inspect desktop-archive.json and desktop-session-prefs.json for known roots
  const archive = readJsonSafe(path.join(ufooHome, "ui", "desktop-archive.json"), null);
  if (archive) {
    for (const entry of [
      ...(Array.isArray(archive.projects) ? archive.projects : []),
      ...(Array.isArray(archive.pinnedProjects) ? archive.pinnedProjects : []),
      ...(Array.isArray(archive.sessions) ? archive.sessions : []),
    ]) {
      if (entry && entry.root) register(entry.root);
    }
  }

  // 3. Optional directory scan (depth <= 2) for unregistered projects with `.ufoo`
  const scan = (dir, depth) => {
    if (depth > 2 || !fs.existsSync(dir)) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (fs.existsSync(path.join(full, ".ufoo"))) {
        register(full);
      } else {
        scan(full, depth + 1);
      }
    }
  };
  for (const dir of scanDirs) scan(dir, 0);

  return {
    projects: [...byRoot.values()].sort((a, b) => a.root.localeCompare(b.root)),
    filteredEphemeralCount,
    missingCount,
  };
}

function copyDirClean(src, dest, options = {}) {
  if (!fs.existsSync(src)) return 0;
  let stat;
  try {
    stat = fs.lstatSync(src);
  } catch {
    return 0;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return 0;
  const skipNames = options.skipNames || new Set();
  fs.mkdirSync(dest, { recursive: true });
  let copied = 0;
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (
      JUNK_BASENAMES.has(entry.name)
      || skipNames.has(entry.name)
      || /\.tmp\./.test(entry.name)
      || entry.name.endsWith(".sock")
    ) {
      continue;
    }
    if (entry.isSymbolicLink()) continue; // skip legacy symlinks such as .ufoo/docs
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copied += copyDirClean(from, to);
    } else if (entry.isFile()) {
      fs.copyFileSync(from, to);
      copied += 1;
    }
  }
  return copied;
}

function copyFileIfPresent(src, dest) {
  if (!fs.existsSync(src)) return false;
  try {
    if (!fs.lstatSync(src).isFile()) return false;
  } catch {
    return false;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  return true;
}

function splitBusSurfaceByLineage(legacyUfooDir, sessionLineages, wsPaths) {
  const eventsDir = path.join(legacyUfooDir, "bus", "events");
  if (!fs.existsSync(eventsDir)) return 0;

  const subToSession = new Map();
  for (const [sessionId, ids] of sessionLineages.entries()) {
    for (const subId of ids) subToSession.set(subId, sessionId);
  }
  if (subToSession.size === 0) return 0;

  const files = fs.readdirSync(eventsDir).filter((f) => f.endsWith(".jsonl")).sort();
  const buckets = new Map(); // sessionId -> string[]
  for (const file of files) {
    let raw = "";
    try {
      raw = fs.readFileSync(path.join(eventsDir, file), "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split("\n")) {
      if (!line || !line.includes('"agent_surface"')) continue;
      let evt;
      try {
        evt = JSON.parse(line);
      } catch {
        continue;
      }
      if (!evt || evt.event !== "agent_surface") continue;
      const sessionId = subToSession.get(String(evt.publisher || ""));
      if (!sessionId) continue;
      if (!buckets.has(sessionId)) buckets.set(sessionId, []);
      buckets.get(sessionId).push(line);
    }
  }

  let migratedEvents = 0;
  for (const [sessionId, lines] of buckets.entries()) {
    const outFile = wsPaths.sessionTranscriptFile(sessionId);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    // Idempotent merge with any existing transcript lines
    const seen = new Set();
    const merged = [];
    if (fs.existsSync(outFile)) {
      const existing = fs.readFileSync(outFile, "utf8").split("\n").filter(Boolean);
      for (const line of existing) {
        if (!seen.has(line)) {
          seen.add(line);
          merged.push(line);
        }
      }
    }
    for (const line of lines) {
      if (!seen.has(line)) {
        seen.add(line);
        merged.push(line);
        migratedEvents += 1;
      }
    }
    if (merged.length > 0) {
      fs.writeFileSync(outFile, `${merged.join("\n")}\n`, "utf8");
    }
  }
  return migratedEvents;
}

function migrateWorktrees(projectRoot, legacyWorktreesDir, targetWorktreesDir) {
  const movedMap = new Map(); // canonical oldPath -> canonical newPath
  const warnings = [];
  if (!fs.existsSync(legacyWorktreesDir)) return { moved: 0, movedMap, warnings };

  fs.mkdirSync(targetWorktreesDir, { recursive: true });
  let moved = 0;
  for (const entry of fs.readdirSync(legacyWorktreesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const from = path.join(legacyWorktreesDir, entry.name);
    const to = path.join(targetWorktreesDir, entry.name);
    if (fs.existsSync(to)) {
      warnings.push(`worktree target already exists, skipped: ${to}`);
      continue;
    }
    const res = spawnSync("git", ["-C", projectRoot, "worktree", "move", from, to], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15000,
    });
    if (res.status === 0) {
      moved += 1;
      movedMap.set(canonicalPath(from), canonicalPath(to));
    } else {
      warnings.push(`worktree move failed (${from}): ${(res.stderr || res.stdout || "").trim()}`);
    }
  }
  return { moved, movedMap, warnings };
}

function cleanupLegacyProjectDir(projectRoot) {
  const legacyDir = path.join(projectRoot, ".ufoo");
  if (!fs.existsSync(legacyDir)) return { removedEntries: 0, removedRoot: false, keptEntries: [] };

  let removedEntries = 0;
  for (const name of LEGACY_PROJECT_RUNTIME_ENTRIES) {
    const target = path.join(legacyDir, name);
    try {
      fs.lstatSync(target); // succeeds for broken symlinks too
      fs.rmSync(target, { recursive: true, force: true });
      removedEntries += 1;
    } catch {
      // entry does not exist
    }
  }

  // Remove empty worktrees dir only if all worktrees were moved out
  const wtDir = path.join(legacyDir, "worktrees");
  if (fs.existsSync(wtDir)) {
    try {
      const remainingWt = fs.readdirSync(wtDir).filter((n) => n !== ".DS_Store");
      if (remainingWt.length === 0) {
        fs.rmSync(wtDir, { recursive: true, force: true });
        removedEntries += 1;
      }
    } catch {
      // keep non-empty worktrees dir
    }
  }

  // Remove stray *.tmp.* files in .ufoo root
  try {
    for (const entry of fs.readdirSync(legacyDir)) {
      if (/\.tmp\./.test(entry)) {
        fs.rmSync(path.join(legacyDir, entry), { recursive: true, force: true });
        removedEntries += 1;
      }
    }
  } catch {
    // ignore
  }

  let keptEntries = [];
  let removedRoot = false;
  try {
    keptEntries = fs.readdirSync(legacyDir).filter((n) => n !== ".DS_Store");
    if (keptEntries.length === 0) {
      fs.rmSync(legacyDir, { recursive: true, force: true });
      removedRoot = true;
    }
  } catch {
    // ignore
  }
  return { removedEntries, removedRoot, keptEntries };
}

function classifyLegacyWorkers(legacyAgents, archivedSessionIds) {
  const active = [];
  const archived = [];
  let skipped = 0;
  for (const [subId, meta] of Object.entries(legacyAgents || {})) {
    if (!meta || typeof meta !== "object") continue;
    if (subId === "ufoo-agent" || meta.agent_type === "ufoo-agent") continue;
    if (meta.status !== "active" && !meta.provider_session_id) {
      skipped += 1;
      continue;
    }
    // Decision #3 (Option A):
    // - explicitly archived -> 'archived'
    // - legacy active -> 'active'
    // - legacy inactive with provider_session_id -> 'archived'
    const explicitlyArchived = archivedSessionIds.has(subId);
    const lifecycle = explicitlyArchived || meta.status !== "active" ? "archived" : "active";
    if (lifecycle === "active") active.push([subId, meta, lifecycle]);
    else archived.push([subId, meta, lifecycle]);
  }
  return { active, archived, skipped };
}

function runMigration(options = {}) {
  const env = { ...process.env };
  if (options.ufooHome) env.UFOO_HOME = path.resolve(options.ufooHome);
  const ufooHome = getUfooHome(env);
  const log = options.quiet ? () => {} : (msg) => console.log(msg);
  const now = new Date().toISOString();

  const discovery = discoverLegacyProjects(ufooHome, options.scanDirs || [], {
    homeDir: options.homeDir,
    filterEphemeral: options.filterEphemeral,
  });
  const projects = discovery.projects;

  const archive = readJsonSafe(path.join(ufooHome, "ui", "desktop-archive.json"), {
    projects: [],
    sessions: [],
    pinnedProjects: [],
  }) || { projects: [], sessions: [], pinnedProjects: [] };
  const prefs = readJsonSafe(path.join(ufooHome, "ui", "desktop-session-prefs.json"), {
    pinned: [],
    labels: [],
    archivedMeta: [],
  }) || { pinned: [], labels: [], archivedMeta: [] };

  const archivedRoots = new Set((archive.projects || []).map((p) => canonicalPath(p.root)));
  const pinnedProjectMap = new Map(
    (archive.pinnedProjects || [])
      .filter((p) => p && p.root)
      .map((p) => [canonicalPath(p.root), String(p.pinnedAt || now)])
  );

  const report = {
    mode: options.apply ? "apply" : "dry-run",
    ufooHome,
    discoveredProjects: projects.length,
    filteredEphemeralCount: discovery.filteredEphemeralCount,
    missingProjectsCount: discovery.missingCount,
    backupDir: "",
    projects: [],
    totals: {
      projects: 0,
      activeSessions: 0,
      archivedSessions: 0,
      skippedDeadWorkers: 0,
      surfaceEvents: 0,
      worktreesMoved: 0,
      controllerFilesCopied: 0,
      cleanedProjectDirs: 0,
      preservedDeclarativeDirs: [],
    },
    warnings: [],
  };

  log(`[migrate] Mode: ${options.apply ? "APPLY" : "DRY-RUN"}`);
  log(`[migrate] UFOO_HOME: ${ufooHome}`);
  log(
    `[migrate] Discovered ${projects.length} real projects `
    + `(filtered ${discovery.filteredEphemeralCount} ephemeral/test paths, ${discovery.missingCount} missing).`
  );

  if (!options.apply) {
    for (const proj of projects) {
      const visibility = archivedRoots.has(proj.root) ? "archived" : "active";
      const wsKey = workspaceKeyForRoot(proj.root);
      const legacyAgents = readJsonSafe(path.join(proj.root, ".ufoo", "agent", "all-agents.json"), { agents: {} })?.agents || {};
      const archivedSessionIds = new Set(
        (archive.sessions || []).filter((s) => s && s.root && canonicalPath(s.root) === proj.root).map((s) => s.id)
      );
      const { active, archived, skipped } = classifyLegacyWorkers(legacyAgents, archivedSessionIds);
      const declarativeKept = [];
      const legacyDir = path.join(proj.root, ".ufoo");
      if (fs.existsSync(legacyDir)) {
        for (const entry of fs.readdirSync(legacyDir)) {
          if (!LEGACY_PROJECT_RUNTIME_ENTRIES.includes(entry) && entry !== "worktrees" && !/\.tmp\./.test(entry)) {
            declarativeKept.push(entry);
          }
        }
      }
      report.projects.push({
        root: proj.root,
        name: proj.name,
        workspaceKey: wsKey,
        visibility,
        pinned: pinnedProjectMap.has(proj.root),
        activeWorkers: active.length,
        archivedWorkers: archived.length,
        skippedDeadWorkers: skipped,
        declarativeKept,
      });
      report.totals.projects += 1;
      report.totals.activeSessions += active.length;
      report.totals.archivedSessions += archived.length;
      report.totals.skippedDeadWorkers += skipped;
      log(
        `  - [${visibility}${pinnedProjectMap.has(proj.root) ? ",pinned" : ""}] `
        + `${proj.name} (${proj.root}) -> workspaces/${wsKey} | `
        + `active: ${active.length}, archived: ${archived.length}, skipped: ${skipped}`
        + (declarativeKept.length ? ` | preserve .ufoo/{${declarativeKept.join(",")}}` : "")
      );
    }
    log("\nRe-run with --apply to execute migration (add --cleanup-legacy to remove legacy runtime files while preserving .ufoo/skills etc.).");
    return report;
  }

  // 1. Stop running daemon & create safety backup
  stopRunningDaemon(ufooHome);
  const backupDir = path.join(ufooHome, "backups", `pre-v6-${Date.now()}`);
  fs.mkdirSync(backupDir, { recursive: true });
  for (const rel of ["config.json", "ui", "projects", "state.db"]) {
    const src = path.join(ufooHome, rel);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(backupDir, rel), { recursive: true });
    }
  }
  report.backupDir = backupDir;
  log(`[migrate] Backup created at ${backupDir}`);

  // 2. Initialize SQLite WAL DB and controller dir
  const db = getDb({ env });
  const controllerDir = getControllerDir(env);
  fs.mkdirSync(controllerDir, { recursive: true });
  fs.mkdirSync(getWorkspacesDir(env), { recursive: true });
  fs.mkdirSync(getRunDir(env), { recursive: true });

  ensureControllerProject({ db, env });

  // Migrate legacy onboarding state -> ui_state
  const legacyOnboarding = readJsonSafe(path.join(ufooHome, "ui", "onboarding.json"), null);
  if (legacyOnboarding && typeof legacyOnboarding === "object") {
    setUiState("onboarding", legacyOnboarding, { db });
  }

  // Migrate legacy controller directories dumped at ~/.ufoo/ root -> ~/.ufoo/controller/
  for (const dirName of LEGACY_CONTROLLER_ROOT_DIRS) {
    const srcDir = path.join(ufooHome, dirName);
    if (fs.existsSync(srcDir)) {
      const destDir = path.join(controllerDir, dirName);
      report.totals.controllerFilesCopied += copyDirClean(srcDir, destDir);
    }
  }

  // 3. Migrate each discovered project
  for (const proj of projects) {
    const legacyDir = path.join(proj.root, ".ufoo");
    const wsKey = workspaceKeyForRoot(proj.root);
    const projectId = projectIdForRoot(proj.root);
    const gitCommonDir = detectGitCommonDir(proj.root);
    const visibility = archivedRoots.has(proj.root) ? "archived" : "active";
    const pinnedAt = pinnedProjectMap.get(proj.root) || "";

    const legacyCfg = readJsonSafe(path.join(legacyDir, "config.json"), {}) || {};
    const mainSessionId = String(legacyCfg.agentConversationId || "main-default");

    const wsPaths = getWorkspacePaths(proj.root, { env });
    fs.mkdirSync(wsPaths.ufooDir, { recursive: true });
    fs.mkdirSync(wsPaths.sessionsDir, { recursive: true });

    // Move git worktrees first so we know their updated paths before writing sessions
    const wtResult = migrateWorktrees(
      proj.root,
      path.join(legacyDir, "worktrees"),
      wsPaths.worktreesDir
    );
    report.totals.worktreesMoved += wtResult.moved;
    report.warnings.push(...wtResult.warnings);

    // Prepare worker classification and prefs lookup
    const legacyAgents = readJsonSafe(path.join(legacyDir, "agent", "all-agents.json"), { agents: {} })?.agents || {};
    const archivedSessionIds = new Set(
      (archive.sessions || []).filter((s) => s && s.root && canonicalPath(s.root) === proj.root).map((s) => s.id)
    );
    const labelById = new Map(
      (prefs.labels || []).filter((l) => l && l.root && canonicalPath(l.root) === proj.root).map((l) => [l.id, l.label])
    );
    const pinById = new Map(
      (prefs.pinned || []).filter((p) => p && p.root && canonicalPath(p.root) === proj.root).map((p) => [p.id, p.pinnedAt || now])
    );
    const { active, archived, skipped } = classifyLegacyWorkers(legacyAgents, archivedSessionIds);
    const allWorkers = [...active, ...archived];

    const lastChatTs = (() => {
      try {
        const chatFile = path.join(legacyDir, "chat", "history.jsonl");
        if (!fs.existsSync(chatFile)) return "";
        const stat = fs.statSync(chatFile);
        const len = Math.min(stat.size, 65536);
        const buf = Buffer.alloc(len);
        const fd = fs.openSync(chatFile, "r");
        fs.readSync(fd, buf, 0, len, stat.size - len);
        fs.closeSync(fd);
        const lines = buf.toString("utf8").split("\n").filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          try {
            const parsed = JSON.parse(lines[i]);
            const rawTs = parsed && (parsed.ts || parsed.timestamp);
            if (rawTs && !Number.isNaN(Date.parse(rawTs))) return new Date(rawTs).toISOString();
          } catch {
            // ignore bad line
          }
        }
      } catch {
        // ignore read error
      }
      return "";
    })();
    const maxWorkerTs = allWorkers.reduce((best, [, meta]) => {
      const ts = String(meta.last_seen || meta.joined_at || "");
      return ts > best ? ts : best;
    }, "");
    const projectLastActiveAt = [lastChatTs, maxWorkerTs].filter(Boolean).sort().pop() || proj.lastSeen || now;

    const sessionLineages = new Map();

    // Atomic SQLite write for this project + all its sessions & offline processes
    withTransaction((txDb) => {
      ensureProject(proj.root, {
        db: txDb,
        env,
        bumpRevision: false,
        writeManifest: false,
        name: proj.name,
        visibility,
        runtimeStatus: "dormant",
        lastOpenedAt: proj.lastSeen || now,
        lastSeenAt: proj.lastSeen || now,
        lastActiveAt: projectLastActiveAt,
        forceLastActiveAt: true,
      });

      if (pinnedAt) {
        pinProject(proj.root, true, { db: txDb, env, bumpRevision: false });
        txDb.prepare("UPDATE projects SET pinned_at = ? WHERE id = ?").run(pinnedAt, projectId);
      }
      if (visibility === "archived") {
        archiveProject(proj.root, { db: txDb, env, bumpRevision: false });
      }
      setActiveMainSession(proj.root, mainSessionId, { db: txDb, env });

      // Main session row
      upsertSession(projectId, mainSessionId, {
        role: "main",
        engine: "ufoo",
        title: "Main",
        lifecycle: "active",
        model_provider: String(legacyCfg.agentProvider || ""),
        model: String(legacyCfg.agentModel || ""),
        thinking_level: String(legacyCfg.agentThinking || ""),
        permission_mode: String(legacyCfg.permissionMode || ""),
        created_at: proj.lastSeen || now,
        last_active_at: proj.lastSeen || now,
      }, { db: txDb, bumpRevision: false });

      // Worker session rows
      let orderIdx = 1;
      for (const [subId, meta, lifecycle] of allWorkers) {
        const engine = String(meta.agent_type || meta.type || (subId.includes(":") ? subId.split(":")[0] : "worker"));
        const customTitle = labelById.get(subId);
        const title = String(customTitle || meta.display_nickname || meta.nickname || subId);
        const titleCustom = customTitle ? 1 : 0;
        const workerPinnedAt = pinById.get(subId) || "";
        const isExternal = meta.launch_mode === "internal" ? 0 : 1;
        const createdAt = String(meta.joined_at || meta.last_seen || now);
        const lastActiveAt = String(meta.last_seen || createdAt);

        const rawWtRoot = String(meta.worktree_root || "");
        const updatedWtRoot = rawWtRoot
          ? (wtResult.movedMap.get(canonicalPath(rawWtRoot)) || rawWtRoot)
          : "";

        const previousIds = Array.from(new Set([
          meta.previous_subscriber_id,
          ...(Array.isArray(meta.previous_subscriber_ids) ? meta.previous_subscriber_ids : []),
        ].filter(Boolean).map(String)));

        upsertSession(projectId, subId, {
          role: "worker",
          engine,
          title,
          title_custom: titleCustom,
          lifecycle,
          pinned: Boolean(workerPinnedAt),
          pinned_at: workerPinnedAt,
          sort_order: orderIdx++,
          is_external: isExternal,
          provider_session_id: String(meta.provider_session_id || ""),
          model_provider: String(meta.model_provider || ""),
          model: String(meta.model || ""),
          thinking_level: String(meta.thinking_level || ""),
          permission_mode: String(meta.permission_mode || ""),
          group_id: String(meta.group_id || ""),
          group_member_id: String(meta.group_member_id || ""),
          group_template_alias: String(meta.group_template_alias || ""),
          worktree_root: updatedWtRoot,
          worktree_branch: String(meta.worktree_branch || ""),
          previous_ids: previousIds,
          created_at: createdAt,
          last_active_at: lastActiveAt,
          archived_at: lifecycle === "archived" ? now : "",
        }, {
          db: txDb,
          bumpRevision: false,
          forceTitle: Boolean(titleCustom),
          forceLifecycle: true,
          forcePin: Boolean(workerPinnedAt),
        });

        upsertProcess(projectId, subId, {
          subscriber_id: subId,
          pid: null,
          launch_mode: String(meta.launch_mode || "internal"),
          runtime_status: "offline",
          activity_state: "idle",
          activity_detail: "",
          host_name: String(meta.host_name || ""),
          wake_adapter: String(meta.wake_adapter || ""),
          last_seen_at: lastActiveAt,
        }, { db: txDb });

        sessionLineages.set(subId, new Set([subId, ...previousIds]));
      }
    }, { db });

    // Write workspace.json manifest
    fs.writeFileSync(
      wsPaths.workspaceManifestFile,
      `${JSON.stringify({
        version: 6,
        id: projectId,
        workspace_key: wsKey,
        root_path: proj.root,
        name: proj.name,
        git_common_dir: gitCommonDir,
        migrated_at: now,
      }, null, 2)}\n`,
      "utf8"
    );

    // Copy clean project config override (strip runtime-only keys now stored in SQLite)
    if (fs.existsSync(path.join(legacyDir, "config.json"))) {
      const cleanCfg = { ...legacyCfg };
      delete cleanCfg.agentConversationId;
      delete cleanCfg.agentModelRevision;
      fs.writeFileSync(wsPaths.configFile, `${JSON.stringify(cleanCfg, null, 2)}\n`, { mode: 0o600 });
    }

    // Split bus agent_surface events into per-session transcript.jsonl
    const surfaceEvents = splitBusSurfaceByLineage(legacyDir, sessionLineages, wsPaths);
    report.totals.surfaceEvents += surfaceEvents;

    // Copy durable workspace directories
    const dirCopies = [
      ["chat", wsPaths.chatDir],
      ["context", wsPaths.contextDir],
      ["memory", wsPaths.memoryDir],
      ["missions", wsPaths.missionsDir],
      ["reviews", wsPaths.reviewsDir],
      ["groups", wsPaths.groupsDir],
      ["history", wsPaths.historyDir],
      ["attachments", wsPaths.attachmentsDir],
      ["bg", wsPaths.bgDir],
      ["agent/bg", wsPaths.bgDir],
      ["browser", wsPaths.browserDir],
      ["mac", wsPaths.macDir],
      ["online", path.join(wsPaths.ufooDir, "online")],
      ["bus/events", wsPaths.busEventsDir],
    ];
    for (const [fromRel, destDir] of dirCopies) {
      copyDirClean(path.join(legacyDir, fromRel), destDir);
    }

    // Copy agent runtime directories (main/ucode sessions, excluding legacy all-agents.json & reports)
    copyDirClean(path.join(legacyDir, "agent"), wsPaths.agentDir, {
      skipNames: new Set(["bg", "reports.jsonl", "report-state.json"]),
    });

    // Copy individual config / state files
    copyFileIfPresent(path.join(legacyDir, "mcp.json"), wsPaths.mcpConfigFile);
    copyFileIfPresent(path.join(legacyDir, "skills.json"), wsPaths.skillsStateFile);
    copyFileIfPresent(path.join(legacyDir, "run", "cron.tasks.json"), wsPaths.cronFile);
    copyFileIfPresent(path.join(legacyDir, "desktop-workflow-layout.json"), wsPaths.workflowLayoutFile);
    copyFileIfPresent(path.join(legacyDir, "agent", "reports.jsonl"), wsPaths.reportsFile);
    copyFileIfPresent(path.join(legacyDir, "agent", "report-state.json"), wsPaths.reportStateFile);

    let cleanupInfo = null;
    if (options.cleanupLegacy && proj.hasLegacyDir) {
      cleanupInfo = cleanupLegacyProjectDir(proj.root);
      if (cleanupInfo.removedEntries > 0 || cleanupInfo.removedRoot) {
        report.totals.cleanedProjectDirs += 1;
      }
      if (cleanupInfo.keptEntries.length > 0) {
        report.totals.preservedDeclarativeDirs.push({
          root: proj.root,
          entries: cleanupInfo.keptEntries,
        });
      }
    }

    report.totals.projects += 1;
    report.totals.activeSessions += active.length;
    report.totals.archivedSessions += archived.length;
    report.totals.skippedDeadWorkers += skipped;
    report.projects.push({
      root: proj.root,
      name: proj.name,
      projectId,
      workspaceKey: wsKey,
      visibility,
      pinned: Boolean(pinnedAt),
      activeWorkers: active.length,
      archivedWorkers: archived.length,
      skippedDeadWorkers: skipped,
      surfaceEvents,
      worktreesMoved: wtResult.moved,
      cleanup: cleanupInfo,
    });
  }

  bumpTreeRevision({ db });

  // 4. Clean up legacy global state files when --cleanup-legacy is enabled
  if (options.cleanupLegacy) {
    for (const rel of [
      "projects",
      path.join("ui", "desktop-archive.json"),
      path.join("ui", "desktop-session-prefs.json"),
      path.join("ui", "onboarding.json"),
      "docs",
      ...LEGACY_CONTROLLER_ROOT_DIRS,
    ]) {
      const target = path.join(ufooHome, rel);
      try {
        fs.lstatSync(target);
        fs.rmSync(target, { recursive: true, force: true });
      } catch {
        // ignore missing
      }
    }
  }

  closeAllDbs();

  log(
    `[migrate] Done! Migrated ${report.totals.projects} projects, `
    + `${report.totals.activeSessions} active worker sessions, `
    + `${report.totals.archivedSessions} archived worker sessions `
    + `(skipped ${report.totals.skippedDeadWorkers} unrecoverable dead entries), `
    + `${report.totals.surfaceEvents} transcript events, `
    + `${report.totals.worktreesMoved} git worktrees.`
  );
  if (report.totals.preservedDeclarativeDirs.length > 0) {
    log("[migrate] Preserved declarative repo `.ufoo/` entries:");
    for (const item of report.totals.preservedDeclarativeDirs) {
      log(`  - ${item.root}/.ufoo/{${item.entries.join(", ")}}`);
    }
  }
  if (report.warnings.length > 0) {
    log(`[migrate] Warnings (${report.warnings.length}):`);
    for (const w of report.warnings) log(`  ! ${w}`);
  }
  return report;
}

if (require.main === module) {
  const opts = parseArgs(process.argv);
  if (opts.help) {
    console.log(
      "Usage: node scripts/migrate-to-user-home.js [--dry-run | --apply] [--cleanup-legacy] [--scan-dir <dir>] [--home <dir>]"
    );
    process.exit(0);
  }
  try {
    runMigration(opts);
  } catch (err) {
    console.error(`[migrate] Failed: ${err && err.stack ? err.stack : String(err)}`);
    process.exit(1);
  }
}

module.exports = {
  runMigration,
  discoverLegacyProjects,
  classifyLegacyWorkers,
  cleanupLegacyProjectDir,
};
