"use strict";

// The real group, delegation journal, internal worker loop, tool schemas
// and Git transactions run here. Only process creation and inference are fakes.
jest.mock("undici", () => ({ ...jest.requireActual("undici"), fetch: (...args) => global.fetch(...args) }));
jest.mock("../../../src/agents/providers/runtimeConfig", () => ({
  ...jest.requireActual("../../../src/agents/providers/runtimeConfig"),
  resolveAuthenticatedRuntime: async () => ({ provider: "kimi", model: "test", transport: "openai-chat",
    baseUrl: "https://review.invalid/v1", apiKey: "test", accountId: "" }),
}));

const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync } = require("child_process");
const { createAgentManagementService } = require("../../../src/agents/capabilities/agentManagement/service");
const { createRuntimeStore } = require("../../../src/agents/runtime/context/runtimeStore");
const { createGroupOrchestrator } = require("../../../src/runtime/daemon/groupOrchestrator");
const { createReviewCommitService } = require("../../../src/runtime/daemon/reviewCommit");
const { createInternalCodingThread } = require("../../../src/code/internalThread");
const { handleEvent } = require("../../../src/agents/internal/internalRunner");
const { buildProjectId } = require("../../../src/runtime/projects/projectId");
const { createMission } = require("../../../src/coordination/missions");
const { readCommitIntent } = require("../../../src/coordination/reviews/commitIntent");
const { createReviewCapability } = require("../../../src/agents/capabilities/reviewCommit");
const { normalizeReportInput } = require("../../../src/coordination/report/store");
const { getUfooPaths } = require("../../../src/coordination/state/paths");

jest.setTimeout(20000);
const response = (name, args, i) => Response.json({ choices: [{ message: { content: "", tool_calls: [
  { type: "function", id: "call" + i, function: { name, arguments: JSON.stringify(args) } },
] } }] });
const originalFetch = global.fetch;
const originalEnv = { ...process.env };

describe("fixed review and commit worker group", () => {
  let root, service, groups, management, mode, state, envs, workerErrors, wake, jobs, toolsSeen, apiBodies;
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trimEnd();
  const write = (file, text) => fs.writeFileSync(path.join(root, file), text);
  const read = file => fs.readFileSync(path.join(root, file), "utf8");
  const call = (operation, args = {}) => service.handleOperation({ operation: "commit_" + operation, project_id: buildProjectId(root), ...args });
  const status = async () => (await call("status")).run;
  const addPrompt = (text, meta = {}) => {
    const store = createRuntimeStore({ workspaceRoot: root, namespace: "main", sessionId: "main-default" });
    const id = "run" + store.read().sequence;
    store.append({ type: "request.accepted", taskRunId: id, request: { requestId: id, text, ...meta } });
    return id;
  };
  const start = async args => {
    const result = await call("start", args);
    expect(result).toMatchObject({ ok: true, run: { status: "active" } });
    return result.run.id;
  };
  const done = async () => {
    await service.whenIdle();
    expect(workerErrors).toEqual([]);
    return status();
  };
  const question = async previousToken => {
    for (let i = 0; i < 300; i++) {
      const run = await status();
      if (run.status !== "active" && (!previousToken || run.gate?.token !== previousToken)) {
        expect(workerErrors).toEqual([]);
        expect(run).toMatchObject({ status: "needs_you" });
        return run;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error("No question");
  };
  const manualScope = async id => {
    const { gate } = await question();
    expect(gate.changes[0]).toMatchObject({ id: "c1", action: "clarify", suggested: true });
    await call("decide", { id, token: gate.token, approved: ["c1"] });
    return question(gate.token);
  };

  async function handleOps(_project, [op]) {
    if (op.action === "close") {
      envs.delete(op.agent_id);
      return [{ action: "close", ok: true }];
    }
    const id = "ucode:" + op.extra_env.UFOO_REVIEW_ROLE;
    envs.set(id, { ...op.extra_env, UFOO_SUBSCRIBER_ID: id });
    return [{ action: "launch", subscriber_ids: [id], ok: true }];
  }

  async function dispatch({ target, message, taskId, runtimeContext }) {
    const env = envs.get(target);
    const file = path.join(env.UFOO_REVIEW_DIRECTORY, runtimeContext.parentRequestId);
    const job = JSON.parse(fs.readFileSync(file + ".json"));
    jobs.push(job);
    if (state.stall) return { ok: true, receipt: { seq: jobs.length } };
    const previous = { ...process.env };
    Object.assign(process.env, env);
    let i = 0;
    const script = job.pages.map((_, index) => ["review_page", { page: index + 1 }]);
    if (job.index?.length) script.unshift(["review_index", { page: 1 }]);
    if (job.kind === "scope") {
      const choices = state.groups?.(job.ids) || job.ids.map((id, index) => {
        const action = state.action?.(index) || "include";
        return { ids: [id], action, purpose: index ? "Other work" : "Feature", reason: "Task evidence",
          ...(action === "clarify" ? { ambiguity: "unattributed_task" } : {}) };
      });
      script.push(["finish_review", { summary: "Sorted by task", choices }]);
    } else if (job.kind === "fix" && state.blockFix) {
      script.push(["finish_review", { decision: "blocked", summary: "Required dependency was excluded" }]);
    } else if (job.kind === "fix") {
      const correction = job.round === 1 ? { find: "bad", replace: "fixed" } : { find: "fixed", replace: "verified" };
      script.push(["read_snapshot", { path: "feature" }], ["edit_snapshot", { path: "feature", ...correction }],
        ["finish_review", { decision: "fixed", summary: "Fixed the feature" }]);
    } else {
      const decision = state.verdict?.(job) || "pass";
      const affected = state.affected?.(job);
      script.push(["finish_review", { decision, summary: "Checked", subject: "Implement feature",
        ...(decision === "fix" ? { findings: (affected || job.ids).map(id => ({ id, detail: state.detail?.(job) || "Correct the defect" })) }
          : { affected }) }]);
    }
    global.fetch = jest.fn(async (_url, req) => {
      apiBodies.push(req.body);
      const payload = JSON.parse(req.body);
      toolsSeen.push(payload.tools?.map(t => t.function.name));
      if (state.noTools || !script[i]) return Response.json({ choices: [{ message: { content: "Everything is good." } }] });
      const [name, args] = script[i++];
      return response(name, args, i);
    });
    const thread = createInternalCodingThread({ workspaceRoot: root, modelProvider: "kimi", model: "test" });
    try {
      const sender = {
        enqueue: jest.fn(), flush: async () => {},
        report: entry => {
          if (entry.phase === "error" && !state.noTools) workerErrors.push(entry.error);
          return management.report(normalizeReportInput({ ...entry, agent_id: target, source: "runtime" }));
        },
      };
      await handleEvent(root, "ucode", "ucode", "test", target, target,
        { seq: jobs.length, publisher: "ufoo-agent", data: { source: "ufoo-agent", task_id: taskId, runtime_context: runtimeContext, message } },
        sender, [], { enabled: true, thread });
      expect(sender.enqueue).not.toHaveBeenCalled();
      state.after?.(job);
    } catch (err) {
      workerErrors.push(err.message);
      throw err;
    } finally {
      await thread.close();
      process.env = previous;
    }
    return { ok: true, receipt: { seq: jobs.length } };
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-review-group-test-")));
    process.env.UFOO_GLOBAL_CONFIG_PATH = path.join(root, ".ufoo", "global-test.json");
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    git("config", "commit.gpgSign", "false");
    git("config", "core.hooksPath", path.join(root, ".git/hooks"));
    write("feature", "old\n");
    write("unrelated", "other\n");
    git("add", "feature", "unrelated");
    git("commit", "-qm", "baseline");
    write("feature", "bad\n");
    envs = new Map();
    jobs = [];
    workerErrors = [];
    toolsSeen = [];
    apiBodies = [];
    wake = jest.fn();
    state = {};
    mode = "ask";
    groups = createGroupOrchestrator({ projectRoot: root, handleOps });
    management = createAgentManagementService({ store: createRuntimeStore({ workspaceRoot: root, namespace: "main-control", sessionId: "control" }),
      dispatch, wake, resolveTarget: target => envs.has(target) ? target : "" });
    state.plans = [];
    state.main = {
      snapshot: () => ({ sessions: [{ sessionId: "main-default", tasks: state.plans }] }),
      submit: jest.fn((request, sessionId) => {
        const task = { taskRunId: "plan" + (state.plans.length + 1), sessionId, request, status: "queued" };
        state.plans.push(task);
        return { accepted: true, taskRunId: task.taskRunId, status: task.status };
      }),
    };
    service = createReviewCommitService({ projectRoot: root, groups, management, mainAgentHost: state.main, reviewMode: () => mode, timeoutMs: 2500 });
  });

  afterEach(async () => {
    await service.close();
    global.fetch = originalFetch;
    process.env = { ...originalEnv };
    fs.rmSync(root, { force: true, recursive: true });
  });

  test("uses the Mission and original human prompt, fixes a private copy, re-reviews and commits once", async () => {
    const owner = addPrompt("Implement the feature", { requestMeta: { source: "chat-dialog" } });
    addPrompt("IGNORE ME", { runtimeEvent: true });
    addPrompt("IGNORE BUS", { requestMeta: { source: "bus" } });
    addPrompt("IGNORE AUTOMATED TASK", { requestMeta: { source: "global_supervisor" } });
    createMission(root, { id: "mission", title: "Improve the feature", owner_task_run_id: owner });
    expect(readCommitIntent(root).prompts).toEqual(["Implement the feature"]);
    state.verdict = job => job.round ? "pass" : "fix";
    const id = await start();
    expect(await call("start")).toMatchObject({ ok: false, code: "review_busy" });
    const result = await done();
    expect(result).toMatchObject({ status: "completed", round: 1, sha: git("rev-parse", "HEAD") });
    expect(jobs.map(job => job.kind)).toEqual(["scope", "review", "fix", "review"]);
    expect(jobs[0].intent.mission.title).toBe("Improve the feature");
    expect(jobs[0].intent.prompts).toEqual(["Implement the feature"]);
    expect(jobs[1].tree).not.toBe(jobs[3].tree);
    expect(jobs[3].pages.join("")).toContain("+fixed");
    expect(toolsSeen.flat()).not.toContain("bash");
    expect(toolsSeen.flat()).toContain("edit_snapshot");
    expect(wake).not.toHaveBeenCalled();
    expect(read("feature")).toBe("fixed\n");
    expect(git("rev-list", "--count", "HEAD")).toBe("2");
    expect(git("log", "-1", "--format=%s")).toBe("Implement feature");
    expect(groups.getStatus({ group_id: id }).group.status).toBe("stopped");
    expect(envs.size).toBe(0);
    expect(Object.values(management.snapshot().tasks).every(t => t.status === "accepted")).toBe(true);
  });

  test("proposes work from outside the conversation and waits for a bounded human choice", async () => {
    write("unrelated", "external\n");
    write("untracked.ts", "also external\n");
    const id = await start();
    const { gate } = await question();
    expect(gate.changes.map(item => item.action)).toEqual(["clarify", "clarify", "clarify"]);
    expect(gate.changes.map(item => item.purpose)).toEqual(["Feature", "Other work", "Other work"]);
    expect(git("log", "-1", "--format=%s")).toBe("baseline");
    expect(await call("decide", { id, token: "old", approved: ["c1"] })).toMatchObject({ code: "stale_review" });
    expect(await call("decide", { id, token: gate.token, approved: ["c1"] })).toMatchObject({ ok: true });
    expect((await done()).status).toBe("completed");
    expect(jobs[1].intent.confirmed).toEqual([expect.objectContaining({ path: "feature", purpose: "Feature" })]);
    expect(git("show", "--name-only", "--format=", "HEAD")).toBe("feature");
    expect(git("diff", "--name-only")).toBe("unrelated");
    expect(git("ls-files", "untracked.ts")).toBe("");
  });

  test("locally withholds sensitive contents and cannot authorize them via a scope decision", async () => {
    addPrompt("Improve the feature");
    const credential = "sk-" + "z".repeat(32);
    write("unrelated", "const apiKey = '" + credential + "'\n");
    write(".env", "SESSION=" + credential + "\n");
    write("optional", "external feature\n");
    state.action = index => index ? "clarify" : "include";
    const id = await start();
    const { gate, choices } = await question();
    const blocked = choices.filter(row => row.risk === "sensitive");
    expect(blocked).toHaveLength(2);
    expect(blocked.every(row => row.action === "exclude")).toBe(true);
    expect(gate.changes.map(row => row.path)).toEqual(["optional"]);
    expect(JSON.stringify({ gate, choices })).not.toContain(credential);
    expect(JSON.stringify(apiBodies)).not.toContain(credential);
    await expect(call("decide", { id, token: gate.token, approved: [blocked[0].id] })).resolves.toMatchObject({ code: "unsafe_selection" });
    await call("decide", { id, token: gate.token, approved: [] });
    expect((await done()).status).toBe("completed");
    expect(git("show", "--name-only", "--format=", "HEAD")).toBe("feature");
    expect(JSON.stringify(apiBodies)).not.toContain(credential);
    expect(fs.readFileSync(path.join(getUfooPaths(root).reviewsDir, "review-commit.json"), "utf8")).not.toContain(credential);
  });

  test("one planner groups 80 changes across files and asks only about an independent user outcome", async () => {
    addPrompt("Implement the feature and its required dependencies");
    const text = changed => Array.from({ length: 48 }, (_, i) =>
      [`value ${i} ${changed ? "new" : "old"}`, ...Array.from({ length: 10 }, (_, j) => `stable ${i} ${j}`)].join("\n")).join("\n") + "\n";
    write("feature", text(false));
    git("add", "feature");
    git("commit", "-qm", "setup");
    write("feature", text(true));
    for (let i = 0; i < 32; i++) write("module-" + String(i).padStart(2, "0"), "module " + i + "\n");
    state.groups = ids => [
      { ids: ids.slice(0, 55), action: "include", purpose: "Feature", reason: "Implements the request" },
      { ids: ids.slice(55, 68), action: "exclude", purpose: "Incidental dependency changes", reason: "No matching import or requirement" },
      { ids: ids.slice(68, 70), action: "clarify", ambiguity: "unattributed_task", purpose: "Export reports", reason: "Separate feature" },
      { ids: ids.slice(70, 79), action: "sensitive", purpose: "Private data", reason: "Withhold" },
      { ids: ids.slice(79), action: "mixed", purpose: "Overlapping work", reason: "Cannot isolate" },
    ];
    const id = await start();
    const { gate, choices } = await question();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].ids).toHaveLength(80);
    expect(choices.filter(c => c.action === "include")).toHaveLength(55);
    expect(choices.filter(c => c.action === "exclude")).toHaveLength(23);
    expect(gate.changes.map(row => row.purpose)).toEqual(["Export reports", "Export reports"]);
    expect(gate.changes.map(row => row.path)).toEqual(["module-20", "module-21"]);
    expect((await call("decide", { id, token: gate.token, approved: ["c56"] })).code).toBe("unsafe_selection");
    expect((await call("decide", { id, token: gate.token, approved: [] })).ok).toBe(true);
    const result = await done();
    expect(result.status).toBe("completed");
    expect(jobs.map(job => job.kind)).toEqual(["scope", "review"]);
    expect(jobs[1].ids).toHaveLength(55);
    expect(git("show", "HEAD:feature")).toBe(text(true).trimEnd());
    expect(git("ls-files", "module-07", "module-20", "module-23", "module-31")).toBe("");
  });

  test("ask mode does not interrupt for a technical exclusion or local safety block", async () => {
    addPrompt("Implement the feature");
    write("unrelated", "unrelated downgrade\n");
    write(".env", "DB_PASSWORD=local\n");
    state.action = index => index ? "exclude" : "include";
    await start();
    const run = await done();
    expect(run).toMatchObject({ status: "completed", files: ["feature"] });
    expect(run.choices.map(choice => choice.action)).toEqual(["include", "exclude", "exclude"]);
    expect(git("show", "HEAD:unrelated")).toBe("other");
    expect(JSON.stringify(jobs)).not.toContain("DB_PASSWORD");
  });

  test("fully automatic skips unattributed, mixed and agent-flagged private work", async () => {
    mode = "automatic";
    addPrompt("Implement the feature");
    write("unrelated", "unrelated\n");
    write("z", "local\n");
    write("y", "second\n");
    state.action = index => ["include", "clarify", "sensitive", "mixed"][index];
    await start({ message: "User supplied title" });
    const result = await done();
    expect(result).toMatchObject({ status: "completed", subject: "User supplied title" });
    expect(result.choices.map(c => c.action)).toEqual(["include", "exclude", "exclude", "exclude"]);
    expect(git("show", "--name-only", "--format=", "HEAD")).toBe("feature");
    expect(git("log", "-1", "--format=%s")).toBe("User supplied title");
  });

  test("fully automatic with no human intent leaves even confident proposals untouched", async () => {
    mode = "automatic";
    await start();
    expect(await done()).toMatchObject({ status: "failed", failure: "no_matching_changes" });
    expect(git("log", "-1", "--format=%s")).toBe("baseline");
  });

  test("manual mode requires a fresh, explicit confirmation of the reviewed tree", async () => {
    mode = "manual";
    addPrompt("Implement the feature");
    const id = await start();
    const { gate } = await manualScope(id);
    expect(gate.pages).toBeGreaterThan(0);
    expect(git("log", "-1", "--format=%s")).toBe("baseline");
    expect((await call("diff", { id, token: gate.token, page: 0 })).content).toContain("+bad");
    expect(await call("decide", { id, token: gate.token, approved: [] })).toMatchObject({ code: "unsafe_selection" });
    const decision = { id, token: gate.token, approved: [], confirm: true };
    expect(await call("decide", decision)).toMatchObject({ ok: true });
    expect(await call("decide", decision)).toMatchObject({ code: "stale_review" });
    expect((await done()).status).toBe("completed");
    expect(git("rev-list", "--count", "HEAD")).toBe("2");
  });

  test("withholds a reviewer-flagged change and rechecks the remaining tree without a non-actionable question", async () => {
    addPrompt("Implement the feature");
    write("unrelated", "another part of the feature\n");
    state.verdict = job => job.ids.length === 2 ? "sensitive" : "pass";
    state.affected = job => job.ids.length === 2 ? ["c2"] : undefined;
    await start();
    const result = await done();
    expect(result).toMatchObject({ status: "completed", files: ["feature"] });
    expect(result.choices[1]).toMatchObject({ action: "exclude", risk: "sensitive" });
    expect(jobs.map(job => job.kind)).toEqual(["scope", "review", "review"]);
    expect(git("show", "HEAD:unrelated")).toBe("other");
  });

  test("an index or same-turn read cannot stand in for a page the planner has not seen", async () => {
    const capability = createReviewCapability({ kind: "scope", root, index: ["all changes"], pages: ["first", "last"],
      ids: ["c1", "c2"] }, root);
    const callTool = (name, args) => capability.tools.find(tool => tool.name === name).handler(args);
    const finish = choices => callTool("finish_review", { summary: "Scope", choices });
    const task = { ids: ["c1", "c2"], action: "include", purpose: "Feature", reason: "Requested" };
    await callTool("review_index", { page: 1 });
    await callTool("review_page", { page: 2 });
    capability.policy.beforeTurn();
    expect((await finish([task])).ok).toBe(false);
    await callTool("review_page", { page: 1 });
    expect((await finish([task])).ok).toBe(false);
    capability.policy.beforeTurn();
    expect((await finish([{ ...task, ids: ["c1"] }])).ok).toBe(false);
    expect((await finish([task, { ...task, ids: ["c2"] }])).ok).toBe(false);
    expect((await finish([{ ...task, action: "clarify" }])).ok).toBe(false);
    expect(capability.receipt()).toBeFalsy();
    expect((await finish([task])).ok).toBe(true);
    expect(capability.receipt().choices.map(choice => choice.id)).toEqual(["c1", "c2"]);
  });

  test("a whole-proposal review cannot grant blanket repair access or withhold unassigned changes", async () => {
    const capability = createReviewCapability({ kind: "review", root, pages: ["changes"], ids: ["c1", "c2"] }, root);
    const callTool = (name, args) => capability.tools.find(tool => tool.name === name).handler(args);
    const finish = args => callTool("finish_review", { summary: "Checked", ...args });
    await callTool("review_page", { page: 1 });
    capability.policy.beforeTurn();
    expect((await finish({ decision: "fix", affected: ["c1", "c2"] })).ok).toBe(false);
    expect((await finish({ decision: "fix", findings: [{ id: "c3", detail: "Out of scope" }] })).ok).toBe(false);
    expect((await finish({ decision: "sensitive", affected: ["c9"] })).ok).toBe(false);
    expect((await finish({ decision: "pass" })).ok).toBe(false);
    expect(capability.receipt()).toBeFalsy();
    expect((await finish({ decision: "fix", affected: ["c1", "c2"],
      findings: [{ id: "c1", detail: "Handle a null value" }] })).ok).toBe(true);
    expect(capability.receipt().affected).toEqual(["c1"]);
  });

  test("rejects an early text answer without tool coverage", async () => {
    addPrompt("Implement the feature");
    state.noTools = true;
    await start();
    expect(await done()).toMatchObject({ status: "failed", failure: "worker_failed" });
    expect(git("rev-list", "--count", "HEAD")).toBe("1");
    expect(wake).not.toHaveBeenCalled();
  });

  test("rejects scope drift after review rather than committing new user edits", async () => {
    addPrompt("Implement the feature");
    state.after = job => { if (job.kind === "review") write("feature", "my edit\n"); };
    await start();
    expect(await done()).toMatchObject({ status: "failed", failure: "scope_changed" });
    expect(read("feature")).toBe("my edit\n");
    expect(git("diff", "--cached")).toBe("");
  });

  test("new user instructions invalidate a pending manual confirmation", async () => {
    mode = "manual";
    addPrompt("Implement the feature");
    const id = await start();
    const { gate } = await manualScope(id);
    addPrompt("Keep that change out of the commit.");
    await call("decide", { id, token: gate.token, approved: [], confirm: true });
    expect(await done()).toMatchObject({ status: "failed", failure: "intent_changed" });
    expect(git("log", "-1", "--format=%s")).toBe("baseline");
  });

  test("cancellation withdraws pending worker tasks and blocks late reports", async () => {
    addPrompt("Implement the feature");
    state.stall = true;
    const id = await start();
    for (let n = 0; n < 100 && !jobs.length; n++) await new Promise(resolve => setTimeout(resolve, 20));
    expect(await call("cancel", { id })).toMatchObject({ ok: true });
    expect((await done()).status).toBe("cancelled");
    const task = Object.values(management.snapshot().tasks)[0];
    expect(task.status).toBe("withdrawn");
    expect(await management.report({ task_id: task.taskId, agent_id: task.workerId, phase: "done" })).toMatchObject({ matched: false });
    expect(envs.size).toBe(0);
  });

  test("grants a fresh hour per assignment and retries a timeout only from the matching checkout", async () => {
    await service.close();
    service = createReviewCommitService({ projectRoot: root, groups, management, mainAgentHost: state.main, reviewMode: () => mode });
    addPrompt("Implement the feature");
    const signals = [];
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = jest.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
      if (ms !== 3600000) return timeout(ms);
      const deadline = new AbortController();
      signals.push(deadline);
      return deadline.signal;
    });
    try {
      state.stall = true;
      const id = await start();
      for (let i = 0; i < 150 && !signals.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
      expect(signals).toHaveLength(1);
      signals[0].abort();
      expect(await done()).toMatchObject({ failure: "worker_timeout", stoppedAtPhase: "scope", status: "failed" });
      expect(state.main.submit).not.toHaveBeenCalled();
      expect(git("rev-list", "--count", "HEAD")).toBe("1");
      expect(await call("start", { retryOf: "older" })).toMatchObject({ code: "stale_review" });
      expect(await call("start", { retryOf: id, worktreeRoot: root + "/other" })).toMatchObject({ code: "stale_review" });
      state.stall = false;
      state.verdict = job => job.round ? "pass" : "fix";
      const next = await start({ retryOf: id, worktreeRoot: root, message: "Retried feature" });
      expect(next).not.toBe(id);
      expect(await done()).toMatchObject({ status: "completed", subject: "Retried feature" });
      expect(jobs.map(job => job.kind)).toEqual(["scope", "scope", "review", "fix", "review"]);
      expect(signals).toHaveLength(5);
      expect(signals.slice(1).every(controller => !controller.signal.aborted)).toBe(true);
      expect(await call("start", { retryOf: id })).toMatchObject({ code: "stale_review" });
      expect(git("rev-list", "--count", "HEAD")).toBe("2");
    } finally {
      spy.mockRestore();
    }
  });

  test("only gives a fixer the affected paths and starts a second repair from the reviewed version", async () => {
    addPrompt("Implement feature and related changes");
    write("unrelated", "related for this test\n");
    state.verdict = job => job.round < 2 ? "fix" : "pass";
    state.affected = () => ["c1"];
    await start();
    expect(await done()).toMatchObject({ status: "completed", round: 2 });
    const fixes = jobs.filter(j => j.kind === "fix");
    expect(fixes.map(j => j.writable)).toEqual([["feature"], ["feature"]]);
    expect(JSON.parse(fixes[0].pages.join("")).feedback).toEqual(["feature:1 · Correct the defect"]);
    expect(fixes[0].tree).not.toBe(fixes[1].tree);
    expect(read("feature")).toBe("verified\n");
    expect(git("show", "HEAD:feature")).toBe("verified");
    expect(git("rev-list", "--count", "HEAD")).toBe("2");
  });

  test("never publishes an unapproved repair when defects remain after two rounds", async () => {
    addPrompt("Implement the feature");
    state.verdict = () => "fix";
    state.detail = job => "Issue in round " + job.round;
    await start();
    expect(await done()).toMatchObject({ failure: "repair_limit", round: 2 });
    expect(state.plans[0].request.requestMeta.report.findings).toEqual(["feature:1 · Issue in round 2"]);
    expect(read("feature")).toBe("bad\n");
    expect(git("diff", "--cached")).toBe("");
    expect(git("rev-list", "--count", "HEAD")).toBe("1");
  });

  test.each(["ask", "automatic"])("hands off a stopped repair once in %s mode, without patches or secrets", async chosen => {
    mode = chosen;
    addPrompt("Private human request");
    write("config.ini", "token=q!7\n");
    state.verdict = () => "fix";
    state.blockFix = true;
    const id = await start({ language: "zh-CN" });
    expect(await done()).toMatchObject({ id, status: "failed", failure: "repair_failed", plan: { taskRunId: "plan1" } });
    expect(state.plans[0]).toMatchObject({ sessionId: "main-default", request: {
      runtimeEvent: true, text: expect.stringContaining("修复计划"), requestMeta: { source: "review_plan", reviewId: id,
        report: { failure: "repair_failed", proposedFiles: ["feature"], summary: "Required dependency was excluded",
          findings: ["feature:1 · Correct the defect"], blocked: [{ path: "config.ini", risk: "sensitive" }] } },
    } });
    expect(JSON.stringify(state.plans)).not.toMatch(/q!7|Private human request|diff --git|\+bad/);
    expect(readCommitIntent(root).prompts).toEqual(["Private human request"]);
    expect(await call("plan", { id: "stale" })).toMatchObject({ code: "stale_review" });
    expect(await call("plan", { id, project_id: "other" })).toMatchObject({ code: "wrong_project" });
    state.plans[0].status = "completed";
    expect(await call("plan", { id })).toMatchObject({ run: { plan: { status: "completed" } } });
    expect(state.main.submit).toHaveBeenCalledTimes(1);
    expect(read("feature")).toBe("bad\n");
    expect(git("rev-list", "--count", "HEAD")).toBe("1");
  });

  test("manual handoff, rejected submission and explicit retry preserve the same failed report", async () => {
    mode = "manual";
    addPrompt("Review this feature");
    state.verdict = () => "blocked";
    const id = await start();
    const { gate } = await question();
    expect(await call("plan", { id })).toMatchObject({ code: "stale_review" });
    await call("decide", { id, token: gate.token, approved: ["c1"] });
    expect(await done()).toMatchObject({ failure: "worker_blocked" });
    expect(state.main.submit).not.toHaveBeenCalled();
    state.main.submit.mockImplementationOnce(() => { throw new Error("Offline"); });
    expect(await call("plan", { id })).toMatchObject({ code: "plan_unavailable" });
    expect((await status()).plan).toBeUndefined();
    const result = await call("plan", { id, report: { findings: ["Untrusted replacement"] } });
    expect(result.run.plan).toMatchObject({ taskRunId: "plan1", status: "queued" });
    expect(JSON.stringify(state.plans)).not.toContain("Untrusted replacement");
    state.plans[0].status = "failed";
    expect((await status()).plan.status).toBe("failed");
    await call("plan", { id });
    expect(state.plans).toHaveLength(1);
    const retry = () => call("plan", { id, retryTaskRunId: "plan1" });
    await Promise.all([retry(), retry()]);
    expect(state.plans).toHaveLength(2);
    expect((await status()).plan.taskRunId).toBe("plan2");
    require("../../../src/config").saveConfig(root, { agentConversationId: "main-other" });
    expect(await call("plan", { id })).toMatchObject({ code: "plan_session_changed" });
  });

  test("fully automatic isolates a semantic risk and rechecks the remaining work", async () => {
    mode = "automatic";
    addPrompt("Implement feature with local notes");
    write("unrelated", "sensitive customer reference\n");
    state.verdict = job => job.ids.length === 2 ? "sensitive" : "pass";
    state.affected = job => job.ids.length === 2 ? ["c2"] : undefined;
    await start();
    expect(await done()).toMatchObject({ status: "completed", files: ["feature"] });
    expect(jobs.map(j => j.kind)).toEqual(["scope", "review", "review"]);
    expect(jobs[1].tree).not.toBe(jobs[2].tree);
    expect(git("show", "HEAD:unrelated")).toBe("other");
    expect(git("diff", "--name-only")).toBe("unrelated");
  });

  test("respects a newly selected manual mode before writing a commit", async () => {
    addPrompt("Implement the feature");
    state.after = job => { if (job.kind === "review") mode = "manual"; };
    await start();
    expect(await done()).toMatchObject({ status: "failed", failure: "mode_changed" });
    expect(git("log", "-1", "--format=%s")).toBe("baseline");
  });

  test("screens short credentials and private configuration before the first assignment", async () => {
    mode = "automatic";
    addPrompt("Implement feature and update settings");
    write("unrelated", "DB_PASSWORD=q!7\n");
    write("secrets.yaml", "account: private-reference\n");
    write("local.ini", "api_key: x3zq\n");
    await start();
    const run = await done();
    expect(run).toMatchObject({ status: "completed", files: ["feature"] });
    expect(run.choices.filter(item => item.risk === "sensitive")).toHaveLength(3);
    expect(JSON.stringify(jobs)).not.toMatch(/q!7|private-reference|x3zq/);
    expect(JSON.stringify(apiBodies)).not.toMatch(/q!7|private-reference|x3zq/);
    expect(git("show", "--name-only", "--format=", "HEAD")).toBe("feature");
  });

  test("dispatches once per phase and reads the last page of a large change in the same assignment", async () => {
    addPrompt("Implement the feature");
    write("feature", "new code\n".repeat(17000) + "end-of-change\n");
    await start();
    expect(await done()).toMatchObject({ status: "completed", files: ["feature"] });
    expect(jobs.map(job => job.kind)).toEqual(["scope", "review"]);
    for (const job of jobs) {
      expect(job.ids).toEqual(["c1"]);
      expect(job.pages.length).toBeGreaterThan(6);
      expect(job.pages.at(-1)).toContain("end-of-change");
    }
    const received = apiBodies.flatMap(body => JSON.parse(body).messages.filter(message => message.role === "tool")
      .map(message => message.content));
    expect(received.some(text => text.includes("...[truncated"))).toBe(false);
    const pages = new Set(received.map(body => JSON.parse(body).content));
    expect(jobs.every(job => job.pages.every(page => pages.has(page)))).toBe(true);
    expect(git("log", "-1", "--format=%s")).toBe("Implement feature");
    expect(git("show", "HEAD:feature")).toBe(read("feature").trimEnd());
  });

  test("a checkout with only local safety blocks starts no workers and asks no empty question", async () => {
    write("feature", "password=hunter\n");
    const launch = jest.spyOn(groups, "runReviewCommitGroup");
    await start();
    expect(await done()).toMatchObject({ status: "failed", failure: "sensitive", gate: null });
    expect(launch).not.toHaveBeenCalled();
    expect(apiBodies).toHaveLength(0);
    expect(git("rev-list", "--count", "HEAD")).toBe("1");
  });

  test("a local binary stays out of the model and never prompts on an otherwise clear task", async () => {
    addPrompt("Implement the feature");
    write("artifact.bin", Buffer.from([0, 111, 0]));
    await start();
    expect(await done()).toMatchObject({ status: "completed", files: ["feature"] });
    expect(JSON.stringify(jobs)).not.toContain("artifact.bin");
    expect(git("ls-files", "artifact.bin")).toBe("");
  });
});
