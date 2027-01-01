import { t } from "../appearance";
import React, { useMemo, useState } from "react";
import {
  ArrowRight,
  BellSimple,
  Check,
  CheckCircle,
  PaperPlaneRight,
  ShieldWarning,
  TerminalWindow,
  Wrench,
  X,
} from "@phosphor-icons/react";
import { useWorkspace } from "../store/workspaceStore";
import type { PendingInteraction, ProjectTreeNode } from "../types";
import { MarkdownBlock } from "./MarkdownBlock";
import { badgeClass, type BadgeTone } from "./Badge";

type RiskTier = "high" | "medium" | "standard";

function inferToolAndRisk(interaction: PendingInteraction): {
  toolLabel: string;
  risk: RiskTier;
} {
  const prompt = String(interaction.prompt || "");
  const explicitTool = String(interaction.toolName || "").trim();
  const explicitRisk = String(interaction.riskLevel || "").trim().toLowerCase();

  let toolLabel = explicitTool;
  if (!toolLabel) {
    if (/`[^`]*(?:rm |git |npm |cargo |curl |sh |bash |sudo )/.test(prompt) || /\b(?:shell|bash|command|terminal|exec)\b/i.test(prompt)) {
      toolLabel = "Shell";
    } else if (/\b(?:write|edit|patch|create|modify|delete)\b/i.test(prompt)) {
      toolLabel = "File Edit";
    } else if (interaction.kind === "mission_blocker") {
      toolLabel = "Mission Gate";
    } else if (interaction.kind === "approval") {
      toolLabel = "Tool Approval";
    } else if (interaction.kind === "choice") {
      toolLabel = "Decision";
    } else {
      toolLabel = "Input";
    }
  }

  let risk: RiskTier = "standard";
  if (explicitRisk === "high" || explicitRisk === "critical") {
    risk = "high";
  } else if (explicitRisk === "medium" || explicitRisk === "moderate") {
    risk = "medium";
  } else if (explicitRisk === "low" || explicitRisk === "standard") {
    risk = "standard";
  } else if (
    /\b(?:rm\s+-|sudo|git\s+push|force|--hard|drop\s+table|delete|shell|bash|exec)\b/i.test(
      `${explicitTool} ${prompt}`
    )
  ) {
    risk = "high";
  } else if (/\b(?:write|edit|patch|install|commit|merge|deploy)\b/i.test(`${explicitTool} ${prompt}`)) {
    risk = "medium";
  }

  return { toolLabel, risk };
}

function formatAgo(iso?: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return "just now";
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  return `${Math.floor(sec / 3600)}h ago`;
}

function ApprovalCard({
  interaction,
  projectLabel,
  onRespond,
  onOpenFile,
}: {
  interaction: PendingInteraction;
  projectLabel: string;
  onRespond: (id: string, answer: string, cancelled?: boolean, missionAction?: string) => Promise<void>;
  onOpenFile?: (path: string) => void;
}) {
  const [replyText, setReplyText] = useState("");
  const [showCustomReply, setShowCustomReply] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const { toolLabel, risk } = useMemo(() => inferToolAndRisk(interaction), [interaction]);
  const isMission = interaction.kind === "mission_blocker";
  const options = (interaction.options || []).filter(option => !isMission || option.key !== "pause");
  const [error, setError] = useState("");
  const allowFreeChat = interaction.allowFreeChat !== false;
  const kind = String(interaction.kind || "approval").toLowerCase();
  const denyLabel = kind === "approval" ? "Deny" : kind === "mission_blocker" ? t("Pause") : t("Dismiss");

  const riskBadge: { label: string; tone: BadgeTone } =
    risk === "high"
      ? { label: "High Risk", tone: "danger" }
      : risk === "medium"
      ? { label: "Medium", tone: "warning" }
      : { label: "Standard", tone: "neutral" };

  const handleAction = async (answer: string, cancelled = false, missionAction?: string) => {
    if (submitting) return;
    setSubmitting(true);
    try {
      setError("");
      await onRespond(interaction.id, answer, cancelled, missionAction);
      setReplyText("");
      setShowCustomReply(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <article className="overflow-hidden rounded-2xl border border-white/[0.1] bg-ui-panel shadow-[0_12px_32px_rgba(0,0,0,0.4)]">
      {/* Header Metadata Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.07] bg-white/[0.02] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <span className={badgeClass({ tone: riskBadge.tone, size: "md" })}>
            {risk === "high" ? (
              <ShieldWarning size={11} weight="fill" />
            ) : (
              <Wrench size={11} />
            )}
            <span>{t(riskBadge.label)}</span>
          </span>
          <span className={badgeClass({ tone: "neutral", size: "md", mono: true })}>
            <TerminalWindow size={11} className="text-zinc-400" />
            <span>{isMission ? t("Mission Gate") : toolLabel}</span>
          </span>
          {projectLabel && (
            <span className={badgeClass({ tone: "muted", size: "md", className: "max-w-[140px]" })}>
              <span className="truncate">{projectLabel}</span>
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 text-[10.5px] text-zinc-500 shrink-0">
          {interaction.agentId && (
            <span className="font-mono truncate max-w-[110px]">{interaction.agentId}</span>
          )}
          {interaction.createdAt && <span>{formatAgo(interaction.createdAt)}</span>}
        </div>
      </div>

      {/* Prompt Body */}
      <div className="px-4 py-3.5 space-y-3.5">
        {isMission && (
          <div className="break-all font-mono text-[11px] text-zinc-400 selectable-text">
            {interaction.projectRoot} · {interaction.missionId} / {interaction.stepId}
          </div>
        )}
        <div className="rounded-xl border border-white/[0.06] bg-black/30 px-3.5 py-2.5 text-[13px] leading-relaxed text-zinc-200 selectable-text">
          <MarkdownBlock text={interaction.prompt} onOpenFile={onOpenFile} />
        </div>
        {isMission && interaction.blocker?.last_note && (
          <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-zinc-300 selectable-text">
            <span className="text-zinc-400">{t("Last note")} · </span>{interaction.blocker.last_note}
          </p>
        )}

        {submitting && <div role="status" className="text-xs text-zinc-400">{t("Sending response…")}</div>}
        {error && <div role="alert" className="break-words text-xs text-ui-rose-300">{error}</div>}
        {interaction.blocker?.draining && (
          <div role="status" className="text-xs text-ui-amber-300">{t("Waiting for the current check to stop")}</div>
        )}
        {/* Thumb-Friendly Action Row */}
        <div className="space-y-2">
          {options.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {options.map((opt, idx) => (
                <button
                  key={opt.key}
                  type="button"
                  disabled={submitting || interaction.blocker?.draining}
                  onClick={() => void (isMission ? handleAction("", false, opt.key) : handleAction(opt.key))}
                  className={`flex min-h-[44px] items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-[13px] font-semibold active:scale-[0.98] disabled:opacity-45 transition-all cursor-pointer ${
                    idx === 0
                      ? "bg-emerald-500 text-zinc-950 hover:bg-emerald-400 shadow-[0_6px_20px_rgba(16,185,129,0.28)]"
                      : "border border-white/[0.12] bg-white/[0.06] text-zinc-100 hover:bg-white/[0.11]"
                  }`}
                >
                  {idx === 0 && <Check size={15} weight="bold" />}
                  <span className="truncate">{t(opt.label)}</span>
                </button>
              ))}
            </div>
          ) : kind === "approval" ? (
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleAction("yes", false)}
              className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 py-2.5 text-[13.5px] font-semibold text-zinc-950 shadow-[0_6px_20px_rgba(16,185,129,0.28)] hover:bg-emerald-400 active:scale-[0.98] disabled:opacity-45 transition-all cursor-pointer"
            >
              <Check size={16} weight="bold" />
              <span>{t("Allow")}</span>
            </button>
          ) : null}

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={() => void (isMission ? handleAction("", false, "pause") : handleAction("", true))}
              className="flex min-h-[42px] flex-1 items-center justify-center gap-1.5 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-2 text-[13px] font-medium text-ui-rose-200 hover:bg-rose-500/20 active:scale-[0.98] disabled:opacity-45 transition-all cursor-pointer"
            >
              <X size={14} weight="bold" />
              <span>{denyLabel}</span>
            </button>

            {allowFreeChat && !showCustomReply && (
              <button
                type="button"
                disabled={submitting}
                onClick={() => setShowCustomReply(true)}
                className="flex min-h-[42px] items-center justify-center rounded-xl border border-white/[0.09] bg-white/[0.04] px-3.5 py-2 text-[12.5px] font-medium text-zinc-300 hover:bg-white/[0.09] hover:text-white transition-colors cursor-pointer"
              >
                {isMission ? t("Add note") : t("Reply…")}
              </button>
            )}
          </div>

          {allowFreeChat && showCustomReply && (
            <div className="flex items-center gap-2 pt-1">
              <input
                type="text"
                autoFocus
                disabled={submitting}
                value={replyText}
                onChange={(e) => setReplyText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && replyText.trim()) {
                    e.preventDefault();
                    const text = replyText.trim();
                    void handleAction(text, false, isMission ? "note" : undefined);
                  }
                }}
                placeholder={isMission ? t("Add a note without approving") : t("Type custom instruction or reply…")}
                className="h-10 min-w-0 flex-1 rounded-xl border border-white/[0.1] bg-zinc-950 px-3 text-[13px] text-zinc-100 placeholder:text-zinc-500 focus:border-blue-500/50 focus:outline-none"
              />
              <button
                type="button"
                disabled={submitting || !replyText.trim()}
                onClick={() => {
                  if (!replyText.trim()) return;
                  const text = replyText.trim();
                  void handleAction(text, false, isMission ? "note" : undefined);
                }}
                className="flex h-10 shrink-0 items-center justify-center gap-1 rounded-xl bg-blue-600 px-3.5 text-[12.5px] font-medium text-[#fff] hover:bg-blue-500 disabled:opacity-40 cursor-pointer"
              >
                <PaperPlaneRight size={14} weight="bold" />
                <span>{isMission ? t("Save note") : t("Send")}</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </article>
  );
}

function useInboxItems() {
  const { state } = useWorkspace();
  const items: PendingInteraction[] = useMemo(() => {
    if (state.pendingInteractions.length > 0) return state.pendingInteractions;
    return state.pendingInteraction ? [state.pendingInteraction] : [];
  }, [state.pendingInteractions, state.pendingInteraction]);

  const waitingOtherProjects: ProjectTreeNode[] = useMemo(
    () =>
      state.projects.filter(
        (p) => p.waitingUser && p.root !== state.activeRoot && !items.some(item => item.projectRoot === p.root)
      ),
    [state.projects, state.activeRoot, items]
  );
  return { items, waitingOtherProjects };
}

export function ApprovalInboxButton({ mobile = false }: { mobile?: boolean }) {
  const { dispatch } = useWorkspace();
  const { items, waitingOtherProjects } = useInboxItems();
  const count = items.length + waitingOtherProjects.length;
  if (!count) return null;
  return (
    <button
      type="button"
      onClick={() => dispatch({ type: "SET_APPROVAL_INBOX_OPEN", open: true })}
      title={t("Open Approval Inbox")}
      aria-label={`${t("Open Approval Inbox")} (${count})`}
      aria-haspopup="dialog"
      className={`inline-flex items-center justify-center gap-1 rounded-full border border-amber-400/35 bg-amber-500/15 px-2 font-semibold text-ui-amber-200 hover:bg-amber-500/25 transition-colors cursor-pointer ${
        mobile ? "h-10 min-w-10 text-xs" : "py-0.5 text-[10.5px]"
      }`}
    >
      <BellSimple size={mobile ? 16 : 11} weight="fill" />
      <span className="font-mono">{count}</span>
    </button>
  );
}

export function ApprovalInbox({
  onCloseModal,
}: {
  onCloseModal?: () => void;
} = {}) {
  const {
    state,
    dispatch,
    selectProjectMain,
    respondInteraction,
    openDocInInspector,
    notifyToast,
  } = useWorkspace();

  const { items, waitingOtherProjects } = useInboxItems();

  const resolveProjectLabel = (root?: string): string => {
    const target = root || state.activeRoot;
    if (!target) return "";
    const found = state.projects.find((p) => p.root === target);
    if (found) return found.label;
    return target.split("/").filter(Boolean).pop() || target;
  };

  const handleRespond = async (id: string, answer: string, cancelled = false, missionAction?: string) => {
    await respondInteraction(id, answer, cancelled, false, missionAction);
    notifyToast(t(missionAction === "note" ? "Note saved. Decision still pending." :
      missionAction === "pause" ? "Mission paused" : cancelled ? "Request declined" : "Response sent"));
  };

  const handleDismissAll = async () => {
    try {
      await respondInteraction(items[0]?.id || "", "", true, true);
      notifyToast("Dismissed all pending requests");
    } catch (err) {
      notifyToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSwitchProject = async (project: ProjectTreeNode) => {
    await selectProjectMain(project.root);
    notifyToast(`Switched to ${project.label}`);
  };

  const totalAttention = items.length + waitingOtherProjects.length;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-ui-canvas">
      {/* Inbox Header */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-white/[0.06] px-4 py-3">
        <div className="flex items-center gap-2 min-w-0">
          <BellSimple size={16} className="text-zinc-300 shrink-0" />
          <h2 className="text-[14px] font-semibold text-zinc-100 truncate">
            {t("Approval Inbox")}
          </h2>
          {totalAttention > 0 && (
            <span className={badgeClass({ tone: "warning", size: "md", shape: "pill", mono: true })}>
              {totalAttention}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {items.length > 1 && !items.some(item => item.kind === "mission_blocker") && (
            <button
              type="button"
              onClick={() => void handleDismissAll()}
              className="rounded-lg border border-white/[0.08] bg-white/[0.03] px-2.5 py-1 text-[11.5px] text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-200 transition-colors cursor-pointer"
            >
              {t("Dismiss all")}
            </button>
          )}
          {onCloseModal && (
            <button
              type="button"
              onClick={onCloseModal}
              aria-label={t("Close approval inbox")}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 hover:bg-white/[0.08] hover:text-white transition-colors cursor-pointer"
            >
              <X size={15} />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Approval Queue */}
      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4">
        {totalAttention === 0 ? (
          <div className="flex h-full min-h-[260px] flex-col items-center justify-center text-center px-6 space-y-3">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-emerald-500/20 bg-emerald-500/10 text-ui-emerald-400">
              <CheckCircle size={26} weight="duotone" />
            </div>
            <div className="space-y-1">
              <div className="text-[14.5px] font-semibold text-zinc-100">
                {t("All caught up")}
              </div>
              <p className="max-w-xs text-[12.5px] leading-relaxed text-zinc-500">
                {t("No tool approvals or agent confirmation prompts are waiting for you right now.")}
              </p>
            </div>
            {!onCloseModal && (
              <button
                type="button"
                onClick={() => dispatch({ type: "SET_MOBILE_TAB", tab: "chat" })}
                className="mt-1 rounded-xl border border-white/[0.1] bg-white/[0.05] px-4 py-2 text-[12.5px] font-medium text-zinc-200 hover:bg-white/[0.1] transition-colors cursor-pointer"
              >
                {t("Return to Chat")}
              </button>
            )}
          </div>
        ) : (
          <>
            {items.length > 0 && (
              <div className="space-y-3">
                {items.map((interaction) => (
                  <ApprovalCard
                    key={interaction.id}
                    interaction={interaction}
                    projectLabel={resolveProjectLabel(interaction.projectRoot)}
                    onRespond={handleRespond}
                    onOpenFile={interaction.projectRoot && interaction.projectRoot !== state.activeRoot ? undefined : (filePath) => {
                      void openDocInInspector(filePath);
                      dispatch({ type: "SET_MOBILE_TAB", tab: "changes" });
                      onCloseModal?.();
                    }}
                  />
                ))}
              </div>
            )}

            {waitingOtherProjects.length > 0 && (
              <div className="space-y-2.5 pt-1">
                <div className="text-[11px] font-medium uppercase tracking-wider text-zinc-500 px-1">
                  {t("Other Projects Waiting for You")}
                </div>
                {waitingOtherProjects.map((proj) => (
                  <div
                    key={proj.root}
                    className="flex items-center justify-between gap-3 rounded-2xl border border-amber-500/25 bg-amber-500/[0.06] px-4 py-3"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="h-2 w-2 shrink-0 rounded-full bg-amber-400 animate-pulse" />
                        <span className="truncate text-[13px] font-semibold text-zinc-100">
                          {proj.label}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-zinc-400">
                        {proj.branch || proj.root}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleSwitchProject(proj)}
                      className="inline-flex min-h-[38px] shrink-0 items-center gap-1.5 rounded-xl bg-amber-400 px-3.5 py-2 text-[12px] font-semibold text-zinc-950 hover:bg-amber-300 active:scale-[0.98] transition-all cursor-pointer"
                    >
                      <span>{t("Switch & Review")}</span>
                      <ArrowRight size={13} weight="bold" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
