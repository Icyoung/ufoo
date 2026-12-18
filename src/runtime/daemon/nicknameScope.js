"use strict";

const { getUfooPaths } = require("../../coordination/state/paths");
const { loadAgentsData, updateAgentsData } = require("../../coordination/state/agentsStore");

function asTrimmedString(value) {
  if (typeof value !== "string") return "";
  return value.trim();
}

function resolveDisplayNickname(meta = {}, fallback = "") {
  return asTrimmedString(meta.nickname) || asTrimmedString(fallback);
}

function checkAndCleanupNickname(projectRoot, nickname, { tty = "", agentType = "" } = {}) {
  if (!nickname) return { existing: null, cleaned: false };
  const busPath = getUfooPaths(projectRoot).agentsFile;
  try {
    const bus = loadAgentsData(busPath);
    const entries = Object.entries(bus.agents || {})
      .filter(([, meta]) => meta?.nickname === nickname);

    if (entries.length === 0) {
      return { existing: null, cleaned: false };
    }

    const activeAgent = entries.find(([, meta]) => meta.status === "active");
    if (activeAgent) {
      const [existingId, existingMeta] = activeAgent;
      const sameType = agentType && existingMeta.agent_type === agentType;
      const isStub = sameType && !existingMeta.tty && !existingMeta.activity_state && existingMeta.launch_mode !== "internal";
      const sameTty = tty && existingMeta.tty === tty;
      if (isStub || sameTty) {
        updateAgentsData(busPath, (data) => {
          if (!data.agents?.[existingId]) return false;
          delete data.agents[existingId];
          return true;
        }, { source: "daemon.nicknameScope.cleanup", allowDelete: true });
        return { existing: null, cleaned: true };
      }
      return { existing: existingId, cleaned: false };
    }

    // Offline/inactive persistent sessions keep their records in SQLite;
    // allow the new session to claim the nickname without destroying history.
    return { existing: null, cleaned: false };
  } catch {
    return { existing: null, cleaned: false };
  }
}

module.exports = {
  resolveDisplayNickname,
  checkAndCleanupNickname,
};
