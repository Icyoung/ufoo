"use strict";

const fs = require("fs/promises");
const path = require("path");
const { randomUUID } = require("crypto");
const { gitReader, DIFF_FLAGS, isText } = require("./scope");
const { collectCandidates, stagedUnits, headState, scopeVersion } = require("./commitScope");
const { hash, stop, sensitive, fileRisk } = require("./commitSafety");

async function apply(reader, directory, patch, args) {
  if (!patch.length) return;
  const file = path.join(directory, randomUUID() + ".patch");
  try {
    await fs.writeFile(file, patch, { flag: "wx", mode: 0o600 });
    await reader.git(["apply", "--whitespace=nowarn", ...args, "--", file], { timeout: 60000 });
  } catch { stop("mixed_changes"); }
  finally { await fs.rm(file, { force: true }); }
}

async function copyIndex(source, target, reader) {
  try { await fs.copyFile(source, target); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    await fs.rm(target, { force: true });
    await reader.git(["read-tree", "--empty"]);
  }
}

// Two private indexes have distinct jobs. One starts at HEAD and contains
// only approved hunks. The other carries forward all unrelated staged work.
async function prepareCommit(scope, selected, directory, signal) {
  if (!selected.length) stop("no_matching_changes");
  if (selected.some(row => row.risk || !row.diff)) stop("unsafe_selection");
  const { root, head, dir, ref } = scope;
  const index = path.join(dir, "index");
  const proposed = path.join(directory, "proposed");
  const next = path.join(directory, "next");
  const candidate = gitReader(root, { index: proposed });
  const carry = gitReader(root, { index: next });
  const included = new Set(selected.map(row => row.path));
  const patch = staged => selected.filter(row => (row.source === "staged") === staged).map(row => row.diff).join("");
  const unstaged = patch(false);
  const treeOf = reader => reader.text(["write-tree"]);
  await candidate.git(["read-tree", head || "--empty"]);
  await apply(candidate, directory, patch(true), ["--cached"]);
  await apply(candidate, directory, unstaged, ["--cached"]);
  const initialTree = await treeOf(candidate);
  let tree = initialTree;

  async function inspect() {
    const units = await stagedUnits(candidate, root, signal);
    if (!units.length) stop("no_matching_changes");
    if (units.some(unit => !included.has(unit.path))) stop("unsafe_selection");
    return { tree, units };
  }

  async function integrate(edits) {
    if (!Array.isArray(edits) || !edits.length) stop("repair_failed");
    for (const edit of edits) {
      if (!included.has(edit.path) || fileRisk(edit.path)) stop("unsafe_selection");
      const file = path.join(directory, "edits", hash(edit.path));
      const data = await fs.readFile(file);
      if (!isText(data) || hash(data) !== edit.digest || sensitive(data.toString(), edit.path)) stop("sensitive");
      const entry = await candidate.text(["--literal-pathspecs", "ls-tree", tree, "--", edit.path]);
      const mode = /^(100644|100755) blob /.exec(entry)?.[1];
      if (!mode) stop("unsafe_selection");
      const blob = await candidate.text(["hash-object", "-w", "--no-filters", "--", file]);
      await candidate.git(["update-index", "--cacheinfo", mode, blob, edit.path]);
    }
    const updated = await treeOf(candidate);
    if (updated === tree) stop("repair_failed");
    tree = updated;
  }

  async function commit(message, verify, beginCommit) {
    if (!message.trim() || /[\x00-\x1f\x7f]/.test(message) || sensitive(message)) stop("invalid_subject");
    if (tree !== await treeOf(candidate)) stop("scope_changed");
    const repairs = await candidate.git(["diff", ...DIFF_FLAGS, initialTree, tree], { limit: Infinity });
    const lock = index + ".lock";
    const handle = await fs.open(lock, "wx", 0o600).catch(() => stop("index_busy"));
    let applied = false;
    let published = false;
    try {
      const fresh = () => collectCandidates(root, { worktreeRoot: root, untracked: true, paths: included }, signal);
      const before = await fresh();
      if (before.version !== scopeVersion(scope, included)) stop("scope_changed");
      await copyIndex(index, next, carry);
      await apply(carry, directory, unstaged, ["--cached"]);
      await apply(carry, directory, repairs, ["--cached"]);
      await apply(carry, directory, repairs, ["--check"]);
      await handle.writeFile(await fs.readFile(next));
      await handle.sync();
      await verify();
      signal?.throwIfAborted();
      beginCommit();
      await apply(carry, directory, repairs, []);
      applied = repairs.length > 0;
      const expected = applied ? (await fresh()).version : before.version;

      // Git runs the repository's normal signing and hooks on a private HEAD.
      // A hook that changes the proposed tree cannot publish extra content.
      const shadow = path.join(directory, "git");
      await fs.mkdir(shadow, { mode: 0o700 });
      await fs.writeFile(path.join(shadow, "HEAD"), (head || "ref: refs/worktree/ufoo-pending") + "\n");
      const commonDir = await candidate.text(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      const writer = gitReader(root, { index: proposed, gitDir: shadow, commonDir });
      await writer.git(["commit", "-m", message], { timeout: 120000 }).catch(() => stop("commit_failed"));
      const sha = await writer.text(["rev-parse", "HEAD"]);
      if (await writer.text(["rev-parse", sha + "^{tree}"]) !== tree
        || (await writer.text(["show", "-s", "--format=%P", sha])) !== head
        || (await writer.text(["show", "-s", "--format=%B", sha])).trim() !== message) stop("hook_changed");
      if ((await fresh()).version !== expected) stop("scope_changed");
      await verify();
      const state = await headState(scope.reader);
      if (state.ref !== ref || state.head !== head) stop("scope_changed");
      await scope.reader.git(["update-ref", "-m", "commit: " + message, ref, sha, head || "0".repeat(sha.length)]);
      published = true;
      await fs.rename(lock, index).catch(() => stop("index_sync_failed"));
      return sha;
    } catch (error) {
      if (applied && !published) {
        await apply(carry, directory, repairs, ["--reverse"]).catch(() => stop("restore_required"));
      }
      throw error;
    } finally {
      await handle.close();
      if (!published) await fs.rm(lock, { force: true });
    }
  }
  return { inspect, integrate, commit };
}

module.exports = { prepareCommit };
