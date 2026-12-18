"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const { runMigration } = require("../../../scripts/migrate-to-user-home");
const { getDb, closeAllDbs } = require("../../../src/storage/db");
const { getWorkspacePaths } = require("../../../src/storage/paths");
const { queryProjectsTreeData } = require("../../../src/storage/repositories/treeQuery");
const { getUiState } = require("../../../src/storage/repositories/uiStateRepo");

describe("scripts/migrate-to-user-home.js", () => {
  let rootTmp;
  let fakeHome;
  let ufooHome;
  let projA;
  let projB;
  let prevUfooHome;

  beforeEach(() => {
    prevUfooHome = process.env.UFOO_HOME;
    rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-mig-"));
    fakeHome = path.join(rootTmp, "userhome");
    ufooHome = path.join(fakeHome, ".ufoo");
    projA = path.join(rootTmp, "projects", "alpha-app");
    projB = path.join(rootTmp, "projects", "beta-archived");

    fs.mkdirSync(path.join(ufooHome, "projects", "runtime"), { recursive: true });
    fs.mkdirSync(path.join(ufooHome, "ui"), { recursive: true });
    fs.mkdirSync(path.join(ufooHome, "chat", "global-history"), { recursive: true });
    fs.mkdirSync(path.join(projA, ".ufoo", "agent"), { recursive: true });
    fs.mkdirSync(path.join(projA, ".ufoo", "bus", "events"), { recursive: true });
    fs.mkdirSync(path.join(projA, ".ufoo", "chat"), { recursive: true });
    fs.mkdirSync(path.join(projA, ".ufoo", "skills", "repo-lint"), { recursive: true });
    fs.mkdirSync(path.join(projB, ".ufoo", "agent"), { recursive: true });

    // Legacy runtime registry entries (real + ephemeral junk + missing path)
    fs.writeFileSync(
      path.join(ufooHome, "projects", "runtime", "alpha.json"),
      JSON.stringify({ project_root: projA, project_name: "alpha-app", status: "stopped", last_seen: "2026-12-10T10:00:00Z" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(ufooHome, "projects", "runtime", "beta.json"),
      JSON.stringify({ project_root: projB, project_name: "beta-archived", status: "stopped", last_seen: "2026-12-09T10:00:00Z" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(ufooHome, "projects", "runtime", "junk-tmp.json"),
      JSON.stringify({ project_root: "/private/tmp/ufoo-test-junk-999", project_name: "junk" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(ufooHome, "projects", "runtime", "missing.json"),
      JSON.stringify({ project_root: path.join(rootTmp, "projects", "deleted-repo"), project_name: "deleted-repo" }),
      "utf8"
    );

    // Legacy UI archive + prefs + onboarding
    fs.writeFileSync(
      path.join(ufooHome, "ui", "desktop-archive.json"),
      JSON.stringify({
        projects: [{ root: projB, archivedAt: "2026-12-09T12:00:00Z" }],
        pinnedProjects: [{ root: projA, pinnedAt: "2026-12-10T09:00:00Z" }],
        sessions: [{ root: projA, id: "claude:archived-explicit" }],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(ufooHome, "ui", "desktop-session-prefs.json"),
      JSON.stringify({
        labels: [{ root: projA, id: "codex:active-1", label: "Custom Coder" }],
        pinned: [{ root: projA, id: "codex:active-1", pinnedAt: "2026-12-10T09:30:00Z" }],
        archivedMeta: [],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(ufooHome, "ui", "onboarding.json"),
      JSON.stringify({ completed: true, skipped: false, completedAt: "2026-12-01T00:00:00Z" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(ufooHome, "chat", "global-history", "ctrl.jsonl"),
      `${JSON.stringify({ type: "user", text: "hello controller" })}\n`,
      "utf8"
    );

    // Legacy project A data
    fs.writeFileSync(
      path.join(projA, ".ufoo", "config.json"),
      JSON.stringify({ agentModel: "gpt-5.4", agentConversationId: "main-conv-42" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(projA, ".ufoo", "chat", "history.jsonl"),
      `${JSON.stringify({ type: "user", text: "alpha msg" })}\n`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(projA, ".ufoo", "skills", "repo-lint", "SKILL.md"),
      "# Repo Lint Skill\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(projA, ".ufoo", "agent", "all-agents.json"),
      JSON.stringify({
        agents: {
          "ufoo-agent": { agent_type: "ufoo-agent", status: "active", launch_mode: "internal" },
          "codex:active-1": {
            agent_type: "codex",
            status: "active",
            launch_mode: "internal",
            provider_session_id: "thread_active",
            previous_subscriber_id: "codex:old-0",
            joined_at: "2026-12-10T08:00:00Z",
          },
          "codex:inactive-rec": {
            agent_type: "codex",
            status: "inactive",
            launch_mode: "internal",
            provider_session_id: "thread_old",
            nickname: "Old Worker",
          },
          "claude:archived-explicit": {
            agent_type: "claude",
            status: "active",
            launch_mode: "internal",
            provider_session_id: "sess_arch",
          },
          "codex:dead-junk": {
            agent_type: "codex",
            status: "inactive",
            launch_mode: "internal",
          },
        },
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(projA, ".ufoo", "bus", "events", "2026-12-10.jsonl"),
      [
        JSON.stringify({ event: "agent_surface", publisher: "codex:old-0", text: "part 1" }),
        JSON.stringify({ event: "agent_surface", publisher: "codex:active-1", text: "part 2" }),
        JSON.stringify({ event: "other", publisher: "codex:active-1", text: "ignored" }),
      ].join("\n") + "\n",
      "utf8"
    );

    // Legacy project B data (no declarative skills dir)
    fs.writeFileSync(
      path.join(projB, ".ufoo", "agent", "all-agents.json"),
      JSON.stringify({ agents: {} }),
      "utf8"
    );
  });

  afterEach(() => {
    closeAllDbs();
    if (prevUfooHome === undefined) delete process.env.UFOO_HOME;
    else process.env.UFOO_HOME = prevUfooHome;
    fs.rmSync(rootTmp, { recursive: true, force: true });
  });

  test("dry-run previews Option A split without mutating disk", () => {
    const report = runMigration({
      apply: false,
      ufooHome,
      homeDir: fakeHome,
      filterEphemeral: false, // test fixtures live inside os.tmpdir()
      quiet: true,
    });
    expect(report.mode).toBe("dry-run");
    expect(report.discoveredProjects).toBe(2);
    // Both deleted-repo and non-existent /private/tmp/ufoo-test-junk-999 are absent on disk
    expect(report.missingProjectsCount).toBe(2);
    const alpha = report.projects.find((p) => p.name === "alpha-app");
    expect(alpha).toMatchObject({
      visibility: "active",
      pinned: true,
      activeWorkers: 1,
      archivedWorkers: 2, // inactive recoverable + explicitly archived
      skippedDeadWorkers: 1,
      declarativeKept: ["skills"],
    });
    expect(fs.existsSync(path.join(ufooHome, "state.db"))).toBe(false);
  });

  test("apply migrates SQLite SSOT, splits transcripts idempotently, and preserves repo .ufoo/skills on cleanup", () => {
    const report = runMigration({
      apply: true,
      cleanupLegacy: true,
      ufooHome,
      homeDir: fakeHome,
      filterEphemeral: false,
      quiet: true,
    });

    expect(report.totals.projects).toBe(2);
    expect(report.totals.activeSessions).toBe(1);
    expect(report.totals.archivedSessions).toBe(2);
    expect(report.totals.skippedDeadWorkers).toBe(1);
    expect(report.totals.surfaceEvents).toBe(2);
    expect(fs.existsSync(report.backupDir)).toBe(true);

    // Verify SQLite state via queryProjectsTreeData
    process.env.UFOO_HOME = ufooHome;
    const tree = queryProjectsTreeData();
    // Only alpha-app is active; beta-archived is archived
    expect(tree.projects).toHaveLength(1);
    const alphaNode = tree.projects[0];
    expect(alphaNode.label).toBe("alpha-app");
    expect(alphaNode.pinned).toBe(true);
    expect(alphaNode.conversationId).toBe("main-conv-42");

    // Option A: active worker stays in active sidebar (offline, custom title & pin kept)
    expect(alphaNode.workers).toHaveLength(1);
    expect(alphaNode.workers[0]).toMatchObject({
      id: "codex:active-1",
      label: "Custom Coder",
      pinned: true,
      online: false,
      runtime_status: "offline",
    });

    // Option A: legacy inactive recoverable + explicitly archived go to archived
    const archivedIds = alphaNode.archived.map((a) => a.id).sort();
    expect(archivedIds).toEqual(["claude:archived-explicit", "codex:inactive-rec"]);

    // Onboarding migrated into ui_state
    expect(getUiState("onboarding", null)).toMatchObject({ completed: true });

    // Controller legacy chat copied to ~/.ufoo/controller/chat/
    expect(
      fs.existsSync(path.join(ufooHome, "controller", "chat", "global-history", "ctrl.jsonl"))
    ).toBe(true);

    // Per-session lineage transcript migrated (both old-0 and active-1 merged)
    const wsA = getWorkspacePaths(projA);
    const transcriptFile = wsA.sessionTranscriptFile("codex:active-1");
    expect(fs.existsSync(transcriptFile)).toBe(true);
    const lines = fs.readFileSync(transcriptFile, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("part 1");
    expect(lines[1]).toContain("part 2");

    // Project chat history copied
    expect(fs.existsSync(path.join(wsA.chatDir, "history.jsonl"))).toBe(true);

    // Cleanup legacy preserved repo declarative .ufoo/skills/ in projA while removing runtime files
    expect(fs.existsSync(path.join(projA, ".ufoo", "skills", "repo-lint", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(projA, ".ufoo", "agent"))).toBe(false);
    expect(fs.existsSync(path.join(projA, ".ufoo", "bus"))).toBe(false);
    expect(fs.existsSync(path.join(projA, ".ufoo", "config.json"))).toBe(false);

    // Cleanup legacy removed empty .ufoo completely in projB
    expect(fs.existsSync(path.join(projB, ".ufoo"))).toBe(false);

    // Legacy global projects/ and ui/ files cleaned up
    expect(fs.existsSync(path.join(ufooHome, "projects"))).toBe(false);
    expect(fs.existsSync(path.join(ufooHome, "ui", "desktop-archive.json"))).toBe(false);
    expect(getDb()).toBeDefined();
  });
});
