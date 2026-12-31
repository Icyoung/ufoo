const fs = require("fs");
const os = require("os");
const path = require("path");
const { withFileLock } = require("./coordination/state/fileLock");
const { writeFileAtomic } = require("./coordination/bus/utils");
const { getUfooHome } = require("./storage/home");
const { getWorkspacePaths, getProjectDeclarativeDir } = require("./storage/paths");
const { getActiveMainSession, setActiveMainSession } = require("./storage/repositories/projectRepo");

const UCODE_FIELDS = [
  "ucodeProvider",
  "ucodeModel",
  "ucodeAuxModel",
  "ucodeBaseUrl",
  "ucodeApiKey",
  "ucodeAgentDir",
  "ucodeThinking",
];

const SETTINGS_MODEL_DEFAULTS = Object.freeze({
  agent: Object.freeze({
    codex: "gpt-6.1-sol",
    claude: "claude-opus-5-5",
    agy: "gemini-4-carbon-high",
    // kimi reads its model from its own config.toml (default_model); ufoo
    // never injects -m/--model.
    kimi: "",
    "grok-build": "grok-4.6",
  }),
  aux: Object.freeze({
    codex: "gpt-6-luna",
    claude: "claude-haiku-5-5",
    agy: "gemini-4-hydrogen-high",
    kimi: "",
    "grok-build": "",
  }),
});

const DEFAULT_WORKER_DEFAULTS = Object.freeze({
  ucode: Object.freeze({ provider: "", model: "", thinking: "" }),
  codex: Object.freeze({ provider: "codex-cli", model: "", thinking: "" }),
  claude: Object.freeze({ provider: "claude-cli", model: "", thinking: "" }),
});

const DEFAULT_CONFIG = {
  launchMode: "auto",
  daemonTopology: "global",
  agentProvider: "codex-cli",
  mcpPort: 47631,
  codexAuthPath: "",
  codexOauthRefreshWindowSec: 300,
  claudeOauthProfile: "",
  claudeOauthTokenPath: "",
  claudeOauthRefreshWindowSec: 300,
  agentModel: "",
  agentAuxModel: "",
  agentBaseUrl: "",
  agentApiKey: "",
  agentThinking: "medium",
  agentModelRevision: 0,
  autoResume: false,
  worktreePolicy: "never",
  permissionMode: "auto_edit",
  defaultWorkerAgent: "codex",
  acpAgents: [],
  workerDefaults: {
    ucode: { ...DEFAULT_WORKER_DEFAULTS.ucode },
    codex: { ...DEFAULT_WORKER_DEFAULTS.codex },
    claude: { ...DEFAULT_WORKER_DEFAULTS.claude },
  },
};

const DEFAULT_UCODE_CONFIG = {
  ucodeProvider: "",
  ucodeModel: "",
  ucodeAuxModel: "",
  ucodeBaseUrl: "",
  ucodeApiKey: "",
  ucodeAgentDir: "",
  ucodeThinking: "",
};

const DEFAULT_BROWSER_CONFIG = Object.freeze({
  enabled: false,
  backend: "ufoo-extension",
  setupChoice: "unset",
  schemaVersion: 1,
  profile: "",
});

const DEFAULT_MAC_CONFIG = Object.freeze({
  enabled: true,
  hud: true,
  takeoverGuard: true,
  schemaVersion: 1,
});

function normalizeWorktreePolicy(value) {
  const v = String(value || "").trim().toLowerCase();
  if (v === "always" || v === "never" || v === "auto") return v;
  return DEFAULT_CONFIG.worktreePolicy;
}

function normalizePermissionMode(value) {
  const v = String(value || "").trim().toLowerCase();
  if (v === "supervised" || v === "auto_edit" || v === "full_access") return v;
  return DEFAULT_CONFIG.permissionMode;
}

// A checkout may request less access. Only user-owned settings can grant
// more access, including to the project main agent.
function projectPermissions(repo, workspace, global) {
  const order = ["supervised", "auto_edit", "full_access"];
  const limit = (mode, requested) => {
    if (!requested) return mode;
    const next = normalizePermissionMode(requested);
    return order.indexOf(next) < order.indexOf(mode) ? next : mode;
  };
  const permissionMode = Object.hasOwn(workspace, "permissionMode")
    ? normalizePermissionMode(workspace.permissionMode)
    : limit(normalizePermissionMode(global.permissionMode), repo.permissionMode);
  const agentPermissionMode = workspace.agentPermissionMode
    ? normalizePermissionMode(workspace.agentPermissionMode)
    : limit(permissionMode, repo.agentPermissionMode);
  return { permissionMode, agentPermissionMode: workspace.agentPermissionMode || agentPermissionMode !== permissionMode
    ? agentPermissionMode : "" };
}

function normalizeWorkerAgentSpec(value = "") {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return "";
  if (raw === "codex" || raw === "codex-cli" || raw === "ucodex" || raw === "openai") return "codex";
  if (raw === "claude" || raw === "claude-code" || raw === "claude-cli" || raw === "uclaude") return "claude";
  if (raw === "ucode") return "ucode";
  if (raw === "agy" || raw === "agy-cli" || raw === "antigravity" || raw === "uagy" || raw === "acp:agy" || raw === "acp-agy") {
    return "agy";
  }
  if ((raw.startsWith("acp:") && raw.length > 4) || (raw.startsWith("acp-") && raw.length > 4)) {
    const id = raw.slice(4).replace(/[^a-z0-9._-]/g, "");
    return id ? `acp:${id}` : "";
  }
  return "";
}

function normalizeDefaultWorkerAgent(value, fallback = DEFAULT_CONFIG.defaultWorkerAgent) {
  return normalizeWorkerAgentSpec(value) || fallback;
}

function normalizeAcpAgents(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry) => entry && typeof entry === "object" && String(entry.id || entry.name || "").trim() && String(entry.command || "").trim())
    .map((entry) => ({
      id: String(entry.id || entry.name).trim().toLowerCase().replace(/^acp[:_-]/, ""),
      label: String(entry.label || entry.displayName || entry.id || entry.name).trim(),
      command: String(entry.command).trim(),
      args: Array.isArray(entry.args) ? entry.args.map((a) => String(a)) : [],
      ...(entry.env && typeof entry.env === "object" ? { env: { ...entry.env } } : {}),
    }));
}

function normalizeAuxModel(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeLaunchMode(value) {
  if (value === "auto") return "auto";
  if (value === "internal") return "internal";
  if (value === "tmux") return "tmux";
  if (value === "terminal") return "terminal";
  if (value === "host") return "host";
  return "auto";
}

function normalizeDaemonTopology(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (raw === "project") return "project";
  if (raw === "hybrid") return "hybrid";
  if (raw === "global") return "global";
  return DEFAULT_CONFIG.daemonTopology;
}

function normalizeAgentProvider(value) {
  if (value === "custom") return "custom";
  if (value === "claude-cli") return "claude-cli";
  if (value === "agy-cli" || value === "agy" || value === "antigravity") return "agy-cli";
  if (value === "kimi-cli" || value === "kimi") return "kimi-cli";
  if (value === "grok-cli" || value === "grok" || value === "grok-build" || value === "xai") return "grok-cli";
  return "codex-cli";
}

function normalizeOptionalProvider(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return "";
  if (raw === "codex" || raw === "codex-cli" || raw === "codex-code") return "codex-cli";
  if (raw === "claude" || raw === "claude-cli" || raw === "claude-code" || raw === "anthropic") return "claude-cli";
  if (raw === "agy" || raw === "agy-cli" || raw === "antigravity") return "agy-cli";
  if (raw === "kimi" || raw === "kimi-cli" || raw === "kimi-code") return "kimi-cli";
  if (raw === "grok" || raw === "grok-cli" || raw === "grok-build" || raw === "grok-shell" || raw === "xai") return "grok-cli";
  if (raw === "custom" || raw === "openai") return "custom";
  return "";
}

function normalizeWorkerDefaultEntry(raw = {}, fallbackProvider = "") {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const rawProvider = typeof src.provider === "string" ? src.provider.trim() : "";
  const provider = rawProvider ? (normalizeOptionalProvider(rawProvider) || fallbackProvider) : fallbackProvider;
  const model = typeof src.model === "string" ? src.model.trim() : "";
  const thinking = typeof src.thinking === "string" ? src.thinking.trim().toLowerCase() : "";
  return { provider, model, thinking };
}

function normalizeWorkerDefaults(raw = {}, legacyUcode = null) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const ucodeRaw = src.ucode && typeof src.ucode === "object" ? src.ucode : {};
  const legacy = legacyUcode && typeof legacyUcode === "object" ? legacyUcode : {};
  const mergedUcode = {
    provider: Object.prototype.hasOwnProperty.call(ucodeRaw, "provider") ? ucodeRaw.provider : (legacy.ucodeProvider || ""),
    model: Object.prototype.hasOwnProperty.call(ucodeRaw, "model") ? ucodeRaw.model : (legacy.ucodeModel || ""),
    thinking: Object.prototype.hasOwnProperty.call(ucodeRaw, "thinking") ? ucodeRaw.thinking : (legacy.ucodeThinking || ""),
  };
  return {
    ucode: normalizeWorkerDefaultEntry(mergedUcode, DEFAULT_WORKER_DEFAULTS.ucode.provider),
    codex: normalizeWorkerDefaultEntry(src.codex, DEFAULT_WORKER_DEFAULTS.codex.provider),
    claude: normalizeWorkerDefaultEntry(src.claude, DEFAULT_WORKER_DEFAULTS.claude.provider),
  };
}

function providerKey(value = "") {
  const text = String(value || "").trim().toLowerCase();
  if (text === "custom" || text === "openai") return "openai";
  if (text === "claude" || text === "claude-cli" || text === "claude-code" || text === "anthropic") return "claude";
  if (text === "agy" || text === "agy-cli" || text === "antigravity") return "agy";
  if (text === "kimi" || text === "kimi-cli" || text === "kimi-code") return "kimi";
  if (text === "grok" || text === "grok-cli" || text === "grok-build" || text === "grok-shell" || text === "xai") {
    return "grok-build";
  }
  return "codex";
}

function sameModelProvider(left = "", right = "") {
  return providerKey(left) === providerKey(right);
}

function defaultAgentModelForProvider(value = "") {
  if (value === "custom") return "";
  return SETTINGS_MODEL_DEFAULTS.agent[providerKey(value)] || SETTINGS_MODEL_DEFAULTS.agent.codex;
}

function defaultAuxModelForProvider(value = "") {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw || raw === "custom" || raw === "openai") return "";
  return SETTINGS_MODEL_DEFAULTS.aux[providerKey(raw)] || "";
}

function normalizeModel(value, fallback = "") {
  const text = typeof value === "string" ? value.trim() : "";
  return text || fallback;
}

function normalizeMcpPort(value) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 65535) return DEFAULT_CONFIG.mcpPort;
  return parsed;
}

function normalizeCodexAuthPath(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeCodexOauthRefreshWindowSec(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 300;
  return Math.floor(num);
}

function normalizeClaudeOauthProfile(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeClaudeOauthTokenPath(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeClaudeOauthRefreshWindowSec(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 300;
  return Math.floor(num);
}

function normalizeBrowserBackend(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (raw === "playwright-extension" || raw === "extension") return "playwright-extension";
  if (raw === "cdp") return "cdp";
  return DEFAULT_BROWSER_CONFIG.backend;
}

function normalizeBrowserSetupChoice(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (raw === "install") return "install";
  if (raw === "skip") return "skip";
  return DEFAULT_BROWSER_CONFIG.setupChoice;
}

function normalizeBrowserConfig(raw = {}) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const profile = typeof source.profile === "string" ? source.profile.trim() : "";
  const normalized = {
    enabled: source.enabled === true,
    backend: normalizeBrowserBackend(source.backend),
    setupChoice: normalizeBrowserSetupChoice(source.setupChoice),
    schemaVersion: 1,
  };
  if (profile) normalized.profile = profile;
  return normalized;
}

function normalizeMacConfig(raw = {}) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : DEFAULT_MAC_CONFIG.enabled,
    hud: typeof source.hud === "boolean" ? source.hud : DEFAULT_MAC_CONFIG.hud,
    takeoverGuard: typeof source.takeoverGuard === "boolean" ? source.takeoverGuard : DEFAULT_MAC_CONFIG.takeoverGuard,
    schemaVersion: 1,
  };
}

function globalConfigPath() {
  const override = String(process.env.UFOO_GLOBAL_CONFIG_PATH || "").trim();
  if (override) return override;
  return path.join(getUfooHome(), "config.json");
}

function configPath(projectRoot) {
  if (!projectRoot) return globalConfigPath();
  return getWorkspacePaths(projectRoot).configFile;
}

function declarativeConfigPath(projectRoot) {
  if (!projectRoot) return "";
  const dir = getProjectDeclarativeDir(projectRoot);
  return dir ? path.join(dir, "config.json") : "";
}

function loadJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return {};
  }
}

function loadJsonForUpdate(filePath) {
  try {
    const value = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object");
    return value;
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw new Error(`Refusing to overwrite unreadable configuration: ${filePath}`, { cause: error });
  }
}

function withoutRemovedSettings(config) {
  const next = { ...config };
  for (const key of ["controllerMode", "routerProvider", "routerModel", "routerTimeoutMs", "routerConfidenceThreshold", "codexInternalThreadMode"]) {
    delete next[key];
  }
  return next;
}

function loadConfig(projectRoot) {
  try {
    const repoPath = declarativeConfigPath(projectRoot);
    const repoRaw = repoPath ? withoutRemovedSettings(loadJsonSafe(repoPath)) : {};
    const workspaceRaw = withoutRemovedSettings(loadJsonSafe(configPath(projectRoot)));
    const raw = { ...repoRaw, ...workspaceRaw };
    if (projectRoot && !raw.agentConversationId) {
      try {
        const dbConvId = getActiveMainSession(projectRoot);
        if (dbConvId && dbConvId !== "main-default") {
          raw.agentConversationId = dbConvId;
        }
      } catch {
        // ignore sqlite read error on config fallback
      }
    }
    const globalRaw = loadJsonSafe(globalConfigPath());
    const agentProvider = normalizeAgentProvider(raw.agentProvider || globalRaw.agentProvider);
    return {
      ...DEFAULT_CONFIG,
      ...raw,
      imageProvider: normalizeImageProvider(globalRaw.imageProvider),
      changeReviewMode: normalizeReviewMode(globalRaw.changeReviewMode),
      changeReviewEnabled: raw.changeReviewEnabled !== false,
      changeReviewMetrics: raw.changeReviewMetrics === true,
      launchMode: normalizeLaunchMode(raw.launchMode),
      daemonTopology: normalizeDaemonTopology(
        Object.prototype.hasOwnProperty.call(raw, "daemonTopology")
          ? raw.daemonTopology
          : globalRaw.daemonTopology
      ),
      agentProvider,
      agentModel: normalizeModel(raw.agentModel, defaultAgentModelForProvider(agentProvider)),
      agentAuxModel: normalizeAuxModel(raw.agentAuxModel),
      mcpPort: normalizeMcpPort(raw.mcpPort),
      codexAuthPath: normalizeCodexAuthPath(raw.codexAuthPath),
      codexOauthRefreshWindowSec: normalizeCodexOauthRefreshWindowSec(raw.codexOauthRefreshWindowSec),
      claudeOauthProfile: normalizeClaudeOauthProfile(raw.claudeOauthProfile),
      claudeOauthTokenPath: normalizeClaudeOauthTokenPath(raw.claudeOauthTokenPath),
      claudeOauthRefreshWindowSec: normalizeClaudeOauthRefreshWindowSec(raw.claudeOauthRefreshWindowSec),
      autoResume: typeof raw.autoResume === "boolean" ? raw.autoResume : DEFAULT_CONFIG.autoResume,
      worktreePolicy: normalizeWorktreePolicy(
        Object.prototype.hasOwnProperty.call(raw, "worktreePolicy") ? raw.worktreePolicy : globalRaw.worktreePolicy
      ),
      ...projectPermissions(repoRaw, workspaceRaw, globalRaw),
      defaultWorkerAgent: normalizeDefaultWorkerAgent(
        Object.prototype.hasOwnProperty.call(raw, "defaultWorkerAgent") && normalizeWorkerAgentSpec(raw.defaultWorkerAgent)
          ? raw.defaultWorkerAgent
          : globalRaw.defaultWorkerAgent
      ),
      acpAgents: normalizeAcpAgents(
        Array.isArray(raw.acpAgents) && raw.acpAgents.length > 0 ? raw.acpAgents : globalRaw.acpAgents
      ),
      // Merge ucode fields from global config so callers still see them
      ...loadGlobalUcodeConfig(),
      workerDefaults: normalizeWorkerDefaults(
        raw.workerDefaults && typeof raw.workerDefaults === "object" ? raw.workerDefaults : globalRaw.workerDefaults,
        loadGlobalUcodeConfig()
      ),
    };
  } catch {
    const agentProvider = DEFAULT_CONFIG.agentProvider;
    return {
      ...DEFAULT_CONFIG,
      agentModel: defaultAgentModelForProvider(agentProvider),
      ...DEFAULT_UCODE_CONFIG,
      workerDefaults: normalizeWorkerDefaults(),
    };
  }
}

function saveConfig(projectRoot, config) {
  const target = configPath(projectRoot);
  return withFileLock(target, () => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const existing = loadJsonForUpdate(target);
    // A checkout cannot choose another account to receive its images.
    const projectUpdates = {};
    for (const [k, v] of Object.entries(config)) {
      if (k !== "changeReviewMode" && k !== "imageProvider" && !UCODE_FIELDS.includes(k)) {
        projectUpdates[k] = v;
      }
    }
    const merged = withoutRemovedSettings({
      ...DEFAULT_CONFIG,
      ...existing,
      ...projectUpdates,
    });
    const hasOverride = key => Object.hasOwn(existing, key) || Object.hasOwn(projectUpdates, key);
    const hasExplicitDefaultWorkerUpdate = Object.prototype.hasOwnProperty.call(projectUpdates, "defaultWorkerAgent");
    const clearProjectDefaultWorker = hasExplicitDefaultWorkerUpdate
      && (projectUpdates.defaultWorkerAgent === null
        || projectUpdates.defaultWorkerAgent === ""
        || String(projectUpdates.defaultWorkerAgent).trim().toLowerCase() === "auto");
    const hasProjectDefaultWorkerAgent = !clearProjectDefaultWorker && (
      Object.prototype.hasOwnProperty.call(existing, "defaultWorkerAgent")
      || hasExplicitDefaultWorkerUpdate
    );
    delete merged.changeReviewMode;
    if (path.resolve(target) !== path.resolve(globalConfigPath())) delete merged.imageProvider;
    for (const f of UCODE_FIELDS) {
      delete merged[f];
    }
    merged.launchMode = normalizeLaunchMode(merged.launchMode);
    if (hasOverride("daemonTopology")) {
      merged.daemonTopology = normalizeDaemonTopology(merged.daemonTopology);
    } else {
      // Topology is a machine-wide rollout setting unless a project explicitly
      // opts into an override. Do not persist the default and accidentally pin
      // this project to project-daemon mode forever.
      delete merged.daemonTopology;
    }
    merged.agentProvider = normalizeAgentProvider(merged.agentProvider);
    merged.agentModel = typeof merged.agentModel === "string" ? merged.agentModel.trim() : "";
    merged.agentAuxModel = normalizeAuxModel(merged.agentAuxModel);
    merged.mcpPort = normalizeMcpPort(merged.mcpPort);
    merged.codexAuthPath = normalizeCodexAuthPath(merged.codexAuthPath);
    merged.codexOauthRefreshWindowSec = normalizeCodexOauthRefreshWindowSec(merged.codexOauthRefreshWindowSec);
    merged.claudeOauthProfile = normalizeClaudeOauthProfile(merged.claudeOauthProfile);
    merged.claudeOauthTokenPath = normalizeClaudeOauthTokenPath(merged.claudeOauthTokenPath);
    merged.claudeOauthRefreshWindowSec = normalizeClaudeOauthRefreshWindowSec(merged.claudeOauthRefreshWindowSec);
    merged.autoResume = typeof merged.autoResume === "boolean" ? merged.autoResume : DEFAULT_CONFIG.autoResume;
    // Saving an unrelated preference must keep machine-wide values inherited.
    if (hasOverride("worktreePolicy")) merged.worktreePolicy = normalizeWorktreePolicy(merged.worktreePolicy);
    else delete merged.worktreePolicy;
    if (hasOverride("permissionMode")) merged.permissionMode = normalizePermissionMode(merged.permissionMode);
    else delete merged.permissionMode;
    if (hasOverride("agentPermissionMode") && merged.agentPermissionMode) {
      merged.agentPermissionMode = normalizePermissionMode(merged.agentPermissionMode);
    } else {
      delete merged.agentPermissionMode;
    }
    if (hasProjectDefaultWorkerAgent) {
      merged.defaultWorkerAgent = normalizeDefaultWorkerAgent(merged.defaultWorkerAgent);
    } else {
      delete merged.defaultWorkerAgent;
    }
    if (Array.isArray(merged.acpAgents) && merged.acpAgents.length > 0) {
      merged.acpAgents = normalizeAcpAgents(merged.acpAgents);
    } else {
      delete merged.acpAgents;
    }
    if (hasOverride("workerDefaults") && merged.workerDefaults && typeof merged.workerDefaults === "object") {
      merged.workerDefaults = normalizeWorkerDefaults(merged.workerDefaults);
    } else {
      delete merged.workerDefaults;
    }
    writeFileAtomic(target, JSON.stringify(merged, null, 2), { mode: 0o600 });
    if (projectRoot && Object.prototype.hasOwnProperty.call(projectUpdates, "agentConversationId") && merged.agentConversationId) {
      try {
        setActiveMainSession(projectRoot, merged.agentConversationId);
      } catch {
        // best-effort sync to SQLite
      }
    }
    return merged;
  });
}

function loadGlobalUcodeConfig() {
  const raw = loadJsonSafe(globalConfigPath());
  return {
    ucodeProvider: typeof raw.ucodeProvider === "string" ? raw.ucodeProvider : "",
    ucodeModel: typeof raw.ucodeModel === "string" ? raw.ucodeModel : "",
    ucodeAuxModel: normalizeAuxModel(raw.ucodeAuxModel),
    ucodeBaseUrl: typeof raw.ucodeBaseUrl === "string" ? raw.ucodeBaseUrl : "",
    ucodeApiKey: typeof raw.ucodeApiKey === "string" ? raw.ucodeApiKey : "",
    ucodeAgentDir: typeof raw.ucodeAgentDir === "string" ? raw.ucodeAgentDir : "",
    ucodeThinking: typeof raw.ucodeThinking === "string" ? raw.ucodeThinking : "",
  };
}

function saveGlobalUcodeConfig(updates = {}) {
  const target = globalConfigPath();
  return withFileLock(target, () => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const existing = loadJsonForUpdate(target);
    const merged = withoutRemovedSettings(existing);
    for (const [k, v] of Object.entries(updates)) {
      if (UCODE_FIELDS.includes(k)) {
        merged[k] = typeof v === "string" ? v : "";
      }
    }
    writeFileAtomic(target, JSON.stringify(merged, null, 2), { mode: 0o600 });
    return merged;
  });
}

const IMAGE_PROVIDERS = Object.freeze(["auto", "codex", "agy", "openai", "gemini", "grok", "off"]);
function normalizeImageProvider(value) {
  return IMAGE_PROVIDERS.includes(value) ? value : "auto";
}

function loadGlobalImageProvider() {
  return normalizeImageProvider(loadJsonSafe(globalConfigPath()).imageProvider);
}

function saveGlobalImageProvider(provider) {
  if (!IMAGE_PROVIDERS.includes(provider)) throw new Error("Invalid image provider");
  const target = globalConfigPath();
  return withFileLock(target, () => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const config = loadJsonForUpdate(target);
    writeFileAtomic(target, JSON.stringify({ ...config, imageProvider: provider }, null, 2), { mode: 0o600 });
  });
}

const REVIEW_MODES = Object.freeze(["automatic", "ask", "manual"]);
function normalizeReviewMode(value) {
  return REVIEW_MODES.includes(value) ? value : "ask";
}

function saveGlobalReviewMode(mode) {
  if (!REVIEW_MODES.includes(mode)) throw new Error("Invalid change review mode");
  const target = globalConfigPath();
  return withFileLock(target, () => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const config = loadJsonForUpdate(target);
    writeFileAtomic(target, JSON.stringify({ ...config, changeReviewMode: mode }, null, 2), { mode: 0o600 });
  });
}

function loadGlobalDaemonConfig() {
  const raw = loadJsonSafe(globalConfigPath());
  return {
    daemonTopology: normalizeDaemonTopology(raw.daemonTopology),
  };
}

function saveGlobalDaemonConfig(updates = {}) {
  const target = globalConfigPath();
  return withFileLock(target, () => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const existing = loadJsonForUpdate(target);
    const merged = withoutRemovedSettings(existing);
    if (Object.prototype.hasOwnProperty.call(updates, "daemonTopology")) {
      merged.daemonTopology = normalizeDaemonTopology(updates.daemonTopology);
    }
    writeFileAtomic(target, JSON.stringify(merged, null, 2), { mode: 0o600 });
    return loadGlobalDaemonConfig();
  });
}

function loadGlobalBrowserConfig() {
  const raw = loadJsonSafe(globalConfigPath());
  return normalizeBrowserConfig(raw.browser);
}

function saveGlobalBrowserConfig(updates = {}) {
  const target = globalConfigPath();
  return withFileLock(target, () => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const existing = loadJsonForUpdate(target);
    const merged = withoutRemovedSettings(existing);
    const nextBrowser = normalizeBrowserConfig({
      ...(existing.browser && typeof existing.browser === "object" ? existing.browser : {}),
      ...(updates && typeof updates === "object" ? updates : {}),
    });
    merged.browser = nextBrowser;
    writeFileAtomic(target, JSON.stringify(merged, null, 2), { mode: 0o600 });
    return nextBrowser;
  });
}

function loadGlobalMacConfig() {
  const raw = loadJsonSafe(globalConfigPath());
  return normalizeMacConfig(raw.mac);
}

function saveGlobalMacConfig(updates = {}) {
  const target = globalConfigPath();
  return withFileLock(target, () => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const existing = loadJsonForUpdate(target);
    const merged = withoutRemovedSettings(existing);
    const nextMac = normalizeMacConfig({
      ...(existing.mac && typeof existing.mac === "object" ? existing.mac : {}),
      ...(updates && typeof updates === "object" ? updates : {}),
    });
    merged.mac = nextMac;
    writeFileAtomic(target, JSON.stringify(merged, null, 2), { mode: 0o600 });
    return nextMac;
  });
}

function loadGlobalDefaultWorkerAgent() {
  const raw = loadJsonSafe(globalConfigPath());
  return normalizeDefaultWorkerAgent(raw.defaultWorkerAgent);
}

function saveGlobalDefaultWorkerAgent(agent) {
  const normalized = normalizeDefaultWorkerAgent(agent);
  const target = globalConfigPath();
  return withFileLock(target, () => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const existing = loadJsonForUpdate(target);
    const merged = withoutRemovedSettings(existing);
    merged.defaultWorkerAgent = normalized;
    writeFileAtomic(target, JSON.stringify(merged, null, 2), { mode: 0o600 });
    return normalized;
  });
}

function resolveDefaultWorkerAgent(configOrRoot = null) {
  if (typeof configOrRoot === "string" && configOrRoot.trim()) {
    return normalizeDefaultWorkerAgent(loadConfig(configOrRoot).defaultWorkerAgent);
  }
  if (configOrRoot && typeof configOrRoot === "object") {
    if (Object.prototype.hasOwnProperty.call(configOrRoot, "defaultWorkerAgent")
      && normalizeWorkerAgentSpec(configOrRoot.defaultWorkerAgent)) {
      return normalizeDefaultWorkerAgent(configOrRoot.defaultWorkerAgent);
    }
    return loadGlobalDefaultWorkerAgent();
  }
  return loadGlobalDefaultWorkerAgent();
}

module.exports = {
  SETTINGS_MODEL_DEFAULTS,
  DEFAULT_WORKER_DEFAULTS,
  DEFAULT_BROWSER_CONFIG,
  DEFAULT_MAC_CONFIG,
  globalConfigPath,
  IMAGE_PROVIDERS,
  loadGlobalImageProvider,
  saveGlobalImageProvider,
  normalizeReviewMode,
  saveGlobalReviewMode,
  REVIEW_MODES,
  configPath,
  loadConfig,
  saveConfig,
  loadGlobalUcodeConfig,
  saveGlobalUcodeConfig,
  loadGlobalDaemonConfig,
  saveGlobalDaemonConfig,
  loadGlobalBrowserConfig,
  saveGlobalBrowserConfig,
  loadGlobalMacConfig,
  saveGlobalMacConfig,
  loadGlobalDefaultWorkerAgent,
  saveGlobalDefaultWorkerAgent,
  resolveDefaultWorkerAgent,
  normalizeWorkerAgentSpec,
  normalizeDefaultWorkerAgent,
  normalizeBrowserBackend,
  normalizeBrowserSetupChoice,
  normalizeBrowserConfig,
  normalizeMacConfig,
  normalizeLaunchMode,
  normalizeDaemonTopology,
  normalizeAgentProvider,
  normalizeOptionalProvider,
  normalizeWorkerDefaults,
  normalizeAuxModel,
  providerKey,
  sameModelProvider,
  defaultAgentModelForProvider,
  defaultAuxModelForProvider,
  normalizeMcpPort,
  normalizeCodexAuthPath,
  normalizeCodexOauthRefreshWindowSec,
  normalizeClaudeOauthProfile,
  normalizeClaudeOauthTokenPath,
  normalizeClaudeOauthRefreshWindowSec,
};
