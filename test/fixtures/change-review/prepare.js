"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { cases } = require("./cases");

// Always create a disposable checkout. Never modify a path supplied by the caller.
function prepare(id) {
  const item = cases.find(row => row.id === id);
  if (!item) throw new Error("Choose a case from 01 to 12.");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-trial-")));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const date = "2025-01-01T00:00:00Z";
  Object.assign(env, {
    GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull,
  });
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.org",
    ...args], { cwd: root, env, encoding: "utf8" });
  const files = [item, item.companion].filter(Boolean);
  const write = stage => files.forEach(file => fs.writeFileSync(path.join(root, file.file), file[stage]));
  try {
    git("init", "-q");
    git("symbolic-ref", "HEAD", "refs/heads/main");
    write("before");
    git("add", ".");
    git("commit", "-qm", "Baseline");
    write("after");
    if (item.companion || ["01", "03", "07", "09"].includes(id)) {
      git("add", "--", item.companion?.file || item.file);
    }
    return root;
  } catch (err) {
    fs.rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

if (require.main === module) {
  const id = process.argv[2];
  if (!cases.some(row => row.id === id)) {
    console.error("Usage: node test/fixtures/change-review/prepare.js <01..12>");
    process.exitCode = 1;
  } else console.log(prepare(id));
}

module.exports = { prepare };
