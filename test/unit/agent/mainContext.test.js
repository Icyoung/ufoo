"use strict";

const { formatRuntimeContext } = require("../../../src/agents/prompts/mainContext");
const { buildMainAgentPrompt } = require("../../../src/agents/prompts/mainAgent");
const { buildActiveMissionsContext } = require("../../../src/coordination/missions/dag");

function makeContext(label) {
  const note = "quoted \"notes\"\n".repeat(2000);
  const missions = Array.from({ length: 12 }, (_, i) => ({
    id: label + i, title: "project " + label, status: i < 8 ? "needs_you" : "active", owner_session_id: "owner-" + i,
    updated_at: "2026-12-" + String(i + 1).padStart(2, "0"), goal: note, generation: 4, steps: [],
  }));
  const current = missions[9];
  current.steps = Array.from({ length: 12 }, (_, i) => ({
    id: "step-" + i, title: "Inspect " + i, status: i === 10 ? "running" : "done", summary: note, evidence: Array(10).fill(note.slice(0, 300)),
    ...(i === 10 && { acceptance_criteria: ["check the final column"], blocker: { reason: "awaiting schema" } }),
  }));
  const meta = { mission_id: current.id, task_id: "latest", generation: 4, step_id: "step-10", source: "mission_report" };
  const activeMissions = buildActiveMissionsContext(missions, { maxMissions: 5, missionId: current.id, ownerSessionId: "owner-11" });
  const assigned = { taskId: meta.task_id, status: "reported", workerId: "w1", report: { phase: "done", summary: "column checked" },
    acceptanceCriteria: ["check the final column", note] };
  return [
    { summary: note, active_agents: Array(20).fill({ id: "admin", nickname: note.slice(0, 500) }) },
    { decisions: [{ title: "Do not commit" }, ...Array(8).fill({ title: note.slice(0, 400) })] },
    { memory: note },
    { activeMissions },
    { delegatedTasks: [assigned, ...Array(8).fill({ title: note.slice(0, 800), status: "running" })] },
    { requestMeta: meta },
    { capabilityId: "skills", value: { extras: note } },
  ];
}

test("small inputs preserve all fields and redact sensitive properties before serialization", () => {
  const data = [{ requestMeta: { task_id: "job", access_token: "hidden" } }, { delegatedTasks: [] }];
  const text = formatRuntimeContext(data);
  expect(text).not.toContain("hidden");
  expect(JSON.parse(text.split("\n").at(-1))).toEqual([
    { requestMeta: { task_id: "job", access_token: "[REDACTED]" } }, { delegatedTasks: [] },
  ]);
  expect(data[0].requestMeta.access_token).toBe("hidden");
});

test.each(["project-a", "project-b"])("keeps the wake, step, report, and decisions in an oversized %s context", project => {
  const context = makeContext(project);
  const original = JSON.stringify(context);
  expect(original.length).toBeGreaterThan(16000);
  const text = formatRuntimeContext(context);
  expect(buildMainAgentPrompt({ workspaceRoot: "/workspace", context }).endsWith(text)).toBe(true);
  const json = text.slice(text.indexOf("\n") + 1);
  expect(json.length).toBeLessThanOrEqual(16000);
  const entries = JSON.parse(json);
  expect(entries[0].truncated).toBe(true);
  expect(entries.find(e => e.requestMeta).requestMeta).toMatchObject({ task_id: "latest", mission_id: project + 9 });
  const mission = entries.find(e => e.activeMissions).activeMissions[0];
  expect(mission.id).toBe(project + 9);
  expect(mission.steps[0]).toMatchObject({ id: "step-10", acceptance_criteria: ["check the final column"],
    blocker: { reason: "awaiting schema" } });
  expect(entries.find(e => e.delegatedTasks).delegatedTasks[0]).toMatchObject({
    taskId: "latest", report: { phase: "done", summary: "column checked" },
  });
  expect(entries.find(e => e.decisions).decisions[0].title).toBe("Do not commit");
  expect(context.find(e => e.activeMissions).activeMissions[1].owner_session_id).toBe("owner-11");
  expect(JSON.stringify(context)).toBe(original);
});
