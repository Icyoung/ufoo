"use strict";

const fs = require("fs");
const path = require("path");
const { createHash, randomUUID } = require("crypto");
const { getWorkspacePaths } = require("../../../storage/paths");
const { withFileLock } = require("../context/fileLock");

const PREFS_VERSION = 1;
const MAX_SCOPES = 32;

function normalizeSessionId(id) {
  const clean = String(id || "").trim();
  return /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(clean) ? clean : "";
}

function normalizeNamespace(namespace) {
  const clean = String(namespace || "runtime").trim();
  return /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(clean) ? clean : "";
}

function buildDiscoveryScopeId({ profile = "", delegated = false, eligibilityFingerprint = "" } = {}) {
  return createHash("sha256")
    .update(JSON.stringify({
      version: PREFS_VERSION,
      profile: String(profile || ""),
      delegated: Boolean(delegated),
      eligibilityFingerprint: String(eligibilityFingerprint || ""),
    }))
    .digest("hex")
    .slice(0, 24);
}

function normalizeModuleList(items) {
  const clean = [];
  const seen = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    if (typeof item !== "string" || !item || seen.has(item)) continue;
    seen.add(item);
    clean.push(item);
  }
  return clean;
}

/**
 * User-level session storage for ordered discovered tool module names.
 * Stores module identifiers only (never executable definitions, closures,
 * or authorization decisions) and scopes them by workspace/namespace/session/
 * profile/delegation/eligibility fingerprint.
 */
function createCatalogDiscoveryStore({ workspaceRoot = "", namespace = "runtime", sessionId = "" } = {}) {
  const cleanNs = normalizeNamespace(namespace);
  const cleanSession = normalizeSessionId(sessionId);
  const filePath = workspaceRoot && cleanNs && cleanSession
    ? path.join(getWorkspacePaths(path.resolve(workspaceRoot)).agentDir, cleanNs, "catalog-prefs", `${cleanSession}.json`)
    : "";

  function readDocUnlocked() {
    if (!filePath || !fs.existsSync(filePath)) return { version: PREFS_VERSION, scopes: {} };
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!parsed || parsed.version !== PREFS_VERSION || typeof parsed.scopes !== "object" || !parsed.scopes || Array.isArray(parsed.scopes)) {
        return { version: PREFS_VERSION, scopes: {} };
      }
      return parsed;
    } catch {
      return { version: PREFS_VERSION, scopes: {} };
    }
  }

  function writeDocUnlocked(doc) {
    if (!filePath) return false;
    let temp = "";
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      temp = `${filePath}.${process.pid}-${randomUUID()}.tmp`;
      fs.writeFileSync(temp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(temp, filePath);
      return true;
    } catch {
      return false;
    } finally {
      if (temp && fs.existsSync(temp)) {
        try { fs.rmSync(temp, { force: true }); } catch {}
      }
    }
  }

  function writeScopeLocked(scopeId, loadedModules, { merge = false } = {}) {
    if (!scopeId || !filePath) return false;
    try {
      return withFileLock(filePath, () => {
        const doc = readDocUnlocked();
        const existing = merge ? normalizeModuleList(doc.scopes[scopeId]?.loadedModules) : [];
        const incoming = normalizeModuleList(loadedModules);
        const finalList = merge ? normalizeModuleList([...existing, ...incoming]) : incoming;
        const nextScopes = { ...doc.scopes };
        delete nextScopes[scopeId];
        nextScopes[scopeId] = {
          mode: "discover",
          loadedModules: finalList,
          updatedAt: new Date().toISOString(),
        };
        const keys = Object.keys(nextScopes);
        while (keys.length > MAX_SCOPES) {
          delete nextScopes[keys.shift()];
        }
        return writeDocUnlocked({ version: PREFS_VERSION, scopes: nextScopes });
      });
    } catch {
      return false;
    }
  }

  return Object.freeze({
    filePath,
    load(scopeId) {
      if (!scopeId || !filePath || !fs.existsSync(filePath)) return [];
      try {
        return withFileLock(filePath, () => {
          const doc = readDocUnlocked();
          return normalizeModuleList(doc.scopes[scopeId]?.loadedModules);
        });
      } catch {
        return [];
      }
    },
    save(scopeId, loadedModules = []) {
      return writeScopeLocked(scopeId, loadedModules, { merge: false });
    },
    mergeSave(scopeId, loadedModules = []) {
      return writeScopeLocked(scopeId, loadedModules, { merge: true });
    },
    remove() {
      if (!filePath) return false;
      try {
        if (fs.existsSync(filePath)) fs.rmSync(filePath, { force: true });
        if (fs.existsSync(`${filePath}.lock`)) fs.rmSync(`${filePath}.lock`, { force: true });
        return true;
      } catch {
        return false;
      }
    },
  });
}

module.exports = {
  PREFS_VERSION,
  buildDiscoveryScopeId,
  createCatalogDiscoveryStore,
};
