"use strict";

const { getUfooPaths } = require("../../coordination/state/paths");
const { loadAgentsData, updateAgentsData } = require("../../coordination/state/agentsStore");

function setLauncherReady(projectRoot, subscriber, ready) {
  if (!subscriber) return false;
  try {
    const file = getUfooPaths(projectRoot).agentsFile;
    return updateAgentsData(file, (data) => {
      const meta = data.agents && data.agents[subscriber];
      if (!meta || meta.status === "inactive") return false;
      meta.launcher_ready = ready;
      return true;
    });
  } catch {
    return false;
  }
}

function isLauncherReady(projectRoot, subscriber) {
  if (!subscriber) return false;
  try {
    const data = loadAgentsData(getUfooPaths(projectRoot).agentsFile);
    const meta = data && data.agents && data.agents[subscriber];
    return Boolean(meta && meta.status !== "inactive" && meta.launcher_ready === true);
  } catch {
    return false;
  }
}

module.exports = { setLauncherReady, isLauncherReady };
