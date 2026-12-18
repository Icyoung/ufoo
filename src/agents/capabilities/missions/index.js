"use strict";

const { createCoordinationCapability } = require("../coordination");

// Only wind down a turn that dispatched or reviewed the work. An unrelated
// status request must always get a response. A successful, focused check
// that returns only live assignments needs no second poll.
function onlyPending(tasks, id) {
  // An unfiltered report read also contains the project's past deliveries.
  if (!Array.isArray(tasks)) return false;
  const open = tasks.filter(task => !["accepted", "withdrawn"].includes(task?.status));
  return open.length > 0 && open.every(task =>
    task?.missionId === id && ["queued", "delivered", "running"].includes(task.status)
      && !task.waitingForUser && !task.report?.meta?.waitingForUser && (!task.report || task.report.phase === "start"));
}

function makeWaitPolicy(coordination) {
  const states = new WeakMap();
  const reads = new Set(["read_task_reports", "list_agents", "read_agent_history", "read_bus_summary", "read_agent_trace"]);
  return {
    afterTool({ messages, call, result, turnId, batchSize, requestKind, taskId }) {
      const data = result?.result || result;
      const state = states.get(messages);
      if (["manage_mission", "accept_task"].includes(call.name) && result?.ok && data?.ok !== false
        && (data?.dispatches?.some(entry => entry.ok) || data?.task?.status === "accepted")) {
        const id = data.mission?.id || data.digest?.id;
        // A report wake has one concrete responsibility. Once the owner has
        // accepted *that* task and automatic checks passed, avoid a final
        // inference just to restate a wait. Recheck live work in beforeTurn.
        const reviewed = requestKind === "system_wake" && batchSize === 1 && call.name === "accept_task"
          && data.task?.status === "accepted" && taskId && data.task.taskId === taskId && data.task.missionId === id
          && data.mission?.status === "active" && data.mission_decision === "done" && data.verify_result?.ok === true
          && !data.warning && !data.blocker && !data.dispatches?.some(entry => !entry.ok);
        if (id) states.set(messages, { id, polls: 0, otherTurn: turnId,
          pendingOnly: Boolean(reviewed), reviewedStep: reviewed ? data.task.stepId : "" });
        return;
      }
      if (!state) return;
      const poll = reads.has(call.name) || (call.name === "manage_mission" && call.args?.mission_id === state.id
        && ["get", "status", "advance"].includes(call.args.operation));
      if (!poll || !result?.ok || data?.ok === false) {
        state.polls = 0;
        state.pendingOnly = false;
        state.otherTurn = turnId;
        return;
      }
      if (state.turn !== turnId && state.otherTurn !== turnId) {
        state.polls++;
        state.turn = turnId;
        state.pendingOnly = batchSize === 1 && call.name === "read_task_reports" && onlyPending(data.tasks, state.id);
      }
    },
    beforeTurn({ messages, inputPending }) {
      if (inputPending) {
        states.delete(messages);
        return;
      }
      const state = states.get(messages);
      if (!state || (!state.pendingOnly && state.polls < 2)) return;
      states.delete(messages);
      if (!coordination.awaitingWorkerReports?.(state.id)) return;
      // A tool-only turn still needs a visible reply. Use the latest plan's
      // labels, in the language chosen by the owner, without another inference.
      const digest = coordination.missions?.get?.(state.id)?.digest;
      const pending = digest?.steps?.filter(step => step.delivery?.pending) || [];
      const titles = pending.map(step => String(step.title || step.id).replace(/\s+/g, " ").slice(0, 90));
      const completed = state.reviewedStep && digest?.steps?.find(step => step.id === state.reviewedStep && step.status === "done");
      const receipt = completed ? "✓ " + String(completed.title || completed.id).replace(/\s+/g, " ").slice(0, 90) + " · " : "";
      const finalText = receipt + "⏳ " + (titles.join(" · ") || digest?.title || state.id);
      return { waitingForWorkers: true, finalText };
    },
  };
}

module.exports = {
  createMissionsCapability: (host) => createCoordinationCapability({
    host,
    id: "missions",
    toolNames: ["manage_mission"],
    policy: makeWaitPolicy(host.coordination),
  }),
};
