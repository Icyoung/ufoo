import { t } from "../appearance";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Plus } from "@phosphor-icons/react";
import { ufooBridge } from "../bridge/ufooClient";
import { useWorkspace } from "../store/workspaceStore";
import { WORKER_AGENTS } from "../workerAgents";
import { BrandIcon } from "./BrandIcon";
import { badgeClass } from "./Badge";
import { computeMenuPosition } from "./menuPosition";

export function WorkerLaunchMenu({
  root,
  compact = false,
  onOpenChange,
  forceVisible = false,
}: {
  root: string;
  compact?: boolean;
  onOpenChange?: (open: boolean) => void;
  forceVisible?: boolean;
}) {
  const { state, notifyToast } = useWorkspace();
  const defaultWorker = state.settings.default_worker_agent || "codex";
  const workerItems = useMemo(() => {
    const catalogItems = state.engineCatalog
      .filter((item) => item.available || item.kind !== "acp")
      .map((item) => ({ id: item.agentType, label: item.label.replace(/\s*\(ACP\)$/i, "") }));
    const base = catalogItems.length > 0 ? catalogItems : WORKER_AGENTS.map((item) => ({ id: item.id, label: item.label }));
    if (defaultWorker && !base.some((item) => item.id === defaultWorker)) {
      base.unshift({ id: defaultWorker, label: defaultWorker });
    }
    return [...base].sort((a, b) => (a.id === defaultWorker ? -1 : b.id === defaultWorker ? 1 : 0));
  }, [state.engineCatalog, defaultWorker]);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [position, setPosition] = useState<CSSProperties>({ visibility: "hidden" });

  useEffect(() => {
    onOpenChange?.(open);
  }, [open, onOpenChange]);

  useLayoutEffect(() => {
    if (!open) return;
    setPosition(computeMenuPosition({ kind: "element", el: trigger.current }, menu.current));
    menu.current?.querySelector("button")?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const outside = (e: Event) => {
      if (!menu.current?.contains(e.target as Node) && !trigger.current?.contains(e.target as Node)) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") { close(); trigger.current?.focus(); }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", key);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", outside, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", key);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", outside, true);
    };
  }, [open]);

  async function launch(agent: { id: string; label: string }) {
    setOpen(false);
    setBusy(true);
    try {
      const result = await ufooBridge.sendCommand<{ ok: boolean; error?: string }>("worker.launch", { root, agent: agent.id });
      if (!result.ok) throw new Error(result.error || "Could not launch worker");
      notifyToast(`Launched ${agent.label}`);
    } catch (error) {
      notifyToast(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  return <>
    <button ref={trigger} type="button" disabled={busy} aria-label={t("Launch worker")} title={t("Launch worker")}
      aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={e => { e.stopPropagation(); setOpen(!open); }}
      className={`flex items-center justify-center rounded-md text-zinc-400 hover:bg-white/[0.1] hover:text-white disabled:cursor-wait cursor-pointer ${
        compact
          ? forceVisible
            ? "h-5 w-5 opacity-100 pointer-events-auto"
            : "h-5 w-5 md:opacity-0 md:pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-has-focus-visible/actions:opacity-100 group-has-focus-visible/actions:pointer-events-auto focus-visible:opacity-100 focus-visible:pointer-events-auto aria-expanded:opacity-100 aria-expanded:pointer-events-auto"
          : "h-7 w-7"
      }`}>
      <Plus size={compact ? 12 : 14} weight="bold" />
    </button>
    {open && createPortal(<div ref={menu} id={id} style={position} onClick={e => e.stopPropagation()}
      className="fixed z-50 w-52 overflow-y-auto rounded-xl border border-white/[0.1] bg-zinc-900 p-1 shadow-xl">
      {workerItems.map(agent => <button key={agent.id} type="button" onClick={() => void launch(agent)}
        className="flex h-7 w-full items-center justify-between gap-2 rounded-lg px-2.5 text-left text-[12px] text-zinc-200 hover:bg-white/[0.09] focus-visible:bg-white/[0.09] cursor-pointer">
        <span className="flex items-center gap-2 min-w-0 truncate">
          <BrandIcon brand={agent.id} size={15} /> <span className="truncate">{agent.label}</span>
        </span>
        {agent.id === defaultWorker && (
          <span className={badgeClass({ tone: "accent", size: "xs" })}>
            {t("Default")}
          </span>
        )}
      </button>)}
    </div>, document.body)}
  </>;
}
