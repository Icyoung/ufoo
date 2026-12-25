"use strict";

const { createAgentSurface, projectSurfaceEvent } = require("../../../src/ui/agentSurface");

test.each([
  ["bash", "exec_command", { command: "rg -l foo" }, "exec_command · rg -l foo"],
  ["read", "read_file", { path: "app.js" }, "read_file · app.js"],
  ["mcp", "mcp.list_servers", { operation: "list_servers" }, "mcp.list_servers"],
  ["bash", undefined, { command: "pwd" }, "Bash pwd"],
])("tool rows show one label for %s (%s)", (name, logicalName, args, expected) => {
  const view = createAgentSurface();
  view.accept({ type: "task_started", task_id: "one", message: "work" });
  view.accept({ type: "tool_call", toolCallId: "1", name, logicalName, args });
  expect(view.snapshot().entries.at(-1).text).toBe(`• ${expected}`);
  view.accept({ type: "tool_result", toolCallId: "1", output: "ok" });
  expect(view.snapshot().entries.at(-1).text).toBe(`• ${expected} (Ctrl+O expand)`);
});

test("streaming and replay render split Markdown without changing source or user/tool text", () => {
  const view = createAgentSurface();
  const plain = text => text.replace(/\x1b\[[0-9;]*m/g, "");
  const first = projectSurfaceEvent(view, "stream.delta", { id: "answer", text: "现在 **Son" });
  expect(first.name).toBe("transcript.append");
  const second = projectSurfaceEvent(view, "stream.delta", { id: "answer", text: "arr 已启动**\n\n## 检查\n- **通过**" });
  expect(second.name).toBe("transcript.patch");
  expect(plain(second.payload.text)).toBe("现在 Sonarr 已启动\n\n检查\n- 通过");
  expect(second.payload.text).toContain("\x1b[1m");
  expect(view.snapshot().entries[0].text).toBe(second.payload.text);
  const replay = projectSurfaceEvent(view, "transcript.reset", { entries: [
    { id: "saved", kind: "assistant", text: "**恢复的回答**" },
    { id: "user", kind: "user", text: "**原始输入**" },
    { id: "tool", kind: "tool", text: "**原始输出**" },
  ] });
  expect(plain(replay.payload.entries[0].text)).toBe("恢复的回答");
  expect(replay.payload.entries[1].text).toBe("**原始输入**");
  expect(replay.payload.entries[2].text).toBe("**原始输出**");
});

test("stream Markdown retains fences across chunks and aligns whole tables", () => {
  const view = createAgentSurface();
  const plain = text => text.replace(/\x1b\[[0-9;]*m/g, "");
  for (const text of ["```md\n**literal**", "\n```\n\n| 项目 | 结果 |\n", "| --- | --- |\n| **检查** | 通过 |"])
    projectSurfaceEvent(view, "stream.delta", { id: "answer", text });
  const text = plain(view.snapshot().entries[0].text);
  expect(text).toContain("│ **literal**");
  expect(text).toContain("│ 检查");
  expect(text).not.toContain("**检查**");
  expect(text).toContain("┼");
});

test("formatting leaves identifiers with underscores readable", () => {
  const view = createAgentSurface();
  projectSurfaceEvent(view, "stream.delta", { id: "answer", text: "VISIBLE_BEFORE_DONE and config_file_name.json" });
  expect(view.snapshot().entries[0].text).toBe("VISIBLE_BEFORE_DONE and config_file_name.json");
});

test("submit, execution phases, queue, interaction, failure and cancellation retain an honest status", () => {
  const view = createAgentSurface();
  view.accept({ type: "task_submitted", message: "first" });
  expect(view.snapshot()).toMatchObject({ busy: true, status: "Waiting for agent…" });
  view.accept({ type: "task_started", task_id: "one", message: "first" });
  const started = view.snapshot().started_at;
  view.accept({ type: "turn_started" });
  view.accept({ type: "phase", phase: { type: "request_start" } });
  expect(view.snapshot()).toMatchObject({ busy: true, status: "Waiting for model…", started_at: started });
  view.accept({ type: "thinking_delta", delta: "thinking" });
  expect(view.snapshot().status).toBe("Thinking…");
  view.accept({ type: "tool_call", name: "Read", toolCallId: "read", args: { file_path: "a.js" } });
  expect(view.snapshot().status).toBe("Reading file…");
  view.accept({ type: "task_submitted", message: "next" });
  expect(view.snapshot().status).toContain("queued 1");
  view.accept({ type: "task_completed" });
  expect(view.snapshot()).toMatchObject({ busy: true, status: "Waiting for agent…" });
  view.accept({ type: "task_started", task_id: "two", message: "next" });
  view.accept({ type: "context_usage", meter: { label: "12K / 200K" } });
  view.accept({ type: "interaction", lines: ["Pick one"] });
  view.accept({ type: "task_completed", usage: { input_tokens: 12000 } });
  expect(view.snapshot()).toMatchObject({ busy: false, status: "Waiting for reply…", usage: "12K / 200K" });
  view.accept({ type: "task_submitted", message: "1" });
  view.accept({ type: "task_started", task_id: "three", message: "1" });
  view.accept({ type: "task_failed", error: "request failed" });
  expect(view.snapshot()).toMatchObject({ busy: false, status: "error" });
  view.accept({ type: "task_started", task_id: "four" });
  view.accept({ type: "task_cancelled" });
  expect(view.snapshot()).toMatchObject({ busy: false, status: "cancelled" });
});

test("legacy activity can finish work while stale idle cannot clear a newly submitted task", () => {
  const view = createAgentSurface();
  view.accept({ type: "task_submitted", message: "work" });
  view.accept({ type: "activity", state: "idle", authoritative: true, ts: "2020-01-01" });
  expect(view.snapshot().busy).toBe(true);
  view.accept({ type: "activity", state: "working", detail: "thinking", authoritative: true });
  expect(view.snapshot().status).toBe("Thinking…");
  view.accept({ type: "activity", state: "working", detail: "tool bash", authoritative: true });
  expect(view.snapshot().status).toBe("Running command…");
  view.accept({ type: "activity", state: "idle", authoritative: true });
  expect(view.snapshot()).toMatchObject({ busy: false, status: "ready" });
});

test("compaction, retries, authentication, plan and background tasks share the status surface", () => {
  const view = createAgentSurface();
  for (const [type, status] of [["compacting", "Compacting context…"], ["retry", "Retrying request (2/3)…"], ["authenticating", "Authenticating…"], ["cancelling", "cancelling…"]]) {
    view.accept({ type: "phase", phase: { type, attempt: 2, max_retries: 3 } });
    expect(view.snapshot()).toMatchObject({ busy: true, status });
  }
  view.accept({ type: "tool_call", name: "TodoWrite", args: { todos: [{ content: "Read", status: "completed" }, { content: "Fix", status: "in_progress" }] } });
  expect(view.snapshot().plan).toEqual(["✓ Read", "→ Fix"]);
  view.accept({ type: "background_task", task_id: "bg", status: "running" });
  view.accept({ type: "background_task", task_id: "bg", status: undefined, description: "progress" });
  expect(view.snapshot().status).toContain("BG 1 running");
  view.accept({ type: "background_task", task_id: "bg", status: "completed" });
  expect(view.snapshot().status).toContain("BG 1 done");
});

test("live text, thinking and tool output stay ordered and tool IDs can repeat across tasks", () => {
  const view = createAgentSurface();
  view.accept({ type: "task_started", task_id: "one", message: "work" });
  view.accept({ type: "thinking_delta", delta: "considering" });
  view.accept({ type: "text_delta", delta: "before" });
  view.accept({ type: "tool_call", toolCallId: "1", name: "bash", args: { command: "npm test" } });
  view.accept({ type: "tool_result", toolCallId: "1", output: "first\n" });
  view.accept({ type: "tool_result", toolCallId: "1", output: "second\n", exitCode: 0 });
  view.accept({ type: "text_delta", delta: "after" });
  expect(view.snapshot()).toMatchObject({ busy: true, status: "Generating response…" });
  expect(view.snapshot().entries.map((row) => row.kind)).toEqual(["user", "thinking", "assistant", "tool", "assistant"]);
  expect(view.snapshot().entries[3].detail).toContain("first\nsecond\n");
  expect(view.snapshot().entries[3].detail).not.toContain("[exit 0]");
  view.accept({ type: "task_completed", usage: { input_tokens: 5, output_tokens: 9 } });
  expect(view.snapshot()).toMatchObject({ busy: false, usage: "5 in · 9 out" });
  view.accept({ type: "task_started", task_id: "two", message: "another" });
  view.accept({ type: "tool_call", toolCallId: "1", name: "read", args: { path: "a.js" } });
  view.accept({ type: "tool_result", toolCallId: "1", output: "file contents" });
  expect(view.snapshot().entries.filter((row) => row.kind === "tool")).toHaveLength(2);
  expect(view.snapshot().entries[3].detail).toContain("first\nsecond\n");
  view.toggleExpanded();
  expect(view.snapshot().entries.at(-1).expanded).toBe(true);
});

test("local input is echoed once; stale activity does not erase live/waiting status", () => {
  const view = createAgentSurface();
  view.apply("transcript.append", { kind: "user", text: "hello" });
  view.accept({ type: "task_started", task_id: "one", message: "hello" });
  view.accept({ type: "text_delta", delta: "literal \\n code" });
  view.accept({ type: "activity", state: "ready" });
  expect(view.snapshot().busy).toBe(true);
  expect(view.snapshot().entries.filter((row) => row.kind === "user")).toHaveLength(1);
  expect(view.snapshot().entries.at(-1).text).toBe("literal \\n code");
  view.accept({ type: "interaction", lines: ["Choose a path"] });
  view.accept({ type: "task_completed" });
  view.accept({ type: "activity", state: "ready" });
  expect(view.snapshot()).toMatchObject({ busy: false, status: "Waiting for reply…" });
});

test("bounded state evicts old output and keeps native tool stdout readable", () => {
  const view = createAgentSurface({ maxEntries: 3, maxText: 80000 });
  for (let n = 0; n < 5; n++) {
    view.accept({ type: "task_started", task_id: `task-${n}`, message: "hello" });
    view.accept({ type: "tool_call", toolCallId: "1", name: "bash", args: { command: "ls" } });
    view.accept({ type: "tool_result", toolCallId: "1", output: { stdout: "a.js\nb.js", stderr: "error" }, is_error: true, exitCode: 2 });
    view.accept({ type: "text_delta", delta: "x".repeat(100000) });
  }
  expect(view.snapshot().entries).toHaveLength(3);
  expect(view.snapshot().entries.at(-1).text).toHaveLength(64000);
  const tool = view.snapshot().entries.find((row) => row.kind === "tool");
  expect(tool.detail).toContain("a.js\nb.js\nerror");
  expect(tool.detail).toContain("[exit 2]");
  expect(tool.text).toContain("Failed");
});

test("rawMarkdown preserves raw Markdown, tracks tool_status lifecycle, and aggregates session changed_files", () => {
  const view = createAgentSurface({ rawMarkdown: true });
  view.accept({ type: "task_started", task_id: "t1", message: "review decisions" });
  view.accept({ type: "tool_call", toolCallId: "c1", name: "apply_patch", args: { path: "/repo/.ufoo/context/report.md" } });
  expect(view.snapshot().entries.find((e) => e.kind === "tool")).toMatchObject({
    tool_name: "apply_patch",
    tool_status: "running",
  });
  view.accept({
    type: "tool_result",
    toolCallId: "c1",
    status: "completed",
    output: { changes: [{ path: "/repo/.ufoo/context/report.md", kind: "add" }] },
  });
  expect(view.snapshot().entries.find((e) => e.kind === "tool")).toMatchObject({
    tool_status: "done",
  });
  view.accept({ type: "tool_call", toolCallId: "c2", name: "Edit", args: { file_path: "src/app.js" } });
  view.accept({ type: "tool_result", toolCallId: "c2", status: "completed", output: "ok" });
  view.accept({ type: "text_delta", delta: "**11 组**见[分析报告](/repo/.ufoo/context/report.md)" });
  view.accept({ type: "task_completed" });

  const snap = view.snapshot();
  const assistant = snap.entries.find((e) => e.kind === "assistant");
  const tools = snap.entries.filter((e) => e.kind === "tool");
  expect(assistant.text).toBe("**11 组**见[分析报告](/repo/.ufoo/context/report.md)");
  expect(assistant.text).not.toContain("\x1b[");
  expect(tools[0].changed_files).toEqual([
    { path: "/repo/.ufoo/context/report.md", kind: "added" },
  ]);
  expect(tools[1].changed_files).toEqual([
    { path: "src/app.js", kind: "modified" },
  ]);
  expect(snap.changed_files).toEqual([
    { path: "/repo/.ufoo/context/report.md", kind: "added" },
    { path: "src/app.js", kind: "modified" },
  ]);

  view.accept({ type: "surface_cleared" });
  const clearedSnap = view.snapshot();
  expect(clearedSnap.entries).toEqual([]);
  expect(clearedSnap.changed_files).toEqual([]);
  expect(clearedSnap.plan).toEqual([]);
  expect(clearedSnap.busy).toBe(false);
  expect(clearedSnap.status).toBe("ready");
});

test("classifies incoming peer, coordinator, and direct user senders and normalizes Codex/Claude tool rows", () => {
  const view = createAgentSurface({ rawMarkdown: true });

  // Direct user message (via desktop UI source)
  view.accept({
    type: "task_started",
    task_id: "t-user",
    publisher: "ufoo-agent",
    source: "ufoo-desktop-worker",
    requestKind: "bus-message",
    message: "Please audit startup latency",
  });
  // Peer agent message (e.g. reviewer -> architect)
  view.accept({
    type: "task_started",
    task_id: "t-peer",
    publisher: "codex:1670b65b",
    requestKind: "bus-message",
    message: "Independent review complete",
  });
  // Coordinator delegation (ufoo-agent -> worker)
  view.accept({
    type: "task_started",
    task_id: "t-coord",
    publisher: "ufoo-agent",
    requestKind: "worker-task",
    message: "Run tests in worktree",
  });

  // Codex shell-wrapped bash + MCP tool + Claude Grep/MCP tools
  view.accept({
    type: "tool_call",
    toolCallId: "bash1",
    name: "bash",
    args: { command: '/bin/zsh -lc "rg -n getSessionId shared/src"' },
  });
  view.accept({
    type: "tool_result",
    toolCallId: "bash1",
    output: "shared/src/Analytics.kt:12",
  });
  view.accept({
    type: "tool_call",
    toolCallId: "mcp1",
    name: "ufoo.dispatch_message",
    args: { target: "builder", message: "Please double-check B1" },
  });
  view.accept({
    type: "tool_call",
    toolCallId: "grep1",
    name: "Grep",
    args: { pattern: "HttpTimeout", path: "shared/src" },
  });
  view.accept({
    type: "tool_call",
    toolCallId: "cmcp1",
    name: "mcp__ufoo__report_agent_status",
    args: { phase: "done", summary: "Audit complete" },
  });

  const snap = view.snapshot();
  const users = snap.entries.filter((e) => e.kind === "user");
  expect(users[0]).toMatchObject({ sender_kind: "user" });
  expect(users[0].sender_id).toBeUndefined();
  expect(users[1]).toMatchObject({ sender_kind: "peer", sender_id: "codex:1670b65b" });
  expect(users[2]).toMatchObject({ sender_kind: "coordinator", sender_id: "ufoo-agent" });

  const tools = snap.entries.filter((e) => e.kind === "tool");
  expect(tools[0].text).toBe("• Bash rg -n getSessionId shared/src");
  expect(tools[0].detail).toContain("shared/src/Analytics.kt:12");
  expect(tools[1].text).toBe("• Send Message @builder · Please double-check B1");
  expect(tools[2].text).toBe("• Grep HttpTimeout · shared/src");
  expect(tools[3].text).toBe("• Report Status done · Audit complete");
});

test("rawMarkdown upserts inline plan card in-place, preserves completed state, and strips legacy ANSI lines", () => {
  const view = createAgentSurface({ rawMarkdown: true });
  view.accept({ type: "task_started", task_id: "t-plan", message: "audit report" });

  // Initial structured plan update
  view.accept({
    type: "plan",
    plan_id: "pg-1",
    objective: "Audit report",
    items: [
      { id: "n1", title: "Inspect report", status: "in_progress" },
      { id: "n2", title: "Apply fixes", status: "pending" },
    ],
  });
  let planRows = view.snapshot().entries.filter((e) => e.kind === "plan");
  expect(planRows).toHaveLength(1);
  expect(planRows[0].plan_items).toEqual([
    { id: "n1", title: "Inspect report", status: "in_progress" },
    { id: "n2", title: "Apply fixes", status: "pending" },
  ]);

  // Tool calls interleaved while plan runs, followed by completed_plan archival
  view.accept({ type: "tool_call", toolCallId: "r1", name: "read", args: { path: "report.txt" } });
  view.accept({ type: "tool_result", toolCallId: "r1", output: "ok" });
  view.accept({
    type: "plan",
    visible: false,
    lines: [],
    items: [],
    completed_plan: {
      plan_id: "pg-1",
      objective: "Audit report",
      reason: "graph_terminal",
      items: [
        { id: "n1", title: "Inspect report", status: "completed" },
        { id: "n2", title: "Apply fixes", status: "completed" },
      ],
    },
  });

  // Still a single inline plan card in-place, now showing all completed items
  planRows = view.snapshot().entries.filter((e) => e.kind === "plan");
  expect(planRows).toHaveLength(1);
  expect(planRows[0].plan_items.map((i) => i.status)).toEqual(["completed", "completed"]);

  // Legacy ANSI plan lines (e.g. replayed from older logs) parse cleanly without ANSI escapes
  view.accept({ type: "task_started", task_id: "t-legacy", message: "fix" });
  view.accept({
    type: "plan",
    lines: [
      "\x1b[1m\x1b[97mPlan\x1b[39m\x1b[22m · 0/1",
      "○ Read report and fix issues",
      "TaskLoop writing",
    ],
  });
  const legacyPlan = view.snapshot().entries.filter((e) => e.kind === "plan").at(-1);
  expect(legacyPlan.plan_items).toEqual([
    { title: "Read report and fix issues", status: "in_progress" },
  ]);

  // ACP plan event using `entries` instead of `items`
  view.accept({ type: "task_started", task_id: "t-acp", message: "acp plan" });
  view.accept({
    type: "plan",
    entries: [
      { content: "Check API", status: "completed" },
      { content: "Run tests", status: "in_progress" },
    ],
  });
  const acpPlan = view.snapshot().entries.filter((e) => e.kind === "plan").at(-1);
  expect(acpPlan.plan_items).toEqual([
    { title: "Check API", status: "completed" },
    { title: "Run tests", status: "in_progress" },
  ]);

  // Defense-in-depth: leaked child_* TaskLoop plan events must NOT spawn a second red card
  // when a primary plan card already exists in the same turn.
  view.accept({ type: "task_started", task_id: "t-no-dup", message: "run f04/f05" });
  view.accept({
    type: "plan",
    plan_id: "plan_parent_1",
    items: [
      { id: "f04", title: "Fix F04 quotes", status: "in_progress" },
      { id: "f05", title: "Fix F05 depth", status: "pending" },
    ],
  });
  view.accept({
    type: "plan",
    plan_id: "child_abc123",
    items: [
      { id: "root", title: "Fix F04 quotes", status: "failed" },
    ],
  });
  const turnPlans = view.snapshot().entries.filter((e) => e.kind === "plan" && e.turn_id === "t-no-dup");
  expect(turnPlans).toHaveLength(1);
  expect(turnPlans[0].plan_id).toBe("plan_parent_1");
  expect(turnPlans[0].plan_items[0].status).toBe("in_progress");

  // Legacy workers emitting ANSI `✗ ...` + `TaskLoop writing` during an active ReAct turn
  // must NOT overwrite an active plan card with a red failed item or leaked child text.
  view.accept({ type: "task_started", task_id: "t-legacy-flash", message: "continue" });
  view.accept({
    type: "plan",
    lines: ["\x1b[1mPlan\x1b[22m · 0/1", "→ 联合验收", "TaskLoop writing"],
  });
  view.accept({
    type: "plan",
    lines: ["\x1b[1mPlan\x1b[22m · 0/1", "✗ 在 .ufoo/worktrees/group-build-lane…", "TaskLoop writing"],
  });
  const legacyTurnPlans = view.snapshot().entries.filter((e) => e.kind === "plan" && e.turn_id === "t-legacy-flash");
  expect(legacyTurnPlans).toHaveLength(1);
  expect(legacyTurnPlans[0].plan_items).toEqual([{ title: "联合验收", status: "in_progress" }]);
});

test("rawMarkdown parses structured and legacy interaction prompts into pending_interaction without raw system boxes", () => {
  const view = createAgentSurface({ rawMarkdown: true });
  view.accept({ type: "task_started", task_id: "t-ask", message: "verify on device" });

  // Legacy wrapped Question: lines (including mid-word split like Androi\n  d)
  view.accept({
    type: "interaction",
    lines: [
      "Question: 请解锁 iPhone 并保持亮屏；Androi",
      "  d 当前只有模拟器。",
      "  (type your reply)",
    ],
  });
  let snap = view.snapshot();
  expect(snap.busy).toBe(false);
  expect(snap.entries.filter((e) => e.kind === "system")).toHaveLength(0);
  expect(snap.pending_interaction).toMatchObject({
    kind: "chat",
    prompt: "请解锁 iPhone 并保持亮屏；Android 当前只有模拟器。",
    options: [],
    allowFreeChat: true,
  });

  // Replying clears pending_interaction immediately
  view.accept({ type: "task_submitted", message: "就用模拟器验收吧" });
  expect(view.snapshot().pending_interaction).toBeNull();

  // Structured choice interaction preserves options & descriptions
  view.accept({ type: "task_started", task_id: "t-choice", message: "choose env" });
  view.accept({
    type: "interaction",
    interaction: {
      id: "ui_choice_1",
      kind: "choice",
      prompt: "Which target should I verify?",
      options: [
        { key: "1", label: "iOS Simulator", description: "iPhone 17 Pro (iOS 26.2)" },
        { key: "2", label: "Android Emulator" },
      ],
      allowFreeChat: true,
    },
    lines: ["Choice: Which target should I verify?", "  [1] iOS Simulator", "  [2] Android Emulator"],
  });
  snap = view.snapshot();
  expect(snap.pending_interaction).toEqual({
    id: "ui_choice_1",
    kind: "choice",
    prompt: "Which target should I verify?",
    options: [
      { key: "1", label: "iOS Simulator", description: "iPhone 17 Pro (iOS 26.2)" },
      { key: "2", label: "Android Emulator" },
    ],
    allowFreeChat: true,
  });

  // Legacy Choice: lines without structured interaction object still parse options
  view.accept({
    type: "interaction",
    lines: [
      "Choice: Pick a deployment mode",
      "  [fast] Fast smoke check",
      "  [full] Full device regression",
      "  (reply with option number/key, or type a message)",
    ],
  });
  snap = view.snapshot();
  expect(snap.pending_interaction).toMatchObject({
    kind: "choice",
    prompt: "Pick a deployment mode",
    options: [
      { key: "fast", label: "Fast smoke check" },
      { key: "full", label: "Full device regression" },
    ],
    allowFreeChat: true,
  });

  // Legacy TUI (rawMarkdown: false) still appends the system lines for terminal rendering
  const tui = createAgentSurface({ rawMarkdown: false });
  tui.accept({ type: "task_started", task_id: "t-tui", message: "run" });
  tui.accept({ type: "interaction", lines: ["Question: Ready?", "  (type your reply)"] });
  expect(tui.snapshot().entries.some((e) => e.kind === "system" && e.text.includes("Question: Ready?"))).toBe(true);
});

test("a cancelled worker question no longer offers stale answers", () => {
  const view = createAgentSurface({ rawMarkdown: true });
  view.accept({ type: "task_started", task_id: "old", message: "check file" });
  view.accept({ type: "interaction", interaction: { id: "question", kind: "chat", prompt: "Which rows?" } });
  expect(view.snapshot().pending_interaction).not.toBeNull();
  view.accept({ type: "task_cancelled", task_id: "old" });
  expect(view.snapshot().pending_interaction).toBeNull();
  expect(view.snapshot().busy).toBe(false);
});

test("records turn duration, outcome, and end timestamp across active and passive ends with replay parity", () => {
  const t0 = Date.parse("2026-12-18T02:00:00.000Z");
  const desktop = createAgentSurface({ rawMarkdown: true });
  const tui = createAgentSurface({ rawMarkdown: false });

  for (const surface of [desktop, tui]) {
    // 1. Active completion
    surface.accept({ type: "task_started", task_id: "t1", message: "audit", observed_at: t0 });
    surface.accept({ type: "text_delta", delta: "Done.", observed_at: t0 + 4000 });
    surface.accept({ type: "task_completed", observed_at: t0 + 12300 });
    expect(surface.snapshot()).toMatchObject({
      busy: false,
      last_turn_duration_ms: 12300,
      last_turn_outcome: "completed",
      last_turn_ended_at: "2026-12-18T02:00:12.300Z",
    });

    // 2. Active pause (interaction + task_paused), followed by passive cancel while waiting
    surface.accept({ type: "task_started", task_id: "t2", message: "deploy?", observed_at: t0 + 20000 });
    surface.accept({ type: "interaction", interaction: { id: "ask-1", kind: "chat", prompt: "Confirm?" }, observed_at: t0 + 26000 });
    surface.accept({ type: "task_paused", durationMs: 6000, endedAt: "2026-12-18T02:00:26.000Z", observed_at: t0 + 26000 });
    expect(surface.snapshot()).toMatchObject({
      busy: false,
      status: "Waiting for reply…",
      last_turn_duration_ms: 6000,
      last_turn_outcome: "paused",
      last_turn_ended_at: "2026-12-18T02:00:26.000Z",
    });
    // Cancelling 5 minutes later keeps the active work duration (6000ms), not idle wait time
    surface.accept({ type: "task_cancelled", observed_at: t0 + 326000 });
    expect(surface.snapshot()).toMatchObject({
      busy: false,
      status: "cancelled",
      last_turn_duration_ms: 6000,
      last_turn_outcome: "cancelled",
    });

    // 3. Passive failure
    surface.accept({ type: "task_started", task_id: "t3", message: "build", observed_at: t0 + 400000 });
    surface.accept({ type: "task_failed", error: "boom", durationMs: 4500, endedAt: "2026-12-18T02:06:44.500Z" });
    expect(surface.snapshot()).toMatchObject({
      busy: false,
      status: "error",
      last_turn_duration_ms: 4500,
      last_turn_outcome: "failed",
      last_turn_ended_at: "2026-12-18T02:06:44.500Z",
    });
  }

  // Desktop rawMarkdown retains per-turn turn_meta entries; TUI keeps entries clean
  const desktopMetas = desktop.snapshot().entries.filter((e) => e.kind === "turn_meta");
  expect(desktopMetas).toEqual([
    expect.objectContaining({ id: "t1-meta", turn_id: "t1", duration_ms: 12300, turn_outcome: "completed", ended_at: "2026-12-18T02:00:12.300Z" }),
    expect.objectContaining({ id: "t2-meta", turn_id: "t2", duration_ms: 6000, turn_outcome: "cancelled" }),
    expect.objectContaining({ id: "t3-meta", turn_id: "t3", duration_ms: 4500, turn_outcome: "failed", ended_at: "2026-12-18T02:06:44.500Z" }),
  ]);
  expect(tui.snapshot().entries.filter((e) => e.kind === "turn_meta")).toHaveLength(0);
});

test("clears or settles paused turn_meta when a worker resumes the same turn or starts a new turn after user reply", () => {
  const surface = createAgentSurface({ rawMarkdown: true });
  const t0 = Date.parse("2026-12-21T10:00:00.000Z");

  // Same-turn resume after interaction pause
  surface.accept({ type: "task_started", task_id: "t-resume", message: "package it", observed_at: t0 });
  surface.accept({ type: "interaction", interaction: { id: "ask-choice", kind: "choice", prompt: "Which target?", options: [{ key: "1", label: "mac" }] }, observed_at: t0 + 127000 });
  surface.accept({ type: "task_paused", durationMs: 127000, endedAt: "2026-12-21T10:02:07.000Z", observed_at: t0 + 127000 });
  expect(surface.snapshot().entries.filter((e) => e.kind === "turn_meta")).toEqual([
    expect.objectContaining({ id: "t-resume-meta", turn_id: "t-resume", turn_outcome: "paused", duration_ms: 127000 }),
  ]);

  // Resuming work on the same turn removes the stale paused turn_meta immediately
  surface.accept({ type: "tool_call", toolCallId: "cmd-1", name: "exec_command", args: { command: "go run ./cmd" }, observed_at: t0 + 187000 });
  expect(surface.snapshot().busy).toBe(true);
  expect(surface.snapshot().pending_interaction).toBeNull();
  expect(surface.snapshot().entries.filter((e) => e.kind === "turn_meta")).toHaveLength(0);

  // Completing the resumed turn places one completed turn_meta at the tail with accumulated active duration
  surface.accept({ type: "tool_result", toolCallId: "cmd-1", output: "ok", observed_at: t0 + 274000 });
  surface.accept({ type: "task_completed", durationMs: 87000, endedAt: "2026-12-21T10:04:34.000Z", observed_at: t0 + 274000 });
  const afterComplete = surface.snapshot();
  expect(afterComplete.last_turn_outcome).toBe("completed");
  expect(afterComplete.last_turn_duration_ms).toBe(214000);
  expect(afterComplete.entries[afterComplete.entries.length - 1]).toMatchObject({
    id: "t-resume-meta",
    kind: "turn_meta",
    turn_id: "t-resume",
    turn_outcome: "completed",
    duration_ms: 214000,
  });

  // New-turn user reply after a paused turn settles the earlier paused turn_meta to completed
  surface.accept({ type: "task_started", task_id: "t-q1", message: "check", observed_at: t0 + 300000 });
  surface.accept({ type: "interaction", interaction: { id: "ask-2", kind: "choice", prompt: "Continue?" }, observed_at: t0 + 305000 });
  surface.accept({ type: "task_paused", durationMs: 5000, endedAt: "2026-12-21T10:05:05.000Z", observed_at: t0 + 305000 });
  surface.accept({ type: "task_submitted", message: "yes", echo: "yes" });
  const settledMeta = surface.snapshot().entries.find((e) => e.id === "t-q1-meta");
  expect(settledMeta).toMatchObject({ turn_outcome: "completed", duration_ms: 5000 });
});

test.each([
  { rawMarkdown: true, optimistic: true },
  { rawMarkdown: true, optimistic: false },
  { rawMarkdown: false, optimistic: true },
  { rawMarkdown: false, optimistic: false },
])("same worker task accumulates only active segments across repeated questions (%j)", ({ rawMarkdown, optimistic }) => {
  const view = createAgentSurface({ rawMarkdown });
  const start = Date.parse("2026-12-21T10:00:00.000Z");
  const send = (seconds, type, fields = {}) => view.accept({ type, observed_at: start + seconds * 1000, ...fields });
  const pause = (seconds, durationMs) => {
    send(seconds, "interaction", {
      lines: ["Question at " + seconds],
      interaction: { id: "ask-" + seconds, kind: "chat", prompt: "Continue?" },
    });
    send(seconds, "task_paused", { durationMs });
  };
  const resume = (seconds, message) => {
    if (optimistic) send(seconds - 1, "task_submitted", { message, echo: message });
    send(seconds, "task_started", { task_id: "deploy", message });
    send(seconds, "turn_started");
    expect(view.snapshot().entries.filter(row => row.kind === "turn_meta")).toHaveLength(0);
  };
  send(0, "task_started", { task_id: "deploy", message: "package" });
  send(1, "text_delta", { delta: "First." });
  pause(5, 5000);
  resume(65, "yes");
  send(66, "text_delta", { delta: "Second." });
  pause(72, 7000);
  expect(view.snapshot().last_turn_duration_ms).toBe(12000);
  resume(130, "continue");
  send(140, "task_completed", { durationMs: 10000 });
  const snapshot = view.snapshot();
  expect(snapshot).toMatchObject({ last_turn_duration_ms: 22000, last_turn_outcome: "completed" });
  expect(snapshot.entries.filter(row => row.kind === "turn_meta")).toHaveLength(rawMarkdown ? 1 : 0);
  if (rawMarkdown) {
    expect(snapshot.entries.at(-1)).toMatchObject({ turn_id: "deploy", duration_ms: 22000, turn_outcome: "completed" });
    expect(snapshot.entries.filter(row => ["user", "assistant"].includes(row.kind)).map(row => row.text))
      .toEqual(["package", "First.", "yes", "Second.", "continue"]);
  } else {
    expect(snapshot.entries.map(row => row.text))
      .toEqual(["package", "First.", "Question at 5", "yes", "Second.", "Question at 72", "continue"]);
  }
  send(150, "task_started", { task_id: "another-task", message: "next" });
  send(151, "task_completed", { durationMs: 1000 });
  expect(view.snapshot().last_turn_duration_ms).toBe(1000);
});

test.each([0, 5000])("a resume signal before task_started preserves the prompt and counts a %i ms pause once", durationMs => {
  const view = createAgentSurface({ rawMarkdown: true });
  const start = Date.parse("2026-12-21T10:00:00.000Z");
  view.accept({ type: "task_started", task_id: "same", message: "initial", observed_at: start });
  view.accept({ type: "text_delta", delta: "before", observed_at: start });
  view.accept({ type: "task_paused", durationMs, observed_at: start + durationMs });
  view.accept({ type: "activity", authoritative: true, state: "working", observed_at: start + 20000 });
  view.accept({ type: "task_started", task_id: "same", message: "answer", observed_at: start + 20000 });
  view.accept({ type: "text_delta", delta: "after", observed_at: start + 21000 });
  view.accept({ type: "task_completed", observed_at: start + 30000 });
  const snapshot = view.snapshot();
  expect(snapshot.last_turn_duration_ms).toBe(durationMs + 10000);
  expect(snapshot.entries.map(row => row.text)).toEqual(["initial", "before", "answer", "after", ""]);
});
