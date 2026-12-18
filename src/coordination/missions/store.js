"use strict";

const fs = require("fs");
const path = require("path");
const { randomUUID, createHash } = require("crypto");
const { getUfooPaths } = require("../state/paths");
const { withFileLock } = require("../state/fileLock");
const { pruneContinuations, isCurrentContinuation } = require("./continuations");
const { redactSecrets } = require("../../runtime/privacy/redactor");
const {
  isSafeId,
  isTerminalMissionStatus,
  normalizeMissionCreateInput,
  asTrimmed,
} = require("./schema");
const {
  validateStepDag,
  recomputeMissionState,
  buildMissionDigest,
  buildActiveMissionsContext,
} = require("./dag");

function getMissionPaths(projectRoot, missionId = "") {
  const { missionsDir } = getUfooPaths(projectRoot);
  return {
    missionsDir,
    eventsFile: path.join(missionsDir, "events.jsonl"),
    lockFile: path.join(missionsDir, ".missions.lock"),
    missionFile: missionId ? path.join(missionsDir, `${missionId}.json`) : "",
  };
}

function ensureMissionsDir(projectRoot) {
  const { missionsDir } = getMissionPaths(projectRoot);
  fs.mkdirSync(missionsDir, { recursive: true });
  return missionsDir;
}

function writeJsonAtomic(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpFile = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpFile, `${JSON.stringify(redactSecrets(payload), null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmpFile, filePath);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

function appendMissionEvent(projectRoot, event = {}) {
  ensureMissionsDir(projectRoot);
  const { eventsFile } = getMissionPaths(projectRoot);
  const row = redactSecrets({
    ts: new Date().toISOString(),
    ...event,
  });
  fs.appendFileSync(eventsFile, `${JSON.stringify(row)}\n`, { encoding: "utf8", mode: 0o600 });
  return row;
}

function readMissionFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!parsed || !isSafeId(parsed.id) || !Array.isArray(parsed.steps)) return null;
    // Give pre-ID approvals a stable identity without mutating data on read.
    for (const step of parsed.steps) {
      if (step.status !== "needs_you" || step.blocker?.id) continue;
      const blocker = step.blocker || (parsed.blocker?.step_id === step.id && parsed.blocker)
        || { kind: "manual_escalation", reason: "Mission requires attention" };
      const id = createHash("sha256").update(JSON.stringify([parsed.id, step.id, blocker])).digest("hex").slice(0, 32);
      step.blocker = { ...blocker, id, step_id: step.id };
    }
    if (parsed.status === "needs_you") parsed.blocker = parsed.steps.find(step => step.status === "needs_you")?.blocker || null;
    return parsed;
  } catch {
    return null;
  }
}

function readMission(projectRoot, missionId) {
  const id = asTrimmed(missionId);
  if (!isSafeId(id)) return null;
  const { missionFile } = getMissionPaths(projectRoot, id);
  return readMissionFile(missionFile);
}

function listMissions(projectRoot, { status = "", includeCompleted = true } = {}) {
  const { missionsDir } = getMissionPaths(projectRoot);
  if (!fs.existsSync(missionsDir)) return [];
  let names = [];
  try {
    names = fs.readdirSync(missionsDir).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const filterStatus = asTrimmed(status).toLowerCase();
  const rows = [];
  for (const name of names) {
    const mission = readMissionFile(path.join(missionsDir, name));
    if (!mission) continue;
    if (filterStatus && mission.status !== filterStatus) continue;
    if (!includeCompleted && ["completed", "cancelled"].includes(mission.status)) continue;
    rows.push(mission);
  }
  rows.sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
  return rows;
}

function createMission(projectRoot, input = {}, { nowIso = new Date().toISOString() } = {}) {
  ensureMissionsDir(projectRoot);
  const { lockFile } = getMissionPaths(projectRoot);
  return withFileLock(lockFile, () => {
    const mission = normalizeMissionCreateInput(input, nowIso);
    validateStepDag(mission.steps);
    const { missionFile } = getMissionPaths(projectRoot, mission.id);
    if (fs.existsSync(missionFile)) {
      throw Object.assign(new Error(`mission already exists: ${mission.id}`), { code: "mission_exists" });
    }
    const { newlyReadyStepIds } = recomputeMissionState(mission, nowIso);
    writeJsonAtomic(missionFile, mission);
    appendMissionEvent(projectRoot, {
      type: "mission.created",
      mission_id: mission.id,
      title: mission.title,
      autonomy_mode: mission.autonomy_mode,
      step_count: mission.steps.length,
      newly_ready: newlyReadyStepIds,
    });
    return { mission, newlyReadyStepIds };
  });
}

function mutateMission(projectRoot, missionId, mutator, { nowIso = new Date().toISOString(), eventType = "mission.updated", eventMeta = {}, afterTransition } = {}) {
  const id = asTrimmed(missionId);
  if (!isSafeId(id)) {
    throw Object.assign(new Error("valid mission_id is required"), { code: "invalid_arguments" });
  }
  ensureMissionsDir(projectRoot);
  const { lockFile, missionFile } = getMissionPaths(projectRoot, id);
  return withFileLock(lockFile, () => {
    const mission = readMissionFile(missionFile);
    if (!mission) {
      throw Object.assign(new Error(`mission not found: ${id}`), { code: "mission_not_found" });
    }
    const beforeStatus = mission.status;
    if (isTerminalMissionStatus(beforeStatus)) {
      throw Object.assign(new Error(`Mission is already ${beforeStatus}`), { code: "invalid_mission_state" });
    }
    const outcome = mutator(mission, nowIso) || {};
    mission.revision = (mission.revision || 0) + 1;
    const { newlyReadyStepIds } = recomputeMissionState(mission, nowIso);
    pruneContinuations(mission);
    afterTransition?.(mission, newlyReadyStepIds);
    writeJsonAtomic(missionFile, mission);
    const resolvedEventType = outcome.eventType || eventType;
    if (resolvedEventType) {
      appendMissionEvent(projectRoot, {
        type: resolvedEventType,
        mission_id: mission.id,
        before_status: beforeStatus,
        after_status: mission.status,
        newly_ready: newlyReadyStepIds,
        ...eventMeta,
        ...(outcome.eventMeta && typeof outcome.eventMeta === "object" ? outcome.eventMeta : {}),
      });
    }
    return {
      mission,
      beforeStatus,
      newlyReadyStepIds,
      outcome,
    };
  });
}

// Queue bookkeeping must not invalidate a user's displayed approval/revision.
// Re-read under lock so acknowledgements never overwrite newer step changes.
function recordContinuationReceipt(projectRoot, missionId, requestId, { error = "", nowIso } = {}) {
  if (!isSafeId(missionId)) return;
  const { lockFile, missionFile } = getMissionPaths(projectRoot, missionId);
  return withFileLock(lockFile, () => {
    const doc = readMissionFile(missionFile);
    const intent = doc?.continuations?.find(item => item.request_id === requestId);
    if (!intent || !isCurrentContinuation(doc, intent)) return;
    if (error) {
      intent.failures++;
      intent.last_error = String(error).slice(0, 400);
      const delay = Math.min(60000, 2000 * (2 ** Math.min(5, intent.failures - 1)));
      intent.retry_at = new Date(Date.parse(nowIso) + delay).toISOString();
    } else {
      doc.continuations = doc.continuations.filter(item => item.request_id !== requestId);
    }
    writeJsonAtomic(missionFile, doc);
    appendMissionEvent(projectRoot, { type: error ? "mission.wake_pending" : "mission.wake_accepted",
      mission_id: missionId, request_id: requestId, step_id: intent.step_id, kind: intent.kind, failures: intent.failures });
    return doc;
  });
}

function findMissionByDelegatedTask(projectRoot, delegatedTaskId) {
  const target = asTrimmed(delegatedTaskId);
  if (!target) return null;
  for (const mission of listMissions(projectRoot, { includeCompleted: true })) {
    const step = (mission.steps || []).find((item) =>
      item.delegated_task_id === target
      || (Array.isArray(item.delegated_task_ids) && item.delegated_task_ids.includes(target)));
    if (step) return { mission, step };
  }
  return null;
}

function findActiveMissionsByGroup(projectRoot, groupId) {
  const target = asTrimmed(groupId);
  if (!target) return [];
  return listMissions(projectRoot, { includeCompleted: false }).filter((mission) =>
    mission.group_id === target && ["active", "needs_you"].includes(mission.status));
}

function hasActiveMissions(projectRoot) {
  return listMissions(projectRoot, { includeCompleted: false }).some((mission) => mission.status === "active");
}

function summarizeProjectMissions(projectRoot, { maxMissions = 5 } = {}) {
  const all = listMissions(projectRoot, { includeCompleted: true });
  const active = all.filter((m) => m.status === "active");
  const needsYou = all.filter((m) => m.status === "needs_you");
  const paused = all.filter((m) => m.status === "paused");
  const completed = all.filter((m) => m.status === "completed");
  const failed = all.filter((m) => m.status === "failed");
  return {
    counts: {
      total: all.length,
      active: active.length,
      needs_you: needsYou.length,
      paused: paused.length,
      completed: completed.length,
      failed: failed.length,
      cancelled: all.filter(m => m.status === "cancelled").length,
    },
    active_missions: buildActiveMissionsContext(all, { maxMissions }),
    blockers: needsYou.flatMap(mission => mission.steps.filter(step => step.status === "needs_you").map(blockedStep => ({
        mission_id: mission.id,
        mission_title: mission.title,
        step_id: blockedStep.id,
        step_title: blockedStep.title,
        owner_session_id: mission.owner_session_id || "main-default",
        blocker: blockedStep.blocker,
        updated_at: mission.updated_at || "",
    }))),
    recent_completed: completed.slice(0, 3).map((m) => buildMissionDigest(m)),
    recent_terminal: all.filter(m => isTerminalMissionStatus(m.status)).slice(0, 3).map(buildMissionDigest),
  };
}

module.exports = {
  getMissionPaths,
  readMission,
  listMissions,
  createMission,
  mutateMission,
  recordContinuationReceipt,
  findMissionByDelegatedTask,
  findActiveMissionsByGroup,
  hasActiveMissions,
  summarizeProjectMissions,
  appendMissionEvent,
};
