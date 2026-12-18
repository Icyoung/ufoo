"use strict";

const { validateTemplate } = require("./validateTemplate");

// This is a product action with a concrete Git authorization. Keep it out of
// the user-editable template registry and use a fresh roster on each run.
function reviewCommitTemplate(projectId, groupId) {
  const prefix = `${projectId.slice(0, 6)}-${groupId.slice(-8)}`;
  const planner = prefix + "-scope";
  const reviewer = prefix + "-review";
  const fixer = prefix + "-fix";
  const alias = "review-commit";
  const data = {
    schema_version: 1,
    template: { id: alias, alias, name: "Auto review & commit", description: "Review, repair and verify local changes" },
    defaults: { launch_mode: "auto", start_timeout_ms: 15000 },
    agents: [
      { id: "planner", nickname: planner, type: "ucode", role: "Match changes to the user's request and Mission",
        startup_order: 0, depends_on: [], accept_from: [], report_to: [reviewer] },
      { id: "reviewer", nickname: reviewer, type: "ucode", role: "Review changes and independently verify repairs",
        startup_order: 1, depends_on: [planner], accept_from: [planner, fixer], report_to: [fixer] },
      { id: "fixer", nickname: fixer, type: "ucode", role: "Repair verified defects in the selected files",
        startup_order: 2, depends_on: [reviewer], accept_from: [reviewer], report_to: [reviewer] },
    ],
    edges: [{ from: planner, to: reviewer, kind: "task" }, { from: reviewer, to: fixer, kind: "review" }],
  };
  return { ...validateTemplate(data), entry: { data, alias, source: "builtin", schemaVersion: 1 } };
}

module.exports = { reviewCommitTemplate };
