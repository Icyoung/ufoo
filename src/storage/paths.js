"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const {
  CONTROLLER_PROJECT_ID,
  canonicalPath,
  getUfooHome,
  getControllerDir,
  getRunDir,
  getWorkspacesDir,
  isControllerRoot,
  projectIdForRoot,
  workspaceKeyForRoot,
  safeSessionDirName,
} = require("./home");
const { getDb } = require("./db");

// Remember workspaceKey -> canonical projectRoot within the current process so
// `resolveScopeFromFilePath(ws.agentsFile)` resolves back to the real project
// even before `ensureProject` has written a row to SQLite.
const workspaceKeyToRootCache = new Map();

function lookupWorkspaceKeyInDb(canonicalRoot, env = process.env) {
  try {
    const db = getDb({ env });
    const row = db.prepare("SELECT workspace_key FROM projects WHERE root_path = ?").get(canonicalRoot);
    if (row && row.workspace_key) return String(row.workspace_key);
  } catch {
    // Fall back to deterministic workspaceKeyForRoot when DB is unavailable
  }
  return "";
}

function resolveWorkspaceIdentity(projectRoot, options = {}) {
  const env = options.env || process.env;
  const raw = String(projectRoot || process.cwd()).trim() || process.cwd();
  const canonical = canonicalPath(raw);
  if (isControllerRoot(canonical, env)) {
    return {
      isController: true,
      projectRoot: canonical,
      projectId: CONTROLLER_PROJECT_ID,
      workspaceKey: "controller",
      ufooDir: getControllerDir(env),
      declarativeDir: "",
    };
  }
  const projectId = projectIdForRoot(canonical);
  const workspaceKey = lookupWorkspaceKeyInDb(canonical, env) || workspaceKeyForRoot(canonical);
  workspaceKeyToRootCache.set(workspaceKey, canonical);
  return {
    isController: false,
    projectRoot: canonical,
    projectId,
    workspaceKey,
    ufooDir: path.join(getWorkspacesDir(env), workspaceKey),
    declarativeDir: path.join(canonical, ".ufoo"),
  };
}

function getProjectDeclarativeDir(projectRoot, options = {}) {
  const identity = resolveWorkspaceIdentity(projectRoot, options);
  return identity.declarativeDir;
}

function getWorkspacePaths(projectRoot, options = {}) {
  const env = options.env || process.env;
  const identity = resolveWorkspaceIdentity(projectRoot, { env });
  const { isController, projectId, workspaceKey, ufooDir, declarativeDir } = identity;
  const ufooHome = getUfooHome(env);
  const globalRunDir = getRunDir(env);

  const busDir = path.join(ufooDir, "bus");
  const agentDir = path.join(ufooDir, "agent");
  const memoryDir = path.join(ufooDir, "memory");
  const contextDir = path.join(ufooDir, "context");
  const decisionsDir = path.join(contextDir, "decisions");
  const sessionsDir = path.join(ufooDir, "sessions");
  const reportsDir = path.join(ufooDir, "reports");
  const agentsFile = path.join(agentDir, "all-agents.json");
  const wakeEndpointsFile = path.join(agentDir, "wake-endpoints.json");
  const wakeReceiptsFile = path.join(busDir, "wake-receipts.json");
  const memoryFile = path.join(memoryDir, "memory.jsonl");

  const busQueuesDir = path.join(busDir, "queues");
  const busEventsDir = path.join(busDir, "events");
  const busLogsDir = path.join(busDir, "logs");
  const busOffsetsDir = path.join(busDir, "offsets");

  const busDaemonDir = path.join(ufooDir, "daemon");
  const busDaemonPid = path.join(busDaemonDir, "daemon.pid");
  const busDaemonLog = path.join(busDaemonDir, "daemon.log");
  const busDaemonCountsDir = path.join(busDaemonDir, "counts");

  // Keep Unix socket paths short (< 104 bytes on macOS) under ~/.ufoo/run/.
  const runDir = isController
    ? globalRunDir
    : path.join(globalRunDir, "ws", projectId.slice(0, 8));
  const groupsDir = path.join(ufooDir, "groups");
  const historyDir = path.join(ufooDir, "history");
  const chatDir = path.join(ufooDir, "chat");
  const missionsDir = path.join(ufooDir, "missions");
  const reviewsDir = path.join(ufooDir, "reviews");
  const attachmentsDir = path.join(ufooDir, "attachments");
  const bgDir = path.join(ufooDir, "bg");
  const browserDir = path.join(ufooDir, "browser");
  const macDir = path.join(ufooDir, "mac");
  const worktreesDir = path.join(ufooDir, "worktrees");
  const logsDir = path.join(ufooDir, "logs");
  const templatesDir = path.join(ufooDir, "templates", "groups");
  const promptProfilesDir = path.join(ufooDir, "prompt-profiles");

  const ufooDaemonPid = path.join(runDir, "ufoo-daemon.pid");
  const ufooDaemonLog = path.join(runDir, "ufoo-daemon.log");
  const ufooSock = isController
    ? path.join(globalRunDir, "ufoo.sock")
    : path.join(globalRunDir, "ws", `${projectId.slice(0, 8)}.sock`);
  const mcpToken = path.join(runDir, "mcp-token");
  const mcpEndpoint = path.join(runDir, "mcp-endpoint.json");

  const configFile = isController
    ? path.join(ufooHome, "config.json")
    : path.join(ufooDir, "config.json");
  const mcpConfigFile = isController
    ? path.join(ufooHome, "mcp.json")
    : path.join(ufooDir, "mcp.json");
  const skillsStateFile = isController
    ? path.join(ufooHome, "skills.json")
    : path.join(ufooDir, "skills.json");
  const workspaceManifestFile = path.join(ufooDir, "workspace.json");
  const cronFile = path.join(ufooDir, "cron.json");
  const workflowLayoutFile = path.join(ufooDir, "workflow-layout.json");
  const reportsFile = path.join(reportsDir, "reports.jsonl");
  const reportStateFile = path.join(reportsDir, "report-state.json");

  const sessionDir = (sessionId) => path.join(sessionsDir, safeSessionDirName(sessionId));
  const sessionTranscriptFile = (sessionId) => path.join(sessionDir(sessionId), "transcript.jsonl");
  const sessionInputHistoryFile = (sessionId) => path.join(sessionDir(sessionId), "input-history.jsonl");

  return {
    isController,
    projectRoot: identity.projectRoot,
    projectId,
    workspaceKey,
    ufooHome,
    ufooDir,
    declarativeDir,
    workspaceManifestFile,
    configFile,
    mcpConfigFile,
    skillsStateFile,
    sessionsDir,
    sessionDir,
    sessionTranscriptFile,
    sessionInputHistoryFile,
    busDir,
    agentDir,
    contextDir,
    decisionsDir,
    memoryDir,
    reportsDir,
    reportsFile,
    reportStateFile,
    agentsFile,
    wakeEndpointsFile,
    wakeReceiptsFile,
    memoryFile,
    busQueuesDir,
    busEventsDir,
    busLogsDir,
    busOffsetsDir,
    busDaemonDir,
    busDaemonPid,
    busDaemonLog,
    busDaemonCountsDir,
    runDir,
    groupsDir,
    historyDir,
    chatDir,
    missionsDir,
    reviewsDir,
    attachmentsDir,
    bgDir,
    browserDir,
    macDir,
    worktreesDir,
    logsDir,
    templatesDir,
    promptProfilesDir,
    cronFile,
    workflowLayoutFile,
    ufooDaemonPid,
    ufooDaemonLog,
    ufooSock,
    mcpToken,
    mcpEndpoint,
  };
}

/**
 * Reverse-resolve a workspace identity from a path inside ~/.ufoo/workspaces/<key>/...,
 * ~/.ufoo/controller/..., or a synthetic test file path.
 */
function resolveScopeFromFilePath(filePath, options = {}) {
  const env = options.env || process.env;
  const resolved = path.resolve(String(filePath || ""));
  const ufooHome = getUfooHome(env);
  const controllerDir = path.resolve(getControllerDir(env));
  const workspacesDir = path.resolve(getWorkspacesDir(env));

  if (resolved === controllerDir || resolved.startsWith(`${controllerDir}${path.sep}`)) {
    return {
      isController: true,
      projectId: CONTROLLER_PROJECT_ID,
      workspaceKey: "controller",
      projectRoot: controllerDir,
      synthetic: false,
    };
  }

  if (resolved.startsWith(`${workspacesDir}${path.sep}`)) {
    const rel = resolved.slice(workspacesDir.length + 1);
    const workspaceKey = rel.split(path.sep)[0];
    if (workspaceKey) {
      try {
        const db = getDb({ env });
        const row = db.prepare("SELECT id, root_path FROM projects WHERE workspace_key = ?").get(workspaceKey);
        if (row) {
          return {
            isController: false,
            projectId: row.id,
            workspaceKey,
            projectRoot: row.root_path,
            synthetic: false,
          };
        }
      } catch {
        // ignore DB lookup error
      }
      const manifestPath = path.join(workspacesDir, workspaceKey, "workspace.json");
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        if (manifest && manifest.root_path) {
          return {
            isController: false,
            projectId: manifest.id || projectIdForRoot(manifest.root_path),
            workspaceKey,
            projectRoot: canonicalPath(manifest.root_path),
            synthetic: false,
          };
        }
      } catch {
        // ignore missing manifest
      }
      const cachedRoot = workspaceKeyToRootCache.get(workspaceKey);
      if (cachedRoot) {
        return {
          isController: false,
          projectId: projectIdForRoot(cachedRoot),
          workspaceKey,
          projectRoot: cachedRoot,
          synthetic: false,
        };
      }
      return {
        isController: false,
        projectId: crypto.createHash("sha1").update(workspaceKey).digest("hex").slice(0, 12),
        workspaceKey,
        projectRoot: path.join(workspacesDir, workspaceKey),
        synthetic: true,
      };
    }
  }

  // Fallback for standalone unit tests calling loadAgentsData(tmpFile) directly:
  // derive a deterministic synthetic workspace scope inside the active state.db.
  const dir = path.dirname(resolved);
  const hash = crypto.createHash("sha1").update(resolved).digest("hex").slice(0, 12);
  return {
    isController: false,
    projectId: hash,
    workspaceKey: `synth-${hash.slice(0, 8)}`,
    projectRoot: dir,
    synthetic: true,
    ufooHome,
  };
}

/**
 * Returns true when `targetPath` is inside the read-safe per-workspace data
 * directories (attachments, bg logs, browser/mac screenshots, session artifacts)
 * owned by `projectRoot`.
 */
function isPathInsideWorkspaceDataDir(projectRoot, targetPath, options = {}) {
  if (!projectRoot || !targetPath) return false;
  const paths = getWorkspacePaths(projectRoot, options);
  const normalizedTarget = path.resolve(String(targetPath));
  const allowedSubdirs = [
    paths.attachmentsDir,
    paths.bgDir,
    paths.browserDir,
    paths.macDir,
    paths.sessionsDir,
    paths.agentDir,
    paths.reportsDir,
  ];
  return allowedSubdirs.some((dir) => {
    const resolvedDir = path.resolve(dir);
    return normalizedTarget === resolvedDir || normalizedTarget.startsWith(`${resolvedDir}${path.sep}`);
  });
}

module.exports = {
  resolveWorkspaceIdentity,
  getProjectDeclarativeDir,
  getWorkspacePaths,
  resolveScopeFromFilePath,
  isPathInsideWorkspaceDataDir,
};
