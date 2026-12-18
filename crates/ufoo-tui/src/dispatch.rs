//! Pure dispatch: Action → mutate state → Effects (ActionRegistry-style).

use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use serde_json::json;
use std::time::{Duration, Instant};

use crate::action::{Action, Effect};
use crate::model::{
    AgentItem, AppState, CompletionItem, FocusPane, InteractionOption, InteractionPrompt,
    MultiFocus, MultiPaneDesc, MultiPaneFrame, ScrollbackEntry,
};
use crate::protocol::Envelope;

pub fn dispatch(state: &mut AppState, action: Action) -> Vec<Effect> {
    let effects = match action {
        Action::Tick => {
            if let Some(pending) = state.pending_delta.as_ref() {
                if !pending.text.is_empty() {
                    state.flush_pending_delta();
                    state.mark_dirty();
                }
            }
            if state.busy
                || (state.multi.active && state.multi.frames.values().any(|pane| pane.busy))
            {
                state.spinner_ticks = state.spinner_ticks.wrapping_add(1);
                state.mark_dirty();
            }
            if let Some(clear_at) = state.status_clear_at {
                if Instant::now() >= clear_at {
                    state.status = "ready".into();
                    state.busy = false;
                    state.status_started = None;
                    state.status_clear_at = None;
                    state.mark_dirty();
                }
            }
            Vec::new()
        }
        Action::HostDisconnected => {
            state.connected = false;
            state.status = "host disconnected".into();
            state.busy = false;
            state.mark_dirty();
            Vec::new()
        }
        Action::Host(env) => {
            let mut effects = check_seq_gap(state, &env);
            effects.extend(dispatch_host(state, env));
            state.mark_dirty();
            effects
        }
        Action::Key(key) => {
            state.text_selection.clear();
            let effects = dispatch_key(state, key);
            state.mark_dirty();
            effects
        }
        Action::Paste(text) => {
            state.text_selection.clear();
            let mut effects = Vec::new();
            if matches!(state.focus, FocusPane::Agents) {
                if state.multi.active {
                    if let Some(agent) = state.agents.get(state.selected_agent.max(0) as usize).cloned() {
                        if !agent.internal {
                            effects.extend(select_external_agent(state));
                        } else if !state.multi.panes.iter().any(|pane| pane.agent_id == agent.id) {
                            return vec![
                                Effect::SendCommand { name: "agent.open".into(), request_id: state.alloc_request_id(),
                                    payload: json!({ "agent_id": agent.id, "label": agent.label }) },
                                Effect::SendCommand { name: "multi.raw".into(), request_id: state.alloc_request_id(),
                                    payload: json!({ "agent_id": agent.id, "data": text }) },
                            ];
                        } else {
                            effects.extend(set_multi_focus(state, Some(agent.id)));
                        }
                    }
                } else if let Some(effect) = lock_selected_agent(state) {
                    effects.push(effect);
                    state.focus = FocusPane::Input;
                }
            }
            // Multi-window agent focus: paste raw text into targeted pane.
            if state.multi.active
                && matches!(state.multi.focus, MultiFocus::Agent)
                && !state.multi.focus_agent_id.is_empty()
            {
                leave_dashboard(state);
                let agent_id = state.multi.focus_agent_id.clone();
                let pane = state.multi.frames.entry(agent_id).or_default();
                let mut draft = pane.draft();
                for ch in text.replace("\r\n", "\n").replace('\r', "\n").chars() {
                    if !ch.is_control() || ch == '\n' { draft.insert_char(ch); }
                }
                pane.set_draft(draft);
                effects.push(multi_input_effect(state, text, false));
                state.mark_dirty();
                return effects;
            }
            // Ucode: let Node ingest image paths / clipboard, then apply cleaned text.
            if state.surface == "ucode" {
                state.mark_dirty();
                effects.push(Effect::SendCommand {
                    name: "input.paste".into(),
                    request_id: state.alloc_request_id(),
                    payload: json!({ "text": text }),
                });
                return effects;
            }
            for ch in text.chars() {
                if ch == '\r' {
                    continue;
                }
                if ch == '\n' {
                    state.prompt.insert_newline();
                } else {
                    state.prompt.insert_char(ch);
                }
            }
            state.completion_suppressed = None;
            state.mark_dirty();
            effects.extend(maybe_request_completions(state));
            effects
        }
        Action::MousePress { column, row } => {
            // A transcript press may become a drag. Defer focus until release,
            // so copying an inactive pane cannot resize its content mid-drag.
            if state.text_selection.begin(column, row) {
                Vec::new()
            } else {
                dispatch(state, Action::MouseClick { column, row })
            }
        }
        Action::MouseClick { column, row } => {
            if let Some((focus, index)) = crate::draw::footer_focus_at(state, column, row) {
                if state.surface == "ucode" && focus == FocusPane::Agents {
                    if let Some(index) = index {
                        if let Some(agent) = state.agents.get(index).cloned() {
                            if state.prompt_prefix == format!("›@{} ", agent.label) {
                                if !agent.internal { return Vec::new(); }
                                return vec![Effect::SendCommand { name: "agent.open".into(),
                                    request_id: state.alloc_request_id(), payload: json!({ "agent_id": agent.id }) }];
                            }
                            let mut effects = if state.multi.active { set_multi_focus(state, None) } else { Vec::new() };
                            state.selected_agent = index as isize;
                            state.focus = FocusPane::Input;
                            if let Some(effect) = lock_selected_agent(state) { effects.push(effect); }
                            return effects;
                        }
                    }
                }
                state.focus = focus;
                if let Some(index) = index {
                    match focus {
                        FocusPane::Agents => state.selected_agent = index as isize,
                        FocusPane::Provider => state.selected_provider = index,
                        FocusPane::Cron => state.selected_cron = index as isize,
                        _ => {}
                    }
                }
                state.rebuild_footer();
                state.mark_dirty();
                return Vec::new();
            }
            // Top project bar: click a chip to switch (global mode).
            if state.show_project_bar() {
                // Project bar is always row 0 of the frame.
                if let Some(index) = crate::draw::project_index_at(
                    state,
                    ratatui::layout::Rect {
                        x: 0,
                        y: 0,
                        width: 200,
                        height: 1,
                    },
                    column,
                    row,
                ) {
                    if let Some(project) = state.projects.get(index).cloned() {
                        state.selected_project = index as isize;
                        state.focus = FocusPane::Input;
                        state.mark_dirty();
                        return vec![Effect::SendCommand {
                            name: "project.switch".into(),
                            request_id: state.alloc_request_id(),
                            payload: json!({
                                "root": project.root,
                                "label": project.label,
                            }),
                        }];
                    }
                }
            }
            if state.multi.active {
                let input_top = state
                    .multi
                    .term_rows
                    .saturating_sub(1 + crate::draw::prompt_height(state, state.multi.term_cols));
                if row >= input_top && row < state.multi.term_rows.saturating_sub(1) {
                    leave_dashboard(state);
                    state.mark_dirty();
                    return Vec::new();
                }
                if let Some(id) = multi_agent_at(state, column, row) {
                    return set_multi_focus(state, Some(id));
                }
                if state
                    .multi
                    .chat_rect
                    .map(|rect| contains_point(rect, column, row))
                    .unwrap_or(false)
                {
                    return set_multi_focus(state, None);
                }
            }
            Vec::new()
        }
        Action::MouseDrag { column, row } => {
            state.text_selection.extend(column, row);
            state.mark_dirty();
            Vec::new()
        }
        Action::MouseRelease { column, row } => {
            let selecting = state.text_selection.is_selecting();
            let copied = state.text_selection.finish(column, row);
            state.mark_dirty();
            if let Some(text) = copied {
                vec![Effect::CopyText(text)]
            } else if selecting {
                dispatch(state, Action::MouseClick { column, row })
            } else {
                Vec::new()
            }
        }
        Action::MouseScroll { lines, column, row } => {
            state.text_selection.clear();
            if state.multi.active {
                let over_chat = state
                    .multi
                    .chat_rect
                    .map(|rect| contains_point(rect, column, row))
                    .unwrap_or(false);
                let agent = multi_agent_at(state, column, row).or_else(|| {
                    if !over_chat && matches!(state.multi.focus, MultiFocus::Agent) {
                        Some(state.multi.focus_agent_id.clone())
                    } else {
                        None
                    }
                });
                if let Some(id) = agent.filter(|id| !id.is_empty()) {
                    let (offset, max_offset) = if let Some(pane) = state.multi.frames.get_mut(&id) {
                        pane.scroll_offset = if lines >= 0 {
                            pane.scroll_offset
                                .saturating_add(lines as usize)
                                .min(pane.scroll_max_off)
                        } else {
                            pane.scroll_offset
                                .saturating_sub(lines.unsigned_abs() as usize)
                        };
                        (pane.scroll_offset, pane.scroll_max_off)
                    } else {
                        (0, 0)
                    };
                    state.mark_dirty();
                    return vec![Effect::SendCommand {
                        name: "multi.scroll".into(),
                        request_id: state.alloc_request_id(),
                        payload: json!({ "session_id": state.multi.session_id, "agent_id": id, "lines": lines, "offset": offset, "max_offset": max_offset }),
                    }];
                }
            }
            scroll_by(state, lines as isize);
            state.mark_dirty();
            Vec::new()
        }
    };
    effects
}

fn contains_point(rect: (u16, u16, u16, u16), column: u16, row: u16) -> bool {
    column >= rect.0
        && column < rect.0.saturating_add(rect.2)
        && row >= rect.1
        && row < rect.1.saturating_add(rect.3)
}

fn multi_agent_at(state: &AppState, column: u16, row: u16) -> Option<String> {
    state
        .multi
        .pane_rects
        .iter()
        .find(|(_, rect)| contains_point(**rect, column, row))
        .map(|(id, _)| id.clone())
}

fn set_multi_focus(state: &mut AppState, agent: Option<String>) -> Vec<Effect> {
    state.multi.focus = if agent.is_some() {
        MultiFocus::Agent
    } else {
        MultiFocus::Chat
    };
    state.multi.focus_agent_id = agent.unwrap_or_default();
    state.focus = FocusPane::Input;
    state.completions.clear();
    state.completion_suppressed = Some(state.prompt.text.clone());
    state.mark_dirty();
    vec![Effect::SendCommand {
        name: "multi.focus".into(),
        request_id: state.alloc_request_id(),
        payload: json!({ "session_id": state.multi.session_id,
            "target": if matches!(state.multi.focus, MultiFocus::Agent) { "agent" } else { "chat" },
            "agent_id": state.multi.focus_agent_id }),
    }]
}

fn check_seq_gap(state: &mut AppState, env: &Envelope) -> Vec<Effect> {
    let Some(seq) = env.seq else {
        return Vec::new();
    };
    if let Some(last) = state.last_seq {
        if seq > last + 1 {
            state.last_seq = Some(seq);
            return vec![Effect::SendCommand {
                name: "ui.resync.request".into(),
                request_id: state.alloc_request_id(),
                payload: json!({ "reason": "seq_gap", "last_seq": last, "got_seq": seq }),
            }];
        }
    }
    state.last_seq = Some(seq);
    Vec::new()
}

fn dispatch_host(state: &mut AppState, env: Envelope) -> Vec<Effect> {
    match env.kind.as_str() {
        "welcome" => {
            state.connected = true;
            state.status = "ready".into();
            if let Some(version) = env
                .payload
                .get("package_version")
                .and_then(|value| value.as_str())
                .filter(|value| !value.trim().is_empty())
            {
                state.package_version = version.trim().to_string();
            }
            Vec::new()
        }
        "snapshot" | "event" => apply_named_payload(state, &env.name, &env.payload),
        "result" => {
            if env.name == "input.submit" || env.name == "task.cancel" {
                if env.payload.get("ok") == Some(&json!(false)) {
                    let err = env
                        .payload
                        .get("error")
                        .and_then(|v| v.as_str())
                        .unwrap_or("request failed");
                    state.status = err.to_string();
                    state.busy = false;
                }
            }
            Vec::new()
        }
        "error" => {
            let err = env
                .payload
                .get("error")
                .or_else(|| env.payload.get("errors"))
                .map(|v| v.to_string())
                .unwrap_or_else(|| "host error".into());
            state.status = err;
            state.busy = false;
            Vec::new()
        }
        _ => Vec::new(),
    }
}

fn apply_named_payload(
    state: &mut AppState,
    name: &str,
    payload: &serde_json::Value,
) -> Vec<Effect> {
    match name {
        "app.snapshot" => {
            if let Some(version) = payload
                .get("package_version")
                .and_then(|value| value.as_str())
                .filter(|value| !value.trim().is_empty())
            {
                state.package_version = version.trim().to_string();
            }
            if let Some(status) = payload.get("status").and_then(|v| v.as_str()) {
                state.status = status.to_string();
            }
            if let Some(ms) = payload.get("last_turn_duration_ms").and_then(|v| v.as_u64()) {
                state.last_turn_duration_ms = Some(ms);
                state.last_turn_outcome = payload
                    .get("last_turn_outcome")
                    .and_then(|v| v.as_str())
                    .unwrap_or("completed")
                    .to_string();
            } else if payload.get("active_root").is_some() {
                state.last_turn_duration_ms = None;
                state.last_turn_outcome.clear();
            }
            if let Some(footer) = payload.get("footer").and_then(|v| v.as_str()) {
                state.footer = footer.to_string();
            }
            if let Some(entries) = payload.get("entries").and_then(|v| v.as_array()) {
                let mapped = entries.iter().filter_map(entry_from_json).collect();
                state.reset_entries(mapped);
            }
            if let Some(history) = payload.get("input_history").and_then(|v| v.as_array()) {
                state.prompt.history = history
                    .iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect();
                state.prompt.history_index = None;
                state.prompt.draft_backup = None;
            }
            apply_agents(state, payload);
            if payload.get("settings").is_some() {
                let settings = payload
                    .get("settings")
                    .cloned()
                    .unwrap_or_else(|| payload.clone());
                state.apply_settings_payload(&settings);
            }
            if let Some(usage) = payload.get("usage").and_then(|v| v.as_str()) {
                state.usage_summary = usage.to_string();
                state.rebuild_footer();
            }
            if let Some(count) = payload.get("attachment_count").and_then(|v| v.as_u64()) {
                state.attachment_count = count as usize;
                state.rebuild_footer();
            }
            if payload.get("global_mode").is_some()
                || payload.get("projects").is_some()
                || payload.get("scope").is_some()
            {
                state.apply_projects_payload(payload);
                state.rebuild_footer();
            }
            if let Some(loop_text) = payload.get("loop_summary").and_then(|v| v.as_str()) {
                state.loop_summary = loop_text.to_string();
                state.rebuild_footer();
            }
            if let Some(queue) = payload.get("task_queue") {
                apply_task_queue_payload(state, queue);
            }
            if let Some(window) = payload.get("window") {
                return apply_window_set(state, window);
            }
            Vec::new()
        }
        "task.queue" => {
            apply_task_queue_payload(state, payload);
            Vec::new()
        }
        "transcript.reset" => {
            state.flush_pending_delta();
            let entries = payload
                .get("entries")
                .and_then(|value| value.as_array())
                .map(|values| values.iter().filter_map(entry_from_json).collect())
                .unwrap_or_default();
            state.reset_entries(entries);
            Vec::new()
        }
        "transcript.append" => {
            state.flush_pending_delta();
            if let Some(entry) =
                entry_from_json(payload).or_else(|| payload.get("entry").and_then(entry_from_json))
            {
                state.append_entry(entry);
            }
            Vec::new()
        }
        "transcript.patch" => {
            state.flush_pending_delta();
            if let Some(id) = payload.get("id").and_then(|v| v.as_str()) {
                if let Some(text) = payload.get("text").and_then(|v| v.as_str()) {
                    if let Some(entry) = state.entries.iter_mut().find(|e| e.id == id) {
                        entry.text = text.to_string();
                    }
                }
            }
            Vec::new()
        }
        "stream.delta" => {
            let text = payload
                .get("text")
                .or_else(|| payload.get("delta"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let id = payload
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("stream");
            let speaker = payload
                .get("speaker")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            state.push_stream_delta(id, speaker, text);
            if !state.busy || state.status_started.is_none() {
                state.status_started = Some(Instant::now());
            }
            state.busy = true;
            Vec::new()
        }
        "stream.start" => {
            state.flush_pending_delta();
            if !state.busy || state.status_started.is_none() {
                state.status_started = Some(Instant::now());
            }
            state.busy = true;
            Vec::new()
        }
        "thinking.start" => {
            let id = payload
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("thinking")
                .to_string();
            if !state.entries.iter().any(|entry| entry.id == id) {
                state.append_entry(ScrollbackEntry {
                    id,
                    kind: "thinking".into(),
                    text: String::new(),
                    speaker: String::new(),
                    expanded: false,
                    detail: String::new(),
                });
            }
            Vec::new()
        }
        "thinking.delta" => {
            let id = payload
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("thinking");
            let text = payload
                .get("text")
                .or_else(|| payload.get("delta"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if text.is_empty() {
                return Vec::new();
            }
            if let Some(entry) = state
                .entries
                .iter_mut()
                .find(|entry| entry.id == id && entry.kind == "thinking")
            {
                entry.text.push_str(text);
            } else {
                state.append_entry(ScrollbackEntry {
                    id: id.to_string(),
                    kind: "thinking".into(),
                    text: text.to_string(),
                    speaker: String::new(),
                    expanded: false,
                    detail: String::new(),
                });
            }
            Vec::new()
        }
        "stream.done" => {
            state.flush_pending_delta();
            if payload.get("continuing").and_then(|v| v.as_bool()) == Some(true) {
                return Vec::new();
            }
            let tool_group_id = payload.get("tool_group_id").and_then(|value| value.as_str());
            let thinking_id = payload.get("thinking_id").and_then(|value| value.as_str());
            if tool_group_id.is_some() || thinking_id.is_some() {
                state.entries.retain(|entry| match entry.kind.as_str() {
                    "tool" => tool_group_id != Some(entry.id.as_str()),
                    "thinking" => thinking_id != Some(entry.id.as_str()),
                    _ => true,
                });
            }
            let outcome = payload
                .get("outcome")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| match payload.get("reason").and_then(|v| v.as_str()) {
                    Some("error") => "failed".into(),
                    Some("cancelled") => "cancelled".into(),
                    Some("paused") => "paused".into(),
                    Some("interrupted") => "interrupted".into(),
                    _ => "completed".into(),
                });
            let duration_ms = payload
                .get("duration_ms")
                .and_then(|v| v.as_u64())
                .or_else(|| {
                    state
                        .status_started
                        .map(|started| started.elapsed().as_millis() as u64)
                });
            if let Some(ms) = duration_ms {
                state.last_turn_duration_ms = Some(ms);
                state.last_turn_outcome = outcome.clone();
            }
            state.status = match outcome.as_str() {
                "cancelled" => "cancelled".into(),
                "failed" => "error".into(),
                "paused" => "waiting for reply…".into(),
                "interrupted" => "interrupted".into(),
                _ => "ready".into(),
            };
            state.busy = false;
            state.status_started = None;
            state.status_clear_at = None;
            Vec::new()
        }
        "status.set" => {
            if let Some(status) = payload
                .get("text")
                .or_else(|| payload.get("status"))
                .and_then(|v| v.as_str())
            {
                if state.surface == "chat" {
                    let lower = status.trim().to_ascii_lowercase();
                    if lower.starts_with("target @") || lower.starts_with("target selected:") {
                        return Vec::new();
                    }
                }
                state.status = status.to_string();
            }
            let explicit_duration = payload.get("last_turn_duration_ms").and_then(|v| v.as_u64());
            let explicit_outcome = payload
                .get("last_turn_outcome")
                .and_then(|v| v.as_str())
                .filter(|v| !v.is_empty());
            if let Some(busy) = payload.get("busy").and_then(|v| v.as_bool()) {
                let was_busy = state.busy;
                state.busy = busy;
                if busy && (!was_busy || state.status_started.is_none()) {
                    state.status_started = Some(Instant::now());
                } else if !busy {
                    if let Some(ms) = explicit_duration {
                        state.last_turn_duration_ms = Some(ms);
                        state.last_turn_outcome = explicit_outcome
                            .map(str::to_string)
                            .unwrap_or_else(|| infer_turn_outcome(&state.status));
                    } else if was_busy {
                        if let Some(started) = state.status_started {
                            state.last_turn_duration_ms = Some(started.elapsed().as_millis() as u64);
                            state.last_turn_outcome = explicit_outcome
                                .map(str::to_string)
                                .unwrap_or_else(|| infer_turn_outcome(&state.status));
                        }
                    }
                    state.status_started = None;
                }
            } else if let Some(ms) = explicit_duration {
                state.last_turn_duration_ms = Some(ms);
                state.last_turn_outcome = explicit_outcome
                    .map(str::to_string)
                    .unwrap_or_else(|| infer_turn_outcome(&state.status));
            }
            let lower = state.status.to_lowercase();
            let terminal = !state.busy
                && !lower.is_empty()
                && lower != "ready"
                && !lower.contains("waiting")
                && !lower.contains("working")
                && !lower.contains("sending")
                && !lower.contains("cancelling")
                && !lower.contains("generating")
                && !lower.contains("calling");
            if terminal {
                state.status_clear_at = Some(Instant::now() + Duration::from_secs(5));
            } else if state.busy || lower == "ready" {
                state.status_clear_at = None;
            }
            Vec::new()
        }
        "agents.snapshot" | "agents.patch" => {
            apply_agents(state, payload);
            Vec::new()
        }
        "completions.set" => {
            if let Some(text) = payload.get("text").and_then(|value| value.as_str()) {
                if text != state.prompt.text || state.completion_suppressed.as_deref() == Some(text)
                {
                    return Vec::new();
                }
            }
            state.completions = payload
                .get("items")
                .and_then(|v| v.as_array())
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| {
                            let label = item.get("label").and_then(|v| v.as_str())?.to_string();
                            let replace = item
                                .get("replace")
                                .and_then(|v| v.as_str())
                                .unwrap_or(label.as_str())
                                .to_string();
                            Some(CompletionItem {
                                label,
                                replace,
                                description: item
                                    .get("description")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string(),
                                has_children: item
                                    .get("hasChildren")
                                    .or_else(|| item.get("has_children"))
                                    .and_then(|v| v.as_bool())
                                    .unwrap_or(false),
                                fill_only: item.get("fillOnly").and_then(|v| v.as_bool()).unwrap_or(false),
                                category: item.get("category").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            state.completion_index = 0;
            state.completion_scroll = 0;
            if state.completions.is_empty() {
                if state.focus == FocusPane::Completions {
                    state.focus = FocusPane::Input;
                }
            } else {
                state.focus = FocusPane::Completions;
            }
            Vec::new()
        }
        "connection.set" => {
            state.connected = payload
                .get("connected")
                .and_then(|v| v.as_bool())
                .unwrap_or(state.connected);
            Vec::new()
        }
        "tool.start" | "tool.result" | "tool.group" => {
            state.flush_pending_delta();
            let id = payload
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| format!("tool-{}", state.entries.len()));
            let summary = payload
                .get("summary")
                .or_else(|| payload.get("text"))
                .and_then(|v| v.as_str())
                .unwrap_or("tool")
                .to_string();
            let detail = payload
                .get("detail")
                .or_else(|| payload.get("expanded_text"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let display = if !detail.is_empty()
                && !summary.contains("Ctrl+O")
                && (detail.lines().count() > 1
                    || payload.get("count").and_then(|v| v.as_u64()).unwrap_or(0) >= 2)
            {
                format!("{summary} (Ctrl+O expand)")
            } else {
                summary
            };
            if let Some(entry) = state.entries.iter_mut().rev().find(|e| e.id == id) {
                entry.text = display;
                entry.detail = detail;
                entry.kind = "tool".into();
                // Keep expand state unless this is a fresh start without detail yet.
                if entry.detail.is_empty() {
                    entry.expanded = false;
                }
            } else {
                state.append_entry(ScrollbackEntry {
                    id,
                    kind: "tool".into(),
                    text: display,
                    speaker: String::new(),
                    expanded: false,
                    detail,
                });
            }
            Vec::new()
        }
        "plan.set" => {
            let visible = payload
                .get("visible")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            state.plan_summary = payload
                .get("summary")
                .or_else(|| payload.get("text"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            state.plan_lines = if !visible {
                Vec::new()
            } else {
                payload
                    .get("lines")
                    .and_then(|v| v.as_array())
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|v| v.as_str().map(|s| s.to_string()))
                            .filter(|s| !s.trim().is_empty())
                            .take(12)
                            .collect()
                    })
                    .unwrap_or_default()
            };
            if visible && state.plan_lines.is_empty() && !state.plan_summary.is_empty() {
                state.plan_lines = vec![state.plan_summary.clone()];
            }
            Vec::new()
        }
        "settings.snapshot" => {
            state.apply_settings_payload(payload);
            Vec::new()
        }
        "projects.snapshot" => {
            state.apply_projects_payload(payload);
            state.rebuild_footer();
            Vec::new()
        }
        "cron.snapshot" | "loop.set" => {
            state.apply_cron_payload(payload);
            if let Some(text) = payload.get("loop_summary").and_then(|v| v.as_str()) {
                state.loop_summary = text.to_string();
                state.rebuild_footer();
            } else if let Some(text) = payload.get("text").and_then(|v| v.as_str()) {
                if name == "loop.set" {
                    state.loop_summary = text.to_string();
                    state.rebuild_footer();
                }
            }
            Vec::new()
        }

        "prompt.set_prefix" => {
            let prefix = payload
                .get("prefix")
                .or_else(|| payload.get("text"))
                .and_then(|v| v.as_str())
                .unwrap_or("› ");
            state.prompt_prefix = if prefix.is_empty() {
                "› ".into()
            } else {
                prefix.to_string()
            };
            Vec::new()
        }
        "prompt.set_text" => {
            if payload.get("if_empty").and_then(|v| v.as_bool()) == Some(true)
                && !state.prompt.text.is_empty()
            {
                return Vec::new();
            }
            if payload.get("preserve_draft").and_then(|v| v.as_bool()) == Some(true)
                && state.settings_draft.is_none() {
                state.settings_draft = Some(state.prompt.clone());
            }
            state.prompt.set_text(
                payload
                    .get("text")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .into(),
            );
            state.completions.clear();
            state.completion_index = 0;
            state.completion_scroll = 0;
            state.completion_suppressed = None;
            state.focus = FocusPane::Input;
            maybe_request_completions(state)
        }
        "prompt.restore" => {
            if let Some(draft) = state.settings_draft.take() { state.prompt = draft; }
            state.completions.clear();
            state.completion_suppressed = Some(state.prompt.text.clone());
            state.focus = FocusPane::Input;
            Vec::new()
        }
        "prompt.apply_paste" => {
            let text = payload.get("text").and_then(|v| v.as_str()).unwrap_or("");
            for ch in text.chars() {
                if ch == '\r' {
                    continue;
                }
                if ch == '\n' {
                    state.prompt.insert_newline();
                } else {
                    state.prompt.insert_char(ch);
                }
            }
            state.completion_suppressed = None;
            maybe_request_completions(state)
        }
        "attachments.set" => {
            state.attachment_count =
                payload.get("count").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            state.attachment_labels = payload
                .get("labels")
                .and_then(|v| v.as_array())
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|v| v.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            if state.attachment_labels.is_empty() && state.attachment_count == 0 {
                state.attachment_labels.clear();
            }
            state.rebuild_footer();
            if let Some(labels) = payload.get("labels").and_then(|v| v.as_array()) {
                let joined = labels
                    .iter()
                    .filter_map(|v| v.as_str())
                    .collect::<Vec<_>>()
                    .join(", ");
                if !joined.is_empty() {
                    state.status = format!("attached: {joined}");
                }
            }
            Vec::new()
        }
        "usage.set" => {
            state.usage_summary = payload
                .get("text")
                .or_else(|| payload.get("label"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            state.rebuild_footer();
            Vec::new()
        }
        "interaction.request" => {
            if payload.get("kind").and_then(|value| value.as_str()) == Some("settings")
                && state.settings_draft.is_none() {
                state.settings_draft = Some(state.prompt.clone());
            }
            let id = payload
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("ask")
                .to_string();
            let prompt = payload
                .get("prompt")
                .or_else(|| payload.get("text"))
                .and_then(|v| v.as_str())
                .unwrap_or("Input required")
                .to_string();
            let lines = payload
                .get("lines")
                .and_then(|v| v.as_array())
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|v| v.as_str().map(|s| s.to_string()))
                        .filter(|s| !s.trim().is_empty())
                        .take(8)
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            let kind = payload
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("ask_user")
                .to_string();
            let mut options = payload
                .get("options")
                .and_then(|v| v.as_array())
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| {
                            let key = item
                                .get("key")
                                .or_else(|| item.get("id"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim()
                                .to_string();
                            let label = item
                                .get("label")
                                .or_else(|| item.get("text"))
                                .and_then(|v| v.as_str())
                                .unwrap_or(key.as_str())
                                .trim()
                                .to_string();
                            if key.is_empty() && label.is_empty() {
                                None
                            } else {
                                Some(InteractionOption {
                                    key: if key.is_empty() { label.clone() } else { key.clone() },
                                    label: if label.is_empty() { key } else { label },
                                })
                            }
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            if options.is_empty() && kind != "settings" {
                for line in &lines {
                    let trimmed = line.trim();
                    if let Some(rest) = trimmed.strip_prefix('[') {
                        if let Some((key, after)) = rest.split_once(']') {
                            let key = key.trim();
                            let label = after.trim();
                            if !key.is_empty() && !label.is_empty() && !label.contains('[') {
                                options.push(InteractionOption {
                                    key: key.to_string(),
                                    label: label.to_string(),
                                });
                            }
                        }
                    }
                }
                if options.is_empty() && kind == "approval" {
                    options.push(InteractionOption {
                        key: "yes".into(),
                        label: "Yes / 同意".into(),
                    });
                    options.push(InteractionOption {
                        key: "no".into(),
                        label: "No / 取消".into(),
                    });
                }
            }
            let allow_free_chat = payload
                .get("allow_free_chat")
                .or_else(|| payload.get("allowFreeChat"))
                .and_then(|v| v.as_bool())
                .unwrap_or(kind != "settings");
            state.interaction = Some(InteractionPrompt {
                id,
                prompt: prompt.clone(),
                kind,
                lines,
                options,
                selected_option: 0,
                allow_free_chat,
                secret: payload.get("secret").and_then(|value| value.as_bool()).unwrap_or(false),
            });
            state.focus = FocusPane::Interaction;
            state.prompt.clear();
            state.status = "waiting for reply…".into();
            state.busy = false;
            Vec::new()
        }
        "interaction.clear" => {
            state.interaction = None;
            if let Some(draft) = state.settings_draft.take() { state.prompt = draft; }
            if state.focus == FocusPane::Interaction {
                state.focus = FocusPane::Input;
            }
            state.status = "ready".into();
            Vec::new()
        }
        "window.set" => apply_window_set(state, payload),
        "multi.pane.frame" => {
            apply_multi_frame(state, payload);
            Vec::new()
        }
        _ => Vec::new(),
    }
}

fn apply_task_queue_payload(state: &mut AppState, payload: &serde_json::Value) {
    state.queue_depth = payload
        .get("queueDepth")
        .or_else(|| payload.get("queue_depth"))
        .and_then(|v| v.as_u64())
        .unwrap_or(state.queue_depth as u64) as usize;
    state.queued_count = payload
        .get("queuedCount")
        .or_else(|| payload.get("queued_count"))
        .and_then(|v| v.as_u64())
        .unwrap_or(state.queued_count as u64) as usize;
    state.queue_cancel_requested = payload
        .get("cancelRequested")
        .or_else(|| payload.get("cancel_requested"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if let Some(active) = payload.get("active") {
        state.active_task_id = active
            .get("id")
            .and_then(|v| v.as_u64())
            .map(|id| id.to_string())
            .or_else(|| {
                active
                    .get("id")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
            })
            .unwrap_or_default();
        state.active_task_label = active
            .get("label")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
    } else {
        state.active_task_id.clear();
        state.active_task_label.clear();
    }
    let queue_busy = payload
        .get("activeBusy")
        .or_else(|| payload.get("active_busy"))
        .or_else(|| payload.get("running"))
        .or_else(|| payload.get("busy"))
        .and_then(|v| v.as_bool())
        .unwrap_or(state.queue_depth > 0 || !state.active_task_id.is_empty());
    let was_busy = state.busy;
    state.busy = queue_busy;
    if queue_busy && (!was_busy || state.status_started.is_none()) {
        state.status_started = Some(Instant::now());
    } else if !queue_busy {
        if was_busy {
            if let Some(started) = state.status_started {
                state.last_turn_duration_ms = Some(started.elapsed().as_millis() as u64);
                state.last_turn_outcome = infer_turn_outcome(&state.status);
            }
        }
        state.status_started = None;
        if state.status == "sending…"
            || state.status == "working…"
            || state.status == "cancelling…"
            || state.status == "Will insert after the current step…"
        {
            state.status = "ready".into();
        }
    }
    state.rebuild_footer();
}

fn infer_turn_outcome(status: &str) -> String {
    let lower = status.to_lowercase();
    if lower.contains("cancel") {
        "cancelled".into()
    } else if lower.contains("waiting") {
        "paused".into()
    } else if lower.contains("interrupt") {
        "interrupted".into()
    } else if lower.contains("error") || lower.contains("fail") {
        "failed".into()
    } else {
        "completed".into()
    }
}

fn apply_window_set(state: &mut AppState, payload: &serde_json::Value) -> Vec<Effect> {
    let mode = payload
        .get("mode")
        .and_then(|v| v.as_str())
        .unwrap_or("main");
    if !matches!(mode, "main" | "side" | "multi") {
        return Vec::new();
    }
    if mode == "main" {
        state.multi.reset();
        state.mark_dirty();
        return Vec::new();
    }
    let session_id = payload
        .get("session_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if state.multi.session_id != session_id {
        state.multi.frames.clear();
    }
    let rev = payload.get("rev").and_then(|v| v.as_u64()).unwrap_or(0);
    let panes: Vec<MultiPaneDesc> = payload
        .get("panes")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let agent_id = item
                        .get("agent_id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    if agent_id.is_empty() {
                        return None;
                    }
                    let label = item
                        .get("label")
                        .and_then(|v| v.as_str())
                        .unwrap_or(agent_id.as_str())
                        .to_string();
                    let mode = item
                        .get("mode")
                        .and_then(|v| v.as_str())
                        .unwrap_or("internal")
                        .to_string();
                    Some(MultiPaneDesc {
                        agent_id,
                        label,
                        mode,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let previously_active = state.multi.active;
    let prev_pane_ids: Vec<String> = state
        .multi
        .panes
        .iter()
        .map(|p| p.agent_id.clone())
        .collect();
    let next_pane_ids: Vec<String> = panes.iter().map(|p| p.agent_id.clone()).collect();
    let panes_changed = prev_pane_ids != next_pane_ids;

    state.multi.active = true;
    state.multi.kind = mode.to_string();
    state.multi.session_id = session_id;
    state.multi.rev = rev;
    state.multi.panes = panes;
    // Drop frames from stale panes so we do not paint ghosts.
    let live_ids: std::collections::HashSet<String> = state
        .multi
        .panes
        .iter()
        .map(|p| p.agent_id.clone())
        .collect();
    state.multi.frames.retain(|id, _| live_ids.contains(id));
    state.multi.pane_rects.retain(|id, _| live_ids.contains(id));
    if state.multi.panes.is_empty() {
        state.multi.chat_rect = None;
    }

    if !previously_active {
        state.multi.focus = MultiFocus::Chat;
        state.multi.focus_agent_id.clear();
        state.focus = FocusPane::Input;
    } else {
        match state.multi.focus {
            MultiFocus::Agent if !live_ids.contains(&state.multi.focus_agent_id) => {
                state.multi.focus = MultiFocus::Chat;
                state.multi.focus_agent_id.clear();
                state.focus = FocusPane::Input;
            }
            _ => {}
        }
    }
    // Node may request a focus change (e.g. activate agent while multi is on)
    // via payload.focus — apply after membership repair.
    if let Some(focus) = payload.get("focus") {
        let target = focus
            .get("target")
            .and_then(|v| v.as_str())
            .unwrap_or("chat");
        let agent_id = focus
            .get("agent_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if target == "agent" && !agent_id.is_empty() && live_ids.contains(&agent_id) {
            if !matches!(state.multi.focus, MultiFocus::Agent)
                || state.multi.focus_agent_id != agent_id
            {
                state.focus = FocusPane::Input;
            }
            state.multi.focus = MultiFocus::Agent;
            state.multi.focus_agent_id = agent_id;
        } else if target == "chat" {
            if !matches!(state.multi.focus, MultiFocus::Chat) {
                state.focus = FocusPane::Input;
            }
            state.multi.focus = MultiFocus::Chat;
            state.multi.focus_agent_id.clear();
        }
    }
    state.mark_dirty();
    // Only request viewport sizing on first enter or when the agent set
    // changes. Re-emitting on every daemon status → syncAgents storm bumps
    // viewport_rev, drops in-flight frames, and makes focus switching feel stuck.
    if !previously_active || panes_changed {
        multi_viewport_effects(state)
    } else {
        Vec::new()
    }
}

fn apply_multi_frame(state: &mut AppState, payload: &serde_json::Value) {
    if !state.multi.active {
        return;
    }
    let session_id = payload
        .get("session_id")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if session_id != state.multi.session_id {
        return;
    }
    // Frames contain semantic entries, not terminal cells. An older viewport
    // cannot invalidate their content; Rust wraps it using the current layout.
    let agent_id = payload
        .get("agent_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if agent_id.is_empty() {
        return;
    }
    if payload
        .get("mode")
        .and_then(|v| v.as_str())
        .unwrap_or("internal")
        != "internal"
    {
        return;
    }
    let entries = payload
        .get("entries")
        .and_then(|v| v.as_array())
        .map(|rows| rows.iter().filter_map(entry_from_json).collect())
        .unwrap_or_default();
    let source_scroll_offset = payload
        .get("scroll_offset")
        .and_then(|v| v.as_u64())
        .unwrap_or(0) as usize;
    let previous = state.multi.frames.get(&agent_id);
    let revision = payload.get("revision").and_then(|v| v.as_u64()).unwrap_or(0);
    if payload.get("revision").is_some() && previous.is_some_and(|pane| revision < pane.revision) {
        return;
    }
    let scroll_offset = previous
        .filter(|pane| pane.source_scroll_offset == source_scroll_offset)
        .map(|pane| pane.scroll_offset)
        .unwrap_or(source_scroll_offset);
    let rendered_rows = previous.map(|pane| pane.rendered_rows).unwrap_or(0);
    let scroll_max_off = previous.map(|pane| pane.scroll_max_off).unwrap_or(0);
    let status = payload
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let mut input = payload
        .get("input")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let mut input_cursor = payload.get("cursor").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
    let mut input_revision = payload.get("input_revision").and_then(|v| v.as_u64()).unwrap_or(0);
    if let Some(pane) = previous.filter(|pane| pane.input_revision > input_revision) {
        input = pane.input.clone();
        input_cursor = pane.input_cursor;
        input_revision = pane.input_revision;
    }
    state.multi.frames.insert(
        agent_id.clone(),
        MultiPaneFrame {
            entries,
            busy: payload
                .get("busy")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            usage: payload
                .get("usage")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .into(),
            plan: payload
                .get("plan")
                .and_then(|v| v.as_array())
                .map(|rows| {
                    rows.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default(),
            started_at: payload
                .get("started_at")
                .and_then(|v| v.as_u64())
                .unwrap_or(0),
            last_turn_duration_ms: payload
                .get("last_turn_duration_ms")
                .and_then(|v| v.as_u64()),
            last_turn_outcome: payload
                .get("last_turn_outcome")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            rendered_rows,
            scroll_max_off,
            source_scroll_offset,
            scroll_offset,
            status,
            input,
            input_cursor,
            input_revision,
            revision,
        },
    );
    state.mark_dirty();
}

/// Use the rendered child grid and padding for the Node terminal viewport.
fn multi_agent_layout(width: u16, height: u16, count: usize) -> Vec<(u16, u16)> {
    if count == 0 || width < 6 || height < 3 {
        return Vec::new();
    }
    let chat_w = (width / 3).max(4);
    let right_left = chat_w.saturating_add(1);
    let right_w = width.saturating_sub(right_left);
    if right_w < 4 {
        return Vec::new();
    }
    crate::draw::layout_agent_panes(0, 0, right_w, height, count)
        .into_iter()
        .map(|area| {
            let inner = ratatui::widgets::Block::default()
                .borders(ratatui::widgets::Borders::ALL)
                .inner(area);
            let content = crate::draw::pane_content_area(inner);
            (content.width.max(1), content.height.max(1))
        })
        .collect()
}

/// Public wrapper so the chat loop can trigger a viewport update on Resize
/// events without importing the internal helper.
pub fn multi_viewport_effects_public(state: &mut AppState) -> Vec<Effect> {
    multi_viewport_effects(state)
}

fn multi_viewport_effects(state: &mut AppState) -> Vec<Effect> {
    if !state.multi.active || state.multi.panes.is_empty() {
        return Vec::new();
    }
    let term_cols = if state.multi.term_cols == 0 {
        100
    } else {
        state.multi.term_cols
    };
    let term_rows = if state.multi.term_rows == 0 {
        30
    } else {
        state.multi.term_rows
    };
    // Chat status is embedded in borders; standalone ucode retains its row.
    let status_rows = if state.surface == "chat" { 0 } else { 1 };
    let project_rows = if state.show_project_bar() { 1 } else { 0 };
    let content_h = term_rows
        .saturating_sub(4 + project_rows + status_rows)
        .max(3);
    let sizes = multi_agent_layout(term_cols, content_h, state.multi.panes.len());
    if sizes.is_empty() {
        return Vec::new();
    }
    state.multi.viewport_rev = state.multi.viewport_rev.saturating_add(1);
    let panes: Vec<serde_json::Value> = state
        .multi
        .panes
        .iter()
        .enumerate()
        .filter_map(|(idx, desc)| {
            sizes.get(idx).map(|(cols, rows)| {
                json!({
                    "agent_id": desc.agent_id,
                    "cols": *cols,
                    "rows": *rows,
                    "input_cols": term_cols.saturating_sub(4).max(1),
                })
            })
        })
        .collect();
    let session_id = state.multi.session_id.clone();
    vec![Effect::SendCommand {
        name: "multi.viewport".into(),
        request_id: state.alloc_request_id(),
        payload: json!({
            "session_id": session_id,
            "viewport_rev": state.multi.viewport_rev,
            "panes": panes,
        }),
    }]
}

fn apply_agents(state: &mut AppState, payload: &serde_json::Value) {
    if let Some(agents) = payload.get("agents").and_then(|v| v.as_array()) {
        let selected_id = state.agents.get(state.selected_agent.max(0) as usize)
            .filter(|_| state.selected_agent >= 0).map(|agent| agent.id.clone());
        state.agents = agents
            .iter()
            .filter_map(|a| {
                let id = a
                    .get("id")
                    .or_else(|| a.get("fullId"))
                    .and_then(|v| v.as_str())?
                    .to_string();
                let label = a
                    .get("label")
                    .or_else(|| a.get("nickname"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(id.as_str())
                    .to_string();
                Some(AgentItem {
                    id,
                    label,
                    internal: a.get("internal").and_then(|v| v.as_bool()).unwrap_or(true),
                    activity_state: a
                        .get("activity_state")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                })
            })
            .collect();
        if let Some(index) = selected_id.and_then(|id| state.agents.iter().position(|agent| agent.id == id)) {
            state.selected_agent = index as isize;
        }
        if state.selected_agent >= state.agents.len() as isize {
            state.selected_agent = if state.agents.is_empty() {
                -1
            } else {
                state.agents.len() as isize - 1
            };
        }
    }
    // The renderer owns the caption and focus marks. Periodic roster payloads
    // carry plain labels and must not replace the canonical Agents footer.
    state.rebuild_footer();
}

fn entry_from_json(value: &serde_json::Value) -> Option<ScrollbackEntry> {
    let text = value
        .get("text")
        .or_else(|| value.get("content"))
        .and_then(|v| v.as_str())?
        .to_string();
    let id = value
        .get("id")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| format!("e-{}", text.len()));
    Some(ScrollbackEntry {
        id,
        kind: value
            .get("kind")
            .or_else(|| value.get("type"))
            .and_then(|v| v.as_str())
            .unwrap_or("system")
            .to_string(),
        text,
        speaker: value
            .get("speaker")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        expanded: value
            .get("expanded")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        detail: value
            .get("detail")
            .or_else(|| value.get("expanded_text"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
    })
}

fn dispatch_key(state: &mut AppState, key: KeyEvent) -> Vec<Effect> {
    let ctrl_c = is_ctrl_letter(key, 'c');
    // An activated internal agent owns every input key except Esc. Route before
    // main shortcuts can clear a draft, switch layouts, or exit the application.
    if state.multi.active && state.focus == FocusPane::Input && matches!(state.multi.focus, MultiFocus::Agent) {
        return dispatch_multi_key(state, key).unwrap_or_default();
    }
    // Clear the draft being edited before unwinding focus, cancelling work or
    // exiting. Footer and popup focus keep their own higher back-stack layer.
    if ctrl_c && state.focus == FocusPane::Input && !state.prompt.text.is_empty() {
        state.prompt.clear();
        state.completions.clear();
        state.completion_index = 0;
        state.completion_scroll = 0;
        state.completion_suppressed = None;
        return Vec::new();
    }
    // With an empty input, dashboard Ctrl+C follows Esc's back stack, and can
    // also exit when the main input reaches the root.
    let key = if state.surface == "chat" && ctrl_c {
        KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE)
    } else {
        key
    };
    // Ctrl+W cycles the host's three modes before child or footer routing.
    // The host owns the cycle so rapid presses cannot use a stale session.
    if state.surface == "chat" && is_ctrl_letter(key, 'w') {
        return vec![Effect::SendCommand {
            name: "window.cycle".into(),
            request_id: state.alloc_request_id(),
            payload: json!({}),
        }];
    }
    // Multi-window intercepts unwind focus and layout before cancellation or
    // exit, and route Tab / raw keys when agent-focused.
    if state.multi.active {
        if let Some(effects) = dispatch_multi_key(state, key) {
            return effects;
        }
    }

    if state.surface != "chat" && ctrl_c {
        state.exit_requested = true;
        return vec![
            Effect::SendCommand {
                name: "app.exit".into(),
                request_id: state.alloc_request_id(),
                payload: json!({ "reason": "ctrl-c" }),
            },
            Effect::Exit(0),
        ];
    }

    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('o') {
        // There is no row focus in scrollback, so toggle the newest foldable
        // block. This keeps a recent tool group reachable even when an older
        // thinking block exists earlier in the same turn.
        if let Some(entry) = state.entries.iter_mut().rev().find(|entry| {
            entry.kind == "thinking" || (entry.kind == "tool" && !entry.detail.is_empty())
        }) {
            entry.expanded = !entry.expanded;
        }
        return Vec::new();
    }

    match state.focus {
        FocusPane::Interaction => return dispatch_interaction(state, key),
        FocusPane::Completions => return dispatch_completions(state, key),
        FocusPane::Agents => return dispatch_agents(state, key),
        FocusPane::Provider => return dispatch_provider(state, key),
        FocusPane::Cron => return dispatch_cron(state, key),
        FocusPane::Projects => return dispatch_projects(state, key),
        FocusPane::Input => {}
    }

    match key.code {
        KeyCode::Tab => {
            if state.surface == "chat" {
                return cycle_agent_selection(state);
            }
            state.focus = next_tab_focus(state);
            if state.focus == FocusPane::Agents
                && state.selected_agent < 0
                && !state.agents.is_empty()
            {
                state.selected_agent = 0;
            }
            state.rebuild_footer();
            Vec::new()
        }
        KeyCode::Esc => {
            if state.busy {
                state.status = "cancelling…".into();
                return vec![Effect::SendCommand {
                    name: "task.cancel".into(),
                    request_id: state.alloc_request_id(),
                    payload: json!({}),
                }];
            }
            // Esc layers: busy cancel → completions → @target →
            // project return. The chat workspace is the root of the back stack;
            // Esc at that root never exits or wipes the draft.
            if !state.completions.is_empty() {
                state.completions.clear();
                state.completion_suppressed = Some(state.prompt.text.clone());
                state.completion_index = 0;
                return Vec::new();
            }
            if state.prompt_prefix.contains('@') {
                state.prompt_prefix = "› ".into();
                state.selected_agent = -1;
                state.rebuild_footer();
                return vec![Effect::SendCommand {
                    name: "agent.select".into(),
                    request_id: state.alloc_request_id(),
                    payload: json!({ "agent_id": "", "label": "" }),
                }];
            }
            if state.global_mode && state.global_scope == "project" {
                state.status = "returning to global…".into();
                vec![Effect::SendCommand {
                    name: "project.return_controller".into(),
                    request_id: state.alloc_request_id(),
                    payload: json!({}),
                }]
            } else if ctrl_c || (state.surface != "chat" && state.prompt.text.is_empty()) {
                state.exit_requested = true;
                vec![
                    Effect::SendCommand {
                        name: "app.exit".into(),
                        request_id: state.alloc_request_id(),
                        payload: json!({ "reason": if ctrl_c { "ctrl-c" } else { "esc" } }),
                    },
                    Effect::Exit(0),
                ]
            } else {
                // Root reached; preserve both the workspace and any draft.
                Vec::new()
            }
        }
        KeyCode::Enter
            if key.modifiers.contains(KeyModifiers::ALT)
                || key.modifiers.contains(KeyModifiers::SHIFT) =>
        {
            if key.modifiers.contains(KeyModifiers::ALT)
                && (state.queued_count > 0
                    || (state.busy
                        && (!state.prompt.text.trim().is_empty()
                            || state.attachment_count > 0)))
            {
                if state.surface == "chat" {
                    return submit_prompt_with_mode(state, true);
                }
                return insert_after_step(state);
            }
            state.prompt.insert_newline();
            maybe_request_completions(state)
        }
        KeyCode::Enter => {
            // Trailing `\` + Enter continues the line.
            if state.prompt.text.ends_with('\\') {
                state.prompt.backspace();
                state.prompt.insert_newline();
                return maybe_request_completions(state);
            }
            if state.surface == "ucode"
                && matches!(state.prompt.text.trim(), "/model" | "/resume")
            {
                let trimmed = state.prompt.text.trim().to_string();
                state.prompt.set_text(format!("{trimmed} "));
                state.completion_suppressed = None;
                return maybe_request_completions(state);
            }
            submit_prompt(state)
        }
        KeyCode::Home => {
            state.prompt.move_line_start();
            Vec::new()
        }
        KeyCode::End => {
            state.prompt.move_line_end();
            Vec::new()
        }
        KeyCode::Delete => {
            state.prompt.delete_forward();
            maybe_request_completions(state)
        }
        KeyCode::Backspace => {
            backspace_prompt(state, key.modifiers);
            maybe_request_completions(state)
        }
        KeyCode::Left => {
            state.prompt.move_left();
            Vec::new()
        }
        KeyCode::Right => {
            state.prompt.move_right();
            Vec::new()
        }
        KeyCode::Up => {
            if key.modifiers.contains(KeyModifiers::ALT)
                || key.modifiers.contains(KeyModifiers::CONTROL)
            {
                scroll_up(state);
                Vec::new()
            } else if state.wants_completion_query() && !state.completions.is_empty() {
                state.focus = FocusPane::Completions;
                dispatch_completions(state, KeyEvent::new(KeyCode::Up, KeyModifiers::NONE))
            } else if state.prompt.move_up_line() {
                Vec::new()
            } else {
                state.prompt.history_up();
                state.completion_suppressed = Some(state.prompt.text.clone());
                state.completions.clear();
                Vec::new()
            }
        }
        KeyCode::Down => {
            if key.modifiers.contains(KeyModifiers::ALT)
                || key.modifiers.contains(KeyModifiers::CONTROL)
            {
                scroll_down(state);
                Vec::new()
            } else if state.wants_completion_query() && !state.completions.is_empty() {
                state.focus = FocusPane::Completions;
                dispatch_completions(state, KeyEvent::new(KeyCode::Down, KeyModifiers::NONE))
            } else if state.prompt.move_down_line() {
                Vec::new()
            } else if state.prompt.text.is_empty() {
                // Enter the footer even when the agents row is empty.
                state.focus = FocusPane::Agents;
                if state.selected_agent < 0 && !state.agents.is_empty() {
                    state.selected_agent = 0;
                }
                if state.surface == "ucode" && state.agents.is_empty() {
                    state.prompt.history_down();
                    state.completion_suppressed = Some(state.prompt.text.clone());
                    state.completions.clear();
                    return Vec::new();
                }
                state.rebuild_footer();
                Vec::new()
            } else {
                state.prompt.history_down();
                state.completion_suppressed = Some(state.prompt.text.clone());
                state.completions.clear();
                Vec::new()
            }
        }
        KeyCode::PageUp => {
            for _ in 0..3 {
                scroll_up(state);
            }
            Vec::new()
        }
        KeyCode::PageDown => {
            for _ in 0..3 {
                scroll_down(state);
            }
            Vec::new()
        }
        KeyCode::Char(ch) if key.modifiers.contains(KeyModifiers::CONTROL) => match ch {
            'a' | 'A' => {
                state.prompt.move_line_start();
                Vec::new()
            }
            'e' | 'E' => {
                state.prompt.move_line_end();
                Vec::new()
            }
            'w' | 'W' => {
                state.prompt.kill_word_back();
                maybe_request_completions(state)
            }
            'u' | 'U' => {
                state.prompt.kill_to_line_start();
                maybe_request_completions(state)
            }
            'k' | 'K' => {
                state.prompt.kill_to_line_end();
                maybe_request_completions(state)
            }
            _ => Vec::new(),
        },
        KeyCode::Char(ch) => {
            state.prompt.insert_char(ch);
            state.completion_suppressed = None;
            maybe_request_completions(state)
        }
        _ => Vec::new(),
    }
}

fn dispatch_interaction(state: &mut AppState, key: KeyEvent) -> Vec<Effect> {
    match key.code {
        KeyCode::Esc => {
            let id = state.interaction.as_ref().map(|prompt| prompt.id.clone()).unwrap_or_default();
            state.interaction = None;
            state.focus = FocusPane::Input;
            state.prompt.clear();
            state.status = "ready".into();
            vec![Effect::SendCommand {
                name: "interaction.respond".into(),
                request_id: state.alloc_request_id(),
                payload: json!({ "cancelled": true, "id": id }),
            }]
        }
        KeyCode::Up => {
            if let Some(interaction) = state.interaction.as_mut() {
                if !interaction.options.is_empty() {
                    if interaction.selected_option == 0 {
                        interaction.selected_option = interaction.options.len() - 1;
                    } else {
                        interaction.selected_option -= 1;
                    }
                }
            }
            Vec::new()
        }
        KeyCode::Down | KeyCode::Tab => {
            if let Some(interaction) = state.interaction.as_mut() {
                if !interaction.options.is_empty() {
                    interaction.selected_option =
                        (interaction.selected_option + 1) % interaction.options.len();
                }
            }
            Vec::new()
        }
        KeyCode::Enter
            if key.modifiers.contains(KeyModifiers::ALT)
                || key.modifiers.contains(KeyModifiers::SHIFT) =>
        {
            state.prompt.insert_newline();
            Vec::new()
        }
        KeyCode::Enter => {
            let typed = state.prompt.text.clone();
            let (id, answer, label) = if let Some(interaction) = state.interaction.as_ref() {
                let id = interaction.id.clone();
                if typed.trim().is_empty() && !interaction.options.is_empty() {
                    let idx = interaction
                        .selected_option
                        .min(interaction.options.len() - 1);
                    let opt = &interaction.options[idx];
                    (id, opt.key.clone(), opt.label.clone())
                } else {
                    (id, typed, String::new())
                }
            } else {
                (String::new(), typed, String::new())
            };
            state.interaction = None;
            state.focus = FocusPane::Input;
            state.prompt.clear();
            state.status = "sending answer…".into();
            vec![Effect::SendCommand {
                name: "interaction.respond".into(),
                request_id: state.alloc_request_id(),
                payload: json!({ "id": id, "text": answer, "label": label }),
            }]
        }
        KeyCode::Backspace => {
            backspace_text(&mut state.prompt, key.modifiers);
            Vec::new()
        }
        KeyCode::Delete => {
            state.prompt.delete_forward();
            Vec::new()
        }
        KeyCode::Home => {
            state.prompt.move_line_start();
            Vec::new()
        }
        KeyCode::End => {
            state.prompt.move_line_end();
            Vec::new()
        }
        KeyCode::Left => {
            state.prompt.move_left();
            Vec::new()
        }
        KeyCode::Right => {
            state.prompt.move_right();
            Vec::new()
        }
        KeyCode::Char(ch) if key.modifiers.contains(KeyModifiers::CONTROL) => match ch {
            'a' | 'A' => {
                state.prompt.move_line_start();
                Vec::new()
            }
            'e' | 'E' => {
                state.prompt.move_line_end();
                Vec::new()
            }
            'w' | 'W' => {
                state.prompt.kill_word_back();
                Vec::new()
            }
            'u' | 'U' => {
                state.prompt.kill_to_line_start();
                Vec::new()
            }
            'k' | 'K' => {
                state.prompt.kill_to_line_end();
                Vec::new()
            }
            _ => Vec::new(),
        },
        KeyCode::Char(ch) => {
            state.prompt.insert_char(ch);
            Vec::new()
        }
        _ => Vec::new(),
    }
}

fn backspace_text(prompt: &mut crate::model::PromptState, modifiers: KeyModifiers) {
    if modifiers.intersects(KeyModifiers::ALT | KeyModifiers::CONTROL) {
        prompt.kill_word_back();
    } else {
        prompt.backspace();
    }
}

fn backspace_prompt(state: &mut AppState, modifiers: KeyModifiers) {
    if !modifiers.intersects(KeyModifiers::ALT | KeyModifiers::CONTROL)
        && state.prompt.cursor == state.prompt.text.chars().count()
        && !state.prompt.text.contains(['\r', '\n'])
    {
        let path = state.prompt.text.trim_end();
        // A completed command path is a whole token prefix of a candidate.
        // Partial keywords and free-form arguments still delete one character.
        let completed = path.starts_with('/')
            && path.len() > 1
            && state.completions.iter().any(|item| {
                item.replace.strip_prefix(path).is_some_and(|suffix| {
                    suffix.is_empty() || suffix.chars().next().is_some_and(char::is_whitespace)
                })
            });
        if completed {
            let start = path.char_indices().rev()
                .find(|(_, ch)| ch.is_whitespace())
                .map_or(1, |(index, ch)| index + ch.len_utf8());
            let parent = path[..start].to_owned();
            state.prompt.set_text(parent);
            return;
        }
    }
    backspace_text(&mut state.prompt, modifiers);
}

fn dispatch_completions(state: &mut AppState, key: KeyEvent) -> Vec<Effect> {
    if state.completions.is_empty() {
        state.focus = FocusPane::Input;
        return dispatch_key(state, key);
    }
    match key.code {
        KeyCode::Esc => {
            state.completions.clear();
            state.focus = FocusPane::Input;
            if let Some(draft) = state.settings_draft.take() { state.prompt = draft; }
            state.completion_suppressed = Some(state.prompt.text.clone());
            Vec::new()
        }
        KeyCode::Up => {
            if state.completion_index == 0 {
                state.completion_index = state.completions.len() - 1;
            } else {
                state.completion_index -= 1;
            }
            Vec::new()
        }
        KeyCode::Down => {
            state.completion_index = (state.completion_index + 1) % state.completions.len();
            Vec::new()
        }
        KeyCode::Tab => {
            let item = state.completions[state.completion_index].clone();
            state.prompt.set_text(item.replace);
            let has_children = item.has_children;
            state.completions.clear();
            state.focus = FocusPane::Input;
            if has_children {
                maybe_request_completions(state)
            } else {
                Vec::new()
            }
        }
        KeyCode::Enter => {
            let item = state.completions[state.completion_index].clone();
            state.prompt.set_text(item.replace);
            let has_children = item.has_children;
            state.completions.clear();
            state.focus = FocusPane::Input;
            if has_children {
                maybe_request_completions(state)
            } else if item.fill_only {
                Vec::new()
            } else {
                // Leaf completions (slash / @) run immediately.
                submit_prompt(state)
            }
        }
        KeyCode::Char(ch) => {
            state.focus = FocusPane::Input;
            state.prompt.insert_char(ch);
            state.completion_suppressed = None;
            maybe_request_completions(state)
        }
        KeyCode::Backspace => {
            state.focus = FocusPane::Input;
            backspace_prompt(state, key.modifiers);
            maybe_request_completions(state)
        }
        _ => Vec::new(),
    }
}

fn lock_selected_agent(state: &mut AppState) -> Option<Effect> {
    if state.selected_agent < 0 {
        return None;
    }
    let agent = state.agents.get(state.selected_agent as usize)?;
    if state.multi.active && agent.internal && state.surface != "ucode" { return None; }
    let id = agent.id.clone();
    let label = agent.label.clone();
    state.prompt_prefix = format!("›@{label} ");
    state.rebuild_footer();
    Some(Effect::SendCommand {
        name: "agent.select".into(),
        request_id: state.alloc_request_id(),
        payload: json!({ "agent_id": id, "label": label }),
    })
}

// External agents are message targets. Selecting one never opens a pane or
// forwards terminal keystrokes to the previous internal child.
fn select_external_agent(state: &mut AppState) -> Vec<Effect> {
    let mut effects = if state.multi.active { set_multi_focus(state, None) } else { Vec::new() };
    state.focus = FocusPane::Input;
    if let Some(effect) = lock_selected_agent(state) { effects.push(effect); }
    effects
}

/// Dashboard stack: projects → agents → cron.
fn dashboard_up(state: &mut AppState) {
    state.focus = match state.focus {
        FocusPane::Cron if state.surface == "chat" => FocusPane::Provider,
        FocusPane::Cron => {
            if !state.agents.is_empty() {
                if state.selected_agent < 0 {
                    state.selected_agent = 0;
                }
                FocusPane::Agents
            } else if state.show_project_bar() {
                FocusPane::Projects
            } else {
                FocusPane::Input
            }
        }
        FocusPane::Agents => {
            if state.show_project_bar() {
                FocusPane::Projects
            } else {
                FocusPane::Input
            }
        }
        FocusPane::Projects => FocusPane::Input,
        FocusPane::Provider => FocusPane::Agents,
        _ => FocusPane::Input,
    };
    state.rebuild_footer();
}

fn dashboard_down(state: &mut AppState) {
    if state.surface == "ucode" {
        // Ucode only has agents in the bottom bar.
        if state.focus == FocusPane::Agents || state.focus == FocusPane::Projects {
            state.focus = FocusPane::Input;
            state.rebuild_footer();
        }
        return;
    }
    state.focus = match state.focus {
        FocusPane::Projects => {
            if state.selected_agent < 0 && !state.agents.is_empty() {
                state.selected_agent = 0;
            }
            FocusPane::Agents
        }
        FocusPane::Agents => FocusPane::Provider,
        FocusPane::Provider => FocusPane::Cron,
        FocusPane::Cron => FocusPane::Input,
        _ => state.focus,
    };
    state.rebuild_footer();
}

fn leave_dashboard(state: &mut AppState) {
    state.focus = FocusPane::Input;
    state.rebuild_footer();
}

fn dispatch_agents(state: &mut AppState, key: KeyEvent) -> Vec<Effect> {
    match key.code {
        KeyCode::Esc => {
            leave_dashboard(state);
            Vec::new()
        }
        KeyCode::Up => {
            dashboard_up(state);
            Vec::new()
        }
        KeyCode::Down => {
            dashboard_down(state);
            Vec::new()
        }
        KeyCode::Tab => {
            if state.surface == "chat" {
                return cycle_agent_selection(state);
            }
            state.focus = next_tab_focus(state);
            state.rebuild_footer();
            Vec::new()
        }
        KeyCode::Left => {
            if state.selected_agent > 0 {
                state.selected_agent -= 1;
            }
            // Live ›@target while browsing.
            if let Some(effect) = lock_selected_agent(state) {
                vec![effect]
            } else {
                state.rebuild_footer();
                Vec::new()
            }
        }
        KeyCode::Right => {
            if state.selected_agent + 1 < state.agents.len() as isize {
                state.selected_agent += 1;
            }
            if let Some(effect) = lock_selected_agent(state) {
                vec![effect]
            } else {
                state.rebuild_footer();
                Vec::new()
            }
        }
        _ if is_ctrl_letter(key, 'x') => {
            if state.selected_agent < 0 {
                return Vec::new();
            }
            let Some(agent) = state.agents.get(state.selected_agent as usize).cloned() else {
                return Vec::new();
            };
            if !agent.internal { return Vec::new(); }
            // Clear ›@target if it pointed at the closed agent.
            if state.prompt_prefix.contains('@')
                && state.prompt_prefix.contains(agent.label.as_str())
            {
                state.prompt_prefix = "› ".into();
            }
            state.focus = FocusPane::Input;
            state.rebuild_footer();
            vec![
                Effect::SendCommand {
                    name: "agent.select".into(),
                    request_id: state.alloc_request_id(),
                    payload: json!({ "agent_id": "", "label": "" }),
                },
                Effect::SendCommand {
                    name: "agent.close".into(),
                    request_id: state.alloc_request_id(),
                    payload: json!({ "agent_id": agent.id, "label": agent.label }),
                },
            ]
        }
        KeyCode::Enter => {
            if state.surface == "ucode" {
                let mut effects = if state.multi.active { set_multi_focus(state, None) } else { Vec::new() };
                state.focus = FocusPane::Input;
                if let Some(effect) = lock_selected_agent(state) { effects.push(effect); }
                return effects;
            }
            if state.agents.get(state.selected_agent.max(0) as usize).is_some_and(|agent| !agent.internal) {
                return select_external_agent(state);
            }
            if state.multi.active {
                leave_dashboard(state);
                return state
                    .agents
                    .get(state.selected_agent.max(0) as usize)
                    .cloned()
                    .map(|agent| {
                        vec![Effect::SendCommand {
                            name: "agent.open".into(),
                            request_id: state.alloc_request_id(),
                            payload: json!({ "agent_id": agent.id, "label": agent.label }),
                        }]
                    })
                    .unwrap_or_default();
            }
            // Enter only locks ›@target. Activate is ›@xxx + empty Enter
            // in the prompt (input.submit → tryActivateTargetAgent).
            state.focus = FocusPane::Input;
            let mut effects = Vec::new();
            if let Some(effect) = lock_selected_agent(state) {
                effects.push(effect);
            }
            effects
        }
        KeyCode::Char(ch) => {
            if state.multi.active && state.agents.get(state.selected_agent.max(0) as usize).is_some_and(|agent| !agent.internal) {
                let mut effects = select_external_agent(state);
                state.prompt.insert_char(ch);
                effects.extend(maybe_request_completions(state));
                return effects;
            }
            if state.multi.active {
                leave_dashboard(state);
                let selected = state.agents.get(state.selected_agent.max(0) as usize).cloned();
                let mut effects = Vec::new();
                if let Some(agent) = selected {
                    if state.multi.panes.iter().any(|pane| pane.agent_id == agent.id) {
                        effects.extend(set_multi_focus(state, Some(agent.id)));
                    } else {
                        // Side mode can select a currently hidden child. The
                        // host opens it before applying the targeted draft.
                        // Keep footer input routing until the host opens the
                        // pane. Further queued keys must target this child too.
                        state.focus = FocusPane::Agents;
                        effects.push(Effect::SendCommand {
                            name: "agent.open".into(), request_id: state.alloc_request_id(),
                            payload: json!({ "agent_id": agent.id, "label": agent.label }),
                        });
                        if let Some(data) = encode_key_to_raw(key) {
                            effects.push(Effect::SendCommand {
                                name: "multi.raw".into(), request_id: state.alloc_request_id(),
                                payload: json!({ "agent_id": agent.id, "data": data }),
                            });
                        }
                        return effects;
                    }
                }
                effects.extend(dispatch_key(state, key));
                return effects;
            }
            // Typing while browsing agents locks the highlighted ›@target
            // Keep the selected agent as the target while drafting.
            state.focus = FocusPane::Input;
            let mut effects = Vec::new();
            if let Some(effect) = lock_selected_agent(state) {
                effects.push(effect);
            }
            state.prompt.insert_char(ch);
            effects.extend(maybe_request_completions(state));
            effects
        }
        _ => Vec::new(),
    }
}

fn cycle_agent_selection(state: &mut AppState) -> Vec<Effect> {
    if state.agents.is_empty() {
        state.focus = FocusPane::Input;
        state.selected_agent = -1;
    } else {
        state.selected_agent = if state.focus == FocusPane::Agents && state.selected_agent >= 0 {
            (state.selected_agent + 1) % state.agents.len() as isize
        } else {
            0
        };
        state.focus = FocusPane::Agents;
    }
    state.completions.clear();
    state.completion_suppressed = Some(state.prompt.text.clone());
    state.rebuild_footer();
    Vec::new()
}

fn next_tab_focus(state: &AppState) -> FocusPane {
    // Global projects live in the top bar.
    // Bottom cycle: agents → provider settings → cron (ucode: agents only).
    match state.focus {
        FocusPane::Input => {
            if state.show_project_bar() {
                FocusPane::Projects
            } else {
                FocusPane::Agents
            }
        }
        FocusPane::Projects => FocusPane::Agents,
        FocusPane::Agents => {
            if state.surface != "ucode" {
                FocusPane::Provider
            } else {
                FocusPane::Input
            }
        }
        FocusPane::Provider => FocusPane::Cron,
        FocusPane::Cron => FocusPane::Input,
        FocusPane::Completions | FocusPane::Interaction => FocusPane::Input,
    }
}

fn dispatch_provider(state: &mut AppState, key: KeyEvent) -> Vec<Effect> {
    match key.code {
        KeyCode::Esc => {
            leave_dashboard(state);
            Vec::new()
        }
        KeyCode::Up => {
            dashboard_up(state);
            Vec::new()
        }
        KeyCode::Down => {
            dashboard_down(state);
            Vec::new()
        }
        KeyCode::Tab => {
            state.focus = next_tab_focus(state);
            state.rebuild_footer();
            Vec::new()
        }
        KeyCode::Left => {
            if state.selected_provider == 0 {
                state.selected_provider = state.provider_options.len() + 1;
            } else {
                state.selected_provider -= 1;
            }
            state.rebuild_footer();
            Vec::new()
        }
        KeyCode::Right => {
            if state.provider_options.is_empty() {
                return Vec::new();
            }
            state.selected_provider = (state.selected_provider + 1) % (state.provider_options.len() + 2);
            state.rebuild_footer();
            Vec::new()
        }
        KeyCode::Enter => {
            if state.selected_provider >= state.provider_options.len()
                || state.provider_options.get(state.selected_provider).is_some_and(|option| option.value == "custom") {
                let section = if state.selected_provider == state.provider_options.len() { "model" }
                    else if state.selected_provider > state.provider_options.len() { "thinking" } else { "custom" };
                state.focus = FocusPane::Input;
                state.rebuild_footer();
                return vec![Effect::SendCommand { name: "settings.open".into(), request_id: state.alloc_request_id(),
                    payload: json!({ "section": section }) }];
            }
            let provider = state
                .provider_options
                .get(state.selected_provider)
                .map(|opt| opt.value.clone())
                .unwrap_or_else(|| state.agent_provider.clone());
            state.agent_provider = provider.clone();
            state.focus = FocusPane::Input;
            state.rebuild_footer();
            vec![Effect::SendCommand {
                name: "settings.set".into(),
                request_id: state.alloc_request_id(),
                payload: json!({ "agent_provider": provider }),
            }]
        }
        KeyCode::Char(ch) => {
            if state.multi.active {
                leave_dashboard(state);
                return dispatch_key(state, key);
            }
            state.focus = FocusPane::Input;
            state.prompt.insert_char(ch);
            maybe_request_completions(state)
        }
        _ => Vec::new(),
    }
}

fn dispatch_projects(state: &mut AppState, key: KeyEvent) -> Vec<Effect> {
    match key.code {
        KeyCode::Esc => {
            leave_dashboard(state);
            Vec::new()
        }
        KeyCode::Up => {
            dashboard_up(state);
            Vec::new()
        }
        KeyCode::Down => {
            dashboard_down(state);
            Vec::new()
        }
        KeyCode::Tab => {
            state.focus = next_tab_focus(state);
            if state.focus == FocusPane::Agents
                && state.selected_agent < 0
                && !state.agents.is_empty()
            {
                state.selected_agent = 0;
            }
            state.rebuild_footer();
            Vec::new()
        }
        KeyCode::Left => {
            if state.projects.is_empty() {
                return Vec::new();
            }
            if state.selected_project <= 0 {
                state.selected_project = (state.projects.len() as isize) - 1;
            } else {
                state.selected_project -= 1;
            }
            Vec::new()
        }
        KeyCode::Right => {
            if state.projects.is_empty() {
                return Vec::new();
            }
            state.selected_project = (state.selected_project + 1) % state.projects.len() as isize;
            Vec::new()
        }
        KeyCode::Enter => {
            if let Some(project) = state
                .projects
                .get(state.selected_project.max(0) as usize)
                .cloned()
            {
                state.focus = FocusPane::Input;
                state.rebuild_footer();
                return vec![Effect::SendCommand {
                    name: "project.switch".into(),
                    request_id: state.alloc_request_id(),
                    payload: json!({ "root": project.root, "label": project.label }),
                }];
            }
            Vec::new()
        }
        KeyCode::Char('x') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            if let Some(project) = state
                .projects
                .get(state.selected_project.max(0) as usize)
                .cloned()
            {
                return vec![Effect::SendCommand {
                    name: "project.close".into(),
                    request_id: state.alloc_request_id(),
                    payload: json!({ "root": project.root, "label": project.label }),
                }];
            }
            Vec::new()
        }
        KeyCode::Char(ch) => {
            if state.multi.active {
                leave_dashboard(state);
                return dispatch_key(state, key);
            }
            state.focus = FocusPane::Input;
            state.prompt.insert_char(ch);
            maybe_request_completions(state)
        }
        _ => Vec::new(),
    }
}

fn dispatch_cron(state: &mut AppState, key: KeyEvent) -> Vec<Effect> {
    match key.code {
        KeyCode::Esc => {
            leave_dashboard(state);
            Vec::new()
        }
        KeyCode::Up => {
            dashboard_up(state);
            Vec::new()
        }
        KeyCode::Down => {
            dashboard_down(state);
            Vec::new()
        }
        KeyCode::Tab => {
            state.focus = next_tab_focus(state);
            state.rebuild_footer();
            Vec::new()
        }
        KeyCode::Left => {
            if state.cron_tasks.is_empty() {
                return Vec::new();
            }
            if state.selected_cron <= 0 {
                state.selected_cron = (state.cron_tasks.len() as isize) - 1;
            } else {
                state.selected_cron -= 1;
            }
            state.rebuild_footer();
            Vec::new()
        }
        KeyCode::Right => {
            if state.cron_tasks.is_empty() {
                return Vec::new();
            }
            state.selected_cron = (state.selected_cron + 1) % state.cron_tasks.len() as isize;
            state.rebuild_footer();
            Vec::new()
        }
        KeyCode::Char('x') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            let task = state
                .cron_tasks
                .get(state.selected_cron.max(0) as usize)
                .map(|t| (t.id.clone(), t.label.clone()));
            if let Some((id, label)) = task {
                return vec![Effect::SendCommand {
                    name: "cron.stop".into(),
                    request_id: state.alloc_request_id(),
                    payload: json!({ "id": id, "label": label }),
                }];
            }
            Vec::new()
        }
        KeyCode::Char(ch) => {
            if state.multi.active {
                leave_dashboard(state);
                return dispatch_key(state, key);
            }
            state.focus = FocusPane::Input;
            state.prompt.insert_char(ch);
            maybe_request_completions(state)
        }
        _ => Vec::new(),
    }
}

fn maybe_request_completions(state: &mut AppState) -> Vec<Effect> {
    if !state.wants_completion_query() {
        state.completions.clear();
        if state.focus == FocusPane::Completions {
            state.focus = FocusPane::Input;
        }
        return Vec::new();
    }
    let request_id = state.alloc_request_id();
    vec![Effect::SendCommand {
        name: "completion.request".into(),
        request_id,
        payload: json!({ "text": state.prompt.text }),
    }]
}

fn insert_after_step(state: &mut AppState) -> Vec<Effect> {
    let text = state.prompt.text.clone();
    let has_text = !text.trim().is_empty();
    let attachment_count = state.attachment_count;
    if !has_text && attachment_count == 0 && state.queued_count == 0 {
        return Vec::new();
    }
    if has_text {
        state.prompt.commit_history(&text);
        state.prompt.clear();
        state.completions.clear();
        state.completion_suppressed = None;
    }
    if attachment_count > 0 {
        state.attachment_count = 0;
        state.attachment_labels.clear();
    }
    state.queued_count = 0;
    state.queue_depth = usize::from(!state.active_task_id.is_empty());
    state.focus = FocusPane::Input;
    state.status = "Will insert after the current step…".into();
    state.rebuild_footer();
    let request_id = state.alloc_request_id();
    vec![Effect::SendCommand {
        name: "queue.inject".into(),
        request_id,
        payload: json!({
            "text": text,
            "attachment_count": attachment_count,
        }),
    }]
}

fn submit_prompt(state: &mut AppState) -> Vec<Effect> {
    submit_prompt_with_mode(state, false)
}

fn submit_prompt_with_mode(state: &mut AppState, insert: bool) -> Vec<Effect> {
    let text = state.prompt.text.clone();
    let has_target = state.prompt_prefix.contains('@');
    // Capture before clearing ›@ lock / selected_agent.
    let target_agent_id = if has_target {
            // Resolve the visible lock, independent of roster order or a
            // footer highlight that changed after the draft was started.
            let label = state
                .prompt_prefix
                .trim()
                .trim_start_matches('›')
                .trim()
                .trim_start_matches('@')
                .trim()
                .to_string();
            state
                .agents
                .iter()
                .find(|a| a.label == label || a.id == label || format!("@{}", a.label) == label)
                .map(|a| a.id.clone())
                .unwrap_or_default()
    } else {
        String::new()
    };
    if text.trim().is_empty() && state.attachment_count == 0 && !has_target {
        return Vec::new();
    }
    if text.trim().is_empty() && state.attachment_count == 0 && has_target
        && state.agents.iter().any(|agent| agent.id == target_agent_id && !agent.internal) {
        return Vec::new();
    }
    if !text.trim().is_empty() {
        state.prompt.commit_history(&text);
    }
    state.prompt.clear();
    state.completions.clear();
    state.completion_suppressed = None;
    // Empty ›@target Enter activates then clears the lock.
    if text.trim().is_empty() && has_target && state.agents.iter().any(|agent| agent.id == target_agent_id && agent.internal) {
        state.prompt_prefix = "› ".into();
        state.selected_agent = -1;
    }
    state.focus = FocusPane::Input;
    let ui_only = has_target || (state.surface == "chat"
        && (text.trim_start().starts_with('@')
            || text.trim().split_whitespace().next() == Some("/window")));
    if !ui_only {
        state.status = if text.trim().is_empty() {
            "activating…".into()
        } else {
            "sending…".into()
        };
        let was_busy = state.busy;
        state.busy = !text.trim().is_empty() || state.attachment_count > 0;
        if state.busy && (!was_busy || state.status_started.is_none()) {
            state.status_started = Some(Instant::now());
        }
        state.status_clear_at = None;
    }
    let attachment_count = state.attachment_count;
    state.attachment_count = 0;
    state.attachment_labels.clear();
    state.rebuild_footer();
    let request_id = state.alloc_request_id();
    vec![Effect::SendCommand {
        name: "input.submit".into(),
        request_id,
        payload: json!({
            "text": text,
            "attachment_count": attachment_count,
            "target_agent": target_agent_id,
            "force_send": insert,
            "has_target": has_target,
            "input_target": if has_target { "agent" } else { "main" },
        }),
    }]
}

/// Handle multi-window key routing. Returns Some(effects) when the key is
/// consumed by multi mode (exit / focus cycle / agent-focused raw). Returns
/// None to fall through to normal chat dispatch (e.g. MultiFocus::Chat with
/// non-multi keys).
fn dispatch_multi_key(state: &mut AppState, key: KeyEvent) -> Option<Vec<Effect>> {
    // Menus and dashboard focus sit above the selected agent in the back stack.
    if matches!(
        state.focus,
        FocusPane::Agents
            | FocusPane::Provider
            | FocusPane::Cron
            | FocusPane::Projects
            | FocusPane::Completions
            | FocusPane::Interaction
    ) {
        return None;
    }
    if matches!(state.multi.focus, MultiFocus::Agent) && is_ctrl_letter(key, 'c') {
        return Some(vec![Effect::SendCommand { name: "multi.cancel".into(), request_id: state.alloc_request_id(),
            payload: json!({ "session_id": state.multi.session_id, "agent_id": state.multi.focus_agent_id }) }]);
    }
    // Esc unwinds child focus, then the split, before cancellation or raw input.
    let escape = key.code == KeyCode::Esc && key.modifiers.is_empty();
    if escape && matches!(state.multi.focus, MultiFocus::Agent) {
        return Some(set_multi_focus(state, None));
    }
    // Ctrl+Q — exit multi. Always consumed.
    // Some terminals deliver Ctrl+Q as CONTROL+'q'; others as raw \x11 with
    // no CONTROL modifier — both must exit, never fall through as agent RAW.
    if escape || (matches!(state.multi.focus, MultiFocus::Chat) && is_ctrl_letter(key, 'q')) {
        let session_id = state.multi.session_id.clone();
        return Some(vec![Effect::SendCommand {
            name: "window.set".into(),
            request_id: state.alloc_request_id(),
            payload: json!({ "session_id": session_id, "mode": "main" }),
        }]);
    }
    // From main, Tab enters a child. Once activated, Tab edits its input.
    if matches!(state.multi.focus, MultiFocus::Chat) && key.code == KeyCode::Tab
        && !key
            .modifiers
            .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
    {
        return Some(cycle_multi_focus(state));
    }

    if matches!(state.multi.focus, MultiFocus::Agent) && is_ctrl_letter(key, 'o') {
        return Some(vec![Effect::SendCommand {
            name: "multi.expand".into(),
            request_id: state.alloc_request_id(),
            payload: json!({ "session_id": state.multi.session_id, "agent_id": state.multi.focus_agent_id }),
        }]);
    }
    // Keep the focused draft visible immediately. Send its complete value and
    // revision with the key so delayed output frames cannot undo newer edits.
    if matches!(state.multi.focus, MultiFocus::Agent) && !state.multi.focus_agent_id.is_empty() {
        if let Some(bytes) = encode_key_to_raw(key) {
            let id = state.multi.focus_agent_id.clone();
            let pane = state.multi.frames.entry(id).or_default();
            let mut draft = pane.draft();
            let submit = key.code == KeyCode::Enter
                && !key.modifiers.intersects(KeyModifiers::SHIFT | KeyModifiers::ALT);
            if !submit {
                match key.code {
                    KeyCode::Char(_) if is_ctrl_letter(key, 'a') => draft.move_line_start(),
                    KeyCode::Char(_) if is_ctrl_letter(key, 'e') => draft.move_line_end(),
                    KeyCode::Char(_) if is_ctrl_letter(key, 'u') => draft.kill_to_line_start(),
                    KeyCode::Char(_) if is_ctrl_letter(key, 'k') => draft.kill_to_line_end(),
                    KeyCode::Char(_) if is_ctrl_letter(key, 'w') => draft.kill_word_back(),
                    KeyCode::Char(ch) if !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) => draft.insert_char(ch),
                    KeyCode::Enter => draft.insert_newline(),
                    KeyCode::Tab => draft.insert_char('\t'),
                    KeyCode::Backspace => backspace_text(&mut draft, key.modifiers),
                    KeyCode::Delete => draft.delete_forward(),
                    KeyCode::Left => draft.move_left(),
                    KeyCode::Right => draft.move_right(),
                    KeyCode::Up => { draft.move_up_line(); },
                    KeyCode::Down => { draft.move_down_line(); },
                    KeyCode::Home => draft.move_line_start(),
                    KeyCode::End => draft.move_line_end(),
                    _ => return Some(Vec::new()),
                }
            }
            pane.set_draft(draft);
            let effect = multi_input_effect(state, bytes, submit);
            if submit {
                let pane = state.multi.frames.get_mut(&state.multi.focus_agent_id).unwrap();
                pane.input.clear();
                pane.input_cursor = 0;
            }
            return Some(vec![effect]);
        }
        return Some(Vec::new());
    }

    None
}

fn multi_input_effect(state: &mut AppState, data: String, submit: bool) -> Effect {
    let pane = &state.multi.frames[&state.multi.focus_agent_id];
    let payload = json!({
        "session_id": state.multi.session_id, "agent_id": state.multi.focus_agent_id,
        "data": data, "input": pane.input, "cursor": pane.input_cursor,
        "input_revision": pane.input_revision, "submit": submit,
    });
    Effect::SendCommand { name: "multi.raw".into(), request_id: state.alloc_request_id(), payload }
}

/// True for CONTROL+letter and for the C0 control byte (e.g. Ctrl+Q → \x11).
fn is_ctrl_letter(key: KeyEvent, letter: char) -> bool {
    let lower = letter.to_ascii_lowercase();
    if !lower.is_ascii_alphabetic() {
        return false;
    }
    let ctrl_byte = ((lower as u8) - b'a' + 1) as char;
    match key.code {
        KeyCode::Char(ch) if key.modifiers.contains(KeyModifiers::CONTROL) => {
            ch.eq_ignore_ascii_case(&lower)
        }
        KeyCode::Char(ch) if ch == ctrl_byte => true,
        _ => false,
    }
}

fn cycle_multi_focus(state: &mut AppState) -> Vec<Effect> {
    let panes = state.multi.panes.clone();

    let (next_focus, next_agent) = match state.multi.focus {
        MultiFocus::Chat if !panes.is_empty() => (MultiFocus::Agent, panes[0].agent_id.clone()),
        MultiFocus::Agent => {
            // Unknown / stale agent id: jump back to chat instead of getting
            // stuck on panes[1] forever (unwrap_or(0) + next=1 with N>=2).
            match panes
                .iter()
                .position(|p| p.agent_id == state.multi.focus_agent_id)
            {
                Some(idx) if idx + 1 < panes.len() => {
                    (MultiFocus::Agent, panes[idx + 1].agent_id.clone())
                }
                _ => (MultiFocus::Chat, String::new()),
            }
        }
        _ => (MultiFocus::Chat, String::new()),
    };
    set_multi_focus(
        state,
        if matches!(next_focus, MultiFocus::Agent) {
            Some(next_agent)
        } else {
            None
        },
    )
}

fn encode_key_to_raw(key: KeyEvent) -> Option<String> {
    match key.code {
        KeyCode::Char(ch) => {
            if key.modifiers.contains(KeyModifiers::CONTROL) {
                let lower = ch.to_ascii_lowercase();
                if lower.is_ascii_alphabetic() {
                    let byte = (lower as u8) - b'a' + 1;
                    return Some((byte as char).to_string());
                }
                match lower {
                    ' ' => return Some("\0".into()),
                    '[' => return Some("\x1b".into()),
                    '\\' => return Some("\x1c".into()),
                    ']' => return Some("\x1d".into()),
                    _ => {}
                }
            }
            if key.modifiers.contains(KeyModifiers::ALT) {
                let mut s = String::from("\x1b");
                s.push(ch);
                return Some(s);
            }
            Some(ch.to_string())
        }
        KeyCode::Enter => Some(
            if key
                .modifiers
                .intersects(KeyModifiers::SHIFT | KeyModifiers::ALT)
            {
                "\n"
            } else {
                "\r"
            }
            .into(),
        ),
        KeyCode::Backspace => Some("\x7f".into()),
        KeyCode::Esc => Some("\x1b".into()),
        KeyCode::Tab => Some("\t".into()),
        KeyCode::BackTab => Some("\x1b[Z".into()),
        KeyCode::Left => Some("\x1b[D".into()),
        KeyCode::Right => Some("\x1b[C".into()),
        KeyCode::Up => Some("\x1b[A".into()),
        KeyCode::Down => Some("\x1b[B".into()),
        KeyCode::Home => Some("\x1b[H".into()),
        KeyCode::End => Some("\x1b[F".into()),
        KeyCode::Delete => Some("\x1b[3~".into()),
        KeyCode::Insert => Some("\x1b[2~".into()),
        KeyCode::PageUp => Some("\x1b[5~".into()),
        KeyCode::PageDown => Some("\x1b[6~".into()),
        _ => None,
    }
}

fn scroll_up(state: &mut AppState) {
    scroll_by(state, 1);
}

fn scroll_down(state: &mut AppState) {
    scroll_by(state, -1);
}

/// Positive lines = toward older history; negative = toward newer / follow-tail.
fn scroll_by(state: &mut AppState, lines: isize) {
    if lines > 0 {
        state.follow_tail = false;
        let next = state.scroll_offset.saturating_add(lines as usize);
        // Prefer the last-drawn max so we cannot overscroll the top edge.
        // Before the first paint scroll_max_off is 0 — allow a soft climb.
        state.scroll_offset = if state.scroll_max_off > 0 {
            next.min(state.scroll_max_off)
        } else {
            next.min(10_000)
        };
        return;
    }
    if lines == 0 {
        return;
    }
    let down = (-lines) as usize;
    if state.scroll_offset == 0 {
        // Overscroll at bottom re-engages follow (Grok Build parity).
        state.follow_tail = true;
        return;
    }
    state.scroll_offset = state.scroll_offset.saturating_sub(down);
    if state.scroll_offset == 0 {
        state.follow_tail = true;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backspace_deletes_completed_command_keywords_but_preserves_partial_edits() {
        for focus in [FocusPane::Input, FocusPane::Completions] {
            for (input, cursor, expected) in [
                ("/launch", 7, "/"),
                ("/launch ", 8, "/"),
                ("/settings agent ", 16, "/settings "),
                ("/laun", 5, "/lau"),
                ("/settings ag", 12, "/settings a"),
                ("/launch", 4, "/lanch"),
                ("/launch 自定义", 11, "/launch 自定"),
                ("/", 1, ""),
                ("launch", 6, "launc"),
            ] {
                let mut state = AppState::new("ufoo", "chat");
                state.prompt.set_text(input.into());
                state.prompt.cursor = cursor;
                state.focus = focus.clone();
                state.completions = ["/launch codex", "/settings agent provider"]
                    .into_iter().map(|replace| CompletionItem {
                        label: replace.into(), replace: replace.into(),
                        description: String::new(), has_children: false,
                    fill_only: false,
                    category: String::new(),
                    }).collect();
                let effects = dispatch(&mut state,
                    Action::Key(KeyEvent::new(KeyCode::Backspace, KeyModifiers::NONE)));
                assert_eq!(state.prompt.text, expected, "{input}, {focus:?}");
                assert!(!effects.iter().any(|effect| matches!(effect,
                    Effect::SendCommand { name, .. } if name == "input.submit")));
                if expected.starts_with('/') {
                    assert!(effects.iter().any(|effect| matches!(effect,
                        Effect::SendCommand { name, payload, .. }
                            if name == "completion.request" && payload["text"] == expected)));
                }
            }
        }
    }

    #[test]
    fn modified_backspace_deletes_words_in_main_and_child_drafts() {
        for modifiers in [KeyModifiers::ALT, KeyModifiers::CONTROL] {
            let key = Action::Key(KeyEvent::new(KeyCode::Backspace, modifiers));
            let mut state = AppState::new("ufoo", "chat");
            state.prompt.set_text("hello 世界 ".into());
            dispatch(&mut state, key.clone());
            assert_eq!(state.prompt.text, "hello ");

            let mut state = draft_test_state("multi");
            set_multi_focus(&mut state, Some("a".into()));
            let pane = state.multi.frames.entry("a".into()).or_default();
            let mut draft = pane.draft();
            draft.set_text("review this".into());
            pane.set_draft(draft);
            let effects = dispatch(&mut state, key);
            assert_eq!(state.multi.frames["a"].input, "review ");
            assert_eq!(state.prompt.text, "main draft");
            assert!(effects.iter().any(|effect| matches!(effect,
                Effect::SendCommand { name, payload, .. }
                    if name == "multi.raw" && payload["agent_id"] == "a"
                        && payload["input"] == "review ")));
        }
    }

    fn draft_test_state(mode: &str) -> AppState {
        let mut state = AppState::new("ufoo", "chat");
        state.prompt.set_text("main draft".into());
        apply_agents(&mut state, &json!({ "agents": [
            { "id": "a", "label": "architect" }, { "id": "b", "label": "reviewer" }
        ] }));
        apply_window_set(&mut state, &json!({ "mode": mode, "session_id": "session", "rev": 1,
            "panes": [{ "agent_id": "a" }, { "agent_id": "b" }] }));
        state
    }

    #[test]
    fn footer_typing_targets_highlighted_child_and_stale_frames_cannot_reset_its_draft() {
        let mut state = draft_test_state("multi");
        set_multi_focus(&mut state, Some("a".into()));
        state.focus = FocusPane::Agents;
        state.selected_agent = 1;
        let effects = dispatch(&mut state, Action::Key(KeyEvent::new(KeyCode::Char('中'), KeyModifiers::NONE)));
        assert_eq!(state.multi.focus_agent_id, "b");
        assert_eq!(state.multi.frames["b"].input, "中");
        assert!(effects.iter().any(|effect| matches!(effect, Effect::SendCommand { name, payload, .. }
            if name == "multi.raw" && payload["agent_id"] == "b" && payload["input"] == "中")));
        state.multi.viewport_rev = 8;
        apply_multi_frame(&mut state, &json!({ "session_id": "session", "agent_id": "b", "viewport_rev": 1,
            "revision": 2, "input_revision": 0, "input": "", "entries": [{ "kind": "assistant", "text": "live output" }] }));
        assert_eq!(state.multi.frames["b"].input, "中");
        assert_eq!(state.multi.frames["b"].entries[0].text, "live output");
        dispatch(&mut state, Action::Paste("🙂\r\nreview".into()));
        assert_eq!(state.multi.frames["b"].input, "中🙂\nreview");
        assert_eq!(state.multi.frames["b"].input_cursor, 10);
        let effects = dispatch(&mut state, Action::Key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE)));
        assert!(matches!(&effects[0], Effect::SendCommand { name, payload, .. }
            if name == "multi.raw" && payload["submit"] == true && payload["agent_id"] == "b"
                && payload["input"] == "中🙂\nreview" && payload["input_revision"] == 3));
        assert!(state.multi.frames["b"].input.is_empty());
        assert_eq!(state.prompt.text, "main draft");
    }

    #[test]
    fn clicked_child_echoes_keys_immediately_and_drafts_stay_independent() {
        for mode in ["side", "multi"] {
            let mut state = draft_test_state(mode);
            state.multi.pane_rects.insert("b".into(), (41, 0, 79, 15));
            dispatch(&mut state, Action::MouseClick { column: 70, row: 5 });
            dispatch(&mut state, Action::Key(KeyEvent::new(KeyCode::Char('x'), KeyModifiers::NONE)));
            assert_eq!(state.multi.frames["b"].input, "x");
            set_multi_focus(&mut state, Some("a".into()));
            dispatch(&mut state, Action::Key(KeyEvent::new(KeyCode::Char('y'), KeyModifiers::NONE)));
            assert_eq!(state.multi.frames["a"].input, "y");
            assert_eq!(state.multi.frames["b"].input, "x");
            assert_eq!(state.prompt.text, "main draft");
        }
    }

    #[test]
    fn old_transcript_revisions_do_not_replace_new_content_or_input() {
        let mut state = draft_test_state("multi");
        apply_multi_frame(&mut state, &json!({ "session_id": "session", "agent_id": "b", "revision": 9,
            "input_revision": 4, "input": "draft", "cursor": 5,
            "entries": [{ "kind": "assistant", "text": "new" }] }));
        apply_multi_frame(&mut state, &json!({ "session_id": "session", "agent_id": "b", "revision": 8,
            "input_revision": 3, "input": "", "entries": [{ "kind": "assistant", "text": "old" }] }));
        assert_eq!(state.multi.frames["b"].entries[0].text, "new");
        assert_eq!(state.multi.frames["b"].input, "draft");
    }

    #[test]
    fn paste_and_queued_keys_follow_footer_selection_including_hidden_side_child() {
        let mut state = draft_test_state("multi");
        set_multi_focus(&mut state, Some("a".into()));
        state.focus = FocusPane::Agents;
        state.selected_agent = 1;
        let effects = dispatch(&mut state, Action::Paste("review this".into()));
        assert_eq!(state.multi.frames["b"].input, "review this");
        assert!(effects.iter().any(|effect| matches!(effect, Effect::SendCommand { name, payload, .. }
            if name == "multi.raw" && payload["agent_id"] == "b" && payload["input"] == "review this")));
        let mut state = draft_test_state("side");
        state.multi.panes.retain(|pane| pane.agent_id == "a");
        set_multi_focus(&mut state, Some("a".into()));
        state.focus = FocusPane::Agents;
        state.selected_agent = 1;
        for ch in ['a', 'b'] {
            let effects = dispatch(&mut state, Action::Key(KeyEvent::new(KeyCode::Char(ch), KeyModifiers::NONE)));
            assert!(effects.iter().any(|effect| matches!(effect, Effect::SendCommand { name, payload, .. }
                if name == "multi.raw" && payload["agent_id"] == "b" && payload["data"] == ch.to_string())));
            assert_eq!(state.focus, FocusPane::Agents);
        }
        assert_eq!(state.prompt.text, "main draft");
    }

    #[test]
    fn roster_reorder_keeps_footer_identity_and_a_locked_draft_never_uses_an_unrelated_highlight() {
        let mut state = AppState::new("ufoo", "chat");
        apply_agents(&mut state, &json!({ "agents": [{ "id": "a", "label": "architect" }, { "id": "b", "label": "reviewer" }] }));
        state.selected_agent = 1;
        state.prompt_prefix = "›@reviewer ".into();
        state.prompt.set_text("review this".into());
        apply_agents(&mut state, &json!({ "agents": [{ "id": "b", "label": "reviewer" }, { "id": "a", "label": "architect" }] }));
        assert_eq!(state.selected_agent, 0);
        state.selected_agent = 1;
        let effects = submit_prompt(&mut state);
        assert!(matches!(&effects[0], Effect::SendCommand { payload, .. } if payload["target_agent"] == "b"));
        state.prompt_prefix = "›@removed ".into();
        state.prompt.set_text("do not send elsewhere".into());
        let effects = submit_prompt(&mut state);
        assert!(matches!(&effects[0], Effect::SendCommand { payload, .. }
            if payload["target_agent"] == "" && payload["has_target"] == true));
    }

    #[test]
    fn new_host_session_can_replay_lower_content_revisions() {
        let mut state = draft_test_state("multi");
        apply_multi_frame(&mut state, &json!({ "session_id": "session", "agent_id": "b", "revision": 9,
            "entries": [{ "kind": "assistant", "text": "before restart" }] }));
        apply_window_set(&mut state, &json!({ "mode": "multi", "session_id": "new-session", "rev": 1,
            "panes": [{ "agent_id": "b" }] }));
        apply_multi_frame(&mut state, &json!({ "session_id": "new-session", "agent_id": "b", "revision": 1,
            "entries": [{ "kind": "assistant", "text": "replayed" }] }));
        assert_eq!(state.multi.frames["b"].entries[0].text, "replayed");
    }

    #[test]
    fn settings_actions_keep_provider_selection_separate_and_restore_drafts_after_cancel() {
        let mut state = AppState::new("ufoo", "chat");
        for (index, section) in [(state.provider_options.len(), "model"),
            (state.provider_options.len() + 1, "thinking"), (state.provider_options.len() - 1, "custom")] {
            state.focus = FocusPane::Provider;
            state.selected_provider = index;
            let effects = dispatch(&mut state, Action::Key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE)));
            assert!(matches!(&effects[0], Effect::SendCommand { name, payload, .. } if name == "settings.open" && payload["section"] == section));
            assert_eq!(state.agent_provider, "codex-cli");
        }
        state.prompt.set_text("unfinished task".into());
        state.prompt.cursor = 3;
        apply_named_payload(&mut state, "interaction.request", &json!({ "id": "settings-url", "kind": "settings" }));
        state.prompt.set_text("https://fixture.test/v1".into());
        apply_named_payload(&mut state, "interaction.request", &json!({ "id": "settings-key", "kind": "settings", "secret": true }));
        state.prompt.set_text("fixture-secret".into());
        let effects = dispatch(&mut state, Action::Key(KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL)));
        assert!(matches!(&effects[0], Effect::SendCommand { payload, .. } if payload["cancelled"] == true && payload["id"] == "settings-key"));
        apply_named_payload(&mut state, "interaction.clear", &json!({}));
        assert_eq!(state.prompt.text, "unfinished task");
        assert_eq!(state.prompt.cursor, 3);
        assert!(state.prompt.history.is_empty());
        apply_named_payload(&mut state, "prompt.set_text", &json!({ "text": "/settings agent model ", "preserve_draft": true }));
        state.focus = FocusPane::Completions;
        state.completions = vec![CompletionItem { label: "model".into(), replace: "model".into(), description: String::new(), has_children: false, fill_only: false, category: String::new() }];
        dispatch(&mut state, Action::Key(KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE)));
        assert_eq!(state.prompt.text, "unfinished task");
        assert_eq!(state.prompt.cursor, 3);
    }

    fn back_keys() -> [KeyEvent; 4] {
        [
            KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE),
            KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL),
            KeyEvent::new(KeyCode::Char('C'), KeyModifiers::CONTROL),
            KeyEvent::new(KeyCode::Char('\x03'), KeyModifiers::NONE),
        ]
    }

    #[test]
    fn escape_unwinds_dashboard_before_child_focus_and_split_layout() {
        for back_key in back_keys().into_iter().take(1) {
            for kind in ["side", "multi"] {
                for dashboard in [
                    FocusPane::Agents,
                    FocusPane::Provider,
                    FocusPane::Cron,
                    FocusPane::Projects,
                ] {
                    let mut state = AppState::new("ufoo", "chat");
                    state.multi.active = true;
                    state.multi.kind = kind.into();
                    state.multi.session_id = "session".into();
                    state.multi.focus = MultiFocus::Agent;
                    state.multi.focus_agent_id = "child".into();
                    state.focus = dashboard;
                    state.busy = true;
                    state.prompt.set_text("main draft".into());
                    let escape = |state: &mut AppState| dispatch(state, Action::Key(back_key));
                    let effects = escape(&mut state);
                    assert!(
                        effects.is_empty(),
                        "leaving the dashboard must not switch agent, close the split or cancel main work"
                    );
                    assert_eq!(state.focus, FocusPane::Input);
                    assert!(state.multi.active);
                    assert_eq!(state.multi.focus_agent_id, "child");
                    let effects = escape(&mut state);
                    assert!(
                        matches!(&effects[0], Effect::SendCommand { name, payload, .. } if name == "multi.focus" && payload["target"] == "chat")
                    );
                    assert!(state.multi.active);
                    assert_eq!(state.focus, FocusPane::Input);
                    if is_ctrl_letter(back_key, 'c') {
                        assert!(escape(&mut state).is_empty());
                        assert!(state.prompt.text.is_empty());
                        assert!(state.multi.active);
                        assert!(state.busy);
                    }
                    let effects = escape(&mut state);
                    assert!(
                        matches!(&effects[0], Effect::SendCommand { name, payload, .. } if name == "window.set" && payload["mode"] == "main")
                    );
                    assert_eq!(state.prompt.text, if is_ctrl_letter(back_key, 'c') { "" } else { "main draft" });
                    assert!(state.busy);
                    assert!(!state.exit_requested);
                    assert!(!effects
                        .iter()
                        .any(|effect| matches!(effect, Effect::Exit(_))));
                }
            }
        }
    }

    #[test]
    fn ctrl_c_dismisses_completion_then_clears_input_before_exiting() {
        let mut state = AppState::new("ufoo", "chat");
        state.focus = FocusPane::Completions;
        state.prompt.set_text("/wind".into());
        state.completions.push(CompletionItem {
            label: "/window".into(),
            replace: "/window ".into(),
            description: String::new(),
            has_children: true,
        fill_only: false,
        category: String::new(),
        });
        let key = KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL);
        assert!(dispatch(&mut state, Action::Key(key)).is_empty());
        assert_eq!(state.focus, FocusPane::Input);
        assert!(state.completions.is_empty());
        assert_eq!(state.completion_suppressed.as_deref(), Some("/wind"));
        assert_eq!(state.prompt.text, "/wind");
        assert!(!state.exit_requested);
        assert!(dispatch(&mut state, Action::Key(key)).is_empty());
        assert!(state.prompt.text.is_empty());
        assert!(!state.exit_requested);
        let effects = dispatch(&mut state, Action::Key(key));
        assert!(effects
            .iter()
            .any(|effect| matches!(effect, Effect::Exit(0))));
        assert!(state.prompt.text.is_empty());
    }

    #[test]
    fn resume_menu_prompt_is_guarded_and_popup_keys_precede_split_navigation() {
        let mut state = AppState::new("ufoo", "chat");
        state.multi.active = true;
        state.multi.kind = "side".into();
        state.multi.session_id = "session".into();
        let payload = json!({ "text": "/resume ", "if_empty": true });
        let effects = apply_named_payload(&mut state, "prompt.set_text", &payload);
        assert!(
            matches!(&effects[0], Effect::SendCommand { name, payload, .. } if name == "completion.request" && payload["text"] == "/resume ")
        );
        assert!(!state.busy);
        state.prompt.set_text("new user draft".into());
        assert!(apply_named_payload(&mut state, "prompt.set_text", &payload).is_empty());
        assert_eq!(state.prompt.text, "new user draft");
        for key in back_keys() {
            state.prompt.set_text("/resume ".into());
            state.focus = FocusPane::Completions;
            state.completions = vec![CompletionItem {
                label: "/resume coder".into(),
                replace: "/resume ucode:old ".into(),
                description: String::new(),
                has_children: false,
            fill_only: false,
            category: String::new(),
            }];
            assert!(dispatch(&mut state, Action::Key(key)).is_empty());
            assert!(state.multi.active);
            assert_eq!(state.focus, FocusPane::Input);
            assert!(!state.exit_requested);
            assert_eq!(state.prompt.text, "/resume ");
        }
        state.focus = FocusPane::Completions;
        state.completions = vec![CompletionItem {
            label: "/resume coder".into(),
            replace: "/resume ucode:old ".into(),
            description: String::new(),
            has_children: false,
        fill_only: false,
        category: String::new(),
        }];
        assert!(dispatch(
            &mut state,
            Action::Key(KeyEvent::new(KeyCode::Tab, KeyModifiers::NONE))
        )
        .is_empty());
        assert_eq!(state.prompt.text, "/resume ucode:old ");
        assert!(state.multi.active);
    }

    #[test]
    fn ctrl_c_clears_input_then_cancels_main_work_before_exiting() {
        let mut state = AppState::new("ufoo", "chat");
        state.busy = true;
        state.prompt.set_text("unfinished message".into());
        let key = KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL);
        assert!(dispatch(&mut state, Action::Key(key)).is_empty());
        assert!(state.prompt.text.is_empty());
        assert!(state.busy);
        assert!(!state.exit_requested);
        let effects = dispatch(&mut state, Action::Key(key));
        assert_eq!(effects.len(), 1);
        assert!(matches!(&effects[0], Effect::SendCommand { name, .. } if name == "task.cancel"));
        assert!(!state.exit_requested);
        assert!(state.prompt.text.is_empty());
        apply_named_payload(
            &mut state,
            "status.set",
            &json!({ "text": "ready", "busy": false }),
        );
        let effects = dispatch(&mut state, Action::Key(key));
        assert!(effects
            .iter()
            .any(|effect| matches!(effect, Effect::Exit(0))));
    }

    #[test]
    fn ctrl_c_returns_from_a_global_project_before_exiting() {
        let mut state = AppState::new("ufoo", "chat");
        state.global_mode = true;
        state.global_scope = "project".into();
        state.prompt.set_text("unfinished message".into());
        let key = KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL);
        assert!(dispatch(&mut state, Action::Key(key)).is_empty());
        assert!(state.prompt.text.is_empty());
        assert_eq!(state.global_scope, "project");
        let effects = dispatch(&mut state, Action::Key(key));
        assert_eq!(effects.len(), 1);
        assert!(
            matches!(&effects[0], Effect::SendCommand { name, .. } if name == "project.return_controller")
        );
        assert!(!state.exit_requested);
        assert!(state.prompt.text.is_empty());
        apply_named_payload(
            &mut state,
            "app.snapshot",
            &json!({ "global_mode": true, "scope": "controller", "projects": [] }),
        );
        let effects = dispatch(&mut state, Action::Key(key));
        assert!(effects
            .iter()
            .any(|effect| matches!(effect, Effect::Exit(0))));
    }

    #[test]
    fn ctrl_c_dismisses_interactions_and_target_selection_before_exiting() {
        let key = KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL);
        let mut state = AppState::new("ufoo", "chat");
        state.focus = FocusPane::Interaction;
        state.interaction = Some(InteractionPrompt {
            id: "question".into(),
            prompt: "Continue?".into(),
            kind: "confirm".into(),
            lines: Vec::new(),
            secret: false,
            ..Default::default()
        });
        let effects = dispatch(&mut state, Action::Key(key));
        assert_eq!(effects.len(), 1);
        assert!(
            matches!(&effects[0], Effect::SendCommand { name, payload, .. } if name == "interaction.respond" && payload["cancelled"] == true)
        );
        assert!(state.interaction.is_none());
        assert_eq!(state.focus, FocusPane::Input);
        assert!(!state.exit_requested);
        state.prompt_prefix = "›@coder ".into();
        state.prompt.set_text("unfinished message".into());
        assert!(dispatch(&mut state, Action::Key(key)).is_empty());
        assert!(state.prompt.text.is_empty());
        assert_eq!(state.prompt_prefix, "›@coder ");
        let effects = dispatch(&mut state, Action::Key(key));
        assert_eq!(effects.len(), 1);
        assert!(
            matches!(&effects[0], Effect::SendCommand { name, payload, .. } if name == "agent.select" && payload["agent_id"] == "")
        );
        assert!(!state.exit_requested);
        assert!(state.prompt.text.is_empty());
        let effects = dispatch(&mut state, Action::Key(key));
        assert!(effects
            .iter()
            .any(|effect| matches!(effect, Effect::Exit(0))));
    }

    #[test]
    fn ctrl_c_clears_multiline_input_before_exiting_chat_and_standalone_ucode() {
        for key in back_keys().into_iter().skip(1) {
            for surface in ["chat", "ucode"] {
                let mut state = AppState::new("ufoo", surface);
                state.prompt.set_text("草稿🙂\nsecond line".into());
                state.prompt.cursor = 2;
                state.prompt.history = vec!["old prompt".into()];
                state.prompt.history_index = Some(0);
                assert!(dispatch(&mut state, Action::Key(key)).is_empty());
                assert!(state.prompt.text.is_empty());
                assert_eq!(state.prompt.cursor, 0);
                assert_eq!(state.prompt.history_index, None);
                assert_eq!(state.prompt.history, ["old prompt"]);
                assert!(!state.exit_requested);
                let effects = dispatch(&mut state, Action::Key(key));
                assert!(state.exit_requested);
                assert!(effects.iter().any(|effect| matches!(effect, Effect::SendCommand { name, payload, .. } if name == "app.exit" && payload["reason"] == "ctrl-c")));
                assert!(effects
                    .iter()
                    .any(|effect| matches!(effect, Effect::Exit(0))));
                assert!(state.prompt.text.is_empty());
            }
        }
    }

    #[test]
    fn ctrl_c_cancels_only_the_focused_child_without_clearing_or_leaving_it() {
        for surface in ["chat", "ucode"] {
            for key in back_keys().into_iter().skip(1) {
                let mut state = draft_test_state("side");
                state.surface = surface.into();
                set_multi_focus(&mut state, Some("a".into()));
                state.multi.frames.entry("a".into()).or_default().input = "child draft".into();
                for _ in 0..2 {
                    let effects = dispatch(&mut state, Action::Key(key));
                    assert!(matches!(&effects[0], Effect::SendCommand { name, payload, .. }
                        if name == "multi.cancel" && payload["agent_id"] == "a"));
                    assert_eq!(state.multi.focus_agent_id, "a");
                    assert_eq!(state.multi.frames["a"].input, "child draft");
                    assert_eq!(state.prompt.text, "main draft");
                    assert!(!state.exit_requested);
                }
                let effects = dispatch(&mut state, Action::Key(KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE)));
                assert!(matches!(&effects[0], Effect::SendCommand { name, payload, .. }
                    if name == "multi.focus" && payload["target"] == "chat"));
                assert_eq!(state.multi.frames["a"].input, "child draft");
            }
        }
    }

    #[test]
    fn child_focus_can_open_the_dashboard_and_settings_without_redirecting_keys_or_drafts() {
        for kind in ["side", "multi"] {
            let mut state = AppState::new("ufoo", "chat");
            state.multi.active = true;
            state.multi.kind = kind.into();
            state.multi.session_id = "session".into();
            state.multi.term_cols = 120;
            state.multi.term_rows = 40;
            state.multi.focus = MultiFocus::Agent;
            state.multi.focus_agent_id = "agent-a".into();
            state.prompt.set_text("main draft".into());
            state.status = "Generating…".into();
            state.busy = true;
            apply_agents(
                &mut state,
                &json!({ "agents": [
                { "id": "agent-a", "label": "coder" }, { "id": "agent-b", "label": "reviewer" }
            ] }),
            );
            state
                .multi
                .frames
                .insert("agent-a".into(), MultiPaneFrame::default());
            let press = |state: &mut AppState, code| {
                dispatch(state, Action::Key(KeyEvent::new(code, KeyModifiers::NONE)))
            };
            assert!(dispatch(&mut state, Action::MouseClick { column: 3, row: 39 }).is_empty());
            state.selected_agent = 0;
            assert_eq!(state.focus, FocusPane::Agents);
            assert_eq!(state.selected_agent, 0);
            assert!(press(&mut state, KeyCode::Right).is_empty());
            assert_eq!(state.selected_agent, 1);
            assert_eq!(state.prompt_prefix, "› ");
            press(&mut state, KeyCode::Down);
            assert_eq!(state.focus, FocusPane::Provider);
            let old_provider = state.selected_provider;
            assert!(press(&mut state, KeyCode::Right).is_empty());
            assert_ne!(state.selected_provider, old_provider);
            press(&mut state, KeyCode::Down);
            assert_eq!(state.focus, FocusPane::Cron);
            press(&mut state, KeyCode::Up);
            assert_eq!(state.focus, FocusPane::Provider);
            press(&mut state, KeyCode::Esc);
            assert_eq!(state.focus, FocusPane::Input);
            assert_eq!(state.multi.focus_agent_id, "agent-a");
            let effects = press(&mut state, KeyCode::Char('a'));
            match &effects[0] {
                Effect::SendCommand { name, payload, .. } => {
                    assert_eq!(name, "multi.raw");
                    assert_eq!(payload["agent_id"], "agent-a");
                    assert_eq!(payload["data"], "a");
                }
                _ => panic!("typing must return to the child"),
            }
            assert_eq!(state.prompt.text, "main draft");
            assert_eq!(state.status, "Generating…");
            assert!(state.busy);
            state.multi.frames.get_mut("agent-a").unwrap().input = "child draft".into();
            assert!(press(&mut state, KeyCode::Down).iter().any(
                |effect| matches!(effect, Effect::SendCommand { name, .. } if name == "multi.raw")
            ));
            dispatch(&mut state, Action::MouseClick { column: 3, row: 39 });
            assert_eq!(state.focus, FocusPane::Agents);
            press(&mut state, KeyCode::Right);
            let effects = press(&mut state, KeyCode::Enter);
            match &effects[0] {
                Effect::SendCommand { name, payload, .. } => {
                    assert_eq!(name, "agent.open");
                    assert_eq!(payload["agent_id"], "agent-b");
                }
                _ => panic!("agent selection must open the selected internal agent"),
            }
            assert_eq!(state.multi.frames["agent-a"].input, "child draft");
            assert_eq!(state.prompt.text, "main draft");
            let provider_col = state.footer.rfind("codex").unwrap() as u16 + 1;
            dispatch(
                &mut state,
                Action::MouseClick {
                    column: provider_col,
                    row: 39,
                },
            );
            assert_eq!(state.focus, FocusPane::Provider);
            let effects = press(&mut state, KeyCode::Enter);
            assert!(effects.iter().any(|effect| matches!(effect, Effect::SendCommand { name, .. } if name == "settings.set")));
            dispatch(&mut state, Action::MouseClick { column: 3, row: 39 });
            assert_eq!(state.focus, FocusPane::Agents);
            dispatch(&mut state, Action::MouseClick { column: 3, row: 37 });
            assert_eq!(state.focus, FocusPane::Input);
            assert_eq!(state.multi.focus_agent_id, "agent-a");
            dispatch(&mut state, Action::MouseClick { column: 3, row: 39 });
            let paste_target = state.agents[state.selected_agent as usize].id.clone();
            let effects = dispatch(&mut state, Action::Paste("paste".into()));
            // This fixture hasn't applied the host's agent.open reply yet.
            // Paste must still target the highlighted child, not old focus.
            assert_eq!(state.focus, FocusPane::Agents);
            assert!(effects.iter().any(|effect| matches!(effect, Effect::SendCommand { name, payload, .. }
                if name == "multi.raw" && payload["data"] == "paste" && payload["agent_id"] == paste_target)));
            assert_eq!(state.prompt.text, "main draft");
        }
    }

    #[test]
    fn external_targets_send_messages_without_opening_or_typing_into_internal_panes() {
        for multi in [false, true] {
            for action in [
                Action::Key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE)),
                Action::Key(KeyEvent::new(KeyCode::Char('x'), KeyModifiers::NONE)),
                Action::Paste("pasted task".into()),
            ] {
                let mut state = AppState::new("ufoo", "chat");
                apply_agents(&mut state, &json!({"agents": [
                    {"id": "child", "label": "coder", "internal": true},
                    {"id": "outside", "label": "outside", "internal": false}
                ]}));
                if multi {
                    apply_window_set(&mut state, &json!({"active": true, "session_id": "session", "mode": "side",
                        "panes": [{"agent_id": "child", "label": "coder", "mode": "internal"}],
                        "focus": {"target": "agent", "agent_id": "child"}}));
                }
                state.selected_agent = 1;
                state.focus = FocusPane::Agents;
                let effects = dispatch(&mut state, action);
                assert!(effects.iter().any(|e| matches!(e, Effect::SendCommand {name, payload, ..}
                    if name == "agent.select" && payload["agent_id"] == "outside")));
                assert!(!effects.iter().any(|e| matches!(e, Effect::SendCommand {name, ..}
                    if name == "agent.open" || name == "multi.raw" || name == "agent.close")));
                assert_eq!(state.focus, FocusPane::Input);
                assert_eq!(state.prompt_prefix, "›@outside ");
                if multi {
                    assert_eq!(state.multi.focus, MultiFocus::Chat);
                    assert_eq!(state.multi.panes.len(), 1);
                    assert_eq!(state.multi.panes[0].agent_id, "child");
                }
                if state.prompt.text.is_empty() {
                    assert!(submit_prompt(&mut state).is_empty());
                    state.prompt.set_text("message".into());
                }
                let effects = submit_prompt(&mut state);
                assert!(effects.iter().any(|e| matches!(e, Effect::SendCommand {name, payload, ..}
                    if name == "input.submit" && payload["target_agent"] == "outside")));
                assert_eq!(state.prompt_prefix, "›@outside ");
                state.focus = FocusPane::Agents;
                let effects = dispatch(&mut state, Action::Key(KeyEvent::new(KeyCode::Char('x'), KeyModifiers::CONTROL)));
                assert!(!effects.iter().any(|e| matches!(e, Effect::SendCommand {name, ..} if name == "agent.close")));
            }
        }
    }

    #[test]
    fn footer_ctrl_x_closes_selected_internal_agent_even_when_another_child_owns_input() {
        for surface in ["chat", "ucode"] {
            for key in [KeyEvent::new(KeyCode::Char('x'), KeyModifiers::CONTROL),
                        KeyEvent::new(KeyCode::Char('\u{18}'), KeyModifiers::NONE)] {
                let mut state = draft_test_state("multi");
                state.surface = surface.into();
                apply_agents(&mut state, &json!({ "agents": [
                    {"id":"a", "label":"a", "internal":true},
                    {"id":"b", "label":"b", "internal":true}
                ] }));
                set_multi_focus(&mut state, Some("a".into()));
                state.focus = FocusPane::Agents;
                state.selected_agent = 1;
                let effects = dispatch(&mut state, Action::Key(key));
                assert!(effects.iter().any(|effect| matches!(effect,
                    Effect::SendCommand { name, payload, .. } if name == "agent.close" && payload["agent_id"] == "b")));
                assert!(!effects.iter().any(|effect| matches!(effect,
                    Effect::SendCommand { name, .. } if name == "multi.cancel" || name == "app.exit")));
                assert!(!state.exit_requested);
            }
        }
    }

    #[test]
    fn ucode_repeated_agent_click_opens_only_internal_targets() {
        for internal in [false, true] {
            let mut state = AppState::new("ucode", "ucode");
            state.multi.term_cols = 120;
            state.multi.term_rows = 40;
            apply_agents(&mut state, &json!({ "agents": [{"id": "peer", "label": "peer", "internal": internal}] }));
            for repeat in [false, true] {
                let column = state.footer.find("@peer").unwrap() as u16 + 1;
                let effects = dispatch(&mut state, Action::MouseClick { column, row: 39 });
                if !repeat {
                    assert!(matches!(&effects[0], Effect::SendCommand {name, payload, ..}
                        if name == "agent.select" && payload["agent_id"] == "peer"));
                    assert_eq!(state.prompt_prefix, "›@peer ");
                } else if internal {
                    assert!(matches!(&effects[0], Effect::SendCommand {name, payload, ..}
                        if name == "agent.open" && payload["agent_id"] == "peer"));
                } else {
                    assert!(effects.is_empty());
                    assert!(submit_prompt(&mut state).is_empty());
                    assert_eq!(state.prompt_prefix, "›@peer ");
                    assert!(!state.busy);
                }
            }
        }
    }

    #[test]
    fn selecting_targets_and_switching_layouts_preserve_the_main_agents_own_status() {
        for (prefix, draft) in [
            ("›@coder ", ""),
            ("›@coder ", "child task"),
            ("› ", "@coder"),
            ("› ", "/window"),
        ] {
            let mut state = AppState::new("ufoo", "chat");
            state.status = "Reading file…".into();
            state.busy = true;
            let started = Instant::now();
            state.status_started = Some(started);
            state.prompt_prefix = prefix.into();
            state.prompt.set_text(draft.into());
            let effects = submit_prompt(&mut state);
            assert_eq!(effects.len(), 1);
            assert_eq!(state.status, "Reading file…");
            assert!(state.busy);
            assert_eq!(state.status_started, Some(started));
            for text in ["target @coder", "Target selected: @coder"] {
                apply_named_payload(
                    &mut state,
                    "status.set",
                    &json!({ "text": text, "busy": false }),
                );
                assert_eq!(state.status, "Reading file…");
                assert!(state.busy);
            }
            state.multi.active = true;
            set_multi_focus(&mut state, Some("child".into()));
            set_multi_focus(&mut state, None);
            assert_eq!(state.status, "Reading file…");
            assert!(state.busy);
            assert_eq!(state.status_started, Some(started));
        }
    }

    #[test]
    fn periodic_multi_updates_do_not_remove_dashboard_focus() {
        for target in ["agent", "chat"] {
            let mut state = AppState::new("ufoo", "chat");
            let payload = json!({ "active": true, "session_id": "session", "mode": "multi", "panes": [
                { "agent_id": "child", "label": "coder", "mode": "internal" }
            ], "focus": { "target": target, "agent_id": "child" } });
            apply_window_set(&mut state, &payload);
            state.focus = FocusPane::Provider;
            apply_window_set(&mut state, &payload);
            assert_eq!(state.focus, FocusPane::Provider);
        }
    }

    #[test]
    fn esc_at_chat_root_never_exits_with_or_without_a_draft() {
        let mut state = AppState::new("ufoo", "chat");
        for draft in ["", "unfinished message"] {
            state.prompt.text = draft.into();
            for _ in 0..3 {
                let effects = dispatch(
                    &mut state,
                    Action::Key(KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE)),
                );
                assert!(effects.is_empty());
                assert!(!state.exit_requested);
                assert_eq!(state.prompt.text, draft);
            }
        }
        let key = KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL);
        assert!(dispatch(&mut state, Action::Key(key)).is_empty());
        assert!(state.prompt.text.is_empty());
        assert!(!state.exit_requested);
        let effects = dispatch(
            &mut state,
            Action::Key(key),
        );
        assert!(state.exit_requested);
        assert!(effects
            .iter()
            .any(|effect| matches!(effect, Effect::Exit(0))));
    }

    fn press_tab(state: &mut AppState) -> Vec<Effect> {
        dispatch(
            state,
            Action::Key(KeyEvent::new(KeyCode::Tab, KeyModifiers::NONE)),
        )
    }

    #[test]
    fn tab_enters_a_child_from_main_but_edits_the_child_until_escape() {
        for mode in ["side", "multi"] {
            let mut state = draft_test_state(mode);
            let effects = press_tab(&mut state);
            assert!(matches!(&effects[0], Effect::SendCommand { name, .. } if name == "multi.focus"));
            let id = state.multi.focus_agent_id.clone();
            let effects = press_tab(&mut state);
            assert!(matches!(&effects[0], Effect::SendCommand { name, payload, .. }
                if name == "multi.raw" && payload["agent_id"] == id && payload["input"] == "\t"));
            assert_eq!(state.multi.focus_agent_id, id);
            assert_eq!(state.prompt.text, "main draft");
            dispatch(&mut state, Action::Key(KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE)));
            assert_eq!(state.multi.focus, MultiFocus::Chat);
        }
    }

    #[test]
    fn main_only_tab_starts_at_first_agent_cycles_and_keeps_later_selections_visible() {
        let mut state = AppState::new("ufoo", "chat");
        let agents: Vec<_> = (0..8)
            .map(|i| json!({ "id": format!("agent-{i}"), "label": format!("agent-{i}") }))
            .collect();
        apply_agents(&mut state, &json!({ "agents": agents }));
        state.selected_agent = 5;
        state.prompt.set_text("unfinished draft".into());
        state.apply_projects_payload(&json!({
            "global_mode": true, "projects": [{ "root": "/tmp/project", "label": "project" }]
        }));
        assert!(state.show_project_bar());
        for i in (0..8).chain([0]) {
            assert!(press_tab(&mut state).is_empty());
            assert_eq!(state.focus, FocusPane::Agents);
            assert_eq!(state.selected_agent, i);
            assert!(state.footer.contains(&format!("[@agent-{i}]")));
            apply_agents(
                &mut state,
                &json!({ "agents": agents, "footer": "generic status" }),
            );
            assert!(state.footer.contains(&format!("[@agent-{i}]")));
            assert_eq!(state.prompt.text, "unfinished draft");
        }
        dispatch(
            &mut state,
            Action::Key(KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE)),
        );
        assert_eq!(state.focus, FocusPane::Input);
        state.selected_agent = 6;
        press_tab(&mut state);
        assert_eq!(state.selected_agent, 0);
    }

    #[test]
    fn tab_handles_empty_agents_and_preserves_main_completion_and_ucode_navigation() {
        let mut state = AppState::new("ufoo", "chat");
        press_tab(&mut state);
        assert_eq!(state.focus, FocusPane::Input);
        assert_eq!(state.selected_agent, -1);
        state.prompt.set_text("/win".into());
        apply_named_payload(
            &mut state,
            "completions.set",
            &json!({
                "text": "/win", "items": [{ "label": "/window", "replace": "/window " }]
            }),
        );
        press_tab(&mut state);
        assert_eq!(state.prompt.text, "/window ");
        assert_eq!(state.focus, FocusPane::Input);
        state.multi.active = true;
        state.multi.session_id = "session".into();
        state.multi.panes = vec![MultiPaneDesc {
            agent_id: "child".into(),
            ..Default::default()
        }];
        apply_named_payload(
            &mut state,
            "completions.set",
            &json!({
                "text": "/window ", "items": [{ "label": "/window main", "replace": "/window main " }]
            }),
        );
        press_tab(&mut state);
        assert!(state.multi.focus_agent_id.is_empty());
        assert_eq!(state.prompt.text, "/window main ");
        press_tab(&mut state);
        assert_eq!(state.multi.focus_agent_id, "child");
        apply_named_payload(
            &mut state,
            "completions.set",
            &json!({
                "text": "/window ", "items": [{ "label": "/window main", "replace": "/window main " }]
            }),
        );
        assert!(state.completions.is_empty());
        assert_eq!(state.focus, FocusPane::Input);

        let mut ucode = AppState::new("ucode", "ucode");
        press_tab(&mut ucode);
        assert_eq!(ucode.focus, FocusPane::Agents);
        press_tab(&mut ucode);
        assert_eq!(ucode.focus, FocusPane::Input);
    }

    #[test]
    fn skill_completion_fills_draft_without_submitting() {
        let mut state = AppState::new("ufoo", "chat");
        state.prompt.set_text("/review".into());
        apply_named_payload(
            &mut state,
            "completions.set",
            &json!({
                "text": "/review",
                "items": [{ "label": "/review", "replace": "/skills use abcd ", "category": "Skills", "fillOnly": true }]
            }),
        );
        let enter = KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE);
        assert!(dispatch(&mut state, Action::Key(enter)).is_empty());
        assert_eq!(state.prompt.text, "/skills use abcd ");
        assert_eq!(state.focus, FocusPane::Input);
    }

    #[test]
    fn late_completion_responses_cannot_take_focus_after_typing_or_submitting_a_layout_command() {
        let mut state = AppState::new("ufoo", "chat");
        state.prompt.text = "/window side".into();
        apply_named_payload(
            &mut state,
            "completions.set",
            &json!({
                "text": "/window ", "items": [{ "label": "/window main", "replace": "/window main " }]
            }),
        );
        assert!(state.completions.is_empty());
        assert_eq!(state.focus, FocusPane::Input);
    }

    #[test]
    fn main_ctrl_w_cycles_layouts_and_child_ctrl_w_edits_its_own_draft() {
        let mut state = draft_test_state("side");
        let key = KeyEvent::new(KeyCode::Char('w'), KeyModifiers::CONTROL);
        let effects = dispatch(&mut state, Action::Key(key));
        assert!(matches!(&effects[0], Effect::SendCommand { name, .. } if name == "window.cycle"));
        set_multi_focus(&mut state, Some("a".into()));
        let mut draft = state.multi.frames.entry("a".into()).or_default().draft();
        draft.set_text("hello world".into());
        state.multi.frames.get_mut("a").unwrap().set_draft(draft);
        let effects = dispatch(&mut state, Action::Key(key));
        assert!(matches!(&effects[0], Effect::SendCommand { name, payload, .. }
            if name == "multi.raw" && payload["input"] == "hello " && payload["agent_id"] == "a"));
        assert_eq!(state.prompt.text, "main draft");
        assert_eq!(state.multi.focus_agent_id, "a");
    }

    #[test]
    fn only_escape_leaves_activated_child_input() {
        for surface in ["chat", "ucode"] {
            for mode in ["side", "multi"] {
                let mut state = draft_test_state(mode);
                state.surface = surface.into();
                set_multi_focus(&mut state, Some("a".into()));
                for key in [KeyEvent::new(KeyCode::Down, KeyModifiers::NONE),
                    KeyEvent::new(KeyCode::Tab, KeyModifiers::NONE),
                    KeyEvent::new(KeyCode::Char('q'), KeyModifiers::CONTROL),
                    KeyEvent::new(KeyCode::Char('w'), KeyModifiers::CONTROL)] {
                    let effects = dispatch(&mut state, Action::Key(key));
                    assert!(!effects.iter().any(|e| matches!(e, Effect::SendCommand {name, ..}
                        if name == "window.set" || name == "window.cycle" || name == "multi.focus" || name == "app.exit")));
                    assert_eq!(state.focus, FocusPane::Input);
                    assert_eq!(state.multi.focus_agent_id, "a");
                    assert_eq!(state.prompt.text, "main draft");
                }
                dispatch(&mut state, Action::Key(KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE)));
                assert_eq!(state.multi.focus, MultiFocus::Chat);
            }
        }
    }

    #[test]
    fn window_snapshots_keep_empty_modes_and_remove_stale_mouse_targets() {
        let mut state = AppState::new("ufoo", "chat");
        state.prompt.set_text("main draft".into());
        for mode in ["side", "multi"] {
            apply_named_payload(
                &mut state,
                "app.snapshot",
                &json!({
                    "window": { "mode": mode, "session_id": "session", "panes": [
                        { "agent_id": "child", "label": "coder", "mode": "internal" }
                    ], "focus": { "target": "agent", "agent_id": "child" } }
                }),
            );
            assert!(state.multi.active);
            assert_eq!(state.multi.kind, mode);
            assert_eq!(state.multi.focus_agent_id, "child");
            state.multi.chat_rect = Some((0, 0, 40, 30));
            state
                .multi
                .pane_rects
                .insert("child".into(), (41, 0, 79, 30));
            apply_named_payload(
                &mut state,
                "window.set",
                &json!({
                    "mode": mode, "session_id": "session", "panes": []
                }),
            );
            assert!(state.multi.active);
            assert_eq!(state.multi.kind, mode);
            assert!(state.multi.panes.is_empty());
            assert!(state.multi.pane_rects.is_empty());
            assert!(state.multi.chat_rect.is_none());
            assert_eq!(state.multi.focus, MultiFocus::Chat);
            let effects = dispatch(
                &mut state,
                Action::MouseScroll {
                    lines: 3,
                    column: 70,
                    row: 20,
                },
            );
            assert!(effects.is_empty());
            assert!(state.scroll_offset > 0);
        }
        apply_named_payload(&mut state, "window.set", &json!({ "mode": "invalid" }));
        assert!(state.multi.active);
        apply_named_payload(&mut state, "window.set", &json!({ "mode": "main" }));
        assert!(!state.multi.active);
        assert_eq!(state.prompt.text, "main draft");
    }

    #[test]
    fn ctrl_w_is_global_from_footer_and_does_not_cancel_work_or_submit_drafts() {
        for focus in [FocusPane::Agents, FocusPane::Provider, FocusPane::Cron] {
            let mut state = AppState::new("ufoo", "chat");
            state.focus = focus;
            state.prompt.set_text("main draft".into());
            state.busy = true;
            let effects = dispatch(
                &mut state,
                Action::Key(KeyEvent::new(KeyCode::Char('w'), KeyModifiers::CONTROL)),
            );
            assert!(
                matches!(&effects[0], Effect::SendCommand { name, payload, .. }
                if name == "window.cycle" && payload == &json!({}))
            );
            assert!(state.busy);
            assert_eq!(state.prompt.text, "main draft");
        }
    }

    #[test]
    fn removed_layout_shortcuts_and_native_ucode_ctrl_w_do_not_switch_windows() {
        for key in ['m', 't'] {
            let mut state = AppState::new("ufoo", "chat");
            let effects = dispatch(
                &mut state,
                Action::Key(KeyEvent::new(KeyCode::Char(key), KeyModifiers::CONTROL)),
            );
            assert!(!effects
                .iter()
                .any(|effect| matches!(effect, Effect::SendCommand { name, .. }
                if name.starts_with("window."))));
        }
        let mut ucode = AppState::new("ucode", "ucode");
        ucode.prompt.set_text("first second".into());
        let effects = dispatch(
            &mut ucode,
            Action::Key(KeyEvent::new(KeyCode::Char('w'), KeyModifiers::CONTROL)),
        );
        assert_eq!(ucode.prompt.text, "first ");
        assert!(!effects
            .iter()
            .any(|effect| matches!(effect, Effect::SendCommand { name, .. }
            if name.starts_with("window."))));
    }

    #[test]
    fn mouse_wheel_and_click_target_the_agent_pane_without_scrolling_chat() {
        let mut state = AppState::new("ufoo", "chat");
        state.multi.active = true;
        state.multi.session_id = "multi-test".into();
        state.multi.chat_rect = Some((0, 0, 40, 30));
        state
            .multi
            .pane_rects
            .insert("codex:one".into(), (41, 0, 79, 15));
        state
            .multi
            .pane_rects
            .insert("claude-code:two".into(), (41, 15, 79, 15));
        let effects = dispatch(
            &mut state,
            Action::MouseScroll {
                lines: 3,
                column: 70,
                row: 20,
            },
        );
        assert_eq!(state.scroll_offset, 0);
        match &effects[0] {
            Effect::SendCommand { name, payload, .. } => {
                assert_eq!(name, "multi.scroll");
                assert_eq!(payload["agent_id"], "claude-code:two");
            }
            _ => panic!("wheel must target a pane"),
        }
        dispatch(
            &mut state,
            Action::MouseClick {
                column: 70,
                row: 20,
            },
        );
        assert_eq!(state.multi.focus, MultiFocus::Agent);
        assert_eq!(state.multi.focus_agent_id, "claude-code:two");
        dispatch(
            &mut state,
            Action::MouseClick {
                column: 10,
                row: 20,
            },
        );
        assert_eq!(state.multi.focus, MultiFocus::Chat);
    }

    #[test]
    fn dragging_rendered_main_and_internal_transcripts_copies_only_the_clicked_pane() {
        use ratatui::backend::TestBackend;
        use ratatui::Terminal;
        use unicode_width::UnicodeWidthStr;

        fn entry(text: &str) -> ScrollbackEntry {
            ScrollbackEntry {
                id: text.into(), kind: "system".into(), text: text.into(),
                speaker: String::new(), expanded: false, detail: String::new(),
            }
        }
        for surface in ["chat", "ucode"] {
            for layout in ["main", "side", "multi"] {
                let mut state = AppState::new("ufoo", surface);
                state.busy = true;
                state.prompt.set_text("unsent draft".into());
                state.plan_lines = vec!["live plan".into(); 3];
                state.multi.term_cols = 120;
                state.multi.term_rows = 40;
                state.append_entry(entry("MAIN_TEXT"));
                if surface == "chat" && layout != "main" {
                    state.multi.active = true;
                    state.multi.kind = layout.into();
                    let agents = if layout == "side" { &[("codex:one", "CODEX_TEXT")][..] }
                        else { &[("codex:one", "CODEX_TEXT"), ("claude-code:two", "CLAUDE_TEXT"), ("ucode:three", "UCODE_TEXT")][..] };
                    for (id, text) in agents {
                        state.multi.panes.push(MultiPaneDesc { agent_id: (*id).into(), label: (*id).into(), mode: "internal".into() });
                        state.multi.frames.insert((*id).into(), MultiPaneFrame {
                            busy: true, entries: [entry(text)].into(), ..Default::default()
                        });
                    }
                }
                let targets = std::iter::once("MAIN_TEXT".to_string()).chain(
                    state.multi.frames.values().map(|pane| pane.entries[0].text.clone())
                ).collect::<Vec<_>>();
                let mut terminal = Terminal::new(TestBackend::new(120, 40)).unwrap();
                for target in targets {
                    terminal.draw(|frame| { crate::draw::draw(frame, &mut state); }).unwrap();
                    let buffer = terminal.backend().buffer();
                    let (x, y) = (0..40).find_map(|y| {
                        let row = (0..120).map(|x| buffer.cell((x, y)).unwrap().symbol()).collect::<String>();
                        row.find(&target).map(|x| (row[..x].width() as u16, y))
                    }).expect("target transcript is visible");
                    let focus_before = state.multi.focus;
                    dispatch(&mut state, Action::MousePress { column: x, row: y });
                    terminal.draw(|frame| { crate::draw::draw(frame, &mut state); }).unwrap();
                    dispatch(&mut state, Action::MouseDrag { column: x + target.len() as u16 - 1, row: y });
                    terminal.draw(|frame| { crate::draw::draw(frame, &mut state); }).unwrap();
                    let effects = dispatch(&mut state, Action::MouseRelease { column: x + target.len() as u16 - 1, row: y });
                    assert!(matches!(&effects[..], [Effect::CopyText(text)] if text == &target), "{surface}/{layout}/{target}: {effects:?}");
                    assert_eq!(state.multi.focus, focus_before, "dragging must not change the layout's input target");
                    assert_eq!(state.prompt.text, "unsent draft");
                    assert!(state.busy);
                    assert!(!state.exit_requested);
                    terminal.draw(|frame| { crate::draw::draw(frame, &mut state); }).unwrap();
                    dispatch(&mut state, Action::MousePress { column: x, row: y });
                    let effects = dispatch(&mut state, Action::MouseRelease { column: x, row: y });
                    assert!(!effects.iter().any(|effect| matches!(effect, Effect::CopyText(_))));
                    if state.multi.active {
                        let expected = if target == "MAIN_TEXT" { MultiFocus::Chat } else { MultiFocus::Agent };
                        assert_eq!(state.multi.focus, expected, "a plain click must still focus the pane");
                    }
                }
            }
        }
    }
    use crate::protocol::PROTOCOL;

    #[test]
    fn welcome_uses_host_package_version_for_ui_chrome() {
        let mut state = AppState::new("ufoo", "chat");
        dispatch(
            &mut state,
            Action::Host(Envelope {
                protocol: PROTOCOL.into(),
                kind: "welcome".into(),
                name: String::new(),
                request_id: None,
                seq: None,
                payload: json!({ "package_version": "3.0.23" }),
            }),
        );

        assert_eq!(state.package_version, "3.0.23");
        assert!(state.connected);
    }

    #[test]
    fn snapshot_refreshes_host_package_version_for_ui_chrome() {
        let mut state = AppState::new("ufoo", "ucode");
        dispatch(
            &mut state,
            Action::Host(Envelope {
                protocol: PROTOCOL.into(),
                kind: "snapshot".into(),
                name: "app.snapshot".into(),
                request_id: None,
                seq: None,
                payload: json!({ "package_version": "3.0.25" }),
            }),
        );

        assert_eq!(state.package_version, "3.0.25");
    }

    #[test]
    fn task_queue_event_updates_busy_state_and_pending_footer() {
        let mut state = AppState::new("ufoo", "ucode");
        dispatch(
            &mut state,
            Action::Host(Envelope {
                protocol: PROTOCOL.into(),
                kind: "event".into(),
                name: "task.queue".into(),
                request_id: None,
                seq: None,
                payload: json!({
                    "busy": true,
                    "queueDepth": 3,
                    "queuedCount": 2,
                    "active": { "id": 7, "label": "first prompt" },
                    "cancelRequested": false
                }),
            }),
        );

        assert!(state.busy);
        assert_eq!(state.queue_depth, 3);
        assert_eq!(state.queued_count, 2);
        assert_eq!(state.active_task_id, "7");
        assert!(state.footer.contains("queued 2"));

        dispatch(
            &mut state,
            Action::Host(Envelope {
                protocol: PROTOCOL.into(),
                kind: "event".into(),
                name: "task.queue".into(),
                request_id: None,
                seq: None,
                payload: json!({ "busy": false, "queueDepth": 0, "queuedCount": 0, "active": null }),
            }),
        );
        assert!(!state.busy);
        assert_eq!(state.queued_count, 0);
        assert!(state.active_task_id.is_empty());
    }

    #[test]
    fn ucode_agent_refresh_preserves_context_usage_in_footer() {
        let mut state = AppState::new("ufoo", "ucode");
        state.usage_summary = "126K / 200K".into();
        state.rebuild_footer();

        dispatch(
            &mut state,
            Action::Host(Envelope {
                protocol: PROTOCOL.into(),
                kind: "event".into(),
                name: "agents.snapshot".into(),
                request_id: None,
                seq: None,
                payload: json!({
                    "agents": [],
                    "footer": "Agents: none"
                }),
            }),
        );

        assert_eq!(state.usage_summary, "126K / 200K");
        assert!(state.footer.contains("Agents: none"));
        assert!(state.footer.contains("126K / 200K"));
    }

    #[test]
    fn transcript_reset_restores_entries_from_resume_payload() {
        let mut state = AppState::new("ufoo", "ucode");
        state.append_entry(ScrollbackEntry {
            id: "stale".into(),
            kind: "system".into(),
            text: "stale transcript".into(),
            speaker: String::new(),
            expanded: false,
            detail: String::new(),
        });

        dispatch(
            &mut state,
            Action::Host(Envelope {
                protocol: PROTOCOL.into(),
                kind: "event".into(),
                name: "transcript.reset".into(),
                request_id: None,
                seq: None,
                payload: json!({
                    "entries": [
                        { "id": "h-0", "kind": "user", "text": "› previous question" },
                        { "id": "h-1", "kind": "assistant", "text": "previous answer" }
                    ]
                }),
            }),
        );

        assert_eq!(state.entries.len(), 2);
        assert_eq!(state.entries[0].id, "h-0");
        assert_eq!(state.entries[0].kind, "user");
        assert_eq!(state.entries[0].text, "› previous question");
        assert_eq!(state.entries[1].id, "h-1");
        assert_eq!(state.entries[1].kind, "assistant");
        assert_eq!(state.entries[1].text, "previous answer");
        assert!(state.follow_tail);
        assert_eq!(state.scroll_offset, 0);
    }

    #[test]
    fn repeated_busy_status_updates_preserve_the_elapsed_timer() {
        let mut state = AppState::new("ufoo", "ucode");
        let first = Envelope {
            protocol: PROTOCOL.into(),
            kind: "event".into(),
            name: "status.set".into(),
            request_id: None,
            seq: None,
            payload: json!({ "text": "Thinking…", "busy": true }),
        };
        dispatch(&mut state, Action::Host(first));
        let started = state.status_started.expect("busy status starts timer");

        dispatch(
            &mut state,
            Action::Host(Envelope {
                protocol: PROTOCOL.into(),
                kind: "event".into(),
                name: "status.set".into(),
                request_id: None,
                seq: None,
                payload: json!({ "text": "Generating response…", "busy": true }),
            }),
        );

        assert_eq!(state.status_started, Some(started));
    }

    #[test]
    fn thinking_deltas_update_an_expandable_entry_until_stream_done() {
        let mut state = AppState::new("ufoo", "ucode");
        let start = |name: &str, payload: serde_json::Value| {
            Action::Host(Envelope {
                protocol: PROTOCOL.into(),
                kind: "event".into(),
                name: name.into(),
                request_id: None,
                seq: None,
                payload,
            })
        };

        dispatch(
            &mut state,
            start("thinking.start", json!({ "id": "turn-thinking" })),
        );
        dispatch(
            &mut state,
            start(
                "thinking.delta",
                json!({ "id": "turn-thinking", "text": "first " }),
            ),
        );
        dispatch(
            &mut state,
            start(
                "thinking.delta",
                json!({ "id": "turn-thinking", "text": "second" }),
            ),
        );

        assert_eq!(state.entries.len(), 1);
        let entry = state.entries.front().expect("thinking entry");
        assert_eq!(entry.kind, "thinking");
        assert_eq!(entry.text, "first second");
        assert!(!entry.expanded);

        dispatch(
            &mut state,
            Action::Key(KeyEvent::new(KeyCode::Char('o'), KeyModifiers::CONTROL)),
        );
        assert!(state.entries.front().expect("thinking entry").expanded);

        dispatch(
            &mut state,
            Action::Key(KeyEvent::new(KeyCode::Char('o'), KeyModifiers::CONTROL)),
        );
        assert!(!state.entries.front().expect("thinking entry").expanded);

        dispatch(
            &mut state,
            start(
                "stream.done",
                json!({ "id": "turn", "thinking_id": "turn-thinking" }),
            ),
        );
        assert!(state.entries.is_empty());
    }

    #[test]
    fn ctrl_o_toggles_newer_tool_group_instead_of_older_thinking_block() {
        let mut state = AppState::new("ufoo", "ucode");
        state.append_entry(ScrollbackEntry {
            id: "thinking".into(),
            kind: "thinking".into(),
            text: "reasoning".into(),
            speaker: String::new(),
            expanded: false,
            detail: String::new(),
        });
        state.append_entry(ScrollbackEntry {
            id: "tools".into(),
            kind: "tool".into(),
            text: "• Read a.js · +2 calls (Ctrl+O expand)".into(),
            speaker: String::new(),
            expanded: false,
            detail: "Read a.js\nBash pwd\nEdit a.js".into(),
        });

        dispatch(
            &mut state,
            Action::Key(KeyEvent::new(KeyCode::Char('o'), KeyModifiers::CONTROL)),
        );

        assert!(!state.entries[0].expanded);
        assert!(state.entries[1].expanded);
    }

    #[test]
    fn live_tool_group_updates_until_stream_done() {
        let mut state = AppState::new("ufoo", "ucode");
        let event = |name: &str, payload: serde_json::Value| {
            Action::Host(Envelope {
                protocol: PROTOCOL.into(),
                kind: "event".into(),
                name: name.into(),
                request_id: None,
                seq: None,
                payload,
            })
        };
        dispatch(
            &mut state,
            event(
                "tool.start",
                json!({
                    "id": "tools",
                    "summary": "• Read first.rs · +1 calls",
                    "detail": "Read first.rs\nBash second",
                    "count": 2,
                }),
            ),
        );
        dispatch(
            &mut state,
            event(
                "tool.start",
                json!({
                    "id": "tools",
                    "summary": "• Read first.rs · +4 calls",
                    "detail": "Read first.rs\nBash second\nEdit third.rs\nRead fourth.rs\nWrite fifth.rs",
                    "count": 5,
                }),
            ),
        );

        assert_eq!(state.entries.len(), 1);
        let entry = state.entries.front().expect("tool entry");
        assert_eq!(
            entry.detail,
            "Read first.rs\nBash second\nEdit third.rs\nRead fourth.rs\nWrite fifth.rs"
        );
        assert!(entry.text.ends_with("(Ctrl+O expand)"));
        assert!(!entry.expanded);

        dispatch(
            &mut state,
            event(
                "stream.delta",
                json!({ "id": "answer", "text": "Finished." }),
            ),
        );
        dispatch(
            &mut state,
            event(
                "stream.done",
                json!({ "id": "answer", "tool_group_id": "tools" }),
            ),
        );

        assert!(!state.busy);
        assert_eq!(state.entries.len(), 1);
        assert_eq!(state.entries[0].kind, "assistant");
        assert_eq!(state.entries[0].text, "Finished.");
    }

    #[test]
    fn alt_enter_in_chat_steers_without_stopping_the_current_turn() {
        let mut state = AppState::new("ufoo", "chat");
        state.busy = true;
        state.prompt.text = "preserve the fixtures".into();
        let effects = dispatch(
            &mut state,
            Action::Key(KeyEvent::new(KeyCode::Enter, KeyModifiers::ALT)),
        );
        assert!(matches!(effects.as_slice(),
            [Effect::SendCommand { name, payload, .. }] if name == "input.submit"
                && payload["force_send"] == true && payload["input_target"] == "main"
                && payload["text"] == "preserve the fixtures"
        ));
        dispatch(
            &mut state,
            Action::Host(Envelope {
                protocol: PROTOCOL.into(),
                kind: "event".into(),
                name: "stream.done".into(),
                request_id: None,
                seq: None,
                payload: json!({ "continuing": true }),
            }),
        );
        assert!(state.busy);
    }

    #[test]
    fn alt_enter_inserts_queued_prompts_after_this_step() {
        let mut state = AppState::new("ufoo", "ucode");
        dispatch(
            &mut state,
            Action::Host(Envelope {
                protocol: PROTOCOL.into(),
                kind: "event".into(),
                name: "task.queue".into(),
                request_id: None,
                seq: None,
                payload: json!({
                    "active": { "id": 1, "label": "running" },
                    "queuedCount": 3,
                    "queueDepth": 4,
                    "activeBusy": true,
                }),
            }),
        );
        assert!(state.footer.contains("queued 3 · Alt+Enter after this step"));

        let effects = dispatch(
            &mut state,
            Action::Key(KeyEvent::new(KeyCode::Enter, KeyModifiers::ALT)),
        );
        assert_eq!(state.queued_count, 0);
        assert!(effects.iter().any(|eff| matches!(
            eff,
            Effect::SendCommand { name, .. } if name == "queue.inject"
        )));
    }

    #[test]
    fn interaction_choice_supports_arrow_navigation_and_enter_confirmation() {
        let mut state = AppState::new("ufoo", "ucode");
        dispatch(
            &mut state,
            Action::Host(Envelope {
                protocol: PROTOCOL.into(),
                kind: "event".into(),
                name: "interaction.request".into(),
                request_id: None,
                seq: None,
                payload: json!({
                    "id": "ui_1",
                    "kind": "choice",
                    "prompt": "此次以哪个口径交付？",
                    "options": [
                        { "key": "api", "label": "以接口文档为准" },
                        { "key": "prd", "label": "以 PRD 为准" }
                    ]
                }),
            }),
        );
        assert_eq!(state.focus, FocusPane::Interaction);
        assert_eq!(state.interaction.as_ref().unwrap().selected_option, 0);

        dispatch(
            &mut state,
            Action::Key(KeyEvent::new(KeyCode::Down, KeyModifiers::NONE)),
        );
        assert_eq!(state.interaction.as_ref().unwrap().selected_option, 1);

        let effects = dispatch(
            &mut state,
            Action::Key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE)),
        );
        assert!(state.interaction.is_none());
        assert_eq!(state.focus, FocusPane::Input);
        assert!(effects.iter().any(|eff| matches!(
            eff,
            Effect::SendCommand { name, payload, .. }
                if name == "interaction.respond"
                    && payload["id"] == "ui_1"
                    && payload["text"] == "prd"
                    && payload["label"] == "以 PRD 为准"
        )));
    }

    #[test]
    fn settled_turn_timing_survives_status_clear_and_restores_from_snapshot_and_multi_frames() {
        let mut state = AppState::new("ufoo", "chat");
        dispatch(
            &mut state,
            Action::Host(Envelope {
                protocol: PROTOCOL.into(),
                kind: "snapshot".into(),
                name: "app.snapshot".into(),
                request_id: None,
                seq: None,
                payload: json!({
                    "status": "ready",
                    "last_turn_duration_ms": 14_000,
                    "last_turn_outcome": "completed",
                }),
            }),
        );
        assert_eq!(state.last_turn_duration_ms, Some(14_000));
        assert_eq!(state.last_turn_outcome, "completed");

        dispatch(
            &mut state,
            Action::Host(Envelope {
                protocol: PROTOCOL.into(),
                kind: "event".into(),
                name: "status.set".into(),
                request_id: None,
                seq: None,
                payload: json!({
                    "text": "cancelled",
                    "busy": false,
                    "last_turn_duration_ms": 8_200,
                    "last_turn_outcome": "cancelled",
                }),
            }),
        );
        assert_eq!(state.status, "cancelled");
        assert_eq!(state.last_turn_duration_ms, Some(8_200));
        assert_eq!(state.last_turn_outcome, "cancelled");
        // Simulating the 5s auto-reset back to ready must preserve the last-turn duration
        state.status_clear_at = Some(Instant::now() - Duration::from_secs(1));
        dispatch(&mut state, Action::Tick);
        assert_eq!(state.status, "ready");
        assert_eq!(state.last_turn_duration_ms, Some(8_200));
        assert_eq!(state.last_turn_outcome, "cancelled");

        // Multi-pane frames also retain settled turn timing
        state.multi.active = true;
        state.multi.session_id = "multi-1".into();
        dispatch(
            &mut state,
            Action::Host(Envelope {
                protocol: PROTOCOL.into(),
                kind: "event".into(),
                name: "multi.pane.frame".into(),
                request_id: None,
                seq: None,
                payload: json!({
                    "session_id": "multi-1",
                    "agent_id": "codex:1",
                    "status": "ready",
                    "busy": false,
                    "entries": [],
                    "last_turn_duration_ms": 9_500,
                    "last_turn_outcome": "completed",
                }),
            }),
        );
        let pane = state.multi.frames.get("codex:1").expect("pane frame");
        assert_eq!(pane.last_turn_duration_ms, Some(9_500));
        assert_eq!(pane.last_turn_outcome, "completed");
    }
}
