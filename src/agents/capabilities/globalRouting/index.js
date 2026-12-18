"use strict";

function createGlobalRoutingCapability(host = null) {
  const hasPortfolio = Boolean(host && host.portfolio);
  const tools = hasPortfolio
    ? [
      {
        name: "read_portfolio_status",
        description: "Inspect live cross-project status across all registered ufoo projects: active Missions, Schedule/Heartbeat automations, active workers, and pending Needs You approvals/blockers. Read-only.",
        inputSchema: {
          type: "object",
          properties: {
            project: { type: "string", description: "Optional project name, ID, or path filter. Omit or pass 'all' for every registered project." },
          },
          additionalProperties: false,
        },
        permissions: ["coordination.read"],
        async handler(args = {}) {
          return host.portfolio.getPortfolio({ project: args.project || "" });
        },
      },
      {
        name: "control_project_automation",
        description: "Safely pause/resume project automations (schedules/heartbeats) or pause/resume Missions across one or all registered projects. Never edits code or runs shell commands.",
        inputSchema: {
          type: "object",
          required: ["operation"],
          properties: {
            operation: {
              type: "string",
              enum: [
                "pause_all_automations",
                "resume_all_automations",
                "pause_cron",
                "resume_cron",
                "stop_cron",
                "pause_mission",
                "resume_mission",
                "cancel_mission",
              ],
            },
            project: { type: "string", description: "Target project name/path/ID, or 'all' for pause_all_automations / resume_all_automations." },
            id: { type: "string", description: "Cron task ID or mission ID." },
            mission_id: { type: "string" },
            note: { type: "string" },
          },
          additionalProperties: false,
        },
        permissions: ["portfolio.control"],
        async handler(args = {}) {
          if (["resolve_mission_blocker", "resolve_blocker"].includes(String(args.operation || "").trim().toLowerCase())) {
            return { ok: false, code: "human_decision_required", error: "Mission decisions require the user" };
          }
          return host.portfolio.controlAutomation(args);
        },
      },
      {
        name: "dispatch_to_project",
        description: "Dispatch a directive or task prompt to a specific registered project's main ufoo agent. Useful when coordinating work across multiple projects in one turn.",
        inputSchema: {
          type: "object",
          required: ["project", "prompt"],
          properties: {
            project: { type: "string", description: "Registered project name, ID, or path." },
            prompt: { type: "string", description: "Concrete instruction for that project's main ufoo agent." },
          },
          additionalProperties: false,
        },
        permissions: ["portfolio.control"],
        async handler(args = {}) {
          return host.portfolio.dispatchProjectPrompt(args);
        },
      },
    ]
    : [];

  return {
    id: "global-routing",
    version: "1",
    requires: { ports: ["projectRouting"] },
    requestedPermissions: hasPortfolio ? ["coordination.read", "portfolio.control"] : ["coordination.read"],
    tools,
    promptSections: [
      [
        "You are the global ufoo supervisor and project router across all registered projects.",
        "You have NO coding, file-edit, shell, browser, mac_app, or worker-launch tools.",
        "Use read_portfolio_status to inspect cross-project Missions, automations (Schedules/Heartbeats), active workers, and pending Needs You blockers/approvals.",
        "Use control_project_automation to pause/resume automations or pause/resume Missions across projects when requested. Only users may resolve blockers in the approval inbox or /mission.",
        "For single-project hands-on coding requests that should switch into that project, return a final JSON object: {\"reply\": \"...\", \"project_route\": {\"project_root\": \"...\", \"project_name\": \"...\", \"prompt\": \"...\", \"reason\": \"...\"}} selecting ONLY a registered project.",
        "For multi-project status reports, cross-project automation control, or multi-project coordination (via dispatch_to_project), return {\"reply\": \"...\"} (without project_route) summarizing concrete results and any Needs You items.",
      ].join(" "),
    ],
    contextSources: [
      (_input, h) => h.projectRouting.list(),
      ...(hasPortfolio
        ? [(_input, h) => {
          const p = h.portfolio.getPortfolio({ maxMissionsPerProject: 3 });
          return {
            portfolio_totals: p.totals,
            needs_you_count: p.needs_you.length,
            needs_you_preview: p.needs_you.slice(0, 8).map((item) => ({
              id: item.id,
              kind: item.kind,
              project: item.projectName,
              summary: String(item.prompt || "").slice(0, 140),
            })),
          };
        }]
        : []),
    ],
  };
}

module.exports = { createGlobalRoutingCapability };
