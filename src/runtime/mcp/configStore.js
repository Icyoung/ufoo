"use strict";

const fs = require("fs");
const path = require("path");
const { createHash } = require("crypto");
const { globalConfigPath } = require("../../config");
const { getWorkspacePaths, getProjectDeclarativeDir } = require("../../storage/paths");
const { withFileLock } = require("../../coordination/state/fileLock");
const { writeFileAtomic } = require("../../coordination/bus/utils");

const MCP_SERVER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const KEEP_SECRET_SENTINEL = "__UFOO_KEEP_SECRET__";
const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 300_000;
const NON_SECRET_HEADERS = new Set(["accept", "accept-language", "content-type", "user-agent", "x-client-name", "x-client-version"]);
const SECRET_KEY_RE = /(?:token|secret|key|auth|pass|pwd|cookie|bearer|cred|private|sig)/i;

function globalMcpConfigPath() {
  const override = String(process.env.UFOO_GLOBAL_MCP_CONFIG_PATH || "").trim();
  if (override) return path.resolve(override);
  return path.join(path.dirname(globalConfigPath()), "mcp.json");
}

function projectMcpConfigPath(projectRoot = "") {
  const root = String(projectRoot || "").trim();
  if (!root) return "";
  return getWorkspacePaths(root).mcpConfigFile;
}

function declarativeMcpConfigPath(projectRoot = "") {
  const root = String(projectRoot || "").trim();
  if (!root) return "";
  const dir = getProjectDeclarativeDir(root);
  return dir ? path.join(dir, "mcp.json") : "";
}

function canonicalFilePath(filePath = "") {
  if (!filePath) return "";
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const dir = path.dirname(resolved);
    try {
      return path.join(fs.realpathSync(dir), path.basename(resolved));
    } catch {
      return resolved;
    }
  }
}

function isSameConfigTarget(a = "", b = "") {
  if (!a || !b) return false;
  return canonicalFilePath(a) === canonicalFilePath(b);
}

function resolveScopePath(scope = "global", projectRoot = "") {
  const normalizedScope = String(scope || "").trim().toLowerCase();
  if (normalizedScope === "global") return globalMcpConfigPath();
  if (normalizedScope === "project") {
    const target = projectMcpConfigPath(projectRoot);
    if (!target) throw new Error("Project root is required for project-scoped MCP configuration");
    return target;
  }
  throw new Error(`Invalid MCP scope: ${scope}. Expected "global" or "project".`);
}

function isLikelySecretKey(key = "", kind = "env") {
  const normalized = String(key || "").trim().toLowerCase();
  if (!normalized) return false;
  if (kind === "header") {
    return !NON_SECRET_HEADERS.has(normalized);
  }
  return SECRET_KEY_RE.test(normalized);
}

function normalizeServerId(raw = "") {
  const id = String(raw || "").trim();
  if (!id || !MCP_SERVER_ID_RE.test(id)) {
    throw new Error("MCP server ID must start with a letter or digit and use only letters, digits, '.', '_' or '-' (max 64 chars)");
  }
  return id;
}

function normalizeStringMap(raw = {}, { existing = {}, preserveSecrets = false, secretSentinel = KEEP_SECRET_SENTINEL } = {}) {
  const out = {};
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const key = String(item.key || "").trim();
      if (!key) continue;
      const val = item.value === undefined || item.value === null ? "" : String(item.value);
      if (preserveSecrets && val === secretSentinel) {
        if (Object.prototype.hasOwnProperty.call(existing, key)) {
          out[key] = String(existing[key]);
        }
        continue;
      }
      out[key] = val;
    }
    return out;
  }
  if (!raw || typeof raw !== "object") return out;
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    const key = String(rawKey || "").trim();
    if (!key) continue;
    const val = rawVal === undefined || rawVal === null ? "" : String(rawVal);
    if (preserveSecrets && val === secretSentinel) {
      if (Object.prototype.hasOwnProperty.call(existing, key)) {
        out[key] = String(existing[key]);
      }
      continue;
    }
    out[key] = val;
  }
  return out;
}

function normalizeTransport(raw = {}) {
  const explicit = String(raw.transport || raw.type || "").trim().toLowerCase();
  if (explicit === "stdio") return "stdio";
  if (explicit === "http" || explicit === "streamable-http" || explicit === "streamable_http" || explicit === "streamablehttp") {
    return "http";
  }
  if (explicit === "sse") return "sse";
  if (explicit) {
    throw new Error(`Unsupported MCP transport "${explicit}". Supported transports: stdio, http, sse.`);
  }
  if (typeof raw.url === "string" && raw.url.trim()) {
    return /\/sse(?:[/?#]|$)/i.test(raw.url.trim()) ? "sse" : "http";
  }
  if (typeof raw.command === "string" && raw.command.trim()) {
    return "stdio";
  }
  throw new Error("MCP server configuration requires either a command (stdio) or a url (http/sse)");
}

function normalizeTimeoutMs(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.floor(parsed)));
}

function normalizeDisabledTools(raw) {
  if (!Array.isArray(raw)) return [];
  return Array.from(new Set(raw.map((item) => String(item || "").trim()).filter(Boolean))).sort();
}

function normalizeArgs(raw) {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item ?? "")).filter((item) => item.length > 0);
  }
  if (typeof raw === "string" && raw.trim()) {
    // Support simple quoted shell-like argument lists.
    const matches = raw.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
    return matches.map((token) => {
      if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
        return token.slice(1, -1);
      }
      return token;
    });
  }
  return [];
}

function normalizeMcpServerEntry(id, raw = {}, options = {}) {
  const serverId = normalizeServerId(id || raw.id || raw.name);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid MCP server definition for "${serverId}"`);
  }
  const existing = options.existing && typeof options.existing === "object" ? options.existing : {};
  const preserveSecrets = options.preserveSecrets === true;
  const secretSentinel = options.secretSentinel || KEEP_SECRET_SENTINEL;
  const transport = normalizeTransport(raw);
  const enabled = raw.disabled === true ? false : raw.enabled !== false;
  const description = typeof raw.description === "string" ? raw.description.trim().slice(0, 500) : "";
  const timeoutMs = normalizeTimeoutMs(raw.timeoutMs ?? raw.timeout_ms ?? raw.timeout);
  const disabledTools = normalizeDisabledTools(raw.disabledTools ?? raw.disabled_tools);

  const normalized = {
    id: serverId,
    transport,
    enabled,
    ...(description ? { description } : {}),
    timeoutMs,
    ...(disabledTools.length ? { disabledTools } : {}),
  };

  if (transport === "stdio") {
    const command = String(raw.command || "").trim();
    if (!command) throw new Error(`MCP stdio server "${serverId}" requires a command`);
    const args = normalizeArgs(raw.args);
    const envInput = raw.envEntries !== undefined ? raw.envEntries : raw.env;
    const env = normalizeStringMap(envInput, {
      existing: existing.env || {},
      preserveSecrets,
      secretSentinel,
    });
    const cwd = typeof raw.cwd === "string" ? raw.cwd.trim() : "";
    normalized.command = command;
    normalized.args = args;
    if (Object.keys(env).length > 0) normalized.env = env;
    if (cwd) normalized.cwd = cwd;
  } else {
    const rawUrl = String(raw.url || "").trim();
    if (!rawUrl) throw new Error(`MCP ${transport} server "${serverId}" requires a url`);
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error(`Invalid URL for MCP server "${serverId}": ${rawUrl}`);
    }
    if (!["http:", "https:"].includes(parsed.protocol)) {
      throw new Error(`MCP server "${serverId}" URL must use http:// or https://`);
    }
    if (parsed.username || parsed.password) {
      throw new Error(`MCP server "${serverId}" URL must not embed credentials; pass them via headers instead`);
    }
    const headersInput = raw.headerEntries !== undefined
      ? raw.headerEntries
      : (raw.headers ?? raw.http_headers ?? {});
    const headers = normalizeStringMap(headersInput, {
      existing: existing.headers || {},
      preserveSecrets,
      secretSentinel,
    });
    normalized.url = parsed.toString();
    if (Object.keys(headers).length > 0) normalized.headers = headers;
  }

  return normalized;
}

function toStoredServerRecord(entry) {
  const record = {
    transport: entry.transport,
    enabled: entry.enabled !== false,
  };
  if (entry.description) record.description = entry.description;
  if (entry.timeoutMs && entry.timeoutMs !== DEFAULT_TIMEOUT_MS) record.timeoutMs = entry.timeoutMs;
  if (Array.isArray(entry.disabledTools) && entry.disabledTools.length > 0) {
    record.disabledTools = entry.disabledTools.slice();
  }
  if (entry.transport === "stdio") {
    record.command = entry.command;
    if (Array.isArray(entry.args) && entry.args.length > 0) record.args = entry.args.slice();
    if (entry.env && Object.keys(entry.env).length > 0) record.env = { ...entry.env };
    if (entry.cwd) record.cwd = entry.cwd;
  } else {
    record.url = entry.url;
    if (entry.headers && Object.keys(entry.headers).length > 0) record.headers = { ...entry.headers };
  }
  return record;
}

function readRawMcpFile(filePath, { strict = false } = {}) {
  if (!filePath) return { version: 1, mcpServers: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      if (strict) throw new Error(`Expected JSON object in ${filePath}`);
      return { version: 1, mcpServers: {} };
    }
    const key = !Object.hasOwn(parsed, "mcpServers") && Object.hasOwn(parsed, "servers") ? "servers" : "mcpServers";
    const servers = Object.hasOwn(parsed, key) ? parsed[key] : {};
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
      if (strict) throw new Error(`Expected a server map in ${filePath}`);
      return { mcpServers: {} };
    }
    return { original: parsed, key, mcpServers: servers };
  } catch (error) {
    if (error.code === "ENOENT") return { version: 1, mcpServers: {} };
    if (strict) throw new Error(`Refusing to overwrite unreadable MCP config: ${filePath}`, { cause: error });
    return { version: 1, mcpServers: {} };
  }
}

function loadScopedMcpConfig(scope = "global", projectRoot = "") {
  const normalizedScope = String(scope || "global").trim().toLowerCase();
  if (normalizedScope === "project" && !String(projectRoot || "").trim()) {
    return { scope: "project", path: "", servers: {}, errors: [] };
  }
  const filePath = resolveScopePath(normalizedScope, projectRoot);
  if (normalizedScope === "project" && isSameConfigTarget(filePath, globalMcpConfigPath())) {
    return { scope: "project", path: "", servers: {}, errors: [] };
  }
  const repoPath = normalizedScope === "project" ? declarativeMcpConfigPath(projectRoot) : "";
  const repoDoc = repoPath && !isSameConfigTarget(repoPath, filePath)
    ? readRawMcpFile(repoPath, { strict: false })
    : { mcpServers: {} };
  const doc = readRawMcpFile(filePath, { strict: false });
  const mergedRaw = { ...(repoDoc.mcpServers || {}), ...(doc.mcpServers || {}) };
  const servers = {};
  const errors = [];
  for (const [id, rawEntry] of Object.entries(mergedRaw)) {
    try {
      const normalized = normalizeMcpServerEntry(id, rawEntry);
      servers[normalized.id] = {
        ...normalized,
        scope: normalizedScope,
      };
    } catch (error) {
      errors.push({ id: String(id), scope: normalizedScope, message: error.message });
    }
  }
  return { scope: normalizedScope, path: filePath, servers, errors };
}

// Keep the original envelope, legacy map name and unrelated records verbatim.
// Normalization is for runtime use, never a migration of the whole file.
function writeScopedMcpFile(filePath, { original = { version: 1 }, key = "mcpServers", mcpServers }) {
  const doc = { ...original, [key]: mcpServers };
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  writeFileAtomic(filePath, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
}

function saveScopedMcpServer(scope, projectRoot, rawServer = {}, options = {}) {
  const normalizedScope = String(scope || "global").trim().toLowerCase();
  const filePath = resolveScopePath(normalizedScope, projectRoot);
  return withFileLock(filePath, () => {
    const doc = readRawMcpFile(filePath, { strict: true });
    const previousId = typeof options.previousId === "string" ? options.previousId.trim() : "";
    const id = normalizeServerId(rawServer.id || rawServer.name);
    const sourceId = previousId || id;
    if (previousId && previousId !== id && Object.hasOwn(doc.mcpServers, id)) {
      throw new Error(`MCP server "${id}" already exists in ${normalizedScope} configuration`);
    }
    let existingEntry = {};
    if (Object.hasOwn(doc.mcpServers, sourceId)) {
      try {
        existingEntry = normalizeMcpServerEntry(sourceId, doc.mcpServers[sourceId]);
      } catch {
        // Allow replacing a broken entry by ID.
      }
    }
    const normalized = normalizeMcpServerEntry(id, rawServer, {
      existing: existingEntry,
      preserveSecrets: options.preserveSecrets !== false,
      secretSentinel: options.secretSentinel || KEEP_SECRET_SENTINEL,
    });
    if (previousId && previousId !== id) delete doc.mcpServers[previousId];
    doc.mcpServers[id] = toStoredServerRecord(normalized);
    writeScopedMcpFile(filePath, doc);
    return {
      ...normalized,
      scope: normalizedScope,
      configPath: filePath,
    };
  });
}

function toggleScopedMcpServer(scope, projectRoot, id, enabled) {
  const normalizedScope = String(scope || "global").trim().toLowerCase();
  const serverId = normalizeServerId(id);
  const filePath = resolveScopePath(normalizedScope, projectRoot);
  return withFileLock(filePath, () => {
    const doc = readRawMcpFile(filePath, { strict: true });
    if (!Object.prototype.hasOwnProperty.call(doc.mcpServers, serverId)) {
      throw new Error(`MCP server "${serverId}" was not found in ${normalizedScope} configuration`);
    }
    const existing = doc.mcpServers[serverId];
    const normalized = normalizeMcpServerEntry(serverId, existing);
    doc.mcpServers[serverId] = { ...existing, enabled: Boolean(enabled) };
    delete doc.mcpServers[serverId].disabled;
    writeScopedMcpFile(filePath, doc);
    return {
      ...normalized,
      enabled: Boolean(enabled),
      scope: normalizedScope,
      configPath: filePath,
    };
  });
}

function removeScopedMcpServer(scope, projectRoot, id) {
  const normalizedScope = String(scope || "global").trim().toLowerCase();
  const serverId = normalizeServerId(id);
  const filePath = resolveScopePath(normalizedScope, projectRoot);
  return withFileLock(filePath, () => {
    const doc = readRawMcpFile(filePath, { strict: true });
    if (!Object.prototype.hasOwnProperty.call(doc.mcpServers, serverId)) {
      return { removed: false, id: serverId, scope: normalizedScope, configPath: filePath };
    }
    delete doc.mcpServers[serverId];
    writeScopedMcpFile(filePath, doc);
    return { removed: true, id: serverId, scope: normalizedScope, configPath: filePath };
  });
}

function parseMcpJsonImport(rawInput) {
  let parsed = rawInput;
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (!trimmed) throw new Error("Paste a JSON configuration object to import");
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`Invalid JSON: ${error.message}`);
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected a JSON object containing mcpServers or server entries");
  }
  let sourceMap = parsed;
  if (parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)) {
    sourceMap = parsed.mcpServers;
  } else if (parsed.servers && typeof parsed.servers === "object" && !Array.isArray(parsed.servers)) {
    sourceMap = parsed.servers;
  } else if (typeof parsed.command === "string" || typeof parsed.url === "string") {
    throw new Error('Wrap the server under its name, e.g. { "mcpServers": { "my-server": { ... } } }');
  }
  const entries = Object.entries(sourceMap);
  if (entries.length === 0) {
    throw new Error("No MCP servers found in the provided JSON");
  }
  const normalized = [];
  for (const [id, rawEntry] of entries) {
    normalized.push(normalizeMcpServerEntry(id, rawEntry));
  }
  return normalized;
}

function importScopedMcpServers(scope, projectRoot, rawInput) {
  const normalizedScope = String(scope || "global").trim().toLowerCase();
  const parsedList = parseMcpJsonImport(rawInput);
  const filePath = resolveScopePath(normalizedScope, projectRoot);
  return withFileLock(filePath, () => {
    const doc = readRawMcpFile(filePath, { strict: true });
    for (const server of parsedList) {
      doc.mcpServers[server.id] = toStoredServerRecord(server);
    }
    writeScopedMcpFile(filePath, doc);
    return {
      scope: normalizedScope,
      configPath: filePath,
      imported: parsedList.map((item) => item.id),
      count: parsedList.length,
    };
  });
}

function resolveEffectiveMcpServers(projectRoot = "") {
  const globalCfg = loadScopedMcpConfig("global", "");
  const hasProject = Boolean(String(projectRoot || "").trim())
    && !isSameConfigTarget(projectMcpConfigPath(projectRoot), globalCfg.path);
  const projectCfg = hasProject
    ? loadScopedMcpConfig("project", projectRoot)
    : { scope: "project", path: "", servers: {}, errors: [] };

  const globalServers = Object.values(globalCfg.servers).sort((a, b) => a.id.localeCompare(b.id));
  const projectServers = Object.values(projectCfg.servers).sort((a, b) => a.id.localeCompare(b.id));

  const effectiveMap = new Map();
  for (const server of globalServers) {
    effectiveMap.set(server.id, {
      ...server,
      effectiveScope: "global",
      overridesGlobal: false,
    });
  }
  for (const server of projectServers) {
    const hadGlobal = effectiveMap.has(server.id);
    effectiveMap.set(server.id, {
      ...server,
      effectiveScope: "project",
      overridesGlobal: hadGlobal,
    });
  }

  const effectiveServers = Array.from(effectiveMap.values()).sort((a, b) => {
    if (a.effectiveScope !== b.effectiveScope) return a.effectiveScope === "project" ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
  const enabledServers = effectiveServers.filter((server) => server.enabled !== false);

  return {
    globalPath: globalCfg.path,
    projectPath: projectCfg.path,
    hasProject,
    globalServers,
    projectServers,
    effectiveServers,
    enabledServers,
    errors: [...projectCfg.errors, ...globalCfg.errors],
  };
}

function serverConfigFingerprint(server = {}) {
  const payload = {
    id: server.id || "",
    transport: server.transport || "",
    enabled: server.enabled !== false,
    command: server.command || "",
    args: Array.isArray(server.args) ? server.args : [],
    cwd: server.cwd || "",
    env: server.env ? Object.keys(server.env).sort().map((k) => [k, server.env[k]]) : [],
    url: server.url || "",
    headers: server.headers ? Object.keys(server.headers).sort().map((k) => [k, server.headers[k]]) : [],
    timeoutMs: server.timeoutMs || DEFAULT_TIMEOUT_MS,
    disabledTools: Array.isArray(server.disabledTools) ? server.disabledTools.slice().sort() : [],
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 24);
}

function toViewEntries(map = {}, kind = "env") {
  return Object.entries(map || {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => {
      const secret = isLikelySecretKey(key, kind);
      return {
        key,
        value: secret ? "" : String(value ?? ""),
        masked: secret,
        hasValue: String(value ?? "").length > 0,
      };
    });
}

function sanitizeMcpServerForView(server = {}, extra = {}) {
  const envEntries = toViewEntries(server.env, "env");
  const headerEntries = toViewEntries(server.headers, "header");
  return {
    id: server.id,
    scope: server.scope || server.effectiveScope || "global",
    effectiveScope: server.effectiveScope || server.scope || "global",
    overridesGlobal: Boolean(server.overridesGlobal || extra.overridesGlobal),
    overriddenByProject: Boolean(extra.overriddenByProject),
    transport: server.transport,
    enabled: server.enabled !== false,
    description: server.description || "",
    timeoutMs: server.timeoutMs || DEFAULT_TIMEOUT_MS,
    disabledTools: Array.isArray(server.disabledTools) ? server.disabledTools.slice() : [],
    ...(server.transport === "stdio"
      ? {
        command: server.command || "",
        args: Array.isArray(server.args) ? server.args.slice() : [],
        cwd: server.cwd || "",
        envEntries,
        envCount: envEntries.length,
      }
      : {
        url: server.url || "",
        headerEntries,
        headerCount: headerEntries.length,
      }),
    fingerprint: serverConfigFingerprint(server),
  };
}

module.exports = {
  MCP_SERVER_ID_RE,
  KEEP_SECRET_SENTINEL,
  DEFAULT_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  globalMcpConfigPath,
  projectMcpConfigPath,
  resolveScopePath,
  isLikelySecretKey,
  normalizeServerId,
  normalizeMcpServerEntry,
  loadScopedMcpConfig,
  saveScopedMcpServer,
  toggleScopedMcpServer,
  removeScopedMcpServer,
  parseMcpJsonImport,
  importScopedMcpServers,
  resolveEffectiveMcpServers,
  serverConfigFingerprint,
  sanitizeMcpServerForView,
};
