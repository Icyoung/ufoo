"use strict";

const { createHash } = require("crypto");
const { maskPatch, exclusion, isProjectPath } = require("./scope");

const hash = value => createHash("sha256").update(value).digest("hex");
function stop(code, message = code) {
  throw Object.assign(new Error(message), { code });
}

// Screen locally before any candidate, tool result or feedback can become
// model input. The worker may escalate less structured risks independently.
const CREDENTIAL = /-{5}(?:BEGIN|END) [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)?-----+|\b(?:sk-(?:proj-|ant-)?[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{16,}|github_pat_[\w]{16,}|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]{10,}|eyJ[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+)|\bBearer\s+[a-zA-Z0-9._~+/-]{8,}|\b[a-z][a-z+.-]{0,31}:\/\/[^\s/:@]+:[^\s/@]+@/i;
const ASSIGNMENT = /(?:^|[^\w]|_)(?:passw(?:or)?d|pwd|(?:client[_-]?)?secret|(?:api|private|access)[_-]?key|(?:access[_-]?|refresh[_-]?|auth[_-]?)?token|authorization|agent[_-]?handle)["']?[ \t]*[:=][ \t]*(?:["'\x60][^"'\x60\r\n]+["'\x60]|[a-zA-Z0-9_+/-]{12,}(?=\s*(?:$|[,;}])))/im;
// Config files often use short, unquoted values. Bound the match to one
// setting line to avoid treating ordinary program expressions as secrets.
const SETTING = /^[+ -]?[ \t]*(?:export[ \t]+)?(?:[\w.-]+[._-])?(?:password|passwd|pwd|secret|token|api[_-]?key|private[_-]?key|authorization|agent[_-]?handle)[ \t]*[:=][ \t]*(?!\$\{)(?!process\.env\.)[^\s"'\x60(){};,]+[ \t]*(?:[#;].*)?$/im;
// A field named token can also be part of a wire format. Require evidence
// for each individual literal. A test filename alone never waives screening.
function exampleToken(match, line, previous, file, inTest) {
  const literal = /^(?:[^\w])?token["']?[ \t]*:[ \t]*(["'])([^"']+)\1$/i.exec(match[0]);
  if (!literal) return false;
  const value = literal[2];
  const before = line.slice(0, match.index);
  const after = line.slice(match.index + match[0].length);
  if (/\.mdx?$/i.test(file)) return /^(?:…|\.{3}|<token>|\[REDACTED\])$/i.test(value);
  if (/\.rs$/.test(file)) {
    if (/^\{\w*\}$/.test(value) && /\bformat!\(\s*r#+"[^\n]*$/.test(previous + "\n" + before)) return true;
    return inTest && (/^[a-zA-Z0-9]$/.test(value) && /^\.repeat\(\d+\)/.test(after)
      || /^(?:dummy|example|invalid|secret|test-token)$/.test(value) && /^\s*[,}]/.test(after));
  }
  if (!inTest) return false;
  if (/^(?:dummy|example|hidden|invalid|redacted|test-token)$/.test(value)) return /^\s*[,}]/.test(after);
  // Negative schema tests inject an unexpected short word into a valid
  // record and assert rejection. A regular object initializer is not enough.
  return /^[a-z]{1,8}$/.test(value) && /\bassert\.(?:strictEqual|equal)\(\w+\(\{\.\.\.\w+,\s*$/.test(before)
    && /^\s*\}\),\s*(?:undefined|null|false)\s*\)/.test(after);
}

function advanceContext(state, line, rust, jsTest) {
  const depth = line.search(/\S/);
  if (depth >= 0 && depth <= state.indent && line[depth] === "}") state.indent = -1;
  if (rust && /^\s*#\[(?:cfg\(test\)|test)\]\s*$/.test(state.previous)
    && /^\s*(?:mod|fn)\s+\w+.*\{\s*$/.test(line) && state.indent < 0) state.indent = depth;
  if (jsTest && /^\s*(?:it|test)\s*\(.*\{\s*$/.test(line)) state.indent = depth;
  const previous = state.previous;
  state.previous = line;
  return { previous, inTest: state.indent >= 0 && depth > state.indent };
}

// Return only a category and a location. Neither credential values nor
// surrounding lines should enter the review record or a follow-up request.
function credentialIssue(text, file = "") {
  const credential = CREDENTIAL.exec(text);
  if (credential) return { rule: "credential", offset: credential.index };
  const setting = SETTING.exec(text);
  if (setting) return { rule: "setting", offset: setting.index };
  const first = ASSIGNMENT.exec(text);
  if (!first) return null;
  const rust = /\.rs$/.test(file);
  const jsTest = /(?:^|\/)(?:__tests__\/.*|tests?\/.*|[^/]+\.(?:test|spec))\.[cm]?[jt]sx?$/.test(file);
  if (!rust && !jsTest && !/\.mdx?$/i.test(file)) {
    return { rule: "assignment", offset: first.index + (first[0].startsWith("\n") ? 1 : 0) };
  }
  const assignments = new RegExp(ASSIGNMENT.source, "gi");
  const patch = text.startsWith("diff --git ");
  // A deleted test annotation must not exempt new production code.
  const oldSide = { previous: "", indent: -1 };
  const newSide = { previous: "", indent: -1 };
  let offset = 0;
  for (const raw of text.split("\n")) {
    const line = patch ? raw.replace(/^[+ -]/, "") : raw;
    const oldContext = patch && raw[0] !== "+" && advanceContext(oldSide, line, rust, jsTest);
    const { previous, inTest } = patch && raw[0] === "-" ? oldContext : advanceContext(newSide, line, rust, jsTest);
    for (const match of line.matchAll(assignments)) {
      if (!exampleToken(match, line, previous, file, inTest)) return { rule: "assignment", offset };
    }
    offset += raw.length + 1;
  }
  return null;
}

function sensitive(text, file) {
  return !!credentialIssue(text, typeof file === "string" ? file : "");
}

function safeText(value, file) {
  const text = String(value || "");
  if (sensitive(text, file)) return "[REDACTED]";
  return maskPatch(text);
}
function fileRisk(file) {
  if (!isProjectPath(file) || file.trim() !== file) return "unsupported";
  if (/(^|\/)(?:\.envrc|\.ssh\/.+|\.aws\/credentials|\.docker\/config\.json|(?:secrets?|credentials)\.(?:json|ya?ml|toml|ini))$/i.test(file)) return "sensitive";
  return exclusion(file) || (sensitive(file) ? "sensitive" : "");
}

module.exports = { hash, stop, sensitive, safeText, fileRisk, credentialIssue };
