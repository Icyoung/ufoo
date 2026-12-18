"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  getUfooHome,
  getControllerDir,
  isEphemeralPath,
  workspaceKeyForRoot,
  projectIdForRoot,
} = require("../../../src/storage/home");
const { getDb, closeAllDbs } = require("../../../src/storage/db");
const { getWorkspacePaths } = require("../../../src/storage/paths");
const {
  ensureProject,
  getProjectByRoot,
  listVisibleProjects,
  pinProject,
  archiveProject,
  restoreProject,
  updateProjectRuntimeState,
  touchProjectActivity,
} = require("../../../src/storage/repositories/projectRepo");
const {
  upsertSession,
  getSession,
  renameSession,
  pinSession,
  archiveSession,
  unarchiveSession,
  deleteSession,
  touchSessionActivity,
} = require("../../../src/storage/repositories/sessionRepo");
const {
  upsertProcess,
  markProcessOffline,
  reconcileDeadProcesses,
} = require("../../../src/storage/repositories/processRepo");
const { getTreeRevision } = require("../../../src/storage/repositories/uiStateRepo");
const { queryProjectsTreeData } = require("../../../src/storage/repositories/treeQuery");
const { loadAgentsData, updateAgentsData } = require("../../../src/coordination/state/agentsStore");
const { loadConfig, saveConfig } = require("../../../src/config");

describe("src/storage SQLite WAL SSOT layer", () => {
  let tmpHome;
  let tmpProject;
  let prevUfooHome;

  beforeEach(() => {
    prevUfooHome = process.env.UFOO_HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-storage-home-"));
    tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-storage-proj-"));
    process.env.UFOO_HOME = tmpHome;
  });

  afterEach(() => {
    closeAllDbs();
    if (prevUfooHome === undefined) delete process.env.UFOO_HOME;
    else process.env.UFOO_HOME = prevUfooHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  });

  test("resolves all runtime paths under UFOO_HOME without touching project repo", () => {
    const ws = getWorkspacePaths(tmpProject);
    const home = getUfooHome();
    expect(ws.ufooDir.startsWith(path.join(home, "workspaces"))).toBe(true);
    expect(ws.ufooDir.startsWith(tmpProject)).toBe(false);
    expect(ws.declarativeDir).toBe(path.join(fs.realpathSync(tmpProject), ".ufoo"));
    expect(getControllerDir()).toBe(path.join(home, "controller"));
    expect(getControllerDir()).not.toBe(os.homedir());
    expect(fs.existsSync(path.join(tmpProject, ".ufoo"))).toBe(false);
  });

  test("filters ephemeral /tmp and /var/folders roots accurately", () => {
    expect(isEphemeralPath("/tmp")).toBe(true);
    expect(isEphemeralPath("/private/tmp")).toBe(true);
    expect(isEphemeralPath("/tmp/ufoo-test-abc")).toBe(true);
    expect(isEphemeralPath("/private/var/folders/ab/cd/T/ufoo-xyz")).toBe(true);
    expect(isEphemeralPath("/Users/demo/Code/my-app")).toBe(false);
  });

  test("keeps projects visible across stopped/dormant/stale runtime states until explicitly archived", () => {
    ensureProject(tmpProject, { name: "DemoApp" });
    updateProjectRuntimeState(tmpProject, { runtime_status: "stopped", daemon_pid: null });
    expect(listVisibleProjects().some((p) => p.root_path === fs.realpathSync(tmpProject))).toBe(true);

    updateProjectRuntimeState(tmpProject, { runtime_status: "stale" });
    expect(listVisibleProjects().some((p) => p.root_path === fs.realpathSync(tmpProject))).toBe(true);

    archiveProject(tmpProject);
    expect(listVisibleProjects().some((p) => p.root_path === fs.realpathSync(tmpProject))).toBe(false);

    restoreProject(tmpProject);
    expect(listVisibleProjects().some((p) => p.root_path === fs.realpathSync(tmpProject))).toBe(true);
  });

  test("decouples persistent worker sessions from process liveness and preserves user renames & pins", () => {
    const proj = ensureProject(tmpProject, { name: "DemoApp" });
    const revBefore = getTreeRevision();

    upsertSession(proj.id, "codex:1", {
      role: "worker",
      engine: "codex",
      title: "Codex-1",
      provider_session_id: "thread_abc",
    });
    upsertProcess(proj.id, "codex:1", {
      subscriber_id: "codex:1",
      pid: 999999,
      launch_mode: "internal",
      runtime_status: "running",
      activity_state: "working",
    });

    // User renames & pins the worker
    renameSession(tmpProject, "codex:1", "Auth Architect");
    pinSession(tmpProject, "codex:1", true);

    // Automated runtime refresh must NOT overwrite user title or pin
    upsertSession(proj.id, "codex:1", {
      engine: "codex",
      title: "codex:1",
      pinned: false,
    });
    const afterAuto = getSession(proj.id, "codex:1");
    expect(afterAuto.title).toBe("Auth Architect");
    expect(afterAuto.title_custom).toBe(1);
    expect(afterAuto.pinned).toBe(1);

    // Simulate OS process exit / daemon restart reconciliation
    const reconciled = reconcileDeadProcesses(() => false);
    expect(reconciled).toBeGreaterThanOrEqual(1);

    // Worker stays in active sidebar list as offline with custom label & pin intact
    const tree = queryProjectsTreeData();
    expect(tree.revision).toBeGreaterThan(revBefore);
    const node = tree.projects.find((p) => p.id === proj.id);
    expect(node).toBeDefined();
    expect(node.workers).toHaveLength(1);
    expect(node.workers[0]).toMatchObject({
      id: "codex:1",
      label: "Auth Architect",
      pinned: true,
      online: false,
      runtime_status: "offline",
    });

    // Explicit archive moves it to archived; unarchive brings it back under the exact same ID
    archiveSession(tmpProject, "codex:1");
    const afterArchive = queryProjectsTreeData().projects.find((p) => p.id === proj.id);
    expect(afterArchive.workers).toHaveLength(0);
    expect(afterArchive.archived.map((a) => a.id)).toContain("codex:1");

    unarchiveSession(tmpProject, "codex:1");
    const afterRestore = queryProjectsTreeData().projects.find((p) => p.id === proj.id);
    expect(afterRestore.workers.map((w) => w.id)).toEqual(["codex:1"]);
    expect(afterRestore.workers[0].label).toBe("Auth Architect");

    deleteSession(tmpProject, "codex:1");
    const afterDelete = queryProjectsTreeData().projects.find((p) => p.id === proj.id);
    expect(afterDelete.workers).toHaveLength(0);
    expect(afterDelete.archived).toHaveLength(0);
  });

  test("agentsStore stores ufoo-agent as role=main and never leaks it into sidebar workers", () => {
    const ws = getWorkspacePaths(tmpProject);
    updateAgentsData(ws.agentsFile, (data) => {
      data.agents["ufoo-agent"] = {
        agent_type: "ufoo-agent",
        status: "active",
        launch_mode: "internal",
        pid: process.pid,
      };
      data.agents["claude:1"] = {
        agent_type: "claude",
        nickname: "Reviewer",
        status: "active",
        launch_mode: "internal",
        pid: process.pid,
        provider_session_id: "sess_1",
      };
    });

    // No all-agents.json file written on disk
    expect(fs.existsSync(ws.agentsFile)).toBe(false);

    const loaded = loadAgentsData(ws.agentsFile);
    expect(loaded.agents["ufoo-agent"].status).toBe("active");
    expect(loaded.agents["claude:1"].nickname).toBe("Reviewer");

    // Tree query only includes claude:1 as a worker, never ufoo-agent
    const proj = getProjectByRoot(tmpProject);
    const tree = queryProjectsTreeData();
    const node = tree.projects.find((p) => p.id === proj.id);
    expect(node.workers.map((w) => w.id)).toEqual(["claude:1"]);
  });

  test("reads optional declarative <project>/.ufoo/config.json read-only while saving only to UFOO_HOME", () => {
    const declDir = path.join(tmpProject, ".ufoo");
    fs.mkdirSync(declDir, { recursive: true });
    const declConfigPath = path.join(declDir, "config.json");
    fs.writeFileSync(declConfigPath, JSON.stringify({ agentModel: "repo-default-model" }), "utf8");

    const loaded = loadConfig(tmpProject);
    expect(loaded.agentModel).toBe("repo-default-model");

    saveConfig(tmpProject, { agentModel: "user-override-model", agentConversationId: "main-conv-99" });

    // Repo declarative file remains completely untouched
    expect(JSON.parse(fs.readFileSync(declConfigPath, "utf8"))).toEqual({
      agentModel: "repo-default-model",
    });

    // Workspace override + SQLite active_main_session_id win on reload
    const reloaded = loadConfig(tmpProject);
    expect(reloaded.agentModel).toBe("user-override-model");
    expect(reloaded.agentConversationId).toBe("main-conv-99");
  });

  test("projectIdForRoot and workspaceKeyForRoot are deterministic", () => {
    expect(projectIdForRoot(tmpProject)).toMatch(/^[0-9a-f]{12}$/);
    expect(workspaceKeyForRoot(tmpProject)).toMatch(/^[a-z0-9-]+-[0-9a-f]{8}$/);
    expect(getDb()).toBeDefined();
    pinProject(tmpProject, true);
    expect(getProjectByRoot(tmpProject).pinned).toBe(1);
  });

  test("sorts projects and sessions by pinned first then ufoo last_active_at descending", () => {
    const projA = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-sort-a-"));
    const projB = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-sort-b-"));
    const projC = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-sort-c-"));
    try {
      const a = ensureProject(projA, {
        name: "Alpha",
        lastActiveAt: "2026-01-10T10:00:00.000Z",
        forceLastActiveAt: true,
      });
      const b = ensureProject(projB, {
        name: "Beta",
        lastActiveAt: "2026-03-20T10:00:00.000Z",
        forceLastActiveAt: true,
      });
      const c = ensureProject(projC, {
        name: "Gamma",
        lastActiveAt: "2026-02-15T10:00:00.000Z",
        forceLastActiveAt: true,
      });

      // Heartbeat / last_seen_at updates must NOT bump an older project above newer activity
      updateProjectRuntimeState(projA, {
        runtime_status: "running",
        last_seen_at: "2026-12-01T00:00:00.000Z",
      });

      // Sessions inside Beta with distinct last_active_at timestamps
      upsertSession(b.id, "codex:1", {
        role: "worker",
        engine: "codex",
        title: "Older",
        last_active_at: "2026-03-01T10:00:00.000Z",
        forceLastActiveAt: true,
      });
      upsertSession(b.id, "claude:1", {
        role: "worker",
        engine: "claude",
        title: "Newest",
        last_active_at: "2026-03-19T12:00:00.000Z",
        forceLastActiveAt: true,
      });
      upsertSession(b.id, "ucode:1", {
        role: "worker",
        engine: "ucode",
        title: "PinnedOldest",
        last_active_at: "2026-02-01T08:00:00.000Z",
        forceLastActiveAt: true,
      });
      pinSession(projB, "ucode:1", true);

      // Archived sessions sorted by last_active_at descending
      upsertSession(b.id, "codex:arch-old", {
        role: "worker",
        engine: "codex",
        title: "ArchivedOld",
        lifecycle: "archived",
        last_active_at: "2026-01-05T00:00:00.000Z",
        forceLastActiveAt: true,
      });
      upsertSession(b.id, "codex:arch-new", {
        role: "worker",
        engine: "codex",
        title: "ArchivedNew",
        lifecycle: "archived",
        last_active_at: "2026-03-15T00:00:00.000Z",
        forceLastActiveAt: true,
      });

      let tree = queryProjectsTreeData();
      expect(tree.projects.map((p) => p.label)).toEqual(["Beta", "Gamma", "Alpha"]);

      const betaNode = tree.projects.find((p) => p.id === b.id);
      expect(betaNode.last_active_at).toBe("2026-03-20T10:00:00.000Z");
      expect(betaNode.workers.map((w) => w.id)).toEqual(["ucode:1", "claude:1", "codex:1"]);
      expect(betaNode.workers[1].last_active_at).toBe("2026-03-19T12:00:00.000Z");
      expect(betaNode.archived.map((w) => w.id)).toEqual(["codex:arch-new", "codex:arch-old"]);

      // Activity on Alpha's worker bumps both session and Alpha to the top of unpinned projects
      upsertSession(a.id, "codex:2", {
        role: "worker",
        engine: "codex",
        title: "ActiveAlpha",
        last_active_at: "2026-01-10T10:00:00.000Z",
        forceLastActiveAt: true,
      });
      const revBefore = getTreeRevision();
      touchSessionActivity(projA, "codex:2", "2026-04-01T12:00:00.000Z", { bumpRevision: true });
      expect(getTreeRevision()).toBeGreaterThan(revBefore);

      tree = queryProjectsTreeData();
      expect(tree.projects.map((p) => p.label)).toEqual(["Alpha", "Beta", "Gamma"]);
      expect(tree.projects[0].last_active_at).toBe("2026-04-01T12:00:00.000Z");
      expect(tree.projects[0].workers[0].last_active_at).toBe("2026-04-01T12:00:00.000Z");

      // Pinning Gamma keeps it at the top even with older last_active_at
      pinProject(projC, true);
      touchProjectActivity(projB, "2026-05-01T00:00:00.000Z", { bumpRevision: true });
      tree = queryProjectsTreeData();
      expect(tree.projects.map((p) => p.label)).toEqual(["Gamma", "Beta", "Alpha"]);
    } finally {
      fs.rmSync(projA, { recursive: true, force: true });
      fs.rmSync(projB, { recursive: true, force: true });
      fs.rmSync(projC, { recursive: true, force: true });
    }
  });

  test("upgrades a v1 database missing projects.last_active_at seamlessly", () => {
    const { DatabaseSync } = require("node:sqlite");
    closeAllDbs();
    const dbPath = path.join(tmpHome, "state.db");
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (1, '2026-01-01T00:00:00.000Z');
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        workspace_key TEXT NOT NULL UNIQUE,
        root_path TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        git_common_dir TEXT NOT NULL DEFAULT '',
        visibility TEXT NOT NULL DEFAULT 'active',
        pinned INTEGER NOT NULL DEFAULT 0,
        pinned_at TEXT NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0,
        active_main_session_id TEXT NOT NULL DEFAULT 'main-default',
        runtime_status TEXT NOT NULL DEFAULT 'dormant',
        daemon_pid INTEGER,
        socket_path TEXT NOT NULL DEFAULT '',
        last_opened_at TEXT NOT NULL DEFAULT '',
        last_seen_at TEXT NOT NULL DEFAULT '',
        last_switch_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO projects (id, workspace_key, root_path, name, last_seen_at, created_at, updated_at)
      VALUES ('proj00000001', 'legacy-00000001', '/Users/demo/Legacy', 'Legacy', '2026-02-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z');
      CREATE TABLE sessions (
        uid TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'worker',
        engine TEXT NOT NULL DEFAULT 'worker',
        title TEXT NOT NULL DEFAULT '',
        title_custom INTEGER NOT NULL DEFAULT 0,
        lifecycle TEXT NOT NULL DEFAULT 'active',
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
      INSERT INTO sessions (uid, project_id, id, role, engine, title, created_at, updated_at, last_active_at)
      VALUES ('proj00000001::codex:1', 'proj00000001', 'codex:1', 'worker', 'codex', 'Codex 1', '2026-01-02T00:00:00.000Z', '2026-03-10T09:00:00.000Z', '2026-03-10T09:00:00.000Z');
    `);
    legacy.close();

    const db = getDb();
    const version = db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get();
    expect(version.v).toBe(2);
    const row = db.prepare("SELECT last_active_at FROM projects WHERE id = 'proj00000001'").get();
    expect(row.last_active_at).toBe("2026-03-10T09:00:00.000Z");
  });

  test("heartbeat last_seen updates through agentsStore do not bump session or project last_active_at", () => {
    const proj = ensureProject(tmpProject, {
      name: "IdleHeartbeatProj",
      lastActiveAt: "2026-03-01T10:00:00.000Z",
      forceLastActiveAt: true,
    });
    upsertSession(proj.id, "codex:hb1", {
      role: "worker",
      engine: "codex",
      title: "WorkerHB",
      created_at: "2026-03-01T09:00:00.000Z",
      last_active_at: "2026-03-01T10:00:00.000Z",
      forceLastActiveAt: true,
    });

    const ws = getWorkspacePaths(tmpProject);
    for (const passiveState of ["starting", "ready", "idle"]) {
      updateAgentsData(ws.agentsFile, (data) => {
        data.agents["codex:hb1"] = {
          ...(data.agents["codex:hb1"] || {}),
          agent_type: "codex",
          status: "active",
          launch_mode: "internal",
          activity_state: passiveState,
          activity_since: "2026-12-16T08:00:00.000Z",
          last_seen: "2026-12-16T08:00:00.000Z",
        };
      });
    }

    expect(getSession(proj.id, "codex:hb1").last_active_at).toBe("2026-03-01T10:00:00.000Z");
    expect(getProjectByRoot(tmpProject).last_active_at).toBe("2026-03-01T10:00:00.000Z");

    // Transitioning to active work DOES advance last_active_at
    updateAgentsData(ws.agentsFile, (data) => {
      data.agents["codex:hb1"].activity_state = "working";
      data.agents["codex:hb1"].activity_since = "2026-12-16T08:05:00.000Z";
    });
    expect(getSession(proj.id, "codex:hb1").last_active_at).toBe("2026-12-16T08:05:00.000Z");
    expect(getProjectByRoot(tmpProject).last_active_at).toBe("2026-12-16T08:05:00.000Z");
  });
});
