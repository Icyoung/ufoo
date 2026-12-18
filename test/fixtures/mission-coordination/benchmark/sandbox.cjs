"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");

// Only the controller outside this sandbox can contact the subscription
// endpoint. Never put a credential, user settings or the hidden tests here.
function sandbox(root, runtime) {
  if (process.platform !== "darwin") throw Error("This runner requires macOS sandbox-exec");
  const home = path.join(root, "home");
  const temp = path.join(root, "tmp");
  const work = path.join(root, "project");
  for (const dir of [home, temp, work]) fs.mkdirSync(dir, { recursive: true });
  const subpath = p => `(subpath ${JSON.stringify(fs.realpathSync(p))})`;
  // Git and the Node loader stat parent directories while resolving cwd.
  // Grant metadata for those ancestors only, never contents or siblings.
  const parents = new Set(["/opt", "/Library", "/Library/Developer"]);
  for (const folder of [root, runtime, path.join(runtime, "node_modules")]) {
    for (let dir = path.dirname(fs.realpathSync(folder)); dir !== "/"; dir = path.dirname(dir)) parents.add(dir);
  }
  const profile = `(version 1)
    (allow default)
    (deny network* mach-lookup appleevent-send process-info* file-write* file-read*)
    (allow file-read* (subpath "/usr") (subpath "/System") (subpath "/Library/Apple")
      (subpath "/opt/homebrew") (subpath "/bin") (subpath "/sbin") (subpath "/dev")
      (subpath "/private/etc") (subpath "/private/var/db/timezone") (subpath "/private/var/db/dyld")
      (literal "/") (literal "/private") (literal "/private/tmp")
      (literal "/Applications/Xcode.app/Contents/Developer") (subpath "/Library/Developer/CommandLineTools")
      ${subpath(runtime)} ${subpath(path.join(runtime, "node_modules"))} ${subpath(root)})
    (allow file-read-metadata ${[...parents].map(dir => `(literal ${JSON.stringify(dir)})`).join(" ")})
    (allow file-write* ${subpath(root)} (literal "/dev/null") (literal "/dev/tty"))
    (allow process-info* (target self))
    (allow mach-lookup (global-name "com.apple.system.logger") (global-name "com.apple.system.opendirectoryd.libinfo"))`;
  const options = {
    cwd: work, env: { HOME: home, TMPDIR: temp, CODEX_HOME: path.join(home, ".codex"), LANG: "en_US.UTF-8",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", CI: "1",
      PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin", UFOO_MCP_HTTP_DISABLED: "1",
      UFOO_AGENT_THINKING: "low", UFOO_UCODE_THINKING: "low", UFOO_PERMISSION_MODE: "auto_edit" },
  };
  const cmd = "/usr/bin/sandbox-exec";
  const params = ["-p", profile];
  const sync = (file, args, extra) => execFileSync(cmd, [...params, file, ...args], { ...options, timeout: 15000,
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...extra });
  const launch = args => spawn(cmd, [...params, process.execPath, ...args],
    { ...options, detached: true, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  return { home, temp, work, sync, launch };
}

function stage(source, destination, modules) {
  fs.mkdirSync(destination, { recursive: true });
  for (const file of ["src", "templates", "package.json"]) {
    fs.cpSync(path.join(source, file), path.join(destination, file), { recursive: true });
  }
  fs.copyFileSync(path.join(__dirname, "trial.cjs"), path.join(destination, "trial.cjs"));
  fs.symlinkSync(modules, path.join(destination, "node_modules"), "dir");
  return fs.realpathSync(destination);
}

module.exports = { sandbox, stage };
