"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");

function buildCases() {
  const { fixture } = require("./tool-catalog");
  const { bindCatalog } = require("../src/agents/capabilities/toolCatalog");
  const catalog = bindCatalog(fixture("main").tools, { toolCatalog: "v2" });
  const intents = fs.readFileSync(path.join(__dirname, "../test/fixtures/tool-catalog/intents.tsv"), "utf8")
    .trim().split("\n").map(row => row.split("\t"));
  const table = catalog.actions.concat(["none", "denied"].map(name => ({ logicalName: name, handler: name, wireName: name })));
  const runs = [];
  for (const field of ["handler", "logicalName", "wireName"]) {
    const hash = s => createHash("sha256").update("v1" + s).digest("hex");
    const names = [...new Set(table.map(a => a[field]))].sort((a, b) => hash(a).localeCompare(hash(b)));
    for (const [lang, col] of [["zh", 1], ["en", 2]]) {
      const rows = intents.slice().sort((a, b) => hash(a[col]).localeCompare(hash(b[col])));
      const expected = rows.map(row => table.find(a => a.logicalName === row[0])[field]);
      const prompt = "Classify independent intents by choosing exactly one listed tool name per line. Use none if unnecessary or denied if forbidden. Output only a JSON array of strings in input order.\n"
        + names.join(" ") + "\n" + rows.map((row, i) => (i + 1) + ". " + row[col]).join("\n");
      runs.push({ field, lang, prompt, expected });
    }
  }
  return runs;
}

async function main() {
  if (process.env.LIVE_AB !== "1" || process.env.OPENAI_API_KEY || process.env.UFOO_CODEX_BASE_URL || process.env.UFOO_UCODE_API_KEY) throw Error("Opt in with LIVE_AB=1 using the standard subscription");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tool-blind-"));
  process.env.UFOO_HOME = tmp;
  try {
    const { resolveAuthenticatedRuntime } = require("../src/agents/providers/runtimeConfig");
    const { getNativeTransport } = require("../src/agents/providers/nativeTransport");
    const runtime = await resolveAuthenticatedRuntime({ provider: "codex", workspaceRoot: tmp, model: "gpt-6.3-astra" });
    const transport = getNativeTransport(runtime.transport);
    const url = transport.resolveUrl(runtime.baseUrl);
    if (runtime.requestProfile !== "codex-subscription" || new URL(url).origin !== "https://chatgpt.com") throw Error("Unexpected channel");
    for (const { field, lang, prompt, expected } of buildCases()) {
      const response = await transport.runTurn({ ...runtime, url, tools: [], thinkingLevel: "persistent", timeoutMs: 90000,
        systemPrompt: "Classify only. Do not execute.", messages: [{ role: "user", content: prompt }] });
      const replies = JSON.parse(response.text.match(/\[[\s\S]*\]/)[0]);
      const misses = expected.flatMap((name, i) => replies[i] === name ? [] : [[name, replies[i]]]);
      console.log(JSON.stringify({ field, lang, total: expected.length, received: replies.length, misses, usage: response.usage }));
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
if (require.main === module) main().catch(error => { console.error(error.code || error.name); process.exitCode = 1; });
module.exports = { buildCases };
