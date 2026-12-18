"use strict";

const fs = require("fs");
const os = require("os");
const net = require("net");
const path = require("path");
const { getUfooPaths } = require("../../../src/coordination/state/paths");
const { createMissionEngine } = require("../../../src/runtime/daemon/missionEngine");
const { createCommandExecutor } = require("../../../src/app/chat/commandExecutor");
const { parseCommand } = require("../../../src/app/chat/commands");
const { requestMission, missionReply } = require("../../../src/app/chat/missionClient");

describe("Mission UI decision receipts", () => {
  let controllerRoot, project, engine, item;
  const step = { mission_id: "web:1", step_id: "build:0" };
  beforeEach(async () => {
    controllerRoot = fs.mkdtempSync(path.join(os.tmpdir(), "um-"));
    project = path.join(controllerRoot, "app");
    fs.mkdirSync(project);
    engine = createMissionEngine({ projectRoot: project });
    engine.create({ id: step.mission_id, title: "UI", steps: [{ id: step.step_id, gate: true }] });
    await engine.verifyStep(step);
    [item] = engine.listPendingBlockers();
  });
  afterEach(() => fs.rmSync(controllerRoot, { recursive: true, force: true }));

  test.each(["先不要继续", "approve", "retry", "skip"])("reply %s stays a note even if it matches an option", async text => {
    const reply = missionReply({ id: item.id, text }, [item]);
    expect(reply.args).toMatchObject({ ...step, action: "note", note: text, blocker_id: item.blocker.id });
    expect((await engine.handleOperation(reply.args)).mission.status).toBe("needs_you");
    expect(engine.listPendingBlockers()[0].blocker.last_note).toBe(text);
    expect(engine.listPendingBlockers()[0].id).toBe(item.id);
  });

  test("never falls back to a different pending item, wrong project or old decision", async () => {
    const payload = { id: "mission:obsolete", mission_action: "approve" };
    expect(missionReply(payload, [item]).ok).toBe(false);
    expect(missionReply({ id: item.id, mission_action: "not_an_option" }, [item]).ok).toBe(false);
    const reply = missionReply({ ...payload, id: item.id }, [item]);
    expect(await engine.handleOperation({ ...reply.args, project_id: "another-project" })).toMatchObject({ ok: false, code: "wrong_project" });
    const rev = engine.get(step.mission_id).digest.revision;
    engine.pause(step.mission_id);
    expect((await engine.handleOperation({ ...step, operation: "resume", expected_revision: rev })).ok).toBe(false);
    await engine.resume(step.mission_id);
    expect((await engine.handleOperation(reply.args)).ok).toBe(false);
    expect(engine.listPendingBlockers()[0].id).not.toBe(item.id);
  });

  test("offline and mismatched responses cannot dismiss a decision", async () => {
    const { args } = missionReply({ id: item.id, mission_action: "approve" }, [item]);
    const request = jest.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ type: "runtime_result", request_id: "someone-else", data: { ok: true } });
    expect((await requestMission(project, args, { request })).ok).toBe(false);
    expect((await requestMission(project, args, { request })).ok).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
    expect(engine.listPendingBlockers()).toHaveLength(1);
  });

  test("routes project-scoped runtime requests over a real socket, waits for commit, and rejects a replay", async () => {
    const sock = getUfooPaths(controllerRoot).ufooSock;
    fs.mkdirSync(path.dirname(sock), { recursive: true });
    const sent = [];
    const server = net.createServer(client => {
      client.once("data", async chunk => {
        const payload = JSON.parse(chunk.toString());
        sent.push(payload);
        const data = await engine.handleOperation(payload.arguments);
        client.end(JSON.stringify({ type: "runtime_result", request_id: payload.request_id, data }) + "\n");
      });
    });
    await new Promise((resolve, reject) => server.once("error", reject).listen(sock, resolve));
    try {
      const reply = missionReply({ id: item.id, mission_action: "approve" }, [item]);
      expect(await requestMission(reply.root, reply.args, { controllerRoot })).toMatchObject({ ok: true, status: "completed" });
      expect(sent[0]).toMatchObject({ type: "agent_runtime", operation: "missions", project_root: fs.realpathSync(project),
        arguments: { ...step, action: "approve", project_id: item.projectId } });
      expect((await requestMission(reply.root, reply.args, { controllerRoot })).ok).toBe(false);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  test("TUI decisions refer to the last displayed blocker and check the response", async () => {
    const logMessage = jest.fn();
    const request = jest.fn(async (_root, message) => ({
      type: "runtime_result", request_id: message.request_id, data: await engine.handleOperation(message.arguments),
    }));
    const { executeCommand } = createCommandExecutor({ projectRoot: project, parseCommand, logMessage, requestDaemon: request });
    await executeCommand("/mission approve web:1");
    expect(request).not.toHaveBeenCalled();
    await executeCommand("/mission show web:1");
    expect(logMessage).toHaveBeenLastCalledWith("system", expect.stringContaining("checks not run"));
    await executeCommand("/mission note web:1 build:0 先不要继续");
    expect(engine.get(step.mission_id).mission.steps[0].notes).toContain("先不要继续");
    engine.pause(step.mission_id);
    await engine.resume(step.mission_id);
    await executeCommand("/mission approve web:1");
    expect(logMessage).toHaveBeenLastCalledWith("error", expect.stringMatching(/decision/));
    expect(engine.listPendingBlockers()).toHaveLength(1);
    await executeCommand("/mission show web:1");
    await executeCommand("/mission approve web:1");
    expect(logMessage).toHaveBeenLastCalledWith("system", expect.stringContaining("completed"));
  });
});
