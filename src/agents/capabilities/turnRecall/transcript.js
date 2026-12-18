"use strict";

const fs = require("fs");
const path = require("path");
const { stripTurnContextFromMessage } = require("../../runtime/context/turnAnalyzer");
const { createSessionJournal } = require("../../runtime/context/sessionJournal");
const { sanitizeHistoryForTransport } = require("../../runtime/context/replayHistory");
const { redactSecrets } = require("../../../runtime/privacy/redactor");
const { getWorkspacePaths } = require("../../../storage/paths");

const toMessage = (ev) => {
  const p = (ev && ev.payload) || {};
  const msg = { role: p.role || "assistant" };
  if (p.content !== undefined) msg.content = p.content;
  else if (p.preview !== undefined) msg.content = p.preview;
  if (Array.isArray(p.toolCalls) && p.toolCalls.length) msg.tool_calls = p.toolCalls;
  if (p.toolCallId) msg.tool_call_id = p.toolCallId;
  if (p.artifactId) msg.artifactId = p.artifactId;
  return msg;
};

const TERMINAL = new Set(["task.completed", "task.failed", "task.cancelled", "task.interrupted", "task.paused"]);

// An explicit turn_id remains pageable regardless of age. A literal lookup
// without an ID gets one bounded snapshot, never one file read per candidate.
function createTranscriptReader({ workspaceRoot, namespace, sessionId, bounded = false }) {
  const journal = createSessionJournal({ namespace });
  const eventsPath = path.join(getWorkspacePaths(workspaceRoot).agentDir, namespace, "runtimes", sessionId, "events.jsonl");
  let remaining = 8 * 1024 * 1024;
  function reserve(file) {
    if (!bounded || !fs.existsSync(file)) return;
    remaining -= fs.statSync(file).size;
    if (remaining < 0) throw Object.assign(new Error("Supply a turn_id to inspect this session."), { code: "scan_limit" });
  }

  reserve(journal.getJournalPath(workspaceRoot, sessionId));
  const journalEvents = journal.loadJournal(workspaceRoot, sessionId).events;
  const byTurn = new Map();
  for (const event of journalEvents) {
    if (!event.turnId || event.sessionId !== sessionId || !event.payload?.role) continue;
    if (!byTurn.has(event.turnId)) byTurn.set(event.turnId, []);
    byTurn.get(event.turnId).push(event);
  }

  let indexed = false;
  const requests = new Map();
  const results = new Map();
  function loadRuntime() {
    indexed = true;
    if (!fs.existsSync(eventsPath)) return;
    reserve(eventsPath);
    for (const line of fs.readFileSync(eventsPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let event;
      try { event = JSON.parse(line); } catch { break; }
      if (!event || (event.sessionId && event.sessionId !== sessionId)) continue;
      if (event.type === "request.accepted") {
        for (const id of [event.taskRunId, event.request?.requestId]) {
          if (id && !requests.has(id)) requests.set(id, event);
        }
      }
      if (TERMINAL.has(event.type)) results.set(event.taskRunId, event);
    }
  }

  return turn => {
    const direct = byTurn.get(turn.turnId);
    let result;
    if (direct) result = { source: "journal", messages: direct.map(toMessage) };
    else {
      if (!indexed) loadRuntime();
      result = resolveFallback(turn, journalEvents, requests.get(turn.turnId), results.get(turn.turnId), sessionId);
    }
    return { source: result.source, messages: result.messages.filter(m => m && m.role !== "system").map(sanitizeMessageForDisplay) };
  };
}

function resolveFallback(turn, journalEvents, accepted, terminal, sessionId) {
  const acceptedText = typeof accepted?.request?.text === "string"
    ? accepted.request.text
    : (typeof accepted?.text === "string" ? accepted.text : "");
  if (terminal && terminal.result && Array.isArray(terminal.result.messages)) {
    const offset = Number.isInteger(terminal.result.historyOffset) && terminal.result.historyOffset >= 0
      ? terminal.result.historyOffset
      : 0;
    const sliced = terminal.result.messages.filter((m) => m && m.role !== "system").slice(offset);
    if (sliced.length > 0) return { source: "runtime", messages: sliced };
  }
  if (terminal && terminal.result && Array.isArray(terminal.result.turnItems)) {
    const msgs = [];
    if (acceptedText.trim()) {
      msgs.push({ role: "user", content: acceptedText });
    }
    for (const m of terminal.result.turnItems) msgs.push(m);
    if (msgs.length > 0) return { source: "runtime", messages: msgs };
  }

  // Backfilled turns have synthetic IDs. Check their original user text
  // before trusting offsets that may have shifted after journal repair.
  const hasRange = Number.isInteger(turn.historyOffset) && turn.historyOffset >= 0
    && Number.isInteger(turn.historyEnd) && turn.historyEnd > turn.historyOffset;
  if (hasRange && turn.historyEnd <= journalEvents.length) {
    const slice = journalEvents.slice(turn.historyOffset, turn.historyEnd);
    const backfill = turn.turnId === `journal_turn_${String(turn.historyOffset).padStart(4, "0")}`;
    const first = slice[0]?.payload;
    const text = first?.role === "user" && typeof first.content === "string" ? first.content.trim() : "";
    const indexedText = text.length > 1200 ? text.slice(0, 1197) + "..." : text;
    if (slice.every(event => event.sessionId === sessionId) && (backfill || slice.every(event => !event.turnId))
        && indexedText && indexedText === turn.rawUserText) {
      return { source: "legacy", messages: slice.map(toMessage) };
    }
  }

  if (accepted || terminal) {
    const msgs = [];
    if (acceptedText.trim()) msgs.push({ role: "user", content: acceptedText });
    if (typeof terminal?.result?.text === "string" && terminal.result.text.trim()) {
      msgs.push({ role: "assistant", content: terminal.result.text });
    }
    if (msgs.length > 0) return { source: "partial", messages: msgs };
  }

  return { source: "index", messages: [] };
}

function sanitizeToolJson(text) {
  if (typeof text !== "string" || !/^\s*[{[]/.test(text)) return text;
  try {
    const parsed = JSON.parse(text);
    const safe = JSON.stringify(redactSecrets(parsed));
    return JSON.stringify(parsed) === safe ? text : safe;
  } catch {
    return text;
  }
}

function sanitizeMessageForDisplay(msg) {
  const [visible] = sanitizeHistoryForTransport([stripTurnContextFromMessage(msg)], "display");
  const display = redactSecrets(visible);
  if (display.role === "tool") display.content = sanitizeToolJson(display.content);
  if (Array.isArray(display.content)) {
    for (const part of display.content) if (part?.type === "tool_result") part.content = sanitizeToolJson(part.content);
  }
  if (Array.isArray(display.tool_calls)) {
    for (const call of display.tool_calls) if (call?.function) call.function.arguments = sanitizeToolJson(call.function.arguments);
  }
  return display;
}

// Only values in visible message bodies can satisfy a literal request. A
// match in a file list, JSON field name or continuation token is irrelevant.
function findLiteral(messages, query) {
  if (!query) return null;
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(escaped, "iu");
  const find = value => {
    if (typeof value === "string") {
      const position = value.search(pattern);
      if (position !== -1) return { value, position };
    } else if (value && typeof value === "object") {
      for (const child of Object.values(value)) {
        const hit = find(child);
        if (hit) return hit;
      }
    }
    return null;
  };
  for (const [index, message] of messages.entries()) {
    for (const field of ["content", "tool_calls"]) {
      const hit = find(message[field]);
      if (hit) return { ...hit, index, field };
    }
  }
  return null;
}

function renderDetail(turn, recalled, args, query) {
  const payload = redactSecrets({
    turn: {
      turnId: turn.turnId, turnIndex: turn.turnIndex, topic: turn.topic, turnKind: turn.turnKind, outcome: turn.outcome,
      modifiedFiles: turn.modifiedFiles, touchedFiles: turn.touchedFiles, artifactIds: turn.artifactIds, decisions: turn.decisions,
    },
    messages: recalled.messages.length ? recalled.messages : [
      { role: "user", content: turn.rawUserText || turn.userSummary },
      ...(turn.assistantSummary ? [{ role: "assistant", content: turn.assistantSummary }] : []),
    ],
  });
  const fullText = JSON.stringify(payload, null, 2);
  const pageChars = Math.max(400, Math.min(24000, Math.floor(Number(args.page_chars ?? args.pageChars) || 4000)));
  const totalPages = Math.max(1, Math.ceil(fullText.length / pageChars));
  const header = '\n  "messages": [\n';
  const messageStart = fullText.indexOf(header) + header.length;
  const match = findLiteral(payload.messages, query);
  const info = {};
  if (query) {
    info.matched = !!match;
    if (match) {
      // Locate the serialized string, accounting for escaped quotes and
      // newlines before the match. Fixed page boundaries remain reversible.
      const encoded = JSON.stringify(match.value);
      // A role, ID, or field name can be identical to the requested value.
      // Only inspect this message and field in the pretty-printed payload.
      let offset = messageStart;
      for (let i = 0; i < match.index; i++) offset = fullText.indexOf("\n    {", offset) + 1;
      const field = `\n      "${match.field}": `;
      offset = fullText.indexOf(field, offset) + field.length;
      offset = fullText.indexOf(encoded, offset);
      while (offset >= 0 && fullText[offset + encoded.length] === ":") offset = fullText.indexOf(encoded, offset + encoded.length);
      const start = offset + JSON.stringify(match.value.slice(0, match.position)).length - 1;
      const end = start + JSON.stringify(match.value.slice(match.position, match.position + query.length)).length - 2;
      info.matchPage = 1 + Math.floor(start / pageChars);
      if (args.page == null && (start % pageChars < 64 || end + 64 > info.matchPage * pageChars)) {
        info.matchExcerpt = fullText.slice(Math.max(messageStart, start - 64), end + 64);
      }
    }
  }
  const requestedPage = args.page == null ? info.matchPage : Math.floor(Number(args.page));
  const page = Math.max(1, Math.min(totalPages, requestedPage || 1));
  const start = (page - 1) * pageChars;
  const content = fullText.slice(start, start + pageChars);
  const metadataOnly = start + content.length <= messageStart || start >= fullText.lastIndexOf("\n  ]");
  return {
    mode: "detail", source: metadataOnly ? "metadata" : recalled.source,
    turnId: turn.turnId, topic: turn.topic, outcome: turn.outcome,
    page, totalPages, totalChars: fullText.length, hasPrevious: page > 1, hasMore: page < totalPages,
    ...info, content,
  };
}

module.exports = { createTranscriptReader, findLiteral, renderDetail };
