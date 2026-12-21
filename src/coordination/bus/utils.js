const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { redactSecrets } = require("../../runtime/privacy/redactor");
const { appendAgentRegistryDiagnostic } = require("../state/agentRegistryDiagnostics");

/**
 * 获取当前 UTC 时间戳（ISO 8601 格式）
 */
function getTimestamp() {
  return new Date().toISOString();
}

/**
 * 获取当前日期（YYYY-MM-DD 格式）
 */
function getDate() {
  return new Date().toISOString().split("T")[0];
}

/**
 * 生成实例 ID（8 位十六进制）
 */
function generateInstanceId() {
  return crypto.randomBytes(4).toString("hex");
}

/**
 * 将订阅者 ID 转换为安全的文件名
 * 例如：claude-code:abc123 -> claude-code_abc123
 */
function subscriberToSafeName(subscriber) {
  return subscriber.replace(/:/g, "_");
}

/**
 * 将安全文件名转换回订阅者 ID
 * 例如：claude-code_abc123 -> claude-code:abc123
 */
function safeNameToSubscriber(safeName) {
  // 只替换第一个下划线为冒号
  const match = safeName.match(/^([^_]+)_(.+)$/);
  if (match) {
    return `${match[1]}:${match[2]}`;
  }
  return safeName;
}

/**
 * 检查进程是否存活
 */
function isPidAlive(pid) {
  if (!pid || pid === 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // Sandbox can return EPERM for other processes even if they are alive.
    if (err && err.code === "EPERM") return true;
    return false;
  }
}

const PID_COMMAND_CACHE_TTL_MS = 2000;
const PID_COMMAND_CACHE_MAX = 512;
const pidCommandCache = new Map();
const managedChildren = new Map();
const isAgentCommand = cmd => /(claude|codex|agy|grok|kimi|node|pi-mono|ufoo|ucode)/i.test(cmd);

// Only the spawning daemon has a live ChildProcess handle. Persisted PIDs,
// external wrappers and detached runners still need the normal identity check.
function trackAgentChild(child) {
  const pid = child?.pid;
  if (!Number.isSafeInteger(pid) || pid <= 1 || child.spawnfile !== process.execPath) return () => {};
  pidCommandCache.delete(pid);
  managedChildren.set(pid, child);
  return () => {
    if (managedChildren.get(pid) !== child) return;
    managedChildren.delete(pid);
    pidCommandCache.delete(pid);
  };
}

/**
 * 获取进程命令名（用于校验 PID 是否仍属于 agent 进程）
 */
function getPidCommand(pid) {
  if (!pid || pid === 0) return "";
  const now = Date.now();
  const cached = pidCommandCache.get(Number(pid));
  if (cached && now - cached.ts < PID_COMMAND_CACHE_TTL_MS) {
    return cached.cmd;
  }
  let cmd = "";
  try {
    const res = spawnSync("ps", ["-p", String(pid), "-o", "comm="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status === 0) {
      cmd = (res.stdout || "").trim();
    }
  } catch {
    // ignore
  }
  if (pidCommandCache.size >= PID_COMMAND_CACHE_MAX) {
    pidCommandCache.clear();
  }
  pidCommandCache.set(Number(pid), { cmd, ts: Date.now() });
  return cmd;
}

/**
 * 判断 PID 是否为可识别的 agent 进程
 */
function isAgentPidAlive(pid) {
  if (!isPidAlive(pid)) return false;
  const id = Number(pid);
  if (id === process.pid && isAgentCommand(process.execPath)) return true;
  const child = managedChildren.get(id);
  if (child && child.exitCode === null && child.signalCode === null) return true;
  const cmd = getPidCommand(pid);
  return !cmd || isAgentCommand(cmd);
}

/**
 * 检查 tty 路径是否有效（用于注入）
 */
function isValidTty(ttyPath) {
  if (!ttyPath) return false;
  if (ttyPath === "/dev/tty") return false;
  if (!ttyPath.startsWith("/dev/")) return false;
  return true;
}

function normalizeTty(ttyPath) {
  if (!ttyPath) return "";
  const trimmed = String(ttyPath).trim();
  if (!trimmed || trimmed === "not a tty") return "";
  if (trimmed === "/dev/tty") return "";
  return trimmed;
}

function getCurrentTty() {
  try {
    const res = spawnSync("tty", {
      stdio: [0, "pipe", "ignore"],
      encoding: "utf8",
    });
    if (res && res.status === 0) {
      const tty = normalizeTty(res.stdout || "");
      return isValidTty(tty) ? tty : "";
    }
  } catch {
    // ignore
  }
  return "";
}

function parsePsLines(raw) {
  const lines = String(raw || "").trim().split(/\r?\n/).filter(Boolean);
  return lines.map((line) => {
    const match = line.trim().match(/^(\d+)\s+(.+)$/);
    if (!match) return null;
    return { pid: parseInt(match[1], 10), comm: match[2].trim() };
  }).filter(Boolean);
}

function getTtyProcessInfo(ttyPath) {
  if (!isValidTty(ttyPath)) {
    return { alive: false, idle: false, hasAgent: false, shellPid: 0, processes: [] };
  }
  const ttyName = ttyPath.replace("/dev/", "");
  try {
    const res = spawnSync("ps", ["-t", ttyName, "-o", "pid=,comm="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status !== 0) {
      return { alive: false, idle: false, hasAgent: false, shellPid: 0, processes: [] };
    }
    const processes = parsePsLines(res.stdout || "");
    if (processes.length === 0) {
      return { alive: false, idle: false, hasAgent: false, shellPid: 0, processes: [] };
    }
    const shellNames = new Set(["zsh", "bash", "fish", "sh", "login"]);
    const hasAgent = processes.some((p) => /(codex|claude|node|pi-mono|ufoo|ucode)/i.test(p.comm));
    const nonShell = processes.filter((p) => !shellNames.has(p.comm));
    const idle = !hasAgent && nonShell.length === 0;
    const shell = processes.find((p) => shellNames.has(p.comm));
    return { alive: true, idle, hasAgent, shellPid: shell ? shell.pid : 0, processes };
  } catch {
    return { alive: false, idle: false, hasAgent: false, shellPid: 0, processes: [] };
  }
}

/**
 * 确保目录存在
 */
function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * 原子性地追加内容到文件
 * @param {string} filePath - 文件路径
 * @param {string} content - 要追加的内容
 */
function appendFileAtomic(filePath, content) {
  ensureDir(path.dirname(filePath));
  fs.appendFileSync(filePath, content, { encoding: "utf8", flag: "a" });
}

/**
 * 原子性地写入文件
 */
function writeFileAtomic(filePath, content, options = {}) {
  ensureDir(path.dirname(filePath));
  // Include pid + random suffix to avoid collisions across concurrent writers in the same millisecond.
  const tmpFile = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmpFile, content, { encoding: "utf8", ...options });
    fs.renameSync(tmpFile, filePath);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

/**
 * 读取 JSON 文件
 */
function readJSON(filePath, defaultValue = null) {
  try {
    if (!fs.existsSync(filePath)) return defaultValue;
    const content = fs.readFileSync(filePath, "utf8");
    return JSON.parse(content);
  } catch (err) {
    appendAgentRegistryDiagnostic(filePath, "read_json_failed", {
      source: "bus.utils.readJSON",
      error: err && err.message ? err.message : String(err || "unknown"),
      default_returned: defaultValue === null ? "null" : typeof defaultValue,
    });
    return defaultValue;
  }
}

/**
 * 写入 JSON 文件（格式化）
 */
function writeJSON(filePath, data) {
  const content = JSON.stringify(redactSecrets(data), null, 2);
  writeFileAtomic(filePath, content);
}

/**
 * 读取 JSONL 文件的所有行
 */
function readJSONL(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const content = fs.readFileSync(filePath, "utf8").trim();
  if (!content) return [];
  return content.split("\n").map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  }).filter(Boolean);
}

/**
 * 追加一行到 JSONL 文件
 */
function appendJSONL(filePath, data) {
  const line = JSON.stringify(redactSecrets(data));
  appendFileAtomic(filePath, `${line}\n`);
}

/**
 * 读取文件的最后一行
 */
function readLastLine(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const content = fs.readFileSync(filePath, "utf8").trim();
  if (!content) return null;
  const lines = content.split("\n");
  return lines[lines.length - 1];
}

/**
 * 清空文件内容
 */
function truncateFile(filePath) {
  if (fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, "", "utf8");
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 日志输出（带颜色）
 */
const colors = {
  reset: "\x1b[0m",
  red: "\x1b[0;31m",
  green: "\x1b[0;32m",
  yellow: "\x1b[0;33m",
  blue: "\x1b[0;34m",
  cyan: "\x1b[0;36m",
};

function logInfo(message) {
  console.log(`${colors.blue}[bus]${colors.reset} ${message}`);
}

function logOk(message) {
  console.log(`${colors.green}[bus]${colors.reset} ${message}`);
}

function logWarn(message) {
  console.log(`${colors.yellow}[bus]${colors.reset} ${message}`);
}

function logError(message) {
  console.error(`${colors.red}[bus]${colors.reset} ${message}`);
}

/**
 * 统一的 agent 存活检测逻辑
 * buildStatus() 和 getActiveSubscribers() 共用此函数
 *
 * 检测顺序：
 * 1. status=inactive → 离线
 * 2. PID 存活 → 在线
 * 3. TTY 上有 agent 进程 → 在线
 * 4. PID 存在但 dead（且 TTY 也没有 agent）→ 离线
 * 5. 无 PID 时，last_seen 在 30s 内 → 在线（心跳兜底）
 * 6. 其余 → 离线
 */
const HEARTBEAT_TIMEOUT_MS = 30 * 1000; // notifier 每 2s 心跳，15 次余量

function isMetaActive(meta, options = {}) {
  if (!meta) return false;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();

  // 1. Explicitly marked inactive, revoked, or superseded
  if (meta.status === "inactive") return false;
  if (meta.mcp_revoked_at || meta.mcp_superseded_by) return false;

  // A wake registration has no local process. Liveness is the saved adapter,
  // not a pid or a 30s heartbeat.
  if (meta.launch_mode === "wake" && meta.wake_adapter) return true;

  // 1.5. External MCP bridge registrations are processless and governed by
  // their server-issued MCP lease, never by a daemon PID.
  if (meta.mcp_bridge === true && meta.mcp_agent_handle_hash) {
    const expiresAtMs = Date.parse(String(meta.mcp_lease_expires_at || ""));
    return Number.isFinite(expiresAtMs) && expiresAtMs > nowMs;
  }

  // 2. PID 存活（最可靠）
  if (meta.pid && isAgentPidAlive(meta.pid)) return true;

  // 3. PID 已记录但进程已死 → 确定离线
  if (meta.pid) return false;

  // 4. 无 PID（如 codex）— TTY 交叉校验
  //    仅当 tty_shell_pid 也还活着时才信任 TTY 检查，
  //    防止 TTY 上残留的僵尸进程导致误判存活
  if (meta.tty) {
    const ttyInfo = getTtyProcessInfo(meta.tty);
    if (ttyInfo && ttyInfo.hasAgent) {
      // 如果记录了 tty_shell_pid，验证它还在
      if (meta.tty_shell_pid) {
        if (isPidAlive(meta.tty_shell_pid)) return true;
        // shell pid 已死，TTY 上的进程是残留
        return false;
      }
      // 无 tty_shell_pid，用 last_seen 超时兜底
      if (meta.last_seen) {
        const age = nowMs - new Date(meta.last_seen).getTime();
        return age <= HEARTBEAT_TIMEOUT_MS;
      }
      return true;
    }
  }

  // 5. 无 PID 无 TTY agent，用 last_seen 心跳超时兜底
  if (meta.status === "active" && meta.last_seen) {
    const age = nowMs - new Date(meta.last_seen).getTime();
    return age <= HEARTBEAT_TIMEOUT_MS;
  }

  // 6. status=active 但无任何可靠信息 → 超时后判定离线
  if (meta.status === "active") {
    if (meta.joined_at) {
      const age = nowMs - new Date(meta.joined_at).getTime();
      return age <= HEARTBEAT_TIMEOUT_MS;
    }
    return true;
  }

  return false;
}

function normalizeAgentTypeAlias(value = "") {
  const text = String(value || "").trim().toLowerCase();
  if (!text) return "";
  if (text === "cursor") return "cursor";
  if (text === "codex") return "codex";
  if (text === "claude" || text === "claude-code") return "claude-code";
  if (text === "agy") return "agy";
  if (text === "grok" || text === "ugrok" || text === "grok-build" || text === "xai") return "grok";
  if (text === "kimi" || text === "ukimi" || text === "kimi-cli" || text === "kimi-code") return "kimi";
  if (text === "ucode") return "ucode";
  return text;
}

module.exports = {
  normalizeAgentTypeAlias,
  getTimestamp,
  getDate,
  generateInstanceId,
  subscriberToSafeName,
  safeNameToSubscriber,
  isPidAlive,
  trackAgentChild,
  getPidCommand,
  isAgentPidAlive,
  isMetaActive,
  HEARTBEAT_TIMEOUT_MS,
  isValidTty,
  getCurrentTty,
  getTtyProcessInfo,
  ensureDir,
  appendFileAtomic,
  writeFileAtomic,
  readJSON,
  writeJSON,
  readJSONL,
  appendJSONL,
  readLastLine,
  truncateFile,
  sleep,
  logInfo,
  logOk,
  logWarn,
  logError,
  colors,
};
