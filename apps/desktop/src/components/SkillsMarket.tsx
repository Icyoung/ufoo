import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  ArrowSquareOut,
  ArrowsClockwise,
  Check,
  CheckCircle,
  Copy,
  DownloadSimple,
  FileCode,
  FileText,
  Fire,
  FolderSimple,
  Globe,
  MagnifyingGlass,
  Package,
  Sparkle,
  Storefront,
  Trash,
  TrendUp,
  Trophy,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import { ufooBridge } from "../bridge/ufooClient";
import { t, useAppearance } from "../appearance";
import { DotGridLoader } from "./DotGridLoader";
import { MarkdownBlock } from "./MarkdownBlock";

export type SkillsModalTab = "installed" | "market";
type MarketBoard = "hot" | "trending" | "all-time";
type InstalledScopeFilter = "all" | "repo" | "user" | "builtin";

interface LocalSkillItem {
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
}

interface CatalogResponse {
  ok: boolean;
  error?: string;
  scope?: string;
  projectRoot?: string;
  skills?: LocalSkillItem[];
  errors?: Array<{ path: string; message: string }>;
}

interface SkillReadResponse {
  ok: boolean;
  error?: string;
  content?: string;
  body?: string;
  files?: string[];
}

interface SearchHit {
  source: string;
  name: string;
  installs?: number;
  rank?: number;
  installedScopes?: Array<"project" | "global">;
}

interface SkillPreview {
  source: string;
  name?: string;
  description: string;
  shortDescription?: string;
  workflowSummary?: string;
  triggers?: string[];
  body?: string;
  target: string;
  globalTarget?: string;
  installedProject?: boolean;
  installedGlobal?: boolean;
  files: string[];
  token: string;
}

interface MarketResponse {
  ok: boolean;
  error?: string;
  hits?: SearchHit[];
  preview?: SkillPreview;
  message?: string;
  draft?: string;
  cleanDraft?: string;
  scope?: "project" | "global";
  installedPath?: string;
  skillName?: string;
  alreadyInstalled?: boolean;
}

const MARKET_BOARDS: ReadonlyArray<{
  id: MarketBoard;
  label: string;
  icon: "hot" | "trending" | "all-time";
}> = [
  { id: "hot", label: "Hot", icon: "hot" },
  { id: "trending", label: "Trending", icon: "trending" },
  { id: "all-time", label: "All Time", icon: "all-time" },
];

const QUICK_TOPICS = ["ui", "react", "testing", "git", "review", "docs"] as const;
const PREVIEW_CACHE_TTL_MS = 10 * 60_000;

function formatInstalls(count?: number): string {
  if (!count || !Number.isFinite(count) || count <= 0) return "";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return count.toLocaleString();
}

function repoFromSource(source: string): string {
  const idx = source.indexOf("@");
  return idx >= 0 ? source.slice(0, idx) : source;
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

function scopeBadgeMeta(scope: string): { label: string; className: string } {
  if (scope === "repo" || scope === "project") {
    return {
      label: t("Project"),
      className: "border-emerald-500/25 bg-emerald-500/12 text-ui-emerald-300",
    };
  }
  if (scope === "user" || scope === "global") {
    return {
      label: t("Global"),
      className: "border-sky-500/25 bg-sky-500/12 text-ui-sky-300",
    };
  }
  if (scope === "system") {
    return {
      label: t("System"),
      className: "border-white/[0.09] bg-white/[0.05] text-zinc-400",
    };
  }
  return {
    label: t("Built-in"),
    className: "border-white/[0.09] bg-white/[0.05] text-zinc-400",
  };
}

function shortenHomePath(fullPath: string): string {
  if (!fullPath) return "";
  return fullPath.replace(/^\/(?:Users|home)\/[^/]+/, "~");
}

function ListSkeleton({ rows = 7 }: { rows?: number }) {
  return (
    <div className="space-y-1 p-2" aria-busy="true" aria-label={t("Loading…")}>
      {Array.from({ length: rows }).map((_, i) => (
        <div
          key={i}
          className="flex items-center gap-2.5 rounded-xl border border-transparent px-2.5 py-2.5 animate-pulse"
        >
          <div className="h-6 w-7 shrink-0 rounded-md bg-white/[0.06]" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex items-center gap-2">
              <div className="h-3.5 rounded bg-white/[0.09]" style={{ width: `${46 + ((i * 19) % 34)}%` }} />
              <div className="h-3.5 w-12 rounded-full bg-white/[0.05]" />
            </div>
            <div className="h-2.5 rounded bg-white/[0.05]" style={{ width: `${60 + ((i * 13) % 28)}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}

function DetailSkeleton({ label }: { label: string }) {
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2.5 rounded-xl border border-white/[0.07] bg-white/[0.025] px-3.5 py-3 text-[12px] text-zinc-400">
        <DotGridLoader size="sm" colorClass="bg-zinc-300" />
        <span>{label}</span>
      </div>
      <div className="space-y-2.5 animate-pulse">
        <div className="h-3.5 w-3/4 rounded bg-white/[0.08]" />
        <div className="h-3.5 w-11/12 rounded bg-white/[0.06]" />
        <div className="h-3.5 w-2/3 rounded bg-white/[0.05]" />
      </div>
      <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3.5 space-y-2 animate-pulse">
        <div className="h-3 w-28 rounded bg-white/[0.08]" />
        <div className="h-3 w-full rounded bg-white/[0.05]" />
        <div className="h-3 w-5/6 rounded bg-white/[0.05]" />
        <div className="h-3 w-4/5 rounded bg-white/[0.05]" />
      </div>
    </div>
  );
}

export function SkillsMarket({
  projectRoot,
  hasProject = Boolean(projectRoot),
  initialTab = "market",
  initialQuery = "",
  onClose,
  onUse,
  onOpenFile,
}: {
  projectRoot: string;
  hasProject?: boolean;
  initialTab?: SkillsModalTab;
  initialQuery?: string;
  onClose: () => void;
  onUse: (draft: string) => void;
  onOpenFile?: (path: string) => void;
}) {
  useAppearance();

  const [tab, setTab] = useState<SkillsModalTab>(initialTab);
  const [mobileShowDetail, setMobileShowDetail] = useState(false);

  // ── Installed Skills state ───────────────────────────────────────
  const [localSkills, setLocalSkills] = useState<LocalSkillItem[]>([]);
  const [localErrors, setLocalErrors] = useState<Array<{ path: string; message: string }>>([]);
  const [localLoading, setLocalLoading] = useState(true);
  const [localRefreshing, setLocalRefreshing] = useState(false);
  const [localError, setLocalError] = useState("");
  const [localFilter, setLocalFilter] = useState("");
  const [scopeFilter, setScopeFilter] = useState<InstalledScopeFilter>("all");
  const [selectedLocalPath, setSelectedLocalPath] = useState<string>("");
  const [localDocCache, setLocalDocCache] = useState<Record<string, { body: string; files: string[] }>>({});
  const [localDocLoading, setLocalDocLoading] = useState(false);
  const [localDocError, setLocalDocError] = useState("");
  const [confirmRemovePath, setConfirmRemovePath] = useState<string>("");
  const [removingPath, setRemovingPath] = useState<string>("");
  const [copiedPath, setCopiedPath] = useState<string>("");

  // ── Market state ─────────────────────────────────────────────────
  const [board, setBoard] = useState<MarketBoard>("hot");
  const [query, setQuery] = useState(initialQuery);
  const [submittedQuery, setSubmittedQuery] = useState(initialQuery.trim());
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [marketLoading, setMarketLoading] = useState(false);
  const [marketError, setMarketError] = useState("");
  const [selectedHit, setSelectedHit] = useState<SearchHit | null>(null);
  const [preview, setPreview] = useState<SkillPreview | null>(null);
  const [previewLoadingSource, setPreviewLoadingSource] = useState<string>("");
  const [previewError, setPreviewError] = useState("");
  const [installingScope, setInstallingScope] = useState<"project" | "global" | null>(null);
  const [installError, setInstallError] = useState("");
  const [installNotice, setInstallNotice] = useState<{
    source: string;
    scope: "project" | "global";
    message: string;
    draft: string;
    alreadyInstalled?: boolean;
  } | null>(null);

  const marketLoadedOnceRef = useRef(false);
  const latestCatalogReqRef = useRef(0);
  const latestLocalReadReqRef = useRef(0);
  const latestMarketReqRef = useRef(0);
  const latestPreviewReqRef = useRef(0);
  const previewCacheRef = useRef<Map<string, { data: SkillPreview; at: number }>>(new Map());
  const boardCacheRef = useRef<Map<MarketBoard, SearchHit[]>>(new Map());
  const marketInputRef = useRef<HTMLInputElement>(null);
  const localInputRef = useRef<HTMLInputElement>(null);
  const debounceTimerRef = useRef<number | null>(null);

  // ── Load Installed Catalog ───────────────────────────────────────
  const loadCatalog = useCallback(
    async (fresh = false) => {
      const reqId = ++latestCatalogReqRef.current;
      if (fresh) setLocalRefreshing(true);
      else setLocalLoading(true);
      setLocalError("");
      try {
        const res = await ufooBridge.sendCommand<CatalogResponse>("skills.catalog", {
          projectRoot: hasProject ? projectRoot : "",
          fresh,
        });
        if (reqId !== latestCatalogReqRef.current) return;
        if (!res?.ok) throw new Error(res?.error || t("Could not load local skills"));
        const skills = Array.isArray(res.skills) ? res.skills : [];
        setLocalSkills(skills);
        setLocalErrors(Array.isArray(res.errors) ? res.errors : []);
        setSelectedLocalPath((prev) => {
          if (prev && skills.some((s) => s.path === prev)) return prev;
          return skills[0]?.path || "";
        });
      } catch (err) {
        if (reqId === latestCatalogReqRef.current) {
          setLocalError(err instanceof Error ? err.message : t("Could not load local skills"));
        }
      } finally {
        if (reqId === latestCatalogReqRef.current) {
          setLocalLoading(false);
          setLocalRefreshing(false);
        }
      }
    },
    [hasProject, projectRoot]
  );

  // ── Load Market Leaderboard / Search ─────────────────────────────
  const loadMarket = useCallback(
    async (rawQuery: string, targetBoard: MarketBoard, { bypassCache = false } = {}) => {
      const trimmed = rawQuery.trim();
      const reqId = ++latestMarketReqRef.current;
      setSubmittedQuery(trimmed);
      setMarketError("");

      if (!trimmed && !bypassCache) {
        const cachedBoard = boardCacheRef.current.get(targetBoard);
        if (cachedBoard) {
          setHits(cachedBoard);
          setMarketLoading(false);
          return;
        }
      }

      setMarketLoading(true);
      if (!trimmed && !boardCacheRef.current.has(targetBoard)) {
        setHits(null);
      } else if (trimmed) {
        setHits(null);
      }

      try {
        const res = await ufooBridge.sendCommand<MarketResponse>("skills.market", {
          projectRoot: hasProject ? projectRoot : "",
          action: "market",
          value: trimmed,
          board: targetBoard,
        });
        if (reqId !== latestMarketReqRef.current) return;
        if (!res?.ok) throw new Error(res?.error || t("Could not load skills.sh"));
        const nextHits = Array.isArray(res.hits) ? res.hits : [];
        if (!trimmed) boardCacheRef.current.set(targetBoard, nextHits);
        setHits(nextHits);
      } catch (err) {
        if (reqId === latestMarketReqRef.current) {
          setMarketError(err instanceof Error ? err.message : t("Could not load skills.sh"));
        }
      } finally {
        if (reqId === latestMarketReqRef.current) {
          setMarketLoading(false);
        }
      }
    },
    [hasProject, projectRoot]
  );

  // ── Load Market Preview ──────────────────────────────────────────
  const loadPreview = useCallback(
    async (hit: SearchHit, { bypassCache = false } = {}) => {
      setSelectedHit(hit);
      setMobileShowDetail(true);
      setPreviewError("");
      setInstallError("");
      setInstallNotice((prev) => (prev?.source === hit.source ? prev : null));

      if (!bypassCache) {
        const cached = previewCacheRef.current.get(hit.source);
        if (cached && Date.now() - cached.at < PREVIEW_CACHE_TTL_MS) {
          setPreview(cached.data);
          setPreviewLoadingSource("");
          return;
        }
      }

      const reqId = ++latestPreviewReqRef.current;
      setPreview(null);
      setPreviewLoadingSource(hit.source);
      try {
        const res = await ufooBridge.sendCommand<MarketResponse>("skills.market", {
          projectRoot: hasProject ? projectRoot : "",
          action: "preview",
          value: hit.source,
        });
        if (reqId !== latestPreviewReqRef.current) return;
        if (!res?.ok || !res.preview) throw new Error(res?.error || t("Could not preview skill"));
        previewCacheRef.current.set(hit.source, { data: res.preview, at: Date.now() });
        setPreview(res.preview);
      } catch (err) {
        if (reqId === latestPreviewReqRef.current) {
          setPreviewError(err instanceof Error ? err.message : t("Could not preview skill"));
        }
      } finally {
        if (reqId === latestPreviewReqRef.current) {
          setPreviewLoadingSource("");
        }
      }
    },
    [hasProject, projectRoot]
  );

  // ── Install from Market (Project or Global) ──────────────────────
  const handleInstall = useCallback(
    async (scope: "project" | "global") => {
      if (!preview) return;
      setInstallingScope(scope);
      setInstallError("");
      setInstallNotice(null);
      try {
        const res = await ufooBridge.sendCommand<MarketResponse>("skills.market", {
          projectRoot: hasProject ? projectRoot : "",
          action: "add",
          value: preview.token,
          scope,
        });
        if (!res?.ok) throw new Error(res?.error || t("Could not install skill"));

        const updatedPreview: SkillPreview = {
          ...preview,
          installedProject: preview.installedProject || scope === "project",
          installedGlobal: preview.installedGlobal || scope === "global",
        };
        setPreview(updatedPreview);
        previewCacheRef.current.set(preview.source, { data: updatedPreview, at: Date.now() });

        // Update installedScopes badge on current hits & cached boards
        const markInstalled = (list: SearchHit[] | null): SearchHit[] | null =>
          list
            ? list.map((h) => {
                if (h.source !== preview.source && h.name.toLowerCase() !== (preview.name || "").toLowerCase()) {
                  return h;
                }
                const scopes = new Set<"project" | "global">(h.installedScopes || []);
                scopes.add(scope);
                return { ...h, installedScopes: Array.from(scopes) };
              })
            : list;
        setHits((prev) => markInstalled(prev));
        for (const [k, v] of boardCacheRef.current.entries()) {
          boardCacheRef.current.set(k, markInstalled(v) || v);
        }

        setInstallNotice({
          source: preview.source,
          scope,
          message: res.message || "",
          draft: res.cleanDraft || res.draft || "",
          alreadyInstalled: res.alreadyInstalled,
        });

        // Refresh installed catalog in background so tab count & list stay synced
        void loadCatalog(true);
      } catch (err) {
        setInstallError(err instanceof Error ? err.message : t("Could not install skill"));
      } finally {
        setInstallingScope(null);
      }
    },
    [hasProject, loadCatalog, preview, projectRoot]
  );

  // ── Remove Installed Skill ───────────────────────────────────────
  const handleRemoveSkill = useCallback(
    async (skill: LocalSkillItem) => {
      setRemovingPath(skill.path);
      setLocalError("");
      try {
        const res = await ufooBridge.sendCommand<{ ok?: boolean; error?: string }>("skills.remove", {
          projectRoot: hasProject ? projectRoot : "",
          path: skill.path,
          scope: skill.scope,
        });
        if (!res?.ok) throw new Error(res?.error || t("Could not remove skill"));
        setConfirmRemovePath("");
        previewCacheRef.current.clear();
        boardCacheRef.current.clear();
        await loadCatalog(true);
      } catch (err) {
        setLocalError(err instanceof Error ? err.message : t("Could not remove skill"));
      } finally {
        setRemovingPath("");
      }
    },
    [hasProject, loadCatalog, projectRoot]
  );

  // ── Initial load ─────────────────────────────────────────────────
  useEffect(() => {
    void loadCatalog(true);
  }, [loadCatalog]);

  useEffect(() => {
    if (tab === "market" && !marketLoadedOnceRef.current) {
      marketLoadedOnceRef.current = true;
      const startQuery = initialQuery.trim().length >= 2 ? initialQuery.trim() : "";
      void loadMarket(startQuery, board);
    }
  }, [tab, board, initialQuery, loadMarket]);

  // Focus appropriate search input when switching tabs
  useEffect(() => {
    const id = window.requestAnimationFrame(() => {
      if (tab === "market") marketInputRef.current?.focus();
      else localInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(id);
  }, [tab]);

  // Esc key to close modal
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  // Clean up debounce timer on unmount
  useEffect(() => {
    return () => {
      if (debounceTimerRef.current !== null) window.clearTimeout(debounceTimerRef.current);
    };
  }, []);

  // Load SKILL.md body for selected local skill
  const selectedLocalSkill = useMemo(
    () => localSkills.find((s) => s.path === selectedLocalPath) || null,
    [localSkills, selectedLocalPath]
  );

  useEffect(() => {
    if (tab !== "installed" || !selectedLocalSkill) return;
    if (localDocCache[selectedLocalSkill.path]) {
      setLocalDocError("");
      setLocalDocLoading(false);
      return;
    }
    const reqId = ++latestLocalReadReqRef.current;
    setLocalDocLoading(true);
    setLocalDocError("");
    void ufooBridge
      .sendCommand<SkillReadResponse>("skills.read", { path: selectedLocalSkill.path })
      .then((res) => {
        if (reqId !== latestLocalReadReqRef.current) return;
        if (!res?.ok) throw new Error(res?.error || t("Could not read SKILL.md"));
        setLocalDocCache((prev) => ({
          ...prev,
          [selectedLocalSkill.path]: {
            body: res.body || res.content || "",
            files: Array.isArray(res.files) ? res.files : [],
          },
        }));
      })
      .catch((err) => {
        if (reqId === latestLocalReadReqRef.current) {
          setLocalDocError(err instanceof Error ? err.message : t("Could not read SKILL.md"));
        }
      })
      .finally(() => {
        if (reqId === latestLocalReadReqRef.current) setLocalDocLoading(false);
      });
  }, [tab, selectedLocalSkill, localDocCache]);

  // Scope counts & filtered local skills
  const scopeCounts = useMemo(() => {
    let repo = 0;
    let user = 0;
    let builtin = 0;
    for (const s of localSkills) {
      if (s.scope === "repo") repo += 1;
      else if (s.scope === "user") user += 1;
      else builtin += 1;
    }
    return { all: localSkills.length, repo, user, builtin };
  }, [localSkills]);

  const filteredLocalSkills = useMemo(() => {
    const q = localFilter.trim().toLowerCase();
    return localSkills.filter((skill) => {
      if (scopeFilter === "repo" && skill.scope !== "repo") return false;
      if (scopeFilter === "user" && skill.scope !== "user") return false;
      if (scopeFilter === "builtin" && skill.scope !== "builtin" && skill.scope !== "system") return false;
      if (!q) return true;
      return (
        skill.name.toLowerCase().includes(q) ||
        skill.description.toLowerCase().includes(q) ||
        (skill.shortDescription || "").toLowerCase().includes(q) ||
        skill.source.toLowerCase().includes(q) ||
        skill.relativePath.toLowerCase().includes(q) ||
        (skill.triggers || []).some((tr) => tr.toLowerCase().includes(q))
      );
    });
  }, [localSkills, localFilter, scopeFilter]);

  // Keep selected local skill valid when filter changes
  useEffect(() => {
    if (filteredLocalSkills.length === 0) return;
    if (!filteredLocalSkills.some((s) => s.path === selectedLocalPath)) {
      setSelectedLocalPath(filteredLocalSkills[0].path);
    }
  }, [filteredLocalSkills, selectedLocalPath]);

  // Cross-reference live local skills onto market hits so badges always stay accurate
  const enrichedHits = useMemo(() => {
    if (!hits) return null;
    const projectSet = new Set(
      localSkills.filter((s) => s.scope === "repo").map((s) => s.name.toLowerCase())
    );
    const globalSet = new Set(
      localSkills.filter((s) => s.scope === "user").map((s) => s.name.toLowerCase())
    );
    return hits.map((hit) => {
      const key = hit.name.toLowerCase();
      const scopes = new Set<"project" | "global">(hit.installedScopes || []);
      if (projectSet.has(key)) scopes.add("project");
      else scopes.delete("project");
      if (globalSet.has(key)) scopes.add("global");
      else scopes.delete("global");
      return { ...hit, installedScopes: Array.from(scopes) };
    });
  }, [hits, localSkills]);

  const handleMarketInputChange = (next: string) => {
    setQuery(next);
    if (debounceTimerRef.current !== null) window.clearTimeout(debounceTimerRef.current);
    const trimmed = next.trim();
    if (!trimmed) {
      if (submittedQuery) void loadMarket("", board);
      return;
    }
    if (trimmed.length >= 2) {
      debounceTimerRef.current = window.setTimeout(() => {
        void loadMarket(trimmed, board);
      }, 380);
    }
  };

  const handleMarketSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (debounceTimerRef.current !== null) window.clearTimeout(debounceTimerRef.current);
    const trimmed = query.trim();
    if (!trimmed || trimmed.length >= 2) {
      void loadMarket(trimmed, board, { bypassCache: true });
    }
  };

  const handleCopyPath = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedPath(value);
      window.setTimeout(() => setCopiedPath((prev) => (prev === value ? "" : prev)), 1500);
    } catch {
      /* Ignore clipboard errors */
    }
  };

  const handleSelectBoard = (nextBoard: MarketBoard) => {
    setBoard(nextBoard);
    if (!submittedQuery) {
      void loadMarket("", nextBoard);
    }
  };

  // Matching local draft for an already-installed market skill
  const installedMarketDraft = useMemo(() => {
    if (!preview) return "";
    const targetName = (preview.name || selectedHit?.name || "").toLowerCase();
    const match =
      localSkills.find((s) => s.scope === "repo" && s.name.toLowerCase() === targetName) ||
      localSkills.find((s) => s.scope === "user" && s.name.toLowerCase() === targetName);
    return match?.draft || installNotice?.draft || "";
  }, [preview, selectedHit, localSkills, installNotice]);

  const activeLocalDoc = selectedLocalSkill ? localDocCache[selectedLocalSkill.path] : undefined;

  const modal = (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-3 md:p-6"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="skills-hub-title"
        onClick={(e) => e.stopPropagation()}
        className="flex h-[88dvh] md:h-[640px] max-h-[90dvh] md:max-h-[86vh] w-full max-w-[940px] flex-col overflow-hidden rounded-2xl border border-white/[0.11] bg-ui-panel text-zinc-100 shadow-2xl"
      >
        {/* ── Top Header Bar ────────────────────────────────────────── */}
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-white/[0.07] bg-zinc-950/60 px-4 py-3 md:px-5">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex items-center gap-2">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-white/[0.09] bg-white/[0.05] text-zinc-200">
                {tab === "market" ? <Storefront size={15} /> : <Sparkle size={15} />}
              </div>
              <h2 id="skills-hub-title" className="text-[14px] font-semibold tracking-tight text-zinc-100">
                {t("Skills")}
              </h2>
            </div>

            {/* Segmented Tab Switcher */}
            <div
              role="tablist"
              aria-label={t("Skills views")}
              className="inline-flex items-center rounded-xl border border-white/[0.08] bg-zinc-900/90 p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab === "installed"}
                onClick={() => {
                  setTab("installed");
                  setMobileShowDetail(false);
                }}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] font-medium transition-colors cursor-pointer ${
                  tab === "installed"
                    ? "bg-white/[0.11] text-white shadow-xs"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                <Package size={13} />
                <span>{t("Installed")}</span>
                <span className="rounded-full bg-white/[0.08] px-1.5 py-0.2 font-mono text-[10px] text-zinc-300">
                  {localSkills.length}
                </span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "market"}
                onClick={() => {
                  setTab("market");
                  setMobileShowDetail(false);
                }}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] font-medium transition-colors cursor-pointer ${
                  tab === "market"
                    ? "bg-white/[0.11] text-white shadow-xs"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                <Storefront size={13} />
                <span>{t("Skills Market")}</span>
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {tab === "installed" ? (
              <button
                type="button"
                disabled={localRefreshing || localLoading}
                onClick={() => void loadCatalog(true)}
                title={t("Rescan project skills")}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.04] px-2.5 py-1.5 text-[11.5px] font-medium text-zinc-300 hover:bg-white/[0.09] hover:text-white disabled:opacity-50 transition-colors cursor-pointer"
              >
                <ArrowsClockwise size={13} className={localRefreshing ? "animate-spin" : ""} />
                <span className="hidden sm:inline">{t("Refresh")}</span>
              </button>
            ) : (
              <a
                href="https://skills.sh/hot"
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.04] px-2.5 py-1.5 text-[11.5px] font-medium text-zinc-300 hover:bg-white/[0.09] hover:text-white transition-colors"
              >
                <span>skills.sh</span>
                <ArrowSquareOut size={12} className="text-zinc-400" />
              </a>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label={t("Close")}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 hover:bg-white/[0.08] hover:text-white transition-colors cursor-pointer"
            >
              <X size={15} />
            </button>
          </div>
        </header>

        {/* ── Main Split Master-Detail Content ─────────────────────── */}
        {tab === "installed" ? (
          <div className="flex flex-1 min-h-0 overflow-hidden">
            {/* Left List Pane */}
            <aside
              className={`${
                mobileShowDetail ? "hidden md:flex" : "flex"
              } w-full md:w-[345px] lg:w-[375px] shrink-0 flex-col border-r border-white/[0.07] bg-zinc-950/35`}
            >
              {/* Search & Scope Filter */}
              <div className="shrink-0 space-y-2 border-b border-white/[0.06] p-3">
                <div className="relative flex items-center">
                  <MagnifyingGlass
                    size={14}
                    className="pointer-events-none absolute left-2.5 text-zinc-500"
                  />
                  <input
                    ref={localInputRef}
                    type="text"
                    value={localFilter}
                    onChange={(e) => setLocalFilter(e.target.value)}
                    placeholder={t("Filter installed skills…")}
                    aria-label={t("Filter installed skills…")}
                    className="w-full rounded-xl border border-white/[0.09] bg-black/25 py-1.5 pl-8 pr-7 font-sans text-[12.5px] text-zinc-100 placeholder:text-zinc-500 focus:border-white/[0.22] focus:outline-none transition-colors"
                  />
                  {localFilter && (
                    <button
                      type="button"
                      onClick={() => setLocalFilter("")}
                      aria-label={t("Clear")}
                      className="absolute right-2 flex h-4 w-4 items-center justify-center rounded text-zinc-500 hover:text-zinc-200 cursor-pointer"
                    >
                      <X size={11} />
                    </button>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1">
                  {(
                    [
                      { id: "all" as const, label: t("All"), count: scopeCounts.all },
                      ...(hasProject
                        ? [{ id: "repo" as const, label: t("Project"), count: scopeCounts.repo }]
                        : []),
                      { id: "user" as const, label: t("Global"), count: scopeCounts.user },
                      { id: "builtin" as const, label: t("Built-in"), count: scopeCounts.builtin },
                    ]
                  ).map((pill) => {
                    const active = scopeFilter === pill.id;
                    return (
                      <button
                        key={pill.id}
                        type="button"
                        onClick={() => setScopeFilter(pill.id)}
                        className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                          active
                            ? "bg-white/[0.11] text-white"
                            : "text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200"
                        }`}
                      >
                        <span>{pill.label}</span>
                        <span className="font-mono text-[10px] opacity-65">{pill.count}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Scrollable Installed Skills List */}
              <div className="flex-1 overflow-y-auto p-2">
                {localLoading && localSkills.length === 0 ? (
                  <ListSkeleton rows={6} />
                ) : localError ? (
                  <div className="m-2 rounded-xl border border-rose-500/25 bg-rose-500/10 p-3.5 text-[12px] text-ui-rose-200 space-y-2">
                    <div className="flex items-start gap-2">
                      <WarningCircle size={15} className="mt-0.5 shrink-0" />
                      <span>{localError}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void loadCatalog(true)}
                      className="rounded-lg border border-white/[0.12] bg-white/[0.06] px-2.5 py-1 text-[11.5px] font-medium text-zinc-100 hover:bg-white/[0.12] cursor-pointer"
                    >
                      {t("Retry")}
                    </button>
                  </div>
                ) : filteredLocalSkills.length === 0 ? (
                  <div className="flex flex-col items-center justify-center px-4 py-10 text-center space-y-3">
                    <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-white/[0.08] bg-white/[0.03] text-zinc-500">
                      <Sparkle size={18} />
                    </div>
                    <div className="space-y-1">
                      <div className="text-[12.5px] font-medium text-zinc-200">
                        {localFilter
                          ? t("No matching skills")
                          : scopeFilter === "repo"
                          ? t("No project skills yet")
                          : t("No skills found")}
                      </div>
                      <p className="text-[11.5px] text-zinc-500 leading-relaxed max-w-[240px]">
                        {scopeFilter === "repo"
                          ? t("Install skills from the market into .agents/skills or place SKILL.md under .claude/skills.")
                          : t("Browse skills.sh to discover and install skills for your project or globally.")}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setTab("market")}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-[12px] font-medium text-[#fff] hover:bg-blue-500 transition-colors cursor-pointer"
                    >
                      <Storefront size={13} />
                      <span>{t("Browse Skills Market")}</span>
                    </button>
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    {filteredLocalSkills.map((skill) => {
                      const active = skill.path === selectedLocalPath;
                      const badge = scopeBadgeMeta(skill.scope);
                      const summary = skill.shortDescription || skill.description;
                      return (
                        <div
                          key={skill.path}
                          role="button"
                          tabIndex={0}
                          onClick={() => {
                            setSelectedLocalPath(skill.path);
                            setConfirmRemovePath("");
                            setMobileShowDetail(true);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              setSelectedLocalPath(skill.path);
                              setConfirmRemovePath("");
                              setMobileShowDetail(true);
                            }
                          }}
                          className={`group flex w-full items-start justify-between gap-2 rounded-xl border px-2.5 py-2.5 text-left transition-colors cursor-pointer ${
                            active
                              ? "border-white/[0.12] bg-white/[0.08]"
                              : "border-transparent hover:bg-white/[0.04]"
                          }`}
                        >
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="truncate text-[12.5px] font-medium text-zinc-100">
                                {skill.name}
                              </span>
                              <span
                                className={`shrink-0 rounded-full border px-1.5 py-0.2 text-[9.5px] font-medium ${badge.className}`}
                              >
                                {badge.label}
                              </span>
                            </div>
                            <p className="line-clamp-1 text-[11px] text-zinc-400">
                              {summary}
                            </p>
                            <div className="flex items-center gap-1.5 font-mono text-[10px] text-zinc-500">
                              <span>{formatSourceLabel(skill.source)}</span>
                            </div>
                          </div>

                          {hasProject && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onUse(skill.draft);
                              }}
                              title={t("Use in composer")}
                              className={`shrink-0 self-center rounded-lg border px-2 py-1 text-[11px] font-medium transition-all cursor-pointer ${
                                active
                                  ? "border-white/[0.14] bg-white/[0.09] text-zinc-100 hover:bg-blue-600 hover:border-blue-500 hover:text-[#fff]"
                                  : "border-transparent bg-transparent text-zinc-400 opacity-0 group-hover:opacity-100 hover:border-white/[0.12] hover:bg-white/[0.08] hover:text-zinc-100"
                              }`}
                            >
                              {t("Use")}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {localErrors.length > 0 && (
                  <div className="mt-2 rounded-xl border border-amber-500/20 bg-amber-500/8 px-3 py-2 text-[11px] text-ui-amber-300">
                    {t("{name} skill file(s) had parse warnings", String(localErrors.length))}
                  </div>
                )}
              </div>
            </aside>

            {/* Right Detail Pane (Installed Skill) */}
            <section
              className={`${
                mobileShowDetail ? "flex" : "hidden md:flex"
              } flex-1 min-w-0 flex-col bg-ui-panel`}
            >
              {!selectedLocalSkill ? (
                <div className="flex flex-1 flex-col items-center justify-center p-8 text-center text-zinc-500 space-y-2">
                  <Sparkle size={22} className="opacity-50" />
                  <p className="text-[12.5px]">{t("Select a skill to inspect its instructions and files.")}</p>
                </div>
              ) : (
                <>
                  {/* Detail Header */}
                  <div className="shrink-0 border-b border-white/[0.06] px-5 py-4 space-y-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setMobileShowDetail(false)}
                            className="md:hidden flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 hover:bg-white/[0.08] hover:text-white cursor-pointer"
                          >
                            <ArrowLeft size={14} />
                          </button>
                          <h3 className="truncate text-[15px] font-semibold text-zinc-100">
                            {selectedLocalSkill.name}
                          </h3>
                          <span
                            className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                              scopeBadgeMeta(selectedLocalSkill.scope).className
                            }`}
                          >
                            {scopeBadgeMeta(selectedLocalSkill.scope).label}
                          </span>
                          <span className="shrink-0 rounded-md bg-white/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                            {formatSourceLabel(selectedLocalSkill.source)}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 font-mono text-[11px] text-zinc-500">
                          <span className="truncate" title={selectedLocalSkill.path}>
                            {shortenHomePath(selectedLocalSkill.relativePath || selectedLocalSkill.path)}
                          </span>
                          <button
                            type="button"
                            onClick={() => void handleCopyPath(selectedLocalSkill.path)}
                            title={t("Copy path")}
                            className="shrink-0 rounded p-0.5 text-zinc-500 hover:bg-white/[0.08] hover:text-zinc-200 cursor-pointer"
                          >
                            {copiedPath === selectedLocalSkill.path ? (
                              <Check size={12} className="text-ui-emerald-400" />
                            ) : (
                              <Copy size={12} />
                            )}
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* Action Buttons */}
                    <div className="flex flex-wrap items-center gap-2">
                      {hasProject ? (
                        <button
                          type="button"
                          onClick={() => onUse(selectedLocalSkill.draft)}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-1.5 text-[12px] font-medium text-[#fff] hover:bg-blue-500 transition-colors cursor-pointer"
                        >
                          <Sparkle size={13} />
                          <span>{t("Use in composer")}</span>
                        </button>
                      ) : (
                        <span className="rounded-lg border border-white/[0.07] bg-white/[0.03] px-2.5 py-1.5 text-[11.5px] text-zinc-500">
                          {t("Open a project to use this skill in composer")}
                        </span>
                      )}

                      {onOpenFile && (
                        <button
                          type="button"
                          onClick={() => {
                            onOpenFile(selectedLocalSkill.path);
                            onClose();
                          }}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.09] bg-white/[0.04] px-3 py-1.5 text-[12px] font-medium text-zinc-200 hover:bg-white/[0.09] hover:text-white transition-colors cursor-pointer"
                        >
                          <FileText size={13} />
                          <span>{t("Open SKILL.md")}</span>
                        </button>
                      )}

                      {selectedLocalSkill.removable && (
                        confirmRemovePath === selectedLocalSkill.path ? (
                          <div className="ml-auto inline-flex items-center gap-1.5">
                            <span className="text-[11.5px] text-ui-rose-300">{t("Remove this skill?")}</span>
                            <button
                              type="button"
                              disabled={removingPath === selectedLocalSkill.path}
                              onClick={() => void handleRemoveSkill(selectedLocalSkill)}
                              className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-600/90 px-2.5 py-1 text-[11.5px] font-medium text-[#fff] hover:bg-rose-500 disabled:opacity-50 cursor-pointer"
                            >
                              {removingPath === selectedLocalSkill.path ? (
                                <>
                                  <DotGridLoader size="xs" colorClass="bg-white" />
                                  <span>{t("Removing…")}</span>
                                </>
                              ) : (
                                <span>{t("Confirm")}</span>
                              )}
                            </button>
                            <button
                              type="button"
                              disabled={removingPath === selectedLocalSkill.path}
                              onClick={() => setConfirmRemovePath("")}
                              className="rounded-lg px-2 py-1 text-[11.5px] text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-200 cursor-pointer"
                            >
                              {t("Cancel")}
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmRemovePath(selectedLocalSkill.path)}
                            className="ml-auto inline-flex items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.03] px-2.5 py-1.5 text-[11.5px] text-zinc-400 hover:border-rose-500/30 hover:bg-rose-500/10 hover:text-ui-rose-300 transition-colors cursor-pointer"
                          >
                            <Trash size={13} />
                            <span>{t("Uninstall")}</span>
                          </button>
                        )
                      )}
                    </div>
                  </div>

                  {/* Detail Scrollable Body */}
                  <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
                    <p className="text-[12.5px] leading-relaxed text-zinc-300 selectable-text">
                      {selectedLocalSkill.description}
                    </p>

                    {selectedLocalSkill.triggers && selectedLocalSkill.triggers.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] text-zinc-500">{t("Triggers")}:</span>
                        {selectedLocalSkill.triggers.map((trig) => (
                          <span
                            key={trig}
                            className="rounded-md border border-white/[0.07] bg-white/[0.04] px-2 py-0.5 font-mono text-[10.5px] text-zinc-300"
                          >
                            {trig}
                          </span>
                        ))}
                      </div>
                    )}

                    {activeLocalDoc && activeLocalDoc.files.length > 0 && (
                      <details className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-2.5 text-[12px]">
                        <summary className="flex items-center gap-2 font-medium text-zinc-300 cursor-pointer select-none">
                          <FileCode size={13} className="text-zinc-400" />
                          <span>
                            {t("Files")} ({activeLocalDoc.files.length})
                          </span>
                        </summary>
                        <ul className="mt-2.5 max-h-36 space-y-1 overflow-y-auto border-t border-white/[0.06] pt-2 font-mono text-[11px] text-zinc-400">
                          {activeLocalDoc.files.map((file) => (
                            <li key={file} className="truncate">
                              {file}
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}

                    <div className="space-y-2">
                      <div className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                        SKILL.md
                      </div>
                      {localDocLoading ? (
                        <DetailSkeleton label={t("Reading SKILL.md…")} />
                      ) : localDocError ? (
                        <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 p-3 text-[12px] text-ui-rose-200">
                          {localDocError}
                        </div>
                      ) : activeLocalDoc?.body ? (
                        <div className="rounded-xl border border-white/[0.07] bg-zinc-950/45 p-4 text-[12.5px] text-zinc-200 selectable-text">
                          <MarkdownBlock text={activeLocalDoc.body} />
                        </div>
                      ) : (
                        <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-4 text-[12px] text-zinc-500">
                          {t("No additional instructions in SKILL.md.")}
                        </div>
                      )}
                    </div>
                  </div>
                </>
              )}
            </section>
          </div>
        ) : (
          /* ── Skills Market Tab ─────────────────────────────────────── */
          <div className="flex flex-1 min-h-0 overflow-hidden">
            {/* Left Market Browser Pane */}
            <aside
              className={`${
                mobileShowDetail ? "hidden md:flex" : "flex"
              } w-full md:w-[355px] lg:w-[385px] shrink-0 flex-col border-r border-white/[0.07] bg-zinc-950/35`}
            >
              {/* Search Bar + Board Switcher */}
              <div className="shrink-0 space-y-2.5 border-b border-white/[0.06] p-3">
                <form onSubmit={handleMarketSubmit} className="flex items-center gap-1.5">
                  <div className="relative flex flex-1 items-center min-w-0">
                    <MagnifyingGlass
                      size={14}
                      className="pointer-events-none absolute left-2.5 text-zinc-500"
                    />
                    <input
                      ref={marketInputRef}
                      type="text"
                      value={query}
                      onChange={(e) => handleMarketInputChange(e.target.value)}
                      placeholder={t("Search skills.sh")}
                      aria-label={t("Search skills.sh")}
                      className="w-full rounded-xl border border-white/[0.09] bg-black/25 py-1.5 pl-8 pr-7 font-sans text-[12.5px] text-zinc-100 placeholder:text-zinc-500 focus:border-white/[0.22] focus:outline-none transition-colors"
                    />
                    {query && (
                      <button
                        type="button"
                        onClick={() => {
                          setQuery("");
                          if (debounceTimerRef.current !== null) window.clearTimeout(debounceTimerRef.current);
                          void loadMarket("", board);
                        }}
                        aria-label={t("Clear")}
                        className="absolute right-2 flex h-4 w-4 items-center justify-center rounded text-zinc-500 hover:text-zinc-200 cursor-pointer"
                      >
                        <X size={11} />
                      </button>
                    )}
                  </div>
                  <button
                    type="submit"
                    disabled={marketLoading || (query.trim().length > 0 && query.trim().length < 2)}
                    className="inline-flex h-[32px] shrink-0 items-center justify-center gap-1.5 rounded-xl border border-white/[0.1] bg-white/[0.06] px-3 text-[12px] font-medium text-zinc-200 hover:bg-white/[0.12] hover:text-white disabled:opacity-45 transition-colors cursor-pointer"
                  >
                    {marketLoading && submittedQuery ? (
                      <DotGridLoader size="xs" colorClass="bg-zinc-200" />
                    ) : (
                      <span>{t("Search")}</span>
                    )}
                  </button>
                </form>

                {submittedQuery ? (
                  <div className="flex items-center justify-between gap-2 px-0.5 text-[11.5px]">
                    <div className="flex items-center gap-1.5 min-w-0 text-zinc-400">
                      <span className="truncate">
                        {t("Search results")}: <span className="text-zinc-200 font-medium">“{submittedQuery}”</span>
                      </span>
                      {enrichedHits && !marketLoading && (
                        <span className="shrink-0 font-mono text-[10px] text-zinc-500">
                          ({enrichedHits.length})
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setQuery("");
                        if (debounceTimerRef.current !== null) window.clearTimeout(debounceTimerRef.current);
                        void loadMarket("", board);
                      }}
                      className="shrink-0 text-[11px] font-medium text-zinc-400 hover:text-zinc-100 transition-colors cursor-pointer"
                    >
                      {t("Back to Hot")}
                    </button>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {/* Leaderboard Tabs */}
                    <div className="grid grid-cols-3 gap-1 rounded-xl border border-white/[0.07] bg-zinc-900/80 p-0.5">
                      {MARKET_BOARDS.map((b) => {
                        const active = board === b.id;
                        return (
                          <button
                            key={b.id}
                            type="button"
                            onClick={() => handleSelectBoard(b.id)}
                            className={`inline-flex items-center justify-center gap-1 rounded-lg py-1 text-[11.5px] font-medium transition-colors cursor-pointer ${
                              active
                                ? "bg-white/[0.11] text-white"
                                : "text-zinc-400 hover:text-zinc-200"
                            }`}
                          >
                            {b.icon === "hot" && <Fire size={12} className={active ? "text-ui-amber-300" : ""} />}
                            {b.icon === "trending" && <TrendUp size={12} className={active ? "text-ui-emerald-300" : ""} />}
                            {b.icon === "all-time" && <Trophy size={12} className={active ? "text-ui-sky-300" : ""} />}
                            <span>{t(b.label)}</span>
                          </button>
                        );
                      })}
                    </div>

                    {/* Quick Topic Chips */}
                    <div className="flex flex-wrap items-center gap-1">
                      {QUICK_TOPICS.map((topic) => (
                        <button
                          key={topic}
                          type="button"
                          onClick={() => {
                            setQuery(topic);
                            if (debounceTimerRef.current !== null) window.clearTimeout(debounceTimerRef.current);
                            void loadMarket(topic, board);
                          }}
                          className="rounded-md border border-white/[0.06] bg-white/[0.03] px-1.5 py-0.5 font-mono text-[10px] text-zinc-400 hover:border-white/[0.14] hover:bg-white/[0.08] hover:text-zinc-100 transition-colors cursor-pointer"
                        >
                          {topic}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Scrollable Market Results */}
              <div className="flex-1 overflow-y-auto p-2">
                {marketLoading && !enrichedHits ? (
                  <>
                    <div className="flex items-center gap-2 px-2.5 pt-1 pb-1.5 text-[11.5px] text-zinc-400">
                      <DotGridLoader size="xs" colorClass="bg-zinc-300" />
                      <span>
                        {submittedQuery ? t("Searching skills.sh…") : t("Loading skills.sh…")}
                      </span>
                    </div>
                    <ListSkeleton rows={7} />
                  </>
                ) : marketError && !enrichedHits ? (
                  <div className="m-2 rounded-xl border border-rose-500/25 bg-rose-500/10 p-4 text-[12px] text-ui-rose-200 space-y-3">
                    <div className="flex items-start gap-2">
                      <WarningCircle size={15} className="mt-0.5 shrink-0" />
                      <span className="leading-relaxed">{marketError}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void loadMarket(submittedQuery, board, { bypassCache: true })}
                        className="rounded-lg border border-white/[0.14] bg-white/[0.08] px-3 py-1 text-[11.5px] font-medium text-zinc-100 hover:bg-white/[0.14] cursor-pointer"
                      >
                        {t("Retry")}
                      </button>
                      <a
                        href="https://skills.sh/hot"
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11.5px] text-zinc-300 hover:bg-white/[0.06] hover:text-white"
                      >
                        <span>{t("Open skills.sh")}</span>
                        <ArrowSquareOut size={11} />
                      </a>
                    </div>
                  </div>
                ) : enrichedHits && enrichedHits.length === 0 ? (
                  <div className="flex flex-col items-center justify-center px-4 py-12 text-center space-y-2">
                    <MagnifyingGlass size={20} className="text-zinc-600" />
                    <div className="text-[12.5px] font-medium text-zinc-300">{t("No matching skills")}</div>
                    <p className="text-[11.5px] text-zinc-500 max-w-[220px]">
                      {t("Try a broader keyword or browse the leaderboard.")}
                    </p>
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    {enrichedHits?.map((hit) => {
                      const active = selectedHit?.source === hit.source;
                      const isRowLoading = previewLoadingSource === hit.source;
                      const repo = repoFromSource(hit.source);
                      const installsText = formatInstalls(hit.installs);
                      const hasProj = hit.installedScopes?.includes("project");
                      const hasGlob = hit.installedScopes?.includes("global");
                      return (
                        <button
                          key={hit.source}
                          type="button"
                          onClick={() => void loadPreview(hit)}
                          className={`flex w-full items-center gap-2.5 rounded-xl border px-2.5 py-2.5 text-left transition-colors cursor-pointer ${
                            active
                              ? "border-white/[0.13] bg-white/[0.08]"
                              : "border-transparent hover:bg-white/[0.045]"
                          }`}
                        >
                          {hit.rank !== undefined && (
                            <span
                              className={`flex h-6 w-7 shrink-0 items-center justify-center rounded-md font-mono text-[10.5px] font-medium ${
                                hit.rank <= 3
                                  ? "bg-amber-500/12 text-ui-amber-300"
                                  : "bg-white/[0.04] text-zinc-500"
                              }`}
                            >
                              #{hit.rank}
                            </span>
                          )}

                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="truncate text-[12.5px] font-medium text-zinc-100">
                                {hit.name}
                              </span>
                              {hasProj && (
                                <span className="shrink-0 rounded-full border border-emerald-500/25 bg-emerald-500/12 px-1.5 py-0.2 text-[9.5px] font-medium text-ui-emerald-300">
                                  {t("Project")}
                                </span>
                              )}
                              {hasGlob && (
                                <span className="shrink-0 rounded-full border border-sky-500/25 bg-sky-500/12 px-1.5 py-0.2 text-[9.5px] font-medium text-ui-sky-300">
                                  {t("Global")}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-2 text-[11px] text-zinc-500">
                              <span className="truncate font-mono">{repo}</span>
                              {installsText && (
                                <span className="inline-flex shrink-0 items-center gap-0.5 font-mono text-[10.5px] text-zinc-400">
                                  <DownloadSimple size={10} />
                                  {installsText}
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="shrink-0">
                            {isRowLoading ? (
                              <DotGridLoader size="xs" colorClass="bg-zinc-200" />
                            ) : (
                              <span
                                className={`text-[11px] ${
                                  active ? "text-zinc-200" : "text-zinc-600"
                                }`}
                              >
                                ›
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </aside>

            {/* Right Preview & Install Pane */}
            <section
              className={`${
                mobileShowDetail ? "flex" : "hidden md:flex"
              } flex-1 min-w-0 flex-col bg-ui-panel`}
            >
              {!selectedHit ? (
                <div className="flex flex-1 flex-col items-center justify-center p-8 text-center space-y-3">
                  <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-white/[0.08] bg-white/[0.03] text-zinc-400">
                    <Storefront size={20} />
                  </div>
                  <div className="space-y-1 max-w-[290px]">
                    <div className="text-[13px] font-medium text-zinc-200">
                      {t("Explore skills from skills.sh")}
                    </div>
                    <p className="text-[12px] text-zinc-500 leading-relaxed">
                      {t("Click any skill on the left to preview its SKILL.md instructions, included files, and install to the current project or globally.")}
                    </p>
                  </div>
                </div>
              ) : (
                <>
                  {/* Preview Header (renders immediately on click!) */}
                  <div className="shrink-0 border-b border-white/[0.06] px-5 py-4 space-y-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setMobileShowDetail(false)}
                            className="md:hidden flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 hover:bg-white/[0.08] hover:text-white cursor-pointer"
                          >
                            <ArrowLeft size={14} />
                          </button>
                          <h3 className="truncate text-[15px] font-semibold text-zinc-100">
                            {selectedHit.name}
                          </h3>
                          {selectedHit.rank !== undefined && (
                            <span className="rounded-md bg-white/[0.05] px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-400">
                              #{selectedHit.rank}
                            </span>
                          )}
                          {(preview?.installedProject || selectedHit.installedScopes?.includes("project")) && (
                            <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-ui-emerald-300">
                              <Check size={10} />
                              {t("In Project")}
                            </span>
                          )}
                          {(preview?.installedGlobal || selectedHit.installedScopes?.includes("global")) && (
                            <span className="inline-flex items-center gap-1 rounded-full border border-sky-500/25 bg-sky-500/12 px-2 py-0.5 text-[10px] font-medium text-ui-sky-300">
                              <Check size={10} />
                              {t("Global")}
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2.5 text-[11.5px] text-zinc-400">
                          <a
                            href={`https://skills.sh/${selectedHit.source.replace("@", "/")}`}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 font-mono text-zinc-300 hover:text-white hover:underline"
                          >
                            <span>{repoFromSource(selectedHit.source)}</span>
                            <ArrowSquareOut size={11} className="text-zinc-500" />
                          </a>
                          {formatInstalls(selectedHit.installs) && (
                            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-zinc-500">
                              <DownloadSimple size={11} />
                              {selectedHit.installs?.toLocaleString()} {t("installs")}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Dual Install Controls: Project vs Global */}
                    {preview && preview.source === selectedHit.source && (
                      <div className="space-y-2">
                        <div className="flex flex-wrap items-center gap-2">
                          {/* Install to Current Project */}
                          <button
                            type="button"
                            disabled={!hasProject || Boolean(installingScope)}
                            onClick={() => void handleInstall("project")}
                            title={
                              !hasProject
                                ? t("Select a project first")
                                : preview.target
                            }
                            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors disabled:opacity-45 cursor-pointer ${
                              preview.installedProject
                                ? "border border-emerald-500/30 bg-emerald-500/12 text-ui-emerald-300 hover:bg-emerald-500/20"
                                : hasProject
                                ? "bg-blue-600 text-[#fff] hover:bg-blue-500"
                                : "border border-white/[0.08] bg-white/[0.04] text-zinc-500"
                            }`}
                          >
                            {installingScope === "project" ? (
                              <>
                                <DotGridLoader size="xs" colorClass="bg-white" />
                                <span>{t("Installing to project…")}</span>
                              </>
                            ) : preview.installedProject ? (
                              <>
                                <CheckCircle size={14} />
                                <span>{t("Installed in project")}</span>
                              </>
                            ) : (
                              <>
                                <FolderSimple size={14} />
                                <span>{t("Install to current project")}</span>
                              </>
                            )}
                          </button>

                          {/* Install Globally */}
                          <button
                            type="button"
                            disabled={Boolean(installingScope)}
                            onClick={() => void handleInstall("global")}
                            title={preview.globalTarget || "~/.agents/skills"}
                            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors disabled:opacity-45 cursor-pointer ${
                              preview.installedGlobal
                                ? "border border-sky-500/30 bg-sky-500/12 text-ui-sky-300 hover:bg-sky-500/20"
                                : !hasProject
                                ? "bg-blue-600 text-[#fff] hover:bg-blue-500"
                                : "border border-white/[0.12] bg-white/[0.06] text-zinc-100 hover:bg-white/[0.12]"
                            }`}
                          >
                            {installingScope === "global" ? (
                              <>
                                <DotGridLoader size="xs" colorClass="bg-zinc-100" />
                                <span>{t("Installing globally…")}</span>
                              </>
                            ) : preview.installedGlobal ? (
                              <>
                                <CheckCircle size={14} />
                                <span>{t("Installed globally")}</span>
                              </>
                            ) : (
                              <>
                                <Globe size={14} />
                                <span>{t("Install globally")}</span>
                              </>
                            )}
                          </button>

                          {/* Quick Use button if already installed */}
                          {hasProject && installedMarketDraft && (preview.installedProject || preview.installedGlobal) && (
                            <button
                              type="button"
                              onClick={() => onUse(installedMarketDraft)}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] bg-white/[0.05] px-3 py-1.5 text-[12px] font-medium text-zinc-100 hover:bg-white/[0.12] transition-colors cursor-pointer"
                            >
                              <Sparkle size={13} />
                              <span>{t("Use in composer")}</span>
                            </button>
                          )}
                        </div>

                        {/* Clear Destination Paths */}
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[10.5px] text-zinc-500">
                          {hasProject && preview.target && (
                            <span className="truncate">
                              {t("Project")}: <span className="text-zinc-400">.agents/skills/{preview.name || selectedHit.name}</span>
                            </span>
                          )}
                          {preview.globalTarget && (
                            <span className="truncate">
                              {t("Global")}: <span className="text-zinc-400">{shortenHomePath(preview.globalTarget)}</span>
                            </span>
                          )}
                        </div>
                      </div>
                    )}

                    {/* Inline Install Success Banner */}
                    {installNotice && installNotice.source === selectedHit.source && (
                      <div
                        role="status"
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-[12px] text-ui-emerald-200"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <CheckCircle size={15} className="shrink-0 text-ui-emerald-400" />
                          <span className="truncate">
                            {installNotice.alreadyInstalled
                              ? t("Already installed")
                              : installNotice.scope === "global"
                              ? t("Installed globally — available in all projects")
                              : t("Installed to current project")}
                          </span>
                        </div>
                        {hasProject && installNotice.draft && (
                          <button
                            type="button"
                            onClick={() => onUse(installNotice.draft)}
                            className="shrink-0 rounded-lg bg-emerald-600/90 px-2.5 py-1 text-[11.5px] font-medium text-[#fff] hover:bg-emerald-500 transition-colors cursor-pointer"
                          >
                            {t("Use in composer")}
                          </button>
                        )}
                      </div>
                    )}

                    {/* Inline Install Error Banner */}
                    {installError && (
                      <div
                        role="alert"
                        className="flex items-start gap-2 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-ui-rose-200"
                      >
                        <WarningCircle size={15} className="mt-0.5 shrink-0" />
                        <span className="break-all leading-relaxed">{installError}</span>
                      </div>
                    )}
                  </div>

                  {/* Preview Body */}
                  <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
                    {previewLoadingSource === selectedHit.source ? (
                      <DetailSkeleton label={t("Fetching skill metadata and files from GitHub…")} />
                    ) : previewError ? (
                      <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 p-4 text-[12px] text-ui-rose-200 space-y-3">
                        <div className="flex items-start gap-2">
                          <WarningCircle size={15} className="mt-0.5 shrink-0" />
                          <span className="leading-relaxed">{previewError}</span>
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void loadPreview(selectedHit, { bypassCache: true })}
                            className="rounded-lg border border-white/[0.14] bg-white/[0.08] px-3 py-1 text-[11.5px] font-medium text-zinc-100 hover:bg-white/[0.14] cursor-pointer"
                          >
                            {t("Retry")}
                          </button>
                          <a
                            href={`https://skills.sh/${selectedHit.source.replace("@", "/")}`}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11.5px] text-zinc-300 hover:bg-white/[0.06] hover:text-white"
                          >
                            <span>{t("Open on skills.sh")}</span>
                            <ArrowSquareOut size={11} />
                          </a>
                        </div>
                      </div>
                    ) : preview && preview.source === selectedHit.source ? (
                      <>
                        <p className="text-[12.5px] leading-relaxed text-zinc-300 selectable-text">
                          {preview.description}
                        </p>

                        {preview.triggers && preview.triggers.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[11px] text-zinc-500">{t("Triggers")}:</span>
                            {preview.triggers.map((trig) => (
                              <span
                                key={trig}
                                className="rounded-md border border-white/[0.07] bg-white/[0.04] px-2 py-0.5 font-mono text-[10.5px] text-zinc-300"
                              >
                                {trig}
                              </span>
                            ))}
                          </div>
                        )}

                        <details className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-2.5 text-[12px]">
                          <summary className="flex items-center gap-2 font-medium text-zinc-300 cursor-pointer select-none">
                            <FileCode size={13} className="text-zinc-400" />
                            <span>
                              {t("Files")} ({preview.files.length})
                            </span>
                          </summary>
                          <ul className="mt-2.5 max-h-36 space-y-1 overflow-y-auto border-t border-white/[0.06] pt-2 font-mono text-[11px] text-zinc-400">
                            {preview.files.map((file) => (
                              <li key={file} className="truncate">
                                {file}
                              </li>
                            ))}
                          </ul>
                        </details>

                        {preview.body && (
                          <div className="space-y-2">
                            <div className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                              SKILL.md
                            </div>
                            <div className="rounded-xl border border-white/[0.07] bg-zinc-950/45 p-4 text-[12.5px] text-zinc-200 selectable-text">
                              <MarkdownBlock text={preview.body} />
                            </div>
                          </div>
                        )}
                      </>
                    ) : null}
                  </div>
                </>
              )}
            </section>
          </div>
        )}
      </div>
    </div>
  );

  return createPortal(modal, document.body);
}
