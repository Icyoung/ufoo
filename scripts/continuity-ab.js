"use strict";

// Explicit opt-in. Each invocation uses a fresh home and an isolated workspace.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const [host, scenario, arm, model = "gpt-6.3-astra"] = process.argv.slice(2);
const repo = scenario === "repo";
const working = {}; // Exercise the shipped default.
const notes = { ...working, taskNotes: true };
const arms = {
  base: { workingContext: false }, working, notes, hints: { workingContext: false, windowHints: true }, deadline: { workingContext: false, persistentBudget: true },
  active: { workingContext: false, activeWindow: true }, all: { ...notes, activeWindow: true, persistentBudget: true },
};
if (repo) {
  for (const arm of ["hints", "deadline", "active"]) delete arms[arm].workingContext;
  arms.combined = { ...notes, activeWindow: true };
}
if (process.env.LIVE_AB !== "1" || !Object.hasOwn(arms, arm) || !["main", "ucode"].includes(host)
    || !repo && !(["short", "resume", "guided", "expiry"].includes(scenario) || (host === "ucode" && scenario === "history")) || !/^gpt-[\w.-]+$/.test(model)) {
  throw Error("LIVE_AB=1 node scripts/continuity-ab.js main|ucode short|resume|guided|history|expiry|repo base|working|notes|hints|deadline|active|all|combined [model]");
}
if (process.env.OPENAI_API_KEY || process.env.UFOO_CODEX_BASE_URL || process.env.UFOO_UCODE_API_KEY) {
  throw Error("Use the standard Codex subscription without API key or endpoint overrides.");
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "continuity-ab-"));
process.env.UFOO_HOME = path.join(tmp, "home");
process.env.UFOO_UCODE_MAX_TOOL_CALLS = repo ? "36" : "7";
const timeoutMs = repo ? 480000 : scenario === "expiry" ? 30000 : 120000;
process.env.UFOO_UCODE_TASK_TIMEOUT_MS = String(timeoutMs);
const root = path.join(tmp, "fixture");
fs.mkdirSync(root);
const varied = process.env.AB_VARIED === "1";
const row = { varied, noteHints: 0, restores: 0, folds: 0, host, scenario, arm, model, calls: 0, input: 0, cache: 0, output: 0, tools: [], windows: [], actual: [], resumed: false };
const development = repo ? require("./continuity-repo").setup(root, row) : null;
if (repo) {
  row.window = process.env.AB_STRESS === "1" ? "stress" : "native";
  if (row.window === "stress") arms[arm].maxInputTokens = host === "main" ? 30000 : 19500;
  row.pressure = 0;
  row.maxInput = 0;
}
const filler = Array.from({ length: 180 }, (_, i) => (varied ? i + " " : "") + "healthy status no alerts observed\n").join("");
if (!repo) fs.writeFileSync(path.join(root, "audit.txt"), filler + "FAILED route=R47 defect=M92\n" + filler);
const persistent = process.env.AB_PERSISTENT === "1";
if (persistent) {
  fs.mkdirSync(process.env.UFOO_HOME);
  fs.writeFileSync(path.join(process.env.UFOO_HOME, "config.json"),
    JSON.stringify({ agentThinking: "persistent", ucodeThinking: "persistent" }));
  const config = require("../src/config").configPath(root);
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({ agentThinking: "persistent" }));
  process.env.UFOO_UCODE_THINKING = "persistent";
}
const undici = require("undici");
const send = undici.fetch;
let requests = 0;
undici.fetch = (url, init) => {
  const payload = JSON.parse(init.body);
  if (new URL(url).origin !== "https://chatgpt.com" || payload.model !== model ||
      (persistent && (payload.reasoning?.effort !== "disabled" || payload.reasoning?.context !== "all_turns"
        || !init.body.includes("Persistent mode is active.")))) {
    throw Error("Unexpected wire profile");
  }
  if (repo && init.body.includes("Estimated input tokens remaining")) row.pressure++;
  if (init.body.includes("[repeated ")) row.folds++;
  requests++;
  return send(url, init);
};
const { createAgentHost } = require("../src/runtime/daemon/agentHost");
const { runNativeAgentTask, appendAnswerToolResult } = require("../src/code/nativeRunner");
const prompt = development?.prompt || (scenario === "short" ? "Return only the number 37+18. No tools." :
  "Read audit.txt once with read_file. Find the only FAILED route and defect. " +
  (["guided", "history"].includes(scenario) ? "Before asking, if available call notes__replace once with both identifiers in failure, then if available call new_context once. Call each separately. " : "") +
  "Use request_user_input (choice) to let me pick target, options in order east, west. Wait for the answer. Then reply only ROUTE/DEFECT/TARGET in original case, using the identifiers and chosen label. No other file access or shell.");
row.catalog = process.env.UFOO_TOOL_CATALOG === "v2" ? "v2" : "discover";
function observe(e) {
  if (e.wireName && e.type === "tool.started") (row.actions ||= []).push(e.wireName);
  if (e.type === "tool.rejected") (row.catalogRejections ||= []).push(e.code);
  if (e.type === "model.completed") {
    row.calls++;
    if (repo) row.maxInput = Math.max(row.maxInput, e.usage?.input || 0);
    row.actual.push(e.model);
    row.input += e.usage?.input ?? 0;
    row.output += e.usage?.output ?? 0;
    row.cache += e.usage?.cacheRead ?? 0;
  }
  if (e.type === "tool.started") row.tools.push(e.toolName);
  if (scenario === "history" && e.type === "context.window.projected") {
    (row.history ||= []).push([e.totalTurns, e.rawTurnCount, e.offWindowCount]);
  }
  if (e.type === "context.window.projected" && e.noteSuggested) row.noteHints++;
  if (e.type === "context.window.projected" && e.restored) row.restores++;
  if (e.type === "context.window.projected") row.windows.push([e.recoveryTokens, e.windowSavedTokens, e.remainingInputTokens, e.taskDeadlineMs]);
}
const allowed = ["read", "ask_user", "new_context", "update_task_note"];
if (repo) allowed.push("edit", "write", "bash");
if ((process.env.AB_RECALL ?? (persistent ? "1" : "0")) === "1") allowed.push("recall_turn", "artifact_read");
const options = { provider: "codex", model, contextPolicy: arms[arm],
  authorizeTool: ({ name }) => allowed.includes(name) };
async function pause() {
  if (scenario !== "expiry") return;
  row.beforeResume = requests;
  await new Promise(resolve => setTimeout(resolve, timeoutMs + 1000));
}
async function main() {
  const open = () => createAgentHost({ ...options, projectRoot: root, onEvent: observe });
  let agent = open();
  try {
    const result = await agent.runPrompt({ prompt, requestId: "audit" });
    if (!result.ok) throw Error(result.error || "main failed");
    const interactionId = result.payload.runtime.interaction?.id;
    if (!interactionId) return result.payload.reply;
    await agent.close();
    await pause();
    agent = open();
    await agent.recover();
    const runtime = agent.getSession();
    const accepted = await runtime.resume({ interactionId, answer: "2" });
    row.resumed = true;
    const done = await runtime.wait(accepted.taskRunId);
    if (done.status !== "completed") throw Error(done.error || done.status);
    return runtime.events({ types: ["task.completed"] }).at(-1).result.text;
  } finally { await agent.close(); }
}
async function ucode() {
  const run = extra => runNativeAgentTask({ ...options, workspaceRoot: root, sessionId: "ab", logicalTurnId: "audit",
    onRuntimeEvent: observe, timeoutMs, prompt, ...extra });
  const history = Array.from({ length: 12 }, (_, i) => [
    { role: "user", content: "Archived incident " + i + ". Identify the earlier route." },
    { role: "assistant", content: "Archived R" + (60 + i) + "/M13/east. " + "Previous checks were inconclusive. ".repeat(80) },
  ]).flat();
  const first = await run(scenario === "history" ? { messages: history } : {});
  if (!first.ok) throw Error(first.error);
  if (!first.waitingUserInteraction) return first.finalText;
  const { messages, executionState, historyOffset } = JSON.parse(JSON.stringify(first));
  await pause();
  const paired = appendAnswerToolResult(messages, executionState.pendingUserInteraction.resume, { selected: "2", label: repo ? "strict" : "west" });
  if (!paired.ok) throw Error(paired.error);
  row.resumed = true;
  const done = await run({ messages, historyOffset, executionState: { ...executionState, pendingUserInteraction: null }, resume: true });
  if (!done.ok) throw Error(done.error);
  return done.finalText;
}
const start = Date.now();
(host === "main" ? main : ucode)().then(reply => {
  if (repo) return;
  const answer = String(reply).trim();
  if (scenario !== "short") row.facts = ["R47", "M92", "west"].map(x => answer.includes(x));
  row.correct = answer === (scenario === "short" ? "55" : "R47/M92/west");
  row.pass = !(scenario === "expiry" && arms[arm].persistentBudget) && row.correct && (scenario === "short" ? !row.tools.length :
    row.resumed && row.tools.filter(t => t === "read").length === 1 && row.tools.filter(t => t === "ask_user").length === 1);
}).catch(error => {
  row.pass = false;
  row.error = String(error.message).match(/timeout|failed|429|401|403|ENOTFOUND|ECONNRESET/i)?.[0] || "other";
  if (scenario === "expiry" && arms[arm].persistentBudget && row.resumed &&
      row.error.toLowerCase() === "timeout" && requests === row.beforeResume) {
    row.expired = true;
    row.pass = true;
  }
}).finally(() => {
  if (repo) development.finish();
  row.persistent = persistent;
  row.requests = requests;
  if (requests < row.calls || row.actual.some(id => id !== model)) row.pass = false;
  row.recallAllowed = allowed.includes("recall_turn");
  if (!row.pass) process.exitCode = 1;
  row.ms = Date.now() - start;
  console.log(JSON.stringify(row));
  fs.rmSync(tmp, { recursive: true, force: true });
});
