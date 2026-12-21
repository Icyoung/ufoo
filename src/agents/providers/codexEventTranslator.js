function getTextFromItem(item) {
  if (!item || typeof item !== "object") return "";
  if (typeof item.text === "string") return item.text;
  if (item.item && typeof item.item.text === "string") return item.item.text;
  if (Array.isArray(item.summary)) {
    const joined = item.summary
      .map((entry) => {
        if (typeof entry === "string") return entry;
        if (entry && typeof entry.text === "string") return entry.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
    if (joined) return joined;
  }
  if (Array.isArray(item.content)) {
    return item.content
      .map((entry) => (entry && typeof entry.text === "string" ? entry.text : ""))
      .join("");
  }
  return "";
}

const MCP_APPROVAL_ERROR_PATTERNS = [
  /interactive approval is unavailable in exec mode/i,
  /MCP tool call requires approval,\s*but approval policy is never/i,
  /MCP tool call blocked by app configuration/i,
];

function extractErrorMessage(err) {
  if (!err) return "";
  if (typeof err === "string") return err;
  if (typeof err.message === "string") return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function classifyCodexApprovalError(err, { server = "", tool = "" } = {}) {
  const message = extractErrorMessage(err);
  if (!message) return null;
  if (!MCP_APPROVAL_ERROR_PATTERNS.some((re) => re.test(message))) return null;
  const cleanServer = String(server || "").trim();
  const cleanTool = String(tool || "").trim();
  const targetLabel = cleanServer && cleanTool ? `${cleanServer}.${cleanTool}` : (cleanServer || cleanTool || "mcp tool");
  return {
    code: "mcp_interactive_approval_unavailable",
    server: cleanServer,
    tool: cleanTool,
    retryable: false,
    requires_policy_change: true,
    remediation: `Non-interactive Codex worker cannot show interactive MCP approval for ${targetLabel}. Add an exact user-level read-only tool allowlist in ~/.ufoo/config.json (workerMcpApprovedTools) or ~/.codex/config.toml ([mcp_servers.<server>.tools.<tool>] approval_mode = "approve"). Write tools remain gated.`,
    raw_error: message,
  };
}

function createCodexEventState() {
  return { items: new Map(), finalText: "" };
}

function normalizeCodexEvent(event = {}, state = createCodexEventState()) {
  const type = String(event.type || "").trim();
  if (!type) return null;

  if (type === "thread.started") {
    return { type: "thread_started", threadId: event.thread_id || event.threadId || "" };
  }

  if (type === "turn.started") {
    state.finalText = "";
    return { type: "turn_started", turnId: event.turn_id || event.turnId || "" };
  }

  if (type === "turn.completed") {
    return {
      type: "turn_completed",
      turnId: event.turn_id || event.turnId || "",
      usage: event.usage || null,
      finalText: state.finalText,
    };
  }

  if (type === "turn.failed") {
    const error = event.error || {};
    const errText = typeof error.message === "string" ? error.message : String(error || "turn failed");
    const classification = classifyCodexApprovalError(errText);
    return {
      type: "turn_failed",
      turnId: event.turn_id || event.turnId || "",
      error: errText,
      ...(classification ? { error_classification: classification } : {}),
    };
  }

  if (type === "error") {
    const errText = String(event.message || "Codex stream failed");
    const classification = classifyCodexApprovalError(errText);
    return {
      type: "turn_failed",
      error: errText,
      ...(classification ? { error_classification: classification } : {}),
    };
  }

  if (["item.started", "item.updated", "item.completed"].includes(type)) {
    const item = event.item || {};
    const itemType = String(item.type || "").trim();
    const text = getTextFromItem(item);
    const key = String(item.id || "");
    const previous = key ? state.items.get(key) || {} : {};
    const remember = (next) => { if (key) state.items.set(key, { ...previous, ...next }); };

    if (itemType === "todo_list") return { type: "plan", items: item.items || [] };

    if (["message", "assistant_message", "agent_message"].includes(itemType)) {
      if (type === "item.completed" && item.phase !== "commentary") state.finalText = text;
      const delta = text.startsWith(previous.text || "") ? text.slice((previous.text || "").length) : text;
      remember({ text });
      if (!delta) return type === "item.started" ? { type: "phase", phase: { type: "text_delta" } } : null;
      return {
        type: "text_delta",
        delta,
        itemType,
      };
    }

    if (itemType === "reasoning") {
      const delta = text.startsWith(previous.text || "") ? text.slice((previous.text || "").length) : text;
      remember({ text });
      return delta ? { type: "thinking_delta", delta }
        : type === "item.started" ? { type: "phase", phase: { type: "thinking" } } : null;
    }

    if (["tool_call", "command_execution", "mcp_tool_call", "file_change", "web_search", "todo_list"].includes(itemType)) {
      // A message before another tool is progress, not the final answer.
      state.finalText = "";
      if (previous.completed) return null;
      if (["file_change", "web_search"].includes(itemType)) {
        const tool = itemType === "file_change"
          ? { name: "apply_patch", args: { path: (item.changes || []).map(change => change.path).join(", ") } }
          : { name: "web_search", args: { query: item.query || "" } };
        const started = { type: "tool_call", toolCallId: key, ...tool };
        if (type === "item.completed") {
          remember({ started: true, completed: true });
          const completed = { type: "tool_result", toolCallId: key, status: item.status || "completed",
            is_error: item.status === "failed", output: itemType === "file_change" ? { changes: item.changes || [] } : { query: item.query || "", result: item.result || "" } };
          return previous.started ? completed : [started, completed];
        }
        if (previous.started) return null;
        remember({ started: true });
        return started;
      }
      if (previous.started && ["command_execution", "mcp_tool_call"].includes(itemType)) {
        const output = itemType === "command_execution" ? String(item.aggregated_output || "") : item.result || item.error || "";
        const delta = typeof output === "string" && output.startsWith(previous.output || "")
          ? output.slice((previous.output || "").length) : output;
        const classification = itemType === "mcp_tool_call" && (item.error || item.status === "failed")
          ? classifyCodexApprovalError(item.error || output, {
            server: item.server || previous.server || "",
            tool: item.tool || previous.tool || "",
          })
          : null;
        remember({ output, completed: type === "item.completed" });
        if (!delta && type !== "item.completed") return null;
        return {
          type: "tool_result",
          toolCallId: key,
          output: classification ? { ...classification, message: extractErrorMessage(item.error || delta) } : delta,
          ...(item.exit_code !== undefined ? { exitCode: item.exit_code } : {}),
          ...(item.status === "failed" || item.error ? { is_error: true } : {}),
          ...(classification ? { error_classification: classification } : {}),
          status: item.status || "",
        };
      }
      const nativeTools = {
        command_execution: { name: "bash", args: { command: item.command || "" } },
        file_change: { name: "apply_patch", args: { path: (item.changes || []).map((change) => change.path).join(", ") } },
        mcp_tool_call: { name: `${item.server || "mcp"}.${item.tool || "tool"}`, args: item.arguments || {} },
        web_search: { name: "web_search", args: { query: item.query || "" } },
        todo_list: { name: "plan", args: { items: item.items || [] } },
      };
      const tool = nativeTools[itemType] || { name: item.name || "", args: item.arguments || item.args || {} };
      const started = {
        type: "tool_call",
        name: tool.name,
        toolCallId: item.id || item.tool_call_id || "",
        args: tool.args,
      };
      if (type === "item.completed" && ["command_execution", "mcp_tool_call"].includes(itemType)) {
        const output = itemType === "command_execution" ? String(item.aggregated_output || "") : item.result || item.error || "";
        const classification = itemType === "mcp_tool_call" && (item.error || item.status === "failed")
          ? classifyCodexApprovalError(item.error || output, {
            server: item.server || "",
            tool: item.tool || "",
          })
          : null;
        remember({ started: true, output, completed: true, server: item.server || "", tool: item.tool || "" });
        return [
          started,
          {
            type: "tool_result",
            toolCallId: started.toolCallId,
            output: classification ? { ...classification, message: extractErrorMessage(item.error || output) } : output,
            ...(item.exit_code !== undefined ? { exitCode: item.exit_code } : {}),
            ...(item.status === "failed" || item.error ? { is_error: true } : {}),
            ...(classification ? { error_classification: classification } : {}),
            status: item.status || "completed",
          },
        ];
      }
      remember({ started: true, output: "", server: item.server || "", tool: item.tool || "" });
      return started;
    }

    if (itemType === "tool_result") {
      return {
        type: "tool_result",
        toolCallId: item.tool_call_id || item.id || "",
        output: item.output,
      };
    }
  }

  return null;
}

module.exports = {
  classifyCodexApprovalError,
  createCodexEventState,
  normalizeCodexEvent,
};
