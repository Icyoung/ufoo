const fs = require("fs");
const os = require("os");
const path = require("path");

const { buildStatus } = require("../../../src/runtime/daemon/status");
const { getUfooPaths } = require("../../../src/coordination/state/paths");
const { appendControllerInboxEntry, normalizeReportInput } = require("../../../src/coordination/report/store");

describe("daemon status", () => {
  test("includes controller private inbox pending count", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-status-"));
    try {
      const paths = getUfooPaths(projectRoot);
      fs.mkdirSync(path.dirname(paths.agentsFile), { recursive: true });
      fs.writeFileSync(paths.agentsFile, JSON.stringify({ agents: {} }, null, 2));
      appendControllerInboxEntry(projectRoot, "ufoo-agent", normalizeReportInput({
        phase: "done",
        task_id: "brief-1",
        agent_id: "codex:1",
        summary: "delivered",
        scope: "private",
        controller_id: "ufoo-agent",
      }));

      const status = buildStatus(projectRoot);
      expect(status.controller.pending_total).toBe(1);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("returns empty status when bus file is missing", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-status-"));
    try {
      const status = buildStatus(projectRoot);
      expect(status.subscribers).toEqual([]);
      expect(status.active).toEqual([]);
      expect(status.unread.total).toBe(0);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("counts unread messages across queues", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-status-"));
    try {
      const paths = getUfooPaths(projectRoot);
      fs.mkdirSync(path.dirname(paths.agentsFile), { recursive: true });
      fs.writeFileSync(paths.agentsFile, JSON.stringify({ agents: {} }, null, 2));

      const queueDir = path.join(paths.busQueuesDir, "codex_abc");
      fs.mkdirSync(queueDir, { recursive: true });
      fs.writeFileSync(path.join(queueDir, "pending.jsonl"), '{"data":"a"}\n{"data":"b"}\n');

      const status = buildStatus(projectRoot);
      expect(status.unread.total).toBe(2);
      expect(status.unread.perSubscriber["codex_abc"]).toBe(2);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("counts open decisions", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-status-"));
    try {
      const paths = getUfooPaths(projectRoot);
      fs.mkdirSync(path.dirname(paths.agentsFile), { recursive: true });
      fs.writeFileSync(paths.agentsFile, JSON.stringify({ agents: {} }, null, 2));

      const decisionsDir = path.join(projectRoot, ".ufoo", "context", "decisions");
      fs.mkdirSync(decisionsDir, { recursive: true });
      fs.writeFileSync(path.join(decisionsDir, "0001-a.md"), "---\nstatus: open\n---\n# A");
      fs.writeFileSync(path.join(decisionsDir, "0002-b.md"), "---\nstatus: resolved\n---\n# B");

      const status = buildStatus(projectRoot);
      expect(status.decisions.open).toBe(1);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("normalizes cron tasks", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-status-"));
    try {
      const paths = getUfooPaths(projectRoot);
      fs.mkdirSync(path.dirname(paths.agentsFile), { recursive: true });
      fs.writeFileSync(paths.agentsFile, JSON.stringify({ agents: {} }, null, 2));

      const status = buildStatus(projectRoot, {
        cronTasks: [{ id: "c1", mode: "interval", intervalMs: 5000, prompt: "check" }],
      });
      expect(status.cron.count).toBe(1);
      expect(status.cron.tasks[0].id).toBe("c1");
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("reads group state", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-status-"));
    try {
      const paths = getUfooPaths(projectRoot);
      fs.mkdirSync(path.dirname(paths.agentsFile), { recursive: true });
      fs.writeFileSync(paths.agentsFile, JSON.stringify({ agents: { "codex:member": { status: "active", pid: process.pid } } }, null, 2));

      const groupsDir = path.join(projectRoot, ".ufoo", "groups");
      fs.mkdirSync(groupsDir, { recursive: true });
      fs.writeFileSync(
        path.join(groupsDir, "test-group.json"),
        JSON.stringify({
          group_id: "test-group",
          status: "active",
          template_alias: "build-lane",
          updated_at: "2024-01-01T00:00:00Z",
          members: [{ status: "active", subscriber_id: "codex:member" }, { status: "stopped" }],
        })
      );

      const status = buildStatus(projectRoot);
      expect(status.groups.count).toBe(1);
      expect(status.groups.active).toBe(1);
      expect(status.groups.items[0].members_total).toBe(2);
      expect(status.groups.items[0].members_active).toBe(1);
      expect(status.groups.items[0].status).toBe("partial");
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("an active group file cannot keep departed members online", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-status-"));
    try {
      const paths = getUfooPaths(projectRoot);
      fs.mkdirSync(path.dirname(paths.agentsFile), { recursive: true });
      fs.writeFileSync(paths.agentsFile, JSON.stringify({ agents: {
        "codex:closed": { status: "inactive", pid: process.pid },
        "codex:dead": { status: "active", pid: 2147483647, last_seen: new Date().toISOString() },
      } }));
      fs.mkdirSync(paths.groupsDir, { recursive: true });
      const file = path.join(paths.groupsDir, "build-lane.json");
      const runtime = { group_id: "build-lane", status: "active", members: [
        { subscriber_id: "codex:missing", status: "active" },
        { subscriber_id: "codex:closed", status: "active" },
        { subscriber_id: "codex:dead", status: "reused" },
      ] };
      fs.writeFileSync(file, JSON.stringify(runtime));

      const status = buildStatus(projectRoot);
      expect(status.groups.active).toBe(0);
      expect(status.groups.items[0]).toMatchObject({ status: "inactive", members_total: 3, members_active: 0 });
      expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(runtime);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("filters hidden ufoo-agent subscribers", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-status-"));
    try {
      const paths = getUfooPaths(projectRoot);
      fs.mkdirSync(path.dirname(paths.agentsFile), { recursive: true });
      fs.writeFileSync(
        paths.agentsFile,
        JSON.stringify({
          agents: {
            "ufoo-agent": { status: "active", nickname: "ufoo-agent" },
            "codex:abc": { status: "active", nickname: "builder" },
          },
        }, null, 2)
      );

      const status = buildStatus(projectRoot);
      // ufoo-agent should be filtered from active list
      expect(status.active).not.toContain("ufoo-agent");
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("prefers display nickname over scoped nickname in active meta", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-status-"));
    try {
      const paths = getUfooPaths(projectRoot);
      fs.mkdirSync(path.dirname(paths.agentsFile), { recursive: true });
      fs.writeFileSync(
        paths.agentsFile,
        JSON.stringify({
          agents: {
            "claude-code:abc": {
              status: "active",
              nickname: "builder",
              scoped_nickname: "neptune-builder",
            },
          },
        }, null, 2)
      );

      const status = buildStatus(projectRoot);
      expect(status.active_meta[0]).toEqual(expect.objectContaining({
        nickname: "builder",
        subscriber_id: "claude-code:abc",
        project_id: expect.any(String),
        display_nickname: "builder",
        display: "builder",
      }));
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("preserves worker model, thinking, permission, worktree, and group fields in active_meta", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-status-"));
    try {
      const paths = getUfooPaths(projectRoot);
      fs.mkdirSync(path.dirname(paths.agentsFile), { recursive: true });
      fs.writeFileSync(
        paths.agentsFile,
        JSON.stringify({
          agents: {
            "agy:8727f751": {
              agent_type: "agy",
              status: "active",
              pid: process.pid,
              nickname: "agy-1",
              launch_mode: "internal",
              model: "gemini-4-hydrogen-medium",
              thinking_level: "medium",
              permission_mode: "full_access",
              worktree_root: "/tmp/wt-agy",
              worktree_branch: "feat/agy",
              group_id: "grp-1",
              group_member_id: "lead",
              group_template_alias: "dev-pair",
              provider_session_id: "sess-123",
            },
          },
        }, null, 2)
      );

      const status = buildStatus(projectRoot);
      expect(status.active_meta[0]).toEqual(expect.objectContaining({
        id: "agy:8727f751",
        agent_type: "agy",
        model: "gemini-4-hydrogen-medium",
        thinking_level: "medium",
        permission_mode: "full_access",
        worktree_root: "/tmp/wt-agy",
        worktree_branch: "feat/agy",
        group_id: "grp-1",
        group_member_id: "lead",
        group_template_alias: "dev-pair",
        provider_session_id: "sess-123",
      }));
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
