"use strict";

const { randomUUID } = require("node:crypto");
const { normalizeProvider } = require("./providerId");
const { resolveCompletionUrl, resolveResponsesRequestProfile } = require("./runtimeConfig");
const { buildResponsesHeaders } = require("./nativeTransport");
const { resolveAgyCredentials, isCloudCodeOrigin, buildAgyHeaders, DEFAULT_AGY_BASE_URL } = require("./credentials/agy");
const { resolveCodexUpstreamCredentials } = require("./credentials/codex");
const { agySessionId, resolveAgyUrl } = require("./transports/antigravityTransport");

const COMMON_RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"];
const XAI_RATIOS = [...COMMON_RATIOS, "2:1", "1:2", "19.5:9", "9:19.5", "20:9", "9:20", "5:2"];
const GOOGLE_RATIOS = [...COMMON_RATIOS, "4:5", "5:4"];
const highResolution = (size, quality) => quality === "high" || size.split("x").some(side => Number(side) >= 2048);
const CODEX_URL = "https://chatgpt.com/backend-api/codex";
const OPENAI_URL = "https://api.openai.com/v1";
const GROK_URL = "https://api.x.ai/v1";
const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
const firstBase64Image = data => data?.data?.[0]?.b64_json;
const CODEX_IMAGES = Object.freeze({
  id: "codex", label: "Codex", model: "gpt-image-2", format: "png", maxReferences: 5,
  image: firstBase64Image,
});

function requestedRatio(size, ratios) {
  if (size === "auto") return undefined;
  const [w, h] = size.split("x").map(Number);
  return ratios.find(ratio => {
    const [a, b] = ratio.split(":").map(Number);
    return Math.abs(w * b / (h * a) - 1) <= 0.01;
  });
}

function invalid(error) {
  return { ok: false, code: "image_invalid_input", error };
}

function apiEndpoint(base, edit) {
  return `${base}/images/${edit ? "edits" : "generations"}`;
}

function openAiImages(connection, base, subscription, imageModel) {
  const headers = buildResponsesHeaders(connection);
  if (subscription && connection.requestHeaders?.authorization) {
    headers.authorization = connection.requestHeaders.authorization;
  }
  if (!headers.authorization) return null;
  const profile = subscription ? CODEX_IMAGES : {
    id: base === OPENAI_URL ? "openai" : "gateway", label: "OpenAI Images",
    model: imageModel || "gpt-image-2", format: "png", maxReferences: 16,
    image: firstBase64Image,
  };
  return {
    ...profile,
    request({ prompt, images, size, quality, background }, { turnId }) {
      return {
        url: apiEndpoint(base, images.length),
        headers: { ...headers, ...(subscription && turnId ? { "x-codex-image-turn-id": turnId } : {}) },
        body: { model: profile.model, prompt, size, quality, background,
          ...(!subscription ? { output_format: "png" } : {}),
          ...(images.length && { images: images.map(image_url => ({ image_url })) }) },
      };
    },
  };
}

function grokImages(connection, base) {
  const model = "grok-imagine-image-2.0";
  return {
    id: "grok", label: "Grok Imagine", model, format: "jpeg", maxReferences: 5,
    request({ prompt, images, size, quality, background }) {
      if (background === "transparent") return invalid("Grok Imagine does not provide transparent JPEGs. Choose an opaque background.");
      const aspect_ratio = requestedRatio(size, XAI_RATIOS);
      if (size !== "auto" && !aspect_ratio) return invalid(`Choose auto or a supported Grok aspect ratio (${XAI_RATIOS.join(", ")}).`);
      const inputs = images.map(url => ({ url, type: "image_url" }));
      return {
        url: apiEndpoint(base, images.length),
        headers: { authorization: `Bearer ${connection.apiKey}` },
        body: { model, prompt, response_format: "b64_json", aspect_ratio,
          resolution: highResolution(size, quality) ? "2k" : "1k",
          ...(inputs.length === 1 ? { image: inputs[0] } : inputs.length ? { images: inputs } : {}) },
      };
    },
    image: firstBase64Image,
  };
}

function geminiImage(data) {
  const candidate = (data?.response || data)?.candidates?.[0];
  if (candidate?.finishReason && candidate.finishReason !== "STOP") return null;
  const parts = candidate?.content?.parts;
  if (!Array.isArray(parts)) return null;
  for (const part of parts) {
    const inline = part.inlineData || part.inline_data;
    if (!part.thought && /^image\/(?:jpeg|png)$/.test(inline?.mimeType || inline?.mime_type)) return inline.data;
  }
  return null;
}

function geminiImages(connection, agy) {
  const model = agy ? "gemini-3.1-flash-lite-image" : "gemini-3.1-flash-image";
  return {
    id: agy ? "agy" : "gemini", label: agy ? "Antigravity" : "Gemini", model, format: "auto", maxReferences: 14,
    async request({ prompt, images, size, quality, background }, { signal, fetchImpl }) {
      if (background === "transparent") return invalid("The current Gemini image model requires an opaque background.");
      const aspectRatio = requestedRatio(size, GOOGLE_RATIOS);
      if (size !== "auto" && !aspectRatio) return invalid(`Choose auto or a supported Gemini aspect ratio (${GOOGLE_RATIOS.join(", ")}).`);
      const parts = images.map(image => {
        const comma = image.indexOf(",");
        return { inlineData: { mimeType: image.slice(5, image.indexOf(";")), data: image.slice(comma + 1) } };
      });
      parts.push({ text: prompt });
      const request = {
        contents: [{ role: "user", parts }],
        generationConfig: {
          responseModalities: ["TEXT", "IMAGE"],
          imageConfig: { aspectRatio, imageSize: !agy && highResolution(size, quality) ? "2K" : "1K" },
        },
      };
      if (!agy) return {
        url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        headers: { "x-goog-api-key": connection.apiKey }, body: request,
      };
      // Use the same Cloud Code project and login resolver as a normal agy turn.
      const { apiKey, baseUrl, sessionId } = connection;
      let credential;
      try {
        credential = await resolveAgyCredentials({ apiKey, baseUrl, signal, fetchImpl });
      } catch {
        return { ok: false, code: "image_auth", error: "Could not load the Antigravity project or login. Check your agy session." };
      }
      return {
        url: resolveAgyUrl(baseUrl, "generateContent"),
        headers: buildAgyHeaders(credential),
        body: { model, project: credential.projectId, userAgent: "antigravity", requestType: "agent",
          requestId: `agent-${randomUUID()}`, request: { ...request, sessionId: agySessionId(sessionId) } },
      };
    },
    image: geminiImage,
  };
}

// Route by the authenticated connection, never by a model name alone.
function resolveImageAdapter(connection, imageModel) {
  const provider = normalizeProvider(connection.provider);
  let url;
  try { url = new URL(connection.baseUrl); } catch { return null; }
  if (url.username || url.password || url.search || url.hash) return null;
  if (provider === "agy") return isCloudCodeOrigin(url.origin) ? geminiImages(connection, true) : null;
  if (provider === "openai" && !/\/responses\/?$/.test(url.pathname)) url = new URL(resolveCompletionUrl(url.href));
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/(?:responses|chat\/completions)$/, "");
  const base = url.href.replace(/\/+$/, "");
  if (connection.requestProfile === "codex-subscription") {
    return provider === "codex" && resolveResponsesRequestProfile(base, "oauth") === "codex-subscription"
      ? openAiImages(connection, base, true) : null;
  }
  if (!connection.apiKey || url.origin === "https://chatgpt.com") return null;
  if (["xai", "grok-build", "openai"].includes(provider) && base === GROK_URL) {
    return grokImages(connection, base);
  }
  if (provider === "openai" && base === GEMINI_URL) {
    return geminiImages(connection, false);
  }
  if (!["codex", "openai"].includes(provider)) return null;
  const standard = resolveResponsesRequestProfile(base, "api-key") === "openai-responses";
  const safeGateway = url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
  if (!standard && !(imageModel && provider === "openai" && safeGateway)) return null;
  return openAiImages(connection, base, false, imageModel);
}

// A separate image service is a user-level opt-in. Never relay credentials,
// project URLs, account identifiers or session history from the chat provider.
function selectImageAdapter(connection, imageProvider, imageModel) {
  if (imageProvider === "off") return null;
  const active = resolveImageAdapter(connection, imageModel);
  if (imageProvider === "auto" || active?.id === imageProvider) return active;
  if (imageProvider === "codex") {
    return {
      ...CODEX_IMAGES,
      async request(input, { fetchImpl, signal }) {
        let auth;
        try {
          auth = await resolveCodexUpstreamCredentials({
            configDir: process.env.CODEX_HOME, env: { ...process.env, OPENAI_API_KEY: "" },
            fetchImpl: (url, options) => fetchImpl(url, { ...options, signal, redirect: "error" }),
          });
        } catch { /* Report a safe sign-in hint below. */ }
        if (auth?.credentialKind !== "oauth" || !auth.accessToken) {
          return { ok: false, code: "image_auth", error: "Sign in to Codex using ChatGPT or choose another image provider." };
        }
        return openAiImages({ provider: "codex", requestProfile: "codex-subscription", apiKey: auth.accessToken,
          accountId: auth.accountId }, CODEX_URL, true).request(input, { turnId: randomUUID() });
      },
    };
  }
  if (imageProvider === "agy") return geminiImages({ baseUrl: DEFAULT_AGY_BASE_URL }, true);
  if (imageProvider === "gemini" && process.env.GEMINI_API_KEY) return geminiImages({ apiKey: process.env.GEMINI_API_KEY }, false);
  if (imageProvider === "grok" && process.env.XAI_API_KEY) return grokImages({ apiKey: process.env.XAI_API_KEY }, GROK_URL);
  if (imageProvider === "openai" && process.env.OPENAI_API_KEY) {
    // A configured OPENAI_BASE_URL may represent a different vendor's key.
    if (process.env.OPENAI_BASE_URL && resolveResponsesRequestProfile(process.env.OPENAI_BASE_URL, "api-key") !== "openai-responses") return null;
    return openAiImages({ provider: "openai", apiKey: process.env.OPENAI_API_KEY }, OPENAI_URL, false, imageModel);
  }
  return null;
}

module.exports = { selectImageAdapter };
