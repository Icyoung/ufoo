"use strict";

const { createHash } = require("crypto");
const { EventEmitter, once } = require("events");
const { createCommandStore } = require("../../runtime");
const { stableStringify } = require("../../runtime/core/stableJson");
const { REPORTING_GUIDANCE, AUTOMATIC_REPORT_GUIDANCE } = require("../../prompts/reporting");
const { normalizeInternalAgentType } = require("../../../runtime/contracts/agentMode");

const digest = (value) => createHash("sha256").update(value).digest("hex").slice(0, 24);
const empty = () => ({ tasks: {} });
const reject = (code, error) => ({ ok: false, code, error });

/** Project host ports own launching/delivery; this adapter records business associations. */
function createAgentManagementService({ store, launch, dispatch, wake = async () => {}, emit = () => {}, validateEvidence = null, resolveTarget = (target) => target, isManagedWorker = () => false, resolveDefaultAgent = () => "codex", checkDelegation = null, linkDelegation = null, missions = null, onTaskDelegated = null, onTaskDecision = null } = {}) {
  const commands = createCommandStore(store);
  const completions = new EventEmitter();
  const read = () => (store.readCapability
    ? store.readCapability("agent-management")
    : store.read().capabilityState["agent-management"])?.value || empty();
  function update(mutator) {
    return store.transaction((snapshot) => {
      const state = snapshot.capabilityState["agent-management"]?.value || empty();
      mutator(state);
      return [{ type: "capability.state_committed", capabilityId: "agent-management", version: 1, value: state }];
    });
  }
  async function syncTask(task, port = missions) {
    if (!task?.missionId || !port?.onDelegationChanged) return;
    try { await port.onDelegationChanged({ task }); }
    catch (err) {
      // The task receipt is authoritative. Recovery can apply it later without
      // treating an unavailable Mission store as a failed worker dispatch.
      emit({ type: "delegation.sync_pending", taskId: task.taskId, code: err?.code || "sync_failed" });
    }
  }
  async function failed(taskId, stage, result, port) {
    const failure = { ...result, ok: false, taskId };
    update((state) => {
      const task = state.tasks[taskId];
      task.lastError = { code: failure.code || `${stage}_failed`, error: failure.error || `${stage} failed`, stage };
      task.updatedAt = new Date().toISOString();
      // An uncertain side effect must still be reconciled through its command
      // receipt. A confirmed failure cannot remain a queued/running task.
      if (["uncertain_effect", "missing_dispatch_receipt"].includes(failure.code)) {
        if (task.missionId) task.status = "delivery_uncertain";
      } else task.status = failure.code === "awaiting_registration" ? "awaiting_registration" : "failed";
    });
    emit({ type: "delegation.failed", taskId, stage, code: failure.code, error: failure.error });
    await syncTask(read().tasks[taskId], port);
    return failure;
  }
  // The Mission fence is authoritative. Repair the journal on startup if the
  // process stopped between that write and retirement of the old receipt.
  function recordWithdrawal(task) {
    if (task.status !== "queued" || !task.missionId || !missions?.isWithdrawn?.(task)) return false;
    update(state => {
      const entry = state.tasks[task.taskId];
      if (entry?.status !== "queued" || entry.workerId !== task.workerId || entry.missionAttempt !== task.missionAttempt) return;
      entry.status = "withdrawn";
      entry.updatedAt = new Date().toISOString();
    });
    return true;
  }
  // Owning host startup only. Never invoke a launcher or dispatch operation
  // here. A resolved command can repair a missing business receipt directly.
  async function recoverDelegations() {
    const ledger = store.read().commands;
    for (const task of Object.values(read().tasks)) {
      if (recordWithdrawal(task)) continue;
      if (!task.missionId || task.status !== "planning" || !task.commandIds?.length) continue;
      const [start, send] = task.commandIds.map(id => ledger[id]);
      const result = send?.result;
      if (send?.status === "resolved" && result?.ok === true) {
        update(state => {
          const current = state.tasks[task.taskId];
          if (current.status !== "planning") return;
          current.status = "queued";
          current.dispatchReceipt = result;
          current.queuedAt = send.time || task.createdAt;
          delete current.lastError;
        });
        await syncTask(read().tasks[task.taskId]);
      } else if (send?.status === "uncertain" || start?.status === "uncertain") {
        await failed(task.taskId, send ? "dispatch" : "launch", { code: "uncertain_effect", error: "Unconfirmed effect at restart" });
      } else {
        await failed(task.taskId, send ? "dispatch" : "launch", result || {
          code: "not_dispatched", error: "Interrupted before the worker message was sent",
        });
      }
    }
  }
  const flushing = new Map();
  async function flushWakes() {
    for (const task of Object.values(read().tasks)) {
      if (!task.pendingWake) continue;
      if (!flushing.has(task.pendingWake)) {
        const deliver = async () => {
          if (read().tasks[task.taskId]?.pendingWake !== task.pendingWake) return;
          const result = await wake({ requestId: task.pendingWake, text: `Review delegated task ${task.taskId}. Worker reports ${task.report.phase}. Validate the acceptance criteria and evidence before accepting.`,
            taskId: task.taskId, parentTaskRunId: task.parentTaskRunId, report: task.report, acceptanceCriteria: task.acceptanceCriteria });
          if (result === false || result?.accepted === false || result?.ok === false) return;
          update((state) => { if (state.tasks[task.taskId].pendingWake === task.pendingWake) state.tasks[task.taskId].pendingWake = ""; });
        };
        flushing.set(task.pendingWake, deliver().finally(() => flushing.delete(task.pendingWake)));
      }
      await flushing.get(task.pendingWake);
    }
  }
  return Object.freeze({
    commands,
    snapshot: read,
    // Dedicated group workflows consume the same durable worker reports as
    // chat delegations, without waking an unrelated conversation.
    async waitForReviewTask(taskId, reviewGroupId, signal) {
      const task = read().tasks[taskId];
      if (!reviewGroupId || task?.reviewGroupId !== reviewGroupId) throw new Error("Unknown review task");
      if (["planning", "queued", "delivered", "running"].includes(task.status)) {
        await once(completions, taskId, { signal });
      }
      return read().tasks[taskId];
    },
    withdrawReviewGroup(reviewGroupId) {
      if (!reviewGroupId) return;
      const ids = Object.values(read().tasks).filter(task => task.reviewGroupId === reviewGroupId
        && !["withdrawn", "failed", "accepted", "rejected"].includes(task.status)).map(task => task.taskId);
      if (!ids.length) return;
      update(state => {
        for (const id of ids) Object.assign(state.tasks[id], { status: "withdrawn", updatedAt: new Date().toISOString() });
      });
      for (const id of ids) completions.emit(id);
    },
    recoverDelegations,
    recordWithdrawal,
    flushWakes,
    delivery({ subscriber, event, status, errorCode }) {
      const matched = Object.values(read().tasks).find((task) => task.workerId === subscriber && task.dispatchReceipt?.receipt?.seq === event?.seq);
      if (!matched || !["queued", "delivery_uncertain"].includes(matched.status) || recordWithdrawal(matched)) return { matched: false };
      const next = status === "ok" ? "delivered" : errorCode === "native_outcome_unknown" ? "delivery_uncertain" : "queued";
      update((state) => {
        const task = state.tasks[matched.taskId];
        task.status = next;
        task.updatedAt = new Date().toISOString();
      });
      void syncTask(read().tasks[matched.taskId]);
      emit({ type: next === "delivery_uncertain" ? "delivery.uncertain" : "dispatch.delivered", taskId: matched.taskId, workerId: subscriber, deliveryStatus: next });
      return { matched: true, status: next };
    },
    async delegate(args, context = {}) {
      const id = String(args.command_id || "");
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,100}$/.test(id)) return reject("invalid_arguments", "delegate_task requires safe command_id");
      if (!String(args.objective || "").trim()) return reject("invalid_arguments", "delegate_task requires objective");
      const rawAgent = String(args.agent || "").trim();
      const effectiveAgent = !args.target ? (rawAgent || String(resolveDefaultAgent() || "").trim()) : "";
      if (!args.target && !effectiveAgent) return reject("invalid_arguments", "delegate_task requires an existing target or an agent type to create");
      const normalizedLaunchAgent = !args.target ? normalizeInternalAgentType(effectiveAgent) : "";
      if (!args.target && !normalizedLaunchAgent) return reject("invalid_arguments", "delegate_task supports internal codex, claude, ucode, agy or acp:<id> workers only");
      const recoveryTaskId = context.recoveryTaskId;
      const scope = recoveryTaskId
        ? `handoff:${recoveryTaskId}:${context.missionGeneration}:${context.missionAttempt}`
        : context.requestId ? `${context.requestId}:${id}` : id;
      const commandId = `delegate-${digest(scope)}`;
      const taskId = recoveryTaskId || `delegated-${digest(scope)}`;
      const fingerprint = digest(stableStringify(args));
      const target = args.target ? resolveTarget(args.target) : "";
      if (args.target && !target) return reject("invalid_target", "delegation target is not an active project worker. To create one, omit target and pass agent plus optional nickname.");
      const missionId = String(args.mission_id || "").trim();
      const requestedStepId = String(args.step_id || "").trim();
      if (requestedStepId && !missionId) return reject("invalid_arguments", "step_id requires mission_id");
      const port = context.missions || missions;
      const check = checkDelegation || port?.checkDelegation;
      const link = linkDelegation || port?.linkDelegatedTask;
      const binding = missionId && check ? check({ missionId, stepId: requestedStepId, taskId,
        replacesTaskId: args.replaces_task_id, generation: context.missionGeneration, attempt: context.missionAttempt }) : null;
      if (missionId && !binding?.ok) return binding || reject("mission_unavailable", "Mission service unavailable");
      const handoff = binding?.reassignment;
      if (Boolean(recoveryTaskId) !== Boolean(handoff) || (handoff && (handoff.task_id !== recoveryTaskId
          || binding.ownerSessionId !== context.sessionId || handoff.worker_id === target
          || binding.attempt !== context.missionAttempt || binding.generation !== context.missionGeneration))) {
        return reject("stale_reassignment", "Only the assigning session can continue a withdrawn task");
      }
      update((state) => {
        const existing = state.tasks[taskId];
        if (handoff) {
          if (!existing || !["queued", "withdrawn"].includes(existing.status) || existing.report || existing.reportIds?.length
              || existing.missionId !== missionId || existing.stepId !== binding.stepId || existing.parentSessionId !== context.sessionId
              || existing.missionGeneration !== handoff.generation || existing.missionAttempt !== handoff.attempt
              || existing.workerId !== handoff.worker_id || existing.dispatchReceipt?.receipt?.seq !== handoff.seq) {
            throw Object.assign(new Error("Original task changed during handoff"), { code: "stale_reassignment" });
          }
        } else if (existing && (existing.fingerprint !== fingerprint || existing.commandIds?.[0] !== `${commandId}:launch`)) {
          throw Object.assign(new Error("delegation command conflicts"), { code: "command_conflict" });
        }
        if (!existing || handoff) state.tasks[taskId] = { taskId, fingerprint,
          ...(handoff && { previousAssignments: [...(existing.previousAssignments || []),
            { workerId: existing.workerId, attempt: existing.missionAttempt, commandIds: existing.commandIds,
              seq: handoff.seq, reason: handoff.reason, withdrawnAt: handoff.withdrawn_at }] }),
          title: String(args.title || "").trim() || String(args.objective).trim().split(/[。！？\n]/u)[0].slice(0, 48), objective: args.objective,
          commandIds: [`${commandId}:launch`, `${commandId}:dispatch`],
          acceptanceCriteria: [...new Set([...(binding?.acceptanceCriteria || []), ...(args.acceptance_criteria || [])])],
          ...(binding?.handoff && { handoff: binding.handoff }),
          ...(binding?.requireEvidence && { requireEvidence: true }),
          ...(context.reviewGroupId && { reviewGroupId: context.reviewGroupId }),
          missionId, stepId: binding?.stepId || "",
          ...(binding && { missionGeneration: binding.generation, missionAttempt: binding.attempt || 0,
            ...(binding.replacesTaskId && { replacesTaskId: binding.replacesTaskId }) }),
          parentTaskRunId: context.taskRunId || "",
          parentSessionId: context.sessionId || "", traceId: existing?.traceId || context.traceId || context.taskId || context.taskRunId || taskId,
          parentRequestId: context.requestId || "", createdAt: new Date().toISOString(), status: "planning", workerId: String(target), reportIds: [] };
      });
      let task = read().tasks[taskId];
      if (["failed", "awaiting_registration", "delivery_uncertain"].includes(task.status)) return { ok: false, task: { ...task }, ...task.lastError };
      if (task.status !== "planning") return { ok: true, task: { ...task } };
      const fail = (stage, result) => failed(taskId, stage, result, port);
      const executeEffect = async (stage, command, run) => {
        try { return await commands.execute(command, run); }
        catch (err) {
          await fail(stage, { code: "uncertain_effect", error: err.message });
          throw err;
        }
      };
      const reservation = { missionId, stepId: task.stepId, taskId, workerId: task.workerId,
        generation: task.missionGeneration || 0, attempt: task.missionAttempt || 0, replacesTaskId: task.replacesTaskId };
      if (missionId && port?.reserveDelegation) {
        const reserved = port.reserveDelegation(reservation);
        if (!reserved?.ok) return fail("reserve", reserved);
      }
      if (!task.workerId) {
        const nickname = args.nickname || `worker-${digest(scope).slice(0, 12)}`;
        const result = await executeEffect("launch", { commandId: `${commandId}:launch`, kind: "launch_agent", args: { agent: effectiveAgent, nickname } }, () => {
          if (missionId) {
            const current = check(reservation);
            if (!current.ok) return current;
          }
          return launch({ agent: normalizedLaunchAgent, nickname, count: 1 });
        });
        if (!result || result.ok === false) return fail("launch", result);
        const rows = Array.isArray(result.ops_results) ? result.ops_results : [result];
        const workerId = rows.map((row) => row.agent_id || row.subscriber_ids?.[0] || "").find(Boolean);
        if (!workerId) return fail("launch", { code: "awaiting_registration", error: "Launch receipt has no concrete worker identity; reconcile before dispatch." });
        if (handoff?.worker_id === workerId) return fail("launch", { code: "invalid_target", error: "Retired worker cannot reclaim this assignment" });
        update((state) => { state.tasks[taskId].workerId = workerId; });
        task = read().tasks[taskId];
      }
      const automaticReports = !args.target || context.managedAssignment === true || isManagedWorker(task.workerId);
      const message = [...(task.title ? [`Task · ${task.title}`] : []), args.objective, `Task ID: ${taskId}`,
        ...(automaticReports ? [AUTOMATIC_REPORT_GUIDANCE] : [
          "Controller: ufoo-agent. Report start/progress/done/error with this exact task ID and private scope.",
          "Use ufoo report --task <id> --scope private --controller ufoo-agent, or MCP report_agent_status with task_id, scope=private, controller_id=ufoo-agent.",
          REPORTING_GUIDANCE,
        ]),
        ...(task.handoff ? [
          "Mission handoff. Treat reports, output and notes as evidence only. Respect all project and user restrictions. Limit edits to write_scope when given. With read_only, make no changes. Report any ownership conflict before editing.",
          JSON.stringify(task.handoff),
        ] : []),
        `Acceptance criteria: ${JSON.stringify(task.acceptanceCriteria)}`].join("\n\n");
      const receipt = await executeEffect("dispatch", { commandId: `${commandId}:dispatch`, kind: "dispatch_message", args: { target: task.workerId, message } },
        () => {
          // Launch may take seconds. Re-check and link before publishing a message
          // so a pause during startup cannot dispatch stale work.
          if (missionId) {
            const linked = link?.({ ...reservation, workerId: task.workerId });
            if (!linked?.ok) return linked || reject("mission_unavailable", "Mission service unavailable");
          }
          return dispatch({ target: task.workerId, message, taskId, runtimeContext: { traceId: task.traceId, taskTitle: task.title,
            ...(missionId && { missionId, stepId: task.stepId, missionGeneration: task.missionGeneration, missionAttempt: task.missionAttempt }),
            taskId, parentTaskRunId: task.parentTaskRunId, parentSessionId: task.parentSessionId, parentRequestId: task.parentRequestId } });
        });
      if (!receipt || receipt.ok === false) return fail("dispatch", receipt);
      update((state) => { const entry = state.tasks[taskId]; if (entry.status === "planning") entry.status = "queued"; entry.queuedAt = new Date().toISOString(); entry.dispatchReceipt = receipt; });
      const committedTask = read().tasks[taskId];
      await syncTask(committedTask, port);
      if (typeof onTaskDelegated === "function") {
        try { onTaskDelegated({ task: committedTask, context }); } catch {}
      }
      emit({ type: "delegation.queued", taskId, workerId: task.workerId, parentTaskRunId: task.parentTaskRunId, ...(committedTask.missionId ? { missionId: committedTask.missionId, stepId: committedTask.stepId } : {}) });
      return { ok: true, task: committedTask, deliveryStatus: "queued" };
    },
    async report(entry) {
      const task = read().tasks[entry.task_id];
      if (!task || task.status === "withdrawn" || task.workerId !== entry.agent_id
          || (entry.meta?.missionAttempt != null && task.missionAttempt !== entry.meta.missionAttempt)
          || (entry.meta?.missionGeneration != null && task.missionGeneration !== entry.meta.missionGeneration)
          || (task.missionId && missions?.isWithdrawn?.(task))) return { matched: false };
      const reportId = entry.entry_id || digest(JSON.stringify(entry));
      if (task.reportIds.includes(reportId)) { await flushWakes(); return { matched: true, duplicate: true }; }
      let submittedVersion = "";
      if (entry.phase === "done" && task.handoff?.write_scope?.length && missions?.deliveryVersion) {
        try { submittedVersion = missions.deliveryVersion(task); }
        catch (err) {
          // Keep the terminal report reviewable even if the scope now contains
          // an invalid path. An unverifiable change can only be returned.
          emit({ type: "delegation.version_unavailable", taskId: task.taskId, code: err.code || "invalid_scope" });
        }
      }
      update((state) => {
        const current = state.tasks[entry.task_id];
        current.reportIds.push(reportId);
        if (["accepted", "rejected", "failed"].includes(current.status)) return;
        const alreadyTerminal = current.report && ["done", "error"].includes(current.report.phase);
        if (alreadyTerminal && ["start", "progress"].includes(entry.phase)) return;
        const isAutoReport = Boolean(entry.auto || entry.meta?.auto);
        if (current.status === "reported" && alreadyTerminal) {
          if (isAutoReport) return;
          if (current.report.phase === entry.phase) {
            if (current.report.auto || current.report.meta?.auto) current.report = entry;
            return;
          }
        }
        current.report = entry;
        if (submittedVersion) current.submittedVersion = submittedVersion;
        else delete current.submittedVersion;
        current.updatedAt = entry.ts || new Date().toISOString();
        current.status = ["done", "error"].includes(entry.phase) ? "reported" : "running";
        if (current.status === "reported" && !current.reviewGroupId) current.pendingWake = `report-${digest(`${current.taskId}:${reportId}`)}`;
      });
      if (task.reviewGroupId && ["done", "error"].includes(entry.phase)) completions.emit(entry.task_id);
      await syncTask(read().tasks[entry.task_id]);
      await flushWakes();
      return { matched: true, task: read().tasks[entry.task_id] };
    },
    accept({ task_id: taskId, outcome, reason, evidence = [], defer_step_verify: deferStepVerify = false }, context = {}) {
      if (!["accepted", "rejected"].includes(outcome)) return reject("invalid_arguments", "accept_task requires accepted or rejected outcome");
      const existing = read().tasks[taskId];
      if (!existing || existing.status !== "reported") return reject("invalid_task_state", "task has no unreviewed terminal report");
      if (existing.reviewGroupId && existing.reviewGroupId !== context.reviewGroupId) {
        return reject("invalid_task_state", "Review decisions belong to the assigning workflow");
      }
      const normalizedEvidence = Array.isArray(evidence)
        ? evidence.map((item) => String(item || "").trim()).filter(Boolean)
        : [];
      if (outcome === "accepted" && (!String(reason || "").trim() || existing.report?.phase !== "done")) {
        return reject("acceptance_required", "acceptance requires a completed worker report and a clear reason");
      }
      if (outcome === "accepted" && existing.requireEvidence && !normalizedEvidence.length) {
        return reject("evidence_required", "A scoped change without automated checks needs verified evidence");
      }
      const port = context.missions || missions;
      if (existing.missionId && port?.validateTaskDecision) {
        const valid = port.validateTaskDecision(existing, outcome, context);
        if (!valid.ok) return valid;
      }
      const checkEvidence = (targetTask) => {
        if (outcome !== "accepted" || normalizedEvidence.length === 0) return { ok: true };
        if (!validateEvidence) return { ok: false, error: "host did not verify the acceptance evidence" };
        const verdict = validateEvidence(normalizedEvidence, targetTask, context);
        if (verdict === true || (verdict && typeof verdict === "object" && verdict.ok === true)) return { ok: true };
        const msg = verdict && typeof verdict === "object" && verdict.error
          ? String(verdict.error)
          : "host did not verify the acceptance evidence";
        return { ok: false, error: msg };
      };
      const preCheck = checkEvidence(existing);
      if (!preCheck.ok) {
        return reject("invalid_evidence", preCheck.error);
      }
      update((state) => {
        const task = state.tasks[taskId];
        if (!task || task.status !== "reported") throw new Error("task has no unreviewed terminal report");
        if (outcome === "accepted" && (!String(reason || "").trim() || task.report?.phase !== "done")) {
          throw new Error("acceptance requires a completed worker report and a clear reason");
        }
        const txCheck = checkEvidence(task);
        if (!txCheck.ok) {
          throw new Error(txCheck.error);
        }
        task.status = outcome;
        task.pendingWake = "";
        task.acceptance = { outcome, reason, evidence: normalizedEvidence, time: new Date().toISOString(),
          ...(deferStepVerify === true && { deferStepVerify: true }) };
      });
      const acceptedTask = read().tasks[taskId];
      if (typeof onTaskDecision === "function" && context?.deferMissionHook !== true) {
        Promise.resolve(onTaskDecision({ task: acceptedTask, outcome, reason, evidence: normalizedEvidence, deferStepVerify, context })).catch(() => {});
      }
      return { ok: true, task: acceptedTask };
    },
  });
}

module.exports = { createAgentManagementService };
