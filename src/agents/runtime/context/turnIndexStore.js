"use strict";

const fs = require("fs");
const path = require("path");
const { getWorkspacePaths } = require("../../../storage/paths");
const { randomUUID } = require("crypto");
const { withFileLock } = require("./fileLock");

const SAFE_NAMESPACE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SAFE_SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

const TURN_KINDS = new Set(["user", "system_wake", "tool_continuation", "resumed_interaction"]);
const TURN_OUTCOMES = new Set(["completed", "failed", "cancelled", "interrupted", "paused", "unknown"]);

function ensureValidNamespace(namespace) {
  const value = String(namespace || "runtime").trim();
  if (!SAFE_NAMESPACE.test(value)) throw new Error(`Invalid context namespace: ${namespace}`);
  return value;
}

function ensureValidSessionId(sessionId) {
  const value = String(sessionId || "default").trim();
  if (!SAFE_SESSION_ID.test(value)) throw new Error(`Invalid context sessionId: ${sessionId}`);
  return value;
}

function dedupeStrings(values, limit = 64) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const result = [];
  for (const raw of values) {
    const item = typeof raw === "string" ? raw.trim() : "";
    if (!item || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
    if (result.length >= limit) break;
  }
  return result;
}

function clampString(value, maxChars = 1200) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return "";
  return text.length > maxChars ? `${text.slice(0, Math.max(0, maxChars - 3))}...` : text;
}

function normalizeTopic(value) {
  const raw = String(value || "").trim().toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_/-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return raw ? raw.slice(0, 64) : "general";
}

function normalizeTurnRecord(input = {}, fallbackIndex = 0) {
  const turnId = String(input.turnId || "").trim();
  if (!turnId) throw new Error("turnId is required");
  const turnIndex = Number.isInteger(input.turnIndex) && input.turnIndex >= 0 ? input.turnIndex : fallbackIndex;
  const historyOffset = Number.isInteger(input.historyOffset) && input.historyOffset >= 0 ? input.historyOffset : 0;
  const historyEnd = Number.isInteger(input.historyEnd) && input.historyEnd >= historyOffset ? input.historyEnd : historyOffset;
  const turnKind = TURN_KINDS.has(input.turnKind) ? input.turnKind : "user";
  const outcome = TURN_OUTCOMES.has(input.outcome) ? input.outcome : "completed";
  return {
    turnId,
    turnIndex,
    historyOffset,
    historyEnd,
    turnKind,
    outcome,
    startedAt: input.startedAt || input.ts || new Date().toISOString(),
    endedAt: input.endedAt || input.ts || new Date().toISOString(),
    topic: normalizeTopic(input.topic),
    rawUserText: clampString(input.rawUserText, 1200),
    userSummary: clampString(input.userSummary, 360),
    assistantSummary: clampString(input.assistantSummary, 500),
    keyActions: dedupeStrings(input.keyActions, 24),
    touchedFiles: dedupeStrings(input.touchedFiles, 48),
    modifiedFiles: dedupeStrings(input.modifiedFiles, 48),
    artifactIds: dedupeStrings(input.artifactIds, 32),
    decisions: dedupeStrings(input.decisions, 16),
    keywords: dedupeStrings(input.keywords, 48),
    enrichmentVersion: Number.isInteger(input.enrichmentVersion) && input.enrichmentVersion > 0 ? input.enrichmentVersion : 1,
    enrichedAt: input.enrichedAt || null,
    contentHash: typeof input.contentHash === "string" ? input.contentHash : "",
    revision: Number.isInteger(input.revision) && input.revision > 0 ? input.revision : 1,
  };
}

function mergeTurnRecords(existing, incoming, options = {}) {
  const phase = options.phase || (incoming.enrichmentVersion >= 2 ? "B" : "A");
  if (!existing) return normalizeTurnRecord(incoming, options.fallbackIndex || 0);

  if (phase === "B") {
    if (options.expectedHash && existing.contentHash && options.expectedHash !== existing.contentHash) {
      return existing;
    }
    const nextTopic = incoming.topic && normalizeTopic(incoming.topic) !== "general"
      ? normalizeTopic(incoming.topic)
      : existing.topic;
    return {
      ...existing,
      topic: nextTopic,
      userSummary: clampString(incoming.userSummary, 360) || existing.userSummary,
      assistantSummary: clampString(incoming.assistantSummary, 500) || existing.assistantSummary,
      keyActions: dedupeStrings([...existing.keyActions, ...(incoming.keyActions || [])], 24),
      touchedFiles: dedupeStrings([...existing.touchedFiles, ...(incoming.touchedFiles || [])], 48),
      modifiedFiles: dedupeStrings([...existing.modifiedFiles, ...(incoming.modifiedFiles || [])], 48),
      artifactIds: dedupeStrings([...existing.artifactIds, ...(incoming.artifactIds || [])], 32),
      decisions: dedupeStrings([...existing.decisions, ...(incoming.decisions || [])], 16),
      keywords: dedupeStrings([...existing.keywords, ...(incoming.keywords || [])], 48),
      enrichmentVersion: Math.max(existing.enrichmentVersion || 1, Number(incoming.enrichmentVersion) || 2),
      enrichedAt: incoming.enrichedAt || new Date().toISOString(),
      revision: (existing.revision || 1) + 1,
    };
  }

  // Phase A update (e.g., resuming a paused turn or re-indexing a completed turn).
  const normalized = normalizeTurnRecord(incoming, existing.turnIndex);
  const hashChanged = existing.contentHash && normalized.contentHash && existing.contentHash !== normalized.contentHash;
  const keepEnrichedTopic = existing.enrichmentVersion >= 2 && existing.topic && existing.topic !== "general" && normalized.topic === "general";
  return {
    ...normalized,
    turnIndex: existing.turnIndex,
    startedAt: existing.startedAt || normalized.startedAt,
    topic: keepEnrichedTopic ? existing.topic : normalized.topic,
    userSummary: existing.enrichmentVersion >= 2 && !hashChanged && existing.userSummary
      ? existing.userSummary
      : (normalized.userSummary || existing.userSummary),
    assistantSummary: normalized.assistantSummary || existing.assistantSummary,
    keyActions: dedupeStrings([...existing.keyActions, ...normalized.keyActions], 24),
    touchedFiles: dedupeStrings([...existing.touchedFiles, ...normalized.touchedFiles], 48),
    modifiedFiles: dedupeStrings([...existing.modifiedFiles, ...normalized.modifiedFiles], 48),
    artifactIds: dedupeStrings([...existing.artifactIds, ...normalized.artifactIds], 32),
    decisions: dedupeStrings([...existing.decisions, ...normalized.decisions], 16),
    keywords: dedupeStrings([...existing.keywords, ...normalized.keywords], 48),
    enrichmentVersion: hashChanged ? 1 : Math.max(existing.enrichmentVersion || 1, normalized.enrichmentVersion || 1),
    enrichedAt: hashChanged ? null : (normalized.enrichedAt || existing.enrichedAt),
    revision: (existing.revision || 1) + 1,
  };
}

function tokenizeForSearch(text) {
  const input = String(text || "");
  if (!input.trim()) return [];
  const tokens = [];

  // Full path-like segments and filenames.
  const pathMatches = input.match(/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+/g) || [];
  for (const fullPath of pathMatches) {
    const lower = fullPath.toLowerCase();
    tokens.push({ term: lower, weight: 1.5 });
    const base = path.posix.basename(lower);
    if (base) tokens.push({ term: base, weight: 1.3 });
    const stem = base.replace(/\.[a-z0-9]+$/, "");
    if (stem && stem !== base) tokens.push({ term: stem, weight: 1.1 });
  }

  // Identifiers and ASCII words + camelCase/snake_case sub-tokens.
  const asciiMatches = input.match(/[a-zA-Z0-9][a-zA-Z0-9_.-]*/g) || [];
  for (const rawWord of asciiMatches) {
    const lower = rawWord.toLowerCase();
    if (lower.length >= 2) tokens.push({ term: lower, weight: 1.0 });
    const subParts = rawWord
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .split(/[^a-zA-Z0-9]+/)
      .map((s) => s.toLowerCase())
      .filter((s) => s.length >= 2);
    for (const part of subParts) {
      if (part !== lower) tokens.push({ term: part, weight: 0.7 });
    }
  }

  // CJK contiguous runs -> overlapping bigrams + fallback unigrams.
  const cjkRuns = input.match(/[\u4e00-\u9fff]+/g) || [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.push({ term: run, weight: 0.9 });
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      tokens.push({ term: run.slice(i, i + 2), weight: 1.1 });
    }
    for (let i = 0; i < run.length; i += 1) {
      tokens.push({ term: run[i], weight: 0.3 });
    }
  }

  return tokens;
}

function buildTurnTermMap(turn, terms) {
  const fieldInputs = [
    { text: turn.topic, weight: 2.5 },
    { text: [...(turn.modifiedFiles || []), ...(turn.touchedFiles || [])].join(" "), weight: 3.0 },
    { text: [...(turn.artifactIds || []), ...(turn.keywords || [])].join(" "), weight: 2.2 },
    { text: `${turn.userSummary || ""} ${turn.assistantSummary || ""}`, weight: 1.6 },
    { text: turn.rawUserText || "", weight: 1.3 },
    { text: [...(turn.keyActions || []), ...(turn.decisions || [])].join(" "), weight: 1.2 },
  ];
  const termFreq = new Map();
  for (const { text, weight } of fieldInputs) {
    if (!text) continue;
    if (terms.size <= 24) {
      const lower = text.toLowerCase();
      let possible = false;
      for (const term of terms.keys()) {
        if (lower.includes(term)) { possible = true; break; }
      }
      if (!possible) continue;
    }
    for (const { term, weight: tokenWeight } of tokenizeForSearch(text)) {
      if (!terms.has(term)) continue;
      const prev = termFreq.get(term) || 0;
      termFreq.set(term, prev + weight * tokenWeight);
    }
  }
  return termFreq;
}

function summarizeTopics(turns) {
  const groups = new Map();
  for (const turn of turns) {
    const topic = normalizeTopic(turn.topic);
    const existing = groups.get(topic);
    if (!existing) {
      groups.set(topic, {
        topic,
        turnCount: 1,
        firstTurnIndex: turn.turnIndex,
        lastTurnIndex: turn.turnIndex,
        lastTurnId: turn.turnId,
        modifiedFilesCount: (turn.modifiedFiles || []).length,
        summary: turn.userSummary || turn.assistantSummary || turn.rawUserText || "",
      });
    } else {
      existing.turnCount += 1;
      existing.lastTurnIndex = Math.max(existing.lastTurnIndex, turn.turnIndex);
      existing.lastTurnId = turn.turnId;
      existing.modifiedFilesCount += (turn.modifiedFiles || []).length;
      if (turn.userSummary || turn.assistantSummary) {
        existing.summary = turn.userSummary || turn.assistantSummary;
      }
    }
  }
  return [...groups.values()].sort((a, b) => b.lastTurnIndex - a.lastTurnIndex);
}

function rankTurns(turns, query = "", options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 8;
  if (!turns.length) return [];

  const trimmedQuery = String(query || "").trim();
  if (!trimmedQuery) {
    return turns.slice(-limit).reverse().map((turn) => ({ turn, score: 1, matchedTerms: [] }));
  }

  const queryTokens = tokenizeForSearch(trimmedQuery);
  const uniqueQueryTerms = new Map();
  for (const { term, weight } of queryTokens) {
    // Single-character queries still produce a full-weight token. The
    // fallback unigrams of a longer CJK phrase otherwise match common words.
    if (weight === 0.3) continue;
    uniqueQueryTerms.set(term, Math.max(uniqueQueryTerms.get(term) || 0, weight));
  }
  if (!uniqueQueryTerms.size) return [];

  const termMaps = turns.map((turn) => buildTurnTermMap(turn, uniqueQueryTerms));
  const docFreq = new Map();
  for (const map of termMaps) {
    for (const term of map.keys()) docFreq.set(term, (docFreq.get(term) || 0) + 1);
  }

  const totalDocs = turns.length;
  const lowerQuery = trimmedQuery.toLowerCase();
  const scored = [];
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i];
    const map = termMaps[i];
    let score = 0;
    const matchedTerms = [];

    if (turn.turnId.toLowerCase() === lowerQuery) {
      score += 12;
      matchedTerms.push(turn.turnId);
    }

    for (const [term, tf] of map) {
      const qWeight = uniqueQueryTerms.get(term);
      const df = docFreq.get(term) || 1;
      const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
      const bm25 = (tf / (tf + 1.2)) * idf * qWeight;
      score += bm25;
      matchedTerms.push(term);
    }

    // Bonus for exact path or symbol substring match in files/keywords.
    const pathAndKeywordHaystack = [
      ...(turn.touchedFiles || []),
      ...(turn.modifiedFiles || []),
      ...(turn.keywords || []),
    ].join("\n").toLowerCase();
    for (const [term] of uniqueQueryTerms.entries()) {
      if (term.length >= 4 && pathAndKeywordHaystack.includes(term)) {
        score += 0.6;
      }
    }

    if (score > 0) {
      scored.push({
        turn,
        score: Number(score.toFixed(4)),
        matchedTerms: dedupeStrings(matchedTerms, 16),
      });
    }
  }

  scored.sort((a, b) => (b.score - a.score) || ((b.turn.turnIndex || 0) - (a.turn.turnIndex || 0)));
  return scored.slice(0, limit);
}

function appendJsonLineLocked(filePath, lineText) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath, "a", 0o600);
  try {
    fs.writeFileSync(fd, lineText, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function writeAtomicLocked(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}-${randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tempPath, "w", 0o600);
    fs.writeFileSync(fd, text, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tempPath, filePath);
  } finally {
    if (fd !== null && fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    if (fs.existsSync(tempPath)) {
      try { fs.rmSync(tempPath, { force: true }); } catch {}
    }
  }
}

function readTurnsFromDisk(turnsFile, { repairTornTail = false } = {}) {
  if (!fs.existsSync(turnsFile)) return { records: [], order: [], validBytes: 0 };
  const raw = fs.readFileSync(turnsFile);
  if (!raw.length) return { records: [], order: [], validBytes: 0 };
  const text = raw.toString("utf8");
  const lines = text.split("\n");
  const hasTrailingNewline = text.endsWith("\n");
  const limit = hasTrailingNewline ? lines.length - 1 : lines.length;
  const byId = new Map();
  const order = [];
  let byteCursor = 0;
  let validBytes = 0;

  for (let i = 0; i < limit; i += 1) {
    const line = lines[i];
    const lineBytes = Buffer.byteLength(`${line}\n`, "utf8");
    const isLastFragment = i === limit - 1 && !hasTrailingNewline;
    if (!line.trim()) {
      byteCursor += isLastFragment ? Buffer.byteLength(line, "utf8") : lineBytes;
      if (!isLastFragment) validBytes = byteCursor;
      continue;
    }
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && parsed.turnId) {
        if (!byId.has(parsed.turnId)) order.push(parsed.turnId);
        byId.set(parsed.turnId, parsed);
      }
      byteCursor += isLastFragment ? Buffer.byteLength(line, "utf8") : lineBytes;
      if (!isLastFragment) validBytes = byteCursor;
    } catch {
      // Truncated tail after a crash. Stop before the corrupt fragment.
      if (repairTornTail && validBytes < raw.length) {
        try { fs.truncateSync(turnsFile, validBytes); } catch {}
      }
      break;
    }
  }

  const records = order.map((id) => byId.get(id)).filter(Boolean);
  records.sort((a, b) => (a.turnIndex || 0) - (b.turnIndex || 0));
  return { records, order, validBytes };
}

function createTurnIndexStore({
  workspaceRoot = process.cwd(),
  namespace = "runtime",
  sessionId = "default",
  redact = null,
} = {}) {
  const ns = ensureValidNamespace(namespace);
  const sid = ensureValidSessionId(sessionId);
  const dir = path.join(getWorkspacePaths(workspaceRoot || process.cwd()).agentDir, ns, "context");
  const turnsFile = path.join(dir, `${sid}.turns.jsonl`);
  const windowFile = path.join(dir, `${sid}.window.json`);
  const sanitize = typeof redact === "function" ? redact : (value) => value;
  let snapshot;

  // The window manager is read-only and may prepare many successive tool
  // rounds. Keep one immutable snapshot per store. Writers and other
  // processes invalidate it via the journal identity and modification time.
  function snapshotTurns() {
    if (!fs.existsSync(turnsFile)) { snapshot = null; return []; }
    return withFileLock(turnsFile, () => {
      const stat = fs.statSync(turnsFile, { bigint: true });
      const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
      if (snapshot?.stamp === stamp) return snapshot.records;
      const { records } = readTurnsFromDisk(turnsFile);
      for (const record of records) {
        for (const value of Object.values(record)) if (Array.isArray(value)) Object.freeze(value);
        Object.freeze(record);
      }
      snapshot = { stamp, records: Object.freeze(records) };
      return snapshot.records;
    });
  }

  function listTurnsLocked(filter = {}) {
    const { records } = readTurnsFromDisk(turnsFile, { repairTornTail: false });
    let result = records;
    if (filter.topic) {
      const targetTopic = normalizeTopic(filter.topic);
      result = result.filter((record) => normalizeTopic(record.topic) === targetTopic);
    }
    if (Array.isArray(filter.outcomes) && filter.outcomes.length) {
      const allowed = new Set(filter.outcomes);
      result = result.filter((record) => allowed.has(record.outcome));
    }
    if (Array.isArray(filter.excludeTurnIds) && filter.excludeTurnIds.length) {
      const excluded = new Set(filter.excludeTurnIds);
      result = result.filter((record) => !excluded.has(record.turnId));
    }
    return result;
  }

  function listTurns(filter = {}) {
    if (!fs.existsSync(turnsFile)) return [];
    return withFileLock(turnsFile, () => listTurnsLocked(filter));
  }

  function getTurn(turnId) {
    const id = String(turnId || "").trim();
    if (!id || !fs.existsSync(turnsFile)) return null;
    return withFileLock(turnsFile, () => {
      const { records } = readTurnsFromDisk(turnsFile, { repairTornTail: false });
      return records.find((record) => record.turnId === id) || null;
    });
  }

  function upsertTurn(record, options = {}) {
    return withFileLock(turnsFile, () => {
      snapshot = null;
      const { records } = readTurnsFromDisk(turnsFile, { repairTornTail: true });
      const existingIndex = records.findIndex((item) => item.turnId === record.turnId);
      const existing = existingIndex >= 0 ? records[existingIndex] : null;
      const nextFallbackIndex = records.reduce((max, item) => Math.max(max, (item.turnIndex || 0) + 1), 0);
      const merged = mergeTurnRecords(existing, record, {
        ...options,
        fallbackIndex: nextFallbackIndex,
      });
      const safeRecord = sanitize(merged);
      if (existing) {
        if (options.phase === "B" && safeRecord === existing) return existing;
        records[existingIndex] = safeRecord;
        const body = records.map((item) => JSON.stringify(item)).join("\n") + "\n";
        writeAtomicLocked(turnsFile, body);
      } else {
        appendJsonLineLocked(turnsFile, `${JSON.stringify(safeRecord)}\n`);
      }
      return safeRecord;
    });
  }

  function listTopics() {
    return summarizeTopics(listTurns());
  }

  function search(query = "", options = {}) {
    return rankTurns(listTurns(options), query, options);
  }

  function inspectWindowStateUnlocked() {
    let body;
    try {
      body = fs.readFileSync(windowFile, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return { exists: false, valid: false, state: null };
      return { exists: true, valid: false, state: null, unavailable: true };
    }
    try {
      const parsed = JSON.parse(body);
      const ok = isValidWindowState(parsed);
      return { exists: true, valid: ok, state: ok ? parsed : null };
    } catch {
      return { exists: true, valid: false, state: null };
    }
  }

  function inspectWindowState() {
    try {
      // existsSync also returns false on permission and I/O failures.
      if (!fs.statSync(windowFile, { throwIfNoEntry: false })) return { exists: false, valid: false, state: null };
      return withFileLock(windowFile, () => inspectWindowStateUnlocked());
    } catch {
      return { exists: true, valid: false, state: null, unavailable: true };
    }
  }

  function loadWindowState() {
    return inspectWindowState().state;
  }

  function saveWindowState(state) {
    return withFileLock(windowFile, () => {
      const payload = sanitize({
        version: 1,
        ...state,
        updatedAt: new Date().toISOString(),
      });
      writeAtomicLocked(windowFile, `${JSON.stringify(payload, null, 2)}\n`);
      return payload;
    });
  }

  function updateWindowState(updater) {
    return withFileLock(windowFile, () => {
      const inspected = inspectWindowStateUnlocked();
      const outcome = updater(inspected);
      if (!outcome || !outcome.write) return outcome;
      const payload = sanitize({
        version: 1,
        ...outcome.state,
        updatedAt: new Date().toISOString(),
      });
      writeAtomicLocked(windowFile, `${JSON.stringify(payload, null, 2)}\n`);
      return { ...outcome, state: payload };
    });
  }

  function remove() {
    snapshot = null;
    for (const filePath of [turnsFile, windowFile]) {
      try {
        if (fs.existsSync(filePath)) fs.rmSync(filePath, { force: true });
      } catch {}
    }
  }

  return Object.freeze({
    dir,
    turnsFile,
    windowFile,
    namespace: ns,
    sessionId: sid,
    upsertTurn,
    listTurns,
    snapshotTurns,
    getTurn,
    listTopics,
    search,
    rankTurns,
    inspectWindowState,
    loadWindowState,
    saveWindowState,
    updateWindowState,
    remove,
  });
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isValidWindowState(state) {
  if (!isPlainObject(state)) return false;
  if (state.strategyVersion !== undefined && state.strategyVersion !== 1 && state.strategyVersion !== 2) return false;
  if (state.anchorTurnId !== undefined && typeof state.anchorTurnId !== "string") return false;
  if (state.scope !== undefined && typeof state.scope !== "string") return false;
  if (state.firstRetainedOffset !== undefined && (!Number.isInteger(state.firstRetainedOffset) || state.firstRetainedOffset < 0)) return false;
  if (state.evictionLevel !== undefined && (!Number.isInteger(state.evictionLevel) || state.evictionLevel < 0)) return false;
  if (state.supplements !== undefined) {
    if (!Array.isArray(state.supplements)) return false;
    for (const entry of state.supplements) {
      if (!isPlainObject(entry) || !Number.isInteger(entry.offset) || entry.offset < 0
        || typeof entry.sourceDigest !== "string" || typeof entry.content !== "string") {
        return false;
      }
    }
  }
  if (state.toolLimits !== undefined) {
    if (!Array.isArray(state.toolLimits)) return false;
    for (const entry of state.toolLimits) {
      if (!isPlainObject(entry) || !Number.isInteger(entry.offset) || entry.offset < 0 || !isPlainObject(entry.limits)) {
        return false;
      }
      for (const value of Object.values(entry.limits)) {
        if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return false;
      }
      if (entry.sourceDigests !== undefined) {
        if (!isPlainObject(entry.sourceDigests)) return false;
        for (const value of Object.values(entry.sourceDigests)) {
          if (typeof value !== "string") return false;
        }
      }
    }
  }
  if (state.keptTurnIds !== undefined && !isStringArray(state.keptTurnIds)) {
    return false;
  }
  if (state.currentToolLimits !== undefined) {
    if (!isPlainObject(state.currentToolLimits)) return false;
    for (const value of Object.values(state.currentToolLimits)) {
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return false;
    }
  }
  if (state.currentToolLimitDigests !== undefined) {
    if (!isPlainObject(state.currentToolLimitDigests)) return false;
    for (const value of Object.values(state.currentToolLimitDigests)) {
      if (typeof value !== "string") return false;
    }
  }
  if (state.cachedTurnContext !== undefined && state.cachedTurnContext !== null) {
    const cached = state.cachedTurnContext;
    if (!isPlainObject(cached)) return false;
    for (const field of ["turnId", "anchorTurnId", "xml", "supplement", "mode", "catalogDigest", "contextCatalogFingerprint"]) {
      if (cached[field] !== undefined && typeof cached[field] !== "string") return false;
    }
    for (const arrField of ["activeTopics", "priorityTurnIds", "selectedTurnIds"]) {
      if (cached[arrField] !== undefined && !isStringArray(cached[arrField])) return false;
    }
    if (cached.includedTurnIds !== undefined && cached.includedTurnIds !== null && !isStringArray(cached.includedTurnIds)) {
      return false;
    }
  }
  return true;
}

function safeInspectWindowState(turnIndexStore = null) {
  if (!turnIndexStore) return { exists: false, valid: false, state: null, unavailable: true };
  try {
    if (typeof turnIndexStore.inspectWindowState === "function") {
      const inspected = turnIndexStore.inspectWindowState();
      if (!inspected || typeof inspected !== "object") {
        return { exists: true, valid: false, state: null, unavailable: true };
      }
      if (inspected.unavailable) return { exists: Boolean(inspected.exists), valid: false, state: null, unavailable: true };
      if (!inspected.exists) return { exists: false, valid: false, state: null };
      const ok = Boolean(inspected.valid) && isValidWindowState(inspected.state);
      return { exists: true, valid: ok, state: ok ? inspected.state : null };
    }
    const loaded = turnIndexStore.loadWindowState?.();
    if (loaded === null || loaded === undefined) return { exists: false, valid: false, state: null };
    const ok = isValidWindowState(loaded);
    return { exists: true, valid: ok, state: ok ? loaded : null };
  } catch {
    return { exists: true, valid: false, state: null, unavailable: true };
  }
}

module.exports = {
  createTurnIndexStore,
  isValidWindowState,
  safeInspectWindowState,
  rankTurns,
  summarizeTopics,
  normalizeTopic,
  tokenizeForSearch,
};
