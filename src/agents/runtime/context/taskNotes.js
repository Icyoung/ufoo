"use strict";

const { createHash } = require("crypto");
const { estimateTextTokens } = require("./contextBudget");
const { stableStringify } = require("../core/stableJson");

const TASK_NOTE_TOOL = "update_task_note";
const digest = value => createHash("sha256").update(stableStringify(value)).digest("hex");
const isTaskNote = name => [TASK_NOTE_TOOL, "notes__replace", "notes__clear"].includes(String(name || "").trim().toLowerCase());
const MAX_NOTE_TOKENS = 180;
const fields = ["failure", "hypothesis", "next"];

// A single runtime owns each active invocation. Version checks and replacement
// are synchronous. Only the host checkpoint carries the private state.
function createTaskNotes({ workspaceRoot, namespace, sessionId, requestId, redact, saved }) {
  const owner = digest([workspaceRoot, namespace, sessionId, requestId]);
  const records = new Map(saved?.owner === owner && Array.isArray(saved.records) ? saved.records : []);
  const receipts = new Map(saved?.owner === owner && Array.isArray(saved.receipts) ? saved.receipts : []);
  return {
    checkpoint() {
      if (!records.size) return undefined;
      return { owner, records: [...records], receipts: [...receipts] };
    },
    read(scope) { return records.get(scope); },
    update(scope, callId, args) {
      if (!scope || !callId) return { ok: false, code: "missing_task_scope" };
      const key = digest(callId);
      const fingerprint = digest([scope, args]);
      const prior = receipts.get(key);
      if (prior) return prior.fingerprint === fingerprint
        ? { ok: true, version: prior.version, replayed: true }
        : { ok: false, code: "task_note_call_conflict" };
      const current = records.get(scope)?.version || 0;
      if (args.expected_version !== current) return { ok: false, code: "task_note_version_conflict", version: current };
      const note = { version: current + 1 };
      for (const field of fields) {
        const text = args[field]?.trim();
        if (text) note[field] = redact(text);
      }
      const hasText = fields.some(field => note[field]);
      if (hasText === (args.clear === true)) return { ok: false, code: "invalid_task_note" };
      if (estimateTextTokens(JSON.stringify(note)) > MAX_NOTE_TOKENS) {
        return { ok: false, code: "task_note_too_long", maxTokens: MAX_NOTE_TOKENS };
      }
      records.set(scope, note);
      receipts.set(key, { fingerprint, version: note.version });
      return { ok: true, version: note.version };
    },
  };
}

// Preserve protocol IDs and signatures, but keep the body out of subsequent
// history, index records and provider replay. Pending args are separate.
function hideTaskNoteArguments(message) {
  for (const call of message?.tool_calls || []) {
    if (isTaskNote(call.function?.name)) call.function.arguments = "{}";
  }
  if (Array.isArray(message?.content)) {
    for (const block of message.content) {
      if (block?.type === "tool_use" && isTaskNote(block.name)) block.input = {};
    }
  }
}

// Public events, traces and task views must not expose pause checkpoints.
function withoutTaskNotes(record) {
  const state = record?.result?.executionState;
  if (!state?.taskNotes) return record;
  const { taskNotes, ...executionState } = state;
  return { ...record, result: { ...record.result, executionState } };
}

module.exports = { MAX_NOTE_TOKENS, TASK_NOTE_TOOL, createTaskNotes, isTaskNote, hideTaskNoteArguments, withoutTaskNotes };
