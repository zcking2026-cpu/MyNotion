use crate::app_paths::{canonical_vault_key, strip_windows_verbatim};
use crate::vault::fs::{
    is_markdown_filename, write_file_atomically_via_tmp, VaultError, VaultFs,
};
use crate::vault::parser::{
    detect_opening_fence, extract_note_meta, is_closing_fence, mask_inline_code_spans,
    parse_yaml_frontmatter_to_json, patch_yaml_frontmatter, split_frontmatter,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::{BufWriter, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

static HTML_TAG_SRC_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)(^|[\s])(src\s*=\s*)(?:"([^"]*)"|'([^']*)')"#).expect("valid src regex")
});

static HTML_ATTR_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"([a-zA-Z_:][\w:.-]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?"#)
        .expect("valid attr regex")
});

static CALLOUT_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)^\[!(info|tip|warning|danger|note)\](?:\s+(.*))?$"#)
        .expect("valid callout header regex")
});

static CODE_TITLE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?:^|\s+)title\s*=\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s]+))(?:\s+|$)"#)
        .expect("valid code title regex")
});

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportFormat {
    MarkdownZip,
    HtmlZip,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExportReceipt {
    pub dest_path: String,
    pub format: ExportFormat,
    pub included_assets: Vec<String>,
    pub missing_assets: Vec<String>,
    pub total_bytes: u64,
}

struct BundledAsset {
    source_abs: PathBuf,
    zip_rel_path: String,
    file_len: u64,
}

struct AssetCollector<'a> {
    fs: &'a VaultFs,
    note_dirs: Vec<String>,
    assets_by_key: HashMap<String, String>,
    resolved_refs: HashMap<String, String>,
    used_zip_names_lower: HashSet<String>,
    bundled_assets: Vec<BundledAsset>,
    included_assets: Vec<String>,
    missing_assets: Vec<String>,
    seen_missing: HashSet<String>,
}

impl<'a> AssetCollector<'a> {
    fn new(fs: &'a VaultFs, note_norm: &str) -> Self {
        let note_dirs = match note_norm.rsplit_once('/') {
            Some((dir, _)) if !dir.is_empty() => dir.split('/').map(ToString::to_string).collect(),
            _ => Vec::new(),
        };
        Self {
            fs,
            note_dirs,
            assets_by_key: HashMap::new(),
            resolved_refs: HashMap::new(),
            used_zip_names_lower: HashSet::new(),
            bundled_assets: Vec::new(),
            included_assets: Vec::new(),
            missing_assets: Vec::new(),
            seen_missing: HashSet::new(),
        }
    }

    fn record_missing(&mut self, raw_ref: &str) {
        if self.seen_missing.insert(raw_ref.to_string()) {
            self.missing_assets.push(raw_ref.to_string());
        }
    }

    fn resolve_and_bundle(&mut self, raw_ref: &str) -> Option<String> {
        let trimmed = raw_ref.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.chars().any(char::is_control) {
            return None;
        }

        if is_external_or_non_file_ref(trimmed)
            || trimmed.starts_with('/')
            || trimmed.starts_with('\\')
            || trimmed.contains(':')
        {
            return None;
        }

        let normalized = trimmed.replace('\\', "/");
        let mut stack = self.note_dirs.clone();
        for seg in normalized.split('/') {
            if seg.is_empty() || seg == "." {
                continue;
            }
            if seg == ".." {
                stack.pop()?;
            } else {
                stack.push(seg.to_string());
            }
        }
        if stack.is_empty() {
            return None;
        }

        let candidate_rel = stack.join("/");
        let Ok((abs, norm)) = self.fs.resolve_safe(&candidate_rel) else {
            return None;
        };
        if norm.is_empty() {
            return None;
        }

        match std::fs::symlink_metadata(&abs) {
            Ok(_) => {}
            Err(err) if err.kind() == ErrorKind::NotFound => {
                self.record_missing(trimmed);
                return None;
            }
            Err(_) => return None,
        }

        let meta = match std::fs::metadata(&abs) {
            Ok(meta) => meta,
            Err(err) if err.kind() == ErrorKind::NotFound => {
                self.record_missing(trimmed);
                return None;
            }
            Err(_) => return None,
        };
        if !meta.is_file() {
            return None;
        }

        let Ok(canon) = std::fs::canonicalize(&abs) else {
            return None;
        };
        let clean_canon = strip_windows_verbatim(&canon);
        if !clean_canon.starts_with(self.fs.root()) {
            return None;
        }

        let key = canonical_vault_key(&clean_canon);
        if let Some(existing_zip) = self.assets_by_key.get(&key) {
            let zip_path = existing_zip.clone();
            self.resolved_refs
                .insert(trimmed.to_string(), zip_path.clone());
            return Some(zip_path);
        }

        let zip_rel_path =
            allocate_unique_zip_asset_path(&norm, &mut self.used_zip_names_lower);
        self.assets_by_key.insert(key, zip_rel_path.clone());
        self.resolved_refs
            .insert(trimmed.to_string(), zip_rel_path.clone());
        self.included_assets.push(zip_rel_path.clone());
        self.bundled_assets.push(BundledAsset {
            source_abs: clean_canon,
            zip_rel_path: zip_rel_path.clone(),
            file_len: meta.len(),
        });
        Some(zip_rel_path)
    }
}

fn is_external_or_non_file_ref(trimmed: &str) -> bool {
    let lower = trimmed.to_ascii_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("data:")
        || lower.starts_with("blob:")
        || lower.starts_with("mailto:")
        || lower.starts_with("tel:")
        || lower.starts_with("file:")
        || lower.starts_with("javascript:")
        || lower.starts_with("vbscript:")
        || lower.starts_with("gradient:")
        || lower.starts_with("//")
}

fn allocate_unique_zip_asset_path(
    vault_norm: &str,
    used_lower: &mut HashSet<String>,
) -> String {
    let filename = Path::new(vault_norm)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or("asset");
    let path = Path::new(filename);
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("asset");
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| !e.is_empty());

    let mut idx = 1usize;
    loop {
        let name = match (idx, ext) {
            (1, Some(e)) => format!("{stem}.{e}"),
            (1, None) => stem.to_string(),
            (n, Some(e)) => format!("{stem}-{n}.{e}"),
            (n, None) => format!("{stem}-{n}"),
        };
        let candidate = format!("assets/{name}");
        if used_lower.insert(candidate.to_ascii_lowercase()) {
            return candidate;
        }
        idx += 1;
    }
}

/// Export a Vault Markdown note and all sandbox-validated local images/videos into a self-contained `.zip`.
pub fn export_note_bundle(
    fs: &VaultFs,
    rel_path: &str,
    format: ExportFormat,
    dest_zip_path: &Path,
) -> Result<ExportReceipt, VaultError> {
    if dest_zip_path.as_os_str().is_empty() || dest_zip_path.file_name().is_none() {
        return Err(VaultError::InvalidPath(format!(
            "invalid destination zip path: {}",
            dest_zip_path.display()
        )));
    }
    if dest_zip_path.is_dir() {
        return Err(VaultError::InvalidPath(format!(
            "destination zip path is a directory: {}",
            dest_zip_path.display()
        )));
    }

    let note = fs.read_note(rel_path)?;
    if !is_markdown_filename(&note.rel_path) {
        return Err(VaultError::InvalidPath(format!(
            "export target must be a .md note: {}",
            note.rel_path
        )));
    }

    let mut collector = AssetCollector::new(fs, &note.rel_path);

    let (fm_raw_opt, _, _) = split_frontmatter(&note.content);
    let rewritten_cover = fm_raw_opt
        .map(parse_yaml_frontmatter_to_json)
        .and_then(|val| {
            val.get("cover")
                .and_then(|v| v.as_str())
                .map(ToString::to_string)
        })
        .and_then(|cover_str| collector.resolve_and_bundle(&cover_str));

    let content_with_cover = if let Some(ref new_cover) = rewritten_cover {
        let mut updates = serde_json::Map::new();
        updates.insert(
            "cover".to_string(),
            serde_json::Value::String(new_cover.clone()),
        );
        patch_yaml_frontmatter(&note.content, &updates).unwrap_or_else(|_| note.content.clone())
    } else {
        note.content.clone()
    };

    let rewritten_md = rewrite_body_media_links(&content_with_cover, &mut collector);

    let (doc_entry_name, doc_bytes) = match format {
        ExportFormat::MarkdownZip => {
            let raw_stem = Path::new(&note.rel_path)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("Untitled");
            let sanitized_stem = VaultFs::sanitize_filename(raw_stem);
            (format!("{sanitized_stem}.md"), rewritten_md.into_bytes())
        }
        ExportFormat::HtmlZip => {
            let html =
                render_note_to_html(&note.rel_path, &note.content, &collector.resolved_refs);
            ("index.html".to_string(), html.into_bytes())
        }
    };

    write_file_atomically_via_tmp(dest_zip_path, |file| {
        let mut zip = ZipWriter::new(BufWriter::new(file));
        let doc_opts =
            SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        zip.start_file(&doc_entry_name, doc_opts)
            .map_err(zip_err_to_io)?;
        zip.write_all(&doc_bytes)?;

        for asset in &collector.bundled_assets {
            let mut media_opts =
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            if asset.file_len >= u64::from(u32::MAX) {
                media_opts = media_opts.large_file(true);
            }
            zip.start_file(&asset.zip_rel_path, media_opts)
                .map_err(zip_err_to_io)?;
            let mut src_file = std::fs::File::open(&asset.source_abs)?;
            std::io::copy(&mut src_file, &mut zip)?;
        }

        let mut writer = zip.finish().map_err(zip_err_to_io)?;
        writer.flush()?;
        Ok(())
    })?;

    let total_bytes = std::fs::metadata(dest_zip_path)?.len();

    Ok(ExportReceipt {
        dest_path: dest_zip_path.to_string_lossy().to_string(),
        format,
        included_assets: collector.included_assets,
        missing_assets: collector.missing_assets,
        total_bytes,
    })
}

fn zip_err_to_io(err: zip::result::ZipError) -> std::io::Error {
    match err {
        zip::result::ZipError::Io(io_err) => io_err,
        other => std::io::Error::other(other.to_string()),
    }
}

fn find_frontmatter_end_line_index(lines: &[&str]) -> Option<usize> {
    let first = lines.first()?.strip_prefix('\u{feff}').unwrap_or(lines[0]);
    if first.trim_end_matches('\r').trim_end() != "---" {
        return None;
    }
    for (idx, line) in lines.iter().enumerate().skip(1) {
        let trimmed = line.trim_end_matches('\r').trim_end();
        if trimmed == "---" || trimmed == "..." {
            return Some(idx);
        }
    }
    None
}

fn rewrite_body_media_links(content: &str, collector: &mut AssetCollector<'_>) -> String {
    let newline = if content.contains("\r\n") { "\r\n" } else { "\n" };
    let ends_with_nl = content.ends_with('\n');
    let raw_lines: Vec<&str> = content.split('\n').collect();
    let fm_end_idx = find_frontmatter_end_line_index(&raw_lines);

    let mut out_lines = Vec::with_capacity(raw_lines.len());
    let mut fence: Option<(char, usize)> = None;
    let mut in_math_block = false;
    let mut idx = 0usize;

    while idx < raw_lines.len() {
        let line = raw_lines[idx].trim_end_matches('\r');
        if fm_end_idx.is_some_and(|end| idx <= end) {
            out_lines.push(line.to_string());
            idx += 1;
            continue;
        }

        let trimmed = line.trim();
        if let Some((f_char, f_len)) = fence {
            if is_closing_fence(trimmed, f_char, f_len) {
                fence = None;
            }
            out_lines.push(line.to_string());
            idx += 1;
            continue;
        }
        if let Some((f_char, f_len)) = detect_opening_fence(trimmed) {
            fence = Some((f_char, f_len));
            out_lines.push(line.to_string());
            idx += 1;
            continue;
        }

        if trimmed == "$$" {
            in_math_block = !in_math_block;
            out_lines.push(line.to_string());
            idx += 1;
            continue;
        }
        if in_math_block {
            out_lines.push(line.to_string());
            idx += 1;
            continue;
        }

        if let Some((end_idx, chunk)) = collect_multiline_media_tag_chunk(&raw_lines, idx) {
            let with_md_imgs = rewrite_markdown_images_on_line(&chunk, collector);
            let with_html_media = rewrite_html_media_tags_on_line(&with_md_imgs, collector);
            for rewritten_line in with_html_media.split('\n') {
                out_lines.push(rewritten_line.to_string());
            }
            idx = end_idx + 1;
            continue;
        }

        let with_md_imgs = rewrite_markdown_images_on_line(line, collector);
        let with_html_media = rewrite_html_media_tags_on_line(&with_md_imgs, collector);
        out_lines.push(with_html_media);
        idx += 1;
    }

    if ends_with_nl && out_lines.last().is_some_and(String::is_empty) {
        out_lines.pop();
    }
    let mut joined = out_lines.join(newline);
    if ends_with_nl {
        joined.push_str(newline);
    }
    joined
}

fn collect_multiline_media_tag_chunk(
    raw_lines: &[&str],
    start_idx: usize,
) -> Option<(usize, String)> {
    let first = raw_lines[start_idx].trim_end_matches('\r');
    if !has_unclosed_media_tag(first) {
        return None;
    }

    let mut joined = first.to_string();
    for (idx, raw_line) in raw_lines.iter().enumerate().skip(start_idx + 1) {
        let line = raw_line.trim_end_matches('\r');
        let trimmed = line.trim();
        if detect_opening_fence(trimmed).is_some() || trimmed == "$$" {
            return None;
        }
        joined.push('\n');
        joined.push_str(line);
        if !has_unclosed_media_tag(&joined) {
            return Some((idx, joined));
        }
    }
    None
}

fn has_unclosed_media_tag(text: &str) -> bool {
    let masked = mask_inline_code_spans(text);
    let mut cursor = 0usize;
    while let Some(rel_lt) = masked[cursor..].find('<') {
        let tag_start = cursor + rel_lt;
        let after_lt = &masked[tag_start + 1..];
        let is_media_tag_start = match_media_tag_name(after_lt).is_some()
            || ["video", "source", "img"]
                .iter()
                .any(|tag| after_lt.eq_ignore_ascii_case(tag));
        if is_media_tag_start {
            match find_html_tag_end(&masked, tag_start) {
                Some(tag_end) => {
                    cursor = tag_end + 1;
                }
                None => return true,
            }
        } else {
            cursor = tag_start + 1;
        }
    }
    false
}

fn is_escaped_at(s: &str, byte_idx: usize) -> bool {
    let bytes = s.as_bytes();
    let mut backslashes = 0usize;
    let mut i = byte_idx;
    while i > 0 {
        i -= 1;
        if bytes[i] == b'\\' {
            backslashes += 1;
        } else {
            break;
        }
    }
    backslashes % 2 == 1
}

fn find_matching_bracket(s: &str, open_bracket_idx: usize) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut i = open_bracket_idx + 1;
    let mut depth = 1usize;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if bytes[i] == b'[' {
            depth += 1;
        } else if bytes[i] == b']' {
            depth -= 1;
            if depth == 0 {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

fn find_closing_paren(s: &str) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut depth = 0usize;
    let mut in_quote: Option<u8> = None;
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if let Some(q) = in_quote {
            if b == q {
                in_quote = None;
            }
        } else {
            match b {
                b'"' | b'\'' => in_quote = Some(b),
                b'(' => depth += 1,
                b')' => {
                    if depth == 0 {
                        return Some(i);
                    }
                    depth -= 1;
                }
                _ => {}
            }
        }
        i += 1;
    }
    None
}

fn rewrite_markdown_images_on_line(line: &str, collector: &mut AssetCollector<'_>) -> String {
    let masked = mask_inline_code_spans(line);
    let mut out = String::with_capacity(line.len());
    let mut cursor = 0usize;

    while let Some(rel_idx) = masked[cursor..].find("![") {
        let bang_idx = cursor + rel_idx;
        if is_escaped_at(&masked, bang_idx) {
            out.push_str(&line[cursor..bang_idx + 2]);
            cursor = bang_idx + 2;
            continue;
        }

        let Some(close_bracket) = find_matching_bracket(&masked, bang_idx + 1) else {
            out.push_str(&line[cursor..bang_idx + 2]);
            cursor = bang_idx + 2;
            continue;
        };

        if masked.as_bytes().get(close_bracket + 1) != Some(&b'(') {
            out.push_str(&line[cursor..close_bracket + 1]);
            cursor = close_bracket + 1;
            continue;
        }

        let after_paren = close_bracket + 2;
        let Some(close_offset) = find_closing_paren(&masked[after_paren..]) else {
            out.push_str(&line[cursor..after_paren]);
            cursor = after_paren;
            continue;
        };

        out.push_str(&line[cursor..after_paren]);
        let inner = &line[after_paren..after_paren + close_offset];
        out.push_str(&rewrite_markdown_image_inner(inner, collector));
        out.push(')');
        cursor = after_paren + close_offset + 1;
    }

    out.push_str(&line[cursor..]);
    out
}

fn rewrite_markdown_image_inner(inner: &str, collector: &mut AssetCollector<'_>) -> String {
    let leading_ws_len = inner.len() - inner.trim_start().len();
    let leading_ws = &inner[..leading_ws_len];
    let rest = &inner[leading_ws_len..];

    let (raw_url, suffix, angle_wrapped) = if let Some(after_angle) = rest.strip_prefix('<') {
        if let Some(close_angle) = after_angle.find('>') {
            (&after_angle[..close_angle], &after_angle[close_angle + 1..], true)
        } else {
            return inner.to_string();
        }
    } else {
        let split_at = rest.find(char::is_whitespace).unwrap_or(rest.len());
        (&rest[..split_at], &rest[split_at..], false)
    };

    if let Some(zip_rel) = collector.resolve_and_bundle(raw_url) {
        if angle_wrapped || zip_rel.contains(char::is_whitespace) {
            format!("{leading_ws}<{zip_rel}>{suffix}")
        } else {
            format!("{leading_ws}{zip_rel}{suffix}")
        }
    } else {
        inner.to_string()
    }
}

fn find_html_tag_end(masked: &str, tag_start: usize) -> Option<usize> {
    let bytes = masked.as_bytes();
    let mut i = tag_start + 1;
    let mut in_quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = in_quote {
            if b == q {
                in_quote = None;
            }
        } else {
            match b {
                b'"' | b'\'' => in_quote = Some(b),
                b'>' => return Some(i),
                _ => {}
            }
        }
        i += 1;
    }
    None
}

fn match_media_tag_name(after_lt: &str) -> Option<usize> {
    let lower_prefix: String = after_lt.chars().take(7).collect::<String>().to_ascii_lowercase();
    for tag in ["video", "source", "img"] {
        if lower_prefix.starts_with(tag) {
            let next_char = after_lt[tag.len()..].chars().next();
            if next_char.is_some_and(|c| c.is_ascii_whitespace() || c == '>' || c == '/') {
                return Some(tag.len());
            }
        }
    }
    None
}

fn rewrite_html_media_tags_on_line(line: &str, collector: &mut AssetCollector<'_>) -> String {
    let masked = mask_inline_code_spans(line);
    let mut out = String::with_capacity(line.len());
    let mut cursor = 0usize;

    while let Some(rel_lt) = masked[cursor..].find('<') {
        let tag_start = cursor + rel_lt;
        let Some(tag_name_len) = match_media_tag_name(&masked[tag_start + 1..]) else {
            out.push_str(&line[cursor..tag_start + 1]);
            cursor = tag_start + 1;
            continue;
        };

        let Some(tag_end) = find_html_tag_end(&masked, tag_start) else {
            out.push_str(&line[cursor..tag_start + 1 + tag_name_len]);
            cursor = tag_start + 1 + tag_name_len;
            continue;
        };

        out.push_str(&line[cursor..tag_start]);
        let raw_tag = &line[tag_start..=tag_end];
        let masked_tag = &masked[tag_start..=tag_end];
        out.push_str(&rewrite_single_html_tag_src(raw_tag, masked_tag, collector));
        cursor = tag_end + 1;
    }

    out.push_str(&line[cursor..]);
    out
}

fn rewrite_single_html_tag_src(
    raw_tag: &str,
    masked_tag: &str,
    collector: &mut AssetCollector<'_>,
) -> String {
    let mut out = String::with_capacity(raw_tag.len());
    let mut cursor = 0usize;

    for caps in HTML_TAG_SRC_RE.captures_iter(masked_tag) {
        let full = caps.get(0).expect("group 0");
        out.push_str(&raw_tag[cursor..full.start()]);

        let lead = &raw_tag[caps.get(1).expect("group 1").range()];
        let attr_eq = &raw_tag[caps.get(2).expect("group 2").range()];
        let replacement = if let Some(dq) = caps.get(3) {
            let raw_val = &raw_tag[dq.range()];
            collector
                .resolve_and_bundle(raw_val)
                .map(|zip_rel| format!("{lead}{attr_eq}\"{zip_rel}\""))
        } else if let Some(sq) = caps.get(4) {
            let raw_val = &raw_tag[sq.range()];
            collector
                .resolve_and_bundle(raw_val)
                .map(|zip_rel| format!("{lead}{attr_eq}'{zip_rel}'"))
        } else {
            None
        };

        match replacement {
            Some(rewritten) => out.push_str(&rewritten),
            None => out.push_str(&raw_tag[full.start()..full.end()]),
        }
        cursor = full.end();
    }

    out.push_str(&raw_tag[cursor..]);
    out
}

// ---------------------------------------------------------------------------
// Apple Editorial HTML5 Renderer (`HtmlZip` -> `index.html`)
// ---------------------------------------------------------------------------

fn escape_html_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        push_html_escaped_char(&mut out, ch);
    }
    out
}

fn push_html_escaped_char(out: &mut String, ch: char) {
    match ch {
        '&' => out.push_str("&amp;"),
        '<' => out.push_str("&lt;"),
        '>' => out.push_str("&gt;"),
        '"' => out.push_str("&quot;"),
        '\'' => out.push_str("&#39;"),
        _ => out.push(ch),
    }
}

fn sanitize_media_url(raw: &str, resolved_assets: &HashMap<String, String>) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }
    if let Some(zip_path) = resolved_assets.get(trimmed) {
        return Some(zip_path.clone());
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("https://") || lower.starts_with("http://") {
        return Some(trimmed.to_string());
    }
    None
}

fn sanitize_link_url(
    raw: &str,
    resolved_assets: &HashMap<String, String>,
) -> Option<(String, bool)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }
    if trimmed.starts_with('#') {
        return Some((trimmed.to_string(), false));
    }
    if let Some(zip_path) = resolved_assets.get(trimmed) {
        return Some((zip_path.clone(), false));
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("https://") || lower.starts_with("http://") {
        return Some((trimmed.to_string(), true));
    }
    None
}

fn lookup_apple_cover_gradient(raw: &str) -> Option<&'static str> {
    match raw.trim() {
        "gradient:mist" => Some("linear-gradient(135deg, #f2f3f5 0%, #dfe3ea 100%)"),
        "gradient:dusk" => Some("linear-gradient(135deg, #e7e5f8 0%, #f5e6ee 100%)"),
        "gradient:ocean-soft" => Some("linear-gradient(135deg, #dcebfa 0%, #d8f1f5 100%)"),
        "gradient:sage" => Some("linear-gradient(135deg, #dfefe6 0%, #eaf2df 100%)"),
        "gradient:slate-soft" => Some("linear-gradient(135deg, #3a3d45 0%, #1f2126 100%)"),
        "gradient:rose" => Some("linear-gradient(135deg, #f7e4e7 0%, #f5ebe0 100%)"),
        "gradient:sunset" => Some("linear-gradient(135deg, #f97316 0%, #ec4899 100%)"),
        "gradient:ocean" => Some("linear-gradient(135deg, #2563eb 0%, #06b6d4 100%)"),
        "gradient:forest" => Some("linear-gradient(135deg, #059669 0%, #84cc16 100%)"),
        "gradient:lavender" => Some("linear-gradient(135deg, #7c3aed 0%, #db2777 100%)"),
        "gradient:amber" => Some("linear-gradient(135deg, #f59e0b 0%, #ef4444 100%)"),
        "gradient:slate" => Some("linear-gradient(135deg, #334155 0%, #0f172a 100%)"),
        _ => None,
    }
}

fn format_frontmatter_prop_value(val: &serde_json::Value) -> Option<String> {
    match val {
        serde_json::Value::Null => None,
        serde_json::Value::Bool(b) => Some(b.to_string()),
        serde_json::Value::Number(n) => Some(n.to_string()),
        serde_json::Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        serde_json::Value::Array(items) => {
            let parts: Vec<String> = items
                .iter()
                .filter_map(format_frontmatter_prop_value)
                .collect();
            if parts.is_empty() {
                None
            } else {
                Some(parts.join(", "))
            }
        }
        serde_json::Value::Object(map) => serde_json::to_string(map).ok(),
    }
}

fn render_note_to_html(
    rel_path: &str,
    rewritten_md: &str,
    resolved_assets: &HashMap<String, String>,
) -> String {
    let meta = extract_note_meta(rel_path, rewritten_md);
    let (fm_raw_opt, body, _) = split_frontmatter(rewritten_md);
    let fm_val = fm_raw_opt
        .map(parse_yaml_frontmatter_to_json)
        .unwrap_or_else(|| serde_json::Value::Object(serde_json::Map::new()));
    let fm_obj = fm_val.as_object();

    let escaped_title = escape_html_text(&meta.title);

    let mut cover_html = String::new();
    if let Some(cover_str) = fm_obj
        .and_then(|obj| obj.get("cover"))
        .and_then(|v| v.as_str())
    {
        if let Some(safe_cover_src) = sanitize_media_url(cover_str, resolved_assets) {
            cover_html = format!(
                "<div class=\"mn-cover\"><img src=\"{}\" alt=\"\" class=\"mn-cover-img\" /></div>",
                escape_html_text(&safe_cover_src)
            );
        } else if let Some(grad_css) = lookup_apple_cover_gradient(cover_str) {
            cover_html = format!(
                "<div class=\"mn-cover mn-cover-gradient\" style=\"background: {grad_css};\"></div>"
            );
        }
    }

    let mut props_html = String::new();
    if let Some(obj) = fm_obj {
        let mut pills = Vec::new();
        for (key, val) in obj {
            if matches!(
                key.as_str(),
                "title" | "cover" | "icon" | "fullWidth" | "full_width"
            ) {
                continue;
            }
            if let Some(display_val) = format_frontmatter_prop_value(val) {
                pills.push(format!(
                    "<div class=\"mn-prop\"><span class=\"mn-prop-key\">{}</span><span class=\"mn-prop-val\">{}</span></div>",
                    escape_html_text(key),
                    escape_html_text(&display_val)
                ));
            }
        }
        if !pills.is_empty() {
            props_html = format!("<div class=\"mn-props\">{}</div>", pills.join(""));
        }
    }

    let body_lines: Vec<String> = body
        .split('\n')
        .map(|l| l.trim_end_matches('\r').to_string())
        .collect();
    let body_html = render_blocks_to_html(&body_lines, resolved_assets);

    format!(
        r#"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>{escaped_title}</title>
<style>
:root {{
  --mn-bg: #ffffff;
  --mn-surface: #f5f5f7;
  --mn-elevated: #fbfbfd;
  --mn-border: rgba(0, 0, 0, 0.08);
  --mn-border-strong: rgba(0, 0, 0, 0.14);
  --mn-text: #1d1d1f;
  --mn-text-secondary: #424245;
  --mn-muted: #6e6e73;
  --mn-accent: #0071e3;
  --mn-accent-soft: rgba(0, 113, 227, 0.10);
  --mn-code-bg: #f5f5f7;
}}
@media (prefers-color-scheme: dark) {{
  :root {{
    --mn-bg: #161618;
    --mn-surface: #1f1f22;
    --mn-elevated: #222225;
    --mn-border: rgba(255, 255, 255, 0.10);
    --mn-border-strong: rgba(255, 255, 255, 0.18);
    --mn-text: #f5f5f7;
    --mn-text-secondary: #c7c7cc;
    --mn-muted: #8e8e93;
    --mn-accent: #0a84ff;
    --mn-accent-soft: rgba(10, 132, 255, 0.16);
    --mn-code-bg: #1e1e21;
  }}
}}
*, *::before, *::after {{ box-sizing: border-box; }}
body {{
  margin: 0;
  background: var(--mn-bg);
  color: var(--mn-text);
  font-family: "SF Pro Text", "SF Pro Display", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Segoe UI", system-ui, sans-serif;
  font-size: 16px;
  line-height: 1.75;
  -webkit-font-smoothing: antialiased;
}}
.mn-cover {{
  width: 100%;
  height: 220px;
  overflow: hidden;
  border-bottom: 1px solid var(--mn-border);
}}
.mn-cover-img {{
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}}
.mn-page {{
  max-width: 720px;
  margin: 0 auto;
  padding: 3rem 2rem 5rem;
}}
.mn-page-header {{
  margin-bottom: 2rem;
  padding-bottom: 1.25rem;
  border-bottom: 1px solid var(--mn-border);
}}
.mn-page-title {{
  margin: 0;
  font-size: 2.25rem;
  font-weight: 700;
  letter-spacing: -0.028em;
  line-height: 1.2;
}}
.mn-props {{
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-top: 1rem;
}}
.mn-prop {{
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0.25rem 0.65rem;
  border-radius: 9999px;
  background: var(--mn-surface);
  border: 1px solid var(--mn-border);
  font-size: 0.8125rem;
}}
.mn-prop-key {{ color: var(--mn-muted); font-weight: 500; }}
.mn-prop-val {{ color: var(--mn-text-secondary); }}
.mn-prose > * + * {{ margin-top: 0.85rem; }}
h1, h2, h3, h4, h5, h6 {{
  font-weight: 600;
  letter-spacing: -0.02em;
  line-height: 1.3;
  margin-top: 1.75rem;
  margin-bottom: 0.5rem;
}}
h1 {{ font-size: 1.65rem; font-weight: 700; }}
h2 {{ font-size: 1.3rem; }}
h3 {{ font-size: 1.08rem; }}
p {{ margin: 0; }}
a {{ color: var(--mn-accent); text-decoration: none; }}
a:hover {{ text-decoration: underline; }}
code {{
  font-family: "SF Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.88em;
  padding: 0.15em 0.4em;
  border-radius: 6px;
  background: var(--mn-code-bg);
}}
mark {{
  background: rgba(255, 214, 10, 0.28);
  color: inherit;
  padding: 0.05em 0.2em;
  border-radius: 4px;
}}
.mn-wikilink {{
  color: var(--mn-accent);
  background: var(--mn-accent-soft);
  padding: 0.1em 0.35em;
  border-radius: 5px;
  font-weight: 500;
}}
.mn-code-wrap {{
  border: 1px solid var(--mn-border);
  border-radius: 12px;
  overflow: hidden;
  background: var(--mn-code-bg);
}}
.mn-code-header {{
  padding: 0.45rem 0.9rem;
  font-size: 0.75rem;
  font-weight: 500;
  color: var(--mn-muted);
  border-bottom: 1px solid var(--mn-border);
}}
pre {{
  margin: 0;
  padding: 0.9rem 1rem;
  overflow-x: auto;
  font-size: 0.86rem;
  line-height: 1.55;
}}
pre code {{ background: transparent; padding: 0; border-radius: 0; }}
blockquote {{
  margin: 0;
  padding: 0.25rem 0 0.25rem 1rem;
  border-left: 3px solid var(--mn-border-strong);
  color: var(--mn-text-secondary);
}}
.mn-callout {{
  padding: 0.9rem 1rem;
  border-radius: 12px;
  border: 1px solid var(--mn-border);
  background: var(--mn-surface);
}}
.mn-callout-title {{
  font-size: 0.84rem;
  font-weight: 600;
  margin-bottom: 0.35rem;
}}
.mn-callout-info {{ border-left: 3px solid #0071e3; }}
.mn-callout-tip {{ border-left: 3px solid #30d158; }}
.mn-callout-warning {{ border-left: 3px solid #ff9f0a; }}
.mn-callout-danger {{ border-left: 3px solid #ff453a; }}
.mn-callout-note {{ border-left: 3px solid var(--mn-muted); }}
details.mn-toggle {{
  border: 1px solid var(--mn-border);
  border-radius: 12px;
  padding: 0.65rem 0.95rem;
  background: var(--mn-elevated);
}}
details.mn-toggle summary {{
  cursor: pointer;
  font-weight: 600;
}}
.mn-toggle-body {{ margin-top: 0.6rem; }}
.mn-columns {{
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 1rem;
}}
.mn-column {{
  border: 1px solid var(--mn-border);
  border-radius: 12px;
  padding: 0.9rem 1rem;
  background: var(--mn-elevated);
}}
ul, ol {{ margin: 0; padding-left: 1.5rem; }}
li + li {{ margin-top: 0.25rem; }}
.mn-task-list {{ list-style: none; padding-left: 0.25rem; }}
.mn-task-item {{ display: flex; align-items: flex-start; gap: 0.55rem; }}
.mn-task-item input[type="checkbox"] {{ margin-top: 0.42rem; accent-color: var(--mn-accent); }}
.mn-table-wrap {{ overflow-x: auto; }}
table {{
  width: 100%;
  border-collapse: collapse;
  font-size: 0.92rem;
}}
th, td {{
  padding: 0.55rem 0.75rem;
  border: 1px solid var(--mn-border);
}}
th {{ background: var(--mn-surface); font-weight: 600; }}
hr {{ border: 0; border-top: 1px solid var(--mn-border); margin: 1.5rem 0; }}
.mn-media {{ margin: 1rem 0; }}
.mn-media img {{
  display: block;
  max-width: 100%;
  height: auto;
  border-radius: 12px;
  border: 1px solid var(--mn-border);
}}
.mn-video-frame {{
  overflow: hidden;
  border-radius: 12px;
  border: 1px solid var(--mn-border);
  background: #000000;
}}
.mn-video-frame video {{
  display: block;
  width: 100%;
  max-height: 540px;
}}
.mn-media figcaption {{
  margin-top: 0.45rem;
  font-size: 0.82rem;
  color: var(--mn-muted);
}}
.mn-media-missing {{
  padding: 0.75rem 1rem;
  border-radius: 10px;
  border: 1px dashed var(--mn-border-strong);
  color: var(--mn-muted);
  font-size: 0.875rem;
}}
.mn-bookmark {{
  display: block;
  padding: 0.85rem 1rem;
  border-radius: 12px;
  border: 1px solid var(--mn-border);
  background: var(--mn-surface);
  color: inherit;
}}
.mn-bookmark-title {{ font-weight: 600; color: var(--mn-text); }}
.mn-bookmark-desc {{ font-size: 0.85rem; color: var(--mn-muted); margin-top: 0.2rem; }}
.mn-bookmark-url {{ font-size: 0.78rem; color: var(--mn-accent); margin-top: 0.3rem; word-break: break-all; }}
</style>
</head>
<body>
{cover_html}
<main class="mn-page">
  <header class="mn-page-header">
    <h1 class="mn-page-title">{escaped_title}</h1>
    {props_html}
  </header>
  <article class="mn-prose">
    {body_html}
  </article>
</main>
</body>
</html>
"#
    )
}

fn render_blocks_to_html(lines: &[String], resolved_assets: &HashMap<String, String>) -> String {
    let mut out = Vec::new();
    let mut i = 0usize;

    while i < lines.len() {
        let line = &lines[i];
        let trimmed = line.trim();

        if trimmed.is_empty() {
            i += 1;
            continue;
        }

        if let Some((f_char, f_len)) = detect_opening_fence(trimmed) {
            let info = trimmed[f_len..].trim();
            let (lang, title) = parse_code_fence_info(info);
            let mut code_lines = Vec::new();
            i += 1;
            while i < lines.len() {
                if is_closing_fence(lines[i].trim(), f_char, f_len) {
                    i += 1;
                    break;
                }
                code_lines.push(lines[i].as_str());
                i += 1;
            }
            let code_body = code_lines.join("\n");
            if lang.as_deref().is_some_and(|l| l.eq_ignore_ascii_case("bookmark")) {
                out.push(render_bookmark_block(&code_body, resolved_assets));
            } else {
                out.push(render_code_block(&code_body, lang.as_deref(), title.as_deref()));
            }
            continue;
        }

        if trimmed == "$$" {
            let mut math_lines = Vec::new();
            i += 1;
            while i < lines.len() {
                if lines[i].trim() == "$$" {
                    i += 1;
                    break;
                }
                math_lines.push(lines[i].as_str());
                i += 1;
            }
            out.push(format!(
                "<pre class=\"mn-math-block\"><code>{}</code></pre>",
                escape_html_text(&math_lines.join("\n"))
            ));
            continue;
        }

        if trimmed == ":::columns" {
            if let Some((html, next_idx)) = try_render_columns_block(lines, i, resolved_assets) {
                out.push(html);
                i = next_idx;
                continue;
            }
        }

        if trimmed.to_ascii_lowercase().starts_with("<details") {
            if let Some((html, next_idx)) = try_render_details_toggle(lines, i, resolved_assets) {
                out.push(html);
                i = next_idx;
                continue;
            }
        }

        if let Some((video_html, next_idx)) = try_render_video_block(lines, i, resolved_assets) {
            out.push(video_html);
            i = next_idx;
            continue;
        }

        if let Some(img_html) = try_render_standalone_image(trimmed, resolved_assets) {
            out.push(img_html);
            i += 1;
            continue;
        }

        if is_horizontal_rule(trimmed) {
            out.push("<hr />".to_string());
            i += 1;
            continue;
        }

        if let Some((level, heading_text)) = parse_atx_heading_for_html(trimmed) {
            let rendered = render_inline_markdown(&heading_text, resolved_assets);
            out.push(format!("<h{level}>{rendered}</h{level}>"));
            i += 1;
            continue;
        }

        if trimmed.starts_with('>') {
            let (html, next_idx) = render_blockquote_or_callout(lines, i, resolved_assets);
            out.push(html);
            i = next_idx;
            continue;
        }

        if i + 1 < lines.len()
            && split_table_row(line).is_some()
            && parse_table_delimiter_row(&lines[i + 1]).is_some()
        {
            let (html, next_idx) = render_table_block(lines, i, resolved_assets);
            out.push(html);
            i = next_idx;
            continue;
        }

        if parse_list_marker(line).is_some() {
            let (html, next_idx) = render_list_block(lines, i, resolved_assets);
            out.push(html);
            i = next_idx;
            continue;
        }

        let mut para_lines = Vec::new();
        while i < lines.len() {
            let cur = &lines[i];
            let cur_trimmed = cur.trim();
            if cur_trimmed.is_empty() {
                break;
            }
            if !para_lines.is_empty() && starts_block_construct(lines, i) {
                break;
            }
            para_lines.push(cur.as_str());
            i += 1;
        }
        out.push(render_paragraph_lines(&para_lines, resolved_assets));
    }

    out.join("\n")
}

fn starts_block_construct(lines: &[String], idx: usize) -> bool {
    let line = &lines[idx];
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return true;
    }
    if detect_opening_fence(trimmed).is_some()
        || trimmed == "$$"
        || trimmed == ":::columns"
        || trimmed.to_ascii_lowercase().starts_with("<details")
        || is_horizontal_rule(trimmed)
        || parse_atx_heading_for_html(trimmed).is_some()
        || trimmed.starts_with('>')
        || parse_list_marker(line).is_some()
        || parse_video_block(lines, idx).is_some()
        || parse_standalone_img_attrs(trimmed).is_some()
        || parse_standalone_md_image(trimmed).is_some()
    {
        return true;
    }
    idx + 1 < lines.len()
        && split_table_row(line).is_some()
        && parse_table_delimiter_row(&lines[idx + 1]).is_some()
}

fn parse_code_fence_info(raw_info: &str) -> (Option<String>, Option<String>) {
    let trimmed = raw_info.trim();
    if trimmed.is_empty() {
        return (None, None);
    }

    let mut title = None;
    let mut remaining = trimmed.to_string();
    if let Some(caps) = CODE_TITLE_RE.captures(trimmed) {
        let raw_t = caps
            .get(1)
            .or_else(|| caps.get(2))
            .or_else(|| caps.get(3))
            .map(|m| m.as_str().to_string());
        title = raw_t.map(|t| t.replace("\\\"", "\"").replace("\\'", "'").replace("\\\\", "\\"));
        let full = caps.get(0).expect("group 0");
        remaining = format!("{} {}", &trimmed[..full.start()], &trimmed[full.end()..])
            .trim()
            .to_string();
    }

    let lang = remaining
        .split_whitespace()
        .next()
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    (lang, title)
}

fn render_code_block(code: &str, lang: Option<&str>, title: Option<&str>) -> String {
    let header_label = match (title, lang) {
        (Some(t), Some(l)) => Some(format!("{t} ({l})")),
        (Some(t), None) => Some(t.to_string()),
        (None, Some(l)) => Some(l.to_string()),
        (None, None) => None,
    };
    let header_html = header_label
        .map(|lbl| format!("<div class=\"mn-code-header\">{}</div>", escape_html_text(&lbl)))
        .unwrap_or_default();
    format!(
        "<div class=\"mn-code-wrap\">{header_html}<pre><code>{}</code></pre></div>",
        escape_html_text(code)
    )
}

fn render_bookmark_block(yaml_body: &str, resolved_assets: &HashMap<String, String>) -> String {
    let val = parse_yaml_frontmatter_to_json(yaml_body);
    let Some(obj) = val.as_object() else {
        return render_code_block(yaml_body, Some("bookmark"), None);
    };
    let Some(raw_url) = obj.get("url").and_then(|v| v.as_str()) else {
        return render_code_block(yaml_body, Some("bookmark"), None);
    };
    let Some((safe_url, _)) = sanitize_link_url(raw_url, resolved_assets) else {
        return render_code_block(yaml_body, Some("bookmark"), None);
    };
    let title = obj
        .get("title")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(raw_url);
    let desc_html = obj
        .get("description")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(|d| format!("<div class=\"mn-bookmark-desc\">{}</div>", escape_html_text(d)))
        .unwrap_or_default();
    format!(
        "<a class=\"mn-bookmark\" href=\"{}\" target=\"_blank\" rel=\"noopener noreferrer\"><div class=\"mn-bookmark-title\">{}</div>{desc_html}<div class=\"mn-bookmark-url\">{}</div></a>",
        escape_html_text(&safe_url),
        escape_html_text(title),
        escape_html_text(&safe_url)
    )
}

fn try_render_columns_block(
    lines: &[String],
    start_idx: usize,
    resolved_assets: &HashMap<String, String>,
) -> Option<(String, usize)> {
    let mut depth = 1usize;
    let mut fence: Option<(char, usize)> = None;
    let mut end_idx = None;

    for (idx, line) in lines.iter().enumerate().skip(start_idx + 1) {
        let trimmed = line.trim();
        if let Some((f_char, f_len)) = fence {
            if is_closing_fence(trimmed, f_char, f_len) {
                fence = None;
            }
            continue;
        }
        if let Some((f_char, f_len)) = detect_opening_fence(trimmed) {
            fence = Some((f_char, f_len));
            continue;
        }
        if trimmed.starts_with(":::") && trimmed.len() > 3 && trimmed[3..].starts_with(|c: char| c.is_ascii_alphabetic()) {
            depth += 1;
        } else if trimmed == ":::" {
            depth -= 1;
            if depth == 0 {
                end_idx = Some(idx);
                break;
            }
        }
    }

    let end_idx = end_idx?;
    let mut cols_html = Vec::new();
    let mut cursor = start_idx + 1;
    while cursor < end_idx {
        let trimmed = lines[cursor].trim();
        if trimmed.is_empty() {
            cursor += 1;
            continue;
        }
        if trimmed != ":::column" {
            return None;
        }
        let mut col_depth = 1usize;
        let mut col_end = None;
        let mut col_fence: Option<(char, usize)> = None;
        for (j, col_line) in lines.iter().enumerate().take(end_idx).skip(cursor + 1) {
            let col_trimmed = col_line.trim();
            if let Some((f_char, f_len)) = col_fence {
                if is_closing_fence(col_trimmed, f_char, f_len) {
                    col_fence = None;
                }
                continue;
            }
            if let Some((f_char, f_len)) = detect_opening_fence(col_trimmed) {
                col_fence = Some((f_char, f_len));
                continue;
            }
            if col_trimmed.starts_with(":::")
                && col_trimmed.len() > 3
                && col_trimmed[3..].starts_with(|c: char| c.is_ascii_alphabetic())
            {
                col_depth += 1;
            } else if col_trimmed == ":::" {
                col_depth -= 1;
                if col_depth == 0 {
                    col_end = Some(j);
                    break;
                }
            }
        }
        let col_end = col_end?;
        let inner_html = render_blocks_to_html(&lines[cursor + 1..col_end], resolved_assets);
        cols_html.push(format!("<div class=\"mn-column\">{inner_html}</div>"));
        cursor = col_end + 1;
    }

    if cols_html.is_empty() {
        return None;
    }

    Some((
        format!("<div class=\"mn-columns\">{}</div>", cols_html.join("")),
        end_idx + 1,
    ))
}

fn try_render_details_toggle(
    lines: &[String],
    start_idx: usize,
    resolved_assets: &HashMap<String, String>,
) -> Option<(String, usize)> {
    let first_trimmed = lines[start_idx].trim();
    let lower_first = first_trimmed.to_ascii_lowercase();
    if !lower_first.starts_with("<details>") && !lower_first.starts_with("<details ") {
        return None;
    }

    if let Some((summary, body_str)) = parse_inline_details(first_trimmed) {
        let inner_lines: Vec<String> = body_str.split('\n').map(ToString::to_string).collect();
        let body_html = render_blocks_to_html(&inner_lines, resolved_assets);
        return Some((
            format!(
                "<details class=\"mn-toggle\"><summary>{}</summary><div class=\"mn-toggle-body\">{body_html}</div></details>",
                escape_html_text(&summary)
            ),
            start_idx + 1,
        ));
    }

    let mut depth: i32 = 0;
    let mut fence: Option<(char, usize)> = None;
    let mut end_idx = None;

    for (idx, line) in lines.iter().enumerate().skip(start_idx) {
        let trimmed = line.trim();
        if let Some((f_char, f_len)) = fence {
            if is_closing_fence(trimmed, f_char, f_len) {
                fence = None;
            }
            continue;
        }
        if let Some((f_char, f_len)) = detect_opening_fence(trimmed) {
            fence = Some((f_char, f_len));
            continue;
        }
        let lower = line.to_ascii_lowercase();
        let opens = lower.matches("<details>").count() + lower.matches("<details ").count();
        let closes = lower.matches("</details>").count();
        depth += opens as i32 - closes as i32;
        if depth <= 0 {
            end_idx = Some(idx);
            break;
        }
    }

    let end_idx = end_idx?;
    let mut inner_lines = Vec::new();
    let after_open = strip_prefix_ci(first_trimmed, "<details>")
        .map(str::trim)
        .unwrap_or("");
    if !after_open.is_empty() {
        inner_lines.push(after_open.to_string());
    }
    for line in &lines[start_idx + 1..end_idx] {
        inner_lines.push(line.clone());
    }
    let last_trimmed = lines[end_idx].trim();
    if let Some(before_close) = strip_suffix_ci(last_trimmed, "</details>") {
        let clean = before_close.trim();
        if !clean.is_empty() {
            inner_lines.push(clean.to_string());
        }
    }

    let joined = inner_lines.join("\n");
    let joined_trim = joined.trim_start();
    let after_sum_open = strip_prefix_ci(joined_trim, "<summary>")?;
    let close_sum_pos = after_sum_open.to_ascii_lowercase().find("</summary>")?;
    let summary_text = decode_basic_html_entities(after_sum_open[..close_sum_pos].trim());
    let rest_body = after_sum_open[close_sum_pos + "</summary>".len()..].trim();
    let body_lines: Vec<String> = rest_body.split('\n').map(ToString::to_string).collect();
    let body_html = render_blocks_to_html(&body_lines, resolved_assets);

    Some((
        format!(
            "<details class=\"mn-toggle\"><summary>{}</summary><div class=\"mn-toggle-body\">{body_html}</div></details>",
            escape_html_text(&summary_text)
        ),
        end_idx + 1,
    ))
}

fn parse_inline_details(line: &str) -> Option<(String, String)> {
    let after_open = strip_prefix_ci(line.trim(), "<details>")?.trim_start();
    let before_close = strip_suffix_ci(after_open.trim_end(), "</details>")?.trim();
    let after_sum = strip_prefix_ci(before_close, "<summary>")?;
    let close_pos = after_sum.to_ascii_lowercase().find("</summary>")?;
    let summary = decode_basic_html_entities(after_sum[..close_pos].trim());
    let body = after_sum[close_pos + "</summary>".len()..].trim().to_string();
    Some((summary, body))
}

fn strip_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    if !prefix.is_ascii() {
        return None;
    }
    if s.as_bytes()
        .get(..prefix.len())
        .is_some_and(|b| b.eq_ignore_ascii_case(prefix.as_bytes()))
    {
        Some(&s[prefix.len()..])
    } else {
        None
    }
}

fn strip_suffix_ci<'a>(s: &'a str, suffix: &str) -> Option<&'a str> {
    if !suffix.is_ascii() {
        return None;
    }
    let start = s.len().checked_sub(suffix.len())?;
    if s.as_bytes()
        .get(start..)
        .is_some_and(|b| b.eq_ignore_ascii_case(suffix.as_bytes()))
    {
        Some(&s[..start])
    } else {
        None
    }
}

fn starts_html_tag_ci(s: &str, tag: &str) -> bool {
    let Some(after_lt) = s.strip_prefix('<') else {
        return false;
    };
    let Some(after_tag) = strip_prefix_ci(after_lt, tag) else {
        return false;
    };
    after_tag
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_whitespace() || c == '>' || c == '/')
}

fn decode_basic_html_entities(s: &str) -> String {
    s.replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

struct MediaAttrs {
    src: String,
    alt: Option<String>,
    title: Option<String>,
    width: Option<u32>,
}

fn parse_html_attributes(attr_str: &str) -> Option<HashMap<String, String>> {
    let mut map = HashMap::new();
    let mut consumed = 0usize;
    for caps in HTML_ATTR_RE.captures_iter(attr_str) {
        let full = caps.get(0).expect("group 0");
        if !attr_str[consumed..full.start()].trim().is_empty() {
            return None;
        }
        consumed = full.end();
        let name = caps[1].to_ascii_lowercase();
        let val = caps
            .get(2)
            .or_else(|| caps.get(3))
            .or_else(|| caps.get(4))
            .map(|m| decode_basic_html_entities(m.as_str()))
            .unwrap_or_default();
        map.insert(name, val);
    }
    if !attr_str[consumed..].trim().is_empty() {
        return None;
    }
    Some(map)
}

fn parse_numeric_width(raw: Option<&String>) -> Option<u32> {
    let raw = raw?.trim();
    let digits = raw
        .strip_suffix("px")
        .or_else(|| raw.strip_suffix("PX"))
        .unwrap_or(raw);
    digits.parse::<u32>().ok().filter(|&w| (1..=2400).contains(&w))
}

fn parse_video_block(lines: &[String], start_idx: usize) -> Option<(MediaAttrs, usize)> {
    let first_trimmed = lines[start_idx].trim();
    if let Some(attrs) = parse_standalone_video_attrs(first_trimmed) {
        return Some((attrs, start_idx + 1));
    }

    if !first_trimmed.eq_ignore_ascii_case("<video") && !starts_html_tag_ci(first_trimmed, "video")
    {
        return None;
    }

    let mut joined = first_trimmed.to_string();
    for (idx, line) in lines.iter().enumerate().skip(start_idx + 1) {
        let trimmed = line.trim();
        if detect_opening_fence(trimmed).is_some() {
            return None;
        }
        joined.push('\n');
        joined.push_str(trimmed);
        if strip_suffix_ci(trimmed, "</video>").is_some() {
            if let Some(attrs) = parse_standalone_video_attrs(&joined) {
                return Some((attrs, idx + 1));
            }
            return None;
        }
    }
    None
}

fn parse_standalone_video_attrs(trimmed: &str) -> Option<MediaAttrs> {
    if !starts_html_tag_ci(trimmed, "video") {
        return None;
    }

    let open_end = find_html_tag_end(trimmed, 0)?;
    let raw_open_inner = &trimmed[6..open_end];
    let (stripped_attr_str, is_self_closing) = match raw_open_inner.strip_suffix('/') {
        Some(stripped) => (stripped, true),
        None => (raw_open_inner, false),
    };

    let (attr_str, inner_html) = if is_self_closing {
        if open_end + 1 != trimmed.len() {
            return None;
        }
        (stripped_attr_str, "")
    } else {
        let rest = &trimmed[open_end + 1..];
        let inner = strip_suffix_ci(rest.trim_end(), "</video>")?.trim();
        (stripped_attr_str, inner)
    };

    let attrs = parse_html_attributes(attr_str)?;
    let src = match attrs.get("src").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        Some(s) => s.to_string(),
        None => extract_source_tag_src(inner_html)?,
    };
    let width = parse_numeric_width(attrs.get("width"));
    let title = attrs
        .get("title")
        .filter(|s| !s.trim().is_empty())
        .cloned();
    Some(MediaAttrs {
        src,
        alt: None,
        title,
        width,
    })
}

fn extract_source_tag_src(inner: &str) -> Option<String> {
    let mut cursor = 0usize;
    while let Some(rel_lt) = inner[cursor..].find('<') {
        let tag_start = cursor + rel_lt;
        let slice = &inner[tag_start..];
        if starts_html_tag_ci(slice, "source") {
            let end = find_html_tag_end(slice, 0)?;
            let raw_inner = &slice[7..end];
            let attr_str = raw_inner.strip_suffix('/').unwrap_or(raw_inner);
            if let Some(attrs) = parse_html_attributes(attr_str) {
                if let Some(src) = attrs.get("src").map(|s| s.trim()).filter(|s| !s.is_empty()) {
                    return Some(src.to_string());
                }
            }
            cursor = tag_start + end + 1;
        } else {
            cursor = tag_start + 1;
        }
    }
    None
}

fn parse_standalone_img_attrs(trimmed: &str) -> Option<MediaAttrs> {
    if !starts_html_tag_ci(trimmed, "img") {
        return None;
    }
    let open_end = find_html_tag_end(trimmed, 0)?;
    if open_end + 1 != trimmed.len() {
        return None;
    }
    let raw_inner = &trimmed[4..open_end];
    let attr_str = raw_inner.strip_suffix('/').unwrap_or(raw_inner);
    let attrs = parse_html_attributes(attr_str)?;
    let src = attrs.get("src")?.trim().to_string();
    if src.is_empty() {
        return None;
    }
    Some(MediaAttrs {
        src,
        alt: attrs.get("alt").filter(|s| !s.is_empty()).cloned(),
        title: attrs.get("title").filter(|s| !s.is_empty()).cloned(),
        width: parse_numeric_width(attrs.get("width")),
    })
}

fn parse_standalone_md_image(trimmed: &str) -> Option<MediaAttrs> {
    if !trimmed.starts_with("![") {
        return None;
    }
    let close_bracket = find_matching_bracket(trimmed, 1)?;
    if trimmed.as_bytes().get(close_bracket + 1) != Some(&b'(') {
        return None;
    }
    let after_paren = close_bracket + 2;
    let close_offset = find_closing_paren(&trimmed[after_paren..])?;
    if after_paren + close_offset != trimmed.len() - 1 {
        return None;
    }
    let alt_raw = &trimmed[2..close_bracket];
    let inner = trimmed[after_paren..after_paren + close_offset].trim();
    let (src, title) = split_md_dest_and_title(inner)?;
    Some(MediaAttrs {
        src,
        alt: if alt_raw.is_empty() {
            None
        } else {
            Some(alt_raw.replace("\\[", "[").replace("\\]", "]").replace("\\\\", "\\"))
        },
        title,
        width: None,
    })
}

fn split_md_dest_and_title(inner: &str) -> Option<(String, Option<String>)> {
    let trimmed = inner.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (raw_url, rest) = if let Some(after_angle) = trimmed.strip_prefix('<') {
        let close = after_angle.find('>')?;
        (&after_angle[..close], after_angle[close + 1..].trim())
    } else {
        let split_at = trimmed.find(char::is_whitespace).unwrap_or(trimmed.len());
        (&trimmed[..split_at], trimmed[split_at..].trim())
    };
    if raw_url.is_empty() {
        return None;
    }
    let title = if rest.len() >= 2
        && ((rest.starts_with('"') && rest.ends_with('"'))
            || (rest.starts_with('\'') && rest.ends_with('\'')))
    {
        Some(
            rest[1..rest.len() - 1]
                .replace("\\\"", "\"")
                .replace("\\'", "'")
                .replace("\\\\", "\\"),
        )
    } else {
        None
    };
    Some((raw_url.to_string(), title))
}

fn format_unavailable_media_html(kind: &str, raw_src: &str) -> String {
    let trimmed = raw_src.trim();
    if is_external_or_non_file_ref(trimmed)
        || trimmed.contains(':')
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || trimmed.split(['/', '\\']).any(|seg| seg == "..")
    {
        format!("<div class=\"mn-media-missing\">Blocked {kind} source</div>")
    } else {
        format!(
            "<div class=\"mn-media-missing\">Unavailable {kind}: {}</div>",
            escape_html_text(trimmed)
        )
    }
}

fn try_render_video_block(
    lines: &[String],
    start_idx: usize,
    resolved_assets: &HashMap<String, String>,
) -> Option<(String, usize)> {
    let (media, next_idx) = parse_video_block(lines, start_idx)?;
    let Some(safe_src) = sanitize_media_url(&media.src, resolved_assets) else {
        return Some((format_unavailable_media_html("video", &media.src), next_idx));
    };
    let frame_style = media
        .width
        .map(|w| format!(" style=\"max-width: {w}px;\""))
        .unwrap_or_default();
    let title_attr = media
        .title
        .as_deref()
        .map(|t| format!(" title=\"{}\"", escape_html_text(t)))
        .unwrap_or_default();
    let caption = media
        .title
        .as_deref()
        .map(|t| format!("<figcaption>{}</figcaption>", escape_html_text(t)))
        .unwrap_or_default();
    Some((
        format!(
            "<figure class=\"mn-media mn-video-figure\"><div class=\"mn-video-frame\"{frame_style}><video src=\"{}\" controls preload=\"metadata\"{title_attr}></video></div>{caption}</figure>",
            escape_html_text(&safe_src)
        ),
        next_idx,
    ))
}

fn try_render_standalone_image(trimmed: &str, resolved_assets: &HashMap<String, String>) -> Option<String> {
    let media = parse_standalone_img_attrs(trimmed).or_else(|| parse_standalone_md_image(trimmed))?;
    let Some(safe_src) = sanitize_media_url(&media.src, resolved_assets) else {
        return Some(format_unavailable_media_html("image", &media.src));
    };
    let alt = escape_html_text(media.alt.as_deref().unwrap_or(""));
    let width_attr = media
        .width
        .map(|w| format!(" width=\"{w}\" style=\"max-width: {w}px;\""))
        .unwrap_or_default();
    let caption = media
        .title
        .as_deref()
        .map(|t| format!("<figcaption>{}</figcaption>", escape_html_text(t)))
        .unwrap_or_default();
    Some(format!(
        "<figure class=\"mn-media\"><img src=\"{}\" alt=\"{alt}\"{width_attr} />{caption}</figure>",
        escape_html_text(&safe_src)
    ))
}

fn is_horizontal_rule(trimmed: &str) -> bool {
    for marker in ['*', '-', '_'] {
        let mut count = 0usize;
        let mut valid = true;
        for ch in trimmed.chars() {
            if ch == marker {
                count += 1;
            } else if ch != ' ' && ch != '\t' {
                valid = false;
                break;
            }
        }
        if valid && count >= 3 {
            return true;
        }
    }
    false
}

fn parse_atx_heading_for_html(trimmed: &str) -> Option<(u8, String)> {
    let hashes = trimmed.chars().take_while(|&c| c == '#').count();
    if hashes == 0 || hashes > 6 {
        return None;
    }
    let rest = &trimmed[hashes..];
    if !rest.is_empty() && !rest.starts_with([' ', '\t']) {
        return None;
    }
    let content = rest.trim();
    if content.is_empty() {
        return None;
    }
    Some((hashes as u8, content.to_string()))
}

fn strip_blockquote_prefix(line: &str) -> Option<String> {
    let trimmed_start = line.trim_start();
    let after_gt = trimmed_start.strip_prefix('>')?;
    Some(after_gt.strip_prefix(' ').unwrap_or(after_gt).to_string())
}

fn render_blockquote_or_callout(
    lines: &[String],
    start_idx: usize,
    resolved_assets: &HashMap<String, String>,
) -> (String, usize) {
    let mut quoted_lines = Vec::new();
    let mut i = start_idx;
    while i < lines.len() {
        if let Some(stripped) = strip_blockquote_prefix(&lines[i]) {
            quoted_lines.push(stripped);
            i += 1;
        } else {
            break;
        }
    }

    if let Some(first) = quoted_lines.first() {
        if let Some(caps) = CALLOUT_HEADER_RE.captures(first.trim()) {
            let variant = caps[1].to_ascii_lowercase();
            let raw_title = caps.get(2).map(|m| m.as_str().trim()).unwrap_or("");
            let display_title = if raw_title.is_empty() {
                let mut chars = variant.chars();
                match chars.next() {
                    Some(first_ch) => format!("{}{}", first_ch.to_uppercase(), chars.as_str()),
                    None => "Note".to_string(),
                }
            } else {
                raw_title.to_string()
            };
            let body_html = render_blocks_to_html(&quoted_lines[1..], resolved_assets);
            return (
                format!(
                    "<div class=\"mn-callout mn-callout-{variant}\"><div class=\"mn-callout-title\">{}</div>{body_html}</div>",
                    escape_html_text(&display_title)
                ),
                i,
            );
        }
    }

    let inner_html = render_blocks_to_html(&quoted_lines, resolved_assets);
    (format!("<blockquote>{inner_html}</blockquote>"), i)
}

fn split_table_row(line: &str) -> Option<Vec<String>> {
    let trimmed = line.trim();
    if !trimmed.contains('|') {
        return None;
    }
    let inner = trimmed
        .strip_prefix('|')
        .unwrap_or(trimmed);
    let inner = inner
        .strip_suffix('|')
        .filter(|_| !trimmed.ends_with("\\|"))
        .unwrap_or(inner);

    let mut cells = Vec::new();
    let mut current = String::new();
    let mut chars = inner.chars().peekable();
    let mut in_code = false;
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            if let Some(&next) = chars.peek() {
                if next == '|' {
                    current.push('|');
                    chars.next();
                    continue;
                }
            }
            current.push('\\');
            continue;
        }
        if ch == '`' {
            in_code = !in_code;
            current.push(ch);
            continue;
        }
        if ch == '|' && !in_code {
            cells.push(current.trim().to_string());
            current.clear();
        } else {
            current.push(ch);
        }
    }
    cells.push(current.trim().to_string());
    if cells.is_empty() {
        None
    } else {
        Some(cells)
    }
}

#[derive(Clone, Copy)]
enum TableAlign {
    Default,
    Left,
    Center,
    Right,
}

fn parse_table_delimiter_row(line: &str) -> Option<Vec<TableAlign>> {
    let cells = split_table_row(line)?;
    let mut aligns = Vec::with_capacity(cells.len());
    for cell in cells {
        let t = cell.trim();
        let left_colon = t.starts_with(':');
        let right_colon = t.ends_with(':');
        let dashes = t.trim_matches(':');
        if dashes.len() < 3 || !dashes.chars().all(|c| c == '-') {
            return None;
        }
        let align = match (left_colon, right_colon) {
            (true, true) => TableAlign::Center,
            (true, false) => TableAlign::Left,
            (false, true) => TableAlign::Right,
            (false, false) => TableAlign::Default,
        };
        aligns.push(align);
    }
    Some(aligns)
}

fn render_table_block(
    lines: &[String],
    start_idx: usize,
    resolved_assets: &HashMap<String, String>,
) -> (String, usize) {
    let header_cells = split_table_row(&lines[start_idx]).unwrap_or_default();
    let aligns = parse_table_delimiter_row(&lines[start_idx + 1]).unwrap_or_default();
    let col_count = header_cells.len().max(aligns.len()).max(1);

    let align_attr = |col: usize| -> &'static str {
        match aligns.get(col).copied().unwrap_or(TableAlign::Default) {
            TableAlign::Left => " style=\"text-align: left;\"",
            TableAlign::Center => " style=\"text-align: center;\"",
            TableAlign::Right => " style=\"text-align: right;\"",
            TableAlign::Default => "",
        }
    };

    let mut head_html = String::from("<thead><tr>");
    for c in 0..col_count {
        let raw_cell = header_cells.get(c).map(String::as_str).unwrap_or("");
        head_html.push_str(&format!(
            "<th{}>{}</th>",
            align_attr(c),
            render_inline_markdown(raw_cell, resolved_assets)
        ));
    }
    head_html.push_str("</tr></thead>");

    let mut body_rows = Vec::new();
    let mut i = start_idx + 2;
    while i < lines.len() {
        let trimmed = lines[i].trim();
        if trimmed.is_empty() {
            break;
        }
        let Some(row_cells) = split_table_row(&lines[i]) else {
            break;
        };
        let mut row_html = String::from("<tr>");
        for c in 0..col_count {
            let raw_cell = row_cells.get(c).map(String::as_str).unwrap_or("");
            row_html.push_str(&format!(
                "<td{}>{}</td>",
                align_attr(c),
                render_inline_markdown(raw_cell, resolved_assets)
            ));
        }
        row_html.push_str("</tr>");
        body_rows.push(row_html);
        i += 1;
    }

    let body_html = if body_rows.is_empty() {
        String::new()
    } else {
        format!("<tbody>{}</tbody>", body_rows.join(""))
    };
    (
        format!("<div class=\"mn-table-wrap\"><table>{head_html}{body_html}</table></div>"),
        i,
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ListKind {
    Bullet,
    Ordered,
    Task,
}

struct ListMarker {
    indent: usize,
    kind: ListKind,
    start: u32,
    checked: bool,
    rest: String,
}

fn measure_indent(line: &str) -> usize {
    let mut cols = 0usize;
    for ch in line.chars() {
        match ch {
            ' ' => cols += 1,
            '\t' => cols += 2,
            _ => break,
        }
    }
    cols
}

fn strip_indent_columns(line: &str, cols_to_strip: usize) -> String {
    let mut remaining = cols_to_strip;
    let mut byte_idx = 0usize;
    for ch in line.chars() {
        if remaining == 0 {
            break;
        }
        match ch {
            ' ' => {
                remaining -= 1;
                byte_idx += 1;
            }
            '\t' => {
                remaining = remaining.saturating_sub(2);
                byte_idx += 1;
            }
            _ => break,
        }
    }
    line[byte_idx..].to_string()
}

fn parse_list_marker(line: &str) -> Option<ListMarker> {
    let indent = measure_indent(line);
    let trimmed = line.trim_start();
    if let Some(after_bullet) = trimmed
        .strip_prefix("- ")
        .or_else(|| trimmed.strip_prefix("* "))
        .or_else(|| trimmed.strip_prefix("+ "))
    {
        if let Some(task_rest) = after_bullet
            .strip_prefix("[ ] ")
            .or_else(|| after_bullet.strip_prefix("[ ]"))
        {
            return Some(ListMarker {
                indent,
                kind: ListKind::Task,
                start: 1,
                checked: false,
                rest: task_rest.trim_start().to_string(),
            });
        }
        if let Some(task_rest) = after_bullet
            .strip_prefix("[x] ")
            .or_else(|| after_bullet.strip_prefix("[X] "))
            .or_else(|| after_bullet.strip_prefix("[x]"))
            .or_else(|| after_bullet.strip_prefix("[X]"))
        {
            return Some(ListMarker {
                indent,
                kind: ListKind::Task,
                start: 1,
                checked: true,
                rest: task_rest.trim_start().to_string(),
            });
        }
        return Some(ListMarker {
            indent,
            kind: ListKind::Bullet,
            start: 1,
            checked: false,
            rest: after_bullet.to_string(),
        });
    }

    let digit_len = trimmed.chars().take_while(|c| c.is_ascii_digit()).count();
    if digit_len > 0 && digit_len <= 9 {
        let after_digits = &trimmed[digit_len..];
        if let Some(after_sep) = after_digits
            .strip_prefix(". ")
            .or_else(|| after_digits.strip_prefix(") "))
        {
            let start = trimmed[..digit_len].parse::<u32>().unwrap_or(1);
            return Some(ListMarker {
                indent,
                kind: ListKind::Ordered,
                start,
                checked: false,
                rest: after_sep.to_string(),
            });
        }
    }

    None
}

fn render_list_block(
    lines: &[String],
    start_idx: usize,
    resolved_assets: &HashMap<String, String>,
) -> (String, usize) {
    let first = parse_list_marker(&lines[start_idx]).expect("list marker");
    let base_indent = first.indent;
    let list_kind = first.kind;
    let start_num = first.start;

    let mut items_html = Vec::new();
    let mut i = start_idx;

    while i < lines.len() {
        let Some(marker) = parse_list_marker(&lines[i]) else {
            break;
        };
        if marker.indent != base_indent || marker.kind != list_kind {
            break;
        }

        let mut child_lines = Vec::new();
        let mut j = i + 1;
        while j < lines.len() {
            let next_line = &lines[j];
            if next_line.trim().is_empty() {
                let mut look = j + 1;
                while look < lines.len() && lines[look].trim().is_empty() {
                    look += 1;
                }
                if look < lines.len() {
                    if let Some(ahead) = parse_list_marker(&lines[look]) {
                        if ahead.indent == base_indent && ahead.kind == list_kind && look == j + 1
                        {
                            j = look;
                            break;
                        }
                    }
                    if measure_indent(&lines[look]) > base_indent {
                        child_lines.push(String::new());
                        j += 1;
                        continue;
                    }
                }
                break;
            }
            if measure_indent(next_line) > base_indent {
                child_lines.push(strip_indent_columns(next_line, base_indent + 2));
                j += 1;
                continue;
            }
            break;
        }

        let main_html = render_inline_markdown(marker.rest.trim(), resolved_assets);
        let nested_html = if child_lines.iter().any(|l| !l.trim().is_empty()) {
            render_blocks_to_html(&child_lines, resolved_assets)
        } else {
            String::new()
        };

        if list_kind == ListKind::Task {
            let checked_attr = if marker.checked { " checked" } else { "" };
            items_html.push(format!(
                "<li class=\"mn-task-item\"><input type=\"checkbox\" disabled{checked_attr} /><div><span>{main_html}</span>{nested_html}</div></li>"
            ));
        } else {
            items_html.push(format!("<li>{main_html}{nested_html}</li>"));
        }

        i = j;
    }

    let list_html = match list_kind {
        ListKind::Task => format!("<ul class=\"mn-task-list\">{}</ul>", items_html.join("")),
        ListKind::Bullet => format!("<ul>{}</ul>", items_html.join("")),
        ListKind::Ordered => {
            if start_num != 1 {
                format!("<ol start=\"{start_num}\">{}</ol>", items_html.join(""))
            } else {
                format!("<ol>{}</ol>", items_html.join(""))
            }
        }
    };
    (list_html, i)
}

fn render_paragraph_lines(lines: &[&str], resolved_assets: &HashMap<String, String>) -> String {
    let mut parts = Vec::with_capacity(lines.len());
    for (idx, line) in lines.iter().enumerate() {
        let is_last = idx + 1 == lines.len();
        if !is_last && line.ends_with('\\') && !line.ends_with("\\\\") {
            let trimmed = line[..line.len() - 1].trim_end();
            parts.push(format!(
                "{}<br />",
                render_inline_markdown(trimmed, resolved_assets)
            ));
        } else if !is_last && line.ends_with("  ") {
            let trimmed = line.trim_end();
            parts.push(format!(
                "{}<br />",
                render_inline_markdown(trimmed, resolved_assets)
            ));
        } else {
            let rendered = render_inline_markdown(line.trim(), resolved_assets);
            if !is_last {
                parts.push(format!("{rendered} "));
            } else {
                parts.push(rendered);
            }
        }
    }
    format!("<p>{}</p>", parts.join(""))
}

fn render_inline_markdown(input: &str, resolved_assets: &HashMap<String, String>) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0usize;

    while i < bytes.len() {
        let b = bytes[i];

        if b == b'\\' && i + 1 < bytes.len() {
            let next_ch = input[i + 1..].chars().next().expect("valid char");
            if next_ch.is_ascii_punctuation() {
                push_html_escaped_char(&mut out, next_ch);
                i += 1 + next_ch.len_utf8();
                continue;
            }
        }

        if b == b'`' {
            let mut tick_len = 0usize;
            while i + tick_len < bytes.len() && bytes[i + tick_len] == b'`' {
                tick_len += 1;
            }
            if let Some(close_pos) = find_closing_ticks(bytes, i + tick_len, tick_len) {
                let raw_code = &input[i + tick_len..close_pos];
                let trimmed_code = if raw_code.len() >= 2
                    && raw_code.starts_with(' ')
                    && raw_code.ends_with(' ')
                    && raw_code.trim().is_empty().eq(&false)
                {
                    &raw_code[1..raw_code.len() - 1]
                } else {
                    raw_code
                };
                out.push_str(&format!("<code>{}</code>", escape_html_text(trimmed_code)));
                i = close_pos + tick_len;
                continue;
            }
            for _ in 0..tick_len {
                out.push('`');
            }
            i += tick_len;
            continue;
        }

        if b == b'$' && !input[i..].starts_with("$$") {
            if let Some((latex, end_idx)) = try_parse_inline_math(input, i) {
                out.push_str(&format!(
                    "<code class=\"mn-math-inline\">{}</code>",
                    escape_html_text(latex)
                ));
                i = end_idx;
                continue;
            }
        }

        if input[i..].starts_with("![") {
            if let Some((html, end_idx)) = try_render_inline_image(input, i, resolved_assets) {
                out.push_str(&html);
                i = end_idx;
                continue;
            }
        }

        if input[i..].starts_with("[[") {
            if let Some(rel_end) = input[i + 2..].find("]]") {
                let inner = &input[i + 2..i + 2 + rel_end];
                if !inner.is_empty() && !inner.contains('[') && !inner.contains(']') {
                    let display = match inner.split_once('|') {
                        Some((_, alias)) if !alias.trim().is_empty() => alias.trim(),
                        Some((target, _)) => target.trim(),
                        None => inner.trim(),
                    };
                    out.push_str(&format!(
                        "<span class=\"mn-wikilink\">{}</span>",
                        escape_html_text(display)
                    ));
                    i = i + 2 + rel_end + 2;
                    continue;
                }
            }
        }

        if b == b'[' {
            if let Some((html, end_idx)) = try_render_inline_link(input, i, resolved_assets) {
                out.push_str(&html);
                i = end_idx;
                continue;
            }
        }

        if b == b'<' {
            if let Some((html, end_idx)) = try_render_safe_inline_html(input, i, resolved_assets) {
                out.push_str(&html);
                i = end_idx;
                continue;
            }
        }

        if input[i..].starts_with("**") {
            if let Some((inner, end_idx)) = find_paired_delim(input, i, "**", false) {
                out.push_str(&format!(
                    "<strong>{}</strong>",
                    render_inline_markdown(inner, resolved_assets)
                ));
                i = end_idx;
                continue;
            }
        }

        if input[i..].starts_with("__") {
            if let Some((inner, end_idx)) = find_paired_delim(input, i, "__", true) {
                out.push_str(&format!(
                    "<strong>{}</strong>",
                    render_inline_markdown(inner, resolved_assets)
                ));
                i = end_idx;
                continue;
            }
        }

        if input[i..].starts_with("~~") {
            if let Some((inner, end_idx)) = find_paired_delim(input, i, "~~", false) {
                out.push_str(&format!(
                    "<del>{}</del>",
                    render_inline_markdown(inner, resolved_assets)
                ));
                i = end_idx;
                continue;
            }
        }

        if input[i..].starts_with("==") {
            if let Some((inner, end_idx)) = find_paired_delim(input, i, "==", false) {
                out.push_str(&format!(
                    "<mark>{}</mark>",
                    render_inline_markdown(inner, resolved_assets)
                ));
                i = end_idx;
                continue;
            }
        }

        if b == b'*' {
            if let Some((inner, end_idx)) = find_paired_delim(input, i, "*", false) {
                out.push_str(&format!(
                    "<em>{}</em>",
                    render_inline_markdown(inner, resolved_assets)
                ));
                i = end_idx;
                continue;
            }
        }

        if b == b'_' {
            if let Some((inner, end_idx)) = find_paired_delim(input, i, "_", true) {
                out.push_str(&format!(
                    "<em>{}</em>",
                    render_inline_markdown(inner, resolved_assets)
                ));
                i = end_idx;
                continue;
            }
        }

        let ch = input[i..].chars().next().expect("valid char");
        push_html_escaped_char(&mut out, ch);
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

fn try_parse_inline_math(input: &str, start: usize) -> Option<(&str, usize)> {
    let rest = &input[start + 1..];
    let first = rest.chars().next()?;
    if first.is_whitespace() {
        return None;
    }
    let bytes = rest.as_bytes();
    let mut j = 0usize;
    while j < bytes.len() {
        if bytes[j] == b'\\' && j + 1 < bytes.len() {
            j += 2;
            continue;
        }
        if bytes[j] == b'$' {
            if j == 0 {
                return None;
            }
            let inner = &rest[..j];
            if inner.ends_with(char::is_whitespace) {
                return None;
            }
            return Some((inner, start + 1 + j + 1));
        }
        j += 1;
    }
    None
}

fn try_render_inline_image(
    input: &str,
    start: usize,
    resolved_assets: &HashMap<String, String>,
) -> Option<(String, usize)> {
    let close_bracket = find_matching_bracket(input, start + 1)?;
    if input.as_bytes().get(close_bracket + 1) != Some(&b'(') {
        return None;
    }
    let after_paren = close_bracket + 2;
    let close_offset = find_closing_paren(&input[after_paren..])?;
    let alt = &input[start + 2..close_bracket];
    let inner = &input[after_paren..after_paren + close_offset];
    let (src, title) = split_md_dest_and_title(inner)?;
    let end_idx = after_paren + close_offset + 1;
    if let Some(safe_src) = sanitize_media_url(&src, resolved_assets) {
        let title_attr = title
            .as_deref()
            .map(|t| format!(" title=\"{}\"", escape_html_text(t)))
            .unwrap_or_default();
        Some((
            format!(
                "<img src=\"{}\" alt=\"{}\"{title_attr} class=\"mn-inline-img\" />",
                escape_html_text(&safe_src),
                escape_html_text(alt)
            ),
            end_idx,
        ))
    } else {
        Some((escape_html_text(alt), end_idx))
    }
}

fn try_render_inline_link(
    input: &str,
    start: usize,
    resolved_assets: &HashMap<String, String>,
) -> Option<(String, usize)> {
    let close_bracket = find_matching_bracket(input, start)?;
    if input.as_bytes().get(close_bracket + 1) != Some(&b'(') {
        return None;
    }
    let after_paren = close_bracket + 2;
    let close_offset = find_closing_paren(&input[after_paren..])?;
    let label = &input[start + 1..close_bracket];
    let inner = &input[after_paren..after_paren + close_offset];
    let (url, title) = split_md_dest_and_title(inner)?;
    let end_idx = after_paren + close_offset + 1;
    let rendered_label = render_inline_markdown(label, resolved_assets);

    if let Some((safe_url, is_external)) = sanitize_link_url(&url, resolved_assets) {
        let title_attr = title
            .as_deref()
            .map(|t| format!(" title=\"{}\"", escape_html_text(t)))
            .unwrap_or_default();
        let target_attr = if is_external {
            " target=\"_blank\" rel=\"noopener noreferrer\""
        } else {
            ""
        };
        Some((
            format!(
                "<a href=\"{}\"{title_attr}{target_attr}>{rendered_label}</a>",
                escape_html_text(&safe_url)
            ),
            end_idx,
        ))
    } else {
        Some((rendered_label, end_idx))
    }
}

fn try_render_safe_inline_html(
    input: &str,
    start: usize,
    resolved_assets: &HashMap<String, String>,
) -> Option<(String, usize)> {
    let slice = &input[start..];
    for br_pat in ["<br>", "<br/>", "<br />"] {
        if strip_prefix_ci(slice, br_pat).is_some() {
            return Some(("<br />".to_string(), start + br_pat.len()));
        }
    }
    for tag in ["u", "mark"] {
        let open_pat = format!("<{tag}>");
        let close_pat = format!("</{tag}>");
        if strip_prefix_ci(slice, &open_pat).is_some() {
            let after_open = &slice[open_pat.len()..];
            if let Some(close_rel) = after_open.to_ascii_lowercase().find(&close_pat) {
                let inner = &after_open[..close_rel];
                let rendered = render_inline_markdown(inner, resolved_assets);
                return Some((
                    format!("<{tag}>{rendered}</{tag}>"),
                    start + open_pat.len() + close_rel + close_pat.len(),
                ));
            }
        }
    }
    None
}

fn find_paired_delim<'a>(
    input: &'a str,
    start: usize,
    delim: &str,
    require_word_boundary: bool,
) -> Option<(&'a str, usize)> {
    if require_word_boundary {
        let prev_is_alnum = input[..start]
            .chars()
            .next_back()
            .is_some_and(char::is_alphanumeric);
        if prev_is_alnum {
            return None;
        }
    }

    let after_open = start + delim.len();
    let rest = &input[after_open..];
    let first_ch = rest.chars().next()?;
    if first_ch.is_whitespace() {
        return None;
    }

    let mut search = after_open;
    while let Some(rel_pos) = input[search..].find(delim) {
        let close_pos = search + rel_pos;
        if close_pos == after_open || is_escaped_at(input, close_pos) {
            search = close_pos + delim.len();
            continue;
        }
        let inner = &input[after_open..close_pos];
        if inner.ends_with(char::is_whitespace) {
            search = close_pos + delim.len();
            continue;
        }
        if delim == "*" && inner.starts_with('*') {
            return None;
        }
        let after_close = close_pos + delim.len();
        if require_word_boundary {
            let next_is_alnum = input[after_close..]
                .chars()
                .next()
                .is_some_and(char::is_alphanumeric);
            if next_is_alnum {
                search = after_close;
                continue;
            }
        }
        return Some((inner, after_close));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::fs::VaultFs;
    use std::io::Read;
    use tempfile::tempdir;
    use zip::CompressionMethod;

    #[test]
    fn test_export_markdown_zip_bundles_video_cover_image_rewrites_links_and_blocks_traversal() {
        let tmp = tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        let outside_file = tmp.path().join("outside.png");
        std::fs::create_dir_all(vault_dir.join("assets")).unwrap();
        std::fs::write(&outside_file, b"SECRET_OUTSIDE_BYTES").unwrap();

        let banner_bytes = b"\x89PNG_BANNER_BYTES";
        let shot_bytes = b"\x89PNG_SHOT_BYTES";
        let clip_bytes = b"MP4_VIDEO_BYTES_0123456789";

        std::fs::write(vault_dir.join("assets").join("banner.png"), banner_bytes).unwrap();
        std::fs::write(vault_dir.join("assets").join("shot.png"), shot_bytes).unwrap();
        std::fs::write(vault_dir.join("assets").join("clip.mp4"), clip_bytes).unwrap();

        let vault = VaultFs::open(vault_dir).unwrap();
        let md = concat!(
            "---\n",
            "title: Demo Guide\n",
            "cover: \"../assets/banner.png\"\n",
            "---\n\n",
            "![Shot](../assets/shot.png)\n\n",
            "<video src=\"../assets/clip.mp4\" controls></video>\n\n",
            "![Missing](../assets/missing.png)\n\n",
            "![Evil](../../outside.png)\n"
        );
        vault.write_note_atomic("Guides/Demo.md", md).unwrap();

        let zip_path = tmp.path().join("out").join("demo-md.zip");
        let receipt = export_note_bundle(&vault, "Guides/Demo.md", ExportFormat::MarkdownZip, &zip_path)
            .unwrap();

        assert_eq!(receipt.format, ExportFormat::MarkdownZip);
        assert_eq!(
            serde_json::to_value(receipt.format).unwrap(),
            serde_json::json!("markdown_zip")
        );
        assert!(receipt.total_bytes > 0);
        assert!(receipt
            .included_assets
            .contains(&"assets/banner.png".to_string()));
        assert!(receipt
            .included_assets
            .contains(&"assets/shot.png".to_string()));
        assert!(receipt
            .included_assets
            .contains(&"assets/clip.mp4".to_string()));
        assert!(receipt
            .missing_assets
            .contains(&"../assets/missing.png".to_string()));

        let zip_file = std::fs::File::open(&zip_path).unwrap();
        let mut archive = zip::ZipArchive::new(zip_file).unwrap();

        let mut names = Vec::new();
        for i in 0..archive.len() {
            names.push(archive.by_index(i).unwrap().name().to_string());
        }
        assert!(
            !names.iter().any(|n| n.contains("outside.png")),
            "outside.png must NEVER be bundled in ZIP: {names:?}"
        );

        {
            let mut banner_entry = archive.by_name("assets/banner.png").unwrap();
            assert_eq!(banner_entry.compression(), CompressionMethod::Stored);
            let mut buf = Vec::new();
            banner_entry.read_to_end(&mut buf).unwrap();
            assert_eq!(buf, banner_bytes);
        }
        {
            let mut shot_entry = archive.by_name("assets/shot.png").unwrap();
            assert_eq!(shot_entry.compression(), CompressionMethod::Stored);
            let mut buf = Vec::new();
            shot_entry.read_to_end(&mut buf).unwrap();
            assert_eq!(buf, shot_bytes);
        }
        {
            let mut clip_entry = archive.by_name("assets/clip.mp4").unwrap();
            assert_eq!(clip_entry.compression(), CompressionMethod::Stored);
            let mut buf = Vec::new();
            clip_entry.read_to_end(&mut buf).unwrap();
            assert_eq!(buf, clip_bytes);
        }
        {
            let mut md_entry = archive.by_name("Demo.md").unwrap();
            assert_eq!(md_entry.compression(), CompressionMethod::Deflated);
            let mut out_md = String::new();
            md_entry.read_to_string(&mut out_md).unwrap();
            assert!(out_md.contains("cover: assets/banner.png") || out_md.contains("cover: \"assets/banner.png\""));
            assert!(out_md.contains("![Shot](assets/shot.png)"));
            assert!(out_md.contains("<video src=\"assets/clip.mp4\" controls></video>"));
            assert!(!out_md.contains("../assets/banner.png"));
            assert!(!out_md.contains("../assets/shot.png"));
            assert!(!out_md.contains("../assets/clip.mp4"));
        }
    }

    #[test]
    fn test_export_html_zip_renders_escaped_apple_html_with_video_player() {
        let tmp = tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        std::fs::create_dir_all(vault_dir.join("assets")).unwrap();

        let banner_bytes = b"\x89PNG_BANNER_BYTES";
        let shot_bytes = b"\x89PNG_SHOT_BYTES";
        let clip_bytes = b"MP4_VIDEO_BYTES_0123456789";

        std::fs::write(vault_dir.join("assets").join("banner.png"), banner_bytes).unwrap();
        std::fs::write(vault_dir.join("assets").join("shot.png"), shot_bytes).unwrap();
        std::fs::write(vault_dir.join("assets").join("clip.mp4"), clip_bytes).unwrap();

        let vault = VaultFs::open(vault_dir).unwrap();
        let md = concat!(
            "---\n",
            "title: \"Demo <script>alert(1)</script>\"\n",
            "cover: \"../assets/banner.png\"\n",
            "status: In Progress\n",
            "---\n\n",
            "## Walkthrough\n\n",
            "Watch out for <script>alert(1)</script> injection.\n\n",
            "![Shot](../assets/shot.png)\n\n",
            "<video src=\"../assets/clip.mp4\" controls></video>\n"
        );
        vault.write_note_atomic("Guides/Demo.md", md).unwrap();

        let zip_path = tmp.path().join("out").join("demo-html.zip");
        let receipt = export_note_bundle(&vault, "Guides/Demo.md", ExportFormat::HtmlZip, &zip_path)
            .unwrap();

        assert_eq!(receipt.format, ExportFormat::HtmlZip);
        assert_eq!(
            serde_json::to_value(receipt.format).unwrap(),
            serde_json::json!("html_zip")
        );

        let zip_file = std::fs::File::open(&zip_path).unwrap();
        let mut archive = zip::ZipArchive::new(zip_file).unwrap();

        {
            let mut clip_entry = archive.by_name("assets/clip.mp4").unwrap();
            assert_eq!(clip_entry.compression(), CompressionMethod::Stored);
            let mut buf = Vec::new();
            clip_entry.read_to_end(&mut buf).unwrap();
            assert_eq!(buf, clip_bytes);
        }

        let mut html_entry = archive.by_name("index.html").unwrap();
        assert_eq!(html_entry.compression(), CompressionMethod::Deflated);
        let mut html = String::new();
        html_entry.read_to_string(&mut html).unwrap();

        assert!(html.contains("<video src=\"assets/clip.mp4\" controls"));
        assert!(html.contains("<img src=\"assets/shot.png\""));
        assert!(html.contains("<img src=\"assets/banner.png\""));
        assert!(!html.contains("<script>alert(1)</script>"));
        assert!(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
    }

    #[test]
    fn test_export_blocks_symlinks_escaping_root_disambiguates_collisions_and_escapes_all_blocks() {
        let tmp = tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        let outside_dir = tmp.path().join("outside");
        std::fs::create_dir_all(vault_dir.join("assets")).unwrap();
        std::fs::create_dir_all(vault_dir.join("Guides")).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        std::fs::write(outside_dir.join("secret.png"), b"OUTSIDE_SECRET").unwrap();
        std::fs::write(vault_dir.join("assets").join("clip.mp4"), b"ASSET_CLIP").unwrap();
        std::fs::write(vault_dir.join("Guides").join("clip.mp4"), b"GUIDE_CLIP").unwrap();

        // Symlink/junction inside vault pointing outside vault root
        let escape_link = vault_dir.join("assets").join("escape_dir");
        #[cfg(windows)]
        {
            let status = std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &escape_link.to_string_lossy(),
                    &outside_dir.to_string_lossy(),
                ])
                .output()
                .expect("run mklink /J");
            assert!(status.status.success());
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside_dir, &escape_link).unwrap();
        }

        let vault = VaultFs::open(vault_dir).unwrap();
        let md = concat!(
            "---\n",
            "title: \"Rich & <script>alert(1)</script>\"\n",
            "cover: \"gradient:mist\"\n",
            "owner: \"<img src=x onerror=alert(1)>\"\n",
            "---\n\n",
            "```markdown\n",
            "![Fenced](../assets/clip.mp4)\n",
            "<script>alert(1)</script>\n",
            "```\n\n",
            "> [!warning] Watch <script>alert(1)</script>\n",
            "> Careful **bold** and `inline <script>alert(1)</script>`\n\n",
            "<details>\n",
            "<summary>Toggle <script>alert(1)</script></summary>\n\n",
            "- [x] Done task <script>alert(1)</script>\n",
            "- [ ] Open task\n\n",
            "</details>\n\n",
            "| Col <script>alert(1)</script> | Link |\n",
            "| :--- | ---: |\n",
            "| Cell <script>alert(1)</script> | [Click](javascript:alert(1)) |\n\n",
            "<video src=\"../assets/clip.mp4\" width=\"640\" title=\"Caption <script>alert(1)</script>\" controls></video>\n",
            "<video src=\"./clip.mp4\" controls></video>\n",
            "<video src=\"javascript:alert(1)\" controls></video>\n",
            "<img src=\"file:///C:/secret.png\" />\n",
            "![EscapeLink](../assets/escape_dir/secret.png)\n"
        );
        vault.write_note_atomic("Guides/Security.md", md).unwrap();

        let md_zip = tmp.path().join("sec-md.zip");
        let md_receipt =
            export_note_bundle(&vault, "Guides/Security.md", ExportFormat::MarkdownZip, &md_zip)
                .unwrap();
        assert_eq!(
            md_receipt.included_assets,
            vec!["assets/clip.mp4".to_string(), "assets/clip-2.mp4".to_string()]
        );
        assert!(md_receipt.missing_assets.is_empty());

        let md_archive = zip::ZipArchive::new(std::fs::File::open(&md_zip).unwrap()).unwrap();
        assert!(md_archive.file_names().all(|n| !n.contains("secret.png")));

        let mut md_archive = md_archive;
        let mut out_md = String::new();
        md_archive
            .by_name("Security.md")
            .unwrap()
            .read_to_string(&mut out_md)
            .unwrap();
        assert!(out_md.contains("![Fenced](../assets/clip.mp4)"));
        assert!(out_md.contains("<video src=\"assets/clip.mp4\""));
        assert!(out_md.contains("<video src=\"assets/clip-2.mp4\" controls></video>"));

        let html_zip = tmp.path().join("sec-html.zip");
        export_note_bundle(&vault, "Guides/Security.md", ExportFormat::HtmlZip, &html_zip).unwrap();
        let mut html_archive = zip::ZipArchive::new(std::fs::File::open(&html_zip).unwrap()).unwrap();
        let mut html = String::new();
        html_archive
            .by_name("index.html")
            .unwrap()
            .read_to_string(&mut html)
            .unwrap();

        assert_eq!(
            serde_json::from_str::<ExportFormat>("\"markdown_zip\"").unwrap(),
            ExportFormat::MarkdownZip
        );
        assert_eq!(
            serde_json::from_str::<ExportFormat>("\"html_zip\"").unwrap(),
            ExportFormat::HtmlZip
        );
        assert!(!html.contains("<script>"));
        assert!(!html.contains("<img src=x onerror="));
        assert!(html.contains("&lt;img src=x onerror=alert(1)&gt;"));
        assert!(!html.contains("javascript:alert(1)"));
        assert!(!html.contains("file:///C:/secret.png"));
        assert!(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
        assert!(html.contains("mn-callout-warning"));
        assert!(html.contains("<details class=\"mn-toggle\">"));
        assert!(html.contains("type=\"checkbox\" disabled checked"));
        assert!(html.contains("<table><thead><tr>"));
        assert!(html.contains("max-width: 640px;"));
        assert!(html.contains("<figcaption>Caption &lt;script&gt;alert(1)&lt;/script&gt;</figcaption>"));
        assert!(html.contains("<video src=\"assets/clip-2.mp4\" controls"));
    }

    #[test]
    fn test_export_html_zip_handles_cjk_around_angle_brackets_and_multiline_video_source_blocks() {
        let tmp = tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        std::fs::create_dir_all(vault_dir.join("assets")).unwrap();

        let clip_bytes = b"MULTILINE_VIDEO_BYTES";
        let clip2_bytes = b"MULTILINE_ATTR_VIDEO_BYTES";
        std::fs::write(vault_dir.join("assets").join("clip.mp4"), clip_bytes).unwrap();
        std::fs::write(vault_dir.join("assets").join("clip2.mp4"), clip2_bytes).unwrap();

        let vault = VaultFs::open(vault_dir).unwrap();
        let md = concat!(
            "---\n",
            "title: \"中文比较 < 测试\"\n",
            "---\n\n",
            "对比表达式 x < 中文 以及 <你好 和 <中>文 <u>中文 <script>alert(1)</script></u>。\n\n",
            "<details>\n",
            "<summary>中文折叠标题</summary>\n\n",
            "折叠内容里也有 <你好世界 和 y < 汉字。\n\n",
            "</details>\n\n",
            "正文紧接视频：\n",
            "<video controls width=\"480\" title=\"多行视频\">\n",
            "  <source src=\"../assets/clip.mp4\" type=\"video/mp4\" />\n",
            "</video>\n\n",
            "<video\n",
            "  src=\"../assets/clip2.mp4\"\n",
            "  controls>\n",
            "</video>\n"
        );
        vault.write_note_atomic("Guides/CjkAndVideo.md", md).unwrap();

        let zip_path = tmp.path().join("cjk-video.zip");
        let receipt =
            export_note_bundle(&vault, "Guides/CjkAndVideo.md", ExportFormat::HtmlZip, &zip_path)
                .unwrap();

        assert_eq!(
            receipt.included_assets,
            vec!["assets/clip.mp4".to_string(), "assets/clip2.mp4".to_string()]
        );
        assert!(receipt.missing_assets.is_empty());

        let mut archive = zip::ZipArchive::new(std::fs::File::open(&zip_path).unwrap()).unwrap();
        let mut html = String::new();
        archive
            .by_name("index.html")
            .unwrap()
            .read_to_string(&mut html)
            .unwrap();

        assert!(html.contains("x &lt; 中文"));
        assert!(html.contains("&lt;你好"));
        assert!(html.contains("&lt;中&gt;文"));
        assert!(html.contains("<u>中文 &lt;script&gt;alert(1)&lt;/script&gt;</u>"));
        assert!(html.contains("y &lt; 汉字"));
        assert!(html.contains("<video src=\"assets/clip.mp4\" controls preload=\"metadata\" title=\"多行视频\"></video>"));
        assert!(html.contains("<video src=\"assets/clip2.mp4\" controls preload=\"metadata\"></video>"));
        assert!(html.contains("max-width: 480px;"));
        assert!(html.contains("<figcaption>多行视频</figcaption>"));
        assert!(!html.contains("&lt;video"));
        assert!(!html.contains("<script>"));
    }

    #[test]
    fn test_export_html_zip_does_not_collide_missing_nested_asset_with_root_asset() {
        let tmp = tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        std::fs::create_dir_all(vault_dir.join("assets")).unwrap();
        std::fs::create_dir_all(vault_dir.join("Guides")).unwrap();

        let img_bytes = b"\x89PNG_ROOT_ASSET";
        let clip_bytes = b"MP4_ROOT_CLIP";
        std::fs::write(vault_dir.join("assets").join("a.png"), img_bytes).unwrap();
        std::fs::write(vault_dir.join("assets").join("clip.mp4"), clip_bytes).unwrap();
        // Deliberately do NOT create vault_dir/Guides/assets/a.png or Guides/assets/clip.mp4

        let vault = VaultFs::open(vault_dir).unwrap();
        let md = concat!(
            "---\n",
            "title: Nested Asset Collision Check\n",
            "---\n\n",
            "![Valid](../assets/a.png)\n\n",
            "![Missing](assets/a.png)\n\n",
            "<video src=\"../assets/clip.mp4\" controls></video>\n\n",
            "<video src=\"assets/clip.mp4\" controls></video>\n"
        );
        vault.write_note_atomic("Guides/Doc.md", md).unwrap();

        let zip_path = tmp.path().join("nested-collision.zip");
        let receipt =
            export_note_bundle(&vault, "Guides/Doc.md", ExportFormat::HtmlZip, &zip_path).unwrap();

        assert_eq!(
            receipt.included_assets,
            vec!["assets/a.png".to_string(), "assets/clip.mp4".to_string()]
        );
        assert_eq!(
            receipt.missing_assets,
            vec!["assets/a.png".to_string(), "assets/clip.mp4".to_string()]
        );

        let mut archive = zip::ZipArchive::new(std::fs::File::open(&zip_path).unwrap()).unwrap();
        let mut html = String::new();
        archive
            .by_name("index.html")
            .unwrap()
            .read_to_string(&mut html)
            .unwrap();

        assert!(html.contains("<img src=\"assets/a.png\" alt=\"Valid\" />"));
        assert!(html.contains("<video src=\"assets/clip.mp4\" controls preload=\"metadata\"></video>"));
        assert!(html.contains("<div class=\"mn-media-missing\">Unavailable image: assets/a.png</div>"));
        assert!(html.contains("<div class=\"mn-media-missing\">Unavailable video: assets/clip.mp4</div>"));
        assert_eq!(html.matches("<img ").count(), 1);
        assert_eq!(html.matches("<video ").count(), 1);
    }
}
