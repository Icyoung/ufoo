"use strict";

// Host-bound like task notes. No direct access to history or environment state.
const newContextTool = {
  name: "new_context", binding: "new_context", permissions: ["context.compact"], tight: true,
  description: [
    "Request a smaller active context after a large tool result or a completed phase. Call alone.",
    "Older turns may move out of view and long tool outputs may be shortened. Keep critical evidence references first.",
    "To recover a clipped current result without re-running the tool, pass its restore reference instead. Only restore missing evidence.",
  ].join(" "),
  inputSchema: { type: "object", properties: { restore: { type: "string", pattern: "^[a-f0-9]{12}$" } }, additionalProperties: false },
  handler: (args, context, request) => request(context, args),
};

function requestNewContext(context, { restore } = {}) {
  if (restore) return { ok: true, status: "restore_requested", restore };
  return { ok: true, status: "requested" };
}

module.exports = { newContextTool, requestNewContext };
