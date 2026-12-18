"use strict";

const { randomUUID } = require("crypto");
const { clampEffortForModel } = require("../modelCapabilities");
const {
  responsesRequestToUpstream,
  responsesToolsToOpenAi,
  resolveEffectiveToolsAndChoice,
  resolveConstrainedMaxTokens,
  normalizeUpstreamToolCalls,
  extractEffortFromResponses,
  normalizeUsageNumbers,
  classifyProxyError,
} = require("./messageBridge");

function writeSse(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * Handle an incoming OpenAI Responses API request (`POST /v1/responses`)
 * and bridge it onto any ufoo upstream transport (Anthropic Messages, AGY, OpenAI Chat, etc.).
 */
async function handleResponsesRequest({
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
    const rawEffort = extractEffortFromResponses(body);
    const thinkingLevel = rawEffort
      ? clampEffortForModel({ provider: targetProvider, model: effectiveModel, requestProfile: resolved.requestProfile, effort: rawEffort })
      : "";

    const { systemPrompt, messages } = responsesRequestToUpstream(body, transportName);
    const { tools, toolChoice } = resolveEffectiveToolsAndChoice({
      tools: responsesToolsToOpenAi(body.tools),
      toolChoice: body.tool_choice,
    });
    const maxOutputTokens = resolveConstrainedMaxTokens({
      requestedMaxTokens: body.max_output_tokens,
      thinkingLevel,
    });
    const responseId = `resp_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    const createdAt = Math.floor(Date.now() / 1000);

    if (stream) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      writeSse(res, "response.created", {
        type: "response.created",
        response: {
          id: responseId,
          object: "response",
          created_at: createdAt,
          status: "in_progress",
          model: effectiveModel,
          output: [],
        },
      });
    }

    let outputIndex = 0;
    const outputItems = [];
    let reasoningItemId = "";
    let reasoningText = "";
    let messageItemId = "";
    let messageText = "";
    let streamedText = false;

    const closeReasoning = (itemStatus = "completed") => {
      if (!reasoningItemId) return;
      const item = {
        id: reasoningItemId,
        type: "reasoning",
        status: itemStatus,
        summary: reasoningText ? [{ type: "summary_text", text: reasoningText }] : [],
      };
      outputItems.push(item);
      if (stream) {
        writeSse(res, "response.reasoning_summary_text.done", {
          type: "response.reasoning_summary_text.done",
          item_id: reasoningItemId,
          output_index: outputIndex,
          summary_index: 0,
          text: reasoningText,
        });
        writeSse(res, "response.output_item.done", {
          type: "response.output_item.done",
          output_index: outputIndex,
          item,
        });
      }
      outputIndex += 1;
      reasoningItemId = "";
    };

    const closeMessage = (itemStatus = "completed") => {
      if (!messageItemId) return;
      const item = {
        id: messageItemId,
        type: "message",
        role: "assistant",
        status: itemStatus,
        content: [{ type: "output_text", text: messageText, annotations: [] }],
      };
      outputItems.push(item);
      if (stream) {
        writeSse(res, "response.output_text.done", {
          type: "response.output_text.done",
          item_id: messageItemId,
          output_index: outputIndex,
          content_index: 0,
          text: messageText,
        });
        writeSse(res, "response.content_part.done", {
          type: "response.content_part.done",
          item_id: messageItemId,
          output_index: outputIndex,
          content_index: 0,
          part: { type: "output_text", text: messageText, annotations: [] },
        });
        writeSse(res, "response.output_item.done", {
          type: "response.output_item.done",
          output_index: outputIndex,
          item,
        });
      }
      outputIndex += 1;
      messageItemId = "";
    };

    const ensureReasoning = () => {
      if (reasoningItemId) return;
      closeMessage();
      reasoningItemId = `rs_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      if (stream) {
        writeSse(res, "response.output_item.added", {
          type: "response.output_item.added",
          output_index: outputIndex,
          item: { id: reasoningItemId, type: "reasoning", status: "in_progress", summary: [] },
        });
      }
    };

    const ensureMessage = () => {
      if (messageItemId) return;
      closeReasoning();
      messageItemId = `msg_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      if (stream) {
        writeSse(res, "response.output_item.added", {
          type: "response.output_item.added",
          output_index: outputIndex,
          item: { id: messageItemId, type: "message", role: "assistant", status: "in_progress", content: [] },
        });
        writeSse(res, "response.content_part.added", {
          type: "response.content_part.added",
          item_id: messageItemId,
          output_index: outputIndex,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        });
      }
    };

    let turnResult;
    try {
      turnResult = await transport.runTurn({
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
        sessionId: `proxy-resp-${randomUUID().slice(0, 12)}`,
        signal: controller.signal,
        onThinkingDelta(chunk) {
          const text = String(chunk || "");
          if (!text) return;
          ensureReasoning();
          reasoningText += text;
          if (stream) {
            writeSse(res, "response.reasoning_summary_text.delta", {
              type: "response.reasoning_summary_text.delta",
              item_id: reasoningItemId,
              output_index: outputIndex,
              summary_index: 0,
              delta: text,
            });
          }
        },
        onTextDelta(chunk) {
          const text = String(chunk || "");
          if (!text) return;
          streamedText = true;
          ensureMessage();
          messageText += text;
          if (stream) {
            writeSse(res, "response.output_text.delta", {
              type: "response.output_text.delta",
              item_id: messageItemId,
              output_index: outputIndex,
              content_index: 0,
              delta: text,
            });
          }
        },
      });
    } catch (streamError) {
      if (stream && res.headersSent) {
        closeReasoning("incomplete");
        closeMessage("incomplete");
        const info = classifyProxyError(streamError);
        writeSse(res, "response.failed", {
          type: "response.failed",
          response: {
            id: responseId,
            object: "response",
            created_at: createdAt,
            status: "failed",
            model: effectiveModel,
            output: outputItems,
            error: { code: info.openaiCode, message: info.message },
          },
        });
        if (!res.writableEnded) res.end();
        return;
      }
      throw streamError;
    }

    if (!streamedText && turnResult?.text) {
      ensureMessage();
      messageText = String(turnResult.text);
      if (stream) {
        writeSse(res, "response.output_text.delta", {
          type: "response.output_text.delta",
          item_id: messageItemId,
          output_index: outputIndex,
          content_index: 0,
          delta: messageText,
        });
      }
    }

    closeReasoning();
    closeMessage();

    const toolCalls = normalizeUpstreamToolCalls(
      typeof transport.getToolCalls === "function" ? transport.getToolCalls(turnResult) : turnResult?.toolCalls
    );
    const customTools = new Set((body.tools || []).filter(tool => tool.type === "custom").map(tool => tool.name));
    for (const tc of toolCalls) {
      const custom = customTools.has(tc.name);
      const field = custom ? "input" : "arguments";
      const value = custom ? tc.args.input : tc.argsJson;
      const event = custom ? "response.custom_tool_call_input" : "response.function_call_arguments";
      const itemId = `fc_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const item = {
        id: itemId,
        type: custom ? "custom_tool_call" : "function_call",
        call_id: tc.id,
        name: tc.name,
        [field]: value,
        status: "completed",
      };
      outputItems.push(item);
      if (stream) {
        writeSse(res, "response.output_item.added", {
          type: "response.output_item.added",
          output_index: outputIndex,
          item: { ...item, [field]: "", status: "in_progress" },
        });
        writeSse(res, `${event}.delta`, {
          type: `${event}.delta`,
          item_id: itemId,
          output_index: outputIndex,
          delta: value,
        });
        writeSse(res, `${event}.done`, {
          type: `${event}.done`,
          item_id: itemId,
          output_index: outputIndex,
          [field]: value,
        });
        writeSse(res, "response.output_item.done", {
          type: "response.output_item.done",
          output_index: outputIndex,
          item,
        });
      }
      outputIndex += 1;
    }

    const usage = normalizeUsageNumbers(turnResult?.usage);
    const completedResponse = {
      id: responseId,
      object: "response",
      created_at: createdAt,
      status: "completed",
      model: effectiveModel,
      output: outputItems,
      usage: {
        input_tokens: usage.input,
        output_tokens: usage.output,
        total_tokens: usage.input + usage.output,
        ...(usage.cacheRead ? { input_tokens_details: { cached_tokens: usage.cacheRead } } : {}),
      },
    };

    if (stream) {
      writeSse(res, "response.completed", {
        type: "response.completed",
        response: completedResponse,
      });
      if (!res.writableEnded) res.end();
      return;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(completedResponse));
  } catch (error) {
    const info = classifyProxyError(error);
    if (res.headersSent) {
      if (stream) {
        writeSse(res, "response.failed", {
          type: "response.failed",
          response: { status: "failed", error: { code: info.openaiCode, message: info.message } },
        });
      }
      if (!res.writableEnded) res.end();
    } else {
      res.writeHead(info.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: info.message, type: info.openaiCode } }));
    }
  } finally {
    res.off("close", onClose);
  }
}

module.exports = { handleResponsesRequest };
