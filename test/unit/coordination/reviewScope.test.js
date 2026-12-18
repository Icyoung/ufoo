"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync } = require("child_process");
const { collectReviewScope } = require("../../../src/coordination/reviews/scope");

describe("change review scope", () => {
  let dir, root;
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const write = (name, text) => fs.writeFileSync(path.join(root, name), text);
  const commit = () => git("-c", "user.name=Fixture", "-c", "user.email=test@example.org", "commit", "-qm", "fixture");
  const scope = options => collectReviewScope(root, options);
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-review-"));
    root = fs.realpathSync(dir);
    git("init", "-q");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("reviews an empty index, both snapshots of one file and opt-in untracked content", async () => {
    expect(await scope()).toMatchObject({ files: [], head: "", patches: [], selectedCount: 0 });
    write("测试 file.js", "old\n");
    git("add", ".");
    expect((await scope()).patches[0].source).toBe("staged");
    commit();
    write("测试 file.js", "staged\n");
    git("add", ".");
    write("测试 file.js", "old\n");
    write("notes", "not for the model\n");
    fs.mkdirSync(path.join(root, ".ufoo"));
    write(".ufoo/transcript", "never send me");
    const data = await scope();
    expect(data.selectedCount).toBe(1);
    expect(data.files).toHaveLength(2);
    expect(data.patches.map(p => p.source)).toEqual(["staged", "unstaged"]);
    expect(data.patches[0].diff).toContain("+staged");
    expect(data.patches[1].diff).toContain("-staged");
    expect(JSON.stringify(data)).not.toContain("never send me");
    expect(JSON.stringify(data)).not.toContain("not for the model");
    write("notes", "opt in\n");
    expect((await scope()).version).toBe(data.version);
    const edited = await scope({ untracked: ["notes"] });
    expect(edited.selectedCount).toBe(2);
    expect(edited.version).not.toBe(data.version);
    expect(edited.patches.at(-1).diff).toContain("+opt in");
    expect((await scope({ exclude: ["测试 file.js"] })).selectedCount).toBe(0);
    expect(git("show", ":测试 file.js")).toBe("staged\n");
  });

  test("a staged removal and an untracked replacement are independently selectable", async () => {
    write("notes.md", "old text\n"); git("add", "."); commit();
    git("rm", "-q", "--cached", "notes.md");
    write("notes.md", "replacement\n");
    const data = await scope();
    expect(data.files.map(f => [f.sources, f.selected])).toEqual([[["staged"], true], [["untracked"], false]]);
    expect(data.patches).toHaveLength(1);
    expect(data.patches[0].diff).toContain("-old text");
    expect(JSON.stringify(data)).not.toContain("replacement");
    const both = await scope({ untracked: ["notes.md"] });
    expect(both.patches.map(p => p.source)).toEqual(["staged", "untracked"]);
    expect(both.version).not.toBe(data.version);
    const single = await scope({ exclude: ["notes.md"], untracked: ["notes.md"] });
    expect(single.patches).toHaveLength(1);
    expect(single.patches[0].diff).toContain("+replacement");
    expect(JSON.stringify(single)).not.toContain("old text");
  });

  test("limits a subdirectory project and allows only its own registered worktree", async () => {
    fs.mkdirSync(path.join(root, "app"));
    write("app/inside.js", "inside\n");
    write("outside.js", "outside\n");
    git("add", "."); commit();
    write("app/inside.js", "local\n");
    write("outside.js", "must stay out\n");
    const subdir = await collectReviewScope(path.join(root, "app"));
    expect(subdir.patches.map(p => p.path)).toEqual(["inside.js"]);
    expect(JSON.stringify(subdir)).not.toContain("must stay out");
    const linked = path.join(root, "feature-worktree");
    git("worktree", "add", "-q", "--detach", linked);
    write("feature-worktree/inside.js", "other checkout\n");
    write("feature-worktree/app/inside.js", "linked\n");
    const data = await scope({ worktreeRoot: linked });
    expect(data.patches.map(p => p.path)).toEqual(["app/inside.js"]);
    expect(data.patches[0].diff).toContain("+linked");
    expect(JSON.stringify(data)).not.toContain("other checkout");
    await expect(collectReviewScope(path.join(root, "app"), { worktreeRoot: linked }))
      .rejects.toMatchObject({ code: "invalid_worktree" });
  });

  test.each(["working", "commit"])("keeps a file separate from a replacement directory in %s mode", async mode => {
    write("feature[1]", "old contents\n");
    git("add", "."); commit();
    fs.unlinkSync(path.join(root, "feature[1]"));
    fs.mkdirSync(path.join(root, "feature[1]"));
    write("feature[1]/.env", "omitted-sensitive\n");
    write("feature[1]/other", "omitted-by-user\n");
    git("add", ".");
    if (mode === "commit") commit();
    const data = await scope({ mode, exclude: ["feature[1]/other"] });
    expect(data.patches.map(patch => patch.path)).toEqual(["feature[1]"]);
    expect(data.patches[0].diff).toContain("-old contents");
    expect(JSON.stringify(data)).not.toMatch(/omitted-sensitive|omitted-by-user/);
  });

  test("omits private key blocks and masks common quoted assignments without moving evidence lines", async () => {
    write("auth.txt", "-----BEGIN PRIVATE KEY-----\nsample-private-material\n-----END PRIVATE KEY-----\n");
    write("cfg.json", '{"password":"sample password", "api_key":"exampletoken001"}\n');
    write("readme", "api_key=\nsample paragraph\nAuthorization: Bearer placeholder0001\n");
    git("add", ".");
    const data = await scope();
    expect(data.files.find(f => f.path === "auth.txt").reason).toBe("sensitive");
    expect(JSON.stringify(data)).not.toMatch(/sample-private-material|sample password|exampletoken001|placeholder0001/);
    expect(data.patches.find(p => p.path === "cfg.json").redacted).toBe(true);
    expect(data.patches.find(p => p.path === "readme").diff).toContain("+sample paragraph");
  });

  test("keeps the last commit separate, including the first commit", async () => {
    await expect(scope({ mode: "commit" })).rejects.toMatchObject({ code: "no_commit" });
    write("a", "initial\n"); git("add", "."); commit();
    const first = await scope({ mode: "commit" });
    expect(first.patches[0].diff).toContain("+initial");
    write("a", "working\n");
    expect((await scope({ mode: "commit" })).version).toBe(first.version);
    git("add", "."); commit();
    const latest = await scope({ mode: "commit" });
    expect(latest.version).not.toBe(first.version);
    expect(latest.patches[0]).toMatchObject({ source: "commit", diff: expect.stringContaining("-initial") });
  });

  test("treats Git pathspecs literally and skips secrets, binary, links, and oversize files", async () => {
    write("a[1].js", "api_key=longtestkey123\n");
    write("a1.js", "unselected\n");
    write(".env.local", "PASSWORD=never");
    write("binary.dat", Buffer.from([0, 1, 2, 3]));
    write("huge", "x".repeat(200000));
    fs.symlinkSync("a1.js", path.join(root, "link"));
    git("add", ".");
    const data = await scope({ exclude: ["a1.js"] });
    expect(data.selectedCount).toBe(1);
    expect(data.patches[0].path).toBe("a[1].js");
    expect(data.patches[0].diff).toContain("[REDACTED]");
    expect(JSON.stringify(data)).not.toMatch(/unselected|longtestkey123|PASSWORD=never/);
    expect(data.files.filter(f => f.reason).map(f => f.reason).sort()).toEqual(["binary", "sensitive", "symlink", "too_large"]);
    write("a[1].js", "api_key=differenttest123\n");
    git("add", ".");
    expect((await scope({ exclude: ["a1.js"] })).version).not.toBe(data.version);
  });

  test("cannot add arbitrary paths, ignored files, symlink targets or foreign checkouts", async () => {
    write(".gitignore", "private\n");
    write("private", "never");
    fs.symlinkSync("private", path.join(root, "link"));
    for (const file of ["../other", "/etc/hosts", "private", ".git/config", ".ufoo/transcript"]) {
      await expect(scope({ untracked: [file] })).rejects.toMatchObject({ code: "invalid_selection" });
    }
    const filtered = await scope({ untracked: ["link"] });
    expect(filtered.files.find(f => f.path === "link").reason).toBe("symlink");
    expect(filtered.patches).toEqual([]);
    await expect(scope({ worktreeRoot: path.dirname(root) })).rejects.toMatchObject({ code: "invalid_worktree" });
  });

  test("review never invokes configured external diff tools or writes to the checkout", async () => {
    write("file", "first\n"); git("add", "."); commit();
    git("config", "diff.external", "touch unexpected");
    git("config", "filter.test.clean", "touch ran-clean && cat");
    write(".gitattributes", "file filter=test\n");
    write("file", "second\n");
    const selected = await scope();
    expect(selected.patches[0].diff).toContain("+second");
    expect(fs.readdirSync(root).sort()).toEqual([".git", ".gitattributes", "file"]);
  });
});
