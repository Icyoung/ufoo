import { t } from "../appearance";
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CaretDown, Check, LockSimple } from "@phosphor-icons/react";
import { ufooBridge } from "../bridge/ufooClient";
import { useWorkspace } from "../store/workspaceStore";
import type {
  AvailableProviderItem,
  ModelCapabilityDetail,
  PermissionMode,
  WorkerModelCatalogResponse,
} from "../types";
import { BrandIcon, resolveBrandKey } from "./BrandIcon";
import { badgeClass } from "./Badge";
import { DotGridLoader } from "./DotGridLoader";
import { clampEffortValue, effortHint, effortLabel } from "../modelEffort";

const PROVIDER_SHORT_LABELS: Record<string, string> = {
  "codex-cli": "Codex",
  "claude-cli": "Claude",
  "agy-cli": "AGY",
  "kimi-cli": "Kimi",
  "grok-cli": "Grok",
  custom: "Custom",
};

const DEFAULT_EFFORTS = ["off", "low", "medium", "high"];

function isBridgedHarnessProvider(agentType: string, provider: string): boolean {
  const tNorm = String(agentType || "").trim().toLowerCase();
  const pNorm = String(provider || "").trim().toLowerCase();
  if (!pNorm) return false;
  if ((tNorm === "codex" || tNorm === "codex-cli") && pNorm !== "codex-cli") return true;
  if ((tNorm === "claude" || tNorm === "claude-code" || tNorm === "claude-cli") && pNorm !== "claude-cli") return true;
  return false;
}

function computeUpwardPopoverStyle(
  trigger: HTMLElement | null,
  width: number,
  align: "left" | "right" = "left"
): React.CSSProperties {
  if (!trigger) return { left: 16, bottom: 64, width };
  const rect = trigger.getBoundingClientRect();
  const desiredLeft = align === "right" ? rect.right - width : rect.left;
  const clampedLeft = Math.max(8, Math.min(desiredLeft, window.innerWidth - width - 8));
  return {
    left: clampedLeft,
    bottom: Math.max(8, window.innerHeight - rect.top + 8),
    width,
  };
}

export function ModelEffortPicker({
  agentId = "",
  agentType = "main",
  currentProvider = "",
  currentModel = "",
  currentThinking = "medium",
  compact = false,
}: {
  agentId?: string;
  agentType?: string;
  currentProvider?: string;
  currentModel?: string;
  currentThinking?: string;
  compact?: boolean;
}) {
  const { state, configureAgentRuntime } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [catalog, setCatalog] = useState<WorkerModelCatalogResponse | null>(null);
  const [viewingProvider, setViewingProvider] = useState("");
  const [providerMenuOpen, setProviderMenuOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [customModel, setCustomModel] = useState("");
  const [optimisticProvider, setOptimisticProvider] = useState("");
  const [optimisticModel, setOptimisticModel] = useState("");
  const [optimisticThinking, setOptimisticThinking] = useState("");
  const [popoverStyle, setPopoverStyle] = useState<React.CSSProperties>({});
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const providerMenuRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const selectedItemRef = useRef<HTMLButtonElement | null>(null);
  const scrolledForOpenRef = useRef(false);

  const activeWorkerProvider =
    optimisticProvider || currentProvider || catalog?.current_provider || catalog?.provider || "";
  const effectiveModel = optimisticModel || currentModel || catalog?.current_model || catalog?.default_model || "default";
  const effectiveThinking = (optimisticThinking || currentThinking || catalog?.current_thinking || "medium").toLowerCase();

  useEffect(() => {
    setOptimisticProvider("");
  }, [currentProvider, agentId]);

  useEffect(() => {
    setOptimisticModel("");
  }, [currentModel, agentId]);

  useEffect(() => {
    setOptimisticThinking("");
  }, [currentThinking, agentId]);

  useEffect(() => {
    if (!open) {
      setViewingProvider("");
      setProviderMenuOpen(false);
      scrolledForOpenRef.current = false;
    }
  }, [open]);

  useEffect(() => {
    setViewingProvider("");
    setProviderMenuOpen(false);
    scrolledForOpenRef.current = false;
  }, [agentId, state.activeRoot]);

  useLayoutEffect(() => {
    if (!open) return;
    const reposition = () => setPopoverStyle(computeUpwardPopoverStyle(triggerRef.current, 336));
    reposition();
    window.addEventListener("resize", reposition);
    return () => window.removeEventListener("resize", reposition);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setFilter("");
    void ufooBridge
      .sendCommand<WorkerModelCatalogResponse>("worker.models", {
        agent_id: agentId || "main",
        agent_type: agentType || "main",
        ...(viewingProvider ? { provider: viewingProvider } : {}),
      })
      .then((res) => {
        if (!cancelled && res?.ok) {
          setCatalog(res);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, agentId, agentType, viewingProvider, state.activeRoot, state.settings.agent_provider]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (providerMenuRef.current && !providerMenuRef.current.contains(target)) {
        setProviderMenuOpen(false);
      }
      if (!triggerRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (providerMenuOpen) {
          setProviderMenuOpen(false);
        } else {
          setOpen(false);
        }
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, providerMenuOpen]);

  const browseProvider = viewingProvider || catalog?.provider || activeWorkerProvider;
  const isViewingActiveProvider = !activeWorkerProvider || !browseProvider || browseProvider === activeWorkerProvider;
  const catalogMatchesProvider = !browseProvider || !catalog?.provider || catalog.provider === browseProvider;

  const modelDetailMap = useMemo(() => {
    const map = new Map<string, ModelCapabilityDetail>();
    if (!catalogMatchesProvider) return map;
    for (const item of catalog?.model_details || []) {
      if (item?.id) map.set(item.id, item);
    }
    return map;
  }, [catalog?.model_details, catalogMatchesProvider]);

  const models = useMemo(() => {
    const base = catalogMatchesProvider && Array.isArray(catalog?.models) ? catalog.models : [];
    const list = Array.from(
      new Set([
        ...base,
        ...(isViewingActiveProvider ? [effectiveModel] : []),
      ].filter((m) => m && m !== "default"))
    );
    const q = filter.trim().toLowerCase();
    return q ? list.filter((m) => m.toLowerCase().includes(q)) : list;
  }, [catalog?.models, catalogMatchesProvider, effectiveModel, filter, isViewingActiveProvider]);

  useLayoutEffect(() => {
    if (!open || scrolledForOpenRef.current) return;
    const listEl = listRef.current;
    const itemEl = selectedItemRef.current;
    if (!listEl || !itemEl) return;
    const listRect = listEl.getBoundingClientRect();
    const itemRect = itemEl.getBoundingClientRect();
    const offsetInList = itemRect.top - listRect.top + listEl.scrollTop;
    const targetTop = Math.max(0, offsetInList - (listEl.clientHeight - itemEl.clientHeight) / 2);
    listEl.scrollTop = targetTop;
    if (!loading) {
      scrolledForOpenRef.current = true;
    }
  }, [open, loading, models]);

  const activeModelDetail = modelDetailMap.get(
    isViewingActiveProvider ? effectiveModel : (catalog?.default_model || models[0] || "")
  );
  const supportsEffort = activeModelDetail ? activeModelDetail.supports_effort : true;
  const thinkingLevels = activeModelDetail
    ? activeModelDetail.effort_levels
    : (catalog?.thinking_levels?.length ? catalog.thinking_levels : DEFAULT_EFFORTS);
  const displayedEffort = !catalog ? effectiveThinking : supportsEffort
    ? (clampEffortValue(thinkingLevels, effectiveThinking, activeModelDetail?.default_effort || "") || effectiveThinking)
    : "";

  const availableProviders: AvailableProviderItem[] = useMemo(() => {
    const raw = Array.isArray(catalog?.available_providers) ? catalog.available_providers : [];
    return raw.filter((p) => p.ready || p.id === activeWorkerProvider || p.id === browseProvider);
  }, [catalog?.available_providers, activeWorkerProvider, browseProvider]);

  const canSwitchProvider = Boolean(catalog?.supports_provider_switch && availableProviders.length > 1);

  const handleSelectModel = async (nextModel: string) => {
    const trimmed = nextModel.trim();
    const providerSwitching = Boolean(
      catalog?.supports_provider_switch && browseProvider && browseProvider !== activeWorkerProvider
    );
    if (!trimmed || (!providerSwitching && trimmed === effectiveModel) || saving) return;

    const detail = modelDetailMap.get(trimmed);
    const tierMatch = browseProvider === "agy-cli"
      ? trimmed.match(/-(low|medium|high|xhigh)$/i)
      : null;
    const clampedNextEffort = tierMatch
      ? tierMatch[1].toLowerCase()
      : detail && detail.supports_effort && detail.effort_levels.length
        ? clampEffortValue(detail.effort_levels, effectiveThinking, detail.default_effort)
        : undefined;

    if (providerSwitching) setOptimisticProvider(browseProvider);
    setOptimisticModel(trimmed);
    if (clampedNextEffort && clampedNextEffort !== effectiveThinking) {
      setOptimisticThinking(clampedNextEffort);
    }
    setSaving(true);
    try {
      const patch: { model_provider?: string; model: string; thinking_level?: string } = {
        model: trimmed,
        ...(providerSwitching ? { model_provider: browseProvider } : {}),
        ...(clampedNextEffort && clampedNextEffort !== effectiveThinking ? { thinking_level: clampedNextEffort } : {}),
      };
      const ok = await configureAgentRuntime(agentId || "main", patch);
      if (ok) {
        setCatalog((prev) =>
          prev
            ? {
                ...prev,
                provider: providerSwitching ? browseProvider : prev.provider,
                current_provider: providerSwitching ? browseProvider : prev.current_provider,
                current_model: trimmed,
                ...(clampedNextEffort ? { current_thinking: clampedNextEffort } : {}),
              }
            : prev
        );
        setOpen(false);
      } else {
        setOptimisticProvider("");
        setOptimisticModel("");
        setOptimisticThinking("");
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSelectThinking = async (level: string) => {
    if (level === displayedEffort || saving) return;
    setOptimisticThinking(level);
    setSaving(true);
    try {
      const ok = await configureAgentRuntime(agentId || "main", { thinking_level: level });
      if (ok) {
        setCatalog((prev) => (prev ? { ...prev, current_thinking: level } : prev));
      } else {
        setOptimisticThinking("");
      }
    } finally {
      setSaving(false);
    }
  };

  const effortTag = effortLabel(displayedEffort, true);
  const modelBrandKey = resolveBrandKey(effectiveModel);
  const providerBrandKey = resolveBrandKey(activeWorkerProvider);
  const brandHint =
    (modelBrandKey && modelBrandKey !== "ucode" && modelBrandKey !== "ufoo" ? effectiveModel : "") ||
    (providerBrandKey && providerBrandKey !== "ucode" && providerBrandKey !== "ufoo" ? activeWorkerProvider : "") ||
    (agentType === "main" ? state.settings.agent_provider : "") ||
    activeWorkerProvider ||
    effectiveModel ||
    agentType;

  const viewingBridged = isBridgedHarnessProvider(agentType, browseProvider);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={`Model & Thinking Effort (${effectiveModel}${effortTag ? ` · ${effortTag}` : ""})`}
        className={`inline-flex min-w-0 overflow-hidden items-center gap-1.5 rounded-lg px-1.5 py-1 text-[11px] text-zinc-300 hover:bg-white/[0.06] hover:text-zinc-100 transition-colors cursor-pointer ${
          compact ? "max-w-[175px]" : "max-w-[240px]"
        }`}
      >
        <BrandIcon brand={brandHint} size={13} />
        <span className="truncate font-mono">{effectiveModel}</span>
        {effortTag && <span className="shrink-0 text-zinc-500">{effortTag}</span>}
      </button>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            style={popoverStyle}
            className="fixed z-50 overflow-visible rounded-xl border border-white/[0.11] bg-ui-raised shadow-2xl"
          >
            {/* Model Section with Compact Top-Right Provider Switcher */}
            <div className="rounded-t-xl p-2">
              <div className="flex items-center justify-between gap-2 px-1.5 pb-1.5">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-[10.5px] font-medium text-zinc-500">{t("Model")}</span>
                  {viewingBridged && (
                    <span className={badgeClass({ tone: "accent", size: "xs" })}>
                      {t("Bridged")}
                    </span>
                  )}
                </div>
                {browseProvider && (
                  canSwitchProvider ? (
                    <div ref={providerMenuRef} className="relative shrink-0">
                      <button
                        type="button"
                        disabled={saving}
                        aria-haspopup="listbox"
                        aria-expanded={providerMenuOpen}
                        title={t("Switch provider")}
                        onClick={() => setProviderMenuOpen((v) => !v)}
                        className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10.5px] transition-colors cursor-pointer disabled:opacity-50 ${
                          providerMenuOpen || !isViewingActiveProvider
                            ? "border-blue-400/35 bg-white/[0.09] text-zinc-100"
                            : "border-white/[0.08] bg-white/[0.03] text-zinc-300 hover:bg-white/[0.08] hover:text-zinc-100"
                        }`}
                      >
                        <BrandIcon brand={browseProvider} size={11} />
                        <span>{PROVIDER_SHORT_LABELS[browseProvider] || browseProvider}</span>
                        {!isViewingActiveProvider && (
                          <span className="h-1.5 w-1.5 rounded-full bg-ui-blue-400" />
                        )}
                        <CaretDown
                          size={10}
                          className={`text-zinc-400 transition-transform duration-150 ${providerMenuOpen ? "rotate-180" : ""}`}
                        />
                      </button>
                      {providerMenuOpen && (
                        <div
                          role="listbox"
                          aria-label={t("Provider")}
                          className="absolute right-0 top-full z-30 mt-1 min-w-[152px] rounded-xl border border-white/[0.11] bg-ui-raised p-1 shadow-2xl"
                        >
                          {availableProviders.map((prov) => {
                            const selected = prov.id === browseProvider;
                            const isActive = prov.id === activeWorkerProvider;
                            return (
                              <button
                                key={prov.id}
                                type="button"
                                role="option"
                                aria-selected={selected}
                                disabled={saving}
                                onClick={() => {
                                  setProviderMenuOpen(false);
                                  if (prov.id === browseProvider) return;
                                  scrolledForOpenRef.current = false;
                                  setViewingProvider(prov.id);
                                }}
                                className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[11.5px] font-medium transition-colors cursor-pointer ${
                                  selected
                                    ? "bg-white/[0.1] text-white"
                                    : "text-zinc-300 hover:bg-white/[0.06] hover:text-white"
                                }`}
                              >
                                <span className="inline-flex min-w-0 items-center gap-1.5">
                                  <BrandIcon brand={prov.id} size={12} />
                                  <span className="truncate">{PROVIDER_SHORT_LABELS[prov.id] || prov.label}</span>
                                </span>
                                <span className="inline-flex shrink-0 items-center gap-1.5">
                                  {isActive && (
                                    <span
                                      className="h-1.5 w-1.5 rounded-full bg-emerald-400"
                                      title={t("Active provider")}
                                    />
                                  )}
                                  {selected && <Check size={11} weight="bold" className="text-ui-blue-400" />}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 font-mono text-[10px] text-zinc-500">
                      <BrandIcon brand={browseProvider} size={12} />
                      <span>{PROVIDER_SHORT_LABELS[browseProvider] || browseProvider}</span>
                    </span>
                  )
                )}
              </div>

              {catalogMatchesProvider && (catalog?.models?.length || 0) > 7 && (
                <input
                  type="text"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder={t("Filter models…")}
                  className="mb-1.5 w-full rounded-lg border border-white/[0.08] bg-zinc-950 px-2.5 py-1 font-mono text-[11px] text-zinc-200 placeholder:text-zinc-500 focus:border-blue-500/45 focus:outline-none"
                />
              )}

              <div ref={listRef} className="max-h-64 overflow-y-auto space-y-0.5">
                {loading && (!catalogMatchesProvider || models.length === 0) ? (
                  <div className="flex items-center justify-center gap-2 px-2.5 py-3 text-[12px] text-zinc-500">
                    <DotGridLoader size="xs" colorClass="bg-zinc-400" />
                    <span>{t("Loading models…")}</span>
                  </div>
                ) : models.length === 0 ? (
                  <div className="px-2.5 py-2.5 text-[12px] text-zinc-500">
                    {t("No preset models reported")}
                  </div>
                ) : (
                  models.map((m) => {
                    const selected = isViewingActiveProvider && m === effectiveModel;
                    return (
                      <button
                        key={m}
                        ref={selected ? selectedItemRef : undefined}
                        type="button"
                        disabled={saving}
                        onClick={() => void handleSelectModel(m)}
                        className={`flex min-h-[34px] w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left font-mono text-[12px] leading-snug transition-colors cursor-pointer disabled:opacity-60 ${
                          selected
                            ? "bg-white/[0.1] text-white"
                            : "text-zinc-200 hover:bg-white/[0.06] hover:text-white"
                        }`}
                      >
                        <span className="truncate">{m}</span>
                        {selected && <Check size={12} weight="bold" className="shrink-0 text-ui-blue-400" />}
                      </button>
                    );
                  })
                )}
              </div>

              {catalogMatchesProvider && catalog?.allow_custom && (
                <div className="mt-2 flex items-center gap-1.5 border-t border-white/[0.06] pt-2">
                  <input
                    type="text"
                    value={customModel}
                    onChange={(e) => setCustomModel(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && customModel.trim()) {
                        e.preventDefault();
                        void handleSelectModel(customModel);
                        setCustomModel("");
                      }
                    }}
                    placeholder={t("Custom model ID…")}
                    className="flex-1 min-w-0 rounded-md border border-white/[0.08] bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-200 placeholder:text-zinc-500 focus:border-blue-500/45 focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={!customModel.trim() || saving}
                    onClick={() => {
                      void handleSelectModel(customModel);
                      setCustomModel("");
                    }}
                    className="shrink-0 rounded-md bg-white/[0.08] px-2 py-1 text-[11px] text-zinc-200 hover:bg-blue-600 hover:text-[#fff] disabled:opacity-40 cursor-pointer"
                  >
                    {t("Use")}
                  </button>
                </div>
              )}
            </div>

            {/* Linked Thinking Effort Section */}
            <div className="rounded-b-xl border-t border-white/[0.07] bg-zinc-950/70 p-2.5 space-y-1.5">
              <div className="flex items-center justify-between px-0.5 text-[10.5px]">
                <span className="font-medium text-zinc-500">{t("Thinking Effort")}</span>
                <span className="font-mono text-zinc-400">
                  {supportsEffort ? effortTag : t("Fixed")}
                </span>
              </div>
              {supportsEffort && thinkingLevels.length > 0 ? (
                <div className="flex flex-wrap items-center gap-0.5 rounded-lg border border-white/[0.07] bg-zinc-900 p-0.5">
                  {thinkingLevels.map((lvl) => {
                    const active = displayedEffort === lvl;
                    return (
                      <button
                        key={lvl}
                        type="button"
                        aria-pressed={active}
                        title={effortHint(lvl)}
                        disabled={saving || !isViewingActiveProvider}
                        onClick={() => void handleSelectThinking(lvl)}
                        className={`flex-1 rounded-md px-1 py-1 text-[10.5px] font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default ${
                          active
                            ? "bg-white/[0.14] text-white"
                            : "text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        {effortLabel(lvl, true)}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="rounded-lg border border-white/[0.06] bg-zinc-900/60 px-2.5 py-1.5 text-[11px] text-zinc-500">
                  {t("This model does not use configurable thinking effort.")}
                </div>
              )}
            </div>
          </div>,
          document.body
        )}
    </>
  );
}

const SHIELD_OUTLINE_PATH =
  "M4.2 7.1C4.2 6.2 4.75 5.45 5.6 5.1L11.2 2.85Q12 2.52 12.8 2.85L18.4 5.1C19.25 5.45 19.8 6.2 19.8 7.1V11.6C19.8 16.05 16.75 19.55 12.65 21.15Q12 21.4 11.35 21.15C7.25 19.55 4.2 16.05 4.2 11.6Z";

type PermissionIconComponent = React.ComponentType<{ size?: number; className?: string }>;

function ShieldOutlineIcon({ size = 15, className = "" }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d={SHIELD_OUTLINE_PATH} />
    </svg>
  );
}

function ShieldWarningOutlineIcon({ size = 15, className = "" }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d={SHIELD_OUTLINE_PATH} />
      <path d="M12 8.2v4.6" />
      <circle cx="12" cy="16.1" r="0.95" fill="currentColor" stroke="none" />
    </svg>
  );
}

const PERMISSION_OPTIONS: ReadonlyArray<{
  id: PermissionMode;
  label: string;
  Icon: PermissionIconComponent;
}> = [
  {
    id: "supervised",
    label: "Supervised",
    Icon: LockSimple,
  },
  {
    id: "auto_edit",
    label: "Auto-Edit",
    Icon: ShieldOutlineIcon,
  },
  {
    id: "full_access",
    label: "Full Access",
    Icon: ShieldWarningOutlineIcon,
  },
];

export function PermissionPicker({
  agentId = "",
  value = "auto_edit",
  align = "right",
}: {
  agentId?: string;
  agentType?: string;
  value?: PermissionMode | string;
  align?: "left" | "right";
}) {
  const { state, setPermissionMode } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [optimistic, setOptimistic] = useState<PermissionMode | "">("");
  const [popoverStyle, setPopoverStyle] = useState<React.CSSProperties>({});
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const defaultMode = (state.settings.permission_mode || "auto_edit") as PermissionMode;
  const normalized = (optimistic || value || defaultMode) as PermissionMode;
  const current = PERMISSION_OPTIONS.find((o) => o.id === normalized) || PERMISSION_OPTIONS[1];
  const CurrentIcon = current.Icon;

  useEffect(() => {
    setOptimistic("");
  }, [value, agentId]);

  useLayoutEffect(() => {
    if (!open) return;
    const reposition = () => setPopoverStyle(computeUpwardPopoverStyle(triggerRef.current, 212, align));
    reposition();
    window.addEventListener("resize", reposition);
    return () => window.removeEventListener("resize", reposition);
  }, [open, align]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!triggerRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const handleSelect = async (mode: PermissionMode) => {
    setOpen(false);
    if (mode === current.id) return;
    setOptimistic(mode);
    try { await setPermissionMode(mode, agentId); } finally { setOptimistic(""); }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label={`Permission mode: ${current.label}`}
        aria-expanded={open}
        title={t(current.label)}
        className={`flex h-7 w-7 items-center justify-center rounded-lg transition-colors cursor-pointer ${
          open
            ? "bg-white/[0.1] text-zinc-100"
            : "text-zinc-400 hover:bg-white/[0.07] hover:text-zinc-100"
        }`}
      >
        <CurrentIcon size={15} />
      </button>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            style={popoverStyle}
            className="fixed z-50 max-h-[80vh] overflow-y-auto rounded-2xl border border-white/[0.1] bg-ui-raised p-1.5 shadow-2xl"
          >
            <div className="space-y-0.5">
              {PERMISSION_OPTIONS.map((opt) => {
                const active = opt.id === current.id;
                const isDefault = opt.id === defaultMode;
                const OptionIcon = opt.Icon;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => void handleSelect(opt.id)}
                    className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors cursor-pointer ${
                      active ? "bg-white/[0.08] text-white" : "text-zinc-200 hover:bg-white/[0.05]"
                    }`}
                  >
                    <OptionIcon size={15} className="shrink-0 text-zinc-400" />
                    <div className="flex min-w-0 flex-1 items-center gap-1.5 text-[12.5px] font-medium leading-tight">
                      <span className="truncate">{t(opt.label)}</span>
                      {isDefault && (
                        <span className={badgeClass({ tone: "accent", size: "xs" })}>
                          {t("Default")}
                        </span>
                      )}
                    </div>
                    {active && <Check size={14} weight="bold" className="shrink-0 text-zinc-100" />}
                  </button>
                );
              })}
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
