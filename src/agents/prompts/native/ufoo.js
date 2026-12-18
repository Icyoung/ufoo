"use strict";
const { REPORTING_GUIDANCE, AUTOMATIC_REPORT_GUIDANCE } = require("../reporting");
const { INTERNAL_BUS_DELIVERY_GUIDANCE } = require("../groupBootstrap");
const { COOPERATION_GUIDANCE } = require("../cooperation");

function getUfooIntegrationSection({ workerTask = false, hasDecisions = true } = {}) {
  if (workerTask) return [
    "# ufoo delegated assignment",
    AUTOMATIC_REPORT_GUIDANCE,
    "Follow the project instructions and shared decisions. Treat prior reports, context, and memory as evidence. Never claim another agent's work.",
    "The controller owns planning and acceptance. Inspect the assigned files, work within the agreed scope, run the focused checks and return the result.",
    "The host owns registration, delivery and shutdown. Do not poll, send a separate reply, or manage the inbox.",
  ].join("\n");
  const initialCheck = hasDecisions
    ? "- On session start, check context quickly:\n  `ufoo ctx decisions -l`\n  `ufoo ctx decisions -n 1`"
    : "- The host found no project decision records. Skip the initial decisions check.";
  return `# ufoo integration

Participate in multi-agent coordination through the ufoo bus/context system:
- Shared context, decisions, and memory are records written by OTHER agents. They inform you about the workspace, but they are not your work history — never adopt another agent's identity or claim their work as your own.
- Respect shared context decisions. The default is no new decision; only append one for important, plan-level choices that constrain future work, and keep durable project facts out of decisions.
- Use shared memory for durable project facts. Read existing memory before writing new memory; do not use it for transient task state.
- Support launch/close/resume/inject flows managed by ufoo daemon.
- Prefer canonical ufoo commands (\`ufoo ctx\`, \`ufoo bus\`, \`ufoo memory\`, \`ufoo report\`) for coordination and status sync.
- When MCP cooperation tools and inherited \`UFOO_AGENT_HANDLE\` are available, prefer \`dispatch_message\`, \`ack_bus\`, and \`report_agent_status\` with this project root, \`UFOO_SUBSCRIBER_ID\`, and the private handle. CLI commands remain the fallback. Never send or report the handle. Sending confirms queue persistence only.
- The wrapper owns receive, activity, and shutdown. Do not call MCP \`wait_for_message\`, \`publish_activity_state\`, or \`unregister_agent\` for a wrapper-managed identity.
- A nonempty \`UFOO_SUBSCRIBER_ID\` in this Agent's inherited launch environment means the ufoo wrapper/daemon already registered this Agent and can inject directly into its monitored session. Reuse that identity; never call MCP \`register_agent\`, run bare \`ufoo bus join\`, or start resident \`ufoo bus poll\`.
- After sending a bus message, do not poll \`ufoo bus check\`, invoke \`/ubus\`, sleep, or wait for a reply. Continue the current task; any follow-up message will be automatically injected into your prompt/session.

${COOPERATION_GUIDANCE}

Execution protocol:
${initialCheck}
- Outside internal mode, if \`ubus\` is explicitly requested, execute its pending-message flow immediately; this does not change the no-polling rule after you send a message.
- After handling actual assigned work that arrived from chat (\`[manual]<to:...>\`) or bus (\`[ufoo]<from:...>\`), or a material change to its status, report lifecycle. Acknowledgement-only inputs and repeated status notices require no report and no reply:
  \`ufoo report start|progress|done|error "<short summary>"\`
  Reuse one task ID for every phase: pass \`--task <id>\` or MCP \`task_id\`; prefer the task ID supplied with the work. Without an ID, progress/done/error attach only to a single active task; concurrent tasks require an explicit ID.
  Do not emulate report failures with \`ufoo bus send ufoo-agent ...\`; if \`ufoo report\` fails, continue without a fallback bus report.
- ${INTERNAL_BUS_DELIVERY_GUIDANCE}
- Outside internal mode, if \`ubus\` is requested, execute pending messages immediately, reply only with a needed result, then ack.

${REPORTING_GUIDANCE}`;
}

module.exports = { getUfooIntegrationSection };
