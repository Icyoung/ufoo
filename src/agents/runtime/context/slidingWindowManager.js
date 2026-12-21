"use strict";

const { createHash } = require("crypto");
const { isDeepStrictEqual } = require("util");
const { estimateTextTokens, estimateMessagesTokens, historyUnits, userInstruction } = require("./contextBudget");
const { MAX_WORKING_CONTEXT_TOKENS } = require("./workingContext");
const { resolveModelContextLimit, resolveModelInputLimits } = require("./contextWindow");
const { createTopicSelector, queryFocusTerms } = require("./topicSelector");
const { normalizeTopic } = require("./turnIndexStore");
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
  const marker = ref?.restore_id
    ? '\n...[clipped. For missing evidence call history__restore_tool_output(' + JSON.stringify(ref) + ') without rerunning the source tool]...\n'
    : ref ? '\n...[clipped. For missing evidence call new_context({"restore":"' + ref + '"}) without rerunning the source tool]...\n'
    : "\n...[truncated; re-read source or recall earlier turns]...\n";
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
} = {}) {
  const cfg = { ...DEFAULT_V2_POLICY, ...policy };
  // Window files from before strategy pinning already belong to a legacy session.
  const strategy = state => state ? (state.strategyVersion === 2 ? 2 : 1) : (cfg.cacheStrategy === "stable-prefix" ? 2 : 1);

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
    let windowState = null;
    let indexAvailable = false;
    if (turnIndexStore) {
      if (!isolated) {
        try {
          indexedTurns = turnIndexStore.snapshotTurns?.() ?? turnIndexStore.listTurns();
          indexAvailable = true;
        } catch { indexedTurns = []; }
      }
      try { windowState = turnIndexStore.loadWindowState(); } catch { windowState = null; }
    }

    const strategyVersion = strategy(windowState);
    if (isolated) windowState = null;
    const stablePrefix = strategyVersion === 2;
    const projectionScope = createHash("sha256").update(JSON.stringify([model, request?.url, request?.requestProfile, transport?.name])).digest("hex");
    if (windowState?.scope && windowState.scope !== projectionScope) windowState = null;
    const supplements = new Map((stablePrefix && windowState?.supplements || []).map(entry => [entry.offset, entry]));
    const sourceDigest = message => createHash("sha256").update(JSON.stringify(message?.content ?? null)).digest("hex");

    const historicToolLimits = new Map((stablePrefix && windowState?.toolLimits || []).map(entry => [entry.offset, entry.limits]));
    const units = partitionHistoricalMessages(historicalMessages, indexedTurns).map(unit => {
      const limits = historicToolLimits.get(unit.start);
      return limits ? { ...unit, messages: unit.messages.map((message, index) => limits[index] ? truncateToolResultsInMessage(message, limits[index]) : message) } : unit;
    });
    const limitOption = cfg.contextWindowTokens || cfg.limitTokens || Number(process.env.UFOO_CONTEXT_LIMIT_TOKENS) || 0;
    const constraints = { url: request?.url, transport: transport?.name || transport?.id };
    const modelLimits = resolveModelInputLimits(model, constraints);
    const modelLimit = Math.min(modelLimits?.contextWindow || Infinity, resolveModelContextLimit(model, { ...constraints, limit: limitOption }));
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

    const sysTokens = constraints.transport === "openai-chat" ? 0 : systemBlocks?.length
      ? estimateTextTokens(JSON.stringify(systemBlocks))
      : estimateTextTokens(systemPrompt);
    const inlineSysTokens = pinnedSystemMessages.length ? estimateMessagesTokens(pinnedSystemMessages) : 0;
    const toolTokens = Array.isArray(tools) && tools.length
      ? estimateTextTokens(JSON.stringify(tools))
      : 0;

    // Calibrate token multiplier if provider usage reported higher than prior char estimate.
    const scaleFactor = (lastUsage > 0 && lastEstimate > 0 && lastUsage > lastEstimate)
      ? Math.min(2.5, Math.max(1, lastUsage / lastEstimate))
      : 1;
    const estTokens = (msgs) => Math.ceil(estimateMessagesTokens(msgs) * scaleFactor);
    const estText = (text) => Math.ceil(estimateTextTokens(text) * scaleFactor);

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
    const canReuseCachedContext = Boolean(
      !force
      && windowState
      && windowState.cachedTurnContext
      && effectiveTurnId
      && windowState.cachedTurnContext.catalogDigest === catalog?.metrics.digest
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
    const currentToolLimits = { ...(sameTurnState?.currentToolLimits || {}) };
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
    const markerRef = idx => !catalog ? resultRef(idx)
      : activeWindow && catalog.has("history__restore_tool_output") ? { restore_id: resultRef(idx) } : undefined;
    let workingCurrent = cleanedCurrent.map((msg, idx) => currentToolLimits[idx]
      ? truncateToolResultsInMessage(msg, currentToolLimits[idx], markerRef(idx)) : msg);
    const truncateCurrent = (idx, maxChars) => {
      const before = workingCurrent[idx];
      workingCurrent[idx] = truncateToolResultsInMessage(before, maxChars, markerRef(idx));
      if (workingCurrent[idx] !== before) currentToolLimits[idx] = maxChars;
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

    let supplementalData = stablePrefix ? (canReuseCachedContext ? sameTurnState.cachedTurnContext.supplement || "" : turnSupplement) : "";
    const combineSupplement = (xml) => [xml, supplementalData].filter(Boolean).join("\n\n");
    const assembleCandidate = (candidateUnits, candidateCurrent, xml) => {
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
      if (combineSupplement(xml) && curMsgs[0]?.role === "user") {
        curMsgs[0] = attachTurnContextToMessage(curMsgs[0], combineSupplement(xml));
      }
      const all = [...histMsgs, ...curMsgs];
      return {
        messages: all,
        histCount: histMsgs.length,
        estimatedTokens: fixedOverhead + estTokens(all),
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
    if (assembled.estimatedTokens > maxInputTokens || (force && (prevForcedLevel >= 1 || level1DidNotShrink))) {
      // Level 2: Trim <turn_context> and peel off oldest L1 units cleanly.
      evictionLevel = Math.max(evictionLevel, 2);
      if (force) keptUnits = keptUnits.slice(-1);
      await refreshTurnContext(true);
      assembled = assembleCandidate(keptUnits, workingCurrent, turnContextXml);
      while (keptUnits.length > 0 && assembled.estimatedTokens > maxInputTokens) {
        keptUnits = keptUnits.slice(1);
        await refreshTurnContext(true);
        assembled = assembleCandidate(keptUnits, workingCurrent, turnContextXml);
      }
      if (assembled.estimatedTokens > maxInputTokens) {
        turnContextXml = "";
        assembled = assembleCandidate(keptUnits, workingCurrent, turnContextXml);
      }
    }

    const level2DidNotShrink = force && assembled.estimatedTokens >= Math.floor(initialTokens * 0.9);
    const currentTurnLimit = stablePrefix ? hardInputLimit : maxInputTokens;
    if (assembled.estimatedTokens > currentTurnLimit || (force && (prevForcedLevel >= 2 || level2DidNotShrink))) {
      // Level 3: Emergency compression of intermediate tool outputs inside currentTurnMessages (preserve round 0 user + latest round + thinking signatures).
      evictionLevel = 3;
      keptUnits = [];
      await refreshTurnContext(true);
      const currentSubUnits = historyUnits(workingCurrent);
      const preserveStart = currentSubUnits.length > 1
        ? currentSubUnits[currentSubUnits.length - 1].start
        : Math.max(1, workingCurrent.length - 2);
      for (let idx = 1; idx < preserveStart; idx += 1) {
        truncateCurrent(idx, cfg.maxToolResultCharsLevel3);
      }
      assembled = assembleCandidate(keptUnits, workingCurrent, turnContextXml);
      // Latest results are preferred intact, but cannot be exempt from the hard budget.
      if (assembled.estimatedTokens > maxInputTokens) {
        for (const cap of [cfg.maxToolResultCharsLevel3, 240]) {
          for (let idx = 1; idx < workingCurrent.length; idx += 1) truncateCurrent(idx, cap);
          assembled = assembleCandidate(keptUnits, workingCurrent, turnContextXml);
          if (assembled.estimatedTokens <= maxInputTokens) break;
        }
      }
      if (assembled.estimatedTokens > maxInputTokens) {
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
    const didShrink = assembled.estimatedTokens < initialTokens
      || keptUnits.length < initialKeptCount;
    const compressionReason = force ? "provider_overflow" : windowSavedTokens ? "requested_window" : didShrink ? "input_budget" : null;
    if (assembled.estimatedTokens > hardInputLimit || (force && !didShrink)) {
      throw Object.assign(
        new Error("context exceeds the configured input budget; original history retained"),
        { code: "context_budget_exceeded" },
      );
    }

    // Project after eviction, outside both caches. Never evict source evidence
    // to make room for its summary or undo a provider-overflow reduction.
    let recoveryTokens = 0;
    let projectedXml = turnContextXml;
    const parent = wakeTurnId && !isolated ? indexedTurns.find(turn => turn.turnId === wakeTurnId) : null;
    if (projectRecovery && (resume || isolated || parent || hasTaskNote || force || evictionLevel > 0) && userInstruction(currentFirstMsg || {})) {
      const ceiling = force ? Math.min(hardInputLimit, initialTokens - 1) : hardInputLimit;
      const remaining = Math.min(MAX_WORKING_CONTEXT_TOKENS, ceiling - assembled.estimatedTokens);
      if (remaining > 0) {
        const progress = projectRecovery(cleanedCurrent, Math.floor(remaining / scaleFactor), parent);
        if (progress) {
          const candidate = assembleCandidate(keptUnits, workingCurrent, [turnContextXml, progress].filter(Boolean).join("\n\n"));
          if (candidate.estimatedTokens <= assembled.estimatedTokens + remaining) {
            projectedXml = [turnContextXml, progress].filter(Boolean).join("\n\n");
            recoveryTokens = candidate.estimatedTokens - assembled.estimatedTokens;
            assembled = candidate;
          }
        }
      }
    }

    // Runtime hints are ephemeral. Do not write them into cached supplements.
    const pressure = assembled.estimatedTokens >= hardInputLimit * 0.8;
    const last = cleanedCurrent.at(-1);
    const largeResult = suggestNote && (last?.role === "tool" ||
      (Array.isArray(last?.content) && last.content.some(part => part.type === "tool_result")))
      && estTokens([last]) >= 2000;
    const promptNote = suggestNote && (consecutiveErrors >= 2 || largeResult || (pressure && cleanedCurrent.length > 1));
    let noteSuggested = false;
    if ((promptNote || (windowHints && (pressure || requestWindow)) || restore || hardDeadlineMs) && userInstruction(currentFirstMsg || {})) {
      const ceiling = force ? Math.min(hardInputLimit, initialTokens - 1) : hardInputLimit;
      const hints = [];
      if (hardDeadlineMs) {
        const remainingSeconds = Math.max(0, Math.floor((hardDeadlineMs - Date.now()) / 1000));
        hints.push("Local task deadline UTC " + new Date(hardDeadlineMs).toISOString() + " (" + remainingSeconds + " seconds left)");
      }
      if (windowHints && pressure) {
        hints.push("Estimated input tokens remaining before this hint " + (hardInputLimit - assembled.estimatedTokens));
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
      const candidate = assembleCandidate(keptUnits, workingCurrent, [projectedXml, hint].filter(Boolean).join("\n\n"));
      if (candidate.estimatedTokens <= ceiling) {
        assembled = candidate;
        noteSuggested = promptNote;
      }
    }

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

    if (turnIndexStore && !isolated) {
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
            ...keptUnits.filter(unit => historicToolLimits.has(unit.start)).map(unit => ({ offset: unit.start, limits: historicToolLimits.get(unit.start) })),
            ...(Object.keys(currentToolLimits).length ? [{ offset: adjustedHistoryOffset, limits: currentToolLimits }] : []),
          ] : [],
          anchorTurnId: finalAnchorTurnId,
          evictionLevel,
          currentToolLimits,
          keptTurnIds: keptUnits.map((u) => u.turnId),
          cachedTurnContext: effectiveTurnId ? {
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
          ...(requestWindow ? { windowSavedTokens } : {}),
          ...(windowHints ? { remainingInputTokens: hardInputLimit - assembled.estimatedTokens } : {}),
          ...(hardDeadlineMs ? { taskDeadlineMs: hardDeadlineMs } : {}),
          evictionLevel,
          rawTurnCount: keptUnits.length,
          totalTurns: indexedTurns.length,
          offWindowCount: historyInput.offWindowCount,
          estimatedTokens: assembled.estimatedTokens,
          maxOutputTokens: reserveOutput,
          anchorTurnId: finalAnchorTurnId,
        });
      } catch {}
    }

    return {
      messages: assembled.messages,
      historyOffset: assembled.histCount,
      historyInput,
      // A lookup for tools requested on this projection. Never append the
      // unbounded list of all historical turn IDs to the event stream.
      turnLocation(id) {
        if (!indexAvailable || !id) return null;
        if (windowTurnIds.has(id)) return "window";
        return offWindowTurns.some(turn => turn.turnId === id) ? "outside" : null;
      },
      estimatedTokens: assembled.estimatedTokens,
      maxOutputTokens: reserveOutput,
      meta: {
        evictionLevel,
        compressionReason,
        strategyVersion,
        contextWindow: modelLimit,
        noteSuggested,
        ...(restore && { restored }),
        ...(requestWindow ? { windowSavedTokens } : {}),
        hardInputLimit,
        rawTurnCount: keptUnits.length,
        offWindowCount: offWindowTurns.length,
        selectionMode: selectionResult.mode,
        activeTopics: selectionResult.activeTopics || [],
      },
    };
  }

  return Object.freeze({ prepare, strategyVersion() {
    try { return strategy(turnIndexStore?.loadWindowState()); } catch { return strategy(null); }
  } });
}

module.exports = {
  DEFAULT_V2_POLICY,
  createSlidingWindowManager,
  buildTurnContextXml,
  attachTurnContextToMessage,
  partitionHistoricalMessages,
  selectWindowUnits,
};
