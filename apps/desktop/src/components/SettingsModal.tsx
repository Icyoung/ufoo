import { enginePolicies } from "../permissionPolicy";
import { clampEffortValue, effortHint, effortLabel } from "../modelEffort";
import { MacPermissions } from "./MacPermissions";
import { t, setAppearance, useAppearance, type Theme, type Language } from "../appearance";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowsClockwise,
  CaretDown,
  Check,
  Copy,
  DeviceMobile,
  Link,
  Plus,
  QrCode,
  ShieldCheck,
  SignOut,
  Trash,
  X,
} from "@phosphor-icons/react";
import { useWorkspace } from "../store/workspaceStore";
import { ufooBridge } from "../bridge/ufooClient";
import type {
  AvailableProviderItem,
  DaemonServiceStatus,
  ModelCapabilityDetail,
  OnboardingProbeState,
  PermissionMode,
  ReviewMode,
  RemotePairedDevice,
  RemotePairTicket,
  RemoteStatusSnapshot,
  SettingsTabId,
  WindowMode,
  WorkerDefaultsConfig,
} from "../types";
import { BrandIcon } from "./BrandIcon";
import { badgeClass, type BadgeTone } from "./Badge";
import { PluginsSettingsPanel } from "./PluginsSettingsPanel";

const MANUAL_MODEL = "<manual>";
const IMAGE_PROVIDERS = [
  ["auto", "Same as chat"], ["codex", "Codex (ChatGPT)"], ["agy", "Antigravity"],
  ["gemini", "Gemini API"], ["grok", "Grok API"], ["openai", "OpenAI API"], ["off", "Disabled"],
] as const;
type ImageProvider = typeof IMAGE_PROVIDERS[number][0];
const IMAGE_KEYS: Partial<Record<ImageProvider, string>> = {
  gemini: "GEMINI_API_KEY", grok: "XAI_API_KEY", openai: "OPENAI_API_KEY",
};

function imageProviderHint(selection: ImageProvider, chatProvider: string) {
  if (selection === "off") return t("Hide the image generation tool in ufoo and ucode across all projects.");
  if (selection === "auto") {
    if (chatProvider === "claude-cli" || chatProvider === "kimi-cli") {
      return t("{name} can read images. To generate images, choose a separate service here. Your chat model stays the same.",
        chatProvider === "claude-cli" ? "Claude" : "Kimi");
    }
    return t("Vision lets a model read images. ufoo and ucode only generate images if the current chat service also supports it.");
  }
  const hint = t("Across all projects, ufoo and ucode send image prompts and selected references to this service and use its quota.");
  const key = IMAGE_KEYS[selection];
  return key ? [hint, t("For a separate API connection, set {name}.", key)].join(" ") : hint;
}

const PROVIDERS = [
  { value: "codex-cli", label: "Codex (OpenAI)", shortLabel: "Codex" },
  { value: "claude-cli", label: "Claude (Anthropic)", shortLabel: "Claude" },
  { value: "agy-cli", label: "Antigravity (agy)", shortLabel: "AGY" },
  { value: "kimi-cli", label: "Kimi Code", shortLabel: "Kimi" },
  { value: "grok-cli", label: "Grok", shortLabel: "Grok" },
  { value: "custom", label: "Custom OpenAI-Compatible Gateway", shortLabel: "Custom" },
];
const WINDOW_LAYOUTS: ReadonlyArray<{ id: WindowMode; label: string }> = [
  { id: "main", label: "Main" },
  { id: "side", label: "Side" },
  { id: "multi", label: "Multi" },
];
const MODEL_AGENT_TABS: ReadonlyArray<{
  key: "main" | "ucode" | "codex" | "claude";
  label: string;
  brand: string;
  nativeProvider: string;
}> = [
  { key: "main", label: "Ufoo", brand: "ufoo", nativeProvider: "" },
  { key: "ucode", label: "ucode", brand: "ucode", nativeProvider: "" },
  { key: "codex", label: "Codex", brand: "codex", nativeProvider: "codex-cli" },
  { key: "claude", label: "Claude", brand: "claude", nativeProvider: "claude-cli" },
];

function normalizeWorkerDefaultsState(raw?: WorkerDefaultsConfig): WorkerDefaultsConfig {
  return {
    ucode: {
      provider: raw?.ucode?.provider || "",
      model: raw?.ucode?.model || "",
      thinking: raw?.ucode?.thinking || "",
    },
    codex: {
      provider: raw?.codex?.provider || "codex-cli",
      model: raw?.codex?.model || "",
      thinking: raw?.codex?.thinking || "",
    },
    claude: {
      provider: raw?.claude?.provider || "claude-cli",
      model: raw?.claude?.model || "",
      thinking: raw?.claude?.thinking || "",
    },
  };
}
const PERMISSION_MODES: ReadonlyArray<{ id: PermissionMode; label: string }> = [
  { id: "supervised", label: "Supervised" },
  { id: "auto_edit", label: "Auto-Edit" },
  { id: "full_access", label: "Full Access" },
];

const NAV_TABS: ReadonlyArray<{
  id: SettingsTabId;
  label: string;
  title: string;
  subtitle: string;
}> = [
  {
    id: "general",
    label: "General",
    title: "General & Layout",
    subtitle: "Appearance, language, window layout, and keyboard shortcuts.",
  },
  {
    id: "models",
    label: "Models",
    title: "Models & Provider",
    subtitle: "Shared across GUI and CLI daemon.",
  },
  {
    id: "engines",
    label: "Engines & ACP",
    title: "Worker Engines & ACP",
    subtitle: "Default worker engine, authentication status, built-in SDKs, and ACP agent extensions.",
  },
  {
    id: "plugins",
    label: "Plugins",
    title: "Plugins & Extensions",
    subtitle: "Manage external MCP servers, skills, and plugin bundles across global and project scopes.",
  },
  {
    id: "safety",
    label: "Git & Safety",
    title: "Git & Safety",
    subtitle: "Review settings, shared files and agent permissions.",
  },
  {
    id: "remote",
    label: "Remote Access",
    title: "Remote Access & Mobile",
    subtitle: "Zero-Knowledge E2EE pairing for mobile PWA and remote web clients.",
  },
  {
    id: "cli",
    label: "System Integration",
    title: "System Integration",
    subtitle: "System permissions, CLI tools, the background daemon, and the ACP server.",
  },
];

function formatShortTimestamp(iso?: string | null): string {
  if (!iso) return "—";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return String(iso);
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return t("just now");
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  try {
    return new Date(ts).toLocaleDateString(document.documentElement.lang, { month: "short", day: "numeric" });
  } catch {
    return iso.slice(0, 10);
  }
}

function formatCountdown(msRemaining: number): string {
  if (msRemaining <= 0) return t("Expired");
  const totalSec = Math.ceil(msRemaining / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

type ModelCatalog = {
  ok: boolean;
  provider?: string;
  models: string[];
  model_details?: ModelCapabilityDetail[];
  default_model?: string;
  thinking_levels?: string[];
  available_providers?: AvailableProviderItem[];
  allow_custom?: boolean;
};
type CustomAcpEntry = { id: string; label?: string; command: string; args?: string[] };

function SegmentedSetting<Value extends string>({
  label,
  description,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string;
  description?: string;
  value: Value;
  options: ReadonlyArray<{ id: Value; label: string }>;
  onChange: (value: Value) => void;
  disabled?: boolean;
}) {
  return (
    <fieldset disabled={disabled} className="space-y-1.5">
      <legend className="text-[12px] font-medium text-zinc-200">{label}</legend>
      <div className="grid grid-cols-3 gap-1 rounded-xl border border-white/[0.08] bg-zinc-900 p-1">
        {options.map(({ id, label: optLabel }) => (
          <button
            key={id}
            type="button"
            aria-pressed={value === id}
            onClick={() => onChange(id)}
            className="rounded-lg py-1.5 text-[12px] text-zinc-400 hover:text-zinc-200 aria-pressed:bg-white/[0.13] aria-pressed:text-white disabled:opacity-50 disabled:cursor-default transition-colors cursor-pointer"
          >
            {t(optLabel)}
          </button>
        ))}
      </div>
      {description && <p className="text-[11.5px] leading-relaxed text-zinc-500">{description}</p>}
    </fieldset>
  );
}

function SettingsModelSelect({
  value,
  manualModel,
  provider,
  defaultModel,
  modelOptions,
  onSelect,
}: {
  value: string;
  manualModel: boolean;
  provider: string;
  defaultModel?: string;
  modelOptions: string[];
  onSelect: (selected: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [menuStyle, setMenuStyle] = useState<React.CSSProperties>({});
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const selectedOptionRef = useRef<HTMLButtonElement | null>(null);

  const defaultLabel =
    provider === "custom"
      ? t("Select a model")
      : defaultModel
      ? `Provider default (${defaultModel})`
      : t("Provider default");

  const displayLabel = manualModel
    ? t("Enter model ID…")
    : value
    ? value
    : defaultLabel;

  useLayoutEffect(() => {
    if (!open) return;
    const positionMenu = () => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom - 16;
      const spaceAbove = rect.top - 16;
      const openUpward = spaceBelow < 240 && spaceAbove > spaceBelow;
      setMenuStyle({
        left: Math.max(8, Math.min(rect.left, window.innerWidth - rect.width - 8)),
        width: rect.width,
        ...(openUpward
          ? { bottom: Math.max(8, window.innerHeight - rect.top + 6) }
          : { top: rect.bottom + 6 }),
      });
    };
    positionMenu();
    window.addEventListener("resize", positionMenu);
    window.addEventListener("scroll", positionMenu, true);
    return () => {
      window.removeEventListener("resize", positionMenu);
      window.removeEventListener("scroll", positionMenu, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const listEl = listRef.current;
    const itemEl = selectedOptionRef.current;
    if (!listEl || !itemEl) return;
    const listRect = listEl.getBoundingClientRect();
    const itemRect = itemEl.getBoundingClientRect();
    const offsetInList = itemRect.top - listRect.top + listEl.scrollTop;
    listEl.scrollTop = Math.max(0, offsetInList - (listEl.clientHeight - itemEl.clientHeight) / 2);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setFilter("");
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!triggerRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const query = filter.trim().toLowerCase();
  const filteredModels = query
    ? modelOptions.filter((id) => id.toLowerCase().includes(query))
    : modelOptions;

  const choose = (nextVal: string) => {
    onSelect(nextVal);
    setOpen(false);
  };

  return (
    <>
      <button
        id="agent-model"
        ref={triggerRef}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`flex min-h-[40px] w-full items-center justify-between gap-2 rounded-xl border bg-zinc-900 px-3 py-2 text-left text-[13px] transition-colors cursor-pointer ${
          open
            ? "border-blue-500/50 text-white"
            : "border-white/[0.09] text-zinc-100 hover:border-white/[0.18]"
        }`}
      >
        <span className={`truncate ${value && !manualModel ? "font-mono text-[12.5px]" : ""}`}>
          {displayLabel}
        </span>
        <CaretDown
          size={13}
          className={`shrink-0 text-zinc-400 transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            aria-labelledby="agent-model"
            style={menuStyle}
            className="fixed z-[70] overflow-hidden rounded-xl border border-white/[0.12] bg-ui-raised p-1.5 shadow-[0_18px_42px_rgba(0,0,0,0.62)]"
          >
            {modelOptions.length > 8 && (
              <div className="mb-1.5 px-0.5">
                <input
                  type="text"
                  autoFocus
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder={t("Filter models…")}
                  className="w-full rounded-lg border border-white/[0.09] bg-zinc-950 px-2.5 py-1.5 font-mono text-[12px] text-zinc-100 placeholder:text-zinc-500 focus:border-blue-500/50 focus:outline-none"
                />
              </div>
            )}

            <div ref={listRef} className="max-h-72 overflow-y-auto space-y-0.5">
              {provider !== "custom" && !query && (
                <button
                  ref={!manualModel && value === "" ? selectedOptionRef : undefined}
                  type="button"
                  role="option"
                  aria-selected={!manualModel && value === ""}
                  onClick={() => choose("")}
                  className={`flex min-h-[38px] w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-[12.5px] leading-snug transition-colors cursor-pointer ${
                    !manualModel && value === ""
                      ? "bg-white/[0.1] text-white"
                      : "text-zinc-300 hover:bg-white/[0.06] hover:text-white"
                  }`}
                >
                  <span className="truncate">{defaultLabel}</span>
                  {!manualModel && value === "" && (
                    <Check size={13} weight="bold" className="shrink-0 text-ui-blue-400" />
                  )}
                </button>
              )}

              {filteredModels.map((id) => {
                const selected = !manualModel && value === id;
                return (
                  <button
                    key={id}
                    ref={selected ? selectedOptionRef : undefined}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={() => choose(id)}
                    className={`flex min-h-[38px] w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left font-mono text-[12.5px] leading-snug transition-colors cursor-pointer ${
                      selected
                        ? "bg-white/[0.1] text-white"
                        : "text-zinc-200 hover:bg-white/[0.06] hover:text-white"
                    }`}
                  >
                    <span className="truncate">{id}</span>
                    {selected && (
                      <Check size={13} weight="bold" className="shrink-0 text-ui-blue-400" />
                    )}
                  </button>
                );
              })}

              {filteredModels.length === 0 && query && (
                <div className="px-3 py-2.5 text-[12px] text-zinc-500">
                  {t("No models matching “")}{filter}”
                </div>
              )}

              <div className="my-1 h-px bg-white/[0.07]" />
              <button
                type="button"
                role="option"
                aria-selected={manualModel}
                onClick={() => choose(MANUAL_MODEL)}
                className={`flex min-h-[38px] w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-[12.5px] leading-snug transition-colors cursor-pointer ${
                  manualModel
                    ? "bg-white/[0.1] text-white"
                    : "text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100"
                }`}
              >
                <span>{t("Enter model ID…")}</span>
                {manualModel && (
                  <Check size={13} weight="bold" className="shrink-0 text-ui-blue-400" />
                )}
              </button>
            </div>
          </div>,
          document.body
        )}
    </>
  );
}

export function SettingsModal() {
  const appearance = useAppearance();
  const { state, dispatch, notifyToast, setWindowMode } = useWorkspace();
  const [activeTab, setActiveTab] = useState<SettingsTabId>("general");

  const savedProvider = state.settings.agent_provider || "codex-cli";
  const savedModel = state.settings.agent_model || "";
  const savedBaseUrl = state.settings.custom_base_url ?? state.settings.agent_base_url ?? "";
  const savedAcpAgents: CustomAcpEntry[] = Array.isArray(state.settings.acp_agents)
    ? state.settings.acp_agents
    : [];
  const savedWorkerDefaults = normalizeWorkerDefaultsState(state.settings.worker_defaults);
  const savedDefaultWorkerAgent = state.settings.default_worker_agent || "codex";
  const savedReviewMode = state.settings.change_review_mode || "ask";
  const savedImageProvider = state.settings.image_provider || "auto";

  const [provider, setProvider] = useState(savedProvider);
  const [model, setModel] = useState(savedModel);
  const [manualModel, setManualModel] = useState(false);
  const [modelAgentTab, setModelAgentTab] = useState<"main" | "ucode" | "codex" | "claude">("main");
  const [catalog, setCatalog] = useState<(ModelCatalog & { key: string }) | null>(null);
  const [providerCatalogs, setProviderCatalogs] = useState<Record<string, ModelCatalog>>({});
  const [availableProviders, setAvailableProviders] = useState<AvailableProviderItem[]>([]);
  const [thinking, setThinking] = useState(state.settings.agent_thinking || "medium");
  const [workerDefaults, setWorkerDefaults] = useState<WorkerDefaultsConfig>(savedWorkerDefaults);
  const [baseUrl, setBaseUrl] = useState(savedBaseUrl);
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [windowMode, setLayout] = useState<WindowMode>(state.windowMode);
  const [permissionMode, setPermissionModeState] = useState<PermissionMode>(state.settings.permission_mode || "auto_edit");
  const [reviewMode, setReviewMode] = useState<ReviewMode>(savedReviewMode);
  const [imageProvider, setImageProvider] = useState<ImageProvider>(savedImageProvider);
  const [defaultWorkerAgent, setDefaultWorkerAgent] = useState<string>(savedDefaultWorkerAgent);
  const [customAcp, setCustomAcp] = useState<CustomAcpEntry[]>(savedAcpAgents);
  const [newAcpId, setNewAcpId] = useState("");
  const [newAcpCmd, setNewAcpCmd] = useState("");
  const [newAcpArgs, setNewAcpArgs] = useState("--acp");
  const [copiedCmd, setCopiedCmd] = useState("");
  const [probingAuth, setProbingAuth] = useState(false);
  const [daemonStatus, setDaemonStatus] = useState<DaemonServiceStatus | null>(null);
  const [daemonBusy, setDaemonBusy] = useState(false);

  // Remote Access state (host-side management)
  const [remoteStatus, setRemoteStatus] = useState<RemoteStatusSnapshot | null>(null);
  const [remoteDevices, setRemoteDevices] = useState<RemotePairedDevice[]>([]);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteRelayUrl, setRemoteRelayUrl] = useState("wss://online.ufoo.dev/ufoo/online");
  const [remoteWebBaseUrl, setRemoteWebBaseUrl] = useState("");
  const [remoteAuthToken, setRemoteAuthToken] = useState("");
  const [remoteAllowInsecureWs, setRemoteAllowInsecureWs] = useState(false);
  const [remoteConfigDirty, setRemoteConfigDirty] = useState(false);
  const [pairTicket, setPairTicket] = useState<RemotePairTicket | null>(null);
  const [pairCreating, setPairCreating] = useState(false);
  const [revokingId, setRevokingId] = useState("");
  const [nowTick, setNowTick] = useState(() => Date.now());

  const isRemoteClient =
    state.transportMode === "remote-p2p" || state.transportMode === "remote-relay";

  const refreshRemoteData = async (syncFields = false) => {
    if (isRemoteClient) return;
    setRemoteLoading(true);
    try {
      const [statusRes, devicesRes] = await Promise.all([
        ufooBridge.sendCommand<RemoteStatusSnapshot>("remote.status", {}).catch(() => null),
        ufooBridge
          .sendCommand<{ ok: boolean; devices?: RemotePairedDevice[] }>("remote.devices.list", {})
          .catch(() => null),
      ]);
      if (statusRes && statusRes.ok) {
        setRemoteStatus(statusRes);
        if (syncFields || !remoteConfigDirty) {
          setRemoteRelayUrl(statusRes.relay_url || "wss://online.ufoo.dev/ufoo/online");
          setRemoteWebBaseUrl(statusRes.web_base_url || "");
          setRemoteAllowInsecureWs(Boolean(statusRes.allow_insecure_ws));
          setRemoteConfigDirty(false);
        }
      }
      if (devicesRes && devicesRes.ok && Array.isArray(devicesRes.devices)) {
        setRemoteDevices(devicesRes.devices);
      }
    } finally {
      setRemoteLoading(false);
    }
  };

  const handleToggleRemoteAccess = async () => {
    if (remoteBusy) return;
    setRemoteBusy(true);
    try {
      if (remoteStatus?.enabled) {
        const res = await ufooBridge.sendCommand<RemoteStatusSnapshot>("remote.disable", {});
        setRemoteStatus(res);
        setPairTicket(null);
        notifyToast(res?.ok ? t("Remote access disabled") : res?.error || t("Failed to disable remote access"));
      } else {
        const res = await ufooBridge.sendCommand<RemoteStatusSnapshot>("remote.enable", {
          relay_url: remoteRelayUrl.trim() || "wss://online.ufoo.dev/ufoo/online",
          web_base_url: remoteWebBaseUrl.trim(),
          ...(remoteAuthToken.trim() ? { auth_token: remoteAuthToken.trim() } : {}),
          allow_insecure_ws: remoteAllowInsecureWs,
        });
        setRemoteStatus(res);
        setRemoteAuthToken("");
        setRemoteConfigDirty(false);
        if (res?.ok) {
          notifyToast("Remote access enabled");
        } else {
          notifyToast(res?.error || res?.last_error || "Could not connect to relay");
        }
      }
      await refreshRemoteData(false);
    } catch (err) {
      notifyToast(err instanceof Error ? err.message : String(err));
    } finally {
      setRemoteBusy(false);
    }
  };

  const handleApplyRemoteConfig = async () => {
    if (remoteBusy) return;
    setRemoteBusy(true);
    try {
      const res = await ufooBridge.sendCommand<RemoteStatusSnapshot>("remote.enable", {
        relay_url: remoteRelayUrl.trim() || "wss://online.ufoo.dev/ufoo/online",
        web_base_url: remoteWebBaseUrl.trim(),
        ...(remoteAuthToken.trim() ? { auth_token: remoteAuthToken.trim() } : {}),
        allow_insecure_ws: remoteAllowInsecureWs,
      });
      setRemoteStatus(res);
      setRemoteAuthToken("");
      setRemoteConfigDirty(false);
      if (res?.ok) {
        notifyToast("Relay configuration saved & connected");
      } else {
        notifyToast(res?.error || res?.last_error || "Saved config, but relay connection failed");
      }
    } catch (err) {
      notifyToast(err instanceof Error ? err.message : String(err));
    } finally {
      setRemoteBusy(false);
    }
  };

  const handleCreatePairTicket = async () => {
    if (pairCreating) return;
    setPairCreating(true);
    try {
      if (remoteConfigDirty) {
        await ufooBridge.sendCommand<RemoteStatusSnapshot>("remote.enable", {
          relay_url: remoteRelayUrl.trim() || "wss://online.ufoo.dev/ufoo/online",
          web_base_url: remoteWebBaseUrl.trim(),
          ...(remoteAuthToken.trim() ? { auth_token: remoteAuthToken.trim() } : {}),
          allow_insecure_ws: remoteAllowInsecureWs,
        });
        setRemoteAuthToken("");
        setRemoteConfigDirty(false);
      }
      const res = await ufooBridge.sendCommand<RemotePairTicket>("remote.pair.create", {
        ...(remoteWebBaseUrl.trim() ? { web_base_url: remoteWebBaseUrl.trim() } : {}),
      });
      if (!res?.ok) {
        notifyToast(res?.error || "Failed to generate pairing code");
        return;
      }
      setPairTicket(res);
      setNowTick(Date.now());
      notifyToast("One-time pairing code generated");
      await refreshRemoteData(false);
    } catch (err) {
      notifyToast(err instanceof Error ? err.message : String(err));
    } finally {
      setPairCreating(false);
    }
  };

  const handleRevokeDevice = async (clientId: string, label: string) => {
    setRevokingId(clientId);
    try {
      const res = await ufooBridge.sendCommand<{
        ok: boolean;
        devices?: RemotePairedDevice[];
        error?: string;
      }>("remote.devices.revoke", { client_id: clientId });
      if (!res?.ok) {
        notifyToast(res?.error || "Failed to revoke device");
        return;
      }
      if (Array.isArray(res.devices)) {
        setRemoteDevices(res.devices);
      } else {
        setRemoteDevices((prev) => prev.filter((d) => d.client_id !== clientId));
      }
      notifyToast(`Revoked access for ${label || clientId}`);
      await refreshRemoteData(false);
    } catch (err) {
      notifyToast(err instanceof Error ? err.message : String(err));
    } finally {
      setRevokingId("");
    }
  };

  const handleUnpairRemoteClient = () => {
    ufooBridge.unpairRemote();
    dispatch({ type: "SET_SETTINGS_MODAL", open: false });
    notifyToast("Disconnected and unpaired from host");
  };

  const refreshDaemonStatus = async () => {
    try {
      const res = await ufooBridge.sendCommand<DaemonServiceStatus>("daemon.service.status", {});
      if (res?.ok) setDaemonStatus(res);
    } catch {
      // ignore transient errors while host reconnects
    }
  };

  const handleToggleLaunchd = async () => {
    if (!daemonStatus?.supported) return;
    setDaemonBusy(true);
    try {
      const cmd = daemonStatus.launchd.loaded ? "daemon.service.uninstall" : "daemon.service.install";
      const res = await ufooBridge.sendCommand<DaemonServiceStatus>(cmd, {});
      if (res?.ok) {
        setDaemonStatus(res);
        notifyToast(
          res.launchd.loaded
            ? "Enabled macOS LaunchAgent daemon supervisor"
            : "Disabled macOS LaunchAgent supervisor"
        );
      } else {
        notifyToast(res?.error || "Failed to update LaunchAgent supervisor");
      }
    } catch (err) {
      notifyToast(err instanceof Error ? err.message : String(err));
    } finally {
      setDaemonBusy(false);
    }
  };

  const handleRestartDaemon = async () => {
    setDaemonBusy(true);
    try {
      const res = await ufooBridge.sendCommand<DaemonServiceStatus>("daemon.restart", {});
      if (res?.ok) {
        setDaemonStatus(res);
        notifyToast("GlobalDaemon restarted");
      } else {
        notifyToast(res?.error || "Failed to restart GlobalDaemon");
      }
    } catch (err) {
      notifyToast(err instanceof Error ? err.message : String(err));
    } finally {
      setDaemonBusy(false);
    }
  };

  const refreshAuthProbe = async () => {
    setProbingAuth(true);
    try {
      const res = await ufooBridge.sendCommand<{ ok: boolean; data?: OnboardingProbeState }>("onboarding.probe", {});
      if (res?.ok && res.data) {
        dispatch({ type: "SET_ONBOARDING_PROBE", probe: res.data });
      }
    } finally {
      setProbingAuth(false);
    }
  };

  useEffect(() => {
    if (state.settingsModalOpen) {
      setActiveTab(state.settingsInitialTab || "general");
    }
  }, [state.settingsModalOpen, state.settingsInitialTab]);

  useEffect(() => {
    if (state.settingsModalOpen && activeTab === "engines" && !state.onboardingProbe) {
      void refreshAuthProbe();
    }
    if (state.settingsModalOpen && activeTab === "cli") {
      void refreshDaemonStatus();
    }
    if (state.settingsModalOpen && activeTab === "remote" && !isRemoteClient) {
      void refreshRemoteData(true);
    }
  }, [state.settingsModalOpen, activeTab, isRemoteClient]);

  useEffect(() => {
    if (!state.settingsModalOpen || activeTab !== "remote" || isRemoteClient || !state.remoteStatus) return;
    setRemoteStatus(state.remoteStatus);
    void ufooBridge
      .sendCommand<{ ok: boolean; devices?: RemotePairedDevice[] }>("remote.devices.list", {})
      .then((res) => {
        if (res?.ok && Array.isArray(res.devices)) setRemoteDevices(res.devices);
      })
      .catch(() => {});
  }, [state.remoteStatus, state.settingsModalOpen, activeTab, isRemoteClient]);

  useEffect(() => {
    if (!pairTicket || !state.settingsModalOpen || activeTab !== "remote") return;
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [pairTicket, state.settingsModalOpen, activeTab]);

  useEffect(() => {
    if (!state.settingsModalOpen) return;
    setProvider(savedProvider);
    setModel(savedModel);
    setManualModel(false);
    setThinking(state.settings.agent_thinking || "medium");
    setWorkerDefaults(normalizeWorkerDefaultsState(state.settings.worker_defaults));
    setBaseUrl(savedBaseUrl);
    setPermissionModeState(state.settings.permission_mode || "auto_edit");
    setReviewMode(savedReviewMode);
    setImageProvider(savedImageProvider);
    setDefaultWorkerAgent(savedDefaultWorkerAgent);
    setCustomAcp(savedAcpAgents);
    setLayout(state.windowMode);
    setApiKey("");
  }, [
    state.settingsModalOpen,
    state.activeRoot,
    savedProvider,
    savedModel,
    savedBaseUrl,
    savedDefaultWorkerAgent,
    state.settings.agent_thinking,
    state.settings.worker_defaults,
    state.settings.permission_mode,
    savedReviewMode,
    savedImageProvider,
    state.windowMode,
  ]);

  useEffect(() => {
    if (!state.settingsModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        dispatch({ type: "SET_SETTINGS_MODAL", open: false });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [state.settingsModalOpen, dispatch]);

  const canListModels = provider !== "custom" || (
    savedProvider === "custom" && Boolean(savedBaseUrl) && baseUrl.trim() === savedBaseUrl && !apiKey.trim()
  );
  const catalogKey = `${state.activeRoot}\n${provider}\n${provider === "custom" ? savedBaseUrl : ""}`;

  useEffect(() => {
    setCatalog(null);
    if (!state.settingsModalOpen || !state.activeRoot || !canListModels) return;
    let stale = false;
    void ufooBridge.sendCommand<ModelCatalog>("settings.models", { agent_provider: provider })
      .then((result) => {
        if (!stale) {
          const normalized: ModelCatalog = { ...result, models: result.models || [] };
          setCatalog({ key: catalogKey, ...normalized });
          setProviderCatalogs((prev) => ({ ...prev, [provider]: normalized }));
          if (Array.isArray(result.available_providers) && result.available_providers.length > 0) {
            setAvailableProviders(result.available_providers);
          }
        }
      })
      .catch(() => {
        if (!stale) setCatalog({ key: catalogKey, ok: false, models: [] });
      });
    return () => { stale = true; };
  }, [catalogKey, canListModels, provider, state.activeRoot, state.settingsModalOpen]);

  const workerProvidersKey = [
    workerDefaults.ucode.provider || provider,
    workerDefaults.codex.provider || "codex-cli",
    workerDefaults.claude.provider || "claude-cli",
  ].join(",");

  useEffect(() => {
    if (!state.settingsModalOpen || activeTab !== "models" || !state.activeRoot) return;
    const needed = Array.from(new Set(workerProvidersKey.split(",").filter(Boolean)))
      .filter((p) => !providerCatalogs[p] && (p !== "custom" || Boolean(savedBaseUrl)));
    if (needed.length === 0) return;
    let cancelled = false;
    for (const p of needed) {
      void ufooBridge
        .sendCommand<ModelCatalog>("settings.models", { agent_provider: p })
        .then((res) => {
          if (cancelled) return;
          const normalized: ModelCatalog = { ...res, models: res.models || [] };
          setProviderCatalogs((prev) => ({ ...prev, [p]: normalized }));
          if (Array.isArray(res.available_providers) && res.available_providers.length > 0) {
            setAvailableProviders(res.available_providers);
          }
        })
        .catch(() => {});
    }
    return () => { cancelled = true; };
  }, [state.settingsModalOpen, activeTab, state.activeRoot, workerProvidersKey, savedBaseUrl, providerCatalogs]);

  if (!state.settingsModalOpen) return null;

  const currentTab = NAV_TABS.find((t) => t.id === activeTab) || NAV_TABS[0];
  const currentCatalog = canListModels && catalog?.key === catalogKey ? catalog : null;
  const modelOptions = Array.from(new Set([model, ...(currentCatalog?.models || [])].filter(Boolean)));
  const activeMainModelId = model.trim() || currentCatalog?.default_model || modelOptions[0] || "";
  const activeMainModelDetail = (currentCatalog?.model_details || []).find((d) => d.id === activeMainModelId);
  const mainSupportsEffort = activeMainModelDetail ? activeMainModelDetail.supports_effort : true;
  const mainEffortLevels = activeMainModelDetail
    ? activeMainModelDetail.effort_levels
    : (currentCatalog?.thinking_levels?.length ? currentCatalog.thinking_levels : ["off", "low", "medium", "high"]);
  const displayedMainThinking = mainSupportsEffort
    ? (clampEffortValue(mainEffortLevels, thinking, activeMainModelDetail?.default_effort || "medium") || thinking)
    : "";
  const readyProviderIds = new Set(availableProviders.filter((p) => p.ready).map((p) => p.id));

  let catalogStatus = "";
  if (!canListModels) catalogStatus = "Save the gateway settings to load its model list.";
  else if (!state.activeRoot) catalogStatus = "Connect to Ufoo to load models.";
  else if (!currentCatalog) catalogStatus = "Loading models…";
  else if (!currentCatalog.models.length) catalogStatus = "No models available. You can enter a model ID manually.";

  const acpChanged = JSON.stringify(customAcp) !== JSON.stringify(savedAcpAgents);
  const workerDefaultsChanged = JSON.stringify(workerDefaults) !== JSON.stringify(savedWorkerDefaults);
  const anyCustomActive =
    provider === "custom" ||
    workerDefaults.ucode.provider === "custom" ||
    workerDefaults.codex.provider === "custom" ||
    workerDefaults.claude.provider === "custom";
  const hasUnsavedChanges =
    provider !== savedProvider ||
    model.trim() !== savedModel ||
    thinking !== (state.settings.agent_thinking || "medium") ||
    permissionMode !== (state.settings.permission_mode || "auto_edit") ||
    reviewMode !== savedReviewMode ||
    imageProvider !== savedImageProvider ||
    defaultWorkerAgent !== savedDefaultWorkerAgent ||
    (state.scope === "project" && windowMode !== state.windowMode) ||
    (anyCustomActive && (baseUrl.trim() !== savedBaseUrl || Boolean(apiKey.trim()))) ||
    acpChanged ||
    workerDefaultsChanged;

  const handleAddCustomAcp = () => {
    const id = newAcpId.trim().toLowerCase().replace(/[^a-z0-9._-]/g, "");
    const command = newAcpCmd.trim();
    if (!id || !command) {
      notifyToast("Enter both an ACP agent ID and executable command");
      return;
    }
    const args = newAcpArgs.trim().split(/\s+/).filter(Boolean);
    setCustomAcp((prev) => [
      ...prev.filter((item) => item.id !== id),
      { id, label: `${id} (ACP)`, command, args },
    ]);
    setNewAcpId("");
    setNewAcpCmd("");
    setNewAcpArgs("--acp");
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const patch: Record<string, any> = {};
      const providerChanged = provider !== savedProvider;
      const modelId = model.trim();
      const activeScopeModelId = modelAgentTab === "main"
        ? modelId
        : workerDefaults[modelAgentTab].model.trim();
      if (manualModel && !activeScopeModelId) throw new Error("Enter a model ID");
      if (providerChanged) patch.agent_provider = provider;
      if (modelId !== (providerChanged ? "" : savedModel)) patch.agent_model = modelId;
      if (displayedMainThinking && displayedMainThinking !== (state.settings.agent_thinking || "medium")) {
        patch.agent_thinking = displayedMainThinking;
      } else if (thinking !== (state.settings.agent_thinking || "medium")) {
        patch.agent_thinking = thinking;
      }
      if (permissionMode !== (state.settings.permission_mode || "auto_edit")) patch.permission_mode = permissionMode;
      if (reviewMode !== savedReviewMode) patch.change_review_mode = reviewMode;
      if (imageProvider !== savedImageProvider) patch.image_provider = imageProvider;
      if (defaultWorkerAgent !== savedDefaultWorkerAgent) patch.default_worker_agent = defaultWorkerAgent;
      if (acpChanged) patch.acp_agents = customAcp;
      if (workerDefaultsChanged) patch.worker_defaults = workerDefaults;
      if (anyCustomActive) {
        if (baseUrl.trim() !== savedBaseUrl) patch.agent_base_url = baseUrl.trim();
        if (apiKey.trim()) patch.agent_api_key = apiKey.trim();
      }
      if (Object.keys(patch).length) {
        const result = await ufooBridge.sendCommand<{ ok: boolean; error?: string }>("settings.set", patch);
        if (!result.ok) throw new Error(result.error || "Could not save settings");
      }
      if (state.scope === "project" && windowMode !== state.windowMode) {
        const project = state.projects.find(({ root }) => root === state.activeRoot);
        const workers = project?.workers.filter(({ internal }) => internal) || [];
        const sideWorker = workers.find(({ id }) => id === state.sideAgentId) || workers[0];
        await setWindowMode(windowMode, windowMode === "side" ? sideWorker?.id : undefined);
      }
      notifyToast(t("Settings saved"));
      dispatch({ type: "SET_SETTINGS_MODAL", open: false });
    } catch (error) {
      notifyToast(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const handleInstallCli = async () => {
    const res = await ufooBridge.sendCommand<{ ok: boolean; targetDir?: string }>(
      "cli.install_shims",
      { updateZshrc: true }
    );
    if (res?.ok) {
      notifyToast(`Installed ufoo & ucode CLI shims in ${res.targetDir || "~/.ufoo/bin"}`);
    }
  };

  const handleCopySnippet = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedCmd(text);
      setTimeout(() => setCopiedCmd(""), 1600);
    } catch {
      notifyToast("Copy failed");
    }
  };

  return (
    <div
      onClick={() => dispatch({ type: "SET_SETTINGS_MODAL", open: false })}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-3 md:p-6"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex h-[88dvh] md:h-[600px] max-h-[90dvh] md:max-h-[85vh] w-full max-w-[820px] overflow-hidden rounded-2xl border border-white/[0.11] bg-ui-panel shadow-2xl"
      >
        {/* Clean Typography-First Left Nav */}
        <aside className="hidden md:flex w-[188px] shrink-0 flex-col border-r border-white/[0.07] bg-zinc-950/75 p-3">
          <div className="px-2.5 pb-3 pt-1">
            <div className="text-[13px] font-semibold text-zinc-100">{t("Settings")}</div>
            <div className="text-[11px] text-zinc-500 font-mono">
              ufoo {state.packageVersion ? `v${state.packageVersion}` : "v5"}
            </div>
          </div>

          <nav className="flex-1 space-y-0.5">
            {NAV_TABS.map(({ id, label }) => {
              const selected = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setActiveTab(id)}
                  className={`flex w-full items-center rounded-lg px-2.5 py-2 text-left text-[12.5px] font-medium transition-colors cursor-pointer ${
                    selected
                      ? "bg-white/[0.1] text-white"
                      : "text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200"
                  }`}
                >
                  <span className="truncate">{t(label)}</span>
                </button>
              );
            })}
          </nav>

          <div className="border-t border-white/[0.06] pt-2.5 space-y-1.5">
            <button
              type="button"
              onClick={() => {
                dispatch({ type: "SET_SETTINGS_MODAL", open: false });
                dispatch({ type: "SET_ONBOARDING_OPEN", open: true });
              }}
              className="flex w-full items-center justify-between rounded-lg border border-white/[0.07] bg-white/[0.03] px-2.5 py-1.5 text-[11.5px] font-medium text-zinc-300 hover:bg-white/[0.08] hover:text-white transition-colors cursor-pointer"
            >
              <span>{t("Setup Wizard")}</span>
              <span className="text-zinc-500">→</span>
            </button>
            <div className="px-2 text-[10.5px] text-zinc-500">{t("Shared with CLI daemon")}</div>
          </div>
        </aside>

        {/* Right Detail Pane */}
        <section className="flex flex-1 min-w-0 flex-col bg-ui-panel">
          <header className="flex shrink-0 items-start justify-between gap-4 border-b border-white/[0.06] px-4 md:px-6 py-3.5 md:py-4">
            <div className="min-w-0">
              <h2 className="text-[14.5px] font-semibold text-zinc-100">{t(currentTab.title)}</h2>
              <p className="mt-0.5 text-[11.5px] text-zinc-500">{t(currentTab.subtitle)}</p>
            </div>
            <button
              type="button"
              onClick={() => dispatch({ type: "SET_SETTINGS_MODAL", open: false })}
              aria-label={t("Close settings")}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-zinc-400 hover:bg-white/[0.08] hover:text-white transition-colors cursor-pointer"
            >
              <X size={15} />
            </button>
          </header>

          {/* Mobile Horizontal Tab Strip */}
          <div className="flex md:hidden shrink-0 items-center gap-1 overflow-x-auto border-b border-white/[0.06] bg-zinc-950/60 px-3 py-2">
            {NAV_TABS.map(({ id, label }) => {
              const selected = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setActiveTab(id)}
                  className={`shrink-0 rounded-lg px-2.5 py-1.5 text-[12px] font-medium transition-colors cursor-pointer ${
                    selected
                      ? "bg-white/[0.12] text-white"
                      : "text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200"
                  }`}
                >
                  {t(label)}
                </button>
              );
            })}
          </div>

          <div className="flex-1 overflow-y-auto px-4 md:px-6 py-4 md:py-5 space-y-5">
            {activeTab === "general" && (
              <>
                <SegmentedSetting<Theme>
                  label={t("Theme")}
                  value={appearance.theme}
                  options={[{ id: "system", label: t("System") }, { id: "light", label: t("Light") }, { id: "dark", label: t("Dark") }]}
                  onChange={theme => setAppearance({ theme })}
                />
                <SegmentedSetting<Language>
                  label={t("Language")}
                  value={appearance.language}
                  options={[{ id: "en", label: "English" }, { id: "zh-Hans", label: "简体中文" }, { id: "zh-Hant", label: "繁體中文" }]}
                  onChange={language => setAppearance({ language })}
                />
                <SegmentedSetting
                  label={t("Window Layout")}
                  description={t("Choose how ufoo and worker agents share the center stage when a project root is selected.")}
                  value={windowMode}
                  options={WINDOW_LAYOUTS}
                  onChange={setLayout}
                  disabled={state.scope !== "project"}
                />


                <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-3.5 space-y-2">
                  <div className="text-[12px] font-medium text-zinc-200">{t("Keyboard Shortcuts")}</div>
                  <div className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-[11.5px]">
                    {[
                      ["Command Palette", "⌘K"],
                      ["Cycle Layout", "⌘W"],
                      ["Toggle Sidebar", "⌘B"],
                      ["Toggle Inspector", "⌘⌥B"],
                      ["Open Settings", "⌘,"],
                    ].map(([desc, keys]) => (
                      <div key={t(desc)} className="flex items-center justify-between text-zinc-400">
                        <span>{t(desc)}</span>
                        <kbd className="rounded border border-white/[0.1] bg-zinc-900 px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-300">
                          {keys}
                        </kbd>
                      </div>
                    ))}
                  </div>
                </div>
              </>
            )}

            {activeTab === "models" && (() => {
              const isMainScope = modelAgentTab === "main";
              const activeWorkerKey = isMainScope ? null : modelAgentTab;
              const activeWorkerEntry = activeWorkerKey ? workerDefaults[activeWorkerKey] : null;
              const activeTabMeta = MODEL_AGENT_TABS.find((item) => item.key === modelAgentTab) || MODEL_AGENT_TABS[0];

              const activeProvRaw = isMainScope ? provider : (activeWorkerEntry?.provider || "");
              const effectiveProv = activeProvRaw || provider;
              const activeCat = isMainScope
                ? currentCatalog
                : (providerCatalogs[effectiveProv] || (effectiveProv === provider ? currentCatalog : null));
              const activeModelValue = isMainScope ? model : (activeWorkerEntry?.model || "");
              const activeModelList = Array.from(new Set([activeModelValue, ...(activeCat?.models || [])].filter(Boolean)));
              const resolvedModelId = activeModelValue.trim() || activeCat?.default_model || activeModelList[0] || "";
              const resolvedModelDetail = (activeCat?.model_details || []).find((d) => d.id === resolvedModelId);
              const resolvedSupportsEffort = resolvedModelDetail ? resolvedModelDetail.supports_effort : true;
              const resolvedEffortLevels = resolvedModelDetail
                ? resolvedModelDetail.effort_levels
                : (activeCat?.thinking_levels?.length ? activeCat.thinking_levels : ["off", "low", "medium", "high"]);
              const rawScopeThinking = isMainScope ? thinking : (activeWorkerEntry?.thinking || "");
              const displayedScopeThinking = resolvedSupportsEffort
                ? (clampEffortValue(
                    resolvedEffortLevels,
                    rawScopeThinking || (isMainScope ? "medium" : (resolvedModelDetail?.default_effort || "medium")),
                    resolvedModelDetail?.default_effort || "medium"
                  ) || rawScopeThinking)
                : "";
              const isBridgedScope = Boolean(
                activeTabMeta.nativeProvider && effectiveProv && effectiveProv !== activeTabMeta.nativeProvider
              );

              const updateWorkerEntry = (patch: Partial<{ provider: string; model: string; thinking: string }>) => {
                if (!activeWorkerKey) return;
                setWorkerDefaults((prev) => ({
                  ...prev,
                  [activeWorkerKey]: { ...prev[activeWorkerKey], ...patch },
                }));
              };

              const handleProviderPick = (nextProv: string) => {
                setManualModel(false);
                if (isMainScope) {
                  setProvider(nextProv);
                  setModel(nextProv === savedProvider ? savedModel : "");
                } else {
                  updateWorkerEntry({ provider: nextProv, model: "", thinking: "" });
                }
              };

              const handleModelPick = (selected: string) => {
                const isManual = selected === MANUAL_MODEL;
                setManualModel(isManual);
                if (isManual) return;
                const targetId = selected || activeCat?.default_model || "";
                const detail = (activeCat?.model_details || []).find((d) => d.id === targetId);
                if (isMainScope) {
                  setModel(selected);
                  if (detail && detail.supports_effort && detail.effort_levels.length) {
                    const clamped = clampEffortValue(detail.effort_levels, thinking, detail.default_effort);
                    if (clamped) setThinking(clamped);
                  }
                } else {
                  const nextEff = activeWorkerEntry?.thinking && detail?.supports_effort && detail.effort_levels.length
                    ? clampEffortValue(detail.effort_levels, activeWorkerEntry.thinking, detail.default_effort)
                    : (activeWorkerEntry?.thinking || "");
                  updateWorkerEntry({ model: selected, thinking: nextEff });
                }
              };

              const handleEffortPick = (lvl: string) => {
                if (isMainScope) {
                  setThinking(lvl);
                } else {
                  updateWorkerEntry({ thinking: lvl });
                }
              };

              const scopeCatalogStatus = isMainScope
                ? catalogStatus
                : (!activeCat ? "Loading models…" : (!activeCat.models.length ? "No models available. You can enter a model ID manually." : ""));

              return (
                <>
                  {/* Unified Agent Scope Selector */}
                  <div className="grid grid-cols-4 gap-1 rounded-xl border border-white/[0.08] bg-zinc-900 p-1">
                    {MODEL_AGENT_TABS.map((tab) => {
                      const selected = modelAgentTab === tab.key;
                      const tabProv = tab.key === "main"
                        ? provider
                        : (workerDefaults[tab.key].provider || provider);
                      const tabBridged = Boolean(tab.nativeProvider && tabProv && tabProv !== tab.nativeProvider);
                      return (
                        <button
                          key={tab.key}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => {
                            setModelAgentTab(tab.key);
                            setManualModel(false);
                          }}
                          className="flex items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-[12px] font-medium text-zinc-400 hover:text-zinc-200 aria-pressed:bg-white/[0.13] aria-pressed:text-white transition-colors cursor-pointer"
                        >
                          <BrandIcon brand={tab.brand} size={13} />
                          <span className="truncate">{tab.label}</span>
                          {tabBridged && (
                            <span className="shrink-0 opacity-85" title={PROVIDERS.find((p) => p.value === tabProv)?.shortLabel || tabProv}>
                              <BrandIcon brand={tabProv} size={11} />
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {/* Provider Grid (identical visual flow for every agent) */}
                  <fieldset className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <legend className="text-[12px] font-medium text-zinc-200">
                        {t("Provider")}
                      </legend>
                      {isBridgedScope && (
                        <span className={badgeClass({ tone: "accent", size: "sm" })}>
                          {t("Bridged")}
                        </span>
                      )}
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      {activeWorkerKey === "ucode" && (
                        <button
                          type="button"
                          aria-pressed={activeProvRaw === ""}
                          onClick={() => handleProviderPick("")}
                          className={`col-span-2 flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-[12px] font-medium transition-colors cursor-pointer ${
                            activeProvRaw === ""
                              ? "border-blue-400/40 bg-blue-500/12 text-white"
                              : "border-white/[0.08] bg-white/[0.02] text-zinc-300 hover:bg-white/[0.05] hover:text-white"
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <BrandIcon brand={provider} size={15} />
                            <span className="truncate">{t("Same as Ufoo")}</span>
                          </span>
                          <span className="font-mono text-[11px] text-zinc-400">
                            {PROVIDERS.find((p) => p.value === provider)?.shortLabel || provider}
                          </span>
                        </button>
                      )}
                      {PROVIDERS.map(({ value, label }) => {
                        const active = activeProvRaw === value;
                        const isReady = readyProviderIds.has(value);
                        return (
                          <button
                            key={value}
                            type="button"
                            aria-pressed={active}
                            onClick={() => handleProviderPick(value)}
                            className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-[12px] font-medium transition-colors cursor-pointer ${
                              active
                                ? "border-blue-400/40 bg-blue-500/12 text-white"
                                : "border-white/[0.08] bg-white/[0.02] text-zinc-300 hover:bg-white/[0.05] hover:text-white"
                            }`}
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <BrandIcon brand={value} size={15} />
                              <span className="truncate">{t(label)}</span>
                            </span>
                            {isReady && (
                              <span
                                className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400"
                                title={t("Signed in")}
                              />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </fieldset>

                  {/* Merged Linked Model & Thinking Effort Card */}
                  <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-3.5 space-y-3">
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <label htmlFor="agent-model" className="block text-[12px] font-medium text-zinc-200">
                          {t("Model")}
                        </label>
                        {resolvedModelId && (
                          <span className="font-mono text-[10.5px] text-zinc-500">
                            {resolvedModelId}
                          </span>
                        )}
                      </div>
                      <SettingsModelSelect
                        value={activeModelValue}
                        manualModel={manualModel}
                        provider={effectiveProv}
                        defaultModel={activeCat?.default_model}
                        modelOptions={activeModelList}
                        onSelect={handleModelPick}
                      />
                      {manualModel && (
                        <input
                          type="text"
                          aria-label={t("Custom model ID")}
                          value={activeModelValue}
                          onChange={(e) => {
                            if (isMainScope) setModel(e.target.value);
                            else updateWorkerEntry({ model: e.target.value });
                          }}
                          placeholder={t("Model ID")}
                          className="mt-2 w-full rounded-xl border border-white/[0.09] bg-zinc-900 px-3 py-2 font-mono text-[12.5px] text-zinc-100 focus:border-blue-500/50 focus:outline-none"
                        />
                      )}
                      {scopeCatalogStatus && (
                        <p role="status" className="text-[11.5px] text-zinc-500">
                          {t(scopeCatalogStatus)}
                        </p>
                      )}
                    </div>

                    <div className="border-t border-white/[0.06] pt-3 space-y-1.5">
                      <div className="flex items-center justify-between text-[11.5px]">
                        <span className="font-medium text-zinc-300">{t("Thinking Effort")}</span>
                        <span className="font-mono text-[11px] text-zinc-400">
                          {resolvedSupportsEffort ? effortLabel(displayedScopeThinking) : t("Fixed")}
                        </span>
                      </div>
                      {resolvedSupportsEffort && resolvedEffortLevels.length > 0 ? (
                        <div className="flex flex-wrap items-center gap-1 rounded-xl border border-white/[0.08] bg-zinc-900 p-1">
                          {resolvedEffortLevels.map((lvl) => (
                            <button
                              key={lvl}
                              type="button"
                              aria-pressed={displayedScopeThinking === lvl}
                              title={effortHint(lvl)}
                              onClick={() => handleEffortPick(lvl)}
                              className="flex-1 rounded-lg py-1.5 text-[11.5px] text-zinc-400 hover:text-zinc-200 aria-pressed:bg-white/[0.13] aria-pressed:text-white transition-colors cursor-pointer"
                            >
                              {effortLabel(lvl)}
                            </button>
                          ))}
                        </div>
                      ) : (
                        <div className="rounded-lg border border-white/[0.06] bg-zinc-900/60 px-3 py-2 text-[11.5px] text-zinc-500">
                          {t("Fixed")}
                        </div>
                      )}
                    </div>
                  </div>

                  {!isRemoteClient && (modelAgentTab === "main" || modelAgentTab === "ucode") && (
                    <div className="space-y-2 rounded-xl border border-white/[0.08] bg-white/[0.02] p-3.5">
                      <label className="flex flex-wrap items-center justify-between gap-2 text-[12px] font-medium text-zinc-200">
                        {t("Image generation")}
                        <span className="relative">
                          <select aria-describedby="image-provider-hint" value={imageProvider}
                            onChange={event => setImageProvider(event.target.value as ImageProvider)}
                            className="cursor-pointer appearance-none rounded-lg border border-white/[0.09] bg-zinc-900 py-1.5 pl-3 pr-8 text-[12px] text-zinc-200 focus-visible:outline focus-visible:outline-blue-500/50">
                            {IMAGE_PROVIDERS.map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}
                          </select>
                          <CaretDown className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400" size={12} />
                        </span>
                      </label>
                      <p id="image-provider-hint" className="text-[11.5px] leading-relaxed text-zinc-500">
                        {imageProviderHint(imageProvider, effectiveProv)}
                      </p>
                    </div>
                  )}

                  {effectiveProv === "custom" && (
                    <div className="space-y-3 rounded-xl border border-white/[0.08] bg-white/[0.02] p-3.5">
                      <div className="space-y-1">
                        <label className="block text-[11.5px] font-medium text-zinc-300">
                          {t("Custom Base URL")}
                        </label>
                        <input
                          type="text"
                          value={baseUrl}
                          onChange={(e) => setBaseUrl(e.target.value)}
                          placeholder="https://api.example.com/v1"
                          className="w-full rounded-lg border border-white/[0.09] bg-zinc-900 px-3 py-1.5 font-mono text-[12px] text-zinc-100 focus:border-blue-500/50 focus:outline-none"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="block text-[11.5px] font-medium text-zinc-300">
                          {t("API Key (stored locally, never returned in snapshots)")}
                        </label>
                        <input
                          type="password"
                          value={apiKey}
                          onChange={(e) => setApiKey(e.target.value)}
                          placeholder="sk-..."
                          className="w-full rounded-lg border border-white/[0.09] bg-zinc-900 px-3 py-1.5 font-mono text-[12px] text-zinc-100 focus:border-blue-500/50 focus:outline-none"
                        />
                      </div>
                    </div>
                  )}
                </>
              );
            })()}

            {activeTab === "engines" && (() => {
              const builtinWorkerOptions: Array<{ id: string; label: string; badge?: string; ready: boolean }> = [
                {
                  id: "codex",
                  label: "Codex",
                  ready: (state.onboardingProbe?.primary_engines.find((e) => e.workerId === "codex" || e.id === "codex-cli")?.status ?? "ready") === "ready",
                },
                {
                  id: "claude",
                  label: "Claude Code",
                  ready: (state.onboardingProbe?.primary_engines.find((e) => e.workerId === "claude" || e.id === "claude-cli")?.status ?? "ready") === "ready",
                },
                {
                  id: "ucode",
                  label: "ucode",
                  ready: true,
                },
                {
                  id: "agy",
                  label: "Antigravity",
                  ready: (state.onboardingProbe?.primary_engines.find((e) => e.workerId === "agy" || e.id === "agy-cli")?.status ?? "ready") === "ready",
                },
              ];
              const seenIds = new Set(builtinWorkerOptions.map((item) => item.id));
              const acpWorkerOptions: Array<{ id: string; label: string; badge?: string; ready: boolean }> = [];
              for (const eng of state.engineCatalog) {
                if (eng.kind !== "acp") continue;
                if (!eng.available && defaultWorkerAgent !== eng.agentType) continue;
                if (seenIds.has(eng.agentType)) continue;
                seenIds.add(eng.agentType);
                acpWorkerOptions.push({
                  id: eng.agentType,
                  label: eng.label.replace(/\s*\(ACP\)$/i, ""),
                  badge: "ACP",
                  ready: Boolean(eng.available),
                });
              }
              for (const item of customAcp) {
                const agentType = `acp:${item.id}`;
                if (seenIds.has(agentType)) continue;
                seenIds.add(agentType);
                acpWorkerOptions.push({
                  id: agentType,
                  label: (item.label || item.id).replace(/\s*\(ACP\)$/i, ""),
                  badge: "ACP",
                  ready: true,
                });
              }
              if (defaultWorkerAgent && !seenIds.has(defaultWorkerAgent)) {
                acpWorkerOptions.push({
                  id: defaultWorkerAgent,
                  label: defaultWorkerAgent,
                  badge: defaultWorkerAgent.startsWith("acp:") ? "ACP" : undefined,
                  ready: false,
                });
              }
              const workerEngineChoices = [...builtinWorkerOptions, ...acpWorkerOptions];
              const selectedChoice = workerEngineChoices.find((item) => item.id === defaultWorkerAgent);

              return (
              <>
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <div className="text-[12px] font-medium text-zinc-200">{t("Primary Engines & Auth")}</div>
                    <button
                      type="button"
                      disabled={probingAuth}
                      onClick={() => void refreshAuthProbe()}
                      className="inline-flex items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.03] px-2 py-0.5 text-[11px] text-zinc-300 hover:bg-white/[0.08] cursor-pointer"
                    >
                      <ArrowsClockwise size={11} className={probingAuth ? "animate-spin" : ""} />
                      <span>{t("Re-check")}</span>
                    </button>
                  </div>
                  <div className="divide-y divide-white/[0.06] rounded-xl border border-white/[0.07] bg-white/[0.02]">
                    {(state.onboardingProbe?.primary_engines || []).length > 0
                      ? [
                          ...state.onboardingProbe!.primary_engines,
                          {
                            id: "ucode",
                            workerId: "ucode",
                            label: "ucode",
                            kind: "native" as const,
                            installed: true,
                            authenticated: true,
                            status: "ready" as const,
                            detail: t("ufoo Native Coding Engine (uses configured provider)"),
                          },
                        ].map((eng) => {
                          const workerKey = eng.workerId || eng.id;
                          const isDefaultWorker = defaultWorkerAgent === workerKey;
                          return (
                          <div key={eng.id} className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-[12px]">
                            <div className="flex items-center gap-2.5 min-w-0">
                              <BrandIcon brand={eng.id} size={16} />
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span className="font-medium text-zinc-100">{eng.label}</span>
                                  {isDefaultWorker && (
                                    <span className={badgeClass({ tone: "accent", size: "sm" })}>
                                      {t("Default")}
                                    </span>
                                  )}
                                </div>
                                <div className="text-[11px] text-zinc-500 truncate">{eng.detail}</div>
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {!isDefaultWorker && (
                                <button
                                  type="button"
                                  onClick={() => setDefaultWorkerAgent(workerKey)}
                                  className="shrink-0 whitespace-nowrap rounded-md border border-white/[0.08] bg-white/[0.03] px-2 py-0.5 text-[10.5px] text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100 cursor-pointer"
                                >
                                  {t("Set default")}
                                </button>
                              )}
                              {eng.status === "needs_auth" && eng.loginCommand && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    void ufooBridge.sendCommand("onboarding.open_login", { engine: eng.id })
                                  }
                                  className="shrink-0 whitespace-nowrap rounded-md bg-amber-500/20 border border-amber-400/30 px-2 py-0.5 text-[10.5px] text-ui-amber-200 hover:bg-amber-500/30 cursor-pointer"
                                >
                                  {t("Sign in")}
                                </button>
                              )}
                              <span
                                className={badgeClass({
                                  tone:
                                    eng.status === "ready"
                                      ? "success"
                                      : eng.status === "needs_auth"
                                      ? "warning"
                                      : "muted",
                                  size: "md",
                                })}
                              >
                                {eng.status === "ready" ? t("Ready") : eng.status === "needs_auth" ? t("Needs Login") : t("Missing")}
                              </span>
                            </div>
                          </div>
                        );
                        })
                      : state.engineCatalog
                          .filter((e) => e.kind !== "acp")
                          .map((eng) => {
                            const isDefaultWorker = defaultWorkerAgent === eng.agentType;
                            return (
                            <div key={eng.id} className="flex items-center justify-between px-3.5 py-2.5 text-[12px]">
                              <div className="flex items-center gap-2.5 min-w-0">
                                <BrandIcon brand={eng.id} size={16} />
                                <div className="min-w-0">
                                  <div className="flex items-center gap-1.5">
                                    <span className="font-medium text-zinc-100">{eng.label}</span>
                                    {isDefaultWorker && (
                                      <span className={badgeClass({ tone: "accent", size: "sm" })}>
                                        {t("Default")}
                                      </span>
                                    )}
                                  </div>
                                  <div className="text-[11px] text-zinc-500">{eng.description}</div>
                                </div>
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0">
                                {!isDefaultWorker && (
                                  <button
                                    type="button"
                                    onClick={() => setDefaultWorkerAgent(eng.agentType)}
                                    className="shrink-0 whitespace-nowrap rounded-md border border-white/[0.08] bg-white/[0.03] px-2 py-0.5 text-[10.5px] text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100 cursor-pointer"
                                  >
                                    {t("Set default")}
                                  </button>
                                )}
                                <span className={badgeClass({ tone: "success", size: "md" })}>
                                  {eng.kind.toUpperCase()} {t("· Ready")} </span>
                              </div>
                            </div>
                          );
                          })}
                  </div>
                </div>

                <div className="space-y-2.5 rounded-xl border border-white/[0.08] bg-white/[0.02] p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="text-[12px] font-medium text-zinc-100">{t("Default Worker Engine")}</div>
                      <p className="mt-0.5 text-[11px] text-zinc-500">
                        {t("Used when delegating tasks, launching group auto members, or starting workers without specifying an engine. Independent of the main agent's model provider.")}
                      </p>
                    </div>
                    <span className={badgeClass({ tone: "neutral", size: "md", mono: true })}>
                      {defaultWorkerAgent}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 pt-0.5">
                    {workerEngineChoices.map((choice) => {
                      const selected = defaultWorkerAgent === choice.id;
                      return (
                        <button
                          key={choice.id}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => setDefaultWorkerAgent(choice.id)}
                          className={`flex items-center justify-between gap-1.5 rounded-lg border px-2.5 py-2 text-left text-[11.5px] transition-colors cursor-pointer ${
                            selected
                              ? "border-blue-500/50 bg-blue-500/15 text-white"
                              : "border-white/[0.07] bg-zinc-900/70 text-zinc-300 hover:border-white/[0.15] hover:bg-white/[0.05] hover:text-zinc-100"
                          }`}
                        >
                          <span className="flex items-center gap-2 min-w-0">
                            <BrandIcon brand={choice.id} size={14} />
                            <span className="truncate font-medium">{choice.label}</span>
                          </span>
                          {choice.badge && (
                            <span className={badgeClass({ tone: "muted", size: "xs", mono: true })}>
                              {choice.badge}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                  {selectedChoice && !selectedChoice.ready && (
                    <p className="text-[11px] text-ui-amber-300">
                      {t("Selected engine is not signed in or installed yet. Sign in before launching workers with it.")}
                    </p>
                  )}
                </div>

                <div className="space-y-2">
                  <div className="text-[12px] font-medium text-zinc-200">{t("Detected ACP Extensions")}</div>
                  <div className="divide-y divide-white/[0.06] rounded-xl border border-white/[0.07] bg-white/[0.02]">
                    {state.engineCatalog
                      .filter((e) => e.kind === "acp")
                      .map((eng) => {
                        const isDefaultWorker = defaultWorkerAgent === eng.agentType;
                        return (
                        <div key={eng.id} className="flex items-center justify-between px-3.5 py-2 text-[12px]">
                          <div className="flex items-center gap-2.5 min-w-0">
                            <BrandIcon brand={eng.id} size={16} />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="font-medium text-zinc-200 truncate">{eng.label}</span>
                                {isDefaultWorker && (
                                  <span className={badgeClass({ tone: "accent", size: "sm" })}>
                                    {t("Default")}
                                  </span>
                                )}
                              </div>
                              <div className="font-mono text-[10.5px] text-zinc-500 truncate">
                                {eng.command || eng.agentType}
                              </div>
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {eng.available && !isDefaultWorker && (
                              <button
                                type="button"
                                onClick={() => setDefaultWorkerAgent(eng.agentType)}
                                className="shrink-0 whitespace-nowrap rounded-md border border-white/[0.08] bg-white/[0.03] px-2 py-0.5 text-[10.5px] text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100 cursor-pointer"
                              >
                                {t("Set default")}
                              </button>
                            )}
                            <span
                              className={badgeClass({
                                tone: eng.available ? "success" : "muted",
                                size: "md",
                              })}
                            >
                              {eng.available ? t("Ready") : t("Not installed")}
                            </span>
                          </div>
                        </div>
                      );
                      })}
                  </div>
                </div>

                <div className="space-y-2 rounded-xl border border-white/[0.07] bg-white/[0.02] p-3.5">
                  <div className="text-[12px] font-medium text-zinc-200">{t("Custom ACP Agents")}</div>
                  {customAcp.length > 0 && (
                    <div className="space-y-1.5">
                      {customAcp.map((item) => {
                        const acpKey = `acp:${item.id}`;
                        const isDefaultWorker = defaultWorkerAgent === acpKey;
                        return (
                        <div
                          key={item.id}
                          className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-zinc-900/70 px-2.5 py-1.5 text-[11.5px]"
                        >
                          <div className="flex items-center gap-1.5 min-w-0 font-mono text-zinc-200 truncate">
                            <span className="text-ui-blue-300">{acpKey}</span> → {item.command}{" "}
                            {(item.args || []).join(" ")}
                            {isDefaultWorker && (
                              <span className={badgeClass({ tone: "accent", size: "sm" })}>
                                {t("Default")}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            {!isDefaultWorker && (
                              <button
                                type="button"
                                onClick={() => setDefaultWorkerAgent(acpKey)}
                                className="rounded border border-white/[0.08] bg-white/[0.03] px-1.5 py-0.5 text-[10px] text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100 cursor-pointer"
                              >
                                {t("Set default")}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                setCustomAcp((prev) => prev.filter((x) => x.id !== item.id));
                                if (defaultWorkerAgent === acpKey) setDefaultWorkerAgent("codex");
                              }}
                              title={t("Remove custom ACP agent")}
                              className="text-zinc-500 hover:text-ui-rose-300 cursor-pointer"
                            >
                              <Trash size={13} />
                            </button>
                          </div>
                        </div>
                      );
                      })}
                    </div>
                  )}
                  <div className="grid grid-cols-12 gap-2 pt-1">
                    <input
                      type="text"
                      value={newAcpId}
                      onChange={(e) => setNewAcpId(e.target.value)}
                      placeholder={t("id (e.g. mybot)")}
                      className="col-span-3 rounded-lg border border-white/[0.08] bg-zinc-900 px-2.5 py-1.5 font-mono text-[11.5px] text-zinc-100 placeholder:text-zinc-500 focus:border-blue-500/50 focus:outline-none"
                    />
                    <input
                      type="text"
                      value={newAcpCmd}
                      onChange={(e) => setNewAcpCmd(e.target.value)}
                      placeholder={t("binary path or command")}
                      className="col-span-5 rounded-lg border border-white/[0.08] bg-zinc-900 px-2.5 py-1.5 font-mono text-[11.5px] text-zinc-100 placeholder:text-zinc-500 focus:border-blue-500/50 focus:outline-none"
                    />
                    <input
                      type="text"
                      value={newAcpArgs}
                      onChange={(e) => setNewAcpArgs(e.target.value)}
                      placeholder={t("args")}
                      className="col-span-3 rounded-lg border border-white/[0.08] bg-zinc-900 px-2.5 py-1.5 font-mono text-[11.5px] text-zinc-100 placeholder:text-zinc-500 focus:border-blue-500/50 focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={handleAddCustomAcp}
                      title={t("Add ACP agent")}
                      className="col-span-1 flex items-center justify-center rounded-lg bg-white/[0.08] text-zinc-200 hover:bg-blue-600 hover:text-[#fff] transition-colors cursor-pointer"
                    >
                      <Plus size={14} weight="bold" />
                    </button>
                  </div>
                </div>
              </>
              );
            })()}

            {activeTab === "plugins" && <PluginsSettingsPanel key={`${state.scope}:${state.activeRoot}`} />}

            {activeTab === "safety" && (
              <>
                {!isRemoteClient && (
                  <SegmentedSetting<ReviewMode>
                    label={t("Change reviews")}
                    value={reviewMode}
                    options={[
                      { id: "automatic", label: "Fully automatic" },
                      { id: "ask", label: "Ask when needed" },
                      { id: "manual", label: "Manual" },
                    ]}
                    description={t(reviewMode === "automatic" ? "Review, repair and commit matched changes. Skip uncertain or sensitive changes."
                      : reviewMode === "manual" ? "Choose the scope and confirm the reviewed changes before committing."
                        : "Ask only which tasks to include. Block sensitive and inseparable changes automatically.")}
                    onChange={setReviewMode}
                  />
                )}
                <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-3.5 space-y-1 text-[11.5px] text-zinc-400">
                  <div className="font-medium text-zinc-200">{t("Shared workspace")}</div>
                  <p className="leading-relaxed">
                    {t("Agents and groups share the project files by default. A separate Git worktree must be created explicitly. Agents with sufficient permissions can access other linked worktrees.")}
                  </p>
                </div>

                <SegmentedSetting
                  label={t("Default Permission Policy")}
                  description={t("Applies to the main agent and new workers. Existing workers have separate settings. SDK options can override these defaults.")}
                  value={permissionMode}
                  options={PERMISSION_MODES}
                  onChange={setPermissionModeState}
                />

                <dl className="divide-y divide-white/[0.06] text-[12px]">
                  {Object.entries(enginePolicies).map(([engine, modes]) => (
                    <div key={engine} className="flex gap-3 py-2">
                      <dt className="w-24 shrink-0 font-medium text-zinc-200">{engine}</dt>
                      <dd className="leading-relaxed text-zinc-400">{t(modes[permissionMode])}</dd>
                    </div>
                  ))}
                </dl>
              </>
            )}

            {activeTab === "remote" && (() => {
              const sessionInfo = ufooBridge.getRemoteSessionInfo();
              if (isRemoteClient) {
                const isP2p = state.transportMode === "remote-p2p";
                return (
                  <>
                    <div className="rounded-xl border border-white/[0.08] bg-white/[0.025] p-4 space-y-3.5">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-white/[0.08] bg-white/[0.04] text-zinc-200">
                            <ShieldCheck size={18} weight="duotone" />
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="truncate text-[13.5px] font-semibold text-zinc-100">
                                {state.remoteDeviceName || sessionInfo?.deviceName || "Paired Host"}
                              </span>
                              <span
                                className={badgeClass({
                                  tone: isP2p ? "success" : "accent",
                                  size: "sm",
                                  mono: true,
                                })}
                              >
                                {isP2p ? "P2P E2EE" : t("Relay E2EE")}
                              </span>
                            </div>
                            <div className="mt-0.5 text-[11.5px] text-zinc-500">
                              {state.connectionState === "connected"
                                ? t("End-to-end encrypted session active")
                                : state.connectionState === "reconnecting"
                                ? t("Reconnecting to host…")
                                : t("Disconnected")}
                            </div>
                          </div>
                        </div>
                      </div>

                      <div className="space-y-2 rounded-lg border border-white/[0.06] bg-zinc-950/90 p-3 text-[11.5px]">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-zinc-500">{t("Host Fingerprint")}</span>
                          <button
                            type="button"
                            onClick={() =>
                              void handleCopySnippet(
                                state.remoteHostFingerprint || sessionInfo?.hostFingerprint || ""
                              )
                            }
                            className="inline-flex items-center gap-1.5 font-mono text-[11px] text-zinc-200 hover:text-white cursor-pointer"
                          >
                            <span>{state.remoteHostFingerprint || sessionInfo?.hostFingerprint || "—"}</span>
                            <Copy size={11} className="text-zinc-500" />
                          </button>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-zinc-500">{t("Host Device ID")}</span>
                          <span className="truncate font-mono text-[11px] text-zinc-400">
                            {state.remoteDeviceId || sessionInfo?.deviceId || "—"}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-zinc-500">{t("Relay Endpoint")}</span>
                          <span className="truncate font-mono text-[11px] text-zinc-400 max-w-[260px]">
                            {state.remoteRelayUrl || sessionInfo?.relayUrl || "—"}
                          </span>
                        </div>
                        {sessionInfo?.clientLabel && (
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-zinc-500">{t("This Device")}</span>
                            <span className="truncate text-zinc-300">{sessionInfo.clientLabel}</span>
                          </div>
                        )}
                      </div>

                      <p className="text-[11px] leading-relaxed text-zinc-500">
                        {t("Protected by ECDH P-256 + HKDF-SHA256 + AES-256-GCM. Relay servers only forward opaque ciphertext and cannot inspect transcripts or approvals.")}
                      </p>

                      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                        {state.connectionState !== "connected" && (
                          <button
                            type="button"
                            onClick={() => {
                              void ufooBridge.reconnectRemote().catch((err) => {
                                notifyToast(err instanceof Error ? err.message : String(err));
                              });
                            }}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.1] bg-white/[0.06] px-3 py-1.5 text-[12px] font-medium text-zinc-100 hover:bg-white/[0.12] transition-colors cursor-pointer"
                          >
                            <ArrowsClockwise size={13} />
                            <span>{t("Reconnect")}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={handleUnpairRemoteClient}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/35 bg-rose-500/15 px-3.5 py-1.5 text-[12px] font-medium text-ui-rose-200 hover:bg-rose-500/25 transition-colors cursor-pointer"
                        >
                          <SignOut size={13} />
                          <span>{t("Disconnect / Unpair")}</span>
                        </button>
                      </div>
                    </div>
                  </>
                );
              }

              const statusBadge: { label: string; tone: BadgeTone } = (() => {
                const st = remoteStatus?.state || "disabled";
                if (st === "connected") {
                  return { label: "Connected", tone: "success" };
                }
                if (st === "connecting" || st === "reconnecting") {
                  return { label: st === "connecting" ? t("Connecting…") : t("Reconnecting…"), tone: "warning" };
                }
                if (st === "error") {
                  return { label: "Error", tone: "danger" };
                }
                return { label: "Disabled", tone: "muted" };
              })();

              const ticketExpiryMs = pairTicket ? Math.max(0, Date.parse(pairTicket.expires_at) - nowTick) : 0;
              const ticketExpired = Boolean(pairTicket && ticketExpiryMs <= 0);
              const ticketQrSrc = pairTicket
                ? pairTicket.qr_data_url ||
                  (pairTicket.qr_svg
                    ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(pairTicket.qr_svg)}`
                    : "")
                : "";

              return (
                <>
                  {/* Host Identity & Toggle Card */}
                  <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-4 space-y-3.5">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[13px] font-semibold text-zinc-100">
                            {remoteStatus?.device_name || t("This Mac")}
                          </span>
                          <span
                            className={badgeClass({ tone: statusBadge.tone, size: "md", className: "gap-1.5" })}
                          >
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${
                                remoteStatus?.state === "connected"
                                  ? "bg-emerald-400"
                                  : remoteStatus?.state === "connecting" || remoteStatus?.state === "reconnecting"
                                  ? "bg-amber-400 animate-pulse"
                                  : remoteStatus?.state === "error"
                                  ? "bg-rose-400"
                                  : "bg-zinc-500"
                              }`}
                            />
                            {t(statusBadge.label)}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-500">
                          <span className="font-mono truncate max-w-[200px]">
                            ID: {remoteStatus?.device_id || "—"}
                          </span>
                          {remoteStatus?.fingerprint && (
                            <button
                              type="button"
                              onClick={() => void handleCopySnippet(remoteStatus.fingerprint)}
                              title={t("Copy host key fingerprint")}
                              className="inline-flex items-center gap-1 font-mono text-zinc-300 hover:text-white cursor-pointer"
                            >
                              <span>{t("FP:")} {remoteStatus.fingerprint}</span>
                              {copiedCmd === remoteStatus.fingerprint ? (
                                <Check size={11} className="text-ui-emerald-400" />
                              ) : (
                                <Copy size={11} className="text-zinc-500" />
                              )}
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={remoteLoading || remoteBusy}
                          onClick={() => void refreshRemoteData(false)}
                          title={t("Refresh remote status")}
                          className="flex h-7 w-7 items-center justify-center rounded-lg border border-white/[0.08] bg-white/[0.04] text-zinc-400 hover:bg-white/[0.09] hover:text-zinc-100 disabled:opacity-50 transition-colors cursor-pointer"
                        >
                          <ArrowsClockwise size={13} className={remoteLoading ? "animate-spin" : ""} />
                        </button>
                        <button
                          type="button"
                          disabled={remoteBusy}
                          onClick={() => void handleToggleRemoteAccess()}
                          className={`rounded-lg border px-3 py-1 text-[11.5px] font-medium transition-colors disabled:opacity-50 cursor-pointer ${
                            remoteStatus?.enabled
                              ? "border-white/[0.12] bg-white/[0.07] text-zinc-200 hover:bg-rose-500/20 hover:border-rose-500/35 hover:text-ui-rose-200"
                              : "border-blue-500/40 bg-blue-600 text-[#fff] hover:bg-blue-500"
                          }`}
                        >
                          {remoteBusy
                            ? t("Working…")
                            : remoteStatus?.enabled
                            ? t("Disable")
                            : t("Enable Remote Access")}
                        </button>
                      </div>
                    </div>

                    {remoteStatus?.remote_url && (
                      <div className="flex items-center justify-between gap-2 rounded-lg border border-blue-400/20 bg-blue-500/[0.06] px-3 py-2">
                        <div className="min-w-0">
                          <div className="text-[10px] font-medium uppercase tracking-wider text-ui-blue-300/80">
                            {t("Personal Remote Web URL")}
                          </div>
                          <div className="truncate font-mono text-[11.5px] text-zinc-100">
                            {remoteStatus.remote_url}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleCopySnippet(remoteStatus.remote_url || "")}
                          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-white/[0.1] bg-white/[0.05] px-2.5 py-1 text-[11px] font-medium text-zinc-200 hover:bg-white/[0.1] transition-colors cursor-pointer"
                        >
                          {copiedCmd === remoteStatus.remote_url ? (
                            <Check size={12} className="text-ui-emerald-400" />
                          ) : (
                            <Copy size={12} />
                          )}
                          <span>{copiedCmd === remoteStatus.remote_url ? t("Copied") : t("Copy URL")}</span>
                        </button>
                      </div>
                    )}

                    {remoteStatus?.last_error && (
                      <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11.5px] text-ui-rose-200">
                        {remoteStatus.last_error}
                      </div>
                    )}

                    {/* Relay Configuration Fields */}
                    <div className="space-y-2.5 border-t border-white/[0.06] pt-3">
                      <div className="space-y-1">
                        <label className="block text-[11.5px] font-medium text-zinc-300">
                          {t("Relay URL")}
                        </label>
                        <input
                          type="text"
                          value={remoteRelayUrl}
                          onChange={(e) => {
                            setRemoteRelayUrl(e.target.value);
                            setRemoteConfigDirty(true);
                          }}
                          placeholder="wss://online.ufoo.dev/ufoo/online"
                          className="w-full rounded-lg border border-white/[0.09] bg-zinc-900 px-3 py-1.5 font-mono text-[12px] text-zinc-100 placeholder:text-zinc-600 focus:border-blue-500/50 focus:outline-none"
                        />
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div className="space-y-1">
                          <label className="block text-[11.5px] font-medium text-zinc-300">
                            {t("Web Client Base URL")} <span className="text-zinc-500 font-normal">{t("(optional)")}</span>
                          </label>
                          <input
                            type="text"
                            value={remoteWebBaseUrl}
                            onChange={(e) => {
                              setRemoteWebBaseUrl(e.target.value);
                              setRemoteConfigDirty(true);
                            }}
                            placeholder="https://online.ufoo.dev"
                            className="w-full rounded-lg border border-white/[0.09] bg-zinc-900 px-3 py-1.5 font-mono text-[11.5px] text-zinc-100 placeholder:text-zinc-600 focus:border-blue-500/50 focus:outline-none"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="block text-[11.5px] font-medium text-zinc-300">
                            {t("Relay Auth Token")} <span className="text-zinc-500 font-normal">{t("(optional)")}</span>
                          </label>
                          <input
                            type="password"
                            value={remoteAuthToken}
                            onChange={(e) => {
                              setRemoteAuthToken(e.target.value);
                              setRemoteConfigDirty(true);
                            }}
                            placeholder={remoteStatus?.has_auth_token ? t("•••••••• (configured)") : t("Bearer token if required")}
                            className="w-full rounded-lg border border-white/[0.09] bg-zinc-900 px-3 py-1.5 font-mono text-[11.5px] text-zinc-100 placeholder:text-zinc-600 focus:border-blue-500/50 focus:outline-none"
                          />
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                        <label className="inline-flex items-center gap-2 text-[11.5px] text-zinc-400 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={remoteAllowInsecureWs}
                            onChange={(e) => {
                              setRemoteAllowInsecureWs(e.target.checked);
                              setRemoteConfigDirty(true);
                            }}
                            className="h-3.5 w-3.5 rounded border-white/20 bg-zinc-900 accent-blue-500"
                          />
                          <span>{t("Allow insecure")} <code className="font-mono text-zinc-300">ws://</code> {t("(self-hosted LAN relay)")}</span>
                        </label>

                        {remoteConfigDirty && (
                          <button
                            type="button"
                            disabled={remoteBusy}
                            onClick={() => void handleApplyRemoteConfig()}
                            className="rounded-lg bg-blue-600 px-3 py-1 text-[11.5px] font-medium text-[#fff] hover:bg-blue-500 disabled:opacity-50 transition-colors cursor-pointer"
                          >
                            {remoteBusy ? t("Applying…") : t("Apply & Connect")}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Pair New Device Card */}
                  <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-4 space-y-3.5">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-[12.5px] font-semibold text-zinc-100">
                          <QrCode size={15} className="text-zinc-400" />
                          <span>{t("Pair New Device")}</span>
                        </div>
                        <p className="mt-0.5 text-[11.5px] text-zinc-500">
                          {t("Generate a short-lived one-time QR & pairing code for your phone or remote browser.")}
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={pairCreating || remoteBusy}
                        onClick={() => void handleCreatePairTicket()}
                        className="shrink-0 rounded-lg border border-blue-500/40 bg-blue-600/90 px-3 py-1.5 text-[12px] font-medium text-[#fff] hover:bg-blue-500 disabled:opacity-50 transition-colors cursor-pointer"
                      >
                        {pairCreating
                          ? t("Generating…")
                          : pairTicket
                          ? t("Regenerate QR")
                          : t("Generate Pairing QR & Code")}
                      </button>
                    </div>

                    {pairTicket && (
                      <div className="flex flex-col sm:flex-row items-center sm:items-start gap-4 rounded-xl border border-white/[0.08] bg-zinc-950/90 p-3.5">
                        {ticketQrSrc && (
                          <div className="shrink-0 rounded-xl bg-[#fff] p-2.5 shadow-md">
                            <img
                              src={ticketQrSrc}
                              alt="Device Pairing QR Code"
                              className={`h-36 w-36 block ${ticketExpired ? "opacity-30 grayscale" : ""}`}
                            />
                          </div>
                        )}
                        <div className="min-w-0 flex-1 w-full space-y-2.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                              {t("One-Time Pairing Code")}
                            </span>
                            <span
                              className={badgeClass({
                                tone: ticketExpired ? "danger" : "warning",
                                size: "md",
                                mono: true,
                              })}
                            >
                              {ticketExpired ? t("Expired") : `Expires in ${formatCountdown(ticketExpiryMs)}`}
                            </span>
                          </div>

                          <div className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.08] bg-zinc-900 px-3 py-2">
                            <span className="font-mono text-[20px] font-semibold tracking-[0.18em] text-white selectable-text">
                              {pairTicket.pair_code}
                            </span>
                            <button
                              type="button"
                              onClick={() => void handleCopySnippet(pairTicket.pair_code)}
                              className="inline-flex items-center gap-1 rounded-md border border-white/[0.09] bg-white/[0.05] px-2.5 py-1 text-[11px] text-zinc-200 hover:bg-white/[0.1] cursor-pointer"
                            >
                              {copiedCmd === pairTicket.pair_code ? (
                                <>
                                  <Check size={12} className="text-ui-emerald-400" />
                                  <span>{t("Copied")}</span>
                                </>
                              ) : (
                                <>
                                  <Copy size={12} />
                                  <span>{t("Copy")}</span>
                                </>
                              )}
                            </button>
                          </div>

                          <div className="space-y-1">
                            <div className="text-[11px] text-zinc-500">{t("Direct Pair Link")}</div>
                            <div className="flex items-center gap-1.5">
                              <input
                                type="text"
                                readOnly
                                value={pairTicket.deep_url}
                                onFocus={(e) => e.currentTarget.select()}
                                className="min-w-0 flex-1 rounded-lg border border-white/[0.07] bg-black/40 px-2.5 py-1.5 font-mono text-[11px] text-zinc-400 focus:outline-none"
                              />
                              <button
                                type="button"
                                onClick={() => void handleCopySnippet(pairTicket.deep_url)}
                                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/[0.09] bg-white/[0.05] px-2.5 py-1.5 text-[11px] text-zinc-200 hover:bg-white/[0.1] cursor-pointer"
                              >
                                <Link size={12} />
                                <span>{copiedCmd === pairTicket.deep_url ? t("Copied") : t("Copy Link")}</span>
                              </button>
                            </div>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Paired Devices List */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2 text-[12px] font-medium text-zinc-200">
                        <DeviceMobile size={14} className="text-zinc-400" />
                        <span>{t("Paired Devices")}</span>
                        <span className={badgeClass({ tone: "neutral", size: "sm", shape: "pill", mono: true })}>
                          {remoteDevices.length}
                        </span>
                      </div>
                    </div>

                    {remoteDevices.length === 0 ? (
                      <div className="rounded-xl border border-white/[0.07] bg-white/[0.015] px-4 py-6 text-center text-[12px] text-zinc-500">
                        {t("No paired devices yet. Generate a QR code above to connect your phone or browser.")}
                      </div>
                    ) : (
                      <div className="divide-y divide-white/[0.06] rounded-xl border border-white/[0.07] bg-white/[0.02]">
                        {remoteDevices.map((dev) => (
                          <div
                            key={dev.client_id}
                            className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 text-[12px]"
                          >
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex items-center gap-2">
                                <span className="truncate font-medium text-zinc-100">{dev.label}</span>
                                {dev.connected ? (
                                  <span
                                    className={badgeClass({
                                      tone: dev.transport === "p2p" ? "success" : "accent",
                                      size: "sm",
                                      mono: true,
                                    })}
                                  >
                                    {t("Online ·")} {dev.transport === "p2p" ? "P2P" : t("Relay")}
                                  </span>
                                ) : (
                                  <span className={badgeClass({ tone: "muted", size: "sm", mono: true })}>
                                    {t("Offline")}
                                  </span>
                                )}
                              </div>
                              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[10.5px] text-zinc-500">
                                <span>{dev.fingerprint}</span>
                                <span>·</span>
                                <span className="truncate max-w-[140px]">{dev.client_id}</span>
                                <span>·</span>
                                <span className="font-sans">
                                  {t("Paired")} {formatShortTimestamp(dev.paired_at)} {t("· Seen")} {formatShortTimestamp(dev.last_seen)}
                                </span>
                              </div>
                            </div>
                            <button
                              type="button"
                              disabled={revokingId === dev.client_id}
                              onClick={() => void handleRevokeDevice(dev.client_id, dev.label)}
                              className="shrink-0 rounded-lg border border-rose-500/25 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-ui-rose-300 hover:bg-rose-500/20 disabled:opacity-40 transition-colors cursor-pointer"
                            >
                              {revokingId === dev.client_id ? t("Revoking…") : t("Revoke")}
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              );
            })()}

            {activeTab === "cli" && (
              <>
                <MacPermissions />
                <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-4 space-y-3">
                  <div className="flex items-start justify-between gap-4">
                    <div className="space-y-0.5 min-w-0">
                      <div className="flex items-center gap-2 text-[12.5px] font-medium text-zinc-100">
                        <span>{t("GlobalDaemon Supervisor")}</span>
                        {daemonStatus && (
                          <span
                            className={badgeClass({
                              tone: daemonStatus.launchd.loaded ? "success" : "muted",
                              size: "md",
                            })}
                          >
                            {daemonStatus.launchd.loaded ? t("launchd active") : t("Unmanaged")}
                          </span>
                        )}
                      </div>
                      <div className="text-[11.5px] text-zinc-500 leading-relaxed">
                        {t("Keeps")} <span className="font-mono text-zinc-300">~/.ufoo/run/ufoo.sock</span> {t("supervised via macOS LaunchAgent (")}<span className="font-mono text-zinc-300">dev.ufoo.daemon</span>{t(") so crashes and restarts heal automatically.")} </div>
                    </div>
                    <button
                      type="button"
                      disabled={daemonBusy}
                      onClick={() => void refreshDaemonStatus()}
                      title={t("Refresh daemon status")}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-white/[0.08] bg-white/[0.04] text-zinc-400 hover:bg-white/[0.09] hover:text-zinc-100 disabled:opacity-50 transition-colors cursor-pointer"
                    >
                      <ArrowsClockwise size={13} className={daemonBusy ? "animate-spin" : ""} />
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-zinc-950/90 px-3 py-2 text-[11.5px]">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                          daemonStatus?.daemon_running
                            ? "bg-emerald-400"
                            : "bg-amber-400"
                        }`}
                      />
                      <span className="text-zinc-300 truncate">
                        {daemonStatus
                          ? daemonStatus.daemon_running
                            ? `Running${daemonStatus.daemon_pid ? ` · PID ${daemonStatus.daemon_pid}` : ""}`
                            : t("Stopped")
                          : t("Checking daemon…")}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      {daemonStatus?.supported && (
                        <button
                          type="button"
                          disabled={daemonBusy}
                          onClick={() => void handleToggleLaunchd()}
                          className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-50 cursor-pointer ${
                            daemonStatus.launchd.loaded
                              ? "border-white/[0.1] bg-white/[0.05] text-zinc-300 hover:bg-white/[0.1]"
                              : "border-blue-500/40 bg-blue-600/90 text-[#fff] hover:bg-blue-500"
                          }`}
                        >
                          {daemonStatus.launchd.loaded ? t("Disable LaunchAgent") : t("Enable LaunchAgent")}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={daemonBusy}
                        onClick={() => void handleRestartDaemon()}
                        className="rounded-md border border-white/[0.1] bg-white/[0.06] px-2.5 py-1 text-[11px] font-medium text-zinc-200 hover:bg-white/[0.12] disabled:opacity-50 transition-colors cursor-pointer"
                      >
                        {t("Restart Daemon")}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-4 flex items-center justify-between gap-4">
                  <div className="space-y-0.5">
                    <div className="text-[12.5px] font-medium text-zinc-100">
                      {t("CLI Integration (")}<span className="font-mono text-zinc-300">~/.ufoo/bin</span>)
                    </div>
                    <div className="text-[11.5px] text-zinc-500">
                      {t("Link")} <span className="font-mono text-zinc-300">ufoo</span> {t("and")}{" "}
                      <span className="font-mono text-zinc-300">ucode</span> {t("to the bundled Node runtime.")} </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleInstallCli()}
                    className="shrink-0 rounded-lg border border-white/[0.1] bg-white/[0.07] px-3 py-1.5 text-[12px] font-medium text-zinc-100 hover:bg-blue-600 hover:border-blue-500 transition-colors cursor-pointer"
                  >
                    {t("Install Shims")}
                  </button>
                </div>

                <div className="space-y-2.5 rounded-xl border border-white/[0.07] bg-white/[0.02] p-4">
                  <div>
                    <div className="text-[12.5px] font-medium text-zinc-100">
                      {t("Expose ufoo as an ACP Server")}
                    </div>
                    <div className="text-[11.5px] text-zinc-500 mt-0.5">
                      {t("Connect Zed, JetBrains, Neovim, or any ACP host to ufoo:")}
                    </div>
                  </div>
                  {[
                    { label: "Project Orchestrator (ufoo-agent)", cmd: "ufoo acp" },
                    { label: "Standalone Coding Agent (ucode)", cmd: "ucode --acp" },
                  ].map(({ label, cmd }) => (
                    <div
                      key={cmd}
                      className="flex items-center justify-between rounded-lg border border-white/[0.06] bg-zinc-950/90 px-3 py-2"
                    >
                      <div>
                        <div className="text-[11px] text-zinc-500">{label}</div>
                        <code className="font-mono text-[12px] text-zinc-200">{cmd}</code>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleCopySnippet(cmd)}
                        className="rounded-md border border-white/[0.08] bg-white/[0.04] px-2.5 py-1 text-[11px] text-zinc-300 hover:bg-white/[0.1] cursor-pointer"
                      >
                        {copiedCmd === cmd ? t("Copied") : t("Copy")}
                      </button>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>

          <footer className="flex shrink-0 items-center justify-between border-t border-white/[0.06] bg-zinc-950/60 px-6 py-3">
            <div className="flex items-center gap-2 text-[11.5px] text-zinc-500">
              {hasUnsavedChanges ? (
                <>
                  <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                  <span className="text-zinc-300">{t("Unsaved changes")}</span>
                </>
              ) : (
                <span>{t("All settings up to date")}</span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => dispatch({ type: "SET_SETTINGS_MODAL", open: false })}
                className="rounded-lg px-3.5 py-1.5 text-[12.5px] text-zinc-400 hover:bg-white/[0.05] hover:text-white transition-colors cursor-pointer"
              >
                {t("Cancel")}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSave()}
                className="rounded-lg bg-blue-600 px-4 py-1.5 text-[12.5px] font-medium text-[#fff] hover:bg-blue-500 disabled:opacity-50 transition-colors cursor-pointer"
              >
                {saving ? t("Saving…") : t("Save Changes")}
              </button>
            </div>
          </footer>
        </section>
      </div>
    </div>
  );
}
