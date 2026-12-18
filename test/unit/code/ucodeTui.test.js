const {
  shouldUseUcodeTui,
  buildUcodeBannerLines,
  parseActiveAgentsFromBusStatus,
  renderLogLinesWithMarkdown,
  renderLogLinesWithMarkdownAnsi,
  shouldEnterAgentSelection,
  resolveAgentSelectionOnDown,
  cycleAgentSelectionIndex,
  shouldClearAgentSelectionOnUp,
  moveCursorHorizontally,
  clampCursorPos,
  findLogicalLineStart,
  findLogicalLineEnd,
  moveCursorToVisualLineBoundary,
  moveCursorVertically,
  deleteWordBeforeCursor,
  moveCursorByWord,
  resolveHistoryDownTransition,
  filterSelectableAgents,
  stripLeakedEscapeTags,
  createEscapeTagStripper,
  formatPendingElapsed,
  normalizeBashToolCommand,
  normalizeToolMergeEntry,
  appendToolMergeEntry,
  buildMergedToolSummaryText,
  buildMergedToolExpandedLines,
  splitStreamingLogChunk,
  UCODE_BANNER_LINES,
} = require("../../../src/code/tui");

describe("ucode tui switch", () => {
  test("uses tui by default for tty interactive mode", () => {
    const useTui = shouldUseUcodeTui({
      stdin: { isTTY: true },
      stdout: { isTTY: true },
      jsonOutput: false,
    });
    expect(useTui).toBe(true);
  });

  test("disables tui for json output", () => {
    const useTui = shouldUseUcodeTui({
      stdin: { isTTY: true },
      stdout: { isTTY: true },
      jsonOutput: true,
    });
    expect(useTui).toBe(false);
  });

  test("forceTui overrides non-tty", () => {
    const useTui = shouldUseUcodeTui({
      stdin: { isTTY: false },
      stdout: { isTTY: false },
      jsonOutput: false,
      forceTui: true,
    });
    expect(useTui).toBe(true);
  });

  test("disableTui wins over forceTui", () => {
    const useTui = shouldUseUcodeTui({
      stdin: { isTTY: true },
      stdout: { isTTY: true },
      jsonOutput: false,
      forceTui: true,
      disableTui: true,
    });
    expect(useTui).toBe(false);
  });

  test("banner keeps raw logo rows beside metadata without duplicating footer version", () => {
    const lines = buildUcodeBannerLines({
      model: "gpt-5.2-codex",
      engine: "ufoo-core",
      width: 120,
    });
    expect(lines[0]).toContain(UCODE_BANNER_LINES[0]);
    expect(lines[1]).toContain(UCODE_BANNER_LINES[1]);
    expect(lines[2]).toContain(UCODE_BANNER_LINES[2]);
    expect(lines.every((line) => !line.startsWith(" "))).toBe(true);
    expect(lines[0]).toContain("Model: gpt-5.2-codex");
    expect(lines[1]).toContain("Dictionary:");
    expect(lines.join("\n")).not.toContain("Version:");
    expect(lines[0]).toContain("█ █ █▀▀");
  });

  test("banner is emitted as plain text without ANSI styling", () => {
    const lines = buildUcodeBannerLines({
      model: "gpt-5.2-codex",
      workspaceRoot: "/tmp/repo",
      sessionId: "sess-abc123",
    });

    expect(lines.join("\n")).not.toMatch(/\x1B\[/);
  });

  test("banner places session under dictionary in the metadata column", () => {
    const lines = buildUcodeBannerLines({
      model: "gpt-5.2-codex",
      workspaceRoot: "/tmp/repo",
      sessionId: "sess-abc123",
    });
    const stripAnsi = (value) => String(value || "").replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, "");
    const plainLines = lines.map((line) => stripAnsi(line));
    const dictionaryLine = plainLines.find((line) => line.includes("Dictionary:"));
    const sessionLine = plainLines.find((line) => line.includes("Session:"));

    expect(dictionaryLine).toBeTruthy();
    expect(sessionLine).toBeTruthy();
    expect(plainLines.indexOf(sessionLine)).toBe(plainLines.indexOf(dictionaryLine) + 1);
    expect(sessionLine.indexOf("Session:")).toBe(dictionaryLine.indexOf("Dictionary:"));
  });

  test("banner keeps metadata area to model/dictionary only", () => {
    const lines = buildUcodeBannerLines({
      model: "gpt-5.2-codex",
      nickname: "icy",
      agentId: "",
      width: 120,
    });
    const all = lines.join("\n");
    expect(all).toContain("Model:");
    expect(all).toContain("Dictionary:");
    expect(all).not.toContain("Nickname:");
    expect(all).not.toContain("Agent:");
    expect(all).not.toContain("Daemon:");
  });

  test("banner uses a single ucode logo block when nickname exists", () => {
    const lines = buildUcodeBannerLines({
      model: "gpt-5.2-codex",
      nickname: "icy",
      agentId: "4fc7103b",
      width: 120,
    });
    const logoHeadCount = lines.filter((line) => line.includes(UCODE_BANNER_LINES[0])).length;
    expect(logoHeadCount).toBe(1);
  });

  test("parses current bus status online agents list", () => {
    const raw = [
      "\u001b[0;36m=== Event Bus Status ===\u001b[0m",
      "",
      "Bus ID: ufoo",
      "",
      "\u001b[0;36mOnline agents:\u001b[0m",
      "  codex:3cf3c96d (codex-1)",
      "  ufoo-agent (ufoo-agent)",
      "",
      "\u001b[0;36mEvent statistics:\u001b[0m",
    ].join("\n");
    const agents = parseActiveAgentsFromBusStatus(raw);
    expect(agents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "codex",
          id: "3cf3c96d",
          fullId: "codex:3cf3c96d",
          nickname: "codex-1",
        }),
        expect.objectContaining({
          type: "ufoo-agent",
          id: "",
          fullId: "ufoo-agent",
          nickname: "ufoo-agent",
        }),
      ])
    );
  });

  test("renders fenced code blocks with dedicated log styling", () => {
    const state = { inCodeBlock: false };
    const lines = renderLogLinesWithMarkdown(
      "before\n```bash\nls\n```\nafter",
      state,
      (v) => `<${v}>`
    );

    expect(lines).toEqual([
      "<before>",
      "{gray-fg}┌ code:<bash>{/gray-fg}",
      "{gray-fg}│{/gray-fg} {white-fg}<ls>{/white-fg}",
      "{gray-fg}└{/gray-fg}",
      "<after>",
    ]);
    expect(state.inCodeBlock).toBe(false);
  });

  test("consumes backtick/tilde fence lines even when prefixed by leaked escape tag", () => {
    const state = { inCodeBlock: false };
    const lines = renderLogLinesWithMarkdown(
      "{/escape}```ts\nx\n```\n~~~js\ny\n~~~",
      state,
      (v) => `<${v}>`
    );

    expect(lines).toEqual([
      "{gray-fg}┌ code:<ts>{/gray-fg}",
      "{gray-fg}│{/gray-fg} {white-fg}<x>{/white-fg}",
      "{gray-fg}└{/gray-fg}",
      "{gray-fg}┌ code:<js>{/gray-fg}",
      "{gray-fg}│{/gray-fg} {white-fg}<y>{/white-fg}",
      "{gray-fg}└{/gray-fg}",
    ]);
    expect(state.inCodeBlock).toBe(false);
  });

  test("keeps markdown render state across multiple log chunks", () => {
    const state = { inCodeBlock: false };
    const first = renderLogLinesWithMarkdown(
      "```js\nconst x = 1;",
      state,
      (v) => `<${v}>`
    );
    expect(first).toEqual([
      "{gray-fg}┌ code:<js>{/gray-fg}",
      "{gray-fg}│{/gray-fg} {white-fg}<const x = 1;>{/white-fg}",
    ]);
    expect(state.inCodeBlock).toBe(true);

    const second = renderLogLinesWithMarkdown(
      "console.log(x)\n```",
      state,
      (v) => `<${v}>`
    );
    expect(second).toEqual([
      "{gray-fg}│{/gray-fg} {white-fg}<console.log(x)>{/white-fg}",
      "{gray-fg}└{/gray-fg}",
    ]);
    expect(state.inCodeBlock).toBe(false);
  });

  test("renders markdown headings, lists, blockquotes and inline code", () => {
    const state = { inCodeBlock: false };
    const lines = renderLogLinesWithMarkdown(
      "# Title\n- item `x`\n1. step\n> quote",
      state,
      (v) => String(v)
    );

    expect(lines).toEqual([
      "{cyan-fg}{bold}Title{/bold}{/cyan-fg}",
      "{gray-fg}-{/gray-fg} item {yellow-fg}x{/yellow-fg}",
      "{gray-fg}1.{/gray-fg} step",
      "{gray-fg}│{/gray-fg} quote",
    ]);
  });

  test("renders inline bold and italic emphasis", () => {
    const state = { inCodeBlock: false };
    const lines = renderLogLinesWithMarkdown(
      "use **bold** and *italic* with `code`",
      state,
      (v) => String(v)
    );

    expect(lines).toEqual([
      "use {bold}{white-fg}bold{/white-fg}{/bold} and {italic}{gray-fg}italic{/gray-fg}{/italic} with {yellow-fg}code{/yellow-fg}",
    ]);
  });

  test("hides heading hashes and horizontal rules", () => {
    const state = { inCodeBlock: false };
    const lines = renderLogLinesWithMarkdown(
      "## Design\n### Risks\n---\n**summary** stays bold",
      state,
      (v) => String(v)
    );
    expect(lines[0]).toBe("{cyan-fg}{bold}Design{/bold}{/cyan-fg}");
    expect(lines[1]).toBe("{blue-fg}{bold}Risks{/bold}{/blue-fg}");
    expect(lines[2]).toBe("{gray-fg}────────────────────────{/gray-fg}");
    expect(lines[3]).toContain("{bold}{white-fg}summary{/white-fg}{/bold}");
    expect(lines[3]).not.toContain("**");
  });

  test("renders ansi markdown for ink log lines", () => {
    const state = { inCodeBlock: false };
    const lines = renderLogLinesWithMarkdownAnsi(
      "**Done** — see `assembler.js`\n- keep going",
      state
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("Done");
    expect(lines[0]).not.toContain("**Done**");
    expect(lines[0]).toContain("assembler.js");
    expect(lines[0]).not.toContain("`assembler.js`");
    expect(lines[1]).toContain("keep going");
    expect(lines[1]).not.toMatch(/^\s*-\s/);
  });

  test("renders GFM pipe tables as an aligned grid", () => {
    const state = { inCodeBlock: false };
    const lines = renderLogLinesWithMarkdown(
      [
        "| Name | Age | Role |",
        "| :--- | ---: | :---: |",
        "| Alice | 12 | Dev |",
        "| Bob | 100 | Ops |",
      ].join("\n"),
      state,
      (v) => String(v)
    );
    expect(lines.length).toBeGreaterThanOrEqual(3);
    const plain = lines.map((line) => String(line).replace(/\{[^}]+\}/g, ""));
    expect(plain[0]).toMatch(/│\s*Name\s+│\s*Age\s+│\s*Role\s+│/);
    expect(plain[1]).toMatch(/┼/);
    expect(plain.some((line) => /Alice/.test(line) && /12/.test(line))).toBe(true);
    expect(plain.some((line) => /Bob/.test(line) && /100/.test(line))).toBe(true);
    // Column padding: Age is right-aligned, so "12" sits closer to the right pipe.
    const alice = plain.find((line) => /Alice/.test(line));
    expect(alice).toMatch(/│\s*Alice\s+│\s+12\s*│/);
  });

  test("renders ansi GFM tables without leftover pipes from the separator row", () => {
    const state = { inCodeBlock: false };
    const lines = renderLogLinesWithMarkdownAnsi(
      "| A | B |\n| --- | --- |\n| 1 | 22 |",
      state
    );
    const plain = lines.map((line) => String(line).replace(/\x1b\[[0-9;]*m/g, ""));
    expect(plain.some((line) => /^[|\-\s:]+$/.test(line.trim()))).toBe(false);
    expect(plain.some((line) => /┼/.test(line) || /─/.test(line))).toBe(true);
    expect(plain.join("\n")).toContain("22");
    expect(plain.join("\n")).not.toContain("| ---");
  });

  test("table buffer flushes consecutive pipe rows as one markdown unit", () => {
    const { createMarkdownTableBuffer } = require("../../../src/ui/format");
    const buf = createMarkdownTableBuffer();
    expect(buf.push("| A | B |")).toBe(true);
    expect(buf.push("| --- | --- |")).toBe(true);
    expect(buf.push("| 1 | 2 |")).toBe(true);
    expect(buf.push("trail")).toBe(false);
    const block = buf.flush();
    expect(block).toBe("| A | B |\n| --- | --- |\n| 1 | 2 |");
    expect(buf.flush()).toBeNull();
  });

  test("bold wins over nested code and code-wrapped bold", () => {
    const state = { inCodeBlock: false };
    const cases = [
      "1. **summary 目前是启发式摘要**",
      "1. **`summary` 目前是启发式摘要**",
      "1. `**summary 目前是启发式摘要**`",
      "1. **`summary`**",
    ];
    for (const sample of cases) {
      const plain = renderLogLinesWithMarkdownAnsi(sample, state)
        .map((line) => String(line).replace(/\x1b\[[0-9;]*m/g, ""))
        .join("\n");
      expect(plain).toContain("summary");
      expect(plain).not.toContain("*");
    }
  });

  test("renders inline code in normal lines", () => {
    const state = { inCodeBlock: false };
    const lines = renderLogLinesWithMarkdown(
      "plain `snippet` text",
      state,
      (v) => String(v)
    );

    expect(lines).toEqual([
      "plain {yellow-fg}snippet{/yellow-fg} text",
    ]);
  });

  test("does not call escape function for empty lines", () => {
    const state = { inCodeBlock: false };
    const escapeFn = jest.fn((v) => `<${v}>`);
    const lines = renderLogLinesWithMarkdown("\nhello\n", state, escapeFn);
    expect(lines).toEqual(["", "<hello>", ""]);
    expect(escapeFn).toHaveBeenCalledTimes(1);
  });

  test("renders Error lines in red for visibility", () => {
    const state = { inCodeBlock: false };
    const lines = renderLogLinesWithMarkdown(
      "Error: fetch failed",
      state,
      (v) => String(v)
    );
    expect(lines).toEqual([
      "{red-fg}Error: fetch failed{/red-fg}",
    ]);
  });

  test("shouldEnterAgentSelection only when input is empty", () => {
    expect(shouldEnterAgentSelection("")).toBe(true);
    expect(shouldEnterAgentSelection("   ")).toBe(true);
    expect(shouldEnterAgentSelection("@codex-1")).toBe(false);
    expect(shouldEnterAgentSelection("hello")).toBe(false);
  });

  test("resolveAgentSelectionOnDown enters once then holds", () => {
    expect(resolveAgentSelectionOnDown({
      agentSelectionMode: false,
      selectedAgentIndex: -1,
      totalAgents: 3,
    })).toEqual({ action: "enter", index: 0 });

    expect(resolveAgentSelectionOnDown({
      agentSelectionMode: true,
      selectedAgentIndex: 1,
      totalAgents: 3,
    })).toEqual({ action: "hold", index: 1 });
  });

  test("cycleAgentSelectionIndex rotates by left/right", () => {
    expect(cycleAgentSelectionIndex(0, 3, "left")).toBe(2);
    expect(cycleAgentSelectionIndex(2, 3, "right")).toBe(0);
    expect(cycleAgentSelectionIndex(-1, 3, "right")).toBe(1);
  });

  test("shouldClearAgentSelectionOnUp clears only in selection mode with empty input", () => {
    expect(shouldClearAgentSelectionOnUp({
      agentSelectionMode: true,
      inputValue: "",
    })).toBe(true);
    expect(shouldClearAgentSelectionOnUp({
      agentSelectionMode: true,
      inputValue: "typing",
    })).toBe(false);
    expect(shouldClearAgentSelectionOnUp({
      agentSelectionMode: false,
      inputValue: "",
    })).toBe(false);
  });

  test("arrow-up clears @ target before walking history when draft is empty", () => {
    // Documents the intended priority: agent-selection clear wins over
    // history recall whenever the draft is empty in selection mode.
    const inSelectionEmpty = shouldClearAgentSelectionOnUp({
      agentSelectionMode: true,
      inputValue: "",
    });
    const inSelectionWithDraft = shouldClearAgentSelectionOnUp({
      agentSelectionMode: true,
      inputValue: "hello",
    });
    expect(inSelectionEmpty).toBe(true);
    expect(inSelectionWithDraft).toBe(false);
  });

  test("moveCursorHorizontally clamps within input bounds", () => {
    expect(moveCursorHorizontally(0, "hello", "left")).toBe(0);
    expect(moveCursorHorizontally(0, "hello", "right")).toBe(1);
    expect(moveCursorHorizontally(4, "hello", "right")).toBe(5);
    expect(moveCursorHorizontally(5, "hello", "right")).toBe(5);
    expect(moveCursorHorizontally(3, "hello", "left")).toBe(2);
  });

  test("input cursor helpers clamp and find logical line bounds", () => {
    expect(clampCursorPos(20, "hello")).toBe(5);
    expect(clampCursorPos(-2, "hello")).toBe(0);
    expect(findLogicalLineStart("aa\nbbb\nc", 5)).toBe(3);
    expect(findLogicalLineEnd("aa\nbbb\nc", 5)).toBe(6);
  });

  test("input cursor helpers move across wrapped visual lines", () => {
    const text = "abcdef";
    expect(moveCursorToVisualLineBoundary({
      cursorPos: 4,
      inputValue: text,
      width: 3,
      boundary: "start",
    })).toBe(3);
    expect(moveCursorToVisualLineBoundary({
      cursorPos: 4,
      inputValue: text,
      width: 3,
      boundary: "end",
    })).toBe(6);
    expect(moveCursorVertically({
      cursorPos: 4,
      inputValue: text,
      width: 3,
      direction: "up",
    })).toMatchObject({ moved: true, nextCursorPos: 1 });
    expect(moveCursorVertically({
      cursorPos: 1,
      inputValue: text,
      width: 3,
      direction: "up",
    })).toMatchObject({ moved: false, boundary: "top" });
  });

  test("input word helpers match shell-style editing", () => {
    expect(deleteWordBeforeCursor("alpha beta  ", 12)).toEqual({
      value: "alpha",
      cursorPos: 5,
    });
    expect(moveCursorByWord("alpha beta", 10, "backward")).toBe(6);
    expect(moveCursorByWord("alpha beta", 0, "forward")).toBe(5);
  });

  test("resolveHistoryDownTransition moves through history then stops at latest", () => {
    expect(resolveHistoryDownTransition({
      inputHistory: ["a", "b", "c"],
      historyIndex: 1,
      currentValue: "b",
    })).toEqual({
      moved: true,
      nextHistoryIndex: 2,
      nextValue: "c",
    });

    expect(resolveHistoryDownTransition({
      inputHistory: ["a", "b", "c"],
      historyIndex: 2,
      currentValue: "c",
    })).toEqual({
      moved: true,
      nextHistoryIndex: 3,
      nextValue: "",
    });

    expect(resolveHistoryDownTransition({
      inputHistory: ["a", "b", "c"],
      historyIndex: 3,
      currentValue: "",
    })).toEqual({
      moved: false,
      nextHistoryIndex: 3,
      nextValue: "",
    });

    expect(resolveHistoryDownTransition({
      inputHistory: ["a", "b", "c"],
      historyIndex: 3,
      currentValue: "draft",
    })).toEqual({
      moved: false,
      nextHistoryIndex: 3,
      nextValue: "draft",
    });
  });

  test("filterSelectableAgents excludes current subscriber", () => {
    const all = [
      { fullId: "ucode:abc123", nickname: "self" },
      { fullId: "ufoo-agent", type: "ufoo-agent", nickname: "ufoo-agent" },
      { fullId: "codex:111111", nickname: "codex-1" },
      { fullId: "claude-code:222222", nickname: "claude-1" },
    ];
    const filtered = filterSelectableAgents(all, "ucode:abc123");
    expect(filtered).toEqual([
      { fullId: "codex:111111", nickname: "codex-1" },
      { fullId: "claude-code:222222", nickname: "claude-1" },
    ]);
  });

  test("stripLeakedEscapeTags removes leaked blessed escape markers", () => {
    const input = "line1\n{/escape}\nline2 {escape}x{/escape}";
    expect(stripLeakedEscapeTags(input)).toBe("line1\n\nline2 x");
  });

  test("stripLeakedEscapeTags removes case/space variants", () => {
    const input = "a {/ Escape } b { ESCAPE } c";
    expect(stripLeakedEscapeTags(input)).toBe("a  b  c");
  });

  test("stripLeakedEscapeTags removes loose escape variants inside braces", () => {
    const input = "x { /escape } y {escape!!!} z {foo escape bar}";
    expect(stripLeakedEscapeTags(input)).toBe("x  y  z ");
  });

  test("stripLeakedEscapeTags removes dangling escape prefixes without closing brace", () => {
    const input = "head {/escape tail { /esc";
    expect(stripLeakedEscapeTags(input)).toBe("head ");
  });

  test("createEscapeTagStripper removes split escape tags across chunks", () => {
    const stripper = createEscapeTagStripper();
    expect(stripper.write("{esc")).toBe("");
    expect(stripper.write("ape}abc{/esc")).toBe("abc");
    expect(stripper.write("ape}def")).toBe("def");
    expect(stripper.flush()).toBe("");
  });

  test("createEscapeTagStripper keeps normal text while flushing trailing partial tag", () => {
    const stripper = createEscapeTagStripper();
    expect(stripper.write("hello {")).toBe("hello ");
    expect(stripper.write("/escape")).toBe("");
    expect(stripper.flush()).toBe("");
  });

  test("createEscapeTagStripper removes split escape tags with spaces", () => {
    const stripper = createEscapeTagStripper();
    expect(stripper.write("{ /es")).toBe("");
    expect(stripper.write("cape }ok")).toBe("ok");
    expect(stripper.flush()).toBe("");
  });

  test("formatPendingElapsed renders seconds suffix", () => {
    expect(formatPendingElapsed(0)).toBe("0 s");
    expect(formatPendingElapsed(65000)).toBe("65 s");
    expect(formatPendingElapsed(3661000)).toBe("3661 s");
  });

  test("normalizeBashToolCommand includes command, exit code, and background log actions", () => {
    expect(normalizeBashToolCommand(
      { command: "ls -la" },
      { code: 0 }
    )).toBe("ls -la · exit 0");
    expect(normalizeBashToolCommand(
      { cmd: "pwd" },
      {}
    )).toBe("pwd");
    expect(normalizeBashToolCommand(
      { command: "npm run dev", background: true },
      { kind: "background_bash", backgroundId: "bg_abc", status: "running" }
    )).toBe("bg · npm run dev · bg_abc · running");
    expect(normalizeBashToolCommand(
      { action: "logs", backgroundId: "bg_abc", offset: 128 },
      { kind: "background_bash", status: "running" }
    )).toBe("bg logs · bg_abc · @128 · running");
    expect(normalizeBashToolCommand(
      { action: "list" },
      { kind: "background_bash", action: "list", runningCount: 1, count: 2 }
    )).toBe("bg list · 1/2 running");
  });

  test("normalizeToolLogDetail covers read/write/edit/artifact_read/recall_turn", () => {
    const {
      normalizeToolLogDetail,
    } = require("../../../src/ui/format");
    expect(normalizeToolLogDetail("read", { path: "src/code/context/assembler.js" }))
      .toBe("src/code/context/assembler.js");
    expect(normalizeToolLogDetail("write", { path: "a.txt" })).toBe("a.txt");
    expect(normalizeToolLogDetail("edit", { path: "b.txt" })).toBe("b.txt");
    expect(normalizeToolLogDetail("artifact_read", { artifactId: "artifact_1", startLine: 2, endLine: 4 }))
      .toBe("artifact_1 · L2-L4");
    expect(normalizeToolLogDetail("recall_turn", { mode: "search", query: "JWT_TTL_SEC" }))
      .toBe("search · JWT_TTL_SEC");
    expect(normalizeToolLogDetail("recall_turn", { mode: "detail", turn_id: "turn_1", page: 2 }))
      .toBe("detail · turn_1 · p2");
    expect(normalizeToolLogDetail("bash", { command: "ls" }, { code: 1 })).toBe("ls · exit 1");
  });

  test("normalizeToolMergeEntry normalizes fields for fold rendering", () => {
    expect(normalizeToolMergeEntry({
      tool: "READ",
      detail: "AGENTS.md",
      isError: true,
      errorText: "not found",
    })).toEqual({
      tool: "read",
      detail: "AGENTS.md",
      isError: true,
      errorText: "not found",
      summary: "read · AGENTS.md",
    });
  });

  test("appendToolMergeEntry starts a fresh group when scope changes", () => {
    const first = appendToolMergeEntry(null, { tool: "read" }, 1, 1);
    const sameScope = appendToolMergeEntry(first, { tool: "bash" }, 1, 2);
    const nextScope = appendToolMergeEntry(sameScope, { tool: "edit" }, 2, 3);

    expect(sameScope.entries.map((entry) => entry.tool)).toEqual(["read", "bash"]);
    expect(nextScope.id).toBe(3);
    expect(nextScope.scope).toBe(2);
    expect(nextScope.entries.map((entry) => entry.tool)).toEqual(["edit"]);
  });

  test("buildMergedToolSummaryText summarizes consecutive tool calls", () => {
    expect(buildMergedToolSummaryText([])).toBe("Ran tool");
    expect(buildMergedToolSummaryText([{ tool: "bash", detail: "ls -la" }])).toBe("Ran bash · ls -la");
    expect(buildMergedToolSummaryText([
      { tool: "read", detail: "AGENTS.md" },
      { tool: "bash", detail: "ls -la" },
    ])).toBe(
      "Ran read · AGENTS.md · … +1 calls"
    );
  });

  test("buildMergedToolExpandedLines returns expanded rows", () => {
    expect(buildMergedToolExpandedLines([
      { tool: "read", detail: "AGENTS.md" },
      { tool: "bash", detail: "ls -la", isError: true, errorText: "exit 1" },
    ])).toEqual([
      "Read AGENTS.md",
      "Bash ls -la · error: exit 1",
    ]);
  });

  test("buildMergedToolExpandedLines keeps multiline commands on one row", () => {
    expect(buildMergedToolExpandedLines([
      { tool: "bash", detail: "grep first\ntry { second }\n\"quoted\"" },
    ])).toEqual([
      "Bash grep first try { second } \"quoted\"",
    ]);
  });

  test("splitStreamingLogChunk drops tool-call leading blank line only", () => {
    expect(splitStreamingLogChunk("", "\nanalysis done", {
      dropLeadingBlank: true,
    })).toEqual({
      lines: [],
      buffer: "analysis done",
      sawVisible: true,
    });

    expect(splitStreamingLogChunk("", "first\n\nsecond", {
      dropLeadingBlank: true,
    })).toEqual({
      lines: ["first", ""],
      buffer: "second",
      sawVisible: true,
    });
  });

  test("a streamed turn displays thinking and its tool group until it finishes", () => {
    const { createSegmentedStreamSession } = require("../../../src/ui/rustUcodeHost");
    const { createAgentSurface, projectSurfaceEvent } = require("../../../src/ui/agentSurface");
    const { createToolMergePublisher } = require("../../../src/ui/toolMergeBridge");

    const surface = createAgentSurface({ maxEntries: 100 });
    const events = [];
    const publish = (name, payload) => {
      events.push(projectSurfaceEvent(surface, name, payload));
    };
    const manualTools = createToolMergePublisher(publish);
    const session = createSegmentedStreamSession({
      baseId: "nl-seg",
      publish,
      thinking: { reset: jest.fn(), onThinkingDelta: jest.fn() },
    });

    session.onThinkingDelta("检查");
    session.onThinkingDelta("文件");
    // Even if a tool executes first on Step 1 before the model speaks on Step 2,
    // the assistant bubble is placed ABOVE the single accumulating tool group.
    session.onToolLog({ tool: "read", phase: "end", args: { path: "scene.js" }, result: { ok: true } });
    session.onDelta("我会把直杆状的腿改成自然收细的鸟腿。");
    session.onToolLog({ tool: "bash", phase: "end", args: { command: "pwd" }, result: { ok: true } });
    session.onToolLog({ tool: "read", phase: "end", args: { path: "AGENTS.md" }, result: { ok: true } });
    manualTools.pushTool({ tool: "read", detail: "manual.txt" });
    manualTools.flush();
    session.onThinkingDelta("**正在规划场景**");
    // Step 3 commentary replaces Step 2 commentary in-place (only 1 assistant bubble shown)
    session.onDelta("\n现在开始修改 scene.js。");
    session.onToolLog({ tool: "edit", phase: "end", args: { path: "scene.js" }, result: { ok: true } });
    // Final step updates the single assistant bubble to the latest text
    session.onDelta("全部完成");
    session.onDelta("！");

    const snap = surface.snapshot();
    expect(snap.busy).toBe(true);
    expect(snap.entries.map((entry) => entry.kind)).toEqual([
      "assistant",
      "thinking",
      "tool",
      "tool",
    ]);
    expect(snap.entries[0].id).toBe("nl-seg");
    expect(snap.entries[0].text).toContain("全部完成！");
    expect(snap.entries[0].text).not.toContain("我会把直杆状的腿改成");
    expect(snap.entries[0].text).not.toContain("现在开始修改");
    expect(snap.entries[1].text).toContain("检查文件");
    expect(snap.entries[2].detail).toContain("Read scene.js");
    expect(snap.entries[2].detail).toContain("Edit scene.js");
    expect(snap.entries[3].detail).toContain("Read manual.txt");

    session.finish();
    expect(events.at(-1)).toEqual({
      name: "stream.done",
      payload: {
        id: "nl-seg",
        thinking_id: snap.entries[1].id,
        tool_group_id: snap.entries[2].id,
        duration_ms: expect.any(Number),
        ended_at: expect.any(String),
        outcome: "completed",
      },
    });
    expect(surface.snapshot()).toMatchObject({
      busy: false,
      last_turn_duration_ms: expect.any(Number),
      last_turn_outcome: "completed",
      entries: [snap.entries[0], snap.entries[3]],
    });
  });
});
