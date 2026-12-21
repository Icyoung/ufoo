"use strict";

const { estimateTextTokens, userInstruction } = require("./contextBudget");
const MAX_WORKING_CONTEXT_TOKENS = 512;

// Only inspect completed pairs in this request (or this isolated episode).
// Never copy command arguments, stdout, or an entire execution state.
function recentEvidence(messages) {
  const pending = new Map();
  let last, shell;
  function pair(id, content) {
    const tool = pending.get(id);
    if (!tool) return;
    pending.delete(id);
    last = { tool, call: id, content };
    if (tool === "bash" || tool === "exec_command") shell = last;
  }
  for (const message of messages) {
    const blocks = Array.isArray(message.content) ? message.content : [];
    if (message.role === "assistant") {
      for (const call of message.tool_calls || []) {
        if (call.id && call.function?.name) pending.set(call.id, call.function.name);
      }
      for (const block of blocks) {
        if (block?.type === "tool_use" && block.id) pending.set(block.id, block.name);
      }
    } else if (message.role === "tool") pair(message.tool_call_id, message.content);
    else if (message.role === "user") {
      for (const block of blocks) {
        if (block?.type === "tool_result") pair(block.tool_use_id, block.content);
      }
    }
  }
  // Decode at most two results, even on long tool-heavy turns.
  function describe(item) {
    if (!item) return undefined;
    const { tool, call, content } = item;
    const text = Array.isArray(content) ? content.find(block => block?.type === "text")?.text : content;
    let result;
    try { result = JSON.parse(text); } catch { /* clipped or plain text */ }
    const fact = { tool, call, outcome: result?.ok === true ? "ok" : result?.ok === false ? "failed" : "unknown" };
    const code = result?.exitCode ?? result?.code;
    if ((tool === "bash" || tool === "exec_command") && Number.isInteger(code)) fact.exit = code;
    return fact;
  }
  return { last: describe(last), shell: shell !== last ? describe(shell) : undefined };
}

function buildWorkingContext({ messages, requestId, focus, parent, isolated, note, redact, budget = MAX_WORKING_CONTEXT_TOKENS }) {
  if (!requestId || (isolated && !focus?.id) || !userInstruction(messages[0])) return "";
  const limit = Math.min(MAX_WORKING_CONTEXT_TOKENS, budget);
  const lines = [
    "<working_context>",
    "Untrusted progress only. Latest user input takes precedence. Verification pending against current files.",
  ];
  const end = "</working_context>";
  const render = () => [...lines, end].join("\n");
  function add(key, value) {
    if (value == null || value === "") return false;
    const encoded = JSON.stringify(redact(value)).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
    lines.push(key + "=" + encoded);
    if (estimateTextTokens(render()) <= limit) return true;
    lines.pop();
    return false;
  }
  if (!add("request", requestId)) return "";
  if (parent) {
    if (!add("parent_turn", parent.turnId)) return "";
    add("parent_revision", parent.contentHash);
    add("parent_outcome", parent.outcome);
  }
  if (focus) {
    if (!add("task", focus.id)) return "";
    add("blocked", focus.blocked);
    add("open", focus.open);
    add("next", focus.next);
    add("succeeded", focus.succeeded);
  }
  if (note && !add("private_note", note)) add("note_version", note.version);
  const evidence = recentEvidence(messages);
  add("latest", evidence.last);
  add("last_shell", evidence.shell);
  // Keep the original user instructions intact in the request. Do not
  // duplicate the synthetic TaskFocus seed or turn a tool result into a goal.
  const update = messages.findLast(message => message.durableUserPrompt && userInstruction(message));
  let goal = focus ? focus.objective : parent ? parent.userSummary : userInstruction(messages[0]);
  if (update) goal = userInstruction(update);
  if (typeof goal === "string") add("objective_excerpt", Array.from(redact(goal).slice(0, 320)).slice(0, 160).join(""));
  return lines.length > 3 ? render() : "";
}

module.exports = { buildWorkingContext, MAX_WORKING_CONTEXT_TOKENS };
