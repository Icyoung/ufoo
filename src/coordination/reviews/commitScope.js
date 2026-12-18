"use strict";

const path = require("path");
const fs = require("fs/promises");
const { gitReader, resolveCheckout, isProjectPath, isText, DIFF_FLAGS } = require("./scope");
const { canonicalProjectRoot } = require("../../runtime/projects/projectId");
const { hash, stop, fileRisk, credentialIssue, safeText } = require("./commitSafety");
const { PAGE_BUDGET, encodedLength, pageSlice, textPages } = require("./commitPages");

function riskLocation(diff, { rule, offset }) {
  let oldLine, newLine, cursor = 0;
  for (const row of diff.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(row);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
    } else if (newLine !== undefined && /^[+ -]/.test(row)) {
      if (cursor + row.length >= offset) {
        return row[0] === "-" ? { rule, line: oldLine, removed: true } : { rule, line: newLine };
      }
      if (row[0] !== "+") oldLine++;
      if (row[0] !== "-") newLine++;
    }
    cursor += row.length + 1;
  }
  return { rule };
}

// A hunk is the smallest opt-in unit. Creation, deletion, mode changes and
// renames represented by delete/add pairs never get split into partial files.
function splitPatch(file, patch) {
  const at = patch.indexOf("\n@@ ");
  const header = at < 0 ? patch : patch.slice(0, at + 1);
  const hunks = at >= 0 && file.status === "M" && !/^old mode /m.test(header)
    ? patch.slice(at + 1).split(/(?=^@@ )/m) : [patch];
  return hunks.map(body => {
    const diff = body === patch ? patch : header.replace(/^index .*\n/m, "") + body;
    const line = Number(/^@@ -\d+(?:,\d+)? \+(\d+)/m.exec(body)?.[1] || 1);
    const issue = !file.risk && credentialIssue(diff, file.path);
    const risk = file.risk || (issue ? "sensitive" : "");
    return { ...file, line, risk, ...(issue && { evidence: riskLocation(diff, issue) }), diff: risk ? "" : diff, digest: hash(diff) };
  });
}

async function readFileChanges(reader, root, file, signal) {
  if (file.risk) return [{ ...file, line: 1, diff: "", digest: "", ...(file.risk === "sensitive" && { evidence: { rule: "path" } }) }];
  const noIndex = file.source === "untracked";
  if (noIndex) {
    const full = path.join(root, file.path);
    if (!(await fs.lstat(full)).isFile() || await fs.realpath(full) !== full) {
      return [{ ...file, risk: "unsupported", line: 1, diff: "", digest: "" }];
    }
  }
  const flags = DIFF_FLAGS.filter(flag => !noIndex || !["--relative", "--ignore-submodules=dirty"].includes(flag));
  const args = noIndex
    ? ["diff", "--no-index", ...flags, "--", "/dev/null", file.path]
    : ["diff", ...(file.source === "staged" ? ["--cached"] : []), ...flags,
      "--", ":(literal)" + file.path, ":(exclude,literal)" + file.path + "/"];
  const buf = await reader.git(args, { noIndex, signal, limit: Infinity, timeout: 60000 });
  const patch = buf.toString();
  if (!buf.length || !patch.startsWith("diff --git ") || patch.includes("\ndiff --git ")) stop("scope_changed");
  if (!isText(buf) || /^Binary files /m.test(patch)) file.risk = "binary";
  return splitPatch(file, patch);
}

async function headState(reader) {
  const head = await reader.text(["rev-parse", "--quiet", "--verify", "HEAD"], { optional: true });
  const ref = await reader.text(["symbolic-ref", "--quiet", "HEAD"], { optional: true });
  if (!ref.startsWith("refs/heads/")) stop("branch_required");
  const dir = await reader.text(["rev-parse", "--absolute-git-dir"]);
  for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer"]) {
    const exists = await fs.lstat(path.join(dir, marker)).then(() => true, err => {
      if (err.code !== "ENOENT") throw err;
      return false;
    });
    if (exists) stop("git_in_progress");
  }
  return { head, ref, dir, branch: ref.slice(11) };
}

async function changedFiles(reader, { stagedOnly = false } = {}) {
  const files = [];
  for (const source of stagedOnly ? ["staged"] : ["staged", "unstaged"]) {
    const records = (await reader.text(["diff", ...(source === "staged" ? ["--cached"] : []),
      ...DIFF_FLAGS, "--raw", "--no-abbrev", "-z", "--", "."], { limit: Infinity })).split("\0");
    for (let i = 0; i + 1 < records.length; i += 2) {
      const name = records[i + 1];
      const [before, after, , , status] = records[i].slice(1).split(" ");
      if (status === "U") stop("git_in_progress");
      const unsupported = ![before, after].every(mode => /^(100(?:644|755)|000000)$/.test(mode))
        || !["A", "M", "D"].includes(status);
      files.push({ path: name, source, status, risk: fileRisk(name) || (unsupported ? "unsupported" : "") });
    }
  }
  return files;
}

async function checkoutInfo(projectRoot, worktreeRoot) {
  const root = await resolveCheckout(canonicalProjectRoot(projectRoot), worktreeRoot);
  const reader = gitReader(root);
  if (await reader.text(["rev-parse", "--show-toplevel"]) !== root) stop("invalid_worktree");
  await reader.disableFilters();
  const state = await headState(reader);
  const tracked = await changedFiles(reader);
  const untracked = (await reader.text(["ls-files", "--others", "--exclude-standard", "-z", "--", "."],
    { limit: Infinity })).split("\0").filter(isProjectPath);
  return { root, reader, ...state, tracked, untracked };
}

async function collectUnits(reader, root, files, signal) {
  const units = [];
  for (let i = 0; i < files.length; i += 4) {
    signal?.throwIfAborted();
    const group = await Promise.all(files.slice(i, i + 4).map(file => readFileChanges(reader, root, file, signal)));
    for (const row of group.flat()) units.push({ ...row, id: "c" + (units.length + 1) });
  }
  return units;
}

// Pin both index and working versions of each selected path. Unrelated
// files may be changed or staged by another agent during review.
function scopeVersion({ root, head, ref, units }, paths) {
  return hash(JSON.stringify([root, head, ref, units.filter(row => !paths || paths.has(row.path))
    .map(row => [row.path, row.source, row.status, row.risk, row.digest])]));
}

async function collectCandidates(projectRoot, { worktreeRoot, untracked = [], paths }, signal) {
  const info = await checkoutInfo(projectRoot, worktreeRoot);
  if (untracked === true) untracked = info.untracked;
  const names = new Set(info.untracked);
  if (!Array.isArray(untracked) || untracked.some(file => !names.has(file))) stop("scope_changed");
  const files = [...info.tracked, ...[...new Set(untracked)].sort().map(file => ({
    path: file, source: "untracked", status: "A", risk: fileRisk(file),
  }))];
  const units = await collectUnits(info.reader, info.root, paths ? files.filter(file => paths.has(file.path)) : files, signal);
  return { ...info, units, version: scopeVersion({ ...info, units }) };
}

async function stagedUnits(reader, root, signal) {
  return collectUnits(reader, root, await changedFiles(reader, { stagedOnly: true }), signal);
}

function publicUnit(unit) {
  return { id: unit.id, path: safeText(unit.path), source: unit.source, line: unit.line, risk: unit.risk,
    ...(unit.evidence && { evidence: unit.evidence }) };
}

// A single worker owns the whole snapshot. Pages bound a tool response only.
// The index allows jumping between related files without losing hunk identity.
function reviewAssignment(units) {
  const pages = [];
  const index = [];
  for (const unit of units) {
    if (unit.risk) stop("unsafe_selection");
    const body = safeText(unit.diff, unit.path);
    const record = publicUnit(unit);
    let offset = 0;
    let first = pages.length + 1;
    do {
      const prefix = JSON.stringify({ ...record, offset }) + "\n";
      const pos = pages.length - 1;
      if (offset === 0 && pos >= 0 && pages[pos].length + prefix.length + body.length < PAGE_BUDGET) {
        const joined = pages[pos] + "\n" + prefix + body;
        if (encodedLength(joined) <= PAGE_BUDGET) {
          pages[pos] = joined;
          first = pages.length;
          break;
        }
      }
      const chunk = pageSlice(body, offset, PAGE_BUDGET - encodedLength(prefix));
      pages.push(prefix + chunk);
      offset += chunk.length;
    } while (offset < body.length);
    index.push({ ...record, first, last: pages.length });
  }
  return { ids: units.map(row => row.id), pages, index: textPages(index.map(row => JSON.stringify(row)).join("\n")) };
}

module.exports = { checkoutInfo, collectCandidates, stagedUnits, headState, reviewAssignment, publicUnit, scopeVersion };
