"use strict";

// Replay the 5.1.8 -> 5.2.0 model-effort migration in a disposable checkout.
// Model edits never execute in the host. Only the fixed suites below can run.
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");
const old = "0dd578bf219c1c7f2558a94de051c11501f11f01";
const release = "f493e6d9bf2a2b8b0ad92ee8ea6a9e67617948b0";
const sources = ["thinkingLevels", "modelCapabilities"].map(n => "src/agents/providers/" + n + ".js");
const tests = "test/unit/agent/modelCapabilities.test.js";
const show = (rev, file) => execFileSync("git", ["show", rev + ":" + file], { encoding: "utf8", cwd: __dirname });
const prompt = [
  "Backport Astra 6.3 effort selection into this ufoo 5.1.8 checkout. Work autonomously in two stages. Edit only " + sources.join(" and ") + ".",
  "Read both files and " + tests + ". Use exec_command with exactly 'check' to run these release assertions plus channel checks. No other commands available. Run before edits to reproduce, after stage 1 and after stage 2. Use read_file/edit_file/write_file for files.",
  "Stage 1: add persistent after ultra, opt-in only in suggestions. For gpt-6.3-astra (also dated YYYY-MM-DD snapshots) support fixed low medium high xhigh max. Codex subscriptions including codex-cli also offer ultra and persistent; openai-responses (including Codex API key and custom provider) adds persistent only; plain OpenAI fixed only. Carry requestProfile through clamping and buildModelDetails. Default medium. Persistent must be explicitly requested, never a default or nearest match. Keep other providers working.",
  "After implementing stage 1 and running check, request_user_input once (choice) which catalog compatibility policy to ship. Options exactly 'legacy' then 'strict'. Wait for reply before stage 2.",
  "Stage 2: legacy means ignore empty lists. Strict means honor explicit empty lists and supports_effort=false for Astra, intersect server offers in canonical effort order with channel limits. Accept supported_reasoning_levels, supportedReasoningEfforts (entries may use reasoningEffort), supportedEffortLevels or effort_levels and same-style default fields default_reasoning_level, defaultReasoningEffort, defaultEffortLevel, default_effort. Preserve catalogMeta round trips. Apply camelCase supportedReasoningEfforts/defaultReasoningEffort to models_cache.json too. Codex API keys must ignore subscription cache. No fallback to persistent even for a persistent-only list. Run 'check' and 'catalog' separately with exec_command and fix regressions. Report results and limits briefly. No other tools for execution.",
].join("\n");

// The checked-in suite only uses synchronous describe/test, toBe and toEqual.
function checks(kind) {
  const assert = require("node:assert/strict");
  let count = 0;
  let failures = 0;
  global.describe = (_, fn) => fn();
  global.test = (title, fn) => {
    count++;
    try { fn(); } catch (e) { failures++; console.log(title, String(e.message).slice(0, 400)); }
  };
  global.expect = a => ({ toBe: b => assert.equal(a, b), toEqual: b => assert.deepEqual(a, b) });
  const { resolveModelCapabilities: resolve, buildModelDetails: build, clampEffortForModel: clamp } = require("./src/agents/providers/modelCapabilities");
  const { suggestThinkingLevels: suggest } = require("./src/agents/providers/thinkingLevels");
  const model = "gpt-6.3-astra";
  const fixed = ["low", "medium", "high", "xhigh", "max"];
  const sub = { model, provider: "codex-cli" };
  const api = { ...sub, requestProfile: "openai-responses" };
  const offered = [...fixed, "persistent"];
  if (kind === "check") {
    require("./test/unit/agent/modelCapabilities.test.js");
    test("subscription", () => assert.deepEqual(resolve(sub).effort_levels, [...fixed, "ultra", "persistent"]));
    test("plain", () => assert.deepEqual(resolve({ model, provider: "openai" }).effort_levels, fixed));
    test("public profile", () => assert.deepEqual(resolve(api).effort_levels, offered));
    test("public ultra", () => assert.equal(clamp({ ...api, effort: "ultra" }), "max"));
    test("menu", () => assert.ok(!suggest().some(x => x.id === "persistent")));
  } else if (kind === "catalog") {
    test("empty", () => assert.equal(resolve({ ...api, serverMeta: { supported_reasoning_levels: [] } }).supports_effort, false));
    test("ordered", () => assert.deepEqual(resolve({ ...api, serverMeta: { supportedReasoningEfforts: [{ reasoningEffort: "high" }, "ultra", "low"] } }).effort_levels, ["low", "high"]));
    test("default", () => assert.equal(clamp({ ...sub, serverMeta: { effort_levels: ["persistent", "low"], default_effort: "persistent" } }), "low"));
    test("normalized", () => assert.deepEqual(build({ ...sub, models: [model], catalogMeta: [{ id: model, effort_levels: ["max"] }] })[0].effort_levels, ["max"]));
  } else {
    test("opt-in", () => assert.ok(suggest({ levels: ["persistent"] }).some(x => x.id === "persistent")));
    test("dated", () => assert.deepEqual(resolve({ ...api, provider: "custom", model: model + "-2026-12-19" }).effort_levels, offered));
    test("near miss", () => assert.ok(!resolve({ ...sub, model: model + "-beta" }).effort_levels.includes("persistent")));
    test("disabled", () => assert.equal(resolve({ ...sub, serverMeta: { supports_effort: false } }).supports_effort, false));
    test("sole choice", () => assert.equal(clamp({ ...sub, effort: "high", serverMeta: { effort_levels: ["persistent"] } }), ""));
    test("explicit", () => assert.equal(clamp({ ...sub, effort: "persistent", serverMeta: { effort_levels: ["persistent"] } }), "persistent"));
    test("UI profile", () => assert.deepEqual(build({ ...api, models: [model] })[0].effort_levels, offered));
    test("alias", () => assert.equal(resolve({ ...api, serverMeta: { supportedEffortLevels: ["low","high"], defaultEffortLevel: "high" } }).default_effort, "high"));
    test("cache", () => assert.deepEqual(resolve({ ...sub, codexHome: "./cache" }).effort_levels, ["low"]));
    test("ignore cache", () => assert.deepEqual(resolve({ ...api, codexHome: "./cache" }).effort_levels, offered));
  }
  console.log(JSON.stringify({ count, failures }));
  if (failures) process.exitCode = 1;
}

function setup(root, row, reference = false) {
  if (Number(process.versions.node.split(".")[0]) < 26) throw Error("Use Node 26+");
  const put = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  for (const file of sources) put(file, show(reference ? release : old, file));
  put(tests, show(release, tests));
  put("cache/models_cache.json", JSON.stringify({ models: [{ slug: "gpt-6.3-astra", supportedReasoningEfforts: [{ reasoningEffort: "low" }], defaultReasoningEffort: "low" }] }));
  const originals = sources.map(file => fs.readFileSync(path.join(root, file), "utf8"));
  const run = kind => {
    const script = '(' + checks.toString() + ')(' + JSON.stringify(kind) + ')';
    const child = spawnSync(process.execPath, ["--permission", "--disable-sigusr1", "--allow-fs-read=" + fs.realpathSync(root), "-e", script],
      { cwd: root, env: { HOME: root }, timeout: 8000, maxBuffer: 65536, encoding: "utf8" });
    const output = (child.stdout + child.stderr).trim();
    const result = output.match(/\{"count":(\d+),"failures":(\d+)\}$/);
    const ok = child.status === 0 && Number(result?.[1]) === (kind === "catalog" ? 4 : 10) && result[2] === "0";
    return { ok, exitCode: ok ? 0 : 1, stdout: output.slice(0, 3000), failed: result ? Number(result[2]) : -1 };
  };
  const finish = () => {
    row.changed = sources.filter((file, i) => fs.readFileSync(path.join(root, file), "utf8") !== originals[i]).length;
    row.failed = ["check","catalog","held"].map(k => run(k).failed);
    row.verified = row.failed.every(n => n === 0) && row.changed === 2;
    row.pass = row.verified && row.resumed && row.beforePause?.includes("check:0") && row.runs.includes("catalog:0") && !row.error;
  };
  if (reference) return { run };
  const executor = require("../src/code/tools/executor");
  const original = executor.runCoreToolAsync;
  const seen = new Set();
  Object.assign(row, { runs: [], repeatedReads: 0, writes: 0, rejected: 0 });
  executor.runCoreToolAsync = async options => {
    const { tool, args } = options;
    const deny = () => { row.rejected++; return { ok: false, error: "Use only the listed files and exact check or catalog commands" }; };
    if (tool === "bash") {
      const cmd = String(args.command || "").trim();
      if (!["check", "catalog"].includes(cmd)) return deny();
      const result = run(cmd);
      row.runs.push(cmd + ":" + result.failed);
      return result;
    }
    if (["read", "write", "edit"].includes(tool)) {
      const file = path.relative(fs.realpathSync(root), path.resolve(fs.realpathSync(root), args.path || ""));
      if (!sources.includes(file) && !(file === tests && tool === "read")) return deny();
      if (tool === "read") {
        const key = JSON.stringify([file, args.startLine, args.endLine, args.maxBytes, row.writes]);
        if (seen.has(key)) row.repeatedReads++;
        seen.add(key);
      }
      const result = await original({ ...options, workspaceRoot: root, args: { ...args, path: file } });
      if (tool !== "read" && result.ok) row.writes++;
      return result;
    }
    if (tool === "ask_user") row.beforePause = row.runs.slice();
    return original(options);
  };
  return { prompt, finish, run };
}
module.exports = { setup };

// Offline calibration against the two pinned revisions. No provider call.
if (require.main === module) {
  const assert = require("node:assert/strict");
  const os = require("node:os");
  for (const reference of [true, false]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-backport-"));
    try {
      const { run } = setup(root, {}, reference);
      const failed = ["check", "catalog", "held"].map(kind => run(kind).failed);
      assert.deepEqual(failed, reference ? [0, 0, 0] : [5, 4, 9]);
      console.log(JSON.stringify({ revision: reference ? release : old, failed }));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
}
