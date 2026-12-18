const { INTERNAL_AGENT_TYPES, INTERNAL_WORKER_AGENT_PATTERN, normalizeInternalAgentType, isInternalAgentMeta } = require("../../../src/runtime/contracts/agentMode");
const { CONTROLLER_TOOL_SCHEMAS } = require("../../../src/tools/controllerSchemas");
const { LAUNCH_AGENT_SCHEMA } = require("../../../src/tools/schemaFixtures");

describe("internal worker boundary", () => {
  test("tool catalogs expose exactly the internal and acp runners that exist", () => {
    expect(INTERNAL_AGENT_TYPES).toEqual(["codex", "claude", "ucode", "agy"]);
    expect(CONTROLLER_TOOL_SCHEMAS.delegate_task.input_schema.properties.agent.pattern).toBe(INTERNAL_WORKER_AGENT_PATTERN);
    expect(LAUNCH_AGENT_SCHEMA.input_schema.properties.agent.pattern).toBe(INTERNAL_WORKER_AGENT_PATTERN);
    const re = new RegExp(INTERNAL_WORKER_AGENT_PATTERN);
    for (const valid of [...INTERNAL_AGENT_TYPES, "acp:cursor", "acp:gemini"]) {
      expect(re.test(valid)).toBe(true);
    }
    for (const invalid of ["grok", "kimi", "ufoo", "ufoo-code", "acp:"]) {
      expect(re.test(invalid)).toBe(false);
    }
    expect(normalizeInternalAgentType("claude-code")).toBe("claude");
    expect(normalizeInternalAgentType("antigravity")).toBe("agy");
    expect(normalizeInternalAgentType("agy")).toBe("agy");
    expect(normalizeInternalAgentType("acp:cursor")).toBe("acp-cursor");
  });
  test.each(["grok", "kimi", "ufoo", "ufoo-code", "unknown"])("type %s cannot enter the managed roster", (type) => {
    expect(normalizeInternalAgentType(type)).toBe("");
    expect(isInternalAgentMeta({ agent_type: type, launch_mode: "internal" })).toBe(false);
  });
  test("wrapper and external registrations stay outside the panel", () => {
    expect(isInternalAgentMeta({ agent_type: "codex", launch_mode: "terminal" })).toBe(false);
    expect(isInternalAgentMeta({ agent_type: "claude-code", launch_mode: "mcp" })).toBe(false);
    expect(isInternalAgentMeta({ agent_type: "ucode", launch_mode: "internal" })).toBe(true);
    expect(isInternalAgentMeta({ agent_type: "agy", launch_mode: "internal" })).toBe(true);
    expect(isInternalAgentMeta({ id: "codex:child", launch_mode: "internal" })).toBe(true);
  });
});
