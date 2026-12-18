const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const UFOO_BIN = path.join(REPO_ROOT, "bin", "ufoo.js");

function runCli(args = []) {
  return spawnSync(process.execPath, [UFOO_BIN, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

describe("bin group command contracts", () => {
  test("ufoo mcp --help prints command help instead of starting stdio server", () => {
    const result = runCli(["mcp", "--help"]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Usage: ufoo mcp [status|restart|configure codex|list|add|remove|enable|disable|test] [options]");
    expect(result.stdout).toContain("ufoo mcp [--no-auto-start]");
  });

  test("supports commander syntax: ufoo group templates list", () => {
    const result = runCli(["group", "templates", "list"]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("- build-lane [builtin]");
  });

  test("template validate path surfaces invalid JSON diagnostics", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-bin-group-"));
    const brokenPath = path.join(dir, "broken.json");
    fs.writeFileSync(brokenPath, "{\"schema_version\":1,\"template\":", "utf8");

    const result = runCli(["group", "template", "validate", brokenPath]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("invalid JSON");
    expect(result.stderr).not.toContain("Template not found");
  });

  test("CLI group run and solo run always set internal_only so deleted wrappers are never invoked", () => {
    const runSource = fs.readFileSync(path.join(REPO_ROOT, "src", "app", "cli", "run.js"), "utf8");
    const launchGroupBlocks = [...runSource.matchAll(/type:\s*"launch_group"[\s\S]{0,420}?\}\);/g)];
    expect(launchGroupBlocks.length).toBeGreaterThanOrEqual(2);
    for (const match of launchGroupBlocks) {
      expect(match[0]).toContain("internal_only: true");
    }
    const launchAgentBlocks = [...runSource.matchAll(/type:\s*"launch_agent"[\s\S]{0,420}?\}\);/g)];
    expect(launchAgentBlocks.length).toBeGreaterThanOrEqual(3);
    for (const match of launchAgentBlocks) {
      expect(match[0]).toContain("internal_only: true");
    }
  });
});
