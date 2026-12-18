"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const CONTROLLER_PROJECT_ID = "__controller__";

const EPHEMERAL_PREFIXES = [
  "/tmp/",
  "/private/tmp/",
  "/var/folders/",
  "/private/var/folders/",
];

function trimTrailingSlashes(value) {
  if (!value) return value;
  return String(value).replace(/\/+$/, "") || "/";
}

function canonicalPath(inputPath) {
  const input = String(inputPath || "").trim();
  if (!input) {
    throw new Error("path is required");
  }
  const resolved = path.resolve(input);
  try {
    const real = fs.realpathSync.native
      ? fs.realpathSync.native(resolved)
      : fs.realpathSync(resolved);
    return trimTrailingSlashes(real);
  } catch {
    // Resolve symlinked ancestors (e.g. macOS /var -> /private/var) even when
    // the leaf path does not exist yet so before/after creation paths match.
    const parent = path.dirname(resolved);
    if (parent && parent !== resolved) {
      return trimTrailingSlashes(path.join(canonicalPath(parent), path.basename(resolved)));
    }
    return trimTrailingSlashes(resolved);
  }
}

function getUfooHome(env = process.env) {
  const override = String((env && env.UFOO_HOME) || "").trim();
  if (override) {
    return trimTrailingSlashes(path.resolve(override));
  }
  const home = String((env && env.HOME) || os.homedir() || "").trim() || os.homedir();
  return trimTrailingSlashes(path.join(path.resolve(home), ".ufoo"));
}

function getControllerDir(env = process.env) {
  const override = String((env && env.UFOO_GLOBAL_CONTROLLER_ROOT) || "").trim();
  if (override) return trimTrailingSlashes(path.resolve(override));
  return path.join(getUfooHome(env), "controller");
}

function resolveControllerRoot(env = process.env) {
  const dir = getControllerDir(env);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // best-effort when running in read-only environments
  }
  return canonicalPath(dir);
}

function isControllerRoot(projectRoot, env = process.env) {
  const raw = String(projectRoot || "").trim();
  if (!raw) return false;
  const candidate = canonicalPath(raw);
  const controllerDir = canonicalPath(getControllerDir(env));
  return candidate === controllerDir;
}

function getRunDir(env = process.env) {
  return path.join(getUfooHome(env), "run");
}

function getWorkspacesDir(env = process.env) {
  return path.join(getUfooHome(env), "workspaces");
}

function getStateDbPath(env = process.env) {
  return path.join(getUfooHome(env), "state.db");
}

function projectIdForRoot(projectRoot) {
  const canonical = canonicalPath(projectRoot);
  return crypto.createHash("sha1").update(canonical).digest("hex").slice(0, 12);
}

function workspaceKeyForRoot(projectRoot) {
  const canonical = canonicalPath(projectRoot);
  const base = path.basename(canonical) || "workspace";
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "workspace";
  const hash = crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 8);
  return `${slug}-${hash}`;
}

function isEphemeralPath(inputPath) {
  const raw = String(inputPath || "").trim();
  if (!raw) return false;
  const resolved = path.resolve(raw).replace(/\/+$/, "") || "/";
  if (EPHEMERAL_PREFIXES.some((prefix) => {
    const bare = prefix.replace(/\/+$/, "");
    return resolved === bare || resolved.startsWith(prefix);
  })) return true;
  if (/\/T\/ufoo-[a-z0-9-]+/i.test(resolved)) return true;
  return false;
}

function shouldFilterEphemeralProjects(env = process.env) {
  // Only filter temp directories when operating on a non-temp UFOO_HOME.
  // Tests place UFOO_HOME in os.tmpdir() and legitimately register temp projects.
  return !isEphemeralPath(getUfooHome(env));
}

function safeSessionDirName(sessionId) {
  const raw = String(sessionId || "").trim();
  if (!raw) return "default";
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 128);
}

module.exports = {
  CONTROLLER_PROJECT_ID,
  trimTrailingSlashes,
  canonicalPath,
  getUfooHome,
  getControllerDir,
  resolveControllerRoot,
  isControllerRoot,
  getRunDir,
  getWorkspacesDir,
  getStateDbPath,
  projectIdForRoot,
  workspaceKeyForRoot,
  isEphemeralPath,
  shouldFilterEphemeralProjects,
  safeSessionDirName,
};
