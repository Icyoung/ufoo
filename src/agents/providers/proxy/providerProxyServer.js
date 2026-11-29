"use strict";

const http = require("http");
const { loadConfig } = require("../../../config");
const { randomBytes } = require("crypto");
const { resolveUpstreamRuntime } = require("../upstreamRuntime");
const { getNativeTransport } = require("../nativeTransport");
const { listAgentModels } = require("../modelSettings");
const { handleAnthropicMessages } = require("./anthropicToUpstream");
const { handleResponsesRequest } = require("./responsesToUpstream");

const MAX_BODY_BYTES = 20 * 1024 * 1024; // 20 MB to accommodate inline screenshots/attachments

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("request body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("invalid JSON request body"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function isAuthorized(req, expectedToken) {
  const auth = String(req.headers.authorization || "").trim();
  if (auth.startsWith("Bearer ") && auth.slice(7).trim() === expectedToken) return true;
  const apiKey = String(req.headers["x-api-key"] || "").trim();
  if (apiKey && apiKey === expectedToken) return true;
  return false;
}

/**
 * Localhost-only protocol translation bridge (`cli2proxy` style).
 *
 * Exposes:
 * - `/anthropic/:targetProvider/v1/messages` (+ `/v1/models`) for Claude SDK harness
 * - `/responses/:targetProvider/v1/responses` (+ `/v1/models`) for Codex SDK harness
 *
 * Every request authenticates against the per-instance random bearer token and
 * delegates upstream execution to `resolveUpstreamRuntime` + `getNativeTransport`,
 * supporting Codex, Claude, Antigravity (AGY), Kimi, Grok, and Custom upstreams.
 */
function createProviderProxyServer({
  projectRoot = process.cwd(),
  resolveUpstream = resolveUpstreamRuntime,
  getTransport = getNativeTransport,
  listModels = listAgentModels,
} = {}) {
  const token = `ufoo-proxy-${randomBytes(24).toString("hex")}`;
  let server = null;
  let port = 0;
  let startPromise = null;

  async function handleRequest(req, res) {
    if (!isAuthorized(req, token)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Unauthorized local proxy request", type: "authentication_error" } }));
      return;
    }

    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname.replace(/\/+$/, "");
    const parts = pathname.split("/").filter(Boolean);
    // Expected shapes:
    //   anthropic / <targetProvider> / [v1 /] messages|models
    //   responses / <targetProvider> / [v1 /] responses|models
    const wire = parts[0] || "";
    const targetProvider = decodeURIComponent(parts[1] || "");
    const tail = parts.slice(2).join("/");

    if (!["anthropic", "responses"].includes(wire) || !targetProvider) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Unknown proxy route", type: "not_found" } }));
      return;
    }

    if (req.method === "GET" && (tail === "v1/models" || tail === "models")) {
      try {
        const catalog = await listModels(projectRoot, {
          config: { ...loadConfig(projectRoot), agentProvider: targetProvider },
          resolveRuntime: resolveUpstream,
        });
        const data = (catalog?.models || []).map((id) => ({
          id,
          object: "model",
          display_name: id,
        }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ object: "list", data }));
      } catch (error) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: String(error?.message || "models lookup failed") } }));
      }
      return;
    }

    if (req.method === "POST" && wire === "anthropic" && (tail === "v1/messages" || tail === "messages")) {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        res.writeHead(err.status || 400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: err.message } }));
        return;
      }
      await handleAnthropicMessages({ req, res, body, targetProvider, projectRoot, resolveUpstream, getTransport });
      return;
    }

    if (req.method === "POST" && wire === "responses" && (tail === "v1/responses" || tail === "responses")) {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        res.writeHead(err.status || 400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: err.message, type: "invalid_request_error" } }));
        return;
      }
      await handleResponsesRequest({ req, res, body, targetProvider, projectRoot, resolveUpstream, getTransport });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Unsupported route ${req.method} ${pathname}`, type: "not_found" } }));
  }

  async function ensureStarted() {
    if (server && port) return { port, token };
    if (startPromise) return startPromise;
    startPromise = new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        void handleRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { message: String(err?.message || "internal proxy error") } }));
          } else if (!res.writableEnded) {
            res.end();
          }
        });
      });
      srv.on("error", (err) => {
        startPromise = null;
        reject(err);
      });
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        port = addr && typeof addr === "object" ? addr.port : 0;
        server = srv;
        if (typeof srv.unref === "function") srv.unref();
        resolve({ port, token });
      });
    });
    return startPromise;
  }

  async function close() {
    const srv = server;
    server = null;
    port = 0;
    startPromise = null;
    if (!srv) return;
    await new Promise(resolve => {
      srv.close(resolve);
      srv.closeAllConnections();
    });
  }

  return Object.freeze({
    token,
    get port() { return port; },
    ensureStarted,
    close,
    anthropicBaseUrl(targetProvider) {
      if (!port) throw new Error("provider proxy server is not started");
      return `http://127.0.0.1:${port}/anthropic/${encodeURIComponent(String(targetProvider || "").trim())}`;
    },
    responsesBaseUrl(targetProvider) {
      if (!port) throw new Error("provider proxy server is not started");
      return `http://127.0.0.1:${port}/responses/${encodeURIComponent(String(targetProvider || "").trim())}/v1`;
    },
  });
}

const sharedProxies = new Map();

function getSharedProviderProxy(projectRoot = process.cwd()) {
  const key = String(projectRoot || process.cwd());
  if (!sharedProxies.has(key)) {
    sharedProxies.set(key, createProviderProxyServer({ projectRoot: key }));
  }
  return sharedProxies.get(key);
}

async function closeAllSharedProviderProxies() {
  const list = [...sharedProxies.values()];
  sharedProxies.clear();
  await Promise.allSettled(list.map((proxy) => proxy.close()));
}

module.exports = {
  createProviderProxyServer,
  getSharedProviderProxy,
  closeAllSharedProviderProxies,
};
