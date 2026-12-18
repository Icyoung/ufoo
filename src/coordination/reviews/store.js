"use strict";

const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const { getUfooPaths } = require("../state/paths");
const { withFileLock } = require("../state/fileLock");
const { normalizeMissionCreateInput, recomputeMissionState } = require("../missions");
const { validateStoredReport, completeCoverage } = require("./evidence");

const stale = () => { throw Object.assign(new Error("The review has changed. Refresh before acting."), { code: "stale_review" }); };
const invalidStore = () => { throw Object.assign(new Error("Cannot read the local review history."), { code: "review_store_error" }); };
const matches = (doc, expected) => doc?.id === expected?.id && doc?.revision === expected?.revision;

function reviewSummary(doc) {
  if (!doc) return null;
  const findings = doc.reports.flatMap(report => report.findings);
  const location = item => item.patch + ":" + item.row;
  const locations = new Set(findings.map(location));
  const highRisk = new Set(findings.filter(item => item.severity === "high").map(location));
  const repeated = doc.reports.length < 2 ? 0 : [...locations].filter(key =>
    doc.reports.every(report => report.findings.some(item => location(item) === key))).length;
  return {
    id: doc.id, taskId: doc.taskId, revision: doc.revision, createdAt: doc.created_at,
    status: doc.status, decision: doc.decision.status, version: doc.scope.version, head: doc.scope.head,
    branch: doc.scope.branch, fileCount: doc.scope.selectedCount,
    findingCount: locations.size, highRiskCount: highRisk.size, repeatedCount: repeated,
  };
}

// A review uses the Mission step lifecycle, but has a separate, fixed executor.
// Never expose its snapshots as automation inputs or writable manage_mission steps.
function newReview({ scope, engine, language, independent, previous, retained = [], now }) {
  const doc = normalizeMissionCreateInput({
    id: "review-" + randomUUID(), title: "Review changes",
    steps: [
      { id: "collect", title: "Collect changes" },
      { id: "review", title: "Review risks", depends_on: ["collect"] },
      { id: "report", title: "Summarize findings", depends_on: ["review"] },
    ],
  }, now);
  Object.assign(doc, {
    kind: "change_review", scope, engine, language, independent, reports: retained,
    taskId: previous?.taskId || doc.id, previousId: previous?.id || "",
    decision: { status: "pending" }, checks: { outcome: "not_run" },
  });
  doc.steps[0].status = "done";
  doc.steps[0].completed_at = now;
  doc.steps[1].status = "running";
  doc.steps[1].started_at = now;
  recomputeMissionState(doc, now);
  return doc;
}

function createReviewStore(projectRoot) {
  const { ufooDir, reviewsDir } = getUfooPaths(projectRoot);
  const latest = path.join(reviewsDir, "current.json");
  const lock = path.join(reviewsDir, ".store");
  function validateDirectory() {
    for (const dir of [ufooDir, reviewsDir]) {
      if (fs.existsSync(dir) && !fs.lstatSync(dir).isDirectory()) invalidStore();
    }
  }
  function read(file = latest) {
    validateDirectory();
    if (!fs.existsSync(file)) return null;
    try {
      if (!fs.lstatSync(file).isFile() || fs.statSync(file).size > 4 * 1024 * 1024) invalidStore();
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      if (doc.kind !== "change_review" || !/^review-[a-f0-9-]{36}$/.test(doc.id)
        || !doc.scope?.version || !Array.isArray(doc.scope.files) || !Array.isArray(doc.scope.patches)
        || !doc.scope.selection || !doc.engine || !doc.decision || !Array.isArray(doc.reports)
        || doc.reports.length > (doc.independent ? 2 : 1) || !Array.isArray(doc.steps)) invalidStore();
      for (const report of doc.reports) validateStoredReport(report, doc.scope.patches);
      if (doc.status === "completed" && (doc.reports.length !== (doc.independent ? 2 : 1)
        || doc.reports.some(report => !completeCoverage(report, doc.scope.patches)))) invalidStore();
      if (doc.decision.status === "accepted" && (doc.status !== "completed"
        || doc.decision.version !== doc.scope.version)) invalidStore();
      return doc;
    } catch { invalidStore(); }
  }
  function atomic(file, value) {
    const tmp = path.join(reviewsDir, randomUUID() + ".tmp");
    try {
      fs.writeFileSync(tmp, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, file);
    } finally {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }
  function withStoreLock(callback) {
    validateDirectory();
    fs.mkdirSync(reviewsDir, { recursive: true, mode: 0o700 });
    return withFileLock(lock, () => {
      const ignore = path.join(reviewsDir, ".gitignore");
      if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "*\n", { flag: "wx", mode: 0o600 });
      return callback();
    });
  }
  function save(expected, change) {
    return withStoreLock(() => {
      const current = read();
      if (!matches(current, expected)) stale();
      const doc = change(current);
      if (current && current.id !== doc.id) {
        if (current.status === "active") stale();
        atomic(path.join(reviewsDir, current.id + ".json"), current);
      }
      atomic(latest, doc);
      return doc;
    });
  }
  function get(id = "") {
    const current = read();
    if (!id || id === current?.id) return current;
    if (!/^review-[a-f0-9-]{36}$/.test(id)) stale();
    const previous = read(path.join(reviewsDir, id + ".json"));
    if (previous?.id !== id) stale();
    return previous;
  }
  function history() {
    const current = read();
    if (!current) return [];
    const files = fs.readdirSync(reviewsDir).filter(name => /^review-[a-f0-9-]{36}\.json$/.test(name));
    const recent = files.map(name => path.join(reviewsDir, name))
      .map(file => ({ file, time: fs.lstatSync(file).mtimeMs })).sort((a, b) => b.time - a.time).slice(0, 19);
    return [reviewSummary(current), ...recent.map(({ file }) => reviewSummary(read(file))).filter(Boolean)];
  }
  // The fixed group stores only its latest decision and progress here.
  // Candidate patches live only for the duration of a run.
  const commitFile = path.join(reviewsDir, "review-commit.json");
  function readCommit() {
    validateDirectory();
    if (!fs.existsSync(commitFile)) return null;
    if (!fs.lstatSync(commitFile).isFile()) invalidStore();
    const doc = JSON.parse(fs.readFileSync(commitFile, "utf8"));
    if (!/^review-commit-[a-f0-9-]{36}$/.test(doc?.id) || !Number.isInteger(doc.revision)) invalidStore();
    return doc;
  }
  function saveCommit(doc, start = false) {
    return withStoreLock(() => {
      const prior = readCommit();
      if (start ? ["active", "needs_you"].includes(prior?.status) : !matches(prior, doc)) stale();
      const updated = { ...doc, revision: doc.revision + 1 };
      atomic(commitFile, updated);
      return updated;
    });
  }
  function hasHistory() {
    validateDirectory();
    return fs.existsSync(latest);
  }
  return { get, save, history, withStoreLock, readCommit, saveCommit, hasHistory };
}

module.exports = { newReview, createReviewStore, reviewSummary };
