"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createMission } = require("../../../src/coordination/missions");
const { createMissionEngine } = require("../../../src/runtime/daemon/missionEngine");
const { createDaemonCronController } = require("../../../src/runtime/daemon/cronOps");
const {
  collectGlobalPortfolio,
  controlProjectAutomation,
  dispatchProjectPrompt,
} = require("../../../src/runtime/daemon/globalPortfolio");

function makeProject(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(root, ".ufoo", "run"), { recursive: true });
  return root;
}

describe("globalPortfolio cross-project supervisor", () => {
  const dirs = [];
  afterEach(() => {
    while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
  });

  test("aggregates Missions, Automations, and Needs You across dormant and active projects", async () => {
    const projA = makeProject("ufoo-port-a-");
    const projB = makeProject("ufoo-port-b-");
    dirs.push(projA, projB);

    // Project A (dormant on disk): 1 blocked mission + 1 active cron task
    const engineA = createMissionEngine({
      projectRoot: projA,
      runVerifyCommand: async () => ({ ok: false, exitCode: 1, timedOut: false, command: "npm test", cwd: projA, durationMs: 5, excerpt: "boom" }),
    });
    engineA.create({
      id: "m-a1",
      title: "Fix API",
      goal: "Stabilize API",
      steps: [{ id: "s1", title: "Run tests", objective: "Make green", verify_commands: ["npm test"], max_retries: 0 }],
    });
    await engineA.verifyStep({ mission_id: "m-a1", step_id: "s1", auto_wake: false });

    const cronA = createDaemonCronController({ projectRoot: projA, dispatch: jest.fn(), log: jest.fn() });
    cronA.handleCronOp({ operation: "start", every: "10m", target: "ufoo-agent", prompt: "nightly check" });
    // Stop in-memory timer without wiping persisted file? Just don't call stopAll (timers are unref'd).

    // Project B (active in runtimeManager): 1 active mission + 1 live waiting_user interaction
    createMission(projB, {
      id: "m-b1",
      title: "Ship UI",
      goal: "Finish desktop panel",
      steps: [{ id: "ui", title: "Build UI", objective: "Add panel" }],
    });
    const fakeCronB = createDaemonCronController({ projectRoot: projB, dispatch: jest.fn(), log: jest.fn() });
    fakeCronB.handleCronOp({ operation: "start", kind: "heartbeat", mission_id: "m-b1", every: "5m" });

    const fakeRuntimeManager = {
      status: () => ({
        runtimes: [{ project_root: projB, project_id: "proj-b", project_name: path.basename(projB), state: "active" }],
      }),
      entryForRoot: (root) => {
        if (fs.realpathSync(root) !== fs.realpathSync(projB)) return null;
        return {
          runtime: {
            state: "active",
            hostHandle: {
              runtime: {
                resource: (name) => {
                  if (name === "cronController") return fakeCronB;
                  if (name === "agentHost") {
                    return {
                      missions: createMissionEngine({ projectRoot: projB }),
                      listTasks: () => ({
                        tasks: [{
                          taskRunId: "run-99",
                          sessionId: "main-default",
                          status: "waiting_user",
                          interaction: { id: "int-1", kind: "approval", prompt: "Allow deploy?", createdAt: "2026-12-09T10:00:00Z" },
                        }],
                      }),
                    };
                  }
                  return null;
                },
              },
            },
          },
        };
      },
    };

    const listProjects = () => [
      { project_root: projA, project_id: "proj-a", project_name: "Alpha" },
      { project_root: projB, project_id: "proj-b", project_name: "Beta" },
    ];

    const portfolio = collectGlobalPortfolio({ listProjects, runtimeManager: fakeRuntimeManager });
    expect(portfolio.ok).toBe(true);
    expect(portfolio.totals.projects).toBe(2);
    expect(portfolio.totals.active_projects).toBe(1);
    expect(portfolio.totals.active_missions).toBe(1);
    expect(portfolio.totals.needs_you_missions).toBe(1);
    expect(portfolio.totals.active_automations).toBe(2);
    expect(portfolio.totals.pending_approvals).toBe(2); // 1 mission_blocker (A) + 1 interaction (B)
    expect(portfolio.needs_you.map((i) => i.kind).sort()).toEqual(["approval", "mission_blocker"]);

    // Pause all automations globally -> updates both dormant A (on disk) and active B (in memory)
    const paused = await controlProjectAutomation({
      project: "all",
      operation: "pause_all_automations",
      listProjects,
      runtimeManager: fakeRuntimeManager,
    });
    expect(paused.ok).toBe(true);
    expect(paused.affected).toBe(2);
    expect(fakeCronB.isGlobalPaused()).toBe(true);

    const afterPause = collectGlobalPortfolio({ listProjects, runtimeManager: fakeRuntimeManager });
    expect(afterPause.totals.active_automations).toBe(0);
    expect(afterPause.totals.paused_automations).toBe(2);

    // Resolve project A's mission blocker from global supervisor
    const projectDaemon = {
      async request(root, request) {
        expect(root).toBe(fs.realpathSync(projA));
        expect(request.operation).toBe("missions");
        return { ok: true, payload: await engineA.handleOperation(request.arguments) };
      },
    };
    const decision = {
      project: "Alpha",
      operation: "resolve_mission_blocker",
      globalDaemon: projectDaemon,
      blocker_id: engineA.listPendingBlockers()[0].blocker.id,
      mission_id: "m-a1",
      step_id: "s1",
      action: "retry",
      note: "Try again after env fix",
      listProjects,
      runtimeManager: fakeRuntimeManager,
    };
    expect(await controlProjectAutomation({ ...decision, action: "" })).toMatchObject({ ok: false, code: "invalid_arguments" });
    const resolved = await controlProjectAutomation(decision);
    expect(resolved.ok).toBe(true);
    expect(resolved.mission.status).toBe("active");
    expect(await controlProjectAutomation(decision)).toMatchObject({ ok: false, code: "stale_blocker" });

    // Dispatch to registered project works; unregistered project is rejected
    const fakeGlobalDaemon = {
      request: jest.fn().mockResolvedValue({ ok: true, payload: { reply: "On it" } }),
    };
    const okDispatch = await dispatchProjectPrompt({
      project: "Beta",
      prompt: "Continue Ship UI",
      listProjects,
      runtimeManager: fakeRuntimeManager,
      globalDaemon: fakeGlobalDaemon,
    });
    expect(okDispatch.ok).toBe(true);
    expect(okDispatch.reply).toBe("On it");

    const badDispatch = await dispatchProjectPrompt({
      project: "/unregistered/nope",
      prompt: "Hack",
      listProjects,
      runtimeManager: fakeRuntimeManager,
      globalDaemon: fakeGlobalDaemon,
    });
    expect(badDispatch.ok).toBe(false);
    expect(badDispatch.code).toBe("project_not_found");
  });
});
