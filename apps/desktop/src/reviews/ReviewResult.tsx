import React from "react";
import { CaretRight, Check, WarningCircle } from "@phosphor-icons/react";
import { DotGridLoader } from "../components/DotGridLoader";
import { t } from "../appearance";
import { decisionLabel, sourceLabel, type Freshness, type Report, type Review, type Scope } from "./client";
import { FileList, ScopeHeader, SnapshotDiff } from "./ReviewScope";

const severity = {
  high: { text: "High", color: "text-ui-rose-300" },
  medium: { text: "Medium", color: "text-ui-amber-300" },
  low: { text: "Low", color: "text-zinc-400" },
};
const rank = { high: 0, medium: 1, low: 2 };
const steps: Record<string, string> = { collect: "Collect changes", review: "Review risks", report: "Summarize findings" };
const failureMessage: Record<string, string> = {
  engine_changed: "The model configuration changed. Review the destination again.",
  provider_error: "The model could not finish. Check your connection and model settings before retrying.",
  invalid_report: "The model returned an invalid report or cited a line outside this diff.",
  partial_coverage: "Some patches were not reviewed. The partial report is saved below.",
  scope_changed: "The files changed before the second review. The earlier report is preserved below.",
  interrupted: "The review was interrupted. It will not restart automatically.",
  cancelled: "No further review will run. Previously sent requests may still count toward model usage.",
  review_disabled: "New reviews are disabled for this project.",
};

function Findings({ report, scope, onEvidence }: { report: Report; scope: Scope; onEvidence: () => void }) {
  const findings = [...report.findings].sort((a, b) => rank[a.severity] - rank[b.severity]);
  const missing = scope.patches.filter(patch => !report.reviewed.includes(patch.id));
  return (
    <div className="space-y-3">
      <p className="break-words text-[13px] leading-relaxed text-zinc-200 selectable-text">{report.summary}</p>
      {findings.length > 0 ? (
        <div className="divide-y divide-white/[0.07] overflow-hidden rounded-xl border border-white/[0.09]">
          {findings.map((item, index) => {
            const patch = scope.patches.find(p => p.id === item.patch);
            if (!patch) return null;
            return (
              <details key={index} className="group" onToggle={event => { if (event.currentTarget.open) onEvidence(); }}>
                <summary className="flex cursor-pointer list-none items-center gap-3 px-3 py-3 text-xs hover:bg-white/[0.035]">
                  <span className={"w-12 shrink-0 font-medium " + severity[item.severity].color}>{t(severity[item.severity].text)}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block break-words text-[13px] font-medium leading-5">{item.title}</span>
                    <span className="mt-1 block truncate font-mono text-[11px] text-zinc-400" title={patch.path}>
                      {patch.path}:{item.line} · {sourceLabel(patch.source)} · {t(item.side === "old" ? "Removed line" : "Added line")}
                    </span>
                  </span>
                  <span className="hidden text-zinc-400 sm:inline">{t("Evidence")}</span>
                  <CaretRight className="shrink-0 text-zinc-400 group-open:rotate-90" />
                </summary>
                <p className="px-4 pb-3 text-[13px] leading-relaxed text-zinc-300 break-words selectable-text">{item.evidence}</p>
                <SnapshotDiff patch={patch} row={item.row} />
              </details>
            );
          })}
        </div>
      ) : (
        <p className="text-xs font-medium text-zinc-300">{t("No issues reported in the reviewed lines.")}</p>
      )}
      {missing.length > 0 && (
        <div role="alert" className="break-words text-xs text-ui-amber-300">
          <p>{t("The model did not confirm coverage of every patch. Retry before accepting.")}</p>
          {missing.map(p => <p key={p.id}>{p.path} · {sourceLabel(p.source)}</p>)}
        </div>
      )}
      <dl className="space-y-1 text-xs leading-5 text-zinc-400">
        <div className="flex flex-wrap gap-x-2">
          <dt>{t("Patches reviewed")}</dt><dd className="font-mono">{report.reviewed.length} / {scope.patches.length}</dd>
          <dd>· {t("Static review only. Tests not run.")}</dd>
        </div>
        {report.limitations.length > 0 && (
          <div>
            <dt className="font-medium text-zinc-300">{t("Not verified")}</dt>
            {report.limitations.map((text, index) => <dd key={index} className="break-words selectable-text">{text}</dd>)}
          </div>
        )}
        <div className="flex flex-wrap gap-x-2">
          <dt>{t("Model usage")}</dt>
          <dd>{report.usage
            ? report.usage.input.toLocaleString() + " " + t("input tokens") + " · " + report.usage.output.toLocaleString() + " " + t("output tokens")
            : t("Not reported")}</dd>
        </div>
      </dl>
    </div>
  );
}

export function ReviewResult({ review, freshness, earlier, onEvidence }: {
  review: Review;
  freshness: Freshness;
  earlier: boolean;
  onEvidence: () => void;
}) {
  const { scope, reports, status, decision, engine } = review;
  const active = status === "active";
  const { findingCount: count, highRiskCount: high, repeatedCount } = review.summary || {};
  return (
    <div className="space-y-4">
      <ScopeHeader scope={scope} />
      <div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h2 className="text-[18px] font-semibold tracking-tight text-zinc-100">
            {decisionLabel(status, decision.status, freshness, earlier)}
          </h2>
          {status === "completed" && count !== undefined && (
            <span className="text-xs text-zinc-400">
              {count} {t(count === 1 ? "flagged line" : "flagged lines")}
              {!!high && <span className="text-ui-rose-300"> · {high} {t("high severity")}</span>}
              {!!repeatedCount && <span> · {t(repeatedCount === 1 ? "1 line flagged in both reviews" : "{name} lines flagged in both reviews", String(repeatedCount))}</span>}
            </span>
          )}
        </div>
        <p className="mt-1 break-words text-[11.5px] leading-5 text-zinc-400">
          {new Date(decision.at || review.created_at).toLocaleString()} · {engine.model} · {engine.endpoint}
        </p>
      </div>
      {active ? (
        <ol aria-live="polite" className="space-y-3 rounded-xl border border-white/[0.09] p-4">
          {review.steps.map(step => (
            <li key={step.id} className={"flex items-center gap-2.5 text-[13px] " + (step.status === "pending" ? "text-zinc-500" : "text-zinc-200")}>
              {step.status === "done" ? <Check className="text-ui-emerald-300" weight="bold" size={16} />
                : step.status === "running" ? (
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                    <DotGridLoader size="xxs" colorClass="bg-zinc-300" label={t("In progress")} />
                  </span>
                )
                : <span className="mx-1 h-2 w-2 rounded-full bg-white/20" />}
              {t(steps[step.id])}
              {step.id === "review" && review.independent && <span className="ml-auto font-mono text-zinc-400">{Math.min(reports.length + 1, 2)} / 2</span>}
            </li>
          ))}
        </ol>
      ) : (
        <div role="status" className={"flex items-start gap-2 text-xs leading-5 " + (freshness === "current" ? "text-zinc-400" : "text-ui-amber-300")}>
          {freshness !== "current" && <WarningCircle size={16} className="mt-0.5 shrink-0" />}
          {t(({ current: "Matches the reviewed version.", expired: "Results expired. The selected changes have moved since this snapshot.",
            unknown: "Unable to verify the current version. Refresh before accepting.", checking: "Checking the current version…" })[freshness])}
        </div>
      )}
      {review.failure && <p role="alert" className="text-xs leading-5 text-ui-amber-300">{t(failureMessage[review.failure] || failureMessage.interrupted)}</p>}
      {reports.map((report, i) => (
        <section key={i} className="space-y-1.5 border-t border-white/[0.075] pt-3">
          {review.independent && <h3 className="text-xs font-semibold text-zinc-400">{t(i === 0 ? "First review" : "Independent second review")}</h3>}
          <Findings report={report} scope={scope} onEvidence={onEvidence} />
        </section>
      ))}
      <details className="group space-y-2 text-xs text-zinc-300">
        <summary className="flex cursor-pointer list-none items-center gap-2 py-2">
          <CaretRight className="group-open:rotate-90" />
          <span>{t("Review snapshot")}</span>
          <span className="font-mono text-zinc-400">{scope.version.slice(0, 10)}</span>
          <span className="ml-auto text-zinc-400">{scope.files.length - scope.selectedCount} {t("excluded")}</span>
        </summary>
        <FileList scope={scope} />
      </details>
    </div>
  );
}
