import { t } from "../appearance";
import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Archive,
  ArrowCounterClockwise,
  CaretDown,
  CaretRight,
  DeviceMobile,
  DotsThree,
  Folder,
  FolderOpen,
  FolderPlus,
  GearSix,
  MagnifyingGlass,
  PencilSimple,
  PushPin,
  PushPinSlash,
  Trash,
  X,
} from "@phosphor-icons/react";
import { useWorkspace } from "../store/workspaceStore";
import { isTauriEnvironment, ufooBridge } from "../bridge/ufooClient";
import type { ArchivedSessionItem, ProjectTreeNode } from "../types";
import { WorkerLaunchMenu } from "./WorkerLaunchMenu";
import { computeMenuPosition, type MenuAnchor } from "./menuPosition";
import { BrandIcon, buildProjectUcodeColorMap } from "./BrandIcon";
import { badgeClass } from "./Badge";
import { DotGridLoader } from "./DotGridLoader";
import { LeftSidebarIcon, NavBackIcon, NavForwardIcon } from "./WindowChromeIcons";

const menuItemClassName =
  "flex h-7 w-full items-center gap-2 rounded-lg px-2.5 text-left text-[12px] text-zinc-200 hover:bg-white/[0.09] hover:text-white focus-visible:bg-white/[0.09] focus-visible:outline-none transition-colors cursor-pointer";

const dangerMenuItemClassName =
  "flex h-7 w-full items-center gap-2 rounded-lg px-2.5 text-left text-[12px] text-ui-rose-400 hover:bg-rose-500/15 hover:text-ui-rose-300 focus-visible:bg-rose-500/15 focus-visible:outline-none transition-colors cursor-pointer";

/**
 * Formats an ISO timestamp into compact Antigravity-style relative time:
 * `<1m`, `10m`, `3h`, `2d`, `2M`, `1y`.
 */
function formatCompactRelativeTime(iso?: string, nowMs: number = Date.now()): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return "<1m";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d`;
  if (diffDay < 365) return `${Math.min(11, Math.floor(diffDay / 30))}M`;
  return `${Math.floor(diffDay / 365)}y`;
}

interface SessionMenuState {
  sessionId: string;
  label: string;
  section: "active" | "archived";
  archiveSource?: "archived" | "recoverable";
  pinned: boolean;
  recoverable: boolean;
  worktreeBranch: string;
  anchor: MenuAnchor;
}

interface DeleteConfirmState {
  project?: boolean;
  sessionId: string;
  label: string;
  worktreeBranch: string;
}

function ProjectGroup({ project, nowMs }: { project: ProjectTreeNode; nowMs: number }) {
  const { state, selectProjectMain, selectWorkerView, notifyToast } = useWorkspace();
  const [expanded, setExpanded] = useState(true);
  const [showArchived, setShowArchived] = useState(false);

  // Project actions
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [launchMenuOpen, setLaunchMenuOpen] = useState(false);
  const [projectMenuAnchor, setProjectMenuAnchor] = useState<MenuAnchor | null>(null);
  const [projectMenuStyle, setProjectMenuStyle] = useState<React.CSSProperties>({ visibility: "hidden" });
  const menuId = useId();
  const menu = useRef<HTMLDivElement>(null);
  const menuTrigger = useRef<HTMLButtonElement>(null);

  // Session menu + inline rename + delete confirmation
  const [sessionMenu, setSessionMenu] = useState<SessionMenuState | null>(null);
  const [sessionMenuStyle, setSessionMenuStyle] = useState<React.CSSProperties>({ visibility: "hidden" });
  const sessionMenuRef = useRef<HTMLDivElement>(null);

  const [renamingId, setRenamingId] = useState<string>("");
  const [renameDraft, setRenameDraft] = useState<string>("");
  const renameInputRef = useRef<HTMLInputElement>(null);

  const [deleteTarget, setDeleteTarget] = useState<DeleteConfirmState | null>(null);
  const [deleting, setDeleting] = useState(false);

  useLayoutEffect(() => {
    if (!projectMenuOpen) return;
    const anchor: MenuAnchor = projectMenuAnchor || { kind: "element", el: menuTrigger.current };
    setProjectMenuStyle(
      computeMenuPosition(anchor, menu.current, 220)
    );
  }, [projectMenuOpen, projectMenuAnchor]);

  useLayoutEffect(() => {
    if (!sessionMenu) return;
    setSessionMenuStyle(computeMenuPosition(sessionMenu.anchor, sessionMenuRef.current, 148));
  }, [sessionMenu]);

  useEffect(() => {
    if (!renamingId) return;
    renameInputRef.current?.focus();
    renameInputRef.current?.select();
  }, [renamingId]);

  useEffect(() => {
    if (!projectMenuOpen) return;
    menu.current?.querySelector("button")?.focus();
    const dismiss = () => setProjectMenuOpen(false);
    const dismissOnScroll = (event: Event) => {
      if (menu.current?.contains(event.target as Node)) return;
      dismiss();
    };
    const dismissOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !menuTrigger.current?.contains(target)) dismiss();
    };
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      dismiss();
      menuTrigger.current?.focus();
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("keydown", dismissOnEscape);
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", dismissOnScroll, true);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("keydown", dismissOnEscape);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", dismissOnScroll, true);
    };
  }, [projectMenuOpen]);

  useEffect(() => {
    if (!sessionMenu) return;
    sessionMenuRef.current?.querySelector("button")?.focus();
    const dismiss = () => setSessionMenu(null);
    const dismissOnScroll = (event: Event) => {
      if (sessionMenuRef.current?.contains(event.target as Node)) return;
      dismiss();
    };
    const dismissOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (sessionMenuRef.current?.contains(target)) return;
      if (sessionMenu.anchor.kind === "element" && sessionMenu.anchor.el?.contains(target)) return;
      dismiss();
    };
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      dismiss();
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("keydown", dismissOnEscape);
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", dismissOnScroll, true);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("keydown", dismissOnEscape);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", dismissOnScroll, true);
    };
  }, [sessionMenu]);

  useEffect(() => {
    if (!deleteTarget) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !deleting) {
        event.preventDefault();
        setDeleteTarget(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [deleteTarget, deleting]);

  const isCurrentProject = state.activeRoot === project.root && state.scope === "project";
  const isMainSelected = isCurrentProject && state.stageTarget.kind === "project_main";
  const selectedWorkerId =
    isCurrentProject && state.stageTarget.kind === "worker_single"
      ? state.stageTarget.agentId
      : "";

  const archivedList: ArchivedSessionItem[] = Array.isArray(project.archived) ? project.archived : [];
  const resumableArchived = useMemo(() => {
    const merged: Array<{
      id: string;
      label: string;
      type: string;
      worktree_branch: string;
      last_active_at: string;
      source: "archived" | "recoverable";
    }> = [];
    const seen = new Set<string>();
    for (const item of archivedList) {
      if (item.recoverable === false) continue;
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push({
        id: item.id,
        label: item.label || item.id,
        type: item.type || item.id,
        worktree_branch: item.worktree_branch || "",
        last_active_at: item.last_active_at || item.archived_at || item.created_at || "",
        source: "archived",
      });
    }
    for (const rec of project.recoverable || []) {
      if (seen.has(rec.id)) continue;
      seen.add(rec.id);
      merged.push({
        id: rec.id,
        label: rec.label || rec.id,
        type: rec.type || rec.id,
        worktree_branch: "",
        last_active_at: "",
        source: "recoverable",
      });
    }
    return merged;
  }, [archivedList, project.recoverable]);

  const ucodeColorMap = useMemo(
    () => buildProjectUcodeColorMap(project.root, project.workers, archivedList),
    [project.root, project.workers, archivedList]
  );

  const toggleProjectMenu = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    setSessionMenu(null);
    if (projectMenuOpen) {
      setProjectMenuOpen(false);
      return;
    }
    const anchor: MenuAnchor = { kind: "element", el: event.currentTarget };
    setProjectMenuAnchor(anchor);
    setProjectMenuStyle(computeMenuPosition(anchor, null, 220));
    setProjectMenuOpen(true);
  };

  const openProjectContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setSessionMenu(null);
    const anchor: MenuAnchor = { kind: "point", x: event.clientX, y: event.clientY };
    setProjectMenuAnchor(anchor);
    setProjectMenuStyle(computeMenuPosition(anchor, null, 220));
    setProjectMenuOpen(true);
  };

  const openSessionMenu = (
    event: React.MouseEvent,
    info: Omit<SessionMenuState, "anchor">,
    fromContextMenu = false
  ) => {
    event.preventDefault();
    event.stopPropagation();
    setProjectMenuOpen(false);
    if (!fromContextMenu && sessionMenu?.sessionId === info.sessionId) {
      setSessionMenu(null);
      return;
    }
    const anchor: MenuAnchor = fromContextMenu
      ? { kind: "point", x: event.clientX, y: event.clientY }
      : { kind: "element", el: event.currentTarget as HTMLElement };
    setSessionMenuStyle(computeMenuPosition(anchor, null, 148));
    setSessionMenu({ ...info, anchor });
  };

  const handleResume = async (targetId: string) => {
    if (!isCurrentProject) {
      await selectProjectMain(project.root);
    }
    await ufooBridge.sendCommand("worker.resume", { id: targetId });
    notifyToast(`Resuming ${targetId}…`);
  };

  const handleOpenInFinder = async () => {
    setProjectMenuOpen(false);
    try {
      await ufooBridge.openProjectInFinder(project.root);
    } catch (error) {
      notifyToast(error instanceof Error ? error.message : String(error));
    }
  };

  const handleProjectAction = async (action: "pin" | "archive") => {
    setProjectMenuOpen(false);
    try {
      const res = await ufooBridge.sendCommand<{ ok: boolean; error?: string }>(
        `project.${action}`, { root: project.root, ...(action === "pin" && { pinned: !project.pinned }) }
      );
      if (!res.ok) throw new Error(res.error || "Project update failed");
      notifyToast(action === "archive" ? t("Project archived") : project.pinned ? t("Project unpinned") : t("Project pinned"));
    } catch (error) {
      notifyToast(error instanceof Error ? error.message : String(error));
    }
  };

  const handleSessionArchive = async (sessionId: string) => {
    setSessionMenu(null);
    try {
      const res = await ufooBridge.sendCommand<{
        ok: boolean;
        stopped?: boolean;
        recoverable?: boolean;
        error?: string;
      }>("session.archive", { root: project.root, session_id: sessionId });
      if (!res?.ok) throw new Error(res?.error || "Archive failed");
      notifyToast(res.recoverable === false ? "Session closed" : t("Session archived"));
    } catch (error) {
      notifyToast(error instanceof Error ? error.message : String(error));
    }
  };

  const handleSessionUnarchive = async (sessionId: string) => {
    setSessionMenu(null);
    try {
      const res = await ufooBridge.sendCommand<{
        ok: boolean;
        resumed?: boolean;
        active?: boolean;
        error?: string;
      }>("session.unarchive", { root: project.root, session_id: sessionId, resume: true });
      if (!res?.ok) throw new Error(res?.error || "Restore failed");
      notifyToast(res.resumed ? "Session restored & resuming…" : "Session restored");
    } catch (error) {
      notifyToast(error instanceof Error ? error.message : String(error));
    }
  };

  const handleSessionPin = async (sessionId: string, nextPinned: boolean) => {
    setSessionMenu(null);
    try {
      const res = await ufooBridge.sendCommand<{ ok: boolean; pinned?: boolean; error?: string }>(
        "session.pin",
        { root: project.root, session_id: sessionId, pinned: nextPinned }
      );
      if (!res?.ok) throw new Error(res?.error || "Pin update failed");
      notifyToast(res.pinned ? t("Session pinned") : t("Session unpinned"));
    } catch (error) {
      notifyToast(error instanceof Error ? error.message : String(error));
    }
  };

  const startInlineRename = (sessionId: string, currentLabel: string) => {
    setSessionMenu(null);
    setRenamingId(sessionId);
    setRenameDraft(currentLabel);
  };

  const commitInlineRename = async (sessionId: string, originalLabel: string) => {
    const next = renameDraft.trim();
    setRenamingId("");
    if (!next || next === originalLabel) return;
    try {
      const res = await ufooBridge.sendCommand<{ ok: boolean; label?: string; error?: string }>(
        "session.rename",
        { root: project.root, session_id: sessionId, label: next }
      );
      if (!res?.ok) throw new Error(res?.error || "Rename failed");
      notifyToast(`Renamed to ${res.label || next}`);
    } catch (error) {
      notifyToast(error instanceof Error ? error.message : String(error));
    }
  };

  const confirmDeleteSession = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const res = await ufooBridge.sendCommand<{
        ok: boolean;
        worktree_removed?: boolean;
        worktree_kept?: string;
        error?: string;
      }>(deleteTarget.project ? "project.delete" : "session.delete", {
        root: project.root,
        ...(!deleteTarget.project && { session_id: deleteTarget.sessionId }),
      });
      if (!res?.ok) throw new Error(res?.error || "Delete failed");
      setDeleteTarget(null);
      if (res.worktree_kept) {
        notifyToast("Session deleted (kept worktree with uncommitted changes)");
      } else {
        notifyToast(deleteTarget.project ? t("Project removed") : t("Session deleted"));
      }
    } catch (error) {
      notifyToast(error instanceof Error ? error.message : String(error));
    } finally {
      setDeleting(false);
    }
  };

  const hasSubItems = project.workers.length > 0 || resumableArchived.length > 0;
  const isProjectWaiting = Boolean(project.waitingUser);
  const isProjectBusy = !isProjectWaiting && Boolean(
    project.mainBusy || (isCurrentProject && state.busy)
  );
  const isProjectActionOpen = projectMenuOpen || launchMenuOpen;

  return (
    <div className="mb-1.5">
      {/* Level 1: Project Root Node === ufoo agent */}
      <div
        onClick={() => void selectProjectMain(project.root)}
        onContextMenu={openProjectContextMenu}
        className={`group relative grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-1.5 rounded-xl px-2 py-1.5 text-[13px] transition-colors cursor-pointer ${
          isMainSelected
            ? "bg-[color-mix(in_srgb,var(--color-white)_11%,var(--color-zinc-950))] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]"
            : "bg-zinc-950 text-zinc-300 hover:bg-[color-mix(in_srgb,var(--color-white)_5%,var(--color-zinc-950))] hover:text-zinc-100"
        }`}
      >
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setExpanded(!expanded);
          }}
          title={expanded ? t("Collapse project") : t("Expand project")}
          aria-label={expanded ? `Collapse ${project.label}` : `Expand ${project.label}`}
          aria-expanded={expanded}
          className={`flex h-5 w-5 items-center justify-center rounded transition-colors cursor-pointer ${
            isMainSelected
              ? "text-zinc-200 hover:bg-white/[0.08] hover:text-white"
              : "text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-200"
          }`}
        >
          {expanded ? <FolderOpen size={15} /> : <Folder size={15} />}
        </button>

        <div className="flex min-w-0 items-center gap-1.5 leading-5">
          <span
            title={
              project.available === false
                ? `${project.root} (${t("Folder unavailable")})`
                : project.root
            }
            className={`truncate font-medium ${project.available === false ? "opacity-55" : ""}`}
          >
            {project.label}
          </span>
          {project.pinned && <PushPin size={11} weight="fill" aria-label={t("Pinned")} className="shrink-0 text-zinc-400" />}
        </div>

        <div className="group/actions relative flex h-5 shrink-0 items-center justify-end">
          {(isProjectWaiting || isProjectBusy) && (
            <span
              className={`pointer-events-none flex h-5 w-5 shrink-0 items-center justify-center md:absolute md:right-0 ${
                isProjectActionOpen
                  ? "md:invisible"
                  : "md:visible md:group-hover:invisible md:group-has-focus-visible/actions:invisible"
              }`}
            >
              {isProjectWaiting ? (
                <span
                  className="inline-flex h-2 w-2 rounded-full bg-amber-400 animate-pulse"
                  title={t("ufoo waiting for confirmation")}
                />
              ) : (
                <DotGridLoader size="xxs" colorClass="bg-zinc-300" />
              )}
            </span>
          )}
          <WorkerLaunchMenu
            root={project.root}
            compact
            forceVisible={isProjectActionOpen}
            onOpenChange={setLaunchMenuOpen}
          />
          <button
            ref={menuTrigger}
            type="button"
            onClick={toggleProjectMenu}
            aria-expanded={projectMenuOpen}
            aria-controls={projectMenuOpen ? menuId : undefined}
            aria-label={t("Project options")}
            title={t("Project options")}
            className={`flex h-5 w-5 items-center justify-center rounded-md text-zinc-400 hover:bg-white/[0.1] hover:text-white disabled:cursor-wait cursor-pointer ${
              isProjectActionOpen
                ? "opacity-100 pointer-events-auto"
                : "md:opacity-0 md:pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-has-focus-visible/actions:opacity-100 group-has-focus-visible/actions:pointer-events-auto focus-visible:opacity-100 focus-visible:pointer-events-auto aria-expanded:opacity-100 aria-expanded:pointer-events-auto"
            } ${projectMenuOpen ? "bg-white/[0.1] text-white" : ""}`}
          >
            <DotsThree size={15} weight="bold" />
          </button>

          {projectMenuOpen && createPortal(
            <div
              ref={menu}
              id={menuId}
              style={projectMenuStyle}
              onClick={(e) => e.stopPropagation()}
              className="fixed z-50 w-48 overflow-y-auto rounded-xl border border-white/[0.1] bg-zinc-900 p-1 shadow-xl"
            >
              <button
                type="button"
                disabled={project.available === false}
                className={`${menuItemClassName} disabled:opacity-45 disabled:cursor-not-allowed`}
                onClick={() => void handleOpenInFinder()}
              >
                <FolderOpen size={14} /> {t("Open in Finder")}
              </button>
              <button type="button" className={menuItemClassName} onClick={() => void handleProjectAction("pin")}>
                {project.pinned ? <PushPinSlash size={14} /> : <PushPin size={14} />}
                {project.pinned ? t("Unpin") : t("Pin")}
              </button>
              <button type="button" className={menuItemClassName} onClick={() => void handleProjectAction("archive")}>
                <Archive size={14} /> {t("Archive")} </button>
              <div role="separator" className="my-1 border-t border-white/10" />
              <button type="button" className={dangerMenuItemClassName} onClick={() => {
                setProjectMenuOpen(false);
                setDeleteTarget({ project: true, sessionId: "", label: project.label, worktreeBranch: "" });
              }}>
                <Trash size={14} /> {t("Delete")} </button>
            </div>,
            document.body
          )}
        </div>
      </div>

      {/* Level 2: Worker Sessions under this Project */}
      {expanded && hasSubItems && (
        <div className="mt-0.5 pl-5 space-y-0.5">
          {project.workers.map((worker) => {
            const isSelected = selectedWorkerId === worker.id;
            const isMenuOpen = sessionMenu?.sessionId === worker.id;
            const isRenaming = renamingId === worker.id;
            const isOffline = worker.online === false || worker.runtime_status === "offline";
            const liveFrame = isCurrentProject
              ? (state.workerSingleFrame?.agent_id === worker.id
                  ? state.workerSingleFrame
                  : state.paneFrames[worker.id])
              : null;
            const actState = String(worker.activity_state || "").toLowerCase();
            const isWaitingUser = Boolean(
              actState === "waiting_input"
              || actState === "blocked"
              || liveFrame?.pending_interaction
              || (liveFrame && /^Waiting for reply/i.test(String(liveFrame.status || "")))
            );
            const isBusy = !isWaitingUser && Boolean(
              actState === "working"
              || actState === "starting"
              || actState === "busy"
              || actState === "processing"
              || liveFrame?.busy
            );
            const relTime = formatCompactRelativeTime(worker.last_active_at || worker.created_at, nowMs);
            return (
              <div
                key={worker.id}
                onClick={() => {
                  if (isRenaming) return;
                  void selectWorkerView(project.root, worker.id);
                }}
                onContextMenu={(e) =>
                  openSessionMenu(
                    e,
                    {
                      sessionId: worker.id,
                      label: worker.label,
                      section: "active",
                      pinned: Boolean(worker.pinned),
                      recoverable: false,
                      worktreeBranch: worker.worktree_branch || "",
                    },
                    true
                  )
                }
                className={`group flex items-center gap-2 rounded-xl px-2.5 py-1.5 text-[12.5px] transition-colors cursor-pointer ${
                  isSelected
                    ? "bg-[color-mix(in_srgb,var(--color-white)_10%,var(--color-zinc-950))] text-white border border-white/[0.12] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]"
                    : "bg-zinc-950 text-zinc-400 hover:bg-[color-mix(in_srgb,var(--color-white)_5%,var(--color-zinc-950))] hover:text-zinc-200 border border-transparent"
                }`}
              >
                <span className={`shrink-0 transition-opacity ${isOffline && !isSelected ? "opacity-50" : "opacity-100"}`}>
                  <BrandIcon brand={worker.type} color={ucodeColorMap[worker.id]} size={14} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    {isRenaming ? (
                      <input
                        ref={renameInputRef}
                        type="text"
                        value={renameDraft}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onBlur={() => void commitInlineRename(worker.id, worker.label)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void commitInlineRename(worker.id, worker.label);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            setRenamingId("");
                          }
                        }}
                        aria-label={t("Rename session")}
                        className="w-full min-w-0 rounded border border-white/[0.24] bg-zinc-950 px-1.5 py-0.5 text-[12px] font-medium text-white focus:outline-none"
                      />
                    ) : (
                      <span
                        title={
                          [
                            worker.label,
                            worker.worktree_branch || "",
                            isWaitingUser
                              ? t("Waiting for reply")
                              : isBusy
                              ? (worker.activity_detail || t("Working…"))
                              : isOffline
                              ? t("Offline — send a message to wake")
                              : "",
                          ]
                            .filter(Boolean)
                            .join(" · ")
                        }
                        className={`min-w-0 truncate font-medium ${
                          isSelected
                            ? "text-white"
                            : isOffline
                            ? "text-zinc-400"
                            : "text-zinc-200"
                        }`}
                      >
                        {worker.label}
                      </span>
                    )}
                    {!isRenaming && worker.pinned && (
                      <PushPin
                        size={11}
                        weight="fill"
                        className="shrink-0 text-zinc-500"
                        aria-label={t("Pinned")}
                      />
                    )}
                    {!isRenaming && worker.external ? (
                      <span className={badgeClass({ tone: "muted", size: "xs", mono: true })}>
                        MCP
                      </span>
                    ) : !isRenaming && worker.group_template_alias ? (
                      <span
                        title={
                          worker.worktree_branch
                            ? `Group: ${worker.group_template_alias} · Worktree: ${worker.worktree_branch}`
                            : `Group: ${worker.group_template_alias}`
                        }
                        className={badgeClass({ tone: "muted", size: "xs", mono: true, className: "max-w-[78px]" })}
                      >
                        <span className="truncate">{worker.group_template_alias}</span>
                      </span>
                    ) : !isRenaming && worker.worktree_branch ? (
                      <span
                        title={`Worktree: ${worker.worktree_branch}`}
                        className={badgeClass({ tone: "muted", size: "xs", mono: true, className: "max-w-[76px]" })}
                      >
                        <span className="truncate">{worker.worktree_branch.replace(/^ufoo\//, "")}</span>
                      </span>
                    ) : null}
                  </div>
                </div>

                {!isRenaming && (
                  <div className="relative flex h-5 min-w-[20px] shrink-0 items-center justify-end">
                    {isWaitingUser ? (
                      <span
                        aria-hidden={isMenuOpen}
                        title={t("Waiting for reply")}
                        className={`pointer-events-none flex h-5 w-5 items-center justify-center ${
                          isMenuOpen
                            ? "invisible"
                            : "visible group-hover:invisible group-has-focus-visible:invisible"
                        }`}
                      >
                        <span className="inline-flex h-2 w-2 rounded-full bg-amber-400 animate-pulse" />
                      </span>
                    ) : isBusy ? (
                      <span
                        aria-hidden={isMenuOpen}
                        className={`pointer-events-none flex h-5 w-5 items-center justify-center ${
                          isMenuOpen
                            ? "invisible"
                            : "visible group-hover:invisible group-has-focus-visible:invisible"
                        }`}
                      >
                        <DotGridLoader size="xxs" colorClass="bg-zinc-300" />
                      </span>
                    ) : relTime ? (
                      <span
                        aria-hidden={isMenuOpen}
                        className={`pointer-events-none select-none font-mono text-[10.5px] tabular-nums text-zinc-500 ${
                          isMenuOpen
                            ? "invisible"
                            : "visible group-hover:invisible group-has-focus-visible:invisible"
                        }`}
                      >
                        {relTime}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      aria-expanded={isMenuOpen}
                      aria-label={`Session options for ${worker.label}`}
                      title={t("Session options")}
                      onClick={(e) =>
                        openSessionMenu(e, {
                          sessionId: worker.id,
                          label: worker.label,
                          section: "active",
                          pinned: Boolean(worker.pinned),
                          recoverable: false,
                          worktreeBranch: worker.worktree_branch || "",
                        })
                      }
                      className={`absolute right-0 flex h-5 w-5 items-center justify-center rounded-md text-zinc-400 hover:bg-white/[0.1] hover:text-white transition-opacity cursor-pointer ${
                        isMenuOpen
                          ? "opacity-100 bg-white/[0.1] text-white pointer-events-auto"
                          : "opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-has-focus-visible:opacity-100 group-has-focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:pointer-events-auto"
                      }`}
                    >
                      <DotsThree size={15} weight="bold" />
                    </button>
                  </div>
                )}
              </div>
            );
          })}

          {resumableArchived.length > 0 && (
            <div className="pt-1">
              <button
                type="button"
                onClick={() => setShowArchived(!showArchived)}
                className="flex w-full items-center gap-1.5 px-2 py-1 text-[11px] text-zinc-500 hover:text-zinc-300 cursor-pointer"
              >
                {showArchived ? <CaretDown size={10} /> : <CaretRight size={10} />}
                <span>{t("Archived (")}{resumableArchived.length})</span>
              </button>
              {showArchived && (
                <div className="space-y-0.5 pl-2 pt-0.5">
                  {resumableArchived.map((item) => {
                    const isMenuOpen = sessionMenu?.sessionId === item.id;
                    const isRenaming = renamingId === item.id;
                    const archivedRelTime = formatCompactRelativeTime(item.last_active_at, nowMs);
                    const resumeAction = () => {
                      if (item.source === "archived") void handleSessionUnarchive(item.id);
                      else void handleResume(item.id);
                    };
                    return (
                      <div
                        key={item.id}
                        onContextMenu={(e) =>
                          openSessionMenu(
                            e,
                            {
                              sessionId: item.id,
                              label: item.label,
                              section: "archived",
                              archiveSource: item.source,
                              pinned: false,
                              recoverable: true,
                              worktreeBranch: item.worktree_branch,
                            },
                            true
                          )
                        }
                        className="group flex items-center rounded-md text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200"
                      >
                        {isRenaming ? (
                          <div className="flex-1 px-2 py-1">
                            <input
                              ref={renameInputRef}
                              type="text"
                              value={renameDraft}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => setRenameDraft(e.target.value)}
                              onBlur={() => void commitInlineRename(item.id, item.label)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  void commitInlineRename(item.id, item.label);
                                } else if (e.key === "Escape") {
                                  e.preventDefault();
                                  setRenamingId("");
                                }
                              }}
                              aria-label={t("Rename archived session")}
                              className="w-full rounded border border-blue-400/50 bg-zinc-950 px-1.5 py-0.5 text-[11.5px] text-white focus:outline-none"
                            />
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={resumeAction}
                            title={`Resume ${item.label}`}
                            className="flex min-w-0 flex-1 items-center gap-1.5 px-2 py-1 text-left text-[11.5px] cursor-pointer"
                          >
                            {!item.id.startsWith("group:") && (
                              <span className="opacity-75 shrink-0">
                                <BrandIcon
                                  brand={item.type}
                                  color={ucodeColorMap[item.id]}
                                  size={13}
                                />
                              </span>
                            )}
                            <span className="truncate font-mono">{item.label}</span>
                          </button>
                        )}
                        {!isRenaming && (
                          <div className="flex shrink-0 items-center pr-1">
                            {archivedRelTime && (
                              <span
                                aria-hidden={isMenuOpen}
                                className={`pointer-events-none select-none pr-1 font-mono text-[10px] tabular-nums text-zinc-500 ${
                                  isMenuOpen
                                    ? "hidden"
                                    : "inline group-hover:hidden group-focus-within:hidden"
                                }`}
                              >
                                {archivedRelTime}
                              </span>
                            )}
                            <div
                              className={`items-center gap-0.5 ${
                                isMenuOpen
                                  ? "flex"
                                  : "hidden group-hover:flex group-focus-within:flex"
                              }`}
                            >
                              <button
                                type="button"
                                onClick={resumeAction}
                                className="rounded px-1 py-0.5 text-[10px] text-ui-blue-400 hover:bg-white/[0.08] cursor-pointer"
                              >
                                {t("Resume")}
                              </button>
                              <button
                                type="button"
                                aria-expanded={isMenuOpen}
                                aria-label={`Archived session options for ${item.label}`}
                                title={t("Session options")}
                                onClick={(e) =>
                                  openSessionMenu(e, {
                                    sessionId: item.id,
                                    label: item.label,
                                    section: "archived",
                                    archiveSource: item.source,
                                    pinned: false,
                                    recoverable: true,
                                    worktreeBranch: item.worktree_branch,
                                  })
                                }
                                className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-zinc-400 hover:bg-white/[0.1] hover:text-white cursor-pointer ${
                                  isMenuOpen ? "bg-white/[0.1] text-white" : ""
                                }`}
                              >
                                <DotsThree size={15} weight="bold" />
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Session Action Menu Portal */}
      {sessionMenu && createPortal(
        <div
          ref={sessionMenuRef}
          style={sessionMenuStyle}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-50 w-44 overflow-y-auto rounded-xl border border-white/[0.1] bg-zinc-900 p-1 shadow-xl"
        >
          <button
            type="button"
            onClick={() => startInlineRename(sessionMenu.sessionId, sessionMenu.label)}
            className={menuItemClassName}
          >
            <PencilSimple size={13} className="shrink-0 text-zinc-400" />
            <span>{t("Rename")}</span>
          </button>

          {sessionMenu.section === "active" && (
            <button
              type="button"
              onClick={() => void handleSessionPin(sessionMenu.sessionId, !sessionMenu.pinned)}
              className={menuItemClassName}
            >
              {sessionMenu.pinned ? (
                <>
                  <PushPinSlash size={13} className="shrink-0 text-zinc-400" />
                  <span>{t("Unpin")}</span>
                </>
              ) : (
                <>
                  <PushPin size={13} className="shrink-0 text-zinc-400" />
                  <span>{t("Pin")}</span>
                </>
              )}
            </button>
          )}

          {sessionMenu.section === "archived" ? (
            <button
              type="button"
              onClick={() => {
                const sid = sessionMenu.sessionId;
                const src = sessionMenu.archiveSource;
                setSessionMenu(null);
                if (src === "recoverable") void handleResume(sid);
                else void handleSessionUnarchive(sid);
              }}
              className={menuItemClassName}
            >
              <ArrowCounterClockwise size={13} className="shrink-0 text-zinc-400" />
              <span>{t("Resume")}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleSessionArchive(sessionMenu.sessionId)}
              className={menuItemClassName}
            >
              <Archive size={13} className="shrink-0 text-zinc-400" />
              <span>{t("Archive")}</span>
            </button>
          )}

          <div role="separator" className="my-1 border-t border-white/10" />

          <button
            type="button"
            onClick={() => {
              const target = {
                sessionId: sessionMenu.sessionId,
                label: sessionMenu.label,
                worktreeBranch: sessionMenu.worktreeBranch,
              };
              setSessionMenu(null);
              setDeleteTarget(target);
            }}
            className={dangerMenuItemClassName}
          >
            <Trash size={13} className="shrink-0" />
            <span>{t("Delete")}</span>
          </button>
        </div>,
        document.body
      )}

      {/* Permanent Delete Confirmation Modal */}
      {deleteTarget && createPortal(
        <div
          onClick={() => {
            if (!deleting) setDeleteTarget(null);
          }}
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={deleteTarget.project ? t("Delete project") : t("Delete session")}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-[380px] rounded-2xl border border-white/[0.1] bg-ui-panel p-5 shadow-2xl space-y-3"
          >
            <div className="space-y-1.5">
              <h3 className="text-[14px] font-semibold text-zinc-100">
                {t("Delete “")}{deleteTarget.label}”?
              </h3>
              <p className="text-[12px] leading-relaxed text-zinc-400">
                {deleteTarget.project ? t("Remove this project from the sidebar and clear its saved sidebar preferences? Files and chat history stay on disk.") : <>{t("This stops the session if running and permanently removes its registration, pin, and local state. Use")} <span className="text-zinc-200">{t("Archive")}</span> {t("instead if you want to keep history and restore it later.")}</>}
              </p>
              {deleteTarget.worktreeBranch && (
                <p className="text-[11.5px] leading-relaxed text-zinc-500">
                  {t("Managed worktree (")}<span className="font-mono text-zinc-300">{deleteTarget.worktreeBranch}</span>{t(") will only be removed if it has no uncommitted changes.")} </p>
              )}
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setDeleteTarget(null)}
                className="rounded-lg px-3 py-1.5 text-[12px] text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100 disabled:opacity-50 transition-colors cursor-pointer"
              >
                {t("Cancel")}
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => void confirmDeleteSession()}
                className="rounded-lg bg-rose-600 px-3.5 py-1.5 text-[12px] font-medium text-[#fff] hover:bg-rose-500 disabled:opacity-50 transition-colors cursor-pointer"
              >
                {deleting ? t("Deleting…") : t("Delete")}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}

export function LeftSidebar({ mobileDrawer = false }: { mobileDrawer?: boolean } = {}) {
  const {
    state,
    dispatch,
    canGoBack,
    canGoForward,
    goBack,
    goForward,
    selectController,
    notifyToast,
  } = useWorkspace();

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  if (!mobileDrawer && !state.leftSidebarOpen) return null;

  const handleAddProject = async () => {
    const picked = await ufooBridge.pickProjectFolder();
    if (!picked) return;
    const res = await ufooBridge.sendCommand<{ ok: boolean; error?: string }>("project.add", {
      root: picked,
    });
    if (res?.ok) {
      notifyToast(`Opened project ${picked.split("/").pop()}`);
      if (mobileDrawer) dispatch({ type: "SET_MOBILE_DRAWER", open: false });
    } else if (res?.error) {
      notifyToast(res.error);
    }
  };

  const handleSelectGlobalRouter = async () => {
    await selectController();
  };

  // Respect the deterministic backend order (pinned DESC, last_active_at DESC, label ASC)
  const visibleProjects = state.projects;

  return (
    <aside
      className={
        mobileDrawer
          ? "flex h-full w-[280px] max-w-[84vw] shrink-0 flex-col border-r border-white/[0.1] bg-zinc-950 select-none shadow-2xl safe-top safe-bottom"
          : "hidden md:flex h-full w-[264px] shrink-0 flex-col border-r border-white/[0.07] bg-zinc-950 select-none"
      }
    >
      {/* Header: Mobile Drawer Close vs macOS Traffic Lights Inset + Drag Header */}
      {mobileDrawer ? (
        <div className="flex h-[48px] shrink-0 items-center justify-between gap-2 border-b border-white/[0.06] px-3">
          <div className="flex items-center gap-2 min-w-0">
            <BrandIcon brand="ufoo" size={16} />
            <span className="text-[13px] font-semibold tracking-wider text-zinc-100">UFOO</span>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                dispatch({ type: "SET_MOBILE_DRAWER", open: false });
                dispatch({ type: "SET_COMMAND_PALETTE", open: true });
              }}
              title={t("Search & Commands")}
              aria-label={t("Search & Commands")}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 hover:bg-white/[0.07] hover:text-zinc-100 transition-colors cursor-pointer"
            >
              <MagnifyingGlass size={16} />
            </button>
            <button
              type="button"
              onClick={() => dispatch({ type: "SET_MOBILE_DRAWER", open: false })}
              title={t("Close Menu")}
              aria-label={t("Close Menu")}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 hover:bg-white/[0.07] hover:text-zinc-100 transition-colors cursor-pointer"
            >
              <X size={16} />
            </button>
          </div>
        </div>
      ) : (
        <div
          data-tauri-drag-region
          className={`flex h-[44px] shrink-0 items-center justify-between gap-1 pr-2.5 ${
            isTauriEnvironment() ? "pl-[78px]" : "pl-2.5"
          }`}
        >
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              disabled={!canGoBack}
              onClick={() => void goBack()}
              title={t("Back (⌘[)")}
              aria-label={t("Go Back")}
              className={`flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
                canGoBack
                  ? "text-zinc-400 hover:bg-white/[0.07] hover:text-zinc-100 cursor-pointer"
                  : "text-zinc-700 cursor-default"
              }`}
            >
              <NavBackIcon />
            </button>
            <button
              type="button"
              disabled={!canGoForward}
              onClick={() => void goForward()}
              title={t("Forward (⌘])")}
              aria-label={t("Go Forward")}
              className={`flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
                canGoForward
                  ? "text-zinc-400 hover:bg-white/[0.07] hover:text-zinc-100 cursor-pointer"
                  : "text-zinc-700 cursor-default"
              }`}
            >
              <NavForwardIcon />
            </button>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => dispatch({ type: "SET_COMMAND_PALETTE", open: true })}
              title={t("Search & Commands (⌘K)")}
              aria-label={t("Search & Commands")}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 hover:bg-white/[0.07] hover:text-zinc-100 transition-colors cursor-pointer"
            >
              <MagnifyingGlass size={16} />
            </button>
            <button
              type="button"
              onClick={() => dispatch({ type: "TOGGLE_LEFT_SIDEBAR" })}
              title={t("Toggle Sidebar (⌘B)")}
              aria-label={t("Toggle Sidebar")}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 hover:bg-white/[0.07] hover:text-zinc-100 transition-colors cursor-pointer"
            >
              <LeftSidebarIcon active />
            </button>
          </div>
        </div>
      )}

      {/* Global Overview */}
      <div className="px-2.5 pt-1.5 pb-1.5">
        <button
          type="button"
          onClick={() => void handleSelectGlobalRouter()}
          className={`flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12.5px] transition-colors cursor-pointer ${
            state.scope === "controller"
              ? "bg-[color-mix(in_srgb,var(--color-white)_11%,var(--color-zinc-950))] text-white font-semibold"
              : "bg-zinc-950 text-zinc-400 hover:bg-[color-mix(in_srgb,var(--color-white)_5%,var(--color-zinc-950))] hover:text-zinc-200"
          }`}
        >
          <BrandIcon brand="ufoo" size={15} />
          <span className="min-w-0 flex-1 tracking-wider font-semibold">UFOO</span>
          {state.scope === "controller" && state.pendingInteraction ? (
            <span
              className="flex h-5 w-5 shrink-0 items-center justify-center"
              title={t("ufoo waiting for confirmation")}
            >
              <span className="inline-flex h-2 w-2 rounded-full bg-amber-400 animate-pulse" />
            </span>
          ) : state.scope === "controller" && state.busy ? (
            <span className="flex h-5 w-5 shrink-0 items-center justify-center">
              <DotGridLoader size="xxs" colorClass="bg-zinc-300" />
            </span>
          ) : null}
        </button>
      </div>

      <div className="flex items-center justify-between px-3 pt-2 pb-1">
        <span className="text-[11px] font-medium text-zinc-500">{t("Projects")}</span>
        <button
          type="button"
          onClick={() => void handleAddProject()}
          title={t("Add Project Folder")}
          aria-label={t("Add Project Folder")}
          className="flex h-5 w-5 items-center justify-center rounded-md text-zinc-500 hover:bg-white/[0.08] hover:text-zinc-100 transition-colors cursor-pointer"
        >
          <FolderPlus size={14} />
        </button>
      </div>

      {/* Project + Worker 2-Level Tree with bottom scroll gradient mask */}
      <div className="relative flex flex-1 min-h-0 flex-col">
        <div className="flex-1 overflow-y-auto px-2 pt-1 pb-7">
          {visibleProjects.length === 0 ? (
            <div className="px-3 py-8 text-center">
              <div className="text-[12px] text-zinc-500">{t("No projects registered yet")}</div>
              <button
                type="button"
                onClick={() => void handleAddProject()}
                className="mt-2.5 rounded-lg border border-white/[0.1] bg-white/[0.04] px-3 py-1.5 text-[12px] text-zinc-200 hover:bg-white/[0.08] transition-colors cursor-pointer"
              >
                {t("Open Folder…")}
              </button>
            </div>
          ) : (
            visibleProjects.map((project) => <ProjectGroup key={project.root} project={project} nowMs={nowMs} />)
          )}
        </div>
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-zinc-950 via-zinc-950/80 to-transparent"
        />
      </div>

      <footer className="flex shrink-0 items-center justify-between gap-2 px-3 py-2 text-[11px] text-zinc-400">
        <button
          type="button"
          onClick={() => {
            dispatch({ type: "SET_MOBILE_DRAWER", open: false });
            dispatch({ type: "SET_SETTINGS_MODAL", open: true, tab: "remote" });
          }}
          aria-label={t("Remote Access & Mobile Pairing")}
          title={t("Remote Access & Mobile Pairing")}
          className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100 transition-colors cursor-pointer"
        >
          <DeviceMobile size={15} />
        </button>
        <button
          type="button"
          onClick={() => {
            dispatch({ type: "SET_MOBILE_DRAWER", open: false });
            dispatch({ type: "SET_SETTINGS_MODAL", open: true, tab: "general" });
          }}
          aria-label={t("Settings")}
          title={t("Settings (⌘,)")}
          className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100 transition-colors cursor-pointer"
        >
          <GearSix size={15} />
        </button>
      </footer>
    </aside>
  );
}
