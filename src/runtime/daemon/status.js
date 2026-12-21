const { buildProjectId } = require("../projects/projectId");
const fs = require("fs");
const path = require("path");
const { getUfooPaths } = require("../../coordination/state/paths");
const { loadAgentsData } = require("../../coordination/state/agentsStore");
const { isMetaActive, subscriberToSafeName } = require("../../coordination/bus/utils");
const { evaluateAgentStates } = require("../../coordination/bus/listenerLease");
const { findOrphanQueues } = require("../../coordination/bus/orphanQueues");
const {
  listDeliveries,
  computeStalledDeliveries,
} = require("../../coordination/bus/deliveryTracker");
const { resolveDisplayNickname } = require("./nicknameScope");
const { readReportSummary, countControllerInboxEntries } = require("../../coordination/report/store");
const { reconcileGroupStatus } = require("./groupStatus");

function readBus(projectRoot) {
  const busPath = getUfooPaths(projectRoot).agentsFile;
  try {
    return loadAgentsData(busPath);
  } catch {
    return null;
  }
}

function readDecisions(projectRoot) {
  const DecisionsManager = require("../../coordination/context/decisions");
  const manager = new DecisionsManager(projectRoot);
  const dir = manager.decisionsDir;
  let open = 0;
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
    for (const f of files) {
      const content = fs.readFileSync(path.join(dir, f), "utf8");
      const match = content.match(/---[\s\S]*?status:\s*([^\n]+)[\s\S]*?---/);
      const status = match ? match[1].trim() : "open";
      if (status === "open") open += 1;
    }
  } catch {
    open = 0;
  }
  return { open };
}

function readUnread(projectRoot, nowMs = Date.now()) {
  const queuesDir = getUfooPaths(projectRoot).busQueuesDir;
  let total = 0;
  const perSubscriber = {};
  const oldestAgeBySubscriber = {};
  try {
    const dirs = fs.readdirSync(queuesDir);
    for (const d of dirs) {
      const file = path.join(queuesDir, d, "pending.jsonl");
      if (!fs.existsSync(file)) continue;
      const lines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/).filter(Boolean);
      if (lines.length > 0) {
        total += lines.length;
        perSubscriber[d] = lines.length;
        let oldestMs = Infinity;
        for (const line of lines) {
          try {
            const parsed = JSON.parse(line);
            const ts = Date.parse(String(parsed?.timestamp || ""));
            if (Number.isFinite(ts) && ts < oldestMs) oldestMs = ts;
          } catch {
            // ignore malformed jsonl lines
          }
        }
        oldestAgeBySubscriber[d] = Number.isFinite(oldestMs)
          ? Math.max(0, nowMs - oldestMs)
          : 0;
      }
    }
  } catch {
    return { total: 0, perSubscriber: {}, oldestAgeBySubscriber: {} };
  }
  return { total, perSubscriber, oldestAgeBySubscriber };
}

function isHiddenSubscriber(id, meta) {
  if (!id) return false;
  if (id === "ufoo-agent") return true;
  if (meta && meta.nickname === "ufoo-agent") return true;
  if (meta && meta.agent_type === "ufoo-agent") return true;
  return false;
}

function normalizeCronTasks(raw = []) {
  const items = Array.isArray(raw) ? raw : [];
  return items.map((task) => ({
    id: String(task && task.id ? task.id : ""),
    mode: String(task && task.mode ? task.mode : ((task && task.onceAtMs) ? "once" : "interval")),
    intervalMs: Number(task && task.intervalMs ? task.intervalMs : 0) || 0,
    interval: String(task && task.interval ? task.interval : ""),
    onceAtMs: Number(task && task.onceAtMs ? task.onceAtMs : 0) || 0,
    onceAt: String(task && task.onceAt ? task.onceAt : ""),
    targets: Array.isArray(task && task.targets) ? task.targets.slice() : [],
    prompt: String(task && task.prompt ? task.prompt : ""),
    title: String(task && task.title ? task.title : ""),
    label: String(task && task.label ? task.label : ""),
    summary: String(task && task.summary ? task.summary : ""),
    createdAt: Number(task && task.createdAt ? task.createdAt : 0) || 0,
    lastRunAt: Number(task && task.lastRunAt ? task.lastRunAt : 0) || 0,
    tickCount: Number(task && task.tickCount ? task.tickCount : 0) || 0,
  }));
}

function readGroups(projectRoot, agents = {}) {
  const groupsDir = getUfooPaths(projectRoot).groupsDir;
  if (!groupsDir || !fs.existsSync(groupsDir)) {
    return { count: 0, active: 0, failed: 0, stopped: 0, items: [] };
  }

  const items = [];
  try {
    const files = fs.readdirSync(groupsDir)
      .filter((name) => name.endsWith(".json"))
      .sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }));
    for (const file of files) {
      const filePath = path.join(groupsDir, file);
      try {
        const raw = reconcileGroupStatus(JSON.parse(fs.readFileSync(filePath, "utf8")), agents);
        const members = Array.isArray(raw.members) ? raw.members : [];
        const membersActive = members.filter((item) => item && (item.status === "active" || item.status === "reused")).length;
        items.push({
          group_id: String(raw.group_id || path.basename(file, ".json")),
          status: String(raw.status || "unknown"),
          template_alias: String(raw.template_alias || ""),
          updated_at: String(raw.updated_at || ""),
          members_total: members.length,
          members_active: membersActive,
        });
      } catch {
        // ignore malformed group state
      }
    }
  } catch {
    return { count: 0, active: 0, failed: 0, stopped: 0, items: [] };
  }

  items.sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
  const active = items.filter((item) => item.status === "active" || item.status === "partial").length;
  const failed = items.filter((item) => item.status === "failed").length;
  const stopped = items.filter((item) => item.status === "stopped").length;
  return {
    count: items.length,
    active,
    failed,
    stopped,
    items,
  };
}

function buildAgentProjection(projectRoot, busDir, unread, id, meta, nowMs) {
  const nickname = resolveDisplayNickname(meta);
  const display = nickname ? nickname : id;
  const launch_mode = meta?.launch_mode || "unknown";
  const tmux_pane = meta?.tmux_pane || "";
  const tty = meta?.tty || "";
  const activity_state = meta?.activity_state || "";
  const activity_since = meta?.activity_since || "";
  const activity_detail = meta?.activity_detail || "";
  const states = evaluateAgentStates(meta, { busDir, subscriber: id, nowMs });
  const safeName = subscriberToSafeName(id);
  const unread_count = Number(unread.perSubscriber?.[safeName] || 0) || 0;
  const oldest_unread_age_ms = Number(unread.oldestAgeBySubscriber?.[safeName] || 0) || 0;

  return {
    id,
    agent_type: meta?.agent_type || "",
    nickname,
    project_id: buildProjectId(projectRoot),
    subscriber_id: id,
    display_nickname: nickname,
    display,
    launch_mode,
    tmux_pane,
    tty,
    status: meta?.status || "",
    registration_state: states.registration_state,
    wake_state: states.wake_state,
    has_active_listener: states.has_active_listener,
    listener: states.listener,
    registration_generation: Number(meta?.registration_generation) || 0,
    activity_state,
    activity_since,
    activity_detail,
    last_seen: meta?.last_seen || "",
    last_active_at: meta?.last_active_at || "",
    unread_count,
    oldest_unread_age_ms,
    ...(meta?.mcp_superseded_by ? { superseded_by: meta.mcp_superseded_by } : {}),
    ...(meta?.mcp_client_instance_id ? { client_instance_id: meta.mcp_client_instance_id } : {}),
    model_provider: meta?.model_provider || "",
    model: meta?.model || "",
    thinking_level: meta?.thinking_level || "",
    permission_mode: meta?.permission_mode || "",
    worktree_root: meta?.worktree_root || "",
    worktree_branch: meta?.worktree_branch || "",
    group_id: meta?.group_id || "",
    group_member_id: meta?.group_member_id || "",
    group_template_alias: meta?.group_template_alias || "",
    provider_session_id: meta?.provider_session_id || "",
    native_delivery: meta?.native_delivery || "",
    native_delivery_ready: meta?.native_delivery_ready === true,
    native_delivery_resume_failed: meta?.native_delivery_resume_failed === true,
    native_delivery_checked_at: meta?.native_delivery_checked_at || "",
    native_delivery_version: meta?.native_delivery_version || "",
    native_delivery_diagnostic: meta?.native_delivery_diagnostic || "",
    host_inject_sock: meta?.host_inject_sock || "",
    host_daemon_sock: meta?.host_daemon_sock || "",
    host_name: meta?.host_name || "",
    host_session_id: meta?.host_session_id || "",
    host_capabilities: meta?.host_capabilities || null,
  };
}

function buildStatus(projectRoot, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const paths = getUfooPaths(projectRoot);
  const bus = readBus(projectRoot);
  const decisions = readDecisions(projectRoot);
  const unread = readUnread(projectRoot, nowMs);
  const reports = readReportSummary(projectRoot);
  const controllerPendingTotal = countControllerInboxEntries(projectRoot, "ufoo-agent");
  const agentsMap = bus?.agents || {};
  const groups = readGroups(projectRoot, agentsMap);
  const subscribers = bus ? Object.keys(agentsMap) : [];
  const cronTasks = normalizeCronTasks(options.cronTasks || []);

  const visibleEntries = Object.entries(agentsMap)
    .filter(([id, meta]) => !isHiddenSubscriber(id, meta))
    .map(([id, meta]) => ({ id, meta }));

  const activeEntries = visibleEntries.filter(({ meta }) => isMetaActive(meta, { nowMs }));
  const inactiveEntries = visibleEntries.filter(({ meta }) => !isMetaActive(meta, { nowMs }));

  const active = activeEntries.map(({ id }) => id);
  const activeMeta = activeEntries.map(({ id, meta }) => (
    buildAgentProjection(projectRoot, paths.busDir, unread, id, meta, nowMs)
  ));
  const inactiveAgents = inactiveEntries
    .filter(({ meta }) => !meta?.mcp_superseded_by)
    .map(({ id, meta }) => buildAgentProjection(projectRoot, paths.busDir, unread, id, meta, nowMs));
  const supersededAgents = inactiveEntries
    .filter(({ meta }) => Boolean(meta?.mcp_superseded_by))
    .map(({ id, meta }) => buildAgentProjection(projectRoot, paths.busDir, unread, id, meta, nowMs));
  const orphanedQueues = findOrphanQueues(projectRoot, { agents: agentsMap, nowMs });
  const recentDeliveries = listDeliveries(projectRoot, { limit: 50 });
  const stalledDeliveries = computeStalledDeliveries(projectRoot, {
    agents: agentsMap,
    busDir: paths.busDir,
    nowMs,
  });

  return {
    projectRoot,
    subscribers,
    active,
    active_meta: activeMeta,
    inactive_agents: inactiveAgents,
    superseded_agents: supersededAgents,
    orphaned_queues: orphanedQueues,
    deliveries: recentDeliveries,
    stalled_deliveries: stalledDeliveries,
    unread,
    decisions,
    reports,
    controller: {
      pending_total: controllerPendingTotal,
    },
    cron: {
      count: cronTasks.length,
      tasks: cronTasks,
    },
    groups,
  };
}

module.exports = { buildStatus };
