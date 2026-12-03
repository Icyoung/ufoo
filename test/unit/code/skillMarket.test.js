"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

jest.mock("node:child_process", () => ({ execFile: jest.fn() }));

const { execFile } = require("node:child_process");
const { isRemovableSkillPath, marketAction, removeInstalledSkill } = require("../../../src/code/skills/market");

describe("skill market project installation", () => {
  let tmp;
  let project;
  let otherProject;
  let tempDir;
  const entry = { source: "example/skills", sourceType: "github", computedHash: "test-hash" };

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-skill-market-test-")));
    project = fs.mkdtempSync(path.join(tmp, "project-"));
    otherProject = fs.mkdtempSync(path.join(tmp, "other-"));
    tempDir = jest.spyOn(os, "tmpdir").mockReturnValue(tmp);
    execFile.mockClear();
    execFile.mockImplementation((node, args, options, callback) => {
      const [action, source, cwd] = JSON.parse(args[1]);
      expect(action).toBe("preview");
      expect(source).toBe("example/skills@market-demo");
      const skillDir = path.join(cwd, ".agents", "skills", "market-demo");
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: market-demo\ndescription: A test fixture\n---\nThe skill body.\n");
      callback(null, { stdout: JSON.stringify({ name: "market-demo", version: 2, entry }) });
    });
  });

  afterEach(() => {
    tempDir.mockRestore();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("installs only after confirmation in the same project and detects an identical install", async () => {
    const { preview } = await marketAction(project, "preview", "example/skills@market-demo");
    expect(fs.existsSync(preview.target)).toBe(false);
    await expect(marketAction(otherProject, "add", preview.token)).rejects.toThrow(/another project/);
    expect(await marketAction(project, "add", preview.token)).toMatchObject({
      draft: expect.stringMatching(/^\/skills use [a-f0-9]+ $/),
    });
    expect(JSON.parse(fs.readFileSync(path.join(project, "skills-lock.json"))).skills["market-demo"]).toEqual(entry);
    const next = await marketAction(project, "preview", "example/skills@market-demo");
    await expect(marketAction(project, "add", next.preview.token)).resolves.toMatchObject({
      message: expect.stringContaining("Already installed"),
    });
  });

  test("preserves local skills and blocks linked project destinations", async () => {
    const { preview } = await marketAction(project, "preview", "example/skills@market-demo");
    fs.symlinkSync(otherProject, path.join(project, ".agents"), "dir");
    await expect(marketAction(project, "add", preview.token)).rejects.toThrow("real directory");
    expect(fs.readdirSync(otherProject)).toEqual([]);
    fs.unlinkSync(path.join(project, ".agents"));
    fs.mkdirSync(preview.target, { recursive: true });
    fs.writeFileSync(path.join(preview.target, "SKILL.md"), "local changes");
    await expect(marketAction(project, "add", preview.token)).rejects.toThrow("A local skill already exists");
    expect(fs.readFileSync(path.join(preview.target, "SKILL.md"), "utf8")).toBe("local changes");
  });

  test("opens the official Hot leaderboard without a query and reuses the result", async () => {
    const hotPage = `
      <a href="/topics/react">React</a>
      <a class="row" href="/vercel-labs/skills/find-skills"><div><span>2</span></div><div><h3>find-skills</h3></div></a>
      <a class="row" href="/example/site@main/skill"><div><span>3</span></div><div><h3>invalid</h3></div></a>
      <a href="/vercel-labs/skills/find-skills"><div><span>2</span></div><h3>duplicate</h3></a>
      <a href="/example/skills/design"><div><span>4</span></div><h3>design</h3></a>`;
    const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async () => new Response(hotPage));
    try {
      const expected = { hits: [
        { source: "vercel-labs/skills@find-skills", name: "find-skills", rank: 2 },
        { source: "example/skills@design", name: "design", rank: 4 },
      ] };
      await expect(marketAction(project, "market", "")).resolves.toEqual(expected);
      await expect(marketAction(otherProject, "market", "")).resolves.toEqual(expected);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith("https://www.skills.sh/hot", expect.any(Object));
      expect(execFile).not.toHaveBeenCalled();
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("preserves the upstream ranking for rows collapsed on the public page", async () => {
    const rows = { view: "hot", initialSkills: [
      { source: "example/skills", skillId: "one" },
      { source: "example/skills", skillId: "two" },
    ] };
    const script = `<script>self.__next_f.push([1,${JSON.stringify(`9:${JSON.stringify(["$", "$L64", null, rows])}\n`)}])</script>`;
    const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async () => new Response(script));
    try {
      let listHotSkills;
      jest.isolateModules(() => { ({ listHotSkills } = require("../../../src/code/skills/marketHot")); });
      await expect(listHotSkills()).resolves.toEqual([
        { source: "example/skills@one", name: "one", rank: 1 },
        { source: "example/skills@two", name: "two", rank: 2 },
      ]);
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("supports global installation, SKILL.md body preview, and safe removal", async () => {
    const fakeHome = fs.mkdtempSync(path.join(tmp, "home-"));
    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      const { preview } = await marketAction(project, "preview", "example/skills@market-demo");
      expect(preview.body).toBe("The skill body.");
      expect(preview.globalTarget).toBe(path.join(fakeHome, ".agents", "skills", "market-demo"));
      expect(preview.installedProject).toBe(false);
      expect(preview.installedGlobal).toBe(false);

      const globalRes = await marketAction("", "add", preview.token, { scope: "global" });
      expect(globalRes.scope).toBe("global");
      expect(globalRes.installedPath).toBe(path.join(fakeHome, ".agents", "skills", "market-demo"));
      expect(JSON.parse(fs.readFileSync(path.join(fakeHome, ".agents", "skills-lock.json"))).skills["market-demo"]).toEqual(entry);

      // Same preview token can also install to the current project
      const projectRes = await marketAction(project, "add", preview.token, { scope: "project" });
      expect(projectRes.scope).toBe("project");
      expect(projectRes.cleanDraft).toMatch(/^\/skills use [a-f0-9]+ $/); // ambiguous because installed in both project & global

      const globalSkillMd = path.join(fakeHome, ".agents", "skills", "market-demo", "SKILL.md");
      expect(isRemovableSkillPath(project, globalSkillMd, "user")).toBe(true);
      expect(isRemovableSkillPath(project, path.join(project, ".claude", "skills", "market-demo", "SKILL.md"), "repo")).toBe(false);

      removeInstalledSkill(project, globalSkillMd, "user");
      expect(fs.existsSync(path.dirname(globalSkillMd))).toBe(false);
      expect(JSON.parse(fs.readFileSync(path.join(fakeHome, ".agents", "skills-lock.json"))).skills["market-demo"]).toBeUndefined();
    } finally {
      process.env.HOME = prevHome;
    }
  });

  test("loads trending and all-time leaderboards with install counts when provided", async () => {
    const rows = { view: "trending", initialSkills: [
      { source: "example/skills", skillId: "trend-one", installs: 4200 },
    ] };
    const script = `<script>self.__next_f.push([1,${JSON.stringify(`9:${JSON.stringify(["$", "$L64", null, rows])}\n`)}])</script>`;
    const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async () => new Response(script));
    try {
      let listLeaderboardSkills;
      jest.isolateModules(() => { ({ listLeaderboardSkills } = require("../../../src/code/skills/marketHot")); });
      await expect(listLeaderboardSkills("trending")).resolves.toEqual([
        { source: "example/skills@trend-one", name: "trend-one", rank: 1, installs: 4200 },
      ]);
      expect(fetchMock).toHaveBeenCalledWith("https://www.skills.sh/trending", expect.any(Object));
    } finally {
      fetchMock.mockRestore();
    }
  });
});
