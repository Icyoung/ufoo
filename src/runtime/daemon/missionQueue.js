"use strict";

const fs = require("fs");
const QueueManager = require("../../coordination/bus/queue");
const { isMetaActive, isPidAlive } = require("../../coordination/bus/utils");
const { getUfooPaths } = require("../../coordination/state/paths");
const { withFileLock } = require("../../coordination/state/fileLock");
const { loadAgentsData } = require("../../coordination/state/agentsStore");
const { isInternalAgentMeta } = require("../contracts/agentMode");

function matches(event, task) {
  const binding = event?.data?.runtime_context;
  const receipt = task.dispatchReceipt?.receipt;
  return event?.event === "message" && event.publisher === "ufoo-agent" && event.data?.source === "ufoo-agent"
    && event.target === task.workerId && event.subscriber_id === task.workerId
    && receipt?.targets?.length === 1 && receipt.targets[0] === task.workerId
    && Number.isSafeInteger(receipt.seq) && receipt.seq > 0 && event.seq === receipt.seq
    && event.data.task_id === task.taskId && binding?.taskId === task.taskId
    && binding.missionId === task.missionId && binding.stepId === task.stepId
    && binding.missionGeneration === task.missionGeneration && binding.missionAttempt === task.missionAttempt
    && binding.parentSessionId === task.parentSessionId;
}

function knownStopped(meta) {
  return isInternalAgentMeta(meta) && !meta.group_id && !meta.worktree_root
    && meta.mission_claim_version === "1" && Number.isSafeInteger(meta.pid) && meta.pid > 1
    && !isPidAlive(meta.pid) && !isMetaActive(meta);
}

function createMissionInspector(root, markPending) {
  const paths = getUfooPaths(root);
  const queues = new QueueManager(paths.busDir);
  const getMeta = id => loadAgentsData(paths.agentsFile).agents[id];
  return (task, { recent = false } = {}) => {
    const meta = getMeta(task.workerId);
    const active = Boolean(meta && isMetaActive(meta));
    if (recent && active) return { active };
    const queue = queues.getDeliveryQueue(task.workerId);
    const events = queue.readPendingRaw();
    const exact = events.some(item => matches(item, task));
    const pending = exact || events.some(item => item?.data?.task_id === task.taskId
      || (item?.seq && item.seq === task.dispatchReceipt?.receipt?.seq));
    const livePid = isInternalAgentMeta(meta) && Number.isSafeInteger(meta.pid) && meta.pid > 1 && isPidAlive(meta.pid);
    const processing = queue.processingFiles().length > 0;
    if (active && pending && task.status === "queued") markPending?.(task.workerId);
    if (!exact || !knownStopped(meta) || processing) return { active, pending, livePid, processing };

    // No model calls, launching or asynchronous work inside either lock. The
    // Mission attempt is fenced first. A crash before queue removal therefore
    // leaves an inert stale event, never two executable copies.
    function withdraw(commit) {
      return withFileLock(queue.pendingFile, () => {
        const current = getMeta(task.workerId);
        if (!knownStopped(current) || current.pid !== meta.pid || queue.processingFiles().length) return false;
        let events;
        try {
          events = fs.readFileSync(queue.pendingFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
        } catch { return false; }
        const related = events.filter(item => item?.seq === task.dispatchReceipt.receipt.seq || item?.data?.task_id === task.taskId);
        if (related.length !== 1 || !matches(related[0], task) || events.some(event => !event || typeof event !== "object")) return false;
        const committed = commit(current.agent_type);
        if (!committed) return false;
        queue.writePending(events.filter(item => item !== related[0]));
        return committed;
      });
    }
    return { active, pending, withdraw };
  };
}

module.exports = { createMissionInspector };
