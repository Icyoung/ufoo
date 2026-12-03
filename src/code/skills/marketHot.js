"use strict";

const BOARDS = {
  hot: { url: "https://www.skills.sh/hot", view: "hot", label: "Hot" },
  trending: { url: "https://www.skills.sh/trending", view: "trending", label: "Trending" },
  "all-time": { url: "https://www.skills.sh/", view: "all-time", label: "All Time" },
};
const maxPageBytes = 2 * 1024 * 1024;
const cacheDuration = 60_000;
const cachedByBoard = new Map();
const pendingByBoard = new Map();

function normalizeBoard(board = "hot") {
  const key = String(board || "hot").trim().toLowerCase();
  return Object.hasOwn(BOARDS, key) ? key : "hot";
}

function parseLeaderboardData(html, expectedView = "hot", limit = 30) {
  // The public page includes the ordered rows behind its collapsed repository groups.
  for (const [, literal] of html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) {
    if (!literal.includes("initialSkills")) continue;
    try {
      const lines = JSON.parse(literal).split("\n");
      for (const line of lines) {
        if (!line.includes('"initialSkills"')) continue;
        const props = JSON.parse(line.slice(line.indexOf(":") + 1))[3];
        if (!Array.isArray(props?.initialSkills)) continue;
        if (props.view && props.view !== expectedView && !(expectedView === "all-time" && props.view === "all")) continue;
        return props.initialSkills.flatMap((skill, index) => {
          if (!/^[a-z0-9][a-z0-9-]*\/[a-z0-9_][\w.-]*$/i.test(skill?.source)
              || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(skill?.skillId)) return [];
          const hit = { source: `${skill.source}@${skill.skillId}`, name: skill.skillId, rank: index + 1 };
          if (typeof skill.installs === "number" && Number.isFinite(skill.installs) && skill.installs > 0) {
            hit.installs = skill.installs;
          }
          return [hit];
        }).slice(0, limit);
      }
    } catch {
      // The visible leaderboard links remain available if the page data changes shape.
    }
  }
  return [];
}

function parseHotSkills(html, expectedView = "hot", limit = 30) {
  const ranked = parseLeaderboardData(html, expectedView, limit);
  if (ranked.length) return ranked;
  const hits = [];
  const seen = new Set();
  const rows = html.matchAll(/<a\s[^>]*\bhref="\/([a-z0-9][a-z0-9-]*\/[a-z0-9_][\w.-]*)\/([a-z0-9][a-z0-9_-]{0,63})"[^>]*>([\s\S]*?)<\/a>/gi);
  for (const [, repo, name, row] of rows) {
    // A leaderboard row has its rank in the first span and a skill heading.
    const rank = row.match(/^\s*<div\b[^>]*>\s*<span\b[^>]*>\s*(\d+)\s*<\/span>/i);
    if (!rank || !/<h3\b/i.test(row)) continue;
    const source = `${repo}@${name}`;
    if (seen.has(source.toLowerCase())) continue;
    seen.add(source.toLowerCase());
    hits.push({ source, name, rank: Number(rank[1]) });
    if (hits.length === limit) break;
  }
  return hits;
}

async function fetchLeaderboardSkills(board = "hot", { limit = 30 } = {}) {
  const key = normalizeBoard(board);
  const spec = BOARDS[key];
  const response = await fetch(spec.url, { signal: AbortSignal.timeout(8000), headers: { Accept: "text/html" } });
  if (!response.ok) throw new Error(`Could not load the skills.sh ${spec.label} leaderboard (HTTP ${response.status}).`);
  const decoder = new TextDecoder();
  let html = "";
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > maxPageBytes) throw new Error(`The skills.sh ${spec.label} leaderboard response is too large.`);
    html += decoder.decode(chunk, { stream: true });
  }
  html += decoder.decode();
  const hits = parseHotSkills(html, spec.view, limit);
  if (!hits.length) throw new Error(`The skills.sh ${spec.label} leaderboard did not return any supported skill entries.`);
  return hits;
}

async function listLeaderboardSkills(board = "hot", options = {}) {
  const key = normalizeBoard(board);
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 100) : 30;
  const cached = cachedByBoard.get(key);
  if (cached?.expires > Date.now() && cached.limit >= limit) return cached.hits.slice(0, limit);
  let pending = pendingByBoard.get(key);
  if (!pending) {
    pending = fetchLeaderboardSkills(key, { limit }).then((hits) => {
      cachedByBoard.set(key, { expires: Date.now() + cacheDuration, hits, limit });
      return hits;
    }).finally(() => { pendingByBoard.delete(key); });
    pendingByBoard.set(key, pending);
  }
  const hits = await pending;
  return hits.slice(0, limit);
}

async function listHotSkills(options = {}) {
  return listLeaderboardSkills("hot", options);
}

module.exports = { listHotSkills, listLeaderboardSkills };
