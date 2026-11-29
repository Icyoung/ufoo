const fs = require("fs");
const path = require("path");
const os = require("os");
const MessageManager = require("../../../src/coordination/bus/message");
const { resolveDisplayNickname } = require("../../../src/runtime/daemon/nicknameScope");
const { buildProjectId } = require("../../../src/runtime/projects/projectId");

test("same project basename, nickname and subscriber ID still address separate agents", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-address-"));
  try {
    const roots = ["first", "second"].map(parent => path.join(dir, parent, "Test"));
    const [a, b] = roots.map(root => {
      fs.mkdirSync(root, { recursive: true });
      return new MessageManager(root, { agents: { "codex:1": { nickname: "test-driven" } } }, {}, { projectRoot: root });
    });
    const target = { project_id: buildProjectId(roots[0]), subscriber_id: "codex:1" };
    expect(a.resolveTarget(target)).toEqual(["codex:1"]);
    expect(b.resolveTarget(target)).toEqual([]);
    expect(resolveDisplayNickname({ nickname: "test-driven" })).toBe("test-driven");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("migration repairs group, agent and transcript labels while retaining session IDs and message content", () => {
  const { migrateProject } = require("../../../scripts/migrate-agent-identities");
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "identity-migration-"));
  const root = path.join(parent, "Test");
  const state = path.join(root, ".ufoo");
  function put(file, obj) {
    fs.mkdirSync(path.dirname(path.join(state, file)), { recursive: true });
    fs.writeFileSync(path.join(state, file), JSON.stringify(obj) + "\n");
  }
  const read = file => JSON.parse(fs.readFileSync(path.join(state, file)));
  try {
    const id = "codex:a";
    const old = { nickname: "test-driven", scoped_nickname: "test-test-driven", subscriber_id: id, previous_subscriber_id: "codex:b" };
    put("groups/demo.json", { group_id: "demo", members: [old] });
    put("agent/all-agents.json", { agents: { [id]: { nickname: old.scoped_nickname, provider_session_id: "provider-session" } } });
    put("chat/history.jsonl", { type: "user", text: old.scoped_nickname, meta: { speaker: old.scoped_nickname } });
    expect(migrateProject(root)).toHaveLength(3);
    migrateProject(root, path.join(parent, "backup"));
    expect(read("agent/all-agents.json").agents[id]).toEqual({
      nickname: "test-driven", provider_session_id: "provider-session", project_id: buildProjectId(root), subscriber_id: id,
    });
    expect(read("groups/demo.json").members[0]).toMatchObject({ nickname: "test-driven", subscriber_id: id, previous_subscriber_id: "codex:b" });
    expect(read("chat/history.jsonl")).toMatchObject({ text: "test-test-driven", meta: { speaker: "test-driven" } });
    expect(migrateProject(root)).toEqual([]);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
