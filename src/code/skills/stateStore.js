"use strict";

const fs = require("fs");
const path = require("path");
const { globalConfigPath } = require("../../config");
const { getWorkspacePaths } = require("../../storage/paths");
const { withFileLock } = require("../../coordination/state/fileLock");
const { writeFileAtomic } = require("../../coordination/bus/utils");

function canonicalSkillKey(filePath = "") {
  const raw = String(filePath || "").trim();
  if (!raw) return "";
  const resolved = path.resolve(raw);
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function globalSkillsStatePath() {
  const override = String(process.env.UFOO_GLOBAL_SKILLS_STATE_PATH || "").trim();
  if (override) return path.resolve(override);
  return path.join(path.dirname(globalConfigPath()), "skills.json");
}

function projectSkillsStatePath(workspaceRoot = "") {
  const root = String(workspaceRoot || "").trim();
  if (!root) return "";
  return getWorkspacePaths(root).skillsStateFile;
}

function isSameTarget(a = "", b = "") {
  if (!a || !b) return false;
  return canonicalSkillKey(a) === canonicalSkillKey(b);
}

function readStateFile(filePath, { strict = false } = {}) {
  if (!filePath) return { version: 1, disabled: [], enabled: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      if (strict) throw new Error(`Expected JSON object in ${filePath}`);
      return { version: 1, disabled: [], enabled: [] };
    }
    const disabled = Array.isArray(parsed.disabled)
      ? Array.from(new Set(parsed.disabled.map((item) => canonicalSkillKey(item)).filter(Boolean))).sort()
      : [];
    const enabled = Array.isArray(parsed.enabled)
      ? Array.from(new Set(parsed.enabled.map((item) => canonicalSkillKey(item)).filter(Boolean))).sort()
      : [];
    return { version: 1, disabled, enabled };
  } catch (error) {
    if (error.code === "ENOENT") return { version: 1, disabled: [], enabled: [] };
    if (strict) throw new Error(`Refusing to overwrite unreadable skills state: ${filePath}`, { cause: error });
    return { version: 1, disabled: [], enabled: [] };
  }
}

function writeStateFile(filePath, doc) {
  const payload = {
    version: 1,
    disabled: Array.from(new Set((doc.disabled || []).map((item) => canonicalSkillKey(item)).filter(Boolean))).sort(),
    ...(Array.isArray(doc.enabled) && doc.enabled.length > 0
      ? { enabled: Array.from(new Set(doc.enabled.map((item) => canonicalSkillKey(item)).filter(Boolean))).sort() }
      : {}),
  };
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  writeFileAtomic(filePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
}

function loadSkillsEnableState(workspaceRoot = "") {
  const globalPath = globalSkillsStatePath();
  const projectPathRaw = projectSkillsStatePath(workspaceRoot);
  const hasProject = Boolean(projectPathRaw) && !isSameTarget(projectPathRaw, globalPath);
  const globalDoc = readStateFile(globalPath, { strict: false });
  const projectDoc = hasProject ? readStateFile(projectPathRaw, { strict: false }) : { version: 1, disabled: [], enabled: [] };
  return {
    globalPath,
    projectPath: hasProject ? projectPathRaw : "",
    globalDisabled: new Set(globalDoc.disabled),
    projectDisabled: new Set(projectDoc.disabled),
    projectEnabled: new Set(projectDoc.enabled),
  };
}

function evaluateSkillState(skillPath, state) {
  const key = canonicalSkillKey(skillPath);
  const globalDisabled = Boolean(state && state.globalDisabled && state.globalDisabled.has(key));
  const projectDisabled = Boolean(state && state.projectDisabled && state.projectDisabled.has(key));
  const projectEnabled = Boolean(state && state.projectEnabled && state.projectEnabled.has(key));
  if (projectDisabled) {
    return { enabled: false, globalDisabled, projectOverride: "disabled" };
  }
  if (projectEnabled) {
    return { enabled: true, globalDisabled, projectOverride: "enabled" };
  }
  if (globalDisabled) {
    return { enabled: false, globalDisabled: true, projectOverride: null };
  }
  return { enabled: true, globalDisabled: false, projectOverride: null };
}

function setSkillEnabledState({ skillPath, scope = "global", workspaceRoot = "", enabled = true } = {}) {
  const key = canonicalSkillKey(skillPath);
  if (!key) throw new Error("skillPath is required");
  const normalizedScope = String(scope || "global").trim().toLowerCase();
  if (normalizedScope !== "global" && normalizedScope !== "project") {
    throw new Error(`Invalid skill toggle scope: ${scope}`);
  }
  const globalPath = globalSkillsStatePath();
  if (normalizedScope === "global") {
    return withFileLock(globalPath, () => {
      const doc = readStateFile(globalPath, { strict: true });
      const disabled = new Set(doc.disabled);
      if (enabled) disabled.delete(key);
      else disabled.add(key);
      writeStateFile(globalPath, { disabled: [...disabled], enabled: [] });
      const nextState = loadSkillsEnableState(workspaceRoot);
      return {
        scope: "global",
        path: key,
        ...evaluateSkillState(key, nextState),
      };
    });
  }

  const projectPath = projectSkillsStatePath(workspaceRoot);
  if (!projectPath || isSameTarget(projectPath, globalPath)) {
    throw new Error("Select a project first to change project-level skill state.");
  }
  return withFileLock(projectPath, () => {
    const globalDoc = readStateFile(globalPath, { strict: false });
    const isGlobalDisabled = globalDoc.disabled.includes(key);
    const doc = readStateFile(projectPath, { strict: true });
    const disabled = new Set(doc.disabled);
    const enabledOverrides = new Set(doc.enabled);
    if (enabled) {
      disabled.delete(key);
      if (isGlobalDisabled) enabledOverrides.add(key);
      else enabledOverrides.delete(key);
    } else {
      enabledOverrides.delete(key);
      if (isGlobalDisabled) disabled.delete(key);
      else disabled.add(key);
    }
    writeStateFile(projectPath, { disabled: [...disabled], enabled: [...enabledOverrides] });
    const nextState = loadSkillsEnableState(workspaceRoot);
    return {
      scope: "project",
      path: key,
      ...evaluateSkillState(key, nextState),
    };
  });
}

module.exports = {
  canonicalSkillKey,
  globalSkillsStatePath,
  projectSkillsStatePath,
  loadSkillsEnableState,
  evaluateSkillState,
  setSkillEnabledState,
};
