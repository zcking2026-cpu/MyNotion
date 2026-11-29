use crate::index::VaultDb;
use crate::vault::fs::{is_markdown_filename, strip_windows_verbatim, VaultError, VaultFs, WriteReceipt};
use crate::vault::parser::{
    detect_opening_fence, is_closing_fence, mask_inline_code_spans, normalize_wikilink_target,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io::ErrorKind;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::LazyLock;

static MOVE_BAK_COUNTER: AtomicU64 = AtomicU64::new(0);

static HTML_SRC_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)(\bsrc\s*=\s*)(?:"([^"]+)"|'([^']+)')"#).expect("valid html src regex")
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MovePatchKind {
    Moved,
    LinkUpdated,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FilePatchPreview {
    pub rel_path: String,
    pub previous_rel_path: Option<String>,
    pub kind: MovePatchKind,
    pub original_hash: String,
    pub original_content: String,
    pub updated_content: String,
    pub unified_diff: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MovePlan {
    pub from_rel: String,
    pub to_rel: String,
    pub is_case_only_rename: bool,
    pub affected_files: Vec<FilePatchPreview>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MoveReceipt {
    pub from_rel: String,
    pub to_rel: String,
    pub updated_files: Vec<WriteReceipt>,
}

struct MoveEndpoints {
    from_abs: PathBuf,
    from_norm: String,
    to_abs: PathBuf,
    to_norm: String,
    is_case_only_rename: bool,
}

fn validate_and_resolve_destination(
    fs: &VaultFs,
    to_rel: &str,
) -> Result<(PathBuf, String), VaultError> {
    if to_rel.contains('\0') {
        return Err(VaultError::InvalidPath(
            "destination path contains NUL byte".to_string(),
        ));
    }
    let replaced = to_rel.replace('\\', "/");
    if replaced.starts_with('/') || replaced.contains(':') {
        return Err(VaultError::PathEscape(to_rel.to_string()));
    }

    let mut segments = Vec::new();
    for seg in replaced.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(VaultError::PathEscape(to_rel.to_string()));
        }
        if seg.starts_with('.') {
            return Err(VaultError::InvalidPath(format!(
                "hidden path segment '{seg}' is not allowed for notes"
            )));
        }
        segments.push(seg.to_string());
    }

    if segments.is_empty() {
        return Err(VaultError::InvalidPath(
            "destination path cannot be empty".to_string(),
        ));
    }
    if segments[0].eq_ignore_ascii_case("assets") {
        return Err(VaultError::InvalidPath(
            "cannot move notes inside Vault-root assets directory".to_string(),
        ));
    }

    let leaf = segments.last().expect("non-empty").clone();
    if !is_markdown_filename(&leaf) {
        return Err(VaultError::InvalidPath(format!(
            "destination note must end with .md: {to_rel}"
        )));
    }

    let parent_rel = if segments.len() > 1 {
        segments[..segments.len() - 1].join("/")
    } else {
        String::new()
    };

    let (parent_abs, parent_norm) = fs.resolve_safe(&parent_rel)?;
    if parent_norm
        .split('/')
        .next()
        .is_some_and(|first| first.eq_ignore_ascii_case("assets"))
    {
        return Err(VaultError::InvalidPath(
            "cannot move notes inside Vault-root assets directory".to_string(),
        ));
    }
    if let Ok(meta) = std::fs::symlink_metadata(&parent_abs) {
        if !meta.is_dir() {
            return Err(VaultError::InvalidPath(format!(
                "destination parent '{parent_norm}' is not a directory"
            )));
        }
    }

    let to_norm = if parent_norm.is_empty() {
        leaf.clone()
    } else {
        format!("{parent_norm}/{leaf}")
    };
    let to_abs = parent_abs.join(leaf);
    Ok((to_abs, to_norm))
}

fn resolve_move_endpoints(
    fs: &VaultFs,
    from_rel: &str,
    to_rel: &str,
) -> Result<MoveEndpoints, VaultError> {
    let (from_abs, from_norm) = fs.resolve_safe(from_rel)?;
    if from_norm.is_empty() || !is_markdown_filename(&from_norm) {
        return Err(VaultError::InvalidPath(format!(
            "source must be a .md note: {from_rel}"
        )));
    }
    match std::fs::symlink_metadata(&from_abs) {
        Ok(meta) => {
            if !meta.is_file() {
                return Err(VaultError::InvalidPath(format!(
                    "source '{from_norm}' is not a file"
                )));
            }
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return Err(VaultError::NotFound(from_norm));
        }
        Err(err) => return Err(VaultError::Io(err)),
    }

    let (to_abs, to_norm) = validate_and_resolve_destination(fs, to_rel)?;
    if from_norm == to_norm {
        return Err(VaultError::InvalidPath(
            "source and destination paths are identical".to_string(),
        ));
    }

    let is_case_only_rename = match std::fs::symlink_metadata(&to_abs) {
        Ok(_) => {
            let from_canon = std::fs::canonicalize(&from_abs).map(|p| strip_windows_verbatim(&p));
            let to_canon = std::fs::canonicalize(&to_abs).map(|p| strip_windows_verbatim(&p));
            let same_disk_entry = matches!((from_canon, to_canon), (Ok(a), Ok(b)) if a == b);
            if same_disk_entry && from_norm.eq_ignore_ascii_case(&to_norm) {
                true
            } else {
                return Err(VaultError::AlreadyExists(to_norm));
            }
        }
        Err(err) if err.kind() == ErrorKind::NotFound => false,
        Err(err) => return Err(VaultError::Io(err)),
    };

    Ok(MoveEndpoints {
        from_abs,
        from_norm,
        to_abs,
        to_norm,
        is_case_only_rename,
    })
}

/// Preview a transactional note move/rename, rewriting depth-relative `assets/`
/// references inside the moved note and incoming `[[wikilinks]]` across the Vault.
pub fn plan_move_or_rename(
    fs: &VaultFs,
    db: &VaultDb,
    from_rel: &str,
    to_rel: &str,
) -> Result<MovePlan, VaultError> {
    let endpoints = resolve_move_endpoints(fs, from_rel, to_rel)?;
    let from_note = fs.read_note(&endpoints.from_norm)?;

    let from_stem = note_stem(&endpoints.from_norm);
    let to_stem = note_stem(&endpoints.to_norm);
    let total_indexed = db.note_count().map_err(|e| VaultError::Database(e.to_string()))?;

    let (candidate_sources, from_stem_is_unique, target_stem_is_unique) = if total_indexed > 0 {
        let sources = db
            .incoming_link_sources(&endpoints.from_norm)
            .map_err(|e| VaultError::Database(e.to_string()))?;
        let from_collision = db
            .has_stem_collision(&from_stem, &endpoints.from_norm)
            .map_err(|e| VaultError::Database(e.to_string()))?;
        let to_collision = db
            .has_stem_collision(&to_stem, &endpoints.from_norm)
            .map_err(|e| VaultError::Database(e.to_string()))?;
        (sources, !from_collision, !to_collision)
    } else {
        let all_files = fs.list_md_files()?;
        let from_collision = all_files.iter().any(|p| {
            !p.eq_ignore_ascii_case(&endpoints.from_norm)
                && note_stem(p).eq_ignore_ascii_case(&from_stem)
        });
        let to_collision = all_files.iter().any(|p| {
            !p.eq_ignore_ascii_case(&endpoints.from_norm)
                && note_stem(p).eq_ignore_ascii_case(&to_stem)
        });
        (all_files, !from_collision, !to_collision)
    };

    let mut affected_files = Vec::new();

    let moved_updated = rewrite_moved_note_content(
        &from_note.content,
        &endpoints.from_norm,
        &endpoints.to_norm,
        from_stem_is_unique,
        target_stem_is_unique,
    );
    let moved_diff = build_unified_diff(
        &endpoints.from_norm,
        &endpoints.to_norm,
        &from_note.content,
        &moved_updated,
    );
    affected_files.push(FilePatchPreview {
        rel_path: endpoints.to_norm.clone(),
        previous_rel_path: Some(endpoints.from_norm.clone()),
        kind: MovePatchKind::Moved,
        original_hash: from_note.hash,
        original_content: from_note.content,
        updated_content: moved_updated,
        unified_diff: moved_diff,
    });

    let mut seen_sources = HashSet::new();
    seen_sources.insert(endpoints.from_norm.to_lowercase());

    for source_rel in candidate_sources {
        if !seen_sources.insert(source_rel.to_lowercase()) {
            continue;
        }
        let Ok(source_note) = fs.read_note(&source_rel) else {
            continue;
        };
        let updated = rewrite_incoming_wikilinks(
            &source_note.content,
            &endpoints.from_norm,
            &endpoints.to_norm,
            from_stem_is_unique,
            target_stem_is_unique,
        );
        if updated != source_note.content {
            let diff = build_unified_diff(
                &source_note.rel_path,
                &source_note.rel_path,
                &source_note.content,
                &updated,
            );
            affected_files.push(FilePatchPreview {
                rel_path: source_note.rel_path,
                previous_rel_path: None,
                kind: MovePatchKind::LinkUpdated,
                original_hash: source_note.hash,
                original_content: source_note.content,
                updated_content: updated,
                unified_diff: diff,
            });
        }
    }

    Ok(MovePlan {
        from_rel: endpoints.from_norm,
        to_rel: endpoints.to_norm,
        is_case_only_rename: endpoints.is_case_only_rename,
        affected_files,
    })
}

/// Atomically apply a previously computed `MovePlan`, verifying file hashes first and
/// rolling back all written files + original note if any step fails.
pub fn apply_move_plan(fs: &VaultFs, plan: &MovePlan) -> Result<MoveReceipt, VaultError> {
    apply_move_plan_with_writer(fs, plan, |rel, content| fs.write_note_atomic(rel, content))
}

fn apply_move_plan_with_writer<W>(
    fs: &VaultFs,
    plan: &MovePlan,
    mut write_note: W,
) -> Result<MoveReceipt, VaultError>
where
    W: FnMut(&str, &str) -> Result<WriteReceipt, VaultError>,
{
    let endpoints = resolve_move_endpoints(fs, &plan.from_rel, &plan.to_rel)?;

    let moved_patch = plan
        .affected_files
        .iter()
        .find(|p| p.kind == MovePatchKind::Moved)
        .ok_or_else(|| VaultError::InvalidPath("move plan missing moved note entry".to_string()))?;

    // Verify optimistic hash preconditions before mutating any disk file.
    let current_source = fs.read_note(&endpoints.from_norm)?;
    if current_source.hash != moved_patch.original_hash {
        return Err(VaultError::Conflict(format!(
            "note '{}' was modified externally since move preview was created",
            endpoints.from_norm
        )));
    }

    for patch in plan
        .affected_files
        .iter()
        .filter(|p| p.kind == MovePatchKind::LinkUpdated)
    {
        let current = fs.read_note(&patch.rel_path)?;
        if current.hash != patch.original_hash {
            return Err(VaultError::Conflict(format!(
                "linked note '{}' was modified externally since move preview was created",
                patch.rel_path
            )));
        }
    }

    if let Some(parent) = endpoints.to_abs.parent() {
        std::fs::create_dir_all(parent)?;
    }

    let bak_abs = create_backup_slot_path(&endpoints.from_abs)?;
    std::fs::rename(&endpoints.from_abs, &bak_abs)?;

    let mut updated_files = Vec::with_capacity(plan.affected_files.len());
    let mut link_rollbacks: Vec<(String, String)> = Vec::new();

    match write_note(&endpoints.to_norm, &moved_patch.updated_content) {
        Ok(receipt) => updated_files.push(receipt),
        Err(err) => {
            let _ = std::fs::rename(&bak_abs, &endpoints.from_abs);
            return Err(err);
        }
    }

    for patch in plan
        .affected_files
        .iter()
        .filter(|p| p.kind == MovePatchKind::LinkUpdated)
    {
        match write_note(&patch.rel_path, &patch.updated_content) {
            Ok(receipt) => {
                link_rollbacks.push((patch.rel_path.clone(), patch.original_content.clone()));
                updated_files.push(receipt);
            }
            Err(err) => {
                for (rel, orig) in link_rollbacks.into_iter().rev() {
                    let _ = fs.write_note_atomic(&rel, &orig);
                }
                let _ = std::fs::remove_file(&endpoints.to_abs);
                let _ = std::fs::rename(&bak_abs, &endpoints.from_abs);
                return Err(err);
            }
        }
    }

    let _ = std::fs::remove_file(&bak_abs);

    Ok(MoveReceipt {
        from_rel: endpoints.from_norm,
        to_rel: endpoints.to_norm,
        updated_files,
    })
}

fn create_backup_slot_path(from_abs: &std::path::Path) -> Result<PathBuf, VaultError> {
    let parent = from_abs.parent().ok_or_else(|| {
        VaultError::InvalidPath(format!("missing parent directory for {}", from_abs.display()))
    })?;
    let seq = MOVE_BAK_COUNTER.fetch_add(1, Ordering::Relaxed);
    Ok(parent.join(format!(
        ".mynotion-mv-bak-{}-{seq}.tmp",
        std::process::id()
    )))
}

fn note_dir_segments(rel_path: &str) -> Vec<&str> {
    match rel_path.rsplit_once('/') {
        Some((dir, _)) if !dir.is_empty() => dir.split('/').collect(),
        _ => Vec::new(),
    }
}

fn note_stem(rel_path: &str) -> String {
    std::path::Path::new(rel_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string()
}

fn strip_md_ext(rel_path: &str) -> &str {
    if rel_path.len() > 3 && rel_path[rel_path.len() - 3..].eq_ignore_ascii_case(".md") {
        &rel_path[..rel_path.len() - 3]
    } else {
        rel_path
    }
}

fn transform_non_fenced_lines(content: &str, mut transform: impl FnMut(&str) -> String) -> String {
    let newline = detect_line_ending(content);
    let ends_with_nl = content.ends_with('\n');

    let mut out_lines = Vec::new();
    let mut fence: Option<(char, usize)> = None;

    for raw_line in content.split('\n') {
        let line = raw_line.trim_end_matches('\r');
        let trimmed = line.trim();

        if let Some((f_char, f_len)) = fence {
            if is_closing_fence(trimmed, f_char, f_len) {
                fence = None;
            }
            out_lines.push(line.to_string());
            continue;
        }
        if let Some((f_char, f_len)) = detect_opening_fence(trimmed) {
            fence = Some((f_char, f_len));
            out_lines.push(line.to_string());
            continue;
        }

        out_lines.push(transform(line));
    }

    join_lines_preserving_ending(&out_lines, newline, ends_with_nl)
}

fn rewrite_moved_note_content(
    content: &str,
    from_norm: &str,
    to_norm: &str,
    from_stem_is_unique: bool,
    target_stem_is_unique: bool,
) -> String {
    let from_dirs = note_dir_segments(from_norm);
    let to_depth = note_dir_segments(to_norm).len();
    transform_non_fenced_lines(content, |line| {
        let with_md_assets = rewrite_markdown_asset_links(line, &from_dirs, to_depth);
        let with_html_assets = rewrite_html_asset_srcs(&with_md_assets, &from_dirs, to_depth);
        rewrite_line_wikilinks(
            &with_html_assets,
            from_norm,
            to_norm,
            from_stem_is_unique,
            target_stem_is_unique,
        )
    })
}

fn rewrite_incoming_wikilinks(
    content: &str,
    from_norm: &str,
    to_norm: &str,
    from_stem_is_unique: bool,
    target_stem_is_unique: bool,
) -> String {
    transform_non_fenced_lines(content, |line| {
        rewrite_line_wikilinks(
            line,
            from_norm,
            to_norm,
            from_stem_is_unique,
            target_stem_is_unique,
        )
    })
}

fn rewrite_line_wikilinks(
    line: &str,
    from_norm: &str,
    to_norm: &str,
    from_stem_is_unique: bool,
    target_stem_is_unique: bool,
) -> String {
    let masked = mask_inline_code_spans(line);
    let from_no_ext = strip_md_ext(from_norm);
    let from_stem = note_stem(from_norm);
    let to_no_ext = strip_md_ext(to_norm);
    let to_stem = note_stem(to_norm);

    let mut out = String::with_capacity(line.len());
    let mut cursor = 0usize;

    while let Some(rel_start) = masked[cursor..].find("[[") {
        let start = cursor + rel_start;
        if start > 0 && masked.as_bytes()[start - 1] == b'!' {
            out.push_str(&line[cursor..start + 2]);
            cursor = start + 2;
            continue;
        }

        let inner_start = start + 2;
        let Some(rel_end) = masked[inner_start..].find("]]") else {
            break;
        };
        let end = inner_start + rel_end;
        let inner = &line[inner_start..end];

        out.push_str(&line[cursor..start]);

        if inner.is_empty() || inner.contains('[') || inner.contains(']') {
            out.push_str(&line[start..end + 2]);
            cursor = end + 2;
            continue;
        }

        let (left, alias_part) = match inner.split_once('|') {
            Some((l, r)) => (l, Some(r)),
            None => (inner, None),
        };
        let (raw_target, sec_part) = match left.split_once('#') {
            Some((t, s)) => (t, Some(s)),
            None => (left, None),
        };

        let norm_target = normalize_wikilink_target(raw_target);
        let new_target = if norm_target.contains('/') {
            if norm_target.eq_ignore_ascii_case(from_no_ext) {
                Some(to_no_ext.to_string())
            } else {
                None
            }
        } else if from_stem_is_unique && norm_target.eq_ignore_ascii_case(&from_stem) {
            if target_stem_is_unique {
                Some(to_stem.clone())
            } else {
                Some(to_no_ext.to_string())
            }
        } else {
            None
        };

        if let Some(updated_target) = new_target {
            out.push_str("[[");
            out.push_str(&updated_target);
            if let Some(sec) = sec_part {
                out.push('#');
                out.push_str(sec);
            }
            if let Some(alias) = alias_part {
                out.push('|');
                out.push_str(alias);
            }
            out.push_str("]]");
        } else {
            out.push_str(&line[start..end + 2]);
        }

        cursor = end + 2;
    }

    out.push_str(&line[cursor..]);
    out
}

fn resolve_relative_vault_asset(from_dirs: &[&str], raw_dest: &str) -> Option<String> {
    let trimmed = raw_dest.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('#')
        || trimmed.starts_with('/')
        || trimmed.contains("://")
        || trimmed.starts_with("data:")
        || trimmed.starts_with("mailto:")
    {
        return None;
    }

    let normalized = trimmed.replace('\\', "/");
    let mut stack: Vec<String> = from_dirs.iter().map(|s| (*s).to_string()).collect();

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

    if stack.first().is_some_and(|s| s == "assets") && stack.len() >= 2 {
        Some(stack.join("/"))
    } else {
        None
    }
}

fn rewrite_markdown_asset_links(line: &str, from_dirs: &[&str], to_depth: usize) -> String {
    let masked = mask_inline_code_spans(line);
    let mut out = String::with_capacity(line.len());
    let mut cursor = 0usize;

    while let Some(rel_idx) = masked[cursor..].find("](") {
        let open_paren = cursor + rel_idx + 1;
        out.push_str(&line[cursor..=open_paren]);

        let after_paren = open_paren + 1;
        let Some(close_offset) = find_closing_paren(&masked[after_paren..]) else {
            cursor = after_paren;
            continue;
        };

        let inner = &line[after_paren..after_paren + close_offset];
        let rewritten = rewrite_markdown_paren_inner(inner, from_dirs, to_depth);
        out.push_str(&rewritten);
        out.push(')');
        cursor = after_paren + close_offset + 1;
    }

    out.push_str(&line[cursor..]);
    out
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

fn rewrite_markdown_paren_inner(inner: &str, from_dirs: &[&str], to_depth: usize) -> String {
    let leading_ws_len = inner.len() - inner.trim_start().len();
    let leading_ws = &inner[..leading_ws_len];
    let rest = &inner[leading_ws_len..];

    let (raw_url, suffix, angle_wrapped) = if let Some(after_angle) = rest.strip_prefix('<') {
        if let Some(close_angle) = after_angle.find('>') {
            (
                &after_angle[..close_angle],
                &after_angle[close_angle + 1..],
                true,
            )
        } else {
            return inner.to_string();
        }
    } else {
        let split_at = rest.find(char::is_whitespace).unwrap_or(rest.len());
        (&rest[..split_at], &rest[split_at..], false)
    };

    if let Some(asset_rel) = resolve_relative_vault_asset(from_dirs, raw_url) {
        let adjusted = format!("{}{}", "../".repeat(to_depth), asset_rel);
        if angle_wrapped {
            format!("{leading_ws}<{adjusted}>{suffix}")
        } else {
            format!("{leading_ws}{adjusted}{suffix}")
        }
    } else {
        inner.to_string()
    }
}

fn rewrite_html_asset_srcs(line: &str, from_dirs: &[&str], to_depth: usize) -> String {
    let masked = mask_inline_code_spans(line);
    let mut out = String::with_capacity(line.len());
    let mut cursor = 0usize;

    for caps in HTML_SRC_RE.captures_iter(&masked) {
        let full = caps.get(0).expect("group 0");
        out.push_str(&line[cursor..full.start()]);

        let prefix = &line[caps.get(1).expect("group 1").range()];
        let replacement = if let Some(dq) = caps.get(2) {
            let raw = &line[dq.range()];
            resolve_relative_vault_asset(from_dirs, raw)
                .map(|asset_rel| format!("{prefix}\"{}{asset_rel}\"", "../".repeat(to_depth)))
        } else if let Some(sq) = caps.get(3) {
            let raw = &line[sq.range()];
            resolve_relative_vault_asset(from_dirs, raw)
                .map(|asset_rel| format!("{prefix}'{}{asset_rel}'", "../".repeat(to_depth)))
        } else {
            None
        };

        match replacement {
            Some(rewritten) => out.push_str(&rewritten),
            None => out.push_str(&line[full.start()..full.end()]),
        }
        cursor = full.end();
    }

    out.push_str(&line[cursor..]);
    out
}

fn detect_line_ending(content: &str) -> &'static str {
    if content.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    }
}

fn join_lines_preserving_ending(lines: &[String], newline: &str, ends_with_nl: bool) -> String {
    let mut joined = if ends_with_nl && lines.last().is_some_and(String::is_empty) {
        lines[..lines.len() - 1].join(newline)
    } else {
        lines.join(newline)
    };
    if ends_with_nl {
        joined.push_str(newline);
    }
    joined
}

/// Generate a standard unified diff with 3 context lines for previewing note edits/moves.
pub fn build_unified_diff(from_label: &str, to_label: &str, old: &str, new: &str) -> String {
    if old == new {
        return String::new();
    }

    let old_lines: Vec<&str> = old.lines().collect();
    let new_lines: Vec<&str> = new.lines().collect();
    let ops = compute_line_diff(&old_lines, &new_lines);

    let changed_indices: Vec<usize> = ops
        .iter()
        .enumerate()
        .filter_map(|(idx, op)| match op {
            DiffOp::Equal(_, _) => None,
            DiffOp::Delete(_) | DiffOp::Insert(_) => Some(idx),
        })
        .collect();

    if changed_indices.is_empty() {
        return String::new();
    }

    let context = 3usize;
    let mut hunks: Vec<(usize, usize)> = Vec::new();
    for &idx in &changed_indices {
        let start = idx.saturating_sub(context);
        let end = (idx + context + 1).min(ops.len());
        if let Some((_, prev_end)) = hunks.last_mut() {
            if start <= *prev_end {
                *prev_end = (*prev_end).max(end);
                continue;
            }
        }
        hunks.push((start, end));
    }

    let mut out = format!("--- a/{from_label}\n+++ b/{to_label}\n");
    for (h_start, h_end) in hunks {
        let mut old_start = None;
        let mut new_start = None;
        let mut old_count = 0usize;
        let mut new_count = 0usize;
        let mut body = String::new();

        for op in &ops[h_start..h_end] {
            match *op {
                DiffOp::Equal(oi, ni) => {
                    old_start.get_or_insert(oi + 1);
                    new_start.get_or_insert(ni + 1);
                    old_count += 1;
                    new_count += 1;
                    body.push(' ');
                    body.push_str(old_lines[oi]);
                    body.push('\n');
                }
                DiffOp::Delete(oi) => {
                    old_start.get_or_insert(oi + 1);
                    new_start.get_or_insert(count_new_before(&ops, h_start) + 1);
                    old_count += 1;
                    body.push('-');
                    body.push_str(old_lines[oi]);
                    body.push('\n');
                }
                DiffOp::Insert(ni) => {
                    old_start.get_or_insert(count_old_before(&ops, h_start) + 1);
                    new_start.get_or_insert(ni + 1);
                    new_count += 1;
                    body.push('+');
                    body.push_str(new_lines[ni]);
                    body.push('\n');
                }
            }
        }

        let os = old_start.unwrap_or(1);
        let ns = new_start.unwrap_or(1);
        out.push_str(&format!("@@ -{os},{old_count} +{ns},{new_count} @@\n"));
        out.push_str(&body);
    }

    out
}

#[derive(Debug, Clone, Copy)]
enum DiffOp {
    Equal(usize, usize),
    Delete(usize),
    Insert(usize),
}

fn count_old_before(ops: &[DiffOp], end: usize) -> usize {
    ops[..end]
        .iter()
        .filter(|op| matches!(op, DiffOp::Equal(_, _) | DiffOp::Delete(_)))
        .count()
}

fn count_new_before(ops: &[DiffOp], end: usize) -> usize {
    ops[..end]
        .iter()
        .filter(|op| matches!(op, DiffOp::Equal(_, _) | DiffOp::Insert(_)))
        .count()
}

fn compute_line_diff(old: &[&str], new: &[&str]) -> Vec<DiffOp> {
    let common_prefix = old
        .iter()
        .zip(new.iter())
        .take_while(|(a, b)| a == b)
        .count();

    let mut common_suffix = 0usize;
    while common_prefix + common_suffix < old.len()
        && common_prefix + common_suffix < new.len()
        && old[old.len() - 1 - common_suffix] == new[new.len() - 1 - common_suffix]
    {
        common_suffix += 1;
    }

    let mut ops = Vec::with_capacity(old.len() + new.len());
    for i in 0..common_prefix {
        ops.push(DiffOp::Equal(i, i));
    }

    let old_mid = &old[common_prefix..old.len() - common_suffix];
    let new_mid = &new[common_prefix..new.len() - common_suffix];
    let n = old_mid.len();
    let m = new_mid.len();

    if n.saturating_mul(m) > 250_000 {
        for i in 0..n {
            ops.push(DiffOp::Delete(common_prefix + i));
        }
        for j in 0..m {
            ops.push(DiffOp::Insert(common_prefix + j));
        }
    } else {
        let mut dp = vec![vec![0usize; m + 1]; n + 1];
        for i in (0..n).rev() {
            for j in (0..m).rev() {
                dp[i][j] = if old_mid[i] == new_mid[j] {
                    dp[i + 1][j + 1] + 1
                } else {
                    dp[i + 1][j].max(dp[i][j + 1])
                };
            }
        }

        let (mut i, mut j) = (0usize, 0usize);
        while i < n && j < m {
            if old_mid[i] == new_mid[j] {
                ops.push(DiffOp::Equal(common_prefix + i, common_prefix + j));
                i += 1;
                j += 1;
            } else if dp[i + 1][j] >= dp[i][j + 1] {
                ops.push(DiffOp::Delete(common_prefix + i));
                i += 1;
            } else {
                ops.push(DiffOp::Insert(common_prefix + j));
                j += 1;
            }
        }
        while i < n {
            ops.push(DiffOp::Delete(common_prefix + i));
            i += 1;
        }
        while j < m {
            ops.push(DiffOp::Insert(common_prefix + j));
            j += 1;
        }
    }

    let old_tail_start = old.len() - common_suffix;
    let new_tail_start = new.len() - common_suffix;
    for k in 0..common_suffix {
        ops.push(DiffOp::Equal(old_tail_start + k, new_tail_start + k));
    }

    ops
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn test_move_note_rewrites_assets_depth_and_incoming_wikilinks_atomically() {
        let tmp = tempdir().unwrap();
        let fs = VaultFs::open(tmp.path().to_path_buf()).unwrap();
        let db = VaultDb::open_in_memory().unwrap();

        let note_body = r#"---
title: Deep Note
---

# Deep Note

![Diagram](../../assets/pic.png)

<img src="../../assets/pic.png" width="320" alt="Diagram">
"#;
        let index_body = r#"---
title: Home
---

# Home

Link by path: [[a/b/note]]
Link by stem with alias: [[note|My Note]]
"#;

        fs.write_note_atomic("a/b/note.md", note_body).unwrap();
        fs.write_note_atomic("index.md", index_body).unwrap();
        db.reindex_all(&fs).unwrap();

        let plan = plan_move_or_rename(&fs, &db, "a/b/note.md", "note.md").unwrap();
        assert_eq!(plan.from_rel, "a/b/note.md");
        assert_eq!(plan.to_rel, "note.md");
        assert!(plan.affected_files.len() >= 2);
        assert!(plan
            .affected_files
            .iter()
            .all(|f| !f.unified_diff.is_empty()));

        let receipt = apply_move_plan(&fs, &plan).unwrap();
        assert_eq!(receipt.to_rel, "note.md");

        let moved = fs.read_note("note.md").unwrap();
        assert!(moved.content.contains("![Diagram](assets/pic.png)"));
        assert!(moved
            .content
            .contains(r#"<img src="assets/pic.png" width="320" alt="Diagram">"#));
        assert!(!moved.content.contains("../../assets/pic.png"));

        let updated_index = fs.read_note("index.md").unwrap();
        assert!(updated_index.content.contains("[[note]]"));
        assert!(updated_index.content.contains("[[note|My Note]]"));
        assert!(!updated_index.content.contains("[[a/b/note]]"));

        assert!(matches!(
            fs.read_note("a/b/note.md"),
            Err(VaultError::NotFound(_))
        ));
    }

    #[test]
    fn test_move_note_handles_deeper_nesting_case_only_rename_and_rejects_conflicts() {
        let tmp = tempdir().unwrap();
        let fs = VaultFs::open(tmp.path().to_path_buf()).unwrap();
        let db = VaultDb::open_in_memory().unwrap();

        fs.write_note_atomic("root.md", "![Img](assets/hero.png)\n")
            .unwrap();
        fs.write_note_atomic("ref.md", "See [[root#sec|Intro]] and `[[root]]`.\n")
            .unwrap();
        db.reindex_all(&fs).unwrap();

        // Move root -> nested directory
        let deep_plan = plan_move_or_rename(&fs, &db, "root.md", "docs/arch/guide.md").unwrap();
        apply_move_plan(&fs, &deep_plan).unwrap();
        db.remove_note(&deep_plan.from_rel).unwrap();
        db.reindex_all(&fs).unwrap();

        let moved = fs.read_note("docs/arch/guide.md").unwrap();
        assert_eq!(moved.content, "![Img](../../assets/hero.png)\n");

        let ref_note = fs.read_note("ref.md").unwrap();
        assert_eq!(
            ref_note.content,
            "See [[guide#sec|Intro]] and `[[root]]`.\n"
        );

        // Case-only rename in same directory
        let case_plan =
            plan_move_or_rename(&fs, &db, "docs/arch/guide.md", "docs/arch/Guide.md").unwrap();
        apply_move_plan(&fs, &case_plan).unwrap();

        let entries: Vec<String> = std::fs::read_dir(fs.root().join("docs").join("arch"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(entries, vec!["Guide.md".to_string()]);

        // Optimistic conflict detection: stale plan fails without overwriting external changes
        let stale_plan =
            plan_move_or_rename(&fs, &db, "docs/arch/Guide.md", "docs/arch/Renamed.md").unwrap();
        fs.write_note_atomic("docs/arch/Guide.md", "# External edit\n")
            .unwrap();
        assert!(matches!(
            apply_move_plan(&fs, &stale_plan),
            Err(VaultError::Conflict(_))
        ));
    }

    #[test]
    fn test_move_note_preserves_inline_code_assets_and_blocks_case_insensitive_assets_dir() {
        let tmp = tempdir().unwrap();
        let fs = VaultFs::open(tmp.path().to_path_buf()).unwrap();
        let db = VaultDb::open_in_memory().unwrap();

        let raw = concat!(
            "Example markdown snippet: `![img](../../assets/pic.png)`\n",
            "Example HTML snippet: `<img src=\"../../assets/pic.png\">`\n",
            "Real image ![alt `code`](../../assets/pic.png) and <img src=\"../../assets/pic.png\" alt=\"`k`\">\n",
        );
        fs.write_note_atomic("a/b/doc.md", raw).unwrap();
        std::fs::create_dir_all(fs.root().join("assets")).unwrap();
        db.reindex_all(&fs).unwrap();

        // Moving into `Assets/` or `ASSETS/` must be blocked even on case-insensitive filesystems.
        assert!(matches!(
            plan_move_or_rename(&fs, &db, "a/b/doc.md", "Assets/doc.md"),
            Err(VaultError::InvalidPath(_))
        ));
        assert!(matches!(
            plan_move_or_rename(&fs, &db, "a/b/doc.md", "ASSETS/sub/doc.md"),
            Err(VaultError::InvalidPath(_))
        ));

        let plan = plan_move_or_rename(&fs, &db, "a/b/doc.md", "doc.md").unwrap();
        apply_move_plan(&fs, &plan).unwrap();

        let moved = fs.read_note("doc.md").unwrap();
        assert!(moved
            .content
            .contains("Example markdown snippet: `![img](../../assets/pic.png)`"));
        assert!(moved
            .content
            .contains("Example HTML snippet: `<img src=\"../../assets/pic.png\">`"));
        assert!(moved
            .content
            .contains("Real image ![alt `code`](assets/pic.png)"));
        assert!(moved
            .content
            .contains("<img src=\"assets/pic.png\" alt=\"`k`\">"));
    }

    #[test]
    fn test_move_note_rollback_restores_original_and_reverts_written_links_on_failure() {
        let tmp = tempdir().unwrap();
        let fs = VaultFs::open(tmp.path().to_path_buf()).unwrap();
        let db = VaultDb::open_in_memory().unwrap();

        let note_orig = "![Pic](../../assets/pic.png)\n";
        let link1_orig = "First ref: [[a/b/note]]\n";
        let link2_orig = "Second ref: [[a/b/note]]\n";

        fs.write_note_atomic("a/b/note.md", note_orig).unwrap();
        fs.write_note_atomic("link1.md", link1_orig).unwrap();
        fs.write_note_atomic("link2.md", link2_orig).unwrap();
        db.reindex_all(&fs).unwrap();

        let plan = plan_move_or_rename(&fs, &db, "a/b/note.md", "note.md").unwrap();
        assert_eq!(plan.affected_files.len(), 3);

        let err = apply_move_plan_with_writer(&fs, &plan, |rel, content| {
            if rel == "link2.md" {
                Err(VaultError::Io(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "simulated mid-apply write failure",
                )))
            } else {
                fs.write_note_atomic(rel, content)
            }
        });
        assert!(err.is_err());

        // Original note restored, destination removed, already-written link1 reverted.
        assert_eq!(fs.read_note("a/b/note.md").unwrap().content, note_orig);
        assert!(matches!(
            fs.read_note("note.md"),
            Err(VaultError::NotFound(_))
        ));
        assert_eq!(fs.read_note("link1.md").unwrap().content, link1_orig);
        assert_eq!(fs.read_note("link2.md").unwrap().content, link2_orig);

        let leftovers: Vec<String> = std::fs::read_dir(fs.root().join("a").join("b"))
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(leftovers, vec!["note.md".to_string()]);
    }
}
