"use strict";

const { redactSecrets } = require("../../runtime/privacy/redactor");

function invalid() {
  throw Object.assign(new Error("The review did not contain verifiable evidence. Review the scope and try again."), { code: "invalid_report" });
}

function plain(value, max) {
  if (typeof value !== "string" || !value.trim() || value.length > max) invalid();
  return redactSecrets(value.trim());
}

// Map model-supplied line numbers back to the immutable diff. UI links use the
// resolved patch ID and row, never a path, URL or command from the response.
function anchor(patch, side, line) {
  if (!Number.isSafeInteger(line) || line < 1 || !["old", "new"].includes(side)) invalid();
  let oldLine, newLine;
  const rows = patch.diff.split("\n");
  for (let row = 0; row < rows.length; row++) {
    const text = rows[row];
    const hunk = text.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      continue;
    }
    if (oldLine === undefined) continue;
    if (text[0] === "+") {
      if (side === "new" && newLine === line) return row;
      newLine++;
    } else if (text[0] === "-") {
      if (side === "old" && oldLine === line) return row;
      oldLine++;
    } else if (text[0] === " ") {
      oldLine++;
      newLine++;
    }
  }
  invalid();
}

function parseReviewResult(response, patches) {
  if (response?.toolCalls?.length || response?.tool_calls?.length || response?.stopReason === "max_tokens") invalid();
  const raw = String(response?.text || "").trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1");
  let obj;
  try { obj = JSON.parse(raw); } catch { invalid(); }
  if (!obj || !Array.isArray(obj.reviewed) || !obj.reviewed.length || !Array.isArray(obj.findings)
    || obj.findings.length > 20 || !Array.isArray(obj.limitations) || obj.limitations.length > 32) invalid();
  const ids = new Map(patches.map(p => [p.id, p]));
  const reviewed = [...new Set(obj.reviewed)];
  if (reviewed.some(id => !ids.has(id))) invalid();
  const findings = obj.findings.map(item => {
    if (!item || !reviewed.includes(item.patch) || !["low", "medium", "high"].includes(item.severity)) invalid();
    const patch = ids.get(item.patch);
    return {
      patch: item.patch, side: item.side, line: item.line, row: anchor(patch, item.side, item.line),
      severity: item.severity, title: plain(item.title, 300), evidence: plain(item.evidence, 2400),
    };
  });
  const usage = response.usage || {};
  const input = usage.input ?? usage.input_tokens ?? usage.prompt_tokens ?? usage.inputTokens;
  const output = usage.output ?? usage.output_tokens ?? usage.completion_tokens ?? usage.outputTokens;
  return {
    summary: plain(obj.summary, 1800), reviewed, findings, limitations: obj.limitations.map(item => plain(item, 800)),
    usage: Number.isSafeInteger(input) && Number.isSafeInteger(output) && input >= 0 && output >= 0 ? { input, output } : null,
  };
}

function validateStoredReport(report, patches) {
  // Re-resolve anchors instead of trusting the cached UI row or a count.
  const parsed = parseReviewResult({ text: JSON.stringify(report) }, patches);
  if (parsed.reviewed.length !== report.reviewed.length
    || parsed.findings.some((finding, index) => finding.row !== report.findings[index].row)) invalid();
}

function completeCoverage(report, patches) {
  return !!report && patches.length > 0 && report.reviewed.length === patches.length
    && patches.every(patch => report.reviewed.includes(patch.id));
}

module.exports = { parseReviewResult, validateStoredReport, completeCoverage };
