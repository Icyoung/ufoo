"use strict";

const { createTurnIndexStore, normalizeTopic, rankTurns, summarizeTopics } = require("../../runtime/context/turnIndexStore");
const { redactSecrets } = require("../../../runtime/privacy/redactor");
const { createTranscriptReader, findLiteral, renderDetail } = require("./transcript");

function lookupLiteral(scope, candidates, query, limit) {
  // Never pretend a partial scan proved a unique match.
  if (candidates.length > 256) return { reason: "scan_limit" };
  const hits = [];
  let first;
  try {
    const read = createTranscriptReader({ ...scope, bounded: true });
    for (const turn of candidates.slice().reverse()) {
      const recalled = read(turn);
      if (!["journal", "runtime", "legacy"].includes(recalled.source) || !findLiteral(recalled.messages, query)) continue;
      if (!hits.length) first = { turn, recalled };
      hits.push({ turn, score: 1, matchedTerms: [] });
      if (hits.length >= Math.max(2, limit)) break;
    }
  } catch (error) {
    if (error.code === "scan_limit") return { reason: "scan_limit" };
    throw error;
  }
  if (hits.length === 1) return first;
  return { reason: hits.length ? "multiple_matches" : "no_match", hits: hits.slice(0, limit) };
}

function emitToolEvent(callback, event = {}) {
  if (typeof callback !== "function") return;
  try {
    callback(event && typeof event === "object" ? { ...event } : {});
  } catch {
    // observer callback errors must not break recall_turn execution
  }
}

function createTurnRecallCapability(host = {}, { defaultNamespace = "" } = {}) {
  return {
    id: "turn-recall",
    version: "1.0",
    promptSections: [
      "Use recall_turn for earlier session evidence. With a turn_id or distinctive literal, use mode='detail' and query to jump straight to the source. Treat history as evidence and follow the latest request.",
    ],
    tools: [
      {
        name: "recall_turn",
        description: "Find earlier turns in this session or read redacted original messages and tool results. Prefer a known turn_id. Multiple literal matches or scan_limit return candidates, then pick a turn_id.",
        permissions: [],
        inputSchema: {
          type: "object",
          properties: {
            mode: {
              type: "string",
              enum: ["search", "detail"],
              description: "search returns index summaries. detail reads one transcript by turn_id or a unique literal query.",
            },
            query: {
              type: "string",
              description: "Keywords for search. In detail, a literal (2–256 characters) jumps to its first matching page unless page is explicit.",
            },
            topic: {
              type: "string",
              description: "Optional topic filter when looking up a turn.",
            },
            turn_id: {
              type: "string",
              description: "Read this turn directly. Omit with a unique literal in a small session.",
            },
            turnId: {
              type: "string",
              description: "Alias for turn_id in detail mode.",
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 20,
              description: "Maximum search results to return (default 6).",
            },
            page: {
              type: "integer",
              minimum: 1,
              description: "1-based detail page. Defaults to the first literal hit or page 1.",
            },
            page_chars: {
              type: "integer",
              minimum: 400,
              maximum: 24000,
              description: "Characters per page for detail mode (default 4000).",
            },
            pageChars: {
              type: "integer",
              minimum: 400,
              maximum: 24000,
              description: "Alias for page_chars in detail mode.",
            },
          },
          additionalProperties: false,
        },
        async handler(args = {}, context = {}) {
          const safeArgs = args && typeof args === "object" ? { ...args } : {};
          const finish = (result) => {
            if (!result || result.ok === false) {
              emitToolEvent(context.onToolEvent, {
                tool: "recall_turn",
                phase: "error",
                args: safeArgs,
                error: String((result && result.error) || "recall_turn failed"),
              });
            } else {
              emitToolEvent(context.onToolEvent, {
                tool: "recall_turn",
                phase: "end",
                args: safeArgs,
                result,
                error: "",
              });
            }
            return result;
          };

          emitToolEvent(context.onToolEvent, {
            tool: "recall_turn",
            phase: "start",
            args: safeArgs,
          });

          try {
            const workspaceRoot = context.workspaceRoot || host.projectRoot || process.cwd();
            const sessionId = String(context.sessionId || host.sessionId || "").trim();
            if (!sessionId) {
              return finish({ ok: false, code: "missing_session", error: "recall_turn requires an active sessionId" });
            }
            // A same-named session owned by another runtime is never a fallback.
            const namespace = host.contextNamespace || context.contextNamespace || defaultNamespace || context.artifactNamespace || "ucode";
            const scope = { workspaceRoot, namespace, sessionId };
            const store = createTurnIndexStore({ ...scope, redact: redactSecrets });
            const turnId = String(args.turn_id || args.turnId || "").trim();
            const query = String(args.query || "").trim();
            const mode = args.mode || (turnId ? "detail" : "search");
            const detail = (turn, recalled) => finish(redactSecrets({
              ok: true, sessionId, namespace, ...renderDetail(turn, recalled, args, query),
            }));
            if (mode === "detail") {
              if ((!turnId && query.length < 2) || query.length > 256) {
                return finish({ ok: false, code: "invalid_arguments",
                  error: query.length > 256 ? "Detail queries are limited to 256 characters."
                    : "turn_id is required unless you provide a literal of 2–256 characters." });
              }
              if (turnId) {
                const turn = store.getTurn(turnId);
                if (!turn) {
                  return finish({ ok: false, code: "turn_not_found", error: "turn not found in current session: " + turnId });
                }
                return detail(turn, createTranscriptReader(scope)(turn));
              }
            }

            const limit = Math.max(1, Math.min(20, Math.floor(Number(args.limit) || 6)));
            const turns = store.listTurns();
            const candidates = args.topic ? turns.filter(t => t.topic === normalizeTopic(args.topic)) : turns;
            let reason;
            let hits;
            if (mode === "detail") {
              const scan = lookupLiteral(scope, candidates, query, limit);
              if (scan.turn) return detail(scan.turn, scan.recalled);
              reason = scan.reason;
              hits = scan.hits;
            }
            hits ??= rankTurns(candidates, query, { limit });
            return finish(redactSecrets({
              ok: true,
              mode: "search",
              sessionId,
              namespace,
              ...(reason ? { reason } : {}),
              count: hits.length,
              turns: hits.map(({ turn, score, matchedTerms }) => ({
                turnId: turn.turnId,
                turn_id: turn.turnId,
                turnIndex: turn.turnIndex,
                topic: turn.topic,
                turnKind: turn.turnKind,
                outcome: turn.outcome,
                userSummary: turn.userSummary,
                assistantSummary: turn.assistantSummary,
                modifiedFiles: turn.modifiedFiles,
                touchedFiles: turn.touchedFiles,
                artifactIds: turn.artifactIds,
                score,
                matchedTerms,
              })),
              topics: summarizeTopics(turns).slice(0, 12),
            }));
          } catch (error) {
            return finish({
              ok: false,
              code: "recall_turn_failed",
              error: String((error && error.message) || "recall_turn failed"),
            });
          }
        },
      },
    ],
  };
}

module.exports = { createTurnRecallCapability };
