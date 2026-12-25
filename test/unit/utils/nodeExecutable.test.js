"use strict";

const {
  resolveNodeExecutable,
  supportsSystemCaVersion,
  nodeSupportsSystemCa,
  resolveNodeSystemCaArgs,
} = require("../../../src/runtime/process/nodeExecutable");

describe("resolveNodeExecutable", () => {
  test("uses current execPath when it still exists", () => {
    const fsModule = { existsSync: jest.fn(() => true) };
    expect(resolveNodeExecutable({
      execPath: "/opt/homebrew/bin/node",
      env: {},
      fsModule,
    })).toBe("/opt/homebrew/bin/node");
  });

  test("falls back to PATH lookup when execPath disappeared", () => {
    const fsModule = { existsSync: jest.fn(() => false) };
    expect(resolveNodeExecutable({
      execPath: "/opt/homebrew/Cellar/node/25.8.0/bin/node",
      env: {},
      fsModule,
    })).toBe("node");
  });

  test("allows explicit override", () => {
    const fsModule = { existsSync: jest.fn(() => false) };
    expect(resolveNodeExecutable({
      execPath: "/missing/node",
      env: { UFOO_NODE_EXECUTABLE: "/custom/node" },
      fsModule,
    })).toBe("/custom/node");
  });

  test("enables --use-system-ca only on Node versions that support it", () => {
    expect(supportsSystemCaVersion("v22.23.5")).toBe(true);
    expect(supportsSystemCaVersion("22.15.0")).toBe(true);
    expect(supportsSystemCaVersion("v22.14.0")).toBe(false);
    expect(supportsSystemCaVersion("v23.9.0")).toBe(true);
    expect(supportsSystemCaVersion("v23.8.0")).toBe(false);
    expect(supportsSystemCaVersion("v26.13.1")).toBe(true);
    expect(supportsSystemCaVersion("v20.19.0")).toBe(false);

    expect(resolveNodeSystemCaArgs("/bundled/node", {
      execPath: "/bundled/node",
      currentVersion: "22.23.5",
    })).toEqual(["--use-system-ca"]);
    expect(resolveNodeSystemCaArgs("/old/node", {
      execPath: "/old/node",
      currentVersion: "22.14.0",
    })).toEqual([]);

    const probe = jest.fn(() => ({ status: 0, stdout: "v22.23.5\n" }));
    expect(nodeSupportsSystemCa("/other/node", { execPath: "/current/node", spawnSyncImpl: probe })).toBe(true);
    expect(probe).toHaveBeenCalledWith("/other/node", ["-v"], expect.any(Object));
  });
});
