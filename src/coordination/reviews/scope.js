"use strict";

const { execFile } = require("child_process");
const { promisify } = require("util");
const { createHash } = require("crypto");
const { constants, promises: fs } = require("fs");
const path = require("path");
const { redactSecrets } = require("../../runtime/privacy/redactor");
const { canonicalProjectRoot } = require("../../runtime/projects/projectId");

const MAX_FILES = 64;
const MAX_FILE_BYTES = 48 * 1024;
const MAX_BYTES = 96 * 1024;
const MAX_PATHS = 2000;
const DIFF_FLAGS = ["--relative", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color",
  "--ignore-submodules=dirty", "--src-prefix=a/", "--dst-prefix=b/", "--full-index"];
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const sha = value => createHash("sha256").update(value).digest("hex");

function gitReader(cwd, { index, gitDir, commonDir } = {}) {
  const run = promisify(execFile);
  const env = { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY", "GIT_EXTERNAL_DIFF", "GIT_DIFF_OPTS", "GIT_PREFIX",
    "GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"]) delete env[name];
  if (index) env.GIT_INDEX_FILE = index;
  if (gitDir) Object.assign(env, { GIT_DIR: gitDir, GIT_COMMON_DIR: commonDir, GIT_WORK_TREE: cwd });
  env.GIT_NO_REPLACE_OBJECTS = "1";
  const flags = ["-c", "core.fsmonitor=false", "-c", "color.ui=false",
    "-c", "core.quotePath=false", "-c", "diff.noprefix=false", "-c", "core.untrackedCache=false"];
  const git = async (args, { optional = false, noIndex = false, limit = 1024 * 1024, timeout = 12000, signal } = {}) => {
    try {
      const { stdout } = await run("git", [...flags, ...args], { cwd, env, encoding: "buffer", timeout, maxBuffer: limit, signal });
      return stdout;
    } catch (error) {
      if (noIndex && error.code === 1 && error.stdout?.length) return error.stdout;
      if (optional && error.code === 1) return Buffer.alloc(0);
      if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") fail("too_large", "The Git output exceeds the review limit.");
      fail("git_unavailable", "Open a readable Git working tree and try again.");
    }
  };
  const text = async (...args) => (await git(...args)).toString("utf8").replace(/\n$/, "");
  const disableFilters = async () => {
    // A working-tree diff may otherwise invoke a configured clean/process filter.
    const keys = await text(["config", "-z", "--name-only", "--get-regexp", "^filter\\..*\\.(process|clean)$"], { optional: true });
    for (const key of keys.split("\0").filter(Boolean)) {
      flags.push("-c", key + "=", "-c", key.slice(0, key.lastIndexOf(".")) + ".required=false");
    }
  };
  return { git, text, disableFilters };
}

async function resolveCheckout(root, requested) {
  if (!requested || requested === root) return root;
  const invalid = () => fail("invalid_worktree", "Select a Git worktree belonging to this project.");
  if (typeof requested !== "string" || !path.isAbsolute(requested)) invalid();
  const candidate = await fs.realpath(requested).catch(invalid);
  if (candidate === root) return root;
  const reader = gitReader(root);
  // A project opened on a subdirectory cannot grant access to the entire
  // parent repository via a linked checkout.
  if (await reader.text(["rev-parse", "--show-prefix"])) invalid();
  const list = await reader.text(["worktree", "list", "--porcelain", "-z"]);
  if (!list.split("\0").includes("worktree " + candidate)) invalid();
  return candidate;
}

function isProjectPath(file) {
  return file && !file.split("/").some(part => ["", ".", "..", ".git", ".ufoo"].includes(part.toLowerCase()));
}

function exclusion(file) {
  if (/[\x00-\x1f\x7f\ufffd]/.test(file)) return "unsupported";
  if (/(^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|credentials(?:\.json)?|id_(?:rsa|dsa|ecdsa|ed25519)|[^/]+\.(?:pem|p12|pfx|key|jks))$/i.test(file)) return "sensitive";
  return "";
}

function maskPatch(diff) {
  // Keep the exact hunk boundaries and row counts used by evidence links.
  const assignment = /(\b(?:password|passwd|secret|client[_-]?secret|api[_-]?key|access[_-]?token|refresh[_-]?token|token|authorization)\b["']?\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(?:Bearer|Basic)\s+\S+|[^\s,;)}\]]+)/gi;
  return diff.split("\n").map(line => redactSecrets(line.replace(assignment, "$1[REDACTED]"))).join("\n");
}

function addTracked(files, raw, source) {
  const records = raw.split("\0");
  for (let i = 0; i + 1 < records.length; i += 2) {
    const name = records[i + 1];
    if (!isProjectPath(name)) continue;
    const [before, after, , , status] = records[i].slice(1).split(" ");
    const file = files.get(name) || { path: name, sources: [] };
    if (!file.sources.includes(source)) file.sources.push(source);
    if (status === "U") file.reason = "conflict";
    else if ([before, after].includes("120000")) file.reason = "symlink";
    else if ([before, after].includes("160000")) file.reason = "submodule";
    files.set(name, file);
  }
}

async function untrackedDiff(root, file) {
  const target = path.join(root, file);
  const info = await fs.lstat(target);
  if (info.isSymbolicLink() || await fs.realpath(target) !== target) return { reason: "symlink" };
  if (!info.isFile()) return { reason: "unsupported" };
  if (info.size > MAX_FILE_BYTES) return { reason: "too_large" };
  const handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.ino !== info.ino || stat.dev !== info.dev) return { reason: "unsupported" };
    const buf = Buffer.alloc(MAX_FILE_BYTES + 1);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (bytesRead > MAX_FILE_BYTES) return { reason: "too_large" };
    const body = buf.subarray(0, bytesRead);
    if (!isText(body)) return { reason: "binary" };
    if (!bytesRead) return { reason: "no_lines" };
    const input = body.toString();
    const lines = input.replace(/\n$/, "").split("\n");
    const diff = ["--- /dev/null", "+++ b/" + file, "@@ -0,0 +1," + lines.length + " @@",
      ...lines.map(line => "+" + line), ...(input.endsWith("\n") ? [] : ["\\ No newline at end of file"])].join("\n") + "\n";
    return { diff };
  } finally { await handle.close(); }
}

function isText(buf) {
  return !buf.includes(0) && Buffer.from(buf.toString("utf8")).equals(buf);
}

async function trackedDiff(git, args, file) {
  // Even a literal Git pathspec matches descendants if a file becomes a
  // directory. Exclude its subtree and verify the path in the very same diff.
  const result = await git([...args, ...DIFF_FLAGS, "--raw", "-z", "--patch", "--unified=3", "--",
    ":(literal)" + file, ":(exclude,literal)" + file + "/"], { limit: MAX_FILE_BYTES + 8192 });
  const boundary = result.indexOf("\0\0");
  if (boundary < 0) return { reason: "no_lines" };
  const raw = result.subarray(0, boundary).toString("utf8").split("\0");
  if (raw.length !== 2 || raw[1] !== file || !/^:(?:100[0-7]{3}|000000) (?:100[0-7]{3}|000000) [a-f0-9]+ [a-f0-9]+ [AMD]$/.test(raw[0])) {
    return { reason: "unsupported" };
  }
  const data = result.subarray(boundary + 2);
  if (data.length > MAX_FILE_BYTES) return { reason: "too_large" };
  if (!isText(data)) return { reason: "binary" };
  const diff = data.toString("utf8");
  if (/^Binary files /m.test(diff)) return { reason: "binary" };
  if (!/^@@ /m.test(diff)) return { reason: "no_lines" };
  return { diff };
}

function selection(value, files) {
  if (value === undefined) return new Set();
  if (!Array.isArray(value) || value.length > MAX_PATHS || value.some(name =>
    typeof name !== "string" || !files.has(name))) {
    fail("invalid_selection", "The selected files have changed. Refresh the review scope.");
  }
  return new Set(value);
}

async function collectReviewScope(projectRoot, options = {}) {
  const root = await resolveCheckout(canonicalProjectRoot(projectRoot), options.worktreeRoot);
  const mode = options.mode || "working";
  if (!["working", "commit"].includes(mode)) fail("invalid_selection", "Choose current changes or the latest commit.");
  const { git, text, disableFilters } = gitReader(root);
  if (await text(["rev-parse", "--is-inside-work-tree"]) !== "true") fail("git_unavailable", "Select a Git working tree.");
  const readHead = () => text(["rev-parse", "--verify", "--quiet", "HEAD"], { optional: true });
  const readBranch = () => text(["symbolic-ref", "--quiet", "--short", "HEAD"], { optional: true });
  const head = await readHead();
  const branch = await readBranch();
  const files = new Map();
  const newFiles = new Map();
  const sources = {};
  if (mode === "commit") {
    if (!head) fail("no_commit", "There are no commits to review yet.");
    const [, firstParent] = (await text(["rev-list", "--parents", "-1", head])).split(" ");
    if (!firstParent && await text(["rev-parse", "--is-shallow-repository"]) === "true") {
      fail("missing_parent", "The previous commit is unavailable in this shallow clone.");
    }
    sources.commit = firstParent ? ["diff", firstParent, head] : ["diff-tree", "--no-commit-id", "--root", "-r", head];
  } else {
    await disableFilters();
    sources.staged = ["diff", "--cached"];
    sources.unstaged = ["diff"];
  }
  for (const [source, args] of Object.entries(sources)) {
    addTracked(files, await text([...args, ...DIFF_FLAGS, "--raw", "-z", "--", "."]), source);
  }
  if (mode === "working") {
    const others = await text(["ls-files", "--others", "--exclude-standard", "-z", "--", "."]);
    for (const name of others.split("\0")) {
      if (!isProjectPath(name)) continue;
      // A staged deletion with a newly-created untracked file at the same
      // path must never opt that file into the selected diff implicitly.
      newFiles.set(name, { path: name, sources: ["untracked"] });
    }
  }
  if (files.size + newFiles.size > MAX_PATHS) fail("too_many_files", "Too many changed files. Narrow the checkout before reviewing.");
  const exclude = selection(options.exclude, files);
  const untracked = selection(options.untracked, newFiles);
  const rows = [...files.values(), ...newFiles.values()];
  for (const file of rows) {
    const isNew = file.sources.includes("untracked");
    file.selected = isNew ? untracked.has(file.path) : !exclude.has(file.path);
    file.reason = file.reason || exclusion(file.path);
    if (file.reason) file.selected = false;
  }

  const selected = rows.filter(file => file.selected);
  const patches = [];
  const hashes = [];
  let bytes = 0;
  // Bound concurrent Git processes and keep file/patch IDs deterministic.
  for (let i = 0; i < Math.min(selected.length, MAX_FILES); i += 4) {
    const group = selected.slice(i, Math.min(i + 4, MAX_FILES));
    const batches = await Promise.all(group.map(async file => {
      const parts = [];
      for (const source of file.sources) {
        try {
          const result = source === "untracked"
            ? await untrackedDiff(root, file.path)
            : await trackedDiff(git, sources[source], file.path);
          const privateKey = /-----+(?:BEGIN|END) [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)?-----+/.test(result.diff || "");
          if (result.reason || privateKey) {
            file.reason = result.reason || "sensitive";
            file.selected = false;
            return [];
          }
          parts.push({ source, path: file.path, diff: result.diff });
        } catch (err) {
          if (err.code !== "too_large") throw err;
          file.reason = "too_large";
          file.selected = false;
          return [];
        }
      }
      return parts;
    }));
    for (const parts of batches) {
      for (const part of parts) {
        bytes += Buffer.byteLength(part.diff);
        hashes.push([part.source, part.path, sha(part.diff)]);
        if (bytes <= MAX_BYTES) {
          const diff = maskPatch(part.diff);
          patches.push({ id: "p" + (patches.length + 1), ...part, diff, redacted: diff !== part.diff });
        }
      }
    }
  }
  if (head !== await readHead() || branch !== await readBranch()) fail("scope_changed", "The Git revision changed. Refresh the review scope.");
  const selectedCount = rows.filter(file => file.selected).length;
  const overLimit = selected.length > MAX_FILES || bytes > MAX_BYTES;
  const version = sha(JSON.stringify({ root, head, branch, mode, hashes, tracked: rows.filter(f => !f.sources.includes("untracked")).map(f => [f.path, f.sources, f.reason]) }));
  return {
    mode, worktreeRoot: root, head, branch, files: rows, selectedCount, version, bytes, overLimit,
    limits: { maxFiles: MAX_FILES, maxBytes: MAX_BYTES },
    patches: overLimit ? [] : patches,
    selection: { mode, worktreeRoot: root, exclude: [...exclude], untracked: [...untracked] },
  };
}

module.exports = { collectReviewScope, gitReader, resolveCheckout, isProjectPath, exclusion, maskPatch, isText, DIFF_FLAGS };
