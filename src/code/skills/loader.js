const fs = require("fs");
const os = require("os");
const path = require("path");
const matter = require("gray-matter");
const { loadSkillsEnableState, evaluateSkillState } = require("./stateStore");
const { getUfooHome } = require("../../storage/home");

const SKILL_FILE = "SKILL.md";
const DEFAULT_MAX_DEPTH = 6;
const MAX_SKILL_BYTES = 1024 * 1024;

function repoRootFromHere() {
  return path.resolve(__dirname, "..", "..", "..");
}

function canonicalPath(filePath = "") {
  const resolved = path.resolve(String(filePath || ""));
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isDirectory(filePath = "") {
  try {
    return fs.statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

function isFile(filePath = "") {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function homeDir(env = process.env) {
  return String((env && env.HOME) || os.homedir() || "").trim();
}

function defaultSkillRoots({
  workspaceRoot = process.cwd(),
  env = process.env,
  repoRoot = repoRootFromHere(),
} = {}) {
  const workspace = path.resolve(String(workspaceRoot || process.cwd()));
  const home = homeDir(env);
  const codexHome = String((env && env.CODEX_HOME) || "").trim()
    || (home ? path.join(home, ".codex") : "");
  const ufooHome = getUfooHome(env);
  const roots = [
    { path: path.join(workspace, ".agents", "skills"), scope: "repo", source: "workspace-agents" },
    { path: path.join(workspace, ".ufoo", "skills"), scope: "repo", source: "workspace-ufoo" },
    { path: path.join(workspace, ".codex", "skills"), scope: "repo", source: "workspace-codex" },
    { path: path.join(workspace, ".claude", "skills"), scope: "repo", source: "workspace-claude" },
    { path: path.join(workspace, "skills"), scope: "repo", source: "workspace-skills" },
    { path: path.join(workspace, "SKILLS"), scope: "repo", source: "workspace-skills" },
  ];

  if (ufooHome) {
    roots.push({ path: path.join(ufooHome, "skills"), scope: "user", source: "user-ufoo" });
  }
  if (home) {
    roots.push({ path: path.join(home, ".agents", "skills"), scope: "user", source: "user-agents" });
    roots.push({ path: path.join(home, ".claude", "skills"), scope: "user", source: "user-claude" });
  }
  if (codexHome) {
    roots.push({ path: path.join(codexHome, "skills"), scope: "user", source: "user-codex" });
    roots.push({ path: path.join(codexHome, "skills", ".system"), scope: "system", source: "codex-system" });
  }

  const root = path.resolve(String(repoRoot || repoRootFromHere()));
  roots.push({ path: path.join(root, "SKILLS"), scope: "builtin", source: "ufoo" });

  const seen = new Set();
  return roots
    .map((rootInfo) => ({ ...rootInfo, path: path.resolve(rootInfo.path) }))
    .filter((rootInfo) => {
      if (seen.has(rootInfo.path)) return false;
      seen.add(rootInfo.path);
      return true;
    });
}

function readSkillDocument(filePath) {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_SKILL_BYTES) throw new Error("SKILL.md exceeds the file limit or is not a regular file");
    const buffer = Buffer.alloc(stat.size + 1);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes > stat.size) throw new Error("SKILL.md changed while reading");
    return buffer.toString("utf8", 0, bytes);
  } finally {
    fs.closeSync(fd);
  }
}

function parseSkillFile(filePath, rootInfo = {}) {
  const skillPath = canonicalPath(filePath);
  const dir = path.dirname(skillPath);
  let parsed;
  try {
    const content = readSkillDocument(skillPath);
    // gray-matter accepts executable frontmatter languages. Skills use YAML.
    if (!/^\uFEFF?---(?:[ \t]*yaml)?[ \t]*\r?\n/i.test(content)) {
      throw new Error("expected YAML frontmatter in SKILL.md");
    }
    parsed = matter(content.replace(/^\uFEFF?---[^\r\n]*/, "---"));
  } catch (err) {
    throw new Error(err && err.message ? err.message : "failed to read skill");
  }

  const data = parsed && parsed.data && typeof parsed.data === "object" ? parsed.data : {};
  const name = String(data.name || "").trim();
  const description = String(data.description || "").trim();
  if (!name) throw new Error("missing required frontmatter field: name");
  if (!description) throw new Error("missing required frontmatter field: description");

  const metadata = data.metadata && typeof data.metadata === "object" ? data.metadata : {};
  const shortDescription = String(
    metadata["short-description"]
      || metadata.shortDescription
      || data["short-description"]
      || data.shortDescription
      || ""
  ).trim();
  const workflowSummary = String(
    data.workflowSummary
      || data["workflow-summary"]
      || metadata.workflowSummary
      || metadata["workflow-summary"]
      || shortDescription
      || ""
  ).trim();
  const triggersRaw = data.triggers != null
    ? data.triggers
    : (data.trigger != null
      ? data.trigger
      : (metadata.triggers != null ? metadata.triggers : metadata.trigger));
  let triggers = [];
  if (Array.isArray(triggersRaw)) {
    triggers = triggersRaw.map((item) => String(item || "").trim()).filter(Boolean);
  } else if (typeof triggersRaw === "string" && triggersRaw.trim()) {
    triggers = triggersRaw.split(/[,|]/).map((item) => item.trim()).filter(Boolean);
  }

  return {
    name,
    description,
    shortDescription,
    workflowSummary,
    triggers,
    path: skillPath,
    dir,
    scope: rootInfo.scope || "repo",
    source: rootInfo.source || "",
    enabled: true,
  };
}

function discoverSkillsUnderRoot(rootInfo = {}, options = {}) {
  const root = path.resolve(String(rootInfo.path || ""));
  const maxDepth = Number.isFinite(options.maxDepth) ? options.maxDepth : DEFAULT_MAX_DEPTH;
  const skills = [];
  const errors = [];
  if (!root || !isDirectory(root)) return { skills, errors };
  const boundary = canonicalPath(rootInfo.scope === "repo" && options.workspaceRoot
    ? options.workspaceRoot : root);
  const insideBoundary = (candidate) => {
    const relative = path.relative(boundary, canonicalPath(candidate));
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  let visited = 0;

  const walk = (dir, depth) => {
    if (depth > maxDepth || !insideBoundary(dir) || visited >= 2000) return;
    visited += 1;
    const skillFile = path.join(dir, SKILL_FILE);
    if (isFile(skillFile)) {
      if (!insideBoundary(skillFile)) return;
      try {
        skills.push(parseSkillFile(skillFile, rootInfo));
      } catch (err) {
        errors.push({
          path: canonicalPath(skillFile),
          message: err && err.message ? err.message : "invalid skill",
        });
      }
      return;
    }

    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      errors.push({
        path: canonicalPath(dir),
        message: err && err.message ? err.message : "failed to read directory",
      });
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules" || /\.backup-/.test(entry.name)) continue;
      const child = path.join(dir, entry.name);
      if (!entry.isDirectory()) {
        if (!entry.isSymbolicLink() || depth !== 0 || rootInfo.scope !== "repo") continue;
        const skillFile = path.join(child, SKILL_FILE);
        if (!isFile(skillFile)) continue;
      }
      walk(child, depth + 1);
    }
  };

  walk(root, 0);
  if (visited >= 2000) errors.push({ path: root, message: "skill scan reached the directory limit" });
  return { skills, errors };
}

function listUcodeSkills(options = {}) {
  const customRoots = Array.isArray(options.roots);
  const roots = customRoots
    ? options.roots
    : defaultSkillRoots(options);
  const seenPaths = new Set();
  const skills = [];
  const errors = [];

  const stateWorkspaceRoot = customRoots ? (options.workspaceRoot || "") : (options.workspaceRoot || process.cwd());
  const enableState = options.applyEnableState === false ? null : loadSkillsEnableState(stateWorkspaceRoot);

  for (const rootInfo of roots) {
    const discovered = discoverSkillsUnderRoot(rootInfo, customRoots ? options : { workspaceRoot: process.cwd(), ...options });
    for (const err of discovered.errors) errors.push(err);
    for (const skill of discovered.skills) {
      const key = canonicalPath(skill.path);
      if (seenPaths.has(key)) continue;
      seenPaths.add(key);
      if (enableState) {
        const evalState = evaluateSkillState(skill.path, enableState);
        skills.push({
          ...skill,
          enabled: evalState.enabled,
          globalDisabled: evalState.globalDisabled,
          projectOverride: evalState.projectOverride,
        });
      } else {
        skills.push(skill);
      }
    }
  }

  const scopeRank = { repo: 0, user: 1, builtin: 2, system: 3, admin: 4 };
  skills.sort((a, b) => {
    const rankA = scopeRank[a.scope] == null ? 9 : scopeRank[a.scope];
    const rankB = scopeRank[b.scope] == null ? 9 : scopeRank[b.scope];
    if (rankA !== rankB) return rankA - rankB;
    if (a.name !== b.name) return a.name.localeCompare(b.name);
    return a.path.localeCompare(b.path);
  });

  return { skills, errors };
}

function findSkillsByName(skills = [], name = "") {
  const target = String(name || "").trim().toLowerCase();
  if (!target) return [];
  return (Array.isArray(skills) ? skills : [])
    .filter((skill) => skill && skill.enabled !== false && String(skill.name || "").trim().toLowerCase() === target);
}

module.exports = {
  SKILL_FILE,
  DEFAULT_MAX_DEPTH,
  canonicalPath,
  defaultSkillRoots,
  parseSkillFile,
  readSkillDocument,
  discoverSkillsUnderRoot,
  listUcodeSkills,
  findSkillsByName,
};
