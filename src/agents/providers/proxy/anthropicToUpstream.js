"use strict";

const { randomUUID } = require("crypto");
const { clampEffortForModel } = require("../modelCapabilities");
const {
  anthropicRequestToUpstream,
  anthropicToolsToOpenAi,
  resolveEffectiveToolsAndChoice,
  resolveConstrainedMaxTokens,
  normalizeUpstreamToolCalls,
  extractEffortFromAnthropic,
  toAnthropicUsage,
  classifyProxyError,
} = require("./messageBridge");

function writeSse(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * Handle an incoming Anthropic Messages API request (`POST /v1/messages`)
 * and bridge it onto any ufoo upstream transport (Codex Responses, AGY, OpenAI Chat, etc.).
 */
async function handleAnthropicMessages({
  req,
  res,
  body = {},
  targetProvider = "",
  projectRoot = process.cwd(),
  resolveUpstream,
  getTransport,
} = {}) {
  const requestedModel = String(body.model || "").trim();
  const stream = body.stream === true;
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort("client_disconnected");
  };
  res.on("close", onClose);
  if (res.destroyed) onClose();

  try {
    const resolved = await resolveUpstream({
      projectRoot,
      provider: targetProvider,
      model: requestedModel,
    });
    const transportName = resolved.transport === "codex-responses" ? "openai-responses" : resolved.transport;
    const transport = getTransport(transportName);
    const url = typeof transport.resolveUrl === "function"
      ? transport.resolveUrl(resolved.baseUrl)
      : resolved.baseUrl;
    const effectiveModel = resolved.model || requestedModel;
    const rawEffort = extractEffortFromAnthropic(body);
    const thinkingLevel = rawEffort
      ? clampEffortForModel({ provider: targetProvider, model: effectiveModel, requestProfile: resolved.requestProfile, effort: rawEffort })
      : "";

    const { systemPrompt, messages } = anthropicRequestToUpstream(body, transportName);
    const { tools, toolChoice } = resolveEffectiveToolsAndChoice({
      tools: anthropicToolsToOpenAi(body.tools),
      toolChoice: body.tool_choice,
    });
    const maxOutputTokens = resolveConstrainedMaxTokens({
      requestedMaxTokens: body.max_tokens,
      thinkingLevel,
      thinkingBudget: body?.thinking?.budget_tokens,
    });
    const messageId = `msg_${randomUUID().replace(/-/g, "").slice(0, 24)}`;

    if (stream) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      writeSse(res, "message_start", {
        type: "message_start",
        message: {
          id: messageId,
          type: "message",
          role: "assistant",
          model: effectiveModel,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      });
    }

    let blockIndex = 0;
    let activeBlockType = "";
    let streamedText = false;
    let thinkingBuffer = "";
    let textBuffer = "";

    const closeActiveBlock = () => {
      if (!activeBlockType) return;
      if (stream) {
        writeSse(res, "content_block_stop", { type: "content_block_stop", index: blockIndex });
      }
      blockIndex += 1;
      activeBlockType = "";
    };

    const ensureBlock = (type) => {
      if (activeBlockType === type) return;
      closeActiveBlock();
      activeBlockType = type;
      if (stream) {
        writeSse(res, "content_block_start", {
          type: "content_block_start",
          index: blockIndex,
          content_block: type === "thinking"
            ? { type: "thinking", thinking: "" }
            : { type: "text", text: "" },
        });
      }
    };

    try {
      const turnResult = await transport.runTurn({
        url,
        apiKey: resolved.auth?.apiKey || "",
        model: effectiveModel,
        provider: resolved.provider === "claude" ? "anthropic" : resolved.provider,
        accountId: resolved.requestProfile === "codex-subscription" ? (resolved.credential?.accountId || "") : "",
        requestHeaders: resolved.auth?.headers || {},
        requestProfile: resolved.requestProfile || "",
        thinkingLevel,
        systemPrompt,
        messages,
        tools,
        toolChoice,
        maxOutputTokens,
        sessionId: `proxy-anth-${randomUUID().slice(0, 12)}`,
        signal: controller.signal,
        onThinkingDelta(chunk) {
          const text = String(chunk || "");
          if (!text) return;
          thinkingBuffer += text;
          if (stream) {
            ensureBlock("thinking");
            writeSse(res, "content_block_delta", {
              type: "content_block_delta",
              index: blockIndex,
              delta: { type: "thinking_delta", thinking: text },
            });
          }
        },
        onTextDelta(chunk) {
          const text = String(chunk || "");
          if (!text) return;
          streamedText = true;
          textBuffer += text;
          if (stream) {
            ensureBlock("text");
            writeSse(res, "content_block_delta", {
              type: "content_block_delta",
              index: blockIndex,
              delta: { type: "text_delta", text },
            });
          }
        },
      });

      if (!streamedText && turnResult?.text) {
        textBuffer = String(turnResult.text);
        if (stream) {
          ensureBlock("text");
          writeSse(res, "content_block_delta", {
            type: "content_block_delta",
            index: blockIndex,
            delta: { type: "text_delta", text: textBuffer },
          });
        }
      }

      const toolCalls = normalizeUpstreamToolCalls(
        typeof transport.getToolCalls === "function" ? transport.getToolCalls(turnResult) : turnResult?.toolCalls
      );
      const anthropicUsage = toAnthropicUsage(turnResult?.usage);
      const stopReason = toolCalls.length > 0 ? "tool_use" : "end_turn";

      if (stream) {
        closeActiveBlock();
        for (const tc of toolCalls) {
          writeSse(res, "content_block_start", {
            type: "content_block_start",
            index: blockIndex,
            content_block: { type: "tool_use", id: tc.id, name: tc.name, input: {} },
          });
          writeSse(res, "content_block_delta", {
            type: "content_block_delta",
            index: blockIndex,
            delta: { type: "input_json_delta", partial_json: tc.argsJson },
          });
          writeSse(res, "content_block_stop", { type: "content_block_stop", index: blockIndex });
          blockIndex += 1;
        }
        writeSse(res, "message_delta", {
          type: "message_delta",
          delta: { stop_reason: stopReason, stop_sequence: null },
          usage: anthropicUsage,
        });
        writeSse(res, "message_stop", { type: "message_stop" });
        if (!res.writableEnded) res.end();
        return;
      }

      const content = [];
      if (thinkingBuffer) content.push({ type: "thinking", thinking: thinkingBuffer });
      if (textBuffer) content.push({ type: "text", text: textBuffer });
      for (const tc of toolCalls) {
        content.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.args });
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: messageId,
        type: "message",
        role: "assistant",
        model: effectiveModel,
        content,
        stop_reason: stopReason,
        stop_sequence: null,
        usage: anthropicUsage,
      }));
    } catch (streamError) {
      if (stream && res.headersSent) {
        closeActiveBlock();
      }
      throw streamError;
    }
  } catch (error) {
    const info = classifyProxyError(error);
    if (res.headersSent) {
      if (stream) {
        writeSse(res, "error", { type: "error", error: { type: info.anthropicType, message: info.message } });
      }
      if (!res.writableEnded) res.end();
    } else {
      res.writeHead(info.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: info.anthropicType, message: info.message } }));
    }
  } finally {
    res.off("close", onClose);
  }
}

module.exports = { handleAnthropicMessages };
