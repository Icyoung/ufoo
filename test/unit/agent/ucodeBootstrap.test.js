const fs = require("fs");
const os = require("os");
const path = require("path");
const { getUfooPaths } = require("../../../src/coordination/state/paths");
const {
  defaultBootstrapPath,
  mergeDefaultUfooProtocolPrompt,
  prepareUcodeBootstrap,
  resolveProjectRules,
} = require("../../../src/code/launcher/ucodeBootstrap");

describe("ucode bootstrap preparation", () => {
  test("resolves AGENTS.md as project rules", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-rules-"));
    fs.writeFileSync(path.join(projectRoot, "AGENTS.md"), "# rules\n");

    const rules = resolveProjectRules(projectRoot);
    expect(rules).toHaveLength(1);
    expect(rules[0].path).toContain("AGENTS.md");

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("prepareUcodeBootstrap writes merged bootstrap file", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-bootstrap-"));
    const promptFile = path.join(projectRoot, "ucode.prompt.md");
    fs.writeFileSync(promptFile, "Core prompt line");
    fs.writeFileSync(path.join(projectRoot, "AGENTS.md"), "Project rule line");

    const result = prepareUcodeBootstrap({ projectRoot, promptFile });
    expect(result.ok).toBe(true);
    expect(fs.existsSync(result.file)).toBe(true);

    const content = fs.readFileSync(result.file, "utf8");
    expect(content).toContain("# ucode Bootstrap");
    expect(content).toContain("Session bootstrap for ucode.");
    expect(content).toContain("ufoo ctx decisions -l");
    expect(content).toContain("Core prompt line");
    expect(content).toContain("Project rule line");

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("defaultBootstrapPath points to workspace agent/ucode/bootstrap.md", () => {
    const file = defaultBootstrapPath("/tmp/project-x");
    expect(file).toBe(path.join(getUfooPaths("/tmp/project-x").agentDir, "ucode", "bootstrap.md"));
  });

  test("prepareUcodeBootstrap accepts inline prompt text", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-inline-bootstrap-"));
    fs.writeFileSync(path.join(projectRoot, "AGENTS.md"), "Project rule line");

    const result = prepareUcodeBootstrap({
      projectRoot,
      promptText: "Inline prompt body",
      targetFile: path.join(getUfooPaths(projectRoot).agentDir, "ucode", "inline.md"),
    });

    expect(result.ok).toBe(true);
    const content = fs.readFileSync(result.file, "utf8");
    expect(content).toContain("ufoo ctx decisions -l");
    expect(content).toContain("Inline prompt body");

    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  test("default ufoo protocol merge is idempotent", () => {
    const once = mergeDefaultUfooProtocolPrompt("/tmp/project-x", "Custom prompt");
    const twice = mergeDefaultUfooProtocolPrompt("/tmp/project-x", once);

    expect(once).toContain("ufoo ctx decisions -l");
    expect(twice.match(/ufoo ctx decisions -l/g)).toHaveLength(1);
  });

  test("prepareUcodeBootstrap refuses to write outside the project root", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-bootstrap-guard-"));
    const outsideTarget = path.join(os.tmpdir(), `ufoo-ucode-evil-${Date.now()}.md`);

    try {
      expect(() => prepareUcodeBootstrap({
        projectRoot,
        promptText: "x",
        targetFile: outsideTarget,
      })).toThrow(/inside the project or workspace data root/);
      expect(fs.existsSync(outsideTarget)).toBe(false);

      // Relative traversal out of the project root is rejected as well.
      expect(() => prepareUcodeBootstrap({
        projectRoot,
        promptText: "x",
        targetFile: path.join("..", "evil.md"),
      })).toThrow(/inside the project or workspace data root/);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(outsideTarget, { force: true });
    }
  });

  test("prepareUcodeBootstrap allows outside-root target only when explicitly trusted", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-bootstrap-trusted-"));
    const outsideTarget = path.join(os.tmpdir(), `ufoo-ucode-trusted-${Date.now()}.md`);

    try {
      const result = prepareUcodeBootstrap({
        projectRoot,
        promptText: "trusted",
        targetFile: outsideTarget,
        allowOutsideProjectRoot: true,
      });
      expect(result.ok).toBe(true);
      expect(fs.existsSync(outsideTarget)).toBe(true);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(outsideTarget, { force: true });
    }
  });

  test("prepareUcodeBootstrap resolves relative targets against the project root", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-ucode-bootstrap-relative-"));

    try {
      const result = prepareUcodeBootstrap({
        projectRoot,
        promptText: "relative",
        targetFile: path.join("nested", "bootstrap.md"),
      });
      expect(result.ok).toBe(true);
      expect(result.file).toBe(path.join(projectRoot, "nested", "bootstrap.md"));
      expect(fs.existsSync(result.file)).toBe(true);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
