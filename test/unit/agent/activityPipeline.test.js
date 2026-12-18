/**
 * End-to-end test for activity_state visibility in the dashboard.
 * Simulates: agent runner writes → daemon saveBusData preserves → buildStatus reads → Rust snapshot projects
 */
const fs = require("fs");
const os = require("os");
const path = require("path");

const { getUfooPaths } = require("../../../src/coordination/state/paths");
const { saveAgentsData, loadAgentsData } = require("../../../src/coordination/state/agentsStore");
const { writeActivityState } = require("../../../src/agents/activity/activityStateWriter");
const { buildStatus } = require("../../../src/runtime/daemon/status");
const { normalizeStatusToAgentsSnapshot } = require("../../../src/app/chat/agentDirectory");
const { buildAgentMaps } = require("../../../src/app/chat/agentDirectory");

function makeTmpProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-e2e-activity-"));
  const paths = getUfooPaths(root);
  fs.mkdirSync(paths.agentDir, { recursive: true });
  fs.mkdirSync(paths.busDir, { recursive: true });
  fs.mkdirSync(paths.decisionsDir, { recursive: true });
  fs.mkdirSync(paths.reportsDir, { recursive: true });
  fs.mkdirSync(paths.busQueuesDir, { recursive: true });
  fs.mkdirSync(paths.busEventsDir, { recursive: true });
  fs.mkdirSync(paths.busLogsDir, { recursive: true });
  fs.mkdirSync(paths.busOffsetsDir, { recursive: true });
  fs.mkdirSync(paths.busDaemonDir, { recursive: true });
  fs.mkdirSync(paths.busDaemonCountsDir, { recursive: true });
  return { root, agentsFile: paths.agentsFile };
}

describe("activity_state end-to-end pipeline", () => {
  let tmpDir;
  let agentsFile;

  beforeEach(() => {
    const proj = makeTmpProject();
    tmpDir = proj.root;
    agentsFile = proj.agentsFile;
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("Step 1: writeActivityState writes to disk", () => {
    // Setup: agent joined with starting state
    saveAgentsData(agentsFile, {
      created_at: "2026-03-08T00:00:00.000Z",
      agents: {
        "claude-code:abc123": {
          agent_type: "claude-code", launch_mode: "internal",
          nickname: "builder",
          status: "active",
          activity_state: "starting",
          activity_since: "2026-03-08T00:00:00.000Z",
          joined_at: "2026-03-08T00:00:00.000Z",
          last_seen: "2026-03-08T00:00:00.000Z",
        },
      },
    });

    // agent runner marks working
    const changed = writeActivityState(agentsFile, "claude-code:abc123", "working", {
      since: Date.now(),
      force: true,
    });
    expect(changed).toBe(true);

    const data = loadAgentsData(agentsFile);
    expect(data.agents["claude-code:abc123"].activity_state).toBe("working");
  });

  test("Step 2: daemon saveBusData does NOT overwrite newer disk activity_state", () => {
    // Disk has working state (written by agent runner)
    saveAgentsData(agentsFile, {
      created_at: "2026-03-08T00:00:00.000Z",
      agents: {
        "claude-code:abc123": {
          agent_type: "claude-code", launch_mode: "internal",
          nickname: "builder",
          status: "active",
          activity_state: "working",
          activity_since: "2026-03-08T00:05:00.000Z",
          joined_at: "2026-03-08T00:00:00.000Z",
          last_seen: "2026-03-08T00:05:00.000Z",
        },
      },
    });

    // Daemon's in-memory busData has stale starting state from join()
    const daemonMemory = {
      created_at: "2026-03-08T00:00:00.000Z",
      agents: {
        "claude-code:abc123": {
          agent_type: "claude-code", launch_mode: "internal",
          nickname: "builder",
          status: "active",
          activity_state: "starting",
          activity_since: "2026-03-08T00:00:00.000Z",
          joined_at: "2026-03-08T00:00:00.000Z",
          last_seen: "2026-03-08T00:05:01.000Z",
        },
      },
    };

    // Daemon saves its in-memory state (e.g. after sending message)
    saveAgentsData(agentsFile, daemonMemory);

    // activity_state should still be "working" (disk was newer)
    const after = loadAgentsData(agentsFile);
    expect(after.agents["claude-code:abc123"].activity_state).toBe("working");
    expect(after.agents["claude-code:abc123"].activity_since).toBe("2026-03-08T00:05:00.000Z");
  });

  test("Step 3: buildStatus includes activity_state in active_meta", () => {
    saveAgentsData(agentsFile, {
      created_at: "2026-03-08T00:00:00.000Z",
      agents: {
        "claude-code:abc123": {
          agent_type: "claude-code", launch_mode: "internal",
          nickname: "builder",
          status: "active",
          activity_state: "working",
          activity_since: "2026-03-08T00:05:00.000Z",
          joined_at: "2026-03-08T00:00:00.000Z",
          last_seen: new Date().toISOString(),
          pid: process.pid,
        },
      },
    });

    const status = buildStatus(tmpDir);
    expect(status.active_meta).toHaveLength(1);
    expect(status.active_meta[0].activity_state).toBe("working");
    expect(status.active_meta[0].activity_since).toBe("2026-03-08T00:05:00.000Z");
  });

  test("Step 4: buildAgentMaps preserves activity_state in metaMap", () => {
    const metaList = [
      {
        id: "claude-code:abc123",
        nickname: "builder",
        display: "builder",
        launch_mode: "internal",
        activity_state: "working",
        activity_since: "2026-03-08T00:05:00.000Z",
      },
    ];

    const maps = buildAgentMaps(["claude-code:abc123"], metaList);
    const meta = maps.metaMap.get("claude-code:abc123");
    expect(meta).toBeDefined();
    expect(meta.activity_state).toBe("working");
  });

  test("Full pipeline: agent runner write → daemon overwrite → buildStatus → dashboard render", () => {
    // 1. Agent joins (daemon sets starting in-memory)
    const daemonMemory = {
      created_at: "2026-03-08T00:00:00.000Z",
      agents: {
        "claude-code:abc123": {
          agent_type: "claude-code", launch_mode: "internal",
          nickname: "builder",
          status: "active",
          activity_state: "starting",
          activity_since: "2026-03-08T00:00:00.000Z",
          joined_at: "2026-03-08T00:00:00.000Z",
          last_seen: "2026-03-08T00:00:00.000Z",
          pid: process.pid,
        },
      },
    };
    saveAgentsData(agentsFile, daemonMemory);

    // 2. agent runner detects ready then working
    writeActivityState(agentsFile, "claude-code:abc123", "ready", { force: true });
    writeActivityState(agentsFile, "claude-code:abc123", "working", { since: Date.now(), force: true });

    // 3. Daemon does a saveBusData (e.g. heartbeat, message send)
    daemonMemory.agents["claude-code:abc123"].last_seen = new Date().toISOString();
    saveAgentsData(agentsFile, daemonMemory);

    // 4. buildStatus reads from disk
    const status = buildStatus(tmpDir);
    expect(status.active_meta.length).toBe(1);
    expect(status.active_meta[0].activity_state).toBe("working");

    // 5. Chat builds meta map
    const maps = buildAgentMaps(status.active, status.active_meta);
    const meta = maps.metaMap.get("claude-code:abc123");
    expect(meta.activity_state).toBe("working");

    // 6. Dashboard renders
    const dashboard = normalizeStatusToAgentsSnapshot(status, { internalOnly: true });
    expect(dashboard.agents[0].activity_state).toBe("working");
    expect(dashboard.footer).toContain("*builder");
  });
});
