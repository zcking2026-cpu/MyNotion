use crate::vault::fs::{is_markdown_filename, sha256_hex, strip_windows_verbatim, VaultError};
use notify::event::{ModifyKind, RenameMode};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const SELF_WRITE_TTL: Duration = Duration::from_secs(3);
const DEBOUNCE_WINDOW: Duration = Duration::from_millis(120);

/// Records recent `(rel_path, sha256)` writes performed by MyNotion itself so the
/// filesystem watcher suppresses self-write echo events within a 3-second TTL.
#[derive(Debug, Default)]
pub struct SelfWriteTracker {
    entries: Mutex<HashMap<String, (String, Instant)>>,
}

impl SelfWriteTracker {
    fn normalize_key(rel_path: &str) -> String {
        let posix = rel_path.replace('\\', "/");
        #[cfg(windows)]
        {
            posix.to_lowercase()
        }
        #[cfg(not(windows))]
        {
            posix
        }
    }

    /// Record an internal write for `rel_path` with content `hash`.
    /// Call this BEFORE writing/renaming on disk to prevent watcher races.
    pub fn record(&self, rel_path: &str, hash: &str) {
        let key = Self::normalize_key(rel_path);
        let mut map = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        Self::prune_expired(&mut map);
        map.insert(key, (hash.to_string(), Instant::now()));
    }

    /// Return true if `(rel_path, hash)` matches a non-expired internal write.
    pub fn is_suppressed(&self, rel_path: &str, hash: &str) -> bool {
        let key = Self::normalize_key(rel_path);
        let mut map = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        Self::prune_expired(&mut map);
        map.get(&key)
            .is_some_and(|(recorded_hash, _)| recorded_hash == hash)
    }

    /// Clear all recorded entries (e.g. when switching active vaults).
    pub fn clear(&self) {
        let mut map = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        map.clear();
    }

    fn prune_expired(map: &mut HashMap<String, (String, Instant)>) {
        map.retain(|_, (_, recorded_at)| recorded_at.elapsed() <= SELF_WRITE_TTL);
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum VaultWatchEvent {
    Created { rel_path: String, hash: String },
    Modified { rel_path: String, hash: String },
    Removed { rel_path: String },
}

enum WatcherMsg {
    Notify(notify::Result<Event>),
    Stop,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PendingOp {
    Created,
    Modified,
    Removed,
}

/// Debounced filesystem watcher for Markdown notes inside a Vault.
pub struct VaultWatcher {
    watcher: Option<RecommendedWatcher>,
    control_tx: Option<mpsc::Sender<WatcherMsg>>,
    worker: Option<JoinHandle<()>>,
}

impl VaultWatcher {
    /// Start watching `vault_root` recursively and emit debounced `VaultWatchEvent`s,
    /// suppressing events whose disk SHA-256 matches a recent `SelfWriteTracker` entry.
    pub fn start(
        vault_root: PathBuf,
        self_writes: Arc<SelfWriteTracker>,
        on_event: Box<dyn Fn(VaultWatchEvent) + Send>,
    ) -> Result<Self, VaultError> {
        let canon = std::fs::canonicalize(&vault_root)
            .map_err(|_| VaultError::InvalidRoot(vault_root.display().to_string()))?;
        let clean_root = strip_windows_verbatim(&canon);
        if !clean_root.is_dir() {
            return Err(VaultError::InvalidRoot(clean_root.display().to_string()));
        }

        let (tx, rx) = mpsc::channel::<WatcherMsg>();
        let event_tx = tx.clone();

        let mut watcher = notify::recommended_watcher(move |res| {
            let _ = event_tx.send(WatcherMsg::Notify(res));
        })
        .map_err(|err| VaultError::Watcher(err.to_string()))?;

        watcher
            .watch(&clean_root, RecursiveMode::Recursive)
            .map_err(|err| VaultError::Watcher(err.to_string()))?;

        let worker = std::thread::Builder::new()
            .name("mynotion-vault-watcher".to_string())
            .spawn(move || {
                run_watcher_loop(clean_root, rx, self_writes, on_event);
            })
            .map_err(VaultError::Io)?;

        Ok(Self {
            watcher: Some(watcher),
            control_tx: Some(tx),
            worker: Some(worker),
        })
    }
}

impl Drop for VaultWatcher {
    fn drop(&mut self) {
        if let Some(tx) = self.control_tx.take() {
            let _ = tx.send(WatcherMsg::Stop);
        }
        // Drop the notify watcher before joining so its internal event sender disconnects.
        self.watcher.take();
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

fn run_watcher_loop(
    vault_root: PathBuf,
    rx: mpsc::Receiver<WatcherMsg>,
    self_writes: Arc<SelfWriteTracker>,
    on_event: Box<dyn Fn(VaultWatchEvent) + Send>,
) {
    let mut pending: HashMap<String, (PendingOp, Instant)> = HashMap::new();

    loop {
        let msg_result = if pending.is_empty() {
            rx.recv().map_err(|_| RecvTimeoutError::Disconnected)
        } else {
            let next_wait = pending
                .values()
                .map(|(_, at)| DEBOUNCE_WINDOW.saturating_sub(at.elapsed()))
                .min()
                .unwrap_or(DEBOUNCE_WINDOW);
            rx.recv_timeout(next_wait)
        };

        match msg_result {
            Ok(WatcherMsg::Stop) | Err(RecvTimeoutError::Disconnected) => break,
            Ok(WatcherMsg::Notify(Ok(event))) => {
                record_notify_event(&vault_root, event, &mut pending);
            }
            Ok(WatcherMsg::Notify(Err(_))) | Err(RecvTimeoutError::Timeout) => {}
        }

        flush_ready_events(&vault_root, &mut pending, &self_writes, on_event.as_ref());
    }
}

fn record_notify_event(
    vault_root: &Path,
    event: Event,
    pending: &mut HashMap<String, (PendingOp, Instant)>,
) {
    let now = Instant::now();
    match event.kind {
        EventKind::Access(_) | EventKind::Other => {}
        EventKind::Modify(ModifyKind::Name(RenameMode::Both)) => {
            if let Some(from) = event.paths.first() {
                insert_pending(vault_root, from, PendingOp::Removed, now, pending);
            }
            if let Some(to) = event.paths.get(1) {
                insert_pending(vault_root, to, PendingOp::Modified, now, pending);
            }
        }
        EventKind::Modify(ModifyKind::Name(RenameMode::From)) => {
            for p in &event.paths {
                insert_pending(vault_root, p, PendingOp::Removed, now, pending);
            }
        }
        EventKind::Modify(ModifyKind::Name(RenameMode::To)) => {
            for p in &event.paths {
                insert_pending(vault_root, p, PendingOp::Modified, now, pending);
            }
        }
        EventKind::Create(_) => {
            for p in &event.paths {
                insert_pending(vault_root, p, PendingOp::Created, now, pending);
            }
        }
        EventKind::Remove(_) => {
            for p in &event.paths {
                insert_pending(vault_root, p, PendingOp::Removed, now, pending);
            }
        }
        EventKind::Modify(_) | EventKind::Any => {
            for p in &event.paths {
                insert_pending(vault_root, p, PendingOp::Modified, now, pending);
            }
        }
    }
}

fn insert_pending(
    vault_root: &Path,
    abs_path: &Path,
    op: PendingOp,
    now: Instant,
    pending: &mut HashMap<String, (PendingOp, Instant)>,
) {
    let Some(rel_path) = to_vault_rel_md(vault_root, abs_path) else {
        return;
    };

    let merged = match (pending.get(&rel_path).map(|(prev, _)| *prev), op) {
        (Some(PendingOp::Created), PendingOp::Modified) => PendingOp::Created,
        (Some(PendingOp::Removed), PendingOp::Created) => PendingOp::Modified,
        (Some(PendingOp::Modified), PendingOp::Created) => PendingOp::Modified,
        _ => op,
    };
    pending.insert(rel_path, (merged, now));
}

fn flush_ready_events(
    vault_root: &Path,
    pending: &mut HashMap<String, (PendingOp, Instant)>,
    self_writes: &SelfWriteTracker,
    on_event: &(dyn Fn(VaultWatchEvent) + Send),
) {
    let ready_keys: Vec<String> = pending
        .iter()
        .filter(|(_, (_, at))| at.elapsed() >= DEBOUNCE_WINDOW)
        .map(|(k, _)| k.clone())
        .collect();

    for rel_path in ready_keys {
        let Some((op, _)) = pending.remove(&rel_path) else {
            continue;
        };

        let mut abs = vault_root.to_path_buf();
        for seg in rel_path.split('/') {
            abs.push(seg);
        }

        match std::fs::symlink_metadata(&abs) {
            Ok(meta) if meta.is_file() => {
                let Ok(canon) = std::fs::canonicalize(&abs) else {
                    continue;
                };
                if !strip_windows_verbatim(&canon).starts_with(vault_root) {
                    continue;
                }
                match std::fs::read(&abs) {
                    Ok(bytes) => {
                        let hash = sha256_hex(&bytes);
                        if self_writes.is_suppressed(&rel_path, &hash) {
                            continue;
                        }
                        let ev = match op {
                            PendingOp::Created => VaultWatchEvent::Created { rel_path, hash },
                            PendingOp::Modified | PendingOp::Removed => {
                                VaultWatchEvent::Modified { rel_path, hash }
                            }
                        };
                        on_event(ev);
                    }
                    Err(err)
                        if cfg!(windows)
                            && err.kind() == std::io::ErrorKind::PermissionDenied =>
                    {
                        // External writer may still hold handle briefly; retry on next tick.
                        pending.insert(rel_path, (op, Instant::now()));
                    }
                    Err(_) => {}
                }
            }
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if op == PendingOp::Removed {
                    on_event(VaultWatchEvent::Removed { rel_path });
                }
            }
            Err(_) => {}
        }
    }
}

fn to_vault_rel_md(vault_root: &Path, path: &Path) -> Option<String> {
    let clean_path = strip_windows_verbatim(path);
    let rel = strip_root_prefix(vault_root, &clean_path)?;
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_str()?;
                if s.starts_with('.') {
                    return None;
                }
                parts.push(s);
            }
            _ => return None,
        }
    }

    if parts.is_empty() || parts[0] == "assets" {
        return None;
    }

    let last = parts.last()?;
    if !is_markdown_filename(last) {
        return None;
    }

    Some(parts.join("/"))
}

fn strip_root_prefix(root: &Path, path: &Path) -> Option<PathBuf> {
    if let Ok(rel) = path.strip_prefix(root) {
        return Some(rel.to_path_buf());
    }

    #[cfg(windows)]
    {
        let root_comps: Vec<String> = root
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_ascii_lowercase())
            .collect();
        let path_comps: Vec<Component<'_>> = path.components().collect();
        if path_comps.len() < root_comps.len() {
            return None;
        }
        let matches = path_comps
            .iter()
            .take(root_comps.len())
            .zip(root_comps.iter())
            .all(|(p, r)| p.as_os_str().to_string_lossy().to_ascii_lowercase() == *r);
        if matches {
            let mut rel = PathBuf::new();
            for comp in &path_comps[root_comps.len()..] {
                rel.push(comp.as_os_str());
            }
            return Some(rel);
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::fs::{sha256_hex, VaultFs};
    use std::sync::{mpsc, Arc};
    use std::time::Duration;
    use tempfile::tempdir;

    #[test]
    fn test_watcher_suppresses_self_write_and_emits_external_change() {
        let tmp = tempdir().unwrap();
        let vault = VaultFs::open(tmp.path().to_path_buf()).unwrap();
        let self_writes = Arc::new(SelfWriteTracker::default());
        let (tx, rx) = mpsc::channel::<VaultWatchEvent>();

        let _watcher = VaultWatcher::start(
            vault.root().to_path_buf(),
            self_writes.clone(),
            Box::new(move |ev| {
                let _ = tx.send(ev);
            }),
        )
        .unwrap();

        std::thread::sleep(Duration::from_millis(50));

        let self_content = "# Self Write\n";
        let self_hash = sha256_hex(self_content.as_bytes());
        self_writes.record("note.md", &self_hash);
        vault.write_note_atomic("note.md", self_content).unwrap();

        let early = rx.recv_timeout(Duration::from_millis(450));
        assert!(
            early.is_err(),
            "expected self-write to be suppressed, got {:?}",
            early.ok()
        );

        let external_content = "# External Edit from VS Code\n";
        let expected_hash = sha256_hex(external_content.as_bytes());
        std::fs::write(vault.root().join("note.md"), external_content).unwrap();

        let ev = rx
            .recv_timeout(Duration::from_secs(3))
            .expect("expected external Modified event to fire");
        assert_eq!(
            ev,
            VaultWatchEvent::Modified {
                rel_path: "note.md".to_string(),
                hash: expected_hash,
            }
        );
    }

    #[test]
    fn test_watcher_emits_created_removed_and_ignores_assets_and_dotfiles() {
        let tmp = tempdir().unwrap();
        let vault = VaultFs::open(tmp.path().to_path_buf()).unwrap();
        let self_writes = Arc::new(SelfWriteTracker::default());
        let (tx, rx) = mpsc::channel::<VaultWatchEvent>();

        let _watcher = VaultWatcher::start(
            vault.root().to_path_buf(),
            self_writes,
            Box::new(move |ev| {
                let _ = tx.send(ev);
            }),
        )
        .unwrap();

        std::thread::sleep(Duration::from_millis(50));

        // Ignored files: assets/ and dotfiles
        std::fs::create_dir_all(vault.root().join("assets")).unwrap();
        std::fs::write(vault.root().join("assets").join("img.png"), [1, 2, 3]).unwrap();
        std::fs::write(vault.root().join(".hidden.md"), "# hidden").unwrap();

        // Real new Markdown note
        let content = "# Fresh Note\n";
        let expected_hash = sha256_hex(content.as_bytes());
        std::fs::create_dir_all(vault.root().join("sub")).unwrap();
        std::fs::write(vault.root().join("sub").join("new.md"), content).unwrap();

        let created = rx
            .recv_timeout(Duration::from_secs(3))
            .expect("expected Created event");
        assert_eq!(
            created,
            VaultWatchEvent::Created {
                rel_path: "sub/new.md".to_string(),
                hash: expected_hash,
            }
        );

        std::fs::remove_file(vault.root().join("sub").join("new.md")).unwrap();
        let removed = rx
            .recv_timeout(Duration::from_secs(3))
            .expect("expected Removed event");
        assert_eq!(
            removed,
            VaultWatchEvent::Removed {
                rel_path: "sub/new.md".to_string(),
            }
        );
    }

    #[test]
    fn test_watcher_suppresses_self_write_with_windows_case_mismatch() {
        let tracker = SelfWriteTracker::default();
        tracker.record("Notes\\Todo.md", "abc123");
        #[cfg(windows)]
        assert!(tracker.is_suppressed("notes/todo.md", "abc123"));

        let tmp = tempdir().unwrap();
        let vault = VaultFs::open(tmp.path().to_path_buf()).unwrap();
        vault
            .write_note_atomic("Notes/Todo.md", "# Initial")
            .unwrap();

        let self_writes = Arc::new(SelfWriteTracker::default());
        let (tx, rx) = mpsc::channel::<VaultWatchEvent>();
        let _watcher = VaultWatcher::start(
            vault.root().to_path_buf(),
            self_writes.clone(),
            Box::new(move |ev| {
                let _ = tx.send(ev);
            }),
        )
        .unwrap();

        std::thread::sleep(Duration::from_millis(50));

        let updated = "# Self Write Via Different Case\n";
        let updated_hash = sha256_hex(updated.as_bytes());
        #[cfg(windows)]
        let write_rel = "notes\\todo.md";
        #[cfg(not(windows))]
        let write_rel = "Notes/Todo.md";

        self_writes.record(write_rel, &updated_hash);
        vault.write_note_atomic(write_rel, updated).unwrap();

        let spurious = rx.recv_timeout(Duration::from_millis(450));
        assert!(
            spurious.is_err(),
            "expected case-insensitive self-write suppression on Windows, got {:?}",
            spurious.ok()
        );

        let external = "# External Edit\n";
        let external_hash = sha256_hex(external.as_bytes());
        std::fs::write(vault.root().join("Notes").join("Todo.md"), external).unwrap();

        let ev = rx
            .recv_timeout(Duration::from_secs(3))
            .expect("expected external Modified event");
        assert_eq!(
            ev,
            VaultWatchEvent::Modified {
                rel_path: "Notes/Todo.md".to_string(),
                hash: external_hash,
            }
        );
    }
}
