import type { PermissionMode } from "./types";

// These describe ufoo's default adapter options. Explicit SDK options and
// external clients can impose a different policy.
export const enginePolicies = {
  "Main · ucode": {
    supervised: "Blocks file writes, shell, browser and Mac control tools.",
    auto_edit: "Granted tools can edit files and run commands without a prompt.",
    full_access: "Granted tools can run without a prompt. Tool grants still apply.",
  },
  "Codex SDK": {
    supervised: "Workspace writes and network are enabled. The SDK may request approval.",
    auto_edit: "Full filesystem access and network. The SDK uses on-failure approval.",
    full_access: "Full filesystem access and network. SDK approval is disabled.",
  },
  "Claude SDK": {
    supervised: "Uses the SDK default permission checks.",
    auto_edit: "Uses acceptEdits. Other tools follow SDK permission checks.",
    full_access: "Requests bypassPermissions from the SDK.",
  },
  ACP: {
    supervised: "Host writes need approval. Other checks depend on the ACP client.",
    auto_edit: "Allows read and edit requests. Other requests may need approval.",
    full_access: "Automatically accepts permission requests sent to ufoo.",
  },
} satisfies Record<string, Record<PermissionMode, string>>;

export function permissionEngine(type: string) {
  const engine = type.trim().toLowerCase();
  if (["ucode", "main", "ufoo-agent"].includes(engine)) return "Main · ucode";
  if (["codex", "codex-cli"].includes(engine)) return "Codex SDK";
  if (["claude", "claude-code", "claude-cli"].includes(engine)) return "Claude SDK";
  if (/^(?:acp\b|agy\b|gemini\b|antigravity\b)/.test(engine)) return "ACP";
  return null;
}
