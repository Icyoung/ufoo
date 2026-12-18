const fs = require("fs");
const os = require("os");
const path = require("path");
const { getUfooPaths } = require("../../../src/coordination/state/paths");
const { loadAgentsData, saveAgentsData } = require("../../../src/coordination/state/agentsStore");
const { createActivityStatePublisher } = require("../../../src/agents/activity/activityStatePublisher");

function makeTmpProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-pub-"));
  const paths = getUfooPaths(root);
  fs.mkdirSync(paths.agentDir, { recursive: true });
  fs.mkdirSync(paths.busQueuesDir, { recursive: true });
  fs.mkdirSync(paths.busEventsDir, { recursive: true });
  fs.mkdirSync(paths.busLogsDir, { recursive: true });
  fs.mkdirSync(paths.busOffsetsDir, { recursive: true });
  fs.mkdirSync(paths.busDaemonDir, { recursive: true });
  fs.mkdirSync(paths.busDaemonCountsDir, { recursive: true });
  return { root, agentsFile: paths.agentsFile };
}

function writeAgents(agentsFile, agents) {
  saveAgentsData(agentsFile, {
    created_at: "2026-03-08T00:00:00.000Z",
    agents,
  });
}

describe("activityStatePublisher", () => {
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

  test("publish writes state and deduplicates", () => {
    writeAgents(agentsFile, {
      "codex:abc": { status: "active", activity_state: "starting" },
    });

    const pub = createActivityStatePublisher({
      agentsFile,
      subscriber: "codex:abc",
      projectRoot: tmpDir,
    });

    const first = pub.publish("working");
    expect(first).toBe(true);

    const data = loadAgentsData(agentsFile);
    expect(data.agents["codex:abc"].activity_state).toBe("working");

    // Same state → deduplicated
    const second = pub.publish("working");
    expect(second).toBe(false);
  });

  test("publish with force=false respects priority", () => {
    writeAgents(agentsFile, {
      "codex:abc": { status: "active", activity_state: "working" },
    });

    const pub = createActivityStatePublisher({
      agentsFile,
      subscriber: "codex:abc",
      projectRoot: tmpDir,
      force: false,
    });

    // idle should NOT overwrite working when force=false
    const changed = pub.publish("idle");
    expect(changed).toBe(false);

    const data = loadAgentsData(agentsFile);
    expect(data.agents["codex:abc"].activity_state).toBe("working");
  });

  test("publish with force=true overwrites priority states", () => {
    writeAgents(agentsFile, {
      "codex:abc": { status: "active", activity_state: "working" },
    });

    const pub = createActivityStatePublisher({
      agentsFile,
      subscriber: "codex:abc",
      projectRoot: tmpDir,
      force: true,
    });

    const changed = pub.publish("idle");
    expect(changed).toBe(true);

    const data = loadAgentsData(agentsFile);
    expect(data.agents["codex:abc"].activity_state).toBe("idle");
  });

  test("publish can override force for a single state transition", () => {
    writeAgents(agentsFile, {
      "codex:abc": { status: "active", activity_state: "working" },
    });

    const pub = createActivityStatePublisher({
      agentsFile,
      subscriber: "codex:abc",
      projectRoot: tmpDir,
      force: false,
    });

    expect(pub.publish("idle")).toBe(false);
    expect(pub.publish("idle", {}, { force: true })).toBe(true);
    expect(pub.getLastState()).toBe("idle");

    const data = loadAgentsData(agentsFile);
    expect(data.agents["codex:abc"].activity_state).toBe("idle");
  });

  test("force override keeps subsequent transitions publishable", () => {
    writeAgents(agentsFile, {
      "codex:abc": { status: "active", activity_state: "working" },
    });

    const pub = createActivityStatePublisher({
      agentsFile,
      subscriber: "codex:abc",
      projectRoot: tmpDir,
      force: false,
    });

    expect(pub.publish("idle", {}, { force: true })).toBe(true);
    expect(pub.publish("working")).toBe(true);

    const data = loadAgentsData(agentsFile);
    expect(data.agents["codex:abc"].activity_state).toBe("working");
  });

  test("getLastState tracks published state", () => {
    writeAgents(agentsFile, {
      "codex:abc": { status: "active", activity_state: "starting" },
    });

    const pub = createActivityStatePublisher({
      agentsFile,
      subscriber: "codex:abc",
      projectRoot: tmpDir,
    });

    expect(pub.getLastState()).toBe("");
    pub.publish("ready");
    expect(pub.getLastState()).toBe("ready");
    pub.publish("working");
    expect(pub.getLastState()).toBe("working");
  });

  test("publishes detail and emits same-state detail transitions", () => {
    writeAgents(agentsFile, {
      "codex:abc": { status: "active", activity_state: "starting" },
    });

    const pub = createActivityStatePublisher({
      agentsFile,
      subscriber: "codex:abc",
      projectRoot: tmpDir,
    });

    expect(pub.publish("working", { detail: "thinking" })).toBe(true);
    expect(pub.publish("working", { detail: "thinking" })).toBe(false);
    expect(pub.publish("working", { detail: "tool bash" })).toBe(true);
    expect(pub.getLastDetail()).toBe("tool bash");

    const data = loadAgentsData(agentsFile);
    expect(data.agents["codex:abc"].activity_state).toBe("working");
    expect(data.agents["codex:abc"].activity_detail).toBe("tool bash");
  });

  test("activity_since stays stable across detail-only updates", () => {
    writeAgents(agentsFile, {
      "codex:abc": { status: "active", activity_state: "starting" },
    });

    const pub = createActivityStatePublisher({
      agentsFile,
      subscriber: "codex:abc",
      projectRoot: tmpDir,
    });

    pub.publish("working", { detail: "thinking" });
    const sinceA = loadAgentsData(agentsFile)
      .agents["codex:abc"].activity_since;

    pub.publish("working", { detail: "tool bash" });
    const sinceB = loadAgentsData(agentsFile)
      .agents["codex:abc"].activity_since;

    expect(sinceB).toBe(sinceA);
  });

  test("activity_since refreshes when state changes", () => {
    writeAgents(agentsFile, {
      "codex:abc": {
        status: "active",
        activity_state: "ready",
        activity_since: "2020-01-01T00:00:00.000Z",
      },
    });

    const pub = createActivityStatePublisher({
      agentsFile,
      subscriber: "codex:abc",
      projectRoot: tmpDir,
    });

    pub.publish("working", { detail: "thinking" });
    const updated = loadAgentsData(agentsFile)
      .agents["codex:abc"];
    expect(updated.activity_state).toBe("working");
    expect(updated.activity_since).not.toBe("2020-01-01T00:00:00.000Z");
  });

  test("clearing detail removes the field", () => {
    writeAgents(agentsFile, {
      "codex:abc": { status: "active", activity_state: "starting" },
    });

    const pub = createActivityStatePublisher({
      agentsFile,
      subscriber: "codex:abc",
      projectRoot: tmpDir,
    });

    pub.publish("working", { detail: "tool bash" });
    expect(loadAgentsData(agentsFile)
      .agents["codex:abc"].activity_detail).toBe("tool bash");

    pub.publish("idle");
    const after = loadAgentsData(agentsFile)
      .agents["codex:abc"];
    expect(after.activity_state).toBe("idle");
    expect(after.activity_detail).toBeUndefined();
  });
});
