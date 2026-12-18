"use strict";

const { resolveResponsesRequestProfile } = require("./runtimeConfig");
const { resolveUpstreamRuntime } = require("./upstreamRuntime");

// Chat and text-only project requests must use the same credential and URL
// resolution. Keep credential-bearing fields inside the daemon.
async function resolveMainConnection({ projectRoot, selectedProvider, config, useCodingConfig, currentConfig,
  resolveProvider = resolveUpstreamRuntime }) {
  const resolved = useCodingConfig && config.apiKey && config.apiKeySource !== "kimi-credential"
    ? { ...config, auth: { apiKey: config.apiKey } }
    : await resolveProvider({ projectRoot, provider: selectedProvider || config.provider, model: config.model });
  const explicitCodingUrl = process.env.UFOO_UCODE_BASE_URL || currentConfig.ucodeBaseUrl;
  if (useCodingConfig && (resolved.provider !== "codex" || explicitCodingUrl)) {
    resolved.baseUrl = config.baseUrl;
    if (resolved.provider === "codex") resolved.requestProfile = resolveResponsesRequestProfile(config.baseUrl,
      resolved.credential?.credentialKind || (resolved.auth?.apiKey ? "api-key" : ""));
  }
  const transport = resolved.transport === "codex-responses" ? "openai-responses" : resolved.transport;
  return { ...resolved, transport };
}

module.exports = { resolveMainConnection };
