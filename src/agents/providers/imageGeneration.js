"use strict";

const { fetch: undiciFetch } = require("undici");
const { acceptsImageInput } = require("./modelCapabilities");
const { selectImageAdapter } = require("./imageAdapters");
const { loadGlobalImageProvider } = require("../../config");
const { getNativeSseDispatcher } = require("./nativeTransport");

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const TIMEOUT_MS = 10 * 60 * 1000;

function failure(code, error) {
  return { ok: false, code, error };
}

// Do not repeat a billable operation after a timeout or copy a server's
// free-form response (which can contain input, credentials or pixels) into history.
function providerError(status) {
  if (status === 401) return failure("image_auth", "Image authentication failed. Check the current provider login.");
  if ([403, 404, 405].includes(status)) return failure("image_unavailable", "Image generation is unavailable on this account or endpoint.");
  if (status === 429) return failure("image_limit", "The provider's image quota or rate limit was reached. Do not retry automatically.");
  if (status === 400 || status === 422) return failure("image_rejected", "The provider declined the image request. Check the prompt, references and image settings.");
  return failure("image_request_failed", `Image request failed (HTTP ${status}). Do not retry automatically.`);
}

async function readImageResponse(response, adapter) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > MAX_RESPONSE_BYTES) return null;
    chunks.push(chunk);
  }
  try {
    const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const encoded = adapter.image(result);
    if (!encoded || typeof encoded !== "string") return null;
    const image = Buffer.from(encoded, "base64");
    return image.toString("base64") === encoded ? image : null;
  } catch { return null; }
}

function createImageBindings(connection, {
  fetchImpl = undiciFetch, imageModel = process.env.UFOO_IMAGE_MODEL?.trim(), imageProvider = loadGlobalImageProvider(),
} = {}) {
  if (!acceptsImageInput(connection)) return undefined;
  const adapter = selectImageAdapter(connection, imageProvider, imageModel);
  if (!adapter) return undefined;
  // Repeated calls within one run must not resubmit an uncertain request.
  // The next user request gets a new binding. Allow corrected input on a 400.
  let stopped = null;
  function stop(result) {
    stopped = result;
    return result;
  }
  async function generate(input, { signal, turnId, deadlineMs }) {
    if (stopped) return stopped;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const remaining = Math.min(TIMEOUT_MS, (deadlineMs || Infinity) - Date.now());
    if (signal?.aborted || remaining <= 0) return failure("cancelled", "Image request cancelled.");
    signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, remaining);
    try {
      const request = await adapter.request(input, { turnId, signal: controller.signal, fetchImpl });
      controller.signal.throwIfAborted();
      if (request.ok === false) return request;
      const response = await fetchImpl(request.url, {
        method: "POST", signal: controller.signal, redirect: "error", dispatcher: getNativeSseDispatcher(),
        headers: { ...request.headers, ...(!request.headers["Content-Type"] && { "content-type": "application/json" }), Accept: "application/json" },
        body: JSON.stringify(request.body),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        const error = providerError(response.status);
        return error.code === "image_rejected" ? error : stop(error);
      }
      const bytes = await readImageResponse(response, adapter);
      controller.signal.throwIfAborted();
      if (!bytes) return stop(failure("image_invalid_response", "No complete image was received. Do not retry automatically."));
      return { ok: true, bytes, model: adapter.model };
    } catch {
      if (signal?.aborted) return failure("cancelled", "Image request cancelled.");
      if (controller.signal.aborted) return stop(failure("image_timeout", "Image generation timed out. Do not retry automatically."));
      return stop(failure("image_connection", "Lost contact with the image provider. Completion is unknown. Do not retry automatically."));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  }
  generate.profile = Object.freeze({ label: adapter.label, format: adapter.format, maxReferences: adapter.maxReferences });
  return { generate_image: generate };
}

module.exports = { createImageBindings };
