"use strict";

// Use the same digest as the desktop inspector. Escape terminal markup at the
// caller boundary, including paths and worker-supplied summaries.
function formatMissionStep(step) {
  const check = step.blocker?.draining ? "stopping · outcome unknown"
    : step.status === "verifying" ? "running" : (step.verification || "not_run").replace("_", " ");
  const owner = step.execution === "integrate" ? "main · integration" : step.assignee;
  const phase = step.status === "ready" && step.delivery?.phase === "reassigning" ? "awaiting reassignment"
    : step.delivery?.waiting_for_user ? "waiting for your reply" : step.delivery?.pending && step.delivery.phase;
  const status = [step.status, phase, owner].filter(Boolean);
  const result = [`  - ${step.id} [${[...new Set(status)].join(" · ")}] ${step.title} (retry ${step.retry}, checks ${check})`];
  if (step.delivery?.previous_workers?.length) result.push(`    Offline before starting · ${step.delivery.previous_workers.join(", ")}`);
  if (step.replan_pending) result.push(`    Plan change pending · ${step.replan_pending}`);
  if (step.depends_on?.length) result.push(`    Depends on · ${step.depends_on.join(", ")}`);
  if (step.write_scope?.length) result.push(`    Write scope · ${step.write_scope.join(", ")}`);
  for (const gap of step.delivery?.missing || []) result.push(`    Rework · ${gap.task_id} · ${gap.reason}`);
  for (const item of step.checks || []) result.push(`    ${item.ok ? "✓" : "×"} ${item.command}`);
  if (step.version) result.push(`    Checked version · ${step.version.slice(0, 12)}`);
  const evidence = [...new Set([...(step.evidence || []), ...(step.delivery?.evidence || [])])];
  if (evidence.length) result.push(`    Evidence · ${evidence.join(", ")}`);
  if (step.summary) result.push(`    ${step.summary}`);
  if (step.blocker?.reason) result[0] += ` — ${step.blocker.reason}`;
  if (step.blocker?.last_note) result.push(`    Last note · ${step.blocker.last_note}`);
  return result;
}

module.exports = { formatMissionStep };
