const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  normalizeAgentsData,
  saveAgentsData,
  loadAgentsData,
} = require("../../../src/coordination/state/agentsStore");
const { getRegistryLogPath } = require("../../../src/coordination/state/agentRegistryDiagnostics");

describe("agentsStore normalizeAgentsData", () => {
  test("heals double-prefixed subscriber id and leaked nickname object", () => {
    const result = normalizeAgentsData({
      agents: {
        "codex:codex:abc123": {
          agent_type: "codex",
          nickname: {
            parentPid: 12345,
            launchMode: "terminal",
            tmuxPane: "",
            tty: "/dev/ttys001",
          },
          status: "active",
          joined_at: "2026-02-12T00:00:00.000Z",
          last_seen: "2026-02-12T00:00:01.000Z",
        },
      },
    });

    expect(result.agents["codex:abc123"]).toMatchObject({
      agent_type: "codex",
      nickname: "",
      launch_mode: "terminal",
      tty: "/dev/ttys001",
      pid: 12345,
    });
    expect(result.agents["codex:codex:abc123"]).toBeUndefined();
  });

  test("heals underscore-prefixed corruption variant", () => {
    const result = normalizeAgentsData({
      agents: {
        "codex:codex_abc123": {
          status: "active",
        },
      },
    });

    expect(result.agents["codex:abc123"]).toMatchObject({ status: "active" });
    expect(result.agents["codex:codex_abc123"]).toBeUndefined();
  });

  test("deduplicates healed collisions by preferring active/newer", () => {
    const result = normalizeAgentsData({
      agents: {
        "codex:abc123": {
          status: "inactive",
          last_seen: "2026-02-12T00:00:00.000Z",
        },
        "codex:codex:abc123": {
          status: "active",
          last_seen: "2026-02-12T00:00:01.000Z",
        },
      },
    });

    expect(result.agents["codex:abc123"]).toMatchObject({
      status: "active",
      last_seen: "2026-02-12T00:00:01.000Z",
    });
  });
});

describe("agentsStore saveAgentsData external activity fields", () => {
  test("keeps newer disk activity state when in-memory snapshot is stale", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-agents-store-"));
    const filePath = path.join(dir, "all-agents.json");

    saveAgentsData(filePath, {
      created_at: "2026-03-08T00:00:00.000Z",
      agents: {
        "codex:abc123": {
          status: "active",
          activity_state: "working",
          activity_since: "2026-03-08T00:10:00.000Z",
        },
      },
    });

    const staleMemory = loadAgentsData(filePath);
    staleMemory.agents["codex:abc123"].activity_state = "starting";
    staleMemory.agents["codex:abc123"].activity_since = "2026-03-08T00:01:00.000Z";
    saveAgentsData(filePath, staleMemory);

    const after = loadAgentsData(filePath);
    expect(after.agents["codex:abc123"].activity_state).toBe("working");
    expect(after.agents["codex:abc123"].activity_since).toBe("2026-03-08T00:10:00.000Z");

    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("keeps newer in-memory activity state when it has newer timestamp", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-agents-store-"));
    const filePath = path.join(dir, "all-agents.json");

    saveAgentsData(filePath, {
      created_at: "2026-03-08T00:00:00.000Z",
      agents: {
        "codex:abc123": {
          status: "active",
          activity_state: "working",
          activity_since: "2026-03-08T00:01:00.000Z",
        },
      },
    });

    const freshMemory = loadAgentsData(filePath);
    freshMemory.agents["codex:abc123"].activity_state = "blocked";
    freshMemory.agents["codex:abc123"].activity_since = "2026-03-08T00:10:00.000Z";
    saveAgentsData(filePath, freshMemory);

    const after = loadAgentsData(filePath);
    expect(after.agents["codex:abc123"].activity_state).toBe("blocked");
    expect(after.agents["codex:abc123"].activity_since).toBe("2026-03-08T00:10:00.000Z");

    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("agentsStore diagnostics", () => {
  test("ignores stray unreadable legacy JSON files and reads cleanly from SQLite", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-agents-store-"));
    const filePath = path.join(dir, ".ufoo", "agent", "all-agents.json");
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, "{not json", "utf8");

    const loaded = loadAgentsData(filePath);
    expect(loaded.agents).toEqual({});
    expect(typeof getRegistryLogPath(filePath)).toBe("string");

    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("untracked snapshots preserve existing disk agents", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-agents-store-"));
    const filePath = path.join(dir, ".ufoo", "agent", "all-agents.json");
    saveAgentsData(filePath, {
      created_at: "2026-03-08T00:00:00.000Z",
      agents: {
        "codex:keep": { status: "active" },
        "codex:drop": { status: "active" },
      },
    });

    saveAgentsData(filePath, {
      created_at: "2026-03-08T00:00:00.000Z",
      agents: {
        "codex:keep": { status: "active" },
      },
    }, { source: "test.drop" });

    expect(Object.keys(loadAgentsData(filePath).agents).sort()).toEqual(["codex:drop", "codex:keep"]);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("stale snapshots preserve new registrations, independently updated fields, and explicit deletes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-agents-stale-"));
    const file = path.join(dir, "all-agents.json");
    try {
      saveAgentsData(file, { agents: { a: { status: "active", last_seen: "old" } } });
      const stale = loadAgentsData(file);
      const fresh = loadAgentsData(file);
      fresh.agents.b = { status: "active" };
      fresh.agents.a.native_delivery_ready = true;
      saveAgentsData(file, fresh);
      stale.agents.a.last_seen = "new";
      saveAgentsData(file, stale);
      const merged = loadAgentsData(file).agents;
      expect(merged.a).toMatchObject({ status: "active", last_seen: "new", native_delivery_ready: true });
      expect(merged.b).toMatchObject({ status: "active" });

      // Regular cleanup marks removed entries offline rather than deleting persistent sessions
      const removed = loadAgentsData(file);
      delete removed.agents.a;
      saveAgentsData(file, removed);
      expect(loadAgentsData(file).agents.a).toMatchObject({ status: "inactive", runtime_status: "offline" });

      // Explicit delete (allowDelete: true) permanently removes the session
      const removedHard = loadAgentsData(file);
      delete removedHard.agents.a;
      saveAgentsData(file, removedHard, { allowDelete: true });
      stale.agents.a.last_seen = "later";
      saveAgentsData(file, stale);
      expect(loadAgentsData(file).agents.a).toBeUndefined();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
