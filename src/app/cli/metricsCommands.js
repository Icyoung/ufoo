"use strict";

const fs = require("fs");
const { readAgentPerformance, readHarnessSnapshot } = require("../../coordination/history/agentTrace");

const ratio = (n, d) => n != null && d ? n / d : null;
const display = value => value == null ? "unknown" : Number(value).toFixed(1);
const duration = value => value == null ? "unknown" : `${display(value)}ms`;
const percentage = value => value == null ? "unknown" : `${display(value * 100)}%`;

function comparePerformance(current, baseline) {
  if (baseline?.version !== 1 || !baseline.summary?.latency || !baseline.summary?.usage || !Number.isFinite(baseline.summary.runs)) {
    throw new Error("baseline must be a ufoo metrics --json report (version 1)");
  }
  const values = report => ({
    completedOfFinished: report.summary.completedOfFinished,
    modelCallsPerRun: ratio(report.summary.counts.modelCalls || 0, report.summary.runs),
    toolErrorsPerRun: ratio(report.summary.counts.toolErrors || 0, report.summary.runs),
    elapsedP50Ms: report.summary.latency.elapsedMs?.p50 ?? null,
    elapsedP95Ms: report.summary.latency.elapsedMs?.p95 ?? null,
    firstTextP50Ms: report.summary.latency.firstTextMs?.p50 ?? null,
    firstTextP95Ms: report.summary.latency.firstTextMs?.p95 ?? null,
    inputCostPerCompletedTaskUsd: ratio(report.summary.completedTaskInputCost?.inputCostUsd,
      report.summary.completedTaskInputCost?.tasks),
    inputTokensPerObservedRun: report.coverage?.runsWithCompleteUsage === report.summary.runs ? ratio(report.summary.usage.input?.sum, report.summary.usage.input?.samples) : null,
    outputTokensPerObservedRun: report.coverage?.runsWithCompleteUsage === report.summary.runs ? ratio(report.summary.usage.output?.sum, report.summary.usage.output?.samples) : null,
    cacheHitRate: report.coverage?.runsWithCompleteCache === report.summary.runs ? report.summary.cache?.hitRate ?? null : null,
    acceptedOfReviewed: report.delegations?.acceptedOfReviewed ?? null,
  });
  const before = values(baseline), after = values(current);
  const metrics = Object.fromEntries(Object.keys(after).map(key => {
    const a = before[key], b = after[key];
    return [key, { before: a, after: b, delta: a == null || b == null ? null : b - a,
      changeRatio: a == null || b == null || a === 0 ? null : (b - a) / Math.abs(a) }];
  }));
  return { baselineRuns: baseline.summary.runs, currentRuns: current.summary.runs,
    incomplete: Boolean(current.incomplete || baseline.incomplete), metrics,
    note: "Observed samples may contain different tasks; these deltas are not a causal or quality verdict." };
}

function printHarness(snapshot) {
  console.log(`Native harness · ${snapshot.generatedAt}${snapshot.incomplete ? " (partial records)" : ""}`);
  for (const engine of ["ufoo", "ucode"]) {
    const { tasks, execution: e, finished, delivery, wakeRuns, stale, history: h } = snapshot[engine];
    console.log(`${engine} · ${tasks} tasks · ${e.completed}/${finished} finished successfully · ${e.running} running · ${e.waiting_user} waiting · ${e.queued} queued · ${e.unknown} unknown`);
    if (finished || wakeRuns || stale) console.log(`  ${e.failed} failed · ${e.interrupted} interrupted · ${e.cancelled} cancelled · ${stale} inactive · ${wakeRuns} wakes excluded (${snapshot[engine].wakeReads} reads)`);
    if (!tasks) continue;
    console.log(`  Delivery · ${Object.entries(delivery).map(([name, n]) => name + " " + n).join(" · ")}`);
    console.log(`  History · ${h.maxOutside == null ? "unknown" : h.withOutside} tasks with older turns outside the window · ${h.candidates} selected · ${h.included ?? "unknown"} included summaries · ${h.observedInputs}/${h.responses} responses with input evidence`);
    console.log(`  Reads · ${h.searchHits}/${h.searches} searches with hits · ${h.rawDelivered}/${h.rawPages} transcript pages intact · ${h.outsideDelivered} outside the window · ${h.fallbacks} index fallbacks · ${h.partial} partial · ${h.artifacts} artifact calls`);
    if (h.literalLookups) console.log(`  Literal lookup · ${h.literalDelivered}/${h.literalLookups} matching transcript pages intact · ${h.literalMisses} misses · ${h.ambiguous} multiple matches · ${h.scanLimits} scan limits`);
    if (h.budgetShrinks || h.overflowRetries || h.limitedInputs) console.log(`  Window · ${h.budgetShrinks} budget trims · ${h.overflowRetries} overflow retries · ${h.limitedInputs} responses with clipped tool inputs`);
    if (h.metadataPages) console.log(`  History pages with metadata only · ${h.metadataPages}`);
    if (h.withOutsideRead) console.log(`  Execution completed after an off-window read · ${h.completedAfterOutsideRead}/${h.withOutsideRead} tasks`);
    if (h.clipped || h.unconfirmed || h.errors || h.unknownSources || h.pending || h.unavailableInputs) {
      console.log(`  Gaps · ${h.clipped} clipped · ${h.unconfirmed} unconfirmed · ${h.errors} errors · ${h.pending} pending · ${h.unknownSources} unknown sources · ${h.unavailableInputs} missing index`);
    }
  }
  for (const t of snapshot.recent) {
    const h = t.history;
    console.log(`  ${t.harness} ${t.taskId || "unknown"} · ${t.status} · ${t.delivery} · ${t.requests} requests${t.stale ? " · inactive" : ""}`);
    if (t.assignments) console.log(`    ${t.reports}/${t.assignments} reported done · ${t.accepted} accepted`);
    for (const m of t.missions) console.log(`    ${m.id} · ${m.done}/${m.steps} steps done · ${m.verified} checked · ${m.checkFailures} failed checks`);
    for (const read of h.reads) console.log(`    ${[read.mode, read.turnId, read.page && read.page + "/" + read.pages, read.source, read.location, read.lookup, read.status, read.delivery].filter(Boolean).join(" · ")}`);
  }
  if (snapshot.warnings.length) console.log("Partial evidence · " + snapshot.warnings.join(", "));
}

function watchHarness(root, query, options) {
  let previous;
  function update() {
    const snapshot = readHarnessSnapshot(root, query);
    const key = JSON.stringify({ ...snapshot, generatedAt: undefined });
    if (key !== previous) {
      previous = key;
      if (options.json) console.log(JSON.stringify(snapshot, null, options.follow ? 0 : 2));
      else printHarness(snapshot);
    }
    return snapshot;
  }
  const first = update();
  if (!options.follow) return first;
  const timer = setInterval(() => {
    try { update(); } catch (error) { console.error(error.message); }
  }, 5000);
  function stop() {
    clearInterval(timer);
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return stop;
}

function runMetricsCommand(taskId, options = {}) {
  if (options.follow && !options.harness) throw new Error("--follow requires --harness");
  if (options.harness && (options.reviews || options.baseline)) throw new Error("--harness cannot be combined with --reviews or --baseline");
  if (options.reviews) {
    if (taskId || ["agent", "session", "task", "provider", "model", "limit", "baseline"].some(key => options[key])) {
      throw new Error("Review totals support only --project, --since, --until and --json");
    }
    const { readReviewMetrics } = require("../../coordination/history/reviewMetrics");
    const report = readReviewMetrics(options.project || process.cwd(), options);
    if (options.json) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`Change reviews · ${report.startedTasks} started tasks, ${report.acceptedTasks} accepted, ${report.events.evidence_opened} evidence views`);
      console.log(`Measured usage for ${report.usage.observedPasses} of ${report.usage.requestedPasses} requested passes`);
      if (report.incomplete) console.log("Some events were unreadable. Totals may be incomplete.");
    }
    return report;
  }
  const query = { task_id: options.task || taskId || "",
    agent_id: options.agent, session_id: options.session, since: options.since, until: options.until,
    provider: options.provider, model: options.model, limit: options.limit };
  if (options.harness) return watchHarness(options.project || process.cwd(), query, options);
  const report = readAgentPerformance(options.project || process.cwd(), query);
  if (options.baseline) {
    if (fs.statSync(options.baseline).size > 16 * 1024 * 1024) throw new Error("baseline exceeds 16 MiB");
    report.comparison = comparePerformance(report, JSON.parse(fs.readFileSync(options.baseline, "utf8")));
  }
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else {
    const summary = report.summary;
    console.log(`Agent performance: ${summary.runs} observed runs${report.incomplete ? " (partial evidence)" : ""}`);
    console.log(`Execution: ${summary.outcomes.completed} completed, ${summary.outcomes.failed} failed, ${summary.outcomes.cancelled} cancelled; completed/finished ${percentage(summary.completedOfFinished)}`);
    console.log(`Latency: p50 ${duration(summary.latency.elapsedMs.p50)}, p95 ${duration(summary.latency.elapsedMs.p95)}; first text p50 ${duration(summary.latency.firstTextMs.p50)} (${summary.latency.firstTextMs.samples} samples)`);
    console.log(`Models: ${summary.counts.modelCalls || 0} foreground API attempts, ${summary.counts.auxiliaryModelCalls || 0} auxiliary API attempts, ${summary.counts.sdkTurns || 0} SDK turns, ${summary.counts.modelFailures || 0} failures, ${summary.counts.modelRetries || 0} retries`);
    console.log(`Usage: input ${display(summary.usage.input.sum)}, output ${display(summary.usage.output.sum)}; context selections ${summary.counts.contextSelections || 0}, window projections ${summary.counts.windowProjections || 0}`);
    console.log(`Cache: ${percentage(summary.cache.hitRate)} hit; read ${display(summary.cache.cachedTokens)}/${display(summary.cache.promptTokens)} prompt tokens, written ${display(summary.usage.cacheCreation.sum)} (${summary.cache.samples}/${summary.cache.usageSamples} usage samples)`);
    const cost = summary.completedTaskInputCost;
    if (cost.requests) console.log(`Completed task input cost: ${cost.inputCostUsd == null ? "unknown" : `$${cost.inputCostUsd.toFixed(6)}`} (${cost.pricedTasks}/${cost.tasks} tasks fully priced). Channel, TTL and request details are available with --json.`);
    console.log(`Tools: ${summary.counts.toolCalls || 0} executed, ${summary.counts.toolErrors || 0} errors, ${summary.counts.toolRejections || 0} rejected, ${summary.counts.repeatedToolCalls || 0} repeated arguments`);
    console.log(`Delegation: ${report.delegations.accepted} accepted, ${report.delegations.rejected} rejected, ${report.delegations.awaitingAcceptance} awaiting acceptance`);
    for (const cohort of report.cohorts) console.log(`  ${cohort.provider}/${cohort.model} ${cohort.thinkingLevel} ${cohort.executionKind} ${cohort.requestKind} v${cohort.runtimeVersion} engine=${cohort.engineFingerprint.slice(0, 8)}: ${cohort.runs} runs, p50 ${duration(cohort.latency.elapsedMs.p50)}, cache ${percentage(cohort.cache.hitRate)}`);
    if (report.comparison) {
      for (const [name, value] of Object.entries(report.comparison.metrics)) console.log(`  ${name}: ${display(value.before)} -> ${display(value.after)} (delta ${display(value.delta)})`);
      console.log(report.comparison.note);
    }
    if (report.warnings.length) console.log(`Warnings: ${report.warnings.map(w => w.code).join(", ")}; --json includes source details`);
    console.log(`Configuration coverage: ${report.coverage.runsWithConfiguration}/${summary.runs}; complete usage coverage: ${report.coverage.runsWithCompleteUsage}/${summary.runs}; complete cache coverage: ${report.coverage.runsWithCompleteCache}/${summary.runs}`);
  }
  return report;
}

module.exports = { runMetricsCommand, comparePerformance };
