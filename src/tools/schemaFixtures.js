const { INTERNAL_AGENT_TYPES, INTERNAL_WORKER_AGENT_PATTERN } = require("../runtime/contracts/agentMode");
const SCHEMA_VERSION = "1.0";

const CALLER_TIERS_READ_COORD = Object.freeze(["controller", "worker"]);
const CALLER_TIERS_CONTROLLER_ONLY = Object.freeze(["controller"]);

const READ_BUS_SUMMARY_SCHEMA = Object.freeze({
  schema_version: SCHEMA_VERSION,
  name: "read_bus_summary",
  tier: "tier0-read",
  allowed_tiers: CALLER_TIERS_READ_COORD,
  description: "Read the current project bus, unread, decisions, report, cron, and group summary.",
  input_schema: Object.freeze({
    type: "object",
    properties: Object.freeze({}),
    additionalProperties: false,
  }),
  output_schema: Object.freeze({
    type: "object",
    required: ["project_root", "summary"],
    properties: Object.freeze({
      project_root: Object.freeze({ type: "string" }),
      summary: Object.freeze({
        type: "object",
        required: ["active_count", "busy_count", "ready_count", "unread_total", "decisions_open"],
        properties: Object.freeze({
          active_count: Object.freeze({ type: "integer" }),
          busy_count: Object.freeze({ type: "integer" }),
          ready_count: Object.freeze({ type: "integer" }),
          unarmed_count: Object.freeze({ type: "integer" }),
          unread_total: Object.freeze({ type: "integer" }),
          decisions_open: Object.freeze({ type: "integer" }),
          reports_pending_total: Object.freeze({ type: "integer" }),
          controller_pending_total: Object.freeze({ type: "integer" }),
          cron_count: Object.freeze({ type: "integer" }),
          groups_active: Object.freeze({ type: "integer" }),
          stalled_count: Object.freeze({ type: "integer" }),
          orphaned_queue_count: Object.freeze({ type: "integer" }),
        }),
        additionalProperties: false,
      }),
      active_agents: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
      inactive_agents: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
      superseded_agents: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
      orphaned_queues: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
      stalled_deliveries: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
      recent_deliveries: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
    }),
    additionalProperties: false,
  }),
});

const READ_PROMPT_HISTORY_SCHEMA = Object.freeze({
  schema_version: SCHEMA_VERSION,
  name: "read_prompt_history",
  tier: "tier0-read",
  allowed_tiers: CALLER_TIERS_READ_COORD,
  description: "Read recent prompt-history summaries for active agents from bus events.",
  input_schema: Object.freeze({
    type: "object",
    properties: Object.freeze({
      target: Object.freeze({ type: "string" }),
      per_agent_limit: Object.freeze({ type: "integer", minimum: 1 }),
      max_files: Object.freeze({ type: "integer", minimum: 1 }),
    }),
    additionalProperties: false,
  }),
  output_schema: Object.freeze({
    type: "object",
    required: ["scanned_files", "matched_events", "per_agent"],
    properties: Object.freeze({
      scanned_files: Object.freeze({ type: "integer" }),
      matched_events: Object.freeze({ type: "integer" }),
      per_agent: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
    }),
    additionalProperties: false,
  }),
});

const READ_AGENT_HISTORY_SCHEMA = Object.freeze({
  schema_version: SCHEMA_VERSION,
  name: "read_agent_history",
  tier: "tier0-read",
  allowed_tiers: CALLER_TIERS_READ_COORD,
  description: "Read full chronological message and reply history for any agent (active, stopped, or archived) or group in the current project. Supports filtering by agent nickname, subscriber ID, group:<id>, or keyword query with pagination.",
  input_schema: Object.freeze({
    type: "object",
    properties: Object.freeze({
      agent: Object.freeze({ type: "string", description: "Optional agent nickname (e.g. architect, builder), subscriber ID, or group:<group_id|alias>. Omit to read recent messages across all project agents." }),
      query: Object.freeze({ type: "string", description: "Optional case-insensitive keyword filter." }),
      limit: Object.freeze({ type: "integer", minimum: 1, maximum: 100, default: 20 }),
      before_seq: Object.freeze({ type: "integer", minimum: 1, description: "Pagination cursor: return entries older than this sequence number." }),
      max_chars: Object.freeze({ type: "integer", minimum: 100, maximum: 8000, default: 1600 }),
      include_tools: Object.freeze({ type: "boolean", default: false, description: "Include concise tool call/result summaries from worker surfaces." }),
      max_days: Object.freeze({ type: "integer", minimum: 1, maximum: 30, default: 7 }),
    }),
    additionalProperties: false,
  }),
  output_schema: Object.freeze({
    type: "object",
    required: ["ok", "project_root", "count", "has_more", "entries"],
    properties: Object.freeze({
      ok: Object.freeze({ type: "boolean" }),
      project_root: Object.freeze({ type: "string" }),
      scanned_files: Object.freeze({ type: "integer" }),
      filter: Object.freeze({ type: "object", additionalProperties: true }),
      count: Object.freeze({ type: "integer" }),
      total_matched: Object.freeze({ type: "integer" }),
      has_more: Object.freeze({ type: "boolean" }),
      next_before_seq: Object.freeze({ type: Object.freeze(["integer", "null"]) }),
      agents: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
      entries: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
    }),
    additionalProperties: false,
  }),
});

const READ_OPEN_DECISIONS_SCHEMA = Object.freeze({
  schema_version: SCHEMA_VERSION,
  name: "read_open_decisions",
  tier: "tier0-read",
  allowed_tiers: CALLER_TIERS_READ_COORD,
  description: "List open decisions for the current project.",
  input_schema: Object.freeze({
    type: "object",
    properties: Object.freeze({
      limit: Object.freeze({ type: "integer", minimum: 1 }),
    }),
    additionalProperties: false,
  }),
  output_schema: Object.freeze({
    type: "object",
    required: ["count", "decisions"],
    properties: Object.freeze({
      count: Object.freeze({ type: "integer" }),
      decisions: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
    }),
    additionalProperties: false,
  }),
});

const UPDATE_DECISION_SCHEMA = Object.freeze({
  schema_version: SCHEMA_VERSION,
  name: "update_decision",
  tier: "tier1-coord",
  allowed_tiers: CALLER_TIERS_READ_COORD,
  description: "Update the status of a project decision file (open, resolved, archived, or superseded) and rebuild the decisions index.",
  input_schema: Object.freeze({
    type: "object",
    required: ["file", "status"],
    properties: Object.freeze({
      file: Object.freeze({ type: "string", minLength: 1 }),
      status: Object.freeze({ type: "string", enum: ["open", "resolved", "archived", "superseded"] }),
      reason: Object.freeze({ type: "string" }),
    }),
    additionalProperties: false,
  }),
  output_schema: Object.freeze({
    type: "object",
    required: ["ok", "file", "status"],
    properties: Object.freeze({
      ok: Object.freeze({ type: "boolean" }),
      file: Object.freeze({ type: "string" }),
      status: Object.freeze({ type: "string" }),
      title: Object.freeze({ type: "string" }),
      reason: Object.freeze({ type: "string" }),
    }),
    additionalProperties: true,
  }),
});

const LIST_AGENTS_SCHEMA = Object.freeze({
  schema_version: SCHEMA_VERSION,
  name: "list_agents",
  tier: "tier0-read",
  allowed_tiers: CALLER_TIERS_READ_COORD,
  description: "List active agents with nickname, status, wake/listener health, unread counts, and activity metadata. Set include_inactive=true to also inspect inactive, superseded, and orphaned entries.",
  input_schema: Object.freeze({
    type: "object",
    properties: Object.freeze({
      include_inactive: Object.freeze({ type: "boolean", default: false }),
    }),
    additionalProperties: false,
  }),
  output_schema: Object.freeze({
    type: "object",
    required: ["count", "agents"],
    properties: Object.freeze({
      count: Object.freeze({ type: "integer" }),
      agents: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
      inactive_agents: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
      superseded_agents: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
      orphaned_queues: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
    }),
    additionalProperties: false,
  }),
});

const READ_PROJECT_REGISTRY_SCHEMA = Object.freeze({
  schema_version: SCHEMA_VERSION,
  name: "read_project_registry",
  tier: "tier0-read",
  allowed_tiers: CALLER_TIERS_READ_COORD,
  description: "Read a page of the cross-project runtime registry. Deleted project paths are hidden by default; use next_offset to read more.",
  input_schema: Object.freeze({
    type: "object",
    properties: Object.freeze({
      validate: Object.freeze({ type: "boolean" }),
      cleanup_tmp: Object.freeze({ type: "boolean" }),
      include_missing: Object.freeze({ type: "boolean", default: false }),
      limit: Object.freeze({ type: "integer", minimum: 1, maximum: 1000, default: 100 }),
      offset: Object.freeze({ type: "integer", minimum: 0, default: 0 }),
      project_root: Object.freeze({ type: "string", description: "Filter to this exact project root." }),
    }),
    additionalProperties: false,
  }),
  output_schema: Object.freeze({
    type: "object",
    required: ["count", "projects"],
    properties: Object.freeze({
      count: Object.freeze({ type: "integer" }),
      total: Object.freeze({ type: "integer" }),
      next_offset: Object.freeze({ type: Object.freeze(["integer", "null"]) }),
      omitted_missing: Object.freeze({ type: "integer" }),
      projects: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
    }),
    additionalProperties: false,
  }),
});

const ROUTE_AGENT_SCHEMA = Object.freeze({
  schema_version: SCHEMA_VERSION,
  name: "route_agent",
  tier: "tier1-coordination",
  allowed_tiers: CALLER_TIERS_READ_COORD,
  description: "Preview an active worker in the current project using explicit references, roles, and availability. Returns an empty target when none is available. Does not launch or dispatch; the main agent decides the next action.",
  input_schema: Object.freeze({
    type: "object",
    required: ["request"],
    properties: Object.freeze({
      request: Object.freeze({ type: "string" }),
      context_hint: Object.freeze({ type: "string" }),
    }),
    additionalProperties: false,
  }),
  output_schema: Object.freeze({
    type: "object",
    required: ["target"],
    properties: Object.freeze({
      target: Object.freeze({ type: "string" }),
      nickname: Object.freeze({ type: "string" }),
      reason: Object.freeze({ type: "string" }),
      confidence: Object.freeze({ type: "number" }),
    }),
    additionalProperties: false,
  }),
});

const DISPATCH_MESSAGE_SCHEMA = Object.freeze({
  schema_version: SCHEMA_VERSION,
  name: "dispatch_message",
  tier: "tier1-coordination",
  allowed_tiers: CALLER_TIERS_READ_COORD,
  description: "Enqueue a message for a target agent, nickname, or broadcast queue. Success confirms queue persistence, not delivery or processing.",
  input_schema: Object.freeze({
    type: "object",
    required: ["target", "message"],
    properties: Object.freeze({
      target: Object.freeze({
        anyOf: [
          { type: "string" },
          { type: "object", required: ["project_id", "subscriber_id"], properties: {
            project_id: { type: "string" }, subscriber_id: { type: "string" },
          }, additionalProperties: false },
        ],
      }),
      message: Object.freeze({ type: "string" }),
      mode: Object.freeze({
        type: "string",
        enum: Object.freeze(["immediate", "queued"]),
      }),
      source: Object.freeze({ type: "string" }),
      idempotency_key: Object.freeze({
        type: "string",
        description: "Optional caller-supplied deduplication key to prevent duplicate business dispatches on retry.",
      }),
      task_id: Object.freeze({
        type: "string",
        description: "Optional task identifier to correlate this dispatch with report_agent_status and mission verification.",
      }),
      allow_offline: Object.freeze({
        type: "boolean",
        default: false,
        description: "Allow queuing to an expired or inactive external registration.",
      }),
      requires_execution: Object.freeze({
        type: "boolean",
        default: true,
        description: "Set false for informational notices/receipts that should not trigger stalled execution alerts.",
      }),
    }),
    additionalProperties: false,
  }),
  output_schema: Object.freeze({
    type: "object",
    required: ["ok"],
    properties: Object.freeze({
      ok: Object.freeze({ type: "boolean" }),
      deduplicated: Object.freeze({ type: "boolean" }),
      delivered: Object.freeze({ type: "integer" }),
      queued: Object.freeze({ type: "integer" }),
      delivery_status: Object.freeze({ type: "string", enum: Object.freeze(["queued"]) }),
      target: Object.freeze({ type: "string" }),
      source: Object.freeze({ type: "string" }),
      mode: Object.freeze({ type: "string", enum: Object.freeze(["immediate", "queued"]) }),
      seq: Object.freeze({ type: "integer" }),
      targets: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "string" }),
      }),
      deliveries: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
      target_states: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
      warnings: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "string" }),
      }),
    }),
    additionalProperties: false,
  }),
});

const ACK_BUS_SCHEMA = Object.freeze({
  schema_version: SCHEMA_VERSION,
  name: "ack_bus",
  tier: "tier1-coordination",
  allowed_tiers: CALLER_TIERS_READ_COORD,
  description: "Acknowledge pending bus messages for the caller-owned queue only. Internal runners confirm completed tasks automatically; calls for internal agents acknowledge zero messages and preserve queued work.",
  input_schema: Object.freeze({
    type: "object",
    properties: Object.freeze({
      subscriber: Object.freeze({ type: "string" }),
      through_seq: Object.freeze({
        type: "integer",
        minimum: 1,
        description: "Acknowledge only messages up to this sequence, preserving later arrivals.",
      }),
    }),
    additionalProperties: false,
  }),
  output_schema: Object.freeze({
    type: "object",
    required: ["ok", "subscriber", "acknowledged"],
    properties: Object.freeze({
      ok: Object.freeze({ type: "boolean" }),
      subscriber: Object.freeze({ type: "string" }),
      acknowledged: Object.freeze({ type: "integer" }),
      through_seq: Object.freeze({ type: "integer" }),
    }),
    additionalProperties: false,
  }),
});

const REMEMBER_SCHEMA = Object.freeze({
  schema_version: SCHEMA_VERSION,
  name: "remember",
  tier: "tier1-coordination",
  allowed_tiers: CALLER_TIERS_READ_COORD,
  description: "Record a durable project memory fact.",
  input_schema: Object.freeze({
    type: "object",
    required: Object.freeze(["title", "body"]),
    properties: Object.freeze({
      title: Object.freeze({ type: "string", maxLength: 150 }),
      body: Object.freeze({ type: "string", minLength: 20 }),
      tags: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "string" }),
      }),
      history_session_id: Object.freeze({ type: "string" }),
      history_offset: Object.freeze({ type: "string" }),
      recall_ids: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "string" }),
      }),
    }),
    additionalProperties: false,
  }),
  output_schema: Object.freeze({
    type: "object",
    required: Object.freeze(["ok", "entry"]),
    properties: Object.freeze({
      ok: Object.freeze({ type: "boolean" }),
      entry: Object.freeze({ type: "object", additionalProperties: true }),
    }),
    additionalProperties: false,
  }),
});

const RECALL_SCHEMA = Object.freeze({
  schema_version: SCHEMA_VERSION,
  name: "recall",
  tier: "tier1-coordination",
  allowed_tiers: CALLER_TIERS_READ_COORD,
  description: "Read or search project memory entries by id, query, or tags.",
  input_schema: Object.freeze({
    type: "object",
    properties: Object.freeze({
      id: Object.freeze({ type: "string" }),
      query: Object.freeze({ type: "string" }),
      tags: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "string" }),
      }),
      limit: Object.freeze({ type: "integer", minimum: 1 }),
      include_archived: Object.freeze({ type: "boolean" }),
    }),
    additionalProperties: false,
  }),
  output_schema: Object.freeze({
    type: "object",
    required: Object.freeze(["ok", "count", "entries"]),
    properties: Object.freeze({
      ok: Object.freeze({ type: "boolean" }),
      count: Object.freeze({ type: "integer" }),
      dynamic_memory_tokens: Object.freeze({ type: "integer" }),
      entries: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
    }),
    additionalProperties: false,
  }),
});

const SEARCH_MEMORY_SCHEMA = Object.freeze({
  schema_version: SCHEMA_VERSION,
  name: "search_memory",
  tier: "tier1-coordination",
  allowed_tiers: CALLER_TIERS_READ_COORD,
  description: "Search project memory entries with token and substring matching.",
  input_schema: Object.freeze({
    type: "object",
    required: Object.freeze(["query"]),
    properties: Object.freeze({
      query: Object.freeze({ type: "string" }),
      limit: Object.freeze({ type: "integer", minimum: 1 }),
      include_archived: Object.freeze({ type: "boolean" }),
    }),
    additionalProperties: false,
  }),
  output_schema: Object.freeze({
    type: "object",
    required: Object.freeze(["ok", "count", "entries"]),
    properties: Object.freeze({
      ok: Object.freeze({ type: "boolean" }),
      count: Object.freeze({ type: "integer" }),
      dynamic_memory_tokens: Object.freeze({ type: "integer" }),
      entries: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
    }),
    additionalProperties: false,
  }),
});

const SEARCH_HISTORY_SCHEMA = Object.freeze({
  schema_version: SCHEMA_VERSION,
  name: "search_history",
  tier: "tier1-coordination",
  allowed_tiers: CALLER_TIERS_READ_COORD,
  description: "Search local Claude/Codex session history snippets as evidence for memory work.",
  input_schema: Object.freeze({
    type: "object",
    required: Object.freeze(["query"]),
    properties: Object.freeze({
      query: Object.freeze({ type: "string" }),
      agent: Object.freeze({ type: "string" }),
      session_id: Object.freeze({ type: "string" }),
      limit: Object.freeze({ type: "integer", minimum: 1, maximum: 3 }),
    }),
    additionalProperties: false,
  }),
  output_schema: Object.freeze({
    type: "object",
    required: Object.freeze(["ok", "from_history", "query", "count", "snippets"]),
    properties: Object.freeze({
      ok: Object.freeze({ type: "boolean" }),
      from_history: Object.freeze({ type: "boolean" }),
      query: Object.freeze({ type: "string" }),
      count: Object.freeze({ type: "integer" }),
      dynamic_memory_tokens: Object.freeze({ type: "integer" }),
      snippets: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
    }),
    additionalProperties: false,
  }),
});

const EDIT_MEMORY_SCHEMA = Object.freeze({
  schema_version: SCHEMA_VERSION,
  name: "edit_memory",
  tier: "tier1-coordination",
  allowed_tiers: CALLER_TIERS_READ_COORD,
  description: "Edit an existing project memory entry.",
  input_schema: Object.freeze({
    type: "object",
    required: Object.freeze(["id"]),
    properties: Object.freeze({
      id: Object.freeze({ type: "string" }),
      title: Object.freeze({ type: "string", maxLength: 150 }),
      body: Object.freeze({ type: "string", minLength: 20 }),
      tags: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "string" }),
      }),
      expected_updated_at: Object.freeze({ type: "string" }),
      history_session_id: Object.freeze({ type: "string" }),
      history_offset: Object.freeze({ type: "string" }),
      recall_ids: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "string" }),
      }),
    }),
    additionalProperties: false,
  }),
  output_schema: Object.freeze({
    type: "object",
    required: Object.freeze(["ok", "entry"]),
    properties: Object.freeze({
      ok: Object.freeze({ type: "boolean" }),
      entry: Object.freeze({ type: "object", additionalProperties: true }),
    }),
    additionalProperties: false,
  }),
});

const FORGET_MEMORY_SCHEMA = Object.freeze({
  schema_version: SCHEMA_VERSION,
  name: "forget",
  tier: "tier1-coordination",
  allowed_tiers: CALLER_TIERS_READ_COORD,
  description: "Archive a project memory entry.",
  input_schema: Object.freeze({
    type: "object",
    required: Object.freeze(["id"]),
    properties: Object.freeze({
      id: Object.freeze({ type: "string" }),
    }),
    additionalProperties: false,
  }),
  output_schema: Object.freeze({
    type: "object",
    required: Object.freeze(["ok", "entry"]),
    properties: Object.freeze({
      ok: Object.freeze({ type: "boolean" }),
      entry: Object.freeze({ type: "object", additionalProperties: true }),
    }),
    additionalProperties: false,
  }),
});

const LAUNCH_AGENT_SCHEMA = Object.freeze({
  schema_version: SCHEMA_VERSION,
  name: "launch_agent",
  tier: "tier2-orchestration",
  allowed_tiers: CALLER_TIERS_CONTROLLER_ONLY,
  description: "Launch one or more worker agents for controller orchestration. Omit agent to launch the configured default worker engine.",
  input_schema: Object.freeze({
    type: "object",
    required: [],
    properties: Object.freeze({
      agent: Object.freeze({
        type: "string",
        pattern: INTERNAL_WORKER_AGENT_PATTERN,
        description: "Optional internal worker engine (codex, claude, ucode, agy, or acp:<id>). Defaults to the configured default worker engine.",
      }),
      count: Object.freeze({ type: "integer", minimum: 1 }),
      nickname: Object.freeze({ type: "string" }),
      prompt_profile: Object.freeze({ type: "string" }),
    }),
    additionalProperties: false,
  }),
  output_schema: Object.freeze({
    type: "object",
    required: ["ok"],
    properties: Object.freeze({
      ok: Object.freeze({ type: "boolean" }),
      launched: Object.freeze({ type: "integer" }),
      agent_ids: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "string" }),
      }),
    }),
    additionalProperties: false,
  }),
});

const RENAME_AGENT_SCHEMA = Object.freeze({
  schema_version: SCHEMA_VERSION,
  name: "rename_agent",
  tier: "tier2-orchestration",
  allowed_tiers: CALLER_TIERS_CONTROLLER_ONLY,
  description: "Rename an existing agent session.",
  input_schema: Object.freeze({
    type: "object",
    required: ["agent_id", "nickname"],
    properties: Object.freeze({
      agent_id: Object.freeze({ type: "string" }),
      nickname: Object.freeze({ type: "string" }),
    }),
    additionalProperties: false,
  }),
  output_schema: Object.freeze({
    type: "object",
    required: ["ok"],
    properties: Object.freeze({
      ok: Object.freeze({ type: "boolean" }),
      operation: Object.freeze({ type: "object", additionalProperties: true }),
      ops_results: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
    }),
    additionalProperties: false,
  }),
});

const CLOSE_AGENT_SCHEMA = Object.freeze({
  schema_version: SCHEMA_VERSION,
  name: "close_agent",
  tier: "tier2-orchestration",
  allowed_tiers: CALLER_TIERS_CONTROLLER_ONLY,
  description: "Close an existing agent session.",
  input_schema: Object.freeze({
    type: "object",
    required: ["agent_id"],
    properties: Object.freeze({
      agent_id: Object.freeze({ type: "string" }),
      target: Object.freeze({ type: "string" }),
    }),
    additionalProperties: false,
  }),
  output_schema: Object.freeze({
    type: "object",
    required: ["ok"],
    properties: Object.freeze({
      ok: Object.freeze({ type: "boolean" }),
      operation: Object.freeze({ type: "object", additionalProperties: true }),
      ops_results: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
    }),
    additionalProperties: false,
  }),
});

const MANAGE_CRON_SCHEMA = Object.freeze({
  schema_version: SCHEMA_VERSION,
  name: "manage_cron",
  tier: "tier2-orchestration",
  allowed_tiers: CALLER_TIERS_CONTROLLER_ONLY,
  description: "Create, list, pause, resume, or stop controller schedules and mission heartbeats.",
  input_schema: Object.freeze({
    type: "object",
    required: ["operation"],
    properties: Object.freeze({
      operation: Object.freeze({
        type: "string",
        enum: Object.freeze(["start", "list", "stop", "pause", "resume", "pause_all", "resume_all"]),
      }),
      id: Object.freeze({ type: "string" }),
      kind: Object.freeze({
        type: "string",
        enum: Object.freeze(["schedule", "heartbeat"]),
      }),
      cron: Object.freeze({ type: "string" }),
      every: Object.freeze({ type: "string" }),
      interval_ms: Object.freeze({ type: "integer" }),
      at: Object.freeze({ type: "string" }),
      once_at_ms: Object.freeze({ type: "integer" }),
      target: Object.freeze({ type: "string" }),
      targets: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "string" }),
      }),
      prompt: Object.freeze({ type: "string" }),
      title: Object.freeze({ type: "string" }),
      mission_id: Object.freeze({ type: "string" }),
      session_id: Object.freeze({ type: "string" }),
      max_runs: Object.freeze({ type: "integer", minimum: 1 }),
      expires_at: Object.freeze({ type: "string" }),
      expires_in: Object.freeze({ type: "string" }),
      stop_when: Object.freeze({
        type: "string",
        enum: Object.freeze(["mission_done", "mission_blocked", "none"]),
      }),
      coalesce_if_busy: Object.freeze({ type: "boolean" }),
      immediate: Object.freeze({ type: "boolean" }),
    }),
    additionalProperties: false,
  }),
  output_schema: Object.freeze({
    type: "object",
    required: ["ok"],
    properties: Object.freeze({
      ok: Object.freeze({ type: "boolean" }),
      operation: Object.freeze({ type: "object", additionalProperties: true }),
      ops_results: Object.freeze({
        type: "array",
        items: Object.freeze({ type: "object", additionalProperties: true }),
      }),
    }),
    additionalProperties: false,
  }),
});

const READ_AGENT_TRACE_SCHEMA = Object.freeze({ name: "read_agent_trace", schema_version: SCHEMA_VERSION,
  tier: "tier0-read", allowed_tiers: CALLER_TIERS_READ_COORD,
  description: "Read a task timeline across main/worker model and tool events, reports, queue state and context window/indexing, with an observed performance summary. Default shows the latest events with concise summaries; details includes redacted parameters/results. This is observation only, not acceptance or delivery acknowledgement.",
  input_schema: { type: "object", properties: {
    task_id: { type: "string", description: "Exact delegated task ID or parent taskRunId; includes related descendants." },
    agent_id: { type: "string", description: "Worker subscriber ID or registered nickname." }, session_id: { type: "string" },
    since: { type: "string", description: "ISO timestamp lower bound." }, limit: { type: "integer", minimum: 1, maximum: 2000 },
    offset: { type: "integer", minimum: 0, description: "Explicit oldest-first pagination offset. Omit for the newest page." }, details: { type: "boolean" },
  }, additionalProperties: false }, output_schema: { type: "object" } });

const READ_AGENT_METRICS_SCHEMA = Object.freeze({ name: "read_agent_metrics", schema_version: SCHEMA_VERSION,
  tier: "tier0-read", allowed_tiers: CALLER_TIERS_READ_COORD,
  description: "Read observed agent execution outcomes, latency, usage, tool errors/repetition, report size and delegation acceptance, grouped by provider/model/configuration. Time filters select run starts and retain full observed lifecycles. Missing evidence is unknown; execution completion is not acceptance or a quality score. No model calls or state mutations.",
  input_schema: { type: "object", properties: {
    task_id: { type: "string" }, agent_id: { type: "string" }, session_id: { type: "string" },
    since: { type: "string", description: "ISO inclusive run-start lower bound." }, until: { type: "string", description: "ISO exclusive run-start upper bound." },
    provider: { type: "string" }, model: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 100 },
  }, additionalProperties: false }, output_schema: { type: "object" } });

const PHASE0_TOOL_SCHEMAS = Object.freeze({
  read_agent_metrics: READ_AGENT_METRICS_SCHEMA,
  read_agent_trace: READ_AGENT_TRACE_SCHEMA,
  read_bus_summary: READ_BUS_SUMMARY_SCHEMA,
  read_prompt_history: READ_PROMPT_HISTORY_SCHEMA,
  read_agent_history: READ_AGENT_HISTORY_SCHEMA,
  read_open_decisions: READ_OPEN_DECISIONS_SCHEMA,
  update_decision: UPDATE_DECISION_SCHEMA,
  list_agents: LIST_AGENTS_SCHEMA,
  read_project_registry: READ_PROJECT_REGISTRY_SCHEMA,
  route_agent: ROUTE_AGENT_SCHEMA,
  dispatch_message: DISPATCH_MESSAGE_SCHEMA,
  ack_bus: ACK_BUS_SCHEMA,
  remember: REMEMBER_SCHEMA,
  recall: RECALL_SCHEMA,
  search_memory: SEARCH_MEMORY_SCHEMA,
  search_history: SEARCH_HISTORY_SCHEMA,
  edit_memory: EDIT_MEMORY_SCHEMA,
  forget: FORGET_MEMORY_SCHEMA,
  launch_agent: LAUNCH_AGENT_SCHEMA,
  rename_agent: RENAME_AGENT_SCHEMA,
  close_agent: CLOSE_AGENT_SCHEMA,
  manage_cron: MANAGE_CRON_SCHEMA,
});

module.exports = {
  READ_AGENT_METRICS_SCHEMA,
  READ_AGENT_TRACE_SCHEMA,
  ...require("./controllerSchemas"),
  SCHEMA_VERSION,
  READ_BUS_SUMMARY_SCHEMA,
  READ_PROMPT_HISTORY_SCHEMA,
  READ_AGENT_HISTORY_SCHEMA,
  READ_OPEN_DECISIONS_SCHEMA,
  UPDATE_DECISION_SCHEMA,
  LIST_AGENTS_SCHEMA,
  READ_PROJECT_REGISTRY_SCHEMA,
  ROUTE_AGENT_SCHEMA,
  DISPATCH_MESSAGE_SCHEMA,
  ACK_BUS_SCHEMA,
  REMEMBER_SCHEMA,
  RECALL_SCHEMA,
  SEARCH_MEMORY_SCHEMA,
  SEARCH_HISTORY_SCHEMA,
  EDIT_MEMORY_SCHEMA,
  FORGET_MEMORY_SCHEMA,
  LAUNCH_AGENT_SCHEMA,
  RENAME_AGENT_SCHEMA,
  CLOSE_AGENT_SCHEMA,
  MANAGE_CRON_SCHEMA,
  PHASE0_TOOL_SCHEMAS,
};
