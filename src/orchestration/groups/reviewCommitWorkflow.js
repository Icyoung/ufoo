"use strict";

const fs = require("fs/promises");
const path = require("path");
const { prepareCommit } = require("../../coordination/reviews/commitTransaction");
const { publicUnit, reviewAssignment } = require("../../coordination/reviews/commitScope");
const { textPages } = require("../../coordination/reviews/commitPages");
const { stop, safeText, sensitive } = require("../../coordination/reviews/commitSafety");

const REPAIR_LIMIT = 2;
const selectedPaths = units => [...new Set(units.map(row => row.path))];

function classify(units, choices, intent) {
  const byId = new Map(choices.map(item => [item.id, item]));
  return units.map(unit => {
    if (unit.risk) return { ...publicUnit(unit), action: "exclude", purpose: "", reason: "" };
    const choice = byId.get(unit.id);
    if (!choice) stop("missing_coverage");
    let action = choice.action;
    if (action === "include" && !intent.mission && !intent.prompts.length) action = "clarify";
    const record = publicUnit(unit);
    if (action === "sensitive" || action === "mixed") {
      return { ...record, action: "exclude", risk: action, purpose: "", reason: "",
        ...(action === "sensitive" && { evidence: { rule: "worker" } }) };
    }
    return { ...record, action, purpose: safeText(choice.purpose.trim()), reason: safeText(choice.reason.trim()) };
  });
}

async function runReviewWorkflow({ scope, directory, dispatch, update, gate, signal, message, verify, intent, mode }) {
  async function inspect(kind, units, tree, round) {
    signal.throwIfAborted();
    update({ phase: kind === "review" && round ? "verify" : kind, round });
    const report = await dispatch({ kind, tree, round, ...reviewAssignment(units) });
    update({ summary: report.summary });
    if (report.decision === "blocked") stop("worker_blocked");
    return report;
  }

  const eligible = scope.units.filter(unit => !unit.risk);
  const plan = eligible.length ? await inspect("scope", eligible, scope.head, 0) : null;
  const choices = classify(scope.units, plan?.choices || [], intent);
  // A blocked item can never be approved. Keep it visible as an exclusion,
  // outside the list of decisions a human can actually make.
  update({ choices });
  if (!choices.some(c => c.action === "include" || c.action === "clarify")) {
    if (choices.some(c => c.risk === "sensitive")) stop("sensitive");
    if (choices.some(c => c.risk === "mixed")) stop("mixed_changes");
    stop("no_matching_changes");
  }
  const pending = choices.filter(c => c.action === "clarify" || (mode === "manual" && c.action === "include"));
  if (pending.length) {
    const question = pending.map(c => c.action === "include" ? { ...c, action: "clarify", suggested: true } : c);
    const approved = mode === "automatic" ? new Set() : await gate(question);
    intent.confirmed = [];
    for (const item of pending) {
      const include = approved.has(item.id);
      item.action = include ? "include" : "exclude";
      item.humanDecision = mode !== "automatic";
      if (include) intent.confirmed.push({ purpose: item.purpose, path: item.path, line: item.line });
    }
    update({ choices });
  }
  let selected = scope.units.filter((_, i) => choices[i].action === "include");
  let round = 0;
  function exclude(paths, withheld = []) {
    const affected = choices.filter((choice, i) => choice.action === "include" && paths.includes(scope.units[i].path));
    if (!affected.length) stop("sensitive");
    for (const item of affected) {
      const evidence = withheld.find(row => row.path === item.path)?.evidence || { rule: "worker" };
      Object.assign(item, { action: "exclude", risk: "sensitive", reason: "", purpose: "", evidence });
    }
    selected = selected.filter(unit => !paths.includes(unit.path));
    update({ choices, files: selectedPaths(selected) });
    if (!selected.length) stop("sensitive");
  }

  while (selected.length) {
    signal.throwIfAborted();
    await verify();
    const proposal = await prepareCommit(scope, selected, directory, signal);
    while (true) {
      const { tree, units } = await proposal.inspect();
      const withheld = units.filter(unit => unit.risk);
      if (withheld.length) {
        exclude(selectedPaths(withheld), withheld);
        break;
      }
      const files = selectedPaths(units);
      update({ files, round });
      const result = await inspect("review", units, tree, round);
      if (result.decision === "sensitive") {
        const flagged = new Set(result.affected);
        exclude(selectedPaths(units.filter(unit => flagged.has(unit.id))));
        break;
      }
      if (result.decision === "fix") {
        const byId = new Map(units.map(unit => [unit.id, unit]));
        const feedback = result.findings.map(({ id, detail }) => {
          const unit = byId.get(id);
          return safeText(unit.path) + ":" + unit.line + " · " + detail;
        });
        if (round >= REPAIR_LIMIT) {
          update({ findings: feedback });
          stop("repair_limit");
        }
        update({ phase: "fix", round: ++round, findings: feedback });
        // Only the paths identified in the reviewer's finding are writable.
        const flagged = new Set(result.findings.map(item => item.id));
        const writable = selectedPaths(units.filter(unit => flagged.has(unit.id) && unit.status !== "D"));
        if (!writable.length) stop("repair_failed");
        // Each repair starts from the tree that was just reviewed, never
        // from another round's scratch files.
        await fs.rm(path.join(directory, "edits"), { force: true, recursive: true });
        const repair = await dispatch({ kind: "fix", round, tree, ids: [], writable,
          pages: textPages(JSON.stringify({ writable, feedback })) });
        update({ summary: repair.summary });
        if (repair.decision === "sensitive") {
          exclude(writable);
          break;
        }
        if (repair.decision !== "fixed" || !repair.edits?.length
          || repair.edits.some(edit => !writable.includes(edit.path))) stop("repair_failed");
        await proposal.integrate(repair.edits);
        continue;
      }

      if (result.decision !== "pass") stop("missing_coverage");
      const subject = message || result.subject;
      if (!subject) stop("invalid_subject");
      if (sensitive(subject)) stop("sensitive");
      update({ phase: "checking", subject });
      if (mode === "manual") await gate([], textPages(units.map(unit => safeText(unit.diff, unit.path)).join("")));
      const sha = await proposal.commit(subject, verify, () => update({ phase: "committing" }));
      return { sha, subject };
    }
  }
  stop("no_matching_changes");
}

module.exports = { runReviewWorkflow };
