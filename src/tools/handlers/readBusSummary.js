const { buildStatus } = require("../../runtime/daemon/status");
const { isInternalAgentMeta } = require("../../runtime/contracts/agentMode");

function readBusSummaryHandler(ctx = {}) {
  const status = buildStatus(ctx.projectRoot);
  const filterVisible = (list) => (Array.isArray(list) ? list : [])
    .filter((agent) => !ctx.internalAgentsOnly || ctx.includeExternalAgents || isInternalAgentMeta(agent));
  const activeAgents = filterVisible(status.active_meta);
  const isBusy = (item) => {
    const state = String((item && item.activity_state) || "").trim().toLowerCase();
    return state === "working"
      || state === "starting"
      || state === "running"
      || state === "waiting_input"
      || state === "blocked";
  };
  const isUnarmed = (item) => {
    const wake = String((item && item.wake_state) || "").trim().toLowerCase();
    return wake === "unarmed" || wake === "stale" || wake === "native_not_ready";
  };
  const busyCount = activeAgents.filter(isBusy).length;
  const unarmedCount = activeAgents.filter((item) => !isBusy(item) && isUnarmed(item)).length;
  const readyCount = Math.max(activeAgents.length - busyCount - unarmedCount, 0);
  const stalledDeliveries = Array.isArray(status.stalled_deliveries) ? status.stalled_deliveries : [];
  const orphanedQueues = Array.isArray(status.orphaned_queues) ? status.orphaned_queues : [];
  const recentDeliveries = Array.isArray(status.deliveries) ? status.deliveries : [];

  return {
    project_root: ctx.projectRoot,
    summary: {
      active_count: activeAgents.length,
      busy_count: busyCount,
      ready_count: readyCount,
      unarmed_count: unarmedCount,
      unread_total: Number(status.unread && status.unread.total ? status.unread.total : 0) || 0,
      decisions_open: Number(status.decisions && status.decisions.open ? status.decisions.open : 0) || 0,
      reports_pending_total: Number(status.reports && status.reports.pending_total ? status.reports.pending_total : 0) || 0,
      controller_pending_total: Number(status.controller && status.controller.pending_total ? status.controller.pending_total : 0) || 0,
      cron_count: Number(status.cron && status.cron.count ? status.cron.count : 0) || 0,
      groups_active: Number(status.groups && status.groups.active ? status.groups.active : 0) || 0,
      stalled_count: stalledDeliveries.length,
      orphaned_queue_count: orphanedQueues.length,
    },
    active_agents: activeAgents,
    inactive_agents: filterVisible(status.inactive_agents),
    superseded_agents: filterVisible(status.superseded_agents),
    orphaned_queues: orphanedQueues,
    stalled_deliveries: stalledDeliveries,
    recent_deliveries: recentDeliveries,
  };
}

module.exports = {
  readBusSummaryHandler,
};
