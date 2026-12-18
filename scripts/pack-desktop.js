#!/usr/bin/env node
/* eslint-disable no-console */
"use strict";

/**
 * Self-contained bundler & runtime stager for Ufoo macOS Desktop (`Ufoo.app`).
 *
 * Stages into `crates/ufoo-desktop/resources/runtime/`:
 *   - `bin/node`     (Managed Node.js executable)
 *   - `bin/ufoo-tui` (Rust TUI binary for seamless CLI handoff)
 *   - `ufoo-core/`   (Complete ufoo JS runtime + production node_modules)
 *   - `shims/`       (Portable CLI shims: ufoo, ucode)
 *
 * Usage:
 *   node scripts/pack-desktop.js --icons-only               # export logo assets (requires rsvg-convert)
 *   node scripts/pack-desktop.js --stage-only               # build frontend + tui + stage runtime
 *   node scripts/pack-desktop.js                            # full stage + cargo build -p ufoo-desktop --release
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const DESKTOP_CRATE = path.join(ROOT, "crates", "ufoo-desktop");
const ICONS_DIR = path.join(DESKTOP_CRATE, "icons");
const BROWSER_ICONS_DIR = path.join(ROOT, "extensions", "ufoo-browser", "icons");
const STAGED_RUNTIME = path.join(DESKTOP_CRATE, "resources", "runtime");

function createIcoFromPng(pngBuf, size = 32) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);

  const entry = Buffer.alloc(16);
  entry[0] = size === 256 ? 0 : size;
  entry[1] = size === 256 ? 0 : size;
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(pngBuf.length, 8);
  entry.writeUInt32LE(22, 12);

  return Buffer.concat([header, entry, pngBuf]);
}

function ensureDesktopIcons() {
  const web = path.join(ROOT, "apps", "desktop", "public");
  const mark = path.join(web, "icon.svg");
  const desktop = path.join(ROOT, "apps", "desktop", "desktop-icon.svg");
  const render = (source, dir, name, size) => {
    runChecked("rsvg-convert", ["-w", String(size), "-h", String(size), source, "-o", path.join(dir, name)]);
  };

  for (const size of [16, 32, 48, 128]) render(mark, BROWSER_ICONS_DIR, `icon-${size}.png`, size);
  for (const [name, size] of [["favicon-96x96.png", 96], ["apple-touch-icon.png", 180], ["icon-192.png", 192], ["icon-512.png", 512]]) {
    render(mark, web, name, size);
  }
  fs.writeFileSync(path.join(web, "favicon.ico"), createIcoFromPng(fs.readFileSync(path.join(BROWSER_ICONS_DIR, "icon-32.png"))));

  // Only native desktop launchers use the framed artwork.
  for (const [name, size] of [["32x32.png", 32], ["128x128.png", 128], ["128x128@2x.png", 256], ["icon.png", 512]]) {
    render(desktop, ICONS_DIR, name, size);
  }
  fs.writeFileSync(path.join(ICONS_DIR, "icon.ico"), createIcoFromPng(fs.readFileSync(path.join(ICONS_DIR, "32x32.png"))));

  if (process.platform === "darwin") {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-icon-"));
    try {
      const iconset = path.join(temp, "Ufoo.iconset");
      fs.mkdirSync(iconset);
      for (const size of [16, 32, 128, 256, 512]) {
        render(desktop, iconset, `icon_${size}x${size}.png`, size);
        render(desktop, iconset, `icon_${size}x${size}@2x.png`, size * 2);
      }
      runChecked("iconutil", ["-c", "icns", iconset, "-o", path.join(ICONS_DIR, "icon.icns")]);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
  console.log("[pack-desktop] generated transparent web and extension icons and framed desktop icons");
}

function runChecked(cmd, args, cwd = ROOT) {
  console.log(`[pack-desktop] ${cmd} ${args.join(" ")}`);
  const res = spawnSync(cmd, args, { cwd, stdio: "inherit", env: process.env });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} exited with status ${res.status}`);
  }
}

function copyTreeFiltered(src, dest) {
  fs.cpSync(src, dest, {
    recursive: true,
    dereference: false,
    // Keep npm's relative bin links inside the staged runtime after relocation.
    verbatimSymlinks: true,
    filter: (sourcePath) => {
      const base = path.basename(sourcePath);
      return base !== ".DS_Store" && base !== ".git";
    },
  });
}

function stageBundledRuntime(localBundle) {
  console.log("[pack-desktop] staging self-contained Node + ufoo runtime...");
  fs.rmSync(STAGED_RUNTIME, { recursive: true, force: true });
  const binDir = path.join(STAGED_RUNTIME, "bin");
  const coreDir = path.join(STAGED_RUNTIME, "ufoo-core");
  const shimsDir = path.join(STAGED_RUNTIME, "shims");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(coreDir, { recursive: true });
  fs.mkdirSync(shimsDir, { recursive: true });

  // 1. Stage Node executable
  const installedNode = "/Applications/Ufoo.app/Contents/Resources/resources/runtime/bin/node";
  // Homebrew Node may depend on a sibling libnode.dylib that won't be
  // available after the binary is copied into a self-contained runtime.
  const useInstalledNode = process.platform === "darwin" && !process.env.CI && fs.existsSync(installedNode)
    && (localBundle || process.execPath.includes("/Cellar/node"));
  const sourceNode = process.env.UFOO_BUNDLE_NODE_PATH
    || (useInstalledNode ? installedNode : process.execPath);
  const stagedNode = path.join(binDir, "node");
  fs.copyFileSync(sourceNode, stagedNode);
  fs.chmodSync(stagedNode, 0o755);
  const probe = spawnSync(stagedNode, ["-p", "process.version + ' ' + process.arch"], { encoding: "utf8" });
  if (probe.status !== 0 || !probe.stdout.trim().endsWith(" " + process.arch)) {
    throw new Error(`Cannot run the staged Node binary from ${sourceNode}. Set UFOO_BUNDLE_NODE_PATH to a standalone ${process.arch} Node executable. ${probe.error?.message || probe.stderr || ""}`);
  }
  console.log(`[pack-desktop] staged Node ${probe.stdout.trim()}`);

  // 2. Ensure & stage ufoo-tui binary
  runChecked(process.execPath, [path.join(ROOT, "scripts", "pack-tui.js")]);
  const plat = `${process.platform}-${process.arch}`;
  const stagedTuiSrc = path.join(ROOT, "dist", "tui", plat, "ufoo-tui");
  const stagedTuiDest = path.join(binDir, "ufoo-tui");
  if (fs.existsSync(stagedTuiSrc)) {
    fs.copyFileSync(stagedTuiSrc, stagedTuiDest);
    fs.chmodSync(stagedTuiDest, 0o755);
  }

  // 3. Stage ufoo-core JS runtime & production dependencies
  // The bundled package.json refers to this exact file. Fail the build if it
  // is missing rather than distributing a runtime without the agreement.
  fs.copyFileSync(path.join(ROOT, "LICENSE"), path.join(coreDir, "LICENSE"));
  for (const rel of ["bin", "src", "extensions", "templates", "SKILLS", "OPTIONAL_SKILLS", "package.json"]) {
    const from = path.join(ROOT, rel);
    if (!fs.existsSync(from)) continue;
    const to = path.join(coreDir, rel);
    if (fs.statSync(from).isDirectory()) copyTreeFiltered(from, to);
    else fs.copyFileSync(from, to);
  }

  copyTreeFiltered(path.join(ROOT, "node_modules"), path.join(coreDir, "node_modules"));

  // 4. Generate portable relocatable shims
  for (const cliName of ["ufoo", "ucode"]) {
    const shimPath = path.join(shimsDir, cliName);
    const content = [
      "#!/bin/sh",
      'SELF_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
      'RT_DIR="$(dirname "$SELF_DIR")"',
      'export UFOO_NODE_EXECUTABLE="$RT_DIR/bin/node"',
      'export UFOO_TUI_BIN="$RT_DIR/bin/ufoo-tui"',
      `exec "$RT_DIR/bin/node" "$RT_DIR/ufoo-core/bin/${cliName}.js" "$@"`,
      "",
    ].join("\n");
    fs.writeFileSync(shimPath, content, { mode: 0o755 });
  }

  console.log(`[pack-desktop] staged self-contained runtime at ${STAGED_RUNTIME}`);
}

function hasExistingDesktopIcons() {
  const required = ["32x32.png", "128x128.png", "128x128@2x.png", "icon.icns", "icon.ico", "icon.png"];
  return required.every((name) => fs.existsSync(path.join(ICONS_DIR, name)));
}

function main(argv = process.argv.slice(2)) {
  if (argv.includes("--icons-only")) {
    ensureDesktopIcons();
    return;
  }
  if (!hasExistingDesktopIcons()) {
    throw new Error("Desktop icons are missing. Run node scripts/pack-desktop.js --icons-only on macOS to regenerate them.");
  }

  runChecked("npm", ["--prefix", path.join(ROOT, "apps", "desktop"), "run", "build"]);
  const localBundle = process.platform === "darwin" && !argv.includes("--stage-only");
  stageBundledRuntime(localBundle);

  if (argv.includes("--stage-only")) return;

  runChecked("cargo", ["build", "-p", "ufoo-desktop", "--release", "--features", "tauri/custom-protocol"]);
  if (localBundle) {
    const configured = spawnSync("git", ["config", "--local", "--get", "ufoo.macSigningIdentity"], {
      cwd: ROOT, encoding: "utf8",
    });
    const identity = (configured.stdout || "").trim();
    if (!identity) {
      console.log("[pack-desktop] Built target/release/Ufoo. Set git config --local ufoo.macSigningIdentity to a Developer ID Application identity to also build a signed .app.");
      return;
    }
    if (!identity.startsWith("Developer ID Application: ")) {
      throw new Error("ufoo.macSigningIdentity must name a Developer ID Application certificate");
    }
    runChecked("npx", ["--yes", "@tauri-apps/cli@^2", "bundle", "--bundles", "app", "--no-sign", "--ci"], DESKTOP_CRATE);
    const app = path.join(ROOT, "target/release/bundle/macos/Ufoo.app");
    const bin = path.join(app, "Contents/Resources/resources/runtime/bin");
    for (const target of [path.join(bin, "node"), path.join(bin, "ufoo-tui"), app]) {
      runChecked("codesign", ["--force", "--timestamp=none", "--sign", identity, target]);
    }
    runChecked("codesign", ["--verify", "--strict", "--verbose=2", app]);
    runChecked(path.join(bin, "node"), ["--version"]);
    console.log(`[pack-desktop] signed local bundle: ${app}`);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`[pack-desktop] ${err && err.message ? err.message : err}`);
    process.exit(1);
  }
}

module.exports = {
  ensureDesktopIcons,
};
