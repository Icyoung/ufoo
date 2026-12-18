"use strict";

const { getDb } = require("../db");
const { makeSessionUid } = require("./sessionRepo");

function nowIso() {
  return new Date().toISOString();
}

function upsertGroup(projectId, group = {}, options = {}) {
  const db = options.db || getDb(options);
  const groupId = String(group.group_id || group.id || "").trim();
  if (!projectId || !groupId) throw new Error("projectId and groupId are required");
  const now = nowIso();
  const templateAlias = String(group.template_alias || "");
  const name = String(group.name || group.template_alias || groupId);
  const status = String(group.status || "stopped");
  const metaJson = JSON.stringify(group);

  db.prepare(`
    INSERT INTO groups (project_id, id, template_alias, name, status, meta_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, id) DO UPDATE SET
      template_alias = excluded.template_alias,
      name = excluded.name,
      status = excluded.status,
      meta_json = excluded.meta_json,
      updated_at = excluded.updated_at
  `).run(String(projectId), groupId, templateAlias, name, status, metaJson, String(group.created_at || now), now);

  if (Array.isArray(group.members)) {
    db.prepare("DELETE FROM group_members WHERE project_id = ? AND group_id = ?").run(String(projectId), groupId);
    const ins = db.prepare(`
      INSERT OR REPLACE INTO group_members (project_id, group_id, member_id, session_uid, template_agent_id, role_config_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const m of group.members) {
      if (!m || typeof m !== "object") continue;
      const memberId = String(m.id || m.member_id || m.template_agent_id || m.subscriber_id || "").trim();
      if (!memberId) continue;
      const subId = String(m.subscriber_id || "").trim();
      const sessionUid = subId ? makeSessionUid(projectId, subId) : null;
      const exists = sessionUid
        ? Boolean(db.prepare("SELECT 1 FROM sessions WHERE uid = ?").get(sessionUid))
        : false;
      ins.run(
        String(projectId),
        groupId,
        memberId,
        exists ? sessionUid : null,
        String(m.template_agent_id || ""),
        JSON.stringify(m)
      );
    }
  }
  return db.prepare("SELECT * FROM groups WHERE project_id = ? AND id = ?").get(String(projectId), groupId);
}

function listProjectGroups(projectId, options = {}) {
  const db = options.db || getDb(options);
  return db.prepare("SELECT * FROM groups WHERE project_id = ? ORDER BY updated_at DESC, id ASC").all(String(projectId));
}

function deleteGroup(projectId, groupId, options = {}) {
  const db = options.db || getDb(options);
  const res = db.prepare("DELETE FROM groups WHERE project_id = ? AND id = ?").run(String(projectId), String(groupId));
  return res.changes > 0;
}

module.exports = {
  upsertGroup,
  listProjectGroups,
  deleteGroup,
};
