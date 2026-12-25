"use strict";

const os = require("os");
const { resolveCodexUserAgent, resolveGrokClientVersion } = require("./clientIdentity");
const { createHash, randomUUID } = require("crypto");
const { Agent: UndiciAgent, fetch: undiciFetch } = require("undici");
const { normalizeProvider, normalizeKimiModel, resolveResponsesRequestProfile, resolveCompletionUrl, resolveResponsesUrl, resolveAnthropicMessagesUrl } = require("./runtimeConfig");
const { isAstra63, clampEffortForModel: clampModelEffort } = require("./modelCapabilities");
const { stableStringify } = require("../runtime/core/stableJson");
const { observeWireRequest } = require("./transports/requestCacheObservation");
const { applyAnthropicCacheBreakpoints } = require("./transports/anthropicCache");
const { systemBlocksToAnthropicPayload } = require("./transports/systemBlocks");
const { buildResponsesPayload, isResponsesKeepalive, responseEventDelta, parseResponsesEvents, parseResponsesSsePayload } = require("./transports/responsesProtocol");

const DEFAULT_NATIVE_TIMEOUT_MS = 43200000;
const DEFAULT_NATIVE_CONNECT_TIMEOUT_MS = 10 * 60 * 1000;
const NATIVE_MAX_RETRIES = 3;
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504, 529]);
const RETRYABLE_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
]);
const DEFAULT_OPENAI_MAX_TOKENS = 32768;
const DEFAULT_ANTHROPIC_MAX_TOKENS = 32768;
// Undici otherwise imposes its own 10-second connection deadline, regardless
// of the model task budget. Explicit cancellation/task deadlines still apply.
const NATIVE_SSE_DISPATCHER_OPTIONS = Object.freeze({
  connectTimeout: DEFAULT_NATIVE_CONNECT_TIMEOUT_MS,
  headersTimeout: 0,
  bodyTimeout: 0,
});
const ANTHROPIC_CACHE_CONTROL = Object.freeze({ type: "ephemeral" });

function nowMs() {
  return Date.now();
}

function normalizeTimeoutMs(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_NATIVE_TIMEOUT_MS;
  return Math.max(1000, Math.floor(parsed));
}

let nativeSseDispatcher = null;

function createNativeSseDispatcher() {
  return new UndiciAgent({ ...NATIVE_SSE_DISPATCHER_OPTIONS });
}

function getNativeSseDispatcher() {
  if (!nativeSseDispatcher || nativeSseDispatcher.destroyed) {
    nativeSseDispatcher = createNativeSseDispatcher();
  }
  return nativeSseDispatcher;
}

function enrichProviderTransportError(err) {
  if (!err || typeof err !== "object") return err;

  const cause = err.cause && typeof err.cause === "object" ? err.cause : null;
  const code = String((cause && cause.code) || err.code || "").trim();
  const causeMessage = String((cause && cause.message) || "").trim();
  if (!code && !causeMessage) return err;

  const message = String(err.message || "provider transport failed").trim();
  const details = [code, causeMessage]
    .filter(Boolean)
    .filter((value, index, values) => values.indexOf(value) === index)
    .join(": ");
  if (!details || message.includes(details)) return err;

  const enriched = new Error(`${message} (${details})`);
  enriched.code = code || err.code;
  enriched.cause = err;
  return enriched;
}

function normalizePositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value || ""), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

function resolveMaxTokens(fallback) {
  return normalizePositiveInt(process.env.UFOO_UCODE_MAX_TOKENS, fallback);
}

function resolveReasoningEffort(options = {}) {
  const { resolveThinkingFromEnvAndConfig } = require("./thinkingLevels");
  const { loadGlobalUcodeConfig } = require("../../config");
  let configLevel = String(options.configLevel || "").trim();
  if (!configLevel) {
    try {
      configLevel = String((loadGlobalUcodeConfig() || {}).ucodeThinking || "").trim();
    } catch {
      configLevel = "";
    }
  }
  const resolved = resolveThinkingFromEnvAndConfig({
    env: options.env || process.env,
    configLevel,
  });
  return resolved.reasoningEffort || "";
}

function thinkingOptions(thinkingLevel) {
  return thinkingLevel ? { configLevel: thinkingLevel, env: {} } : {};
}

function toUsageInt(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.floor(parsed);
}

function createUsageTotals() {
  return {
    turns: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheCreation: 0,
    lastContextTokens: 0,
  };
}

// OpenAI-compatible streams end with one usage chunk carrying whole-turn
// totals (prompt_tokens_details.cached_tokens counts the cache hits).
function readOpenAiUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (![raw.prompt_tokens, raw.completion_tokens, raw.prompt_tokens_details?.cached_tokens].some(value => value != null && Number.isFinite(Number(value)))) return null;
  const details = raw.prompt_tokens_details && typeof raw.prompt_tokens_details === "object"
    ? raw.prompt_tokens_details
    : {};
  const writes = details.cache_write_tokens ?? details.created_cache_tokens;
  return {
    input: toUsageInt(raw.prompt_tokens),
    output: toUsageInt(raw.completion_tokens),
    cacheRead: details.cached_tokens != null && Number.isFinite(Number(details.cached_tokens)) ? toUsageInt(details.cached_tokens) : null,
    cacheCreation: writes != null && Number.isFinite(Number(writes)) ? toUsageInt(writes) : null,
    inputIncludesCache: true,
  };
}

// Anthropic's streaming counters are cumulative. Preserve missing fields
// so proxies that omit cache usage do not get credited with a zero hit rate.
function readAnthropicUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const count = value => value != null && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
  const usage = {
    input: count(raw.input_tokens),
    output: count(raw.output_tokens),
    cacheRead: count(raw.cache_read_input_tokens),
    cacheCreation: count(raw.cache_creation_input_tokens),
  };
  const ttl5m = count(raw.cache_creation?.ephemeral_5m_input_tokens);
  const ttl1h = count(raw.cache_creation?.ephemeral_1h_input_tokens);
  if (ttl5m !== null || ttl1h !== null) usage.cacheWriteByTtl = { "5m": ttl5m, "1h": ttl1h };
  return Object.values(usage).some(value => value !== null) ? { ...usage, inputIncludesCache: false } : null;
}

function clipText(value = "", maxChars = 6000) {
  const text = String(value || "");
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...[truncated]`;
}

function createRequestController({ signal = null, timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    try {
      controller.abort();
    } catch {
      // ignore
    }
  }, normalizeTimeoutMs(timeoutMs));

  let abortHandler = null;
  if (signal && typeof signal === "object") {
    abortHandler = () => {
      try {
        controller.abort();
      } catch {
        // ignore
      }
    };
    if (signal.aborted) {
      abortHandler();
    } else if (typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", abortHandler, { once: true });
    }
  }

  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (signal && abortHandler && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", abortHandler);
      }
    },
  };
}

function parseJsonSafe(value = "", fallback = null) {
  try {
    return JSON.parse(String(value || ""));
  } catch {
    return fallback;
  }
}

function cloneMessageList(value = []) {
  const parsed = parseJsonSafe(toJsonString(value), []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry));
}

function toJsonString(value) {
  return stableStringify(value);
}

function parseSseBlocks(text = "") {
  const source = String(text || "");
  const blocks = source.split(/\r?\n\r?\n/);
  if (blocks.length <= 1) {
    return { blocks: [], rest: source };
  }
  const rest = blocks.pop() || "";
  return { blocks, rest };
}

function parseSseEventBlock(block = "") {
  const lines = String(block || "").split(/\r?\n/);
  let event = "message";
  const data = [];

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("event:")) {
      event = line.slice(6).trim() || "message";
      continue;
    }
    if (line.startsWith("data:")) {
      data.push(line.slice(5).trimStart());
    }
  }

  return {
    event,
    data: data.join("\n"),
  };
}

function parseSseDataBlock(block = "") {
  return parseSseEventBlock(block).data;
}

function normalizeToolCallArgs(raw = "") {
  const text = String(raw || "").trim();
  if (!text) return {};
  const parsed = parseJsonSafe(text, null);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed;
  }
  return {};
}

function emitPhase(callback, event = {}) {
  if (typeof callback !== "function") return;
  try {
    callback(event);
  } catch {
    // ignore phase callback failures
  }
}

function formatEphemeralTailText(ephemeralTail = null) {
  if (!ephemeralTail) return "";
  if (typeof ephemeralTail === "string") return ephemeralTail.trim();
  return [
    ephemeralTail.supplementDeltaText,
    ephemeralTail.recoveryText,
    ephemeralTail.restoreHintText,
    ephemeralTail.budgetText,
  ]
    .map((part) => String(part || "").trim())
    .filter(Boolean)
    .join("\n\n");
}

function appendAnthropicEphemeralTail(payload, ephemeralTail) {
  const tailText = formatEphemeralTailText(ephemeralTail);
  if (!tailText) return;
  const tailBlock = { type: "text", text: tailText };
  const lastIdx = payload.messages.length - 1;
  const last = lastIdx >= 0 ? payload.messages[lastIdx] : null;
  if (last && last.role === "user") {
    const baseBlocks = typeof last.content === "string"
      ? (last.content ? [{ type: "text", text: last.content }] : [])
      : Array.isArray(last.content)
        ? last.content.slice()
        : [];
    payload.messages = payload.messages.slice();
    payload.messages[lastIdx] = {
      ...last,
      content: [...baseBlocks, tailBlock],
    };
    return;
  }
  payload.messages = [...payload.messages, { role: "user", content: [tailBlock] }];
}

function isRetryableRequestError(error) {
  if (error?.retryable === true) return true;
  if (RETRYABLE_STATUS.has(error?.status)) return true;
  for (let current = error, depth = 0; current && depth < 5; current = current.cause, depth += 1) {
    if (RETRYABLE_CODES.has(current.code)) return true;
  }
  return error instanceof TypeError && error.message === "fetch failed" && !error.cause?.code;
}

function retryDelayMs(response, attempt) {
  const value = response?.headers?.get?.("retry-after");
  let requested = Number.NaN;
  if (value != null && String(value).trim()) {
    requested = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  }
  return Math.min(30000, Math.max(1000 * 2 ** (attempt - 1), Number.isFinite(requested) ? requested : 0));
}

function waitForRetry(delayMs, signal) {
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", abort);
    const abort = () => { clearTimeout(timer); cleanup(); reject(new Error("provider retry cancelled")); };
    const timer = setTimeout(() => { cleanup(); resolve(); }, delayMs);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

// Shared SSE transport skeleton: POST the payload, then read the stream as
// SSE blocks, dispatch each non-[DONE] block to onEvent, and stop after the
// batch that carried [DONE]. Timeout/cancel translation and request cleanup
// live here so each protocol turn only declares its event handling.
async function runSseRequest({
  url = "",
  headers = {},
  payload = {},
  singleAttempt = false,
  signal = null,
  timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
  onPhase = null,
  onRequest = null,
  requestObservation = {},
  onRetryReset = null,
  onNonStream,
  onEvent,
  onTail = null,
  buildResult,
} = {}) {
  const request = createRequestController({ signal, timeoutMs });
  try {
    for (let attempt = 0; ; attempt += 1) {
      if (attempt > 0 && typeof onRetryReset === "function") {
        onRetryReset();
      }
      let response;
      let reader;
      // Protocol handlers retain their own accumulators. Once any output/side-effect
      // event has reached one, replay would duplicate text/tool arguments; stop retrying.
      let consumed = false;
      if (attempt === 0 && typeof onRequest === "function") {
        const startedAt = nowMs();
        const credentials = String(headers.authorization || headers.Authorization || headers["x-api-key"] || "");
        try { onRequest(observeWireRequest({ payload, url, startedAt, credentials, ...requestObservation })); } catch { /* observer only */ }
      }
      emitPhase(onPhase, { type: "request_start" });
      try {
        // Use the dependency's fetch so its handler matches the Agent's dispatcher API.
        response = await undiciFetch(url, {
          method: "POST",
          ...(singleAttempt && { redirect: "error" }),
          headers,
          body: JSON.stringify(payload),
          signal: request.signal,
          dispatcher: getNativeSseDispatcher(),
        });

        if (!response.ok) {
          const body = await response.text().catch(() => "");
          throw Object.assign(new Error(`provider request failed (${response.status}): ${clipText(body, 500)}`), { status: response.status });
        }

        const contentType = String(response.headers && typeof response.headers.get === "function"
          ? response.headers.get("content-type") || "" : "");
        if (/application\/(?:[a-z0-9.+-]*\+)?json\b/i.test(contentType)
          || !response.body || typeof response.body.getReader !== "function") {
          const data = await response.json();
          consumed = true;
          return onNonStream(data);
        }

        reader = response.body.getReader();
        const decoder = new TextDecoder();
        let rawBuffer = "";
        let sawDone = false;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          rawBuffer += decoder.decode(value, { stream: true });
          const parsed = parseSseBlocks(rawBuffer);
          rawBuffer = parsed.rest;

          for (const block of parsed.blocks) {
            const { event, data } = parseSseEventBlock(block);
            if (!data) continue;
            if (data === "[DONE]") {
              // Stop reading after this batch instead of waiting for the server
              // to close the connection, but keep the buffered tail and finish
              // the blocks already parsed alongside [DONE] instead of silently
              // dropping them.
              sawDone = true;
              continue;
            }

            const eventConsumed = onEvent({ event, data });
            if (eventConsumed !== false) consumed = true;
          }

          if (sawDone) break;
        }

        if (typeof onTail === "function") {
          consumed = consumed || Boolean(rawBuffer.trim());
          onTail(rawBuffer);
        }

        return buildResult();
      } catch (error) {
        if (singleAttempt || request.signal.aborted || consumed || attempt >= NATIVE_MAX_RETRIES || !isRetryableRequestError(error)) throw error;
        const delayMs = retryDelayMs(response, attempt + 1);
        emitPhase(onPhase, { type: "retry", attempt: attempt + 1, max_retries: NATIVE_MAX_RETRIES,
          retry_delay_ms: delayMs, code: error.cause?.code || error.code || "", status: error.status || null });
        await waitForRetry(delayMs, request.signal);
      } finally {
        if (reader) {
          // A stream source may never settle cancellation. Cleanup must not
          // hold a completed result or hide the original request failure.
          try { Promise.resolve(reader.cancel?.()).catch(() => {}); } catch { /* preserve the request result */ }
          try { reader.releaseLock?.(); } catch { /* preserve the request result */ }
        }
      }
    }
  } catch (err) {
    if (request.timedOut()) {
      const timeoutError = new Error(`CLI timeout (${normalizeTimeoutMs(timeoutMs)}ms)`);
      timeoutError.code = "timeout";
      throw timeoutError;
    }
    if (signal && typeof signal === "object" && signal.aborted) {
      const cancelError = new Error("CLI cancelled");
      cancelError.code = "cancelled";
      throw cancelError;
    }
    throw enrichProviderTransportError(err);
  } finally {
    request.cleanup();
  }
}

async function runOpenAiLikeTurn({
  url = "",
  apiKey = "",
  requestHeaders = {},
  model = "",
  provider = "",
  thinkingLevel = "",
  messages = [],
  ephemeralTail = null,
  tools = [],
  toolChoice,
  maxOutputTokens = null,
  onTextDelta = null,
  onThinkingDelta = null,
  onPhase = null,
  onRequest = null,
  requestScope = "",
  requestPurpose = "",
  singleAttempt = false,
  strategyVersion = 1,
  sessionId = "",
  signal = null,
  timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
} = {}) {
  const normalizedProvider = normalizeProvider(provider);
  const wireMessages = messages.map(({ responsesContinuation: _continuation, durableUserPrompt: _durable, ...message }) => message);
  const chatTailText = formatEphemeralTailText(ephemeralTail);
  if (chatTailText) {
    wireMessages.push({ role: "user", content: chatTailText });
  }
  const payload = {
    model: normalizedProvider === "kimi" ? normalizeKimiModel(model) : model,
    max_tokens: maxOutputTokens || resolveMaxTokens(DEFAULT_OPENAI_MAX_TOKENS),
    messages: wireMessages,
    ...(tools.length ? { tools, tool_choice: toolChoice?.name ? { type: "function", function: { name: toolChoice.name } } : toolChoice || "auto" } : {}),
    stream: true,
    // Ask for the terminal usage chunk so token/cache accounting works.
    stream_options: { include_usage: true },
    // Kimi k3 rejects any temperature other than 1.
    temperature: normalizedProvider === "kimi" ? 1 : 0,
  };
  const requestedEffort = thinkingLevel === "off" ? "none" : resolveReasoningEffort(thinkingOptions(thinkingLevel));
  const reasoningEffort = isAstra63(model)
    ? clampModelEffort({ provider: "openai", model, effort: requestedEffort })
    : requestedEffort === "persistent" ? "medium" : requestedEffort;
  if (isAstra63(model)) {
    payload.max_completion_tokens = payload.max_tokens;
    delete payload.max_tokens;
    delete payload.temperature;
  }
  if (reasoningEffort) {
    // OpenAI-compatible gateways that support reasoning models accept this;
    // unknown fields are typically ignored by plain chat models.
    payload.reasoning_effort = reasoningEffort;
    if (thinkingLevel && normalizedProvider === "openai" && reasoningEffort !== "none") delete payload.temperature;
  }

  const headers = normalizedProvider === "kimi"
    ? buildKimiHeaders({ apiKey, stream: true })
    : { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) };
  Object.assign(headers, requestHeaders);

  const toolCallMap = new Map();
  const announcedToolNames = new Set();
  let responseText = "";
  let nextSyntheticIndex = 0;
  let lastSyntheticIndex = -1;
  let streamUsage = null;
  let finishReason;

  return runSseRequest({
    url,
    headers,
    payload,
    singleAttempt,
    signal,
    timeoutMs,
    onPhase,
    onRequest,
    requestObservation: { transport: "openai-chat", sessionId, requestScope, requestPurpose, strategyVersion, requestProfile: normalizedProvider === "kimi" ? "kimi-chat" : "" },
    onNonStream: (data) => {
      const choice = data?.choices?.[0];
      const message = choice?.message || {};
      const text = typeof message.content === "string" ? message.content : "";
      const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      const reasoning = message.reasoning_content ?? message.reasoning;
      if (typeof reasoning === "string" && reasoning) {
        onThinkingDelta?.(reasoning);
      }
      if (text && typeof onTextDelta === "function") {
        onTextDelta(text);
      }
      return {
        text,
        toolCalls,
        usage: readOpenAiUsage(data && data.usage),
        finishReason: choice?.finish_reason,
      };
    },
    onEvent: ({ data }) => {
      const chunk = parseJsonSafe(data, null);
      if (!chunk || typeof chunk !== "object") return;

      // The usage chunk carries empty choices, so read it before the
      // choice guard below; latest wins (it reports whole-turn totals).
      const chunkUsage = readOpenAiUsage(chunk.usage);
      if (chunkUsage) streamUsage = chunkUsage;

      const choice = chunk.choices && chunk.choices[0] ? chunk.choices[0] : null;
      if (!choice || typeof choice !== "object") return;
      if (typeof choice.finish_reason === "string") finishReason = choice.finish_reason;

      const delta = choice.delta && typeof choice.delta === "object" ? choice.delta : {};

      const reasoningChunk = typeof delta.reasoning_content === "string"
        ? delta.reasoning_content
        : (typeof delta.reasoning === "string" ? delta.reasoning : "");
      if (reasoningChunk) {
        emitPhase(onPhase, { type: "thinking_delta", text: reasoningChunk });
        if (typeof onThinkingDelta === "function") {
          onThinkingDelta(reasoningChunk);
        }
      }

      if (typeof delta.content === "string" && delta.content) {
        responseText += delta.content;
        emitPhase(onPhase, { type: "text_delta", text: delta.content });
        if (typeof onTextDelta === "function") {
          onTextDelta(delta.content);
        }
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const callPart of delta.tool_calls) {
          let index;
          if (Number.isFinite(callPart.index)) {
            index = callPart.index;
          } else if (typeof callPart.id === "string" && callPart.id) {
            // Provider omitted index: a chunk carrying an id starts a new
            // call, so give it its own synthetic index instead of
            // collapsing every call into slot 0.
            while (toolCallMap.has(nextSyntheticIndex)) nextSyntheticIndex += 1;
            index = nextSyntheticIndex;
            nextSyntheticIndex += 1;
            lastSyntheticIndex = index;
          } else if (lastSyntheticIndex >= 0) {
            // No index and no id: continuation of the latest synthetic call.
            index = lastSyntheticIndex;
          } else {
            index = 0;
          }
          const previous = toolCallMap.get(index) || {
            id: "",
            type: "function",
            function: {
              name: "",
              arguments: "",
            },
          };

          if (typeof callPart.id === "string" && callPart.id) previous.id = callPart.id;
          if (callPart.function && typeof callPart.function === "object") {
            if (typeof callPart.function.name === "string" && callPart.function.name) {
              previous.function.name = callPart.function.name;
            }
            if (typeof callPart.function.arguments === "string" && callPart.function.arguments) {
              previous.function.arguments += callPart.function.arguments;
            }
          }

          toolCallMap.set(index, previous);

          const toolName = previous.function.name;
          const announceKey = `${index}:${toolName}`;
          if (toolName && !announcedToolNames.has(announceKey)) {
            announcedToolNames.add(announceKey);
            emitPhase(onPhase, { type: "tool_request", name: toolName });
          }
        }
      }
    },
    onTail: (rawBuffer) => {
      if (!rawBuffer.trim()) return;
      const fallbackBlock = parseSseDataBlock(rawBuffer);
      if (fallbackBlock && fallbackBlock !== "[DONE]") {
        const chunk = parseJsonSafe(fallbackBlock, null);
        const tailUsage = readOpenAiUsage(chunk && chunk.usage);
        if (tailUsage) streamUsage = tailUsage;
        const choice = chunk && chunk.choices && chunk.choices[0] ? chunk.choices[0] : null;
        if (typeof choice?.finish_reason === "string") finishReason = choice.finish_reason;
        if (choice && choice.delta && typeof choice.delta.content === "string" && choice.delta.content) {
          responseText += choice.delta.content;
          if (typeof onTextDelta === "function") {
            onTextDelta(choice.delta.content);
          }
        }
      }
    },
    buildResult: () => ({
      text: responseText,
      toolCalls: Array.from(toolCallMap.entries())
        .sort((a, b) => a[0] - b[0])
        .map((entry) => entry[1]),
      usage: streamUsage,
      finishReason,
    }),
  });
}

function currentGrokClientVersion() {
  return resolveGrokClientVersion();
}

function isGrokCliProxyUrl(url = "") {
  try {
    return new URL(String(url || "")).hostname.toLowerCase() === "cli-chat-proxy.grok.com";
  } catch {
    return false;
  }
}

function currentKimiClientVersion() {
  try {
    return String(process.env.UFOO_KIMI_CLIENT_VERSION || require("../../../package.json").version || "dev").trim() || "dev";
  } catch {
    return "dev";
  }
}

function buildKimiHeaders({ apiKey = "", stream = true } = {}) {
  const version = currentKimiClientVersion();
  const headers = {
    "content-type": "application/json",
    "User-Agent": `ufoo/${version}`,
    "X-Msh-Platform": "ufoo",
    "X-Msh-Version": version,
    "X-Msh-Device-Name": os.hostname(),
    "X-Msh-Device-Model": `${process.platform} ${process.arch}`,
    "X-Msh-Device-Id": String(process.env.KIMI_DEVICE_ID || "ufoo-kimi-device").trim() || "ufoo-kimi-device",
    Accept: stream ? "text/event-stream" : "application/json",
  };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  return headers;
}

function buildResponsesHeaders({ provider = "", requestProfile = "", apiKey = "", sessionId = "", accountId = "", url = "" } = {}) {
  const normalizedProvider = normalizeProvider(provider);
  const headers = {
    "content-type": "application/json",
    Accept: "text/event-stream",
    Connection: "Keep-Alive",
  };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  if (requestProfile === "codex-subscription") {
    headers["User-Agent"] = resolveCodexUserAgent();
    headers.Originator = "codex-tui";
    headers["Session-Id"] = String(sessionId || randomUUID());
    if (accountId) headers["chatgpt-account-id"] = String(accountId);
  }

  if (normalizedProvider === "grok-build" || normalizedProvider === "xai") {
    const version = currentGrokClientVersion();
    if (sessionId) headers["x-grok-conv-id"] = String(sessionId);
    if (isGrokCliProxyUrl(url)) {
      headers["X-XAI-Token-Auth"] = "xai-grok-cli";
      headers["x-grok-client-version"] = version;
      headers["x-grok-client-identifier"] = "grok-shell";
      headers["x-authenticateresponse"] = "authenticate-response";
      headers["User-Agent"] = `xai-grok-workspace/${version}`;
    } else if (normalizedProvider === "grok-build") {
      // CLIProxyAPI selects the Grok Build route from this identity.
      headers["User-Agent"] = `grok-shell/${version}`;
    }
  }

  return headers;
}

async function runResponsesTurn({
  url = "",
  apiKey = "",
  requestHeaders = {},
  requestProfile = "",
  model = "",
  provider = "",
  thinkingLevel = "",
  systemPrompt = "",
  systemBlocks = null,
  messages = [],
  ephemeralTail = null,
  tools = [],
  toolChoice,
  maxOutputTokens = null,
  sessionId = "",
  accountId = "",
  onTextDelta = null,
  onThinkingDelta = null,
  onPhase = null,
  onRequest = null,
  requestScope = "",
  requestPurpose = "",
  singleAttempt = false,
  strategyVersion = 1,
  signal = null,
  timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
  deadlineMs,
} = {}) {
  const channel = requestProfile || resolveResponsesRequestProfile(url);
  const endpointKey = createHash("sha256").update(url).digest("hex");
  const responsesRequest = { model, channel, endpointKey };
  const requestedEffort = thinkingLevel === "off" ? "none" : resolveReasoningEffort(thinkingOptions(thinkingLevel));
  const auxiliary = requestPurpose && requestPurpose !== "foreground";
  const payload = buildResponsesPayload({
    model,
    instructions: systemPrompt,
    systemBlocks,
    messages,
    ephemeralTail,
    tools,
    toolChoice,
    maxOutputTokens: maxOutputTokens || resolveMaxTokens(DEFAULT_OPENAI_MAX_TOKENS),
    reasoningEffort: auxiliary && ["ultra", "persistent"].includes(requestedEffort) ? "medium" : requestedEffort,
    deadlineMs: deadlineMs || Date.now() + timeoutMs,
    provider: normalizeProvider(provider),
    requestProfile: channel,
    endpointKey,
    strategyVersion,
  });
  const headers = buildResponsesHeaders({ provider, requestProfile, apiKey, sessionId, accountId, url });
  Object.assign(headers, requestHeaders);
  if (requestProfile === "codex-subscription") delete payload.max_output_tokens;
  const frames = [];

  const consumeFrame = (frame = {}) => {
    const data = frame && frame.data && typeof frame.data === "object"
      ? frame.data
      : parseJsonSafe(frame && frame.data, null);
    if (!data || isResponsesKeepalive(frame && frame.event, data)) return false;
    frames.push({ event: String(frame.event || data.type || ""), data });

    let emittedOutput = false;
    const delta = responseEventDelta({ event: data.type || frame.event, data });
    if (delta.reasoning) {
      emittedOutput = true;
      emitPhase(onPhase, { type: "thinking_delta", text: delta.reasoning });
      if (typeof onThinkingDelta === "function") onThinkingDelta(delta.reasoning);
    }
    if (delta.text) {
      emittedOutput = true;
      emitPhase(onPhase, { type: "text_delta", text: delta.text });
      if (typeof onTextDelta === "function") onTextDelta(delta.text);
    }

    const item = data.item && typeof data.item === "object" ? data.item : null;
    if (
      item
      && item.type === "function_call"
      && item.name
      && (data.type === "response.output_item.added" || data.type === "response.output_item.done")
    ) {
      emittedOutput = true;
      emitPhase(onPhase, { type: "tool_request", name: String(item.name) });
    }
    return emittedOutput;
  };

  return runSseRequest({
    url,
    headers,
    payload,
    singleAttempt,
    signal,
    timeoutMs,
    onPhase,
    onRequest,
    requestObservation: { transport: "openai-responses", sessionId, requestScope, requestPurpose, strategyVersion, requestProfile: channel },
    onRetryReset: () => { frames.length = 0; },
    onNonStream: (data) => {
      const parsed = parseResponsesEvents([{ event: data && data.type ? data.type : "response", data }], {
        assumeCompleted: true,
      });
      if (parsed.error) {
        const err = new Error(parsed.error.message || "Responses error");
        if (parsed.error.code) err.code = parsed.error.code;
        if (parsed.error.type) err.errorType = parsed.error.type;
        if (parsed.error.param) err.param = parsed.error.param;
        throw err;
      }
      if (parsed.reasoning && typeof onThinkingDelta === "function") onThinkingDelta(parsed.reasoning);
      if (parsed.text && typeof onTextDelta === "function") onTextDelta(parsed.text);
      return {
        text: parsed.text,
        toolCalls: parsed.toolCalls,
        outputItems: parsed.outputItems,
        usage: parsed.usage,
        response: parsed.response,
        responseId: parsed.responseId,
        actualModel: parsed.response?.model,
        responsesRequest,
      };
    },
    onEvent: consumeFrame,
    onTail: (rawBuffer) => {
      if (!String(rawBuffer || "").trim()) return;
      const tail = parseResponsesSsePayload(rawBuffer);
      for (const data of tail.events || []) consumeFrame({ event: data.type, data });
    },
    buildResult: () => {
      const parsed = parseResponsesEvents(frames);
      if (parsed.error) {
        const retryableErrorCodes = new Set(["server_error", "rate_limit_exceeded", "overloaded", "service_unavailable"]);
        const code = parsed.error.code || parsed.error.type || "";
        const err = new Error(parsed.error.message || "Responses stream failed");
        if (code) err.code = code;
        if (parsed.error.type) err.errorType = parsed.error.type;
        if (parsed.error.param) err.param = parsed.error.param;
        if (retryableErrorCodes.has(parsed.error.code) || retryableErrorCodes.has(parsed.error.type)) {
          err.retryable = true;
        }
        throw err;
      }
      if (!parsed.terminal) {
        throw Object.assign(
          new Error("Responses stream ended before response.completed or response.incomplete"),
          { code: "premature_eof", retryable: true },
        );
      }
      return {
        text: parsed.text,
        toolCalls: parsed.toolCalls,
        outputItems: parsed.outputItems,
        usage: parsed.usage,
        response: parsed.response,
        responseId: parsed.responseId,
        actualModel: parsed.response?.model,
        responsesRequest,
        incompleteDetails: parsed.incompleteDetails,
      };
    },
  });
}

function normalizeAnthropicMessageContent(raw = []) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      if (item.type === "text") {
        return {
          type: "text",
          text: String(item.text || ""),
        };
      }
      if (item.type === "thinking") {
        return {
          type: "thinking",
          thinking: String(item.thinking || ""),
          signature: String(item.signature || ""),
        };
      }
      if (item.type === "tool_use") {
        return {
          type: "tool_use",
          id: String(item.id || ""),
          name: String(item.name || ""),
          input: item.input && typeof item.input === "object" && !Array.isArray(item.input)
            ? item.input
            : {},
        };
      }
      return null;
    })
    .filter(Boolean);
}

function extractAnthropicToolCalls(content = []) {
  return normalizeAnthropicMessageContent(content)
    .filter((item) => item.type === "tool_use")
    .map((item) => ({
      id: String(item.id || `tool_${randomUUID()}`),
      name: String(item.name || ""),
      args: item.input && typeof item.input === "object" && !Array.isArray(item.input)
        ? item.input
        : {},
    }));
}

async function runAnthropicTurn({
  url = "",
  apiKey = "",
  requestHeaders = {},
  model = "",
  thinkingLevel = "",
  systemPrompt = "",
  systemBlocks = null,
  messages = [],
  ephemeralTail = null,
  tools = [],
  toolChoice,
  maxOutputTokens = null,
  onTextDelta = null,
  onThinkingDelta = null,
  onPhase = null,
  onRequest = null,
  requestScope = "",
  requestPurpose = "",
  singleAttempt = false,
  strategyVersion = 1,
  sessionId = "",
  signal = null,
  timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
} = {}) {
  const payload = {
    model,
    max_tokens: maxOutputTokens || resolveMaxTokens(DEFAULT_ANTHROPIC_MAX_TOKENS),
    messages: messages.map(message => {
      if (!message.responsesContinuation && !message.durableUserPrompt) return message;
      const { responsesContinuation: _continuation, durableUserPrompt: _durable, ...clean } = message;
      const stableBoundary = Symbol.for("ufoo.stableHistoryBoundary");
      if (message[stableBoundary]) clean[stableBoundary] = true;
      return clean;
    }),
    ...(tools.length && toolChoice && toolChoice !== "auto" ? {
      tool_choice: toolChoice.name ? { type: "tool", name: toolChoice.name } : { type: toolChoice === "required" ? "any" : toolChoice },
    } : {}),
    tools: tools.map(({ function: spec, cache_control }) => ({
      name: spec.name, description: spec.description, input_schema: spec.parameters,
      ...((cache_control || spec.cache_control) ? { cache_control: cache_control || spec.cache_control } : {}),
    })),
    stream: true,
  };
  const isOpus55 = /^(?:claude-)?opus-5[.-]5(?:$|-)/i.test(model);
  const supportsAdaptiveThinking = /^(?:claude-)?(?:(?:opus|sonnet)-(?:4[.-][6789]|5(?:[.-]\d+)?)|haiku-5[.-]5)(?:$|-)/i.test(model);
  const { clampEffortForModel } = require("./modelCapabilities");
  const rawEffort = resolveReasoningEffort(thinkingOptions(thinkingLevel)) || "off";
  const clampedEffort = clampEffortForModel({ provider: "claude", model, effort: rawEffort });
  if (isOpus55) {
    // Opus 5.5 always uses adaptive thinking and rejects manual budgets.
    // Summaries keep its progress visible in the shared agent transcript.
    payload.thinking = { type: "adaptive", display: "summarized" };
    payload.output_config = {
      // This model cannot disable thinking; low is the smallest supported effort.
      effort: clampedEffort && clampedEffort !== "off" ? clampedEffort : "low",
    };
    if (payload.max_tokens < 4096) payload.max_tokens = 4096;
  } else if (supportsAdaptiveThinking && clampedEffort && clampedEffort !== "off") {
    payload.thinking = { type: "adaptive" };
    payload.output_config = {
      effort: clampedEffort,
    };
    if (payload.max_tokens < 2048) payload.max_tokens = 2048;
  }
  if (Array.isArray(systemBlocks) && systemBlocks.length > 0) {
    payload.system = systemBlocksToAnthropicPayload(systemBlocks);
  } else {
    const systemText = String(systemPrompt || "").trim();
    if (systemText) {
      payload.system = [
        {
          type: "text",
          text: systemText,
          cache_control: { ...ANTHROPIC_CACHE_CONTROL },
        },
      ];
    }
  }

  applyAnthropicCacheBreakpoints(payload);
  appendAnthropicEphemeralTail(payload, ephemeralTail);

  const channel = /^https:\/\/api\.anthropic\.com\/v1\/messages(?:$|[?#])/.test(url)
    ? (apiKey ? "anthropic-messages" : "claude-subscription") : "anthropic-compatible";
  const headers = {
    "content-type": "application/json",
    "anthropic-version": "2023-06-01",
  };
  if (apiKey) {
    headers["x-api-key"] = apiKey;
  }
  Object.assign(headers, requestHeaders);

  const blockMap = new Map();
  let responseText = "";
  let nextSyntheticBlockIndex = 0;
  let lastBlockIndex = -1;
  let turnUsage = null;
  let responseId;
  let actualModel;
  function consumeUsage(raw) {
    const usage = readAnthropicUsage(raw);
    if (!usage) return;
    turnUsage ||= usage;
    for (const [key, value] of Object.entries(usage)) {
      if (value !== null) turnUsage[key] = value;
    }
  }

  return runSseRequest({
    url,
    headers,
    payload,
    singleAttempt,
    signal,
    timeoutMs,
    onPhase,
    onRequest,
    requestObservation: { transport: "anthropic-messages", sessionId, requestScope, requestPurpose, strategyVersion, requestProfile: channel },
    onNonStream: (data) => {
      const content = normalizeAnthropicMessageContent(data && data.content);
      const text = content
        .filter((item) => item.type === "text")
        .map((item) => item.text)
        .join("");
      if (text && typeof onTextDelta === "function") {
        onTextDelta(text);
      }
      consumeUsage(data?.usage);
      responseId = data?.id;
      actualModel = data?.model;
      return {
        text,
        assistantContent: content,
        toolCalls: extractAnthropicToolCalls(content),
        usage: turnUsage,
        responseId,
        actualModel,
      };
    },
    onEvent: ({ event, data }) => {
      const payloadChunk = parseJsonSafe(data, null);
      if (!payloadChunk || typeof payloadChunk !== "object") return;

      if (event === "error") {
        const errMsg = payloadChunk.error && payloadChunk.error.message
          ? String(payloadChunk.error.message)
          : "anthropic stream error";
        throw new Error(errMsg);
      }

      if (event === "message_start") {
        consumeUsage(payloadChunk.message?.usage);
        responseId = payloadChunk.message?.id;
        actualModel = payloadChunk.message?.model;
        return;
      }

      if (event === "message_delta") {
        consumeUsage(payloadChunk.usage);
        return;
      }

      if (event === "content_block_start") {
        let index;
        if (Number.isFinite(payloadChunk.index)) {
          index = payloadChunk.index;
        } else {
          // Provider omitted index: each start opens a new block, so give
          // it its own synthetic index instead of collapsing every block
          // into slot 0.
          while (blockMap.has(nextSyntheticBlockIndex)) nextSyntheticBlockIndex += 1;
          index = nextSyntheticBlockIndex;
          nextSyntheticBlockIndex += 1;
        }
        lastBlockIndex = index;
        const contentBlock = payloadChunk.content_block && typeof payloadChunk.content_block === "object"
          ? payloadChunk.content_block
          : {};

        if (contentBlock.type === "text") {
          blockMap.set(index, {
            order: index,
            type: "text",
            text: String(contentBlock.text || ""),
          });
        } else if (contentBlock.type === "thinking") {
          blockMap.set(index, {
            order: index,
            type: "thinking",
            text: String(contentBlock.thinking || ""),
            signature: String(contentBlock.signature || ""),
          });
        } else if (contentBlock.type === "tool_use") {
          blockMap.set(index, {
            order: index,
            type: "tool_use",
            id: String(contentBlock.id || ""),
            name: String(contentBlock.name || ""),
            input: contentBlock.input && typeof contentBlock.input === "object" && !Array.isArray(contentBlock.input)
              ? { ...contentBlock.input }
              : {},
            inputJson: "",
          });
          const toolName = String(contentBlock.name || "");
          if (toolName) {
            emitPhase(onPhase, { type: "tool_request", name: toolName });
          }
        }
        return;
      }

      if (event === "content_block_delta") {
        let index;
        if (Number.isFinite(payloadChunk.index)) {
          index = payloadChunk.index;
        } else if (lastBlockIndex >= 0) {
          // No index: continuation of the most recently started block.
          index = lastBlockIndex;
        } else {
          index = 0;
        }
        const delta = payloadChunk.delta && typeof payloadChunk.delta === "object"
          ? payloadChunk.delta
          : {};
        const current = blockMap.get(index) || { order: index, type: "text", text: "" };

        if (delta.type === "text_delta") {
          const deltaText = String(delta.text || "");
          current.type = "text";
          current.text = `${String(current.text || "")}${deltaText}`;
          blockMap.set(index, current);
          if (deltaText) {
            responseText += deltaText;
            emitPhase(onPhase, { type: "text_delta", text: deltaText });
            if (typeof onTextDelta === "function") {
              onTextDelta(deltaText);
            }
          }
          return;
        }

        if (delta.type === "thinking_delta") {
          const deltaText = String(delta.thinking || "");
          current.type = "thinking";
          current.text = `${String(current.text || "")}${deltaText}`;
          blockMap.set(index, current);
          if (deltaText) {
            emitPhase(onPhase, { type: "thinking_delta", text: deltaText });
            if (typeof onThinkingDelta === "function") {
              onThinkingDelta(deltaText);
            }
          }
          return;
        }

        if (delta.type === "signature_delta") {
          // Signed thinking blocks must be replayed verbatim on later turns
          // (tool-use continuation contract), so accumulate the signature
          // alongside the thinking text.
          current.type = "thinking";
          current.signature = `${String(current.signature || "")}${String(delta.signature || "")}`;
          blockMap.set(index, current);
          return;
        }

        if (delta.type === "input_json_delta") {
          current.type = "tool_use";
          current.inputJson = `${String(current.inputJson || "")}${String(delta.partial_json || "")}`;
          blockMap.set(index, current);
          return;
        }
      }
    },
    buildResult: () => {
      const assistantContent = Array.from(blockMap.values())
        .sort((a, b) => a.order - b.order)
        .map((item) => {
          if (item.type === "thinking") {
            // Kept (with signature) so tool-use continuation turns can
            // replay the thinking blocks the API requires.
            return {
              type: "thinking",
              thinking: String(item.text || ""),
              signature: String(item.signature || ""),
            };
          }

          if (item.type === "text") {
            return {
              type: "text",
              text: String(item.text || ""),
            };
          }

          const inputFromDelta = normalizeToolCallArgs(item.inputJson || "");
          const mergedInput = {
            ...(item.input && typeof item.input === "object" ? item.input : {}),
            ...(inputFromDelta && typeof inputFromDelta === "object" ? inputFromDelta : {}),
          };
          return {
            type: "tool_use",
            id: String(item.id || `tool_${randomUUID()}`),
            name: String(item.name || ""),
            input: mergedInput,
          };
        });

      if (!responseText) {
        responseText = assistantContent
          .filter((item) => item.type === "text")
          .map((item) => item.text)
          .join("");
      }

      return {
        text: responseText,
        assistantContent,
        toolCalls: extractAnthropicToolCalls(assistantContent),
        usage: turnUsage,
        responseId,
        actualModel,
      };
    },
  });
}

const {
  createOpenAiChatTransport,
  createOpenAiResponsesTransport,
  createAnthropicMessagesTransport,
  createAntigravityTransport,
} = require("./transports");

// Transport descriptors: wire-format only. Plan Mode / leases / policy live in the loop.
const TRANSPORTS = {
  "openai-chat": createOpenAiChatTransport({
    resolveUrl: resolveCompletionUrl,
    runTurn: runOpenAiLikeTurn,
    normalizeToolName: (name) => String(name || "").trim().toLowerCase(),
    normalizeToolCallArgs,
    toJsonString,
    clipText,
  }),
  "openai-responses": createOpenAiResponsesTransport({
    resolveUrl: resolveResponsesUrl,
    runTurn: runResponsesTurn,
    normalizeToolName: (name) => String(name || "").trim().toLowerCase(),
    normalizeToolCallArgs,
    toJsonString,
    clipText,
  }),
  "anthropic-messages": createAnthropicMessagesTransport({
    resolveUrl: resolveAnthropicMessagesUrl,
    runTurn: runAnthropicTurn,
    toJsonString,
    clipText,
  }),
  antigravity: createAntigravityTransport({ runSseRequest, parseSseEventBlock, toJsonString, clipText }),
};

module.exports = {
  getNativeTransport: (name) => TRANSPORTS[name] || TRANSPORTS["openai-chat"],
  buildResponsesHeaders, getNativeSseDispatcher,
  createNativeSseDispatcher, resolveReasoningEffort,
  normalizeTimeoutMs, createUsageTotals, cloneMessageList,
};
