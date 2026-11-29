"use strict";

const fs = require("fs");
const path = require("path");
const { buildProjectId } = require("../src/runtime/projects/projectId");
const { withFileLock } = require("../src/coordination/state/fileLock");
const { resolveRuntimeDir } = require("../src/runtime/projects/registry");

function files(dir, extension) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(extension))
    .map(entry => path.join(dir, entry.name));
}

function migrateProject(root, backupDir) {
  const state = path.join(root, ".ufoo");
  const projectId = buildProjectId(root);
  const registry = path.join(state, "agent/all-agents.json");
  const groups = files(path.join(state, "groups"), ".json");
  const byId = new Map();
  const aliases = new Map();
  const originalSources = [];
  const changes = [];
  function remember(alias, nick) {
    if (!alias || !nick || alias === nick) return;
    if (aliases.has(alias) && aliases.get(alias) !== nick) throw Error("Ambiguous old nickname " + alias);
    aliases.set(alias, nick);
  }
  function change(file, transform, relative = path.relative(state, file)) {
    if (!fs.existsSync(file)) return;
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) throw Error("Expected regular file " + file);
    const original = fs.readFileSync(file, "utf8");
    const lines = file.endsWith(".jsonl");
    let changed = false;
    function convert(raw) {
      if (!raw.trim()) return raw;
      const obj = JSON.parse(raw);
      const before = JSON.stringify(obj);
      transform(obj);
      if (JSON.stringify(obj) === before) return raw;
      changed = true;
      return lines ? JSON.stringify(obj) : JSON.stringify(obj, null, 2) + "\n";
    }
    const updated = lines ? original.split("\n").map(convert).join("\n") : convert(original);
    if (!changed) return;
    changes.push(relative);
    if (!backupDir) return;
    const write = () => withFileLock(file, () => {
      if (fs.readFileSync(file, "utf8") !== original) throw Error("Changed during migration: " + file);
      const backup = path.join(backupDir, projectId, relative);
      fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
      fs.writeFileSync(backup, original, { flag: "wx", mode: 0o600 });
      const tmp = file + ".identity-" + process.pid;
      fs.writeFileSync(tmp, updated, { flag: "wx", mode: stat.mode & 0o777 });
      fs.renameSync(tmp, file);
    });
    // Retain alias sources until every history file is migrated.
    if (file === registry || groups.includes(file)) originalSources.push(write);
    else write();
  }
  // Read every group before resolving registry names. A template nickname can
  // itself legitimately start with the project name.
  for (const file of groups) {
    const group = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const m of group.members || []) {
      remember(m.scoped_nickname || m.runtime_nickname, m.nickname);
      for (const id of [m.subscriber_id, m.previous_subscriber_id, m.bootstrapped_subscriber_id]) {
        if (id && m.nickname) byId.set(id, m.nickname);
      }
    }
  }
  change(registry, data => {
    const active = new Map();
    for (const [id, m] of Object.entries(data.agents || {})) {
      const nick = aliases.get(m.nickname) || m.nickname || byId.get(id);
      if (m.scoped_nickname && m.scoped_nickname.endsWith("-" + nick)) remember(m.scoped_nickname, nick);
      if (m.status === "active" && active.has(nick) && active.get(nick) !== m.nickname) {
        throw Error("Nickname collision in " + root + ": " + nick);
      }
      if (m.status === "active") active.set(nick, m.nickname);
      if (nick) m.nickname = nick;
      if (m.display_nickname && aliases.has(m.display_nickname)) m.display_nickname = aliases.get(m.display_nickname);
      m.project_id = projectId;
      m.subscriber_id = id;
      delete m.scoped_nickname;
    }
  });
  const labelFields = ["nickname", "old_nickname", "new_nickname", "display_nickname", "speaker", "sender_name"];
  function labels(row) {
    if (!row) return;
    for (const key of labelFields) {
      if (aliases.has(row[key])) row[key] = aliases.get(row[key]);
    }
  }
  function groupIdentity(group) {
    if (!Array.isArray(group.members)) return;
    delete group.project_nickname_prefix;
    group.project_id = projectId;
    for (const member of group.members) {
      member.project_id = projectId;
      if (member.launch) labels(member.launch);
      delete member.scoped_nickname;
      delete member.runtime_nickname;
    }
  }
  for (const file of groups) change(file, groupIdentity);
  function eventIdentity(event) {
    event.project_id = projectId;
    if (aliases.has(event.target)) event.target = aliases.get(event.target);
    if (aliases.has(event.publisher)) event.publisher = aliases.get(event.publisher);
    labels(event.data);
    // Only assign exact historical subscriber IDs. Names and fan-outs may
    // have had different owners at the time of the event.
    if (!event.subscriber_ids && (event.target === "ufoo-agent" || byId.has(event.target) || /^[\w-]+:[\w-]+$/.test(event.target))) {
      event.subscriber_ids = [event.target];
    }
  }
  for (const file of files(path.join(state, "bus/events"), ".jsonl")) change(file, eventIdentity);
  const queues = path.join(state, "bus/queues");
  if (fs.existsSync(queues)) {
    const { safeNameToSubscriber } = require("../src/coordination/bus/utils");
    for (const entry of fs.readdirSync(queues, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      change(path.join(queues, entry.name, "pending.jsonl"), event => {
        eventIdentity(event);
        event.subscriber_id = safeNameToSubscriber(entry.name);
      });
    }
  }
  change(path.join(state, "history/input-timeline.jsonl"), row => {
    row.project_id = projectId;
    for (const field of ["from", "to", "fromId", "toId"]) {
      if (aliases.has(row[field])) row[field] = aliases.get(row[field]);
    }
  });
  function chat(row) {
    labels(row.meta);
    row.meta = { ...row.meta, project_id: projectId };
    if (row.type === "system" || row.type === "bus") {
      const match = typeof row.text === "string" && /^([^\n]+?)( · |: )/.exec(row.text);
      if (match && aliases.has(match[1])) row.text = aliases.get(match[1]) + row.text.slice(match[1].length);
    }
  }
  change(path.join(state, "chat/history.jsonl"), chat);
  const globalHistory = path.join(require("os").homedir(), ".ufoo/chat/global-history", projectId + ".jsonl");
  change(globalHistory, chat, "global-history/" + projectId + ".jsonl");
  // Durable command results contain structured copies of the group roster.
  // Never rewrite serialized prompts, tool output strings or user messages.
  function snapshots(obj) {
    if (!obj || typeof obj !== "object") return;
    if (obj.group_id && Array.isArray(obj.members)) groupIdentity(obj);
    for (const child of Object.values(obj)) snapshots(child);
  }
  if (aliases.size) {
    for (const ns of ["main-control", "main", "main-task"]) {
      const dir = path.join(state, "agent", ns, "runtimes");
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        for (const name of ["snapshot.json", "events.jsonl"]) {
          change(path.join(dir, entry.name, name), snapshots);
        }
      }
    }
  }
  for (const write of originalSources) write();
  return changes;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const index = args.indexOf("--backup");
  const backup = index < 0 ? null : args.splice(index, 2)[1];
  if (index >= 0 && !backup) throw Error("--backup requires a new backup directory");
  const roots = args.includes("--registered")
    ? files(resolveRuntimeDir(), ".json").map(file => JSON.parse(fs.readFileSync(file, "utf8")).project_root)
    : args;
  for (const root of new Set(roots)) {
    if (!root || !fs.existsSync(path.join(root, ".ufoo"))) continue;
    const canonical = fs.realpathSync(root);
    if (args.includes("--registered") && (canonical.startsWith("/private/tmp/") ||
      canonical.startsWith(fs.realpathSync(require("os").tmpdir()) + path.sep))) continue;
    const changes = migrateProject(root, backup);
    if (changes.length) console.log(root, changes.length);
  }
}
module.exports = { migrateProject };
