"use strict";

/**
 * Resolve / spawn ufoo-tui. Terminal UI is Rust-only.
 *
 * UFOO_TUI=auto|rust → rust when binary+version probe OK, else error.
 */

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const PROTOCOL = "ufoo-ui/1";

function normalizeTuiMode(value = process.env.UFOO_TUI) {
  const raw = String(value || "auto").trim().toLowerCase();
  if (raw === "rust") return "rust";
  return "auto";
}

function candidateBinaryPaths() {
  const out = [];
  if (process.env.UFOO_TUI_BIN) {
    out.push(String(process.env.UFOO_TUI_BIN));
    return out;
  }
  const platform = `${process.platform}-${process.arch}`;
  const root = path.resolve(__dirname, "../..");
  out.push(path.join(root, "target/release/ufoo-tui"));
  out.push(path.join(root, "target/debug/ufoo-tui"));
  out.push(path.join(root, "crates/ufoo-tui/target/release/ufoo-tui"));
  out.push(path.join(root, "crates/ufoo-tui/target/debug/ufoo-tui"));
  out.push(path.join(root, "dist/tui", platform, "ufoo-tui"));
  try {
    const optional = require.resolve(`@u-foo/tui-${platform}/ufoo-tui`);
    out.push(optional);
  } catch {
    // optional package not installed
  }
  return out;
}

function resolveUfooTuiBinary() {
  for (const candidate of candidateBinaryPaths()) {
    try {
      if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // continue
    }
  }
  return null;
}

function probeBinaryVersion(binaryPath) {
  try {
    const result = spawnSync(binaryPath, ["--version"], {
      encoding: "utf8",
      timeout: 3000,
    });
    if (result.status !== 0) return null;
    return String(result.stdout || result.stderr || "").trim();
  } catch {
    return null;
  }
}

function resolveTuiLaunchPlan({
  mode = normalizeTuiMode(),
  surface = "chat",
} = {}) {
  const normalized = normalizeTuiMode(mode);
  const binary = resolveUfooTuiBinary();
  const version = binary ? probeBinaryVersion(binary) : null;

  if (!binary || !version) {
    return {
      mode: "error",
      binary,
      version,
      protocol: PROTOCOL,
      reason: binary ? "version_probe_failed" : "binary_missing",
      surface,
    };
  }

  return {
    mode: "rust",
    binary,
    version,
    protocol: PROTOCOL,
    reason: normalized === "rust" ? "forced_rust" : "auto_prefer_rust",
    surface,
  };
}

function assertInteractiveTty({
  surface = "chat",
  stdin = process.stdin,
  stdout = process.stdout,
  env = process.env,
} = {}) {
  const hasStdinTty = Boolean(stdin && stdin.isTTY);
  const hasStdoutTty = Boolean(stdout && stdout.isTTY);
  const dumbTerm = String(env?.TERM || "").trim().toLowerCase() === "dumb";
  if (hasStdinTty && hasStdoutTty && !dumbTerm) {
    return { ok: true };
  }
  const commandName = surface === "ucode" ? "ucode" : "ufoo chat";
  const alternatives = surface === "ucode"
    ? "Use `ucode --acp`, `ucode --print <prompt>`, or run inside an interactive terminal."
    : "Use non-interactive commands (`ufoo status`, `ufoo bus status --json`, `ufoo bus wait`, `ufoo mcp`, `ufoo acp`) or run inside an interactive terminal.";
  const reason = dumbTerm
    ? "TERM=dumb does not support interactive terminal UI"
    : (!hasStdinTty && !hasStdoutTty
      ? "stdin and stdout are not attached to a TTY"
      : (!hasStdinTty ? "stdin is not a TTY" : "stdout is not a TTY"));
  const err = new Error(
    `${commandName} requires an interactive TTY (${reason}). ${alternatives}`
  );
  err.code = "UFOO_TTY_REQUIRED";
  err.surface = surface;
  throw err;
}

module.exports = {
  PROTOCOL,
  assertInteractiveTty,
  normalizeTuiMode,
  resolveUfooTuiBinary,
  probeBinaryVersion,
  resolveTuiLaunchPlan,
  candidateBinaryPaths,
};
