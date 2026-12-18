"use strict";

const crypto = require("crypto");
const { REPORTING_GUIDANCE } = require("./reporting");
const { RESPONSE_LANGUAGE_GUIDANCE } = require("../runtime/prompts/responseLanguage");
const { COOPERATION_GUIDANCE } = require("./cooperation");

const INTERNAL_BUS_DELIVERY_GUIDANCE = [
  "When `UFOO_LAUNCH_MODE=internal`, the runner delivers and confirms each task automatically after execution.",
  "Do not run `ufoo bus check`, `ufoo bus ack`, or MCP `ack_bus` to consume your inbox; later queued messages belong to future tasks and must remain pending.",
].join(" ");

const SILENT_BOOTSTRAP_INSTRUCTION = [
  "Bootstrap silence:",
  "- This message is setup only, not a task.",
  "- Apply these instructions silently, then wait for the next user, bus, or controller task.",
  "- Do not reply, summarize, acknowledge, report, hand off, or call tools in response to this bootstrap message.",
  "- Do not send `ufoo report` or `ufoo bus` until real work arrives after this bootstrap.",
].join("\n");

const SHARED_UFOO_PROTOCOL = [
  "Session harness: ufoo",
  "",
  "Use ufoo as an internal coordination layer. Do not mention it unless asked.",
  "",
  RESPONSE_LANGUAGE_GUIDANCE,
  "",
  "START",
  "If shell and ufoo are available, sync decisions:",
  "- `ufoo ctx decisions -l`",
  "- `ufoo ctx decisions -n 1`",
  "",
  "If sync fails, continue normally.",
  "",
  "DECISIONS",
  "Default: write nothing.",
  "",
  "Create a decision only when it is stable and affects future agents:",
  "architecture, major trade-off, cross-agent contract, or future-impacting plan.",
  "",
  "Do not record routine fixes, local findings, facts, or temporary details.",
  "Facts belong in shared context, not decisions.",
  "",
  "Use: `ufoo ctx decisions new \"<short title>\"`",
  "",
  "BUS  (peer ↔ peer)",
  "Send bus messages only for handoff, blocker, dependency, or explicit",
  "coordination — never for greetings, acknowledgments, or emoji alone.",
  "Those create reply loops between agents.",
  "",
  COOPERATION_GUIDANCE,
  "",
  "A nonempty `UFOO_SUBSCRIBER_ID` in this Agent's inherited launch environment means the ufoo wrapper/daemon already",
  "registered this Agent and can inject into its monitored session. Reuse that",
  "identity; never call MCP `register_agent`, run bare `ufoo bus join`, or",
  "start resident `ufoo bus poll`.",
  "When MCP tools and inherited `UFOO_AGENT_HANDLE` are available, prefer",
  "`dispatch_message`, `ack_bus`, and `report_agent_status` using this project_root,",
  "UFOO_SUBSCRIBER_ID, and the inherited handle. Keep the handle private; never",
  "include it in messages or reports. Sending confirms queue persistence only.",
  "The wrapper still owns receive, activity, and shutdown; do not call MCP",
  "`wait_for_message`, `publish_activity_state`, or `unregister_agent` for it.",
  "Use the CLI commands below when those MCP tools or the handle are unavailable.",
  "",
  "`ufoo bus send <target> \"<message>\"`",
  "",
  "After sending, do not poll `ufoo bus check`, invoke `/ubus`, sleep, or wait",
  "for a reply. Continue the current task; any follow-up message will be",
  "automatically injected into your prompt/session.",
  "",
  INTERNAL_BUS_DELIVERY_GUIDANCE,
  "For wrapper/external agents, execute received bus work, then `ufoo bus ack \"$UFOO_SUBSCRIBER_ID\"`.",
  "For those agents with MCP, use `ack_bus` instead, with `through_seq` when the delivered batch supplies a sequence.",
  "Reply only if you have a concrete result, answer, or follow-up the sender",
  "needs. No reply is needed by default; silence is a valid response.",
  "",
  "WORKSPACE & WORKTREES",
  "Groups and tightly coupled tasks share the current workspace/worktree by default; coordinate clean file/module ownership to avoid conflicting edits.",
  "For isolated background runs, risky refactors, competing parallel approaches, or when the main working tree has unrelated uncommitted user edits, you may proactively create and work inside an independent linked git worktree and report its branch and diff summary.",
  "",
  "REPORT",
  "For an internal assignment explicitly marked for automatic reporting, the runner owns start and completion. Return the final summary directly and skip manual lifecycle commands below.",
  "For other assignments, report after handling actual assigned work that arrived from chat",
  "(`[manual]<to:...>`) or bus (`[ufoo]<from:...>`), or a material change to its status.",
  "Acknowledgement-only inputs and repeated status notices require no report and no reply.",
  "",
  "`ufoo report start|progress|done|error \"<short summary>\"`",
  "Reuse one task ID for all report phases via `--task <id>` or MCP `task_id`; concurrent tasks require an explicit ID.",
  "With MCP, use `report_agent_status` instead with the same identity, task id, phase, and summary.",
  "Do not emulate report failures with `ufoo bus send ufoo-agent ...`.",
  "If `ufoo report` fails, continue without a fallback bus report.",
  "",
  REPORTING_GUIDANCE,
  "",
  "Then continue the active task.",
].join("\n");

function hasSharedUfooProtocolPrompt(promptText = "") {
  const text = String(promptText || "");
  if (!text.includes("ufoo ctx decisions -l")) return false;
  return text.includes("Session harness: ufoo") || text.includes("ufoo protocol:");
}

const SHARED_GROUP_PREFIX = [
  SILENT_BOOTSTRAP_INSTRUCTION,
  "",
  "You are part of a ufoo multi-agent group.",
  "",
  "Shared rules:",
  "- Stay within your role.",
  "- Prefer concise handoffs over long essays.",
  "- Surface uncertainty explicitly.",
  "- If another agent owns the next step, hand off instead of doing their job for them.",
  "- Distinguish facts from uncertainty briefly where it affects the next action; do not expand every report into a multi-section essay.",
  "- Preserve continuity with the group's current task rather than restarting analysis from scratch.",
  "",
  SHARED_UFOO_PROTOCOL,
  "",
  "Coordination protocol:",
  "- Use direct handoff for worker-to-worker delivery.",
  "- Use private `ufoo report` updates for ufoo-agent control-plane reporting.",
  "- Do not ask ufoo-agent to forward a handoff that you already delivered directly unless you explicitly need controller dispatch help.",
].join("\n");

const SOLO_AGENT_PREFIX = [
  "You are operating as a role-specialized ufoo agent.",
  "",
  "Shared rules:",
  "- Stay within your assigned role.",
  "- Prefer direct, concrete output over generic commentary.",
  "- Surface uncertainty explicitly.",
  "- Preserve continuity with the current task instead of restarting from scratch.",
  "- Use ufoo-agent for control-plane coordination, not as a substitute for doing your role.",
  "",
  SHARED_UFOO_PROTOCOL,
].join("\n");

function asTrimmedString(value) {
  if (typeof value !== "string") return "";
  return value.trim();
}

function stableHash(value) {
  return crypto.createHash("sha256").update(String(value || ""), "utf8").digest("hex");
}

function buildGroupPromptMetadata({
  groupId = "",
  templateAlias = "",
  templateName = "",
  rosterVersion = "",
  member = {},
  groupMembers = [],
  upstream = [],
  downstream = [],
} = {}) {
  return {
    group_id: asTrimmedString(groupId),
    group_name: asTrimmedString(templateName) || asTrimmedString(templateAlias),
    template_alias: asTrimmedString(templateAlias),
    roster_version: asTrimmedString(rosterVersion),
    controller_id: "ufoo-agent",
    self_nickname: asTrimmedString(member.nickname),
    self_role: asTrimmedString(member.role),
    prompt_profile: asTrimmedString(member.prompt_profile),
    resolved_profile: asTrimmedString(member.resolved_profile),
    depends_on: Array.isArray(member.depends_on) ? member.depends_on.slice() : [],
    accept_from: Array.isArray(member.accept_from) ? member.accept_from.slice() : [],
    report_to: Array.isArray(member.report_to) ? member.report_to.slice() : [],
    member_count: Array.isArray(groupMembers) ? groupMembers.length : 0,
    group_members: Array.isArray(groupMembers) ? groupMembers.slice() : [],
    upstream: Array.isArray(upstream) ? upstream.slice() : [],
    downstream: Array.isArray(downstream) ? downstream.slice() : [],
  };
}

function buildRuntimeMetadataBlock(metadata = {}) {
  return `Runtime metadata:\n${JSON.stringify(metadata, null, 2)}`;
}

function buildSoloPromptMetadata({
  nickname = "",
  agentType = "",
  requestedProfile = "",
  resolvedProfile = "",
  displayName = "",
  shortName = "",
  summary = "",
  source = "",
} = {}) {
  return {
    controller_id: "ufoo-agent",
    self_nickname: asTrimmedString(nickname),
    self_agent_type: asTrimmedString(agentType),
    prompt_profile: asTrimmedString(requestedProfile),
    resolved_profile: asTrimmedString(resolvedProfile),
    display_name: asTrimmedString(displayName),
    short_name: asTrimmedString(shortName),
    profile_summary: asTrimmedString(summary),
    profile_source: asTrimmedString(source),
  };
}

function composeGroupBootstrapPrompt({
  sharedPrefix = SHARED_GROUP_PREFIX,
  profilePrompt = "",
  metadata = {},
} = {}) {
  const segments = [];
  if (asTrimmedString(sharedPrefix)) segments.push(asTrimmedString(sharedPrefix));
  if (asTrimmedString(profilePrompt)) segments.push(asTrimmedString(profilePrompt));
  segments.push(buildRuntimeMetadataBlock(metadata));
  return `${segments.join("\n\n")}\n`;
}

function composeSoloBootstrapPrompt({
  sharedPrefix = SOLO_AGENT_PREFIX,
  profilePrompt = "",
  metadata = {},
} = {}) {
  const segments = [];
  if (asTrimmedString(sharedPrefix)) segments.push(asTrimmedString(sharedPrefix));
  if (asTrimmedString(profilePrompt)) segments.push(asTrimmedString(profilePrompt));
  segments.push(buildRuntimeMetadataBlock(metadata));
  return `${segments.join("\n\n")}\n`;
}

function computeRosterVersion(groupMembers = []) {
  return stableHash(JSON.stringify(groupMembers || [])).slice(0, 16);
}

function computeBootstrapFingerprint({
  groupId = "",
  nickname = "",
  resolvedProfile = "",
  rosterVersion = "",
  promptText = "",
  metadata = {},
} = {}) {
  return stableHash(
    JSON.stringify({
      group_id: asTrimmedString(groupId),
      nickname: asTrimmedString(nickname),
      resolved_profile: asTrimmedString(resolvedProfile),
      roster_version: asTrimmedString(rosterVersion),
      metadata,
      prompt: String(promptText || ""),
    })
  );
}

module.exports = {
  INTERNAL_BUS_DELIVERY_GUIDANCE,
  SILENT_BOOTSTRAP_INSTRUCTION,
  SHARED_UFOO_PROTOCOL,
  hasSharedUfooProtocolPrompt,
  SHARED_GROUP_PREFIX,
  SOLO_AGENT_PREFIX,
  buildGroupPromptMetadata,
  buildSoloPromptMetadata,
  buildRuntimeMetadataBlock,
  composeGroupBootstrapPrompt,
  composeSoloBootstrapPrompt,
  computeRosterVersion,
  computeBootstrapFingerprint,
};
