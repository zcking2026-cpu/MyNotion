use crate::app_paths::canonical_vault_key;
use crate::commands::write_note_bytes_with_tracking;
use crate::index::VaultDb;
use crate::vault::{extract_note_meta, SelfWriteTracker, VaultError, VaultFs, WriteReceipt};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

const MAX_SNAPSHOTS: usize = 200;
static REVERT_BAK_COUNTER: AtomicU64 = AtomicU64::new(0);

fn now_ms() -> i64 {
    i64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis(),
    )
    .unwrap_or(i64::MAX)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RevertAction {
    RestoreFile {
        rel_path: String,
        bytes: Vec<u8>,
    },
    RemoveFile {
        rel_path: String,
    },
    RenameAndRestore {
        current_rel: String,
        original_rel: String,
        bytes: Vec<u8>,
    },
    RemoveEmptyDir {
        rel_path: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AiSnapshot {
    pub snapshot_id: String,
    pub vault_key: String,
    pub tool_name: String,
    pub summary: String,
    pub created_at: i64,
    pub actions: Vec<RevertAction>,
}

#[derive(Debug, Default)]
struct SnapshotStoreInner {
    order: VecDeque<String>,
    by_id: HashMap<String, AiSnapshot>,
}

/// Thread-safe bounded store of pre-mutation Vault snapshots for single-click AI undo.
/// Every snapshot is pinned to its Vault's canonical key so revert never crosses Vault boundaries.
#[derive(Debug, Clone, Default)]
pub struct SnapshotStore {
    inner: Arc<Mutex<SnapshotStoreInner>>,
}

impl SnapshotStore {
    pub fn record(&self, mut snapshot: AiSnapshot) -> String {
        if snapshot.snapshot_id.trim().is_empty() {
            snapshot.snapshot_id = Uuid::new_v4().to_string();
        }
        if snapshot.created_at <= 0 {
            snapshot.created_at = now_ms();
        }
        let id = snapshot.snapshot_id.clone();
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        while guard.by_id.len() >= MAX_SNAPSHOTS {
            let Some(oldest) = guard.order.pop_front() else {
                break;
            };
            guard.by_id.remove(&oldest);
        }
        guard.order.push_back(id.clone());
        guard.by_id.insert(id.clone(), snapshot);
        id
    }

    pub fn get(&self, snapshot_id: &str) -> Option<AiSnapshot> {
        let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.by_id.get(snapshot_id).cloned()
    }

    pub fn take_for_vault(&self, snapshot_id: &str, vault_key: &str) -> Result<AiSnapshot, String> {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let Some(existing) = guard.by_id.get(snapshot_id) else {
            return Err(format!(
                "AI snapshot '{snapshot_id}' was not found or was already reverted"
            ));
        };
        if existing.vault_key != vault_key {
            return Err(
                "AI snapshot belongs to a different Vault and cannot be reverted in the active Vault"
                    .to_string(),
            );
        }
        let snapshot = guard
            .by_id
            .remove(snapshot_id)
            .expect("verified snapshot presence");
        guard.order.retain(|id| id != snapshot_id);
        Ok(snapshot)
    }

    pub fn restore_entry(&self, snapshot: AiSnapshot) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if !guard.by_id.contains_key(&snapshot.snapshot_id) {
            guard.order.push_back(snapshot.snapshot_id.clone());
        }
        guard.by_id.insert(snapshot.snapshot_id.clone(), snapshot);
    }

    pub fn len(&self) -> usize {
        let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.by_id.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Revert a previously recorded AI mutation snapshot inside the active Vault,
/// restoring original file bytes (or removing newly created files) with self-write tracking
/// and immediate SQLite re-indexing.
/// Preserves unapplied actions under `snapshot_id` if an error occurs mid-revert.
pub fn revert_ai_snapshot_with_deps(
    fs: &VaultFs,
    db: &VaultDb,
    self_writes: &SelfWriteTracker,
    snapshots: &SnapshotStore,
    snapshot_id: &str,
) -> Result<Vec<String>, String> {
    revert_ai_snapshot_with_writer(fs, db, snapshots, snapshot_id, |rel, bytes| {
        write_note_bytes_with_tracking(fs, self_writes, rel, bytes)
    })
}

fn apply_single_revert_action<W>(
    fs: &VaultFs,
    db: &VaultDb,
    action: &RevertAction,
    write_tracked: &mut W,
) -> Result<Option<String>, String>
where
    W: FnMut(&str, &[u8]) -> Result<WriteReceipt, VaultError>,
{
    match action {
        RevertAction::RemoveFile { rel_path } => {
            let (abs, norm) = fs
                .resolve_safe(rel_path)
                .map_err(|e| format!("resolving '{rel_path}': {e}"))?;
            if std::fs::symlink_metadata(&abs).is_ok() {
                std::fs::remove_file(&abs).map_err(|e| format!("removing '{norm}': {e}"))?;
            }
            db.remove_note(&norm)
                .map_err(|e| format!("de-indexing '{norm}': {e}"))?;
            Ok(Some(norm))
        }
        RevertAction::RestoreFile { rel_path, bytes } => {
            let receipt = write_tracked(rel_path, bytes)
                .map_err(|e| format!("restoring '{rel_path}': {e}"))?;
            if let Ok(text) = std::str::from_utf8(bytes) {
                let meta = extract_note_meta(&receipt.rel_path, text);
                db.index_note(&meta, &receipt.hash, receipt.mtime_ms)
                    .map_err(|e| format!("re-indexing '{}': {e}", receipt.rel_path))?;
            }
            Ok(Some(receipt.rel_path))
        }
        RevertAction::RenameAndRestore {
            current_rel,
            original_rel,
            bytes,
        } => {
            let (cur_abs, cur_norm) = fs
                .resolve_safe(current_rel)
                .map_err(|e| format!("resolving '{current_rel}': {e}"))?;
            let mut bak_slot: Option<(std::path::PathBuf, std::path::PathBuf)> = None;
            if std::fs::symlink_metadata(&cur_abs).is_ok() {
                if let Some(parent) = cur_abs.parent() {
                    let seq = REVERT_BAK_COUNTER.fetch_add(1, Ordering::Relaxed);
                    let tmp_abs = parent.join(format!(
                        ".mynotion-rev-bak-{}-{seq}.tmp",
                        std::process::id()
                    ));
                    std::fs::rename(&cur_abs, &tmp_abs)
                        .map_err(|e| format!("staging rename from '{cur_norm}': {e}"))?;
                    bak_slot = Some((tmp_abs, cur_abs.clone()));
                }
            }
            let receipt = match write_tracked(original_rel, bytes) {
                Ok(r) => {
                    if let Some((tmp_abs, _)) = bak_slot {
                        let _ = std::fs::remove_file(&tmp_abs);
                    }
                    r
                }
                Err(err) => {
                    if let Some((tmp_abs, orig_cur_abs)) = bak_slot {
                        let _ = std::fs::rename(&tmp_abs, &orig_cur_abs);
                    }
                    return Err(format!("restoring '{original_rel}': {err}"));
                }
            };
            if cur_norm != receipt.rel_path {
                db.remove_note(&cur_norm)
                    .map_err(|e| format!("de-indexing '{cur_norm}': {e}"))?;
            }
            if let Ok(text) = std::str::from_utf8(bytes) {
                let meta = extract_note_meta(&receipt.rel_path, text);
                db.index_note(&meta, &receipt.hash, receipt.mtime_ms)
                    .map_err(|e| format!("re-indexing '{}': {e}", receipt.rel_path))?;
            }
            Ok(Some(receipt.rel_path))
        }
        RevertAction::RemoveEmptyDir { rel_path } => {
            let (abs, norm) = fs
                .resolve_safe(rel_path)
                .map_err(|e| format!("resolving '{rel_path}': {e}"))?;
            if norm.is_empty() {
                return Err("cannot remove Vault root directory".to_string());
            }
            match std::fs::symlink_metadata(&abs) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() || !meta.is_dir() {
                        // Never delete regular files or symlinks during empty-folder revert.
                        return Ok(None);
                    }
                    let is_empty = {
                        let mut entries = std::fs::read_dir(&abs)
                            .map_err(|e| format!("reading directory '{norm}': {e}"))?;
                        entries.next().is_none()
                    };
                    if !is_empty {
                        // Directory now contains user files/subfolders; leave intact.
                        return Ok(None);
                    }
                    match std::fs::remove_dir(&abs) {
                        Ok(()) => Ok(Some(norm)),
                        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
                        Err(err) => {
                            if std::fs::read_dir(&abs)
                                .map(|mut it| it.next().is_some())
                                .unwrap_or(false)
                            {
                                Ok(None)
                            } else {
                                Err(format!("removing directory '{norm}': {err}"))
                            }
                        }
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(err) => Err(format!("inspecting directory '{norm}': {err}")),
            }
        }
    }
}

fn revert_ai_snapshot_with_writer<W>(
    fs: &VaultFs,
    db: &VaultDb,
    snapshots: &SnapshotStore,
    snapshot_id: &str,
    mut write_tracked: W,
) -> Result<Vec<String>, String>
where
    W: FnMut(&str, &[u8]) -> Result<WriteReceipt, VaultError>,
{
    let clean_id = snapshot_id.trim();
    if clean_id.is_empty() {
        return Err("snapshot_id must not be empty".to_string());
    }

    let vault_key = canonical_vault_key(fs.root());
    let mut snapshot = snapshots.take_for_vault(clean_id, &vault_key)?;

    // Pre-validate every path against the Vault sandbox before mutating disk.
    for action in &snapshot.actions {
        let check_res = match action {
            RevertAction::RestoreFile { rel_path, .. } | RevertAction::RemoveFile { rel_path } => {
                fs.resolve_safe(rel_path).map(|_| ())
            }
            RevertAction::RemoveEmptyDir { rel_path } => {
                fs.resolve_safe(rel_path).and_then(|(_, norm)| {
                    if norm.is_empty() {
                        Err(VaultError::InvalidPath(
                            "cannot remove Vault root directory".to_string(),
                        ))
                    } else {
                        Ok(())
                    }
                })
            }
            RevertAction::RenameAndRestore {
                current_rel,
                original_rel,
                ..
            } => fs
                .resolve_safe(current_rel)
                .and_then(|_| fs.resolve_safe(original_rel))
                .map(|_| ()),
        };
        if let Err(err) = check_res {
            snapshots.restore_entry(snapshot);
            return Err(err.to_string());
        }
    }

    let mut reverted_paths = Vec::new();
    let mut seen = HashSet::new();

    for (idx, action) in snapshot.actions.iter().enumerate() {
        match apply_single_revert_action(fs, db, action, &mut write_tracked) {
            Ok(Some(path)) => {
                if seen.insert(path.clone()) {
                    reverted_paths.push(path);
                }
            }
            Ok(None) => {}
            Err(err) => {
                let remaining_actions = snapshot.actions[idx..].to_vec();
                let remaining_count = remaining_actions.len();
                snapshot.actions = remaining_actions;
                snapshots.restore_entry(snapshot);
                if reverted_paths.is_empty() {
                    return Err(format!(
                        "failed to revert snapshot '{clean_id}': {err} ({remaining_count} action(s) preserved for retry)"
                    ));
                }
                return Err(format!(
                    "partial revert of snapshot '{clean_id}' after reverting [{}]: {err} ({remaining_count} remaining action(s) preserved for retry)",
                    reverted_paths.join(", ")
                ));
            }
        }
    }

    Ok(reverted_paths)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::vault_tools::execute_vault_tool_with_deps;
    use crate::app_paths::canonical_vault_key;
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn test_edit_note_preview_diff_apply_and_snapshot_revert() {
        let tmp = tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        std::fs::create_dir_all(&vault_dir).unwrap();
        let fs = VaultFs::open(vault_dir).unwrap();
        let db = VaultDb::open_in_memory().unwrap();
        let tracker = SelfWriteTracker::default();
        let snapshots = SnapshotStore::default();

        let original =
            "---\ntitle: Design Doc\n---\n\n# Design\n\nInitial draft line.\nKeep this line.\n";
        fs.write_note_atomic("notes/design.md", original).unwrap();
        db.reindex_all(&fs).unwrap();

        let args = json!({
            "rel_path": "notes/design.md",
            "old_text": "Initial draft line.",
            "new_text": "Updated production line."
        });

        // 1. Preview only: disk untouched, unified diff generated, no snapshot
        let preview = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "edit_note",
            args.clone(),
            true,
        )
        .expect("preview should succeed");
        assert!(preview.preview_only);
        assert!(!preview.applied);
        assert!(preview.snapshot_id.is_none());
        assert_eq!(preview.diffs.len(), 1);
        assert!(preview.diffs[0]
            .unified_diff
            .contains("-Initial draft line."));
        assert!(preview.diffs[0]
            .unified_diff
            .contains("+Updated production line."));
        assert_eq!(fs.read_note("notes/design.md").unwrap().content, original);

        // 2. Apply: file updated, snapshot ID returned
        let applied = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "edit_note",
            args,
            false,
        )
        .expect("apply should succeed");
        assert!(!applied.preview_only);
        assert!(applied.applied);
        let snap_id = applied.snapshot_id.expect("snapshot_id expected");
        let after_disk = fs.read_note("notes/design.md").unwrap();
        assert!(after_disk.content.contains("Updated production line."));
        assert!(!after_disk.content.contains("Initial draft line."));

        // 3. Revert snapshot: exact original bytes restored
        let reverted = revert_ai_snapshot_with_deps(&fs, &db, &tracker, &snapshots, &snap_id)
            .expect("revert should succeed");
        assert_eq!(reverted, vec!["notes/design.md".to_string()]);
        let restored_bytes = std::fs::read(fs.root().join("notes").join("design.md")).unwrap();
        assert_eq!(restored_bytes, original.as_bytes());
    }

    #[test]
    fn test_snapshot_cross_vault_rejection_and_move_create_delete_revert() {
        let tmp = tempdir().unwrap();
        let vault_a_dir = tmp.path().join("vault_a");
        let vault_b_dir = tmp.path().join("vault_b");
        std::fs::create_dir_all(&vault_a_dir).unwrap();
        std::fs::create_dir_all(&vault_b_dir).unwrap();

        let fs_a = VaultFs::open(vault_a_dir).unwrap();
        let fs_b = VaultFs::open(vault_b_dir).unwrap();
        let db_a = VaultDb::open_in_memory().unwrap();
        let db_b = VaultDb::open_in_memory().unwrap();
        let tracker = SelfWriteTracker::default();
        let snapshots = SnapshotStore::default();

        // Create -> revert removes created file
        let created = execute_vault_tool_with_deps(
            &fs_a,
            &db_a,
            &tracker,
            &snapshots,
            "create_note",
            json!({
                "rel_path": "scratch/ai-new.md",
                "content": "# AI Created\n\nBody\n"
            }),
            false,
        )
        .unwrap();
        let create_snap = created.snapshot_id.unwrap();
        assert!(fs_a.root().join("scratch").join("ai-new.md").is_file());

        // Cross-vault revert attempt must fail cleanly without modifying Vault B
        let err = revert_ai_snapshot_with_deps(&fs_b, &db_b, &tracker, &snapshots, &create_snap)
            .unwrap_err();
        assert!(err.to_lowercase().contains("vault"));

        // Proper Vault A revert removes the created file and index entry
        revert_ai_snapshot_with_deps(&fs_a, &db_a, &tracker, &snapshots, &create_snap).unwrap();
        assert!(!fs_a.root().join("scratch").join("ai-new.md").exists());
        assert_eq!(db_a.note_count().unwrap(), 0);

        // Move with incoming wikilink -> revert restores original path and link
        fs_a.write_note_atomic("sub/target.md", "![Img](../../assets/a.png)\n")
            .unwrap();
        fs_a.write_note_atomic("home.md", "See [[sub/target]].\n")
            .unwrap();
        db_a.reindex_all(&fs_a).unwrap();

        let moved = execute_vault_tool_with_deps(
            &fs_a,
            &db_a,
            &tracker,
            &snapshots,
            "move_or_rename_note",
            json!({ "from_rel": "sub/target.md", "to_rel": "target.md" }),
            false,
        )
        .unwrap();
        assert_eq!(moved.diffs.len(), 2);
        let move_snap = moved.snapshot_id.unwrap();
        assert!(fs_a.read_note("target.md").is_ok());
        assert!(fs_a.read_note("sub/target.md").is_err());

        revert_ai_snapshot_with_deps(&fs_a, &db_a, &tracker, &snapshots, &move_snap).unwrap();
        assert_eq!(
            fs_a.read_note("sub/target.md").unwrap().content,
            "![Img](../../assets/a.png)\n"
        );
        assert_eq!(
            fs_a.read_note("home.md").unwrap().content,
            "See [[sub/target]].\n"
        );
        assert!(fs_a.read_note("target.md").is_err());

        // Soft-delete -> revert restores exact bytes from captured snapshot
        let delete_res = execute_vault_tool_with_deps(
            &fs_a,
            &db_a,
            &tracker,
            &snapshots,
            "delete_note",
            json!({ "rel_path": "home.md" }),
            false,
        )
        .unwrap();
        let del_snap = delete_res.snapshot_id.unwrap();
        assert!(fs_a.read_note("home.md").is_err());
        revert_ai_snapshot_with_deps(&fs_a, &db_a, &tracker, &snapshots, &del_snap).unwrap();
        assert_eq!(
            fs_a.read_note("home.md").unwrap().content,
            "See [[sub/target]].\n"
        );
        assert_ne!(
            canonical_vault_key(fs_a.root()),
            canonical_vault_key(fs_b.root())
        );

        // Case-only rename -> revert restores exact original filename casing on disk & index
        fs_a.write_note_atomic("sub/guide.md", "# Guide\n").unwrap();
        db_a.reindex_all(&fs_a).unwrap();
        let case_move = execute_vault_tool_with_deps(
            &fs_a,
            &db_a,
            &tracker,
            &snapshots,
            "move_or_rename_note",
            json!({ "from_rel": "sub/guide.md", "to_rel": "sub/Guide.md" }),
            false,
        )
        .unwrap();
        let case_snap = case_move.snapshot_id.unwrap();
        assert_eq!(fs_a.read_note("sub/Guide.md").unwrap().rel_path, "sub/Guide.md");
        revert_ai_snapshot_with_deps(&fs_a, &db_a, &tracker, &snapshots, &case_snap).unwrap();
        let entries: Vec<String> = std::fs::read_dir(fs_a.root().join("sub"))
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert!(entries.contains(&"guide.md".to_string()));
        assert!(!entries.contains(&"Guide.md".to_string()));
    }

    #[test]
    fn test_snapshot_preserves_unapplied_actions_on_mid_revert_error() {
        let tmp = tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        std::fs::create_dir_all(&vault_dir).unwrap();
        let fs = VaultFs::open(vault_dir).unwrap();
        let db = VaultDb::open_in_memory().unwrap();
        let tracker = SelfWriteTracker::default();
        let snapshots = SnapshotStore::default();

        fs.write_note_atomic("sub/source.md", "# Source\n").unwrap();
        fs.write_note_atomic("ref.md", "See [[sub/source]].\n")
            .unwrap();
        db.reindex_all(&fs).unwrap();

        let moved = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "move_or_rename_note",
            json!({ "from_rel": "sub/source.md", "to_rel": "source.md" }),
            false,
        )
        .unwrap();
        let snap_id = moved.snapshot_id.unwrap();
        assert_eq!(fs.read_note("ref.md").unwrap().content, "See [[source]].\n");

        // Simulate an I/O failure on restoring `ref.md` (the final action in the multi-file move).
        let err = revert_ai_snapshot_with_writer(&fs, &db, &snapshots, &snap_id, |rel, bytes| {
            if rel == "ref.md" {
                Err(VaultError::Io(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "simulated mid-revert disk error",
                )))
            } else {
                write_note_bytes_with_tracking(&fs, &tracker, rel, bytes)
            }
        })
        .unwrap_err();

        assert!(err.contains("partial revert"));
        assert!(err.contains("ref.md"));
        assert!(err.contains("preserved for retry"));

        // `sub/source.md` was already restored and `source.md` removed, while `ref.md` action remains in store!
        assert_eq!(fs.read_note("sub/source.md").unwrap().content, "# Source\n");
        assert!(fs.read_note("source.md").is_err());
        let preserved = snapshots
            .get(&snap_id)
            .expect("snapshot must remain available for retry after mid-revert failure");
        assert_eq!(preserved.actions.len(), 1);
        assert!(matches!(
            &preserved.actions[0],
            RevertAction::RestoreFile { rel_path, .. } if rel_path == "ref.md"
        ));

        // Retrying revert completes cleanly and consumes the snapshot.
        let retried =
            revert_ai_snapshot_with_deps(&fs, &db, &tracker, &snapshots, &snap_id).unwrap();
        assert_eq!(retried, vec!["ref.md".to_string()]);
        assert_eq!(fs.read_note("ref.md").unwrap().content, "See [[sub/source]].\n");
        assert!(snapshots.get(&snap_id).is_none());
    }
}
