const os = require("os");
const path = require("path");
const { getControllerDir, canonicalPath } = require("../../src/storage/home");
const {
  normalizeProjectRoot,
  resolveGlobalControllerProjectRoot,
  resolveGlobalControllerUfooDir,
  isGlobalControllerProjectRoot,
} = require("../../src/runtime/projects");

describe("globalMode helpers", () => {
  test("resolveGlobalControllerProjectRoot anchors global chat to $UFOO_HOME/controller", () => {
    const expected = canonicalPath(getControllerDir());
    expect(resolveGlobalControllerProjectRoot()).toBe(expected);
    expect(resolveGlobalControllerUfooDir()).toBe(expected);
    expect(resolveGlobalControllerProjectRoot()).not.toBe(path.resolve(os.homedir()));
  });

  test("isGlobalControllerProjectRoot matches controller root aliases", () => {
    const controllerDir = canonicalPath(getControllerDir());
    expect(isGlobalControllerProjectRoot(controllerDir)).toBe(true);
    expect(isGlobalControllerProjectRoot(`${controllerDir}/`)).toBe(true);
    expect(isGlobalControllerProjectRoot("/tmp/not-controller")).toBe(false);
  });

  test("normalizeProjectRoot trims trailing slashes for existing paths", () => {
    const home = path.resolve(os.homedir());
    expect(normalizeProjectRoot(`${home}/`)).toBe(home);
  });
});
