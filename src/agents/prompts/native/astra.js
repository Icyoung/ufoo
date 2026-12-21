"use strict";

// The SDK manages these policies itself. Native subscription requests need
// equivalent guidance within this host's actual tools and execution budget.
function astraModeGuidance({ mode, tools, deadlineMs }) {
  const names = new Set(tools.map(item => item.name));
  if (mode === "ultra") {
    const modules = tools.find(item => item.name === "tools__search")?.parameters?.properties?.query?.enum;
    const mechanism = names.has("missions__create") ? "a bounded Mission"
      : modules?.includes("missions") ? "tools__search to load missions and create a bounded Mission"
        : names.has("tasks__start") ? "independent task runs" : "";
    return mechanism
      ? `For substantial work with independent parts, use ${mechanism} to make parallel progress when authorized. Retain ownership of combined verification. Respect user restrictions and keep simple tasks direct.`
      : "";
  }
  if (mode !== "persistent") return "";
  const now = Date.now();
  const cutoff = Math.min(now + 86400000, Number(deadlineMs) || Infinity);
  return [
    "Persistent mode is active. Continue through implementation, checks and correction of recoverable failures within the original request. Track unfinished acceptance criteria across tool calls. Before finishing, verify the actual result and state any limits.",
    "Preserve permission boundaries, retry limits, approvals and stop requests. Stop when the goal is verified or when a real decision or budget limit blocks progress. Do not wait out the remaining time.",
    `Current UTC time ${new Date(now).toISOString()}. Current run deadline ${new Date(cutoff).toISOString()}.`,
  ].join("\n");
}

module.exports = { astraModeGuidance };
