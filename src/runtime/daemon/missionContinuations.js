"use strict";

const { buildMissionDigest, getReadySteps, listMissions, readMission, recordContinuationReceipt } = require("../../coordination/missions");
const { isCurrentContinuation, scheduleContinuation } = require("../../coordination/missions/continuations");
const { missingDeliveries } = require("../../coordination/missions/deliveries");
const { redactSecrets } = require("../privacy/redactor");

const WORKER_ADVANCE = "Inspect the latest Mission. For ready worker steps call manage_mission(operation=\"advance\") once. It passes prior results and failures to the next owner. Never duplicate an outstanding assignment.";

function buildStepReadyWakePrompt(mission, newlyReadySteps = [], triggerNote = "") {
  const digest = buildMissionDigest(mission);
  const readyLines = newlyReadySteps.map((step) =>
    `- [${step.id}] ${step.title}: ${step.objective}`
    + (step.verify_commands?.length ? ` (verify: ${step.verify_commands.map((v) => v.command).join(" && ")})` : "")
    + (step.gate ? " [approval gate after verify]" : "")
  );
  return [
    `[Mission Auto-Advance · ${mission.id}] ${mission.title} (${digest.progress})`,
    triggerNote || "A previous mission step passed verification and unlocked the next ready step(s).",
    "Ready step(s) to execute now:",
    ...readyLines,
    "Continue autonomously within the user's scope and permissions. Honor all gates and retry limits. Verify main-owned steps in the current workspace using manage_mission(operation=\"verify_step\").",
    ...(newlyReadySteps.some(step => step.execution === "worker") ? [WORKER_ADVANCE] : []),
  ].join("\n");
}

function buildReworkWakePrompt(mission, step, verifyResults = [], reason = "") {
  const failureSummary = verifyResults.length > 0
    ? verifyResults
      .filter((item) => !item.ok)
      .map((item) => `Command: ${item.command}\nExit: ${item.exitCode}${item.timedOut ? " (timeout)" : ""}\nOutput:\n${item.excerpt || "(no output)"}`)
      .join("\n---\n")
    : (reason || "Step was rejected and requires revision.");
  return [
    `[Mission Auto-Rework · ${mission.id} · ${step.id}] ${step.title} (retry ${step.retry_count}/${step.max_retries})`,
    step.execution === "worker" ? WORKER_ADVANCE
      : "Verification or review failed. Diagnose the cause, repair the missing work and recheck via manage_mission(operation=\"verify_step\").",
    failureSummary,
  ].join("\n\n");
}

function buildResumeWakePrompt(mission, readySteps = [], note = "") {
  const digest = buildMissionDigest(mission);
  const readyLines = readySteps.map((step) => `- [${step.id}] ${step.title}: ${step.objective}`);
  return [
    `[Mission Resumed · ${mission.id}] ${mission.title} (${digest.progress})`,
    note ? `User guidance: ${note}` : "The mission has been unblocked / resumed by the user.",
    readyLines.length ? "Ready step(s):\n" + readyLines.join("\n") : "Inspect current mission state via manage_mission(operation=\"get\") and continue driving it to completion.",
    ...(readySteps.some(step => step.execution === "worker") ? [WORKER_ADVANCE] : []),
  ].join("\n\n");
}


function queueReady(doc, ids, note = "") {
  if (doc.status !== "active" || !ids.length) return;
  const ready = getReadySteps(doc).filter(step => ids.includes(step.id));
  if (!ready.length) return;
  scheduleContinuation(doc, { kind: "step_ready", stepId: ready[0].id, text: buildStepReadyWakePrompt(doc, ready, note) });
}

function queueRework(doc, stepId, results = [], reason = "") {
  const step = doc.steps.find(s => s.id === stepId);
  const missing = missingDeliveries(step, doc.generation);
  const details = missing.map(item => `${item.task_id} (${item.worker_id || "unassigned"}): ${item.reason}`);
  scheduleContinuation(doc, { kind: "rework", stepId, text: buildReworkWakePrompt(doc, step, results, details.join("\n") || reason) });
}

function queueResume(doc, kind, note) {
  if (doc.status !== "active") return;
  const ready = getReadySteps(doc);
  scheduleContinuation(doc, { kind, stepId: ready[0]?.id || "", text: buildResumeWakePrompt(doc, ready, note) });
}

function createMissionContinuations({ root, wake, nowFn, log }) {
  const inFlight = new Map();
  async function deliver(id, requestId, force) {
    const latest = readMission(root, id);
    const item = latest?.continuations?.find(entry => entry.request_id === requestId);
    if (!item || !isCurrentContinuation(latest, item) || (!force && item.retry_at > nowFn())) return;
    let error = "";
    try {
      const result = await wake({
        sessionId: latest.owner_session_id || "main-default", requestId, text: item.text,
        missionId: id, generation: item.generation, attempt: item.attempt, stepId: item.step_id,
        kind: item.kind, allowRunning: item.allow_running === true,
      });
      if (result === false || result?.accepted === false || result?.ok === false) {
        throw new Error(result?.error || "Owner did not acknowledge the continuation");
      }
    } catch (err) {
      error = redactSecrets(err?.message || String(err)) || "Wake failed";
      log(`mission wake failed (${id}/${item.kind}): ${error}`);
    }
    recordContinuationReceipt(root, id, requestId, { error, nowIso: nowFn() });
  }

  async function flush(mission, { force = false } = {}) {
    if (typeof wake !== "function") return;
    const docs = mission ? [mission] : listMissions(root, { status: "active" });
    for (const doc of docs) {
      for (const item of doc.continuations || []) {
        const key = item.request_id;
        if (!inFlight.has(key)) {
          inFlight.set(key, Promise.resolve().then(() => deliver(doc.id, key, force)).finally(() => inFlight.delete(key)));
        }
        await inFlight.get(key);
      }
      if (mission?.continuations?.length) {
        mission.continuations = readMission(root, mission.id)?.continuations || [];
      }
    }
  }
  return { flush };
}

module.exports = {
  buildStepReadyWakePrompt, buildReworkWakePrompt, buildResumeWakePrompt,
  queueReady, queueRework, queueResume, createMissionContinuations,
};
