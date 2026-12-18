const fs = require("fs");
const path = require("path");
const UfooInit = require("../../../src/app/cli/features/init");
const { getWorkspacePaths } = require("../../../src/storage/paths");

describe("UfooInit", () => {
  const testRoot = "/tmp/ufoo-init-test";
  const repoRoot = path.join(testRoot, "repo");
  const projectRoot = path.join(testRoot, "project");
  let init;
  let logSpy;
  let errorSpy;

  beforeEach(() => {
    if (fs.existsSync(testRoot)) {
      fs.rmSync(testRoot, { recursive: true, force: true });
    }
    fs.mkdirSync(repoRoot, { recursive: true });
    fs.mkdirSync(projectRoot, { recursive: true });

    init = new UfooInit(repoRoot);
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    if (fs.existsSync(testRoot)) {
      fs.rmSync(testRoot, { recursive: true, force: true });
    }
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  test("init stores runtime state under user-level UFOO_HOME without polluting project repo", async () => {
    await init.init({
      targets: "context",
      project: projectRoot,
    });

    const ws = getWorkspacePaths(projectRoot);
    expect(fs.existsSync(path.join(projectRoot, "AGENTS.md"))).toBe(false);
    expect(fs.existsSync(path.join(projectRoot, "CLAUDE.md"))).toBe(false);
    expect(fs.existsSync(path.join(projectRoot, ".ufoo"))).toBe(false);
    expect(fs.existsSync(path.join(ws.contextDir, "decisions.jsonl"))).toBe(true);
  });

  test("init preserves existing project markdown files untouched", async () => {
    const agentsFile = path.join(projectRoot, "AGENTS.md");
    const claudeFile = path.join(projectRoot, "CLAUDE.md");
    fs.writeFileSync(agentsFile, "ORIGINAL AGENTS CONTENT\n", "utf8");
    fs.writeFileSync(claudeFile, "ORIGINAL CLAUDE CONTENT\n", "utf8");

    await init.init({
      targets: "context",
      project: projectRoot,
    });

    expect(fs.readFileSync(agentsFile, "utf8")).toBe("ORIGINAL AGENTS CONTENT\n");
    expect(fs.readFileSync(claudeFile, "utf8")).toBe("ORIGINAL CLAUDE CONTENT\n");
  });

  test("global controller init initializes controller workspace under UFOO_HOME", async () => {
    await init.init({
      targets: "context",
      project: projectRoot,
      globalController: true,
    });

    const ws = getWorkspacePaths(projectRoot);
    expect(fs.existsSync(path.join(projectRoot, "AGENTS.md"))).toBe(false);
    expect(fs.existsSync(path.join(projectRoot, "CLAUDE.md"))).toBe(false);
    expect(fs.existsSync(path.join(ws.contextDir, "decisions.jsonl"))).toBe(true);
  });

  test("init with context and bus targets", async () => {
    await init.init({
      targets: "context,bus",
      project: projectRoot,
    });

    const ws = getWorkspacePaths(projectRoot);
    expect(fs.existsSync(ws.decisionsDir)).toBe(true);
    expect(fs.existsSync(ws.busDir)).toBe(true);
    expect(fs.existsSync(path.join(projectRoot, ".ufoo"))).toBe(false);
  });

  test("init with unknown target logs error", async () => {
    await init.init({
      targets: "unknown-target",
      project: projectRoot,
    });
    expect(errorSpy).toHaveBeenCalledWith("Unknown init target: unknown-target");
  });

  test("initContext creates decisions directory structure under user workspace", () => {
    init.initContext(projectRoot);
    const ws = getWorkspacePaths(projectRoot);
    expect(fs.existsSync(ws.decisionsDir)).toBe(true);
    expect(fs.existsSync(path.join(ws.contextDir, "decisions.jsonl"))).toBe(true);
  });

  test("initCore creates user-scoped workspace directory without creating docs symlink in repo", () => {
    const docsDir = path.join(projectRoot, "docs");
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(path.join(docsDir, "README.md"), "docs");

    init.initCore(projectRoot);
    const ws = getWorkspacePaths(projectRoot);
    expect(fs.existsSync(ws.ufooDir)).toBe(true);
    expect(fs.existsSync(ws.memoryDir)).toBe(true);
    expect(fs.existsSync(path.join(projectRoot, ".ufoo"))).toBe(false);
  });
});
