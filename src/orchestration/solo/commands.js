"use strict";

const { resolveDefaultWorkerAgent, normalizeWorkerAgentSpec } = require("../../config");

function asTrimmedString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function resolveSoloAgentType(config = {}, requestedAgent = "") {
  const requested = asTrimmedString(requestedAgent).toLowerCase();
  if (requested === "grok" || requested === "ugrok" || requested === "grok-build" || requested === "xai") return "grok";
  const explicit = normalizeWorkerAgentSpec(requested);
  if (explicit) return explicit;

  if (requested) return "";

  return resolveDefaultWorkerAgent(config);
}

function buildPromptProfileCandidates(registry = null) {
  const profiles = Array.isArray(registry && registry.profiles) ? registry.profiles : [];
  return profiles.map((item) => ({
    cmd: item.id,
    desc: [item.summary || "", item.source || ""].filter(Boolean).join(" · "),
    source: item.source || "",
  }));
}

module.exports = {
  resolveSoloAgentType,
  buildPromptProfileCandidates,
};
