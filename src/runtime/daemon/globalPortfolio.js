"use strict";

const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const { getUfooPaths } = require("../../coordination/state/paths");
const { loadAgentsData } = require("../../coordination/state/agentsStore");
const { isMetaActive } = require("../../coordination/bus/utils");
const { summarizeProjectMissions } = require("../../coordination/missions");
const { createMissionEngine } = require("./missionEngine");
const { canonicalProjectRoot, buildProjectId } = require("../projects/projectId");
const { isGlobalControllerProjectRoot, listProjectRuntimes } = require("../projects");

function asTrimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

function readCronDiskSummary(projectRoot) {
  const cronFile = getUfooPaths(projectRoot).cronFile;
  if (!fs.existsSync(cronFile)) {
    return { global_paused: false, total: 0, active: 0, paused: 0, tasks: [] };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(cronFile, "utf8"));
    const globalPaused = Boolean(raw?.globalPaused);
    const list = Array.isArray(raw?.tasks) ? raw.tasks : [];
    const tasks = list.map((t) => ({
      id: String(t.id || ""),
      kind: t.kind === "heartbeat" ? "heartbeat" : "schedule",
      title: String(t.title || t.prompt || "").slice(0, 48),
      missionId: String(t.missionId || ""),
      paused: Boolean(t.paused),
      tickCount: Number(t.tickCount) || 0,
      maxRuns: Number(t.maxRuns) || 0,
      targets: Array.isArray(t.targets) ? t.targets : [],
    }));
    const active = globalPaused ? 0 : tasks.filter((t) => !t.paused).length;
    return {
      global_paused: globalPaused,
      total: tasks.length,
      active,
      paused: tasks.length - active,
      tasks,
    };
  } catch {
    return { global_paused: false, total: 0, active: 0, paused: 0, tasks: [] };
  }
}

function writeCronDiskGlobalPaused(projectRoot, nextPaused) {
  const cronFile = getUfooPaths(projectRoot).cronFile;
  if (!fs.existsSync(cronFile)) {
    return { ok: true, globalPaused: Boolean(nextPaused), count: 0 };
  }
  const raw = JSON.parse(fs.readFileSync(cronFile, "utf8"));
  raw.globalPaused = Boolean(nextPaused);
  const tmpFile = `${cronFile}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(raw, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpFile, cronFile);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
  const tasks = Array.isArray(raw.tasks) ? raw.tasks : [];
  return { ok: true, globalPaused: raw.globalPaused, count: tasks.length };
}

function readActiveWorkersSummary(projectRoot) {
  const { agentsFile } = getUfooPaths(projectRoot);
  try {
    const data = loadAgentsData(agentsFile);
    const agents = data?.agents && typeof data.agents === "object" ? data.agents : {};
    return Object.entries(agents)
      .filter(([id, meta]) => id !== "ufoo-agent" && meta?.agent_type !== "ufoo-agent" && isMetaActive(meta))
      .map(([id, meta]) => ({
        id,
        nickname: asTrimmed(meta.display_nickname || meta.nickname || id),
        agent_type: asTrimmed(meta.agent_type),
        activity_state: asTrimmed(meta.activity_state || "ready"),
        group_id: asTrimmed(meta.group_id),
      }));
  } catch {
    return [];
  }
}

function collectProjectCandidates({ listProjects = listProjectRuntimes, runtimeManager = null, controllerRoot = "" } = {}) {
  const byRoot = new Map();
  const normalizedController = controllerRoot ? canonicalProjectRoot(controllerRoot) : "";

  const addCandidate = (row) => {
    const rawRoot = asTrimmed(row?.project_root || row?.projectRoot);
    if (!rawRoot) return;
    let canon;
    try { canon = canonicalProjectRoot(rawRoot); } catch { return; }
    if (normalizedController && canon === normalizedController) return;
    if (isGlobalControllerProjectRoot(canon)) return;
    if (!fs.existsSync(canon)) return;
    const prev = byRoot.get(canon);
    byRoot.set(canon, {
      project_root: canon,
      project_id: asTrimmed(prev?.project_id || row.project_id) || buildProjectId(canon),
      project_name: asTrimmed(prev?.project_name || row.project_name) || path.basename(canon),
      runtime_state: asTrimmed(row.runtime_state || prev?.runtime_state || "dormant"),
    });
  };

  try {
    for (const row of listProjects({ validate: true }) || []) addCandidate(row);
  } catch {}

  if (runtimeManager && typeof runtimeManager.status === "function") {
    for (const row of runtimeManager.status().runtimes || []) {
      addCandidate({
        project_root: row.project_root,
        project_id: row.project_id,
        project_name: row.project_name,
        runtime_state: row.state,
      });
    }
  }

  return [...byRoot.values()].sort((a, b) => a.project_name.localeCompare(b.project_name));
}

function matchProjectFilter(candidate, filterRaw = "") {
  const filter = asTrimmed(filterRaw).toLowerCase();
  if (!filter || filter === "all") return true;
  const canonFilter = (() => {
    try { return canonicalProjectRoot(filterRaw).toLowerCase(); } catch { return filter; }
  })();
  return candidate.project_root.toLowerCase() === canonFilter
    || candidate.project_id.toLowerCase() === filter
    || candidate.project_name.toLowerCase() === filter
    || candidate.project_root.toLowerCase().endsWith(`/${filter}`);
}

function collectGlobalPortfolio({
  listProjects = listProjectRuntimes,
  runtimeManager = null,
  controllerRoot = "",
  project = "",
  maxMissionsPerProject = 5,
} = {}) {
  const candidates = collectProjectCandidates({ listProjects, runtimeManager, controllerRoot })
    .filter((item) => matchProjectFilter(item, project));

  const projects = [];
  const needsYou = [];
  const totals = {
    projects: candidates.length,
    active_projects: 0,
    active_missions: 0,
    needs_you_missions: 0,
    paused_missions: 0,
    active_automations: 0,
    paused_automations: 0,
    pending_approvals: 0,
    active_workers: 0,
  };

  for (const item of candidates) {
    const entry = runtimeManager && typeof runtimeManager.entryForRoot === "function"
      ? runtimeManager.entryForRoot(item.project_root)
      : null;
    const runtimeState = entry?.runtime?.state || item.runtime_state || "dormant";
    const liveHost = entry?.runtime?.state === "active" ? entry.runtime.hostHandle?.runtime : null;
    const liveAgentHost = liveHost ? liveHost.resource("agentHost") : null;
    const liveCron = liveHost ? liveHost.resource("cronController") : null;

    if (runtimeState === "active") totals.active_projects += 1;

    const missions = liveAgentHost?.missions
      ? liveAgentHost.missions.summarize({ maxMissions: maxMissionsPerProject })
      : summarizeProjectMissions(item.project_root, { maxMissions: maxMissionsPerProject });

    const automations = liveCron
      ? (() => {
        const list = liveCron.listTasks();
        const globalPaused = liveCron.isGlobalPaused();
        const active = globalPaused ? 0 : list.filter((t) => !t.paused).length;
        return {
          global_paused: globalPaused,
          total: list.length,
          active,
          paused: list.length - active,
          tasks: list.map((t) => ({
            id: t.id,
            kind: t.kind,
            title: t.title,
            missionId: t.missionId,
            paused: t.paused,
            tickCount: t.tickCount,
            maxRuns: t.maxRuns,
            targets: t.targets,
          })),
        };
      })()
      : readCronDiskSummary(item.project_root);

    const activeWorkers = readActiveWorkersSummary(item.project_root);

    const pendingInteractions = [];
    if (liveAgentHost && typeof liveAgentHost.listTasks === "function") {
      const listed = liveAgentHost.listTasks();
      for (const task of listed?.tasks || []) {
        if (task.status === "waiting_user" && task.interaction) {
          const interaction = {
            ...task.interaction,
            id: task.interaction.id || task.taskRunId,
            kind: task.interaction.kind || "approval",
            source: "interaction",
            projectId: item.project_id,
            projectRoot: item.project_root,
            projectName: item.project_name,
            sessionId: task.sessionId,
            taskRunId: task.taskRunId,
          };
          pendingInteractions.push(interaction);
          needsYou.push(interaction);
        }
      }
    }

    const missionBlockers = liveAgentHost?.missions
      ? liveAgentHost.missions.listPendingBlockers()
      : createMissionEngine({ projectRoot: item.project_root }).listPendingBlockers();
    for (const blocker of missionBlockers) {
      needsYou.push(blocker);
    }

    totals.active_missions += missions.counts.active || 0;
    totals.needs_you_missions += missions.counts.needs_you || 0;
    totals.paused_missions += missions.counts.paused || 0;
    totals.active_automations += automations.active || 0;
    totals.paused_automations += automations.paused || 0;
    totals.pending_approvals += pendingInteractions.length + missionBlockers.length;
    totals.active_workers += activeWorkers.length;

    projects.push({
      project_id: item.project_id,
      project_name: item.project_name,
      project_root: item.project_root,
      runtime_state: runtimeState,
      missions,
      automations,
      active_workers: activeWorkers,
      pending_interactions: pendingInteractions,
      mission_blockers: missionBlockers,
    });
  }

  needsYou.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));

  return {
    ok: true,
    generated_at: new Date().toISOString(),
    totals,
    projects,
    needs_you: needsYou,
  };
}

async function controlProjectAutomation({
  project = "all",
  operation = "",
  id = "",
  mission_id = "",
  blocker_id = "",
  step_id = "",
  action = "",
  note = "",
  extra_retries,
  listProjects = listProjectRuntimes,
  runtimeManager = null,
  globalDaemon = null,
  controllerRoot = "",
} = {}) {
  const op = asTrimmed(operation).toLowerCase();
  if (!op) return { ok: false, code: "invalid_arguments", error: "operation is required" };

  const candidates = collectProjectCandidates({ listProjects, runtimeManager, controllerRoot })
    .filter((item) => matchProjectFilter(item, project));
  if (candidates.length === 0) {
    return { ok: false, code: "project_not_found", error: `no registered project matched: ${project}` };
  }

  if (["pause_all_automations", "resume_all_automations"].includes(op)) {
    const nextPaused = op === "pause_all_automations";
    const results = [];
    for (const item of candidates) {
      const entry = runtimeManager?.entryForRoot?.(item.project_root);
      const liveCron = entry?.runtime?.state === "active"
        ? entry.runtime.hostHandle?.runtime?.resource("cronController")
        : null;
      if (liveCron) {
        const res = liveCron.setGlobalPaused(nextPaused);
        results.push({ project_root: item.project_root, project_name: item.project_name, ok: true, ...res });
      } else {
        const res = writeCronDiskGlobalPaused(item.project_root, nextPaused);
        results.push({ project_root: item.project_root, project_name: item.project_name, ...res });
      }
    }
    return { ok: true, operation: op, affected: results.length, results };
  }

  if (candidates.length > 1) {
    return { ok: false, code: "ambiguous_project", error: `operation "${op}" requires a specific project` };
  }
  const target = candidates[0];
  const entry = runtimeManager?.entryForRoot?.(target.project_root);
  const liveHost = entry?.runtime?.state === "active" ? entry.runtime.hostHandle?.runtime : null;

  if (["pause_cron", "resume_cron", "stop_cron"].includes(op)) {
    const cronOp = op.replace("_cron", "");
    if (liveHost?.resource("cronController")) {
      const res = liveHost.resource("cronController").handleCronOp({ operation: cronOp, id });
      return { ...res, project_root: target.project_root, project_name: target.project_name };
    }
    if (globalDaemon && typeof globalDaemon.request === "function") {
      return globalDaemon.request(target.project_root, { type: "cron", operation: cronOp, id });
    }
    return { ok: false, code: "runtime_inactive", error: "project runtime is not active for cron control" };
  }

  if (["pause_mission", "resume_mission", "resolve_mission_blocker", "resolve_blocker", "cancel_mission"].includes(op)) {
    const missionOp = op === "pause_mission"
      ? "pause"
      : op === "resume_mission"
        ? "resume"
        : op === "cancel_mission"
          ? "cancel"
          : "resolve_blocker";
    const payload = {
      operation: missionOp,
      mission_id: asTrimmed(mission_id || id),
      step_id: asTrimmed(step_id),
      blocker_id: asTrimmed(blocker_id),
      action: asTrimmed(action),
      note: asTrimmed(note),
      ...(extra_retries !== undefined ? { extra_retries } : {}),
    };
    if (liveHost?.resource("agentHost")?.missions) {
      const res = await liveHost.resource("agentHost").missions.handleOperation(payload);
      return { ...res, project_root: target.project_root, project_name: target.project_name };
    }
    // Route every mutation through the project owner, including dormant projects.
    if (globalDaemon && typeof globalDaemon.request === "function") {
      const res = await globalDaemon.request(target.project_root, {
        type: "agent_runtime",
        operation: "missions",
        arguments: payload,
      });
      const result = res.payload || res;
      return { ...result, ok: res.ok !== false && result.ok === true, project_root: target.project_root, project_name: target.project_name };
    }
    return { ok: false, code: "runtime_inactive", error: "Project daemon is unavailable for mission control" };
  }

  return { ok: false, code: "invalid_arguments", error: `unsupported automation control operation: ${op}` };
}

async function dispatchProjectPrompt({
  project = "",
  prompt = "",
  listProjects = listProjectRuntimes,
  runtimeManager = null,
  globalDaemon = null,
  controllerRoot = "",
} = {}) {
  const text = asTrimmed(prompt);
  if (!text) return { ok: false, code: "invalid_arguments", error: "prompt is required" };
  const candidates = collectProjectCandidates({ listProjects, runtimeManager, controllerRoot })
    .filter((item) => matchProjectFilter(item, project));
  if (candidates.length === 0) {
    return { ok: false, code: "project_not_found", error: `registered project not found: ${project}` };
  }
  if (candidates.length > 1) {
    return { ok: false, code: "ambiguous_project", error: `multiple projects matched "${project}"; specify exact project_root or project_name` };
  }
  const target = candidates[0];
  if (!globalDaemon || typeof globalDaemon.request !== "function") {
    return { ok: false, code: "dispatcher_unavailable", error: "global daemon project dispatcher is unavailable" };
  }
  const res = await globalDaemon.request(target.project_root, {
    type: "prompt",
    text,
    request_meta: { source: "global_supervisor" },
  }, { timeoutMs: 30000 });
  return {
    ok: res.ok === true,
    project_root: target.project_root,
    project_name: target.project_name,
    reply: res.payload?.reply || "",
    ...(res.error ? { error: res.error } : {}),
  };
}

module.exports = {
  collectGlobalPortfolio,
  controlProjectAutomation,
  dispatchProjectPrompt,
  readCronDiskSummary,
  writeCronDiskGlobalPaused,
};
