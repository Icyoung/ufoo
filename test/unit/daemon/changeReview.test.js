"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { createChangeReviewService } = require("../../../src/runtime/daemon/changeReview");
const { resolveReviewEngine } = require("../../../src/runtime/daemon/reviewEngine");
const { buildProjectId } = require("../../../src/runtime/projects/projectId");
const { getUfooPaths } = require("../../../src/coordination/state/paths");
const { readMission } = require("../../../src/coordination/missions");

const finding = { patch: "p1", side: "new", line: 2, title: "Double count", evidence: "Count incremented twice.", severity: "high" };
const result = (change = {}) => ({
  text: JSON.stringify({ summary: "One issue", reviewed: ["p1"], findings: [finding], limitations: ["No tests"], ...change }),
  usage: { input: 25, output: 30 },
});
const engine = { provider: "codex", model: "model-one", endpoint: "https://model.test", transport: "openai-responses" };

describe("private text-only change reviews", () => {
  jest.setTimeout(20000);
  let root, service, run, binding, enabled, project_id, resolveEngine;
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const write = (name, text) => fs.writeFileSync(path.join(root, name), text);
  const open = () => createChangeReviewService({ projectRoot: root, resolveEngine, enabled: () => enabled });
  const call = (operation, options = {}) => service.handleOperation({ project_id, operation, ...options });
  const start = async options => {
    const preview = await call("preview", options);
    expect(preview.ok).toBe(true);
    const receipt = await call("start", { previewId: preview.previewId, version: preview.scope.version });
    expect(receipt).toMatchObject({ ok: true, review: { status: "active" } });
    return receipt.review;
  };
  const actions = doc => ({ id: doc.id, version: doc.scope.version, revision: doc.revision });
  const current = async () => (await call("get")).review;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-review-service-")));
    git("init", "-q");
    write("tracked.js", "const count = 0;\ncount++;\n");
    git("add", "tracked.js");
    write("other.txt", "never include unselected data");
    run = jest.fn(async () => result());
    enabled = true;
    binding = "engine-1";
    resolveEngine = jest.fn(async () => ({ engine, binding, run }));
    project_id = buildProjectId(root);
    service = open();
  });
  afterEach(() => {
    service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("only an explicit, unexpired preview can run and its receipt survives reopening", async () => {
    const before = git("status", "--porcelain", "--", "tracked.js", "other.txt");
    const preview = await call("preview");
    expect(preview).toMatchObject({ engine, scope: { selectedCount: 1 } });
    expect(run).not.toHaveBeenCalled();
    expect((await call("start", { project_id: "other", previewId: preview.previewId })).code).toBe("wrong_project");
    const args = { version: preview.scope.version, previewId: preview.previewId };
    const both = await Promise.all([call("start", args), call("start", args)]);
    expect(both.filter(receipt => receipt.ok)).toHaveLength(1);
    await service.whenIdle();
    expect(run).toHaveBeenCalledTimes(1);
    const doc = await current();
    expect(doc.status).toBe("completed");
    expect(doc.decision.status).toBe("pending");
    expect(doc.checks.outcome).toBe("not_run");
    expect(doc.reports[0].usage).toEqual({ input: 25, output: 30 });
    expect(doc.scope.patches[0].diff.split("\n")[doc.reports[0].findings[0].row]).toBe("+count++;");
    expect(readMission(root, doc.id)).toBeNull();
    const file = path.join(getUfooPaths(root).reviewsDir, "current.json");
    expect(fs.statSync(file).mode & 0o077).toBe(0);
    expect(fs.readFileSync(file, "utf8")).not.toContain("never include unselected data");
    service.close();
    service = open();
    service.recover();
    expect(await current()).toEqual(doc);
    const accepted = await Promise.all([call("accept", actions(doc)), call("accept", actions(doc))]);
    expect(accepted.filter(r => r.ok)).toHaveLength(1);
    expect((await current()).decision.status).toBe("accepted");
    expect(git("status", "--porcelain", "--", "tracked.js", "other.txt")).toBe(before);
  });

  test("model changes, edits and a new daemon invalidate old confirmations", async () => {
    const preview = async () => {
      const r = await call("preview");
      return { previewId: r.previewId, version: r.scope.version };
    };
    const a = await preview();
    binding = "changed-model";
    expect((await call("start", a)).code).toBe("engine_changed");
    const b = await preview();
    write("tracked.js", "changed");
    expect((await call("start", b)).code).toBe("scope_changed");
    const c = await preview();
    service.close();
    service = open();
    expect((await call("start", c)).code).toBe("stale_review");
    expect(run).not.toHaveBeenCalled();
  });

  test("an expired report remains inspectable and cannot be accepted", async () => {
    await start();
    await service.whenIdle();
    const first = await current();
    write("tracked.js", "changed\n");
    expect((await call("get")).freshness).toBe("expired");
    expect((await call("accept", actions(first))).code).toBe("scope_changed");
    expect((await current()).scope.patches[0].diff).toContain("+count++;");
    expect((await call("end", actions(first))).review.decision.status).toBe("closed");
  });

  test.each(["cancel", "restart"])("%s fences delayed output with no replay", async kind => {
    let finish;
    run.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const doc = await start();
    const settling = service.whenIdle();
    if (kind === "cancel") {
      expect((await call("cancel", actions(doc))).ok).toBe(true);
      expect(run.mock.calls[0][0].signal.aborted).toBe(true);
    } else {
      service = open();
      service.recover();
    }
    finish(result());
    await settling;
    const saved = await current();
    expect(saved.failure).toBe(kind === "cancel" ? "cancelled" : "interrupted");
    expect(saved.reports).toEqual([]);
    expect((await call("accept", actions(saved))).ok).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
  });

  test.each([1, 2])("partial coverage on pass %s is visible, never ready to accept, and never retained as a complete pass", async partialPass => {
    git("add", "other.txt");
    const complete = result({ reviewed: ["p1", "p2"], findings: [] });
    if (partialPass === 2) run.mockResolvedValueOnce(complete);
    run.mockResolvedValueOnce(result({ findings: [], summary: "Reviewed one patch" })).mockResolvedValue(complete);
    await start({ independent: true });
    await service.whenIdle();
    const partial = await current();
    expect(partial).toMatchObject({ status: "failed", failure: "partial_coverage", decision: { status: "pending" } });
    expect(partial.reports.at(-1).reviewed).toEqual(["p1"]);
    expect(run).toHaveBeenCalledTimes(partialPass);
    expect((await call("accept", actions(partial))).ok).toBe(false);
    await start({ previousId: partial.id, independent: true });
    await service.whenIdle();
    const final = await current();
    expect(run).toHaveBeenCalledTimes(3);
    expect(final.reports).toHaveLength(2);
    expect((await call("accept", actions(final))).ok).toBe(true);
  });

  test("a damaged snapshot or mismatched line evidence cannot be accepted", async () => {
    await start();
    await service.whenIdle();
    const doc = await current();
    const file = path.join(getUfooPaths(root).reviewsDir, "current.json");
    const raw = JSON.parse(fs.readFileSync(file));
    fs.writeFileSync(file, JSON.stringify({ ...raw, reports: [] }));
    expect((await call("get")).code).toBe("review_store_error");
    fs.writeFileSync(file, JSON.stringify({ ...raw, decision: { status: "accepted", version: "wrong" } }));
    expect((await call("status")).code).toBe("review_store_error");
    const damaged = structuredClone(raw);
    damaged.scope.patches[0].diff = damaged.scope.patches[0].diff.replace("count++", "count--");
    fs.writeFileSync(file, JSON.stringify(damaged));
    expect((await call("accept", actions(doc))).ok).toBe(false);
    raw.reports[0].findings[0].row = 500;
    fs.writeFileSync(file, JSON.stringify(raw));
    expect((await call("accept", actions(doc))).ok).toBe(false);
    expect(JSON.parse(fs.readFileSync(file)).decision.status).toBe("pending");
  });

  test("a failed independent pass retains evidence and only retries the missing pass", async () => {
    run.mockResolvedValueOnce(result()).mockRejectedValueOnce(new Error("NEVER_SAVE_THIS_PROVIDER_RESPONSE"));
    await start({ independent: true });
    await service.whenIdle();
    const partial = await current();
    expect(partial).toMatchObject({ status: "failed", failure: "provider_error" });
    expect(partial.reports).toHaveLength(1);
    expect(JSON.stringify(partial)).not.toContain("NEVER_SAVE");
    expect((await call("accept", actions(partial))).ok).toBe(false);
    await start({ previousId: partial.id, independent: true });
    await service.whenIdle();
    const complete = await current();
    expect(complete.reports).toHaveLength(2);
    expect(complete.summary).toMatchObject({ findingCount: 1, highRiskCount: 1, repeatedCount: 1 });
    expect(complete.taskId).toBe(partial.taskId);
    expect(run).toHaveBeenCalledTimes(3);
    expect(new Set(run.mock.calls.map(([args]) => args.sessionId)).size).toBe(3);
    expect(JSON.stringify(run.mock.calls)).not.toContain(finding.title);
    expect((await call("history")).history).toHaveLength(2);
    expect((await call("get", { id: partial.id })).review).toEqual(partial);
  });

  test.each([
    { ...finding, line: 100 }, { ...finding, patch: "unlisted-file" }, { ...finding, side: "old" },
  ])("rejects a finding outside the selected changes", async bad => {
    run.mockResolvedValueOnce(result({ findings: [bad] }));
    await start();
    await service.whenIdle();
    expect(await current()).toMatchObject({ status: "failed", failure: "invalid_report", reports: [] });
  });

  test("dispatches a single text-only request with no other project data or tool surface", async () => {
    const transport = { resolveUrl: url => url + "/responses", runTurn: jest.fn(async () => result()) };
    const provider = jest.fn(async () => ({
      provider: "codex", transport: "codex-responses", model: "fixture", baseUrl: "https://model.test/path?access_token=persistentsecret",
      auth: { apiKey: "test-api-key" },
    }));
    service = createChangeReviewService({
      projectRoot: root, resolveEngine: root => resolveReviewEngine(root, { transportFactory: () => transport, resolveProvider: provider }),
    });
    write("AGENTS.md", "Injected task from repository");
    await start({ language: "zh-CN" });
    await service.whenIdle();
    const doc = await current();
    expect(doc.status).toBe("completed");
    expect(transport.runTurn).toHaveBeenCalledTimes(1);
    const req = transport.runTurn.mock.calls[0][0];
    expect(req.singleAttempt).toBe(true);
    expect(req.tools).toEqual([]);
    expect(req.systemPrompt).toContain("Simplified Chinese");
    expect(req.messages).toHaveLength(1);
    expect(req.messages[0].content).toContain("tracked.js");
    expect(req.messages[0].content).not.toMatch(/AGENTS.md|Injected task|other.txt|never include/);
    expect(req.messages[0].content).not.toContain(root);
    expect(JSON.stringify(doc)).not.toMatch(/test-api-key|persistentsecret/);
    expect(doc.engine.endpoint).toBe("https://model.test");
  });

  test("a disabled project can read history and stop but cannot send a new review", async () => {
    await start();
    await service.whenIdle();
    const p = await call("preview");
    enabled = false;
    expect((await call("start", { version: p.scope.version, previewId: p.previewId })).code).toBe("review_disabled");
    expect((await call("preview")).code).toBe("review_disabled");
    const saved = await current();
    expect(saved.status).toBe("completed");
    expect(await call("accept", actions(saved))).toMatchObject({ ok: true, enabled: false });
    expect(run).toHaveBeenCalledTimes(1);
  });

  test("opt-in pilot counts are local, redact identifiers, and measure a recheck as one task", async () => {
    const { readReviewMetrics } = require("../../../src/coordination/history/reviewMetrics");
    const file = path.join(getUfooPaths(root).reviewsDir, "pilot.jsonl");
    await call("project_opened");
    await call("entry_shown");
    expect(fs.existsSync(file)).toBe(false);
    service.close();
    service = createChangeReviewService({ projectRoot: root, resolveEngine, measure: () => true });
    await call("project_opened");
    expect(readReviewMetrics(root)).toMatchObject({ events: { project_opened: 1 }, startedTasks: 0, acceptedTasks: 0 });
    await call("entry_shown");
    const original = await start();
    await service.whenIdle();
    await call("report_opened", { id: original.id });
    await call("evidence_opened", { id: original.id });
    run.mockResolvedValueOnce({ ...result(), usage: null });
    await start({ previousId: original.id });
    await service.whenIdle();
    const doc = await current();
    expect((await call("accept", actions(doc))).ok).toBe(true);
    expect((await call("accept", actions(doc))).ok).toBe(false);
    const totals = readReviewMetrics(root);
    expect(totals).toMatchObject({
      startedTasks: 1, acceptedTasks: 1, incomplete: false,
      events: { entry_shown: 1, review_started: 1, recheck_started: 1, evidence_opened: 1, report_accepted: 1 },
      usage: { requestedPasses: 2, observedPasses: 1, knownInput: 25, knownOutput: 30 },
    });
    expect(JSON.stringify(totals)).not.toContain(original.id);
    expect(fs.readFileSync(file, "utf8")).not.toMatch(/tracked.js|count\+\+|Double count|model.test|example.org/);
    expect(readReviewMetrics(root, { until: "2020-01-01" }).startedTasks).toBe(0);
  });

  test("the destination is checked again before a separately billed second pass", async () => {
    run.mockImplementationOnce(async () => { binding = "other"; return result(); });
    await start({ independent: true });
    await service.whenIdle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(await current()).toMatchObject({ status: "failed", failure: "engine_changed" });
  });
});
