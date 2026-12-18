"use strict";

const { Worker, workerData, parentPort } = require("node:worker_threads");

// A metrics read can parse tens of MiB. Keep it off the desktop host event
// loop and share an in-flight read between views of the same project.
const active = new Map();

function readDesktopHarness(projectRoot) {
  if (active.has(projectRoot)) return active.get(projectRoot);
  const read = new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { type: "harness-monitor", projectRoot } });
    const fail = () => reject(new Error("Project metrics unavailable"));
    const timer = setTimeout(() => { fail(); void worker.terminate(); }, 10000);
    worker.once("message", resolve);
    worker.once("error", fail);
    worker.once("exit", () => { clearTimeout(timer); fail(); });
  }).finally(() => active.delete(projectRoot));
  active.set(projectRoot, read);
  return read;
}

if (parentPort && workerData?.type === "harness-monitor") {
  const { readHarnessSnapshot } = require("../coordination/history/agentTrace");
  const snapshot = readHarnessSnapshot(workerData.projectRoot, { limit: 100 });
  snapshot.recent = ["ufoo", "ucode"].flatMap(harness => snapshot.recent.filter(t => t.harness === harness).slice(0, 8));
  parentPort.postMessage(snapshot);
}

module.exports = { readDesktopHarness };
