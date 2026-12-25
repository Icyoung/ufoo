"use strict";

const { createHash } = require("crypto");
const { isDeepStrictEqual } = require("util");
const { estimateTextTokens, estimateMessagesTokens, historyUnits, userInstruction } = require("./contextBudget");
const { MAX_WORKING_CONTEXT_TOKENS } = require("./workingContext");
const { projectSupplementUpdate } = require("./turnSupplement");
const { resolveModelContextLimit, resolveModelInputLimitsWithSource } = require("./contextWindow");
const { createTopicSelector, queryFocusTerms } = require("./topicSelector");
const { normalizeTopic, safeInspectWindowState } = require("./turnIndexStore");
const {
  TURN_CONTEXT_SOURCE,
  stripTurnContextFromMessage,
  extractTextFromMessage,
} = require("./turnAnalyzer");

const STABLE_HISTORY_BOUNDARY_SYMBOL = Symbol.for("ufoo.stableHistoryBoundary");

const DEFAULT_V2_POLICY = Object.freeze({
  rawTurnCount: 5,
  hardMaxTurns: 10,
  stepSize: 2,
  hotTopicThreshold: 3,
  hotWindowLookback: 5,
  hardHotBudgetRatio: 0.45,
  maxSystemWakeTurns: 2,
  minKeepTurns: 2,
  maxOutputTokens: 32768,
  triggerRatio: 0.85,
  compactRatio: 0.60,
  maxTurnContextRatio: 0.25,
  maxToolResultCharsLevel1: 1200,
  maxToolResultCharsLevel3: 480,
});

function copyOwnSymbols(source, target) {
  if (!source || !target || typeof source !== "object" || typeof target !== "object") return target;
  for (const sym of Object.getOwnPropertySymbols(source)) {
    const desc = Object.getOwnPropertyDescriptor(source, sym);
    if (desc) Object.defineProperty(target, sym, desc);
  }
  return target;
}

function cloneMessageClean(msg) {
  return stripTurnContextFromMessage(msg);
}

function attachTurnContextToMessage(msg, turnContextXml) {
  if (!turnContextXml || !msg || typeof msg !== "object") return msg;
  const cleaned = cloneMessageClean(msg);
  const base = cleaned === msg ? copyOwnSymbols(msg, { ...msg }) : cleaned;
  Object.defineProperty(base, TURN_CONTEXT_SOURCE, { value: { originalContent: base.content } });
  if (typeof base.content === "string") {
    base.content = base.content ? `${turnContextXml}\n\n${base.content}` : turnContextXml;
    return base;
  }
  if (Array.isArray(base.content)) {
    const parts = base.content.slice();
    // Place <turn_context> before regular user text while keeping tool_result blocks intact.
    const firstNonToolIdx = parts.findIndex((p) => !p || p.type !== "tool_result");
    const block = { type: "text", text: turnContextXml };
    if (firstNonToolIdx === -1) {
      parts.push(block);
    } else {
      parts.splice(firstNonToolIdx, 0, block);
    }
    base.content = parts;
    return base;
  }
  base.content = turnContextXml;
  return base;
}

// Prefer a run count to dropping the middle of repetitive logs. Only apply
// this to a projection, and only when all distinct lines fit the limit.
function foldRepeatedLines(text, maxChars) {
  if (text.length > 250000) return null;
  // Transports may already have clipped the JSON envelope. Work on
  // serialized runs so the original truncation marker survives as well.
  const separator = text.startsWith("{") && text.includes("\\n") ? "\\n" : "\n";
  const lines = text.split(separator);
  const parts = [];
  let length = 0;
  for (let i = 0; i < lines.length;) {
    let end = i + 1;
    while (end < lines.length && lines[end] === lines[i]) end++;
    const part = end - i > 2 ? "[repeated " + (end - i) + " times] " + lines[i] : lines.slice(i, end).join(separator);
    length += part.length + separator.length;
    if (length > maxChars + separator.length) return null;
    parts.push(part);
    i = end;
  }
  return parts.join(separator);
}

function clampString(text, maxChars, ref) {
  const s = String(text || "");
  if (s.length <= maxChars) return s;
  if (ref) {
    const folded = foldRepeatedLines(s, maxChars);
    if (folded) return folded;
  }
  const stableMarker = "\n...[truncated; re-read source or recall earlier turns]...\n";
  const marker = ref?.stable
    ? stableMarker
    : ref?.restore_id
      ? '\n...[clipped. For missing evidence call history__restore_tool_output(' + JSON.stringify(ref) + ') without rerunning the source tool]...\n'
      : typeof ref === "string" && ref
        ? '\n...[clipped. For missing evidence call new_context({"restore":"' + ref + '"}) without rerunning the source tool]...\n'
        : stableMarker;
  const remaining = Math.max(0, maxChars - marker.length);
  const head = Math.floor(remaining * 0.6);
  const tail = remaining - head;
  return `${s.slice(0, head)}${marker}${tail ? s.slice(-tail) : ""}`;
}

function truncateToolResultsInMessage(msg, maxChars, ref) {
  if (!msg || typeof msg !== "object") return msg;
  if (msg.role === "tool") {
    if (typeof msg.content === "string" && msg.content.length > maxChars) {
      return copyOwnSymbols(msg, { ...msg, content: clampString(msg.content, maxChars, ref) });
    }
    if (Array.isArray(msg.content)) {
      let changed = false;
      const next = msg.content.map((part) => {
        if (part && part.type === "text" && typeof part.text === "string" && part.text.length > maxChars) {
          changed = true;
          return { ...part, text: clampString(part.text, maxChars, ref) };
        }
        return part;
      });
      return changed ? copyOwnSymbols(msg, { ...msg, content: next }) : msg;
    }
    return msg;
  }
  if (msg.role === "user" && Array.isArray(msg.content)) {
    let changed = false;
    const next = msg.content.map((part) => {
      if (part && part.type === "tool_result") {
        if (typeof part.content === "string" && part.content.length > maxChars) {
          changed = true;
          return { ...part, content: clampString(part.content, maxChars, ref) };
        }
        if (Array.isArray(part.content)) {
          let innerChanged = false;
          const inner = part.content.map((sub) => {
            if (sub && sub.type === "text" && typeof sub.text === "string" && sub.text.length > maxChars) {
              innerChanged = true;
              return { ...sub, text: clampString(sub.text, maxChars, ref) };
            }
            return sub;
          });
          if (innerChanged) {
            changed = true;
            return { ...part, content: inner };
          }
        }
      }
      return part;
    });
    return changed ? copyOwnSymbols(msg, { ...msg, content: next }) : msg;
  }
  return msg;
}

function buildTopicMapBlock(offWindowTurns = [], maxTopics = 16, catalog) {
  if (!offWindowTurns.length) return "";
  const byTopic = new Map();
  for (const turn of offWindowTurns) {
    const topic = normalizeTopic(turn.topic);
    const existing = byTopic.get(topic);
    if (!existing) {
      byTopic.set(topic, {
        topic,
        count: 1,
        files: new Set(turn.modifiedFiles || []),
        lastTurnIndex: turn.turnIndex || 0,
      });
    } else {
      existing.count += 1;
      existing.lastTurnIndex = Math.max(existing.lastTurnIndex, turn.turnIndex || 0);
      for (const f of turn.modifiedFiles || []) existing.files.add(f);
    }
  }
  const rows = [...byTopic.values()]
    .sort((a, b) => b.lastTurnIndex - a.lastTurnIndex)
    .slice(0, maxTopics)
    .map((entry) => {
      const files = [...entry.files].slice(0, 3);
      const filePart = files.length ? ` | modified: ${files.join(", ")}` : "";
      return `- ${entry.topic} (${entry.count} turns${filePart})`;
    });
  return [
    `<topic_map off_window_turns="${offWindowTurns.length}">`,
    ...rows,
    catalog ? (catalog.has("history__read_turn") ? "Use history__search_contents or history__read_turn for older evidence." : "") :
      "Note: Use recall_turn(query/topic/turn_id) to inspect older turn details not shown verbatim below.",
    "</topic_map>",
  ].join("\n");
}

// The summary may have omitted the referenced symbol. Select a bounded
// excerpt from the sanitized index without changing it or the raw journal.
function focusedExcerpt(summary, original, terms, limit) {
  const fallback = String(summary || original || "");
  for (const term of terms) {
    for (const text of [original, summary]) {
      if (!text) continue;
      const idx = text.toLowerCase().indexOf(term);
      if (idx < 0) continue;
      if (text.length <= limit) return text;
      const before = Math.max(0, Math.floor((limit - term.length) / 3));
      const start = Math.min(Math.max(0, idx - before), text.length - limit + 1);
      return (start ? "…" : "") + text.slice(start, start + limit - Number(start > 0));
    }
  }
  return fallback.slice(0, limit);
}

function buildSelectedTurnsBlock(selectedTurns = [], maxCharsPerTurn = 480, terms = []) {
  if (!selectedTurns.length) return "";
  const blocks = selectedTurns.map((turn) => {
    const header = `[${turn.turnId} | topic=${turn.topic || "general"} | kind=${turn.turnKind || "user"} | outcome=${turn.outcome || "completed"}]`;
    const parts = [header.length > maxCharsPerTurn - 100 ? `[${turn.turnId}]` : header];
    const userText = [turn.rawUserText, turn.userSummary].join("\n").toLowerCase();
    const resultText = String(turn.assistantSummary || "").toLowerCase();
    const focus = terms.find(term => userText.includes(term) || resultText.includes(term));
    const resultFirst = focus && !userText.includes(focus);
    if (resultFirst) {
      const limit = Math.max(60, Math.min(220, maxCharsPerTurn - parts[0].length - 12));
      parts.push(`Result: ${focusedExcerpt(turn.assistantSummary, "", terms, limit)}`);
    }
    if (turn.userSummary || turn.rawUserText) {
      const limit = Math.max(60, Math.min(180, maxCharsPerTurn - parts[0].length - 10));
      parts.push(`User: ${focusedExcerpt(turn.userSummary, turn.rawUserText, terms, limit)}`);
    }
    if (turn.assistantSummary && !resultFirst) {
      parts.push(`Result: ${focusedExcerpt(turn.assistantSummary, "", terms, 220)}`);
    }
    const files = [...new Set([...(turn.modifiedFiles || []), ...(turn.touchedFiles || [])])].slice(0, 5);
    if (files.length) parts.push(`Files: ${files.join(", ")}`);
    if (Array.isArray(turn.decisions) && turn.decisions.length) {
      parts.push(`Notes: ${turn.decisions.slice(0, 2).join("; ").slice(0, 160)}`);
    }
    if (Array.isArray(turn.keywords) && turn.keywords.length) {
      parts.push(`Keywords: ${turn.keywords.slice(0, 6).join(", ")}`);
    }
    const joined = parts.join("\n");
    return joined.length > maxCharsPerTurn ? `${joined.slice(0, maxCharsPerTurn - 3)}...` : joined;
  });
  return [
    `<relevant_turns count="${selectedTurns.length}">`,
    ...blocks,
    "</relevant_turns>",
  ].join("\n");
}

function buildTurnContextXml({
  offWindowTurns = [],
  selectedTurns = [],
  maxTopics = 16,
  maxSelected = 5,
  maxCharsPerTurn = 480,
  focusTerms = [], catalog,
} = {}) {
  if (!offWindowTurns.length) return "";
  const sections = [];
  const topicMap = buildTopicMapBlock(offWindowTurns, maxTopics, catalog);
  if (topicMap) sections.push(topicMap);
  const l2 = buildSelectedTurnsBlock(selectedTurns.slice(0, maxSelected), maxCharsPerTurn, focusTerms);
  if (l2) sections.push(l2);
  if (!sections.length) return "";
  return `<turn_context>\n${sections.join("\n")}\n</turn_context>`;
}

function groupMessagesIntoTurnUnits(messages = [], baseOffset = 0, idPrefix = "tail") {
  if (!Array.isArray(messages) || !messages.length) return [];
  const rawUnits = historyUnits(messages);
  const grouped = [];
  for (const unit of rawUnits) {
    const first = unit.messages[0];
    const startsNewTurn = Boolean(first && first.role === "user" && userInstruction(first));
    if (!grouped.length || startsNewTurn) {
      grouped.push({
        start: baseOffset + unit.start,
        end: baseOffset + unit.end,
        messages: unit.messages.map(cloneMessageClean),
      });
    } else {
      const prev = grouped[grouped.length - 1];
      prev.end = baseOffset + unit.end;
      prev.messages.push(...unit.messages.map(cloneMessageClean));
    }
  }
  return grouped.map((g) => ({
    turnId: `${idPrefix}_${g.start}`,
    turnKind: "user",
    topic: "general",
    start: g.start,
    end: g.end,
    messages: g.messages,
  }));
}

function isToolResultMessage(message = {}) {
  if (!message || typeof message !== "object") return false;
  if (message.role === "tool") return true;
  return Array.isArray(message.content) && message.content.some((block) => block && block.type === "tool_result");
}

function partitionHistoricalMessages(historicalMessages = [], indexedTurns = []) {
  if (!historicalMessages.length) return [];
  const total = historicalMessages.length;

  // Compute atomic tool-call/result boundaries once so no turn slice can ever
  // separate an assistant tool_call from its tool response(s).
  const atomicUnits = historyUnits(historicalMessages);
  const validBoundaries = new Set([0]);
  for (const unit of atomicUnits) validBoundaries.add(unit.end);

  // Prefer turn-aligned slices from turnIndexStore when offsets fit cleanly within history.
  const alignedUnits = [];
  let cursor = 0;
  let misaligned = false;
  const byOffset = new Map();
  for (const t of indexedTurns) {
    if (!t || !Number.isInteger(t.historyOffset) || !Number.isInteger(t.historyEnd)) continue;
    if (t.historyEnd <= t.historyOffset || t.historyOffset >= total) continue;
    byOffset.set(t.historyOffset, t);
  }
  const sortedTurns = [...byOffset.values()].sort((a, b) => a.historyOffset - b.historyOffset);

  for (let i = 0; i < sortedTurns.length; i += 1) {
    const turn = sortedTurns[i];
    const nextStart = i + 1 < sortedTurns.length ? sortedTurns[i + 1].historyOffset : total;
    if (turn.historyOffset > cursor) {
      const gapEnd = Math.min(turn.historyOffset, total);
      if (!validBoundaries.has(cursor) || !validBoundaries.has(gapEnd)) {
        misaligned = true;
        break;
      }
      alignedUnits.push(...groupMessagesIntoTurnUnits(historicalMessages.slice(cursor, gapEnd), cursor, "gap"));
      cursor = gapEnd;
    }
    const effectiveStart = Math.max(cursor, turn.historyOffset);
    const effectiveEnd = Math.min(turn.historyEnd, nextStart, total);
    if (effectiveEnd > effectiveStart) {
      if (
        !validBoundaries.has(effectiveStart)
        || !validBoundaries.has(effectiveEnd)
        || isToolResultMessage(historicalMessages[effectiveStart])
      ) {
        misaligned = true;
        break;
      }
      alignedUnits.push({
        turnId: turn.turnId,
        turnKind: turn.turnKind || "user",
        topic: normalizeTopic(turn.topic),
        start: effectiveStart,
        end: effectiveEnd,
        messages: historicalMessages.slice(effectiveStart, effectiveEnd).map(cloneMessageClean),
      });
      cursor = effectiveEnd;
    }
  }

  if (misaligned) {
    return groupMessagesIntoTurnUnits(historicalMessages, 0, "repaired");
  }

  if (cursor < total) {
    if (!validBoundaries.has(cursor)) {
      return groupMessagesIntoTurnUnits(historicalMessages, 0, "repaired");
    }
    alignedUnits.push(...groupMessagesIntoTurnUnits(historicalMessages.slice(cursor), cursor, "tail"));
  }

  return alignedUnits;
}

function selectWindowUnits({
  units = [],
  policy = DEFAULT_V2_POLICY,
  windowState = null,
  availableHistoryBudget = 32000,
  targetKeepOverride = null,
} = {}) {
  if (!units.length) {
    return { keptUnits: [], keptUserTurnCount: 0, targetKeep: policy.rawTurnCount, anchorTurnId: "" };
  }

  // Hot-topic expansion: >= hotTopicThreshold of recent user turns share same non-general topic.
  const userUnits = units.filter((u) => u.turnKind !== "system_wake");
  const recentForHot = userUnits.slice(-policy.hotWindowLookback);
  const topicCounts = new Map();
  for (const unit of recentForHot) {
    if (!unit.topic || unit.topic === "general") continue;
    topicCounts.set(unit.topic, (topicCounts.get(unit.topic) || 0) + 1);
  }
  let hasHotTopic = false;
  for (const count of topicCounts.values()) {
    if (count >= policy.hotTopicThreshold) {
      hasHotTopic = true;
      break;
    }
  }

  let targetUserTurns = targetKeepOverride !== null ? targetKeepOverride : policy.rawTurnCount;
  if (targetKeepOverride === null && hasHotTopic) {
    // Expand up to hardMaxTurns while respecting 45% hard hot budget cap.
    const hotBudget = Math.floor(availableHistoryBudget * policy.hardHotBudgetRatio);
    let cumulative = 0;
    let expanded = 0;
    for (let i = userUnits.length - 1; i >= 0 && expanded < policy.hardMaxTurns; i -= 1) {
      const unitTokens = estimateMessagesTokens(userUnits[i].messages);
      if (expanded >= policy.rawTurnCount && cumulative + unitTokens > hotBudget) break;
      cumulative += unitTokens;
      expanded += 1;
    }
    targetUserTurns = Math.max(policy.rawTurnCount, Math.min(policy.hardMaxTurns, expanded));
  }

  // Step-aligned anchor calculation over user units.
  const stepSize = targetKeepOverride !== null ? 1 : Math.max(1, policy.stepSize || 2);
  let anchorUserIdx = Math.max(0, userUnits.length - targetUserTurns);
  if (targetKeepOverride === null && windowState && windowState.anchorTurnId) {
    const prevIdx = userUnits.findIndex((u) => u.turnId === windowState.anchorTurnId);
    if (prevIdx >= 0) {
      const keptWithPrevAnchor = userUnits.length - prevIdx;
      if (keptWithPrevAnchor >= targetUserTurns && keptWithPrevAnchor < targetUserTurns + stepSize) {
        anchorUserIdx = prevIdx;
      } else if (keptWithPrevAnchor >= targetUserTurns + stepSize) {
        // Slide forward by stepSize cleanly while keeping >= targetUserTurns.
        anchorUserIdx = Math.min(userUnits.length - targetUserTurns, prevIdx + stepSize);
      }
    }
  }

  const anchorUnit = userUnits[anchorUserIdx] || units[0];
  const anchorStartIndex = units.indexOf(anchorUnit);
  const candidateUnits = anchorStartIndex >= 0 ? units.slice(anchorStartIndex) : units.slice();

  // Enforce maxSystemWakeTurns cap in the kept tail while preserving user turns.
  const keptSystemIndices = [];
  for (let i = 0; i < candidateUnits.length; i += 1) {
    if (candidateUnits[i].turnKind === "system_wake") keptSystemIndices.push(i);
  }
  const dropSystemSet = new Set();
  if (keptSystemIndices.length > policy.maxSystemWakeTurns) {
    const excess = keptSystemIndices.length - policy.maxSystemWakeTurns;
    for (let i = 0; i < excess; i += 1) {
      dropSystemSet.add(keptSystemIndices[i]);
    }
  }

  const keptUnits = candidateUnits.filter((_, idx) => !dropSystemSet.has(idx));
  return {
    keptUnits,
    keptUserTurnCount: Math.max(0, userUnits.length - anchorUserIdx),
    targetKeep: targetUserTurns,
    anchorTurnId: anchorUnit ? anchorUnit.turnId : "",
  };
}

function splitHistoryAndCurrentTurn(messages = [], explicitOffset) {
  if (Number.isInteger(explicitOffset) && explicitOffset >= 0 && explicitOffset <= messages.length) {
    return {
      historyOffset: explicitOffset,
      historicalMessages: messages.slice(0, explicitOffset),
      currentTurnMessages: messages.slice(explicitOffset),
    };
  }
  const markedIndex = messages.findLastIndex(msg => msg?.[TURN_CONTEXT_SOURCE]);
  if (markedIndex >= 0) {
    return {
      historyOffset: markedIndex,
      historicalMessages: messages.slice(0, markedIndex),
      currentTurnMessages: messages.slice(markedIndex),
    };
  }
  const units = historyUnits(messages);
  if (units.length <= 1) {
    return {
      historyOffset: 0,
      historicalMessages: [],
      currentTurnMessages: messages.slice(),
    };
  }
  const lastUnit = units[units.length - 1];
  return {
    historyOffset: lastUnit.start,
    historicalMessages: messages.slice(0, lastUnit.start),
    currentTurnMessages: messages.slice(lastUnit.start),
  };
}

function createSlidingWindowManager({
  policy = {},
  turnIndexStore = null,
  topicSelector = null,
  isNewSession = null,
} = {}) {
  const cfg = { ...DEFAULT_V2_POLICY, ...policy };
  const readWindowInspection = () => safeInspectWindowState(turnIndexStore);
  // Window files from before strategy pinning, malformed/unreadable window files, or
  // existing transcripts with missing window files stay conservatively on v1.
  const strategy = (inspected) => {
    const state = inspected && Object.prototype.hasOwnProperty.call(inspected, "state") ? inspected.state : inspected;
    if (inspected && inspected.exists && !inspected.valid) return 1;
    if (inspected && inspected.unavailable && turnIndexStore) return 1;
    if (state) return state.strategyVersion === 2 ? 2 : 1;
    const explicit = String(cfg.cacheStrategy || "").trim().toLowerCase();
    if (explicit === "legacy" || explicit === "sliding" || explicit === "sliding-window") return 1;
    if (explicit === "stable-prefix") {
      if (isNewSession === false && cfg.forceStrategy !== true) return 1;
      return 2;
    }
    return (isNewSession === true && Boolean(turnIndexStore) && !inspected?.unavailable) ? 2 : 1;
  };

  async function prepare({
    messages = [],
    model = "",
    systemPrompt = "",
    systemBlocks = null,
    tools = [],
    turnSupplement = "",
    transport,
    request,
    historyOffset: explicitHistoryOffset,
    requestKind = "user",
    turnId = "",
    resume = false,
    isolated = false,
    projectRecovery = null,
    hasTaskNote = false,
    requestWindow = false,
    activeWindow = false,
    restore = "", catalog,
    suggestNote = false,
    consecutiveErrors = 0,
    isolatedLimits = null,
    windowHints = false,
    hardDeadlineMs = null,
    wakeTurnId = "",
    lastUsage = 0,
    lastEstimate = 0,
    lastRawEstimate = 0,
    lastAttemptTokens = 0,
    calibration = null,
    strategyVersion: pinnedStrategyVersion = null,
    indexUnavailable = false,
    force = false,
    signal = null,
    onEvent = null,
  } = {}) {
    const {
      historyOffset,
      historicalMessages: rawHistoricalMessages,
      currentTurnMessages,
    } = splitHistoryAndCurrentTurn(messages, explicitHistoryOffset);

    let leadingSystemCount = 0;
    while (leadingSystemCount < rawHistoricalMessages.length && rawHistoricalMessages[leadingSystemCount]?.role === "system") {
      leadingSystemCount += 1;
    }
    const pinnedSystemMessages = rawHistoricalMessages.slice(0, leadingSystemCount);
    const historicalMessages = rawHistoricalMessages.slice(leadingSystemCount);
    const adjustedHistoryOffset = Math.max(0, historyOffset - leadingSystemCount);

    let indexedTurns = [];
    let windowInspection = { exists: false, valid: false, state: null };
    let windowState = null;
    let indexAvailable = false;
    if (turnIndexStore && !indexUnavailable) {
      if (!isolated) {
        try {
          indexedTurns = turnIndexStore.snapshotTurns?.() ?? turnIndexStore.listTurns();
          indexAvailable = true;
        } catch { indexedTurns = []; }
      }
      windowInspection = readWindowInspection();
      windowState = windowInspection.state;
    }

    let strategyVersion = (pinnedStrategyVersion === 1 || pinnedStrategyVersion === 2)
      ? pinnedStrategyVersion
      : strategy(windowInspection);
    if ((indexUnavailable || (turnIndexStore && !isolated && !indexAvailable))) {
      // Turn index failed mid-session (e.g. backfill or throwing listTurns / lock error):
      // conservatively drop to v1 and avoid persisting window state until healthy.
      windowState = null;
      if (cfg.forceStrategy !== true) strategyVersion = 1;
    }
    if (isolated) windowState = null;
    const stablePrefix = strategyVersion === 2;
    const projectionScope = createHash("sha256").update(JSON.stringify([model, request?.url, request?.requestProfile, transport?.name])).digest("hex");
    if (windowState?.scope && windowState.scope !== projectionScope) windowState = null;
    const supplements = new Map((stablePrefix && Array.isArray(windowState?.supplements) ? windowState.supplements : []).map(entry => [entry.offset, entry]));
    const sourceDigest = message => createHash("sha256").update(JSON.stringify(message?.content ?? null)).digest("hex");
    const toolSourceDigest = message => createHash("sha256")
      .update(JSON.stringify([message?.role ?? "", message?.tool_call_id ?? "", message?.content ?? null]))
      .digest("hex");

    const historicToolLimits = new Map((stablePrefix && Array.isArray(windowState?.toolLimits) ? windowState.toolLimits : []).map(entry => [entry.offset, entry]));
    const units = partitionHistoricalMessages(historicalMessages, indexedTurns).map(unit => {
      const entry = historicToolLimits.get(unit.start);
      if (!entry || !entry.limits) return unit;
      const limits = entry.limits;
      const digests = entry.sourceDigests && typeof entry.sourceDigests === "object" ? entry.sourceDigests : null;
      return {
        ...unit,
        messages: unit.messages.map((message, index) => {
          const limit = limits[index];
          if (!limit) return message;
          const expectedDigest = digests && typeof digests[index] === "string" ? digests[index] : "";
          if (!expectedDigest || expectedDigest !== toolSourceDigest(message)) return message;
          return truncateToolResultsInMessage(message, limit, { fold: true, stable: true });
        }),
      };
    });
    const limitOption = cfg.contextWindowTokens || cfg.limitTokens || Number(process.env.UFOO_CONTEXT_LIMIT_TOKENS) || 0;
    const constraints = {
      url: request?.url,
      transport: transport?.name || transport?.id,
      requestProfile: request?.requestProfile || "",
      modelLimits: request?.modelLimits || null,
    };
    const modelLimits = resolveModelInputLimitsWithSource(model, constraints);
    const modelLimit = Math.min(modelLimits?.contextWindow || Infinity, resolveModelContextLimit(model, { ...constraints, limit: limitOption }));
    const contextWindowSource = limitOption > 0 && limitOption <= (modelLimits?.contextWindow || Infinity)
      ? "configured"
      : (modelLimits?.source || "heuristic");
    const outputOverride = Number(process.env.UFOO_UCODE_MAX_TOKENS);
    const configuredOutput = Number.isFinite(outputOverride) && outputOverride > 0
      ? Math.floor(outputOverride)
      : (cfg.maxOutputTokens || 32768);
    const reserveOutput = Math.max(
      1,
      Math.min(modelLimit - 1, cfg.outputReserveTokens ?? Math.min(configuredOutput, Math.floor(modelLimit * 0.2))),
    );
    const explicitInputLimit = Number(cfg.maxInputTokens);
    const hardInputLimit = Math.min(modelLimit - reserveOutput, modelLimits?.maxInputTokens || Infinity,
      explicitInputLimit > 0 ? Math.floor(explicitInputLimit) : Infinity);
    const rawMaxInputTokens = Math.min(hardInputLimit, Math.max(1, Math.floor(hardInputLimit * cfg.triggerRatio)));

    const chatHasPinnedSystem = constraints.transport === "openai-chat" && pinnedSystemMessages.length > 0;
    const sysTokens = chatHasPinnedSystem ? 0 : systemBlocks?.length
      ? estimateTextTokens(JSON.stringify(systemBlocks))
      : estimateTextTokens(systemPrompt);
    const inlineSysTokens = pinnedSystemMessages.length ? estimateMessagesTokens(pinnedSystemMessages) : 0;
    const toolTokens = Array.isArray(tools) && tools.length
      ? estimateTextTokens(JSON.stringify(tools))
      : 0;

    const systemDigest = createHash("sha256")
      .update(JSON.stringify(systemBlocks?.length ? systemBlocks : String(systemPrompt || "")))
      .digest("hex")
      .slice(0, 16);
    const toolsDigest = createHash("sha256")
      .update(JSON.stringify(Array.isArray(tools) ? tools : []))
      .digest("hex")
      .slice(0, 16);
    const calibrationScope = createHash("sha256")
      .update(JSON.stringify([projectionScope, systemDigest, toolsDigest]))
      .digest("hex")
      .slice(0, 24);
    const messageDigest = (msg) => createHash("sha256")
      .update(JSON.stringify({
        role: msg?.role || "",
        content: msg?.content ?? null,
        tool_calls: msg?.tool_calls ?? null,
        tool_call_id: msg?.tool_call_id ?? null,
        responsesContinuation: msg?.responsesContinuation ?? null,
      }))
      .digest("hex")
      .slice(0, 16);

    // Calibrate against unscaled raw estimates only (never against an already-scaled
    // estimate, which causes feedback oscillation). Upward calibration protects
    // against underestimation globally; downward calibration applies conservatively
    // ONLY to a verified unchanged prefix with no unverified ephemeral/provider extras.
    const calUsage = Number(calibration?.actualInputTokens ?? lastUsage) || 0;
    const calRaw = Number(calibration?.rawEstimate ?? (lastRawEstimate || lastEstimate)) || 0;
    const calScopeMatches = !calibration || !calibration.scope || calibration.scope === calibrationScope;
    const upwardScale = (!force && calScopeMatches && calUsage > 0 && calRaw > 0 && calUsage > calRaw)
      ? Math.min(2.5, Math.max(1, calUsage / calRaw))
      : 1;
    const canDiscountMatchedPrefix = Boolean(
      !force
      && calibration
      && !calibration.overflowed
      && !calibration.hasEphemeralTail
      && !calibration.hasProviderExtras
      && calibration.scope === calibrationScope
      && calUsage > 0
      && calRaw > 0
      && calUsage < calRaw
      && Array.isArray(calibration.messageDigests)
      && calibration.messageDigests.length > 0
      && Number.isFinite(calibration.prefixRawTokens)
      && calibration.prefixRawTokens > 0
    );
    const matchedPrefixScale = canDiscountMatchedPrefix
      ? Math.min(1, Math.max(0.8, (1.08 * calUsage) / calRaw))
      : 1;
    const scaleFactor = upwardScale;
    const estTokens = (msgs) => Math.ceil(estimateMessagesTokens(msgs) * scaleFactor);
    const estText = (text) => Math.ceil(estimateTextTokens(text) * scaleFactor);
    const calibrateAssembled = (allMessages, rawTotal) => {
      if (upwardScale > 1) {
        return {
          estimatedTokens: Math.ceil(rawTotal * upwardScale),
          calibrationFactor: upwardScale,
          prefixMatched: false,
        };
      }
      if (canDiscountMatchedPrefix && allMessages.length >= calibration.messageDigests.length) {
        let matched = true;
        for (let i = 0; i < calibration.messageDigests.length; i += 1) {
          if (messageDigest(allMessages[i]) !== calibration.messageDigests[i]) {
            matched = false;
            break;
          }
        }
        if (matched) {
          const verifiedRaw = Math.min(rawTotal, calibration.prefixRawTokens);
          const freshRaw = Math.max(0, rawTotal - verifiedRaw);
          return {
            estimatedTokens: Math.ceil(verifiedRaw * matchedPrefixScale) + freshRaw,
            calibrationFactor: matchedPrefixScale,
            prefixMatched: true,
          };
        }
      }
      return {
        estimatedTokens: rawTotal,
        calibrationFactor: 1,
        prefixMatched: false,
      };
    };

    const cleanedCurrent = currentTurnMessages.map(cloneMessageClean);
    const currentFirstMsg = cleanedCurrent[0] || null;
    const currentQueryText = currentFirstMsg ? (userInstruction(currentFirstMsg) || extractTextFromMessage(currentFirstMsg)) : "";
    const effectiveTurnId = String(turnId || (currentQueryText ? `turn_${adjustedHistoryOffset}` : "")).trim();

    const maxInputTokens = force
      ? Math.max(400, Math.floor(rawMaxInputTokens * 0.8))
      : rawMaxInputTokens;
    const fixedOverhead = Math.ceil((sysTokens + toolTokens) * scaleFactor);
    const currentTurnTokens = estTokens(cleanedCurrent);
    const initialHistoryBudget = Math.max(0, maxInputTokens - fixedOverhead - Math.ceil(inlineSysTokens * scaleFactor) - currentTurnTokens);

    // Level 0 initial window selection.
    const windowSelection = selectWindowUnits({
      units,
      policy: cfg,
      windowState,
      availableHistoryBudget: initialHistoryBudget,
    });
    const sameTurnState = windowState?.cachedTurnContext?.turnId === effectiveTurnId ? windowState : null;
    let keptUnits = stablePrefix ? units.filter(unit => unit.start >= (windowState?.firstRetainedOffset || 0)) : windowSelection.keptUnits;
    // Once evicted in this logical turn, never restore a prefix on a later tool round.
    if (!stablePrefix && sameTurnState?.evictionLevel > 0 && Array.isArray(sameTurnState.keptTurnIds)) {
      const retained = new Set(sameTurnState.keptTurnIds);
      keptUnits = units.filter((unit) => retained.has(unit.turnId)).map((unit) => ({
        ...unit,
        messages: unit.messages.map((m) => truncateToolResultsInMessage(m, cfg.maxToolResultCharsLevel1)),
      }));
    }
    let windowTurnIds = new Set(keptUnits.map((u) => u.turnId));
    let offWindowTurns = indexedTurns.filter((t) => !windowTurnIds.has(t.turnId) && (t.historyOffset || 0) < adjustedHistoryOffset);

    // Use cached <turn_context> within the same turn (multi-round tool loops) to keep prefix cache stable.
    let selectionResult = null;
    let turnContextXml = "";
    // The selector can return more candidates than fit. Keep provenance at
    // render time rather than parsing user-authored XML from the final input.
    let includedTurnIds = [];
    const renderContext = (options) => {
      const limit = options.maxSelected ?? 5;
      const turns = options.selectedTurns;
      const priority = selectionResult.priorityTurnIds || [];
      const ids = new Set([...priority, ...turns.map(t => t.turnId)].filter(id => turns.some(t => t.turnId === id)));
      const retained = new Set([...ids].slice(0, limit));
      const selectedTurns = turns.filter(t => retained.has(t.turnId));
      includedTurnIds = selectedTurns.map(t => t.turnId);
      const focusTerms = resume || requestKind !== "user" ? [] : queryFocusTerms(currentQueryText);
      return buildTurnContextXml({ ...options, selectedTurns, focusTerms, catalog });
    };
    const turnContextCatalogFingerprint = JSON.stringify({
      version: 1,
      catalogEnabled: Boolean(catalog),
      historyRead: Boolean(catalog?.has("history__read_turn")),
      historySearch: Boolean(catalog?.has("history__search_contents")),
    });
    const canReuseCachedContext = Boolean(
      !force
      && windowState
      && windowState.cachedTurnContext
      && effectiveTurnId
      && (windowState.cachedTurnContext.contextCatalogFingerprint
        ? windowState.cachedTurnContext.contextCatalogFingerprint === turnContextCatalogFingerprint
        : windowState.cachedTurnContext.catalogDigest === catalog?.metrics.digest)
      && windowState.cachedTurnContext.turnId === effectiveTurnId
      && JSON.stringify(windowState.keptTurnIds) === JSON.stringify(keptUnits.map((u) => u.turnId))
    );

    if (canReuseCachedContext) {
      turnContextXml = windowState.cachedTurnContext.xml || "";
      includedTurnIds = windowState.cachedTurnContext.includedTurnIds ?? null;
      selectionResult = {
        mode: windowState.cachedTurnContext.mode || "cached",
        activeTopics: windowState.cachedTurnContext.activeTopics || [],
        priorityTurnIds: windowState.cachedTurnContext.priorityTurnIds || [],
        selectedTurns: indexedTurns.filter((t) => (windowState.cachedTurnContext.selectedTurnIds || []).includes(t.turnId)),
        latencyMs: 0,
        cached: true,
      };
    } else if (offWindowTurns.length > 0) {
      if (topicSelector && typeof topicSelector.select === "function") {
        selectionResult = await topicSelector.select({
          currentQuery: currentQueryText,
          turnId,
          requestKind,
          resume,
          allTurns: indexedTurns.filter((t) => (t.historyOffset || 0) < adjustedHistoryOffset),
          windowTurnIds: [...windowTurnIds],
          store: turnIndexStore,
          signal,
        });
      } else {
        selectionResult = {
          mode: "tier1_local",
          activeTopics: [],
          selectedTurns: offWindowTurns.slice(-3),
          latencyMs: 0,
        };
      }
      turnContextXml = renderContext({
        offWindowTurns,
        selectedTurns: selectionResult.selectedTurns || [],
      });
    } else {
      selectionResult = { mode: "bypass", activeTopics: [], selectedTurns: [], latencyMs: 0 };
    }

    // Clamp <turn_context> size proportionally on tight windows.
    const maxTurnContextTokens = Math.max(200, Math.floor(maxInputTokens * cfg.maxTurnContextRatio));
    if (!canReuseCachedContext && turnContextXml && estText(turnContextXml) > maxTurnContextTokens) {
      turnContextXml = renderContext({
        offWindowTurns,
        selectedTurns: selectionResult.selectedTurns || [],
        maxTopics: 8,
        maxSelected: 2,
        maxCharsPerTurn: 280,
      });
    }

    let evictionLevel = Math.max(sameTurnState?.evictionLevel || 0, force ? 1 : 0);
    const currentToolLimits = {};
    if (sameTurnState?.currentToolLimits && typeof sameTurnState.currentToolLimits === "object") {
      const savedDigests = sameTurnState.currentToolLimitDigests && typeof sameTurnState.currentToolLimitDigests === "object"
        ? sameTurnState.currentToolLimitDigests
        : null;
      for (const [key, limitVal] of Object.entries(sameTurnState.currentToolLimits)) {
        const idx = Number(key);
        if (!Number.isInteger(idx) || idx < 0 || idx >= cleanedCurrent.length) continue;
        if (typeof limitVal !== "number" || !Number.isFinite(limitVal) || limitVal <= 0) continue;
        const expected = savedDigests && typeof savedDigests[key] === "string" ? savedDigests[key] : "";
        if (!expected || expected !== toolSourceDigest(cleanedCurrent[idx])) continue;
        currentToolLimits[idx] = limitVal;
      }
    }
    if (isolatedLimits) cleanedCurrent.forEach((msg, idx) => {
      if (isolatedLimits.has(msg)) currentToolLimits[idx] = isolatedLimits.get(msg);
    });
    // References resolve only against the current, already scoped projection.
    // No global lookup or secondary copy of the original result is needed.
    const refs = new Map();
    function resultRef(idx) {
      if (!activeWindow) return undefined;
      if (!refs.has(idx)) {
        const msg = cleanedCurrent[idx];
        refs.set(idx, createHash("sha256").update(JSON.stringify([effectiveTurnId, idx, msg.tool_call_id, sourceDigest(msg)]))
          .digest("hex").slice(0, 12));
      }
      return refs.get(idx);
    }
    const markerRef = idx => {
      if (stablePrefix) return { fold: true, stable: true };
      if (!catalog) return resultRef(idx);
      return activeWindow && catalog.has("history__restore_tool_output") ? { restore_id: resultRef(idx) } : undefined;
    };
    let workingCurrent = cleanedCurrent.map((msg, idx) => currentToolLimits[idx]
      ? truncateToolResultsInMessage(msg, currentToolLimits[idx], markerRef(idx)) : msg);
    // Always derive clipped output directly from cleanedCurrent[idx] using the
    // final effective minimum cap so sequential 480->240 clips stay byte-identical
    // to direct 240 historical replay.
    const truncateCurrent = (idx, maxChars) => {
      const effectiveCap = currentToolLimits[idx] ? Math.min(currentToolLimits[idx], maxChars) : maxChars;
      const nextMsg = truncateToolResultsInMessage(cleanedCurrent[idx], effectiveCap, markerRef(idx));
      if (nextMsg !== cleanedCurrent[idx]) {
        workingCurrent[idx] = nextMsg;
        currentToolLimits[idx] = effectiveCap;
      }
    };
    const refreshTurnContext = async (compact = false) => {
      windowTurnIds = new Set(keptUnits.map((u) => u.turnId));
      offWindowTurns = indexedTurns.filter((t) => !windowTurnIds.has(t.turnId) && (t.historyOffset || 0) < adjustedHistoryOffset);
      // Eviction must not introduce extra model calls on the foreground path.
      selectionResult = await createTopicSelector().select({
        currentQuery: currentQueryText, requestKind, resume,
        allTurns: indexedTurns.filter((t) => (t.historyOffset || 0) < adjustedHistoryOffset),
        windowTurnIds: [...windowTurnIds], store: turnIndexStore,
      });
      turnContextXml = renderContext({
        offWindowTurns, selectedTurns: selectionResult.selectedTurns || [],
        ...(compact ? { maxTopics: 6, maxSelected: 1, maxCharsPerTurn: 220 } : {}),
      });
      if (estText(turnContextXml) > maxTurnContextTokens) {
        turnContextXml = renderContext({ offWindowTurns, selectedTurns: selectionResult.selectedTurns || [],
          maxTopics: 6, maxSelected: 1, maxCharsPerTurn: 220 });
      }
    };

    const pinnedSupplement = canReuseCachedContext ? (sameTurnState.cachedTurnContext.supplement || "") : "";
    // A v2 host has already removed this evidence from its system prompt.
    // A late index failure changes window selection, not the host's input.
    const hostSupplement = stablePrefix || pinnedStrategyVersion === 2 ? turnSupplement : "";
    let supplementalData = stablePrefix && canReuseCachedContext ? pinnedSupplement : hostSupplement;
    const combineSupplement = (xml, data = supplementalData) => [xml, data].filter(Boolean).join("\n\n");
    const assembleCandidate = (candidateUnits, candidateCurrent, xml, data = supplementalData) => {
      const histMsgs = [...pinnedSystemMessages];
      for (const unit of candidateUnits) {
        const [first, ...rest] = unit.messages;
        const prior = supplements.get(unit.start);
        histMsgs.push(prior && sourceDigest(first) === prior.sourceDigest ? attachTurnContextToMessage(first, prior.content) : first);
        for (const message of rest) histMsgs.push(message);
      }
      if (histMsgs.length > pinnedSystemMessages.length && candidateCurrent.length > 0 && (xml || candidateCurrent.length > 1)) {
        const boundaryIdx = histMsgs.length - 1;
        const boundaryMsg = copyOwnSymbols(histMsgs[boundaryIdx], { ...histMsgs[boundaryIdx] });
        Object.defineProperty(boundaryMsg, STABLE_HISTORY_BOUNDARY_SYMBOL, {
          value: true,
          enumerable: false,
          configurable: true,
        });
        histMsgs[boundaryIdx] = boundaryMsg;
      }
      const curMsgs = candidateCurrent.slice();
      const combined = combineSupplement(xml, data);
      if (combined && curMsgs[0]?.role === "user") {
        curMsgs[0] = attachTurnContextToMessage(curMsgs[0], combined);
      }
      const all = [...histMsgs, ...curMsgs];
      const rawTotal = sysTokens + toolTokens + estimateMessagesTokens(all);
      const calibrated = calibrateAssembled(all, rawTotal);
      return {
        messages: all,
        histCount: histMsgs.length,
        rawEstimatedTokens: rawTotal,
        estimatedTokens: calibrated.estimatedTokens,
        calibrationFactor: calibrated.calibrationFactor,
        prefixMatched: calibrated.prefixMatched,
      };
    };

    let assembled = assembleCandidate(keptUnits, workingCurrent, turnContextXml);
    const initialTokens = assembled.estimatedTokens;
    const initialKeptCount = keptUnits.length;
    const prevForcedLevel = force && windowState ? Number(windowState.evictionLevel || 0) : 0;

    // Deterministic Eviction Ladder when overflow detected or forced retry.
    if (stablePrefix && (force || initialTokens >= maxInputTokens)) {
      const target = Math.max(1, Math.floor(hardInputLimit * cfg.compactRatio));
      let remaining = initialTokens;
      let trimmed = 0;
      while (trimmed < keptUnits.length && remaining > target) {
        const unit = keptUnits[trimmed];
        const prior = supplements.get(unit.start);
        remaining -= estTokens(unit.messages) + (prior ? estText(prior.content) : 0);
        trimmed += 1;
      }
      if (trimmed) {
        keptUnits = keptUnits.slice(trimmed);
        evictionLevel = Math.max(evictionLevel, 1);
        await refreshTurnContext(true);
        assembled = assembleCandidate(keptUnits, workingCurrent, turnContextXml);
      }
    } else if (force || assembled.estimatedTokens > maxInputTokens) {
      // Level 1: Drop to minKeepTurns (2) user turns, drop system wakes in L1, truncate large older tool outputs in L1.
      evictionLevel = Math.max(evictionLevel, 1);
      const shrunkSelection = selectWindowUnits({
        units: keptUnits,
        policy: { ...cfg, maxSystemWakeTurns: 0 },
        windowState: null,
        availableHistoryBudget: initialHistoryBudget,
        targetKeepOverride: cfg.minKeepTurns,
      });
      keptUnits = shrunkSelection.keptUnits.map((unit) => ({
        ...unit,
        messages: unit.messages.map((m) => truncateToolResultsInMessage(m, cfg.maxToolResultCharsLevel1)),
      }));
      await refreshTurnContext();
      assembled = assembleCandidate(keptUnits, workingCurrent, turnContextXml);
    }

    const level1DidNotShrink = force && assembled.estimatedTokens >= Math.floor(initialTokens * 0.9);
    const needsLevel2 = (!stablePrefix && assembled.estimatedTokens > maxInputTokens)
      || (stablePrefix && assembled.estimatedTokens > maxInputTokens && (keptUnits.length > 0 || Boolean(turnContextXml)))
      || (force && (prevForcedLevel >= 1 || level1DidNotShrink));
    if (needsLevel2) {
      // Level 2: Trim <turn_context> and peel off oldest L1 units cleanly.
      evictionLevel = Math.max(evictionLevel, 2);
      if (force) keptUnits = keptUnits.slice(-1);
      if (keptUnits.length > 0 || turnContextXml) {
        await refreshTurnContext(true);
        assembled = assembleCandidate(keptUnits, workingCurrent, turnContextXml);
      }
      while (keptUnits.length > 0 && assembled.estimatedTokens > maxInputTokens) {
        keptUnits = keptUnits.slice(1);
        await refreshTurnContext(true);
        assembled = assembleCandidate(keptUnits, workingCurrent, turnContextXml);
      }
      if (assembled.estimatedTokens > maxInputTokens && turnContextXml) {
        turnContextXml = "";
        assembled = assembleCandidate(keptUnits, workingCurrent, turnContextXml);
      }
    }

    const level2DidNotShrink = force && assembled.estimatedTokens >= Math.floor(initialTokens * 0.9);
    const currentTurnLimit = (stablePrefix && !force) ? hardInputLimit : maxInputTokens;
    if (assembled.estimatedTokens > currentTurnLimit || (force && (prevForcedLevel >= 2 || level2DidNotShrink))) {
      // Level 3: Emergency compression of intermediate tool outputs inside currentTurnMessages (preserve round 0 user + latest round + thinking signatures).
      evictionLevel = 3;
      const hadKeptUnits = keptUnits.length > 0;
      keptUnits = [];
      if (hadKeptUnits) await refreshTurnContext(true);
      const currentSubUnits = historyUnits(workingCurrent);
      const preserveStart = currentSubUnits.length > 1
        ? currentSubUnits[currentSubUnits.length - 1].start
        : Math.max(1, workingCurrent.length - 2);
      for (let idx = 1; idx < preserveStart; idx += 1) {
        truncateCurrent(idx, cfg.maxToolResultCharsLevel3);
      }
      assembled = assembleCandidate(keptUnits, workingCurrent, turnContextXml);
      // Latest results are preferred intact on ordinary prepares, but forced
      // provider-overflow recovery and hard-ceiling breaches must still shrink.
      const needsForceShrink = force && assembled.estimatedTokens >= Math.floor(initialTokens * 0.9);
      if (assembled.estimatedTokens > currentTurnLimit || needsForceShrink) {
        for (const cap of [cfg.maxToolResultCharsLevel3, 240]) {
          for (let idx = 1; idx < workingCurrent.length; idx += 1) truncateCurrent(idx, cap);
          assembled = assembleCandidate(keptUnits, workingCurrent, turnContextXml);
          if (assembled.estimatedTokens <= currentTurnLimit && (!force || assembled.estimatedTokens < initialTokens)) break;
        }
      }
      if (assembled.estimatedTokens > currentTurnLimit && turnContextXml) {
        turnContextXml = "";
        assembled = assembleCandidate(keptUnits, workingCurrent, turnContextXml);
      }
    }

    if (supplementalData && assembled.estimatedTokens > hardInputLimit) {
      supplementalData = "";
      assembled = assembleCandidate(keptUnits, workingCurrent, turnContextXml);
    }
    // A voluntary window change is evaluated against the ordinary projection.
    // Keep the latest history unit and every current call/result, including
    // provider continuation items. Never force a provider-overflow retry here.
    let windowSavedTokens = 0;
    if (requestWindow && !force && assembled.estimatedTokens <= hardInputLimit) {
      const previous = { keptUnits, windowTurnIds, offWindowTurns, selectionResult, turnContextXml, includedTurnIds };
      const trimmed = workingCurrent.map((msg, index) => index > 0 && index < workingCurrent.length - 1
        ? truncateToolResultsInMessage(msg, cfg.maxToolResultCharsLevel3, markerRef(index)) : msg);
      if (keptUnits.length > 1) {
        keptUnits = keptUnits.slice(-1);
        await refreshTurnContext(true);
      }
      const candidate = assembleCandidate(keptUnits, trimmed, turnContextXml);
      // Leave room for the recovery digest and avoid churning small windows.
      if (assembled.estimatedTokens - candidate.estimatedTokens > MAX_WORKING_CONTEXT_TOKENS) {
        windowSavedTokens = assembled.estimatedTokens - candidate.estimatedTokens;
        evictionLevel = Math.max(1, evictionLevel);
        trimmed.forEach((msg, index) => {
          if (msg !== workingCurrent[index]) {
            currentToolLimits[index] = cfg.maxToolResultCharsLevel3;
            isolatedLimits?.set(cleanedCurrent[index], cfg.maxToolResultCharsLevel3);
          }
        });
        workingCurrent = trimmed;
        assembled = candidate;
      } else {
        ({ keptUnits, windowTurnIds, offWindowTurns, selectionResult, turnContextXml, includedTurnIds } = previous);
      }
    }
    let restored = false;
    if (activeWindow && restore && !force) {
      const idx = cleanedCurrent.findIndex((_, i) => currentToolLimits[i] && resultRef(i) === restore);
      if (idx >= 0) {
        const expanded = workingCurrent.slice();
        expanded[idx] = cleanedCurrent[idx];
        const candidate = assembleCandidate(keptUnits, expanded, turnContextXml);
        if (candidate.estimatedTokens <= hardInputLimit) {
          assembled = candidate;
          workingCurrent = expanded;
          delete currentToolLimits[idx];
          isolatedLimits?.delete(cleanedCurrent[idx]);
          restored = true;
        }
      }
    }
    const parent = wakeTurnId && !isolated ? indexedTurns.find(turn => turn.turnId === wakeTurnId) : null;
    const tailEnvelopeTokens = Math.ceil(6 * scaleFactor);
    const attemptedRawTokens = Number(lastAttemptTokens) || 0;
    let didShrink = assembled.estimatedTokens < initialTokens
      || keptUnits.length < initialKeptCount;
    let suppressOptionalTail = false;
    if (force && !didShrink && assembled.estimatedTokens <= hardInputLimit) {
      let removableTailTokens = Math.max(0, attemptedRawTokens - assembled.rawEstimatedTokens);
      // Only probe hypothetical recovery when the caller did not supply the
      // failed attempt's actual total estimate AND recovery would be active on
      // an ordinary prepare (never solely because force=true).
      if (
        attemptedRawTokens <= 0
        && removableTailTokens === 0
        && projectRecovery
        && (resume || isolated || parent || hasTaskNote || evictionLevel > 0)
        && userInstruction(currentFirstMsg || {})
      ) {
        const probeRemaining = Math.min(MAX_WORKING_CONTEXT_TOKENS, hardInputLimit - assembled.estimatedTokens);
        if (probeRemaining > tailEnvelopeTokens) {
          const probeProgress = projectRecovery(cleanedCurrent, Math.floor((probeRemaining - tailEnvelopeTokens) / scaleFactor), parent);
          if (probeProgress) {
            const probeCost = estText(probeProgress) + tailEnvelopeTokens;
            if (probeCost <= probeRemaining) removableTailTokens = probeCost;
          }
        }
      }
      if (removableTailTokens > 0) {
        suppressOptionalTail = true;
        didShrink = true;
      }
    }
    const compressionReason = force ? "provider_overflow" : windowSavedTokens ? "requested_window" : didShrink ? "input_budget" : null;
    const noRoomToShrink = attemptedRawTokens > 0 && assembled.rawEstimatedTokens >= attemptedRawTokens;
    if (assembled.estimatedTokens > hardInputLimit || (force && (!didShrink || noRoomToShrink))) {
      throw Object.assign(
        new Error("context exceeds the configured input budget; original history retained"),
        { code: "context_budget_exceeded" },
      );
    }

    // Keep live recovery, restore refs, context updates and budget hints
    // outside the stable prefix. No ephemeral text enters the source history.
    let recoveryTokens = 0;
    let recoveryText = "";
    let supplementDeltaTokens = 0;
    let supplementDeltaText = "";
    let restoreHintTokens = 0;
    let restoreHintText = "";
    let budgetTokens = 0;
    let budgetText = "";
    const forceReferenceTokens = attemptedRawTokens || initialTokens;
    const ceiling = force
      ? Math.min(hardInputLimit, suppressOptionalTail ? assembled.estimatedTokens : Math.max(assembled.estimatedTokens, forceReferenceTokens - 1))
      : hardInputLimit;
    let runningTailTokens = 0;
    const addTailCost = (text) => estText(text) + (runningTailTokens > 0 ? Math.ceil(2 * scaleFactor) : tailEnvelopeTokens);

    if (hostSupplement !== supplementalData && currentFirstMsg?.role === "user") {
      // The 512-token working-context budget is for progress summaries. A
      // replacement can use the available input headroom to carry fresh evidence.
      const remaining = ceiling - assembled.estimatedTokens;
      const update = projectSupplementUpdate(supplementalData, hostSupplement, {
        fitsTail: text => addTailCost(text) <= remaining,
        fitsInline: candidate => assembleCandidate(keptUnits, workingCurrent, turnContextXml, candidate).estimatedTokens <= ceiling,
      });
      if (update.delta) {
        supplementDeltaText = update.delta;
        supplementDeltaTokens = addTailCost(supplementDeltaText);
        runningTailTokens += supplementDeltaTokens;
      } else {
        supplementalData = update.replacement;
        assembled = assembleCandidate(keptUnits, workingCurrent, turnContextXml);
      }
    }

    if (!suppressOptionalTail && projectRecovery && (resume || isolated || parent || hasTaskNote || force || evictionLevel > 0) && userInstruction(currentFirstMsg || {})) {
      const remaining = Math.min(MAX_WORKING_CONTEXT_TOKENS, ceiling - assembled.estimatedTokens - runningTailTokens);
      if (remaining > tailEnvelopeTokens) {
        const progress = projectRecovery(cleanedCurrent, Math.floor((remaining - tailEnvelopeTokens) / scaleFactor), parent);
        if (progress) {
          const cost = addTailCost(progress);
          if (cost <= remaining) {
            recoveryText = progress;
            recoveryTokens = cost;
            runningTailTokens += cost;
          }
        }
      }
    }

    if (stablePrefix && activeWindow && Object.keys(currentToolLimits).length > 0) {
      const restoreEntries = Object.keys(currentToolLimits)
        .map((k) => Number(k))
        .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < cleanedCurrent.length)
        .map((idx) => {
          const id = resultRef(idx);
          if (!id) return "";
          const callId = cleanedCurrent[idx]?.tool_call_id || "";
          const callSpec = catalog?.has("history__restore_tool_output")
            ? `history__restore_tool_output(${JSON.stringify({ restore_id: id })})`
            : !catalog
              ? `new_context(${JSON.stringify({ restore: id })})`
              : "";
          return callSpec ? `${callId ? `${callId}: ` : ""}${callSpec}` : "";
        })
        .filter(Boolean);
      if (restoreEntries.length > 0) {
        const hint = `<restore_refs>Clipped tool outputs in this turn can be restored without rerunning: ${restoreEntries.join("; ")}</restore_refs>`;
        const cost = addTailCost(hint);
        if (assembled.estimatedTokens + runningTailTokens + cost <= ceiling) {
          restoreHintText = hint;
          restoreHintTokens = cost;
          runningTailTokens += cost;
        }
      }
    }

    // Runtime hints are wire-only ephemeral tail blocks. Never write them into
    // curMsgs[0], durable history, or cached supplements.
    const baseWithRecoveryTokens = assembled.estimatedTokens + runningTailTokens;
    const pressure = baseWithRecoveryTokens >= hardInputLimit * 0.8;
    const last = cleanedCurrent.at(-1);
    const largeResult = suggestNote && (last?.role === "tool" ||
      (Array.isArray(last?.content) && last.content.some(part => part.type === "tool_result")))
      && estTokens([last]) >= 2000;
    const promptNote = suggestNote && (consecutiveErrors >= 2 || largeResult || (pressure && cleanedCurrent.length > 1));
    let noteSuggested = false;
    if (!suppressOptionalTail && (promptNote || (windowHints && (pressure || requestWindow)) || restore || hardDeadlineMs) && userInstruction(currentFirstMsg || {})) {
      const hints = [];
      if (hardDeadlineMs) {
        const remainingSeconds = Math.max(0, Math.floor((hardDeadlineMs - Date.now()) / 1000));
        hints.push("Local task deadline UTC " + new Date(hardDeadlineMs).toISOString() + " (" + remainingSeconds + " seconds left)");
      }
      if (windowHints && pressure) {
        hints.push("Estimated input tokens remaining before this hint " + (hardInputLimit - baseWithRecoveryTokens));
      }
      if (requestWindow) {
        hints.push(windowSavedTokens ? "Window reduced" : "Existing window retained");
        if (windowSavedTokens && activeWindow && Object.keys(currentToolLimits).length) {
          if (catalog?.has("history__restore_tool_output")) hints.push("Use history__restore_tool_output with restore_id for missing evidence");
          else if (!catalog) hints.push("Use retained facts first. For missing text use new_context with the restore ID in the clipped result, not history search");
        }
      }
      if (restore) hints.push(restored ? "Original result restored in place" : "Restore unavailable in this scope or budget. Do not repeat");
      if (promptNote && catalog?.has("notes__replace")) hints.push("Consider notes__replace before a pause if evidence may be lost");
      else if (promptNote && !catalog) hints.push("If evidence may be lost before a pause or compaction, consider update_task_note once with key facts and the next check. Skip for routine work");
      const hint = "<runtime_budget>" + hints.join(". ") + "</runtime_budget>";
      const hintCost = addTailCost(hint);
      if (baseWithRecoveryTokens + hintCost <= ceiling) {
        budgetText = hint;
        budgetTokens = hintCost;
        runningTailTokens += hintCost;
        noteSuggested = promptNote;
      }
    }
    const rawTailParts = [supplementDeltaText, recoveryText, restoreHintText, budgetText].filter(Boolean);
    const rawEphemeralTokens = rawTailParts.length
      ? rawTailParts.reduce((sum, part, idx) => sum + estimateTextTokens(part) + (idx === 0 ? 6 : 2), 0)
      : 0;
    const rawTotalEstimatedTokens = assembled.rawEstimatedTokens + rawEphemeralTokens;
    const ephemeralTokens = supplementDeltaTokens + recoveryTokens + restoreHintTokens + budgetTokens;
    const ephemeralTail = rawTailParts.length
      ? {
        ...(supplementDeltaText && { supplementDeltaText }),
        ...(recoveryText && { recoveryText }),
        ...(restoreHintText && { restoreHintText }),
        ...(budgetText && { budgetText }),
      }
      : null;
    const totalEstimatedTokens = assembled.estimatedTokens + ephemeralTokens;
    const projectionChanged = Boolean(didShrink || windowSavedTokens > 0 || restored || force);
    const hasProviderExtras = Boolean(
      assembled.messages.some((msg) => Boolean(msg?.responsesContinuation))
      || (["persistent", "ultra"].includes(String(request?.thinkingLevel || "").trim().toLowerCase())
        && /astra/i.test(String(model || "")))
    );
    const nextCalibrationState = {
      scope: calibrationScope,
      rawEstimate: rawTotalEstimatedTokens,
      prefixRawTokens: assembled.rawEstimatedTokens,
      hasEphemeralTail: rawEphemeralTokens > 0,
      hasProviderExtras,
      messageDigests: assembled.messages.map(messageDigest),
    };

    const finalAnchorTurnId = (keptUnits.find((u) => u.turnKind !== "system_wake") || keptUnits[0])?.turnId || "";
    const attached = Boolean(turnContextXml && workingCurrent[0]?.role === "user");
    const historyInput = {
      index: isolated ? "isolated" : indexAvailable ? "available" : "unavailable",
      rawTurnCount: keptUnits.length,
      offWindowCount: indexAvailable ? offWindowTurns.length : null,
      selectedCount: selectionResult.selectedTurns?.length || 0,
      includedTurnIds: attached ? includedTurnIds : [],
      topicMap: attached,
      cached: Boolean(selectionResult.cached),
      evictionLevel,
      limitedToolResults: Object.keys(currentToolLimits).length,
    };
    if (typeof onEvent === "function") {
      try {
        await onEvent("context.select.completed", {
          mode: selectionResult.mode,
          activeTopics: selectionResult.activeTopics || [],
          selectedTurnIds: (selectionResult.selectedTurns || []).map((t) => t.turnId),
          latencyMs: selectionResult.latencyMs || 0,
          cached: Boolean(selectionResult.cached),
        });
      } catch {}
    }

    // A transient failure during host strategy selection can pin v1 just
    // before prepare reads a healthy v2 window. Never persist that downgrade.
    const writableWindow = !windowInspection.unavailable && (!windowInspection.exists
      || (windowInspection.valid && strategy(windowInspection) === strategyVersion));
    if (turnIndexStore && !isolated && indexAvailable && writableWindow) {
      try {
        const nextWindow = {
          version: 2,
          strategyVersion,
          scope: projectionScope,
          firstRetainedOffset: keptUnits[0]?.start ?? adjustedHistoryOffset,
          supplements: stablePrefix ? [
            ...keptUnits.map(unit => supplements.get(unit.start)).filter(Boolean),
            ...(currentFirstMsg?.role === "user" && combineSupplement(turnContextXml) ? [{
              offset: adjustedHistoryOffset, sourceDigest: sourceDigest(currentFirstMsg), content: combineSupplement(turnContextXml),
            }] : []),
          ] : [],
          toolLimits: stablePrefix ? [
            ...keptUnits.filter(unit => historicToolLimits.has(unit.start)).map(unit => historicToolLimits.get(unit.start)),
            ...(Object.keys(currentToolLimits).length ? [{
              offset: adjustedHistoryOffset,
              limits: currentToolLimits,
              sourceDigests: Object.fromEntries(
                Object.keys(currentToolLimits)
                  .map((k) => [k, toolSourceDigest(cleanedCurrent[Number(k)])])
              ),
            }] : []),
          ] : [],
          anchorTurnId: finalAnchorTurnId,
          evictionLevel,
          currentToolLimits,
          currentToolLimitDigests: Object.fromEntries(
            Object.keys(currentToolLimits)
              .map((k) => [k, toolSourceDigest(cleanedCurrent[Number(k)])])
          ),
          keptTurnIds: keptUnits.map((u) => u.turnId),
          cachedTurnContext: effectiveTurnId ? {
            contextCatalogFingerprint: turnContextCatalogFingerprint,
            ...(catalog && { catalogDigest: catalog.metrics.digest }),
            turnId: effectiveTurnId,
            anchorTurnId: finalAnchorTurnId,
            xml: turnContextXml,
            includedTurnIds,
            supplement: supplementalData,
            mode: selectionResult.mode,
            activeTopics: selectionResult.activeTopics || [],
            priorityTurnIds: selectionResult.priorityTurnIds || [],
            selectedTurnIds: (selectionResult.selectedTurns || []).map((t) => t.turnId),
          } : null,
        };
        // A repeat tool round normally reuses the exact same projection.
        // Persist only a changed boundary, supplement or tool-result limit.
        if (!canReuseCachedContext || Object.keys(nextWindow).some(key => !isDeepStrictEqual(nextWindow[key], windowState[key]))) {
          turnIndexStore.saveWindowState(nextWindow);
        }
      } catch {
        // Window state persistence must never fail the active LLM call.
      }
    }

    if (typeof onEvent === "function") {
      try {
        await onEvent("context.window.projected", {
          ...(noteSuggested && { noteSuggested }),
          ...(restore && { restored }),
          ...(recoveryTokens ? { recoveryTokens } : {}),
          ...(ephemeralTokens ? { ephemeralTokens } : {}),
          ...(projectionChanged && { projectionChanged }),
          ...(requestWindow ? { windowSavedTokens } : {}),
          ...(windowHints ? { remainingInputTokens: hardInputLimit - totalEstimatedTokens } : {}),
          ...(hardDeadlineMs ? { taskDeadlineMs: hardDeadlineMs } : {}),
          evictionLevel,
          rawTurnCount: keptUnits.length,
          totalTurns: indexedTurns.length,
          offWindowCount: historyInput.offWindowCount,
          rawEstimatedTokens: rawTotalEstimatedTokens,
          estimatedTokens: totalEstimatedTokens,
          calibrationFactor: assembled.calibrationFactor,
          contextWindowSource,
          hardInputLimit,
          maxOutputTokens: reserveOutput,
          anchorTurnId: finalAnchorTurnId,
        });
      } catch {}
    }

    return {
      messages: assembled.messages,
      ephemeralTail,
      historyOffset: assembled.histCount,
      historyInput,
      // A lookup for tools requested on this projection. Never append the
      // unbounded list of all historical turn IDs to the event stream.
      turnLocation(id) {
        if (!indexAvailable || !id) return null;
        if (windowTurnIds.has(id)) return "window";
        return offWindowTurns.some(turn => turn.turnId === id) ? "outside" : null;
      },
      rawEstimatedTokens: rawTotalEstimatedTokens,
      estimatedTokens: totalEstimatedTokens,
      calibrationState: nextCalibrationState,
      maxOutputTokens: reserveOutput,
      meta: {
        evictionLevel,
        compressionReason,
        projectionChanged,
        recoveryTokens,
        ephemeralTokens,
        rawEstimatedTokens: rawTotalEstimatedTokens,
        calibrationFactor: assembled.calibrationFactor,
        contextWindowSource,
        strategyVersion,
        contextWindow: modelLimit,
        maxInputTokens,
        noteSuggested,
        ...(restore && { restored }),
        ...(requestWindow ? { windowSavedTokens } : {}),
        hardInputLimit,
        prefixMatched: assembled.prefixMatched,
        rawTurnCount: keptUnits.length,
        offWindowCount: offWindowTurns.length,
        selectionMode: selectionResult.mode,
        activeTopics: selectionResult.activeTopics || [],
      },
    };
  }

  return Object.freeze({ prepare, strategyVersion() {
    return strategy(readWindowInspection());
  } });
}

/**
 * Explicit, idle-boundary migration of a legacy v1 session window state to
 * stable-prefix v2. Never fabricates historical supplements, preserves the
 * canonical transcript & turn index untouched, and refuses active/paused/
 * unresolved sessions.
 */
function migrateWindowStateToStablePrefix({
  turnIndexStore = null,
  messages = null,
  isIdle = false,
  hasPendingInteraction = false,
  hasUnresolvedTools = false,
} = {}) {
  if (!turnIndexStore) {
    return { ok: false, migrated: false, code: "missing_turn_index_store" };
  }
  if (typeof turnIndexStore.updateWindowState !== "function") {
    return { ok: false, migrated: false, code: "non_atomic_window_store" };
  }
  if (isIdle !== true) return { ok: false, migrated: false, code: "session_not_idle" };
  if (hasPendingInteraction) return { ok: false, migrated: false, code: "pending_user_interaction" };
  if (hasUnresolvedTools) return { ok: false, migrated: false, code: "unresolved_tool_batch" };
  if (!Array.isArray(messages)) return { ok: false, migrated: false, code: "unreadable_transcript" };

  let leadingSystemCount = 0;
  while (leadingSystemCount < messages.length && messages[leadingSystemCount]?.role === "system") {
    leadingSystemCount += 1;
  }
  const nonSystem = messages.slice(leadingSystemCount);
  const atomicUnits = historyUnits(nonSystem);
  if (atomicUnits.some((unit) => !unit.complete)) {
    return { ok: false, migrated: false, code: "unresolved_tool_batch" };
  }
  let indexedTurns = [];
  try {
    indexedTurns = turnIndexStore.listTurns?.() || [];
  } catch {
    return { ok: false, migrated: false, code: "missing_turn_index_store" };
  }
  const units = partitionHistoricalMessages(nonSystem, indexedTurns);
  const firstRetainedOffset = units.length > 0 ? units[0].start : nonSystem.length;
  const anchorTurnId = (units.find((u) => u.turnKind !== "system_wake") || units[0])?.turnId || "";

  const computeOutcome = (inspected) => {
    if (inspected.unavailable) {
      return { write: false, result: { ok: false, migrated: false, code: "missing_turn_index_store" } };
    }
    if (inspected.exists && !inspected.valid) {
      return { write: false, result: { ok: false, migrated: false, code: "malformed_window_state" } };
    }
    const previous = inspected.state;
    const previousStrategy = previous?.strategyVersion === 2 ? 2 : 1;
    if (previousStrategy === 2) {
      return {
        write: false,
        result: {
          ok: true,
          migrated: false,
          previousStrategy: 2,
          strategyVersion: 2,
          firstRetainedOffset: Number.isInteger(previous?.firstRetainedOffset) ? previous.firstRetainedOffset : 0,
        },
      };
    }
    const nextState = {
      version: 2,
      strategyVersion: 2,
      migratedFromStrategy: previousStrategy,
      migratedAt: new Date().toISOString(),
      scope: "",
      firstRetainedOffset,
      supplements: [],
      toolLimits: [],
      anchorTurnId,
      evictionLevel: 0,
      currentToolLimits: {},
      currentToolLimitDigests: {},
      keptTurnIds: units.map((u) => u.turnId),
      cachedTurnContext: null,
    };
    return {
      write: true,
      state: nextState,
      result: {
        ok: true,
        migrated: true,
        previousStrategy,
        strategyVersion: 2,
        firstRetainedOffset,
        anchorTurnId,
      },
    };
  };

  try {
    const updated = turnIndexStore.updateWindowState(computeOutcome);
    return updated?.result || { ok: false, migrated: false, code: "missing_turn_index_store" };
  } catch {
    return { ok: false, migrated: false, code: "missing_turn_index_store" };
  }
}

module.exports = {
  DEFAULT_V2_POLICY,
  createSlidingWindowManager,
  migrateWindowStateToStablePrefix,
  buildTurnContextXml,
  attachTurnContextToMessage,
  partitionHistoricalMessages,
  selectWindowUnits,
};
