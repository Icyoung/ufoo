"use strict";

const { createMissionsCapability } = require("../../../src/agents/capabilities/missions");

const mission = { id: "active" };
const pending = { missionId: mission.id, status: "running", report: { phase: "start" } };

function fixture() {
  const messages = [];
  const awaitingWorkerReports = jest.fn(() => true);
  const coordination = { missions: { get: () => ({ digest: { title: "Work" } }) }, awaitingWorkerReports };
  const { policy } = createMissionsCapability({ coordination });
  const step = (turnId, name, data, batchSize = 1, args = {}) => policy.afterTool({
    messages, call: { name, args }, result: { ok: true, result: data }, turnId, batchSize,
  });
  const dispatch = () => step(1, "manage_mission", { mission, dispatches: [{ ok: true }] });
  const read = (tasks, batchSize = 1) => step(2, "read_task_reports", { tasks }, batchSize);
  const before = () => policy.beforeTurn({ messages });
  return { dispatch, read, step, before, awaitingWorkerReports };
}

describe("owner waiting for mission workers", () => {
  test.each(["dispatch", "accept"])("one pending-only check after %s waits once", action => {
    const { dispatch, read, step, before, awaitingWorkerReports } = fixture();
    if (action === "dispatch") dispatch();
    else step(1, "accept_task", { mission, task: { status: "accepted" } });
    expect(before()).toBeUndefined();
    read([pending, { missionId: mission.id, status: "queued" }, { missionId: "prior", status: "accepted" }]);
    expect(before()).toEqual({ waitingForWorkers: true, finalText: "⏳ Work" });
    expect(awaitingWorkerReports).toHaveBeenCalledWith(mission.id);
    expect(before()).toBeUndefined();
  });

  test.each([
    ["empty", []],
    ["unrelated", [pending, { ...pending, missionId: "other" }]],
    ["question", [{ ...pending, waitingForUser: true }]],
    ["question in a raw report", [{ ...pending, report: { phase: "start", meta: { waitingForUser: true } } }]],
    ["only old reports", [{ ...pending, status: "accepted" }]],
    ["new result", [pending, { ...pending, status: "reported" }]],
    ["progress", [{ ...pending, report: { phase: "progress" } }]],
    ["multiple tools", [pending], 2],
  ])("preserves the next owner inference for %s", (_, tasks, batchSize = 1) => {
    const { dispatch, read, before, awaitingWorkerReports } = fixture();
    dispatch();
    read(tasks, batchSize);
    expect(before()).toBeUndefined();
    expect(awaitingWorkerReports).not.toHaveBeenCalled();
  });

  test("a standalone status question and a racing delivery never yield early", () => {
    const { dispatch, read, before, awaitingWorkerReports } = fixture();
    read([pending]);
    expect(before()).toBeUndefined();
    dispatch();
    read([pending]);
    awaitingWorkerReports.mockReturnValue(false);
    expect(before()).toBeUndefined();
    expect(awaitingWorkerReports).toHaveBeenCalledTimes(1);
  });

  test("general polls count separate turns and reset on other work", () => {
    const { dispatch, step, before } = fixture();
    dispatch();
    step(2, "list_agents", {}, 2);
    step(2, "read_bus_summary", {}, 2);
    expect(before()).toBeUndefined();
    step(3, "read", {});
    step(4, "manage_mission", {}, 1, { operation: "get", mission_id: mission.id });
    expect(before()).toBeUndefined();
    step(5, "list_agents", {});
    expect(before().waitingForWorkers).toBe(true);
  });
});

describe("verified worker report wakes", () => {
  const data = {
    mission: { id: "active", status: "active" }, mission_decision: "done", verify_result: { ok: true },
    task: { missionId: "active", taskId: "job", stepId: "api", status: "accepted" },
  };
  function review(overrides = {}, context = {}, canWait = true) {
    const messages = [];
    const digest = { steps: [
      { id: "api", status: "done", title: "API" },
      { id: "ui", status: "running", title: "UI", delivery: { pending: 1 } },
    ] };
    const coordination = { missions: { get: () => ({ digest }) }, awaitingWorkerReports: () => canWait };
    const { policy } = createMissionsCapability({ coordination });
    policy.afterTool({ messages, turnId: "one", requestKind: "system_wake", taskId: "job", batchSize: 1,
      call: { name: "accept_task", args: { task_id: "job" } }, result: { ok: true, result: { ...data, ...overrides } },
      ...context });
    return policy.beforeTurn({ messages });
  }
  test("yields only after that worker's verified result with no live owner action", () => {
    expect(review()).toEqual({ waitingForWorkers: true, finalText: "✓ API · ⏳ UI" });
    expect(review({}, {}, false)).toBeUndefined();
  });

  test.each([
    ["user request", {}, { requestKind: "user" }],
    ["another report", {}, { taskId: "another" }],
    ["mixed work", {}, { batchSize: 2 }],
    ["failed check", { verify_result: { ok: false } }, {}],
    ["deferred verification", { mission_decision: "deferred_verify" }, {}],
    ["replan", { mission_decision: "replanned" }, {}],
    ["failed dispatch", { dispatches: [{ ok: false }] }, {}],
    ["owner decision", { blocker: { reason: "pending" } }, {}],
    ["warning", { warning: "stale" }, {}],
    ["completed goal", { mission: { id: "active", status: "completed" } }, {}],
  ])("preserves control for %s", (_, result, context) => {
    expect(review(result, context)).toBeUndefined();
  });
});
