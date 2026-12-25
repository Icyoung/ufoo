"use strict";

const { createHash } = require("node:crypto");
const { AjvJsonSchemaValidator } = require("@modelcontextprotocol/sdk/validation/ajv-provider.js");

function encodeName(name) {
  const parts = name.split(".");
  if (parts.length > 2 || parts.some(part => !/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(part))
      || parts.join("__").length > 64) throw Error("Invalid action name: " + name);
  return parts.join("__");
}

function compileAction(tool, spec, validator) {
  const { parameters, name: handler } = tool;
  const { name: logicalName, fixed = {}, rename = {}, omit = [], fields, required = [] } = spec;
  const wireName = encodeName(logicalName);
  const actionId = spec.id || logicalName.replace(".", "_") + "_v1";
  const keys = new Map();
  const properties = {};
  const mandatory = [];
  for (const [key, schema] of Object.entries(parameters.properties || {})) {
    if (Object.hasOwn(fixed, key) || omit.includes(key) || (fields && !fields.includes(key))) continue;
    const field = Object.hasOwn(rename, key) ? rename[key] : key.replace(/[A-Z]/g, c => "_" + c.toLowerCase());
    if (keys.has(field)) throw Error("Duplicate argument: " + field);
    keys.set(field, key);
    properties[field] = schema;
    if (parameters.required?.includes(key) || required.includes(key)) mandatory.push(field);
  }
  for (const key of [...required, ...(parameters.required || [])]) {
    if (![...keys.values()].includes(key) && !Object.hasOwn(fixed, key)) throw Error(logicalName + " missing " + key);
  }
  const schema = { type: "object", properties, required: mandatory, additionalProperties: false };
  const definition = { type: "function", function: {
    name: wireName, parameters: schema, description: spec.description ?? tool.description,
  } };
  let validate;
  return {
    definition, logicalName, wireName, actionId, handler, fixed, defaults: spec.defaults, allowNested: spec.allowNested,
    module: logicalName.includes(".") ? logicalName.split(".")[0] : "core",
    decode(input, nested) {
      validate ||= validator.getValidator(schema);
      const check = validate(input);
      if (!check.valid) throw Error(check.errorMessage);
      const args = { ...fixed };
      for (const [key, value] of Object.entries(input)) {
        if (!keys.has(key)) throw Error("Unexpected argument");
        args[keys.get(key)] = value;
      }
      spec.check?.(args, nested);
      return args;
    },
  };
}

// Compile only a bound registry view. Snapshots close over the exact set sent
// on one request. A discovery in this batch cannot authorize a sibling call.
function createCatalog(tools, { declare, deferred = [], mode, modules, saved = [], render, onLoadedChange = null }) {
  const actions = new Map();
  const ids = new Set();
  const validator = new AjvJsonSchemaValidator();
  function add(action) {
    if (actions.has(action.wireName) || ids.has(action.actionId)) throw Error("Duplicate action: " + action.logicalName);
    actions.set(action.wireName, action);
    ids.add(action.actionId);
  }
  for (const { function: tool } of tools.toOpenAiTools()) {
    const specs = declare(tool);
    if (!specs.length) throw Error("Missing actions: " + tool.name);
    for (const spec of specs) {
      const action = compileAction(tool, spec, validator);
      if (!modules || modules.includes(action.module)) add(action);
    }
  }
  const delayed = new Set([...actions.values()].map(a => a.module).filter(m => mode === "discover" && deferred.includes(m)));
  const savedList = Array.isArray(saved) ? saved.filter(m => typeof m === "string" && delayed.has(m)) : [];
  const loaded = new Set(savedList);
  if (delayed.size) {
    const available = [...delayed].sort();
    add(compileAction({ name: "tools__search", parameters: { properties: { query: { type: "string", enum: available } } },
      description: "Load a module's tools for the next request. Choose one of " + available.join(", ") },
    { name: "tools.search", required: ["query"] }, validator));
  }
  const ordered = [...actions.values()].sort((a, b) => Number(a.module !== "core") - Number(b.module !== "core")
    || (a.wireName < b.wireName ? -1 : 1));
  const alwaysVisible = ordered.filter(a => !delayed.has(a.module));
  const deferredByModule = new Map();
  for (const action of ordered) {
    if (!delayed.has(action.module)) continue;
    if (!deferredByModule.has(action.module)) deferredByModule.set(action.module, []);
    deferredByModule.get(action.module).push(action);
  }
  const baseToolNames = alwaysVisible.map(a => a.wireName);
  const eligibilityFingerprint = createHash("sha256")
    .update(JSON.stringify({
      mode,
      modules: Array.isArray(modules) ? modules.slice().sort() : null,
      actions: ordered.map(a => ({
        module: a.module,
        delayed: delayed.has(a.module),
        actionId: a.actionId,
        wireName: a.wireName,
        handler: a.handler,
        fixed: a.fixed,
        parameters: a.definition?.function?.parameters || null,
      })),
    }))
    .digest("hex")
    .slice(0, 24);
  let current;
  function snapshot() {
    if (current) return current;
    const list = mode === "discover"
      ? [...alwaysVisible, ...[...loaded].flatMap(mod => deferredByModule.get(mod) || [])]
      : ordered;
    const visible = new Map(list.map(a => [a.wireName, a]));
    const definitions = list.map(a => a.definition);
    const json = JSON.stringify(definitions);
    function resolve(name, args, children, nested = false) {
      const action = visible.get(name);
      if (!action || (nested && !action.allowNested)) throw Error("Tool unavailable in this request. Use a declared name.");
      return { name: action.handler, args: action.decode(args, (n, a) => {
        const child = resolve(n, a, children, true);
        children.push(child);
        return child;
      }),
        identity: { actionId: action.actionId, logicalName: action.logicalName, wireName: action.wireName } };
    }
    current = {
      definitions, has: name => visible.has(name),
      allowsNested: (name, args) => list.some(a => a.allowNested && a.handler === name
        && Object.entries(a.fixed).every(([key, value]) => (args?.[key] ?? a.defaults?.[key]) === value)),
      metrics: { mode, count: list.length, bytes: Buffer.byteLength(json), digest: createHash("sha256").update(json).digest("hex").slice(0, 16) },
      decode(call) {
        try {
          const { rawArguments, ...prepared } = call;
          const args = typeof rawArguments === "string" ? JSON.parse(rawArguments)
            : Object.hasOwn(call, "rawArguments") ? rawArguments : call.args;
          const children = [];
          const decoded = resolve(call.name, structuredClone(args), children);
          return { ...prepared, ...decoded, ...(children.length && { children }) };
        } catch (error) {
          return { name: call.name, source: call.source, args: {}, catalogError: { ok: false, code: visible.has(call.name) ? "invalid_tool_arguments" : "unsupported_tool",
            error: error instanceof SyntaxError ? "Expected JSON object" : error.message } };
        }
      },
    };
    return current;
  }
  return {
    snapshot, actions: ordered,
    baseToolNames,
    eligibilityFingerprint,
    loadedModules: () => [...loaded],
    render: text => render(text, ordered, delayed),
    renderHint: text => render(text, ordered, new Set()),
    checkpoint: () => ({ version: 2, mode, modules, loaded: [...loaded] }),
    search({ query }) {
      if (!delayed.has(query)) throw Error("Unavailable module");
      if (!loaded.has(query)) {
        loaded.add(query);
        current = null;
        if (typeof onLoadedChange === "function") {
          try { onLoadedChange([...loaded]); } catch {}
        }
      }
      const matches = deferredByModule.get(query) || [];
      return { ok: true, tools: matches.map(a => a.wireName),
        descriptions: Object.fromEntries(matches.map(a => [a.wireName, a.definition.function.description.split("\n")[0].slice(0, 120)])) };
    },
  };
}

module.exports = { createCatalog, encodeName };
