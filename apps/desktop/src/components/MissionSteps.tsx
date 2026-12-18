import { CaretRight, CheckCircle, WarningCircle, Circle } from "@phosphor-icons/react";
import { t } from "../appearance";
import type { MissionStepDigest } from "../types";

const statusLabels: Record<string, string> = {
  active: "In progress", paused: "Paused", needs_you: "Needs your input", pending: "Awaiting upstream work",
  ready: "Ready", dispatching: "Assigning", queued: "Queued", running: "In progress", verifying: "Running checks",
  failed: "Failed", skipped: "Skipped", done: "Completed", completed: "Completed", cancelled: "Cancelled",
};

export function missionStatus(status: string) {
  return t(statusLabels[status] || status);
}

function stepStatus(step: MissionStepDigest) {
  if (step.delivery?.waiting_for_user) return t("Needs your input");
  if (step.replan_pending) return t("Plan change pending");
  if (step.verification === "stale") return t("Files changed since verification");
  if (step.delivery?.phase === "unknown" && step.status === "needs_you") return t("Needs reconciliation");
  if (step.delivery?.phase === "reassigning" && step.status === "ready") return t("Awaiting reassignment");
  if (step.pending_verification) return t("Waiting for checks");
  if (step.status === "ready" && (step.delivery?.missing?.length || step.checks?.some(check => !check.ok))) return t("Needs rework");
  if (step.status === "queued" && step.delivery?.phase === "delivered") return t("Delivered to worker");
  if (step.status === "running" && step.delivery?.phase === "reported") return t("Awaiting acceptance");
  return missionStatus(step.status);
}

export function MissionSteps({ steps }: { steps: MissionStepDigest[] }) {
  return (
    <div className="divide-y divide-white/[0.055]">
      {steps.map(step => {
        const missing = step.delivery?.missing || [];
        const caution = step.delivery?.waiting_for_user || step.status === "needs_you" || step.status === "failed" || step.verification === "stale" || missing.length > 0;
        const done = step.status === "done" && !caution;
        const check = step.verification && (done || step.status === "needs_you")
          ? t(({ passed: "Checks passed", failed: "Checks failed", not_run: "Checks not run", unknown: "Check outcome unknown", stale: "Files changed since verification" })[step.verification])
          : "";
        const evidence = [...new Set([...(step.delivery?.evidence || []), ...(step.evidence || [])])];
        const owner = step.execution === "integrate" ? t("Final integration") : step.assignee;
        const retry = !step.retry?.startsWith("0/") && step.retry ? t("Retry") + " " + step.retry : "";
        const info = [owner, retry, check].filter(Boolean).join(" · ");
        const Icon = caution ? WarningCircle : done ? CheckCircle : Circle;
        const reason = step.blocker?.draining ? t("Waiting for the current check to stop")
          : step.blocker?.reason || step.replan_pending || step.stale_input || missing[0]?.reason;
        return (
          <details key={step.id} className="group/step text-[11px] leading-relaxed [overflow-wrap:anywhere]">
            <summary className="cursor-pointer list-none rounded-md py-1.5 focus-visible:outline focus-visible:outline-1 focus-visible:outline-zinc-500 [&::-webkit-details-marker]:hidden">
              <div className="flex items-start gap-1.5">
                <Icon size={13} className={"mt-0.5 shrink-0 " + (caution ? "text-ui-amber-300" : done ? "text-ui-emerald-300" : "text-zinc-500")} />
                <span className="min-w-0 flex-1 font-medium text-zinc-200">{step.title}</span>
                <span className={"max-w-[42%] text-right text-[10.5px] " + (caution ? "text-ui-amber-300" : "text-zinc-400")}>{stepStatus(step)}</span>
                <CaretRight size={10} className="mt-1 shrink-0 text-zinc-500 group-open/step:rotate-90" />
              </div>
              {info && <div className="ml-5 truncate text-[10.5px] text-zinc-400 group-open/step:whitespace-normal" title={info}>{info}</div>}
              {reason && <div className="ml-5 line-clamp-2 text-ui-amber-300/90 group-open/step:line-clamp-none">{reason}</div>}
            </summary>
            <div className="ml-5 mb-2 space-y-1.5 text-zinc-400">
              <div className="font-mono text-[10px]">{step.id}{step.read_only ? " · " + t("Read-only task") : ""}</div>
              {!!step.delivery?.previous_workers?.length && <div>
                {t("Offline before starting")} · {step.delivery.previous_workers.join(", ")}
              </div>}
              {!!step.depends_on.length && <div>{t("Depends on")} · {step.depends_on.join(", ")}</div>}
              {!!step.write_scope?.length && <div>{t("Write scope")} · <code className="select-text">{step.write_scope.join(", ")}</code></div>}
              {!!step.acceptance_criteria?.length && <div>
                <div>{t("Acceptance criteria")}</div>
                <ul className="ml-3 list-disc">{step.acceptance_criteria.map((line, i) => <li key={i}>{line}</li>)}</ul>
              </div>}
              {missing.slice(1).map(item => <div key={item.task_id} className="text-ui-amber-300/90">{item.reason}</div>)}
              {(step.summary || step.delivery?.summary) && <p className="select-text whitespace-pre-wrap">{step.summary || step.delivery?.summary}</p>}
              {step.checks?.map((result, index) => (
                <div key={index} className="flex gap-1.5">
                  <span className={result.ok ? "text-ui-emerald-300" : "text-ui-amber-300"}>{result.ok ? "✓" : "×"}</span>
                  <code className="select-text">{result.command}</code>
                </div>
              ))}
              {!!evidence.length && <div>{t("Evidence IDs")} · <code className="select-text">{evidence.join(", ")}</code></div>}
              {step.version && <div>{t("Checked version")} · <code className="select-text" title={step.version}>{step.version.slice(0, 12)}</code></div>}
            </div>
          </details>
        );
      })}
    </div>
  );
}
