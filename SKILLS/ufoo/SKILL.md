---
name: ufoo
description: >-
  Coordinate a ufoo workspace across context decisions, durable memory, event-bus
  delivery, status, and initialization. Use at the start of an agent session in
  a ufoo project, or when asked to initialize, inspect, or coordinate the unified
  ufoo protocol.
---

# ufoo

Apply the unified workspace protocol. Use `$ufoo-bus`, `$ufoo-context`, or
`$ufoo-online` when the task needs the focused workflow.

## Resolve the bus delivery mode

Use the host Agent's inherited launch environment as the only delivery-mode
signal. Evaluate it before creating or mutating helper terminals. Do not infer
capabilities from the Agent type or subscriber prefix.

- If `UFOO_SUBSCRIBER_ID` is nonempty, the Agent was started by a ufoo wrapper
  and is already registered. Reuse that identity. Do not call MCP
  `register_agent`, run `ufoo bus join`, or start `ufoo bus poll`; the wrapper
  and daemon deliver follow-ups by direct prompt injection.
- If `UFOO_SUBSCRIBER_ID` is absent, the Agent is externally hosted. Reuse the
  subscriber and `agent_handle` already returned to this session, or call
  MCP `register_agent` once if none exists. When the host
  exposes a stable local session identifier, pass it as `client_instance_id`
  so a transport restart can recover the subscriber and rotate the handle.
  Keep the returned pair as session-local identity; never send or report the
  handle to another Agent. Invoke `$ufoo-bus-poll` to establish the receive
  path using this host App's own no-token wait and self-wake primitive. A
  Cursor-style dedicated listener terminal may export the returned value as
  `UFOO_SUBSCRIBER_ID` after registration so its CLI commands share the
  identity. That helper-local export does not change the already selected
  external delivery mode and must not be treated as wrapper evidence.
- **Antigravity App (`agy app`)**: when no `UFOO_SUBSCRIBER_ID` is inherited,
  pass this conversation's stable ID (`$ANTIGRAVITY_CONVERSATION_ID`) as
  `client_instance_id` on MCP `register_agent` so daemon restarts recover the
  same subscriber and rotate `registration_generation` cleanly. Then launch one
  background `run_command` running the authenticated first-class waiter using
  the returned `wait_token_file` (never pass `agent_handle` or raw tokens in
  argv/logs, and never use a `while true; ufoo bus check` loop):

  ```bash
  ufoo bus wait "<subscriber-id>" --replace --token-file "<wait-token-file>" --json
  ```

  The waiter survives transient daemon restarts automatically, consumes zero
  tokens while idle, and exits with a structured JSON payload:
  - Exit `0`: actionable message batch arrived (includes explicit `seq` and
    `ack_through_seq`); handle the batch, call MCP `ack_bus` with
    `through_seq`, and re-arm **one** `ufoo bus wait` with `--replace`.
  - Exit `41` (`superseded`): identity was replaced by a newer registration —
    **do not** re-arm a waiter for the old subscriber.
  - Exit `42` (`inactive`/`expired`): re-register only if resident watching is
    still requested.
  - Exit `43` (`replaced`): another waiter already owns this session's lease —
    **do not** re-arm a duplicate waiter.
  Registration or message enqueue never implies the target has an armed wake
  channel; verify `wake_state: "armed"` via `list_agents`.

In the sections below, `<subscriber-id>` means the wrapper-provided
`UFOO_SUBSCRIBER_ID` or the subscriber returned by MCP. `<agent-handle>` means
the opaque capability returned with an external MCP registration or supplied
as `UFOO_AGENT_HANDLE` by a current wrapper. When MCP and a handle are available,
both launch modes prefer `dispatch_message`, `ack_bus`, and
`report_agent_status` with their existing identity. The CLI examples below are
the compatibility fallback. Never expose the handle in messages or reports.
Managed identities must not call MCP `wait_for_message`,
`publish_activity_state`, or `unregister_agent`; the wrapper owns those duties.

## Synchronize workspace state

1. Read open decisions before related work:

   ```bash
   ufoo ctx decisions -s open
   ```

2. Read each relevant decision fully. Follow unresolved implications; never
   resolve a decision from its title alone.
3. Consume relevant shared memory before writing new memory.
4. Keep the default as no new decision and no new memory entry.

## Handle delivered messages

Use the same natural language as the user's task prompt for replies, progress,
report summaries, and handoffs, unless the user requests another language.
Preserve that language when delegating; English protocol text does not override it.

Treat these prompt prefixes as work inputs:

- `[ufoo]<from:id(nickname)>` — event-bus delivery from direct injection or the
  resident external-Agent stream.
- `[manual]<to:id(nickname)>` — manual work directed to this agent.

For each received bus task:

1. Execute it immediately within the current authority.
2. In internal mode (`UFOO_LAUNCH_MODE=internal`), the runner confirms the
   delivered task after execution. Do not check or acknowledge the inbox
   yourself; queued messages are future tasks. CLI/MCP ack calls for internal
   agents leave those messages pending.
   Outside internal mode, acknowledge only after handling. A wrapper-managed Agent uses:

   ```bash
   ufoo bus ack "<subscriber-id>"
   ```

   An external Agent calls MCP `ack_bus` with `project_root`, `subscriber`,
   `agent_handle: "<agent-handle>"`, and the delivered sequence boundary.
3. Reply only with a requested answer, delegated result, or fact the sender
   needs to continue. Do not reply with greetings or bare acknowledgements.
4. Emit a concise runtime report for delegated work. A wrapper-managed Agent
   uses:

   ```bash
   ufoo report done "<summary>" --task "<delegated-task-id>" --agent "<subscriber-id>"
   ```

   An external Agent calls MCP `report_agent_status` with the same subscriber
   and handle, plus the exact delegated `task_id`. Reuse that task ID for
   start/progress/done/error; do not invent another ID or infer it from the
   newest conversation. `done` reports execution completion; the parent
   separately validates and accepts the result. Retain the delegation’s
   requested scope and controller: private controller work uses
   `--scope private --controller ufoo-agent`, or the corresponding MCP fields.

Acknowledgement-only inputs, repeated completion notices, and unchanged status
are not new work. If they contain no question, action, new result, or remaining
assigned obligation, end silently without a bus reply, lifecycle report, or
final response. Internal final text is automatically sent to the peer: do not
write "received", "confirmed", or "nothing to do" as a final reply. Never
acknowledge an acknowledgement or report receipt of a report. Perform an
assigned validation of a new result once; report the substantive outcome only.

After sending or broadcasting, continue the current task. Do not start an
ad-hoc check or poll, sleep, or wait for a reply. A wrapper-managed Agent
receives follow-ups by direct injection; an external Agent leaves its existing
App-specific `$ufoo-bus-poll` receive wait armed when idle.

Keep reports, peer handoffs and final replies to 1-4 short lines and at most
600 characters unless the user requests inline detail. A result includes the
outcome, changed files or commit, exact checks (pass/fail/not run), and blockers;
a handoff adds the next owner's action. Put longer plans, findings and logs in
a workspace note or existing evidence file and send its exact path. Report only
new information; omit tool transcripts, repeated analysis and duplicated final
summaries. Preserve assigned task IDs and required acceptance evidence.

## Preserve shared knowledge

Record a decision only for architecture, meaningful trade-offs, cross-agent
contracts, or precedent that constrains future work:

```bash
ufoo ctx decisions new "<title>"
```

Store only durable project facts in shared memory:

```bash
ufoo memory add "<title>" --body "<durable fact>" --tags <tags>
ufoo memory list
ufoo memory show <memory-id>
ufoo memory edit <memory-id>
```

Do not use decisions or memory as progress logs, scratchpads, or transient
status storage.

## Inspect unified status

Run:

```bash
ufoo status
```

Summarize unread messages, open decisions, and any immediate action needed.

## Initialize workspace state

Initialize only the required targets:

```bash
ufoo init --targets context,bus --project "$(pwd)"
```

Initialization does not choose or create an Agent identity. Establish identity
only through the delivery-mode branch above.
