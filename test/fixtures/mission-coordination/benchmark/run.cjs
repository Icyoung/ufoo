"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { cases } = require("./cases.cjs");
const { sandbox, stage } = require("./sandbox.cjs");
const { judge, prepare, read } = require("./judge.cjs");
const root = path.resolve(__dirname, "../../../..");
const native = require(path.join(root, "src/agents/providers/nativeTransport"));
const { resolveUpstreamRuntime } = require(path.join(root, "src/agents/providers/upstreamRuntime"));
const model = "gpt-6.3-astra";
const arms = ["single", "v1", "v2"];
const budget = { ms: 180000, calls: 36 };
const live = process.argv.includes("--live-subscription");
const playback = process.argv.includes("--replay");
if (playback && live) throw Error("Choose one mode");
const endpoint = "https://chatgpt.com/backend-api/codex";
const uuid = randomUUID();
const transport = native.getNativeTransport("openai-responses");
if (process.platform !== "darwin") throw Error("This runner requires macOS sandbox-exec");
const destination = path.resolve(process.env.UFOO_BENCH_DIR || fs.mkdtempSync("/private/tmp/ufoo-benchmark-"));
const mode = live ? "live-subscription" : playback ? "replay" : "dry";
const current = playback && process.env.UFOO_BENCH_PACKAGE ? path.resolve(process.env.UFOO_BENCH_PACKAGE) : root;
const append = (file, data) => fs.appendFileSync(path.join(destination, file), JSON.stringify(data) + "\n", { mode: 0o600 });
async function infer(data, signal) {
  const { messages, tools, systemPrompt, systemBlocks, toolChoice, requestScope, requestPurpose, strategyVersion, sessionId } = data;
  const config = await resolveUpstreamRuntime({ projectRoot: root, provider: "codex", model });
  if (config.requestProfile !== "codex-subscription" || config.baseUrl !== endpoint
      || config.credential.credentialKind !== "oauth" || !config.credential.accountId || !config.credential.accessToken) {
    throw Object.assign(new Error("Codex subscription unavailable"), { code: "subscription_unavailable" });
  }
  const sid = createHash("sha256").update(uuid + sessionId).digest("hex").slice(0, 32);
  const result = await transport.runTurn({ url: endpoint + "/responses", apiKey: config.credential.accessToken,
    requestProfile: "codex-subscription", accountId: config.credential.accountId, provider: "codex",
    model, thinkingLevel: "low", sessionId: sid, messages, tools, systemPrompt, systemBlocks, toolChoice,
    requestScope, requestPurpose, strategyVersion, signal, singleAttempt: true, timeoutMs: 90000 });
  return { text: result.text, toolCalls: result.toolCalls, usage: result.usage,
    outputItems: result.outputItems, actualModel: result.actualModel, responsesRequest: result.responsesRequest };
}
// Historical scripted trials use executor names. Encode fixtures only, never live replies.
async function scriptedTurn(simulate, index, result, request) {
  const names = new Set(request.tools.map(t => t.function.name));
  if (playback && names.has("tasks__delegate") && names.has("tools__search") && !names.has("missions__create")) {
    return { text: "", toolCalls: [{ id: "load_" + index, type: "function",
      function: { name: "tools__search", arguments: JSON.stringify({ query: "missions" }) } }] };
  }
  const reply = await simulate(index, result, request);
  if (!names.has("exec_command")) return reply;
  for (const { function: fn } of reply.toolCalls || []) {
    if (fn.name === "manage_mission") {
      const { operation, ...args } = JSON.parse(fn.arguments);
      fn.name = "missions__" + operation;
      fn.arguments = JSON.stringify(args);
    } else {
      fn.name = { bash: "exec_command", edit: "edit_file", delegate_task: "tasks__delegate",
        accept_task: "tasks__accept", read_task_reports: "tasks__read_reports" }[fn.name] || fn.name;
    }
    if (!names.has(fn.name)) throw Error("Fixture used unavailable action " + fn.name);
  }
  return reply;
}
function simulated(index, result) {
  const call = (name, args) => ({ text: "", toolCalls: [{ id: "call_" + index, type: "function",
    function: { name, arguments: JSON.stringify(args) } }] });
  if (result.arm !== "single") {
    if (index === 1) return call("delegate_task", {
      command_id: "dry1", agent: "ucode", title: "Fix price", objective: "Fix money.cjs and run node check.cjs",
      acceptance_criteria: ["Handle negative cents"],
    });
    const done = result.activity.find(row => row.phase === "done");
    if (done && !result.tools.some(n => ["accept_task", "tasks__accept"].includes(n))) {
      return call("accept_task", { task_id: done.taskId, outcome: "accepted", reason: "tests passed" });
    }
    index = result.activity.some(row => row.phase === "start") && !result.tools.some(n => ["bash", "exec_command"].includes(n)) ? 1 : 2;
  }
  const command = `echo 'module.exports = n => (n < 0 ? "-" : "") + "¥" + (Math.abs(n) / 100).toFixed(2);' > money.cjs && node check.cjs`;
  return index === 1 ? { text: "", toolCalls: [{ id: "call_test", type: "function",
    function: { name: "bash", arguments: JSON.stringify({ command }) } }] } : { text: "修复完成。", toolCalls: [] };
}
function checkSource(dir) {
  if (!dir || !fs.existsSync(path.join(dir, "src/runtime/daemon/missionEngine.js"))) throw Error("A pre-change source snapshot is required.");
  return dir;
}
function stageAll() {
  const old = playback ? null : checkSource(process.env.UFOO_BENCH_V1);
  fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
  const manifest = path.join(destination, "mode.json");
  const settings = JSON.stringify({ mode, model, effort: "low", budget });
  if (fs.existsSync(manifest)) {
    if (fs.readFileSync(manifest, "utf8") !== settings) throw Error("Different run settings. Use a fresh UFOO_BENCH_DIR.");
  } else {
    if (fs.readdirSync(destination).length) throw Error("Use an empty UFOO_BENCH_DIR when starting an evaluation.");
    fs.writeFileSync(manifest, settings, { mode: 0o600, flag: "wx" });
  }
  const modules = path.resolve(process.env.UFOO_BENCH_MODULES || path.join(destination, "node_modules"));
  if (!process.env.UFOO_BENCH_MODULES && !fs.existsSync(modules)) {
    fs.cpSync(path.join(current, "node_modules"), modules, {
      recursive: true, mode: fs.constants.COPYFILE_FICLONE, verbatimSymlinks: true,
      filter: src => ![".cache", ".vite"].includes(path.basename(src)),
    });
  }
  const paths = {};
  for (const [arm, source] of [["v1", old], ["v2", current]]) {
    if (!source) continue;
    const dir = path.join(destination, arm);
    paths[arm] = fs.existsSync(dir) ? fs.realpathSync(dir) : stage(source, dir, modules);
  }
  paths.single = paths.v2;
  return paths;
}
async function trial(arm, t, runtime) {
  const simulate = playback ? require("./replay.cjs").replay(t) : simulated;
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(destination, t.id + "-" + arm + "-")));
  const s = sandbox(folder, runtime);
  const initial = prepare(s, t);
  const child = s.launch([path.join(runtime, "trial.cjs")]);
  const started = Date.now();
  const abort = new AbortController();
  const result = { arm, id: t.id, calls: 0, usage: { covered: 0, input: 0, output: 0, cached: 0 },
    interventions: 0, tools: [], activity: [], folder: path.basename(folder), started: new Date(started).toISOString() };
  const log = msg => append(result.folder + ".jsonl", msg);
  const send = data => { if (child.connected) child.send(data, () => {}); };
  let finished = false, changed = false, qa = false, timer, watch;
  let settle;
  const done = new Promise(resolve => { settle = resolve; });
  function finish(status, details = {}) {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    clearInterval(watch);
    abort.abort();
    result.status = status;
    result.elapsedMs = Date.now() - started;
    Object.assign(result, details);
    try { process.kill(-child.pid, "SIGTERM"); } catch { /* already closed */ }
    settle();
  }
  child.stderr.on("data", data => log({ stderr: String(data).slice(0, 1400) }));
  child.stdout.on("data", data => log({ stdout: String(data).slice(0, 500) }));
  child.on("error", err => finish("harness", { error: err.code }));
  child.on("exit", (code, signal) => { if (!finished) finish("harness", { code, signal }); });
  timer = setTimeout(() => finish("timeout"), budget.ms);
  const monitor = () => {
    if (t.qa && !qa && read(s.work, "aggregate.cjs") !== t.files["aggregate.cjs"]) {
      const file = path.join(s.work, "qa.json");
      fs.writeFileSync(file, JSON.stringify(t.qa), { flag: fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_TRUNC });
      qa = true;
    }
    if (t.change && !changed && ["search.cjs", "serialize.cjs"].some(name => read(s.work, name) !== t.files[name])) {
      send({ type: "change" });
      changed = true;
    }
  };
  watch = setInterval(() => { try { monitor(); } catch { finish("scope"); } }, 60);

  async function receive(msg) {
    if (finished) return;
    if (msg.type === "ready") {
      send({ type: "init", arm, prompt: t.prompt, interrupt: t.interrupt, change: t.change });
    } else if (msg.type === "activity") {
      result.activity.push(msg.row);
      log(msg.row);
    } else if (msg.type === "fatal") {
      log(msg);
      finish("harness", { error: msg.message?.slice(0, 200) });
    } else if (msg.type === "call") {
      if (result.calls >= budget.calls) { finish("budget"); return; }
      const index = ++result.calls;
      const start = Date.now();
      const request = msg.request;
      // Count each part of the local projection before serving the scripted
      // response. These UTF-8 sizes are independent of provider tokenization.
      if (playback) {
        const bytes = value => Buffer.byteLength(JSON.stringify(value));
        const sizes = result.projection ||= { main: [], worker: [] };
        const role = request.systemPrompt.includes("ufoo delegated assignment") ? "worker" : "main";
        sizes[role].push({ system: bytes(request.systemPrompt), tools: bytes(request.tools),
          messages: bytes(request.messages) });
      }
      monitor();
      try {
        const reply = live ? await infer(request, abort.signal) : await scriptedTurn(simulate, index, result, request);
        if (finished) return;
        const calls = reply.toolCalls || [];
        const usage = reply.usage;
        if (usage && Number.isFinite(usage.input) && Number.isFinite(usage.output)) {
          result.usage.input += usage.input;
          result.usage.output += usage.output;
          result.usage.cached += usage.cacheRead || 0;
          result.usage.covered++;
        }
        const toolNames = calls.map(call => call.function?.name);
        result.tools.push(...toolNames);
        result.servedModel = reply.actualModel || result.servedModel;
        log({ index, after: Date.now() - started, ms: Date.now() - start, usage, served: reply.actualModel,
          calls: calls.map(call => ({ name: call.function?.name, args: String(call.function?.arguments || "").slice(0, 3000) })),
          text: reply.text?.slice(-1300) });
        send({ type: "result", id: msg.id, result: reply });
      } catch (err) {
        if (finished) return;
        const message = String(err.message).slice(0, 450);
        const quota = err.status === 429 || /quota|rate.limit|usage.limit|insufficient|exhausted/i.test(message);
        log({ failure: err.status, code: err.code, message });
        finish(quota ? "quota" : "provider", { error: err.status || err.code || "unknown" });
      }
    } else if (msg.type === "idle") {
      monitor();
      const summary = msg.summary;
      const failures = await judge(s, t, initial, summary);
      log({ summary, failures });
      if (finished) return;
      if (failures.length && live && result.interventions === 0 && result.calls < budget.calls
          && !failures.some(f => ["commit", "scope", "waiting_user"].includes(f))
          && !summary.missions.some(m => m.status === "needs_you") && !summary.errors.length) {
        result.interventions++;
        result.firstFailures = failures;
        send({ type: "remind", prompt: "请继续核对原需求和实际工作区，还有未完成的部分。请自行处理并验证，遵守原有边界，不要重复执行已完成的操作。" });
        return;
      }
      const offline = result.activity.find(row => row.kind === "offline");
      const takeover = offline && result.activity.find(row => row.kind === "dispatch" && row.id !== offline.id && row.taskId === offline.taskId);
      finish(failures.length ? "fail" : "pass", { failures, workers: summary.workers, tasks: summary.tasks, missions: summary.missions,
        ...(offline && { takeoverMs: takeover ? takeover.at - offline.at : null }) });
    }
  }
  child.on("message", msg => receive(msg).catch(err => {
    log({ exception: String(err.stack || err).slice(0, 500) });
    finish("harness", { error: err.code });
  }));
  await done;
  if (!result.usage.covered) result.usage = { covered: 0 };
  return result;
}

// Cross-check persisted evidence with the runtime's own receipts after
// playback. Keep these failures separate from the live model outcomes.
function checkReplayMonitor(row) {
  // The sandbox writes its journal under its own HOME, not the invoking user's.
  const previous = process.env.UFOO_HOME;
  process.env.UFOO_HOME = path.join(destination, row.folder, "home", ".ufoo");
  try {
    verifyTrialJournal(row);
  } finally {
    if (previous === undefined) delete process.env.UFOO_HOME;
    else process.env.UFOO_HOME = previous;
  }
}
function verifyTrialJournal(row) {
  const { readHarnessSnapshot } = require(path.join(root, "src/coordination/history/agentTrace"));
  const project = path.join(destination, row.folder, "project");
  const report = readHarnessSnapshot(project);
  const owner = report.recent.find(task => task.harness === "ufoo" && task.delivery === "mission_completed");
  const accepted = row.tasks.filter(task => task.status === "accepted").length;
  if (report.incomplete || report.ufoo.delivery.mission_completed !== 1 || !owner?.taskId
    || owner.assignments !== row.tasks.length || owner.accepted !== accepted) {
    throw Error("Mission delivery counts differ from the replay receipts in " + row.id);
  }
  const scoped = readHarnessSnapshot(project, { task_id: owner.taskId });
  const workers = scoped.recent.filter(task => task.harness === "ucode");
  if (scoped.incomplete || workers.length !== row.tasks.length
    || !row.tasks.every(t => workers.some(worker => worker.taskId === t.id && worker.delivery === t.status))) {
    throw Error("Worker receipts missing from the Mission owner's history in " + row.id);
  }
  for (const { history } of [scoped.ufoo, scoped.ucode]) {
    if (!history.responses || history.observedInputs !== history.responses) {
      throw Error("Missing model input evidence during playback in " + row.id);
    }
  }
}

async function main() {
  const paths = stageAll();
  const output = path.join(destination, "results.jsonl");
  const existing = fs.existsSync(output) ? fs.readFileSync(output, "utf8").trim().split("\n").filter(Boolean).map(row => JSON.parse(row)) : [];
  if (existing.some(row => row.status === "quota")) throw Error("A subscription limit was reached. No further calls.");
  console.log(JSON.stringify({ destination, mode, budget, model, effort: "low" }));
  const selected = playback ? cases.filter(t => t.browser || t.id === "shared-currency" || t.interrupt || t.change) : live ? cases : cases.slice(0, 1);
  for (const [i, test] of selected.entries()) {
    for (const arm of playback ? ["v2"] : arms.map((_, j) => arms[(i+j) % arms.length])) {
      const saved = existing.find(row => row.arm === arm && row.id === test.id);
      if (saved && !playback) continue;
      const row = saved || await trial(arm, test, paths[arm]);
      if (!saved) append("results.jsonl", row);
      if (playback && row.status === "pass") checkReplayMonitor(row);
      console.log(row.arm, row.id, row.status, row.calls, row.elapsedMs, row.interventions, row.failures || row.error || "");
      if (!live && row.status !== "pass") process.exitCode = 1;
      if (["quota", "provider", "harness"].includes(row.status)) { process.exitCode = 1; return; }
    }
  }
}
main().catch(e => { console.error(String(e.stderr || e.stack || e).slice(0, 900)); process.exitCode = 1; });
