"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  createMission,
  readMission,
  listMissions,
  mutateMission,
  validateStepDag,
  recomputeMissionState,
  summarizeProjectMissions,
  buildActiveMissionsContext,
} = require("../../../src/coordination/missions");

function makeTmpProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-missions-test-"));
}

describe("coordination missions store and DAG", () => {
  const dirs = [];
  afterEach(() => {
    while (dirs.length) {
      fs.rmSync(dirs.pop(), { recursive: true, force: true });
    }
  });

  test("creates a durable mission and promotes root steps to ready", () => {
    const root = makeTmpProject();
    dirs.push(root);
    const { mission, newlyReadyStepIds } = createMission(root, {
      id: "m-auth",
      title: "Auth refactor",
      goal: "Refactor auth and verify tests",
      steps: [
        { id: "design", title: "Design contract", objective: "Specify auth flow" },
        { id: "build", title: "Implement", objective: "Code changes", depends_on: ["design"], verify_commands: ["npm test"] },
        { id: "review", title: "Review", objective: "Audit diff", depends_on: ["build"], gate: true },
      ],
    });

    expect(mission.id).toBe("m-auth");
    expect(mission.status).toBe("active");
    expect(mission.autonomy_mode).toBe("continuous");
    expect(newlyReadyStepIds).toEqual(["design"]);
    expect(mission.steps.map((s) => `${s.id}:${s.status}`)).toEqual([
      "design:ready",
      "build:pending",
      "review:pending",
    ]);

    const reloaded = readMission(root, "m-auth");
    expect(reloaded.id).toBe("m-auth");
    expect(reloaded.progress.total).toBe(3);
    expect(reloaded.progress.ready).toBe(1);
    expect(listMissions(root).length).toBe(1);
  });

  test("rejects cyclic and unknown step dependencies", () => {
    expect(() => validateStepDag([
      { id: "a", depends_on: ["b"] },
      { id: "b", depends_on: ["a"] },
    ])).toThrow(/cyclic dependency/i);

    expect(() => validateStepDag([
      { id: "a", depends_on: ["missing"] },
    ])).toThrow(/unknown step/i);
  });

  test("unlocks dependent steps and transitions mission to completed", () => {
    const root = makeTmpProject();
    dirs.push(root);
    createMission(root, {
      id: "m-seq",
      title: "Sequential",
      goal: "Two steps",
      steps: [
        { id: "s1", title: "Step 1", objective: "First" },
        { id: "s2", title: "Step 2", objective: "Second", depends_on: ["s1"] },
      ],
    });

    const first = mutateMission(root, "m-seq", (doc) => {
      doc.steps[0].status = "done";
    });
    expect(first.newlyReadyStepIds).toEqual(["s2"]);
    expect(first.mission.status).toBe("active");

    const second = mutateMission(root, "m-seq", (doc) => {
      doc.steps[1].status = "done";
    });
    expect(second.mission.status).toBe("completed");
    expect(second.mission.completed_at).toBeTruthy();

    const summary = summarizeProjectMissions(root);
    expect(summary.counts.completed).toBe(1);
    expect(summary.counts.active).toBe(0);
    expect(buildActiveMissionsContext(listMissions(root))).toEqual([]);
  });

  test("recomputeMissionState prioritizes needs_you and clears blocker when resolved", () => {
    const doc = {
      id: "m-gate",
      title: "Gate test",
      goal: "Test blocker",
      status: "active",
      blocker: null,
      steps: [
        { id: "s1", title: "S1", status: "needs_you", depends_on: [], blocker: { kind: "gate_approval", reason: "Check migration" } },
        { id: "s2", title: "S2", status: "pending", depends_on: ["s1"] },
      ],
    };
    recomputeMissionState(doc);
    expect(doc.status).toBe("needs_you");
    expect(doc.blocker.kind).toBe("gate_approval");

    doc.steps[0].status = "done";
    doc.steps[0].blocker = null;
    const { newlyReadyStepIds } = recomputeMissionState(doc);
    expect(doc.status).toBe("active");
    expect(doc.blocker).toBeNull();
    expect(newlyReadyStepIds).toEqual(["s2"]);
  });
});
