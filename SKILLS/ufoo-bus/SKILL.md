---
name: ufoo-bus
description: >-
  Operate the local ufoo event bus through MCP cooperation tools: register
  external native CLIs, check and acknowledge pending messages, resolve targets,
  dispatch messages, and report delegated work status. Use when coordinating
  multiple agents in a ufoo workspace.
---

# ufoo bus

Operate the project-local event bus without creating reply loops.

## Establish subscriber identity

Runtime state and event-bus queues are stored in the user-level ufoo directory (`$UFOO_HOME`, default `~/.ufoo/workspaces/<workspace-key>/`), never inside the project repo. If this project has not been initialized yet, run:

```bash
ufoo init --targets bus --project "$(pwd)"
```

- **Managed workers (`UFOO_LAUNCH_MODE=internal` — Claude SDK, Codex SDK, ACP, or `ucode`)**:
  The daemon already registered your identity (`UFOO_SUBSCRIBER_ID` + `UFOO_AGENT_HANDLE`) and delivers each turn directly through the SDK/ACP runtime. **Never** call `register_agent`, `poll_inbox`, `wait_for_message`, or `ack_bus`. Use MCP cooperation tools (`dispatch_message`, `report_agent_status`, `read_open_decisions`, `list_agents`) directly.
- **External native CLIs / IDEs (`claude`, `codex`, Cursor, Antigravity, etc.)**:
  Reuse this session's MCP-registered subscriber and `agent_handle`, or call MCP `register_agent` once — always passing a stable `client_instance_id` when the host exposes one (for Antigravity, use `$ANTIGRAVITY_CONVERSATION_ID`). `register_agent` returns `registration_generation`, `wake_state` (`unarmed` until a wake channel attaches), and a mode-`0600` `wait_token_file` for scoped wait-only authentication.
  - For **Antigravity App (`agy app`)**, arm resident receive by running one background `ufoo bus wait "<subscriber-id>" --replace --token-file "<wait-token-file>" --json` (never use a `while true; ufoo bus check` loop and never place `agent_handle` or tokens in argv). Handle exit codes strictly: `0` = batch arrived (`ack_through_seq` -> `ack_bus` -> re-arm once), `41` = superseded (do not re-arm old ID), `42` = inactive/expired (re-register only if still needed), `43` = replaced by newer waiter (do not re-arm duplicate).
  - For an existing **Codex Desktop** chat that should wake across turns even after its current turn ends (without holding `wait_for_message`), pass its Codex thread UUID as `provider_session_id` (e.g. from `$CODEX_THREAD_ID`) together with `native_delivery: "codex_app_server"` on `register_agent` or `update_agent_metadata` — ufoo verifies project ownership and delivers new tasks idempotently into that thread via the shared `codex app-server daemon`.
  Keep `<agent-handle>` private: never send, log, or report it. Invoke `$ufoo-bus-poll` when resident waiting is needed (pending MCP `wait_for_message` for Codex App, monitored stdout for Cursor, or `ufoo bus wait` for Antigravity App). Never choose a delivery mode from an Agent type, and remember that Agents do not self-register with bare `ufoo bus join`.

## Handle pending messages

For managed workers (`UFOO_LAUNCH_MODE=internal`), each incoming bus task is delivered as a new turn and acknowledged automatically after execution.

For external CLIs, use MCP `poll_inbox` with `project_root`, `subscriber`, and `agent_handle` when checking messages manually. For each batch:

1. Read the sender from `[ufoo]<from:id(nickname)>`.
2. Execute each actionable task.
3. Acknowledge with MCP `ack_bus` passing `through_seq` (`last_seq`) and `agent_handle`.
4. Reply only when the sender requested an answer, delegated work whose result is needed, or needs a discovered blocker or fact.

Do not reply or report to greetings, thanks, `ok`, `收到`, receipts, repeated completion notices, unchanged status, or acknowledgement-only messages. Use the user's task language for substantive replies, progress, reports, and handoffs unless asked otherwise.

## Route messages

Call MCP `dispatch_message` with `project_root`, `subscriber`, `agent_handle`, `target`, and `message` (use `*` for broadcast). Target resolution order is exact ID, nickname, agent type, then `*`. Pass `idempotency_key` for retriable task dispatches to prevent duplicate business executions, and pass `task_id` to correlate end-to-end delivery observability.

A successful send confirms durable queuing (`delivery_status: "queued"`, `delivered: 0`), **not** wake, delivery, or completion. Check `target_states` and `warnings` in the response: if a target reports `wake_state: "unarmed"`, `"stale"`, or `"native_not_ready"`, the message is safely persisted but will not auto-wake the recipient until its wake channel is armed. Superseded subscriber IDs are rejected with `target_superseded` and the replacement subscriber ID. Continue the current task after sending; do not sleep or poll in a loop waiting for replies.

## Report delegated work

Call MCP `report_agent_status` with `project_root`, `subscriber`, `agent_handle`, `task_id`, `phase` (`start`, `progress`, `done`, `error`), and `summary`. Reuse the controller-assigned `task_id` across all reports.

Keep reports and handoffs to 1-4 concise lines (under 600 characters) covering outcome, changed files or branch/commit SHA, exact checks run, blockers, and next owner action.
