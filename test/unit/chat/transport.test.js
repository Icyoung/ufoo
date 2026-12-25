"use strict";

describe("chat transport", () => {
  afterEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
  });

  test("a silent daemon cannot keep a timed-out request or its socket alive", async () => {
    const socket = new (require("events").EventEmitter)();
    socket.write = jest.fn();
    socket.destroy = jest.fn();
    socket.end = jest.fn();
    jest.doMock("net", () => ({ createConnection: (_path, ready) => {
      queueMicrotask(ready); return socket;
    } }));
    jest.doMock("../../../src/runtime/daemon/endpoint", () => ({
      resolveDaemonEndpoint: () => ({ socketPath: "/tmp/test-only.sock" }),
      routeDaemonRequest: (_endpoint, payload) => payload,
    }));
    try {
      const { requestDaemon } = require("../../../src/app/chat/transport");
      await expect(requestDaemon("/tmp/project", { type: "agent_runtime", operation: "tasks" },
        { timeoutMs: 20 })).rejects.toThrow("Daemon request timeout");
      expect(socket.write).toHaveBeenCalledTimes(1);
      expect(socket.destroy).toHaveBeenCalledTimes(1);
      expect(socket.end).not.toHaveBeenCalled();
      expect(socket.listenerCount("data")).toBe(0);
    } finally {
      jest.dontMock("net");
      jest.dontMock("../../../src/runtime/daemon/endpoint");
    }
  });

  test.each([false, true])("requestDaemon preserves operation results only when requested: %s", async (fullResponse) => {
    const { EventEmitter } = require("events");
    const socket = new EventEmitter();
    const response = { type: "response", data: { reply: "Close failed" }, opsResults: [{ action: "close", ok: false, error: "denied" }] };
    socket.write = jest.fn(() => queueMicrotask(() => socket.emit("data", JSON.stringify(response) + "\n")));
    socket.end = jest.fn();
    jest.doMock("net", () => ({ createConnection: jest.fn((_path, ready) => {
      queueMicrotask(ready); return socket;
    }) }));
    jest.doMock("../../../src/runtime/daemon/endpoint", () => ({
      resolveDaemonEndpoint: () => ({ socketPath: "/tmp/test-only.sock" }),
      routeDaemonRequest: (_endpoint, payload) => payload,
    }));
    const { requestDaemon } = require("../../../src/app/chat/transport");
    const result = await requestDaemon("/tmp/project", { type: "close_agent", agent_id: "child" }, { fullResponse });
    expect(result).toEqual(fullResponse ? response : response.data);
    expect(socket.end).toHaveBeenCalled();
    jest.dontMock("net");
    jest.dontMock("../../../src/runtime/daemon/endpoint");
  });

  test.each([
    ["v22.13.0", []],
    ["v22.23.5", ["--use-system-ca"]],
  ])("a new project launches the package binary with the flags supported by Node %s", (version, flags) => {
    const child = { on: jest.fn().mockReturnThis(), unref: jest.fn() };
    const spawn = jest.fn(() => child);
    const spawnSync = jest.fn(() => ({ status: 0, stdout: version + "\n" }));
    jest.doMock("child_process", () => ({ spawn, spawnSync }));
    jest.doMock("fs", () => ({ existsSync: jest.fn((file) => !String(file).endsWith("bin/ufoo.js")) }));
    const node = "/fixture/bin/node";
    const env = jest.replaceProperty(process, "env", { ...process.env, UFOO_NODE_EXECUTABLE: node });
    try {
      const { startDaemon } = require("../../../src/app/chat/transport");
      startDaemon("/tmp/new-project");
      expect(spawn).toHaveBeenCalledWith(node, [
        ...flags, require.resolve("../../../bin/ufoo.js"), "daemon", "--start",
      ], expect.any(Object));
    } finally {
      env.restore();
    }
  });

  test("startDaemon falls back to PATH node when process execPath is stale and handles spawn errors", () => {
    const handlers = {};
    const child = {
      on: jest.fn((event, handler) => {
        handlers[event] = handler;
        return child;
      }),
      unref: jest.fn(),
    };
    const spawn = jest.fn(() => child);
    jest.doMock("child_process", () => ({
      spawn,
      spawnSync: jest.fn(),
    }));
    jest.doMock("fs", () => ({
      existsSync: jest.fn((target) => target !== "/missing/node"),
    }));

    const originalExecPath = process.execPath;
    Object.defineProperty(process, "execPath", {
      value: "/missing/node",
      configurable: true,
    });
    try {
      const { startDaemon } = require("../../../src/app/chat/transport");
      const onError = jest.fn();
      startDaemon("/tmp/project", { onError });
      expect(spawn.mock.calls[0][0]).toBe("node");
      expect(spawn.mock.calls[0][1]).toEqual([
        expect.stringContaining("bin/ufoo.js"),
        "daemon",
        "--start",
      ]);
      expect(child.on).toHaveBeenCalledWith("error", expect.any(Function));
      const err = new Error("spawn failed");
      handlers.error(err);
      expect(onError).toHaveBeenCalledWith(err);
      expect(child.unref).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(process, "execPath", {
        value: originalExecPath,
        configurable: true,
      });
    }
  });
});
