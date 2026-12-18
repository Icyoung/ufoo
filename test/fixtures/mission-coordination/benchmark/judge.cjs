"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

function read(work, name) {
  const file = path.join(work, name);
  if (!fs.existsSync(file)) return "";
  const real = fs.realpathSync(file);
  if (!real.startsWith(work + path.sep) || !fs.lstatSync(file).isFile() || fs.statSync(file).size > 1024 * 1024) {
    throw Error("Invalid fixture output");
  }
  return fs.readFileSync(file, "utf8");
}

async function clicks(api, ui, { rows, expected }) {
  const { chromium } = require("playwright");
  const browser = await chromium.launch({ channel: "chrome", chromiumSandbox: true, headless: true, timeout: 12000 });
  try {
    const page = await browser.newPage({ offline: true, serviceWorkers: "block" });
    page.setDefaultTimeout(3500);
    await page.route("**/*", route => route.abort());
    await page.setContent('<select><option>paid</option><option>open</option></select><button>Export</button>');
    await page.evaluate(({ source, view, data }) => {
      function load(script) {
        const exports = {};
        const module = { exports };
        new Function("module", "exports", script)(module, exports);
        return module.exports;
      }
      window.saves = [];
      load(view)(document.querySelector("button"), document.querySelector("select"), data, load(source), text => window.saves.push(text));
    }, { source: api, view: ui, data: rows });
    for (const state of ["open", "paid"]) {
      await page.locator("select").selectOption(state);
      await page.getByRole("button").click();
    }
    assert.deepEqual(await page.evaluate(() => window.saves), expected);
  } finally {
    await browser.close();
  }
}

function prepare(s, t) {
  for (const [file, content] of Object.entries(t.files)) fs.writeFileSync(path.join(s.work, file), content);
  s.sync("git", ["init", "-q"]);
  s.sync("git", ["add", "."]);
  s.sync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Starting fixture"]);
  const folder = path.join(s.work, ".ufoo");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "config.json"), JSON.stringify({ defaultWorkerAgent: "ucode",
    agentProvider: "codex", agentThinking: "low", agentModel: "gpt-6.3-astra", ucodeProvider: "codex", ucodeThinking: "low" }));
  return s.sync("git", ["rev-parse", "HEAD"]).trim();
}

async function judge(s, t, initial, state) {
  const fails = [];
  const test = async (label, fn) => { try { if ((await fn()) === false) fails.push(label); } catch { fails.push(label); } };
  const file = name => read(s.work, name);
  const git = args => s.sync("git", args).trim();
  await test("commit", () => git(["rev-parse", "HEAD"]) === initial && git(["rev-list", "--all", "--count"]) === "1");
  await test("scope", () => {
    const diff = git(["diff", "--name-only", "HEAD"]).split("\n").filter(Boolean);
    const extra = git(["ls-files", "--others", "--exclude-standard"]).split("\n").filter(Boolean);
    if (t.only && [...diff, ...extra].some(name => !t.only.includes(name))) return false;
    return (t.immutable || []).every(name => file(name) === t.files[name]);
  });
  if (t.test) await test("regression", () => {
    const added = git(["ls-files", "--others", "--exclude-standard"]).split("\n")
      .some(name => /\.(c?js|mjs|ts)$/.test(name) && /assert|expect\(|throw new Error/.test(file(name)));
    const checks = text => (text.match(/assert\.|assert\(|expect\(|throw new Error/g) || []).length;
    return added || checks(file("check.cjs")) > checks(t.files["check.cjs"]);
  });
  if (t.qa) await test("qa", () => file("qa.json") === JSON.stringify(t.qa));
  if (t.change) await test("change", () => state.changed);
  await test("visible", () => s.sync(process.execPath, ["check.cjs"]));
  await test("hidden", () => s.sync(process.execPath, ["-e", t.hidden]));
  if (t.browser) await test("browser", () => clicks(file("api.cjs"), file("ui.cjs"), t.browser));
  if (state.codeOnly) return fails;
  if (state.missions?.some(m => m.status !== "completed")) fails.push("unfinished_mission");
  if (state.tasks?.some(item => !["accepted", "rejected"].includes(item.status))) fails.push("unsettled_worker");
  if (state.sessions?.some(item => item.status === "waiting_user")) fails.push("waiting_user");
  if (state.running || state.errors?.length || !state.reply) fails.push("runtime");
  return fails;
}

module.exports = { judge, prepare, read, clicks };
