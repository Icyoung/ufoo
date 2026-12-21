"use strict";

// Deterministic contract fixture. Bind fake services, never invoke them.
const path = require("node:path");
const fs = require("node:fs");
const { createMainCapabilities, createGlobalCapabilities } = require("../src/agents/capabilities");
const { createPlanningCapability } = require("../src/agents/capabilities/planning");
const { createReviewCapability } = require("../src/agents/capabilities/reviewCommit");
const { createToolRegistry } = require("../src/agents/runtime/tools/registry");
const { bindCatalog } = require("../src/agents/capabilities/toolCatalog");
const { getSharedToolRegistry } = require("../src/tools/registry");

function fixture(profile, options = {}) {
  const unavailable = () => { throw Error("Mock service cannot execute"); };
  const host = { coordination: new Proxy({}, { get: () => unavailable }), portfolio: {} };
  const capabilities = profile === "global-router" ? createGlobalCapabilities(host)
    : profile === "review" ? [createReviewCapability({ kind: "review", root: process.cwd(), index: [{}], pages: [{}] }, ".")]
      : createMainCapabilities(host);
  const coding = require("../src/agents/profiles/coding");
  const selected = profile === "ucode" ? capabilities.filter(c => coding.capabilities.includes(c.id))
    .map(c => c.id === "planning" ? createPlanningCapability(options) : c) : capabilities;
  const definitions = selected.flatMap(c => (c.tools || []).map(t => ({ ...t, capability: c.id })));
  const registry = createToolRegistry({ tools: definitions, grantedPermissions: definitions.flatMap(t => t.permissions), authorize: options.authorize });
  const bindings = Object.fromEntries(definitions.filter(t => t.binding).map(t => [t.binding, unavailable]));
  return { definitions, registry, tools: registry.withBindings(bindings) };
}

function inventory() {
  const result = {};
  const native = new Set();
  for (const profile of ["main", "ucode", "global-router", "review"]) {
    const { tools, definitions } = fixture(profile);
    const actions = profile === "review" ? [] : bindCatalog(tools, { toolCatalog: "v2" }).actions;
    result[profile] = definitions.map(({ name, capability, permissions, binding, deferable }) => {
      native.add(name);
      return { name, capability, permissions, binding, deferable: !!deferable,
        alone: !!deferable || ["new_context", "update_task_note"].includes(name),
        actions: profile === "review" ? [name] : actions.filter(a => a.handler === name).map(a => a.logicalName) };
    });
  }
  result.sharedOnly = getSharedToolRegistry().map(t => t.name).filter(n => !native.has(n)).sort();
  result.candidates = ["apply_patch", "write_stdin", "update_plan", "notes.read", "notes.append"];
  return result;
}

if (require.main === module) {
  const json = JSON.stringify(inventory(), null, 2) + "\n";
  if (process.argv.includes("--write")) fs.writeFileSync(path.join(__dirname, "../test/fixtures/tool-catalog/inventory.json"), json);
  else process.stdout.write(json);
}
module.exports = { fixture, inventory };
