"use strict";

const { createHash } = require("crypto");
const { loadConfig, defaultAgentModelForProvider } = require("../../config");
const { normalizeProvider } = require("../../agents/providers/upstreamRuntime");
const { resolveRuntimeConfig } = require("../../agents/providers/runtimeConfig");
const { resolveMainConnection } = require("../../agents/providers/mainConnection");
const { getNativeTransport } = require("../../agents/providers/nativeTransport");
const { runAuxiliaryModelRequest } = require("../../agents/runtime/protocol/auxiliaryModelRequest");
const { buildChangeReviewPrompt } = require("../../agents/prompts/changeReview");

function unavailable() {
  throw Object.assign(new Error("Sign in or configure a text model in Settings to review changes."), { code: "engine_unavailable" });
}

async function resolveReviewEngine(projectRoot, { resolveProvider, transportFactory = getNativeTransport } = {}) {
  const currentConfig = loadConfig(projectRoot);
  const provider = normalizeProvider(process.env.UFOO_AGENT_PROVIDER || currentConfig.agentProvider);
  const useCodingConfig = provider === "ucode";
  const selectedProvider = useCodingConfig ? "" : provider;
  const model = process.env.UFOO_AGENT_MODEL || (useCodingConfig ? "" : currentConfig.agentModel || defaultAgentModelForProvider(provider));
  const config = resolveRuntimeConfig({ workspaceRoot: projectRoot, provider: selectedProvider, model, useCodingConfig });
  const runtime = await resolveMainConnection({
    projectRoot, currentConfig, selectedProvider, config, useCodingConfig, resolveProvider,
  }).catch(unavailable);
  if (!["openai-responses", "openai-chat", "anthropic-messages"].includes(runtime.transport) || !runtime.model) unavailable();
  const transport = transportFactory(runtime.transport);
  const url = transport.resolveUrl(runtime.baseUrl);
  let endpoint;
  try { endpoint = new URL(url); } catch { unavailable(); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if (endpoint.username || endpoint.password || !(endpoint.protocol === "https:" || (endpoint.protocol === "http:" && local))) unavailable();
  if (!local && !runtime.auth?.apiKey && !runtime.auth?.headers?.authorization && !runtime.auth?.headers?.Authorization) unavailable();

  const engine = { provider: runtime.provider, model: runtime.model, endpoint: endpoint.origin, transport: runtime.transport };
  const binding = createHash("sha256").update(JSON.stringify([engine, url, runtime.requestProfile])).digest("hex");
  return {
    engine, binding,
    async run({ patches, language, sessionId, signal }) {
      return runAuxiliaryModelRequest(transport, {
        purpose: "change_review", sessionId, signal, url,
        model: runtime.model, provider: runtime.provider === "claude" ? "anthropic" : runtime.provider,
        accountId: runtime.requestProfile === "codex-subscription" ? runtime.credential?.accountId || "" : "",
        apiKey: runtime.auth?.apiKey || "", requestHeaders: runtime.auth?.headers || {},
        requestProfile: runtime.requestProfile || "",
        systemPrompt: buildChangeReviewPrompt(language),
        messages: [{ role: "user", content: JSON.stringify(patches.map(({ id, source, path, diff }) => ({ id, source, path, diff }))) }],
        // A lost response can still count toward model usage. Never send a
        // patch twice or forward it to a different endpoint on redirect.
        tools: [], singleAttempt: true, maxOutputTokens: 4096, timeoutMs: 120000,
      });
    },
  };
}

module.exports = { resolveReviewEngine };
