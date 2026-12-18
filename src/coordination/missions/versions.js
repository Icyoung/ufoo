"use strict";

const fs = require("fs");
const path = require("path");
const { createHash } = require("crypto");
const { normalizeAssignment } = require("./plan");

function invalid(message, code = "invalid_write_scope") {
  throw Object.assign(new Error(message), { code });
}

// Only fingerprint explicitly assigned files. Never follow a link or walk the
// whole checkout. A large tree must be split into narrower ownership scopes.
function scopeVersion(root, scope) {
  if (!scope?.length) return "";
  const hash = createHash("sha256");
  let entries = 0;
  let bytes = 0;
  function inspect(relative) {
    if (++entries > 2048) invalid("Narrow write_scope to at most 2048 entries");
    const file = path.join(root, relative);
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    hash.update(JSON.stringify(relative));
    if (!info) return hash.update("missing");
    if (info.isDirectory()) {
      hash.update("dir");
      for (const child of fs.readdirSync(file).sort()) {
        if ([".git", ".ufoo"].includes(child)) invalid("Do not assign a workspace or repository root");
        inspect(relative + "/" + child);
      }
      return;
    }
    if (!info.isFile()) invalid(`Unsupported link or special file in write_scope: ${relative}`);
    bytes += info.size;
    if (bytes > 32 * 1024 * 1024) invalid("Narrow write_scope to at most 32 MiB");
    hash.update(`file/${info.mode}/${info.size}/`);
    hash.update(fs.readFileSync(file, { flag: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) }));
  }
  for (const name of normalizeAssignment({ write_scope: scope }).write_scope.sort()) {
    const parts = name.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (fs.lstatSync(path.join(root, ...parts.slice(0, i)), { throwIfNoEntry: false })?.isSymbolicLink()) {
        invalid(`Symlinked write_scope: ${name}`);
      }
    }
    inspect(name);
  }
  return hash.digest("hex");
}

function snapshotInputs(root, doc, step) {
  const visited = new Set();
  const versions = [];
  function visit(item) {
    if (visited.has(item.id)) return;
    visited.add(item.id);
    const version = scopeVersion(root, item.write_scope);
    if (version) {
      if (item !== step && item.status !== "skipped" && (item.stale_input || item.version !== version)) {
        throw Object.assign(new Error(`${item.id} changed after acceptance. Replan that step and recheck its dependents.`), {
          code: "stale_input", stepId: item.id, version: item.version,
        });
      }
      versions.push({ step_id: item.id, version });
    }
    for (const id of item.depends_on || []) visit(doc.steps.find(dep => dep.id === id));
  }
  visit(step);
  return versions;
}

module.exports = { scopeVersion, snapshotInputs };
