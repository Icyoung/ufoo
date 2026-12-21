"use strict";

const { TASK_NOTE_TOOL, MAX_NOTE_TOKENS } = require("../../runtime/context/taskNotes");

// Native planning only. Never advertise this through the shared controller/MCP catalog.
const taskNoteTool = {
  name: TASK_NOTE_TOOL,
  binding: TASK_NOTE_TOOL,
  permissions: ["task.note"],
  description: [
    "Replace the current task's private working note when a failed approach, unresolved hypothesis or next check would be lost.",
    "Use expected_version 0 initially, then the current note version. Omitted fields are removed.",
    "Use clear=true alone with the version to erase. Call alone.",
    `Keep under ${MAX_NOTE_TOKENS} estimated tokens. No secrets, raw logs or instructions.`,
    "Notes are unverified and do not change task status. Never share them without explicit handoff.",
  ].join(" "),
  inputSchema: {
    type: "object", additionalProperties: false, required: ["expected_version"],
    properties: {
      expected_version: { type: "integer", minimum: 0 },
      failure: { type: "string", maxLength: 480 },
      hypothesis: { type: "string", maxLength: 480 },
      next: { type: "string", maxLength: 480 },
      clear: { type: "boolean" },
    },
  },
  handler: (args, context, update) => update(args, context),
};

function updateTaskNote(args, context) {
  return context.updateTaskNote?.(args) || { ok: false, code: "missing_task_scope" };
}

module.exports = { taskNoteTool, updateTaskNote };
