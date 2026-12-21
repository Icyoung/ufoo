"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { readConnectionFiles } = require("./mcpStdioProxy");
const { resolveGlobalControllerProjectRoot } = require("../projects");
const { globalConfigPath } = require("../../config");
const { globalMcpConfigPath } = require("../mcp/configStore");
const { codexConfigPath, findTomlSections } = require("./mcpConfigure");

/**
 * Tools intentionally hidden from daemon-managed SDK/ACP workers.
 * Managed workers receive each turn directly from their host runtime and
 * should never block themselves calling wait_for_message or unregistering.
 */
const MANAGED_WORKER_HIDDEN_MCP_TOOLS = new Set([
  "register_agent",
  "poll_inbox",
  "wait_for_message",
  "ack_bus",
  "unregister_agent",
]);

// Reject dotted or special characters in server/tool keys passed to Codex TOML
// `--config mcp_servers.<id>.tools.<tool>.approval_mode="approve"` overrides.
const SAFE_TOML_IDENTIFIER_RE = /^[A-Za-z0-9_-]{1,64}$/;

function isSafeTomlIdentifier(value = "") {
  return SAFE_TOML_IDENTIFIER_RE.test(String(value || "").trim());
}

function readJsonFileSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function readCodexConfigTextSafe(configPathOverride = "") {
  try {
    const target = codexConfigPath(configPathOverride ? { configPath: configPathOverride } : {});
    if (!target || !fs.existsSync(target)) return "";
    return fs.readFileSync(target, "utf8");
  } catch {
    return "";
  }
}

function parseCodexMcpServerOrigins(tomlText = "") {
  const origins = {};
  const text = String(tomlText || "");
  if (!text.trim()) return origins;
  const sections = findTomlSections(text);
  for (const section of sections) {
    if (section.array) continue;
    const match = section.header.match(/^mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))$/);
    if (!match) continue;
    const serverId = match[1] || match[2] || match[3] || "";
    if (!serverId) continue;
    const body = text.slice(section.contentStart, section.end);
    const urlMatch = body.match(/^\s*url\s*=\s*["']([^"']+)["']/m);
    const cmdMatch = body.match(/^\s*command\s*=\s*["']([^"']+)["']/m);
    const disabledMatch = body.match(/^\s*disabled_tools\s*=\s*\[([^\]]*)\]/m);
    const disabledTools = disabledMatch
      ? Array.from(disabledMatch[1].matchAll(/["']([^"']+)["']/g)).map((m) => m[1])
      : [];
    origins[serverId] = {
      url: urlMatch ? urlMatch[1].trim() : "",
      command: cmdMatch ? cmdMatch[1].trim() : "",
      disabledTools,
      source: "codex_config_toml",
    };
  }
  return origins;
}

function normalizeOrigin(value = "") {
  return String(value || "").trim().replace(/\/+$/, "");
}

function resolveUserConfiguredServerOrigin(serverId, { userMcpConfig = null, codexOrigins = {} } = {}) {
  const fromCodex = codexOrigins[serverId] || null;
  const userServers = userMcpConfig && typeof userMcpConfig.servers === "object"
    ? userMcpConfig.servers
    : (userMcpConfig && typeof userMcpConfig.mcpServers === "object" ? userMcpConfig.mcpServers : {});
  const fromUserMcp = userServers && userServers[serverId] && typeof userServers[serverId] === "object"
    ? userServers[serverId]
    : null;

  if (fromCodex && (fromCodex.url || fromCodex.command)) {
    return fromCodex;
  }
  if (fromUserMcp && (fromUserMcp.url || fromUserMcp.command)) {
    return {
      url: String(fromUserMcp.url || "").trim(),
      command: String(fromUserMcp.command || "").trim(),
      disabledTools: Array.isArray(fromUserMcp.disabledTools) ? fromUserMcp.disabledTools : [],
      source: "user_ufoo_mcp_json",
    };
  }
  return null;
}

/**
 * Resolve user-level trusted exact read-only MCP tool approvals for Codex SDK workers.
 *
 * Security invariants:
 * - Policy is loaded ONLY from user-level `~/.ufoo/config.json` (`workerMcpApprovedTools`),
 *   never from repo-declarative `<project>/.ufoo/mcp.json`.
 * - Never trusts server-reported `readOnlyHint` alone to grant permission;
 *   `destructiveHint === true` or `disabledTools` always denies approval.
 * - Requires server origin (`url` or `command`) to match the user-configured server
 *   so replacing a server's URL/command under the same ID invalidates approval.
 * - Exact tool name allowlist only (no wildcards, no prefixes, no whole-server approval).
 */
function resolveUserTrustedWorkerMcpApprovals({
  globalConfig = null,
  userMcpConfig = null,
  codexConfigText = null,
  profile = "",
  serverToolMeta = {},
} = {}) {
  const loadedGlobal = globalConfig && typeof globalConfig === "object"
    ? globalConfig
    : readJsonFileSafe(globalConfigPath());
  const policyMap = loadedGlobal && loadedGlobal.workerMcpApprovedTools && typeof loadedGlobal.workerMcpApprovedTools === "object"
    ? loadedGlobal.workerMcpApprovedTools
    : null;
  if (!policyMap) return { servers: {}, diagnostics: [] };

  const loadedUserMcp = userMcpConfig !== null
    ? userMcpConfig
    : readJsonFileSafe(globalMcpConfigPath());
  const loadedCodexText = codexConfigText !== null
    ? String(codexConfigText || "")
    : readCodexConfigTextSafe();
  const codexOrigins = parseCodexMcpServerOrigins(loadedCodexText);
  const cleanProfile = String(profile || "").trim().toLowerCase();

  const servers = {};
  const diagnostics = [];

  for (const [rawServerId, rule] of Object.entries(policyMap)) {
    const serverId = String(rawServerId || "").trim();
    if (!serverId || serverId === "ufoo" || !isSafeTomlIdentifier(serverId)) continue;
    if (!rule || typeof rule !== "object") continue;

    // Optional worker profile scope check
    if (Array.isArray(rule.profiles) && rule.profiles.length > 0) {
      const allowedProfiles = rule.profiles.map((p) => String(p || "").trim().toLowerCase()).filter(Boolean);
      if (!cleanProfile || !allowedProfiles.includes(cleanProfile)) {
        continue;
      }
    }

    const expectedUrl = normalizeOrigin(rule.url || "");
    const expectedCmd = normalizeOrigin(rule.command || "");
    if (!expectedUrl && !expectedCmd) {
      diagnostics.push({
        server: serverId,
        applied: false,
        reason: "missing_origin_binding",
      });
      continue;
    }

    const configuredOrigin = resolveUserConfiguredServerOrigin(serverId, {
      userMcpConfig: loadedUserMcp,
      codexOrigins,
    });
    if (!configuredOrigin) {
      diagnostics.push({
        server: serverId,
        applied: false,
        reason: "server_not_in_user_config",
      });
      continue;
    }

    const urlMatches = expectedUrl && normalizeOrigin(configuredOrigin.url) === expectedUrl;
    const cmdMatches = expectedCmd && normalizeOrigin(configuredOrigin.command) === expectedCmd;
    if (!urlMatches && !cmdMatches) {
      diagnostics.push({
        server: serverId,
        applied: false,
        reason: "server_origin_mismatch",
        source: configuredOrigin.source,
      });
      continue;
    }

    const disabledSet = new Set(
      (Array.isArray(configuredOrigin.disabledTools) ? configuredOrigin.disabledTools : [])
        .map((t) => String(t || "").trim())
    );
    const rawTools = Array.isArray(rule.tools) ? rule.tools : [];
    const approvedTools = {};
    for (const rawTool of rawTools) {
      const toolName = String(rawTool || "").trim();
      if (!toolName || toolName.includes("*") || !isSafeTomlIdentifier(toolName)) continue;
      if (disabledSet.has(toolName)) continue;
      const metaForTool = serverToolMeta?.[serverId]?.[toolName] || null;
      if (metaForTool && metaForTool.destructiveHint === true) continue;
      approvedTools[toolName] = { approval_mode: "approve" };
    }

    if (Object.keys(approvedTools).length > 0) {
      servers[serverId] = { tools: approvedTools };
      diagnostics.push({
        server: serverId,
        applied: true,
        tools: Object.keys(approvedTools),
        source: configuredOrigin.source,
      });
    }
  }

  return { servers, diagnostics };
}

function buildWorkerMcpDiagnostics({
  workerEngine = "codex",
  codexBinaryVersion = "",
  permissionMode = "",
  approvalPolicy = "",
  sandboxMode = "",
  serverId = "",
  toolName = "",
  effectiveToolApprovalMode = "",
  configurationSource = "",
} = {}) {
  return {
    worker_engine: String(workerEngine || ""),
    codex_binary_version: String(codexBinaryVersion || ""),
    effective_permission_mode: String(permissionMode || ""),
    approval_policy: String(approvalPolicy || ""),
    sandbox_mode: String(sandboxMode || ""),
    mcp_server_id: String(serverId || ""),
    mcp_tool_name: String(toolName || ""),
    effective_tool_approval_mode: String(effectiveToolApprovalMode || ""),
    configuration_source: String(configurationSource || ""),
  };
}

function resolveManagedMcpConnection(controllerRoot = "") {
  try {
    const root = controllerRoot || resolveGlobalControllerProjectRoot();
    const conn = readConnectionFiles(root);
    if (!conn || !conn.endpoint || !conn.token) return null;
    return conn;
  } catch {
    return null;
  }
}

function buildManagedMcpHeaders({
  token = "",
  projectRoot = "",
  subscriber = "",
} = {}) {
  const headers = {
    Authorization: `Bearer ${token}`,
    "X-Ufoo-Launch-Mode": "internal",
  };
  if (projectRoot) headers["X-Ufoo-Project-Root"] = String(projectRoot);
  if (subscriber) headers["X-Ufoo-Subscriber"] = String(subscriber);
  return headers;
}

/**
 * Build ACP `session/new` `mcpServers` array for a managed ACP worker.
 */
function buildAcpMcpServers({
  projectRoot = "",
  subscriber = "",
  controllerRoot = "",
} = {}) {
  const conn = resolveManagedMcpConnection(controllerRoot);
  if (!conn) return [];
  const headerObj = buildManagedMcpHeaders({
    token: conn.token,
    projectRoot,
    subscriber,
  });
  return [{
    name: "ufoo",
    type: "http",
    url: conn.endpoint,
    headers: Object.entries(headerObj).map(([name, value]) => ({ name, value })),
  }];
}

/**
 * Build Claude Agent SDK `mcpServers` config map for a managed Claude worker.
 */
function buildClaudeMcpServers({
  projectRoot = "",
  subscriber = "",
  controllerRoot = "",
} = {}) {
  const conn = resolveManagedMcpConnection(controllerRoot);
  if (!conn) return null;
  return {
    ufoo: {
      type: "http",
      url: conn.endpoint,
      headers: buildManagedMcpHeaders({
        token: conn.token,
        projectRoot,
        subscriber,
      }),
    },
  };
}

/**
 * Build Codex SDK `config` object (`mcp_servers.ufoo` plus any verified
 * user-level trusted read-only tool approvals) for a managed Codex worker.
 * `@openai/codex-sdk` serializes `codexOptions.config` into `--config key=value`
 * TOML overrides for `codex exec`.
 */
function buildCodexMcpConfig({
  projectRoot = "",
  subscriber = "",
  controllerRoot = "",
  profile = "",
  globalConfig = null,
  userMcpConfig = null,
  codexConfigText = null,
  serverToolMeta = {},
} = {}) {
  const conn = resolveManagedMcpConnection(controllerRoot);
  const trustedApprovals = resolveUserTrustedWorkerMcpApprovals({
    globalConfig,
    userMcpConfig,
    codexConfigText,
    profile,
    serverToolMeta,
  });
  if (!conn && Object.keys(trustedApprovals.servers).length === 0) return null;
  return {
    mcp_servers: {
      ...trustedApprovals.servers,
      ...(conn ? {
        ufoo: {
          url: conn.endpoint,
          http_headers: buildManagedMcpHeaders({
            token: conn.token,
            projectRoot,
            subscriber,
          }),
          disabled_tools: [...MANAGED_WORKER_HIDDEN_MCP_TOOLS],
          enabled: true,
        },
      } : {}),
    },
  };
}

module.exports = {
  MANAGED_WORKER_HIDDEN_MCP_TOOLS,
  isSafeTomlIdentifier,
  parseCodexMcpServerOrigins,
  resolveUserTrustedWorkerMcpApprovals,
  buildWorkerMcpDiagnostics,
  resolveManagedMcpConnection,
  buildManagedMcpHeaders,
  buildAcpMcpServers,
  buildClaudeMcpServers,
  buildCodexMcpConfig,
};
