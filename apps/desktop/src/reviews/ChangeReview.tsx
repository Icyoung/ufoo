import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, CaretLeft, CaretRight, ClockCounterClockwise, FileMagnifyingGlass, X } from "@phosphor-icons/react";
import { t, useAppearance } from "../appearance";
import { ufooBridge } from "../bridge/ufooClient";
import { DotGridLoader } from "../components/DotGridLoader";
import { useWorkspace } from "../store/workspaceStore";
import { ReviewResult } from "./ReviewResult";
import { CommitProgress } from "./ReviewCommitView";
import { request, decisionLabel, type HistoryResponse, type ReviewResponse } from "./client";
import { canPlan, canRetry, commitRequest, failureText, inProgress, planFailed, planning, type CommitRun, type RunStatus } from "./commit";
import { submitReviewAction, type ReviewAction } from "./reviewAction";

const secondary = "inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-white/[0.11] px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-white/[0.07] disabled:cursor-default disabled:opacity-45";
const primary = "inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-medium text-[#fff] hover:bg-blue-500 disabled:cursor-default disabled:opacity-45";
const icon = "inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-zinc-400 hover:bg-white/[0.07] hover:text-zinc-200 disabled:opacity-45";
type Target = { worktreeRoot?: string; message: string; disabled: boolean; onCommitted?: (subject: string) => void };
type Context = RunStatus & { busy: boolean; starting: boolean; start: (target: Target) => void; open: (target: Target) => void };
const ReviewContext = createContext<Context | null>(null);

export function ChangeReviewProvider({ children }: { children: React.ReactNode }) {
  const { state, notifyToast, selectProjectMain } = useWorkspace();
  const { language } = useAppearance();
  const root = state.scope === "project" && ["tauri", "preview"].includes(state.transportMode) ? state.activeRoot : "";
  const [dialog, setDialog] = useState("");
  const [target, setTarget] = useState<Target>();
  const [status, setStatus] = useState<RunStatus & { root: string }>();
  const [problem, setProblem] = useState("");
  const [actionError, setActionError] = useState("");
  const [pending, setPending] = useState<ReviewAction | null>(null);
  const [checkingReceipt, setCheckingReceipt] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const actionRef = useRef<AbortController | null>(null);
  const busy = pending !== null;
  const starting = pending === "start";
  const seen = useRef<CommitRun | null>(null);
  const current = useRef(root);
  current.current = root;
  const worktree = useRef(state.changesSnapshot?.worktreeRoot);
  worktree.current = state.changesSnapshot?.worktreeRoot;
  const run = status?.root === root && !starting ? status.run : null;
  const hasHistory = status?.root === root && Boolean(status.hasHistory);
  useEffect(() => {
    setDialog("");
    setTarget(undefined);
    setProblem("");
    setActionError("");
    setPending(null);
    setCheckingReceipt(false);
    seen.current = null;
    return () => {
      actionRef.current?.abort();
      actionRef.current = null;
    };
  }, [root]);

  const observe = useCallback(({ run: next, hasHistory }: RunStatus, started = false) => {
    if (current.current !== root) return;
    const previous = seen.current;
    if (previous && previous.id === next?.id && previous.revision > next.revision) return;
    seen.current = next;
    setStatus({ run: next, root, hasHistory });
    setProblem("");
    if (next?.gate && previous?.gate?.token !== next.gate.token) setDialog(root);
    if (next && !inProgress(next) && (started || (previous?.id === next.id && inProgress(previous)))) {
      notifyToast(next.sha ? t("Committed locally") + " · " + next.sha.slice(0, 8)
        : planning(next) ? t("Review blocked. ufoo is preparing a repair plan.")
        : canPlan(next) && !next.plan ? t("Open the latest review to ask ufoo for a repair plan.")
        : failureText(next.status === "cancelled" ? "cancelled" : next.failure));
      if (next.sha && next.worktreeRoot === worktree.current) {
        void ufooBridge.sendCommand("workspace.changes", { projectRoot: root, worktreeRoot: next.worktreeRoot }).catch(() => {});
      }
    }
  }, [root, notifyToast]);

  useEffect(() => {
    if (!root || !state.connected || busy) return;
    let ignore = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let checking = false;
    let missed = 0;
    const poll = async () => {
      if (checking || ignore) return;
      checking = true;
      clearTimeout(timer);
      try {
        const next = await commitRequest<RunStatus>(root, "status");
        missed = 0;
        if (!ignore) observe(next);
      } catch (error) {
        if (ignore) return;
        const lost = (error as { code?: string })?.code === "missing_receipt";
        missed = lost ? missed + 1 : 0;
        if (inProgress(seen.current) && (!lost || missed >= 2)) {
          setProblem(lost ? t("Checking review status…") : error instanceof Error ? error.message : failureText());
        }
      } finally {
        checking = false;
        // On launch the first receipt may be lost before we even know a run exists.
        if (!ignore && (inProgress(seen.current) || planning(seen.current) || (missed > 0 && missed <= 4))) {
          const interval = seen.current?.gate || planning(seen.current) ? 5000 : 1500;
          timer = setTimeout(poll, Math.max(interval, Math.min(12000, 750 * 2 ** missed)));
        }
      }
    };
    void poll();
    window.addEventListener("focus", poll);
    return () => { ignore = true; clearTimeout(timer); window.removeEventListener("focus", poll); };
  }, [root, state.connected, observe, busy, refresh]);

  const locale = language === "zh-Hans" ? "zh-CN" : language === "zh-Hant" ? "zh-TW" : "en";
  async function act(action: ReviewAction, args: Record<string, unknown>) {
    if (actionRef.current) return;
    const controller = new AbortController();
    actionRef.current = controller;
    const isCurrent = () => actionRef.current === controller && current.current === root;
    setPending(action);
    setProblem("");
    setActionError("");
    try {
      const result = await submitReviewAction(action, seen.current,
        operation => commitRequest<RunStatus>(root, operation, operation === "status" ? {} : { ...args, language: locale }),
        controller.signal, () => { if (isCurrent()) setCheckingReceipt(true); });
      if (!isCurrent()) return;
      observe(result, action === "start");
      if (action === "plan") {
        const next = result.run;
        if (controller.signal.aborted) return;
        if (!next?.plan?.taskRunId || next.id !== args.id) throw new Error(failureText("plan_unavailable"));
        if (planFailed(next)) throw new Error(t("ufoo could not finish the repair plan."));
        await selectProjectMain(root);
        if (isCurrent()) setDialog("");
      }
      if (action === "decide" && (!result.run?.gate || result.run.gate.token === args.token)) setDialog("");
    } catch (error) {
      if (isCurrent() && !controller.signal.aborted) {
        const message = error instanceof Error ? error.message : failureText("missing_receipt");
        if (action === "start" && !args.retryOf) setDialog("");
        setActionError(message);
        notifyToast(message);
      }
    } finally {
      if (isCurrent()) {
        actionRef.current = null;
        setPending(null);
        setCheckingReceipt(false);
        setRefresh(n => n + 1);
      }
    }
  }
  const start = ({ worktreeRoot, message }: Target) => void act("start", { worktreeRoot, message });
  const retry = run && canRetry(run) && target && !target.disabled && (target.worktreeRoot || root) === run.worktreeRoot
    && (!worktree.current || worktree.current === run.worktreeRoot)
    ? () => void act("start", { retryOf: run.id, worktreeRoot: run.worktreeRoot, message: target.message }) : undefined;
  function open(next: Target) {
    setTarget(next);
    setDialog(root);
  }
  function close() {
    // Dismissing the dialog leaves an accepted plan running, but a late
    // receipt must not switch the user's view after dismissal.
    if (pending === "plan") actionRef.current?.abort();
    setActionError("");
    setDialog("");
  }
  return (
    <ReviewContext.Provider value={root ? { run, hasHistory, busy, starting, start, open } : null}>
      {children}
      {root && dialog === root && (
        <ReviewDialog key={run?.gate?.token || root} root={root} run={run} hasHistory={hasHistory} problem={actionError || problem} busy={busy}
          starting={starting} checkingReceipt={checkingReceipt} act={act} retry={retry} close={close} />
      )}
    </ReviewContext.Provider>
  );
}

export function ReviewEntry(props: Target) {
  const ctx = useContext(ReviewContext);
  const runId = useRef<string | undefined>(undefined);
  const result = ctx?.run;
  useEffect(() => {
    if (inProgress(result)) runId.current = result?.id;
    if (result?.sha && runId.current === result.id && result.worktreeRoot === props.worktreeRoot) {
      runId.current = undefined;
      if (result.subject) props.onCommitted?.(result.subject);
    }
  }, [result, props.worktreeRoot, props.onCommitted]);
  if (!ctx) return null;
  const { run, busy, starting, open, start } = ctx;
  const active = starting || inProgress(run);
  const waiting = run?.status === "needs_you";
  const label = waiting ? "Decision required" : active || busy ? "Review in progress" : "Auto review & commit";
  return (
    <div className="ml-auto flex items-center gap-1 @max-[292px]:gap-0.5">
      {!active && (run || ctx.hasHistory) && <button type="button" onClick={() => open(props)} className="cursor-pointer p-1 text-zinc-400 hover:text-zinc-200"
        aria-label={t("Latest review")} title={t("Latest review")}><ClockCounterClockwise size={14} /></button>}
      <button type="button" aria-label={t(label)} onClick={() => active ? open(props) : start(props)} disabled={!active && (busy || props.disabled)}
        title={t("Review, fix and commit relevant changes locally")}
        className={"inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-md px-1.5 py-1 text-[11.5px] font-medium transition-colors hover:bg-white/[0.07] disabled:cursor-default disabled:opacity-40 @max-[292px]:gap-1 @max-[292px]:px-0.5 @max-[292px]:text-[11px] "
          + (waiting ? "text-ui-amber-300" : "text-zinc-200 hover:text-zinc-100")}>
        <FileMagnifyingGlass size={16} aria-hidden="true" className={active && !waiting ? "animate-pulse" : ""} />
        <span className="@max-[292px]:hidden">{t(label)}</span>
        <span className="hidden @max-[292px]:inline">{t(active || busy ? label : "Review & commit")}</span>
      </button>
    </div>
  );
}

function ReviewedDiff({ root, run, onReady }: { root: string; run: CommitRun; onReady: (ready: boolean) => void }) {
  const [page, setPage] = useState(0);
  const [content, setContent] = useState("");
  const pages = run.gate!.pages;
  useEffect(() => {
    let ignore = false;
    onReady(false);
    setContent("");
    void commitRequest<{ content: string }>(root, "diff", { id: run.id, token: run.gate!.token, page })
      .then(data => {
        if (ignore) return;
        setContent(data.content);
        onReady(Boolean(data.content));
      })
      .catch(() => { if (!ignore) setContent(t("Review unavailable")); });
    return () => { ignore = true; };
  }, [root, run.id, run.gate?.token, page, onReady]);
  return (
    <div className="mt-3 space-y-1">
      <div className="flex items-center gap-1 text-zinc-400">
        <span className="mr-auto">{t("Final changes")}</span>
        {pages > 1 && <>
          <button type="button" className={icon} aria-label={t("Previous")} disabled={page === 0} onClick={() => setPage(page - 1)}><CaretLeft /></button>
          <span>{page + 1} / {pages}</span>
          <button type="button" className={icon} aria-label={t("Next")} disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}><CaretRight /></button>
        </>}
      </div>
      {!content ? <ReviewLoading label={t("Loading…")} /> : <pre className="selectable-text max-h-52 overflow-auto rounded-lg bg-ui-canvas p-3 font-mono text-[11px] leading-4">
        {content.split("\n").map((text, i) => (
          <span key={i} className={"block " + (text.startsWith("+") ? "text-ui-emerald-300" : text.startsWith("-") ? "text-ui-rose-300" : "text-zinc-300")}>{text || " "}</span>
        ))}
      </pre>}
    </div>
  );
}

function ReviewLoading({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 text-sm font-medium">
      <DotGridLoader size="md" colorClass="bg-zinc-300" label={t("In progress")} />
      <span>{label}</span>
    </div>
  );
}

function ReviewDialog({ root, run, hasHistory, problem, busy, starting, checkingReceipt, act, retry, close }: {
  root: string; run: CommitRun | null; hasHistory: boolean; problem: string; busy: boolean;
  starting: boolean; checkingReceipt: boolean; retry?: () => void;
  act: (action: ReviewAction, args: Record<string, unknown>) => void; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const [history, setHistory] = useState<HistoryResponse>();
  const [report, setReport] = useState<ReviewResponse>();
  const [approved, setApproved] = useState<string[]>(() => run?.gate?.changes.filter(row => row.suggested).map(row => row.id) || []);
  const [diffReady, setDiffReady] = useState(false);
  const [error, setError] = useState("");
  useLayoutEffect(() => {
    const node = dialog.current;
    const heading = title.current;
    if (!node || !heading) return;
    // Pick a non-action target before showModal applies its default focus.
    // Enter must never activate Close when a question appears mid-typing.
    heading.autofocus = true;
    node.showModal();
    if (document.activeElement !== heading) heading.focus({ preventScroll: true });
    return () => node.close();
  }, []);
  async function showHistory(id?: string) {
    try {
      if (id) setReport(await request<ReviewResponse>(root, "get", { id }));
      else setHistory(await request<HistoryResponse>(root, "history"));
    } catch { setError(t("Review unavailable")); }
  }
  useEffect(() => {
    if (hasHistory && !run && !starting) void showHistory();
  }, [root, hasHistory, run?.id, starting]);
  const confirming = Boolean(run?.gate?.pages);
  const pending = new Set(run?.gate?.changes.map(row => row.id));
  const canDecide = confirming || approved.length > 0 || run?.choices.some(item => item.action === "include" && !pending.has(item.id));
  const canSelect = run?.gate?.changes.some(row => row.action === "clarify");
  return (
    <dialog ref={dialog} aria-labelledby="review-title" onCancel={event => { event.preventDefault(); close(); }}
      className="m-auto w-[min(560px,94vw)] max-w-none rounded-2xl border border-white/[0.12] bg-ui-panel text-zinc-100 shadow-2xl backdrop:bg-black/55 backdrop:backdrop-blur-sm">
      <div className="flex max-h-[88vh] flex-col">
        <header className="flex shrink-0 items-center gap-1.5 border-b border-white/[0.08] px-4 py-3">
          {history && (report || run) && <button type="button" onClick={() => report ? setReport(undefined) : setHistory(undefined)}
            className={icon} aria-label={t("Back")}><ArrowLeft size={16} /></button>}
          <FileMagnifyingGlass size={18} aria-hidden="true" className="shrink-0 text-zinc-400" />
          <h1 ref={title} id="review-title" tabIndex={-1} className="ml-1 flex-1 truncate text-sm font-medium outline-none">
            {t(history ? "Recent reviews" : "Auto review & commit")}
          </h1>
          {hasHistory && !history && !starting && !inProgress(run) && (
            <button type="button" onClick={() => void showHistory()} className={icon} aria-label={t("Recent reviews")} title={t("Recent reviews")}><ClockCounterClockwise size={17} /></button>
          )}
          <button type="button" onClick={close} className={icon} aria-label={t("Close")}><X size={17} /></button>
        </header>
        <div aria-busy={busy} className="min-h-0 overflow-y-auto px-5 py-5 text-xs leading-5">
          {(error || problem) && <p role="alert" className="mb-3 text-ui-amber-300">{error || problem}</p>}
          {(starting || checkingReceipt) && <ReviewLoading label={t(checkingReceipt ? "Checking review status…" : "Starting review…")} />}
          {!checkingReceipt && !history && run && <>
            <CommitProgress run={run} approved={approved} onApproved={setApproved} />
            {confirming && <ReviewedDiff root={root} run={run} onReady={setDiffReady} />}
          </>}
          {report?.review && <ReviewResult review={report.review} freshness={report.freshness} earlier={true} onEvidence={() => {}} />}
          {history && !report && (
            <div className="divide-y divide-white/[0.08]">
              {run && <button type="button" className="flex w-full cursor-pointer justify-between gap-2 py-3 text-left hover:text-ui-blue-300"
                onClick={() => setHistory(undefined)}><span>{t("Latest group review")}</span><span className="truncate font-mono">{run.branch} {run.sha?.slice(0, 8)}</span></button>}
              {history.history.map(row => (
                <button key={row.id} type="button" className="flex w-full cursor-pointer flex-wrap items-center justify-between gap-2 py-3 text-left hover:text-ui-blue-300"
                  onClick={() => void showHistory(row.id)}>
                  <span>{row.branch} · {new Date(row.createdAt).toLocaleString()}</span><span>{decisionLabel(row.status, row.decision)}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-white/[0.08] px-5 py-3">
          {starting || checkingReceipt ? <button type="button" className={secondary} onClick={close}>{t("Run in background")}</button>
          : run && inProgress(run) ? (
            <>
              {run.phase !== "committing" && <button type="button" className={secondary + " mr-auto"} disabled={busy}
                onClick={() => act("cancel", { id: run.id })}>{t("Stop review")}</button>}
              {run.gate ? (canSelect || canDecide) && (
                <button type="button" className={primary} disabled={busy || !canDecide || (confirming && !diffReady)}
                  onClick={() => act("decide", { id: run.id, token: run.gate?.token, approved, confirm: confirming })}>
                  {t(confirming ? "Confirm local commit" : approved.length || !canDecide ? "Confirm scope and continue" : "Continue with matched changes")}
                </button>
              ) : <button type="button" className={secondary} onClick={close}>{t("Run in background")}</button>}
            </>
          ) : <>
            <button type="button" className={secondary} onClick={close}>{t("Close")}</button>
            {!history && retry && <button type="button" className={primary} disabled={busy} onClick={retry}>
              {t("Review and commit again")}
            </button>}
            {!history && run && canPlan(run) && (
              <button type="button" className={primary} disabled={busy} onClick={() => act("plan", {
                id: run.id, ...(planFailed(run) ? { retryTaskRunId: run.plan?.taskRunId } : {}),
              })}>
                {busy && <DotGridLoader size="sm" colorClass="bg-white" label={t("In progress")} />}
                {t(!run.plan ? "Ask ufoo for a repair plan" : planFailed(run) ? "Retry repair plan"
                  : planning(run) ? "Open ufoo chat" : "View repair plan")}
              </button>
            )}
          </>}
        </footer>
      </div>
    </dialog>
  );
}
