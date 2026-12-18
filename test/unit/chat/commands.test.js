const {
  COMMAND_REGISTRY,
  buildCommandRegistry,
  getChatCommandCatalog,
  describeCommandForChat,
  parseCommand,
  shouldEchoCommandInChat,
  parseAtTarget,
} = require("../../../src/app/chat/commands");

describe("chat command helpers", () => {
  test("COMMAND_REGISTRY keeps priority order for launch/group/bus/ctx", () => {
    const cmds = COMMAND_REGISTRY.map((item) => item.cmd);
    expect(cmds.indexOf("/launch")).toBeLessThan(cmds.indexOf("/group"));
    expect(cmds.indexOf("/group")).toBeLessThan(cmds.indexOf("/bus"));
    expect(cmds.indexOf("/bus")).toBeLessThan(cmds.indexOf("/ctx"));
    expect(COMMAND_REGISTRY.find((item) => item.cmd === "/launch").order).toBe(0);
    expect(COMMAND_REGISTRY.find((item) => item.cmd === "/group").order).toBe(1);
  });

  test("buildCommandRegistry sorts subcommands alphabetically", () => {
    const tree = {
      "/z": { desc: "z", children: { beta: { desc: "" }, alpha: { desc: "" } } },
    };
    const registry = buildCommandRegistry(tree);
    expect(registry).toHaveLength(1);
    expect(registry[0].subcommands.map((s) => s.cmd)).toEqual(["alpha", "beta"]);
  });

  test("project-mode catalog excludes global commands without changing the full catalog", () => {
    const project = getChatCommandCatalog();
    const global = getChatCommandCatalog({ globalMode: true });
    expect(project.commands.map((item) => item.cmd)).toEqual(
      global.commands.map((item) => item.cmd).filter((cmd) => !["/open", "/project"].includes(cmd))
    );
    expect(project.commandTree["/open"]).toBeUndefined();
    expect(project.commandTree["/project"]).toBeUndefined();
    expect(global.commandTree["/open"]).toBeDefined();
    expect(global.commandTree["/project"].children.switch).toBeDefined();
  });

  test.each(["/", "/op", "/pro", "/project", "/project ", "/project s"])(
    "global-only completions for %j are visible only in global mode",
    (text) => {
      const { buildCompletions } = require("../../../src/ui/format");
      const completions = (globalMode) => buildCompletions({
        text, limit: 100, ...getChatCommandCatalog({ globalMode }),
      });
      const isGlobalCommand = (item) => /^\/(open|project)(?:\s|$)/.test(item.label);
      expect(completions(false).filter(isGlobalCommand)).toEqual([]);
      expect(completions(true).filter(isGlobalCommand).length).toBeGreaterThan(0);
    }
  );

  test.each([false, true])("normal completions retain priority and subcommands with globalMode=%s", (globalMode) => {
    const { buildCompletions } = require("../../../src/ui/format");
    const catalog = getChatCommandCatalog({ globalMode });
    expect(buildCompletions({ text: "/", ...catalog }).slice(0, 4).map((item) => item.label))
      .toEqual(["/launch", "/group", "/bus", "/ctx"]);
    expect(buildCompletions({ text: "/window ", ...catalog }).map((item) => item.label))
      .toEqual(["/window main", "/window side", "/window multi"]);
  });

  test("window completion exposes the three full commands and removes multi", () => {
    const { buildCompletions } = require("../../../src/ui/format");
    const { COMMAND_TREE } = require("../../../src/app/chat/commands");
    expect(COMMAND_REGISTRY.find((entry) => entry.cmd === "/multi")).toBeUndefined();
    const completions = (text) => buildCompletions({ text, commands: COMMAND_REGISTRY, commandTree: COMMAND_TREE });
    expect(completions("/window ").map((item) => item.label)).toEqual([
      "/window main", "/window side", "/window multi",
    ]);
    for (const command of ["/window main", "/window side", "/window multi"]) {
      expect(completions(command)).toEqual([]);
    }
  });

  test("launch command exposes ucode subcommand", () => {
    const launch = COMMAND_REGISTRY.find((item) => item.cmd === "/launch");
    expect(launch).toBeTruthy();
    expect((launch.subcommands || []).some((sub) => sub.cmd === "ucode")).toBe(true);
  });

  test("launch subcommands are ordered codex / claude / agy / ucode", () => {
    const launch = COMMAND_REGISTRY.find((item) => item.cmd === "/launch");
    expect((launch.subcommands || []).map((sub) => sub.cmd)).toEqual([
      "codex",
      "claude",
      "agy",
      "ucode",
    ]);
  });

  test("settings command exposes worker and ucode subsections", () => {
    const settings = COMMAND_REGISTRY.find((item) => item.cmd === "/settings");
    expect(settings).toBeTruthy();
    expect((settings.subcommands || []).some((sub) => sub.cmd === "show")).toBe(true);
    expect((settings.subcommands || []).some((sub) => sub.cmd === "agent")).toBe(true);
    expect((settings.subcommands || []).some((sub) => sub.cmd === "worker")).toBe(true);
    expect((settings.subcommands || []).some((sub) => sub.cmd === "router")).toBe(false);
    expect((settings.subcommands || []).some((sub) => sub.cmd === "ucode")).toBe(true);
    const agent = (settings.subcommands || []).find((sub) => sub.cmd === "agent");
    expect((agent.subcommands || []).map((sub) => sub.cmd)).toEqual([
      "show",
      "set",
      "clear",
      "codex",
      "claude",
      "custom",
      "model",
      "thinking",
    ]);
  });

  test("settings completions show the current Codex and Claude defaults", () => {
    const { buildCompletions } = require("../../../src/ui/format");
    const rows = buildCompletions({ text: "/settings agent ", ...getChatCommandCatalog() });
    expect(rows.find((row) => row.label === "/settings agent codex").description).toContain("gpt-6.1-sol · medium");
    expect(rows.find((row) => row.label === "/settings agent claude").description).toContain("claude-opus-5-5");
  });

  test("cron command is exposed", () => {
    const cron = COMMAND_REGISTRY.find((item) => item.cmd === "/cron");
    expect(cron).toBeTruthy();
    expect((cron.subcommands || []).some((sub) => sub.cmd === "start")).toBe(true);
    expect((cron.subcommands || []).some((sub) => sub.cmd === "list")).toBe(true);
    expect((cron.subcommands || []).some((sub) => sub.cmd === "stop")).toBe(true);
  });

  test("the removed mode command is absent from the dashboard registry", () => {
    expect(COMMAND_REGISTRY.find((item) => item.cmd === "/mode")).toBeUndefined();
  });

  test("provider command exposes agent-provider subcommands", () => {
    const provider = COMMAND_REGISTRY.find((item) => item.cmd === "/provider");
    expect(provider).toBeTruthy();
    expect((provider.subcommands || []).map((sub) => sub.cmd)).toEqual([
      "show",
      "codex",
      "claude",
      "agy",
      "kimi",
      "custom",
    ]);
  });

  test("group command is exposed", () => {
    const group = COMMAND_REGISTRY.find((item) => item.cmd === "/group");
    expect(group).toBeTruthy();
    expect((group.subcommands || []).some((sub) => sub.cmd === "run")).toBe(true);
    expect(group.subcommands[0].cmd).toBe("run");
    expect(group.subcommands[1].cmd).toBe("diagram");
    expect((group.subcommands || []).some((sub) => sub.cmd === "status")).toBe(true);
    expect((group.subcommands || []).some((sub) => sub.cmd === "stop")).toBe(true);
    expect((group.subcommands || []).some((sub) => sub.cmd === "template")).toBe(true);
  });

  test("project command is exposed for switch spike", () => {
    const project = COMMAND_REGISTRY.find((item) => item.cmd === "/project");
    expect(project).toBeTruthy();
    expect((project.subcommands || []).some((sub) => sub.cmd === "list")).toBe(true);
    expect((project.subcommands || []).some((sub) => sub.cmd === "current")).toBe(true);
    expect((project.subcommands || []).some((sub) => sub.cmd === "switch")).toBe(true);
  });

  test("role command is exposed with list subcommand", () => {
    const role = COMMAND_REGISTRY.find((item) => item.cmd === "/role");
    expect(role).toBeTruthy();
    expect(role.desc).toBe("Assign preset role to an existing agent");
    expect((role.subcommands || []).some((sub) => sub.cmd === "assign")).toBe(true);
    expect((role.subcommands || []).some((sub) => sub.cmd === "list")).toBe(true);
  });

  test("solo command is exposed with run and list subcommands", () => {
    const solo = COMMAND_REGISTRY.find((item) => item.cmd === "/solo");
    expect(solo).toBeTruthy();
    expect(solo.desc).toBe("Solo role agent operations");
    expect((solo.subcommands || []).some((sub) => sub.cmd === "run")).toBe(true);
    expect((solo.subcommands || []).some((sub) => sub.cmd === "list")).toBe(true);
  });

  test("open command is exposed", () => {
    const open = COMMAND_REGISTRY.find((item) => item.cmd === "/open");
    expect(open).toBeTruthy();
    expect(open.desc).toBe("Open project path in global mode");
  });

  test("mcp command is exposed with external and diagnostic subcommands", () => {
    const mcp = COMMAND_REGISTRY.find((item) => item.cmd === "/mcp");
    expect(mcp).toBeTruthy();
    expect((mcp.subcommands || []).map((sub) => sub.cmd)).toEqual([
      "list",
      "test",
      "status",
      "tools",
      "help",
    ]);
  });

  test("ucodeconfig command is not exposed", () => {
    const ucodeconfig = COMMAND_REGISTRY.find((item) => item.cmd === "/ucodeconfig");
    expect(ucodeconfig).toBeFalsy();
  });

  test("ufoo command is exposed", () => {
    const ufoo = COMMAND_REGISTRY.find((item) => item.cmd === "/ufoo");
    expect(ufoo).toBeTruthy();
    expect(ufoo.desc).toBe("ufoo protocol");
  });

  test("parseCommand handles quoted args", () => {
    expect(parseCommand("hello")).toBeNull();
    expect(parseCommand("/launch codex \"nickname with space\"")).toEqual({
      command: "launch",
      args: ["codex", "nickname with space"],
    });
  });

  test("parseAtTarget extracts target and optional message", () => {
    expect(parseAtTarget("hello")).toBeNull();
    expect(parseAtTarget("@codex")).toEqual({ target: "codex", message: "" });
    expect(parseAtTarget("@codex hi there")).toEqual({ target: "codex", message: "hi there" });
  });

  test("shouldEchoCommandInChat keeps slash commands visible as friendly summaries", () => {
    expect(shouldEchoCommandInChat("/group run build-lane")).toBe(true);
    expect(shouldEchoCommandInChat("/group status build-lane")).toBe(true);
    expect(shouldEchoCommandInChat("/status")).toBe(true);
  });

  test("describeCommandForChat maps raw slash commands to friendly summaries", () => {
    expect(describeCommandForChat("/launch codex nickname=qa")).toBe("Launching a codex named qa");
    expect(describeCommandForChat("/launch claude count=2 window")).toBe("Launching 2 claude agents in a new window");
    expect(describeCommandForChat("/group run build-lane")).toBe("Launching group build-lane");
    expect(describeCommandForChat("/bus rename codex:1 qa")).toBe("Renaming codex:1 to qa");
    expect(describeCommandForChat("/mcp tools")).toBe("Listing MCP tools");
  });
});
