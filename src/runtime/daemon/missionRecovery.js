"use strict";

const { buildMissionDigest, listMissions, readMission, mutateMission } = require("../../coordination/missions");
const { pendingDeliveries } = require("../../coordination/missions/deliveries");
const { scheduleContinuation } = require("../../coordination/missions/continuations");
const { requireCapacity } = require("../../coordination/missions/plan");
const { applyPendingChange } = require("../../coordination/missions/replan");
const { queueReady } = require("./missionContinuations");
const { snapshotInputs } = require("../../coordination/missions/versions");

const STALE_AFTER_MS = 120000;

function ownerAction(doc) {
  for (const step of doc.steps) {
    const pending = pendingDeliveries(step, doc.generation);
    const report = pending.find(item => item.phase === "reported");
    if (report) return { step, key: report.task_id, action: `Review ${report.task_id} with read_task_reports and accept_task.` };
    if (doc.pending_replan?.affected.includes(step.id)) continue;
    if (step.status === "running" && !pending.length && (step.pending_verification || step.defer_verification || !step.delegated_task_id)) {
      return { step, key: "owner", action: "Check the current workspace and finish the owner work before verifying." };
    }
    if (step.status !== "ready") continue;
    if (step.execution === "worker") {
      try { requireCapacity(doc, step); } catch { continue; }
    }
    return { step, key: "ready", action: step.execution === "worker"
      ? "Use manage_mission(advance) to dispatch eligible work. Inspect dispatches for conflicts and permission limits."
      : "Complete the ready step and verify its acceptance criteria in the actual workspace." };
  }
  return null;
}

function createMissionRecovery({ root, getDelegatedTask, inspectWorker, nowFn, log, safeEmit, continuations,
  onDelegationChanged, onDelegatedTaskDecision, onWithdraw, hydrateDeliveries, startNewAttempt }) {

  function transfer(candidate, step, item, task, observation) {
    if (step.execution !== "worker" || !candidate.coordinated || !observation.withdraw || !item.versions
        || task.status !== "queued" || item.phase !== "queued" || task.report || task.reportIds?.length
        || task.parentSessionId !== candidate.owner_session_id || item.worker_id !== task.workerId
        || item.execution_id
        || pendingDeliveries(step, candidate.generation).length !== 1) return false;

    return observation.withdraw(agent => {
      const latest = getDelegatedTask(task.taskId);
      if (latest?.status !== "queued" || latest.workerId !== task.workerId || latest.report || latest.reportIds?.length
          || latest.dispatchReceipt?.receipt?.seq !== task.dispatchReceipt?.receipt?.seq) return false;
      let planChange;
      const { mission } = mutateMission(root, candidate.id, (draft, now) => {
        if (draft.status !== "active" || draft.revision !== candidate.revision) {
          throw Object.assign(new Error("Assignment changed during handoff"), { code: "stale_mission" });
        }
        const target = draft.steps.find(s => s.id === step.id);
        const delivery = target.deliveries.find(entry => entry.task_id === task.taskId);
        if (JSON.stringify(snapshotInputs(root, draft, target)) !== JSON.stringify(delivery.versions)) {
          throw Object.assign(new Error("Assigned files changed since dispatch"), { code: "stale_input" });
        }
        const assignment = {
          task_id: task.taskId, worker_id: task.workerId, agent, attempt: delivery.attempt, generation: delivery.generation,
          versions: delivery.versions, withdrawn_at: now, seq: task.dispatchReceipt.receipt.seq,
          reason: "Worker exited before claiming the queued assignment. Original delivery withdrawn.",
        };
        delivery.withdrawals = [...(delivery.withdrawals || []), { worker_id: task.workerId, attempt: assignment.attempt, at: now }];
        if (draft.pending_replan?.affected.includes(step.id)) {
          // The pending contract replaces this objective. Retire its old
          // message without issuing the obsolete assignment to another worker.
          planChange = draft.pending_replan;
          delivery.phase = "superseded";
          delivery.updated_at = now;
          target.status = "ready";
          target.assignee = "";
          target.updated_at = now;
          (target.decided_task_ids ||= []).push(task.taskId);
          applyPendingChange(draft, now, startNewAttempt);
          return;
        }
        startNewAttempt(target);
        if ((target.retry_count || 0) >= (target.max_retries ?? 2)) {
          target.status = "needs_you";
          target.blocker = { kind: "retries_exhausted", step_id: target.id, step_title: target.title,
            task_id: task.taskId, created_at: now, retry_count: target.retry_count, max_retries: target.max_retries,
            reason: `${task.workerId} exited before starting. The queued message was withdrawn. No automatic retries remain.` };
          assignment.needs_retry = true;
        } else {
          target.retry_count = (target.retry_count || 0) + 1;
        }
        target.reassignment = assignment;
        target.assignee = "";
        target.updated_at = now;
        target.delegated_task_id = task.taskId;
        delivery.phase = "reassigning";
        delivery.attempt = target.attempt;
        delivery.worker_id = "";
        delivery.updated_at = now;
      }, { nowIso: nowFn(), eventType: "mission.delivery_withdrawn",
        eventMeta: { step_id: step.id, task_id: task.taskId, worker_id: task.workerId },
        afterTransition(draft, newlyReady) {
          if (planChange) {
            if (!draft.pending_replan && planChange.auto_wake) queueReady(draft, newlyReady, planChange.reason);
            return;
          }
          scheduleContinuation(draft, { kind: "handoff", stepId: step.id,
            text: `[Mission handoff · ${candidate.id} · ${step.id}] ${task.workerId} exited before claiming ${task.taskId}. The original message was withdrawn. Inspect the latest Mission and use manage_mission(operation=advance) to resume the same task. Preserve accepted work.` });
        } });
      return mission;
    });
  }

  function hold(doc, step, kind, reason, taskId = "") {
    const { mission } = mutateMission(root, doc.id, (draft, nowIso) => {
      if (draft.status !== "active" || draft.revision !== doc.revision) {
        throw Object.assign(new Error("Mission changed during reconciliation"), { code: "stale_mission" });
      }
      const target = draft.steps.find(s => s.id === step.id);
      target.status = "needs_you";
      target.updated_at = nowIso;
      target.blocker = { kind, step_id: target.id, step_title: target.title, reason, created_at: nowIso,
        ...(taskId && { task_id: taskId }) };
    }, { eventType: "mission.reconciliation_required", eventMeta: { kind, step_id: step.id }, nowIso: nowFn() });
    safeEmit({ type: "mission.needs_you", missionId: doc.id, stepId: step.id, blocker: mission.blocker, mission: buildMissionDigest(mission) });
  }

  // Only on owner settlement or startup, never on a periodic model-driven loop.
  async function followUp(id, { sessionId, busy = false } = {}) {
    const doc = readMission(root, id);
    if (!doc?.coordinated || doc.status !== "active" || busy || (sessionId && sessionId !== doc.owner_session_id)
        || doc.continuations?.length) return;
    const next = ownerAction(doc);
    if (!next) return;
    const { step, action, key } = next;
    const marker = [doc.generation, step.attempt, key].join("/");
    if (step.follow_up === marker) {
      hold(doc, step, "owner_stalled", `No progress on “${step.title}” after automatic follow-up. ${action} Review the last controller response and supply missing guidance or retry.`);
      return;
    }
    const { mission } = mutateMission(root, doc.id, draft => {
      if (draft.status !== "active" || draft.revision !== doc.revision) throw new Error("Owner action changed");
      draft.steps.find(item => item.id === step.id).follow_up = marker;
    }, { eventType: "mission.owner_follow_up", eventMeta: { step_id: step.id }, nowIso: nowFn(),
      afterTransition(draft) {
        scheduleContinuation(draft, { kind: "follow_up", stepId: step.id, allowRunning: true,
          text: `[Mission follow-up · ${doc.id} · ${step.id}] ${doc.title}\n${action}\nInspect the latest plan first. Preserve accepted work. Do not repeat a side effect with an uncertain outcome.` });
      } });
    await continuations.flush(mission);
  }

  async function reconcile({ startup = false, ownerBusy = () => true } = {}) {
    for (const candidate of listMissions(root, { status: "active" })) {
      try {
        const id = candidate.id;
        let needsOwner = false;
        let sentWake = false;
        for (const step of candidate.steps) {
          if (!["dispatching", "queued", "running"].includes(step.status)) continue;
          hydrateDeliveries(step, candidate.generation);
          for (const item of pendingDeliveries(step, candidate.generation)) {
            const task = getDelegatedTask?.(item.task_id);
            if (!task || task.missionId !== id || task.stepId !== step.id
                || (task.missionGeneration || 0) !== (candidate.generation || 0)
                || (task.missionAttempt || 0) !== (step.attempt || 0)) {
              if (getDelegatedTask) hold(candidate, step, "delivery_uncertain", `Cannot match the stored receipt for ${item.task_id}. Inspect the original queue and workspace before retrying.`, item.task_id);
              break;
            }
            if (["accepted", "rejected"].includes(task.status) && task.acceptance) {
              const result = await onDelegatedTaskDecision({ task, ...task.acceptance, context: { recovering: true } });
              if (["verify", "deferred_verify"].includes(result.decision)) needsOwner = true;
              if (["rework", "replanned"].includes(result.decision)) sentWake = true;
              continue;
            }
            const startPending = item.execution_id && item.phase === "running" && ["queued", "delivered"].includes(task.status);
            const inputChanged = item.phase === "running" && task.status === "running"
              && Boolean(item.waiting_for_user) !== (task.report?.meta?.waitingForUser === true);
            if (["failed", "delivery_uncertain", "awaiting_registration"].includes(task.status)
                || inputChanged || (!startPending && item.phase !== task.status)) {
              const result = await onDelegationChanged({ task });
              if (result.decision === "rework") sentWake = true;
              continue;
            }
            if (!inspectWorker || !["queued", "delivered", "running"].includes(task.status)) continue;
            const recent = Date.parse(nowFn()) - Date.parse(task.updatedAt || task.queuedAt || task.createdAt) < STALE_AFTER_MS;
            // A dead process with an exact, unclaimed receipt is actionable
            // immediately. Slow work and transient registration gaps are not.
            if (recent && (task.status !== "queued" || step.execution !== "worker" || item.execution_id)) continue;
            const observation = await inspectWorker(task, { recent });
            if (!observation || observation.active !== false || (recent && !observation.withdraw)) continue;
            const current = readMission(root, id);
            if (current?.status !== "active" || current.revision !== candidate.revision || getDelegatedTask(item.task_id)?.status !== task.status) continue;
            let note = item.execution_id ? " Execution had already started." : "";
            if (observation.livePid) note += " The recorded process is still alive.";
            if (observation.processing) note += " The worker has an in-flight queue claim.";
            if ((step.retry_count || 0) >= (step.max_retries ?? 2)) note += " No automatic retries remain.";
            try {
              const transferred = transfer(current, step, item, task, observation);
              if (transferred) {
                onWithdraw?.(task);
                safeEmit({ type: transferred.blocker ? "mission.needs_you" : "mission.updated", missionId: id,
                  stepId: step.id, mission: buildMissionDigest(transferred), ...(transferred.blocker && { blocker: transferred.blocker }) });
                sentWake = true;
                break;
              }
            } catch (err) {
              if (err.code === "stale_mission") break;
              note += ` Unable to confirm safe handoff: ${err.message}.`;
            }
            try {
              if (item.versions?.length) {
                note += JSON.stringify(snapshotInputs(root, current, step)) === JSON.stringify(item.versions)
                  ? " Tracked files still match the dispatch snapshot. Other effects are unknown."
                  : " Assigned files changed since dispatch. Review the diff.";
              }
            } catch {
              note += " Cannot verify the assigned files and upstream versions.";
            }
            hold(current, step, "delivery_uncertain",
              `${task.workerId} is offline. Task ${task.taskId} is ${observation.pending ? "still in its queue" : "not confirmed finished"}.${note} Reconcile effects before another writer starts.`, task.taskId);
            break;
          }
        }
        const current = readMission(root, id);
        if (current?.status !== "active") continue;
        if (current.continuations?.length) await continuations.flush(current, { force: startup });
        else if (!sentWake && (startup || needsOwner)) await followUp(id, { busy: ownerBusy(current.owner_session_id) });
      } catch (err) {
        log(`Mission reconciliation ${candidate.id}: ${err.message}`);
      }
    }
  }
  function awaitingWorkerReports(id, sessionId) {
    const doc = readMission(root, id);
    if (!doc?.coordinated || doc.status !== "active" || doc.owner_session_id !== sessionId
        || doc.pending_replan || doc.continuations?.length || ownerAction(doc)) return false;
    const live = doc.steps.filter(step => !["done", "skipped", "pending"].includes(step.status));
    return live.length > 0 && live.every(step => {
      if (step.execution !== "worker" || !["queued", "running"].includes(step.status)) return false;
      const pending = pendingDeliveries(step, doc.generation);
      return pending.length && pending.every(entry => {
        const task = getDelegatedTask?.(entry.task_id);
        return task?.missionId === doc.id && task.stepId === step.id && task.parentSessionId === sessionId
          && task.workerId === entry.worker_id && task.missionGeneration === entry.generation && task.missionAttempt === entry.attempt
          && !task.report?.meta?.waitingForUser && ["queued", "delivered", "running"].includes(task.status);
      });
    });
  }
  return { reconcile, followUp, awaitingWorkerReports };
}

module.exports = { createMissionRecovery, ownerAction };
