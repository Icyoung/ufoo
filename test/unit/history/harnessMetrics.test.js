"use strict";

const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const { readHarnessSnapshot, readAgentPerformance } = require("../../../src/coordination/history/agentTrace");
const { projectedReads } = require("../../../src/agents/runtime/protocol/historyObservation");
const { runMetricsCommand } = require("../../../src/app/cli/metricsCommands");
const { getUfooPaths } = require("../../../src/coordination/state/paths");

describe("native task and history monitoring", () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-harness-")); });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(name, data) {
    const file = path.join(getUfooPaths(root).ufooDir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
  }
  function journal(ns, rows) {
    return write(`agent/${ns}/runtimes/session/events.jsonl`, rows.map((event, i) => JSON.stringify({
      sequence: i + 1, time: new Date(1797100000000 + i * 1000).toISOString(), ...event,
    })).join("\n") + "\n");
  }

  test("groups worker segments, separates wakes and keeps the Mission open after successful execution", () => {
    const jobs = [{ taskId: "assignment", parentTaskRunId: "request", status: "reported",
      report: { phase: "done", summary: "private summary" }, workerId: "ucode:one" }];
    journal("main-control", [{ type: "capability.state_committed", capabilityId: "agent-management",
      value: { tasks: jobs } }]);
    journal("main", [
      { type: "request.accepted", taskRunId: "request", request: { text: "private task" } },
      { type: "task.started", taskRunId: "request" },
      { type: "run.config", taskRunId: "request", configuration: { requestKind: "user" } },
      { type: "task.completed", taskRunId: "request" },
      { type: "request.accepted", taskRunId: "wake", request: { runtimeEvent: {}, parentTaskRunId: "request" } },
      { type: "task.started", taskRunId: "wake" },
      { type: "tool.completed", taskRunId: "wake", toolName: "recall_turn", toolCallId: "abc", result: { ok: true, mode: "search", count: 1 } },
      { type: "task.completed", taskRunId: "wake" },
    ]);
    const worker = ["a", "b"].flatMap(id => ["task.started", "task.completed"].map(type => ({
      type, taskRunId: "segment-" + id, taskId: "assignment", parentTaskRunId: "owner", agentId: "ucode:one",
    })));
    journal("ucode", worker);
    write("missions/order.json", JSON.stringify({ id: "order", owner_task_run_id: "request", title: "private title", status: "active",
      steps: [{ status: "done", last_verify_result: { ok: true, command_count: 1 } },
        { status: "done", last_verify_result: { ok: true, results: [] } },
        { status: "running", attempt: 2, last_verify_result: { attempt: 1, ok: true, command_count: 2 } }] }));
    const before = readHarnessSnapshot(root);
    expect(before.ucode).toMatchObject({ tasks: 1, workers: 1, execution: { unknown: 1 }, delivery: { reported: 1 } });
    expect(before.ufoo).toMatchObject({ tasks: 1, wakeRuns: 1, wakeReads: 1, execution: { completed: 1 }, delivery: { mission_active: 1 } });
    expect(before.recent.find(t => t.harness === "ufoo")).toMatchObject({
      reports: 1, accepted: 0, missions: [{ done: 2, verified: 1, steps: 3 }] });
    expect(JSON.stringify(before)).not.toContain("private");
    journal("ucode", [...worker, { type: "harness.settled", taskId: "assignment", taskRunId: "owner", status: "completed" }]);
    jobs[0].status = "accepted";
    journal("main-control", [{ type: "capability.state_committed", capabilityId: "agent-management", value: { tasks: jobs } }]);
    const after = readHarnessSnapshot(root, { task_id: "request", limit: 1 });
    expect(after.recent).toHaveLength(1);
    expect(after.ucode).toMatchObject({ tasks: 1, execution: { completed: 1 }, delivery: { accepted: 1 } });
    expect(after.ufoo.delivery).toEqual({ mission_active: 1 });
    expect(readHarnessSnapshot(root, { agent_id: "ufoo-agent" }).recent[0].accepted).toBe(1);
    expect(readHarnessSnapshot(root, { task_id: "assignment" }).ufoo.tasks).toBe(0);
  });

  test("links handoffs and replacements to their Mission without importing siblings or another generation", () => {
    const jobs = ["first", "retry", "handoff", "stale", "unrelated"].map(taskId => ({
      taskId, workerId: "ucode:one", parentTaskRunId: taskId === "first" ? "owner" : "wake",
      status: taskId === "first" ? "rejected" : "accepted", report: { phase: "done" },
      missionId: taskId === "unrelated" ? "other" : "order",
    }));
    journal("main-control", [{ type: "capability.state_committed", capabilityId: "agent-management", value: { tasks: jobs } }]);
    journal("main", [
      { type: "task.started", taskRunId: "owner" },
      { type: "task.completed", taskRunId: "owner" },
      { type: "request.accepted", taskRunId: "wake", request: { runtimeEvent: {} } },
      { type: "task.completed", taskRunId: "wake" },
    ]);
    journal("ucode", jobs.flatMap(({ taskId }) => ["task.started", "task.completed"].map(type => ({
      type, taskRunId: "run-" + taskId, taskId, agentId: "ucode:one",
    }))));
    write("missions/order.json", JSON.stringify({ id: "order", owner_task_run_id: "owner", status: "completed",
      steps: [{ status: "done", delegated_task_id: "retry", delegated_task_ids: ["first", "retry", "unrelated"] },
        { status: "done", delegated_task_id: "handoff" }] }));
    const all = readHarnessSnapshot(root);
    expect(all.ucode.tasks).toBe(5);
    const scoped = readHarnessSnapshot(root, { task_id: "owner" });
    for (const report of [all, scoped]) {
      expect(report.recent.find(t => t.harness === "ufoo")).toMatchObject({
        assignments: 3, reports: 3, accepted: 2, delivery: "mission_completed",
      });
    }
    expect(scoped.ucode).toMatchObject({ tasks: 3, delivery: { rejected: 1, accepted: 2 } });
    expect(readHarnessSnapshot(root, { task_id: "retry" }).ucode.tasks).toBe(1);
  });

  test("separates literal lookups, matching raw pages, ambiguous results and delivery gaps", () => {
    const results = [
      { mode: "detail", page: 2, matchPage: 2, matched: true, source: "runtime" },
      { mode: "detail", page: 2, matchPage: 2, matched: true, source: "journal" },
      { mode: "detail", page: 1, matchPage: 2, matched: true, source: "journal" },
      { mode: "detail", page: 1, matchPage: 1, matched: true, source: "index" },
      { mode: "detail", page: 1, matched: false, source: "journal" },
      { mode: "search", reason: "multiple_matches", count: 2 },
      { mode: "search", reason: "scan_limit", count: 0 },
      { mode: "search", reason: "no_match", count: 0 },
    ];
    const reads = results.map((_, i) => ({ toolCallId: "read" + i, intact: i !== 1 }));
    journal("main", [
      { type: "task.started" },
      ...results.map((data, i) => ({ type: "tool.completed", toolName: "recall_turn", toolCallId: reads[i].toolCallId,
        args: { mode: "detail", query: "private literal" }, result: { ok: true, content: "private transcript", ...data } })),
      { type: "model.started", modelRequestId: "input", historyInput: { index: "available", reads, includedTurnIds: [] } },
      { type: "model.completed", modelRequestId: "input" },
      { type: "task.completed" },
    ].map(e => ({ ...e, taskRunId: "observed" })));
    const snapshot = readHarnessSnapshot(root);
    expect(snapshot.ufoo.history).toMatchObject({ literalLookups: 8, literalDelivered: 1, ambiguous: 1,
      literalMisses: 2, scanLimits: 1, rawPages: 4, rawDelivered: 3, clipped: 1, fallbacks: 1 });
    expect(JSON.stringify(snapshot)).not.toMatch(/private (literal|transcript)/);
  });

  test("counts only successful foreground inputs, keeps candidates, retries, clipping, fallback and failed lookups apart", () => {
    const page = (toolCallId, source) => ({ type: "tool.completed", toolCallId, toolName: "recall_turn",
      result: { ok: true, mode: "detail", page: 1, totalPages: 2, turnId: "prior", source, content: "private raw text" } });
    const input = { index: "available", includedTurnIds: ["one"], topicMap: true, reads: [
      { toolCallId: "good", intact: true }, { toolCallId: "truncated", intact: false }, { toolCallId: "summary", intact: true },
    ] };
    journal("ucode", [
      { type: "task.started" },
      { type: "context.window.projected", rawTurnCount: 2, offWindowCount: 3 },
      { type: "context.select.completed", selectedTurnIds: ["one", "two"] },
      { type: "context.select.completed", selectedTurnIds: ["one", "two"], cached: true },
      page("good", "journal"), page("truncated", "runtime"), page("summary", "index"),
      page("unknown"), page("partial", "partial"),
      { type: "tool.failed", toolName: "recall_turn", toolCallId: "bad" },
      { type: "tool.completed", toolName: "artifact_read", toolCallId: "artifact", result: { ok: true, content: "private" } },
      { type: "model.started", modelRequestId: "failed", historyInput: { ...input, reads: [{ toolCallId: "truncated", intact: true }] } },
      { type: "model.failed", modelRequestId: "failed" },
      { type: "model.started", modelRequestId: "next", historyInput: input },
      { type: "model.completed", modelRequestId: "next" },
      { type: "model.started", modelRequestId: "last", historyInput: input },
      { type: "model.completed", modelRequestId: "last" },
      { type: "task.completed" },
    ].map(e => ({ ...e, taskRunId: "observed" })));
    const snapshot = readHarnessSnapshot(root);
    expect(snapshot.ucode.history).toMatchObject({ responses: 2, observedInputs: 2, candidates: 2, included: 1, withOutside: 1,
      rawPages: 2, rawDelivered: 1, outsideDelivered: 0, unknownSources: 1, clipped: 1, fallbacks: 1,
      errors: 1, partial: 1, unconfirmed: 3, artifacts: 1, completedOfOutsideRead: null });
    expect(JSON.stringify(snapshot)).not.toContain("private");
  });

  test("does not count old projected summaries as delivered or stale runs as failures", () => {
    journal("ucode", [
      { type: "task.started", taskRunId: "old" },
      { type: "context.select.completed", taskRunId: "old", selectedTurnIds: ["old-1"] },
      { type: "model.completed", taskRunId: "old" },
      { type: "task.started", taskRunId: "paused" },
      { type: "task.paused", taskRunId: "paused" },
      { type: "task.started", taskRunId: "sdk" },
      { type: "run.config", taskRunId: "sdk", configuration: { executionKind: "sdk" } },
    ]);
    expect(readHarnessSnapshot(root, { now: 1797101000000 })).toMatchObject({ excludedRuns: 1, ucode: {
      tasks: 2, stale: 1, execution: { waiting_user: 1, running: 1, failed: 0 }, completedOfFinished: null,
      history: { included: null, candidates: 1, responses: 1, observedInputs: 0, maxOutside: null } } });
    const p = readAgentPerformance(root, { since: new Date(1797100003000).toISOString() });
    expect(p.harness.ucode).toMatchObject({ tasks: 1, execution: { waiting_user: 1 } });
  });

  test("recognizes both provider result shapes without matching prior turns or authored strings", () => {
    const body = JSON.stringify({ ok: true, mode: "detail", content: "private" });
    const messages = [
      { role: "assistant", tool_calls: [{ id: "earlier", function: { name: "recall_turn" } }] },
      { role: "tool", tool_call_id: "earlier", content: body },
      { role: "user", content: body },
      { role: "assistant", tool_calls: [{ id: "new", function: { name: "recall_turn" } }] },
      { role: "tool", tool_call_id: "new", content: body.slice(0, 22) + "...[truncated]" },
      { role: "assistant", content: [{ type: "tool_use", id: "other", name: "recall_turn" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "other", content: body }] },
    ];
    expect(projectedReads(messages, 2)).toEqual([{ toolCallId: "new", intact: false }, { toolCallId: "other", intact: true }]);
  });

  test("follow emits JSON lines on change only, stops cleanly and never initializes a project", () => {
    jest.useFakeTimers();
    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    expect(() => runMetricsCommand("", { follow: true, project: root })).toThrow("--harness");
    const stop = runMetricsCommand("", { harness: true, follow: true, project: root, json: true });
    try {
      jest.advanceTimersByTime(10000);
      expect(log).toHaveBeenCalledTimes(1);
      expect(fs.readdirSync(root)).toEqual([]);
      journal("main", [{ type: "task.started", taskRunId: "run" }]);
      jest.advanceTimersByTime(5000);
      expect(log).toHaveBeenCalledTimes(2);
      expect(JSON.parse(log.mock.calls[1][0]).ufoo.tasks).toBe(1);
    } finally { stop(); }
    write("missions/invalid.json", "bad");
    jest.advanceTimersByTime(5000);
    expect(log).toHaveBeenCalledTimes(2);
    expect(readHarnessSnapshot(root)).toMatchObject({ incomplete: true, warnings: ["mission_unreadable"] });
  });
});
