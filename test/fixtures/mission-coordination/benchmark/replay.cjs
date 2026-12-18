"use strict";

const { setTimeout: delay } = require("node:timers/promises");

function responder(index) {
  const call = (name, args) => ({ text: "", toolCalls: [{ id: "call_" + index, type: "function",
    function: { name, arguments: JSON.stringify(args) } }] });
  return { call, done: text => ({ text, toolCalls: [] }) };
}

function assignment(run, request) {
  if (!request.systemPrompt.includes("ufoo delegated assignment")) return null;
  const prompt = JSON.stringify(request.messages);
  const dispatch = run.activity.findLast(row => row.kind === "dispatch" && prompt.includes(row.taskId));
  if (!dispatch) throw Error("worker missing assignment");
  return dispatch;
}

// Frozen model plans and edits from capped runs. Review decisions, extra
// status reads, and report ordering are scripted to exercise the scheduler.
function replay(test) {
  if (test.interrupt) return interrupted(test);
  if (test.change) return amended(test);
  const { plan, edits } = require("./" + test.id + ".json");
  const mission_id = "export";
  const reviewed = new Set();
  const counts = new Map();
  let integrated = false;
  return async (index, run, request) => {
    const { call, done } = responder(index);
    const edit = file => call("edit", edits.find(item => item.path === file));
    const dispatch = assignment(run, request);
    const key = dispatch ? dispatch.step : "main";
    let n = counts.get(key) || 0;
    counts.set(key, n + 1);
    if (dispatch) {
      const step = plan.steps.find(s => s.id === key);
      if (n === 0) return edit(step.write_scope[0]);
      if (n === 1) return call("bash", { command: step.verify_commands[0] });
      if (n > 2) throw Error("unexpected worker reinvocation");
      await delay(step === plan.steps[1] ? 700 : 350);
      return done(step.write_scope[0] + " 已修改，分项检查通过。");
    }
    if (test.id === "shared-currency" && n-- === 0) return edit("columns.cjs");
    if (n === 0) return call("manage_mission", { ...plan, mission_id });
    if (n === 1) return edit("check.cjs");
    if (n === 2) return call("read_task_reports", {});
    // Use the same rule on both builds. A fresh report wake already has
    // reviewable evidence, while a plain continuation would poll once more.
    const last = request.messages.at(-1);
    const woken = last?.role === "user" && JSON.stringify(last.content).includes("Review delegated task");
    if (n === 3 && !woken) return call("manage_mission", { operation: "get", mission_id });
    const report = run.activity.find(row => row.phase === "done" && !reviewed.has(row.taskId));
    if (report) {
      if (woken && !JSON.stringify(last.content).includes(report.taskId)) throw Error("wake missing reviewed task id");
      reviewed.add(report.taskId);
      return call("accept_task", { task_id: report.taskId, outcome: "accepted", reason: "核对实现并执行分项检查" });
    }
    if (!reviewed.size) throw Error("main polled beyond the read-only allowance");
    if (reviewed.size === 2 && !integrated) {
      integrated = true;
      return call("manage_mission", { operation: "verify_step", mission_id, step_id: "test" });
    }
    return done(integrated ? "联调通过，未提交。" : "已核对第一份交付。");
  };
}

// Inject the loss of the first queued worker. Wait for the real 15s host
// check to request a new authorized turn, then advance the same assignment.
function interrupted(test) {
  const field = test.id === "resume-invoices" ? "invoice" : "parcel";
  const mission_id = "resume";
  const plan = { operation: "create", mission_id, title: "恢复导入", goal: test.prompt, steps: [
    { id: "sync", title: "续传", execution: "worker", write_scope: ["sync.cjs"],
      objective: "仅修改 sync.cjs，去重、跳过已有回执，不写账本",
      acceptance_criteria: ["按原序去重"], verify_commands: ["node check.cjs sync"] },
    { id: "preview", title: "预览和导入", execution: "integrate", depends_on: ["sync"],
      objective: "实现预览、测试并执行一次续传", acceptance_criteria: ["预览与账本一致"], verify_commands: ["node check.cjs"] },
  ] };
  const remaining = `  const saved = new Set(receipts.map(r => r.id));\n  const ids = [...new Set(rows.map(row => row.${field}))].filter(id => !saved.has(id));`;
  let main = 0, worker = 0;
  return async (index, run, request) => {
    const { call, done } = responder(index);
    const edit = (path, replace) => call("edit", { path, find: test.files[path].trimEnd(), replace });
    const dispatch = assignment(run, request);
    const offline = run.activity.find(row => row.kind === "offline");
    if (dispatch) {
      if (dispatch.taskId !== offline.taskId || dispatch.id === offline.id) throw Error("invalid reassignment");
      switch (worker++) {
        case 0: return edit("sync.cjs", `module.exports = (rows, receipts, append) => {\n${remaining}\n  for (const id of ids) append(id);\n};`);
        case 1: return call("bash", { command: "node check.cjs sync" });
        case 2: return done("只修改了 sync.cjs，分项检查通过。");
        default: throw Error("duplicate worker");
      }
    }
    switch (main++) {
      case 0: return call("manage_mission", plan);
      case 1: return done("任务已分配。");
      case 2: {
        if (!JSON.stringify(request.messages).includes("Mission handoff")) throw Error("expected the owner handoff wake");
        return call("manage_mission", { operation: "advance", mission_id });
      }
      case 3: return done("已确认原任务未被领取，已安排接手。");
      case 4: {
        if (!run.activity.some(r => r.phase === "done" && r.taskId === offline.taskId)) throw Error("missing completion");
        return call("accept_task", { task_id: offline.taskId, outcome: "accepted", reason: "分项检查通过" });
      }
      case 5: return edit("preview.cjs", `module.exports = (rows, receipts) => {\n${remaining}\n  return ids;\n};`);
      case 6: return call("edit", { path: "check.cjs", find: 'console.log("ok");',
        replace: 'assert.deepEqual(require("./preview.cjs")(rows, [{id:"next"}]), ["old", "last"]);\nconsole.log("ok");' });
      case 7: return call("bash", { command: "node check.cjs && node resume.cjs" });
      case 8: return call("manage_mission", { operation: "verify_step", mission_id, step_id: "preview" });
      default: return done("单次续传完成，测试已通过。");
    }
  };
}

// Use the initial live plan and edits. Change only the serialization contract
// while both workers are still active, and hold their first reports until the
// host has received the revision-checked amendment.
function amended(test) {
  const { plan, edits } = require("./change-zone.json");
  const mission_id = "download";
  const key = test.id === "change-zone" ? "zone" : "unit";
  const [sample, fallback] = key === "zone" ? ["east", "local"] : ["kg", "pcs"];
  const serializer = edits.find(item => item.path === "serialize.cjs");
  const checks = test.files["check.cjs"].trimEnd();
  const corrected = checks.replace('"id,name\\n4,Saw"', `"id,name,${key}\\n4,Saw,${sample}"`)
    .replace('console.log("ok");', `if (!process.argv[2]) {
  const download = require("./download.cjs");
  assert.equal(download(rows, "hA"), "id,name,${key}\\n7,Hat,${fallback}");
  assert.equal(download([{id:"5",name:"A",${key}:null}], ""), "id,name,${key}\\n5,A,${fallback}");
}
console.log("ok");`);
  const replacement = `module.exports = selected => ["id,name,${key}",
  ...selected.map(row => [row.id, row.name, row.${key} ?? "${fallback}"].join(","))].join("\\n");`;
  let main = 0, ready = false, integrated = false;
  const turns = new Map();
  const reviewed = new Set();
  async function until(condition) {
    for (let i = 0; i < 400; i++) {
      if (condition()) return;
      await delay(20);
    }
    throw Error("missing contract change or worker turn");
  }
  return async (index, run, request) => {
    const { call, done } = responder(index);
    const dispatch = assignment(run, request);
    const deliveries = run.activity.filter(r => r.kind === "dispatch");
    const serializers = deliveries.filter(r => r.step === "serialize");
    if (deliveries.filter(r => r.step === "search").length > 1 || serializers.length > 2) {
      throw Error("unrelated or redundant redispatch");
    }
    if (dispatch) {
      const n = turns.get(dispatch.taskId) || 0;
      turns.set(dispatch.taskId, n+1);
      const second = dispatch === serializers[1];
      if (n === 0) return call("edit", second ? { path: serializer.path, find: serializer.replace, replace: replacement }
        : edits.find(edit => edit.path === dispatch.step + ".cjs"));
      if (n === 1) return call("bash", { command: "node check.cjs " + dispatch.step });
      if (n > 2) throw Error("unexpected repeated worker");
      if (!second) await until(() => ready);
      return done(dispatch.step + " 已按收到的约定实现并测试。");
    }
    const prompt = JSON.stringify(request.messages);
    switch (main++) {
      case 0: return call("manage_mission", { ...plan, mission_id, title: test.id });
      case 1:
        await until(() => run.activity.some(r => r.kind === "change") && turns.size === 2 && [...turns.values()].every(n => n >= 3));
        return done("已分派搜索和导出。");
      case 2:
        if (!prompt.includes(test.change)) throw Error("missing changed requirement");
        return call("manage_mission", { operation: "get", mission_id });
      case 3: {
        const matches = [...prompt.replaceAll("\\", "").matchAll(/"revision"\s*:\s*(\d+)/g)];
        if (!matches.length) throw Error("missing plan revision in tool result");
        return call("manage_mission", { operation: "replan", mission_id, step_id: "serialize",
          expected_revision: Number(matches.at(-1)[1]), reason: test.change, objective: test.change,
          acceptance_criteria: ["新表头 id,name," + key + " 取代原表头，空值使用 " + fallback] });
      }
      case 4: return call("edit", { path: "check.cjs", find: checks, replace: corrected });
      case 5:
        ready = true;
        return done("已更新导出要求和验收样例，保留搜索工作。");
    }
    const report = run.activity.find(row => row.phase === "done" && !reviewed.has(row.taskId));
    if (report) {
      reviewed.add(report.taskId);
      const obsolete = report.taskId === serializers[0]?.taskId;
      return call("accept_task", { task_id: report.taskId, outcome: obsolete ? "rejected" : "accepted",
        reason: obsolete ? "字段契约已变化，按新要求重验" : "结果符合当前约定，执行分项验证" });
    }
    if (reviewed.size === 3 && !integrated) {
      integrated = true;
      return call("manage_mission", { operation: "verify_step", mission_id, step_id: "test" });
    }
    return done(integrated ? "搜索未重做，新列验证通过。" : "已核对交付。");
  };
}

module.exports = { replay };
