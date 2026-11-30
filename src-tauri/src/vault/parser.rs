use crate::vault::fs::VaultError;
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
    let suffix_start = path.len().checked_sub(3)?;
    if suffix_start > 0 && path.as_bytes()[suffix_start..].eq_ignore_ascii_case(b".md") {
        Some(&path[..suffix_start])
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

pub(crate) fn split_frontmatter(raw: &str) -> (Option<&str>, &str, usize) {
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
pub(crate) fn parse_yaml_frontmatter_to_json(fm_raw: &str) -> serde_json::Value {
    if fm_raw.trim().is_empty() {
        return serde_json::Value::Object(serde_json::Map::new());
    }
    match serde_yml::from_str::<serde_json::Value>(fm_raw) {
        Ok(serde_json::Value::Object(map)) => serde_json::Value::Object(map),
        _ => serde_json::Value::Object(serde_json::Map::new()),
    }
}

struct FrontmatterSpans<'a> {
    bom: &'a str,
    eol: &'a str,
    open_line: &'a str,
    fm_inner: &'a str,
    close_and_body: &'a str,
}

fn split_frontmatter_spans(raw: &str) -> Option<FrontmatterSpans<'_>> {
    let bom_len = if raw.starts_with('\u{feff}') {
        '\u{feff}'.len_utf8()
    } else {
        0
    };
    let bom = &raw[..bom_len];
    let input = &raw[bom_len..];

    let first_nl = input.find('\n')?;
    let first_line = &input[..first_nl];
    if first_line.trim_end_matches('\r').trim_end() != "---" {
        return None;
    }

    let eol = if first_line.ends_with('\r') {
        "\r\n"
    } else {
        "\n"
    };
    let open_line = &input[..first_nl + 1];
    let fm_start = first_nl + 1;
    let mut pos = fm_start;

    while pos < input.len() {
        let (line_end, next_pos) = match input[pos..].find('\n') {
            Some(rel) => (pos + rel, pos + rel + 1),
            None => (input.len(), input.len()),
        };
        let line = &input[pos..line_end];
        let trimmed = line.trim_end_matches('\r').trim_end();
        if trimmed == "---" || trimmed == "..." {
            return Some(FrontmatterSpans {
                bom,
                eol,
                open_line,
                fm_inner: &input[fm_start..pos],
                close_and_body: &input[pos..],
            });
        }
        if next_pos == pos {
            break;
        }
        pos = next_pos;
    }

    None
}

/// Non-destructively patch YAML Frontmatter on a Markdown note while preserving:
/// - exact bytes of the note body after the closing `---` delimiter
/// - unknown Frontmatter keys, key ordering, comments, and line endings (`\r\n` vs `\n`)
/// - refuses destructive rewrites when existing YAML Frontmatter is malformed or non-mapping.
pub fn patch_yaml_frontmatter(
    raw: &str,
    updates: &serde_json::Map<String, serde_json::Value>,
) -> Result<String, VaultError> {
    for key in updates.keys() {
        if key.trim().is_empty() || key.contains(['\n', '\r', '\0']) {
            return Err(VaultError::InvalidFrontmatter(format!(
                "invalid frontmatter key: {key:?}"
            )));
        }
    }

    let Some(spans) = split_frontmatter_spans(raw) else {
        let non_null: Vec<(&String, &serde_json::Value)> =
            updates.iter().filter(|(_, v)| !v.is_null()).collect();
        if non_null.is_empty() {
            return Ok(raw.to_string());
        }

        let bom = if raw.starts_with('\u{feff}') {
            "\u{feff}"
        } else {
            ""
        };
        let body = &raw[bom.len()..];
        let eol = if raw.contains("\r\n") { "\r\n" } else { "\n" };

        let mut yaml_entries = Vec::with_capacity(non_null.len());
        for (k, v) in &non_null {
            yaml_entries.push(format_yaml_entry(k, v, "\n")?);
        }
        let yaml_block_lf = format!("{}\n", yaml_entries.join("\n"));

        let empty_map = serde_yml::Mapping::new();
        let mut target_yml_updates: Vec<(&String, &serde_json::Value, serde_yml::Value)> =
            Vec::with_capacity(non_null.len());
        for (k, v) in &non_null {
            target_yml_updates.push((k, v, json_to_yml(v)?));
        }

        let verified_inner = if verify_patched_yaml_mapping(
            &yaml_block_lf,
            &empty_map,
            updates,
            &target_yml_updates,
        ) {
            if eol == "\r\n" {
                yaml_block_lf.replace('\n', "\r\n")
            } else {
                yaml_block_lf
            }
        } else {
            patch_fm_via_serde_yml(&empty_map, updates, &target_yml_updates, eol)?
        };

        let header = format!("{bom}---{eol}{verified_inner}---{eol}");

        if body.is_empty() {
            return Ok(header);
        }
        if body.starts_with("\r\n") || body.starts_with('\n') {
            return Ok(format!("{header}{body}"));
        }
        return Ok(format!("{header}{eol}{body}"));
    };

    let fm_lf = spans.fm_inner.replace("\r\n", "\n");
    let existing_map = parse_and_validate_yaml_mapping(&fm_lf)?;

    if updates.is_empty() {
        return Ok(raw.to_string());
    }

    let mut target_yml_updates: Vec<(&String, &serde_json::Value, serde_yml::Value)> =
        Vec::with_capacity(updates.len());
    let mut has_effective_change = false;

    for (k, v) in updates {
        let yml_v = json_to_yml(v)?;
        if v.is_null() {
            if existing_map.contains_key(k.as_str()) {
                has_effective_change = true;
            }
        } else if existing_map.get(k.as_str()) != Some(&yml_v) {
            has_effective_change = true;
        }
        target_yml_updates.push((k, v, yml_v));
    }

    if !has_effective_change {
        return Ok(raw.to_string());
    }

    let patched_inner = if let Some(preserved) =
        patch_fm_lines_preserving(&fm_lf, &existing_map, updates, &target_yml_updates, spans.eol)?
    {
        preserved
    } else {
        patch_fm_via_serde_yml(&existing_map, updates, &target_yml_updates, spans.eol)?
    };

    Ok(format!(
        "{}{}{}{}",
        spans.bom, spans.open_line, patched_inner, spans.close_and_body
    ))
}

fn parse_and_validate_yaml_mapping(fm_lf: &str) -> Result<serde_yml::Mapping, VaultError> {
    if fm_lf.trim().is_empty() {
        return Ok(serde_yml::Mapping::new());
    }
    let parsed: serde_yml::Value = serde_yml::from_str(fm_lf)
        .map_err(|err| VaultError::InvalidFrontmatter(err.to_string()))?;
    match parsed {
        serde_yml::Value::Null => Ok(serde_yml::Mapping::new()),
        serde_yml::Value::Mapping(map) => Ok(map),
        _ => Err(VaultError::InvalidFrontmatter(
            "YAML frontmatter must be a mapping".to_string(),
        )),
    }
}

fn json_to_yml(val: &serde_json::Value) -> Result<serde_yml::Value, VaultError> {
    serde_yml::to_value(val).map_err(|err| VaultError::InvalidFrontmatter(err.to_string()))
}

fn is_yaml_reserved_word(s: &str) -> bool {
    matches!(
        s.to_ascii_lowercase().as_str(),
        "true" | "false" | "null" | "~" | "yes" | "no" | "on" | "off"
    )
}

fn looks_like_yaml_number(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    let lower = s.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        ".inf" | "+.inf" | "-.inf" | ".nan"
    ) {
        return true;
    }
    let trimmed = s.strip_prefix(['+', '-']).unwrap_or(s);
    if trimmed.is_empty() {
        return false;
    }
    if let Some(hex) = trimmed.strip_prefix("0x").or_else(|| trimmed.strip_prefix("0X")) {
        return !hex.is_empty() && hex.chars().all(|c| c.is_ascii_hexdigit());
    }
    if let Some(oct) = trimmed.strip_prefix("0o").or_else(|| trimmed.strip_prefix("0O")) {
        return !oct.is_empty() && oct.chars().all(|c| ('0'..='7').contains(&c));
    }

    let (mantissa, exponent) = match trimmed.find(['e', 'E']) {
        Some(idx) => (&trimmed[..idx], Some(&trimmed[idx + 1..])),
        None => (trimmed, None),
    };

    let mut seen_digit = false;
    let mut seen_dot = false;
    for ch in mantissa.chars() {
        if ch.is_ascii_digit() {
            seen_digit = true;
        } else if ch == '.' && !seen_dot {
            seen_dot = true;
        } else {
            return false;
        }
    }
    if !seen_digit {
        return false;
    }

    if let Some(exp) = exponent {
        let exp_digits = exp.strip_prefix(['+', '-']).unwrap_or(exp);
        if exp_digits.is_empty() || !exp_digits.chars().all(|c| c.is_ascii_digit()) {
            return false;
        }
    }

    true
}

fn needs_yaml_quotes(s: &str) -> bool {
    if s.is_empty() {
        return true;
    }
    if s.chars().any(|c| c.is_control()) {
        return true;
    }
    if s.starts_with(char::is_whitespace) || s.ends_with(char::is_whitespace) {
        return true;
    }
    if is_yaml_reserved_word(s) || looks_like_yaml_number(s) {
        return true;
    }
    if matches!(
        s.chars().next(),
        Some(
            '-' | '?' | ':' | ',' | '[' | ']' | '{' | '}' | '#' | '&' | '*' | '!' | '|' | '>'
                | '\'' | '"' | '%' | '@' | '`'
        )
    ) {
        return true;
    }
    if s.contains(": ") || s.ends_with(':') || s.contains(" #") || s.contains('"') || s.contains('?') {
        return true;
    }
    !matches!(
        serde_yml::from_str::<serde_yml::Value>(s),
        Ok(serde_yml::Value::String(ref parsed)) if parsed == s
    )
}

fn format_yaml_key(key: &str) -> String {
    if !key.is_empty()
        && !key.starts_with('-')
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        && !is_yaml_reserved_word(key)
        && !looks_like_yaml_number(key)
    {
        key.to_string()
    } else {
        serde_json::to_string(key).unwrap_or_else(|_| format!("{key:?}"))
    }
}

fn format_yaml_scalar(s: &str) -> String {
    if needs_yaml_quotes(s) {
        serde_json::to_string(s).unwrap_or_else(|_| format!("{s:?}"))
    } else {
        s.to_string()
    }
}

fn is_simple_yaml_scalar_json(v: &serde_json::Value) -> bool {
    match v {
        serde_json::Value::Null | serde_json::Value::Bool(_) | serde_json::Value::Number(_) => true,
        serde_json::Value::String(s) => !s.contains('\n') && !s.contains('\r'),
        _ => false,
    }
}

fn format_yaml_entry(
    key: &str,
    val: &serde_json::Value,
    eol: &str,
) -> Result<String, VaultError> {
    let ykey = format_yaml_key(key);
    match val {
        serde_json::Value::Null => Ok(format!("{ykey}: null")),
        serde_json::Value::Bool(b) => Ok(format!("{ykey}: {b}")),
        serde_json::Value::Number(n) => Ok(format!("{ykey}: {n}")),
        serde_json::Value::String(s) => {
            if s.contains('\n') || s.contains('\r') {
                return serialize_single_entry_via_serde_yml(key, val, eol);
            }
            Ok(format!("{ykey}: {}", format_yaml_scalar(s)))
        }
        serde_json::Value::Array(arr) => {
            if arr.is_empty() {
                return Ok(format!("{ykey}: []"));
            }
            if arr.iter().all(is_simple_yaml_scalar_json) {
                let mut out = format!("{ykey}:");
                for item in arr {
                    out.push_str(eol);
                    out.push_str("  - ");
                    match item {
                        serde_json::Value::Null => out.push_str("null"),
                        serde_json::Value::Bool(b) => out.push_str(&b.to_string()),
                        serde_json::Value::Number(n) => out.push_str(&n.to_string()),
                        serde_json::Value::String(s) => out.push_str(&format_yaml_scalar(s)),
                        _ => unreachable!(),
                    }
                }
                return Ok(out);
            }
            serialize_single_entry_via_serde_yml(key, val, eol)
        }
        serde_json::Value::Object(_) => serialize_single_entry_via_serde_yml(key, val, eol),
    }
}

fn serialize_single_entry_via_serde_yml(
    key: &str,
    val: &serde_json::Value,
    eol: &str,
) -> Result<String, VaultError> {
    let mut map = serde_yml::Mapping::new();
    map.insert(key.to_string(), json_to_yml(val)?);
    let dumped = serde_yml::to_string(&map)
        .map_err(|err| VaultError::InvalidFrontmatter(err.to_string()))?;
    let trimmed = dumped.trim_end_matches('\n');
    Ok(if eol == "\r\n" {
        trimmed.replace('\n', "\r\n")
    } else {
        trimmed.to_string()
    })
}

enum FmSegment {
    Trivia(Vec<String>),
    Entry { key: String, lines: Vec<String> },
}

fn parse_top_level_yaml_key(line: &str) -> Option<String> {
    if line.is_empty() {
        return None;
    }
    let first = line.chars().next()?;
    if matches!(
        first,
        ' ' | '\t' | '#' | '-' | '{' | '[' | '&' | '*' | '!' | '?' | '|' | '>' | ':'
    ) {
        return None;
    }

    if first == '"' {
        let bytes = line.as_bytes();
        let mut idx = 1usize;
        let mut escaped = false;
        while idx < bytes.len() {
            let b = bytes[idx];
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                let rest = line[idx + 1..].trim_start_matches([' ', '\t']);
                if let Some(after_colon) = rest.strip_prefix(':') {
                    if after_colon.is_empty() || after_colon.starts_with([' ', '\t']) {
                        return serde_json::from_str::<String>(&line[..=idx]).ok();
                    }
                }
                return None;
            }
            idx += 1;
        }
        return None;
    }

    if first == '\'' {
        let mut idx = 1usize;
        let mut unescaped = String::new();
        while idx < line.len() {
            let ch = line[idx..].chars().next()?;
            idx += ch.len_utf8();
            if ch == '\'' {
                if line[idx..].starts_with('\'') {
                    unescaped.push('\'');
                    idx += 1;
                } else {
                    let rest = line[idx..].trim_start_matches([' ', '\t']);
                    if let Some(after_colon) = rest.strip_prefix(':') {
                        if after_colon.is_empty() || after_colon.starts_with([' ', '\t']) {
                            return Some(unescaped);
                        }
                    }
                    return None;
                }
            } else {
                unescaped.push(ch);
            }
        }
        return None;
    }

    let bytes = line.as_bytes();
    for (idx, &b) in bytes.iter().enumerate() {
        if b == b':' {
            let next_is_sep = idx + 1 == bytes.len()
                || bytes[idx + 1] == b' '
                || bytes[idx + 1] == b'\t';
            if next_is_sep {
                let raw_key = line[..idx].trim_end_matches([' ', '\t']);
                if raw_key.is_empty()
                    || raw_key.contains(['#', '{', '}', '[', ']', '"', '\''])
                {
                    return None;
                }
                return Some(raw_key.to_string());
            }
        }
    }

    None
}

fn verify_patched_yaml_mapping(
    candidate_lf: &str,
    existing_map: &serde_yml::Mapping,
    updates: &serde_json::Map<String, serde_json::Value>,
    target_yml_updates: &[(&String, &serde_json::Value, serde_yml::Value)],
) -> bool {
    let Ok(new_map) = parse_and_validate_yaml_mapping(candidate_lf) else {
        return false;
    };

    for (orig_k, orig_v) in existing_map {
        if !updates.contains_key(orig_k.as_str()) && new_map.get(orig_k.as_str()) != Some(orig_v) {
            return false;
        }
    }

    for (k, raw_v, expected_yml) in target_yml_updates {
        if raw_v.is_null() {
            if new_map.contains_key(k.as_str()) {
                return false;
            }
        } else if new_map.get(k.as_str()) != Some(expected_yml) {
            return false;
        }
    }

    true
}

fn patch_fm_lines_preserving(
    fm_lf: &str,
    existing_map: &serde_yml::Mapping,
    updates: &serde_json::Map<String, serde_json::Value>,
    target_yml_updates: &[(&String, &serde_json::Value, serde_yml::Value)],
    eol: &str,
) -> Result<Option<String>, VaultError> {
    if fm_lf.trim_start().starts_with('{') {
        return Ok(None);
    }

    let raw_lines: Vec<&str> = if fm_lf.is_empty() {
        Vec::new()
    } else if let Some(stripped) = fm_lf.strip_suffix('\n') {
        stripped.split('\n').collect()
    } else {
        fm_lf.split('\n').collect()
    };

    let mut segments: Vec<FmSegment> = Vec::new();
    let mut pending_trivia: Vec<String> = Vec::new();
    let mut seen_keys: HashSet<String> = HashSet::new();

    for line in raw_lines {
        let trimmed = line.trim();
        let is_blank_or_comment = trimmed.is_empty() || trimmed.starts_with('#');
        if is_blank_or_comment {
            pending_trivia.push(line.to_string());
            continue;
        }

        let is_indented = line.starts_with(' ') || line.starts_with('\t');
        let is_zero_indent_seq =
            line == "-" || line.starts_with("- ") || line.starts_with("-\t");
        if is_indented || is_zero_indent_seq {
            let Some(FmSegment::Entry { lines, .. }) = segments.last_mut() else {
                return Ok(None);
            };
            if !pending_trivia.is_empty() {
                lines.append(&mut pending_trivia);
            }
            lines.push(line.to_string());
            continue;
        }

        let Some(key) = parse_top_level_yaml_key(line) else {
            return Ok(None);
        };
        if !seen_keys.insert(key.clone()) {
            return Ok(None);
        }
        if !pending_trivia.is_empty() {
            segments.push(FmSegment::Trivia(std::mem::take(&mut pending_trivia)));
        }
        segments.push(FmSegment::Entry {
            key,
            lines: vec![line.to_string()],
        });
    }

    if !pending_trivia.is_empty() {
        segments.push(FmSegment::Trivia(pending_trivia));
    }

    for (key, val, expected_yml) in target_yml_updates {
        if val.is_null() {
            segments.retain(|seg| !matches!(seg, FmSegment::Entry { key: k, .. } if k == *key));
            continue;
        }
        if existing_map.get(key.as_str()) == Some(expected_yml) {
            continue;
        }

        let formatted = format_yaml_entry(key, val, "\n")?;
        let next_lines: Vec<String> = formatted.split('\n').map(ToString::to_string).collect();

        if let Some(FmSegment::Entry { lines, .. }) = segments
            .iter_mut()
            .find(|seg| matches!(seg, FmSegment::Entry { key: k, .. } if k == *key))
        {
            *lines = next_lines;
        } else {
            let insert_pos = segments
                .iter()
                .rposition(|seg| matches!(seg, FmSegment::Entry { .. }))
                .map_or(segments.len(), |idx| idx + 1);
            segments.insert(
                insert_pos,
                FmSegment::Entry {
                    key: (*key).clone(),
                    lines: next_lines,
                },
            );
        }
    }

    let mut out_lines: Vec<String> = Vec::new();
    for seg in segments {
        match seg {
            FmSegment::Trivia(mut lines) | FmSegment::Entry { mut lines, .. } => {
                out_lines.append(&mut lines);
            }
        }
    }

    let candidate_lf = if out_lines.is_empty() {
        String::new()
    } else {
        format!("{}\n", out_lines.join("\n"))
    };

    if !verify_patched_yaml_mapping(&candidate_lf, existing_map, updates, target_yml_updates) {
        return Ok(None);
    }

    let out = if eol == "\r\n" {
        candidate_lf.replace('\n', "\r\n")
    } else {
        candidate_lf
    };
    Ok(Some(out))
}

fn patch_fm_via_serde_yml(
    existing_map: &serde_yml::Mapping,
    updates: &serde_json::Map<String, serde_json::Value>,
    target_yml_updates: &[(&String, &serde_json::Value, serde_yml::Value)],
    eol: &str,
) -> Result<String, VaultError> {
    let mut map = existing_map.clone();
    for (key, raw_val, yml_val) in target_yml_updates {
        if raw_val.is_null() {
            map.remove(key.as_str());
        } else {
            map.insert((*key).clone(), yml_val.clone());
        }
    }

    if map.is_empty() {
        return Ok(String::new());
    }

    let dumped = serde_yml::to_string(&map)
        .map_err(|err| VaultError::InvalidFrontmatter(err.to_string()))?;
    let normalized_lf = if dumped.ends_with('\n') {
        dumped
    } else {
        format!("{dumped}\n")
    };

    if !verify_patched_yaml_mapping(&normalized_lf, existing_map, updates, target_yml_updates) {
        return Err(VaultError::InvalidFrontmatter(
            "patched YAML frontmatter failed verification".to_string(),
        ));
    }

    Ok(if eol == "\r\n" {
        normalized_lf.replace('\n', "\r\n")
    } else {
        normalized_lf
    })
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
        let end_of_char = pos + content[pos..].chars().next().map_or(0, char::len_utf8);
        let before_hashes = &content[..end_of_char];
        let trailing = &content[end_of_char..];
        if !trailing.is_empty()
            && trailing.chars().all(|c| c == '#')
            && before_hashes.ends_with([' ', '\t'])
        {
            content = before_hashes.trim_end();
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

    #[test]
    fn test_patch_note_frontmatter_preserves_body_and_unknown_keys() {
        let original = concat!(
            "---\n",
            "title: Architecture Spec\n",
            "author: dev\n",
            "status: Todo\n",
            "tags:\n",
            "  - rust\n",
            "  - tauri\n",
            "---\n",
            "\n",
            "# Architecture Spec\n\n",
            "```rust\n",
            "fn main() {\n",
            "    println!(\"status: should_not_change\");\n",
            "}\n",
            "```\n\n",
            "Trailing paragraph with exact whitespace.  \n"
        );
        let original_after_close = original
            .split_once("\n---\n")
            .expect("has closing delimiter")
            .1;

        let mut updates = serde_json::Map::new();
        updates.insert(
            "status".to_string(),
            serde_json::Value::String("In Progress".to_string()),
        );

        let patched = patch_yaml_frontmatter(original, &updates).expect("patch succeeds");
        assert!(patched.contains("author: dev\n"));
        assert!(patched.contains("status: In Progress\n") || patched.contains("status: \"In Progress\"\n"));

        let title_pos = patched.find("title: Architecture Spec").unwrap();
        let author_pos = patched.find("author: dev").unwrap();
        let status_pos = patched.find("status:").unwrap();
        let tags_pos = patched.find("tags:").unwrap();
        assert!(title_pos < author_pos && author_pos < status_pos && status_pos < tags_pos);

        let patched_after_close = patched
            .split_once("\n---\n")
            .expect("patched keeps closing delimiter")
            .1;
        assert_eq!(patched_after_close.as_bytes(), original_after_close.as_bytes());
    }

    #[test]
    fn test_patch_yaml_frontmatter_refuses_malformed_and_preserves_crlf_and_comments() {
        // Malformed YAML must fail without mutating anything
        let malformed = "---\ntitle: [unclosed\nauthor: dev\n---\n\n# Body\n";
        let mut updates = serde_json::Map::new();
        updates.insert(
            "status".to_string(),
            serde_json::Value::String("Done".to_string()),
        );
        assert!(matches!(
            patch_yaml_frontmatter(malformed, &updates),
            Err(VaultError::InvalidFrontmatter(_))
        ));

        // Non-mapping frontmatter must fail
        let scalar = "---\njust a string\n---\n\n# Body\n";
        assert!(matches!(
            patch_yaml_frontmatter(scalar, &updates),
            Err(VaultError::InvalidFrontmatter(_))
        ));

        // CRLF + comments + flow array + deletion (null) + special char quoting
        let crlf = "---\r\n# keep comment\r\nauthor: dev\r\ntags: [rust, tauri]\r\nstatus: Todo\r\nobsolete: yes\r\n---\r\n\r\nBody CRLF\r\n";
        let mut crlf_updates = serde_json::Map::new();
        crlf_updates.insert(
            "status".to_string(),
            serde_json::Value::String("Done".to_string()),
        );
        crlf_updates.insert(
            "title".to_string(),
            serde_json::Value::String("HTTP/2: Bench?".to_string()),
        );
        crlf_updates.insert("obsolete".to_string(), serde_json::Value::Null);

        let patched_crlf = patch_yaml_frontmatter(crlf, &crlf_updates).unwrap();
        assert!(!patched_crlf.contains("\n") || !patched_crlf.replace("\r\n", "").contains('\n'));
        assert!(patched_crlf.contains("# keep comment\r\n"));
        assert!(patched_crlf.contains("tags: [rust, tauri]\r\n"));
        assert!(!patched_crlf.contains("obsolete"));
        assert!(patched_crlf.contains("title: \"HTTP/2: Bench?\"\r\n"));
        assert!(patched_crlf.ends_with("---\r\n\r\nBody CRLF\r\n"));

        // Note without existing frontmatter gets clean frontmatter prepended
        let plain = "# No Frontmatter\n\nBody text.\n";
        let added = patch_yaml_frontmatter(plain, &updates).unwrap();
        assert_eq!(added, "---\nstatus: Done\n---\n\n# No Frontmatter\n\nBody text.\n");
    }

    #[test]
    fn test_patch_yaml_frontmatter_quotes_scientific_and_float_literals_and_verifies_new_frontmatter() {
        let plain = "# Numeric String Values\n\nBody.\n";
        let mut updates = serde_json::Map::new();
        for (k, v) in [
            ("sci_pos", "1e5"),
            ("sci_neg", "-1.5e-2"),
            ("inf_pos", ".inf"),
            ("inf_plus", "+.inf"),
            ("inf_neg", "-.inf"),
            ("nan_val", ".nan"),
            ("leading_dot", ".5"),
        ] {
            updates.insert(k.to_string(), serde_json::Value::String(v.to_string()));
        }

        let patched = patch_yaml_frontmatter(plain, &updates).unwrap();
        let meta = extract_note_meta("num.md", &patched);
        let fm: serde_json::Value = serde_json::from_str(&meta.frontmatter_json).unwrap();
        assert_eq!(fm["sci_pos"], serde_json::Value::String("1e5".to_string()));
        assert_eq!(fm["sci_neg"], serde_json::Value::String("-1.5e-2".to_string()));
        assert_eq!(fm["inf_pos"], serde_json::Value::String(".inf".to_string()));
        assert_eq!(fm["inf_plus"], serde_json::Value::String("+.inf".to_string()));
        assert_eq!(fm["inf_neg"], serde_json::Value::String("-.inf".to_string()));
        assert_eq!(fm["nan_val"], serde_json::Value::String(".nan".to_string()));
        assert_eq!(fm["leading_dot"], serde_json::Value::String(".5".to_string()));
        assert!(patched.ends_with("---\n\n# Numeric String Values\n\nBody.\n"));
    }

    #[test]
    fn test_parse_atx_heading_handles_multibyte_cjk_emoji_and_closing_hashes_without_panicking() {
        assert_eq!(
            parse_atx_heading("# 当 AI 开始接手整项任务，我们该怎样判断它好不好用？"),
            Some((1, "当 AI 开始接手整项任务，我们该怎样判断它好不好用？".to_string()))
        );
        assert_eq!(
            parse_atx_heading("## 能读更多资料，也要找得准"),
            Some((2, "能读更多资料，也要找得准".to_string()))
        );
        assert_eq!(
            parse_atx_heading("## 中文标题带结尾井号 ##"),
            Some((2, "中文标题带结尾井号".to_string()))
        );
        assert_eq!(
            parse_atx_heading("### 标题后紧跟井号###"),
            Some((3, "标题后紧跟井号###".to_string()))
        );
        assert_eq!(
            parse_atx_heading("#### 🚀 Emoji 标题 🎉"),
            Some((4, "🚀 Emoji 标题 🎉".to_string()))
        );
        assert_eq!(
            parse_atx_heading("##### 制表符结尾\t###"),
            Some((5, "制表符结尾".to_string()))
        );
        assert_eq!(parse_atx_heading("###### ###"), None);

        let md = "---\ntitle: \"无标题\"\n---\n\n# 当 AI 开始接手整项任务，我们该怎样判断它好不好用？\n\n*2026 年 11 月 30 日*\n\n## 能读更多资料，也要找得准\n\n正文引用 [[架构设计]]、[[关于AI]]、[[我的笔记1|别名]] 与 [Kimi 官网](https://www.kimi.com/)。\n\n## 能调用工具，就要看完整的交付过程 ##\n";
        let meta = extract_note_meta("无标题.md", md);
        assert_eq!(meta.title, "无标题");
        assert_eq!(meta.headings.len(), 3);
        assert_eq!(meta.headings[0].level, 1);
        assert_eq!(
            meta.headings[0].text,
            "当 AI 开始接手整项任务，我们该怎样判断它好不好用？"
        );
        assert_eq!(meta.headings[1].level, 2);
        assert_eq!(meta.headings[1].text, "能读更多资料，也要找得准");
        assert_eq!(meta.headings[2].level, 2);
        assert_eq!(meta.headings[2].text, "能调用工具，就要看完整的交付过程");
        assert_eq!(meta.wikilinks.len(), 3);
        assert_eq!(meta.wikilinks[0].target, "架构设计");
        assert_eq!(meta.wikilinks[1].target, "关于AI");
        assert_eq!(meta.wikilinks[2].target, "我的笔记1");
        assert_eq!(meta.wikilinks[2].alias.as_deref(), Some("别名"));

        assert_eq!(normalize_wikilink_target("关于AI"), "关于AI");
        assert_eq!(normalize_wikilink_target("我的笔记1"), "我的笔记1");
        assert_eq!(normalize_wikilink_target("关于AI.MD"), "关于AI");
        assert_eq!(normalize_wikilink_target(".md"), ".md");
    }
}
