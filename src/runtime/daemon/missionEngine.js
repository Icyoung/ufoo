"use strict";

const path = require("path");
const { createHash, randomUUID } = require("crypto");
const { spawn } = require("child_process");
const {
  asTrimmed,
  STEP_STATUSES,
  DEFAULT_MAX_RETRIES,
  DEFAULT_VERIFY_TIMEOUT_MS,
  normalizeStepInput,
  normalizeVerifyCommands,
  normalizeMaxRetries,
  normalizeAutonomyMode,
  isTerminalMissionStatus,
  validateStepDag,
  buildMissionDigest,
  buildActiveMissionsContext,
  readMission,
  listMissions,
  createMission,
  mutateMission,
  findMissionByDelegatedTask,
  findActiveMissionsByGroup,
  hasActiveMissions: storeHasActiveMissions,
  summarizeProjectMissions,
} = require("../../coordination/missions");
const {
  requireActive, requireRunnableStep, interruptVerification, checkBlocker, rejectTransition,
} = require("../../coordination/missions/transitions");
const { deferChange, applyPendingChange } = require("../../coordination/missions/replan");
const { requireCapacity, requireAvailableScope, buildHandoff } = require("../../coordination/missions/plan");
const { createMissionRecovery } = require("./missionRecovery");
const { scopeVersion, snapshotInputs } = require("../../coordination/missions/versions");
const { resolveWorkspacePath } = require("../../code/tools/common");
const { redactSecrets } = require("../privacy/redactor");
const { canonicalProjectRoot, buildProjectId } = require("../projects/projectId");

const MAX_VERIFY_OUTPUT_CHARS = 4000;

function digestKey(value) {
  return createHash("sha256").update(String(value || "")).digest("hex").slice(0, 24);
}

function clipExcerpt(text, maxChars = MAX_VERIFY_OUTPUT_CHARS) {
  const clean = redactSecrets(String(text || "").trim());
  if (!clean) return "";
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.floor(maxChars * 0.4))}\n...[truncated]...\n${clean.slice(-Math.floor(maxChars * 0.55))}`;
}

function defaultRunVerifyCommand({ command, cwd, timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const shell = process.platform === "win32" ? (process.env.ComSpec || "cmd.exe") : "/bin/sh";
    const shellArgs = process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-lc", command];
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let forceStop;

    const child = spawn(shell, shellArgs, {
      cwd,
      env: process.env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const appendCap = (buf, chunk) => {
      const next = buf + String(chunk || "");
      return next.length > 32768 ? next.slice(-32768) : next;
    };

    child.stdout.on("data", (chunk) => { stdout = appendCap(stdout, chunk); });
    child.stderr.on("data", (chunk) => { stderr = appendCap(stderr, chunk); });

    const stop = (signal) => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch { /* process already exited */ }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop("SIGTERM");
      forceStop = setTimeout(() => stop("SIGKILL"), 2000);
      forceStop.unref?.();
    }, Math.max(1000, Number(timeoutMs) || DEFAULT_VERIFY_TIMEOUT_MS));
    timer.unref?.();

    const finish = (code, errMsg = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceStop);
      const combined = [stdout.trim(), stderr.trim(), errMsg].filter(Boolean).join("\n");
      resolve({
        ok: !timedOut && code === 0 && !errMsg,
        exitCode: timedOut ? -1 : (Number.isInteger(code) ? code : -1),
        timedOut,
        command,
        cwd,
        durationMs: Date.now() - startedAt,
        excerpt: clipExcerpt(combined),
      });
    };

    child.on("error", (err) => finish(-1, err?.message || String(err)));
    child.on("close", (code) => finish(code));
  });
}

const {
  buildStepReadyWakePrompt, buildReworkWakePrompt, buildResumeWakePrompt,
  queueReady, queueRework, queueResume, createMissionContinuations,
} = require("./missionContinuations");
const {
  currentDeliveries, pendingDeliveries, missingDeliveries, replacementFor, bindDelivery,
  updateTransport, reflectTransport, resolveByOwner,
} = require("../../coordination/missions/deliveries");

function createMissionEngine({
  projectRoot,
  wake = null,
  emit = () => {},
  onMissionTerminal = () => {},
  getDelegatedTask = null,
  inspectWorker = null,
  onWithdraw = null,
  runVerifyCommand = defaultRunVerifyCommand,
  authorizeVerify = null,
  validateEvidence = null,
  nowFn = () => new Date().toISOString(),
  log = () => {},
} = {}) {
  function hydrateDeliveries(step, generation = 0) {
    const ids = new Set([...(step.delegated_task_ids || []), step.delegated_task_id].filter(Boolean));
    for (const id of ids) {
      if (step.deliveries?.some(item => item.task_id === id)) continue;
      const task = getDelegatedTask?.(id);
      if (task && ((task.missionGeneration || 0) !== generation || (task.missionAttempt || 0) !== (step.attempt || 0))) continue;
      const decided = step.decided_task_ids?.includes(id);
      const phase = decided && ["accepted", "rejected"].includes(task?.status)
        ? task.status : task && !decided ? "running" : "unknown";
      (step.deliveries ||= []).push({
        task_id: id, worker_id: task?.workerId || "", generation, attempt: step.attempt || 0,
        phase, reason: task?.acceptance?.reason || "", updated_at: step.updated_at,
      });
    }
  }

  function requireSettled(step, generation, args) {
    hydrateDeliveries(step, generation);
    if (pendingDeliveries(step, generation).length) {
      rejectTransition("waiting_siblings", "Wait for all linked workers to report and be reviewed before verification");
    }
    resolveByOwner(step, generation, args.resolved_task_ids, asTrimmed(args.summary));
  }
  function startNewAttempt(step) {
    // A retry invalidates this step's queued jobs only. Other steps in the
    // same generation can still report and finish independently.
    step.attempt = (step.attempt || 0) + 1;
    step.status = "ready";
    step.delegated_task_id = "";
    step.started_at = "";
    delete step.pending_verification;
    delete step.defer_verification;
    delete step.evidence;
    delete step.version;
    delete step.stale_input;
    delete step.suspended_deliveries;
    delete step.reassignment;
  }
  function recordTaskDecision(step, taskId) {
    if (!taskId) return;
    if (!step.decided_task_ids) step.decided_task_ids = [];
    if (step.decided_task_ids.includes(taskId)) rejectTransition("already_decided", "Task already decided");
    step.decided_task_ids.push(taskId);
  }
  const root = canonicalProjectRoot(projectRoot);
  const projectId = buildProjectId(root);
  const projectName = path.basename(root) || projectId;

  function safeEmit(event) {
    try {
      emit(redactSecrets({
        projectId,
        projectRoot: root,
        projectName,
        ...event,
      }));
    } catch (err) {
      log(`mission emit error: ${err?.message || String(err)}`);
    }
  }

  const continuations = createMissionContinuations({ root, wake, nowFn, log });

  async function advance(mission, context, autoWake = true) {
    let results = [];
    if (autoWake && mission.status === "active" && typeof context.dispatchMissionSteps === "function"
        && mission.steps.some(step => step.execution === "worker" && step.status === "ready")) {
      results = await context.dispatchMissionSteps(mission, context);
      const latest = readMission(root, mission.id);
      if (latest) Object.assign(mission, latest);
    }
    if (autoWake) await continuations.flush(mission);
    return results;
  }

  function resolveVerifyCwd(rawCwd = "") {
    const target = asTrimmed(rawCwd);
    if (!target) return root;
    const resolved = resolveWorkspacePath(root, target);
    return resolved.resolved;
  }

  function create(args = {}, context = {}) {
    const nowIso = nowFn();
    const ownerSessionId = asTrimmed(args.owner_session_id || args.ownerSessionId)
      || asTrimmed(context.sessionId)
      || "main-default";
    for (const step of args.steps || []) if (step?.write_scope?.length) scopeVersion(root, step.write_scope);
    const { mission, newlyReadyStepIds } = createMission(root, {
      ...args,
      owner_session_id: ownerSessionId,
      owner_task_run_id: context.taskRunId || "",
    }, { nowIso });
    const digest = buildMissionDigest(mission);
    safeEmit({ type: "mission.created", missionId: mission.id, mission: digest, newlyReady: newlyReadyStepIds });
    return {
      ok: true,
      mission,
      digest,
      newly_ready: newlyReadyStepIds,
    };
  }

  function list(args = {}) {
    const includeCompleted = args.include_completed !== false;
    const missions = listMissions(root, {
      status: asTrimmed(args.status),
      includeCompleted,
    });
    return {
      ok: true,
      count: missions.length,
      missions: missions.map((m) => buildMissionDigest(m)),
      summary: summarizeProjectMissions(root),
    };
  }

  function get(missionId = "") {
    const id = asTrimmed(missionId);
    if (!id) {
      return {
        ok: true,
        summary: summarizeProjectMissions(root),
      };
    }
    const mission = readMission(root, id);
    if (!mission) {
      return { ok: false, code: "mission_not_found", error: `mission not found: ${id}` };
    }
    return {
      ok: true,
      mission,
      digest: buildMissionDigest(mission),
    };
  }

  function otherWriters(doc, step) {
    return step.write_scope?.length
      ? listMissions(root, { includeCompleted: false }).filter(item => item.id !== doc.id && !isTerminalMissionStatus(item.status))
      : [];
  }

  function checkAvailability(doc, step, taskId) {
    requireCapacity(doc, step, taskId, otherWriters(doc, step));
  }

  function checkDelegation({ missionId, stepId, generation, attempt, taskId, replacesTaskId }) {
    const mission = readMission(root, missionId);
    if (!mission) return { ok: false, code: "mission_not_found", error: "Mission not found" };
    const id = stepId || mission.steps.find(s => ["ready", "running"].includes(s.status))?.id;
    try {
      const step = requireRunnableStep(mission, id, generation, attempt);
      hydrateDeliveries(step, mission.generation);
      checkAvailability(mission, step, taskId);
      const versions = snapshotInputs(root, mission, step);
      if (step.reassignment && JSON.stringify(versions) !== JSON.stringify(step.reassignment.versions)) {
        rejectTransition("stale_reassignment", "Files changed while awaiting handoff. Inspect the current files and replan.");
      }
      const existing = step.deliveries?.find(item => item.task_id === taskId);
      const replacement = existing?.replaces || (!existing && replacementFor(step, mission.generation, replacesTaskId)?.task_id);
      return { ok: true, stepId: id, generation: mission.generation || 0, attempt: step.attempt || 0,
        acceptanceCriteria: step.acceptance_criteria || [],
        requireEvidence: Boolean(step.write_scope?.length && !step.verify_commands?.length),
        handoff: buildHandoff(mission, step),
        ...(step.reassignment && { reassignment: step.reassignment, ownerSessionId: mission.owner_session_id }),
        ...(replacement && { replacesTaskId: replacement }) };
    } catch (err) {
      if (err.code === "stale_input") recordStaleInput(missionId, err);
      return failure(err);
    }
  }

  function linkDelegatedTask({ missionId = "", stepId = "", taskId = "", workerId = "", generation, attempt, replacesTaskId = "", reserve = false } = {}) {
    const mid = asTrimmed(missionId);
    const tid = asTrimmed(taskId);
    if (!mid || !tid) return { ok: false, skipped: true };
    const check = checkDelegation({ missionId: mid, stepId: asTrimmed(stepId), generation, attempt, taskId: tid, replacesTaskId });
    if (!check.ok) return check;
    const sid = check.stepId;
    const { mission } = mutateMission(root, mid, (doc, nowIso) => {
      const step = requireRunnableStep(doc, sid, check.generation, check.attempt);
      hydrateDeliveries(step, doc.generation);
      checkAvailability(doc, step, tid);
      const phase = reserve || getDelegatedTask?.(tid)?.status === "planning" ? "planning" : "running";
      const entry = bindDelivery(step, { taskId: tid, workerId, generation: check.generation, replaces: check.replacesTaskId, phase, nowIso });
      if (step.execution === "worker" && !entry.versions) entry.versions = snapshotInputs(root, doc, step);
      if (workerId) step.assignee = String(workerId);
      reflectTransport(step, doc.generation, nowIso);
    }, { nowIso: nowFn(), eventType: reserve ? "mission.step_reserved" : "mission.step_linked",
      eventMeta: { step_id: sid, task_id: tid, worker_id: workerId } });
    safeEmit({ type: "mission.updated", missionId: mission.id, mission: buildMissionDigest(mission) });
    return { ok: true, mission };
  }

  function reserveDelegation(binding) {
    return linkDelegatedTask({ ...binding, reserve: true });
  }

  function recordStaleInput(missionId, error) {
    const current = readMission(root, missionId);
    const source = current?.steps.find(step => step.id === error.stepId);
    if (current?.status !== "active" || !source || source.stale_input || source.version !== error.version) return;
    const { mission } = mutateMission(root, missionId, (doc, nowIso) => {
      checkControl(doc, { revision: current.revision });
      const step = doc.steps.find(item => item.id === error.stepId);
      step.stale_input = error.message;
      step.updated_at = nowIso;
    }, { nowIso: nowFn(), eventType: "mission.input_changed", eventMeta: { step_id: error.stepId } });
    safeEmit({ type: "mission.updated", missionId, mission: buildMissionDigest(mission), decision: "stale_input", stepId: error.stepId });
  }

  async function verifyStep(args = {}, context = {}) {
    try { return await runVerification(args, context); }
    catch (error) {
      if (error.code !== "stale_input") throw error;
      const id = args.mission_id || args.missionId;
      recordStaleInput(id, error);
      return { ...get(id), ...failure(error), decision: "stale_input", stale_step_id: error.stepId };
    }
  }

  async function runVerification(args = {}, context = {}) {
    const missionId = asTrimmed(args.mission_id || args.missionId);
    const stepId = asTrimmed(args.step_id || args.stepId);
    if (!missionId || !stepId) {
      return { ok: false, code: "invalid_arguments", error: "verify_step requires mission_id and step_id" };
    }
    const verificationId = randomUUID();
    // The durable claim serializes different agents, UI clients and daemon
    // instances. No file lock is held while a command or permission check runs.
    const { mission: claimed } = mutateMission(root, missionId, (doc, nowIso) => {
      const step = requireRunnableStep(doc, stepId, context.generation, context.attempt);
      if (doc.pending_replan?.affected.includes(stepId)) rejectTransition("replan_pending", "This step is waiting for a changed plan");
      const directRepair = missingDeliveries(step, doc.generation).length > 0;
      requireSettled(step, doc.generation, args);
      requireAvailableScope(doc, step, otherWriters(doc, step));
      const accepted = currentDeliveries(step, doc.generation).filter(item => item.phase === "accepted"
        && (step.execution !== "worker" || item.attempt === (step.attempt || 0)));
      if (step.execution === "worker" && !accepted.length && !directRepair) {
        rejectTransition("delivery_required", "Dispatch and review the required work before verifying this step");
      }
      const hasChecks = step.verify_commands?.length || normalizeVerifyCommands(args.verify_commands || args.verifyCommands).length;
      const needProof = step.execution === "integrate" || (step.write_scope?.length && (directRepair || !accepted.some(item => item.evidence?.length)));
      if (!hasChecks && needProof) {
        const evidence = Array.isArray(args.evidence) ? args.evidence : [];
        const after = [step.updated_at, ...doc.steps.filter(dep => step.depends_on.includes(dep.id)).map(dep => dep.completed_at)].sort().at(-1);
        const proof = evidence.length && validateEvidence?.(evidence, context, after, doc.owner_session_id, { workspace: true });
        if (!proof?.ok) rejectTransition("evidence_required", proof?.error || "Provide a required check or successful verification tool IDs for the current work");
        step.evidence = evidence;
      }
      step.verifying_versions = snapshotInputs(root, doc, step);
      if (step.execution === "worker" && !directRepair && accepted.some(item => item.submitted_version
          && item.submitted_version !== step.verifying_versions.find(v => v.step_id === step.id)?.version)) {
        rejectTransition("stale_delivery", "Files changed after the report. Replan this step before verification.");
      }
      delete step.pending_verification;
      delete step.defer_verification;
      step.status = "verifying";
      step.verification_id = verificationId;
      if (!step.started_at) step.started_at = nowIso;
      if (asTrimmed(args.summary)) step.summary = asTrimmed(args.summary);
      step.updated_at = nowIso;
    }, { nowIso: nowFn(), eventType: "mission.step_verifying", eventMeta: { step_id: stepId, verification_id: verificationId } });

    const targetStep = claimed.steps.find(s => s.id === stepId);
    const stillOwnsClaim = doc => doc?.status === "active"
      && doc.steps.some(s => s.id === stepId && s.status === "verifying" && s.verification_id === verificationId);
    const explicitCommands = normalizeVerifyCommands(args.verify_commands || args.verifyCommands);
    const required = targetStep.verify_commands || [];
    const commandsToRun = required.concat(explicitCommands.filter(extra =>
      !required.some(spec => spec.command === extra.command && spec.cwd === extra.cwd)));
    const verifyResults = [];
    let allPassed = true;

    const interrupted = (reason) => {
      const current = readMission(root, missionId);
      if (current && !isTerminalMissionStatus(current.status)
          && current.steps.some(s => s.id === stepId && s.verification_id === verificationId)) {
        const { mission } = mutateMission(root, missionId, (doc, nowIso) => {
          const step = doc.steps.find(s => s.id === stepId);
          if (step?.verification_id !== verificationId) rejectTransition("verification_interrupted", reason);
          if (step.blocker?.draining) {
            delete step.blocker.draining;
            delete step.verification_id;
          } else {
            interruptVerification(step, nowIso, reason);
          }
        }, { nowIso: nowFn(), eventType: "mission.verification_interrupted", eventMeta: { step_id: stepId, verification_id: verificationId } });
        safeEmit({ type: "mission.updated", missionId, mission: buildMissionDigest(mission) });
      }
      return { ok: false, code: "verification_interrupted", error: reason };
    };
    const stale = "Verification interrupted. Check the command outcome before retrying.";
    for (const spec of commandsToRun) {
      if (!stillOwnsClaim(readMission(root, missionId))) return interrupted(stale);
      let cwd;
      try {
        cwd = resolveVerifyCwd(spec.cwd || (!required.includes(spec) && args.cwd) || "");
      } catch (err) {
        allPassed = false;
        verifyResults.push({
          ok: false,
          exitCode: -1,
          timedOut: false,
          command: spec.command,
          cwd: spec.cwd || args.cwd || root,
          durationMs: 0,
          excerpt: err?.message || "invalid verify cwd",
        });
        break;
      }
      let res;
      try {
        if (authorizeVerify && !await authorizeVerify({ command: spec.command, cwd })) {
          return interrupted("Command blocked by the current permission policy. Review the command and permissions before retrying.");
        }
        if (!stillOwnsClaim(readMission(root, missionId))) return interrupted(stale);
        res = await runVerifyCommand({
          command: spec.command,
          cwd,
          timeoutMs: spec.timeout_ms || DEFAULT_VERIFY_TIMEOUT_MS,
        });
        if (!res || typeof res.ok !== "boolean") return interrupted(stale);
        if (res.timedOut || res.exitCode === -1) {
          return interrupted(res.timedOut ? "Verification timed out. Check its effects before retrying." : stale);
        }
      } catch (error) {
        return interrupted(clipExcerpt(`${stale} ${error.message}`));
      }
      if (!stillOwnsClaim(readMission(root, missionId))) return interrupted(stale);
      verifyResults.push(res);
      if (!res.ok) {
        allPassed = false;
        break;
      }
    }

    const verifyRecord = {
      attempt: targetStep.attempt || 0,
      ...(targetStep.verifying_versions.length && { versions: targetStep.verifying_versions }),
      ...(targetStep.evidence?.length && { evidence: targetStep.evidence }),
      ok: commandsToRun.length ? allPassed : null,
      outcome: !commandsToRun.length ? "not_run" : allPassed ? "passed" : "failed",
      checked_at: nowFn(),
      command_count: verifyResults.length,
      results: verifyResults,
    };

    if (allPassed && targetStep.verifying_versions.length) {
      try {
        if (JSON.stringify(snapshotInputs(root, claimed, targetStep)) !== JSON.stringify(targetStep.verifying_versions)) {
          return interrupted("Assigned files changed during verification. Review their current contents before retrying.");
        }
      } catch (error) {
        return interrupted(clipExcerpt(error.message));
      }
    }
    let decision = "done";
    let escalatedBlocker = null;

    const { mission, newlyReadyStepIds } = mutateMission(root, missionId, (doc, nowIso) => {
      const step = doc.steps.find((s) => s.id === stepId);
      if (!stillOwnsClaim(doc)) rejectTransition("verification_interrupted", stale);
      delete step.verification_id;
      step.version = allPassed ? step.verifying_versions.find(v => v.step_id === step.id)?.version || "" : "";
      delete step.verifying_versions;
      step.last_verify_result = verifyRecord;
      if (asTrimmed(args.summary)) step.summary = asTrimmed(args.summary);
      step.updated_at = nowIso;

      if (allPassed) {
        const needsHumanApproval = step.gate === true || doc.autonomy_mode === "step_confirm";
        if (needsHumanApproval) {
          decision = "needs_you_gate";
          step.status = "needs_you";
          escalatedBlocker = {
            kind: "gate_approval",
            step_id: step.id,
            step_title: step.title,
            reason: verifyRecord.ok
              ? `Step "${step.title}" passed verification. Approve to advance.`
              : `Step "${step.title}" has no automated checks. Review before approving.`,
            ...(step.summary ? { summary: step.summary } : {}),
            verify_ok: verifyRecord.ok,
            created_at: nowIso,
          };
          step.blocker = escalatedBlocker;
          doc.blocker = escalatedBlocker;
        } else {
          decision = "done";
          step.status = "done";
          step.blocker = null;
          step.completed_at = nowIso;
        }
      } else {
        step.retry_count = (Number(step.retry_count) || 0) + 1;
        const failedCmd = verifyResults.find((r) => !r.ok);
        if (step.retry_count <= (step.max_retries ?? 2)) {
          decision = "rework";
          startNewAttempt(step);
          step.blocker = null;
        } else {
          decision = "needs_you_retries";
          step.status = "needs_you";
          escalatedBlocker = {
            kind: "retries_exhausted",
            step_id: step.id,
            step_title: step.title,
            reason: `Verification failed and no automatic retries remain. Check ${failedCmd?.command || "verify"}.`,
            excerpt: failedCmd?.excerpt || "",
            retry_count: step.retry_count,
            max_retries: step.max_retries,
            created_at: nowIso,
          };
          step.blocker = escalatedBlocker;
          doc.blocker = escalatedBlocker;
        }
      }
      return {
        eventType: `mission.step_verified_${decision}`,
        eventMeta: { step_id: stepId, ok: verifyRecord.ok, decision },
      };
    }, {
      nowIso: nowFn(),
      eventType: "mission.step_verified",
      eventMeta: { step_id: stepId, ok: verifyRecord.ok },
      afterTransition(doc, ids) {
        if (args.auto_wake === false) return;
        if (decision === "rework") queueRework(doc, stepId, verifyResults);
        else if (decision === "done") queueReady(doc, ids);
      },
    });

    const digest = buildMissionDigest(mission);
    safeEmit({ type: "mission.updated", missionId: mission.id, mission: digest, decision, stepId });

    if (mission.status === "completed") {
      try { onMissionTerminal(mission); } catch (err) { log(`onMissionTerminal error: ${err?.message || String(err)}`); }
      safeEmit({ type: "mission.completed", missionId: mission.id, mission: digest });
    } else if (decision === "needs_you_gate" || decision === "needs_you_retries") {
      safeEmit({ type: "mission.needs_you", missionId: mission.id, stepId, blocker: escalatedBlocker, mission: digest });
    }
    const dispatches = await advance(mission, context, args.auto_wake !== false);

    return {
      ok: allPassed,
      decision,
      mission,
      digest: buildMissionDigest(mission),
      ...(dispatches.length && { dispatches }),
      verify_result: verifyRecord,
      newly_ready: newlyReadyStepIds,
      ...(escalatedBlocker ? { blocker: escalatedBlocker } : {}),
    };
  }

  async function updateStep(args = {}, context = {}) {
    const missionId = asTrimmed(args.mission_id || args.missionId);
    const stepId = asTrimmed(args.step_id || args.stepId);
    if (!missionId) {
      return { ok: false, code: "invalid_arguments", error: "update_step requires mission_id" };
    }
    const existing = readMission(root, missionId);
    if (!existing) {
      return { ok: false, code: "mission_not_found", error: `mission not found: ${missionId}` };
    }

    // Normalize common blocked synonyms -> canonical "needs_you" and validate against STEP_STATUSES.
    const rawRequestedStatus = asTrimmed(args.status).toLowerCase();
    const STATUS_ALIASES = { blocked: "needs_you", waiting_user: "needs_you", needs_approval: "needs_you" };
    const requestedStatus = STATUS_ALIASES[rawRequestedStatus] || rawRequestedStatus;
    if (stepId && requestedStatus && !STEP_STATUSES.includes(requestedStatus)) {
      return {
        ok: false,
        code: "invalid_arguments",
        error: `invalid step status "${rawRequestedStatus}"; allowed values: ${STEP_STATUSES.join(", ")}`,
      };
    }
    if (stepId && requestedStatus === "done") {
      const target = (existing.steps || []).find((s) => s.id === stepId);
      if (target && (target.execution === "worker" || target.execution === "integrate" || target.write_scope?.length || (target.verify_commands && target.verify_commands.length > 0) || target.gate || existing.autonomy_mode === "step_confirm")) {
        return verifyStep({
          mission_id: missionId,
          step_id: stepId,
          summary: args.summary,
          resolved_task_ids: args.resolved_task_ids,
          evidence: args.evidence,
          cwd: args.cwd,
          auto_wake: args.auto_wake,
        }, context);
      }
    }

    const { mission, newlyReadyStepIds } = mutateMission(root, missionId, (doc, nowIso) => {
      requireActive(doc, context.generation);
      if (doc.pending_replan && (doc.pending_replan.affected.includes(stepId) || args.add_steps?.length)) {
        rejectTransition("replan_pending", "This step is waiting for a changed plan");
      }
      if (args.autonomy_mode || args.autonomyMode) {
        const mode = normalizeAutonomyMode(args.autonomy_mode || args.autonomyMode);
        if (doc.autonomy_mode === "step_confirm" && mode !== "step_confirm") {
          rejectTransition("approval_required", "Step confirmation cannot be removed during execution");
        }
        doc.autonomy_mode = mode;
      }
      if (args.group_id !== undefined || args.groupId !== undefined) {
        doc.group_id = asTrimmed(args.group_id ?? args.groupId);
      }
      if (args.heartbeat_id !== undefined || args.heartbeatId !== undefined) {
        doc.heartbeat_id = asTrimmed(args.heartbeat_id ?? args.heartbeatId);
      }
      if (args.worktree_note !== undefined || args.worktreeNote !== undefined) {
        doc.worktree_note = asTrimmed(args.worktree_note ?? args.worktreeNote);
      }

      if (Array.isArray(args.add_steps) && args.add_steps.length > 0) {
        const baseIdx = doc.steps.length;
        const added = args.add_steps.map((raw, i) => ({
          ...normalizeStepInput(raw, baseIdx + i),
          updated_at: nowIso,
        }));
        doc.steps.push(...added);
        validateStepDag(doc.steps);
        const managed = doc.steps.some(step => step.execution === "worker");
        for (const step of added) {
          if (step.write_scope?.length) scopeVersion(root, step.write_scope);
          if (managed) step.max_retries = Math.min(step.max_retries, doc.retry_limit ?? DEFAULT_MAX_RETRIES);
        }
      }

      if (stepId) {
        const step = requireRunnableStep(doc, stepId);
        if (["verifying", "dispatching", "queued", "pending", "skipped"].includes(requestedStatus) || (requestedStatus === "ready" && step.status !== "ready")) {
          rejectTransition("invalid_step_state", "Use verify_step to verify, or request an explicit user decision to skip");
        }
        if (requestedStatus === "done" && (step.gate || doc.autonomy_mode === "step_confirm" || step.verify_commands.length
            || args.gate || args.verify_commands?.length)) {
          rejectTransition("verification_required", "Verify this step before completing it");
        }
        if (requestedStatus === "done") requireSettled(step, doc.generation, args);
        if ((args.objective || args.assignee !== undefined || ["running", "failed"].includes(requestedStatus)
            || (requestedStatus === "needs_you" && (step.write_scope?.length || step.execution === "worker")))
            && pendingDeliveries(step, doc.generation).length) {
          rejectTransition("work_in_flight", "Pause the Mission or wait for the current owner before changing an assignment");
        }
        if (requestedStatus === "running") requireAvailableScope(doc, step, otherWriters(doc, step));
        if (requestedStatus) {
          step.status = requestedStatus;
          if (requestedStatus === "running" && !step.started_at) step.started_at = nowIso;
          if (["done", "skipped"].includes(requestedStatus)) {
            step.completed_at = nowIso;
            step.blocker = null;
          }
          if (requestedStatus === "needs_you") {
            const blocker = {
              kind: "manual_escalation",
              step_id: step.id,
              step_title: step.title,
              reason: asTrimmed(args.blocker_reason || args.reason || args.summary || args.notes || "Requires user decision"),
              ...(asTrimmed(args.summary) ? { summary: asTrimmed(args.summary) } : {}),
              created_at: nowIso,
            };
            step.blocker = blocker;
            doc.blocker = blocker;
          }
        }
        if (args.assignee !== undefined) step.assignee = asTrimmed(args.assignee);
        if (args.delegated_task_id !== undefined) {
          const tid = asTrimmed(args.delegated_task_id);
          if (!tid || !step.delegated_task_ids.includes(tid)) {
            rejectTransition("invalid_task_state", "Bind task IDs through delegate_task");
          }
          step.delegated_task_id = tid;
        }
        if (args.summary !== undefined) step.summary = asTrimmed(args.summary);
        if (args.notes !== undefined) step.notes = asTrimmed(args.notes);
        if (args.objective !== undefined && asTrimmed(args.objective)) step.objective = asTrimmed(args.objective);
        if (Array.isArray(args.verify_commands)) {
          const next = normalizeVerifyCommands(args.verify_commands);
          if (step.verify_commands.some((check, i) => JSON.stringify(check) !== JSON.stringify(next[i]))) {
            rejectTransition("verification_required", "Required checks can only be extended");
          }
          step.verify_commands = next;
        }
        if (args.gate !== undefined) {
          if (typeof args.gate !== "boolean") rejectTransition("invalid_arguments", "gate must be a boolean");
          if (step.gate && !args.gate) rejectTransition("approval_required", "An existing approval gate cannot be removed");
          step.gate = args.gate;
        }
        if (args.max_retries !== undefined) {
          const retries = normalizeMaxRetries(args.max_retries, step.max_retries);
          if (retries > step.max_retries) rejectTransition("approval_required", "Only a user may increase the retry budget");
          step.max_retries = retries;
        }
        step.updated_at = nowIso;
      }
    }, {
      nowIso: nowFn(), eventType: "mission.step_updated", eventMeta: { step_id: stepId, status: requestedStatus },
      afterTransition(doc, ids) { if (args.auto_wake !== false) queueReady(doc, ids); },
    });
    const dispatches = await advance(mission, context, args.auto_wake !== false);

    const digest = buildMissionDigest(mission);
    safeEmit({ type: "mission.updated", missionId: mission.id, mission: digest });

    if (mission.status === "completed") {
      try { onMissionTerminal(mission); } catch (err) { log(`onMissionTerminal error: ${err?.message || String(err)}`); }
      safeEmit({ type: "mission.completed", missionId: mission.id, mission: digest });
    } else if (mission.status === "needs_you") {
      safeEmit({ type: "mission.needs_you", missionId: mission.id, stepId, blocker: mission.blocker, mission: digest });
    }

    return {
      ok: true,
      mission,
      digest,
      ...(dispatches.length && { dispatches }),
      newly_ready: newlyReadyStepIds,
    };
  }

  async function replan(args, context) {
    const reason = asTrimmed(args.reason);
    const stepId = asTrimmed(args.step_id);
    if (!reason || !stepId || !Number.isInteger(args.expected_revision)) {
      rejectTransition("invalid_arguments", "replan requires a reason, step_id and current expected_revision");
    }
    const { mission, newlyReadyStepIds, outcome } = mutateMission(root, args.mission_id, (doc, nowIso) => {
      requireActive(doc);
      checkControl(doc, { revision: args.expected_revision });
      const change = deferChange(doc, args, nowIso);
      for (const step of doc.steps.filter(item => change.affected.includes(item.id))) hydrateDeliveries(step, doc.generation);
      const applied = applyPendingChange(doc, nowIso, startNewAttempt);
      return { eventType: applied ? "mission.replanned" : "mission.replan_pending",
        eventMeta: { step_id: stepId, reason, affected: change.affected } };
    }, {
      nowIso: nowFn(),
      afterTransition(doc, ids) { if (args.auto_wake !== false && !doc.pending_replan) queueReady(doc, ids, reason); },
    });
    const dispatches = await advance(mission, context, args.auto_wake !== false);
    const digest = buildMissionDigest(mission);
    const decision = mission.pending_replan ? "replan_pending" : "replanned";
    safeEmit({ type: "mission.updated", missionId: mission.id, mission: digest, decision, ...outcome.eventMeta });
    return { ok: true, mission, digest, decision, affected: outcome.eventMeta.affected, newly_ready: newlyReadyStepIds, dispatches };
  }

  async function resolveBlocker(args = {}) {
    const missionId = asTrimmed(args.mission_id || args.missionId);
    const action = asTrimmed(args.action).toLowerCase();
    const note = asTrimmed(args.note || args.reason || args.answer);
    const extraRetries = Math.max(1, Math.min(10, Number.parseInt(args.extra_retries ?? args.extraRetries, 10) || 2));
    if (!missionId) {
      return { ok: false, code: "invalid_arguments", error: "resolve_blocker requires mission_id" };
    }
    if (!["approve", "retry", "skip", "pause", "cancel", "note"].includes(action)) {
      return { ok: false, code: "invalid_arguments", error: `unsupported resolve_blocker action: ${action}` };
    }
    const requestedStepId = asTrimmed(args.step_id || args.stepId);
    const blockerId = asTrimmed(args.blocker_id);
    if (!requestedStepId || !blockerId) return { ok: false, code: "stale_blocker", error: "Refresh to see the current decision" };
    const decision = { stepId: requestedStepId, blockerId };
    if (action === "pause") return pause(missionId, note || "Paused from blocker resolution", decision);
    if (action === "cancel") return cancel(missionId, note || "Cancelled from blocker resolution", decision);
    if (action === "retry" && inspectWorker) {
      const current = readMission(root, missionId);
      const blocker = current && checkBlocker(current, requestedStepId, blockerId).blocker;
      const task = blocker?.kind === "delivery_uncertain" && getDelegatedTask?.(blocker.task_id);
      if (task) {
        const observation = await inspectWorker(task);
        if (observation?.pending || observation?.processing || ((observation?.active || observation?.livePid)
            && !["reported", "accepted", "rejected", "failed"].includes(task.status))) {
          rejectTransition("delivery_pending", "The original assignment may still run. Reconcile it before retrying.");
        }
      }
    }
    let resolvedStepId = "";
    const { mission, newlyReadyStepIds } = mutateMission(root, missionId, (doc, nowIso) => {
      const step = checkBlocker(doc, requestedStepId, blockerId);
      resolvedStepId = step.id;
      if (action === "note") {
        if (!note) rejectTransition("invalid_arguments", "A note cannot be empty");
        step.notes = [step.notes, `User: ${note}`].filter(Boolean).join("\n");
        step.blocker.last_note = redactSecrets(note).slice(0, 800);
        step.updated_at = nowIso;
        return;
      }
      if (step.blocker.draining) rejectTransition("verification_in_progress", "Wait for verification to finish stopping");
      const blockerKind = step.blocker?.kind || "";
      if (action === "approve" && blockerKind === "gate_approval" && step.last_verify_result?.versions?.length
          && JSON.stringify(snapshotInputs(root, doc, step)) !== JSON.stringify(step.last_verify_result.versions)) {
        rejectTransition("stale_input", "Files changed since verification. Request rework before approving.");
      }
      if (action === "approve" && ["verification_interrupted", "retries_exhausted", "delivery_uncertain"].includes(blockerKind)) {
        rejectTransition("invalid_arguments", "An interrupted or failed verification requires an explicit retry or skip");
      }
      step.blocker = null;
      doc.blocker = null;
      if (note) step.notes = step.notes ? `${step.notes}\nUser: ${note}` : `User: ${note}`;

      if (blockerKind === "owner_stalled" && action === "approve") {
        // Resume the same review or owner step. Starting another attempt
        // would discard exactly the unreviewed result the owner needs.
        step.status = step.pending_verification || step.defer_verification || step.started_at ? "running" : "ready";
        reflectTransport(step, doc.generation, nowIso);
        delete step.follow_up;
      } else if (action === "skip") {
        step.status = "skipped";
        step.completed_at = nowIso;
      } else if (action === "retry") {
        step.max_retries = Math.max((step.max_retries ?? 2), (step.retry_count || 0)) + extraRetries;
        if (step.reassignment?.needs_retry) {
          step.retry_count = (step.retry_count || 0) + 1;
          step.status = "ready";
          delete step.reassignment.needs_retry;
        } else {
          startNewAttempt(step);
        }
      } else if (action === "approve") {
        if (blockerKind === "gate_approval") {
          step.status = "done";
          step.completed_at = nowIso;
        } else {
          step.max_retries = Math.max((step.max_retries ?? 2), (step.retry_count || 0) + 1);
          startNewAttempt(step);
        }
      }
      step.updated_at = nowIso;
      if (doc.status === "needs_you") doc.status = "active";
      applyPendingChange(doc, nowIso, startNewAttempt);
    }, {
      nowIso: nowFn(), eventType: action === "note" ? "mission.note" : "mission.blocker_resolved",
      eventMeta: { action, step_id: requestedStepId, blocker_id: blockerId },
      afterTransition(doc) {
        if (action !== "note" && args.auto_wake !== false) {
          queueResume(doc, "blocker_resolved", note || `Resolved blocker on ${resolvedStepId} with action=${action}.`);
        }
      },
    });

    const digest = buildMissionDigest(mission);
    safeEmit({ type: "mission.updated", missionId: mission.id, mission: digest, resolvedStepId, action });

    if (mission.status === "completed") {
      try { onMissionTerminal(mission); } catch (err) { log(`onMissionTerminal error: ${err?.message || String(err)}`); }
      safeEmit({ type: "mission.completed", missionId: mission.id, mission: digest });
    }
    await continuations.flush(mission);

    return {
      ok: true,
      action,
      step_id: resolvedStepId,
      mission,
      digest: buildMissionDigest(mission),
      newly_ready: newlyReadyStepIds,
    };
  }

  function checkControl(doc, control) {
    if (control?.blockerId) checkBlocker(doc, control.stepId, control.blockerId);
    if (control?.revision !== undefined && (doc.revision || 0) !== control.revision) {
      rejectTransition("stale_mission", "Mission changed. Refresh before acting.");
    }
  }

  function pause(missionId, reason = "", decision = null) {
    const id = asTrimmed(missionId);
    if (!id) return { ok: false, code: "invalid_arguments", error: "pause requires mission_id" };
    const { mission } = mutateMission(root, id, (doc, nowIso) => {
      checkControl(doc, decision);
      if (doc.status === "paused") rejectTransition("invalid_mission_state", "Mission already paused");
      doc.generation = (doc.generation || 0) + 1;
      for (const step of doc.steps) {
        if (step.execution === "worker" || step.write_scope?.length) {
          const pending = pendingDeliveries(step, doc.generation - 1);
          if (pending.length) step.suspended_deliveries = pending.map(item => item.task_id);
          // A withdrawn delivery has no live writer. Keep it ready in the new
          // generation without making the original receipt executable again.
          if (step.reassignment) {
            const item = step.deliveries?.find(entry => entry.task_id === step.reassignment.task_id);
            if (item?.phase === "reassigning") item.generation = doc.generation;
          }
        }
        if (step.status === "verifying") {
          interruptVerification(step, nowIso, "Verification was paused. Review its outcome before retrying.", { draining: true });
        } else if (step.blocker) {
          step.blocker.id = randomUUID();
        }
      }
      doc.status = "paused";
      doc.paused_reason = asTrimmed(reason) || "Paused by user";
      doc.updated_at = nowIso;
    }, { nowIso: nowFn(), eventType: "mission.paused", eventMeta: { reason: asTrimmed(reason) } });
    const digest = buildMissionDigest(mission);
    safeEmit({ type: "mission.updated", missionId: mission.id, mission: digest });
    return { ok: true, mission, digest };
  }

  async function resume(missionId, note = "", { autoWake = true, revision } = {}) {
    const id = asTrimmed(missionId);
    if (!id) return { ok: false, code: "invalid_arguments", error: "resume requires mission_id" };
    const { mission } = mutateMission(root, id, (doc, nowIso) => {
      checkControl(doc, { revision });
      if (doc.status !== "paused") rejectTransition("invalid_mission_state", "Only a paused mission may be resumed");
      doc.status = "active";
      if (!autoWake) doc.coordinated = false;
      doc.paused_reason = "";
      doc.updated_at = nowIso;
      for (const step of doc.steps) {
        if (!step.suspended_deliveries?.length || step.blocker) continue;
        const unresolved = step.suspended_deliveries.filter(taskId => {
          const task = getDelegatedTask?.(taskId);
          return task?.status !== "failed" || ["missing_dispatch_receipt", "uncertain_effect"].includes(task.lastError?.code);
        });
        delete step.suspended_deliveries;
        if (!unresolved.length) {
          startNewAttempt(step);
        } else {
          step.status = "needs_you";
          step.blocker = {
            kind: "delivery_uncertain", step_id: step.id, step_title: step.title,
            reason: `Paused with an outstanding worker assignment. Check its reports, queue and files before retrying ${unresolved.join(", ")}.`,
            task_id: unresolved[0], created_at: nowIso,
          };
        }
        step.updated_at = nowIso;
      }
      applyPendingChange(doc, nowIso, startNewAttempt);
    }, {
      nowIso: nowFn(), eventType: "mission.resumed", eventMeta: { note: asTrimmed(note) },
      afterTransition(doc) { if (autoWake) queueResume(doc, "resumed", note); },
    });
    const digest = buildMissionDigest(mission);
    safeEmit({ type: "mission.updated", missionId: mission.id, mission: digest });
    await continuations.flush(mission);
    return { ok: true, mission, digest: buildMissionDigest(mission) };
  }

  function cancel(missionId, reason = "", decision = null) {
    const id = asTrimmed(missionId);
    if (!id) return { ok: false, code: "invalid_arguments", error: "cancel requires mission_id" };
    const { mission } = mutateMission(root, id, (doc, nowIso) => {
      checkControl(doc, decision);
      doc.generation = (doc.generation || 0) + 1;
      for (const step of doc.steps) {
        if (step.status === "verifying" || step.blocker?.draining) {
          step.status = "failed";
          step.last_verify_result = { attempt: step.attempt || 0, outcome: "unknown", ok: null, checked_at: nowIso, results: [] };
          delete step.verification_id;
          step.blocker = null;
        }
      }
      doc.status = "cancelled";
      doc.paused_reason = asTrimmed(reason) || "Cancelled";
      doc.completed_at = nowIso;
      doc.blocker = null;
      doc.updated_at = nowIso;
    }, { nowIso: nowFn(), eventType: "mission.cancelled", eventMeta: { reason: asTrimmed(reason) } });
    const digest = buildMissionDigest(mission);
    try { onMissionTerminal(mission); } catch (err) { log(`onMissionTerminal error: ${err?.message || String(err)}`); }
    safeEmit({ type: "mission.cancelled", missionId: mission.id, mission: digest });
    return { ok: true, mission, digest };
  }

  function findBoundTask(task, allowBlocked = false) {
    if (!task?.taskId) return null;
    const found = task.missionId && task.stepId ? null : findMissionByDelegatedTask(root, task.taskId);
    const mission = found?.mission || (task.missionId && readMission(root, task.missionId));
    const step = found?.step || mission?.steps?.find(s => s.id === task.stepId);
    if (!step || (mission.status !== "active" && !(allowBlocked && mission.status === "needs_you"))
        || (task.missionGeneration || 0) !== (mission.generation || 0)
        || (task.missionAttempt || 0) !== (step.attempt || 0)
        || step.decided_task_ids?.includes(task.taskId) || !["ready", "running", "queued", "dispatching"].includes(step.status)
        || !(step.delegated_task_ids?.includes(task.taskId) || step.delegated_task_id === task.taskId)) return null;
    return { mission, step };
  }

  function deliveryVersion(task) {
    const bound = findBoundTask(task, true);
    return bound ? scopeVersion(root, bound.step.write_scope) : "";
  }

  // Check before recording a terminal decision in the separate task journal.
  // A rejected report can always be returned for rework if it is still current.
  function validateTaskDecision(task, outcome, context) {
    try {
      const bound = findBoundTask(task);
      if (!bound) rejectTransition("stale_attempt", "This assignment is no longer active. Inspect the current Mission.");
      const { mission, step } = bound;
      if (context.sessionId && task.parentSessionId && context.sessionId !== task.parentSessionId) {
        rejectTransition("owner_required", "Review this report in the assigning session");
      }
      const item = step.deliveries?.find(entry => entry.task_id === task.taskId);
      if (item?.superseded_by || (item?.worker_id && item.worker_id !== task.workerId)) {
        rejectTransition("stale_attempt", "The current owner does not match this report");
      }
      if (outcome === "accepted" && step.write_scope?.length && !mission.pending_replan?.affected.includes(step.id)
          && (!task.submittedVersion || scopeVersion(root, step.write_scope) !== task.submittedVersion)) {
        rejectTransition("stale_delivery", "Cannot match the files to the worker report. Inspect the changes and reject or replan this step.");
      }
      return { ok: true };
    } catch (err) {
      return failure(err);
    }
  }

  async function onDelegationChanged({ task, uncertain = false } = {}) {
    if (!task?.missionId) return { matched: false };
    const bound = findBoundTask(task);
    if (!bound) return { matched: false };
    const phase = task.status;
    const unknown = uncertain || ["delivery_uncertain", "awaiting_registration"].includes(phase)
      || ["uncertain_effect", "missing_dispatch_receipt"].includes(task.lastError?.code);
    if (phase === "failed" && !unknown) {
      return onDelegatedTaskDecision({ task, outcome: "not_sent", reason: task.lastError?.error || "Message was not sent" });
    }
    const prev = bound.step.deliveries?.find(item => item.task_id === task.taskId);
    const waiting = phase === "running" && task.report?.meta?.waitingForUser === true;
    const inputChanged = prev?.phase === "running" && phase === "running" && Boolean(prev.waiting_for_user) !== waiting;
    if (!unknown && (!["queued", "delivered", "running", "reported"].includes(phase) || (prev?.phase === phase && !inputChanged))) {
      return { matched: true };
    }
    const { mission } = mutateMission(root, task.missionId, (doc, nowIso) => {
      const step = requireRunnableStep(doc, task.stepId, task.missionGeneration || 0, task.missionAttempt || 0);
      hydrateDeliveries(step, doc.generation);
      const item = step.deliveries.find(entry => entry.task_id === task.taskId);
      if (task.workerId) item.worker_id = task.workerId;
      if (unknown) {
        item.phase = "unknown";
        item.updated_at = nowIso;
        step.status = "needs_you";
        step.updated_at = nowIso;
        step.blocker = {
          kind: "delivery_uncertain", step_id: step.id, step_title: step.title, task_id: task.taskId,
          reason: `Cannot confirm whether ${task.workerId || "the worker"} received ${task.taskId}. Inspect the queue, process and workspace before allowing another attempt.`,
          excerpt: task.lastError?.error || "", created_at: nowIso,
        };
      } else if (updateTransport(item, phase, nowIso) || (inputChanged && item.phase === "running")) {
        if (waiting) item.waiting_for_user = true;
        else delete item.waiting_for_user;
        item.updated_at = nowIso;
        if (task.report?.summary) item.summary = clipExcerpt(task.report.summary, 600);
        reflectTransport(step, doc.generation, nowIso);
      }
    }, { nowIso: nowFn(), eventType: unknown ? "mission.delivery_uncertain" : "mission.delivery_changed",
      eventMeta: { step_id: task.stepId, task_id: task.taskId, phase } });
    safeEmit({ type: unknown ? "mission.needs_you" : "mission.updated", missionId: mission.id, stepId: task.stepId,
      mission: buildMissionDigest(mission), ...(unknown && { blocker: mission.blocker }) });
    return { matched: true, mission };
  }

  async function onDelegatedTaskDecision({ task, outcome, reason = "", evidence, deferStepVerify = false, context = {} } = {}) {
    const bound = findBoundTask(task);
    if (!bound || !["accepted", "rejected", "not_sent"].includes(outcome)) return { matched: false };
    const missionId = bound.mission.id;
    const stepId = bound.step.id;
    let decision = "verify";
    let change = null;
    let pending = [];
    const { mission } = mutateMission(root, missionId, (doc, nowIso) => {
      const step = requireRunnableStep(doc, stepId, task.missionGeneration || 0, task.missionAttempt || 0);
      hydrateDeliveries(step, doc.generation);
      recordTaskDecision(step, task.taskId);
      const item = step.deliveries.find(entry => entry.task_id === task.taskId);
      if (!item || item.superseded_by || item.attempt !== (step.attempt || 0) || item.generation !== (doc.generation || 0)) {
        rejectTransition("stale_attempt", "No matching active delivery on this step");
      }
      item.phase = outcome;
      if (task.submittedVersion) item.submitted_version = task.submittedVersion;
      item.reason = clipExcerpt(reason, 1200);
      item.summary = clipExcerpt(task.report?.summary, 600);
      item.evidence = (evidence || task.acceptance?.evidence || []).slice(0, 20);
      item.updated_at = nowIso;
      step.updated_at = nowIso;
      if (outcome === "accepted" && deferStepVerify) step.defer_verification = true;
      pending = pendingDeliveries(step, doc.generation).map(entry => entry.task_id);
      if (doc.pending_replan?.affected.includes(stepId)) {
        change = doc.pending_replan;
        item.phase = "superseded";
        step.status = "running";
        reflectTransport(step, doc.generation, nowIso);
        decision = applyPendingChange(doc, nowIso, startNewAttempt) ? "replanned" : "replan_pending";
      } else if (pending.length) {
        decision = "waiting_siblings";
        reflectTransport(step, doc.generation, nowIso);
      } else {
        const missing = missingDeliveries(step, doc.generation);
        if (missing.length) {
          // Each round of parallel feedback costs one attempt. A replacement
          // for one of several holes must not consume a second retry for the rest.
          if (missing.some(entry => entry.attempt === (step.attempt || 0))) step.retry_count = (step.retry_count || 0) + 1;
          if (step.retry_count > (step.max_retries ?? 2)) {
            decision = "needs_you_retries";
            step.status = "needs_you";
            step.blocker = {
              kind: "retries_exhausted", step_id: step.id, step_title: step.title,
              reason: `No retries left. ${missing.map(e => e.reason || e.task_id).join(" / ").slice(0, 1000)}`,
              retry_count: step.retry_count, max_retries: step.max_retries, created_at: nowIso,
            };
          } else {
            decision = "rework";
            startNewAttempt(step);
          }
        } else {
          step.status = "running";
          const accepted = currentDeliveries(step, doc.generation).filter(entry => entry.phase === "accepted");
          step.summary = accepted.map(entry => entry.summary || entry.reason).filter(Boolean).join("\n").slice(0, 2000);
          if (step.defer_verification) decision = "deferred_verify";
          else step.pending_verification = true;
        }
      }
      return { eventMeta: { decision, pending_task_ids: pending } };
    }, {
      nowIso: nowFn(), eventType: "mission.delivery_decided", eventMeta: { step_id: stepId, task_id: task.taskId, outcome },
      afterTransition(doc, ids) {
        if (decision === "rework") queueRework(doc, stepId);
        if (decision === "replanned" && change.auto_wake) queueReady(doc, ids, change.reason);
      },
    });
    if (decision === "verify" && !context.recovering) {
      const result = await verifyStep({ mission_id: missionId, step_id: stepId },
        { ...context, generation: task.missionGeneration || 0, attempt: task.missionAttempt || 0 });
      return { matched: true, ...result };
    }
    const dispatches = await advance(mission, context, change?.auto_wake !== false);
    const digest = buildMissionDigest(mission);
    safeEmit({ type: "mission.updated", missionId, stepId, decision, mission: digest });
    if (mission.blocker) safeEmit({ type: "mission.needs_you", missionId, stepId, blocker: mission.blocker, mission: digest });
    return { matched: true, decision, mission, digest, ...(dispatches.length && { dispatches }), ...(pending.length && { pending_task_ids: pending }),
      ...(mission.blocker && { blocker: mission.blocker }) };
  }

  // Called only by the owning daemon, never by a UI reader. A crashed
  // command may have had effects even when no receipt was written.
  function recoverInterruptedVerifications() {
    for (const item of listMissions(root, { includeCompleted: false })) {
      if (isTerminalMissionStatus(item.status) || !item.steps.some(s => s.status === "verifying" || s.blocker?.draining)) continue;
      mutateMission(root, item.id, (doc, nowIso) => {
        // Retiring verification_id fences the old command. Keep sibling
        // assignments in their original generation so their reports can close.
        for (const step of doc.steps) {
          if (step.status === "verifying" || step.blocker?.draining) {
            interruptVerification(step, nowIso, "Verification was interrupted by restart. Inspect effects before retrying.");
          }
        }
      }, { nowIso: nowFn(), eventType: "mission.verification_interrupted" });
    }
  }

  function failure(err) {
    return { ok: false, code: err?.code || "mission_error", error: err?.message || String(err) };
  }

  async function handleOperation(args = {}, context = {}) {
    const operation = asTrimmed(args.operation).toLowerCase();
    if (!operation) {
      return { ok: false, code: "invalid_arguments", error: "manage_mission requires operation" };
    }
    try {
      if (args.project_id && args.project_id !== projectId) {
        return { ok: false, code: "wrong_project", error: "Mission belongs to a different project" };
      }
      const control = { revision: args.expected_revision };
      if (operation === "create" || operation === "advance") {
        if (operation === "advance" && !args.mission_id) rejectTransition("invalid_arguments", "advance requires mission_id");
        const result = operation === "create" ? create(args, context) : get(args.mission_id);
        if (!result.ok) return result;
        requireActive(result.mission);
        const dispatches = await advance(result.mission, context, args.auto_wake !== false);
        return { ...result, digest: buildMissionDigest(result.mission), ...(dispatches.length && { dispatches }) };
      }
      if (operation === "list") return list(args);
      if (operation === "get" || operation === "status") return get(args.mission_id || args.missionId || "");
      if (operation === "replan") return await replan(args, context);
      if (operation === "update_step") return await updateStep(args, context);
      if (operation === "verify_step") return await verifyStep(args, context);
      if (operation === "pause") return pause(args.mission_id || args.missionId, args.reason, control);
      if (operation === "resume") return await resume(args.mission_id || args.missionId, args.note || args.reason, { ...control, autoWake: args.auto_wake !== false });
      if (operation === "resolve_blocker") return await resolveBlocker(args, context);
      if (operation === "cancel") return cancel(args.mission_id || args.missionId, args.reason, control);
      return { ok: false, code: "invalid_arguments", error: `unsupported manage_mission operation: ${operation}` };
    } catch (err) {
      return failure(err);
    }
  }

  function listPendingBlockers() {
    const summary = summarizeProjectMissions(root);
    return summary.blockers.map((item) => ({
      id: `mission:${projectId}:${digestKey(JSON.stringify([item.mission_id, item.step_id, item.blocker.id]))}`,
      kind: "mission_blocker",
      source: "mission",
      projectId,
      projectRoot: root,
      projectName,
      missionId: item.mission_id,
      missionTitle: item.mission_title,
      stepId: item.step_id,
      stepTitle: item.step_title,
      sessionId: item.owner_session_id,
      riskLevel: item.blocker?.kind === "retries_exhausted" ? "high" : "medium",
      toolName: "Mission Gate",
      prompt: [
        `**${item.mission_title}**${item.step_title ? ` · ${item.step_title}` : ""}`,
        item.blocker?.reason || "Mission requires your decision to continue.",
        item.blocker?.summary ? `Summary: ${String(item.blocker.summary).slice(0, 600)}` : "",
        item.blocker?.excerpt ? `\n\`\`\`\n${String(item.blocker.excerpt).slice(0, 800)}\n\`\`\`` : "",
      ].filter(Boolean).join("\n\n"),
      options: ["verification_interrupted", "retries_exhausted", "delivery_uncertain"].includes(item.blocker?.kind)
        ? [
          { key: "retry", label: item.blocker?.kind === "delivery_uncertain" ? "I checked the outcome. Retry" : "Retry (+2)" },
          { key: "skip", label: "Skip step" },
          { key: "pause", label: "Pause mission" },
        ]
        : [
          { key: "approve", label: "Approve & continue" },
          { key: "retry", label: "Request rework" },
          { key: "pause", label: "Pause mission" },
        ],
      allowFreeChat: true,
      createdAt: item.blocker?.created_at || item.updated_at || "",
      blocker: item.blocker,
    }));
  }

  const recovery = createMissionRecovery({ root, getDelegatedTask, inspectWorker, nowFn, log, safeEmit, continuations,
    onDelegationChanged, onDelegatedTaskDecision, onWithdraw, hydrateDeliveries, startNewAttempt });

  return Object.freeze({
    projectRoot: root,
    reconcile: recovery.reconcile,
    awaitingWorkerReports: recovery.awaitingWorkerReports,
    isWithdrawn(task) {
      const step = readMission(root, task.missionId)?.steps.find(item => item.id === task.stepId);
      return step?.deliveries?.find(item => item.task_id === task.taskId)?.withdrawals?.some(
        entry => entry.worker_id === task.workerId && entry.attempt === task.missionAttempt
      ) || false;
    },
    async ownerSettled({ sessionId, taskRunId, missionId, busy }) {
      if (busy) return;
      for (const doc of listMissions(root, { status: "active" })) {
        if (doc.owner_session_id === sessionId && (doc.id === missionId || (taskRunId && doc.owner_task_run_id === taskRunId))) {
          await recovery.followUp(doc.id, { sessionId });
        }
      }
    },
    create,
    list,
    get,
    updateStep,
    replan,
    verifyStep,
    resolveBlocker,
    pause,
    resume,
    cancel,
    linkDelegatedTask,
    reserveDelegation,
    deliveryVersion,
    validateTaskDecision,
    onDelegationChanged,
    checkDelegation,
    recoverInterruptedVerifications,
    flushContinuations: continuations.flush,
    onDelegatedTaskDecision,
    handleOperation,
    listPendingBlockers,
    hasActiveMissions: () => storeHasActiveMissions(root),
    getActiveContextDigest: (opts) => buildActiveMissionsContext(listMissions(root, { includeCompleted: false }), opts),
    findActiveMissionsByGroup: (groupId) => findActiveMissionsByGroup(root, groupId),
    summarize: (opts) => summarizeProjectMissions(root, opts),
  });
}

module.exports = {
  createMissionEngine,
  buildStepReadyWakePrompt,
  buildReworkWakePrompt,
  buildResumeWakePrompt,
};
