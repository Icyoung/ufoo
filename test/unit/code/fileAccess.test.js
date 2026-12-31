"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createFileAccess, explicitFilePaths, resolveFilePath } = require("../../../src/code/tools/fileAccess");
const { resolveWorkspacePath } = require("../../../src/code/tools/common");
const { runCoreTool, runCoreToolAsync } = require("../../../src/code/tools/executor");
const { runToolCall } = require("../../../src/code/dispatch");

describe("file grants scoped to a host invocation", () => {
  let base, workspaceRoot, file, sibling;
  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-access-"));
    workspaceRoot = path.join(base, "repo");
    fs.mkdirSync(workspaceRoot);
    file = path.join(base, "incident report.md");
    sibling = path.join(base, "other.txt");
    fs.writeFileSync(file, "incident");
    fs.writeFileSync(sibling, "other");
  });
  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

  test("recognizes literal paths, including quotes and home, without authorizing URL suffixes", () => {
    const text = '请读“' + file + '”、' + sibling + '，再看 ~/report.txt 和 https://example.org/other.txt';
    expect(explicitFilePaths(text)).toEqual([file, sibling, path.join(os.homedir(), "report.txt")]);
    expect(explicitFilePaths('@"' + file + '" `' + sibling + '`')).toEqual([file, sibling]);
  });

  test("auto_edit permits the named file for reads only, through sync and async calls", async () => {
    const fileAccess = createFileAccess("auto_edit", [file, base]);
    const options = { workspaceRoot, fileAccess };
    expect(runCoreTool({ ...options, tool: "read", args: { path: file } })).toMatchObject({ ok: true, content: "incident" });
    expect(await runCoreToolAsync({ ...options, tool: "read", args: { path: file } })).toMatchObject({ ok: true, content: "incident" });
    for (const [tool, args] of [
      ["read", { path: sibling }], ["write", { path: file, content: "changed" }],
      ["write", { path: file, mode: "append", content: "extra" }],
      ["edit", { path: file, find: "incident", replace: "changed" }],
    ]) expect(runToolCall({ tool, args }, options)).toMatchObject({ ok: false, error: "path escapes workspace root" });
    expect(fs.readFileSync(file, "utf8")).toBe("incident");
    expect(runToolCall({ tool: "write", args: { path: "ok", content: "in scope" } }, options).ok).toBe(true);
  });

  test("an image grant works without granting access to its siblings or later tasks", () => {
    const image = path.join(base, "chart.png");
    fs.writeFileSync(image, Buffer.from("89504e470d0a1a0a00000000", "hex"));
    const read = fileAccess => runToolCall({ tool: "read_image", args: { path: image } }, { workspaceRoot, fileAccess });
    expect(read(createFileAccess("auto_edit", [image]))).toMatchObject({ ok: true, mediaType: "image/png" });
    expect(read(createFileAccess("auto_edit"))).toMatchObject({ ok: false });
    expect(read(createFileAccess("supervised", [image]))).toMatchObject({ ok: false });
  });

  test("a missing path and a retargeted link confer no auto_edit read access", () => {
    const future = path.join(base, "future");
    const link = path.join(base, "link");
    fs.symlinkSync(file, link);
    const options = { workspaceRoot, fileAccess: createFileAccess("auto_edit", [future, link]) };
    expect(resolveFilePath(options, link, "read").resolved).toBe(fs.realpathSync(file));
    fs.unlinkSync(link);
    fs.symlinkSync(sibling, link);
    fs.writeFileSync(future, "new");
    expect(() => resolveFilePath(options, link, "read")).toThrow();
    expect(() => resolveFilePath(options, future, "read")).toThrow();
  });

  test("full_access can create, append and edit outside without changing the workspace or strict callers", () => {
    const target = path.join(base, "output", "report");
    let mode = "full_access";
    const options = { workspaceRoot, fileAccess: createFileAccess(() => mode) };
    const run = (tool, args) => runToolCall({ tool, args: { path: target, ...args } }, options);
    expect(run("write", { content: "draft" })).toMatchObject({ ok: true, workspaceRoot });
    expect(run("write", { mode: "append", content: " 1" }).ok).toBe(true);
    expect(run("edit", { find: "draft", replace: "final" }).ok).toBe(true);
    expect(run("read")).toMatchObject({ content: "final 1" });
    expect(() => resolveWorkspacePath(workspaceRoot, target)).toThrow("path escapes workspace root");
    mode = "supervised";
    expect(run("read", { permissionMode: "full_access", fileAccess: options.fileAccess }).ok).toBe(false);
    expect(run("write", { content: "bad" }).ok).toBe(false);
    expect(fs.readFileSync(target, "utf8")).toBe("final 1");
  });
});
