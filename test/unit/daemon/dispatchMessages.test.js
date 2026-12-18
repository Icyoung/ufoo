const fs = require("fs");
const os = require("os");
const path = require("path");
const { dispatchMessages } = require("../../../src/runtime/daemon");
const { getUfooPaths } = require("../../../src/coordination/state/paths");
const { saveAgentsData } = require("../../../src/coordination/state/agentsStore");

function readJsonl(file) {
  return fs.readFileSync(file, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe("daemon dispatchMessages", () => {
  let projectRoot;

  beforeEach(() => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-dispatch-"));
    projectRoot = path.join(parent, "ufoo");
    fs.mkdirSync(projectRoot, { recursive: true });
    const paths = getUfooPaths(projectRoot);
    fs.mkdirSync(paths.busDir, { recursive: true });
    fs.mkdirSync(paths.busEventsDir, { recursive: true });
    fs.mkdirSync(path.join(paths.busDir, "queues"), { recursive: true });
    fs.mkdirSync(path.join(paths.busDir, "offsets"), { recursive: true });
    fs.mkdirSync(paths.agentDir, { recursive: true });
    fs.mkdirSync(paths.runDir, { recursive: true });
    saveAgentsData(paths.agentsFile, {
      agents: {
        "ufoo-agent": {
          agent_type: "ufoo-agent",
          nickname: "ufoo-agent",
          status: "active",
        },
        "codex:qa123": {
          agent_type: "codex",
          nickname: "qa",
          status: "active",
        },
      },
    });
  });

  afterEach(() => {
    fs.rmSync(path.dirname(projectRoot), { recursive: true, force: true });
  });

  test("resolves project-local agent nicknames before sending", async () => {
    const paths = getUfooPaths(projectRoot);

    await dispatchMessages(projectRoot, [{
      target: "qa",
      message: "review current diff",
      injection_mode: "immediate",
      source: "ufoo-agent",
    }]);

    const eventFiles = fs.readdirSync(paths.busEventsDir).filter((name) => name.endsWith(".jsonl"));
    expect(eventFiles).toHaveLength(1);
    const events = readJsonl(path.join(paths.busEventsDir, eventFiles[0]));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      publisher: "ufoo-agent",
      target: "codex:qa123",
      data: {
        message: "review current diff",
        source: "ufoo-agent",
      },
    });

    const pendingFile = path.join(paths.busDir, "queues", "codex_qa123", "pending.jsonl");
    const pending = readJsonl(pendingFile);
    expect(pending[0]).toMatchObject({ project_id: events[0].project_id, subscriber_id: "codex:qa123" });
  });

  test("logs dispatch failures instead of swallowing them silently", async () => {
    const paths = getUfooPaths(projectRoot);

    await dispatchMessages(projectRoot, [{
      target: "missing-agent",
      message: "work",
      injection_mode: "immediate",
    }]);

    const log = fs.readFileSync(paths.ufooDaemonLog, "utf8");
    expect(log).toContain("dispatch failed target=\"missing-agent\"");
    expect(log).toContain("Target \"missing-agent\" not found");
  });
});
