const { buildStatus } = require("../../runtime/daemon/status");
const { isInternalAgentMeta } = require("../../runtime/contracts/agentMode");

function listAgentsHandler(ctx = {}, args = {}) {
  const status = buildStatus(ctx.projectRoot);
  const filterVisible = (list) => (Array.isArray(list) ? list : [])
    .filter((agent) => !ctx.internalAgentsOnly || ctx.includeExternalAgents || isInternalAgentMeta(agent));
  const agents = filterVisible(status.active_meta);
  const includeInactive = args && args.include_inactive === true;
  if (!includeInactive) {
    return {
      count: agents.length,
      agents,
    };
  }
  return {
    count: agents.length,
    agents,
    inactive_agents: filterVisible(status.inactive_agents),
    superseded_agents: filterVisible(status.superseded_agents),
    orphaned_queues: Array.isArray(status.orphaned_queues) ? status.orphaned_queues : [],
  };
}

module.exports = {
  listAgentsHandler,
};
