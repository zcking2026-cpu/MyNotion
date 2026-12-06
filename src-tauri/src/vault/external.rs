use crate::app_paths::{canonical_vault_key, sha256_hex, strip_windows_verbatim, AppPaths};
use crate::index::VaultDb;
use crate::vault::fs::{
    is_allowed_asset_extension, is_markdown_filename, metadata_mtime_ms, VaultError, VaultFs,
};
use crate::vault::parser::{
    detect_opening_fence, extract_note_meta, is_closing_fence, mask_inline_code_spans,
    parse_yaml_frontmatter_to_json, patch_yaml_frontmatter, split_frontmatter,
};
use crate::vault::watcher::SelfWriteTracker;
use notify::event::{ModifyKind, RenameMode};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs::{File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, LazyLock, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use uuid::Uuid;

pub const MAX_EXTERNAL_MD_BYTES: usize = 10 * 1024 * 1024;

pub const ALLOWED_EXTERNAL_IMAGE_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp",
];

const WATCH_DEBOUNCE_WINDOW: Duration = Duration::from_millis(120);
const MAX_WATCH_RETRY_ATTEMPTS: u8 = 8;

static EXTERNAL_TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

static HTML_TAG_SRC_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)(^|[\s])(src\s*=\s*)(?:"([^"]*)"|'([^']*)')"#).expect("valid src regex")
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MarkdownOpenTarget {
    VaultNote {
        vault_hash: String,
        rel_path: String,
        fallback_external_id: String,
    },
    ExternalFile {
        external_id: String,
        abs_path: String,
        file_name: String,
        content: String,
        hash: String,
        mtime_ms: i64,
    },
    ExternalFocus {
        external_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingOpenEnvelope {
    pub request_id: u64,
    pub targets: Vec<MarkdownOpenTarget>,
    #[serde(default)]
    pub notices: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IngestMarkdownReport {
    pub targets: Vec<MarkdownOpenTarget>,
    pub notices: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RegisterOpenListenerResult {
    pub accepted: bool,
    pub listener_id: u64,
    pub pending: Vec<PendingOpenEnvelope>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExternalMarkdownFile {
    pub external_id: String,
    pub abs_path: String,
    pub file_name: String,
    pub content: String,
    pub hash: String,
    pub mtime_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ExternalWriteMode {
    Normal { expected_hash: String },
    KeepMine { reviewed_disk_hash: String },
    Restore,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ExternalWriteOutcome {
    Saved {
        hash: String,
        mtime_ms: i64,
    },
    Conflict {
        disk_content: String,
        disk_hash: String,
        disk_mtime_ms: i64,
    },
    DeletedOnDisk,
    RestoreUnavailable {
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ExternalWatchEvent {
    Modified { external_id: String, hash: String },
    Removed { external_id: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VaultPromotionCandidate {
    pub external_id: String,
    pub rel_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VaultPromotionList {
    pub vault_hash: String,
    pub candidates: Vec<VaultPromotionCandidate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImportedExternalNote {
    pub vault_hash: String,
    pub rel_path: String,
    pub imported_assets: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MdDragState {
    pub dragging: bool,
    pub count: usize,
}

/// Lock-coherent, StrictMode-safe open-request delivery buffer shared across cold start,
/// single-instance handoff, and native window drag-drop.
#[derive(Debug, Default)]
pub struct OpenDeliveryState {
    highest_seen_gen: u64,
    active_listener_id: Option<u64>,
    next_request_id: u64,
    pending: Vec<PendingOpenEnvelope>,
}

impl OpenDeliveryState {
    /// Queue a non-empty batch of open targets and report `(envelope, should_emit_live)`.
    pub fn enqueue(
        &mut self,
        targets: Vec<MarkdownOpenTarget>,
    ) -> Option<(PendingOpenEnvelope, bool)> {
        self.enqueue_with_notices(targets, Vec::new())
    }

    /// Queue a batch of open targets and/or user-facing notices and report
    /// `(envelope, should_emit_live)`. Retains notices-only envelopes in `pending` until
    /// a listener registers and acknowledges them.
    pub fn enqueue_with_notices(
        &mut self,
        targets: Vec<MarkdownOpenTarget>,
        notices: Vec<String>,
    ) -> Option<(PendingOpenEnvelope, bool)> {
        if targets.is_empty() && notices.is_empty() {
            return None;
        }
        self.next_request_id += 1;
        let envelope = PendingOpenEnvelope {
            request_id: self.next_request_id,
            targets,
            notices,
        };
        self.pending.push(envelope.clone());
        let should_emit = self.active_listener_id.is_some();
        Some((envelope, should_emit))
    }

    /// Register a frontend open listener generation, rejecting delayed/stale generations
    /// and replaying all unacknowledged envelopes non-destructively.
    pub fn register_listener(&mut self, subscription_gen: u64) -> RegisterOpenListenerResult {
        if subscription_gen == 0 || subscription_gen <= self.highest_seen_gen {
            return RegisterOpenListenerResult {
                accepted: false,
                listener_id: subscription_gen,
                pending: Vec::new(),
            };
        }
        self.highest_seen_gen = subscription_gen;
        self.active_listener_id = Some(subscription_gen);
        RegisterOpenListenerResult {
            accepted: true,
            listener_id: subscription_gen,
            pending: self.pending.clone(),
        }
    }

    /// Remove acknowledged envelopes iff `listener_id` is still the active listener.
    pub fn ack_requests(&mut self, listener_id: u64, request_ids: &[u64]) {
        if self.active_listener_id == Some(listener_id) && !request_ids.is_empty() {
            self.pending
                .retain(|env| !request_ids.contains(&env.request_id));
        }
    }

    /// Unregister a listener generation without allowing stale cleanup to displace a newer mount.
    pub fn unregister_listener(&mut self, subscription_gen: u64) {
        self.highest_seen_gen = self.highest_seen_gen.max(subscription_gen);
        if self.active_listener_id == Some(subscription_gen) {
            self.active_listener_id = None;
        }
    }
}

#[derive(Debug, Clone)]
pub struct ExternalFileGrant {
    pub id: String,
    pub canonical_path: PathBuf,
    pub canonical_key: String,
    pub display_name: String,
    pub parent_dir: PathBuf,
    pub write_lock: Arc<Mutex<()>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedExternalFile {
    pub content: String,
    pub hash: String,
    pub mtime_ms: i64,
}

#[derive(Debug)]
pub struct ValidatedExternalMedia {
    pub file: File,
    pub final_path: PathBuf,
    pub clean_ext: String,
}

/// Return `true` if `path` has a `.md` or `.markdown` extension (case-insensitive).
pub fn is_external_markdown_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown"))
}

/// Assert that a canonicalized OS target path itself carries a `.md` or `.markdown` extension,
/// rejecting `.md` aliases/symlinks that resolve to non-Markdown targets.
pub fn validate_canonical_markdown_path(canonical_path: &Path) -> Result<(), VaultError> {
    if !is_external_markdown_extension(canonical_path) {
        return Err(VaultError::InvalidPath(format!(
            "canonical markdown target does not have a .md or .markdown extension: {}",
            canonical_path.display()
        )));
    }
    Ok(())
}

/// Return `true` if `path` has a safe raster image extension allowed for drag-drop media intake.
pub fn is_safe_raster_image_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            let lower = ext.trim().to_ascii_lowercase();
            ALLOWED_EXTERNAL_IMAGE_EXTENSIONS.contains(&lower.as_str())
        })
}

/// Returns `Some(norm_rel_path)` iff `canonical_path` is strictly inside `vault_root`,
/// has `.md` extension (case-insensitive, matching `VaultFs::is_markdown_filename`),
/// contains no hidden `.` path segments, and is not inside root `assets/` (case-insensitive).
pub fn classify_vault_eligible_path(vault_root: &Path, canonical_path: &Path) -> Option<String> {
    let clean_root = strip_windows_verbatim(vault_root);
    let clean_path = strip_windows_verbatim(canonical_path);
    let rel = strip_root_prefix(&clean_root, &clean_path)?;

    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_str()?;
                if s.is_empty() || s.starts_with('.') {
                    return None;
                }
                parts.push(s);
            }
            _ => return None,
        }
    }

    if parts.is_empty() || parts[0].eq_ignore_ascii_case("assets") {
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

#[cfg(windows)]
fn final_path_from_handle(file: &File) -> Result<PathBuf, VaultError> {
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFinalPathNameByHandleW, FILE_NAME_NORMALIZED, VOLUME_NAME_DOS,
    };

    let raw_handle = file.as_raw_handle();
    let flags = FILE_NAME_NORMALIZED | VOLUME_NAME_DOS;
    let mut buf = vec![0u16; 512];

    loop {
        // SAFETY: `raw_handle` is a valid open Windows handle owned by `file` for this call,
        // and `buf` provides `buf.len()` writable UTF-16 code units.
        let len = unsafe {
            GetFinalPathNameByHandleW(raw_handle, buf.as_mut_ptr(), buf.len() as u32, flags)
        };
        if len == 0 {
            return Err(VaultError::Io(std::io::Error::last_os_error()));
        }
        let needed = len as usize;
        if needed < buf.len() {
            let os = OsString::from_wide(&buf[..needed]);
            return Ok(strip_windows_verbatim(&PathBuf::from(os)));
        }
        buf.resize(needed + 1, 0);
    }
}

#[cfg(windows)]
fn open_dir_handle_for_validation(dir: &Path) -> Result<File, VaultError> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS;

    OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(dir)
        .map_err(|err| {
            if err.kind() == ErrorKind::NotFound {
                VaultError::NotFound(dir.display().to_string())
            } else {
                VaultError::Io(err)
            }
        })
}

#[cfg(not(windows))]
fn open_dir_handle_for_validation(dir: &Path) -> Result<File, VaultError> {
    OpenOptions::new().read(true).open(dir).map_err(|err| {
        if err.kind() == ErrorKind::NotFound {
            VaultError::NotFound(dir.display().to_string())
        } else {
            VaultError::Io(err)
        }
    })
}

fn verify_exact_handle_path(
    file: &File,
    file_meta: &std::fs::Metadata,
    expected_canonical: &Path,
) -> Result<(), VaultError> {
    #[cfg(windows)]
    {
        let _ = file_meta;
        let final_path = final_path_from_handle(file)?;
        if canonical_vault_key(&final_path) != canonical_vault_key(expected_canonical) {
            return Err(VaultError::PathEscape(format!(
                "opened handle resolved to '{}' instead of granted '{}'",
                final_path.display(),
                expected_canonical.display()
            )));
        }
        Ok(())
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let _ = file;
        let sym_meta = std::fs::symlink_metadata(expected_canonical)?;
        if sym_meta.file_type().is_symlink() {
            return Err(VaultError::PathEscape(format!(
                "granted target '{}' was replaced by a symlink",
                expected_canonical.display()
            )));
        }
        if file_meta.dev() != sym_meta.dev() || file_meta.ino() != sym_meta.ino() {
            return Err(VaultError::PathEscape(format!(
                "opened handle identity mismatch for '{}'",
                expected_canonical.display()
            )));
        }
        let canon = strip_windows_verbatim(&std::fs::canonicalize(expected_canonical)?);
        if canon != expected_canonical {
            return Err(VaultError::PathEscape(format!(
                "canonical path mismatch for '{}'",
                expected_canonical.display()
            )));
        }
        Ok(())
    }
}

/// Validate that `parent_dir` opens as a directory handle whose resolved OS final path
/// still matches `parent_dir` (blocking deleted or symlink/junction-retargeted directories).
pub fn validate_parent_dir_handle(parent_dir: &Path) -> Result<(), VaultError> {
    let dir_handle = open_dir_handle_for_validation(parent_dir)?;
    let meta = dir_handle.metadata()?;
    if !meta.is_dir() {
        return Err(VaultError::InvalidPath(format!(
            "parent path is not a directory: {}",
            parent_dir.display()
        )));
    }
    verify_exact_handle_path(&dir_handle, &meta, parent_dir)
}

/// Open, handle-validate, bound-read (`<= MAX_EXTERNAL_MD_BYTES`), and UTF-8 validate
/// a granted external Markdown file using a single opened OS `File` handle (`INV-3`).
pub fn open_validated_external_file(
    grant: &ExternalFileGrant,
) -> Result<ValidatedExternalFile, VaultError> {
    let file = OpenOptions::new()
        .read(true)
        .open(&grant.canonical_path)
        .map_err(|err| {
            if err.kind() == ErrorKind::NotFound {
                VaultError::NotFound(grant.canonical_path.display().to_string())
            } else {
                VaultError::Io(err)
            }
        })?;

    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(VaultError::InvalidPath(format!(
            "external markdown target is not a regular file: {}",
            grant.canonical_path.display()
        )));
    }
    if meta.len() > MAX_EXTERNAL_MD_BYTES as u64 {
        return Err(VaultError::InvalidPath(format!(
            "external markdown file '{}' exceeds {} MiB limit",
            grant.display_name,
            MAX_EXTERNAL_MD_BYTES / (1024 * 1024)
        )));
    }

    verify_exact_handle_path(&file, &meta, &grant.canonical_path)?;

    let mut limited = (&file).take((MAX_EXTERNAL_MD_BYTES + 1) as u64);
    let mut bytes = Vec::with_capacity((meta.len() as usize).min(MAX_EXTERNAL_MD_BYTES));
    limited.read_to_end(&mut bytes)?;
    if bytes.len() > MAX_EXTERNAL_MD_BYTES {
        return Err(VaultError::InvalidPath(format!(
            "external markdown file '{}' exceeds {} MiB limit",
            grant.display_name,
            MAX_EXTERNAL_MD_BYTES / (1024 * 1024)
        )));
    }

    let content = String::from_utf8(bytes).map_err(|err| {
        VaultError::InvalidPath(format!(
            "external markdown file '{}' is not valid UTF-8: {err}",
            grant.display_name
        ))
    })?;
    let hash = sha256_hex(content.as_bytes());
    let mtime_ms = metadata_mtime_ms(&meta);

    Ok(ValidatedExternalFile {
        content,
        hash,
        mtime_ms,
    })
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_decode_utf8(input: &str) -> Result<String, VaultError> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).map_err(|err| {
        VaultError::InvalidPath(format!(
            "invalid UTF-8 in percent-encoded media reference: {err}"
        ))
    })
}

fn parse_safe_relative_media_segments(rel_src: &str) -> Result<(Vec<String>, String), VaultError> {
    let raw_trimmed = rel_src.trim();
    if raw_trimmed.is_empty()
        || raw_trimmed.chars().any(|c| c.is_control() || c == '\0')
        || raw_trimmed.starts_with("//")
        || raw_trimmed.starts_with('/')
        || raw_trimmed.starts_with('\\')
        || raw_trimmed.contains(':')
    {
        return Err(VaultError::InvalidPath(format!(
            "disallowed external media reference: {rel_src}"
        )));
    }

    let decoded = percent_decode_utf8(raw_trimmed)?;
    let trimmed = decoded.trim();
    if trimmed.is_empty()
        || trimmed.chars().any(|c| c.is_control() || c == '\0')
        || trimmed.starts_with("//")
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || trimmed.contains(':')
    {
        return Err(VaultError::InvalidPath(format!(
            "disallowed external media reference: {rel_src}"
        )));
    }

    let normalized = trimmed.replace('\\', "/");
    let mut segments = Vec::new();
    for seg in normalized.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." || seg.contains(':') {
            return Err(VaultError::PathEscape(rel_src.to_string()));
        }
        segments.push(seg.to_string());
    }

    let Some(last) = segments.last() else {
        return Err(VaultError::InvalidPath(format!(
            "empty external media path: {rel_src}"
        )));
    };
    let clean_ext = Path::new(last)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.trim().to_ascii_lowercase())
        .filter(|e| is_allowed_asset_extension(e))
        .ok_or_else(|| {
            VaultError::InvalidPath(format!("unsupported external media extension: {rel_src}"))
        })?;

    Ok((segments, clean_ext))
}

fn resolve_media_handle_final_path(
    file: &File,
    candidate_path: &Path,
) -> Result<PathBuf, VaultError> {
    #[cfg(windows)]
    {
        let _ = candidate_path;
        final_path_from_handle(file)
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let file_meta = file.metadata()?;
        let canon = strip_windows_verbatim(&std::fs::canonicalize(candidate_path)?);
        let canon_meta = std::fs::metadata(&canon)?;
        if file_meta.dev() != canon_meta.dev() || file_meta.ino() != canon_meta.ino() {
            return Err(VaultError::PathEscape(format!(
                "media handle identity changed for '{}'",
                candidate_path.display()
            )));
        }
        Ok(canon)
    }
}

fn validate_opened_media_final_path(
    parent_dir: &Path,
    file_meta: &std::fs::Metadata,
    final_path: &Path,
    rel_src: &str,
) -> Result<String, VaultError> {
    if !file_meta.is_file() {
        return Err(VaultError::InvalidPath(format!(
            "external media target is not a regular file: {rel_src}"
        )));
    }

    let clean_parent = strip_windows_verbatim(parent_dir);
    let clean_final = strip_windows_verbatim(final_path);
    let Some(rel_under_parent) = strip_root_prefix(&clean_parent, &clean_final) else {
        return Err(VaultError::PathEscape(format!(
            "external media target escapes granted parent directory: {rel_src}"
        )));
    };
    if rel_under_parent.as_os_str().is_empty() {
        return Err(VaultError::PathEscape(rel_src.to_string()));
    }

    clean_final
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.trim().to_ascii_lowercase())
        .filter(|e| is_allowed_asset_extension(e))
        .ok_or_else(|| {
            VaultError::InvalidPath(format!(
                "resolved media target has unsupported extension: {}",
                clean_final.display()
            ))
        })
}

/// Shared handle-bound validator for relative media referenced from a granted external `.md` file
/// (`INV-3`). Decodes safe percent-encoding (`./img%201.png`), blocks `..` / absolute / URI schemes /
/// disallowed extensions on BOTH `rel_src` and the opened handle's resolved final path, and verifies
/// containment strictly under `parent_dir`.
pub fn validate_and_open_external_media(
    parent_dir: &Path,
    rel_src: &str,
) -> Result<ValidatedExternalMedia, VaultError> {
    let (segments, _) = parse_safe_relative_media_segments(rel_src)?;
    validate_parent_dir_handle(parent_dir)?;

    let mut candidate = parent_dir.to_path_buf();
    for seg in &segments {
        candidate.push(seg);
    }

    let file = OpenOptions::new().read(true).open(&candidate).map_err(|err| {
        if err.kind() == ErrorKind::NotFound {
            VaultError::NotFound(rel_src.to_string())
        } else {
            VaultError::Io(err)
        }
    })?;

    let meta = file.metadata()?;
    let final_path = resolve_media_handle_final_path(&file, &candidate)?;
    let clean_ext = validate_opened_media_final_path(parent_dir, &meta, &final_path, rel_src)?;

    Ok(ValidatedExternalMedia {
        file,
        final_path,
        clean_ext,
    })
}

#[derive(Clone)]
struct GrantRecord {
    grant: Arc<ExternalFileGrant>,
    active: bool,
    watched: bool,
}

#[derive(Default)]
struct RegistryInner {
    by_id: HashMap<String, GrantRecord>,
    by_canonical_key: HashMap<String, String>,
}

pub type ExternalWatchCallback = Arc<dyn Fn(ExternalWatchEvent) + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PendingExtOp {
    Modified,
    Removed,
}

enum ExtWatcherMsg {
    Notify(notify::Result<Event>),
    Stop,
}

#[derive(Default)]
struct WatcherSlot {
    watcher: Option<RecommendedWatcher>,
    watched_dirs: HashMap<String, PathBuf>,
    control_tx: Option<mpsc::Sender<ExtWatcherMsg>>,
    worker: Option<JoinHandle<()>>,
}

impl Drop for WatcherSlot {
    fn drop(&mut self) {
        if let Some(tx) = self.control_tx.take() {
            let _ = tx.send(ExtWatcherMsg::Stop);
        }
        self.watcher.take();
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

/// Process-lifetime registry of OS-granted standalone external Markdown files,
/// paired with a parent-directory-deduplicated non-recursive watcher and self-write tracker.
pub struct ExternalFileRegistry {
    grants: Arc<Mutex<RegistryInner>>,
    self_writes: Arc<SelfWriteTracker>,
    event_handler: Arc<Mutex<Option<ExternalWatchCallback>>>,
    watcher: Mutex<WatcherSlot>,
}

impl Default for ExternalFileRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl ExternalFileRegistry {
    pub fn new() -> Self {
        Self {
            grants: Arc::new(Mutex::new(RegistryInner::default())),
            self_writes: Arc::new(SelfWriteTracker::default()),
            event_handler: Arc::new(Mutex::new(None)),
            watcher: Mutex::new(WatcherSlot::default()),
        }
    }

    pub fn set_event_handler(&self, handler: ExternalWatchCallback) {
        let mut guard = self.event_handler.lock().unwrap_or_else(|p| p.into_inner());
        *guard = Some(handler);
    }

    fn build_grant(canonical_path: &Path) -> Result<Arc<ExternalFileGrant>, VaultError> {
        let clean = strip_windows_verbatim(canonical_path);
        validate_canonical_markdown_path(&clean)?;
        let parent_dir = clean
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .ok_or_else(|| {
                VaultError::InvalidPath(format!(
                    "external markdown path has no parent directory: {}",
                    clean.display()
                ))
            })?
            .to_path_buf();
        let display_name = clean
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                VaultError::InvalidPath(format!(
                    "external markdown path has invalid file name: {}",
                    clean.display()
                ))
            })?
            .to_string();
        let canonical_key = canonical_vault_key(&clean);
        Ok(Arc::new(ExternalFileGrant {
            id: Uuid::new_v4().to_string(),
            canonical_path: clean,
            canonical_key,
            display_name,
            parent_dir,
            write_lock: Arc::new(Mutex::new(())),
        }))
    }

    /// Register (or reuse) an active watched grant for `canonical_path`.
    pub fn register_or_get_active(
        &self,
        canonical_path: &Path,
    ) -> Result<Arc<ExternalFileGrant>, VaultError> {
        self.register_or_get_active_with_created(canonical_path)
            .map(|(grant, _)| grant)
    }

    fn register_or_get_active_with_created(
        &self,
        canonical_path: &Path,
    ) -> Result<(Arc<ExternalFileGrant>, bool), VaultError> {
        let clean = strip_windows_verbatim(canonical_path);
        validate_canonical_markdown_path(&clean)?;
        let key = canonical_vault_key(&clean);

        let mut inner = self.grants.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(existing_id) = inner.by_canonical_key.get(&key).cloned() {
            if let Some(rec) = inner.by_id.get_mut(&existing_id) {
                rec.active = true;
                let need_sync = !rec.watched;
                rec.watched = true;
                let grant = rec.grant.clone();
                if need_sync {
                    self.sync_watched_dirs_locked(&inner)?;
                }
                return Ok((grant, false));
            }
        }

        let grant = Self::build_grant(&clean)?;
        inner.by_canonical_key.insert(key, grant.id.clone());
        inner.by_id.insert(
            grant.id.clone(),
            GrantRecord {
                grant: grant.clone(),
                active: true,
                watched: true,
            },
        );
        self.sync_watched_dirs_locked(&inner)?;
        Ok((grant, true))
    }

    /// Mint a dormant fallback grant for a `VaultNote` delivery (not active/watched until
    /// `read_external_markdown` promotes it on fallback).
    pub fn register_fallback(
        &self,
        canonical_path: &Path,
    ) -> Result<Arc<ExternalFileGrant>, VaultError> {
        let grant = Self::build_grant(canonical_path)?;
        let mut inner = self.grants.lock().unwrap_or_else(|p| p.into_inner());
        inner.by_id.insert(
            grant.id.clone(),
            GrantRecord {
                grant: grant.clone(),
                active: false,
                watched: false,
            },
        );
        Ok(grant)
    }

    /// Look up an already-active external grant for `canonical_path` without creating one.
    pub fn find_active_by_canonical_path(
        &self,
        canonical_path: &Path,
    ) -> Option<Arc<ExternalFileGrant>> {
        let clean = strip_windows_verbatim(canonical_path);
        if !is_external_markdown_extension(&clean) {
            return None;
        }
        let key = canonical_vault_key(&clean);
        let inner = self.grants.lock().unwrap_or_else(|p| p.into_inner());
        let id = inner.by_canonical_key.get(&key)?;
        inner
            .by_id
            .get(id)
            .filter(|rec| rec.active)
            .map(|rec| rec.grant.clone())
    }

    /// Look up any grant (active or fallback) by `external_id`.
    pub fn get_grant(&self, external_id: &str) -> Result<Arc<ExternalFileGrant>, VaultError> {
        let inner = self.grants.lock().unwrap_or_else(|p| p.into_inner());
        inner
            .by_id
            .get(external_id)
            .map(|rec| rec.grant.clone())
            .ok_or_else(|| {
                VaultError::InvalidPath(format!("unknown or revoked external file id: {external_id}"))
            })
    }

    /// Promote a grant (including fallback grants) to active + watched and ensure its parent dir
    /// is monitored by the external watcher, coalescing onto any pre-existing active owner for the
    /// same canonical file so `list_promotion_candidates` never contains duplicates.
    pub fn activate_and_watch_grant(
        &self,
        external_id: &str,
    ) -> Result<Arc<ExternalFileGrant>, VaultError> {
        let mut inner = self.grants.lock().unwrap_or_else(|p| p.into_inner());
        let key = inner
            .by_id
            .get(external_id)
            .map(|rec| rec.grant.canonical_key.clone())
            .ok_or_else(|| {
                VaultError::InvalidPath(format!("unknown or revoked external file id: {external_id}"))
            })?;

        if let Some(existing_id) = inner.by_canonical_key.get(&key).cloned() {
            if existing_id != external_id {
                if let Some(existing_rec) = inner.by_id.get_mut(&existing_id) {
                    if existing_rec.active {
                        let need_sync = !existing_rec.watched;
                        existing_rec.watched = true;
                        let existing_grant = existing_rec.grant.clone();
                        let retired = inner.by_id.remove(external_id);
                        if need_sync || retired.is_some_and(|r| r.watched) {
                            self.sync_watched_dirs_locked(&inner)?;
                        }
                        return Ok(existing_grant);
                    }
                }
            }
        }

        let (grant, need_sync) = {
            let rec = inner.by_id.get_mut(external_id).expect("checked above");
            rec.active = true;
            let need_sync = !rec.watched;
            rec.watched = true;
            (rec.grant.clone(), need_sync)
        };
        inner.by_canonical_key.insert(key, grant.id.clone());
        if need_sync {
            self.sync_watched_dirs_locked(&inner)?;
        }
        Ok(grant)
    }

    /// Revoke a grant by `external_id` and unwatch its parent directory if no remaining grants share it.
    pub fn revoke_grant(&self, external_id: &str) -> bool {
        let mut inner = self.grants.lock().unwrap_or_else(|p| p.into_inner());
        let Some(removed) = inner.by_id.remove(external_id) else {
            return false;
        };
        if inner
            .by_canonical_key
            .get(&removed.grant.canonical_key)
            .is_some_and(|id| id == external_id)
        {
            inner.by_canonical_key.remove(&removed.grant.canonical_key);
            let alt_id_opt = inner
                .by_id
                .iter()
                .find(|(_, rec)| rec.active && rec.grant.canonical_key == removed.grant.canonical_key)
                .map(|(alt_id, _)| alt_id.clone());
            if let Some(alt_id) = alt_id_opt {
                inner
                    .by_canonical_key
                    .insert(removed.grant.canonical_key.clone(), alt_id);
            }
        }
        if removed.watched {
            let _ = self.sync_watched_dirs_locked(&inner);
        }
        true
    }

    /// List open active external grants eligible for promotion into `vault_root` WITHOUT revoking them.
    pub fn list_promotion_candidates(
        &self,
        vault_root: &Path,
        vault_hash: &str,
    ) -> VaultPromotionList {
        let inner = self.grants.lock().unwrap_or_else(|p| p.into_inner());
        let mut candidates: Vec<VaultPromotionCandidate> = inner
            .by_id
            .values()
            .filter(|rec| rec.active)
            .filter_map(|rec| {
                classify_vault_eligible_path(vault_root, &rec.grant.canonical_path).map(|rel_path| {
                    VaultPromotionCandidate {
                        external_id: rec.grant.id.clone(),
                        rel_path,
                    }
                })
            })
            .collect();
        candidates.sort_by(|a, b| a.rel_path.cmp(&b.rel_path).then(a.external_id.cmp(&b.external_id)));
        VaultPromotionList {
            vault_hash: vault_hash.to_string(),
            candidates,
        }
    }

    /// Ensure the grant is active/watched, acquire its `write_lock`, and read via handle-bound validation.
    pub fn read_external_markdown(
        &self,
        external_id: &str,
    ) -> Result<ExternalMarkdownFile, VaultError> {
        let grant = self.activate_and_watch_grant(external_id)?;
        let _guard = grant.write_lock.lock().unwrap_or_else(|p| p.into_inner());
        let validated = open_validated_external_file(&grant)?;
        Ok(ExternalMarkdownFile {
            external_id: grant.id.clone(),
            abs_path: grant.canonical_path.to_string_lossy().to_string(),
            file_name: grant.display_name.clone(),
            content: validated.content,
            hash: validated.hash,
            mtime_ms: validated.mtime_ms,
        })
    }

    /// Write external Markdown content in-place under explicit `ExternalWriteMode` semantics (`F-005`, `F-007`).
    pub fn write_external_markdown(
        &self,
        external_id: &str,
        content: &str,
        mode: ExternalWriteMode,
    ) -> Result<ExternalWriteOutcome, VaultError> {
        self.write_external_markdown_with_linker(external_id, content, mode, |src, dst| {
            std::fs::hard_link(src, dst)
        })
    }

    pub(crate) fn write_external_markdown_with_linker<L>(
        &self,
        external_id: &str,
        content: &str,
        mode: ExternalWriteMode,
        hard_link_fn: L,
    ) -> Result<ExternalWriteOutcome, VaultError>
    where
        L: FnOnce(&Path, &Path) -> std::io::Result<()>,
    {
        if content.len() > MAX_EXTERNAL_MD_BYTES {
            return Err(VaultError::InvalidPath(format!(
                "content exceeds maximum external markdown size of {} bytes",
                MAX_EXTERNAL_MD_BYTES
            )));
        }

        let grant = self.get_grant(external_id)?;
        let _guard = grant.write_lock.lock().unwrap_or_else(|p| p.into_inner());
        // Re-check grant wasn't revoked while waiting on lock.
        let _ = self.get_grant(external_id)?;

        validate_parent_dir_handle(&grant.parent_dir)?;

        // Stage and fsync sibling temp file inside the validated parent directory.
        let seq = EXTERNAL_TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let tmp_path = grant
            .parent_dir
            .join(format!(".mynotion-ext-tmp-{}-{seq}.tmp", std::process::id()));
        let mut tmp_guard = TempFileGuard::new(tmp_path.clone());

        {
            let mut tmp_file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp_path)?;
            tmp_file.write_all(content.as_bytes())?;
            tmp_file.sync_all()?;
        }

        let new_hash = sha256_hex(content.as_bytes());

        match mode {
            ExternalWriteMode::Normal { expected_hash }
            | ExternalWriteMode::KeepMine {
                reviewed_disk_hash: expected_hash,
            } => {
                for attempt in 0..4 {
                    validate_parent_dir_handle(&grant.parent_dir)?;
                    match open_validated_external_file(&grant) {
                        Ok(live) => {
                            if live.hash != expected_hash {
                                return Ok(ExternalWriteOutcome::Conflict {
                                    disk_content: live.content,
                                    disk_hash: live.hash,
                                    disk_mtime_ms: live.mtime_ms,
                                });
                            }
                        }
                        Err(VaultError::NotFound(_)) => {
                            return Ok(ExternalWriteOutcome::DeletedOnDisk);
                        }
                        Err(err) => return Err(err),
                    }

                    self.self_writes.record(&grant.id, &new_hash);
                    match std::fs::rename(&tmp_path, &grant.canonical_path) {
                        Ok(()) => {
                            tmp_guard.disarm();
                            let meta = std::fs::metadata(&grant.canonical_path)?;
                            return Ok(ExternalWriteOutcome::Saved {
                                hash: new_hash,
                                mtime_ms: metadata_mtime_ms(&meta),
                            });
                        }
                        Err(err)
                            if cfg!(windows)
                                && err.kind() == ErrorKind::PermissionDenied
                                && attempt < 3 =>
                        {
                            std::thread::sleep(Duration::from_millis(15));
                        }
                        Err(err) => return Err(VaultError::Io(err)),
                    }
                }
                Err(VaultError::Io(std::io::Error::new(
                    ErrorKind::PermissionDenied,
                    "failed to atomically replace external markdown file",
                )))
            }
            ExternalWriteMode::Restore => {
                validate_parent_dir_handle(&grant.parent_dir)?;
                self.self_writes.record(&grant.id, &new_hash);

                match hard_link_fn(&tmp_path, &grant.canonical_path) {
                    Ok(()) => {
                        let _ = std::fs::remove_file(&tmp_path);
                        tmp_guard.disarm();
                        let meta = std::fs::metadata(&grant.canonical_path)?;
                        Ok(ExternalWriteOutcome::Saved {
                            hash: new_hash,
                            mtime_ms: metadata_mtime_ms(&meta),
                        })
                    }
                    Err(err) if err.kind() == ErrorKind::AlreadyExists => {
                        match open_validated_external_file(&grant) {
                            Ok(live) => Ok(ExternalWriteOutcome::Conflict {
                                disk_content: live.content,
                                disk_hash: live.hash,
                                disk_mtime_ms: live.mtime_ms,
                            }),
                            Err(VaultError::NotFound(_)) => {
                                Ok(ExternalWriteOutcome::DeletedOnDisk)
                            }
                            Err(e) => Err(e),
                        }
                    }
                    Err(err)
                        if err.kind() == ErrorKind::Unsupported
                            || (cfg!(windows)
                                && matches!(err.raw_os_error(), Some(1) | Some(50))) =>
                    {
                        Ok(ExternalWriteOutcome::RestoreUnavailable {
                            reason: format!(
                                "atomic create-only restore link is unsupported on this filesystem: {err}"
                            ),
                        })
                    }
                    Err(err) => Err(VaultError::Io(err)),
                }
            }
        }
    }

    /// Validate a relative media asset under a granted external file's parent directory and return
    /// its canonical handle-resolved path.
    pub fn resolve_external_media_path(
        &self,
        external_id: &str,
        rel_src: &str,
    ) -> Result<PathBuf, VaultError> {
        let grant = self.get_grant(external_id)?;
        let validated = validate_and_open_external_media(&grant.parent_dir, rel_src)?;
        Ok(validated.final_path)
    }

    /// Import a granted external `.md`/`.markdown` file (or `content_override`) and its safe local
    /// relative media assets into the active Vault without modifying the original external file.
    #[allow(clippy::too_many_arguments)]
    pub fn import_to_vault(
        &self,
        external_id: &str,
        fs: &VaultFs,
        db: &VaultDb,
        vault_self_writes: &SelfWriteTracker,
        expected_vault_hash: &str,
        target_folder_rel: &str,
        content_override: Option<&str>,
    ) -> Result<ImportedExternalNote, VaultError> {
        let actual_vault_hash = AppPaths::vault_hash(fs.root());
        if actual_vault_hash != expected_vault_hash {
            return Err(VaultError::VaultMismatch(format!(
                "expected vault hash '{expected_vault_hash}', active vault is '{actual_vault_hash}'"
            )));
        }

        let grant = self.get_grant(external_id)?;
        let _guard = grant.write_lock.lock().unwrap_or_else(|p| p.into_inner());
        let _ = self.get_grant(external_id)?;

        let source_content = match content_override {
            Some(raw) => {
                if raw.len() > MAX_EXTERNAL_MD_BYTES {
                    return Err(VaultError::InvalidPath(format!(
                        "content_override exceeds maximum external markdown size of {} bytes",
                        MAX_EXTERNAL_MD_BYTES
                    )));
                }
                raw.to_string()
            }
            None => open_validated_external_file(&grant)?.content,
        };

        let raw_stem = Path::new(&grant.display_name)
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("Untitled");
        let dest_rel_path = fs.allocate_unique_note_path(target_folder_rel, raw_stem)?;

        let mut importer = ExternalMediaImporter {
            parent_dir: &grant.parent_dir,
            fs,
            dest_note_rel: &dest_rel_path,
            cached_by_final_key: HashMap::new(),
            imported_assets: Vec::new(),
            seen_assets: HashSet::new(),
        };

        let (fm_raw_opt, _, _) = split_frontmatter(&source_content);
        let rewritten_cover = fm_raw_opt
            .map(parse_yaml_frontmatter_to_json)
            .and_then(|val| {
                val.get("cover")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string)
            })
            .and_then(|cover_str| importer.import_relative(&cover_str));

        let content_with_cover = if let Some(ref new_cover) = rewritten_cover {
            let mut updates = serde_json::Map::new();
            updates.insert(
                "cover".to_string(),
                serde_json::Value::String(new_cover.clone()),
            );
            patch_yaml_frontmatter(&source_content, &updates).unwrap_or(source_content)
        } else {
            source_content
        };

        let rewritten_md = rewrite_external_body_media(&content_with_cover, &mut importer);

        let (published_rel_path, receipt) = fs.create_note_atomic_unique_with_before_link(
            target_folder_rel,
            raw_stem,
            &rewritten_md,
            |candidate_rel, hash| {
                vault_self_writes.record(candidate_rel, hash);
            },
        )?;
        vault_self_writes.record(&published_rel_path, &receipt.hash);
        let meta = extract_note_meta(&published_rel_path, &rewritten_md);
        db.index_note(&meta, &receipt.hash, receipt.mtime_ms)?;

        Ok(ImportedExternalNote {
            vault_hash: actual_vault_hash,
            rel_path: published_rel_path,
            imported_assets: importer.imported_assets,
        })
    }

    pub fn watched_dir_count(&self) -> usize {
        let slot = self.watcher.lock().unwrap_or_else(|p| p.into_inner());
        slot.watched_dirs.len()
    }

    pub fn is_watching_dir(&self, dir: &Path) -> bool {
        let key = canonical_vault_key(dir);
        let slot = self.watcher.lock().unwrap_or_else(|p| p.into_inner());
        slot.watched_dirs.contains_key(&key)
    }

    fn sync_watched_dirs_locked(&self, inner: &RegistryInner) -> Result<(), VaultError> {
        let mut desired: HashMap<String, PathBuf> = HashMap::new();
        for rec in inner.by_id.values() {
            if rec.watched {
                let dir_key = canonical_vault_key(&rec.grant.parent_dir);
                desired
                    .entry(dir_key)
                    .or_insert_with(|| rec.grant.parent_dir.clone());
            }
        }

        let mut slot = self.watcher.lock().unwrap_or_else(|p| p.into_inner());

        if desired.is_empty() {
            let old_dirs: Vec<PathBuf> = slot.watched_dirs.drain().map(|(_, p)| p).collect();
            if let Some(watcher) = slot.watcher.as_mut() {
                for dir in old_dirs {
                    let _ = watcher.unwatch(&dir);
                }
            }
            return Ok(());
        }

        if slot.watcher.is_none() {
            let (tx, rx) = mpsc::channel::<ExtWatcherMsg>();
            let event_tx = tx.clone();
            let watcher = notify::recommended_watcher(move |res| {
                let _ = event_tx.send(ExtWatcherMsg::Notify(res));
            })
            .map_err(|err| VaultError::Watcher(err.to_string()))?;

            let grants_ref = self.grants.clone();
            let self_writes_ref = self.self_writes.clone();
            let handler_ref = self.event_handler.clone();

            let worker = std::thread::Builder::new()
                .name("mynotion-external-watcher".to_string())
                .spawn(move || {
                    run_external_watcher_loop(rx, grants_ref, self_writes_ref, handler_ref);
                })
                .map_err(VaultError::Io)?;

            slot.watcher = Some(watcher);
            slot.control_tx = Some(tx);
            slot.worker = Some(worker);
        }

        let to_remove: Vec<String> = slot
            .watched_dirs
            .keys()
            .filter(|k| !desired.contains_key(*k))
            .cloned()
            .collect();
        let to_add: Vec<(String, PathBuf)> = desired
            .iter()
            .filter(|(k, _)| !slot.watched_dirs.contains_key(*k))
            .map(|(k, p)| (k.clone(), p.clone()))
            .collect();

        let WatcherSlot {
            watcher: ref mut watcher_opt,
            ref mut watched_dirs,
            ..
        } = *slot;
        let watcher = watcher_opt
            .as_mut()
            .expect("external watcher initialized above");

        for key in to_remove {
            if let Some(dir) = watched_dirs.remove(&key) {
                let _ = watcher.unwatch(&dir);
            }
        }
        for (key, dir) in to_add {
            watcher
                .watch(&dir, RecursiveMode::NonRecursive)
                .map_err(|err| VaultError::Watcher(err.to_string()))?;
            watched_dirs.insert(key, dir);
        }

        Ok(())
    }
}

struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

struct IngestGrantRollbackGuard<'a> {
    registry: &'a ExternalFileRegistry,
    minted_ids: Vec<String>,
    armed: bool,
}

impl<'a> IngestGrantRollbackGuard<'a> {
    fn new(registry: &'a ExternalFileRegistry) -> Self {
        Self {
            registry,
            minted_ids: Vec::new(),
            armed: true,
        }
    }

    fn record(&mut self, id: String) {
        self.minted_ids.push(id);
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for IngestGrantRollbackGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            for id in self.minted_ids.drain(..) {
                self.registry.revoke_grant(&id);
            }
        }
    }
}

fn resolve_missing_path_for_active_lookup(path: &Path) -> Option<PathBuf> {
    let mut normalized = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !normalized.pop() {
                    return None;
                }
            }
            other => normalized.push(other.as_os_str()),
        }
    }

    let mut suffix: Vec<OsString> = Vec::new();
    let mut probe = normalized.as_path();
    while !probe.as_os_str().is_empty() {
        if let Ok(canon) = std::fs::canonicalize(probe) {
            let mut full = strip_windows_verbatim(&canon);
            for seg in suffix.into_iter().rev() {
                full.push(seg);
            }
            return Some(full);
        }
        let name = probe.file_name()?.to_os_string();
        suffix.push(name);
        probe = probe.parent()?;
    }
    Some(strip_windows_verbatim(&normalized))
}

fn format_os_open_error_notice(raw: &OsString, err: &VaultError) -> String {
    let label = Path::new(raw)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| Path::new(raw).display().to_string());
    let detail = match err {
        VaultError::InvalidPath(msg) | VaultError::PathEscape(msg) => msg.as_str(),
        VaultError::NotFound(_) => "file not found",
        _ => return format!("Could not open '{label}': {err}"),
    };
    format!("Could not open '{label}': {detail}")
}

enum SingleIngestOutcome {
    Skipped,
    Target {
        target: MarkdownOpenTarget,
        minted_grant_id: Option<String>,
    },
}

fn ingest_single_markdown_path(
    registry: &ExternalFileRegistry,
    active_vault: Option<(&Path, &str)>,
    raw: &OsString,
    base_cwd: Option<&Path>,
    seen_canonical_keys: &mut HashSet<String>,
) -> Result<SingleIngestOutcome, VaultError> {
    let raw_path = PathBuf::from(raw);
    let resolved = if raw_path.is_absolute() {
        raw_path
    } else if let Some(cwd) = base_cwd {
        cwd.join(raw_path)
    } else {
        raw_path
    };

    let looks_like_flag = raw
        .to_str()
        .is_some_and(|s| s.starts_with('-'))
        && !resolved.exists();
    if looks_like_flag {
        return Ok(SingleIngestOutcome::Skipped);
    }

    if !is_external_markdown_extension(&resolved) {
        return Ok(SingleIngestOutcome::Skipped);
    }

    let clean_canon = match std::fs::canonicalize(&resolved) {
        Ok(canon) => {
            let clean = strip_windows_verbatim(&canon);
            validate_canonical_markdown_path(&clean)?;
            clean
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {
            if let Some(candidate) = resolve_missing_path_for_active_lookup(&resolved) {
                if is_external_markdown_extension(&candidate) {
                    if let Some(existing_grant) = registry.find_active_by_canonical_path(&candidate)
                    {
                        if !seen_canonical_keys.insert(existing_grant.canonical_key.clone()) {
                            return Ok(SingleIngestOutcome::Skipped);
                        }
                        return Ok(SingleIngestOutcome::Target {
                            target: MarkdownOpenTarget::ExternalFocus {
                                external_id: existing_grant.id.clone(),
                            },
                            minted_grant_id: None,
                        });
                    }
                }
            }
            return Err(VaultError::NotFound(resolved.display().to_string()));
        }
        Err(err) => return Err(VaultError::Io(err)),
    };

    if let Some(existing_grant) = registry.find_active_by_canonical_path(&clean_canon) {
        if !seen_canonical_keys.insert(existing_grant.canonical_key.clone()) {
            return Ok(SingleIngestOutcome::Skipped);
        }
        return Ok(SingleIngestOutcome::Target {
            target: MarkdownOpenTarget::ExternalFocus {
                external_id: existing_grant.id.clone(),
            },
            minted_grant_id: None,
        });
    }

    let meta = std::fs::metadata(&clean_canon)?;
    if !meta.is_file() {
        return Err(VaultError::InvalidPath(format!(
            "markdown path is not a regular file: {}",
            clean_canon.display()
        )));
    }

    let canon_key = canonical_vault_key(&clean_canon);
    if !seen_canonical_keys.insert(canon_key) {
        return Ok(SingleIngestOutcome::Skipped);
    }

    if let Some((vault_root, vault_hash)) = active_vault {
        if let Some(rel_path) = classify_vault_eligible_path(vault_root, &clean_canon) {
            let fallback = registry.register_fallback(&clean_canon)?;
            return Ok(SingleIngestOutcome::Target {
                target: MarkdownOpenTarget::VaultNote {
                    vault_hash: vault_hash.to_string(),
                    rel_path,
                    fallback_external_id: fallback.id.clone(),
                },
                minted_grant_id: Some(fallback.id.clone()),
            });
        }
    }

    let (grant, created_new) = registry.register_or_get_active_with_created(&clean_canon)?;
    let mut item_rollback = IngestGrantRollbackGuard::new(registry);
    if created_new {
        item_rollback.record(grant.id.clone());
    }
    let file = registry.read_external_markdown(&grant.id)?;
    item_rollback.disarm();
    Ok(SingleIngestOutcome::Target {
        target: MarkdownOpenTarget::ExternalFile {
            external_id: file.external_id,
            abs_path: file.abs_path,
            file_name: file.file_name,
            content: file.content,
            hash: file.hash,
            mtime_ms: file.mtime_ms,
        },
        minted_grant_id: created_new.then(|| grant.id.clone()),
    })
}

/// Resolve and classify OS-supplied Markdown paths (e.g. native file picker paths) against the
/// optional active Vault, rolling back all newly minted grants if any path fails validation.
pub fn ingest_os_markdown_paths(
    registry: &ExternalFileRegistry,
    active_vault: Option<(&Path, &str)>,
    raw_paths: &[OsString],
    base_cwd: Option<&Path>,
) -> Result<Vec<MarkdownOpenTarget>, VaultError> {
    let mut targets = Vec::new();
    let mut seen_canonical_keys = HashSet::new();
    let mut rollback = IngestGrantRollbackGuard::new(registry);

    for raw in raw_paths {
        match ingest_single_markdown_path(
            registry,
            active_vault,
            raw,
            base_cwd,
            &mut seen_canonical_keys,
        )? {
            SingleIngestOutcome::Skipped => {}
            SingleIngestOutcome::Target {
                target,
                minted_grant_id,
            } => {
                if let Some(id) = minted_grant_id {
                    rollback.record(id);
                }
                targets.push(target);
            }
        }
    }

    rollback.disarm();
    Ok(targets)
}

/// Validate each OS-supplied Markdown path individually (CLI args, single-instance handoff,
/// native drag-and-drop): valid files still open while failed paths roll back any partial grants
/// and append clear user-facing error messages to `notices`.
pub fn ingest_os_markdown_paths_with_diagnostics(
    registry: &ExternalFileRegistry,
    active_vault: Option<(&Path, &str)>,
    raw_paths: &[OsString],
    base_cwd: Option<&Path>,
) -> IngestMarkdownReport {
    let mut targets = Vec::new();
    let mut notices = Vec::new();
    let mut seen_canonical_keys = HashSet::new();

    for raw in raw_paths {
        match ingest_single_markdown_path(
            registry,
            active_vault,
            raw,
            base_cwd,
            &mut seen_canonical_keys,
        ) {
            Ok(SingleIngestOutcome::Skipped) => {}
            Ok(SingleIngestOutcome::Target { target, .. }) => {
                targets.push(target);
            }
            Err(err) => {
                notices.push(format_os_open_error_notice(raw, &err));
            }
        }
    }

    IngestMarkdownReport { targets, notices }
}

fn run_external_watcher_loop(
    rx: mpsc::Receiver<ExtWatcherMsg>,
    grants: Arc<Mutex<RegistryInner>>,
    self_writes: Arc<SelfWriteTracker>,
    event_handler: Arc<Mutex<Option<ExternalWatchCallback>>>,
) {
    let mut pending: HashMap<String, (PendingExtOp, Instant, u8)> = HashMap::new();

    loop {
        let msg_res = if pending.is_empty() {
            rx.recv().map_err(|_| RecvTimeoutError::Disconnected)
        } else {
            let next_wait = pending
                .values()
                .map(|(_, at, _)| WATCH_DEBOUNCE_WINDOW.saturating_sub(at.elapsed()))
                .min()
                .unwrap_or(WATCH_DEBOUNCE_WINDOW);
            rx.recv_timeout(next_wait)
        };

        match msg_res {
            Ok(ExtWatcherMsg::Stop) | Err(RecvTimeoutError::Disconnected) => break,
            Ok(ExtWatcherMsg::Notify(Ok(event))) => {
                record_external_notify_event(&grants, event, &mut pending);
            }
            Ok(ExtWatcherMsg::Notify(Err(_))) | Err(RecvTimeoutError::Timeout) => {}
        }

        flush_ready_external_events(&grants, &self_writes, &event_handler, &mut pending);
    }
}

fn record_external_notify_event(
    grants: &Arc<Mutex<RegistryInner>>,
    event: Event,
    pending: &mut HashMap<String, (PendingExtOp, Instant, u8)>,
) {
    let now = Instant::now();
    match event.kind {
        EventKind::Access(_) | EventKind::Other => {}
        EventKind::Modify(ModifyKind::Name(RenameMode::Both)) => {
            if let Some(from) = event.paths.first() {
                insert_external_pending(grants, from, PendingExtOp::Removed, now, pending);
            }
            if let Some(to) = event.paths.get(1) {
                insert_external_pending(grants, to, PendingExtOp::Modified, now, pending);
            }
        }
        EventKind::Modify(ModifyKind::Name(RenameMode::From)) | EventKind::Remove(_) => {
            for p in &event.paths {
                insert_external_pending(grants, p, PendingExtOp::Removed, now, pending);
            }
        }
        EventKind::Modify(ModifyKind::Name(RenameMode::To))
        | EventKind::Create(_)
        | EventKind::Modify(_)
        | EventKind::Any => {
            for p in &event.paths {
                insert_external_pending(grants, p, PendingExtOp::Modified, now, pending);
            }
        }
    }
}

fn insert_external_pending(
    grants: &Arc<Mutex<RegistryInner>>,
    abs_path: &Path,
    op: PendingExtOp,
    now: Instant,
    pending: &mut HashMap<String, (PendingExtOp, Instant, u8)>,
) {
    let clean = strip_windows_verbatim(abs_path);
    let key = canonical_vault_key(&clean);

    let matched_id = {
        let inner = grants.lock().unwrap_or_else(|p| p.into_inner());
        let direct = inner.by_canonical_key.get(&key).cloned();
        let fallback_canon = if direct.is_none() {
            std::fs::canonicalize(&clean)
                .ok()
                .and_then(|c| inner.by_canonical_key.get(&canonical_vault_key(&c)).cloned())
        } else {
            None
        };
        direct
            .or(fallback_canon)
            .filter(|id| inner.by_id.get(id).is_some_and(|rec| rec.watched))
    };

    let Some(external_id) = matched_id else {
        return;
    };

    let merged = match (pending.get(&external_id).map(|(prev, _, _)| *prev), op) {
        (Some(PendingExtOp::Removed), PendingExtOp::Modified) => PendingExtOp::Modified,
        _ => op,
    };
    pending.insert(external_id, (merged, now, 0));
}

fn flush_ready_external_events(
    grants: &Arc<Mutex<RegistryInner>>,
    self_writes: &SelfWriteTracker,
    event_handler: &Arc<Mutex<Option<ExternalWatchCallback>>>,
    pending: &mut HashMap<String, (PendingExtOp, Instant, u8)>,
) {
    let ready_ids: Vec<String> = pending
        .iter()
        .filter(|(_, (_, at, _))| at.elapsed() >= WATCH_DEBOUNCE_WINDOW)
        .map(|(id, _)| id.clone())
        .collect();

    for external_id in ready_ids {
        let Some((op, _, retries)) = pending.remove(&external_id) else {
            continue;
        };

        let grant_opt = {
            let inner = grants.lock().unwrap_or_else(|p| p.into_inner());
            inner
                .by_id
                .get(&external_id)
                .filter(|rec| rec.watched)
                .map(|rec| rec.grant.clone())
        };
        let Some(grant) = grant_opt else {
            continue;
        };

        let Ok(_write_guard) = grant.write_lock.try_lock() else {
            if retries < MAX_WATCH_RETRY_ATTEMPTS {
                pending.insert(external_id, (op, Instant::now(), retries + 1));
            }
            continue;
        };

        match open_validated_external_file(&grant) {
            Ok(validated) => {
                if self_writes.is_suppressed(&grant.id, &validated.hash) {
                    continue;
                }
                emit_external_watch_event(
                    event_handler,
                    ExternalWatchEvent::Modified {
                        external_id: grant.id.clone(),
                        hash: validated.hash,
                    },
                );
            }
            Err(VaultError::NotFound(_)) => {
                if op == PendingExtOp::Removed
                    || matches!(
                        std::fs::symlink_metadata(&grant.canonical_path),
                        Err(e) if e.kind() == ErrorKind::NotFound
                    )
                {
                    emit_external_watch_event(
                        event_handler,
                        ExternalWatchEvent::Removed {
                            external_id: grant.id.clone(),
                        },
                    );
                }
            }
            Err(VaultError::Io(err))
                if cfg!(windows)
                    && err.kind() == ErrorKind::PermissionDenied
                    && retries < MAX_WATCH_RETRY_ATTEMPTS =>
            {
                pending.insert(external_id, (op, Instant::now(), retries + 1));
            }
            Err(_) => {}
        }
    }
}

fn emit_external_watch_event(
    event_handler: &Arc<Mutex<Option<ExternalWatchCallback>>>,
    event: ExternalWatchEvent,
) {
    let cb = {
        let guard = event_handler.lock().unwrap_or_else(|p| p.into_inner());
        guard.clone()
    };
    if let Some(cb) = cb {
        cb(event);
    }
}

// ---------------------------------------------------------------------------
// External Markdown Media Scanning & Vault Import Rewriting
// ---------------------------------------------------------------------------

struct ExternalMediaImporter<'a> {
    parent_dir: &'a Path,
    fs: &'a VaultFs,
    dest_note_rel: &'a str,
    cached_by_final_key: HashMap<String, String>,
    imported_assets: Vec<String>,
    seen_assets: HashSet<String>,
}

impl ExternalMediaImporter<'_> {
    fn import_relative(&mut self, raw_ref: &str) -> Option<String> {
        let trimmed = raw_ref.trim();
        let validated = validate_and_open_external_media(self.parent_dir, trimmed).ok()?;
        let final_key = canonical_vault_key(&validated.final_path);
        if let Some(existing_md_rel) = self.cached_by_final_key.get(&final_key) {
            return Some(existing_md_rel.clone());
        }

        let saved = self
            .fs
            .import_opened_asset_file(self.dest_note_rel, validated.file, &validated.clean_ext)
            .ok()?;
        if self.seen_assets.insert(saved.asset_rel_path.clone()) {
            self.imported_assets.push(saved.asset_rel_path.clone());
        }
        self.cached_by_final_key
            .insert(final_key, saved.markdown_rel_path.clone());
        Some(saved.markdown_rel_path)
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

fn rewrite_external_body_media(content: &str, importer: &mut ExternalMediaImporter<'_>) -> String {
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
            let with_md = rewrite_markdown_images_on_line(&chunk, importer);
            let with_html = rewrite_html_media_tags_on_line(&with_md, importer);
            for rewritten_line in with_html.split('\n') {
                out_lines.push(rewritten_line.to_string());
            }
            idx = end_idx + 1;
            continue;
        }

        let with_md = rewrite_markdown_images_on_line(line, importer);
        let with_html = rewrite_html_media_tags_on_line(&with_md, importer);
        out_lines.push(with_html);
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
    let lower_prefix: String = after_lt
        .chars()
        .take(7)
        .collect::<String>()
        .to_ascii_lowercase();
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

fn rewrite_markdown_images_on_line(
    line: &str,
    importer: &mut ExternalMediaImporter<'_>,
) -> String {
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
        out.push_str(&rewrite_markdown_image_inner(inner, importer));
        out.push(')');
        cursor = after_paren + close_offset + 1;
    }

    out.push_str(&line[cursor..]);
    out
}

fn rewrite_markdown_image_inner(
    inner: &str,
    importer: &mut ExternalMediaImporter<'_>,
) -> String {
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

    if let Some(vault_md_rel) = importer.import_relative(raw_url) {
        if angle_wrapped || vault_md_rel.contains(char::is_whitespace) {
            format!("{leading_ws}<{vault_md_rel}>{suffix}")
        } else {
            format!("{leading_ws}{vault_md_rel}{suffix}")
        }
    } else {
        inner.to_string()
    }
}

fn rewrite_html_media_tags_on_line(
    line: &str,
    importer: &mut ExternalMediaImporter<'_>,
) -> String {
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
        out.push_str(&rewrite_single_html_tag_src(raw_tag, masked_tag, importer));
        cursor = tag_end + 1;
    }

    out.push_str(&line[cursor..]);
    out
}

fn rewrite_single_html_tag_src(
    raw_tag: &str,
    masked_tag: &str,
    importer: &mut ExternalMediaImporter<'_>,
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
            importer
                .import_relative(raw_val)
                .map(|vault_md_rel| format!("{lead}{attr_eq}\"{vault_md_rel}\""))
        } else if let Some(sq) = caps.get(4) {
            let raw_val = &raw_tag[sq.range()];
            importer
                .import_relative(raw_val)
                .map(|vault_md_rel| format!("{lead}{attr_eq}'{vault_md_rel}'"))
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app_paths::AppPaths;
    use std::sync::mpsc;
    use std::time::Duration;
    use tempfile::tempdir;

    fn create_dir_junction_or_symlink(link: &Path, target: &Path) {
        #[cfg(windows)]
        {
            let status = std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &link.to_string_lossy(),
                    &target.to_string_lossy(),
                ])
                .output()
                .expect("run mklink /J");
            assert!(
                status.status.success(),
                "mklink /J failed: {}",
                String::from_utf8_lossy(&status.stderr)
            );
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).expect("create dir symlink");
        }
    }

    fn try_create_file_symlink(link: &Path, target: &Path) -> bool {
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_file(target, link).is_ok()
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).is_ok()
        }
    }

    #[test]
    fn test_open_delivery_state_strictmode_ack_replay_and_late_registration_rejection() {
        let mut delivery = OpenDeliveryState::default();

        let target_a = MarkdownOpenTarget::ExternalFile {
            external_id: "ext-1".to_string(),
            abs_path: "D:/docs/readme.md".to_string(),
            file_name: "readme.md".to_string(),
            content: "# Hello".to_string(),
            hash: sha256_hex(b"# Hello"),
            mtime_ms: 100,
        };
        let (env1, should_emit_1) = delivery.enqueue(vec![target_a]).expect("non-empty enqueue");
        assert_eq!(env1.request_id, 1);
        assert!(!should_emit_1);

        let reg1 = delivery.register_listener(1);
        assert!(reg1.accepted);
        assert_eq!(reg1.listener_id, 1);
        assert_eq!(reg1.pending.len(), 1);
        assert_eq!(reg1.pending[0].request_id, 1);

        delivery.unregister_listener(1);

        let reg2 = delivery.register_listener(2);
        assert!(reg2.accepted);
        assert_eq!(reg2.listener_id, 2);
        assert_eq!(reg2.pending.len(), 1);

        let late_reg1 = delivery.register_listener(1);
        assert!(!late_reg1.accepted);
        assert!(late_reg1.pending.is_empty());

        delivery.unregister_listener(1);

        let target_b = MarkdownOpenTarget::VaultNote {
            vault_hash: "vh-1".to_string(),
            rel_path: "note.md".to_string(),
            fallback_external_id: "fb-1".to_string(),
        };
        let (env2, should_emit_2) = delivery.enqueue(vec![target_b]).expect("second enqueue");
        assert_eq!(env2.request_id, 2);
        assert!(should_emit_2);

        delivery.ack_requests(1, &[1, 2]);
        let replay_check = delivery.register_listener(3);
        assert!(replay_check.accepted);
        assert_eq!(replay_check.pending.len(), 2);

        delivery.ack_requests(3, &[1]);
        let reg4 = delivery.register_listener(4);
        assert!(reg4.accepted);
        assert_eq!(reg4.pending.len(), 1);
        assert_eq!(reg4.pending[0].request_id, 2);
    }

    #[test]
    fn test_classify_vault_eligible_path_and_cjk_spaces_intake() {
        let tmp = tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        let outside_dir = tmp.path().join("outside");
        std::fs::create_dir_all(vault_dir.join("notes")).unwrap();
        std::fs::create_dir_all(vault_dir.join("Assets")).unwrap();
        std::fs::create_dir_all(vault_dir.join(".hidden")).unwrap();
        std::fs::create_dir_all(vault_dir.join("Guides").join("assets")).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        let vault = VaultFs::open(vault_dir.clone()).unwrap();
        let vault_hash = AppPaths::vault_hash(vault.root());

        let inside_md = vault.root().join("notes").join("hello.md");
        let inside_markdown = vault.root().join("notes").join("spec.markdown");
        let hidden_md = vault.root().join(".hidden").join("secret.md");
        let root_assets_md = vault.root().join("Assets").join("ignored.md");
        let nested_assets_md = vault.root().join("Guides").join("assets").join("sub.md");

        std::fs::write(&inside_md, "# Inside").unwrap();
        std::fs::write(&inside_markdown, "# Markdown Ext").unwrap();
        std::fs::write(&hidden_md, "# Hidden").unwrap();
        std::fs::write(&root_assets_md, "# Assets").unwrap();
        std::fs::write(&nested_assets_md, "# Nested Assets").unwrap();

        assert_eq!(
            classify_vault_eligible_path(vault.root(), &inside_md),
            Some("notes/hello.md".to_string())
        );
        assert_eq!(
            classify_vault_eligible_path(vault.root(), &inside_markdown),
            None
        );
        assert_eq!(
            classify_vault_eligible_path(vault.root(), &hidden_md),
            None
        );
        assert_eq!(
            classify_vault_eligible_path(vault.root(), &root_assets_md),
            None
        );
        assert_eq!(
            classify_vault_eligible_path(vault.root(), &nested_assets_md),
            Some("Guides/assets/sub.md".to_string())
        );

        let cjk_rel = OsString::from("测试 文档.markdown");
        let cjk_abs = outside_dir.join("测试 文档.markdown");
        std::fs::write(&cjk_abs, "# 测试内容\n").unwrap();

        let registry = ExternalFileRegistry::new();
        let targets = ingest_os_markdown_paths(
            &registry,
            Some((vault.root(), &vault_hash)),
            &[
                OsString::from("--flag-ignored"),
                OsString::from("image.png"),
                cjk_rel,
                OsString::from("./测试 文档.markdown"),
            ],
            Some(&outside_dir),
        )
        .unwrap();

        assert_eq!(targets.len(), 1);
        let first_ext_id = match &targets[0] {
            MarkdownOpenTarget::ExternalFile {
                external_id,
                file_name,
                content,
                ..
            } => {
                assert_eq!(file_name, "测试 文档.markdown");
                assert_eq!(content, "# 测试内容\n");
                external_id.clone()
            }
            other => panic!("expected ExternalFile, got {other:?}"),
        };

        let repeat = ingest_os_markdown_paths(
            &registry,
            Some((vault.root(), &vault_hash)),
            &[cjk_abs.as_os_str().to_os_string()],
            None,
        )
        .unwrap();
        assert_eq!(repeat.len(), 1);
        match &repeat[0] {
            MarkdownOpenTarget::ExternalFocus { external_id } => {
                assert_eq!(external_id, &first_ext_id);
            }
            other => panic!("expected reused ExternalFocus, got {other:?}"),
        }

        let vault_targets = ingest_os_markdown_paths(
            &registry,
            Some((vault.root(), &vault_hash)),
            &[inside_md.as_os_str().to_os_string()],
            None,
        )
        .unwrap();
        assert_eq!(vault_targets.len(), 1);
        let fallback_id = match &vault_targets[0] {
            MarkdownOpenTarget::VaultNote {
                rel_path,
                fallback_external_id,
                ..
            } => {
                assert_eq!(rel_path, "notes/hello.md");
                fallback_external_id.clone()
            }
            other => panic!("expected VaultNote, got {other:?}"),
        };
        // Dormant fallback grant must NOT pollute active promotion candidates
        assert!(registry
            .list_promotion_candidates(vault.root(), &vault_hash)
            .candidates
            .is_empty());
        assert!(registry.revoke_grant(&fallback_id));

        let ext_owned_md = vault.root().join("owned.md");
        std::fs::write(&ext_owned_md, "# External Owner").unwrap();
        let owned_targets = ingest_os_markdown_paths(
            &registry,
            None,
            &[ext_owned_md.as_os_str().to_os_string()],
            None,
        )
        .unwrap();
        let owned_id = match &owned_targets[0] {
            MarkdownOpenTarget::ExternalFile { external_id, .. } => external_id.clone(),
            other => panic!("expected ExternalFile, got {other:?}"),
        };

        let reopened_while_vault_active = ingest_os_markdown_paths(
            &registry,
            Some((vault.root(), &vault_hash)),
            &[ext_owned_md.as_os_str().to_os_string()],
            None,
        )
        .unwrap();
        match &reopened_while_vault_active[0] {
            MarkdownOpenTarget::ExternalFocus { external_id } => {
                assert_eq!(external_id, &owned_id);
            }
            other => panic!("expected existing external owner to win with ExternalFocus, got {other:?}"),
        }

        let candidates = registry.list_promotion_candidates(vault.root(), &vault_hash);
        assert_eq!(candidates.vault_hash, vault_hash);
        assert_eq!(
            candidates.candidates,
            vec![VaultPromotionCandidate {
                external_id: owned_id.clone(),
                rel_path: "owned.md".to_string(),
            }]
        );
        assert!(registry.get_grant(&owned_id).is_ok());
    }

    #[test]
    fn test_open_validated_external_file_bounds_utf8_and_retargeting() {
        let tmp = tempdir().unwrap();
        let dir = tmp.path().join("docs");
        let outside = tmp.path().join("outside");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let registry = ExternalFileRegistry::new();

        assert!(registry.read_external_markdown("nonexistent-id").is_err());

        let big_path = dir.join("huge.md");
        let big_bytes = vec![b'a'; MAX_EXTERNAL_MD_BYTES + 1];
        std::fs::write(&big_path, &big_bytes).unwrap();
        let big_canon = strip_windows_verbatim(&std::fs::canonicalize(&big_path).unwrap());
        let big_grant = registry.register_or_get_active(&big_canon).unwrap();
        assert!(matches!(
            open_validated_external_file(&big_grant),
            Err(VaultError::InvalidPath(_))
        ));

        let bad_utf8_path = dir.join("bad.md");
        std::fs::write(&bad_utf8_path, [0xff, 0xfe, 0x00, 0x80]).unwrap();
        let bad_canon = strip_windows_verbatim(&std::fs::canonicalize(&bad_utf8_path).unwrap());
        let bad_grant = registry.register_or_get_active(&bad_canon).unwrap();
        assert!(matches!(
            open_validated_external_file(&bad_grant),
            Err(VaultError::InvalidPath(_))
        ));

        let valid_path = dir.join("note.md");
        std::fs::write(&valid_path, "# Original").unwrap();
        let valid_canon = strip_windows_verbatim(&std::fs::canonicalize(&valid_path).unwrap());
        let valid_grant = registry.register_or_get_active(&valid_canon).unwrap();
        assert_eq!(
            open_validated_external_file(&valid_grant).unwrap().content,
            "# Original"
        );

        std::fs::remove_file(&valid_canon).unwrap();
        std::fs::create_dir(&valid_canon).unwrap();
        assert!(open_validated_external_file(&valid_grant).is_err());
        std::fs::remove_dir(&valid_canon).unwrap();

        let secret_path = outside.join("secret.md");
        std::fs::write(&secret_path, "SECRET").unwrap();
        let secret_file = File::open(&secret_path).unwrap();
        let secret_meta = secret_file.metadata().unwrap();
        assert!(matches!(
            verify_exact_handle_path(&secret_file, &secret_meta, &valid_grant.canonical_path),
            Err(VaultError::PathEscape(_))
        ));
        drop(secret_file);

        if try_create_file_symlink(&valid_canon, &secret_path) {
            assert!(
                open_validated_external_file(&valid_grant).is_err(),
                "retargeted symlink must fail handle-bound validation"
            );
            let _ = std::fs::remove_file(&valid_canon);
        }

        let sub_parent = dir.join("sub");
        std::fs::create_dir_all(&sub_parent).unwrap();
        let nested_file = sub_parent.join("inner.md");
        std::fs::write(&nested_file, "# Nested").unwrap();
        let nested_canon = strip_windows_verbatim(&std::fs::canonicalize(&nested_file).unwrap());
        let nested_grant = registry.register_or_get_active(&nested_canon).unwrap();
        std::fs::remove_file(&nested_canon).unwrap();
        std::fs::remove_dir(&sub_parent).unwrap();
        create_dir_junction_or_symlink(&sub_parent, &outside);
        assert!(validate_parent_dir_handle(&nested_grant.parent_dir).is_err());

        assert!(registry.revoke_grant(&valid_grant.id));
        assert!(registry.read_external_markdown(&valid_grant.id).is_err());
    }

    #[test]
    fn test_write_external_markdown_commit_modes_normal_keep_mine_restore() {
        let tmp = tempdir().unwrap();
        let doc_path = tmp.path().join("doc.md");
        let initial = "# v1\n";
        std::fs::write(&doc_path, initial).unwrap();
        let doc_canon = strip_windows_verbatim(&std::fs::canonicalize(&doc_path).unwrap());

        let registry = ExternalFileRegistry::new();
        let grant = registry.register_or_get_active(&doc_canon).unwrap();
        let h1 = sha256_hex(initial.as_bytes());

        let huge = "x".repeat(MAX_EXTERNAL_MD_BYTES + 1);
        assert!(matches!(
            registry.write_external_markdown(
                &grant.id,
                &huge,
                ExternalWriteMode::Normal {
                    expected_hash: h1.clone(),
                },
            ),
            Err(VaultError::InvalidPath(_))
        ));
        assert!(matches!(
            registry.write_external_markdown(
                &grant.id,
                &huge,
                ExternalWriteMode::KeepMine {
                    reviewed_disk_hash: h1.clone(),
                },
            ),
            Err(VaultError::InvalidPath(_))
        ));
        assert!(matches!(
            registry.write_external_markdown(&grant.id, &huge, ExternalWriteMode::Restore),
            Err(VaultError::InvalidPath(_))
        ));

        let v2 = "# v2\n";
        let outcome = registry
            .write_external_markdown(
                &grant.id,
                v2,
                ExternalWriteMode::Normal { expected_hash: h1 },
            )
            .unwrap();
        let h2 = match outcome {
            ExternalWriteOutcome::Saved { hash, .. } => {
                assert_eq!(hash, sha256_hex(v2.as_bytes()));
                hash
            }
            other => panic!("expected Saved, got {other:?}"),
        };
        assert_eq!(std::fs::read_to_string(&doc_canon).unwrap(), v2);

        let ext_v3 = "# external v3\n";
        std::fs::write(&doc_canon, ext_v3).unwrap();
        let h3 = sha256_hex(ext_v3.as_bytes());
        let conflict = registry
            .write_external_markdown(
                &grant.id,
                "# my conflicting draft\n",
                ExternalWriteMode::Normal {
                    expected_hash: h2.clone(),
                },
            )
            .unwrap();
        assert!(matches!(
            conflict,
            ExternalWriteOutcome::Conflict { ref disk_content, ref disk_hash, .. }
                if disk_content == ext_v3 && disk_hash == &h3
        ));
        assert_eq!(std::fs::read_to_string(&doc_canon).unwrap(), ext_v3);

        let ext_v4 = "# external v4\n";
        std::fs::write(&doc_canon, ext_v4).unwrap();
        let h4 = sha256_hex(ext_v4.as_bytes());
        let stale_km = registry
            .write_external_markdown(
                &grant.id,
                "# keep mine draft\n",
                ExternalWriteMode::KeepMine {
                    reviewed_disk_hash: h3,
                },
            )
            .unwrap();
        assert!(matches!(
            stale_km,
            ExternalWriteOutcome::Conflict { ref disk_content, ref disk_hash, .. }
                if disk_content == ext_v4 && disk_hash == &h4
        ));
        assert_eq!(std::fs::read_to_string(&doc_canon).unwrap(), ext_v4);

        let km_saved = registry
            .write_external_markdown(
                &grant.id,
                "# keep mine won\n",
                ExternalWriteMode::KeepMine {
                    reviewed_disk_hash: h4,
                },
            )
            .unwrap();
        let h5 = match km_saved {
            ExternalWriteOutcome::Saved { hash, .. } => hash,
            other => panic!("expected Saved from KeepMine, got {other:?}"),
        };
        assert_eq!(
            std::fs::read_to_string(&doc_canon).unwrap(),
            "# keep mine won\n"
        );

        std::fs::remove_file(&doc_canon).unwrap();
        let deleted = registry
            .write_external_markdown(
                &grant.id,
                "# after delete\n",
                ExternalWriteMode::Normal { expected_hash: h5 },
            )
            .unwrap();
        assert!(matches!(deleted, ExternalWriteOutcome::DeletedOnDisk));

        // Unsupported create-only link returns RestoreUnavailable and cleans temp file
        let unsupported = registry
            .write_external_markdown_with_linker(
                &grant.id,
                "# restore draft\n",
                ExternalWriteMode::Restore,
                |_, _| {
                    Err(std::io::Error::new(
                        ErrorKind::Unsupported,
                        "hard links unsupported",
                    ))
                },
            )
            .unwrap();
        assert!(matches!(
            unsupported,
            ExternalWriteOutcome::RestoreUnavailable { .. }
        ));
        assert!(!doc_canon.exists());
        let leftovers: Vec<_> = std::fs::read_dir(&grant.parent_dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().contains(".mynotion-ext-tmp"))
            .collect();
        assert!(leftovers.is_empty(), "temp files must be cleaned up");

        let restored_body = "# restored draft\n";
        let restored = registry
            .write_external_markdown(&grant.id, restored_body, ExternalWriteMode::Restore)
            .unwrap();
        assert!(matches!(restored, ExternalWriteOutcome::Saved { .. }));
        assert_eq!(std::fs::read_to_string(&doc_canon).unwrap(), restored_body);

        std::fs::write(&doc_canon, "# recreated externally\n").unwrap();
        let restore_conflict = registry
            .write_external_markdown(&grant.id, "# would overwrite\n", ExternalWriteMode::Restore)
            .unwrap();
        assert!(matches!(
            restore_conflict,
            ExternalWriteOutcome::Conflict { ref disk_content, .. }
                if disk_content == "# recreated externally\n"
        ));
        assert_eq!(
            std::fs::read_to_string(&doc_canon).unwrap(),
            "# recreated externally\n"
        );
    }

    #[test]
    fn test_validate_and_open_external_media_blocks_traversal_and_canonical_ext_bypass() {
        let tmp = tempdir().unwrap();
        let parent_dir = tmp.path().join("notes");
        let outside_dir = tmp.path().join("outside");
        std::fs::create_dir_all(parent_dir.join("sub")).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        let parent_canon = strip_windows_verbatim(&std::fs::canonicalize(&parent_dir).unwrap());
        std::fs::write(parent_canon.join("图 片.png"), b"CJK_PNG").unwrap();
        std::fs::write(parent_canon.join("img 1.png"), b"SPACE_PNG").unwrap();
        std::fs::write(parent_canon.join("bad.svg"), b"<svg/>").unwrap();
        std::fs::write(parent_canon.join("secret.txt"), b"TOP_SECRET").unwrap();
        std::fs::write(outside_dir.join("evil.png"), b"OUTSIDE_PNG").unwrap();

        let cjk_media = validate_and_open_external_media(&parent_canon, "./图 片.png").unwrap();
        assert_eq!(cjk_media.clean_ext, "png");
        assert_eq!(cjk_media.final_path, parent_canon.join("图 片.png"));

        let decoded_media =
            validate_and_open_external_media(&parent_canon, "./img%201.png").unwrap();
        assert_eq!(decoded_media.clean_ext, "png");
        assert_eq!(decoded_media.final_path, parent_canon.join("img 1.png"));

        for unsafe_src in [
            "../outside/evil.png",
            "./%2e%2e/outside/evil.png",
            "/etc/passwd.png",
            "C:\\outside\\evil.png",
            "https://example.com/a.png",
            "javascript:alert(1)",
            "./bad.svg",
            "./secret.txt",
            "sub",
        ] {
            assert!(
                validate_and_open_external_media(&parent_canon, unsafe_src).is_err(),
                "expected '{unsafe_src}' to be rejected"
            );
        }

        let escape_dir = parent_canon.join("escape_dir");
        create_dir_junction_or_symlink(&escape_dir, &outside_dir);
        assert!(
            validate_and_open_external_media(&parent_canon, "./escape_dir/evil.png").is_err(),
            "escaping directory junction must be blocked"
        );

        let secret_txt = parent_canon.join("secret.txt");
        let secret_file = File::open(&secret_txt).unwrap();
        let secret_meta = secret_file.metadata().unwrap();
        assert!(matches!(
            validate_opened_media_final_path(&parent_canon, &secret_meta, &secret_txt, "./pic.png"),
            Err(VaultError::InvalidPath(_))
        ));
        drop(secret_file);

        let bypass_link = parent_canon.join("pic.png");
        if try_create_file_symlink(&bypass_link, &secret_txt) {
            assert!(
                validate_and_open_external_media(&parent_canon, "./pic.png").is_err(),
                "pic.png -> secret.txt inside parent dir must be rejected by canonical extension check"
            );
        }
    }

    #[test]
    fn test_external_file_watcher_emits_modify_remove_suppresses_self_write_and_ignores_siblings() {
        let tmp = tempdir().unwrap();
        let dir = tmp.path().join("watched");
        std::fs::create_dir_all(&dir).unwrap();

        let target = dir.join("note.md");
        let sibling = dir.join("sibling.md");
        std::fs::write(&target, "# Initial\n").unwrap();
        std::fs::write(&sibling, "# Sibling\n").unwrap();

        let target_canon = strip_windows_verbatim(&std::fs::canonicalize(&target).unwrap());
        let registry = ExternalFileRegistry::new();
        let (tx, rx) = mpsc::channel::<ExternalWatchEvent>();
        registry.set_event_handler(Arc::new(move |ev| {
            let _ = tx.send(ev);
        }));

        let grant = registry.register_or_get_active(&target_canon).unwrap();
        assert_eq!(registry.watched_dir_count(), 1);
        assert!(registry.is_watching_dir(&grant.parent_dir));

        std::thread::sleep(Duration::from_millis(80));

        let self_body = "# Self Write\n";
        let outcome = registry
            .write_external_markdown(
                &grant.id,
                self_body,
                ExternalWriteMode::Normal {
                    expected_hash: sha256_hex(b"# Initial\n"),
                },
            )
            .unwrap();
        let self_hash = match outcome {
            ExternalWriteOutcome::Saved { hash, .. } => hash,
            other => panic!("expected Saved, got {other:?}"),
        };

        std::fs::write(&sibling, "# Sibling Modified\n").unwrap();

        let early = rx.recv_timeout(Duration::from_millis(450));
        assert!(
            early.is_err(),
            "self-write and sibling edits must not emit events, got {:?}",
            early.ok()
        );

        let ext_body = "# External Update\n";
        let ext_hash = sha256_hex(ext_body.as_bytes());
        assert_ne!(ext_hash, self_hash);
        std::fs::write(&target_canon, ext_body).unwrap();

        let mod_ev = rx
            .recv_timeout(Duration::from_secs(3))
            .expect("expected Modified watch event");
        assert_eq!(
            mod_ev,
            ExternalWatchEvent::Modified {
                external_id: grant.id.clone(),
                hash: ext_hash,
            }
        );

        std::fs::remove_file(&target_canon).unwrap();
        let rem_ev = rx
            .recv_timeout(Duration::from_secs(3))
            .expect("expected Removed watch event");
        assert_eq!(
            rem_ev,
            ExternalWatchEvent::Removed {
                external_id: grant.id.clone(),
            }
        );

        assert!(registry.revoke_grant(&grant.id));
        assert_eq!(registry.watched_dir_count(), 0);
        assert!(!registry.is_watching_dir(&grant.parent_dir));
    }

    #[test]
    fn test_import_external_markdown_rewrites_safe_media_and_checks_vault_hash() {
        let tmp = tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        let ext_dir = tmp.path().join("external");
        let outside_dir = tmp.path().join("outside");
        std::fs::create_dir_all(&vault_dir).unwrap();
        std::fs::create_dir_all(&ext_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        let vault = VaultFs::open(vault_dir).unwrap();
        let vault_hash = AppPaths::vault_hash(vault.root());
        let db = VaultDb::open_in_memory().unwrap();
        let self_writes = SelfWriteTracker::default();

        std::fs::write(ext_dir.join("img 1.png"), b"\x89PNG_SPACE").unwrap();
        std::fs::write(ext_dir.join("clip.mp4"), b"MP4_VIDEO").unwrap();
        std::fs::write(outside_dir.join("secret.png"), b"SECRET").unwrap();

        let ext_md_path = ext_dir.join("测试 文档.markdown");
        let original_disk_md = "# Disk Original\n";
        std::fs::write(&ext_md_path, original_disk_md).unwrap();

        let ext_canon = strip_windows_verbatim(&std::fs::canonicalize(&ext_md_path).unwrap());
        let registry = ExternalFileRegistry::new();
        let grant = registry.register_or_get_active(&ext_canon).unwrap();

        let draft_override = concat!(
            "# Imported Title\n\n",
            "![Photo](./img%201.png)\n\n",
            "<video src=\"./clip.mp4\" controls></video>\n\n",
            "![Unsafe](../outside/secret.png)\n\n",
            "```markdown\n",
            "![CodeSample](./img%201.png)\n",
            "```\n"
        );

        assert!(matches!(
            registry.import_to_vault(
                &grant.id,
                &vault,
                &db,
                &self_writes,
                "mismatched-vault-hash",
                "Imported",
                Some(draft_override),
            ),
            Err(VaultError::VaultMismatch(_))
        ));

        let imported = registry
            .import_to_vault(
                &grant.id,
                &vault,
                &db,
                &self_writes,
                &vault_hash,
                "Imported",
                Some(draft_override),
            )
            .unwrap();

        assert_eq!(imported.vault_hash, vault_hash);
        assert_eq!(imported.rel_path, "Imported/测试 文档.md");
        assert_eq!(imported.imported_assets.len(), 2);
        assert!(imported
            .imported_assets
            .iter()
            .all(|p| p.starts_with("assets/")));

        let note = vault.read_note(&imported.rel_path).unwrap();
        assert!(note.content.contains("![Photo](../assets/"));
        assert!(!note.content.contains("![Photo](./img%201.png)"));
        assert!(!note.content.contains("./clip.mp4"));
        assert!(note.content.contains("![Unsafe](../outside/secret.png)"));
        assert!(note.content.contains("![CodeSample](./img%201.png)"));
        assert_eq!(db.note_count().unwrap(), 1);

        assert_eq!(
            std::fs::read_to_string(&ext_canon).unwrap(),
            original_disk_md
        );
    }

    #[test]
    fn test_ingest_os_markdown_paths_rolls_back_grants_on_error_and_coalesces_fallback() {
        let tmp = tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        let ext_dir = tmp.path().join("external");
        std::fs::create_dir_all(&vault_dir).unwrap();
        std::fs::create_dir_all(&ext_dir).unwrap();

        let vault = VaultFs::open(vault_dir).unwrap();
        let vault_hash = AppPaths::vault_hash(vault.root());

        let valid_in_vault = vault.root().join("valid.md");
        std::fs::write(&valid_in_vault, "# Vault Note\n").unwrap();

        let valid_outside = ext_dir.join("good.markdown");
        std::fs::write(&valid_outside, "# Good External\n").unwrap();

        let huge_outside = ext_dir.join("huge.md");
        std::fs::write(&huge_outside, vec![b'a'; MAX_EXTERNAL_MD_BYTES + 1]).unwrap();

        let bad_utf8 = ext_dir.join("bad.markdown");
        std::fs::write(&bad_utf8, [0xff, 0xfe, 0x00]).unwrap();

        let registry = ExternalFileRegistry::new();

        // 1. Single oversized / non-UTF-8 file must leave zero grants and zero watches
        assert!(ingest_os_markdown_paths(
            &registry,
            None,
            &[huge_outside.as_os_str().to_os_string()],
            None
        )
        .is_err());
        assert_eq!(registry.watched_dir_count(), 0);
        assert!(registry
            .find_active_by_canonical_path(&strip_windows_verbatim(
                &std::fs::canonicalize(&huge_outside).unwrap()
            ))
            .is_none());

        assert!(ingest_os_markdown_paths(
            &registry,
            None,
            &[bad_utf8.as_os_str().to_os_string()],
            None
        )
        .is_err());
        assert_eq!(registry.watched_dir_count(), 0);

        // 2. Multi-file batch failing on a later entry must roll back all newly minted grants & watches
        let batch_err = ingest_os_markdown_paths(
            &registry,
            Some((vault.root(), &vault_hash)),
            &[
                valid_in_vault.as_os_str().to_os_string(),
                valid_outside.as_os_str().to_os_string(),
                bad_utf8.as_os_str().to_os_string(),
            ],
            None,
        );
        assert!(batch_err.is_err());
        assert_eq!(registry.watched_dir_count(), 0);
        assert!(registry
            .find_active_by_canonical_path(&strip_windows_verbatim(
                &std::fs::canonicalize(&valid_outside).unwrap()
            ))
            .is_none());
        assert!(registry
            .list_promotion_candidates(vault.root(), &vault_hash)
            .candidates
            .is_empty());

        // Subsequent open of valid_in_vault must still classify as VaultNote (not overridden)
        let ok_vault = ingest_os_markdown_paths(
            &registry,
            Some((vault.root(), &vault_hash)),
            &[valid_in_vault.as_os_str().to_os_string()],
            None,
        )
        .unwrap();
        let fb_id = match &ok_vault[0] {
            MarkdownOpenTarget::VaultNote {
                fallback_external_id,
                ..
            } => fallback_external_id.clone(),
            other => panic!("expected VaultNote, got {other:?}"),
        };

        // 3. Pre-existing active grant must survive a later failed batch
        let pre_existing = ext_dir.join("pre.markdown");
        std::fs::write(&pre_existing, "# Pre\n").unwrap();
        let pre_targets = ingest_os_markdown_paths(
            &registry,
            None,
            &[pre_existing.as_os_str().to_os_string()],
            None,
        )
        .unwrap();
        let pre_id = match &pre_targets[0] {
            MarkdownOpenTarget::ExternalFile { external_id, .. } => external_id.clone(),
            other => panic!("expected ExternalFile, got {other:?}"),
        };

        assert!(ingest_os_markdown_paths(
            &registry,
            None,
            &[
                pre_existing.as_os_str().to_os_string(),
                bad_utf8.as_os_str().to_os_string(),
            ],
            None,
        )
        .is_err());
        assert!(registry.get_grant(&pre_id).is_ok());
        assert_eq!(registry.watched_dir_count(), 1);
        assert!(registry.revoke_grant(&pre_id));
        assert_eq!(registry.watched_dir_count(), 0);

        // 4. Coalesce fallback promotion onto pre-existing active owner without duplicate candidates
        let valid_canon = strip_windows_verbatim(&std::fs::canonicalize(&valid_in_vault).unwrap());
        let active_owner = registry.register_or_get_active(&valid_canon).unwrap();
        let coalesced = registry.activate_and_watch_grant(&fb_id).unwrap();
        assert_eq!(coalesced.id, active_owner.id);
        assert!(registry.get_grant(&fb_id).is_err());
        let candidates = registry.list_promotion_candidates(vault.root(), &vault_hash);
        assert_eq!(candidates.candidates.len(), 1);
        assert_eq!(candidates.candidates[0].external_id, active_owner.id);
    }

    #[test]
    fn test_f001_open_delivery_retains_notices_only_envelope_and_per_file_diagnostics() {
        let tmp = tempdir().unwrap();
        let ext_dir = tmp.path().join("external");
        std::fs::create_dir_all(&ext_dir).unwrap();

        let good_md = ext_dir.join("good.md");
        let huge_md = ext_dir.join("huge.md");
        let bad_utf8_md = ext_dir.join("bad.markdown");
        std::fs::write(&good_md, "# Valid\n").unwrap();
        std::fs::write(&huge_md, vec![b'x'; MAX_EXTERNAL_MD_BYTES + 1]).unwrap();
        std::fs::write(&bad_utf8_md, [0xff, 0xfe, 0x00, 0x80]).unwrap();

        let registry = ExternalFileRegistry::new();

        // Notices-only diagnostic batch (oversized + invalid UTF-8) leaves zero grants/watches
        // and queues a replayable PendingOpenEnvelope until a listener registers and acks.
        let fail_report = ingest_os_markdown_paths_with_diagnostics(
            &registry,
            None,
            &[
                huge_md.as_os_str().to_os_string(),
                bad_utf8_md.as_os_str().to_os_string(),
            ],
            None,
        );
        assert!(fail_report.targets.is_empty());
        assert_eq!(fail_report.notices.len(), 2);
        assert!(fail_report.notices[0].contains("huge.md"));
        assert!(fail_report.notices[1].contains("bad.markdown"));
        assert_eq!(registry.watched_dir_count(), 0);

        let mut delivery = OpenDeliveryState::default();
        let (env, should_emit) = delivery
            .enqueue_with_notices(fail_report.targets, fail_report.notices)
            .expect("notices-only envelope must be queued");
        assert!(!should_emit);
        assert_eq!(env.request_id, 1);
        assert!(env.targets.is_empty());
        assert_eq!(env.notices.len(), 2);

        // Cold-start listener registration replays the notices-only envelope non-destructively.
        let reg = delivery.register_listener(1);
        assert!(reg.accepted);
        assert_eq!(reg.pending.len(), 1);
        assert_eq!(reg.pending[0].request_id, 1);
        assert_eq!(reg.pending[0].notices.len(), 2);

        delivery.ack_requests(1, &[1]);
        let reg2 = delivery.register_listener(2);
        assert!(reg2.pending.is_empty());

        // Partial-success batch: valid file still opens while invalid sibling yields a notice
        // and does not retain a leaked grant.
        let mixed_report = ingest_os_markdown_paths_with_diagnostics(
            &registry,
            None,
            &[
                good_md.as_os_str().to_os_string(),
                bad_utf8_md.as_os_str().to_os_string(),
            ],
            None,
        );
        assert_eq!(mixed_report.targets.len(), 1);
        assert_eq!(mixed_report.notices.len(), 1);
        assert!(mixed_report.notices[0].contains("bad.markdown"));
        assert!(matches!(
            mixed_report.targets[0],
            MarkdownOpenTarget::ExternalFile { ref file_name, .. } if file_name == "good.md"
        ));
        assert!(registry
            .find_active_by_canonical_path(&strip_windows_verbatim(
                &std::fs::canonicalize(&bad_utf8_md).unwrap()
            ))
            .is_none());
    }

    #[test]
    fn test_f003_import_to_vault_advances_to_dash_2_without_overwriting_existing_note() {
        let tmp = tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        let ext_dir = tmp.path().join("external");
        std::fs::create_dir_all(&vault_dir).unwrap();
        std::fs::create_dir_all(&ext_dir).unwrap();

        let vault = VaultFs::open(vault_dir).unwrap();
        let vault_hash = AppPaths::vault_hash(vault.root());
        let db = VaultDb::open_in_memory().unwrap();
        let self_writes = SelfWriteTracker::default();

        // Pre-occupy the primary Vault destination path.
        let existing_body = "# Original Vault Note\nDo not overwrite!\n";
        let existing_receipt = vault.write_note_atomic("Imported/spec.md", existing_body).unwrap();
        let existing_meta = extract_note_meta(&existing_receipt.rel_path, existing_body);
        db.index_note(&existing_meta, &existing_receipt.hash, existing_receipt.mtime_ms)
            .unwrap();

        let ext_md = ext_dir.join("spec.markdown");
        std::fs::write(&ext_md, "# Imported External Spec\n").unwrap();
        let ext_canon = strip_windows_verbatim(&std::fs::canonicalize(&ext_md).unwrap());
        let registry = ExternalFileRegistry::new();
        let grant = registry.register_or_get_active(&ext_canon).unwrap();

        let imported = registry
            .import_to_vault(
                &grant.id,
                &vault,
                &db,
                &self_writes,
                &vault_hash,
                "Imported",
                None,
            )
            .unwrap();

        assert_eq!(imported.rel_path, "Imported/spec-2.md");
        assert_eq!(
            vault.read_note("Imported/spec.md").unwrap().content,
            existing_body
        );
        let imported_note = vault.read_note("Imported/spec-2.md").unwrap();
        assert_eq!(imported_note.content, "# Imported External Spec\n");
        assert!(self_writes.is_suppressed("Imported/spec-2.md", &imported_note.hash));
        assert_eq!(db.note_count().unwrap(), 2);
        let hits = db
            .search_notes(crate::index::SearchQuery {
                text: Some("Imported External Spec".to_string()),
                frontmatter_filters: Vec::new(),
                tag: None,
                folder_rel: None,
                limit: Some(10),
            })
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].rel_path, "Imported/spec-2.md");
    }

    #[test]
    fn test_f004_canonical_non_markdown_extension_is_rejected_before_grant_or_lookup() {
        let tmp = tempdir().unwrap();
        let ext_dir = tmp.path().join("external");
        std::fs::create_dir_all(&ext_dir).unwrap();

        let secret_txt = ext_dir.join("secret.txt");
        std::fs::write(&secret_txt, "TOP_SECRET").unwrap();
        let secret_canon = strip_windows_verbatim(&std::fs::canonicalize(&secret_txt).unwrap());

        assert!(matches!(
            validate_canonical_markdown_path(&secret_canon),
            Err(VaultError::InvalidPath(_))
        ));
        assert!(validate_canonical_markdown_path(&ext_dir.join("ok.md")).is_ok());
        assert!(validate_canonical_markdown_path(&ext_dir.join("OK.MARKDOWN")).is_ok());

        let registry = ExternalFileRegistry::new();
        assert!(matches!(
            registry.register_or_get_active(&secret_canon),
            Err(VaultError::InvalidPath(_))
        ));
        assert!(matches!(
            registry.register_fallback(&secret_canon),
            Err(VaultError::InvalidPath(_))
        ));
        assert!(registry.find_active_by_canonical_path(&secret_canon).is_none());
        assert_eq!(registry.watched_dir_count(), 0);

        // If the OS permits creating file symlinks, verify an alias `.md -> secret.txt` is also
        // rejected cleanly by both strict and diagnostic OS intake.
        let alias_md = ext_dir.join("alias.md");
        if try_create_file_symlink(&alias_md, &secret_txt) {
            assert!(matches!(
                ingest_os_markdown_paths(
                    &registry,
                    None,
                    &[alias_md.as_os_str().to_os_string()],
                    None,
                ),
                Err(VaultError::InvalidPath(_))
            ));
            let report = ingest_os_markdown_paths_with_diagnostics(
                &registry,
                None,
                &[alias_md.as_os_str().to_os_string()],
                None,
            );
            assert!(report.targets.is_empty());
            assert_eq!(report.notices.len(), 1);
            assert!(report.notices[0].contains("alias.md"));
            assert_eq!(registry.watched_dir_count(), 0);
        }
    }

    #[test]
    fn test_f005_repeated_intake_returns_external_focus_even_when_oversized_or_deleted() {
        let tmp = tempdir().unwrap();
        let ext_dir = tmp.path().join("external");
        std::fs::create_dir_all(&ext_dir).unwrap();

        let doc_path = ext_dir.join("live.md");
        std::fs::write(&doc_path, "# Live Tab Content\n").unwrap();

        let registry = ExternalFileRegistry::new();
        let initial = ingest_os_markdown_paths(
            &registry,
            None,
            &[doc_path.as_os_str().to_os_string()],
            None,
        )
        .unwrap();
        assert_eq!(initial.len(), 1);
        let live_id = match &initial[0] {
            MarkdownOpenTarget::ExternalFile { external_id, .. } => external_id.clone(),
            other => panic!("expected ExternalFile on first open, got {other:?}"),
        };

        // Overwrite the file on disk to > 10 MiB; repeated open must emit ExternalFocus without
        // rereading or failing.
        std::fs::write(&doc_path, vec![b'z'; MAX_EXTERNAL_MD_BYTES + 1024]).unwrap();
        let oversized_repeat = ingest_os_markdown_paths(
            &registry,
            None,
            &[doc_path.as_os_str().to_os_string()],
            None,
        )
        .unwrap();
        assert_eq!(
            oversized_repeat,
            vec![MarkdownOpenTarget::ExternalFocus {
                external_id: live_id.clone(),
            }]
        );

        let serialized = serde_json::to_value(&oversized_repeat[0]).unwrap();
        assert_eq!(
            serialized,
            serde_json::json!({
                "kind": "external_focus",
                "external_id": live_id,
            })
        );

        // Delete the file on disk while open; repeated open must STILL emit ExternalFocus!
        std::fs::remove_file(&doc_path).unwrap();
        let deleted_repeat = ingest_os_markdown_paths_with_diagnostics(
            &registry,
            None,
            &[doc_path.as_os_str().to_os_string()],
            None,
        );
        assert!(deleted_repeat.notices.is_empty());
        assert_eq!(
            deleted_repeat.targets,
            vec![MarkdownOpenTarget::ExternalFocus {
                external_id: live_id,
            }]
        );
    }
}
