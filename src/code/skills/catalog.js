"use strict";

const { createHash } = require("crypto");
const fs = require("fs");
const path = require("path");
const { canonicalPath, defaultSkillRoots, findSkillsByName, listUcodeSkills } = require("./loader");

const cache = new Map();
const GLOBAL_CACHE_KEY = "__global__";
const SHORTCUT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function resolveSkillProject(start = process.cwd()) {
  const root = canonicalPath(start);
  for (let dir = root; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".ufoo")) || fs.existsSync(path.join(dir, ".git"))) return dir;
    if (dir === path.dirname(dir)) return root;
  }
}

function invalidateSkillCatalog(workspaceRoot = "") {
  if (workspaceRoot) cache.delete(canonicalPath(workspaceRoot));
  cache.delete(GLOBAL_CACHE_KEY);
}

function readSkillCatalog(workspaceRoot, { fresh = false } = {}) {
  if (!workspaceRoot) return readGlobalSkillCatalog({ fresh });
  const root = canonicalPath(workspaceRoot);
  const previous = cache.get(root);
  if (!fresh && previous && previous.expires > Date.now()) return previous.catalog;
  const outcome = listUcodeSkills({ workspaceRoot: root });
  const skills = outcome.skills.map((skill) => ({
    ...skill,
    id: createHash("sha256").update(root).update("\0").update(skill.path).digest("hex").slice(0, 20),
  }));
  const catalog = { ...outcome, skills, workspaceRoot: root };
  if (cache.size >= 32) cache.delete(cache.keys().next().value);
  cache.set(root, { catalog, expires: Date.now() + 1000 });
  return catalog;
}

function readGlobalSkillCatalog({ fresh = false } = {}) {
  const previous = cache.get(GLOBAL_CACHE_KEY);
  if (!fresh && previous && previous.expires > Date.now()) return previous.catalog;
  const roots = defaultSkillRoots({ workspaceRoot: process.cwd() }).filter((entry) => entry.scope !== "repo");
  const outcome = listUcodeSkills({ roots });
  const skills = outcome.skills.map((skill) => ({
    ...skill,
    id: createHash("sha256").update(GLOBAL_CACHE_KEY).update("\0").update(skill.path).digest("hex").slice(0, 20),
  }));
  const catalog = { ...outcome, skills, workspaceRoot: "" };
  cache.set(GLOBAL_CACHE_KEY, { catalog, expires: Date.now() + 1000 });
  return catalog;
}

function buildSkillDraft(skill, skills = [], commandTree = {}) {
  if (!skill) return "";
  const name = String(skill.name || "").trim();
  const cmdKey = `/${name.toLowerCase()}`;
  const isCleanShortcut = SHORTCUT_NAME_RE.test(name)
    && !Object.hasOwn(commandTree || {}, cmdKey)
    && findSkillsByName(skills, name).length === 1;
  return isCleanShortcut ? `/${name} ` : `/skills use ${skill.id} `;
}

function skillCompletions(workspaceRoot, text, commandTree = {}) {
  const match = String(text).trimStart().match(/^\/([^\s]*)$/);
  if (!workspaceRoot || !match) return [];
  const query = match[1].toLowerCase();
  const { skills } = readSkillCatalog(workspaceRoot, { fresh: !query });
  const enabledSkills = skills.filter((skill) => skill && skill.enabled !== false);
  const candidates = enabledSkills.filter((skill) => query
    ? skill.name.toLowerCase().includes(query)
    : skill.scope === "repo");
  return candidates.slice(0, query ? 25 : 5).map((skill) => {
    const cleanDesc = (skill.shortDescription || skill.description || "").replace(/\s+/g, " ").slice(0, 180);
    const relativePath = path.relative(workspaceRoot, skill.path);
    return {
      kind: "skill",
      skillId: skill.id,
      skillName: skill.name,
      scope: skill.scope,
      source: skill.source,
      shortDescription: cleanDesc,
      relativePath,
      label: `/${skill.name}`,
      replace: `/skills use ${skill.id} `,
      cleanReplace: buildSkillDraft(skill, skills, commandTree),
      description: `[${skill.scope === "repo" ? "Project" : skill.scope}] ${skill.source} · ${relativePath} · ${skill.description.replace(/\s+/g, " ").slice(0, 180)}`,
      path: skill.path,
      fillOnly: true,
      category: "Skills",
    };
  });
}

function groupSkillCompletions(items, workspaceRoot, text, commandTree = {}) {
  if (!workspaceRoot || !/^\/[^\s]*$/.test(String(text).trimStart())) return items;
  const skills = skillCompletions(workspaceRoot, text, commandTree);
  const groups = items.filter((item) => item.label === "/skills").map((item) => ({ ...item, hasChildren: false }));
  if (String(text).trim() === "/") {
    if (!groups.length) groups.push({ label: "/skills", replace: "/skills", description: "Browse local skills" });
    groups.push({
      label: "/skills market",
      replace: "/skills market ",
      description: "Browse the skills.sh Hot leaderboard",
    });
  }
  return [
    ...skills,
    ...groups.map((item) => ({ ...item, category: "Skills" })),
    ...items.filter((item) => item.label !== "/skills"),
  ];
}

function resolveSkillInvocation(text, workspaceRoot, commandTree = {}) {
  const explicit = String(text).match(/^\/skills\s+use(?:\s+(\S+))?(?:\s+([\s\S]*))?$/i);
  const shortcut = String(text).match(/^\/([a-z0-9][a-z0-9_-]{0,63})(?:\s+([\s\S]*))?$/i);
  if (!explicit && (!shortcut || Object.hasOwn(commandTree, `/${shortcut[1].toLowerCase()}`))) return null;
  if (!workspaceRoot) return explicit ? { error: "Select a project first." } : null;

  const { skills } = readSkillCatalog(workspaceRoot, { fresh: true });
  const enabledSkills = skills.filter((skill) => skill && skill.enabled !== false);
  const matches = explicit
    ? enabledSkills.filter((skill) => skill.id === explicit[1])
    : findSkillsByName(enabledSkills, shortcut[1]);
  if (!matches.length) return explicit ? { error: "Skill is unavailable in this project. Select it again from /." } : null;
  if (matches.length > 1) {
    return { error: `Skill name is ambiguous. Select a specific entry from /:\n${matches.map((skill) => skill.path).join("\n")}` };
  }
  const skill = matches[0];
  const encodedPath = encodeURIComponent(skill.path).replace(/[()]/g, (char) => char === "(" ? "%28" : "%29");
  const safeLabel = String(skill.name || "skill").replace(/[\[\]\r\n]/g, "").trim() || "skill";
  const task = (explicit || shortcut)[2]?.trim();
  return { prompt: `[${safeLabel}](skill://${encodedPath})${task ? `\n\n${task}` : ""}` };
}

module.exports = {
  buildSkillDraft,
  groupSkillCompletions,
  invalidateSkillCatalog,
  readGlobalSkillCatalog,
  readSkillCatalog,
  resolveSkillInvocation,
  resolveSkillProject,
};
