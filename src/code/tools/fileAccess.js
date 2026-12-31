"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { normalizeWorkspaceRoot, resolveWorkspacePath } = require("./common");

function expandHome(value) {
  return value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;
}

// Parse only direct user input, before adding any prompts, tool output or
// conversation history. Quoting a path allows spaces and punctuation in it.
function explicitFilePaths(text) {
  const paths = new Set();
  const tokens = /"([^"\r\n]+)"|'([^'\r\n]+)'|\x60([^\x60\r\n]+)\x60|“([^”\r\n]+)”|(?:^|[\s(（\[【<,，、:：;；=])@?((?:~?\/|[a-zA-Z]:[\\/])[^\s"'<>，、。；！？（）【】\[\](),;|\x60]+)/gu;
  for (const match of String(text || "").matchAll(tokens)) {
    const value = expandHome(match.slice(1).find(Boolean));
    if (path.isAbsolute(value) && !value.startsWith("//") && !value.startsWith("\\\\")) {
      paths.add(path.resolve(value));
    }
  }
  return [...paths];
}

// Owned by one host invocation. Neither the tool schema nor the model's
// arguments can grant access. Pin the target at intake to reject later
// symlink retargeting, and never turn a named directory into a tree grant.
function createFileAccess(permissionMode, paths = []) {
  const mode = typeof permissionMode === "function" ? permissionMode : () => permissionMode;
  const files = new Map();
  function include(filesFromUser) {
    if (!filesFromUser.length || mode() !== "auto_edit") return;
    for (const file of filesFromUser) {
      if (typeof file !== "string" || !path.isAbsolute(file)) continue;
      try {
        const real = fs.realpathSync(file);
        if (fs.statSync(real).isFile()) files.set(path.resolve(file), real);
      } catch {
        // A missing or unreadable file grants no future access.
      }
    }
  }
  include(paths);
  return { get mode() { return mode(); }, files, include };
}

// Keep resolveWorkspacePath strict for the inspector, mission verification,
// background wake conditions and other operations without a host grant.
function resolveFilePath(options, input, operation) {
  const { workspaceRoot, cwd, fileAccess } = options;
  const requested = String(input || "").trim();
  const mode = fileAccess?.mode;
  const root = normalizeWorkspaceRoot(workspaceRoot, cwd);
  if (requested && (mode === "full_access" || mode === "auto_edit")) {
    const expanded = expandHome(requested);
    const resolved = path.resolve(root, expanded);
    if (mode === "full_access") return { workspaceRoot: root, requested, resolved };
    if (operation === "read" && path.isAbsolute(expanded) && fileAccess.files.has(resolved)) {
      const pinned = fileAccess.files.get(resolved);
      if (fs.realpathSync(resolved) === pinned && fs.statSync(pinned).isFile()) {
        return { workspaceRoot: root, requested, resolved: pinned };
      }
      throw new Error("The file named by the user has changed its target");
    }
    return resolveWorkspacePath(root, expanded);
  }
  return resolveWorkspacePath(root, requested);
}

module.exports = { createFileAccess, explicitFilePaths, resolveFilePath };
