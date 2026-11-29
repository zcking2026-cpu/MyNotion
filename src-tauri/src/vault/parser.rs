use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::LazyLock;

static TASK_LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.+)$").expect("valid task regex"));

static INLINE_TAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|\s)#([\p{L}_][\p{L}\p{N}_\-/]*)").expect("valid inline tag regex")
});

static MD_LINK_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"!?\[([^\]]*)\]\([^)]*\)").expect("valid md link regex"));

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedHeading {
    pub level: u8,
    pub text: String,
    pub slug: String,
    pub line: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedWikilink {
    pub target: String,
    pub section: Option<String>,
    pub alias: Option<String>,
    pub raw: String,
    pub line: usize,
    pub context_line: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedTask {
    pub text: String,
    pub checked: bool,
    pub line: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedNoteMeta {
    pub rel_path: String,
    pub title: String,
    pub icon: Option<String>,
    pub frontmatter_json: String,
    pub tags: Vec<String>,
    pub headings: Vec<ParsedHeading>,
    pub wikilinks: Vec<ParsedWikilink>,
    pub tasks: Vec<ParsedTask>,
    pub plain_text: String,
}

/// Normalize a wikilink target string (`\` -> `/`, trimmed, without trailing `.md`).
pub fn normalize_wikilink_target(raw_target: &str) -> String {
    let normalized = raw_target.trim().replace('\\', "/");
    let trimmed = normalized.trim_start_matches("./");
    if let Some(stripped) = strip_md_extension_ci(trimmed) {
        stripped.to_string()
    } else {
        trimmed.to_string()
    }
}

fn strip_md_extension_ci(path: &str) -> Option<&str> {
    if path.len() > 3 && path[path.len() - 3..].eq_ignore_ascii_case(".md") {
        Some(&path[..path.len() - 3])
    } else {
        None
    }
}

/// Extract structured metadata, frontmatter JSON, headings, tags, wikilinks, tasks,
/// and FTS5-friendly plain text from a Markdown note.
///
/// Title resolution priority:
/// 1. YAML Frontmatter `title` (non-empty string)
/// 2. First `# H1` heading outside fenced code blocks
/// 3. Filename stem derived from `rel_path`
pub fn extract_note_meta(rel_path: &str, raw: &str) -> ParsedNoteMeta {
    let norm_rel_path = rel_path.replace('\\', "/");
    let (fm_raw, body, body_start_line) = split_frontmatter(raw);
    let fm_value = fm_raw
        .map(parse_yaml_frontmatter_to_json)
        .unwrap_or_else(|| serde_json::Value::Object(serde_json::Map::new()));

    let fm_obj = fm_value.as_object();
    let fm_title = fm_obj
        .and_then(|obj| obj.get("title"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let icon = fm_obj
        .and_then(|obj| obj.get("icon"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let frontmatter_json =
        serde_json::to_string(&fm_value).unwrap_or_else(|_| "{}".to_string());

    let mut tags = Vec::new();
    let mut seen_tags_lower = HashSet::new();
    if let Some(tags_val) = fm_obj.and_then(|obj| obj.get("tags")) {
        collect_frontmatter_tags(tags_val, &mut tags, &mut seen_tags_lower);
    }

    let mut headings = Vec::new();
    let mut slug_counts: HashMap<String, usize> = HashMap::new();
    let mut wikilinks = Vec::new();
    let mut tasks = Vec::new();
    let mut plain_lines = Vec::new();
    let mut first_h1: Option<String> = None;

    let mut fence: Option<(char, usize)> = None;
    let mut in_math_block = false;

    for (idx, raw_line) in body.lines().enumerate() {
        let line_no = body_start_line + idx;
        let line = raw_line.trim_end_matches('\r');
        let trimmed = line.trim();

        if let Some((f_char, f_len)) = fence {
            if is_closing_fence(trimmed, f_char, f_len) {
                fence = None;
            } else if !trimmed.is_empty() {
                plain_lines.push(trimmed.to_string());
            }
            continue;
        }

        if let Some((f_char, f_len)) = detect_opening_fence(trimmed) {
            fence = Some((f_char, f_len));
            continue;
        }

        if trimmed == "$$" {
            in_math_block = !in_math_block;
            continue;
        }
        if in_math_block {
            if !trimmed.is_empty() {
                plain_lines.push(trimmed.to_string());
            }
            continue;
        }

        if let Some((level, heading_text)) = parse_atx_heading(trimmed) {
            if level == 1 && first_h1.is_none() {
                first_h1 = Some(heading_text.clone());
            }
            let base_slug = slugify_heading(&heading_text);
            let count = slug_counts.entry(base_slug.clone()).or_insert(0);
            let slug = if *count == 0 {
                base_slug
            } else {
                format!("{base_slug}-{}", *count)
            };
            *count += 1;

            headings.push(ParsedHeading {
                level,
                text: heading_text.clone(),
                slug,
                line: line_no,
            });
            plain_lines.push(heading_text);
            continue;
        }

        if let Some(caps) = TASK_LINE_RE.captures(line) {
            let marker = &caps[1];
            let task_text = caps[2].trim().to_string();
            tasks.push(ParsedTask {
                text: task_text,
                checked: marker.eq_ignore_ascii_case("x"),
                line: line_no,
            });
        }

        let code_masked = mask_inline_code_spans(line);

        extract_line_wikilinks(&code_masked, line, line_no, &mut wikilinks);

        let without_md_links = MD_LINK_RE.replace_all(&code_masked, "$1");
        for caps in INLINE_TAG_RE.captures_iter(&without_md_links) {
            let tag = caps[1].trim_end_matches('/').to_string();
            push_unique_tag(tag, &mut tags, &mut seen_tags_lower);
        }

        let plain = clean_markdown_line_for_fts(line);
        if !plain.is_empty() {
            plain_lines.push(plain);
        }
    }

    let title = fm_title
        .or(first_h1)
        .unwrap_or_else(|| filename_stem(&norm_rel_path));

    ParsedNoteMeta {
        rel_path: norm_rel_path,
        title,
        icon,
        frontmatter_json,
        tags,
        headings,
        wikilinks,
        tasks,
        plain_text: plain_lines.join("\n"),
    }
}

fn filename_stem(rel_path: &str) -> String {
    Path::new(rel_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("Untitled")
        .to_string()
}

fn split_frontmatter(raw: &str) -> (Option<&str>, &str, usize) {
    let input = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    let mut offset = 0usize;
    let mut lines = input.split('\n');

    let Some(first_raw) = lines.next() else {
        return (None, input, 1);
    };
    let first_trimmed = first_raw.trim_end_matches('\r').trim_end();
    if first_trimmed != "---" {
        return (None, input, 1);
    }
    offset += first_raw.len() + 1;
    let fm_start = offset;
    if fm_start > input.len() {
        return (None, input, 1);
    }

    for (line_idx, raw_line) in (1usize..).zip(lines) {
        let trimmed = raw_line.trim_end_matches('\r').trim_end();
        if trimmed == "---" || trimmed == "..." {
            let fm_end = offset.saturating_sub(1).max(fm_start);
            let fm_slice = &input[fm_start..fm_end];
            let body_start = (offset + raw_line.len() + 1).min(input.len());
            return (Some(fm_slice), &input[body_start..], line_idx + 2);
        }
        offset += raw_line.len() + 1;
    }

    (None, input, 1)
}

#[allow(deprecated)]
fn parse_yaml_frontmatter_to_json(fm_raw: &str) -> serde_json::Value {
    if fm_raw.trim().is_empty() {
        return serde_json::Value::Object(serde_json::Map::new());
    }
    match serde_yml::from_str::<serde_json::Value>(fm_raw) {
        Ok(serde_json::Value::Object(map)) => serde_json::Value::Object(map),
        _ => serde_json::Value::Object(serde_json::Map::new()),
    }
}

fn collect_frontmatter_tags(
    val: &serde_json::Value,
    out: &mut Vec<String>,
    seen_lower: &mut HashSet<String>,
) {
    match val {
        serde_json::Value::Array(items) => {
            for item in items {
                if let Some(s) = item.as_str() {
                    let clean = s.trim().trim_start_matches('#').trim();
                    if !clean.is_empty() {
                        push_unique_tag(clean.to_string(), out, seen_lower);
                    }
                }
            }
        }
        serde_json::Value::String(s) => {
            for part in s.split([',', ' ']) {
                let clean = part.trim().trim_start_matches('#').trim();
                if !clean.is_empty() {
                    push_unique_tag(clean.to_string(), out, seen_lower);
                }
            }
        }
        _ => {}
    }
}

fn push_unique_tag(tag: String, out: &mut Vec<String>, seen_lower: &mut HashSet<String>) {
    if tag.is_empty() {
        return;
    }
    if seen_lower.insert(tag.to_lowercase()) {
        out.push(tag);
    }
}

pub(crate) fn detect_opening_fence(trimmed: &str) -> Option<(char, usize)> {
    let first = trimmed.chars().next()?;
    if first != '`' && first != '~' {
        return None;
    }
    let count = trimmed.chars().take_while(|&c| c == first).count();
    if count < 3 {
        return None;
    }
    // CommonMark: backtick info strings cannot contain backticks.
    if first == '`' && trimmed[count..].contains('`') {
        return None;
    }
    Some((first, count))
}

pub(crate) fn is_closing_fence(trimmed: &str, fence_char: char, min_len: usize) -> bool {
    let count = trimmed.chars().take_while(|&c| c == fence_char).count();
    count >= min_len && trimmed[count..].trim().is_empty()
}

fn parse_atx_heading(trimmed: &str) -> Option<(u8, String)> {
    let hashes = trimmed.chars().take_while(|&c| c == '#').count();
    if hashes == 0 || hashes > 6 {
        return None;
    }
    let rest = &trimmed[hashes..];
    if !rest.is_empty() && !rest.starts_with([' ', '\t']) {
        return None;
    }
    let mut content = rest.trim();
    if let Some(pos) = content.rfind(|c: char| c != '#') {
        let trailing = &content[pos + content[pos..].chars().next().map_or(0, char::len_utf8)..];
        if trailing.chars().all(|c| c == '#') && content[..=pos].ends_with([' ', '\t']) {
            content = content[..=pos].trim_end();
        }
    } else if content.chars().all(|c| c == '#') {
        content = "";
    }
    if content.is_empty() {
        return None;
    }
    Some((hashes as u8, content.to_string()))
}

fn slugify_heading(text: &str) -> String {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in text.trim().chars() {
        if ch.is_alphanumeric() {
            for lower in ch.to_lowercase() {
                slug.push(lower);
            }
            prev_dash = false;
        } else if (ch.is_whitespace() || ch == '-' || ch == '_') && !prev_dash && !slug.is_empty()
        {
            slug.push('-');
            prev_dash = true;
        }
    }
    let trimmed = slug.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "heading".to_string()
    } else {
        trimmed
    }
}

/// Replace inline code spans (`` `...` ``, `` ``...`` ``) with spaces so wikilinks
/// and `#tags` inside literal code are ignored without shifting surrounding word boundaries.
pub(crate) fn mask_inline_code_spans(line: &str) -> String {
    let bytes = line.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut i = 0usize;

    while i < bytes.len() {
        if bytes[i] == b'`' {
            let tick_start = i;
            while i < bytes.len() && bytes[i] == b'`' {
                i += 1;
            }
            let tick_len = i - tick_start;
            if let Some(close_pos) = find_closing_ticks(bytes, i, tick_len) {
                let total_len = close_pos + tick_len - tick_start;
                for _ in 0..total_len {
                    out.push(' ');
                }
                i = close_pos + tick_len;
                continue;
            }
            for _ in 0..tick_len {
                out.push('`');
            }
            continue;
        }

        let ch = line[i..].chars().next().expect("valid utf8 boundary");
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn find_closing_ticks(bytes: &[u8], mut pos: usize, target_len: usize) -> Option<usize> {
    while pos < bytes.len() {
        if bytes[pos] == b'`' {
            let start = pos;
            while pos < bytes.len() && bytes[pos] == b'`' {
                pos += 1;
            }
            if pos - start == target_len {
                return Some(start);
            }
        } else {
            pos += 1;
        }
    }
    None
}

fn extract_line_wikilinks(
    masked_line: &str,
    original_line: &str,
    line_no: usize,
    out: &mut Vec<ParsedWikilink>,
) {
    let mut search_from = 0usize;
    while let Some(rel_start) = masked_line[search_from..].find("[[") {
        let start = search_from + rel_start;
        // Skip Obsidian-style embedded wikilink `![[...]]`.
        if start > 0 && masked_line.as_bytes()[start - 1] == b'!' {
            search_from = start + 2;
            continue;
        }
        let inner_start = start + 2;
        let Some(rel_end) = masked_line[inner_start..].find("]]") else {
            break;
        };
        let end = inner_start + rel_end;
        let inner = &masked_line[inner_start..end];

        if !inner.is_empty() && !inner.contains('[') && !inner.contains(']') {
            let (left, alias) = match inner.split_once('|') {
                Some((l, r)) => {
                    let trimmed_alias = r.trim();
                    (
                        l,
                        if trimmed_alias.is_empty() {
                            None
                        } else {
                            Some(trimmed_alias.to_string())
                        },
                    )
                }
                None => (inner, None),
            };

            let (raw_target, section) = match left.split_once('#') {
                Some((t, s)) => {
                    let trimmed_sec = s.trim();
                    (
                        t,
                        if trimmed_sec.is_empty() {
                            None
                        } else {
                            Some(trimmed_sec.to_string())
                        },
                    )
                }
                None => (left, None),
            };

            let target = normalize_wikilink_target(raw_target);
            if !target.is_empty() {
                out.push(ParsedWikilink {
                    target,
                    section,
                    alias,
                    raw: original_line[start..end + 2].to_string(),
                    line: line_no,
                    context_line: original_line.trim().to_string(),
                });
            }
        }

        search_from = end + 2;
    }
}

fn clean_markdown_line_for_fts(line: &str) -> String {
    let trimmed = line.trim();
    if trimmed.is_empty()
        || trimmed == "---"
        || trimmed == "***"
        || trimmed == "___"
        || trimmed.starts_with(":::")
        || trimmed == "<details>"
        || trimmed == "</details>"
    {
        return String::new();
    }

    let without_task = if let Some(caps) = TASK_LINE_RE.captures(trimmed) {
        caps[2].to_string()
    } else {
        trimmed.to_string()
    };

    let without_links = MD_LINK_RE.replace_all(&without_task, "$1");
    let mut result = String::with_capacity(without_links.len());
    let mut rest = without_links.as_ref();
    while let Some(start) = rest.find("[[") {
        result.push_str(&rest[..start]);
        if let Some(end) = rest[start + 2..].find("]]") {
            let inner = &rest[start + 2..start + 2 + end];
            match inner.split_once('|') {
                Some((t, a)) => {
                    result.push_str(a.trim());
                    result.push(' ');
                    result.push_str(t.trim());
                }
                None => result.push_str(inner.trim()),
            }
            rest = &rest[start + 2 + end + 2..];
        } else {
            result.push_str("[[");
            rest = &rest[start + 2..];
        }
    }
    result.push_str(rest);

    result
        .trim_start_matches(['>', '-', '*', ' '])
        .trim()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_extract_note_meta_title_fallback_and_wikilinks_and_tasks() {
        // 1. Frontmatter title wins over # H1
        let md_fm = r#"---
title: "HTTP/2 vs gRPC: Bench?"
icon: "🚀"
tags:
  - networking
  - Rust
status: Todo
---

# Ignored H1 Title

## Architecture Overview

See [[target]] and [[dir/note|Alias]] for details. Also #backend inline tag.

- [ ] Benchmark streaming
- [x] Document endpoints

```rust
// Not a #heading and not a [[fake_link]] and not a #fake_tag
// - [ ] Not a task
```
"#;
        let meta = extract_note_meta("docs/grpc.md", md_fm);
        assert_eq!(meta.title, "HTTP/2 vs gRPC: Bench?");
        assert_eq!(meta.icon.as_deref(), Some("🚀"));
        assert!(meta.tags.contains(&"networking".to_string()));
        assert!(meta.tags.contains(&"Rust".to_string()));
        assert!(meta.tags.contains(&"backend".to_string()));
        assert!(!meta.tags.contains(&"fake_tag".to_string()));

        assert_eq!(meta.headings.len(), 2);
        assert_eq!(meta.headings[0].level, 1);
        assert_eq!(meta.headings[0].text, "Ignored H1 Title");
        assert_eq!(meta.headings[1].level, 2);
        assert_eq!(meta.headings[1].text, "Architecture Overview");

        assert_eq!(meta.wikilinks.len(), 2);
        assert_eq!(meta.wikilinks[0].target, "target");
        assert_eq!(meta.wikilinks[0].alias, None);
        assert_eq!(meta.wikilinks[1].target, "dir/note");
        assert_eq!(meta.wikilinks[1].alias.as_deref(), Some("Alias"));

        assert_eq!(meta.tasks.len(), 2);
        assert_eq!(
            meta.tasks[0],
            ParsedTask {
                text: "Benchmark streaming".to_string(),
                checked: false,
                line: 16,
            }
        );
        assert_eq!(
            meta.tasks[1],
            ParsedTask {
                text: "Document endpoints".to_string(),
                checked: true,
                line: 17,
            }
        );

        let fm_val: serde_json::Value = serde_json::from_str(&meta.frontmatter_json).unwrap();
        assert_eq!(fm_val["status"], "Todo");

        // 2. Missing Frontmatter title falls back to first # H1
        let md_h1 = "---\nstatus: Draft\n---\n\n## Intro First\n\n# Primary Heading\n";
        let meta_h1 = extract_note_meta("folder/fallback-name.md", md_h1);
        assert_eq!(meta_h1.title, "Primary Heading");

        // 3. Missing both Frontmatter title and # H1 falls back to filename stem
        let md_stem = "Just some paragraph text without any heading.\n";
        let meta_stem = extract_note_meta("folder/my-stem-note.md", md_stem);
        assert_eq!(meta_stem.title, "my-stem-note");
    }

    #[test]
    fn test_extract_note_meta_handles_bom_inline_code_and_sections() {
        let md = "\u{feff}---\r\ntags: \"alpha, #beta\"\r\n---\r\n\r\n# Heading One\r\nUse `[[ignored]]` and [[folder/doc#sec|Label]].\r\nUrl https://example.com#frag is not a tag, #123 is not a tag, #valid_tag is.\r\n";
        let meta = extract_note_meta("notes\\sub.md", md);
        assert_eq!(meta.rel_path, "notes/sub.md");
        assert_eq!(meta.title, "Heading One");
        assert_eq!(meta.tags, vec!["alpha", "beta", "valid_tag"]);
        assert_eq!(meta.wikilinks.len(), 1);
        assert_eq!(meta.wikilinks[0].target, "folder/doc");
        assert_eq!(meta.wikilinks[0].section.as_deref(), Some("sec"));
        assert_eq!(meta.wikilinks[0].alias.as_deref(), Some("Label"));
    }
}
