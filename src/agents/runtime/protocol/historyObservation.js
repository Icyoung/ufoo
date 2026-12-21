"use strict";

// These are observations of the native loop's tool protocol. No lookup,
// extra provider call, search term or message body belongs in these records.
const artifact = name => name === "artifact_read" || name === "history__read_tool_output";
const readKind = name => artifact(name) || ["recall_turn", "history__read_turn", "history__search_contents"].includes(name);
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const id = value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value) ? value : null;

function describeRead(name, args, result, location) {
  if (!readKind(name)) return undefined;
  if (artifact(name)) return { mode: "artifact", truncated: result?.truncated === true };
  const mode = result?.mode || args?.mode || (args && ((args.turn_id || args.turnId) ? "detail" : "search"));
  if (mode === "search") {
    const hits = Array.isArray(result?.turns) ? result.turns : null;
    return { mode, ...(["no_match", "multiple_matches", "scan_limit"].includes(result?.reason) && { lookup: result.reason }),
      hits: count(result?.count) ?? hits?.length ?? null,
      outsideHits: hits && location ? hits.filter(t => location(t?.turnId || t?.turn_id) === "outside").length : null };
  }
  if (mode !== "detail") return { mode: "unknown" };
  const turnId = id(result?.turnId);
  const source = ["journal", "runtime", "legacy", "partial", "index", "metadata"].includes(result?.source) ? result.source : "unknown";
  const lookup = typeof result?.matched === "boolean"
    ? !result.matched ? "no_match" : result.matchPage === result.page ? "matched" : "other_page"
    : null;
  return { mode, turnId, source, ...(lookup && { lookup }), location: location?.(turnId) || null, page: count(result?.page),
    pages: count(result?.totalPages), characters: typeof result?.content === "string" ? result.content.length : null };
}

// Match only the current invocation's declared calls. A history page in an
// earlier turn and a user-authored string resembling a result are not reads.
// Both transport serialization and window pressure can clip a valid result.
function projectedReads(messages, start) {
  const reads = new Map();
  const results = [];
  function check(callId, content) {
    const name = reads.get(callId);
    if (!name) return;
    reads.delete(callId);
    let intact = false;
    if (typeof content === "string") {
      try {
        const value = JSON.parse(content);
        intact = value?.ok === true && (artifact(name) || value.mode === "detail"
          ? typeof value.content === "string" : value.mode === "search" && Array.isArray(value.turns));
      } catch { /* clipped result */ }
    }
    results.push({ toolCallId: callId, intact });
  }
  for (let i = start; i < messages.length; i++) {
    const msg = messages[i];
    if (msg?.role === "assistant") {
      if (Array.isArray(msg.tool_calls)) for (const call of msg.tool_calls) {
        if (call?.id && readKind(call.function?.name)) reads.set(call.id, call.function.name);
      }
      if (Array.isArray(msg.content)) for (const block of msg.content) {
        if (block?.type === "tool_use" && block.id && readKind(block.name)) reads.set(block.id, block.name);
      }
    } else if (msg?.role === "tool") check(msg.tool_call_id, msg.content);
    else if (msg?.role === "user" && Array.isArray(msg.content)) {
      for (const block of msg.content) if (block?.type === "tool_result") check(block.tool_use_id, block.content);
    }
  }
  return results.slice(-64);
}

module.exports = { describeRead, projectedReads };
