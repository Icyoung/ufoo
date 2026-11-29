"use strict";

const { randomUUID } = require("crypto");
const { normalizeThinkingLevel } = require("../thinkingLevels");

const ANTHROPIC_BLOCK_TRANSPORTS = new Set(["anthropic-messages", "antigravity"]);

function usesAnthropicBlockMessages(transportName = "") {
  return ANTHROPIC_BLOCK_TRANSPORTS.has(String(transportName || "").trim().toLowerCase());
}

function extractSystemText(system) {
  if (typeof system === "string") return system.trim();
  if (Array.isArray(system)) {
    return system
      .map((block) => (block && typeof block === "object" ? String(block.text || "") : String(block || "")))
      .filter(Boolean)
      .join("\n\n")
      .trim();
  }
  return "";
}

function parseJsonArgs(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // fall through
    }
    return { input: raw };
  }
  return {};
}

function stringifyToolOutput(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && typeof item.text === "string") return item.text;
        return JSON.stringify(item);
      })
      .join("\n");
  }
  if (value && typeof value === "object") return JSON.stringify(value);
  return String(value ?? "");
}

function dataUrlToAnthropicImage(url = "") {
  const match = String(url || "").match(/^data:([^;]+);base64,(.+)$/i);
  if (!match) return null;
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: match[1],
      data: match[2],
    },
  };
}

function anthropicImageToOpenAiPart(block) {
  if (!block || block.type !== "image" || !block.source) return null;
  if (block.source.type === "base64" && block.source.data && block.source.media_type) {
    return {
      type: "image_url",
      image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` },
    };
  }
  if (block.source.type === "url" && block.source.url) {
    return { type: "image_url", image_url: { url: block.source.url } };
  }
  return null;
}

/**
 * Convert an incoming Anthropic Messages request into the message list
 * expected by `targetTransport` (`openai-chat`/`openai-responses` vs `anthropic-messages`/`antigravity`).
 */
function anthropicRequestToUpstream(body = {}, targetTransport = "openai-responses") {
  const systemPrompt = extractSystemText(body.system);
  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  const blockStyle = usesAnthropicBlockMessages(targetTransport);

  if (blockStyle) {
    const messages = [];
    for (const msg of rawMessages) {
      if (!msg || !msg.role) continue;
      const role = msg.role === "assistant" ? "assistant" : "user";
      if (typeof msg.content === "string") {
        messages.push({ role, content: [{ type: "text", text: msg.content }] });
        continue;
      }
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      const clean = [];
      for (const block of blocks) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "thinking" || block.type === "redacted_thinking") {
          if (targetTransport === "anthropic-messages") clean.push(block);
          continue;
        }
        if (block.type === "text") {
          clean.push({ type: "text", text: String(block.text || "") });
        } else if (block.type === "image") {
          clean.push(block);
        } else if (block.type === "tool_use") {
          clean.push({
            type: "tool_use",
            id: String(block.id || `toolu_${randomUUID().slice(0, 12)}`),
            name: String(block.name || ""),
            input: parseJsonArgs(block.input),
          });
        } else if (block.type === "tool_result") {
          clean.push({
            type: "tool_result",
            tool_use_id: String(block.tool_use_id || ""),
            content: Array.isArray(block.content)
              ? block.content
              : [{ type: "text", text: stringifyToolOutput(block.content) }],
            ...(block.is_error ? { is_error: true } : {}),
          });
        }
      }
      if (clean.length > 0) messages.push({ role, content: clean });
    }
    return { systemPrompt, messages };
  }

  // OpenAI Chat / OpenAI Responses message list.
  const messages = [];
  if (systemPrompt && targetTransport === "openai-chat") {
    messages.push({ role: "system", content: systemPrompt });
  }
  for (const msg of rawMessages) {
    if (!msg || !msg.role) continue;
    const role = msg.role === "assistant" ? "assistant" : "user";
    if (typeof msg.content === "string") {
      messages.push({ role, content: msg.content });
      continue;
    }
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    if (role === "assistant") {
      const texts = [];
      const toolCalls = [];
      for (const block of blocks) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "text" && block.text) texts.push(String(block.text));
        else if (block.type === "tool_use") {
          toolCalls.push({
            id: String(block.id || `call_${randomUUID().slice(0, 12)}`),
            type: "function",
            function: {
              name: String(block.name || ""),
              arguments: JSON.stringify(parseJsonArgs(block.input)),
            },
          });
        }
      }
      if (texts.length || toolCalls.length) {
        messages.push({
          role: "assistant",
          content: texts.join("\n") || null,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        });
      }
      continue;
    }

    // User message may contain tool_result blocks plus regular text/image parts.
    const toolResults = [];
    const userParts = [];
    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "tool_result") {
        toolResults.push({
          role: "tool",
          tool_call_id: String(block.tool_use_id || ""),
          content: stringifyToolOutput(block.content),
        });
      } else if (block.type === "text" && block.text) {
        userParts.push({ type: "text", text: String(block.text) });
      } else if (block.type === "image") {
        const img = anthropicImageToOpenAiPart(block);
        if (img) userParts.push(img);
      }
    }
    for (const tr of toolResults) messages.push(tr);
    if (userParts.length === 1 && userParts[0].type === "text") {
      messages.push({ role: "user", content: userParts[0].text });
    } else if (userParts.length > 0) {
      messages.push({ role: "user", content: userParts });
    }
  }
  return { systemPrompt, messages };
}

/**
 * Convert an incoming OpenAI Responses API request into the message list
 * expected by `targetTransport` (`anthropic-messages`/`antigravity` vs `openai-chat`/`openai-responses`).
 */
function responsesRequestToUpstream(body = {}, targetTransport = "anthropic-messages") {
  const systemParts = [];
  if (typeof body.instructions === "string" && body.instructions.trim()) {
    systemParts.push(body.instructions.trim());
  }
  const rawInput = typeof body.input === "string"
    ? [{ type: "message", role: "user", content: body.input }]
    : (Array.isArray(body.input) ? body.input : []);
  const blockStyle = usesAnthropicBlockMessages(targetTransport);

  const normalizeItems = [];
  for (const item of rawInput) {
    if (!item || typeof item !== "object") continue;
    const itemType = String(item.type || (item.role ? "message" : "")).toLowerCase();
    if (itemType === "reasoning") continue;
    if (itemType === "message") {
      const role = String(item.role || "user").toLowerCase();
      if (role === "system" || role === "developer") {
        const text = typeof item.content === "string"
          ? item.content
          : Array.isArray(item.content)
            ? item.content.map((p) => (p && typeof p === "object" ? String(p.text || "") : String(p || ""))).filter(Boolean).join("\n")
            : "";
        if (text.trim()) systemParts.push(text.trim());
        continue;
      }
      normalizeItems.push({ kind: "message", role: role === "assistant" ? "assistant" : "user", content: item.content });
    } else if (itemType === "function_call" || itemType === "custom_tool_call") {
      normalizeItems.push({
        kind: "tool_call",
        id: String(item.call_id || item.id || `call_${randomUUID().slice(0, 12)}`),
        name: String(item.name || ""),
        args: itemType === "custom_tool_call" ? { input: item.input } : parseJsonArgs(item.arguments),
      });
    } else if (itemType === "function_call_output" || itemType === "custom_tool_call_output") {
      normalizeItems.push({
        kind: "tool_result",
        id: String(item.call_id || item.id || ""),
        output: stringifyToolOutput(item.output),
      });
    }
  }

  const systemPrompt = systemParts.join("\n\n").trim();

  if (blockStyle) {
    const messages = [];
    const pushMessage = (role, blocks) => {
      if (!blocks.length) return;
      const prev = messages.at(-1);
      if (prev && prev.role === role && Array.isArray(prev.content)) {
        prev.content.push(...blocks);
      } else {
        messages.push({ role, content: blocks });
      }
    };

    for (const entry of normalizeItems) {
      if (entry.kind === "message") {
        const blocks = [];
        if (typeof entry.content === "string") {
          if (entry.content) blocks.push({ type: "text", text: entry.content });
        } else if (Array.isArray(entry.content)) {
          for (const part of entry.content) {
            if (!part) continue;
            if (typeof part === "string") {
              blocks.push({ type: "text", text: part });
            } else if (["input_text", "output_text", "text"].includes(part.type) && part.text) {
              blocks.push({ type: "text", text: String(part.text) });
            } else if (part.type === "input_image" && part.image_url) {
              const url = typeof part.image_url === "string" ? part.image_url : part.image_url.url;
              const img = dataUrlToAnthropicImage(url);
              if (img) blocks.push(img);
            }
          }
        }
        pushMessage(entry.role, blocks);
      } else if (entry.kind === "tool_call") {
        pushMessage("assistant", [{
          type: "tool_use",
          id: entry.id,
          name: entry.name,
          input: entry.args,
        }]);
      } else if (entry.kind === "tool_result") {
        pushMessage("user", [{
          type: "tool_result",
          tool_use_id: entry.id,
          content: [{ type: "text", text: entry.output }],
        }]);
      }
    }
    return { systemPrompt, messages };
  }

  // OpenAI Chat / OpenAI Responses style.
  const messages = [];
  if (systemPrompt && targetTransport === "openai-chat") {
    messages.push({ role: "system", content: systemPrompt });
  }
  for (const entry of normalizeItems) {
    if (entry.kind === "message") {
      if (typeof entry.content === "string") {
        messages.push({ role: entry.role, content: entry.content });
      } else if (Array.isArray(entry.content)) {
        const parts = [];
        for (const part of entry.content) {
          if (!part) continue;
          if (typeof part === "string") parts.push({ type: "text", text: part });
          else if (["input_text", "output_text", "text"].includes(part.type) && part.text) {
            parts.push({ type: "text", text: String(part.text) });
          } else if (part.type === "input_image" && part.image_url) {
            const url = typeof part.image_url === "string" ? part.image_url : part.image_url.url;
            if (url) parts.push({ type: "image_url", image_url: { url } });
          }
        }
        if (parts.length === 1 && parts[0].type === "text") {
          messages.push({ role: entry.role, content: parts[0].text });
        } else if (parts.length > 0) {
          messages.push({ role: entry.role, content: parts });
        }
      }
    } else if (entry.kind === "tool_call") {
      const tc = {
        id: entry.id,
        type: "function",
        function: { name: entry.name, arguments: JSON.stringify(entry.args) },
      };
      const prev = messages.at(-1);
      if (prev && prev.role === "assistant" && Array.isArray(prev.tool_calls)) {
        prev.tool_calls.push(tc);
      } else {
        messages.push({ role: "assistant", content: null, tool_calls: [tc] });
      }
    } else if (entry.kind === "tool_result") {
      messages.push({ role: "tool", tool_call_id: entry.id, content: entry.output });
    }
  }
  return { systemPrompt, messages };
}

function anthropicToolsToOpenAi(tools = []) {
  if (!Array.isArray(tools)) return [];
  const out = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    if (!tool.name || !tool.input_schema) continue;
    out.push({
      type: "function",
      function: {
        name: String(tool.name),
        description: String(tool.description || ""),
        parameters: tool.input_schema && typeof tool.input_schema === "object"
          ? tool.input_schema
          : { type: "object", properties: {} },
      },
    });
  }
  return out;
}

function responsesToolsToOpenAi(tools = []) {
  if (!Array.isArray(tools)) return [];
  const out = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    if (tool.type === "function") {
      const fn = tool.function && typeof tool.function === "object" ? tool.function : tool;
      if (!fn.name) continue;
      out.push({
        type: "function",
        function: {
          name: String(fn.name),
          description: String(fn.description || ""),
          parameters: fn.parameters && typeof fn.parameters === "object"
            ? fn.parameters
            : { type: "object", properties: {} },
        },
      });
    } else if (tool.type === "custom" && tool.name) {
      out.push({
        type: "function",
        function: {
          name: String(tool.name),
          description: String(tool.description || ""),
          parameters: {
            type: "object",
            properties: {
              input: { type: "string", description: "Tool input payload" },
            },
            required: ["input"],
          },
        },
      });
    }
  }
  return out;
}

function normalizeUpstreamToolCalls(rawCalls = []) {
  if (!Array.isArray(rawCalls)) return [];
  const out = [];
  for (const call of rawCalls) {
    if (!call || typeof call !== "object") continue;
    if (call.function && typeof call.function === "object") {
      const name = String(call.function.name || "").trim();
      if (!name) continue;
      const args = parseJsonArgs(call.function.arguments);
      out.push({
        id: String(call.id || `call_${randomUUID().slice(0, 12)}`),
        name,
        args,
        argsJson: typeof call.function.arguments === "string" && call.function.arguments.trim()
          ? call.function.arguments
          : JSON.stringify(args),
      });
      continue;
    }
    const name = String(call.name || "").trim();
    if (!name) continue;
    const args = parseJsonArgs(call.input ?? call.args);
    out.push({
      id: String(call.id || `call_${randomUUID().slice(0, 12)}`),
      name,
      args,
      argsJson: JSON.stringify(args),
    });
  }
  return out;
}

function extractEffortFromAnthropic(body = {}) {
  const explicit = typeof body?.output_config?.effort === "string"
    ? normalizeThinkingLevel(body.output_config.effort)
    : "";
  if (explicit) return explicit;
  if (body?.thinking?.type === "disabled") return "off";
  const budget = Number(body?.thinking?.budget_tokens);
  if (Number.isFinite(budget) && budget > 0) {
    if (budget <= 2048) return "low";
    if (budget <= 6000) return "medium";
    if (budget <= 12000) return "high";
    if (budget <= 20000) return "xhigh";
    return "max";
  }
  return "";
}

function extractEffortFromResponses(body = {}) {
  const raw = body?.reasoning && typeof body.reasoning === "object"
    ? body.reasoning.effort
    : body?.reasoning_effort;
  if (typeof raw !== "string" || !raw.trim()) return "";
  return normalizeThinkingLevel(raw);
}

function requireToolChoice(tools, toolChoice = "required") {
  if (!tools.length) throw Object.assign(new Error("Required tool choice has no matching declared tool"), { status: 400 });
  return { tools, toolChoice };
}

function resolveEffectiveToolsAndChoice({ tools = [], toolChoice = null } = {}) {
  const declared = Array.isArray(tools) ? tools : [];
  if (!toolChoice) {
    return { tools: declared, toolChoice: "auto" };
  }
  if (typeof toolChoice === "string") {
    const mode = toolChoice.trim().toLowerCase();
    if (mode === "none") return { tools: [], toolChoice: "none" };
    if (mode === "required" || mode === "any") return requireToolChoice(declared);
    return { tools: declared, toolChoice: "auto" };
  }
  if (typeof toolChoice === "object") {
    const type = String(toolChoice.type || "").trim().toLowerCase();
    if (type === "none") return { tools: [], toolChoice: "none" };
    if (type === "any" || type === "required") return requireToolChoice(declared);
    if (type === "auto") return { tools: declared, toolChoice: "auto" };
    if (type === "tool" || type === "function" || type === "custom") {
      const targetName = String(toolChoice.name || toolChoice.function?.name || "").trim();
      const filtered = declared.filter((t) => t?.function?.name === targetName);
      return requireToolChoice(filtered, { type: "tool", name: targetName });
    }
    if (type === "allowed_tools") {
      const mode = String(toolChoice.mode || "auto").trim().toLowerCase();
      if (mode === "none") return { tools: [], toolChoice: "none" };
      const allowedNames = new Set(
        (Array.isArray(toolChoice.tools) ? toolChoice.tools : [])
          .map((item) => String(item?.name || item?.function?.name || "").trim())
          .filter(Boolean)
      );
      const filtered = allowedNames.size > 0
        ? declared.filter((t) => allowedNames.has(t?.function?.name))
        : [];
      return mode === "required" ? requireToolChoice(filtered) : { tools: filtered, toolChoice: "auto" };
    }
  }
  return { tools: declared, toolChoice: "auto" };
}

const MIN_THINKING_BUDGET_BY_EFFORT = Object.freeze({
  minimal: 512,
  low: 1024,
  medium: 4096,
  high: 8192,
  xhigh: 16384,
  max: 24576,
  ultra: 32768,
});

function resolveConstrainedMaxTokens({
  requestedMaxTokens,
  thinkingLevel = "",
  thinkingBudget = 0,
  maxCap = 64000,
} = {}) {
  const req = Number(requestedMaxTokens);
  const hasReq = Number.isFinite(req) && req > 0;
  const eff = normalizeThinkingLevel(thinkingLevel);
  const thinkingActive = Boolean(eff && eff !== "off");
  if (!hasReq) return undefined;
  const explicitBudget = Number.isFinite(Number(thinkingBudget)) && Number(thinkingBudget) > 0
    ? Math.floor(Number(thinkingBudget))
    : 0;
  const minBudget = thinkingActive
    ? Math.max(explicitBudget, MIN_THINKING_BUDGET_BY_EFFORT[eff] || 1024)
    : 0;
  const minRequired = thinkingActive ? minBudget + 1024 : 1;
  return Math.min(maxCap, Math.max(Math.floor(req), minRequired));
}

function normalizeUsageNumbers(usage = {}) {
  const input = Number(usage?.input ?? usage?.input_tokens ?? usage?.prompt_tokens ?? 0) || 0;
  const output = Number(usage?.output ?? usage?.output_tokens ?? usage?.completion_tokens ?? 0) || 0;
  const cacheRead = Number(
    usage?.cacheRead
    ?? usage?.cache_read_input_tokens
    ?? usage?.input_tokens_details?.cached_tokens
    ?? usage?.prompt_tokens_details?.cached_tokens
    ?? 0
  ) || 0;
  const cacheCreation = Number(usage?.cacheCreation ?? usage?.cache_creation_input_tokens ?? 0) || 0;
  const inputIncludesCache = usage?.inputIncludesCache === true
    || (usage?.inputIncludesCache !== false && (
      usage?.input_tokens_details?.cached_tokens != null
      || usage?.prompt_tokens_details?.cached_tokens != null
    ));
  return { input, output, cacheRead, cacheCreation, inputIncludesCache };
}

function toAnthropicUsage(rawUsage = {}) {
  const usage = normalizeUsageNumbers(rawUsage);
  const uncachedInput = usage.inputIncludesCache && usage.cacheRead > 0
    ? Math.max(0, usage.input - usage.cacheRead)
    : usage.input;
  return {
    input_tokens: uncachedInput,
    output_tokens: usage.output,
    ...(usage.cacheRead ? { cache_read_input_tokens: usage.cacheRead } : {}),
    ...(usage.cacheCreation ? { cache_creation_input_tokens: usage.cacheCreation } : {}),
  };
}

function classifyProxyError(error) {
  const status = Number(error?.status) || 0;
  const message = String(error?.message || "Upstream proxy request failed");
  const lower = message.toLowerCase();
  if (status === 429 || lower.includes("rate limit") || lower.includes("resource_exhausted")) {
    return { status: 429, anthropicType: "rate_limit_error", openaiCode: "rate_limit_exceeded", message };
  }
  if (status === 529 || lower.includes("overloaded")) {
    return { status: 529, anthropicType: "overloaded_error", openaiCode: "server_overloaded", message };
  }
  if (status === 401 || status === 403) {
    return { status, anthropicType: "authentication_error", openaiCode: "authentication_error", message };
  }
  if (status === 400) {
    return { status: 400, anthropicType: "invalid_request_error", openaiCode: "invalid_request_error", message };
  }
  return {
    status: status >= 400 ? status : 502,
    anthropicType: "api_error",
    openaiCode: "upstream_error",
    message,
  };
}

module.exports = {
  usesAnthropicBlockMessages,
  anthropicRequestToUpstream,
  responsesRequestToUpstream,
  anthropicToolsToOpenAi,
  responsesToolsToOpenAi,
  resolveEffectiveToolsAndChoice,
  resolveConstrainedMaxTokens,
  normalizeUpstreamToolCalls,
  extractEffortFromAnthropic,
  extractEffortFromResponses,
  normalizeUsageNumbers,
  toAnthropicUsage,
  classifyProxyError,
};
