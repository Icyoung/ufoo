"use strict";

const { getTimestamp } = require("../bus/utils");
const { appendAgentRegistryDiagnostic, summarizeAgents } = require("./agentRegistryDiagnostics");
const { getDb, withTransaction } = require("../../storage/db");
const { resolveScopeFromFilePath } = require("../../storage/paths");
const {
  ensureControllerProject,
  ensureProject,
  ensureSyntheticProject,
} = require("../../storage/repositories/projectRepo");
const { makeSessionUid, upsertSession } = require("../../storage/repositories/sessionRepo");
const { upsertProcess, markProcessOffline } = require("../../storage/repositories/processRepo");
const { bumpTreeRevision } = require("../../storage/repositories/uiStateRepo");

const AGENTS_SCHEMA_VERSION = 1;
const snapshots = new WeakMap();
const clone = (value) => JSON.parse(JSON.stringify(value));

const EXTRA_EXCLUDE_KEYS = new Set([
  "id",
  "uid",
  "agent_type",
  "type",
  "nickname",
  "display_nickname",
  "title",
  "title_custom",
  "lifecycle",
  "pinned",
  "pinned_at",
  "sort_order",
  "provider_session_id",
  "model_provider",
  "model",
  "thinking_level",
  "permission_mode",
  "group_id",
  "group_member_id",
  "group_template_alias",
  "worktree_root",
  "worktree_branch",
  "previous_subscriber_id",
  "previous_subscriber_ids",
  "joined_at",
  "created_at",
  "updated_at",
  "last_active_at",
  "archived_at",
  "status",
  "runtime_status",
  "pid",
  "launch_mode",
  "activity_state",
  "activity_detail",
  "activity_since",
  "mcp_agent_handle_hash",
  "host_name",
  "host_inject_sock",
  "wake_adapter",
  "last_seen",
]);

function remember(data) {
  snapshots.set(data, clone(data));
  return data;
}

function parseJsonSafe(raw, fallback) {
  try {
    const parsed = JSON.parse(String(raw || ""));
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function toSafeString(value) {
  return typeof value === "string" ? value : "";
}

function parseTimestampMs(value) {
  const ms = Date.parse(String(value || ""));
  return Number.isFinite(ms) ? ms : Number.NaN;
}

function normalizeAgentEntry(id, meta = {}) {
  let normalizedId = String(id || "");
  const doublePrefix = normalizedId.match(/^([^:]+):\1:(.+)$/);
  if (doublePrefix) {
    normalizedId = `${doublePrefix[1]}:${doublePrefix[2]}`;
  }
  const underscorePrefix = normalizedId.match(/^([^:]+):\1_(.+)$/);
  if (underscorePrefix) {
    normalizedId = `${underscorePrefix[1]}:${underscorePrefix[2]}`;
  }

  const normalizedMeta = meta && typeof meta === "object" ? { ...meta } : {};
  if (normalizedMeta.nickname && typeof normalizedMeta.nickname === "object") {
    const leakedOptions = normalizedMeta.nickname;
    normalizedMeta.nickname = "";
    if (!normalizedMeta.launch_mode) {
      normalizedMeta.launch_mode = toSafeString(leakedOptions.launchMode);
    }
    if (!normalizedMeta.tmux_pane) {
      normalizedMeta.tmux_pane = toSafeString(leakedOptions.tmuxPane);
    }
    if (!normalizedMeta.tty) {
      normalizedMeta.tty = toSafeString(leakedOptions.tty);
    }
    if (
      (!Number.isFinite(Number(normalizedMeta.pid)) || Number(normalizedMeta.pid) <= 0)
      && Number.isFinite(leakedOptions.parentPid)
      && leakedOptions.parentPid > 0
    ) {
      normalizedMeta.pid = leakedOptions.parentPid;
    }
  }

  return { id: normalizedId, meta: normalizedMeta };
}

function normalizeAgentsMap(agents = {}) {
  const out = {};
  for (const [rawId, rawMeta] of Object.entries(agents || {})) {
    const { id, meta } = normalizeAgentEntry(rawId, rawMeta);
    if (!id) continue;
    if (!out[id]) {
      out[id] = meta;
      continue;
    }
    const current = out[id] || {};
    const incoming = meta || {};
    const currentActive = current.status === "active";
    const incomingActive = incoming.status === "active";
    if (incomingActive && !currentActive) {
      out[id] = incoming;
      continue;
    }
    const currentSeen = String(current.last_seen || current.joined_at || "");
    const incomingSeen = String(incoming.last_seen || incoming.joined_at || "");
    if (incomingSeen > currentSeen) {
      out[id] = incoming;
    }
  }
  return out;
}

function normalizeAgentsData(data) {
  const base = data && typeof data === "object" ? { ...data } : {};
  const { subscribers: _legacy, ...rest } = base;
  const agents = normalizeAgentsMap(
    base.agents && typeof base.agents === "object" ? base.agents : {}
  );
  const createdAt = typeof base.created_at === "string" && base.created_at
    ? base.created_at
    : getTimestamp();

  return {
    ...rest,
    schema_version: AGENTS_SCHEMA_VERSION,
    created_at: createdAt,
    agents,
  };
}

function resolveProjectForPath(filePath, db) {
  const scope = resolveScopeFromFilePath(filePath);
  if (scope.isController) {
    return ensureControllerProject({ db });
  }
  if (scope.synthetic) {
    return ensureSyntheticProject(scope, { db });
  }
  return ensureProject(scope.projectRoot, {
    db,
    projectId: scope.projectId,
    workspaceKey: scope.workspaceKey,
    bumpRevision: false,
    writeManifest: false,
  });
}

function rowToAgentMeta(row) {
  const extra = parseJsonSafe(row.proc_extra_json, {});
  const sessionMeta = parseJsonSafe(row.meta_json, {});
  const prevIds = parseJsonSafe(row.previous_ids_json, []);
  const runtimeStatus = String(row.proc_runtime_status || "offline");
  const isActive = runtimeStatus !== "offline";

  const meta = {
    ...sessionMeta,
    ...extra,
    agent_type: row.engine || extra.agent_type || "",
    status: isActive ? "active" : "inactive",
    runtime_status: runtimeStatus,
    lifecycle: row.lifecycle || "active",
    nickname: row.title || "",
    ...(row.title_custom ? { display_nickname: row.title, title_custom: true } : (extra.display_nickname ? { display_nickname: extra.display_nickname } : {})),
    ...(row.proc_pid ? { pid: row.proc_pid } : {}),
    ...(row.proc_launch_mode ? { launch_mode: row.proc_launch_mode } : {}),
    ...(row.proc_activity_state ? { activity_state: row.proc_activity_state } : {}),
    ...(row.proc_activity_detail ? { activity_detail: row.proc_activity_detail } : {}),
    ...(row.proc_activity_since ? { activity_since: row.proc_activity_since } : {}),
    ...(row.proc_agent_handle_hash ? { mcp_agent_handle_hash: row.proc_agent_handle_hash } : {}),
    ...(row.proc_host_name ? { host_name: row.proc_host_name } : {}),
    ...(row.proc_host_inject_sock ? { host_inject_sock: row.proc_host_inject_sock } : {}),
    ...(row.proc_wake_adapter ? { wake_adapter: row.proc_wake_adapter } : {}),
    ...(row.provider_session_id ? { provider_session_id: row.provider_session_id } : {}),
    ...(row.model_provider ? { model_provider: row.model_provider } : {}),
    ...(row.model ? { model: row.model } : {}),
    ...(row.thinking_level ? { thinking_level: row.thinking_level } : {}),
    ...(row.permission_mode ? { permission_mode: row.permission_mode } : {}),
    ...(row.group_id ? { group_id: row.group_id } : {}),
    ...(row.group_member_id ? { group_member_id: row.group_member_id } : {}),
    ...(row.group_template_alias ? { group_template_alias: row.group_template_alias } : {}),
    ...(row.worktree_root ? { worktree_root: row.worktree_root } : {}),
    ...(row.worktree_branch ? { worktree_branch: row.worktree_branch } : {}),
    ...(prevIds.length > 0 ? { previous_subscriber_id: prevIds[prevIds.length - 1], previous_subscriber_ids: prevIds } : {}),
    joined_at: row.created_at || "",
    last_seen: row.proc_last_seen_at || row.last_active_at || row.updated_at || "",
    ...(row.last_active_at ? { last_active_at: row.last_active_at } : {}),
    pinned: Boolean(row.pinned),
    ...(row.pinned_at ? { pinned_at: row.pinned_at } : {}),
  };

  if (!meta.display_nickname && meta.nickname) {
    meta.display_nickname = meta.nickname;
  }
  return meta;
}

function readProjectAgentsFromDb(projectId, db) {
  const rows = db.prepare(`
    SELECT
      s.*,
      p.subscriber_id AS proc_subscriber_id,
      p.pid AS proc_pid,
      p.launch_mode AS proc_launch_mode,
      p.runtime_status AS proc_runtime_status,
      p.activity_state AS proc_activity_state,
      p.activity_detail AS proc_activity_detail,
      p.activity_since AS proc_activity_since,
      p.agent_handle_hash AS proc_agent_handle_hash,
      p.host_name AS proc_host_name,
      p.host_inject_sock AS proc_host_inject_sock,
      p.wake_adapter AS proc_wake_adapter,
      p.last_seen_at AS proc_last_seen_at,
      p.extra_json AS proc_extra_json
    FROM sessions s
    LEFT JOIN agent_processes p ON p.session_uid = s.uid
    WHERE s.project_id = ? AND s.lifecycle != 'deleted'
    ORDER BY s.created_at ASC, s.id ASC
  `).all(String(projectId));

  const agents = {};
  let createdAt = "";
  for (const row of rows) {
    if (!createdAt && row.created_at) createdAt = row.created_at;
    agents[row.id] = rowToAgentMeta(row);
  }
  return normalizeAgentsData({
    schema_version: AGENTS_SCHEMA_VERSION,
    created_at: createdAt || getTimestamp(),
    agents,
  });
}

function applyChanges(current, baseline, next) {
  const result = { ...current };
  for (const key of new Set([...Object.keys(baseline), ...Object.keys(next)])) {
    if (JSON.stringify(baseline[key]) === JSON.stringify(next[key])) continue;
    if (!Object.prototype.hasOwnProperty.call(next, key)) {
      delete result[key];
    } else if (
      baseline[key] && next[key]
      && typeof baseline[key] === "object"
      && typeof next[key] === "object"
      && !Array.isArray(next[key])
    ) {
      if (result[key]) result[key] = applyChanges(result[key], baseline[key], next[key]);
    } else {
      result[key] = next[key];
    }
  }
  return result;
}

function mergeExternalActivityFields(targetMeta, diskMeta) {
  if (!targetMeta || !diskMeta) return;
  const diskState = toSafeString(diskMeta.activity_state);
  if (!diskState) return;
  const memoryState = toSafeString(targetMeta.activity_state);
  const diskSince = toSafeString(diskMeta.activity_since);
  const memorySince = toSafeString(targetMeta.activity_since);
  const diskSinceMs = parseTimestampMs(diskSince);
  const memorySinceMs = parseTimestampMs(memorySince);

  if (!memoryState) {
    targetMeta.activity_state = diskState;
    if (diskSince) targetMeta.activity_since = diskSince;
    return;
  }

  const preferDisk = Number.isFinite(diskSinceMs)
    && (!Number.isFinite(memorySinceMs) || diskSinceMs > memorySinceMs);
  if (preferDisk) {
    targetMeta.activity_state = diskState;
    targetMeta.activity_since = diskSince;
    if (diskMeta.activity_detail) targetMeta.activity_detail = diskMeta.activity_detail;
    else delete targetMeta.activity_detail;
  }
}

function extractExtraFields(meta = {}) {
  const extra = {};
  for (const [k, v] of Object.entries(meta)) {
    if (EXTRA_EXCLUDE_KEYS.has(k) || v === undefined) continue;
    extra[k] = v;
  }
  return extra;
}

function isControllerAgentId(id, meta = {}) {
  return id === "ufoo-agent" || String(id).endsWith(":ufoo-agent") || meta.agent_type === "ufoo-agent";
}

function loadAgentsData(filePath) {
  const db = getDb();
  const project = resolveProjectForPath(filePath, db);
  const loaded = readProjectAgentsFromDb(project.id, db);
  return remember(loaded);
}

function writeAgentsToDb(db, projectId, currentDb, merged, options = {}) {
  const source = typeof options.source === "string" && options.source
    ? options.source
    : "ufoo.agentsStore.saveAgentsData";
  const allowHardDelete = source === "desktop.session.delete"
    || options.allowDelete === true
    || source === "bus.subscriber.cleanupDuplicateTty";
  const forceTitle = source === "desktop.session.rename" || options.forceTitle === true;

  const existingIds = new Set(Object.keys(currentDb.agents || {}));
  const nextIds = new Set(Object.keys(merged.agents || {}));
  let visibleChanged = false;

  // Handle removed keys
  for (const oldId of existingIds) {
    if (nextIds.has(oldId)) continue;
    if (allowHardDelete) {
      db.prepare("DELETE FROM sessions WHERE uid = ?").run(makeSessionUid(projectId, oldId));
      visibleChanged = true;
    } else {
      // Never silently drop a persistent session from the sidebar on cleanup;
      // only mark its runtime process offline.
      markProcessOffline(projectId, oldId, { db, bumpRevision: false });
      visibleChanged = true;
    }
  }

  // Upsert present keys
  for (const [id, meta] of Object.entries(merged.agents || {})) {
    if (!id || !meta || typeof meta !== "object") continue;
    const prevMeta = currentDb.agents?.[id] || null;
    if (prevMeta && JSON.stringify(prevMeta) === JSON.stringify(meta)) continue;

    const isCtrl = isControllerAgentId(id, meta);
    const launchMode = typeof meta.launch_mode === "string" ? meta.launch_mode : "";
    const isExternal = !isCtrl && launchMode !== "internal";
    const statusStr = String(meta.status || "active").toLowerCase();
    const runtimeStatus = statusStr === "inactive"
      ? "offline"
      : (["running", "idle", "sleeping", "error"].includes(meta.runtime_status)
        ? meta.runtime_status
        : "running");
    const prevIds = Array.from(new Set([
      ...(Array.isArray(meta.previous_subscriber_ids) ? meta.previous_subscriber_ids : []),
      ...(meta.previous_subscriber_id ? [meta.previous_subscriber_id] : []),
    ].map((v) => String(v || "").trim()).filter(Boolean)));

    const prevSessionRow = db.prepare("SELECT * FROM sessions WHERE uid = ?").get(makeSessionUid(projectId, id));
    const prevActivityState = String(prevMeta?.activity_state || "").toLowerCase();
    const nextActivityState = String(meta.activity_state || "").toLowerCase();
    const isActiveWorkState = [
      "working",
      "waiting_input",
      "blocked",
      "thinking",
      "running",
      "tool_use",
      "tool_call",
      "responding",
    ].includes(nextActivityState);
    const activityAdvanced = isActiveWorkState && (
      nextActivityState !== prevActivityState
      || (meta.activity_since && meta.activity_since !== prevMeta?.activity_since)
    );
    const explicitLastActive = meta.last_active_at && meta.last_active_at !== prevMeta?.last_active_at
      ? String(meta.last_active_at)
      : "";
    const sessionLastActiveAt = !prevSessionRow
      ? String(meta.last_active_at || meta.joined_at || meta.created_at || getTimestamp())
      : (explicitLastActive
        || (activityAdvanced ? String(meta.activity_since || getTimestamp()) : ""));
    upsertSession(projectId, id, {
      role: isCtrl ? "main" : "worker",
      engine: String(meta.agent_type || meta.type || (id.includes(":") ? id.split(":")[0] : "worker")),
      title: String(meta.display_nickname || meta.nickname || id),
      title_custom: forceTitle ? 1 : (prevSessionRow?.title_custom || 0),
      lifecycle: meta.lifecycle || prevSessionRow?.lifecycle || "active",
      pinned: meta.pinned !== undefined ? (meta.pinned ? 1 : 0) : (prevSessionRow?.pinned || 0),
      pinned_at: meta.pinned_at !== undefined ? meta.pinned_at : (prevSessionRow?.pinned_at || ""),
      is_external: isExternal ? 1 : 0,
      provider_session_id: String(meta.provider_session_id || ""),
      model_provider: String(meta.model_provider || ""),
      model: String(meta.model || ""),
      thinking_level: String(meta.thinking_level || ""),
      permission_mode: String(meta.permission_mode || ""),
      group_id: String(meta.group_id || ""),
      group_member_id: String(meta.group_member_id || ""),
      group_template_alias: String(meta.group_template_alias || ""),
      worktree_root: String(meta.worktree_root || ""),
      worktree_branch: String(meta.worktree_branch || ""),
      previous_ids: prevIds,
      created_at: String(meta.joined_at || meta.created_at || getTimestamp()),
      last_active_at: sessionLastActiveAt,
    }, {
      db,
      forceTitle,
      forceLifecycle: options.forceLifecycle === true,
      forcePin: options.forcePin === true,
      bumpRevision: false,
    });

    upsertProcess(projectId, id, {
      subscriber_id: id,
      pid: Number.parseInt(meta.pid, 10) || null,
      launch_mode: launchMode,
      runtime_status: runtimeStatus,
      activity_state: runtimeStatus === "offline" ? "" : String(meta.activity_state || ""),
      activity_detail: runtimeStatus === "offline" ? "" : String(meta.activity_detail || ""),
      activity_since: String(meta.activity_since || ""),
      agent_handle_hash: String(meta.mcp_agent_handle_hash || ""),
      host_name: String(meta.host_name || ""),
      host_inject_sock: String(meta.host_inject_sock || ""),
      wake_adapter: String(meta.wake_adapter || ""),
      last_seen_at: String(meta.last_seen || getTimestamp()),
      extra: extractExtraFields(meta),
    }, { db, bumpRevision: false, replaceExtra: true });

    visibleChanged = true;
  }

  if (visibleChanged && options.bumpRevision !== false) {
    bumpTreeRevision({ db });
  }
}

function saveAgentsDataUnlocked(db, filePath, data, options = {}) {
  const source = typeof options.source === "string" && options.source
    ? options.source
    : "ufoo.agentsStore.saveAgentsData";
  const project = resolveProjectForPath(filePath, db);
  const disk = readProjectAgentsFromDb(project.id, db);
  let normalized = normalizeAgentsData(data);
  const baseline = snapshots.get(data);

  if (baseline) {
    normalized = normalizeAgentsData(applyChanges(disk, baseline, normalized));
  } else {
    normalized = normalizeAgentsData({
      ...disk,
      ...normalized,
      agents: { ...disk.agents, ...normalized.agents },
    });
  }

  const droppedIds = Object.keys(disk.agents)
    .filter((id) => !Object.prototype.hasOwnProperty.call(normalized.agents, id))
    .sort();
  if (droppedIds.length > 0) {
    appendAgentRegistryDiagnostic(filePath, "save_agents_dropping_disk_entries", {
      source,
      dropped_ids: droppedIds,
      disk: summarizeAgents(disk),
      next: summarizeAgents(normalized),
    });
  }

  for (const [id, diskMeta] of Object.entries(disk.agents)) {
    if (!diskMeta || typeof diskMeta !== "object") continue;
    const targetMeta = normalized.agents[id];
    if (!targetMeta || typeof targetMeta !== "object") continue;
    mergeExternalActivityFields(targetMeta, diskMeta);
  }

  writeAgentsToDb(db, project.id, disk, normalized, options);
  const refreshed = readProjectAgentsFromDb(project.id, db);
  Object.assign(data, refreshed);
  remember(data);
  return refreshed;
}

function saveAgentsData(filePath, data, options = {}) {
  return withTransaction((db) => saveAgentsDataUnlocked(db, filePath, data, options));
}

function updateAgentsData(filePath, mutate, options = {}) {
  return withTransaction((db) => {
    const project = resolveProjectForPath(filePath, db);
    const data = remember(readProjectAgentsFromDb(project.id, db));
    const result = mutate(data);
    if (result && typeof result.then === "function") {
      throw new Error("Agent mutations must be synchronous");
    }
    if (result !== false) {
      saveAgentsDataUnlocked(db, filePath, data, options);
    }
    return result;
  });
}

module.exports = {
  AGENTS_SCHEMA_VERSION,
  loadAgentsData,
  saveAgentsData,
  normalizeAgentsData,
  updateAgentsData,
};
