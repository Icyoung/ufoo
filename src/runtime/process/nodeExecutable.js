"use strict";

const fs = require("fs");
const { spawnSync } = require("child_process");

const systemCaSupportCache = new Map();

function resolveNodeExecutable(options = {}) {
  const {
    execPath = process.execPath,
    env = process.env,
    fsModule = fs,
  } = options;
  const override = String((env && env.UFOO_NODE_EXECUTABLE) || "").trim();
  if (override) return override;
  const current = String(execPath || "").trim();
  if (current) {
    try {
      if (fsModule.existsSync(current)) return current;
    } catch {
      // Fall through to PATH lookup.
    }
  }
  return "node";
}

function supportsSystemCaVersion(version = "") {
  const match = String(version || "").trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)/);
  if (!match) return false;
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  return major >= 24 || (major === 23 && minor >= 9) || (major === 22 && minor >= 15);
}

function nodeSupportsSystemCa(nodeExecutable = process.execPath, options = {}) {
  const {
    execPath = process.execPath,
    currentVersion = process.versions && process.versions.node,
    spawnSyncImpl = spawnSync,
    useCache = spawnSyncImpl === spawnSync && execPath === process.execPath,
  } = options;
  const target = String(nodeExecutable || "").trim();
  if (!target) return false;
  if (target === execPath && currentVersion) {
    return supportsSystemCaVersion(currentVersion);
  }
  if (useCache && systemCaSupportCache.has(target)) {
    return systemCaSupportCache.get(target);
  }
  let supported = false;
  try {
    const res = spawnSyncImpl(target, ["-v"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    });
    if (res && res.status === 0) {
      supported = supportsSystemCaVersion(res.stdout);
    }
  } catch {
    supported = false;
  }
  if (useCache) systemCaSupportCache.set(target, supported);
  return supported;
}

function resolveNodeSystemCaArgs(nodeExecutable = process.execPath, options = {}) {
  return nodeSupportsSystemCa(nodeExecutable, options) ? ["--use-system-ca"] : [];
}

module.exports = {
  resolveNodeExecutable,
  supportsSystemCaVersion,
  nodeSupportsSystemCa,
  resolveNodeSystemCaArgs,
};
