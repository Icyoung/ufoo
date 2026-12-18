"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync } = require("child_process");
const { collectCandidates, reviewAssignment } = require("../../../src/coordination/reviews/commitScope");
const { prepareCommit } = require("../../../src/coordination/reviews/commitTransaction");
const { hash } = require("../../../src/coordination/reviews/commitSafety");
const { createReviewCapability } = require("../../../src/agents/capabilities/reviewCommit");

describe("the review group's Git transaction", () => {
  let base, root, tmp;
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trimEnd();
  const write = (file, data) => fs.writeFileSync(path.join(root, file), data);
  const read = file => fs.readFileSync(path.join(root, file), "utf8");
  const publish = proposal => proposal.commit("Reviewed update", () => {}, () => {});
  const lines = Array.from({ length: 60 }, (_, i) => "row " + i + "\n").join("");
  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-commit-scope-")));
    tmp = path.join(base, "work");
    root = path.join(base, "project");
    fs.mkdirSync(tmp);
    fs.mkdirSync(root);
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    git("config", "commit.gpgSign", "false");
    git("config", "core.hooksPath", path.join(root, ".git/hooks"));
    write("code.txt", lines);
    write("notes", "before\n");
    git("add", "code.txt", "notes");
    git("commit", "-qm", "baseline");
  });
  afterEach(() => fs.rmSync(base, { force: true, recursive: true }));

  test("keeps a Rust dependency available through scope, worker reads, private edits and re-review", async () => {
    const file = "protocol.rs";
    const source = [
      'const ENABLED: bool = false;',
      'fn wire() { let _ = format!(r#"{{"token":"{}"}}"#, value); }',
      '#[cfg(test)]', 'mod tests {', '    fn sample() {',
      '        let _ = json!({"token":"x".repeat(32), "other":{"token":"secret"}});',
      '    }', '}', '',
    ].join("\n");
    write(file, source);
    const scope = await collectCandidates(root, { untracked: true });
    expect(reviewAssignment(scope.units).pages.join("")).toContain("fn wire()");
    const proposal = await prepareCommit(scope, scope.units, tmp);
    const { tree } = await proposal.inspect();
    const worker = createReviewCapability({ kind: "fix", root, tree, pages: [], writable: [file] }, tmp);
    const invoke = (name, args) => worker.tools.find(tool => tool.name === name).handler(args);
    expect((await invoke("read_snapshot", { path: file })).content).toContain("fn wire()");
    expect((await invoke("edit_snapshot", { path: file, find: "false", replace: 'token: "opaque123"' })).ok).toBe(false);
    expect((await invoke("edit_snapshot", { path: file, find: "false", replace: "true" })).ok).toBe(true);
    await invoke("finish_review", { decision: "fixed", summary: "Enabled flag" });
    await proposal.integrate(worker.receipt().edits);
    const fixed = await proposal.inspect();
    expect(reviewAssignment(fixed.units).pages.join("")).toContain("ENABLED: bool = true");
    expect(read(file)).toBe(source);
    expect(git("diff", "--cached")).toBe("");
  });

  test("records specific risk locations without leaking the matched line", async () => {
    write("code.txt", lines.replace("row 36", "const token = 's9q4'"));
    git("add", "code.txt");
    write("code.txt", lines);
    write("local.ini", "# demo\n\npassword=q!7\n");
    write(".env", "PRIVATE=hidden\n");
    write("notes", "before\npublic\nBearer ab12cd34ef56\n");
    const { units } = await collectCandidates(root, { untracked: true });
    const locations = Object.fromEntries(units.map(row => [row.source + "/" + row.path, row.evidence]));
    expect(locations).toEqual({
      "staged/code.txt": { rule: "assignment", line: 37 },
      "unstaged/code.txt": { rule: "assignment", line: 37, removed: true },
      "unstaged/notes": { rule: "credential", line: 3 },
      "untracked/local.ini": { rule: "setting", line: 3 },
      "untracked/.env": { rule: "path" },
    });
    expect(units.every(row => row.risk === "sensitive" && !row.diff)).toBe(true);
    expect(JSON.stringify(units)).not.toMatch(/s9q4|q!7|ab12cd34ef56|hidden/);
  });

  test("selects hunks across staged and unstaged edits and preserves both kinds of leftovers", async () => {
    const staged = lines.replace("row 1\n", "first\n").replace("row 20\n", "keep staged\n");
    const working = staged.replace("row 35\n", "feature\n").replace("row 55\n", "keep local\n");
    write("code.txt", staged);
    write("notes", "unrelated\n");
    git("add", "code.txt", "notes");
    write("code.txt", working);
    write("other", "not selected\n");
    const scope = await collectCandidates(root, { untracked: ["other"] });
    expect(scope.units).toHaveLength(6);
    const selected = scope.units.filter(row => /^\+(first|feature)$/m.test(row.diff));
    const proposal = await prepareCommit(scope, selected, tmp);
    expect((await proposal.inspect()).units).toHaveLength(2);
    const sha = await publish(proposal);
    expect(git("rev-parse", "HEAD")).toBe(sha);
    expect(git("show", "HEAD:code.txt")).toBe(lines.replace("row 1\n", "first\n").replace("row 35\n", "feature\n").trimEnd());
    expect(git("show", ":code.txt")).toBe(staged.replace("row 35\n", "feature\n").trimEnd());
    expect(read("code.txt")).toBe(working);
    expect(git("show", "HEAD:notes")).toBe("before");
    expect(git("show", ":notes")).toBe("unrelated");
    expect(git("ls-files", "--others", "--exclude-standard")).toBe("other");
  });

  test("checks repairs on a private tree and merges them without losing unrelated unstaged work", async () => {
    const staged = lines.replace("row 1\n", "bad\n");
    write("code.txt", staged);
    git("add", "code.txt");
    write("code.txt", staged.replace("row 55", "mine"));
    const scope = await collectCandidates(root, {});
    const proposal = await prepareCommit(scope, scope.units.filter(unit => unit.source === "staged"), tmp);
    const fixed = staged.replace("bad", "repaired");
    fs.mkdirSync(path.join(tmp, "edits"));
    fs.writeFileSync(path.join(tmp, "edits", hash("code.txt")), fixed);
    await proposal.integrate([{ path: "code.txt", digest: hash(fixed) }]);
    expect(read("code.txt")).toContain("bad");
    await publish(proposal);
    expect(git("show", "HEAD:code.txt")).toBe(fixed.trimEnd());
    expect(git("diff", "--cached")).toBe("");
    expect(read("code.txt")).toBe(fixed.replace("row 55", "mine"));
  });

  test("rejects changed inputs, missing new files and conflicting locks without staging anything", async () => {
    write("notes", "update\n");
    const scope = await collectCandidates(root, {});
    const proposal = await prepareCommit(scope, scope.units, tmp);
    write(".git/index.lock", "other owner");
    await expect(publish(proposal)).rejects.toMatchObject({ code: "index_busy" });
    expect(read(".git/index.lock")).toBe("other owner");
    fs.unlinkSync(path.join(root, ".git/index.lock"));
    write("notes", "new work\n");
    await expect(publish(proposal)).rejects.toMatchObject({ code: "scope_changed" });
    await expect(collectCandidates(root, { untracked: ["../outside"] })).rejects.toMatchObject({ code: "scope_changed" });
    expect(git("log", "-1", "--format=%s")).toBe("baseline");
    expect(git("diff", "--cached")).toBe("");
  });

  test("refuses a hook that edits the tree and keeps the original HEAD and index", async () => {
    write("notes", "update\n");
    const hook = path.join(root, ".git", "hooks", "pre-commit");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, "#!/bin/sh\ngit rm --cached -q code.txt\n", { mode: 0o700 });
    const scope = await collectCandidates(root, {});
    const proposal = await prepareCommit(scope, scope.units, tmp);
    await expect(publish(proposal)).rejects.toMatchObject({ code: "hook_changed" });
    expect(git("log", "-1", "--format=%s")).toBe("baseline");
    expect(git("diff", "--cached")).toBe("");
    expect(read("code.txt")).toBe(lines);
  });

  test("pages long changes beyond the legacy limits with no partial snapshots", async () => {
    const files = Array.from({ length: 68 }, (_, i) => "change " + i + ".txt");
    for (const file of files) write(file, "a".repeat(1800) + "\n");
    write("notes", "b".repeat(170000) + "TAIL_MARKER\n");
    const scope = await collectCandidates(root, { untracked: files });
    expect(scope.units).toHaveLength(69);
    const { pages, ids, index } = reviewAssignment(scope.units);
    expect(pages.length).toBeGreaterThan(6);
    expect(new Set(ids).size).toBe(69);
    expect(pages.join("")).toContain("TAIL_MARKER");
    const rows = index.join("").split("\n").map(line => JSON.parse(line));
    expect(rows.map(row => row.id)).toEqual(ids);
    for (const row of rows) {
      expect(pages[row.first - 1]).toContain(JSON.stringify(row.path));
      expect(pages[row.last - 1]).toContain(JSON.stringify(row.path));
    }
  }, 15000);

  test("preserves new unrelated staged, unstaged and untracked work while another agent is editing", async () => {
    write("notes", "feature\n");
    write("draft", "initial\n");
    const scope = await collectCandidates(root, { untracked: true });
    const proposal = await prepareCommit(scope, scope.units.filter(row => row.path === "notes"), tmp);
    write("code.txt", "a parallel change\n");
    git("add", "code.txt");
    write("code.txt", "another local change\n");
    fs.unlinkSync(path.join(root, "draft"));
    write("other", "new\n");
    await publish(proposal);
    expect(git("show", "HEAD:notes")).toBe("feature");
    expect(git("show", "HEAD:code.txt")).toBe(lines.trimEnd());
    expect(git("show", ":code.txt")).toBe("a parallel change");
    expect(read("code.txt")).toBe("another local change\n");
    expect(git("ls-files", "--others", "--exclude-standard")).toBe("other");
  });

  test("restores an unapplied repair if a hook changes the approved commit message", async () => {
    write("notes", "initial\n");
    const scope = await collectCandidates(root, {});
    const proposal = await prepareCommit(scope, scope.units, tmp);
    const fixed = "repair\n";
    fs.mkdirSync(path.join(tmp, "edits"));
    fs.writeFileSync(path.join(tmp, "edits", hash("notes")), fixed);
    await proposal.integrate([{ path: "notes", digest: hash(fixed) }]);
    const hook = path.join(root, ".git", "hooks", "commit-msg");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, "#!/bin/sh\necho 'surprise' >> \"$1\"\n", { mode: 0o700 });
    await expect(publish(proposal)).rejects.toMatchObject({ code: "hook_changed" });
    expect(git("log", "-1", "--format=%s")).toBe("baseline");
    expect(read("notes")).toBe("initial\n");
    expect(git("diff", "--cached")).toBe("");
  });

  test("targets a linked worktree and leaves external symlinks unread", async () => {
    const primary = root;
    const linked = path.join(base, "linked");
    git("worktree", "add", "-q", "-b", "feature", linked);
    root = linked;
    fs.symlinkSync(path.join(primary, "notes"), path.join(linked, "link"));
    write("新增文件.txt", "new\n");
    write("empty", "");
    const scope = await collectCandidates(primary, { worktreeRoot: linked, untracked: true });
    expect(scope.units.find(row => row.path === "link")).toMatchObject({ risk: "unsupported", diff: "" });
    const selected = scope.units.filter(row => !row.risk);
    const proposal = await prepareCommit(scope, selected, tmp);
    await publish(proposal);
    expect(git("show", "HEAD:新增文件.txt")).toBe("new");
    expect(git("show", "HEAD:empty")).toBe("");
    expect(git("ls-files", "--others", "--exclude-standard")).toBe("link");
    expect(git("log", "-1", "--format=%s", "main")).toBe("baseline");
    expect(git("diff", "--cached")).toBe("");
  });

  test("can create the first local commit on an unborn branch", async () => {
    root = path.join(base, "initial");
    fs.mkdirSync(root);
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    git("config", "commit.gpgSign", "false");
    git("config", "core.hooksPath", path.join(root, ".git/hooks"));
    write("new", "initial\n");
    const scope = await collectCandidates(root, { untracked: true });
    const proposal = await prepareCommit(scope, scope.units, tmp);
    await publish(proposal);
    expect(git("rev-list", "--count", "HEAD")).toBe("1");
    expect(git("show", "HEAD:new")).toBe("initial");
    expect(git("diff", "--cached")).toBe("");
  });

  test("preserves JSON escapes and Unicode across long reads in the same assignment", () => {
    const diff = "🧪\t\"\\\n这是一次改动\r\n".repeat(8200) + "last line";
    const [row] = [{ id: "c1", path: "test.md", line: 1, source: "unstaged", diff }];
    const pages = reviewAssignment([row]).pages;
    expect(pages.length).toBeGreaterThan(6);
    const contents = pages.map((content, i) => {
      expect(JSON.stringify({ ok: true, page: i + 1, total: pages.length, content }).length).toBeLessThanOrEqual(12000);
      expect(content).not.toMatch(/[\uD800-\uDBFF]$/);
      return content.slice(content.indexOf("\n") + 1);
    });
    expect(contents.join("")).toBe(diff);
  });
});
