import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowsClockwise,
  CaretDown,
  CaretRight,
  CheckCircle,
  Code,
  FolderSimple,
  Globe,
  Lightning,
  MagnifyingGlass,
  PencilSimple,
  Plus,
  PuzzlePiece,
  Sparkle,
  Storefront,
  Trash,
  WarningCircle,
  Wrench,
  X,
} from "@phosphor-icons/react";
import { t, useAppearance } from "../appearance";
import { ufooBridge } from "../bridge/ufooClient";
import { useWorkspace } from "../store/workspaceStore";
import type {
  McpListResponse,
  McpProbeResponse,
  McpScope,
  McpServerView,
  McpTransportType,
} from "../types";
import { SkillsMarket } from "./SkillsMarket";
import { McpIcon } from "./BrandIcon";
import { badgeClass, type BadgeTone } from "./Badge";

type PluginSubTab = "mcp" | "skills" | "bundles";
type McpScopeFilter = "all" | "project" | "global";
type SkillScopeFilter = "all" | "repo" | "user" | "builtin";

interface SkillItem {
  id: string;
  name: string;
  description: string;
  shortDescription?: string;
  workflowSummary?: string;
  triggers?: string[];
  scope: "repo" | "user" | "builtin" | "system" | string;
  source: string;
  path: string;
  relativePath: string;
  draft: string;
  removable?: boolean;
  enabled?: boolean;
  globalDisabled?: boolean;
  projectOverride?: "enabled" | "disabled" | null;
}

interface SkillCatalogResponse {
  ok: boolean;
  error?: string;
  skills?: SkillItem[];
  errors?: Array<{ path: string; message: string }>;
}

interface KeyValueDraft {
  key: string;
  value: string;
  masked?: boolean;
  hasValue?: boolean;
  touched?: boolean;
}

interface McpFormState {
  mode: "create" | "edit";
  previousId: string;
  scope: McpScope;
  id: string;
  transport: McpTransportType;
  command: string;
  argsText: string;
  cwd: string;
  url: string;
  description: string;
  timeoutMs: string;
  enabled: boolean;
  disabledTools: string[];
  envRows: KeyValueDraft[];
  headerRows: KeyValueDraft[];
}

const DEFAULT_SECRET_SENTINEL = "__UFOO_KEEP_SECRET__";

function shortenHomePath(fullPath?: string): string {
  if (!fullPath) return "";
  return fullPath.replace(/^\/(?:Users|home)\/[^/]+/, "~");
}

function formatArgsText(args?: string[]): string {
  if (!Array.isArray(args) || args.length === 0) return "";
  return args
    .map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg))
    .join(" ");
}

function parseArgsText(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const matches = trimmed.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
  return matches.map((token) => {
    if (
      (token.startsWith('"') && token.endsWith('"'))
      || (token.startsWith("'") && token.endsWith("'"))
    ) {
      return token.slice(1, -1);
    }
    return token;
  });
}

function createEmptyMcpForm(scope: McpScope): McpFormState {
  return {
    mode: "create",
    previousId: "",
    scope,
    id: "",
    transport: "stdio",
    command: "",
    argsText: "",
    cwd: "",
    url: "",
    description: "",
    timeoutMs: "30000",
    enabled: true,
    disabledTools: [],
    envRows: [],
    headerRows: [],
  };
}

function formFromServer(server: McpServerView): McpFormState {
  return {
    mode: "edit",
    previousId: server.id,
    scope: server.scope,
    id: server.id,
    transport: server.transport,
    command: server.command || "",
    argsText: formatArgsText(server.args),
    cwd: server.cwd || "",
    url: server.url || "",
    description: server.description || "",
    timeoutMs: String(server.timeoutMs || 30000),
    enabled: server.enabled !== false,
    disabledTools: Array.isArray(server.disabledTools) ? server.disabledTools.slice() : [],
    envRows: (server.envEntries || []).map((entry) => ({
      key: entry.key,
      value: entry.masked ? "" : entry.value,
      masked: entry.masked,
      hasValue: entry.hasValue,
      touched: false,
    })),
    headerRows: (server.headerEntries || []).map((entry) => ({
      key: entry.key,
      value: entry.masked ? "" : entry.value,
      masked: entry.masked,
      hasValue: entry.hasValue,
      touched: false,
    })),
  };
}

function scopeBadgeMeta(scope: string): { label: string; tone: BadgeTone } {
  if (scope === "repo" || scope === "project") {
    return { label: t("Project"), tone: "neutral" };
  }
  if (scope === "user" || scope === "global") {
    return { label: t("Global"), tone: "muted" };
  }
  if (scope === "system") {
    return { label: t("System"), tone: "muted" };
  }
  return { label: t("Built-in"), tone: "muted" };
}

function formatSourceLabel(source: string): string {
  const map: Record<string, string> = {
    "workspace-agents": ".agents",
    "workspace-claude": ".claude",
    "workspace-codex": ".codex",
    "workspace-skills": "skills/",
    "user-agents": "~/.agents",
    "user-claude": "~/.claude",
    "user-codex": "~/.codex",
    "codex-system": "codex",
    ufoo: "ufoo",
  };
  return map[source] || source;
}

function ToggleSwitch({
  checked,
  disabled = false,
  onChange,
  ariaLabel,
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-[18px] w-8 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
        checked
          ? "border-blue-500/70 bg-blue-600"
          : "border-white/[0.12] bg-white/[0.08]"
      }`}
    >
      <span
        className={`inline-block h-3.5 w-3.5 rounded-full bg-[#fff] shadow-sm transition-transform ${
          checked ? "translate-x-[14px]" : "translate-x-[1px]"
        }`}
      />
    </button>
  );
}

export function PluginsSettingsPanel() {
  useAppearance();
  const { state, dispatch, notifyToast } = useWorkspace();
  const hasProject = state.scope === "project" && Boolean(state.activeRoot);
  const activeProject = useMemo(
    () => state.projects.find((p) => p.root === state.activeRoot) || null,
    [state.projects, state.activeRoot]
  );
  const projectLabel = activeProject?.label || (state.activeRoot ? state.activeRoot.split("/").pop() || "" : "");

  const [subTab, setSubTab] = useState<PluginSubTab>("mcp");

  // ── MCP state ─────────────────────────────────────────────────────
  const [mcpScopeFilter, setMcpScopeFilter] = useState<McpScopeFilter>("all");
  const [mcpData, setMcpData] = useState<McpListResponse | null>(null);
  const [mcpLoading, setMcpLoading] = useState(true);
  const [mcpBusyId, setMcpBusyId] = useState("");
  const [mcpTestingKey, setMcpTestingKey] = useState("");
  const [mcpProbes, setMcpProbes] = useState<Record<string, McpProbeResponse>>({});
  const [expandedMcpKey, setExpandedMcpKey] = useState("");
  const [confirmDeleteMcpKey, setConfirmDeleteMcpKey] = useState("");
  const [mcpForm, setMcpForm] = useState<McpFormState | null>(null);
  const [mcpSaving, setMcpSaving] = useState(false);
  const [showImportJson, setShowImportJson] = useState(false);
  const [importScope, setImportScope] = useState<McpScope>(hasProject ? "project" : "global");
  const [importText, setImportText] = useState("");
  const [importing, setImporting] = useState(false);

  // ── Skills state ──────────────────────────────────────────────────
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [skillsLoaded, setSkillsLoaded] = useState(false);
  const [skillScopeFilter, setSkillScopeFilter] = useState<SkillScopeFilter>("all");
  const [skillSearch, setSkillSearch] = useState("");
  const [togglingSkillPath, setTogglingSkillPath] = useState("");
  const [confirmRemoveSkillPath, setConfirmRemoveSkillPath] = useState("");
  const [removingSkillPath, setRemovingSkillPath] = useState("");
  const [expandedSkillPath, setExpandedSkillPath] = useState("");
  const [skillBodyCache, setSkillBodyCache] = useState<Record<string, string>>({});
  const [skillBodyLoading, setSkillBodyLoading] = useState("");
  const [showSkillsMarket, setShowSkillsMarket] = useState(false);

  const loadMcp = useCallback(async (silent = false) => {
    if (!silent) setMcpLoading(true);
    try {
      const res = await ufooBridge.sendCommand<McpListResponse>("mcp.list", {
        projectRoot: hasProject ? state.activeRoot : "",
      });
      if (res?.ok) {
        setMcpData(res);
      } else if (res?.error) {
        notifyToast(res.error);
      }
    } catch (error) {
      notifyToast(error instanceof Error ? error.message : String(error));
    } finally {
      setMcpLoading(false);
    }
  }, [hasProject, state.activeRoot, notifyToast]);

  const loadSkills = useCallback(async (fresh = false) => {
    setSkillsLoading(true);
    try {
      const res = await ufooBridge.sendCommand<SkillCatalogResponse>("skills.catalog", {
        projectRoot: hasProject ? state.activeRoot : "",
        fresh,
      });
      if (res?.ok) {
        setSkills(Array.isArray(res.skills) ? res.skills : []);
        setSkillsLoaded(true);
      } else if (res?.error) {
        notifyToast(res.error);
      }
    } catch (error) {
      notifyToast(error instanceof Error ? error.message : String(error));
    } finally {
      setSkillsLoading(false);
    }
  }, [hasProject, state.activeRoot, notifyToast]);

  useEffect(() => {
    void loadMcp();
    void loadSkills(false);
  }, [loadMcp, loadSkills]);

  useEffect(() => {
    if (!hasProject && mcpScopeFilter === "project") {
      setMcpScopeFilter("all");
    }
    if (!hasProject && skillScopeFilter === "repo") {
      setSkillScopeFilter("all");
    }
    if (!hasProject) {
      setImportScope("global");
    }
  }, [hasProject, mcpScopeFilter, skillScopeFilter]);

  const displayedMcpServers = useMemo(() => {
    if (!mcpData) return [];
    if (mcpScopeFilter === "project") return mcpData.projectServers || [];
    if (mcpScopeFilter === "global") return mcpData.globalServers || [];
    return mcpData.effectiveServers || [];
  }, [mcpData, mcpScopeFilter]);

  const enabledMcpCount = useMemo(
    () => (mcpData?.effectiveServers || []).filter((s) => s.enabled !== false).length,
    [mcpData]
  );

  const enabledSkillsCount = useMemo(
    () => skills.filter((s) => s.enabled !== false).length,
    [skills]
  );

  const filteredSkills = useMemo(() => {
    const q = skillSearch.trim().toLowerCase();
    return skills.filter((skill) => {
      if (skillScopeFilter === "repo" && skill.scope !== "repo") return false;
      if (skillScopeFilter === "user" && skill.scope !== "user") return false;
      if (skillScopeFilter === "builtin" && skill.scope !== "builtin" && skill.scope !== "system") return false;
      if (!q) return true;
      return (
        skill.name.toLowerCase().includes(q)
        || (skill.description || "").toLowerCase().includes(q)
        || (skill.shortDescription || "").toLowerCase().includes(q)
        || (skill.source || "").toLowerCase().includes(q)
      );
    });
  }, [skills, skillScopeFilter, skillSearch]);

  const serverCardKey = useCallback((server: McpServerView) => JSON.stringify([
    hasProject ? state.activeRoot : "", server.scope, server.id, server.fingerprint,
  ]), [hasProject, state.activeRoot]);

  useEffect(() => {
    const activeKeys = new Set([
      ...(mcpData?.projectServers || []), ...(mcpData?.globalServers || []),
    ].map(serverCardKey));
    setMcpProbes(prev => Object.fromEntries(Object.entries(prev).filter(([key]) => activeKeys.has(key))));
  }, [mcpData, serverCardKey]);

  const handleOpenAddMcp = () => {
    const defaultScope: McpScope = mcpScopeFilter === "project" && hasProject
      ? "project"
      : mcpScopeFilter === "global"
        ? "global"
        : (hasProject ? "project" : "global");
    setShowImportJson(false);
    setMcpForm(createEmptyMcpForm(defaultScope));
  };

  const handleOpenEditMcp = (server: McpServerView) => {
    setShowImportJson(false);
    setMcpForm(formFromServer(server));
  };

  const handleSaveMcpForm = async () => {
    if (!mcpForm) return;
    const id = mcpForm.id.trim();
    if (!id) {
      notifyToast(t("Enter an MCP server name"));
      return;
    }
    if (mcpForm.transport === "stdio" && !mcpForm.command.trim()) {
      notifyToast(t("Enter a command for stdio MCP server"));
      return;
    }
    if (mcpForm.transport !== "stdio" && !mcpForm.url.trim()) {
      notifyToast(t("Enter a URL for HTTP/SSE MCP server"));
      return;
    }

    const sentinel = mcpData?.secretSentinel || DEFAULT_SECRET_SENTINEL;
    const buildPairs = (rows: KeyValueDraft[]) =>
      rows
        .map((row) => ({
          key: row.key.trim(),
          value: row.masked && !row.touched && row.hasValue ? sentinel : row.value,
        }))
        .filter((row) => row.key.length > 0);

    setMcpSaving(true);
    try {
      const payload: Record<string, any> = {
        scope: mcpForm.scope,
        projectRoot: hasProject ? state.activeRoot : "",
        previousId: mcpForm.mode === "edit" ? mcpForm.previousId : "",
        server: {
          id,
          transport: mcpForm.transport,
          enabled: mcpForm.enabled,
          description: mcpForm.description.trim(),
          timeoutMs: Number(mcpForm.timeoutMs) || 30000,
          disabledTools: mcpForm.disabledTools,
          ...(mcpForm.transport === "stdio"
            ? {
              command: mcpForm.command.trim(),
              args: parseArgsText(mcpForm.argsText),
              cwd: mcpForm.cwd.trim(),
              envEntries: buildPairs(mcpForm.envRows),
            }
            : {
              url: mcpForm.url.trim(),
              headerEntries: buildPairs(mcpForm.headerRows),
            }),
        },
      };
      const res = await ufooBridge.sendCommand<McpListResponse>("mcp.save", payload);
      if (!res?.ok) {
        notifyToast(res?.error || t("Failed to save MCP server"));
        return;
      }
      setMcpData(res);
      setMcpForm(null);
      notifyToast(t("MCP server saved"));
    } catch (error) {
      notifyToast(error instanceof Error ? error.message : String(error));
    } finally {
      setMcpSaving(false);
    }
  };

  const handleToggleMcp = async (server: McpServerView, nextEnabled: boolean) => {
    const key = serverCardKey(server);
    setMcpBusyId(key);
    try {
      const res = await ufooBridge.sendCommand<McpListResponse>("mcp.toggle", {
        scope: server.scope,
        projectRoot: hasProject ? state.activeRoot : "",
        id: server.id,
        enabled: nextEnabled,
      });
      if (!res?.ok) {
        notifyToast(res?.error || t("Failed to update MCP server"));
        return;
      }
      setMcpData(res);
    } catch (error) {
      notifyToast(error instanceof Error ? error.message : String(error));
    } finally {
      setMcpBusyId("");
    }
  };

  const handleDeleteMcp = async (server: McpServerView) => {
    const key = serverCardKey(server);
    setMcpBusyId(key);
    try {
      const res = await ufooBridge.sendCommand<McpListResponse>("mcp.remove", {
        scope: server.scope,
        projectRoot: hasProject ? state.activeRoot : "",
        id: server.id,
      });
      if (!res?.ok) {
        notifyToast(res?.error || t("Failed to remove MCP server"));
        return;
      }
      setMcpData(res);
      setConfirmDeleteMcpKey("");
      if (expandedMcpKey === key) setExpandedMcpKey("");
      notifyToast(t("MCP server removed"));
    } catch (error) {
      notifyToast(error instanceof Error ? error.message : String(error));
    } finally {
      setMcpBusyId("");
    }
  };

  const handleTestMcp = async (server: McpServerView) => {
    const key = serverCardKey(server);
    setMcpTestingKey(key);
    setExpandedMcpKey(key);
    try {
      const res = await ufooBridge.sendCommand<McpProbeResponse>("mcp.test", {
        scope: server.scope,
        projectRoot: hasProject ? state.activeRoot : "",
        id: server.id,
      });
      // A slow probe must not replace a newer edit or another project's list.
      const { snapshot, ...probe } = res;
      if (snapshot?.ok) {
        setMcpData(current => current === mcpData ? snapshot : current);
      }
      setMcpProbes(prev => ({ ...prev, [key]: probe }));
      if (res?.ok) {
        notifyToast(
          `${server.id}: ${res.tools?.length ?? 0} ${t("tool(s)")} (${res.latencyMs ?? 0}ms)`
        );
      } else {
        notifyToast(res?.error || t("Connection test failed"));
      }
    } catch (error) {
      notifyToast(error instanceof Error ? error.message : String(error));
    } finally {
      setMcpTestingKey("");
    }
  };

  const handleToggleMcpTool = async (server: McpServerView, toolName: string, enableTool: boolean) => {
    const key = serverCardKey(server);
    const sentinel = mcpData?.secretSentinel || DEFAULT_SECRET_SENTINEL;
    const currentDisabled = new Set(server.disabledTools || []);
    if (enableTool) currentDisabled.delete(toolName);
    else currentDisabled.add(toolName);

    setMcpBusyId(key);
    try {
      const res = await ufooBridge.sendCommand<McpListResponse>("mcp.save", {
        scope: server.scope,
        projectRoot: hasProject ? state.activeRoot : "",
        previousId: server.id,
        server: {
          id: server.id,
          transport: server.transport,
          enabled: server.enabled !== false,
          description: server.description || "",
          timeoutMs: server.timeoutMs || 30000,
          disabledTools: [...currentDisabled],
          ...(server.transport === "stdio"
            ? {
              command: server.command || "",
              args: server.args || [],
              cwd: server.cwd || "",
              envEntries: (server.envEntries || []).map((e) => ({
                key: e.key,
                value: e.masked && e.hasValue ? sentinel : e.value,
              })),
            }
            : {
              url: server.url || "",
              headerEntries: (server.headerEntries || []).map((e) => ({
                key: e.key,
                value: e.masked && e.hasValue ? sentinel : e.value,
              })),
            }),
        },
      });
      if (res?.ok) {
        setMcpData(res);
        const updated = (server.scope === "project" ? res.projectServers : res.globalServers)
          ?.find(item => item.id === server.id);
        if (updated) {
          // Keep the drawer usable after changing only a tool's enabled flag.
          // The connection itself was invalidated by the host.
          const nextKey = serverCardKey(updated);
          setExpandedMcpKey(nextKey);
          setMcpProbes(prev => {
            const tools = prev[key]?.tools || server.runtime?.tools;
            if (!tools) return prev;
            return { ...prev, [nextKey]: {
              ok: true, state: "idle",
              tools: tools.map(item => ({ ...item, disabled: updated.disabledTools.includes(item.name) })),
            } };
          });
        }
      } else if (res?.error) {
        notifyToast(res.error);
      }
    } catch (error) {
      notifyToast(error instanceof Error ? error.message : String(error));
    } finally {
      setMcpBusyId("");
    }
  };

  const handleImportJson = async () => {
    if (!importText.trim()) {
      notifyToast(t("Paste MCP JSON configuration first"));
      return;
    }
    setImporting(true);
    try {
      const res = await ufooBridge.sendCommand<McpListResponse & { count?: number }>("mcp.import", {
        scope: importScope,
        projectRoot: hasProject ? state.activeRoot : "",
        raw: importText,
      });
      if (!res?.ok) {
        notifyToast(res?.error || t("Import failed"));
        return;
      }
      setMcpData(res);
      setImportText("");
      setShowImportJson(false);
      notifyToast(`${t("Imported")} ${res.count || 0} ${t("MCP server(s)")}`);
    } catch (error) {
      notifyToast(error instanceof Error ? error.message : String(error));
    } finally {
      setImporting(false);
    }
  };

  const handleToggleSkill = async (skill: SkillItem, nextEnabled: boolean) => {
    const toggleScope: McpScope = skill.scope === "repo"
      ? "project"
      : (skillScopeFilter === "user" || !hasProject ? "global" : "project");
    setTogglingSkillPath(skill.path);
    try {
      const res = await ufooBridge.sendCommand<{
        ok: boolean;
        error?: string;
        enabled?: boolean;
        globalDisabled?: boolean;
        projectOverride?: "enabled" | "disabled" | null;
      }>("skills.toggle", {
        path: skill.path,
        scope: toggleScope,
        projectRoot: hasProject ? state.activeRoot : "",
        enabled: nextEnabled,
      });
      if (!res?.ok) {
        notifyToast(res?.error || t("Failed to update skill"));
        return;
      }
      setSkills((prev) =>
        prev.map((item) =>
          item.path === skill.path
            ? {
              ...item,
              enabled: res.enabled !== false,
              globalDisabled: Boolean(res.globalDisabled),
              projectOverride: res.projectOverride || null,
            }
            : item
        )
      );
    } catch (error) {
      notifyToast(error instanceof Error ? error.message : String(error));
    } finally {
      setTogglingSkillPath("");
    }
  };

  const handleRemoveSkill = async (skill: SkillItem) => {
    setRemovingSkillPath(skill.path);
    try {
      const res = await ufooBridge.sendCommand<{ ok: boolean; error?: string }>("skills.remove", {
        path: skill.path,
        scope: skill.scope,
        projectRoot: hasProject ? state.activeRoot : "",
      });
      if (!res?.ok) {
        notifyToast(res?.error || t("Failed to remove skill"));
        return;
      }
      setConfirmRemoveSkillPath("");
      if (expandedSkillPath === skill.path) setExpandedSkillPath("");
      notifyToast(t("Skill removed"));
      await loadSkills(true);
    } catch (error) {
      notifyToast(error instanceof Error ? error.message : String(error));
    } finally {
      setRemovingSkillPath("");
    }
  };

  const handleExpandSkill = async (skill: SkillItem) => {
    if (expandedSkillPath === skill.path) {
      setExpandedSkillPath("");
      return;
    }
    setExpandedSkillPath(skill.path);
    if (skillBodyCache[skill.path] !== undefined) return;
    setSkillBodyLoading(skill.path);
    try {
      const res = await ufooBridge.sendCommand<{ ok: boolean; body?: string; content?: string }>("skills.read", {
        path: skill.path,
      });
      if (res?.ok) {
        setSkillBodyCache((prev) => ({ ...prev, [skill.path]: res.body || res.content || "" }));
      }
    } finally {
      setSkillBodyLoading("");
    }
  };

  const updateKeyValueRow = (
    field: "envRows" | "headerRows",
    index: number,
    patch: Partial<KeyValueDraft>
  ) => {
    setMcpForm((prev) => {
      if (!prev) return prev;
      const rows = prev[field].slice();
      rows[index] = { ...rows[index], ...patch };
      return { ...prev, [field]: rows };
    });
  };

  const addKeyValueRow = (field: "envRows" | "headerRows") => {
    setMcpForm((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        [field]: [...prev[field], { key: "", value: "", masked: false, hasValue: false, touched: true }],
      };
    });
  };

  const removeKeyValueRow = (field: "envRows" | "headerRows", index: number) => {
    setMcpForm((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        [field]: prev[field].filter((_, i) => i !== index),
      };
    });
  };

  const activeMcpPath = mcpScopeFilter === "global"
    ? mcpData?.globalPath
    : mcpScopeFilter === "project"
      ? mcpData?.projectPath
      : (hasProject ? mcpData?.projectPath : mcpData?.globalPath);

  return (
    <div className="space-y-4">
      {/* Module Switcher: MCP · Skills · Plugins */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-1 rounded-xl border border-white/[0.08] bg-zinc-950/75 p-1">
          {(
            [
              { id: "mcp" as const, label: "MCP", icon: McpIcon, count: enabledMcpCount },
              { id: "skills" as const, label: "Skills", icon: Sparkle, count: enabledSkillsCount },
              { id: "bundles" as const, label: "Plugin Bundles", icon: PuzzlePiece, count: null },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = subTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSubTab(item.id)}
                className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] font-medium transition-colors cursor-pointer ${
                  active
                    ? "bg-white/[0.12] text-white shadow-sm"
                    : "text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200"
                }`}
              >
                {item.id === "mcp" ? (
                  <McpIcon size={13} />
                ) : (
                  <Icon size={13} weight={active ? "fill" : "regular"} />
                )}
                <span>{t(item.label)}</span>
                {item.count !== null && (
                  <span
                    className={badgeClass({
                      tone: active ? "strong" : "muted",
                      size: "sm",
                      shape: "pill",
                      mono: true,
                    })}
                  >
                    {item.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1.5 text-[11px] text-zinc-500">
          {hasProject ? (
            <span className={badgeClass({ tone: "muted", size: "md" })}>
              <FolderSimple size={11} className="shrink-0 text-zinc-400" />
              <span className="max-w-[140px] truncate text-zinc-300">{projectLabel}</span>
            </span>
          ) : (
            <span className={badgeClass({ tone: "muted", size: "md" })}>
              <Globe size={11} className="shrink-0 text-zinc-400" />
              <span>{t("Global only")}</span>
            </span>
          )}
        </div>
      </div>

      {/* ───────────────────────────── MCP SUB-TAB ───────────────────────────── */}
      {subTab === "mcp" && (
        <div className="space-y-3.5">
          {/* Scope Filter + Action Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1 rounded-lg border border-white/[0.07] bg-white/[0.02] p-0.5 text-[11.5px]">
              {(
                [
                  { id: "all" as const, label: t("All Effective"), disabled: false },
                  {
                    id: "project" as const,
                    label: projectLabel ? `${t("Project")} (${projectLabel})` : t("Project"),
                    disabled: !hasProject,
                  },
                  { id: "global" as const, label: t("Global"), disabled: false },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  disabled={opt.disabled}
                  onClick={() => setMcpScopeFilter(opt.id)}
                  className={`rounded-md px-2.5 py-1 font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                    mcpScopeFilter === opt.id
                      ? "bg-white/[0.11] text-white"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <span className="max-w-[140px] truncate block">{opt.label}</span>
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void loadMcp(false)}
                title={t("Refresh")}
                className="flex h-7 w-7 items-center justify-center rounded-lg border border-white/[0.08] bg-white/[0.03] text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100 transition-colors cursor-pointer"
              >
                <ArrowsClockwise size={13} className={mcpLoading ? "animate-spin" : ""} />
              </button>
              <button
                type="button"
                onClick={() => {
                  setMcpForm(null);
                  setImportScope(mcpScopeFilter === "project" && hasProject ? "project" : (mcpScopeFilter === "global" ? "global" : (hasProject ? "project" : "global")));
                  setShowImportJson((v) => !v);
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.03] px-2.5 py-1 text-[11.5px] font-medium text-zinc-300 hover:bg-white/[0.08] hover:text-white transition-colors cursor-pointer"
              >
                <Code size={12} />
                <span>{t("Import JSON")}</span>
              </button>
              <button
                type="button"
                onClick={handleOpenAddMcp}
                className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1 text-[11.5px] font-medium text-[#fff] hover:bg-blue-500 transition-colors cursor-pointer"
              >
                <Plus size={12} weight="bold" />
                <span>{t("Add Server")}</span>
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-white/[0.015] px-3 py-2 text-[11px] text-zinc-500">
            <span>
              {t("External MCP servers are shared by ufoo main agent and ucode. Project servers override global servers with the same ID.")}
            </span>
            {activeMcpPath && (
              <span className="font-mono text-[10.5px] text-zinc-500 truncate max-w-[260px]" title={activeMcpPath}>
                {shortenHomePath(activeMcpPath)}
              </span>
            )}
          </div>

          {/* Import JSON Panel */}
          {showImportJson && (
            <div className="rounded-xl border border-blue-500/30 bg-zinc-950/85 p-3.5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="text-[12.5px] font-medium text-zinc-100">{t("Import MCP Servers JSON")}</div>
                <button
                  type="button"
                  onClick={() => setShowImportJson(false)}
                  className="text-zinc-500 hover:text-zinc-200 cursor-pointer"
                >
                  <X size={14} />
                </button>
              </div>
              <div className="flex items-center gap-2 text-[11.5px]">
                <span className="text-zinc-400">{t("Target scope")}:</span>
                <div className="inline-flex rounded-lg border border-white/[0.08] bg-white/[0.02] p-0.5">
                  <button
                    type="button"
                    disabled={!hasProject}
                    onClick={() => setImportScope("project")}
                    className={`rounded-md px-2.5 py-0.5 text-[11px] font-medium cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                      importScope === "project" ? "bg-white/[0.12] text-white" : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {t("Project")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setImportScope("global")}
                    className={`rounded-md px-2.5 py-0.5 text-[11px] font-medium cursor-pointer ${
                      importScope === "global" ? "bg-white/[0.12] text-white" : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {t("Global")}
                  </button>
                </div>
              </div>
              <textarea
                rows={6}
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                placeholder={'{\n  "mcpServers": {\n    "context7": { "url": "https://mcp.context7.com/mcp" }\n  }\n}'}
                className="w-full rounded-lg border border-white/[0.09] bg-zinc-900 px-3 py-2 font-mono text-[11.5px] text-zinc-100 placeholder:text-zinc-600 focus:border-blue-500/50 focus:outline-none"
              />
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowImportJson(false)}
                  className="rounded-lg px-3 py-1 text-[11.5px] text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200 cursor-pointer"
                >
                  {t("Cancel")}
                </button>
                <button
                  type="button"
                  disabled={importing}
                  onClick={() => void handleImportJson()}
                  className="rounded-lg bg-blue-600 px-3 py-1 text-[11.5px] font-medium text-[#fff] hover:bg-blue-500 disabled:opacity-50 cursor-pointer"
                >
                  {importing ? t("Importing…") : t("Import")}
                </button>
              </div>
            </div>
          )}

          {/* Add / Edit MCP Server Form */}
          {mcpForm && (
            <div className="rounded-xl border border-blue-500/30 bg-zinc-950/85 p-3.5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="text-[12.5px] font-medium text-zinc-100">
                  {mcpForm.mode === "edit" ? `${t("Edit MCP Server")}: ${mcpForm.previousId}` : t("Add External MCP Server")}
                </div>
                <button
                  type="button"
                  onClick={() => setMcpForm(null)}
                  className="text-zinc-500 hover:text-zinc-200 cursor-pointer"
                >
                  <X size={14} />
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-zinc-400">{t("Scope")}</label>
                  <div className="grid grid-cols-2 gap-1 rounded-lg border border-white/[0.08] bg-zinc-900/70 p-0.5">
                    <button
                      type="button"
                      disabled={!hasProject || mcpForm.mode === "edit"}
                      onClick={() => setMcpForm((prev) => (prev ? { ...prev, scope: "project" } : prev))}
                      className={`rounded-md px-2 py-1 text-[11.5px] font-medium transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                        mcpForm.scope === "project"
                          ? "bg-white/[0.12] text-white"
                          : "text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      {t("Project")}
                    </button>
                    <button
                      type="button"
                      disabled={mcpForm.mode === "edit"}
                      onClick={() => setMcpForm((prev) => (prev ? { ...prev, scope: "global" } : prev))}
                      className={`rounded-md px-2 py-1 text-[11.5px] font-medium transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                        mcpForm.scope === "global"
                          ? "bg-white/[0.12] text-white"
                          : "text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      {t("Global")}
                    </button>
                  </div>
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-zinc-400">{t("Server ID")}</label>
                  <input
                    type="text"
                    value={mcpForm.id}
                    onChange={(e) => setMcpForm((prev) => (prev ? { ...prev, id: e.target.value } : prev))}
                    placeholder="context7, github, postgres..."
                    className="w-full rounded-lg border border-white/[0.09] bg-zinc-900 px-2.5 py-1.5 font-mono text-[11.5px] text-zinc-100 placeholder:text-zinc-600 focus:border-blue-500/50 focus:outline-none"
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label className="text-[11px] font-medium text-zinc-400">{t("Transport")}</label>
                <div className="grid grid-cols-3 gap-1 rounded-lg border border-white/[0.08] bg-zinc-900/70 p-0.5">
                  {(
                    [
                      { id: "stdio" as const, label: "Stdio" },
                      { id: "http" as const, label: "Streamable HTTP" },
                      { id: "sse" as const, label: "SSE" },
                    ] as const
                  ).map((tr) => (
                    <button
                      key={tr.id}
                      type="button"
                      onClick={() => setMcpForm((prev) => (prev ? { ...prev, transport: tr.id } : prev))}
                      className={`rounded-md px-2 py-1 text-[11.5px] font-medium transition-colors cursor-pointer ${
                        mcpForm.transport === tr.id
                          ? "bg-white/[0.12] text-white"
                          : "text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      {tr.label}
                    </button>
                  ))}
                </div>
              </div>

              {mcpForm.transport === "stdio" ? (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                    <div className="sm:col-span-4 space-y-1">
                      <label className="text-[11px] font-medium text-zinc-400">{t("Command")}</label>
                      <input
                        type="text"
                        value={mcpForm.command}
                        onChange={(e) => setMcpForm((prev) => (prev ? { ...prev, command: e.target.value } : prev))}
                        placeholder="npx / uvx / node"
                        className="w-full rounded-lg border border-white/[0.09] bg-zinc-900 px-2.5 py-1.5 font-mono text-[11.5px] text-zinc-100 placeholder:text-zinc-600 focus:border-blue-500/50 focus:outline-none"
                      />
                    </div>
                    <div className="sm:col-span-8 space-y-1">
                      <label className="text-[11px] font-medium text-zinc-400">{t("Arguments")}</label>
                      <input
                        type="text"
                        value={mcpForm.argsText}
                        onChange={(e) => setMcpForm((prev) => (prev ? { ...prev, argsText: e.target.value } : prev))}
                        placeholder="-y @modelcontextprotocol/server-filesystem ."
                        className="w-full rounded-lg border border-white/[0.09] bg-zinc-900 px-2.5 py-1.5 font-mono text-[11.5px] text-zinc-100 placeholder:text-zinc-600 focus:border-blue-500/50 focus:outline-none"
                      />
                    </div>
                  </div>

                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-zinc-400">{t("Working Directory (optional)")}</label>
                    <input
                      type="text"
                      value={mcpForm.cwd}
                      onChange={(e) => setMcpForm((prev) => (prev ? { ...prev, cwd: e.target.value } : prev))}
                      placeholder={t("Defaults to workspace root")}
                      className="w-full rounded-lg border border-white/[0.09] bg-zinc-900 px-2.5 py-1.5 font-mono text-[11.5px] text-zinc-100 placeholder:text-zinc-600 focus:border-blue-500/50 focus:outline-none"
                    />
                  </div>

                  {/* Env key/value rows */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <label className="text-[11px] font-medium text-zinc-400">
                        {t("Environment Variables")} <span className="text-zinc-600">(${"{VAR}"} supported)</span>
                      </label>
                      <button
                        type="button"
                        onClick={() => addKeyValueRow("envRows")}
                        className="inline-flex items-center gap-1 rounded border border-white/[0.08] bg-white/[0.03] px-2 py-0.5 text-[10.5px] text-zinc-300 hover:bg-white/[0.08] cursor-pointer"
                      >
                        <Plus size={10} />
                        <span>{t("Add")}</span>
                      </button>
                    </div>
                    {mcpForm.envRows.map((row, idx) => (
                      <div key={idx} className="grid grid-cols-12 gap-1.5">
                        <input
                          type="text"
                          value={row.key}
                          onChange={(e) => updateKeyValueRow("envRows", idx, { key: e.target.value, touched: true })}
                          placeholder="API_KEY"
                          className="col-span-5 rounded-lg border border-white/[0.08] bg-zinc-900 px-2 py-1 font-mono text-[11px] text-zinc-100 placeholder:text-zinc-600 focus:border-blue-500/50 focus:outline-none"
                        />
                        <input
                          type={row.masked ? "password" : "text"}
                          value={row.value}
                          onChange={(e) => updateKeyValueRow("envRows", idx, { value: e.target.value, touched: true })}
                          placeholder={row.masked && !row.touched && row.hasValue ? t("Saved (leave blank to keep)") : "value"}
                          className="col-span-6 rounded-lg border border-white/[0.08] bg-zinc-900 px-2 py-1 font-mono text-[11px] text-zinc-100 placeholder:text-zinc-600 focus:border-blue-500/50 focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => removeKeyValueRow("envRows", idx)}
                          className="col-span-1 flex items-center justify-center text-zinc-500 hover:text-ui-rose-300 cursor-pointer"
                        >
                          <Trash size={12} />
                        </button>
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <>
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-zinc-400">{t("Server URL")}</label>
                    <input
                      type="text"
                      value={mcpForm.url}
                      onChange={(e) => setMcpForm((prev) => (prev ? { ...prev, url: e.target.value } : prev))}
                      placeholder="https://mcp.example.com/mcp"
                      className="w-full rounded-lg border border-white/[0.09] bg-zinc-900 px-2.5 py-1.5 font-mono text-[11.5px] text-zinc-100 placeholder:text-zinc-600 focus:border-blue-500/50 focus:outline-none"
                    />
                  </div>

                  {/* HTTP Headers key/value rows */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <label className="text-[11px] font-medium text-zinc-400">
                        {t("HTTP Headers")} <span className="text-zinc-600">(${"{ENV_VAR}"} supported)</span>
                      </label>
                      <button
                        type="button"
                        onClick={() => addKeyValueRow("headerRows")}
                        className="inline-flex items-center gap-1 rounded border border-white/[0.08] bg-white/[0.03] px-2 py-0.5 text-[10.5px] text-zinc-300 hover:bg-white/[0.08] cursor-pointer"
                      >
                        <Plus size={10} />
                        <span>{t("Add")}</span>
                      </button>
                    </div>
                    {mcpForm.headerRows.map((row, idx) => (
                      <div key={idx} className="grid grid-cols-12 gap-1.5">
                        <input
                          type="text"
                          value={row.key}
                          onChange={(e) => updateKeyValueRow("headerRows", idx, { key: e.target.value, touched: true })}
                          placeholder="Authorization"
                          className="col-span-5 rounded-lg border border-white/[0.08] bg-zinc-900 px-2 py-1 font-mono text-[11px] text-zinc-100 placeholder:text-zinc-600 focus:border-blue-500/50 focus:outline-none"
                        />
                        <input
                          type={row.masked ? "password" : "text"}
                          value={row.value}
                          onChange={(e) => updateKeyValueRow("headerRows", idx, { value: e.target.value, touched: true })}
                          placeholder={row.masked && !row.touched && row.hasValue ? t("Saved (leave blank to keep)") : "Bearer ${TOKEN}"}
                          className="col-span-6 rounded-lg border border-white/[0.08] bg-zinc-900 px-2 py-1 font-mono text-[11px] text-zinc-100 placeholder:text-zinc-600 focus:border-blue-500/50 focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => removeKeyValueRow("headerRows", idx)}
                          className="col-span-1 flex items-center justify-center text-zinc-500 hover:text-ui-rose-300 cursor-pointer"
                        >
                          <Trash size={12} />
                        </button>
                      </div>
                    ))}
                  </div>
                </>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                <div className="sm:col-span-8 space-y-1">
                  <label className="text-[11px] font-medium text-zinc-400">{t("Description (optional)")}</label>
                  <input
                    type="text"
                    value={mcpForm.description}
                    onChange={(e) => setMcpForm((prev) => (prev ? { ...prev, description: e.target.value } : prev))}
                    placeholder={t("Short hint shown to ufoo and ucode")}
                    className="w-full rounded-lg border border-white/[0.09] bg-zinc-900 px-2.5 py-1.5 text-[11.5px] text-zinc-100 placeholder:text-zinc-600 focus:border-blue-500/50 focus:outline-none"
                  />
                </div>
                <div className="sm:col-span-4 space-y-1">
                  <label className="text-[11px] font-medium text-zinc-400">{t("Timeout (ms)")}</label>
                  <input
                    type="number"
                    min={1000}
                    max={300000}
                    value={mcpForm.timeoutMs}
                    onChange={(e) => setMcpForm((prev) => (prev ? { ...prev, timeoutMs: e.target.value } : prev))}
                    className="w-full rounded-lg border border-white/[0.09] bg-zinc-900 px-2.5 py-1.5 font-mono text-[11.5px] text-zinc-100 focus:border-blue-500/50 focus:outline-none"
                  />
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setMcpForm(null)}
                  className="rounded-lg px-3 py-1 text-[11.5px] text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200 cursor-pointer"
                >
                  {t("Cancel")}
                </button>
                <button
                  type="button"
                  disabled={mcpSaving}
                  onClick={() => void handleSaveMcpForm()}
                  className="rounded-lg bg-blue-600 px-3.5 py-1 text-[11.5px] font-medium text-[#fff] hover:bg-blue-500 disabled:opacity-50 cursor-pointer"
                >
                  {mcpSaving ? t("Saving…") : t("Save Server")}
                </button>
              </div>
            </div>
          )}

          {/* Server List */}
          {mcpLoading && !mcpData ? (
            <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-6 text-center text-[12px] text-zinc-500">
              {t("Loading…")}
            </div>
          ) : displayedMcpServers.length === 0 ? (
            <div className="rounded-xl border border-dashed border-white/[0.1] bg-white/[0.015] p-6 text-center space-y-2">
              <div className="mx-auto flex h-9 w-9 items-center justify-center rounded-xl border border-white/[0.08] bg-white/[0.03] text-zinc-400">
                <McpIcon size={18} />
              </div>
              <div className="text-[12.5px] font-medium text-zinc-200">{t("No external MCP servers configured")}</div>
              <p className="mx-auto max-w-[380px] text-[11.5px] text-zinc-500">
                {t("Connect stdio, Streamable HTTP, or SSE MCP servers at global or project scope. Both ufoo and ucode will discover and invoke their tools automatically.")}
              </p>
              <div className="flex items-center justify-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={handleOpenAddMcp}
                  className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-3 py-1.5 text-[11.5px] font-medium text-[#fff] hover:bg-blue-500 cursor-pointer"
                >
                  <Plus size={12} weight="bold" />
                  <span>{t("Add Server")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMcpForm(null);
                    setShowImportJson(true);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.04] px-3 py-1.5 text-[11.5px] font-medium text-zinc-300 hover:bg-white/[0.08] hover:text-white cursor-pointer"
                >
                  <Code size={12} />
                  <span>{t("Import JSON")}</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              {displayedMcpServers.map((server) => {
                const key = serverCardKey(server);
                const badge = scopeBadgeMeta(server.scope);
                const probe = mcpProbes[key];
                const isExpanded = expandedMcpKey === key;
                const isBusy = mcpBusyId === key;
                const isTesting = mcpTestingKey === key;
                const targetSummary = server.transport === "stdio"
                  ? [server.command, ...(server.args || [])].filter(Boolean).join(" ")
                  : (server.url || "");
                const runtimeState = probe && !probe.ok ? "error" : (server.runtime?.state || "idle");
                const toolCount = probe?.ok
                  ? (probe.tools?.length ?? 0)
                  : (server.runtime?.toolCount ?? null);
                const runtimeError = probe && !probe.ok ? probe.error : server.runtime?.error;
                const discoveredTools = probe?.tools || server.runtime?.tools || [];

                return (
                  <div
                    key={key}
                    className={`rounded-xl border transition-colors ${
                      server.enabled !== false
                        ? "border-white/[0.08] bg-white/[0.02]"
                        : "border-white/[0.05] bg-white/[0.01] opacity-75"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3 px-3.5 py-2.5">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-[12.5px] font-semibold text-zinc-100 truncate">
                            {server.id}
                          </span>
                          <span className={badgeClass({ tone: badge.tone, size: "sm" })}>
                            {badge.label}
                          </span>
                          <span className={badgeClass({ tone: "muted", size: "sm", mono: true, className: "uppercase" })}>
                            {server.transport}
                          </span>
                          {server.overridesGlobal && (
                            <span className={badgeClass({ tone: "warning", size: "sm" })}>
                              {t("Overrides Global")}
                            </span>
                          )}
                          {server.overriddenByProject && mcpScopeFilter === "global" && (
                            <span className={badgeClass({ tone: "warning", size: "sm" })}>
                              {t("Overridden by Project")}
                            </span>
                          )}
                          {runtimeState === "connected" && (
                            <span className={badgeClass({ tone: "success", size: "sm", mono: true })}>
                              <CheckCircle size={10} weight="fill" />
                              {toolCount != null ? `${toolCount} ${t("tool(s)")}` : t("Connected")}
                            </span>
                          )}
                          {runtimeState === "error" && (
                            <span className={badgeClass({ tone: "danger", size: "sm", mono: true })}>
                              <WarningCircle size={10} weight="fill" />
                              {t("Error")}
                            </span>
                          )}
                        </div>
                        <div className="font-mono text-[11px] text-zinc-500 truncate selectable-text" title={targetSummary}>
                          {targetSummary}
                        </div>
                        {server.description && (
                          <div className="text-[11px] text-zinc-400">{server.description}</div>
                        )}
                        {runtimeError && (
                          <div className="text-[11px] text-ui-rose-300 break-words">{runtimeError}</div>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0 pt-0.5">
                        <button
                          type="button"
                          disabled={isTesting || isBusy}
                          onClick={() => void handleTestMcp(server)}
                          title={t("Test connection & inspect tools")}
                          className="inline-flex items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.03] px-2 py-1 text-[10.5px] font-medium text-zinc-300 hover:bg-white/[0.08] hover:text-white disabled:opacity-50 cursor-pointer"
                        >
                          <Lightning size={11} className={isTesting ? "animate-pulse text-ui-amber-300" : ""} />
                          <span>{isTesting ? t("Testing…") : t("Test")}</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleOpenEditMcp(server)}
                          title={t("Edit")}
                          className="flex h-6 w-6 items-center justify-center rounded-md border border-white/[0.08] bg-white/[0.03] text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100 cursor-pointer"
                        >
                          <PencilSimple size={12} />
                        </button>
                        {confirmDeleteMcpKey === key ? (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleDeleteMcp(server)}
                            className="rounded-md border border-rose-500/40 bg-rose-500/20 px-2 py-1 text-[10.5px] font-medium text-ui-rose-200 hover:bg-rose-500/30 cursor-pointer"
                          >
                            {t("Confirm")}
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => setConfirmDeleteMcpKey(key)}
                            title={t("Remove")}
                            className="flex h-6 w-6 items-center justify-center rounded-md border border-white/[0.08] bg-white/[0.03] text-zinc-500 hover:bg-rose-500/15 hover:text-ui-rose-300 cursor-pointer"
                          >
                            <Trash size={12} />
                          </button>
                        )}
                        <div className="pl-1">
                          <ToggleSwitch
                            checked={server.enabled !== false}
                            disabled={isBusy}
                            onChange={(next) => void handleToggleMcp(server, next)}
                            ariaLabel={`Toggle MCP server ${server.id}`}
                          />
                        </div>
                      </div>
                    </div>

                    {/* Expandable Tools / Resources drawer */}
                    {(discoveredTools.length > 0 || (probe && probe.ok)) && (
                      <div className="border-t border-white/[0.06]">
                        <button
                          type="button"
                          onClick={() => setExpandedMcpKey(isExpanded ? "" : key)}
                          className="flex w-full items-center justify-between px-3.5 py-1.5 text-[11px] text-zinc-400 hover:bg-white/[0.02] hover:text-zinc-200 cursor-pointer"
                        >
                          <span className="inline-flex items-center gap-1.5">
                            {isExpanded ? <CaretDown size={11} /> : <CaretRight size={11} />}
                            <Wrench size={11} />
                            <span>
                              {discoveredTools.length} {t("tool(s)")}
                              {probe?.resources?.length ? ` · ${probe.resources.length} ${t("resource(s)")}` : ""}
                              {probe?.prompts?.length ? ` · ${probe.prompts.length} ${t("prompt(s)")}` : ""}
                            </span>
                          </span>
                          {server.disabledTools?.length > 0 && (
                            <span className="font-mono text-[10px] text-zinc-500">
                              {server.disabledTools.length} {t("disabled")}
                            </span>
                          )}
                        </button>
                        {isExpanded && (
                          <div className="space-y-1 px-3.5 pb-2.5 pt-1 max-h-[210px] overflow-y-auto">
                            {discoveredTools.map((tool) => {
                              const isDisabled = server.disabledTools.includes(tool.name) || Boolean(tool.disabled);
                              return (
                                <div
                                  key={tool.name}
                                  className="flex items-start justify-between gap-2 rounded-lg border border-white/[0.05] bg-zinc-950/60 px-2.5 py-1.5"
                                >
                                  <div className="min-w-0">
                                    <div className="flex items-center gap-1.5">
                                      <span className={`font-mono text-[11px] ${isDisabled ? "text-zinc-500 line-through" : "text-zinc-200"}`}>
                                        {tool.name}
                                      </span>
                                      {tool.readOnly && (
                                        <span className={badgeClass({ tone: "muted", size: "xs", mono: true })}>
                                          read-only
                                        </span>
                                      )}
                                    </div>
                                    {tool.description && (
                                      <div className="text-[10.5px] text-zinc-500 line-clamp-2">{tool.description}</div>
                                    )}
                                  </div>
                                  <ToggleSwitch
                                    checked={!isDisabled}
                                    disabled={isBusy}
                                    onChange={(next) => void handleToggleMcpTool(server, tool.name, next)}
                                    ariaLabel={`Toggle MCP tool ${tool.name}`}
                                  />
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ───────────────────────────── SKILLS SUB-TAB ───────────────────────────── */}
      {subTab === "skills" && (
        <div className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1 rounded-lg border border-white/[0.07] bg-white/[0.02] p-0.5 text-[11.5px]">
              {(
                [
                  { id: "all" as const, label: t("All"), disabled: false },
                  { id: "repo" as const, label: t("Project"), disabled: !hasProject },
                  { id: "user" as const, label: t("Global"), disabled: false },
                  { id: "builtin" as const, label: t("Built-in"), disabled: false },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  disabled={opt.disabled}
                  onClick={() => setSkillScopeFilter(opt.id)}
                  className={`rounded-md px-2.5 py-1 font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                    skillScopeFilter === opt.id
                      ? "bg-white/[0.11] text-white"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void loadSkills(true)}
                title={t("Refresh")}
                className="flex h-7 w-7 items-center justify-center rounded-lg border border-white/[0.08] bg-white/[0.03] text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100 cursor-pointer"
              >
                <ArrowsClockwise size={13} className={skillsLoading ? "animate-spin" : ""} />
              </button>
              <button
                type="button"
                onClick={() => setShowSkillsMarket(true)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-2.5 py-1 text-[11.5px] font-medium text-[#fff] hover:bg-blue-500 transition-colors cursor-pointer"
              >
                <Storefront size={12} />
                <span>{t("Skills Market")}</span>
              </button>
            </div>
          </div>

          <div className="relative">
            <MagnifyingGlass size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-500" />
            <input
              type="text"
              value={skillSearch}
              onChange={(e) => setSkillSearch(e.target.value)}
              placeholder={t("Filter skills by name, description, or source…")}
              className="w-full rounded-lg border border-white/[0.08] bg-zinc-900/75 pl-8 pr-3 py-1.5 text-[12px] text-zinc-100 placeholder:text-zinc-500 focus:border-blue-500/50 focus:outline-none"
            />
          </div>

          <div className="text-[11px] text-zinc-500">
            {skillScopeFilter === "user" || !hasProject
              ? t("Toggles here apply globally across all projects.")
              : t("Toggles here apply to the active project (project overrides global defaults). Switch to Global to change global defaults.")}
          </div>

          {skillsLoading && !skillsLoaded ? (
            <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-6 text-center text-[12px] text-zinc-500">
              {t("Loading…")}
            </div>
          ) : filteredSkills.length === 0 ? (
            <div className="rounded-xl border border-dashed border-white/[0.1] bg-white/[0.015] p-6 text-center space-y-2">
              <div className="text-[12.5px] font-medium text-zinc-200">{t("No matching skills")}</div>
              <p className="text-[11.5px] text-zinc-500">
                {t("Install skills from the Skills Market or place SKILL.md files in .agents/skills (project) or ~/.agents/skills (global).")}
              </p>
            </div>
          ) : (
            <div className="space-y-1.5">
              {filteredSkills.map((skill) => {
                const badge = scopeBadgeMeta(skill.scope);
                const enabled = skill.enabled !== false;
                const isExpanded = expandedSkillPath === skill.path;
                const isToggling = togglingSkillPath === skill.path;
                const isRemoving = removingSkillPath === skill.path;

                return (
                  <div
                    key={skill.path}
                    className={`rounded-xl border transition-colors ${
                      enabled
                        ? "border-white/[0.08] bg-white/[0.02]"
                        : "border-white/[0.05] bg-white/[0.01] opacity-70"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3 px-3.5 py-2.5">
                      <button
                        type="button"
                        onClick={() => void handleExpandSkill(skill)}
                        className="min-w-0 flex-1 text-left space-y-1 cursor-pointer"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[12.5px] font-medium text-zinc-100 truncate">
                            {skill.name}
                          </span>
                          <span className={badgeClass({ tone: badge.tone, size: "sm" })}>
                            {badge.label}
                          </span>
                          {skill.source && (
                            <span className={badgeClass({ tone: "muted", size: "sm", mono: true })}>
                              {formatSourceLabel(skill.source)}
                            </span>
                          )}
                          {skill.projectOverride && (
                            <span className={badgeClass({ tone: "warning", size: "sm" })}>
                              {t("Project override")}
                            </span>
                          )}
                        </div>
                        <div className="text-[11.5px] text-zinc-400 line-clamp-2">
                          {skill.shortDescription || skill.description}
                        </div>
                        <div className="font-mono text-[10px] text-zinc-500 truncate">
                          {shortenHomePath(skill.relativePath || skill.path)}
                        </div>
                      </button>

                      <div className="flex items-center gap-1.5 shrink-0 pt-0.5">
                        {skill.removable && (
                          confirmRemoveSkillPath === skill.path ? (
                            <button
                              type="button"
                              disabled={isRemoving}
                              onClick={() => void handleRemoveSkill(skill)}
                              className="rounded-md border border-rose-500/40 bg-rose-500/20 px-2 py-1 text-[10.5px] font-medium text-ui-rose-200 hover:bg-rose-500/30 cursor-pointer"
                            >
                              {t("Confirm")}
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={isRemoving}
                              onClick={() => setConfirmRemoveSkillPath(skill.path)}
                              title={t("Remove skill")}
                              className="flex h-6 w-6 items-center justify-center rounded-md border border-white/[0.08] bg-white/[0.03] text-zinc-500 hover:bg-rose-500/15 hover:text-ui-rose-300 cursor-pointer"
                            >
                              <Trash size={12} />
                            </button>
                          )
                        )}
                        <ToggleSwitch
                          checked={enabled}
                          disabled={isToggling}
                          onChange={(next) => void handleToggleSkill(skill, next)}
                          ariaLabel={`Toggle skill ${skill.name}`}
                        />
                      </div>
                    </div>

                    {isExpanded && (
                      <div className="border-t border-white/[0.06] px-3.5 py-2.5 text-[11.5px] text-zinc-400">
                        {skillBodyLoading === skill.path ? (
                          <span className="text-zinc-500">{t("Loading…")}</span>
                        ) : (
                          <pre className="max-h-[180px] overflow-y-auto whitespace-pre-wrap font-mono text-[10.5px] leading-relaxed text-zinc-300 selectable-text">
                            {(skillBodyCache[skill.path] || skill.description || "").slice(0, 4000)}
                          </pre>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ───────────────────────────── FUTURE PLUGINS SUB-TAB ───────────────────────────── */}
      {subTab === "bundles" && (
        <div className="space-y-3.5">
          <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-white/[0.08] bg-white/[0.04] text-zinc-200">
                  <PuzzlePiece size={16} />
                </div>
                <div>
                  <div className="text-[13px] font-medium text-zinc-100">{t("Unified Plugin Packages")}</div>
                  <div className="text-[11px] text-zinc-500">
                    {t("Bundle MCP servers, skills, commands, and hooks into versioned packages.")}
                  </div>
                </div>
              </div>
              <span className={badgeClass({ tone: "muted", size: "sm" })}>
                {t("Coming soon")}
              </span>
            </div>
            <p className="text-[11.5px] leading-relaxed text-zinc-400">
              {t("Plugins will support both global (~/.ufoo) and project (.ufoo) installation scopes and apply uniformly to ufoo main agent and ucode. Today you can manage MCP servers and Skills directly from the tabs above.")}
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => setSubTab("mcp")}
              className="flex items-center justify-between rounded-xl border border-white/[0.07] bg-white/[0.02] p-3.5 text-left hover:border-white/[0.14] hover:bg-white/[0.04] transition-colors cursor-pointer"
            >
              <div className="space-y-0.5">
                <div className="flex items-center gap-1.5 text-[12px] font-medium text-zinc-100">
                  <McpIcon size={14} className="text-zinc-400" />
                  <span>{t("External MCP Servers")}</span>
                </div>
                <div className="text-[11px] text-zinc-500">
                  {mcpData?.projectServers?.length ?? 0} {t("Project")} · {mcpData?.globalServers?.length ?? 0} {t("Global")}
                </div>
              </div>
              <span className="font-mono text-[12px] text-zinc-300">{enabledMcpCount} →</span>
            </button>

            <button
              type="button"
              onClick={() => setSubTab("skills")}
              className="flex items-center justify-between rounded-xl border border-white/[0.07] bg-white/[0.02] p-3.5 text-left hover:border-white/[0.14] hover:bg-white/[0.04] transition-colors cursor-pointer"
            >
              <div className="space-y-0.5">
                <div className="flex items-center gap-1.5 text-[12px] font-medium text-zinc-100">
                  <Sparkle size={14} className="text-zinc-400" />
                  <span>{t("Skills")}</span>
                </div>
                <div className="text-[11px] text-zinc-500">
                  {skills.filter((s) => s.scope === "repo").length} {t("Project")} · {skills.filter((s) => s.scope === "user").length} {t("Global")}
                </div>
              </div>
              <span className="font-mono text-[12px] text-zinc-300">{enabledSkillsCount} →</span>
            </button>
          </div>
        </div>
      )}

      {showSkillsMarket && (
        <SkillsMarket
          projectRoot={hasProject ? state.activeRoot : ""}
          hasProject={hasProject}
          initialTab="market"
          onClose={() => {
            setShowSkillsMarket(false);
            void loadSkills(true);
          }}
          onUse={(draft) => {
            setShowSkillsMarket(false);
            dispatch({ type: "SET_SETTINGS_MODAL", open: false });
            window.dispatchEvent(new CustomEvent("ufoo:fill-composer", { detail: { text: draft } }));
          }}
        />
      )}
    </div>
  );
}
