import { useEffect, useState } from "react";
import { ArrowsClockwise, CaretRight, Pulse } from "@phosphor-icons/react";
import { t } from "../appearance";
import { ufooBridge } from "../bridge/ufooClient";
import { missionStatus } from "./MissionSteps";

type Engine = "ufoo" | "ucode";
type HistoryRead = {
  mode: string; status: string; delivery: string | null; location?: string; source?: string;
  turnId?: string; hits?: number; page?: number; pages?: number; lookup?: string;
};
type History = {
  metadataPages: number; budgetShrinks: number; overflowRetries: number; limitedInputs: number;
  responses: number; observedInputs: number; candidates: number; included: number | null;
  maxOutside: number | null; maxRawTurns: number | null; rawPages: number; rawDelivered: number;
  outsideDelivered: number; searches: number; searchHits: number; fallbacks: number; partial: number;
  literalLookups: number; literalDelivered: number; literalMisses: number; ambiguous: number; scanLimits: number;
  unconfirmed: number; clipped: number; errors: number; pending: number; artifacts: number; unknownSources: number;
};
type Summary = {
  tasks: number; finished: number; stale: number; wakeRuns: number; wakeReads: number; delivery: Record<string, number>;
  execution: Record<string, number>;
  history: History & { withOutside: number; withOutsideRead: number; completedAfterOutsideRead: number };
};
type Task = {
  taskId: string | null; startedAt: string | null; lastActivityAt: string | null; harness: Engine; status: string; kind: string;
  requests: number; delivery: string; assignments: number; accepted: number; reports: number; stale: boolean;
  missions: { id: string; done: number; verified: number; steps: number; checkFailures: number }[];
  history: History & { reads: HistoryRead[] };
};
type Snapshot = Record<Engine, Summary> & { generatedAt: string; incomplete: boolean; recent: Task[] };

function label(value: string) {
  const labels: Record<string, string> = {
    unknown: "Unknown", waiting_user: "Needs your input", interrupted: "Interrupted", user: "User request",
    worker: "Worker", message: "Message", accepted: "Accepted", assigned: "Assigned",
    reported: "Awaiting acceptance", rejected: "Rejected", withdrawn: "Withdrawn",
    delivery_uncertain: "Delivery uncertain", untracked: "No acceptance record",
    artifact: "Artifact", detail: "Transcript page", search: "Search", outside: "Outside window",
    window: "In window", pending: "Pending", error: "Failed", index: "Index fallback", partial: "Partial record",
    journal: "Transcript", runtime: "Runtime log", legacy: "Earlier log",
    metadata: "Metadata only", intact: "Intact", clipped: "Clipped", unconfirmed: "Unconfirmed",
    matched: "Match found", no_match: "No match", multiple_matches: "Multiple matches",
    scan_limit: "Scan limit", other_page: "Match on another page",
  };
  return value.startsWith("mission_") ? t("Mission") + " · " + missionStatus(value.slice(8))
    : labels[value] ? t(labels[value]) : missionStatus(value);
}

function clockText(value: string | null) {
  return value ? new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—";
}

function Metric({ name, value }: { name: string; value: string | number }) {
  return <div className="flex items-baseline justify-between gap-2 py-0.5">
    <dt className="min-w-0 text-zinc-400">{t(name)}</dt>
    <dd className="shrink-0 font-medium tabular-nums text-zinc-200">{value}</dd>
  </div>;
}

const pair = (a: number, b: number) => b > 0 ? a + " / " + b : "—";

function TaskRow({ task }: { task: Task }) {
  const h = task.history;
  const issue = task.stale || h.errors || h.clipped || h.fallbacks || h.unconfirmed
    || ["failed", "interrupted"].includes(task.status) || ["rejected", "mission_needs_you"].includes(task.delivery);
  return <details className="group/task border-t border-white/[0.06] py-1.5 [overflow-wrap:anywhere]">
    <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
      <div className="flex items-center gap-1">
        <CaretRight size={10} className="shrink-0 text-zinc-500 group-open/task:rotate-90" />
        <span className="tabular-nums" title={task.startedAt || ""}>{clockText(task.startedAt)}</span>
        <span className="min-w-0 flex-1 truncate text-zinc-400">{label(task.kind)}</span>
        <span className={issue ? "text-ui-amber-300" : "text-zinc-300"}>{label(task.status)}</span>
      </div>
      <div className="ml-3.5 mt-0.5 flex justify-between gap-2 text-[10.5px] text-zinc-400">
        <span>{task.stale ? t("No activity for 5 min") : task.delivery === "untracked" && task.taskId
            ? <span className="font-mono text-[10px]">…{task.taskId.slice(-8)}</span> : label(task.delivery)}</span>
        <span className="shrink-0">{t("Pages received")} {pair(h.rawDelivered, h.rawPages)}</span>
      </div>
    </summary>
    <div className="ml-3.5 mt-1.5 space-y-1 text-zinc-400">
      <div className="select-text font-mono text-[10px]">{task.taskId}</div>
      <dl>
        <Metric name="Last activity" value={clockText(task.lastActivityAt)} />
        <Metric name="Model requests" value={task.requests} />
        <Metric name="Peak turns in / outside window" value={(h.maxRawTurns ?? "—") + " / " + (h.maxOutside ?? "—")} />
        <Metric name="Summaries included / selected" value={(h.included ?? "—") + " / " + h.candidates} />
        {task.assignments > 0 && <>
          <Metric name="Reported done" value={pair(task.reports, task.assignments)} />
          <Metric name="Accepted" value={pair(task.accepted, task.assignments)} />
        </>}
        {task.missions.map(m => <div key={m.id}>
          <Metric name="Steps completed" value={pair(m.done, m.steps)} />
          <Metric name="Steps with passing checks" value={pair(m.verified, m.steps)} />
          {m.checkFailures > 0 && <Metric name="Checks failed" value={m.checkFailures} />}
        </div>)}
      </dl>
      {h.reads.map((read, i) => <div key={i} className="border-l border-zinc-700 pl-2">
        {[label(read.mode), read.page && read.page + "/" + read.pages, read.hits, read.source && label(read.source),
          read.location && label(read.location), read.lookup && label(read.lookup),
          label(read.delivery || read.status)].filter(v => v || v === 0).join(" · ")}
        {read.turnId && <div className="select-text font-mono text-[10px]">{read.turnId}</div>}
      </div>)}
    </div>
  </details>;
}

function SummaryView({ data, recent }: { data: Summary; recent: Task[] }) {
  const { execution: e, history: h } = data;
  if (!data.tasks) return <p className="py-2 text-zinc-400">{t("No task records for this runtime.")}</p>;
  return <>
    <dl>
      <Metric name="Completed / finished" value={pair(e.completed, data.finished)} />
      <Metric name="Running / waiting / queued" value={[e.running, e.waiting_user, e.queued].join(" / ")} />
      <Metric name="Failed / stopped / interrupted" value={[e.failed, e.cancelled, e.interrupted].join(" / ")} />
      {e.unknown > 0 && <Metric name="Unknown" value={e.unknown} />}
      {data.stale > 0 && <Metric name="No activity for 5 min" value={data.stale} />}
      {data.wakeRuns > 0 && <Metric name="System wakes excluded" value={data.wakeRuns} />}
      {data.wakeReads > 0 && <Metric name="Reads during system wakes" value={data.wakeReads} />}
    </dl>
    <div className="border-t border-white/[0.07] pt-2">
      <div className="mb-1 font-medium text-zinc-200">{t("Delivery")}</div>
      <dl>{Object.entries(data.delivery).map(([key, n]) => <Metric key={key} name={label(key)} value={n} />)}</dl>
    </div>
    <div className="border-t border-white/[0.07] pt-2">
      <div className="mb-1 font-medium text-zinc-200">{t("Earlier history")}</div>
      <dl>
        <Metric name="Tasks with history outside window" value={h.maxOutside === null ? "—" : h.withOutside} />
        <Metric name="Responses with input evidence" value={pair(h.observedInputs, h.responses)} />
        <Metric name="Summaries included / selected" value={(h.included ?? "—") + " / " + h.candidates} />
        {h.budgetShrinks + h.overflowRetries > 0 && <Metric name="Budget trims / overflow retries" value={h.budgetShrinks + " / " + h.overflowRetries} />}
        {h.limitedInputs > 0 && <Metric name="Inputs with clipped tool results" value={h.limitedInputs} />}
        <Metric name="Searches with hits" value={pair(h.searchHits, h.searches)} />
        {h.literalLookups > 0 && <Metric name="Matching pages received / lookups" value={pair(h.literalDelivered, h.literalLookups)} />}
        {h.literalMisses + h.ambiguous + h.scanLimits > 0 && <Metric name="Misses / multiple matches / scan limits"
          value={[h.literalMisses, h.ambiguous, h.scanLimits].join(" / ")} />}
        <Metric name="Pages received / returned" value={pair(h.rawDelivered, h.rawPages)} />
        <Metric name="Completed after reading outside window" value={pair(h.completedAfterOutsideRead, h.withOutsideRead)} />
        {h.artifacts > 0 && <Metric name="Artifact reads" value={h.artifacts} />}
        {h.fallbacks + h.partial > 0 && <Metric name="Index fallback / partial" value={h.fallbacks + " / " + h.partial} />}
        {h.metadataPages > 0 && <Metric name="Metadata only" value={h.metadataPages} />}
        {h.unknownSources > 0 && <Metric name="Unknown sources" value={h.unknownSources} />}
        {h.errors + h.pending > 0 && <Metric name="Failed / pending reads" value={h.errors + " / " + h.pending} />}
        {h.clipped + h.unconfirmed > 0 && <Metric name="Clipped / unconfirmed" value={h.clipped + " / " + h.unconfirmed} />}
      </dl>
      {h.observedInputs < h.responses && <p className="mt-1 text-zinc-400">{t("Missing input records are excluded.")}</p>}
    </div>
    {recent.length > 0 && <div>
      <div className="mb-1 font-medium text-zinc-200">{t("Recent tasks")}</div>
      {recent.map((task, i) => <TaskRow key={task.taskId || i} task={task} />)}
    </div>}
  </>;
}

export function HarnessMonitor({ projectRoot }: { projectRoot: string }) {
  const [open, setOpen] = useState(false);
  const [selected, select] = useState<Engine | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    if (!open) return;
    let active = true;
    let inFlight = false;
    const load = async () => {
      if (!active || inFlight || document.hidden) return;
      inFlight = true;
      setBusy(true);
      try {
        const result = await ufooBridge.sendCommand<{ ok: boolean; report?: Snapshot }>(
          "workspace.context", { projectRoot, operation: "harness" });
        if (!result?.ok || !result.report) throw new Error();
        if (active) { setSnapshot(result.report); setFailed(false); }
      } catch {
        if (active) setFailed(true);
      } finally {
        inFlight = false;
        if (active) setBusy(false);
      }
    };
    void load();
    const timer = window.setInterval(load, 10000);
    document.addEventListener("visibilitychange", load);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", load);
    };
  }, [open, projectRoot, revision]);
  const engine = selected || (snapshot?.ucode.tasks && !snapshot.ufoo.tasks ? "ucode" : "ufoo");

  return <section className="text-[11px] leading-relaxed text-zinc-300">
    <div className="flex items-center gap-2">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md py-1 text-left font-medium hover:text-white">
        <Pulse size={14} className="text-zinc-400" />
        {t("Task monitor")}
        <CaretRight size={10} className={"text-zinc-500 " + (open ? "rotate-90" : "")} />
      </button>
      {open && <>
        {snapshot && <span className="text-[10px] tabular-nums text-zinc-500">{clockText(snapshot.generatedAt)}</span>}
        <button type="button" disabled={busy} onClick={() => refresh(v => v + 1)}
          className="cursor-pointer rounded-md p-1 text-zinc-400 hover:bg-white/[0.08] hover:text-white"
          aria-label={t("Refresh")} title={t("Refresh")}><ArrowsClockwise size={13} className={busy ? "animate-spin" : ""} /></button>
      </>}
    </div>
    {open && <div className="mt-1.5 space-y-2 border-b border-white/[0.07] pb-2">
      {failed && <p role="status" className="text-ui-amber-300">{t("Could not refresh task records.")}</p>}
      {!snapshot && !failed && <p role="status">{t("Reading local records…")}</p>}
      {snapshot && <>
        <div className="flex gap-1 rounded-lg bg-black/20 p-0.5">
          {(["ufoo", "ucode"] as const).map(id => (
            <button key={id} type="button" aria-pressed={engine === id} onClick={() => select(id)}
              className={"flex-1 cursor-pointer rounded-md py-1 font-medium " +
                (engine === id ? "bg-white/[0.1] text-zinc-100" : "text-zinc-400 hover:text-zinc-200")}>
              {id} · {snapshot[id].tasks}
            </button>
          ))}
        </div>
        {snapshot.incomplete && <p className="text-ui-amber-300">{t("Some local records are incomplete.")}</p>}
        <SummaryView key={engine} data={snapshot[engine]} recent={snapshot.recent.filter(item => item.harness === engine)} />
      </>}
    </div>}
  </section>;
}
