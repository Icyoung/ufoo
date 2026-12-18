const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  normalizeSessionId,
  resolveSessionId,
  saveSessionSnapshot,
  loadSessionSnapshot,
  getSessionFilePath,
} = require("../../../src/code/sessionStore");
const { appendTurnMessages } = require("../../../src/code/conversation/sessionJournal");
const { getUfooPaths } = require("../../../src/coordination/state/paths");

describe("ucode session store", () => {
  let workspaceRoot = "";

  beforeEach(() => {
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-session-"));
  });

  afterEach(() => {
    try {
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  test("normalize/resolve session id keeps valid id and regenerates invalid", () => {
    expect(normalizeSessionId("sess-1")).toBe("sess-1");
    expect(normalizeSessionId("../bad")).toBe("");

    expect(resolveSessionId("sess-2")).toBe("sess-2");
    expect(resolveSessionId("../bad")).toMatch(/^ucode-/);
  });

  test("save and load snapshot roundtrip", () => {
    appendTurnMessages(workspaceRoot, "sess-roundtrip", "turn-seed", [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ], { scope: "seed" });
    const saved = saveSessionSnapshot(workspaceRoot, {
      sessionId: "sess-roundtrip",
      workspaceRoot,
      provider: "openai",
      model: "gpt-5",
      context: "rules",
      nlMessages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
      ],
    });

    expect(saved.ok).toBe(true);
    expect(saved.sessionId).toBe("sess-roundtrip");
    expect(fs.existsSync(getSessionFilePath(workspaceRoot, "sess-roundtrip"))).toBe(true);

    const loaded = loadSessionSnapshot(workspaceRoot, "sess-roundtrip");
    expect(loaded.ok).toBe(true);
    expect(loaded.snapshot).toEqual(expect.objectContaining({
      sessionId: "sess-roundtrip",
      provider: "openai",
      model: "gpt-5",
      context: "rules",
      nlMessages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
      ],
    }));
  });

  test("snapshot references the external session journal", () => {
    appendTurnMessages(workspaceRoot, "sess-v2-local", "turn-seed", [
      { role: "user", content: "hello" },
    ], { scope: "seed" });
    const saved = saveSessionSnapshot(workspaceRoot, {
      sessionId: "sess-v2-local",
      workspaceRoot,
      nlMessages: [{ role: "user", content: "hello" }],
    });
    expect(saved.ok).toBe(true);
    const raw = JSON.parse(fs.readFileSync(saved.filePath, "utf8"));
    expect(raw.version).toBe(3);
    expect(raw.journal.path).toContain("journal/sess-v2-local.jsonl");
    expect(raw.transcript.path).toContain("sess-v2-local.jsonl");
  });

  test("load returns not found for unknown session", () => {
    const loaded = loadSessionSnapshot(workspaceRoot, "sess-missing");
    expect(loaded.ok).toBe(false);
    expect(loaded.error).toContain("session not found");
  });

  test("save writes atomically without leaving temp files behind", () => {
    appendTurnMessages(workspaceRoot, "sess-atomic", "turn-seed", [
      { role: "user", content: "hello" },
    ], { scope: "seed" });
    const saved = saveSessionSnapshot(workspaceRoot, {
      sessionId: "sess-atomic",
      workspaceRoot,
      nlMessages: [{ role: "user", content: "hello" }],
    });
    expect(saved.ok).toBe(true);

    const sessionsDir = path.join(getUfooPaths(workspaceRoot).agentDir, "ucode", "sessions");
    const entries = fs.readdirSync(sessionsDir);
    expect(entries).toEqual(["sess-atomic.json"]);

    const loaded = loadSessionSnapshot(workspaceRoot, "sess-atomic");
    expect(loaded.ok).toBe(true);
    expect(loaded.snapshot.nlMessages).toEqual([{ role: "user", content: "hello" }]);
  });

  test("preserves empty contextPolicy without injecting defaults while normalizing explicit overrides", () => {
    saveSessionSnapshot(workspaceRoot, {
      sessionId: "sess-policy-empty",
      workspaceRoot,
      nlMessages: [{ role: "user", content: "hi" }],
    });
    const loadedEmpty = loadSessionSnapshot(workspaceRoot, "sess-policy-empty");
    expect(loadedEmpty.ok).toBe(true);
    expect(loadedEmpty.snapshot.contextPolicy).toEqual({});

    saveSessionSnapshot(workspaceRoot, {
      sessionId: "sess-policy-explicit",
      workspaceRoot,
      nlMessages: [{ role: "user", content: "hi" }],
      contextPolicy: { rawTurnCount: 2, maxMessages: 12.8 },
    });
    const loadedExplicit = loadSessionSnapshot(workspaceRoot, "sess-policy-explicit");
    expect(loadedExplicit.ok).toBe(true);
    expect(loadedExplicit.snapshot.contextPolicy).toEqual({
      rawTurnCount: 2,
      maxMessages: 12,
    });
  });
});
