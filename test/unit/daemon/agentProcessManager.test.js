"use strict";

const { EventEmitter } = require("events");
jest.mock("child_process", () => ({ ...jest.requireActual("child_process"), spawnSync: jest.fn() }));

const { AgentProcessManager } = require("../../../src/runtime/daemon/agentProcessManager");
const { isAgentPidAlive, isMetaActive } = require("../../../src/coordination/bus/utils");
const { spawnSync } = require("child_process");

function fakeChild() {
  const child = new EventEmitter();
  child.kill = jest.fn();
  child.unref = jest.fn();
  return child;
}

describe("AgentProcessManager", () => {
  afterEach(() => { jest.restoreAllMocks(); spawnSync.mockReset(); });

  test("status never spawns ps for the current host or its six live workers, but rechecks detached PIDs", () => {
    const manager = new AgentProcessManager("/tmp/project");
    const kill = jest.spyOn(process, "kill").mockReturnValue(true);
    spawnSync.mockReturnValue({ status: 0, stdout: "/usr/bin/unrelated" });
    const children = Array.from({ length: 6 }, (_, n) => Object.assign(fakeChild(), {
      pid: 92000 + n, spawnfile: process.execPath, exitCode: null, signalCode: null,
    }));
    children.forEach((child, i) => manager.register("child-" + i, child));
    const now = jest.spyOn(Date, "now");
    for (let round = 0; round < 4; round++) {
      now.mockReturnValue((round + 1) * 3000);
      expect(isAgentPidAlive(process.pid)).toBe(true);
      for (const child of children) expect(isMetaActive({ status: "active", pid: child.pid })).toBe(true);
    }
    expect(spawnSync).not.toHaveBeenCalled();
    expect(kill).toHaveBeenCalledWith(children[0].pid, 0);
    kill.mockImplementationOnce(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
    expect(isAgentPidAlive(children[0].pid)).toBe(false);
    manager.cleanup({ terminate: false });
    expect(isAgentPidAlive(children[0].pid)).toBe(false);
    expect(spawnSync).toHaveBeenCalledWith("ps", ["-p", "92000", "-o", "comm="], expect.any(Object));
  });

  test("a late exit cannot invalidate a replacement and a reused PID needs fresh verification", () => {
    jest.spyOn(process, "kill").mockReturnValue(true);
    spawnSync.mockReturnValue({ status: 0, stdout: "/usr/bin/unrelated" });
    const manager = new AgentProcessManager("/tmp/project");
    const worker = () => Object.assign(fakeChild(), { pid: 93001, spawnfile: process.execPath, exitCode: null, signalCode: null });
    const first = worker(), second = worker();
    expect(isAgentPidAlive(first.pid)).toBe(false);
    manager.register("child", first);
    manager.register("child", second);
    first.emit("exit", 0);
    expect(manager.get("child")).toBe(second);
    expect(isAgentPidAlive(second.pid)).toBe(true);
    expect(spawnSync).toHaveBeenCalledTimes(1);
    second.signalCode = "SIGTERM";
    expect(isAgentPidAlive(second.pid)).toBe(false);
    expect(spawnSync).toHaveBeenCalledTimes(2);
    manager.cleanup({ terminate: false });
  });

  test("terminates managed children for legacy project-daemon cleanup", () => {
    const manager = new AgentProcessManager("/tmp/project");
    const child = fakeChild();
    manager.register("codex:one", child);

    manager.cleanup();

    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(child.unref).not.toHaveBeenCalled();
    expect(manager.count()).toBe(0);
  });

  test("detaches runners for global-daemon replacement without removing unrelated listeners", () => {
    const manager = new AgentProcessManager("/tmp/project");
    const child = fakeChild();
    const externalExitListener = jest.fn();
    child.on("exit", externalExitListener);
    manager.register("codex:one", child);

    manager.cleanup({ terminate: false });

    expect(child.kill).not.toHaveBeenCalled();
    expect(child.unref).toHaveBeenCalledTimes(1);
    expect(child.listeners("exit")).toEqual([externalExitListener]);
    expect(manager.count()).toBe(0);
  });
});
