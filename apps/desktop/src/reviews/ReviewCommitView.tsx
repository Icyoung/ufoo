import React from "react";
import { CaretDown, CheckCircle, GitBranch, ShieldWarning, WarningCircle } from "@phosphor-icons/react";
import { t } from "../appearance";
import { DotGridLoader } from "../components/DotGridLoader";
import { sourceLabel } from "./client";
import { canPlan, failureText, planFailed, planning, type Choice, type CommitRun } from "./commit";

const phases: Record<string, string> = {
  preparing: "Collecting changes…", launching: "Starting the worker group", scope: "Matching changes to your request",
  review: "Reviewing selected changes", fix: "Repairing the proposed changes", verify: "Reviewing the repaired version",
  subject: "Writing the commit message", checking: "Checking the branch and working tree", committing: "Creating a local commit",
};

type Selection = { approved: Set<string>; toggle: (rows: Choice[], checked: boolean) => void };

const riskLabels = {
  credential: "Matches a credential format",
  setting: "Possible credential in a configuration value",
  assignment: "Possible hardcoded credential",
  path: "Protected file path",
  worker: "Flagged by the review group",
};

function ChoiceList({ rows, selection }: { rows: Choice[]; selection?: Selection }) {
  return (
    <div className="max-h-64 divide-y divide-white/[0.07] overflow-y-auto selectable-text">
      {rows.map(item => (
        <div key={item.id} className="py-2">
          <div className="flex items-baseline gap-2">
            {selection && <input type="checkbox" className="cursor-pointer self-center accent-blue-500"
              aria-label={item.path + ":" + item.line + " · " + sourceLabel(item.source)}
              checked={selection.approved.has(item.id)} onChange={event => selection.toggle([item], event.target.checked)} />}
            <span className="min-w-0 flex-1 break-all font-mono text-[11.5px]">{item.path}{item.evidence?.rule !== "path" && ":" + (item.evidence?.line || item.line)}</span>
            <span className="shrink-0 text-[11px] text-zinc-400">{sourceLabel(item.source)}</span>
            {(item.risk || item.action === "sensitive" || item.action === "mixed") && <span className="shrink-0 text-ui-amber-300">{t(item.action === "sensitive" || item.risk === "sensitive" ? "Sensitive content"
              : item.risk === "mixed" || item.action === "mixed" ? "Overlapping changes" : item.risk === "binary" ? "Binary file" : "Unsupported")}</span>}
          </div>
          {item.evidence && <p className="mt-1 text-zinc-400">
            {t(riskLabels[item.evidence.rule])}{item.evidence.removed && " · " + t("Line in the previous version")}
          </p>}
          {item.reason && item.action !== "sensitive" && <p className="mt-1 break-words text-zinc-400">{item.reason}</p>}
        </div>
      ))}
    </div>
  );
}

function TaskChoice({ purpose, rows, selection }: { purpose: string; rows: Choice[]; selection: Selection }) {
  const [expanded, setExpanded] = React.useState(false);
  const count = rows.filter(row => selection.approved.has(row.id)).length;
  const multiple = rows.length > 1;
  return (
    <div className="border-t border-white/[0.08] pt-2">
      <div className="flex items-center gap-2">
        <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 font-medium">
          <input type="checkbox" className="cursor-pointer accent-blue-500" checked={count === rows.length}
            ref={node => { if (node) node.indeterminate = count > 0 && count < rows.length; }}
            onChange={event => selection.toggle(rows, event.target.checked)} />
          <span className="break-words">{purpose}</span>
        </label>
        <button type="button" className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-1 text-zinc-400 hover:bg-white/[0.07] hover:text-zinc-100"
          aria-expanded={expanded} aria-label={t("Details") + " · " + purpose} onClick={() => setExpanded(!expanded)}>
          {multiple && count > 0 ? count + " / " : ""}{rows.length}<CaretDown size={14} className={expanded ? "rotate-180" : ""} />
        </button>
      </div>
      {expanded && <ChoiceList rows={rows} selection={multiple ? selection : undefined} />}
    </div>
  );
}

function ScopeQuestion({ changes, approved, onApproved, matched }: {
  changes: Choice[]; approved: string[]; onApproved: (ids: string[]) => void; matched: number;
}) {
  const groups = new Map<string, Choice[]>();
  const selection: Selection = {
    approved: new Set(approved),
    toggle(rows, checked) {
      const next = new Set(approved);
      for (const row of rows) {
        if (checked) next.add(row.id);
        else next.delete(row.id);
      }
      onApproved([...next]);
    },
  };
  for (const row of changes) {
    if (row.action !== "clarify") continue;
    const list = groups.get(row.purpose) || [];
    list.push(row);
    groups.set(row.purpose, list);
  }
  if (!groups.size) return null;
  const tasks = [...groups].map(([purpose, rows]) => (
    <TaskChoice key={purpose} purpose={purpose} rows={rows} selection={selection} />
  ));
  if (matched && groups.size > 1) {
    return (
      <details className="space-y-1">
        <summary className="cursor-pointer font-medium">
          {t("{name} optional tasks", String(groups.size))}
          <span className="ml-2 font-normal text-zinc-400">
            {approved.length ? t("{name} changes selected", String(approved.length)) : t("Kept local by default")}
          </span>
        </summary>
        {tasks}
      </details>
    );
  }
  return (
    <div className="space-y-1">
      <p className="font-medium">{t(matched ? "Include this task too?" : "Which tasks belong in this commit?")}</p>
      {tasks}
    </div>
  );
}

export function CommitProgress({ run, approved, onApproved }: { run: CommitRun; approved: string[]; onApproved: (ids: string[]) => void }) {
  const { status, gate, phase, files, choices } = run;
  const waiting = status === "needs_you";
  const confirming = Boolean(gate?.pages);
  const ready = status === "completed";
  const active = status === "active";
  const planQueued = run.plan?.status === "queued";
  const pending = new Set(gate?.changes.map(row => row.id));
  const included = choices.filter(item => item.action === "include" && !pending.has(item.id));
  const held = (row: Choice) => row.risk === "sensitive" || row.risk === "mixed" || row.action === "sensitive" || row.action === "mixed";
  // Older runs also put blocked rows in the question. Show them once, without a checkbox.
  const blocked = new Map([...choices, ...(gate?.changes || [])].filter(held).map(row => [row.id, row]));
  const sections = [
    { label: "Included changes", rows: included },
    { label: "Excluded changes", rows: choices.filter(item => item.action === "exclude" && !blocked.has(item.id)) },
  ];
  const title = confirming ? "Confirm the local commit" : waiting ? "Decision required" : ready ? "Committed locally" : active ? phases[phase] || "Review in progress"
    : status === "cancelled" ? "Review stopped" : "Review incomplete";
  return (
    <div className="space-y-4">
      <div role="status" className="space-y-3">
        <div className="flex items-center gap-2 text-sm font-medium">
          {waiting ? <ShieldWarning size={19} className="text-ui-amber-300" /> : ready ? <CheckCircle size={19} className="text-ui-emerald-300" />
            : active ? <DotGridLoader size="md" colorClass="bg-zinc-300" label={t("In progress")} /> : <WarningCircle size={18} className="text-ui-amber-300" />}
          <span>{t(title)}</span>
        </div>
        <div className="flex items-center gap-2 font-mono text-[11.5px] text-zinc-400">
          <GitBranch size={15} className="shrink-0" />
          <span className="truncate" title={run.worktreeRoot}>{run.branch}</span>
          {run.sha && <span className="selectable-text text-ui-emerald-300">{run.sha.slice(0, 10)}</span>}
          {run.round > 0 && <span className="ml-auto shrink-0 font-sans">{t("Repair round {name}", String(run.round))}</span>}
        </div>
      </div>
      {run.mission && <p className="truncate text-zinc-400" title={run.mission}>{run.mission}</p>}
      {run.subject && <p className="break-words text-[13px] font-medium selectable-text">{run.subject}</p>}
      {run.failure && status !== "cancelled" && <p role="alert" className="text-ui-amber-300">{failureText(run.failure)}</p>}
      {canPlan(run) && <div className="space-y-1 text-zinc-400">
        {run.round > 0 && <p>{t("Attempted fixes were not applied to your working tree.")}</p>}
        {planning(run) ? <div className="flex items-center gap-2" role="status">
          <DotGridLoader size="sm" queued={planQueued} colorClass="bg-zinc-300" label={t(planQueued ? "Queued" : "In progress")} />
          {t(planQueued ? "Repair plan queued in ufoo" : "ufoo is preparing a repair plan…")}
        </div> : <p>{t(!run.plan ? "ufoo can plan the next steps from this report without editing or committing."
          : planFailed(run) ? "ufoo could not finish the repair plan." : "The repair plan is ready in the project chat.")}</p>}
      </div>}
      {waiting && gate && !confirming && <ScopeQuestion changes={gate.changes} approved={approved} onApproved={onApproved} matched={included.length} />}
      {(!waiting || confirming) && run.summary && run.failure !== "worker_timeout" && <p className="whitespace-pre-wrap break-words text-zinc-300 selectable-text">{run.summary}</p>}
      {run.findings?.length && <details open={phase === "fix" || status === "failed"}>
        <summary className="cursor-pointer font-medium">{t("Issues sent for repair")}</summary>
        {run.findings.map((item, i) => <p key={i} className="mt-2 break-words text-zinc-400">{item}</p>)}
      </details>}
      {files.length > 0 && <div className="space-y-1">
        <div className="text-zinc-400">{t(ready ? "Committed files" : "Proposed files")} · {files.length}</div>
        <div className="max-h-32 overflow-y-auto font-mono text-[11.5px] selectable-text">
          {files.map(file => <p className="break-all" key={file}>{file}</p>)}
        </div>
      </div>}
      {blocked.size > 0 && (
        <details>
          <summary className="cursor-pointer font-medium text-ui-amber-300">{t("Blocked changes")} · {blocked.size}</summary>
          <ChoiceList rows={[...blocked.values()]} />
        </details>
      )}
      {sections.map(({ label, rows }) => rows.length > 0 && (
        <details key={label}>
          <summary className="cursor-pointer text-zinc-300">{t(label)} · {rows.length}</summary>
          <ChoiceList rows={rows} />
        </details>
      ))}
    </div>
  );
}
