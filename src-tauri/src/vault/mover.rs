use crate::app_paths::{canonical_vault_key, sha256_hex};
use crate::index::VaultDb;
use crate::vault::fs::{is_markdown_filename, strip_windows_verbatim, VaultError, VaultFs, WriteReceipt};
use crate::vault::parser::{
    detect_opening_fence, extract_note_meta, is_closing_fence, mask_inline_code_spans,
    normalize_wikilink_target, patch_yaml_frontmatter,
};
use crate::vault::watcher::SelfWriteTracker;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::LazyLock;
use std::time::Duration;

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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageSubtreeMoveInput {
    pub from_note_rel: Option<String>,
    pub from_dir_rel: Option<String>,
    pub to_note_rel: Option<String>,
    pub to_dir_rel: Option<String>,
    pub new_title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MovedNoteSummary {
    pub from_rel: String,
    pub to_rel: String,
    pub receipt: WriteReceipt,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageSubtreeMoveReceipt {
    pub moved_notes: Vec<MovedNoteSummary>,
    pub updated_link_files: Vec<WriteReceipt>,
    pub from_dir_rel: Option<String>,
    pub to_dir_rel: Option<String>,
}

struct MoveEndpoints {
    from_abs: PathBuf,
    from_norm: String,
    to_abs: PathBuf,
    to_norm: String,
    is_case_only_rename: bool,
}

fn validate_destination_segments_and_parent(
    fs: &VaultFs,
    to_rel: &str,
) -> Result<(PathBuf, String, String), VaultError> {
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
    let parent_rel = if segments.len() > 1 {
        segments[..segments.len() - 1].join("/")
    } else {
        String::new()
    };

    let (parent_abs, parent_norm) = fs.resolve_safe(&parent_rel)?;
    if starts_with_assets_ci(&parent_norm) {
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

    Ok((parent_abs, parent_norm, leaf))
}

fn join_rel(parent_norm: &str, leaf: &str) -> String {
    if parent_norm.is_empty() {
        leaf.to_string()
    } else {
        format!("{parent_norm}/{leaf}")
    }
}

fn validate_and_resolve_destination(
    fs: &VaultFs,
    to_rel: &str,
) -> Result<(PathBuf, String), VaultError> {
    let (parent_abs, parent_norm, leaf) = validate_destination_segments_and_parent(fs, to_rel)?;
    if !is_markdown_filename(&leaf) {
        return Err(VaultError::InvalidPath(format!(
            "destination note must end with .md: {to_rel}"
        )));
    }
    let to_norm = join_rel(&parent_norm, &leaf);
    let to_abs = parent_abs.join(leaf);
    Ok((to_abs, to_norm))
}

fn validate_and_resolve_destination_dir(
    fs: &VaultFs,
    to_dir_rel: &str,
) -> Result<(PathBuf, String), VaultError> {
    let (parent_abs, parent_norm, leaf) =
        validate_destination_segments_and_parent(fs, to_dir_rel)?;
    let to_norm = join_rel(&parent_norm, &leaf);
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

fn create_temp_slot_path(target_abs: &Path, prefix: &str) -> Result<PathBuf, VaultError> {
    let parent = target_abs.parent().ok_or_else(|| {
        VaultError::InvalidPath(format!(
            "missing parent directory for {}",
            target_abs.display()
        ))
    })?;
    let seq = MOVE_BAK_COUNTER.fetch_add(1, Ordering::Relaxed);
    Ok(parent.join(format!("{prefix}-{}-{seq}.tmp", std::process::id())))
}

fn create_backup_slot_path(from_abs: &Path) -> Result<PathBuf, VaultError> {
    create_temp_slot_path(from_abs, ".mynotion-mv-bak")
}

fn create_dir_backup_slot_path(dir_abs: &Path) -> Result<PathBuf, VaultError> {
    create_temp_slot_path(dir_abs, ".mynotion-mv-dir")
}

fn rename_with_windows_retry(from: &Path, to: &Path) -> Result<(), VaultError> {
    for _ in 0..3 {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(err) if cfg!(windows) && err.kind() == ErrorKind::PermissionDenied => {
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(err) => return Err(VaultError::Io(err)),
        }
    }
    std::fs::rename(from, to).map_err(VaultError::Io)
}

#[derive(Clone)]
struct ResolvedPath {
    abs: PathBuf,
    norm: String,
}

struct SubtreeEndpoints {
    from_note: Option<ResolvedPath>,
    to_note: Option<ResolvedPath>,
    from_dir: Option<ResolvedPath>,
    to_dir: Option<ResolvedPath>,
}

fn starts_with_assets_ci(norm_path: &str) -> bool {
    norm_path
        .split('/')
        .next()
        .is_some_and(|seg| seg.eq_ignore_ascii_case("assets"))
}

fn resolve_subtree_endpoints(
    fs: &VaultFs,
    input: &PageSubtreeMoveInput,
) -> Result<SubtreeEndpoints, VaultError> {
    if input.from_note_rel.is_none() && input.from_dir_rel.is_none() {
        return Err(VaultError::InvalidPath(
            "at least one of from_note_rel or from_dir_rel must be provided".to_string(),
        ));
    }

    if let Some(ref raw_title) = input.new_title {
        if raw_title.trim().is_empty() {
            return Err(VaultError::InvalidPath(
                "new_title cannot be empty".to_string(),
            ));
        }
    }

    let (from_note, to_note) = match (&input.from_note_rel, &input.to_note_rel) {
        (Some(from_raw), Some(to_raw)) => {
            let (from_abs, from_norm) = fs.resolve_safe(from_raw)?;
            if from_norm.is_empty()
                || !is_markdown_filename(&from_norm)
                || starts_with_assets_ci(&from_norm)
            {
                return Err(VaultError::InvalidPath(format!(
                    "source note must be a valid .md note outside assets/: {from_raw}"
                )));
            }
            match std::fs::symlink_metadata(&from_abs) {
                Ok(meta) if meta.is_file() => {}
                Ok(_) => {
                    return Err(VaultError::InvalidPath(format!(
                        "source '{from_norm}' is not a file"
                    )))
                }
                Err(err) if err.kind() == ErrorKind::NotFound => {
                    return Err(VaultError::NotFound(from_norm));
                }
                Err(err) => return Err(VaultError::Io(err)),
            }

            let (to_abs, to_norm) = validate_and_resolve_destination(fs, to_raw)?;
            (
                Some(ResolvedPath {
                    abs: from_abs,
                    norm: from_norm,
                }),
                Some(ResolvedPath {
                    abs: to_abs,
                    norm: to_norm,
                }),
            )
        }
        (Some(_), None) => {
            return Err(VaultError::InvalidPath(
                "to_note_rel is required when from_note_rel is provided".to_string(),
            ));
        }
        (None, Some(_)) => {
            return Err(VaultError::InvalidPath(
                "to_note_rel cannot be provided without from_note_rel".to_string(),
            ));
        }
        (None, None) => (None, None),
    };

    let (from_dir, to_dir) = match (&input.from_dir_rel, &input.to_dir_rel) {
        (Some(from_dir_raw), Some(to_dir_raw)) => {
            let (from_abs, from_norm) = fs.resolve_safe(from_dir_raw)?;
            if from_norm.is_empty() || starts_with_assets_ci(&from_norm) {
                return Err(VaultError::InvalidPath(format!(
                    "source directory must be a non-empty folder outside assets/: {from_dir_raw}"
                )));
            }
            match std::fs::symlink_metadata(&from_abs) {
                Ok(meta) if !meta.file_type().is_symlink() && meta.is_dir() => {}
                Ok(_) => {
                    return Err(VaultError::InvalidPath(format!(
                        "source '{from_norm}' is not a regular directory"
                    )))
                }
                Err(err) if err.kind() == ErrorKind::NotFound => {
                    return Err(VaultError::NotFound(from_norm));
                }
                Err(err) => return Err(VaultError::Io(err)),
            }

            let (to_abs, to_norm) = validate_and_resolve_destination_dir(fs, to_dir_raw)?;
            (
                Some(ResolvedPath {
                    abs: from_abs,
                    norm: from_norm,
                }),
                Some(ResolvedPath {
                    abs: to_abs,
                    norm: to_norm,
                }),
            )
        }
        (Some(_), None) => {
            return Err(VaultError::InvalidPath(
                "to_dir_rel is required when from_dir_rel is provided".to_string(),
            ));
        }
        (None, Some(to_dir_raw)) => {
            let _ = validate_and_resolve_destination_dir(fs, to_dir_raw)?;
            (None, None)
        }
        (None, None) => (None, None),
    };

    if let (Some(fd), Some(td)) = (&from_dir, &to_dir) {
        let from_lower = fd.norm.to_ascii_lowercase();
        let to_lower = td.norm.to_ascii_lowercase();
        if to_lower.starts_with(&format!("{from_lower}/")) {
            return Err(VaultError::InvalidPath(
                "cannot move a page directory into itself or a descendant".to_string(),
            ));
        }
        if fd.norm == td.norm {
            let same_note_with_title = matches!((&from_note, &to_note), (Some(fn_ep), Some(tn_ep)) if fn_ep.norm == tn_ep.norm)
                && input.new_title.is_some();
            if !same_note_with_title {
                return Err(VaultError::InvalidPath(
                    "source and destination paths are identical".to_string(),
                ));
            }
        }
    }

    if let (Some(fn_ep), Some(fd)) = (&from_note, &from_dir) {
        let from_dir_lower = fd.norm.to_ascii_lowercase();
        let from_note_lower = fn_ep.norm.to_ascii_lowercase();
        if from_note_lower.starts_with(&format!("{from_dir_lower}/")) {
            return Err(VaultError::InvalidPath(
                "from_note_rel cannot be inside from_dir_rel".to_string(),
            ));
        }
    }

    if let (Some(fd), Some(tn)) = (&from_dir, &to_note) {
        let from_lower = fd.norm.to_ascii_lowercase();
        let to_note_lower = tn.norm.to_ascii_lowercase();
        if to_note_lower.starts_with(&format!("{from_lower}/")) {
            return Err(VaultError::InvalidPath(
                "cannot move a page into its own sub-page directory".to_string(),
            ));
        }
    }

    if from_dir.is_none() {
        if let (Some(fn_ep), Some(tn_ep)) = (&from_note, &to_note) {
            if fn_ep.norm == tn_ep.norm && input.new_title.is_none() {
                return Err(VaultError::InvalidPath(
                    "source and destination paths are identical".to_string(),
                ));
            }
        }
    }

    Ok(SubtreeEndpoints {
        from_note,
        to_note,
        from_dir,
        to_dir,
    })
}

struct CollectedMdMove {
    from_rel: String,
    to_rel: String,
    from_abs: PathBuf,
    to_abs: PathBuf,
    is_root_note: bool,
}

fn collect_subtree_md_files(
    dir_abs: &Path,
    from_prefix: &str,
    to_prefix: &str,
    to_dir_abs: &Path,
    visited_dirs: &mut HashSet<String>,
    out: &mut Vec<CollectedMdMove>,
) -> Result<(), VaultError> {
    let mut entries: Vec<_> = std::fs::read_dir(dir_abs)?.collect::<Result<Vec<_>, _>>()?;
    entries.sort_by_key(|e| e.file_name().to_string_lossy().to_lowercase());

    for entry in entries {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let entry_abs = entry.path();
        let sym_meta = std::fs::symlink_metadata(&entry_abs)?;
        if sym_meta.file_type().is_symlink() {
            continue;
        }
        let meta = std::fs::metadata(&entry_abs)?;
        let sub_from = format!("{from_prefix}/{name}");
        let sub_to = format!("{to_prefix}/{name}");
        let sub_to_abs = to_dir_abs.join(&name);

        if meta.is_dir() {
            if let Ok(canon) = std::fs::canonicalize(&entry_abs) {
                if visited_dirs.insert(canonical_vault_key(&canon)) {
                    collect_subtree_md_files(
                        &entry_abs,
                        &sub_from,
                        &sub_to,
                        &sub_to_abs,
                        visited_dirs,
                        out,
                    )?;
                }
            }
        } else if meta.is_file() && is_markdown_filename(&name) {
            out.push(CollectedMdMove {
                from_rel: sub_from,
                to_rel: sub_to,
                from_abs: entry_abs,
                to_abs: sub_to_abs,
                is_root_note: false,
            });
        }
    }

    Ok(())
}

struct PlannedMovingNote {
    from_rel: String,
    to_rel: String,
    is_root_note: bool,
    orig_content: String,
    orig_hash: String,
    updated_content: String,
    content_changed: bool,
}

struct PlannedLinkUpdate {
    rel_path: String,
    orig_content: String,
    updated_content: String,
}

struct WikilinkRewriteRule {
    from_no_ext: String,
    from_stem: String,
    to_no_ext: String,
    to_stem: String,
    from_stem_is_unique: bool,
    target_stem_is_unique: bool,
}

fn rename_dir_handling_case_only(
    from_ep: &ResolvedPath,
    to_ep: &ResolvedPath,
) -> Result<(), VaultError> {
    if from_ep.norm.eq_ignore_ascii_case(&to_ep.norm) {
        let stage = create_dir_backup_slot_path(&from_ep.abs)?;
        rename_with_windows_retry(&from_ep.abs, &stage)?;
        if let Err(err) = rename_with_windows_retry(&stage, &to_ep.abs) {
            let _ = rename_with_windows_retry(&stage, &from_ep.abs);
            return Err(err);
        }
        Ok(())
    } else {
        rename_with_windows_retry(&from_ep.abs, &to_ep.abs)
    }
}

fn collect_and_validate_subtree_moves(
    endpoints: &SubtreeEndpoints,
) -> Result<Vec<CollectedMdMove>, VaultError> {
    let mut md_moves: Vec<CollectedMdMove> = Vec::new();
    let mut moving_source_canons: HashSet<String> = HashSet::new();

    if let (Some(fn_ep), Some(tn_ep)) = (&endpoints.from_note, &endpoints.to_note) {
        if let Ok(canon) = std::fs::canonicalize(&fn_ep.abs) {
            moving_source_canons.insert(canonical_vault_key(&canon));
        }
        md_moves.push(CollectedMdMove {
            from_rel: fn_ep.norm.clone(),
            to_rel: tn_ep.norm.clone(),
            from_abs: fn_ep.abs.clone(),
            to_abs: tn_ep.abs.clone(),
            is_root_note: true,
        });
    }

    if let (Some(fd_ep), Some(td_ep)) = (&endpoints.from_dir, &endpoints.to_dir) {
        if std::fs::symlink_metadata(&td_ep.abs).is_ok() {
            let from_canon = std::fs::canonicalize(&fd_ep.abs).map(|p| canonical_vault_key(&p));
            let to_canon = std::fs::canonicalize(&td_ep.abs).map(|p| canonical_vault_key(&p));
            let same_disk_entry = matches!((from_canon, to_canon), (Ok(a), Ok(b)) if a == b);
            if !same_disk_entry {
                return Err(VaultError::AlreadyExists(td_ep.norm.clone()));
            }
        }

        let mut visited_dirs = HashSet::new();
        if let Ok(canon) = std::fs::canonicalize(&fd_ep.abs) {
            visited_dirs.insert(canonical_vault_key(&canon));
        }
        collect_subtree_md_files(
            &fd_ep.abs,
            &fd_ep.norm,
            &td_ep.norm,
            &td_ep.abs,
            &mut visited_dirs,
            &mut md_moves,
        )?;
    }

    let mut seen_dest_lower = HashSet::new();
    for mv in &md_moves {
        if let Ok(canon) = std::fs::canonicalize(&mv.from_abs) {
            moving_source_canons.insert(canonical_vault_key(&canon));
        }
        if !seen_dest_lower.insert(mv.to_rel.to_lowercase()) {
            return Err(VaultError::AlreadyExists(mv.to_rel.clone()));
        }
        if std::fs::symlink_metadata(&mv.to_abs).is_ok() {
            let dest_canon = std::fs::canonicalize(&mv.to_abs).map(|p| canonical_vault_key(&p));
            let is_moving_source = dest_canon
                .as_ref()
                .is_ok_and(|key| moving_source_canons.contains(key));
            if !is_moving_source {
                return Err(VaultError::AlreadyExists(mv.to_rel.clone()));
            }
        }
    }

    Ok(md_moves)
}

fn build_subtree_plans(
    fs: &VaultFs,
    md_moves: &[CollectedMdMove],
    new_title: Option<&str>,
) -> Result<(Vec<PlannedMovingNote>, Vec<PlannedLinkUpdate>), VaultError> {
    let all_md_files = fs.list_md_files()?;
    let moving_from_lower: HashSet<String> =
        md_moves.iter().map(|m| m.from_rel.to_lowercase()).collect();

    let mut projected_files: Vec<String> = all_md_files
        .iter()
        .filter(|p| !moving_from_lower.contains(&p.to_lowercase()))
        .cloned()
        .collect();
    for mv in md_moves {
        projected_files.push(mv.to_rel.clone());
    }

    let wikilink_rules: Vec<WikilinkRewriteRule> = md_moves
        .iter()
        .filter(|mv| mv.from_rel != mv.to_rel)
        .map(|mv| {
            let from_stem = note_stem(&mv.from_rel);
            let to_stem = note_stem(&mv.to_rel);
            let from_stem_is_unique = !all_md_files.iter().any(|p| {
                !p.eq_ignore_ascii_case(&mv.from_rel)
                    && note_stem(p).eq_ignore_ascii_case(&from_stem)
            });
            let target_stem_is_unique = !projected_files.iter().any(|p| {
                !p.eq_ignore_ascii_case(&mv.to_rel) && note_stem(p).eq_ignore_ascii_case(&to_stem)
            });
            WikilinkRewriteRule {
                from_no_ext: strip_md_ext(&mv.from_rel).to_string(),
                from_stem,
                to_no_ext: strip_md_ext(&mv.to_rel).to_string(),
                to_stem,
                from_stem_is_unique,
                target_stem_is_unique,
            }
        })
        .collect();

    let mut planned_moving = Vec::with_capacity(md_moves.len());
    for mv in md_moves {
        let note = fs.read_note(&mv.from_rel)?;
        let mut updated = note.content.clone();
        if mv.is_root_note {
            if let Some(raw_title) = new_title {
                let mut updates = serde_json::Map::new();
                updates.insert(
                    "title".to_string(),
                    serde_json::Value::String(raw_title.trim().to_string()),
                );
                updated = patch_yaml_frontmatter(&updated, &updates)?;
            }
        }
        updated = rewrite_moved_subtree_note_content(
            &updated,
            &mv.from_rel,
            &mv.to_rel,
            &wikilink_rules,
        );
        let content_changed = updated != note.content;
        planned_moving.push(PlannedMovingNote {
            from_rel: mv.from_rel.clone(),
            to_rel: mv.to_rel.clone(),
            is_root_note: mv.is_root_note,
            orig_content: note.content,
            orig_hash: note.hash,
            updated_content: updated,
            content_changed,
        });
    }

    let mut planned_links = Vec::new();
    for rel in &all_md_files {
        if moving_from_lower.contains(&rel.to_lowercase()) {
            continue;
        }
        let Ok(note) = fs.read_note(rel) else {
            continue;
        };
        let updated = rewrite_incoming_wikilinks_batch(&note.content, &wikilink_rules);
        if updated != note.content {
            planned_links.push(PlannedLinkUpdate {
                rel_path: note.rel_path,
                orig_content: note.content,
                updated_content: updated,
            });
        }
    }

    Ok((planned_moving, planned_links))
}

struct RollbackState<'a> {
    fs: &'a VaultFs,
    endpoints: &'a SubtreeEndpoints,
    bak_note_abs: &'a Option<PathBuf>,
    dir_moved: bool,
    wrote_root_note: bool,
    root_orig_same_path: Option<(String, String)>,
    child_rollbacks: Vec<(String, String)>,
    link_rollbacks: Vec<(String, String)>,
}

impl RollbackState<'_> {
    fn execute(self) {
        for (rel, orig) in self.link_rollbacks.into_iter().rev() {
            let _ = self.fs.write_note_atomic(&rel, &orig);
        }
        for (rel, orig) in self.child_rollbacks.into_iter().rev() {
            let _ = self.fs.write_note_atomic(&rel, &orig);
        }
        if self.wrote_root_note {
            if let Some((rel, orig)) = self.root_orig_same_path {
                let _ = self.fs.write_note_atomic(&rel, &orig);
            } else if let Some(ref tn_ep) = self.endpoints.to_note {
                let _ = std::fs::remove_file(&tn_ep.abs);
            }
        }
        if self.dir_moved {
            if let (Some(fd_ep), Some(td_ep)) = (&self.endpoints.from_dir, &self.endpoints.to_dir)
            {
                let _ = rename_dir_handling_case_only(td_ep, fd_ep);
            }
        }
        if let (Some(bak), Some(fn_ep)) = (self.bak_note_abs, &self.endpoints.from_note) {
            let _ = rename_with_windows_retry(bak, &fn_ep.abs);
        }
    }
}

/// Atomically move or rename a Notion page (its optional parent `.md` note together with
/// its optional companion directory and all descendant sub-pages), syncing frontmatter
/// `title`, relative `assets/` paths, vault-wide & intra-subtree `[[wikilinks]]`,
/// SQLite FTS5 index, and `folder_views` schemas.
pub fn move_page_subtree(
    fs: &VaultFs,
    db: &VaultDb,
    tracker: &SelfWriteTracker,
    input: &PageSubtreeMoveInput,
) -> Result<PageSubtreeMoveReceipt, VaultError> {
    let endpoints = resolve_subtree_endpoints(fs, input)?;
    let md_moves = collect_and_validate_subtree_moves(&endpoints)?;
    let (planned_moving, planned_links) =
        build_subtree_plans(fs, &md_moves, input.new_title.as_deref())?;

    // Record expected hashes before mutating disk so watcher threads suppress self-writes.
    for note in &planned_moving {
        tracker.record(&note.to_rel, &sha256_hex(note.updated_content.as_bytes()));
    }
    for link_upd in &planned_links {
        tracker.record(
            &link_upd.rel_path,
            &sha256_hex(link_upd.updated_content.as_bytes()),
        );
    }

    let bak_note_abs: Option<PathBuf> = match (&endpoints.from_note, &endpoints.to_note) {
        (Some(fn_ep), Some(tn_ep)) if fn_ep.norm != tn_ep.norm => {
            let bak = create_backup_slot_path(&fn_ep.abs)?;
            rename_with_windows_retry(&fn_ep.abs, &bak)?;
            Some(bak)
        }
        _ => None,
    };

    let dir_moved = match (&endpoints.from_dir, &endpoints.to_dir) {
        (Some(fd_ep), Some(td_ep)) if fd_ep.norm != td_ep.norm => {
            if let Some(parent) = td_ep.abs.parent() {
                if let Err(err) = std::fs::create_dir_all(parent) {
                    if let (Some(bak), Some(fn_ep)) = (&bak_note_abs, &endpoints.from_note) {
                        let _ = rename_with_windows_retry(bak, &fn_ep.abs);
                    }
                    return Err(VaultError::Io(err));
                }
            }
            if let Err(err) = rename_dir_handling_case_only(fd_ep, td_ep) {
                if let (Some(bak), Some(fn_ep)) = (&bak_note_abs, &endpoints.from_note) {
                    let _ = rename_with_windows_retry(bak, &fn_ep.abs);
                }
                return Err(err);
            }
            true
        }
        _ => false,
    };

    let mut moved_notes = Vec::with_capacity(planned_moving.len());
    let mut moved_contents_for_index: Vec<(String, String, String, i64)> =
        Vec::with_capacity(planned_moving.len());
    let mut updated_link_files = Vec::with_capacity(planned_links.len());
    let mut rollback = RollbackState {
        fs,
        endpoints: &endpoints,
        bak_note_abs: &bak_note_abs,
        dir_moved,
        wrote_root_note: false,
        root_orig_same_path: None,
        child_rollbacks: Vec::new(),
        link_rollbacks: Vec::new(),
    };

    for note in &planned_moving {
        let receipt_res: Result<WriteReceipt, VaultError> = if note.is_root_note {
            if bak_note_abs.is_some() || note.content_changed {
                if bak_note_abs.is_none() {
                    rollback.root_orig_same_path =
                        Some((note.from_rel.clone(), note.orig_content.clone()));
                }
                fs.write_note_atomic(&note.to_rel, &note.updated_content)
                    .inspect(|_| rollback.wrote_root_note = true)
            } else {
                fs.read_note(&note.to_rel).map(|n| WriteReceipt {
                    rel_path: n.rel_path,
                    hash: n.hash,
                    mtime_ms: n.mtime_ms,
                })
            }
        } else if note.content_changed {
            fs.write_note_atomic(&note.to_rel, &note.updated_content)
                .inspect(|_| {
                    rollback
                        .child_rollbacks
                        .push((note.to_rel.clone(), note.orig_content.clone()));
                })
        } else {
            fs.read_note(&note.to_rel).map(|n| WriteReceipt {
                rel_path: n.rel_path,
                hash: note.orig_hash.clone(),
                mtime_ms: n.mtime_ms,
            })
        };

        match receipt_res {
            Ok(receipt) => {
                moved_contents_for_index.push((
                    receipt.rel_path.clone(),
                    note.updated_content.clone(),
                    receipt.hash.clone(),
                    receipt.mtime_ms,
                ));
                moved_notes.push(MovedNoteSummary {
                    from_rel: note.from_rel.clone(),
                    to_rel: note.to_rel.clone(),
                    receipt,
                });
            }
            Err(err) => {
                rollback.execute();
                return Err(err);
            }
        }
    }

    for link_upd in &planned_links {
        match fs.write_note_atomic(&link_upd.rel_path, &link_upd.updated_content) {
            Ok(receipt) => {
                rollback
                    .link_rollbacks
                    .push((link_upd.rel_path.clone(), link_upd.orig_content.clone()));
                updated_link_files.push(receipt);
            }
            Err(err) => {
                rollback.execute();
                return Err(err);
            }
        }
    }

    if let Some(ref bak) = bak_note_abs {
        let _ = std::fs::remove_file(bak);
    }

    if let Some(ref fn_ep) = endpoints.from_note {
        db.remove_note(&fn_ep.norm)
            .map_err(|e| VaultError::Database(e.to_string()))?;
    }
    if let Some(ref fd_ep) = endpoints.from_dir {
        db.remove_path_or_prefix(&fd_ep.norm)
            .map_err(|e| VaultError::Database(e.to_string()))?;
    }
    for (rel_path, content, hash, mtime_ms) in &moved_contents_for_index {
        let meta = extract_note_meta(rel_path, content);
        db.index_note(&meta, hash, *mtime_ms)
            .map_err(|e| VaultError::Database(e.to_string()))?;
    }
    for (receipt, link_upd) in updated_link_files.iter().zip(planned_links.iter()) {
        let meta = extract_note_meta(&receipt.rel_path, &link_upd.updated_content);
        db.index_note(&meta, &receipt.hash, receipt.mtime_ms)
            .map_err(|e| VaultError::Database(e.to_string()))?;
    }
    if let (Some(fd_ep), Some(td_ep)) = (&endpoints.from_dir, &endpoints.to_dir) {
        db.migrate_folder_view_prefix(&fd_ep.norm, &td_ep.norm)
            .map_err(|e| VaultError::Database(e.to_string()))?;
    }
    for moved in &moved_notes {
        db.migrate_note_versions_path(&moved.from_rel, &moved.receipt.rel_path)
            .map_err(|e| VaultError::Database(e.to_string()))?;
    }

    Ok(PageSubtreeMoveReceipt {
        moved_notes,
        updated_link_files,
        from_dir_rel: endpoints.from_dir.map(|d| d.norm),
        to_dir_rel: endpoints.to_dir.map(|d| d.norm),
    })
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
    if let Some(suffix_start) = rel_path.len().checked_sub(3) {
        if suffix_start > 0 && rel_path.as_bytes()[suffix_start..].eq_ignore_ascii_case(b".md") {
            return &rel_path[..suffix_start];
        }
    }
    rel_path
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

fn rewrite_moved_subtree_note_content(
    content: &str,
    from_norm: &str,
    to_norm: &str,
    rules: &[WikilinkRewriteRule],
) -> String {
    let from_dirs = note_dir_segments(from_norm);
    let to_depth = note_dir_segments(to_norm).len();
    transform_non_fenced_lines(content, |line| {
        let with_md_assets = rewrite_markdown_asset_links(line, &from_dirs, to_depth);
        let with_html_assets = rewrite_html_asset_srcs(&with_md_assets, &from_dirs, to_depth);
        rewrite_line_wikilinks_batch(&with_html_assets, rules)
    })
}

fn rewrite_incoming_wikilinks_batch(content: &str, rules: &[WikilinkRewriteRule]) -> String {
    if rules.is_empty() {
        return content.to_string();
    }
    transform_non_fenced_lines(content, |line| rewrite_line_wikilinks_batch(line, rules))
}

fn rewrite_moved_note_content(
    content: &str,
    from_norm: &str,
    to_norm: &str,
    from_stem_is_unique: bool,
    target_stem_is_unique: bool,
) -> String {
    let rule = WikilinkRewriteRule {
        from_no_ext: strip_md_ext(from_norm).to_string(),
        from_stem: note_stem(from_norm),
        to_no_ext: strip_md_ext(to_norm).to_string(),
        to_stem: note_stem(to_norm),
        from_stem_is_unique,
        target_stem_is_unique,
    };
    rewrite_moved_subtree_note_content(content, from_norm, to_norm, &[rule])
}

fn rewrite_incoming_wikilinks(
    content: &str,
    from_norm: &str,
    to_norm: &str,
    from_stem_is_unique: bool,
    target_stem_is_unique: bool,
) -> String {
    let rule = WikilinkRewriteRule {
        from_no_ext: strip_md_ext(from_norm).to_string(),
        from_stem: note_stem(from_norm),
        to_no_ext: strip_md_ext(to_norm).to_string(),
        to_stem: note_stem(to_norm),
        from_stem_is_unique,
        target_stem_is_unique,
    };
    rewrite_incoming_wikilinks_batch(content, &[rule])
}

fn rewrite_line_wikilinks_batch(line: &str, rules: &[WikilinkRewriteRule]) -> String {
    if rules.is_empty() {
        return line.to_string();
    }
    let masked = mask_inline_code_spans(line);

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
            rules
                .iter()
                .find(|r| norm_target.eq_ignore_ascii_case(&r.from_no_ext))
                .map(|r| r.to_no_ext.clone())
        } else {
            rules
                .iter()
                .find(|r| r.from_stem_is_unique && norm_target.eq_ignore_ascii_case(&r.from_stem))
                .map(|r| {
                    if r.target_stem_is_unique {
                        r.to_stem.clone()
                    } else {
                        r.to_no_ext.clone()
                    }
                })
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

    #[test]
    fn test_move_page_subtree_moves_parent_children_patches_title_and_rewrites_links() {
        let tmp = tempdir().unwrap();
        let fs = VaultFs::open(tmp.path().to_path_buf()).unwrap();
        let db = VaultDb::open_in_memory().unwrap();
        let tracker = crate::vault::watcher::SelfWriteTracker::default();

        fs.write_note_atomic(
            "Architecture.md",
            "---\ntitle: Architecture\ntags:\n  - core\n---\n\nSee [[Storage & Sync]].\n",
        )
        .unwrap();
        fs.write_note_atomic(
            "Architecture/Storage & Sync.md",
            "---\ntitle: Storage & Sync\n---\n\nBack to [[Architecture]].\n![img](../assets/pic.png)\n",
        )
        .unwrap();
        fs.write_note_atomic(
            "Outside.md",
            "---\ntitle: Outside\n---\n\nLinks: [[Architecture]], [[Storage & Sync]], [[Architecture/Storage & Sync]].\n",
        )
        .unwrap();
        db.reindex_all(&fs).unwrap();
        db.save_folder_view_schema("Architecture", r#"{"view":"table"}"#)
            .unwrap();
        db.save_folder_view_schema("Architecture/Sub", r#"{"view":"kanban"}"#)
            .unwrap();

        let receipt = move_page_subtree(
            &fs,
            &db,
            &tracker,
            &PageSubtreeMoveInput {
                from_note_rel: Some("Architecture.md".to_string()),
                from_dir_rel: Some("Architecture".to_string()),
                to_note_rel: Some("System Design.md".to_string()),
                to_dir_rel: Some("System Design".to_string()),
                new_title: Some("System Design".to_string()),
            },
        )
        .unwrap();

        assert_eq!(receipt.moved_notes.len(), 2);
        let moved_parent = fs.read_note("System Design.md").unwrap();
        let meta = crate::vault::parser::extract_note_meta("System Design.md", &moved_parent.content);
        assert_eq!(meta.title, "System Design");
        assert_eq!(meta.tags, vec!["core".to_string()]);
        assert!(moved_parent.content.contains("[[Storage & Sync]]"));

        let moved_child = fs.read_note("System Design/Storage & Sync.md").unwrap();
        assert!(moved_child.content.contains("[[System Design]]"));
        assert!(moved_child.content.contains("![img](../assets/pic.png)"));

        let outside = fs.read_note("Outside.md").unwrap();
        assert!(outside.content.contains("[[System Design]]"));
        assert!(outside.content.contains("[[Storage & Sync]]"));
        assert!(outside.content.contains("[[System Design/Storage & Sync]]"));

        assert!(matches!(
            fs.read_note("Architecture.md"),
            Err(VaultError::NotFound(_))
        ));
        assert!(!fs.root().join("Architecture").exists());

        assert_eq!(
            db.get_folder_view_schema("System Design")
                .unwrap()
                .as_deref(),
            Some(r#"{"view":"table"}"#)
        );
        assert_eq!(
            db.get_folder_view_schema("System Design/Sub")
                .unwrap()
                .as_deref(),
            Some(r#"{"view":"kanban"}"#)
        );
        assert_eq!(db.get_folder_view_schema("Architecture").unwrap(), None);
        assert!(db
            .get_backlinks("System Design.md")
            .unwrap()
            .iter()
            .any(|b| b.source_rel_path == "System Design/Storage & Sync.md"));
        assert!(db.get_backlinks("Architecture.md").unwrap().is_empty());
    }

    #[test]
    fn test_move_page_subtree_nests_parent_and_adjusts_asset_depth() {
        let tmp = tempdir().unwrap();
        let fs = VaultFs::open(tmp.path().to_path_buf()).unwrap();
        let db = VaultDb::open_in_memory().unwrap();
        let tracker = crate::vault::watcher::SelfWriteTracker::default();

        fs.write_note_atomic("Engineering.md", "---\ntitle: Engineering\n---\n")
            .unwrap();
        fs.write_note_atomic(
            "Architecture.md",
            "---\ntitle: Architecture\n---\n\n![cover](assets/hero.png)\n",
        )
        .unwrap();
        fs.write_note_atomic(
            "Architecture/Storage & Sync.md",
            "---\ntitle: Storage & Sync\n---\n\n![img](../assets/pic.png)\n<img src=\"../assets/pic.png\">\n",
        )
        .unwrap();
        db.reindex_all(&fs).unwrap();

        move_page_subtree(
            &fs,
            &db,
            &tracker,
            &PageSubtreeMoveInput {
                from_note_rel: Some("Architecture.md".to_string()),
                from_dir_rel: Some("Architecture".to_string()),
                to_note_rel: Some("Engineering/Architecture.md".to_string()),
                to_dir_rel: Some("Engineering/Architecture".to_string()),
                new_title: None,
            },
        )
        .unwrap();

        let nested_parent = fs.read_note("Engineering/Architecture.md").unwrap();
        assert!(nested_parent.content.contains("![cover](../assets/hero.png)"));

        let nested_child = fs
            .read_note("Engineering/Architecture/Storage & Sync.md")
            .unwrap();
        assert!(nested_child.content.contains("![img](../../assets/pic.png)"));
        assert!(nested_child
            .content
            .contains(r#"<img src="../../assets/pic.png">"#));
    }

    #[test]
    fn test_move_page_subtree_blocks_cycle_and_root_assets() {
        let tmp = tempdir().unwrap();
        let fs = VaultFs::open(tmp.path().to_path_buf()).unwrap();
        let db = VaultDb::open_in_memory().unwrap();
        let tracker = crate::vault::watcher::SelfWriteTracker::default();

        fs.write_note_atomic("Architecture.md", "---\ntitle: Architecture\n---\n")
            .unwrap();
        fs.write_note_atomic("Architecture/Sub/Child.md", "---\ntitle: Child\n---\n")
            .unwrap();
        std::fs::create_dir_all(fs.root().join("assets")).unwrap();
        db.reindex_all(&fs).unwrap();

        let cycle_err = move_page_subtree(
            &fs,
            &db,
            &tracker,
            &PageSubtreeMoveInput {
                from_note_rel: Some("Architecture.md".to_string()),
                from_dir_rel: Some("Architecture".to_string()),
                to_note_rel: Some("Architecture/Sub/Architecture.md".to_string()),
                to_dir_rel: Some("Architecture/Sub/Architecture".to_string()),
                new_title: None,
            },
        );
        assert!(matches!(cycle_err, Err(VaultError::InvalidPath(_))));

        let ci_cycle_err = move_page_subtree(
            &fs,
            &db,
            &tracker,
            &PageSubtreeMoveInput {
                from_note_rel: None,
                from_dir_rel: Some("Architecture".to_string()),
                to_note_rel: None,
                to_dir_rel: Some("architecture/Sub/Architecture".to_string()),
                new_title: None,
            },
        );
        assert!(matches!(ci_cycle_err, Err(VaultError::InvalidPath(_))));

        let assets_err = move_page_subtree(
            &fs,
            &db,
            &tracker,
            &PageSubtreeMoveInput {
                from_note_rel: Some("Architecture.md".to_string()),
                from_dir_rel: Some("Architecture".to_string()),
                to_note_rel: Some("Assets/Architecture.md".to_string()),
                to_dir_rel: Some("Assets/Architecture".to_string()),
                new_title: None,
            },
        );
        assert!(matches!(assets_err, Err(VaultError::InvalidPath(_))));

        assert!(fs.read_note("Architecture.md").is_ok());
        assert!(fs.read_note("Architecture/Sub/Child.md").is_ok());
    }

    #[test]
    fn test_move_page_subtree_handles_case_only_rename_and_sanitized_title() {
        let tmp = tempdir().unwrap();
        let fs = VaultFs::open(tmp.path().to_path_buf()).unwrap();
        let db = VaultDb::open_in_memory().unwrap();
        let tracker = crate::vault::watcher::SelfWriteTracker::default();

        fs.write_note_atomic("notes.md", "---\ntitle: notes\n---\n")
            .unwrap();
        fs.write_note_atomic("notes/item.md", "---\ntitle: Item\n---\n\nSee [[notes]].\n")
            .unwrap();
        fs.write_note_atomic("Other.md", "Ref [[notes/item]].\n")
            .unwrap();
        db.reindex_all(&fs).unwrap();

        move_page_subtree(
            &fs,
            &db,
            &tracker,
            &PageSubtreeMoveInput {
                from_note_rel: Some("notes.md".to_string()),
                from_dir_rel: Some("notes".to_string()),
                to_note_rel: Some("Notes.md".to_string()),
                to_dir_rel: Some("Notes".to_string()),
                new_title: Some("Notes".to_string()),
            },
        )
        .unwrap();

        let root_names: Vec<String> = std::fs::read_dir(fs.root())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert!(root_names.contains(&"Notes.md".to_string()));
        assert!(root_names.contains(&"Notes".to_string()));
        assert!(!root_names.contains(&"notes.md".to_string()));
        assert!(!root_names.contains(&"notes".to_string()));

        let moved_parent = fs.read_note("Notes.md").unwrap();
        let parent_meta = crate::vault::parser::extract_note_meta("Notes.md", &moved_parent.content);
        assert_eq!(parent_meta.title, "Notes");
        assert!(fs.read_note("Notes/item.md").unwrap().content.contains("[[Notes]]"));
        assert!(fs.read_note("Other.md").unwrap().content.contains("[[Notes/item]]"));

        // Special-char new_title with sanitized filename
        fs.write_note_atomic("Draft.md", "---\ntitle: Draft\n---\n\nBody.\n")
            .unwrap();
        fs.write_note_atomic("Draft/Child.md", "See [[Draft]].\n")
            .unwrap();
        db.reindex_all(&fs).unwrap();

        move_page_subtree(
            &fs,
            &db,
            &tracker,
            &PageSubtreeMoveInput {
                from_note_rel: Some("Draft.md".to_string()),
                from_dir_rel: Some("Draft".to_string()),
                to_note_rel: Some("Q4- Plan - Draft.md".to_string()),
                to_dir_rel: Some("Q4- Plan - Draft".to_string()),
                new_title: Some("Q4: Plan / Draft".to_string()),
            },
        )
        .unwrap();

        let sanitized_parent = fs.read_note("Q4- Plan - Draft.md").unwrap();
        let sanitized_meta =
            crate::vault::parser::extract_note_meta("Q4- Plan - Draft.md", &sanitized_parent.content);
        assert_eq!(sanitized_meta.title, "Q4: Plan / Draft");
        assert!(fs
            .read_note("Q4- Plan - Draft/Child.md")
            .unwrap()
            .content
            .contains("[[Q4- Plan - Draft]]"));
        assert!(!fs.root().join("Draft.md").exists());
        assert!(!fs.root().join("Draft").exists());
    }

    #[test]
    fn test_move_page_subtree_virtual_plain_folder_does_not_create_md() {
        let tmp = tempdir().unwrap();
        let fs = VaultFs::open(tmp.path().to_path_buf()).unwrap();
        let db = VaultDb::open_in_memory().unwrap();
        let tracker = crate::vault::watcher::SelfWriteTracker::default();

        fs.write_note_atomic("Docs/a.md", "---\ntitle: Alpha\n---\n")
            .unwrap();
        std::fs::write(fs.root().join("Docs").join("notes.txt"), "plain").unwrap();
        fs.write_note_atomic("Outside.md", "See [[Docs/a]].\n")
            .unwrap();
        db.reindex_all(&fs).unwrap();

        let receipt = move_page_subtree(
            &fs,
            &db,
            &tracker,
            &PageSubtreeMoveInput {
                from_note_rel: None,
                from_dir_rel: Some("Docs".to_string()),
                to_note_rel: None,
                to_dir_rel: Some("Guides".to_string()),
                new_title: None,
            },
        )
        .unwrap();

        assert_eq!(receipt.from_dir_rel.as_deref(), Some("Docs"));
        assert_eq!(receipt.to_dir_rel.as_deref(), Some("Guides"));
        assert!(fs.read_note("Guides/a.md").is_ok());
        assert!(fs.root().join("Guides").join("notes.txt").is_file());
        assert!(fs.read_note("Outside.md").unwrap().content.contains("[[Guides/a]]"));
        assert!(!fs.root().join("Docs").exists());
        assert!(!fs.root().join("Guides.md").exists());
    }

    #[test]
    fn test_move_page_subtree_blocks_from_note_inside_from_dir() {
        let tmp = tempdir().unwrap();
        let fs = VaultFs::open(tmp.path().to_path_buf()).unwrap();
        let db = VaultDb::open_in_memory().unwrap();
        let tracker = crate::vault::watcher::SelfWriteTracker::default();

        fs.write_note_atomic("Architecture.md", "---\ntitle: Architecture\n---\n")
            .unwrap();
        fs.write_note_atomic(
            "Architecture/Child.md",
            "---\ntitle: Child\n---\n",
        )
        .unwrap();
        db.reindex_all(&fs).unwrap();

        let err = move_page_subtree(
            &fs,
            &db,
            &tracker,
            &PageSubtreeMoveInput {
                from_note_rel: Some("architecture/Child.md".to_string()),
                from_dir_rel: Some("Architecture".to_string()),
                to_note_rel: Some("Target/Child.md".to_string()),
                to_dir_rel: Some("Target".to_string()),
                new_title: None,
            },
        );
        assert!(matches!(err, Err(VaultError::InvalidPath(_))));
        assert!(fs.read_note("Architecture/Child.md").is_ok());
        assert!(!fs.root().join("Target").exists());
    }

    #[test]
    fn test_move_page_subtree_rewrites_video_src_and_migrates_note_versions() {
        let tmp = tempdir().unwrap();
        let fs = VaultFs::open(tmp.path().to_path_buf()).unwrap();
        let db = VaultDb::open_in_memory().unwrap();
        let tracker = crate::vault::watcher::SelfWriteTracker::default();

        let guide_content =
            "---\ntitle: Guide\n---\n\n<video src=\"assets/demo.mp4\" controls></video>\n";
        fs.write_note_atomic("Guide.md", guide_content).unwrap();
        db.reindex_all(&fs).unwrap();
        db.save_note_version(
            "Guide.md",
            guide_content,
            &sha256_hex(guide_content.as_bytes()),
            "manual",
            30,
        )
        .unwrap();

        move_page_subtree(
            &fs,
            &db,
            &tracker,
            &PageSubtreeMoveInput {
                from_note_rel: Some("Guide.md".to_string()),
                from_dir_rel: None,
                to_note_rel: Some("Docs/Guide.md".to_string()),
                to_dir_rel: None,
                new_title: None,
            },
        )
        .unwrap();

        let moved = fs.read_note("Docs/Guide.md").unwrap();
        assert!(moved
            .content
            .contains(r#"<video src="../assets/demo.mp4" controls></video>"#));

        assert!(db.list_note_versions("Guide.md").unwrap().is_empty());
        let versions = db.list_note_versions("Docs/Guide.md").unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(versions[0].rel_path, "Docs/Guide.md");
    }

    #[test]
    fn test_strip_md_ext_handles_multibyte_utf8_without_panicking() {
        assert_eq!(strip_md_ext("关于AI"), "关于AI");
        assert_eq!(strip_md_ext("我的笔记1"), "我的笔记1");
        assert_eq!(strip_md_ext("关于AI.MD"), "关于AI");
        assert_eq!(strip_md_ext(".md"), ".md");
    }
}
