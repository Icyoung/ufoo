"use strict";

const { getDb } = require("../db");

function getUiState(key, defaultValue = null, options = {}) {
  const db = options.db || getDb(options);
  const row = db.prepare("SELECT value_json FROM ui_state WHERE key = ?").get(String(key));
  if (!row) return defaultValue;
  try {
    return JSON.parse(row.value_json);
  } catch {
    return defaultValue;
  }
}

function setUiState(key, value, options = {}) {
  const db = options.db || getDb(options);
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO ui_state (key, value_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
  `).run(String(key), JSON.stringify(value), now);
  return value;
}

function getTreeRevision(options = {}) {
  const raw = getUiState("tree_revision", 0, options);
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : 0;
}

function bumpTreeRevision(options = {}) {
  const db = options.db || getDb(options);
  const now = new Date().toISOString();
  const row = db.prepare("SELECT value_json FROM ui_state WHERE key = 'tree_revision'").get();
  const current = row ? (Number(JSON.parse(row.value_json)) || 0) : 0;
  const next = current + 1;
  db.prepare(`
    INSERT INTO ui_state (key, value_json, updated_at)
    VALUES ('tree_revision', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
  `).run(String(next), now);
  return next;
}

module.exports = {
  getUiState,
  setUiState,
  getTreeRevision,
  bumpTreeRevision,
};
