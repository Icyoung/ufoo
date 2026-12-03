"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { groupSkillCompletions, readSkillCatalog, resolveSkillInvocation } = require("../../../src/code/skills/catalog");
const { buildSkillInjections } = require("../../../src/code/skills");

describe("project skill catalog and slash selection", () => {
  let tmp;
  let project;

  function writeSkill(relative, name, body) {
    const file = path.join(project, relative, "SKILL.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `---\nname: ${name}\ndescription: Test skill\n---\n${body}\n`);
    return fs.realpathSync(file);
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-skill-catalog-"));
    project = path.join(tmp, "project (test)");
    fs.mkdirSync(project);
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  test("groups Claude project skills and activates the exact selected path", () => {
    const first = writeSkill(".claude/skills/review", "catalog-demo", "SELECTED_SKILL_BODY");
    writeSkill(".agents/skills/review", "catalog-demo", "OTHER_SKILL_BODY");
    const items = groupSkillCompletions([], project, "/");
    expect(items).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "/skills", category: "Skills" }),
      expect.objectContaining({ label: "/skills market", category: "Skills" }),
    ]));
    const [menuItem] = groupSkillCompletions([], project, "/catalog-de").filter((entry) => entry.path === first);
    expect(menuItem).toMatchObject({ category: "Skills", fillOnly: true });
    expect(resolveSkillInvocation("/catalog-demo task", project).error).toMatch(/ambiguous/i);
    expect(resolveSkillInvocation("/catalog-demo task", project, { "/catalog-demo": {} })).toBeNull();
    const { prompt } = resolveSkillInvocation(menuItem.replace + "Inspect the login page", project);
    const result = buildSkillInjections({ workspaceRoot: project, prompt });
    expect(prompt).toContain("Inspect the login page");
    expect(result.activeSkills).toEqual([expect.objectContaining({ path: first })]);
    expect(result.blocks[0]).toContain("SELECTED_SKILL_BODY");
    expect(result.blocks[0]).not.toContain("OTHER_SKILL_BODY");
    expect(resolveSkillInvocation(menuItem.replace.trim(), tmp).error).toMatch(/unavailable/i);
  });

  test("ignores backup directories and rejects executable frontmatter and escaped symlinks", () => {
    writeSkill(".agents/skills/demo.backup-123", "catalog-backup", "ignore");
    const file = writeSkill(".agents/skills/executable", "catalog-executable", "ignore");
    fs.writeFileSync(file, "---js\nthrow Error('frontmatter executed')\n---\n");
    const outside = path.join(tmp, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "SKILL.md"), "---\nname: catalog-outside\ndescription: Outside\n---\n");
    fs.symlinkSync(outside, path.join(project, ".agents", "skills", "outside"), "dir");
    const catalog = readSkillCatalog(project, { fresh: true });
    expect(catalog.skills.some((entry) => ["catalog-backup", "catalog-executable", "catalog-outside"].includes(entry.name))).toBe(false);
    expect(catalog.errors).toContainEqual({ path: file, message: "expected YAML frontmatter in SKILL.md" });
  });

  test("produces clean slash draft for unique non-colliding skills and falls back to /skills use for conflicts", () => {
    writeSkill(".agents/skills/unique", "unique-design", "UNIQUE_BODY");
    writeSkill(".agents/skills/status", "status", "STATUS_BODY");
    const items = groupSkillCompletions([], project, "/", { "/status": {} });
    const uniqueItem = items.find((i) => i.skillName === "unique-design");
    const statusItem = items.find((i) => i.skillName === "status");
    expect(uniqueItem).toMatchObject({
      skillName: "unique-design",
      scope: "repo",
      cleanReplace: "/unique-design ",
    });
    expect(statusItem.cleanReplace).toMatch(/^\/skills use [a-f0-9]+ $/);
  });
});
