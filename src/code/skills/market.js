"use strict";

const { randomBytes } = require("node:crypto");
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");
const { withFileLock } = require("../../coordination/state/fileLock");
const { canonicalPath, parseSkillFile, readSkillDocument } = require("./loader");
const { buildSkillDraft, invalidateSkillCatalog, readSkillCatalog } = require("./catalog");
const { listHotSkills, listLeaderboardSkills } = require("./marketHot");

const exec = promisify(execFile);
const sourcePattern = /^[a-z0-9][a-z0-9-]*\/[a-z0-9_][\w.-]*@[a-z0-9][a-z0-9_-]{0,63}$/i;
const tokenPattern = /^[a-f0-9]{32}$/;
const ttl = 15 * 60_000;
const previewPrefix = "ufoo-skill-preview-";
const MAX_PREVIEW_BODY_CHARS = 24_000;

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" && fallback !== undefined) return fallback;
    throw error;
  }
}

function stripFrontmatter(markdown = "") {
  const raw = String(markdown || "").replace(/^\uFEFF/, "");
  const match = raw.match(/^---(?:[ \t]*yaml)?[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/i);
  const body = match ? raw.slice(match[0].length) : raw;
  return body.trim().slice(0, MAX_PREVIEW_BODY_CHARS);
}

function globalHomeDir() {
  return canonicalPath(String(process.env.HOME || os.homedir() || "").trim() || os.homedir());
}

function getInstallPaths(workspaceRoot, scope = "project", skillName = "") {
  if (scope === "global") {
    const home = globalHomeDir();
    const agentsRoot = path.join(home, ".agents");
    const skillRoot = path.join(agentsRoot, "skills");
    const lockFile = path.join(agentsRoot, "skills-lock.json");
    return {
      scope: "global",
      agentsRoot,
      skillRoot,
      lockFile,
      target: skillName ? path.join(skillRoot, skillName) : skillRoot,
    };
  }
  if (!workspaceRoot) throw new Error("Select a project first.");
  const root = canonicalPath(workspaceRoot);
  const agentsRoot = path.join(root, ".agents");
  const skillRoot = path.join(agentsRoot, "skills");
  const lockFile = path.join(root, "skills-lock.json");
  return {
    scope: "project",
    agentsRoot,
    skillRoot,
    lockFile,
    target: skillName ? path.join(skillRoot, skillName) : skillRoot,
  };
}

async function runClient(action, value, cwd = os.tmpdir()) {
  const node = process.env.UFOO_SKILLS_NODE || process.execPath;
  try {
    const { stdout } = await exec(node, [path.join(__dirname, "marketClient.mjs"), JSON.stringify([action, value, cwd])], {
      cwd, timeout: 25_000, maxBuffer: 512 * 1024,
    });
    return JSON.parse(stdout);
  } catch (error) {
    if (error.killed) throw new Error("skills.sh request timed out. Try again or browse https://skills.sh/.");
    if (error.code === "ENOENT" || /ERR_MODULE_NOT_FOUND|SyntaxError/.test(error.stderr || "")) {
      throw new Error("The skills.sh client requires Node >=22.20 and the optional skills package. Set UFOO_SKILLS_NODE to a compatible Node executable.");
    }
    const message = String(error.stderr || error.message).split("\n")[0].slice(0, 300);
    throw new Error(`skills.sh: ${message}. Browse https://skills.sh/ or try again.`);
  }
}

function listPreviewFiles(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
    const file = path.join(dir, item.name);
    if (item.isDirectory()) return listPreviewFiles(file, base);
    if (!item.isFile()) throw new Error("The staged skill contains an unsupported file type.");
    return [path.relative(base, file)];
  });
}

function directoryEntry(file) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function commitInstall(workspaceRoot, staged, preview, { scope = "project" } = {}) {
  const { agentsRoot, skillRoot, lockFile } = getInstallPaths(workspaceRoot, scope, preview.name);
  const scopeLabel = scope === "global" ? "global" : "project's";
  for (const dir of [agentsRoot, skillRoot]) {
    const stat = directoryEntry(dir);
    if (stat && !stat.isDirectory()) throw new Error(`The ${scopeLabel} skill directory must be a real directory.`);
  }
  if (directoryEntry(lockFile)?.isSymbolicLink()) throw new Error(`The ${scopeLabel} skills-lock.json must be a real file.`);
  fs.mkdirSync(skillRoot, { recursive: true });
  return withFileLock(lockFile, () => {
    const pending = path.join(skillRoot, ".ufoo-market-install");
    const recordPath = path.join(pending, "install.json");
    const lock = readJson(lockFile, { version: preview.version, skills: {} });
    if (![1, 2].includes(lock.version) || !lock.skills || typeof lock.skills !== "object" || Array.isArray(lock.skills)) {
      throw new Error(`Unsupported ${scope === "global" ? "global" : "project"} skills lock format.`);
    }

    function finish(record) {
      const destination = path.join(skillRoot, record.name);
      const installed = directoryEntry(destination);
      if (installed && (installed.dev !== record.dev || installed.ino !== record.ino)) {
        throw new Error(`A different skill exists at ${destination}.`);
      }
      if (Object.hasOwn(lock.skills, record.name)) {
        if (JSON.stringify(lock.skills[record.name]) !== JSON.stringify(record.entry)) {
          throw new Error(`A different lock entry exists for ${record.name}.`);
        }
      } else {
        Object.defineProperty(lock.skills, record.name, { value: record.entry, enumerable: true });
      }
      if (!installed) {
        const stagedCopy = path.join(pending, "skill");
        const stat = directoryEntry(stagedCopy);
        if (!stat?.isDirectory() || stat.dev !== record.dev || stat.ino !== record.ino) {
          throw new Error("The pending skill directory changed before installation.");
        }
        fs.renameSync(stagedCopy, destination);
      }
      const nextLock = path.join(pending, `lock-${randomBytes(8).toString("hex")}.json`);
      fs.writeFileSync(nextLock, JSON.stringify(lock, null, 2) + "\n", { flag: "wx" });
      fs.renameSync(nextLock, lockFile);
      fs.rmSync(pending, { recursive: true });
    }

    const pendingStat = directoryEntry(pending);
    if (pendingStat) {
      if (!pendingStat.isDirectory() || canonicalPath(pending) !== pending) throw new Error("Invalid pending skill directory.");
      if (directoryEntry(recordPath)?.isSymbolicLink()) throw new Error("Invalid pending skill record.");
      const record = readJson(recordPath, null);
      if (record) {
        if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(record.name)) throw new Error("Invalid pending skill record.");
        finish(record);
      } else {
        fs.rmSync(pending, { recursive: true });
      }
    }
    const destination = path.join(skillRoot, preview.name);
    if (directoryEntry(destination)) {
      const entry = Object.hasOwn(lock.skills, preview.name) && lock.skills[preview.name];
      if (entry && JSON.stringify(entry) === JSON.stringify(preview.entry) && canonicalPath(destination) === destination) {
        const installedFiles = listPreviewFiles(destination).sort();
        const stagedFiles = listPreviewFiles(staged).sort();
        if (JSON.stringify(installedFiles) === JSON.stringify(stagedFiles) && stagedFiles.every((file) =>
          fs.readFileSync(path.join(destination, file)).equals(fs.readFileSync(path.join(staged, file))))) {
          return { message: `Already installed: ${destination}`, destination, alreadyInstalled: true };
        }
      }
      throw new Error(`A local skill already exists at ${destination}.`);
    }
    if (Object.hasOwn(lock.skills, preview.name)) throw new Error(`An existing lock entry reserves ${preview.name}.`);

    fs.mkdirSync(pending, { mode: 0o700 });
    const copy = path.join(pending, "skill");
    fs.cpSync(staged, copy, { recursive: true, errorOnExist: true });
    const { dev, ino } = fs.statSync(copy);
    const record = { name: preview.name, entry: preview.entry, dev, ino };
    const nextRecord = path.join(pending, "install.next");
    fs.writeFileSync(nextRecord, JSON.stringify(record), { flag: "wx" });
    fs.renameSync(nextRecord, recordPath);
    finish(record);
    return { message: `Installed: ${destination}`, destination, alreadyInstalled: false };
  });
}

function isRemovableSkillPath(workspaceRoot, skillFilePath, scope) {
  const normalizedScope = scope === "repo" || scope === "project"
    ? "project"
    : (scope === "user" || scope === "global" ? "global" : "");
  if (!normalizedScope) return false;
  if (normalizedScope === "project" && !workspaceRoot) return false;
  try {
    const { skillRoot } = getInstallPaths(workspaceRoot, normalizedScope);
    const canonicalRoot = canonicalPath(skillRoot);
    const canonicalSkillFile = canonicalPath(skillFilePath);
    if (path.basename(canonicalSkillFile) !== "SKILL.md") return false;
    const skillDir = path.dirname(canonicalSkillFile);
    if (path.dirname(skillDir) !== canonicalRoot) return false;
    const folderName = path.basename(skillDir);
    if (!folderName || folderName.startsWith(".") || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(folderName)) return false;
    const stat = directoryEntry(skillDir);
    return Boolean(stat && stat.isDirectory() && !stat.isSymbolicLink());
  } catch {
    return false;
  }
}

function removeInstalledSkill(workspaceRoot, skillFilePath, scope) {
  const normalizedScope = scope === "repo" || scope === "project"
    ? "project"
    : (scope === "user" || scope === "global" ? "global" : "");
  if (!normalizedScope || !isRemovableSkillPath(workspaceRoot, skillFilePath, normalizedScope)) {
    throw new Error("Only skills installed in .agents/skills can be removed from here.");
  }
  const { skillRoot, lockFile } = getInstallPaths(workspaceRoot, normalizedScope);
  const canonicalSkillFile = canonicalPath(skillFilePath);
  const skillDir = path.dirname(canonicalSkillFile);
  const folderName = path.basename(skillDir);
  if (directoryEntry(lockFile)?.isSymbolicLink()) {
    throw new Error("Cannot update symlinked skills-lock.json.");
  }
  fs.mkdirSync(skillRoot, { recursive: true });
  withFileLock(lockFile, () => {
    const stat = directoryEntry(skillDir);
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("Skill directory no longer exists.");
    }
    fs.rmSync(skillDir, { recursive: true, force: true });
    if (directoryEntry(lockFile)?.isFile()) {
      const lock = readJson(lockFile, null);
      if (lock && lock.skills && typeof lock.skills === "object" && Object.hasOwn(lock.skills, folderName)) {
        delete lock.skills[folderName];
        const tmpLock = path.join(path.dirname(lockFile), `.skills-lock-${randomBytes(6).toString("hex")}.tmp`);
        fs.writeFileSync(tmpLock, JSON.stringify(lock, null, 2) + "\n", { flag: "wx" });
        fs.renameSync(tmpLock, lockFile);
      }
    }
  });
  invalidateSkillCatalog(workspaceRoot);
  return { ok: true, name: folderName, removedPath: skillDir, scope: normalizedScope };
}

async function marketAction(workspaceRoot, action, value = "", options = {}) {
  const root = workspaceRoot ? canonicalPath(workspaceRoot) : "";
  if (action === "market") {
    const query = value.trim();
    if (!query) {
      const board = String(options.board || "hot").trim().toLowerCase();
      const hits = board === "hot" ? await listHotSkills() : await listLeaderboardSkills(board);
      return { hits };
    }
    if (query.length < 2) throw new Error("Enter at least two characters to search skills.sh.");
    const hits = await runClient("search", query.slice(0, 200));
    return { hits: hits.filter((hit) => sourcePattern.test(hit.source)) };
  }
  if (action === "preview") {
    if (!sourcePattern.test(value)) throw new Error("Use /skills preview <owner/repo@skill> to select a specific skill.");
    const token = randomBytes(16).toString("hex");
    const dir = path.join(os.tmpdir(), previewPrefix + token);
    for (const entry of fs.readdirSync(os.tmpdir())) {
      if (!entry.startsWith(previewPrefix) || !tokenPattern.test(entry.slice(previewPrefix.length))) continue;
      const old = path.join(os.tmpdir(), entry);
      const stat = directoryEntry(old);
      if (stat?.isDirectory() && stat.uid === process.getuid?.() && Date.now() - stat.mtimeMs > ttl) {
        fs.rmSync(old, { recursive: true, force: true });
      }
    }
    fs.mkdirSync(dir, { mode: 0o700 });
    try {
      const preview = await runClient("preview", value, dir);
      if (preview.name !== value.split("@")[1]) throw new Error("The staged skill did not match the selection.");
      const staged = path.join(dir, ".agents", "skills", preview.name);
      const skillFile = path.join(staged, "SKILL.md");
      const skill = parseSkillFile(skillFile);
      const body = stripFrontmatter(readSkillDocument(skillFile));
      const files = listPreviewFiles(staged).sort();
      const projectTarget = root ? path.join(root, ".agents", "skills", preview.name) : "";
      const globalTarget = path.join(globalHomeDir(), ".agents", "skills", preview.name);
      const catalog = readSkillCatalog(root, { fresh: false });
      const lowerName = preview.name.toLowerCase();
      const installedProject = Boolean(root && (
        Boolean(directoryEntry(path.join(projectTarget, "SKILL.md")))
        || catalog.skills.some((entry) => entry.scope === "repo" && entry.name.toLowerCase() === lowerName)
      ));
      const installedGlobal = Boolean(
        Boolean(directoryEntry(path.join(globalTarget, "SKILL.md")))
        || catalog.skills.some((entry) => entry.scope === "user" && entry.name.toLowerCase() === lowerName)
      );
      fs.writeFileSync(path.join(dir, "preview.json"), JSON.stringify({ ...preview, root, expires: Date.now() + ttl }), { flag: "wx" });
      return {
        preview: {
          source: value,
          name: preview.name,
          description: skill.description,
          shortDescription: skill.shortDescription || "",
          workflowSummary: skill.workflowSummary || "",
          triggers: skill.triggers || [],
          body,
          files,
          token,
          target: projectTarget,
          globalTarget,
          installedProject,
          installedGlobal,
        },
      };
    } catch (error) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }
  if (action !== "add" || !tokenPattern.test(value)) throw new Error("Run /skills preview first, then use the confirmation command it returns.");
  const scope = options.scope === "global" ? "global" : "project";
  const dir = path.join(os.tmpdir(), previewPrefix + value);
  const stat = directoryEntry(dir);
  if (!stat?.isDirectory() || (typeof process.getuid === "function" && stat.uid !== process.getuid())) {
    throw new Error("Preview expired. Preview the skill again.");
  }
  const preview = readJson(path.join(dir, "preview.json"), null);
  if (!preview || preview.expires <= Date.now()) {
    throw new Error("Preview expired. Preview the skill again.");
  }
  if (scope === "project") {
    if (!root) throw new Error("Select a project first.");
    if (preview.root && preview.root !== root) {
      throw new Error("Preview expired or belongs to another project. Preview the skill again.");
    }
  }
  const staged = path.join(dir, ".agents", "skills", preview.name);
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(preview.name)) throw new Error("Invalid preview skill name.");
  if (!directoryEntry(staged)?.isDirectory() || canonicalPath(staged) !== path.join(canonicalPath(dir), ".agents", "skills", preview.name)) {
    throw new Error("The staged skill directory changed. Preview the skill again.");
  }
  listPreviewFiles(staged);
  const { message, destination, alreadyInstalled } = commitInstall(root, staged, preview, { scope });
  invalidateSkillCatalog(root);
  const { skills } = readSkillCatalog(root, { fresh: true });
  const installedSkillPath = canonicalPath(path.join(destination, "SKILL.md"));
  const installed = skills.find((skill) => canonicalPath(skill.path) === installedSkillPath);
  const cleanDraft = installed ? buildSkillDraft(installed, skills, options.commandTree || {}) : "";
  return {
    message,
    draft: installed ? `/skills use ${installed.id} ` : "",
    cleanDraft,
    scope,
    installedPath: destination,
    skillName: preview.name,
    alreadyInstalled,
  };
}

async function runMarketCommand(workspaceRoot, action, value = "", options = {}) {
  const { hits, preview, message, draft } = await marketAction(workspaceRoot, action, value, options);
  if (hits) return hits.length ? hits.map((hit) =>
    `${hit.rank ? `#${hit.rank}` : "-"} ${hit.source}${hit.installs ? ` · ${hit.installs.toLocaleString()} installs` : ""}\n  /skills preview ${hit.source}`
  ).join("\n") : "No matching repository skills. Browse https://skills.sh/.";
  if (preview) return [
    preview.source, preview.description, `Target: ${preview.target || preview.globalTarget}`,
    `Files (${preview.files.length}): ${preview.files.slice(0, 20).join(", ")}`,
    `Confirm installation within 15 minutes: /skills add ${preview.token}`,
  ].join("\n");
  return draft ? `${message}\nUse it from / or type ${draft}<task>.` : message;
}

module.exports = {
  isRemovableSkillPath,
  marketAction,
  removeInstalledSkill,
  runMarketCommand,
  stripFrontmatter,
};
