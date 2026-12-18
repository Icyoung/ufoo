//! Shared coding-agent transcript, tool/thinking presentation, input and focus chrome.
//! Used by standalone ucode and every embedded internal agent; no provider coupling.
use ansi_to_tui::IntoText;
use ratatui::layout::Rect;
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Paragraph};
use ratatui::Frame;
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

pub(crate) const UCODE_BANNER_BLUE: Color = Color::Cyan;
pub(crate) const UCODE_BANNER_META: Color = Color::Rgb(163, 171, 183);
pub(crate) const UCODE_TOOL_TEXT: Color = Color::Rgb(168, 172, 178);
pub(crate) const UCODE_ASSISTANT_TEXT: Color = Color::Rgb(112, 116, 122);
pub(crate) const UCODE_SYSTEM_TEXT: Color = Color::Rgb(138, 142, 148);
pub(crate) fn pane_border_style(focused: bool) -> Style {
    if focused {
        Style::default()
            .fg(Color::Cyan)
            .add_modifier(Modifier::BOLD)
    } else {
        Style::default().fg(Color::DarkGray)
    }
}

/// One cell of horizontal space inside each border, shared by logs and inputs.
pub(crate) fn pane_content_area(inner: Rect) -> Rect {
    let padding = if inner.width > 2 { 1 } else { 0 };
    Rect {
        x: inner.x.saturating_add(padding),
        width: inner.width.saturating_sub(padding * 2),
        ..inner
    }
}

pub(crate) fn strip_ansi_codes(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == 0x1b {
            i += 1;
            if i < bytes.len() && bytes[i] == b'[' {
                i += 1;
                while i < bytes.len() {
                    let b = bytes[i];
                    i += 1;
                    if (b'@'..=b'~').contains(&b) {
                        break;
                    }
                }
            }
            continue;
        }
        let ch = input[i..].chars().next().unwrap_or('\u{fffd}');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

pub(crate) fn is_speaker_stream_entry(entry: &crate::model::ScrollbackEntry) -> bool {
    // Nearly all chat rows zebra; keep tools dim/unstriped so collapsed
    // tool dumps don't dominate the stripe rhythm. Banners are preformatted
    // presentation content, and thinking is a transient mutable log block.
    !matches!(
        entry.kind.as_str(),
        "tool" | "spacer" | "banner" | "thinking"
    )
}

pub(crate) fn wrap_entry_visual_lines(
    body: &str,
    first_prefix: &str,
    continuation_prefix: &str,
    content_width: usize,
    word_wrap: bool,
) -> Vec<String> {
    let mut out = Vec::new();
    for (line_idx, line) in body.lines().enumerate() {
        let mut prefix = if line_idx == 0 {
            first_prefix
        } else {
            continuation_prefix
        };
        let mut rest = line;
        if rest.is_empty() {
            out.push(prefix.to_string());
            continue;
        }
        while !rest.is_empty() {
            let available = content_width.saturating_sub(prefix.width()).max(1);
            let mut used = 0usize;
            let mut cut = rest.len();
            for (idx, ch) in rest.char_indices() {
                let w = ch.width().unwrap_or(1);
                if used + w > available && used > 0 {
                    cut = idx;
                    break;
                }
                used += w;
                cut = idx + ch.len_utf8();
            }
            if word_wrap && cut < rest.len() {
                // CJK permits a break between characters. Only move a whole
                // Latin word when the width boundary actually splits it;
                // choosing any earlier space leaves mixed-language rows half empty.
                let word_char = |ch: char| ch.is_ascii_alphanumeric() || "_-'".contains(ch);
                if rest[..cut].chars().next_back().is_some_and(word_char)
                    && rest[cut..].chars().next().is_some_and(word_char)
                {
                    let boundary = rest[..cut]
                        .char_indices()
                        .rev()
                        .find(|(_, ch)| !word_char(*ch))
                        .map(|(idx, ch)| idx + ch.len_utf8())
                        .unwrap_or(0);
                    if boundary > 0 {
                        cut = boundary;
                    }
                }
            }
            let (chunk, next) = rest.split_at(cut);
            let chunk = if word_wrap { chunk.trim_end() } else { chunk };
            out.push(format!("{prefix}{chunk}"));
            rest = if word_wrap { next.trim_start() } else { next };
            prefix = continuation_prefix;
            if cut == 0 {
                break;
            }
        }
    }
    out
}

fn wrap_styled_entry_lines(
    raw: &str,
    first_prefix: &str,
    continuation: &str,
    content_width: usize,
    word_wrap: bool,
    kind_style: Style,
    semantic_color: bool,
    pad: &str,
) -> Option<Vec<Line<'static>>> {
    let parsed = raw.into_text().ok()?;
    let mut plain = String::new();
    let mut styles = Vec::new();
    for line in parsed.lines {
        for span in line.spans {
            let start = plain.len();
            plain.push_str(&span.content);
            let style = if semantic_color {
                span.style.patch(kind_style)
            } else {
                kind_style.patch(span.style)
            };
            styles.push((start, plain.len(), style));
        }
    }
    let mut offset = 0;
    let mut out = Vec::new();
    for (index, visual) in
        wrap_entry_visual_lines(&plain, first_prefix, continuation, content_width, word_wrap)
            .into_iter()
            .enumerate()
    {
        let prefix = if index == 0 {
            first_prefix
        } else {
            continuation
        };
        let chunk = visual.strip_prefix(prefix).unwrap_or(&visual);
        let start = offset + plain[offset..].find(chunk).unwrap_or(0);
        let end = start + chunk.len();
        let mut spans = vec![
            Span::raw(pad.to_string()),
            Span::styled(prefix.to_string(), kind_style),
        ];
        for (from, to, style) in &styles {
            let left = start.max(*from);
            let right = end.min(*to);
            if left < right {
                spans.push(Span::styled(plain[left..right].to_string(), *style));
            }
        }
        out.push(Line::from(spans));
        offset = end;
    }
    Some(out)
}

pub(crate) fn truncate_single_visual_line(text: &str, content_width: usize) -> String {
    let single_line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if single_line.width() <= content_width {
        return single_line;
    }
    if content_width <= 3 {
        return ".".repeat(content_width);
    }

    let target = content_width - 3;
    let mut out = String::new();
    let mut used = 0usize;
    for ch in single_line.chars() {
        let width = ch.width().unwrap_or(1);
        if used + width > target {
            break;
        }
        out.push(ch);
        used += width;
    }
    out.push_str("...");
    out
}

pub(crate) fn tool_tree_line(
    raw: &str,
    branch: &str,
    omitted: bool,
    hint: &str,
    content_width: usize,
    style: Style,
    pad: &str,
) -> Line<'static> {
    let clean = raw.trim().strip_prefix("• ").unwrap_or(raw.trim());
    let omission = if omitted { "... " } else { "" };
    let decorated = format!("{branch}{omission}{clean}{hint}");
    let truncated = truncate_single_visual_line(&decorated, content_width);
    let mut spans = vec![Span::raw(pad.to_string())];
    let rest = truncated.strip_prefix(branch).unwrap_or(truncated.as_str());
    spans.push(Span::styled(branch.to_string(), style));
    let rest = if omitted {
        if let Some(value) = rest.strip_prefix("... ") {
            spans.push(Span::styled("... ".to_string(), style));
            value
        } else {
            rest
        }
    } else {
        rest
    };
    let (action, command) = rest.split_once(' ').unwrap_or((rest, ""));
    spans.push(Span::styled(
        action.to_string(),
        style.add_modifier(Modifier::BOLD),
    ));
    if !command.is_empty() {
        spans.push(Span::styled(format!(" {command}"), style));
    }
    Line::from(spans)
}

pub(crate) fn collapsed_tool_tree_rows<'a>(lines: &'a [&'a str]) -> Vec<(&'a str, bool)> {
    match lines.len() {
        0 => Vec::new(),
        1..=3 => lines.iter().map(|line| (*line, false)).collect(),
        count => vec![
            (lines[0], false),
            (lines[count - 2], true),
            (lines[count - 1], false),
        ],
    }
}

pub(crate) fn compact_assistant_paragraphs(text: &str) -> String {
    let mut lines = Vec::new();
    let mut fence: Option<(char, usize)> = None;
    let mut blank = false;
    for line in text.lines() {
        let trimmed = line.trim();
        let marker = trimmed.chars().next().unwrap_or(' ');
        let count = trimmed.chars().take_while(|ch| *ch == marker).count();
        let in_code = fence.is_some();
        if marker == '`' || marker == '~' {
            if let Some((open_marker, open_count)) = fence {
                if marker == open_marker
                    && count >= open_count
                    && trimmed[count..].trim().is_empty()
                {
                    fence = None;
                }
            } else if count >= 3 {
                fence = Some((marker, count));
            }
        }
        if !in_code && trimmed.is_empty() {
            if blank || lines.is_empty() {
                continue;
            }
            blank = true;
        } else {
            blank = false;
        }
        lines.push(line);
    }
    // The renderer supplies the inter-message gap itself.
    if fence.is_none() {
        while lines.last().is_some_and(|line| line.trim().is_empty()) {
            lines.pop();
        }
    }
    lines.join("\n")
}

pub(crate) fn build_transcript_lines(
    entries: &std::collections::VecDeque<crate::model::ScrollbackEntry>,
    width: usize,
    inline_padding: bool,
) -> Vec<Line<'static>> {
    build_transcript_lines_with_text_color(entries, width, inline_padding, None)
}

/// Focused dashboard bodies use the terminal's default foreground so both dark
/// and light themes remain readable. Semantic tool / thinking / error colors
/// and standalone ucode's existing palette are preserved.
pub(crate) fn build_transcript_lines_with_text_color(
    entries: &std::collections::VecDeque<crate::model::ScrollbackEntry>,
    width: usize,
    inline_padding: bool,
    text_color: Option<Color>,
) -> Vec<Line<'static>> {
    let mut out = Vec::new();
    // Chat padding belongs to the pane, so semantic rows cannot add it twice.
    let pad = if inline_padding { " " } else { "" };
    for (entry_idx, entry) in entries.iter().enumerate() {
        // Transcript entries are content, not layout boundaries. Markdown
        // renderers commonly emit one entry per visual row (tables, lists,
        // code blocks), so inserting a gap between every entry corrupts the
        // original layout. Callers that need vertical space send an explicit
        // spacer entry instead.
        if entry.kind == "turn_meta" {
            continue;
        }
        if entry.kind == "spacer" {
            out.push(Line::from(""));
            continue;
        }
        let append_block_gap = entry.kind != "banner"
            && entries
                .get(entry_idx + 1)
                .is_none_or(|next| next.kind != "spacer");
        let mut body = entry.text.clone();
        if entry.kind == "assistant" {
            body = compact_assistant_paragraphs(&body);
        }

        // Host already echoes user lines as "› …" / "> …". Strip that and
        // paint a single Grok-style ❯ so we don't get "❯ ›" / "> >".
        if entry.kind == "user" {
            let trimmed = body.trim_start();
            for needle in ["❯ ", "› ", "> ", "❯", "›", ">"] {
                if let Some(rest) = trimmed.strip_prefix(needle) {
                    body = rest.to_string();
                    break;
                }
            }
        }

        let speaker_stream = is_speaker_stream_entry(entry);
        // Markdown chalk (bold→whiteBright) punched random white holes into
        // solid-colored semantic rows. Strip it before applying role colors.
        if (speaker_stream && entry.kind != "assistant" || entry.kind == "thinking")
            && body.contains('\u{1b}')
        {
            body = strip_ansi_codes(&body);
        }

        let (prefix, kind_style) = match entry.kind.as_str() {
            "user" => (
                if entry.speaker.is_empty() {
                    "❯ ".to_string()
                } else {
                    format!("❯ {} · ", entry.speaker)
                },
                Style::default().fg(Color::Cyan),
            ),
            "error" => (
                if entry.speaker.is_empty() {
                    String::new()
                } else {
                    format!("{} · ", entry.speaker)
                },
                Style::default().fg(Color::Red),
            ),
            "tool" => (String::new(), Style::default().fg(UCODE_TOOL_TEXT)),
            "banner" => (String::new(), Style::default()),
            "thinking" => (
                "Thinking · ".to_string(),
                Style::default().fg(Color::Rgb(121, 142, 164)),
            ),
            "assistant" => (
                if entry.speaker.is_empty() {
                    "• ".to_string()
                } else {
                    format!("• {} · ", entry.speaker)
                },
                Style::default().fg(text_color.unwrap_or(UCODE_ASSISTANT_TEXT)),
            ),
            "bus" | "agent" | "report" | "success" | "system" | "meta" => (
                if entry.speaker.is_empty() {
                    String::new()
                } else {
                    format!("{} · ", entry.speaker)
                },
                match entry.kind.as_str() {
                    "bus" => Style::default().fg(Color::Yellow),
                    "success" => Style::default().fg(Color::Green),
                    "system" | "meta" => {
                        Style::default().fg(text_color.unwrap_or(UCODE_SYSTEM_TEXT))
                    }
                    _ => Style::default().fg(text_color.unwrap_or(UCODE_ASSISTANT_TEXT)),
                },
            ),
            _ => (
                if entry.speaker.is_empty() {
                    String::new()
                } else {
                    format!("{} · ", entry.speaker)
                },
                Style::default().fg(text_color.unwrap_or(UCODE_ASSISTANT_TEXT)),
            ),
        };
        let content_width = width.saturating_sub(pad.width()).max(1);
        if entry.kind == "thinking" {
            let continuation = " ".repeat(prefix.width());
            let mut lines =
                wrap_entry_visual_lines(&body, &prefix, &continuation, content_width, false);
            if !entry.expanded && lines.len() > 4 {
                let gutter = "  ";
                lines = wrap_entry_visual_lines(&body, gutter, gutter, content_width, false);
                if lines.len() > 4 {
                    lines = lines.split_off(lines.len() - 4);
                }
                if let Some(first) = lines.first_mut() {
                    let content = first
                        .strip_prefix(gutter)
                        .unwrap_or(first.as_str())
                        .to_string();
                    *first = format!("… {content}");
                }
            }
            for line in lines {
                out.push(Line::from(vec![
                    Span::raw(pad.to_string()),
                    Span::styled(line, kind_style),
                ]));
            }
            if append_block_gap {
                out.push(Line::from(""));
            }
            continue;
        }
        if entry.kind == "banner" {
            let has_body = !body.is_empty();
            let mut spans = vec![Span::raw(pad.to_string())];
            if has_body {
                spans.push(Span::styled(body, Style::default().fg(UCODE_BANNER_BLUE)));
            }
            if !entry.detail.is_empty() {
                if has_body {
                    spans.push(Span::raw("  "));
                }
                spans.push(Span::styled(
                    entry.detail.clone(),
                    Style::default().fg(UCODE_BANNER_META),
                ));
            }
            if has_body || !entry.detail.is_empty() {
                out.push(Line::from(spans));
            }
            continue;
        }
        if entry.kind == "tool" && !entry.detail.is_empty() {
            let detail_lines: Vec<&str> = entry
                .detail
                .lines()
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .collect();
            if detail_lines.len() >= 2 {
                let visible = if entry.expanded {
                    detail_lines.iter().map(|line| (*line, false)).collect()
                } else {
                    collapsed_tool_tree_rows(&detail_lines)
                };
                let visible_len = visible.len();
                for (index, (line, omitted)) in visible.into_iter().enumerate() {
                    let branch = if index == 0 {
                        ""
                    } else if index + 1 == visible_len {
                        "└─ "
                    } else {
                        "├─ "
                    };
                    let hint = if !entry.expanded && index == 0 {
                        " (Ctrl+O expand)"
                    } else {
                        ""
                    };
                    out.push(tool_tree_line(
                        line,
                        branch,
                        omitted,
                        hint,
                        content_width,
                        kind_style,
                        pad,
                    ));
                }
                if append_block_gap {
                    out.push(Line::from(""));
                }
                continue;
            }
        }
        if entry.kind == "tool" && !entry.expanded {
            let line = truncate_single_visual_line(&body, content_width);
            let mut spans = vec![Span::raw(pad.to_string())];
            if let Some(rest) = line.strip_prefix("• ") {
                let (action, command) = rest.split_once(' ').unwrap_or((rest, ""));
                spans.push(Span::styled("• ", kind_style));
                spans.push(Span::styled(
                    action.to_string(),
                    kind_style.add_modifier(Modifier::BOLD),
                ));
                if !command.is_empty() {
                    spans.push(Span::styled(format!(" {command}"), kind_style));
                }
            } else {
                spans.push(Span::styled(line, kind_style));
            }
            out.push(Line::from(spans));
            if append_block_gap {
                out.push(Line::from(""));
            }
            continue;
        }
        // Follow-up rows align with the speaker name, after any role marker.
        let continuation_width = if entry.speaker.is_empty() {
            prefix.width()
        } else if matches!(entry.kind.as_str(), "user" | "assistant") {
            2
        } else {
            0
        };
        let continuation = " ".repeat(continuation_width);
        let mut fence: Option<(char, usize)> = None;
        for (line_idx, line) in body.lines().enumerate() {
            let layout_line = strip_ansi_codes(line);
            let trimmed = layout_line.trim();
            let marker = trimmed.chars().next().unwrap_or(' ');
            let marker_count = trimmed.chars().take_while(|ch| *ch == marker).count();
            let in_code = fence.is_some();
            let fence_line = matches!(marker, '`' | '~') && marker_count >= 3;
            if fence_line {
                if let Some((open_marker, open_count)) = fence {
                    if marker == open_marker
                        && marker_count >= open_count
                        && trimmed[marker_count..].trim().is_empty()
                    {
                        fence = None;
                    }
                } else {
                    fence = Some((marker, marker_count));
                }
            }
            if line.is_empty() {
                out.push(Line::from(""));
                continue;
            }
            let word_wrap = matches!(entry.kind.as_str(), "user" | "assistant")
                && !in_code
                && !fence_line
                && !layout_line.starts_with("    ")
                && !layout_line.starts_with('\t')
                && !trimmed.starts_with('|')
                && !trimmed.starts_with('│');
            let first_prefix = if line_idx == 0 {
                prefix.as_str()
            } else {
                continuation.as_str()
            };
            if line.contains('\u{1b}') {
                if let Some(lines) = wrap_styled_entry_lines(
                    line,
                    first_prefix,
                    &continuation,
                    content_width,
                    word_wrap,
                    kind_style,
                    speaker_stream,
                    pad,
                ) {
                    out.extend(lines);
                    continue;
                }
            }
            for visual_line in
                wrap_entry_visual_lines(line, first_prefix, &continuation, content_width, word_wrap)
            {
                out.push(Line::from(vec![
                    Span::raw(pad.to_string()),
                    Span::styled(visual_line, kind_style),
                ]));
            }
        }
        if append_block_gap {
            out.push(Line::from(""));
        }
    }
    out
}

pub(crate) fn draw_input(
    frame: &mut Frame,
    area: Rect,
    prompt: &crate::model::PromptState,
    title: String,
    border_style: Style,
    show_caret: bool,
    padded: bool,
) -> Option<(u16, u16)> {
    let block = Block::default()
        .title(Span::styled(format!("{} ", title.trim_end()), border_style))
        .borders(Borders::ALL)
        .border_style(border_style);
    let inner = if padded {
        pane_content_area(block.inner(area))
    } else {
        block.inner(area)
    };
    frame.render_widget(block, area);
    if inner.width == 0 || inner.height == 0 {
        return None;
    }
    let inner_w = inner.width.max(1) as usize;

    // Soft-wrap draft into visual rows and map the caret onto them.
    let chars: Vec<char> = prompt.text.chars().collect();
    let mut visual_rows: Vec<String> = Vec::new();
    let mut caret_row = 0usize;
    let mut caret_col = 0usize;
    let mut row = String::new();
    let mut row_w = 0usize;

    if chars.is_empty() {
        visual_rows.push(String::new());
    } else {
        for (i, ch) in chars.iter().enumerate() {
            if i == prompt.cursor {
                caret_row = visual_rows.len();
                caret_col = row_w;
            }
            if *ch == '\n' {
                visual_rows.push(std::mem::take(&mut row));
                row_w = 0;
                continue;
            }
            let cw = ch.width().unwrap_or(1);
            if row_w + cw > inner_w && !row.is_empty() {
                visual_rows.push(std::mem::take(&mut row));
                row_w = 0;
            }
            row.push(*ch);
            row_w += cw;
        }
        if prompt.cursor >= chars.len() {
            caret_row = visual_rows.len();
            caret_col = row_w;
        }
        visual_rows.push(row);
    }

    let max_rows = inner.height.max(1) as usize;
    let start_row = caret_row.saturating_add(1).saturating_sub(max_rows);
    let visible: Vec<Line> = visual_rows
        .iter()
        .enumerate()
        .skip(start_row)
        .take(max_rows)
        .map(|(row_idx, text)| {
            if show_caret && row_idx == caret_row {
                let mut spans = Vec::new();
                let mut w = 0usize;
                let mut placed = false;
                for ch in text.chars() {
                    let cw = ch.width().unwrap_or(1);
                    if !placed && w == caret_col {
                        spans.push(Span::styled(
                            ch.to_string(),
                            Style::default().fg(Color::Black).bg(Color::White),
                        ));
                        placed = true;
                    } else {
                        spans.push(Span::raw(ch.to_string()));
                    }
                    w += cw;
                }
                if !placed {
                    spans.push(Span::styled(
                        " ",
                        Style::default().fg(Color::Black).bg(Color::White),
                    ));
                }
                Line::from(spans)
            } else {
                Line::from(text.clone())
            }
        })
        .collect();

    frame.render_widget(Paragraph::new(visible), inner);

    if !show_caret {
        return None;
    }
    let vis_row = caret_row.saturating_sub(start_row) as u16;
    let col = (caret_col as u16).min(inner.width.saturating_sub(1));
    let x = inner.x.saturating_add(col);
    let y = inner
        .y
        .saturating_add(vis_row.min(inner.height.saturating_sub(1)));
    // Keep IME preedit inside the prompt inner area — never past status/footer.
    let max_x = inner.x.saturating_add(inner.width.saturating_sub(1));
    let max_y = inner.y.saturating_add(inner.height.saturating_sub(1));
    Some((x.min(max_x), y.min(max_y)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mixed_cjk_prose_does_not_wrap_at_an_unrelated_english_space() {
        let text = "先检查 Sonarr 当前状态并确认其他剧集未被更改。";
        for width in [22, 26, 30, 22] {
            let lines = wrap_entry_visual_lines(text, "• ", "  ", width, true);
            assert!(lines[0].width() >= width - 1, "{lines:?}");
            assert!(lines.iter().all(|line| line.width() <= width));
        }
        let lines = wrap_entry_visual_lines("one two longerword end", "", "", 10, true);
        assert_eq!(lines, ["one two", "longerword", "end"]);
    }

    #[test]
    fn markdown_styles_survive_wrapping_and_keep_semantic_text_color() {
        let raw = "先检查 \x1b[1;97mSonarr 当前状态\x1b[0m并确认正常。";
        for width in [16, 24, 16] {
            let lines = wrap_styled_entry_lines(
                raw,
                "• ",
                "  ",
                width,
                true,
                Style::default().fg(UCODE_ASSISTANT_TEXT),
                true,
                "",
            )
            .unwrap();
            assert!(lines.iter().all(|line| line.width() <= width));
            assert!(lines.iter().flat_map(|line| &line.spans).any(|span| span
                .style
                .add_modifier
                .contains(Modifier::BOLD)
                && span.content.contains("Sonarr")));
            assert!(lines
                .iter()
                .flat_map(|line| &line.spans)
                .skip(1)
                .filter(|span| !span.content.is_empty())
                .all(|span| span.style.fg == Some(UCODE_ASSISTANT_TEXT)));
        }
    }
}
