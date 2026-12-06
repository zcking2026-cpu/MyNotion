pub use crate::app_paths::{canonical_vault_key, sha256_hex, strip_windows_verbatim};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering as CmpOrdering;
use std::collections::HashSet;
use std::fmt::Write as FmtWrite;
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use thiserror::Error;

const STREAM_HASH_BUF_SIZE: usize = 64 * 1024;
const MAX_UNIQUE_NOTE_ATTEMPTS: usize = 10_000;

pub const ALLOWED_ASSET_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "mp4", "webm", "mov", "m4v", "ogg", "ogv",
];

/// Return `true` if `ext` (with or without leading `.`) is in the allowed image/video media allowlist.
pub fn is_allowed_asset_extension(ext: &str) -> bool {
    let clean = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    ALLOWED_ASSET_EXTENSIONS.contains(&clean.as_str())
}

static TMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

const FORBIDDEN_FILENAME_CHARS: &[char] = &[':', '/', '\\', '?', '*', '<', '>', '|', '"'];

pub const WINDOWS_RESERVED_STEMS: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Return `true` when `segment`'s base stem (before `.`) matches a Windows reserved device name.
pub fn is_windows_reserved_stem(segment: &str) -> bool {
    let upper_base = segment
        .split('.')
        .next()
        .unwrap_or(segment)
        .to_ascii_uppercase();
    WINDOWS_RESERVED_STEMS.contains(&upper_base.as_str())
}

#[derive(Debug, Error)]
pub enum VaultError {
    #[error("vault root does not exist or is not a directory: {0}")]
    InvalidRoot(String),
    #[error("path escapes vault root: {0}")]
    PathEscape(String),
    #[error("invalid vault path: {0}")]
    InvalidPath(String),
    #[error("invalid YAML frontmatter: {0}")]
    InvalidFrontmatter(String),
    #[error("entry not found: {0}")]
    NotFound(String),
    #[error("entry already exists: {0}")]
    AlreadyExists(String),
    #[error("concurrent modification conflict: {0}")]
    Conflict(String),
    #[error("database error: {0}")]
    Database(String),
    #[error("no vault is currently open")]
    NoActiveVault,
    #[error("VaultMismatch: {0}")]
    VaultMismatch(String),
    #[error("file watcher error: {0}")]
    Watcher(String),
    #[error("failed to move entry to system trash: {0}")]
    Trash(String),
    #[error("filesystem I/O error: {0}")]
    Io(#[from] std::io::Error),
}

impl Serialize for VaultError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NoteFileContent {
    pub rel_path: String,
    pub content: String,
    pub hash: String,
    pub mtime_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WriteReceipt {
    pub rel_path: String,
    pub hash: String,
    pub mtime_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedAsset {
    pub asset_rel_path: String,
    pub markdown_rel_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VaultTreeNode {
    pub rel_path: String,
    pub name: String,
    pub is_dir: bool,
    pub mtime_ms: i64,
    pub children: Vec<VaultTreeNode>,
}

/// Path-sandboxed Vault filesystem controller.
#[derive(Debug, Clone)]
pub struct VaultFs {
    root: PathBuf,
}

impl VaultFs {
    /// Open an existing directory as a Vault, canonicalizing its root path.
    pub fn open(root: PathBuf) -> Result<Self, VaultError> {
        let meta = std::fs::metadata(&root)
            .map_err(|_| VaultError::InvalidRoot(root.display().to_string()))?;
        if !meta.is_dir() {
            return Err(VaultError::InvalidRoot(root.display().to_string()));
        }
        let canonical = std::fs::canonicalize(&root)?;
        Ok(Self {
            root: strip_windows_verbatim(&canonical),
        })
    }

    /// Return the canonicalized Vault root path (without Windows `\\?\` prefix).
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Resolve a vault-relative path safely inside `self.root`, normalizing `\` to `/`,
    /// rejecting `..`, drive/root prefixes, NTFS streams (`:`), and symlinks/junctions
    /// whose canonical target escapes the Vault root.
    pub fn resolve_safe(&self, rel_path: &str) -> Result<(PathBuf, String), VaultError> {
        if rel_path.contains('\0') {
            return Err(VaultError::InvalidPath(
                "path contains NUL byte".to_string(),
            ));
        }

        let replaced = rel_path.replace('\\', "/");
        if replaced.starts_with('/') {
            return Err(VaultError::PathEscape(rel_path.to_string()));
        }

        for comp in Path::new(&replaced).components() {
            match comp {
                Component::Prefix(_) | Component::RootDir => {
                    return Err(VaultError::PathEscape(rel_path.to_string()));
                }
                Component::ParentDir => {
                    return Err(VaultError::PathEscape(rel_path.to_string()));
                }
                Component::CurDir | Component::Normal(_) => {}
            }
        }

        let mut segments = Vec::new();
        for seg in replaced.split('/') {
            if seg.is_empty() || seg == "." {
                continue;
            }
            if seg == ".." || seg.contains(':') {
                return Err(VaultError::PathEscape(rel_path.to_string()));
            }
            segments.push(seg);
        }

        let mut abs = self.root.clone();
        let mut resolved_segments = Vec::with_capacity(segments.len());
        for seg in &segments {
            abs.push(seg);
            match std::fs::symlink_metadata(&abs) {
                Ok(sym_meta) => {
                    let canon = std::fs::canonicalize(&abs)
                        .map_err(|_| VaultError::PathEscape(rel_path.to_string()))?;
                    let clean_canon = strip_windows_verbatim(&canon);
                    if !clean_canon.starts_with(&self.root) {
                        return Err(VaultError::PathEscape(rel_path.to_string()));
                    }
                    if !sym_meta.file_type().is_symlink() {
                        if let Some(actual_name) =
                            clean_canon.file_name().and_then(|name| name.to_str())
                        {
                            // Sync existing segment casing with on-disk canonical casing (e.g. NTFS).
                            abs.pop();
                            abs.push(actual_name);
                            resolved_segments.push(actual_name.to_string());
                            continue;
                        }
                    }
                    resolved_segments.push((*seg).to_string());
                }
                Err(err) if err.kind() == ErrorKind::NotFound => {
                    // Remaining components do not exist yet; syntax validation above
                    // guarantees they stay strictly below the verified ancestor.
                    resolved_segments.push((*seg).to_string());
                }
                Err(err) => return Err(VaultError::Io(err)),
            }
        }

        Ok((abs, resolved_segments.join("/")))
    }

    fn resolve_non_empty(&self, rel_path: &str) -> Result<(PathBuf, String), VaultError> {
        let (abs, norm) = self.resolve_safe(rel_path)?;
        if norm.is_empty() {
            return Err(VaultError::InvalidPath(
                "vault-relative path cannot be empty".to_string(),
            ));
        }
        Ok((abs, norm))
    }

    /// Read a UTF-8 Markdown note and compute its SHA-256 digest and mtime.
    pub fn read_note(&self, rel_path: &str) -> Result<NoteFileContent, VaultError> {
        let (abs, norm) = self.resolve_non_empty(rel_path)?;
        let bytes = std::fs::read(&abs).map_err(|err| {
            if err.kind() == ErrorKind::NotFound {
                VaultError::NotFound(norm.clone())
            } else {
                VaultError::Io(err)
            }
        })?;
        let content = String::from_utf8(bytes).map_err(|err| {
            VaultError::InvalidPath(format!("note '{norm}' is not valid UTF-8: {err}"))
        })?;
        let hash = sha256_hex(content.as_bytes());
        let meta = std::fs::metadata(&abs)?;
        let mtime_ms = metadata_mtime_ms(&meta);

        Ok(NoteFileContent {
            rel_path: norm,
            content,
            hash,
            mtime_ms,
        })
    }

    /// Atomically write UTF-8 note contents via a same-directory temp file and rename.
    pub fn write_note_atomic(
        &self,
        rel_path: &str,
        content: &str,
    ) -> Result<WriteReceipt, VaultError> {
        self.write_note_bytes_atomic(rel_path, content.as_bytes())
    }

    /// Atomically write raw bytes to a Vault-relative path via a same-directory temp file and rename.
    pub fn write_note_bytes_atomic(
        &self,
        rel_path: &str,
        bytes: &[u8],
    ) -> Result<WriteReceipt, VaultError> {
        let (abs, norm) = self.resolve_non_empty(rel_path)?;
        let mtime_ms = write_bytes_atomic(&abs, bytes)?;
        let hash = sha256_hex(bytes);
        Ok(WriteReceipt {
            rel_path: norm,
            hash,
            mtime_ms,
        })
    }

    /// Create a directory (and any missing parents) safely inside the Vault.
    pub fn create_folder(&self, rel_path: &str) -> Result<String, VaultError> {
        let (abs, norm) = self.resolve_non_empty(rel_path)?;
        std::fs::create_dir_all(&abs)?;
        Ok(norm)
    }

    /// Sanitize a note title into a Windows/macOS/Linux-safe filename stem (without `.md`).
    pub fn sanitize_filename(title: &str) -> String {
        let mut mapped = String::with_capacity(title.len());
        let mut last_was_dash = false;
        let mut last_was_space = false;

        for ch in title.chars() {
            if FORBIDDEN_FILENAME_CHARS.contains(&ch) || ch.is_control() {
                if !last_was_dash {
                    mapped.push('-');
                    last_was_dash = true;
                    last_was_space = false;
                }
            } else if ch.is_whitespace() {
                if !last_was_space {
                    mapped.push(' ');
                    last_was_space = true;
                    last_was_dash = false;
                }
            } else {
                mapped.push(ch);
                last_was_dash = false;
                last_was_space = false;
            }
        }

        let trimmed = mapped.trim_matches(|c: char| c.is_whitespace() || c == '.' || c == '-');
        let mut stem: String = trimmed.chars().take(120).collect();
        stem = stem
            .trim_matches(|c: char| c.is_whitespace() || c == '.' || c == '-')
            .to_string();

        if stem.is_empty() {
            return "Untitled".to_string();
        }

        if is_windows_reserved_stem(&stem) {
            stem.push_str("-note");
        }

        stem
    }

    fn validate_note_target_dir(&self, dir_rel: &str) -> Result<(PathBuf, String), VaultError> {
        let (dir_abs, dir_norm) = self.resolve_safe(dir_rel)?;
        if dir_norm
            .split('/')
            .next()
            .is_some_and(|seg| seg.eq_ignore_ascii_case("assets"))
        {
            return Err(VaultError::InvalidPath(
                "cannot create notes inside Vault-root assets directory".to_string(),
            ));
        }
        if let Ok(meta) = std::fs::symlink_metadata(&dir_abs) {
            if !meta.is_dir() {
                return Err(VaultError::InvalidPath(format!(
                    "target folder '{dir_norm}' is not a directory"
                )));
            }
        }
        Ok((dir_abs, dir_norm))
    }

    fn normalize_note_stem(title: &str) -> String {
        let mut stem = Self::sanitize_filename(title);
        if stem.to_ascii_lowercase().ends_with(".md") && stem.len() > 3 {
            let without_ext = stem[..stem.len() - 3]
                .trim_matches(|c: char| c.is_whitespace() || c == '.' || c == '-')
                .to_string();
            if !without_ext.is_empty() {
                stem = without_ext;
            }
        }
        stem
    }

    /// Allocate a collision-free `.md` path under `dir_rel` derived from `title`,
    /// appending `-2.md`, `-3.md`, etc. when an existing entry occupies the slot.
    pub fn allocate_unique_note_path(
        &self,
        dir_rel: &str,
        title: &str,
    ) -> Result<String, VaultError> {
        let (dir_abs, dir_norm) = self.validate_note_target_dir(dir_rel)?;
        let stem = Self::normalize_note_stem(title);

        let mut candidate_index: usize = 1;
        loop {
            let filename = if candidate_index == 1 {
                format!("{stem}.md")
            } else {
                format!("{stem}-{candidate_index}.md")
            };
            let candidate_abs = dir_abs.join(&filename);
            if std::fs::symlink_metadata(&candidate_abs).is_err() {
                return Ok(if dir_norm.is_empty() {
                    filename
                } else {
                    format!("{dir_norm}/{filename}")
                });
            }
            candidate_index += 1;
        }
    }

    /// Create a new note atomically under `target_dir_rel` using create-only publication
    /// (`publish_staged_file_no_replace`: `hard_link` from an fsynced sibling temp file,
    /// falling back on Windows to `MoveFileExW(..., 0)` without `MOVEFILE_REPLACE_EXISTING`)
    /// so an existing Vault note is never overwritten and partial content is never exposed.
    /// On `AlreadyExists`, automatically advances to `<stem>-2.md`, `<stem>-3.md`, ...
    /// up to a safe cap and returns `(published_rel_path, write_receipt)`.
    pub fn create_note_atomic_unique(
        &self,
        target_dir_rel: &str,
        base_stem: &str,
        content: &str,
    ) -> Result<(String, WriteReceipt), VaultError> {
        self.create_note_atomic_unique_with_before_link(
            target_dir_rel,
            base_stem,
            content,
            |_, _| {},
        )
    }

    pub(crate) fn create_note_atomic_unique_with_before_link<F>(
        &self,
        target_dir_rel: &str,
        base_stem: &str,
        content: &str,
        before_link: F,
    ) -> Result<(String, WriteReceipt), VaultError>
    where
        F: FnMut(&str, &str),
    {
        self.create_note_atomic_unique_with_publisher(
            target_dir_rel,
            base_stem,
            content,
            before_link,
            publish_staged_file_no_replace,
        )
    }

    fn create_note_atomic_unique_with_publisher<F, P>(
        &self,
        target_dir_rel: &str,
        base_stem: &str,
        content: &str,
        mut before_link: F,
        mut publish_op: P,
    ) -> Result<(String, WriteReceipt), VaultError>
    where
        F: FnMut(&str, &str),
        P: FnMut(&Path, &Path) -> std::io::Result<()>,
    {
        let (dir_abs, dir_norm) = self.validate_note_target_dir(target_dir_rel)?;
        std::fs::create_dir_all(&dir_abs)?;
        let stem = Self::normalize_note_stem(base_stem);

        let bytes = content.as_bytes();
        let hash = sha256_hex(bytes);

        let seq = TMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
        let tmp_path = dir_abs.join(format!(".mynotion-tmp-{}-{seq}.tmp", std::process::id()));
        let mut tmp_guard = TempFileGuard::new(tmp_path.clone());

        {
            let mut tmp_file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp_path)?;
            tmp_file.write_all(bytes)?;
            tmp_file.flush()?;
            tmp_file.sync_all()?;
        }

        for candidate_index in 1..=MAX_UNIQUE_NOTE_ATTEMPTS {
            let filename = if candidate_index == 1 {
                format!("{stem}.md")
            } else {
                format!("{stem}-{candidate_index}.md")
            };
            let candidate_rel = if dir_norm.is_empty() {
                filename.clone()
            } else {
                format!("{dir_norm}/{filename}")
            };
            let candidate_abs = dir_abs.join(&filename);

            if std::fs::symlink_metadata(&candidate_abs).is_ok() {
                continue;
            }

            before_link(&candidate_rel, &hash);

            match publish_op(&tmp_path, &candidate_abs) {
                Ok(()) => {
                    tmp_guard.disarm();
                    let meta = std::fs::metadata(&candidate_abs)?;
                    let receipt = WriteReceipt {
                        rel_path: candidate_rel.clone(),
                        hash,
                        mtime_ms: metadata_mtime_ms(&meta),
                    };
                    return Ok((candidate_rel, receipt));
                }
                Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
                Err(err) if is_atomic_publish_unsupported(&err) => {
                    return Err(VaultError::Io(std::io::Error::new(
                        ErrorKind::Unsupported,
                        format!(
                            "atomic no-replace note publication is not supported on this filesystem for '{candidate_rel}': {err}"
                        ),
                    )));
                }
                Err(err) => return Err(VaultError::Io(err)),
            }
        }

        Err(VaultError::AlreadyExists(format!(
            "failed to allocate unique note name for '{stem}' after {MAX_UNIQUE_NOTE_ATTEMPTS} attempts"
        )))
    }

    /// Save binary image/media asset bytes into Vault-root `assets/` and return both
    /// the vault-relative path and depth-adjusted Markdown link relative to `note_rel_path`.
    pub fn save_asset(
        &self,
        note_rel_path: &str,
        bytes: &[u8],
        ext: &str,
    ) -> Result<SavedAsset, VaultError> {
        let (_, note_norm) = self.resolve_non_empty(note_rel_path)?;
        let clean_ext = ext.trim().trim_start_matches('.').to_ascii_lowercase();
        if clean_ext.is_empty()
            || clean_ext.len() > 16
            || !clean_ext.chars().all(|c| c.is_ascii_alphanumeric())
        {
            return Err(VaultError::InvalidPath(format!(
                "invalid asset extension: {ext}"
            )));
        }

        let short_hash = &sha256_hex(bytes)[..12];
        let ts_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();

        let mut suffix_idx = 0usize;
        let (asset_abs, asset_rel_path) = loop {
            let filename = if suffix_idx == 0 {
                format!("{ts_ms}-{short_hash}.{clean_ext}")
            } else {
                format!("{ts_ms}-{short_hash}-{suffix_idx}.{clean_ext}")
            };
            let candidate_rel = format!("assets/{filename}");
            let (candidate_abs, candidate_norm) = self.resolve_non_empty(&candidate_rel)?;
            match std::fs::symlink_metadata(&candidate_abs) {
                Ok(_) => {
                    if let Ok(existing) = std::fs::read(&candidate_abs) {
                        if existing == bytes {
                            break (candidate_abs, candidate_norm);
                        }
                    }
                    suffix_idx += 1;
                }
                Err(err) if err.kind() == ErrorKind::NotFound => {
                    break (candidate_abs, candidate_norm);
                }
                Err(err) => return Err(VaultError::Io(err)),
            }
        };

        write_bytes_atomic(&asset_abs, bytes)?;

        Ok(build_saved_asset(&note_norm, asset_rel_path))
    }

    /// Stream an image or video file from `source_abs_path` into Vault-root `assets/`,
    /// computing SHA-256 with a 64 KiB buffer, deduplicating identical assets, and copying
    /// atomically via a `.mynotion-tmp-*` staging file + `sync_all` + rename.
    pub fn import_asset_from_path(
        &self,
        note_rel_path: &str,
        source_abs_path: &Path,
    ) -> Result<SavedAsset, VaultError> {
        let (_, note_norm) = self.resolve_non_empty(note_rel_path)?;

        let src_meta = std::fs::metadata(source_abs_path).map_err(|err| {
            if err.kind() == ErrorKind::NotFound {
                VaultError::NotFound(source_abs_path.display().to_string())
            } else {
                VaultError::Io(err)
            }
        })?;
        if !src_meta.is_file() {
            return Err(VaultError::InvalidPath(format!(
                "source media path is not a regular file: {}",
                source_abs_path.display()
            )));
        }

        let clean_ext = source_abs_path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.trim().to_ascii_lowercase())
            .filter(|e| is_allowed_asset_extension(e))
            .ok_or_else(|| {
                VaultError::InvalidPath(format!(
                    "unsupported media asset extension: {}",
                    source_abs_path.display()
                ))
            })?;

        let src_file = std::fs::File::open(source_abs_path)?;
        self.import_opened_asset_file(&note_norm, src_file, &clean_ext)
    }

    /// Stream an already-opened, validated media file handle into Vault-root `assets/`
    /// with 64 KiB SHA-256 deduplication and atomic staging.
    pub(crate) fn import_opened_asset_file(
        &self,
        note_rel_path: &str,
        mut src_file: std::fs::File,
        clean_ext: &str,
    ) -> Result<SavedAsset, VaultError> {
        let (_, note_norm) = self.resolve_non_empty(note_rel_path)?;
        let clean_ext = clean_ext.trim().trim_start_matches('.').to_ascii_lowercase();
        if !is_allowed_asset_extension(&clean_ext) {
            return Err(VaultError::InvalidPath(format!(
                "unsupported media asset extension: {clean_ext}"
            )));
        }

        let (full_hash_hex, source_len) = stream_sha256_and_len(&mut src_file)?;
        let short_hash = &full_hash_hex[..12];

        if let Some(existing_rel) =
            self.find_matching_existing_asset(short_hash, &clean_ext, source_len, &full_hash_hex)?
        {
            return Ok(build_saved_asset(&note_norm, existing_rel));
        }

        let ts_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();

        let mut suffix_idx = 0usize;
        let (asset_abs, asset_rel_path) = loop {
            let filename = if suffix_idx == 0 {
                format!("{ts_ms}-{short_hash}.{clean_ext}")
            } else {
                format!("{ts_ms}-{short_hash}-{suffix_idx}.{clean_ext}")
            };
            let candidate_rel = format!("assets/{filename}");
            let (candidate_abs, candidate_norm) = self.resolve_non_empty(&candidate_rel)?;
            match std::fs::symlink_metadata(&candidate_abs) {
                Ok(_) => {
                    suffix_idx += 1;
                }
                Err(err) if err.kind() == ErrorKind::NotFound => {
                    break (candidate_abs, candidate_norm);
                }
                Err(err) => return Err(VaultError::Io(err)),
            }
        };

        src_file.seek(SeekFrom::Start(0))?;
        let mut reader = std::io::BufReader::with_capacity(STREAM_HASH_BUF_SIZE, src_file);
        write_file_atomically_via_tmp(&asset_abs, |tmp_file| {
            std::io::copy(&mut reader, tmp_file)?;
            Ok(())
        })?;

        Ok(build_saved_asset(&note_norm, asset_rel_path))
    }

    fn find_matching_existing_asset(
        &self,
        short_hash: &str,
        clean_ext: &str,
        expected_len: u64,
        expected_hash_hex: &str,
    ) -> Result<Option<String>, VaultError> {
        let (assets_abs, _) = self.resolve_non_empty("assets")?;
        match std::fs::symlink_metadata(&assets_abs) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => {
                return Err(VaultError::InvalidPath(
                    "Vault-root assets exists and is not a directory".to_string(),
                ));
            }
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(VaultError::Io(err)),
        }

        let mut candidates = Vec::new();
        for entry_res in std::fs::read_dir(&assets_abs)? {
            let entry = entry_res?;
            let name = entry.file_name().to_string_lossy().to_string();
            let path = Path::new(&name);
            let ext_matches = path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case(clean_ext));
            let stem_matches = path
                .file_stem()
                .and_then(|s| s.to_str())
                .is_some_and(|stem| stem_matches_short_hash(stem, short_hash));
            if ext_matches && stem_matches {
                candidates.push(name);
            }
        }
        candidates.sort();

        for name in candidates {
            let Ok((cand_abs, cand_norm)) = self.resolve_non_empty(&format!("assets/{name}")) else {
                continue;
            };
            let Ok(meta) = std::fs::metadata(&cand_abs) else {
                continue;
            };
            if !meta.is_file() || meta.len() != expected_len {
                continue;
            }
            let Ok(mut cand_file) = std::fs::File::open(&cand_abs) else {
                continue;
            };
            if let Ok((cand_hash, cand_len)) = stream_sha256_and_len(&mut cand_file) {
                if cand_len == expected_len && cand_hash == expected_hash_hex {
                    return Ok(Some(cand_norm));
                }
            }
        }

        Ok(None)
    }

    /// Move a Vault entry into the operating system's Trash / Recycle Bin.
    /// In `#[cfg(test)]` builds, deletes the sandboxed test entry directly so unit tests
    /// never pollute the host OS Recycle Bin and run cleanly in headless CI.
    pub fn delete_to_trash(&self, rel_path: &str) -> Result<(), VaultError> {
        let (abs, norm) = self.resolve_non_empty(rel_path)?;
        let meta = std::fs::symlink_metadata(&abs)
            .map_err(|_| VaultError::NotFound(norm.clone()))?;

        #[cfg(test)]
        {
            if meta.is_dir() {
                if meta.file_type().is_symlink() {
                    std::fs::remove_dir(&abs)?;
                } else {
                    std::fs::remove_dir_all(&abs)?;
                }
            } else {
                std::fs::remove_file(&abs)?;
            }
            Ok(())
        }

        #[cfg(not(test))]
        {
            let _ = meta;
            trash::delete(&abs).map_err(|err| VaultError::Trash(err.to_string()))
        }
    }

    /// List folders and `.md` notes inside the Vault as a nested sorted tree.
    pub fn list_tree(&self) -> Result<Vec<VaultTreeNode>, VaultError> {
        let mut visited_dirs = HashSet::new();
        visited_dirs.insert(canonical_vault_key(&self.root));
        self.collect_tree_children(&self.root, "", &mut visited_dirs)
    }

    /// Collect all vault-relative `.md` paths (sorted POSIX strings) for indexing.
    pub fn list_md_files(&self) -> Result<Vec<String>, VaultError> {
        let tree = self.list_tree()?;
        let mut files = Vec::new();
        flatten_tree_files(&tree, &mut files);
        Ok(files)
    }

    fn collect_tree_children(
        &self,
        dir_abs: &Path,
        dir_rel: &str,
        visited_dirs: &mut HashSet<String>,
    ) -> Result<Vec<VaultTreeNode>, VaultError> {
        let mut nodes = Vec::new();
        let entries = std::fs::read_dir(dir_abs)?;

        for entry_res in entries {
            let entry = entry_res?;
            let name = entry.file_name().to_string_lossy().to_string();

            // Skip hidden entries (.git, .DS_Store, transient .mynotion-tmp-* files)
            // and the Vault-root assets folder.
            if name.starts_with('.')
                || (dir_rel.is_empty() && name.eq_ignore_ascii_case("assets"))
            {
                continue;
            }

            let child_rel = if dir_rel.is_empty() {
                name.clone()
            } else {
                format!("{dir_rel}/{name}")
            };

            // Verify every traversed entry stays inside the Vault sandbox.
            let Ok((safe_abs, safe_rel)) = self.resolve_non_empty(&child_rel) else {
                continue;
            };
            let Ok(sym_meta) = std::fs::symlink_metadata(&safe_abs) else {
                continue;
            };
            let Ok(meta) = std::fs::metadata(&safe_abs) else {
                continue;
            };

            let is_dir = meta.is_dir();
            if is_dir {
                // Skip directory symlinks/junctions and already-visited canonical dirs
                // to prevent infinite recursion or duplicate indexing.
                if sym_meta.file_type().is_symlink() {
                    continue;
                }
                let Ok(canon_dir) = std::fs::canonicalize(&safe_abs) else {
                    continue;
                };
                if !visited_dirs.insert(canonical_vault_key(&canon_dir)) {
                    continue;
                }
            } else if !is_markdown_filename(&name) {
                continue;
            }

            let children = if is_dir {
                self.collect_tree_children(&safe_abs, &safe_rel, visited_dirs)?
            } else {
                Vec::new()
            };

            nodes.push(VaultTreeNode {
                rel_path: safe_rel,
                name,
                is_dir,
                mtime_ms: metadata_mtime_ms(&meta),
                children,
            });
        }

        nodes.sort_by(|a, b| match (a.is_dir, b.is_dir) {
            (true, false) => CmpOrdering::Less,
            (false, true) => CmpOrdering::Greater,
            _ => a
                .name
                .to_lowercase()
                .cmp(&b.name.to_lowercase())
                .then_with(|| a.name.cmp(&b.name)),
        });

        Ok(nodes)
    }

    /// Create a directory (if missing) and populate 6 clean nested sample Markdown pages
    /// demonstrating Apple Editorial blocks, wikilinks, nested sub-pages, and YAML Frontmatter databases.
    pub fn create_starter_vault(dir: PathBuf) -> Result<Self, VaultError> {
        std::fs::create_dir_all(&dir)?;
        let vault = Self::open(dir)?;

        let starter_notes: &[(&str, &str)] = &[
            (
                "Welcome.md",
                r#"---
title: Welcome
tags:
  - guide
  - overview
status: In Progress
priority: High
---

> [!tip] Local-First Markdown Vault
> Every page is a plain `.md` file stored directly inside your chosen folder. Images live in `assets/`, and all search indexes stay cleanly in AppData.

## Rich Editorial Blocks

<details>
<summary>What works out of the box?</summary>

- Slash commands (`/`) for headings, callouts, toggles, columns, math, and Mermaid
- Inline AI & Vault-aware Agent with diff approval cards
- `[[Architecture]]` and `[[Projects|Project Database]]` wikilinks

</details>

:::columns
:::column
### Getting Started
- [x] Create your local Markdown vault
- [ ] Read [[Quick Start]]
- [ ] Explore [[Architecture]] and [[Projects]]
:::
:::column
### Code & Math
```ts title="hello.ts"
export function greet(vault: string): string {
  return `Hello, ${vault}!`;
}
```
Inline math: $E = mc^2$.
:::
:::

```mermaid
flowchart LR
  Markdown[".md Files"] --> Editor["Editorial Block Editor"]
  Markdown --> Index["SQLite FTS5 Index"]
  Index --> Agent["AI Agent + MCP"]
```
"#,
            ),
            (
                "Welcome/Quick Start.md",
                r#"---
title: Quick Start
tags:
  - guide
status: Todo
priority: Medium
---

This page is nested inside [[Welcome]] using a companion directory (`Welcome/Quick Start.md`).

## Everyday Shortcuts

- **Search & Switch:** Press `Ctrl+K` to jump to any page or run a command.
- **Slash Commands:** Type `/` on any empty line to insert callouts, toggles, tables, code blocks, or embeds.
- **Split View:** Press `Ctrl+\` to read or edit two pages side by side.
- **Save Now:** Edits autosave automatically, or press `Ctrl+S` anytime.

## Explore Further

- Review [[Architecture/Storage & Sync|Storage & Sync]] for how files and indexes stay isolated.
- Open [[Projects/Q4 Release|Q4 Release]] to see frontmatter properties in action.
"#,
            ),
            (
                "Architecture.md",
                r#"---
title: Architecture
tags:
  - architecture
  - overview
status: Done
priority: High
---

MyNotion models nested pages using pure local files and companion directories: a page `Architecture.md` pairs naturally with sub-pages inside `Architecture/`.

## Design Principles

- **Pure Vault on disk:** Only `.md` files and `assets/` live inside your Vault folder.
- **Non-destructive editing:** Unknown YAML frontmatter keys and formatting are preserved cleanly across saves.
- **Coordinated subtree moves:** Renaming or nesting a parent page updates its sub-pages, relative asset links, and incoming `[[wikilinks]]` together.

Continue to [[Storage & Sync]] or return to [[Welcome]].
"#,
            ),
            (
                "Architecture/Storage & Sync.md",
                r#"---
title: Storage & Sync
tags:
  - architecture
  - rust
status: Done
priority: Medium
---

Linked from [[Architecture]].

## Key Guarantees

| Component | Storage Location | Purpose |
|---|---|---|
| Notes | `<vault>/*.md` | Human-readable Git-friendly pages |
| Images | `<vault>/assets/` | Depth-adjusted relative asset links |
| Index | AppData `vaults/<hash>` | FTS5 search, backlinks, and view schemas |

$$
\text{Vault ID} = \text{SHA256}(\text{canonical\_vault\_path})
$$

```rust title="sandbox.rs"
// Every vault path is canonicalized and checked against the vault root.
pub fn is_safe_subpath(root: &std::path::Path, target: &std::path::Path) -> bool {
    target.starts_with(root)
}
```
"#,
            ),
            (
                "Projects.md",
                r#"---
title: Projects
tags:
  - database
  - planning
status: In Progress
priority: High
---

Track notes across your vault using YAML Frontmatter properties (`status`, `priority`, `tags`), or open any page group in Table or Kanban view from the sidebar.

```database
source: "."
view: table
groupBy: status
columns:
  - title
  - status
  - priority
  - tags
sort:
  field: priority
  direction: desc
```

Active milestone: [[Q4 Release]]. See also [[Welcome]].
"#,
            ),
            (
                "Projects/Q4 Release.md",
                r#"---
title: Q4 Release
tags:
  - release
  - planning
status: Todo
priority: High
---

Parent tracker: [[Projects]].

## Release Checklist

- [x] Finalize local-first storage and FTS5 indexing
- [ ] Complete nested page tree and editorial block polish
- [ ] Run end-to-end verification and release build
"#,
            ),
        ];

        for (rel_path, content) in starter_notes {
            let (abs, _) = vault.resolve_non_empty(rel_path)?;
            if std::fs::symlink_metadata(&abs).is_err() {
                vault.write_note_atomic(rel_path, content)?;
            }
        }

        Ok(vault)
    }
}

fn flatten_tree_files(nodes: &[VaultTreeNode], out: &mut Vec<String>) {
    for node in nodes {
        if node.is_dir {
            flatten_tree_files(&node.children, out);
        } else {
            out.push(node.rel_path.clone());
        }
    }
}

pub fn is_markdown_filename(name: &str) -> bool {
    Path::new(name)
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
}

pub(crate) fn metadata_mtime_ms(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

fn build_saved_asset(note_norm: &str, asset_rel_path: String) -> SavedAsset {
    let depth = note_norm.split('/').count().saturating_sub(1);
    let markdown_rel_path = format!("{}{}", "../".repeat(depth), asset_rel_path);
    SavedAsset {
        asset_rel_path,
        markdown_rel_path,
    }
}

fn stem_matches_short_hash(stem: &str, short_hash: &str) -> bool {
    if let Some(prefix) = stem.strip_suffix(short_hash) {
        return prefix.ends_with('-');
    }
    if let Some((before_suffix, digits)) = stem.rsplit_once('-') {
        if !digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit()) {
            if let Some(prefix) = before_suffix.strip_suffix(short_hash) {
                return prefix.ends_with('-');
            }
        }
    }
    false
}

fn stream_sha256_and_len(reader: &mut impl Read) -> Result<(String, u64), VaultError> {
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; STREAM_HASH_BUF_SIZE];
    let mut total_len: u64 = 0;

    loop {
        let n = match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err.into()),
        };
        hasher.update(&buf[..n]);
        total_len = total_len.saturating_add(n as u64);
    }

    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut out, "{byte:02x}");
    }
    Ok((out, total_len))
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

fn is_atomic_publish_unsupported(err: &std::io::Error) -> bool {
    err.kind() == ErrorKind::Unsupported
        || (cfg!(windows) && matches!(err.raw_os_error(), Some(1) | Some(50)))
}

#[cfg(windows)]
fn move_staged_file_no_replace_platform(tmp_path: &Path, dest_abs: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{ERROR_ALREADY_EXISTS, ERROR_FILE_EXISTS};
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

    fn encode_wide_nul(path: &Path) -> std::io::Result<Vec<u16>> {
        let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        if wide.contains(&0) {
            return Err(std::io::Error::new(
                ErrorKind::InvalidInput,
                "path contains interior NUL character",
            ));
        }
        wide.push(0);
        Ok(wide)
    }

    let src_wide = encode_wide_nul(tmp_path)?;
    let dst_wide = encode_wide_nul(dest_abs)?;
    // SAFETY: `src_wide` and `dst_wide` are valid NUL-terminated UTF-16 buffers that stay
    // live across the syscall. Passing flags `0` omits `MOVEFILE_REPLACE_EXISTING` and
    // `MOVEFILE_COPY_ALLOWED`, so Windows atomically renames `tmp_path` to `dest_abs` on the
    // same volume ONLY when `dest_abs` does not already exist.
    let moved = unsafe { MoveFileExW(src_wide.as_ptr(), dst_wide.as_ptr(), 0) };
    if moved != 0 {
        return Ok(());
    }

    let err = std::io::Error::last_os_error();
    if matches!(
        err.raw_os_error(),
        Some(code) if code == ERROR_ALREADY_EXISTS as i32 || code == ERROR_FILE_EXISTS as i32
    ) {
        return Err(std::io::Error::new(ErrorKind::AlreadyExists, err));
    }
    Err(err)
}

#[cfg(not(windows))]
fn move_staged_file_no_replace_platform(_tmp_path: &Path, _dest_abs: &Path) -> std::io::Result<()> {
    Err(std::io::Error::new(
        ErrorKind::Unsupported,
        "atomic no-replace file publication is not supported when hard_link is unavailable",
    ))
}

/// Atomically publish a fully staged sibling temp file into `dest_abs` without overwriting
/// any existing file at `dest_abs`.
///
/// Tries `std::fs::hard_link` first (removing `tmp_path` on success). When hard links are
/// unsupported (e.g. FAT32/exFAT), falls back on Windows to `MoveFileExW(..., 0)` without
/// `MOVEFILE_REPLACE_EXISTING`. Never opens `dest_abs` directly for writing.
fn publish_staged_file_no_replace(tmp_path: &Path, dest_abs: &Path) -> std::io::Result<()> {
    publish_staged_file_no_replace_with(
        tmp_path,
        dest_abs,
        |src, dst| std::fs::hard_link(src, dst),
        move_staged_file_no_replace_platform,
    )
}

fn publish_staged_file_no_replace_with<H, M>(
    tmp_path: &Path,
    dest_abs: &Path,
    mut hard_link_op: H,
    mut fallback_move_op: M,
) -> std::io::Result<()>
where
    H: FnMut(&Path, &Path) -> std::io::Result<()>,
    M: FnMut(&Path, &Path) -> std::io::Result<()>,
{
    match hard_link_op(tmp_path, dest_abs) {
        Ok(()) => {
            let _ = std::fs::remove_file(tmp_path);
            Ok(())
        }
        Err(err) if is_atomic_publish_unsupported(&err) => fallback_move_op(tmp_path, dest_abs),
        Err(err) => Err(err),
    }
}

fn write_bytes_atomic(abs: &Path, bytes: &[u8]) -> Result<i64, VaultError> {
    write_file_atomically_via_tmp(abs, |file| file.write_all(bytes))
}

pub(crate) fn write_file_atomically_via_tmp<F>(abs: &Path, write_fn: F) -> Result<i64, VaultError>
where
    F: FnOnce(&mut std::fs::File) -> std::io::Result<()>,
{
    let parent = match abs.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        Some(_) => Path::new("."),
        None => {
            return Err(VaultError::InvalidPath(format!(
                "missing parent directory for {}",
                abs.display()
            )));
        }
    };
    if parent != Path::new(".") {
        std::fs::create_dir_all(parent)?;
    }

    let seq = TMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(".mynotion-tmp-{}-{seq}.tmp", std::process::id()));

    {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        if let Err(err) = write_fn(&mut file).and_then(|_| file.sync_all()) {
            drop(file);
            let _ = std::fs::remove_file(&tmp_path);
            return Err(VaultError::Io(err));
        }
    }

    let mut rename_err = None;
    for attempt in 0..4 {
        match std::fs::rename(&tmp_path, abs) {
            Ok(()) => {
                rename_err = None;
                break;
            }
            Err(err)
                if cfg!(windows)
                    && err.kind() == ErrorKind::PermissionDenied
                    && attempt < 3 =>
            {
                rename_err = Some(err);
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(err) => {
                rename_err = Some(err);
                break;
            }
        }
    }

    if let Some(err) = rename_err {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(VaultError::Io(err));
    }

    let meta = std::fs::metadata(abs)?;
    Ok(metadata_mtime_ms(&meta))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app_paths::AppPaths;
    use std::path::PathBuf;
    use tempfile::tempdir;

    fn create_dir_junction_or_symlink(link: &std::path::Path, target: &std::path::Path) {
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
            std::os::unix::fs::symlink(target, link).expect("create symlink");
        }
    }

    #[test]
    fn test_sandbox_rejects_traversal_and_normalizes_windows_paths() {
        let tmp = tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        let outside_dir = tmp.path().join("outside");
        std::fs::create_dir_all(&vault_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();
        std::fs::write(outside_dir.join("secret.md"), "top secret").unwrap();

        let vault = VaultFs::open(vault_dir.clone()).unwrap();

        let (abs, norm) = vault.resolve_safe("dir\\sub\\a.md").unwrap();
        assert_eq!(norm, "dir/sub/a.md");
        assert!(abs.starts_with(vault.root()));

        assert!(matches!(
            vault.resolve_safe("../outside.md"),
            Err(VaultError::PathEscape(_))
        ));
        assert!(matches!(
            vault.resolve_safe("dir/../../outside.md"),
            Err(VaultError::PathEscape(_))
        ));
        assert!(matches!(
            vault.resolve_safe("C:\\outside.md"),
            Err(VaultError::PathEscape(_))
        ));
        assert!(matches!(
            vault.resolve_safe("/outside.md"),
            Err(VaultError::PathEscape(_))
        ));

        let junction_path = vault_dir.join("escape_link");
        create_dir_junction_or_symlink(&junction_path, &outside_dir);

        assert!(matches!(
            vault.resolve_safe("escape_link"),
            Err(VaultError::PathEscape(_))
        ));
        assert!(matches!(
            vault.resolve_safe("escape_link/secret.md"),
            Err(VaultError::PathEscape(_))
        ));
    }

    #[test]
    fn test_atomic_write_and_hash_receipt() {
        let tmp = tempdir().unwrap();
        let vault = VaultFs::open(tmp.path().to_path_buf()).unwrap();

        let body = "---\ntitle: \"测试笔记\"\n---\n\n# Hello Rust\n";
        let receipt = vault.write_note_atomic("notes/hello.md", body).unwrap();
        assert_eq!(receipt.rel_path, "notes/hello.md");
        assert_eq!(receipt.hash.len(), 64);
        assert!(receipt.mtime_ms > 0);

        let disk_bytes = std::fs::read(vault.root().join("notes").join("hello.md")).unwrap();
        assert_eq!(disk_bytes, body.as_bytes());

        let dir_entries: Vec<String> = std::fs::read_dir(vault.root().join("notes"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(dir_entries, vec!["hello.md".to_string()]);

        let read_back = vault.read_note("notes/hello.md").unwrap();
        assert_eq!(read_back.content, body);
        assert_eq!(read_back.hash, receipt.hash);
        assert_eq!(read_back.rel_path, "notes/hello.md");
    }

    #[test]
    fn test_sanitize_filename_windows_chars_and_collisions() {
        let sanitized = VaultFs::sanitize_filename("HTTP/2 vs gRPC: 性能对比?");
        for illegal in [':', '/', '\\', '?', '*', '<', '>', '|', '"'] {
            assert!(
                !sanitized.contains(illegal),
                "sanitized '{sanitized}' still contains '{illegal}'"
            );
        }
        assert!(sanitized.contains("性能对比"));
        assert!(!sanitized.is_empty());

        let tmp = tempdir().unwrap();
        let vault = VaultFs::open(tmp.path().to_path_buf()).unwrap();

        let p1 = vault
            .allocate_unique_note_path("docs", "HTTP/2 vs gRPC: 性能对比?")
            .unwrap();
        assert!(p1.starts_with("docs/") && p1.ends_with(".md"));
        vault.write_note_atomic(&p1, "# First").unwrap();

        let p2 = vault
            .allocate_unique_note_path("docs", "HTTP/2 vs gRPC: 性能对比?")
            .unwrap();
        assert_ne!(p2, p1);
        assert!(p2.starts_with("docs/") && p2.ends_with("-2.md"));
        vault.write_note_atomic(&p2, "# Second").unwrap();

        let p3 = vault
            .allocate_unique_note_path("docs", "HTTP/2 vs gRPC: 性能对比?")
            .unwrap();
        assert!(p3.ends_with("-3.md"));
    }

    #[test]
    fn test_save_asset_computes_depth_relative_path() {
        let tmp = tempdir().unwrap();
        let vault = VaultFs::open(tmp.path().to_path_buf()).unwrap();
        let png_bytes = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

        let saved = vault
            .save_asset("backend/rust/note.md", &png_bytes, "png")
            .unwrap();
        assert!(saved.asset_rel_path.starts_with("assets/"));
        assert!(saved.asset_rel_path.ends_with(".png"));
        assert!(saved.markdown_rel_path.starts_with("../../assets/"));
        assert_eq!(
            saved.markdown_rel_path,
            format!("../../{}", saved.asset_rel_path)
        );

        let disk_asset = vault.root().join(&saved.asset_rel_path);
        assert!(disk_asset.is_file());
        assert_eq!(std::fs::read(&disk_asset).unwrap(), png_bytes);

        let saved_root = vault.save_asset("note.md", &png_bytes, ".PNG").unwrap();
        assert_eq!(saved_root.markdown_rel_path, saved_root.asset_rel_path);
    }

    #[test]
    fn test_appdata_isolation_never_writes_inside_vault() {
        let tmp = tempdir().unwrap();
        let vault_root = tmp.path().join("my-vault");
        let app_data_root = tmp.path().join("appdata");
        std::fs::create_dir_all(&vault_root).unwrap();

        let vault = VaultFs::open(vault_root.clone()).unwrap();
        vault.write_note_atomic("intro.md", "# Intro").unwrap();

        let app_paths = AppPaths::new(app_data_root.clone());
        let global_dir = app_paths.ensure_global_dir().unwrap();
        let vault_data_dir = app_paths.ensure_vault_dir(vault.root()).unwrap();

        assert_eq!(global_dir, app_data_root.join("global"));
        assert!(global_dir.is_dir());

        let raw_canon = std::fs::canonicalize(&vault_root).unwrap();
        assert_eq!(vault_data_dir, app_paths.vault_dir(&raw_canon));
        let hash_segment = vault_data_dir.file_name().unwrap().to_string_lossy();
        assert_eq!(hash_segment.len(), 64);
        assert!(vault_data_dir.starts_with(app_data_root.join("vaults")));
        assert!(vault_data_dir.is_dir());

        let vault_entries: Vec<PathBuf> = std::fs::read_dir(&vault_root)
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();
        assert_eq!(vault_entries, vec![vault_root.join("intro.md")]);
    }

    #[test]
    fn test_allocate_unique_note_path_blocks_root_assets() {
        let tmp = tempdir().unwrap();
        let vault = VaultFs::open(tmp.path().to_path_buf()).unwrap();

        assert!(matches!(
            vault.allocate_unique_note_path("assets", "Sub"),
            Err(VaultError::InvalidPath(_))
        ));
        assert!(matches!(
            vault.allocate_unique_note_path("Assets/nested", "Sub"),
            Err(VaultError::InvalidPath(_))
        ));
        assert_eq!(
            vault.allocate_unique_note_path("Guides/assets", "Sub").unwrap(),
            "Guides/assets/Sub.md"
        );
    }

    #[test]
    fn test_starter_vault_creates_nested_emoji_free_pages() {
        let tmp = tempdir().unwrap();
        let starter_dir = tmp.path().join("starter");

        let vault = VaultFs::create_starter_vault(starter_dir).unwrap();
        let md_files = vault.list_md_files().unwrap();
        let expected = [
            "Welcome.md",
            "Welcome/Quick Start.md",
            "Architecture.md",
            "Architecture/Storage & Sync.md",
            "Projects.md",
            "Projects/Q4 Release.md",
        ];
        assert_eq!(md_files.len(), expected.len());
        for rel in expected {
            assert!(
                md_files.contains(&rel.to_string()),
                "missing starter note {rel} in {md_files:?}"
            );
            let note = vault.read_note(rel).unwrap();
            assert!(
                !note.content.contains("icon:"),
                "starter note {rel} must not contain icon: field"
            );
            let has_emoji = note.content.chars().any(|c| {
                ('\u{1F300}'..='\u{1FAFF}').contains(&c)
                    || ('\u{2600}'..='\u{27BF}').contains(&c)
                    || c == '\u{FE0F}'
            });
            assert!(!has_emoji, "starter note {rel} must be emoji-free");

            let meta = crate::vault::parser::extract_note_meta(rel, &note.content);
            assert!(meta.icon.is_none());
            assert!(
                !meta
                    .headings
                    .iter()
                    .any(|h| h.level == 1 && h.text.eq_ignore_ascii_case(&meta.title)),
                "starter note {rel} must not repeat frontmatter title '{}' as an H1",
                meta.title
            );
        }

        let projects = vault.read_note("Projects.md").unwrap();
        assert!(projects.content.contains(r#"source: ".""#));
    }

    #[test]
    fn test_starter_vault_list_tree_create_folder_and_trash() {
        let tmp = tempdir().unwrap();
        let starter_dir = tmp.path().join("starter");

        let vault = VaultFs::create_starter_vault(starter_dir).unwrap();
        let md_files = vault.list_md_files().unwrap();
        assert_eq!(md_files.len(), 6);
        assert!(md_files.contains(&"Welcome.md".to_string()));
        assert!(md_files.contains(&"Architecture.md".to_string()));
        assert!(md_files.contains(&"Projects.md".to_string()));

        // Hidden entries and root assets/ must be excluded from list_tree.
        std::fs::create_dir_all(vault.root().join(".git")).unwrap();
        std::fs::write(vault.root().join(".git").join("HEAD"), "ref: refs/heads/main").unwrap();
        std::fs::create_dir_all(vault.root().join("assets")).unwrap();
        std::fs::write(vault.root().join("assets").join("pic.png"), [1, 2, 3]).unwrap();

        let created_dir = vault.create_folder("sandbox\\rust").unwrap();
        assert_eq!(created_dir, "sandbox/rust");

        let tree = vault.list_tree().unwrap();
        let sandbox_node = tree
            .iter()
            .find(|n| n.name == "sandbox")
            .expect("sandbox dir in tree");
        assert!(sandbox_node.is_dir);
        assert_eq!(sandbox_node.children.len(), 1);
        assert_eq!(sandbox_node.children[0].rel_path, "sandbox/rust");
        assert!(!tree.iter().any(|n| n.name == ".git" || n.name == "assets"));

        vault.write_note_atomic("sandbox/rust/temp.md", "# Temp").unwrap();
        vault.delete_to_trash("sandbox/rust/temp.md").unwrap();
        assert!(matches!(
            vault.read_note("sandbox/rust/temp.md"),
            Err(VaultError::NotFound(_))
        ));
    }

    #[test]
    fn test_list_tree_skips_in_vault_junction_loop_without_overflow() {
        let tmp = tempdir().unwrap();
        let vault = VaultFs::open(tmp.path().to_path_buf()).unwrap();
        vault
            .write_note_atomic("Notes/Hello.md", "# Hello")
            .unwrap();
        vault.create_folder("Notes/Sub").unwrap();

        let sub_dir = vault.root().join("Notes").join("Sub");
        let loop_to_root = sub_dir.join("loop_to_root");
        let loop_to_parent = sub_dir.join("loop_to_parent");
        create_dir_junction_or_symlink(&loop_to_root, vault.root());
        create_dir_junction_or_symlink(&loop_to_parent, &vault.root().join("Notes"));

        let files = vault.list_md_files().unwrap();
        assert_eq!(files, vec!["Notes/Hello.md".to_string()]);

        #[cfg(windows)]
        {
            let (_, norm) = vault.resolve_safe("notes\\hello.md").unwrap();
            assert_eq!(norm, "Notes/Hello.md");
        }
    }

    #[test]
    fn test_delete_to_trash_in_test_mode_removes_files_and_dirs_without_os_recycle_bin() {
        let tmp = tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        let outside_dir = tmp.path().join("outside");
        std::fs::create_dir_all(&vault_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        let outside_keep = outside_dir.join("keep.txt");
        std::fs::write(&outside_keep, "must stay").unwrap();

        let vault = VaultFs::open(vault_dir).unwrap();
        vault.write_note_atomic("folder/a.md", "# A").unwrap();
        vault.write_note_atomic("folder/sub/b.md", "# B").unwrap();

        vault.delete_to_trash("folder/a.md").unwrap();
        assert!(matches!(
            vault.read_note("folder/a.md"),
            Err(VaultError::NotFound(_))
        ));

        // Deleting an entire nested folder works inside #[cfg(test)] too
        vault.delete_to_trash("folder").unwrap();
        assert!(!vault.root().join("folder").exists());
        assert_eq!(std::fs::read_to_string(&outside_keep).unwrap(), "must stay");
    }

    #[test]
    fn test_list_tree_excludes_case_insensitive_root_assets_but_keeps_nested() {
        let tmp = tempdir().unwrap();
        let vault = VaultFs::open(tmp.path().to_path_buf()).unwrap();
        std::fs::create_dir_all(vault.root().join("Assets")).unwrap();
        std::fs::write(vault.root().join("Assets").join("banner.png"), [1, 2, 3]).unwrap();
        vault
            .write_note_atomic("Assets/ignored.md", "# Ignored")
            .unwrap();
        vault.write_note_atomic("Intro.md", "# Intro").unwrap();
        vault
            .write_note_atomic("Guides/assets/diagram.md", "# Nested")
            .unwrap();

        let tree = vault.list_tree().unwrap();
        assert!(
            !tree.iter().any(|n| n.name.eq_ignore_ascii_case("assets")),
            "Vault-root Assets/ must be excluded case-insensitively from list_tree: {tree:?}"
        );
        assert!(tree.iter().any(|n| n.rel_path == "Intro.md"));
        let guides = tree
            .iter()
            .find(|n| n.rel_path == "Guides")
            .expect("Guides folder should remain");
        assert!(guides
            .children
            .iter()
            .any(|n| n.rel_path == "Guides/assets"));
    }

    #[test]
    fn test_import_asset_from_path_streams_video_dedupes_and_rejects_disallowed_ext() {
        let tmp = tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        let outside_dir = tmp.path().join("outside");
        std::fs::create_dir_all(&vault_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        let vault = VaultFs::open(vault_dir).unwrap();

        // Create a temporary .mp4 (> 64 KiB to exercise multi-chunk streaming buffer) outside the Vault.
        let mut video_bytes = Vec::with_capacity(150_000);
        for i in 0..150_000usize {
            video_bytes.push((i % 251) as u8);
        }
        let video_src = outside_dir.join("demo-clip.MP4");
        std::fs::write(&video_src, &video_bytes).unwrap();

        let first = vault
            .import_asset_from_path("Guides/Demo.md", &video_src)
            .unwrap();
        assert!(first.asset_rel_path.starts_with("assets/"));
        assert!(first.asset_rel_path.ends_with(".mp4"));
        assert!(first.markdown_rel_path.starts_with("../assets/"));
        assert_eq!(
            first.markdown_rel_path,
            format!("../{}", first.asset_rel_path)
        );

        let disk_asset = vault.root().join(&first.asset_rel_path);
        assert!(disk_asset.is_file());
        assert_eq!(std::fs::read(&disk_asset).unwrap(), video_bytes);

        // Importing the exact same .mp4 again deduplicates to the same asset_rel_path.
        let video_copy = outside_dir.join("duplicate-name.mp4");
        std::fs::write(&video_copy, &video_bytes).unwrap();
        let second = vault
            .import_asset_from_path("Guides/Nested/Other.md", &video_copy)
            .unwrap();
        assert_eq!(second.asset_rel_path, first.asset_rel_path);
        assert_eq!(
            second.markdown_rel_path,
            format!("../../{}", first.asset_rel_path)
        );

        // Disallowed extensions (.exe, .svg) and directories must fail with InvalidPath.
        let exe_path = outside_dir.join("payload.exe");
        std::fs::write(&exe_path, b"MZ").unwrap();
        assert!(matches!(
            vault.import_asset_from_path("Guides/Demo.md", &exe_path),
            Err(VaultError::InvalidPath(_))
        ));

        let svg_path = outside_dir.join("xss.svg");
        std::fs::write(&svg_path, b"<svg onload=alert(1)></svg>").unwrap();
        assert!(matches!(
            vault.import_asset_from_path("Guides/Demo.md", &svg_path),
            Err(VaultError::InvalidPath(_))
        ));

        assert!(matches!(
            vault.import_asset_from_path("Guides/Demo.md", &outside_dir),
            Err(VaultError::InvalidPath(_))
        ));

        assert!(matches!(
            vault.import_asset_from_path("../Escape.md", &video_src),
            Err(VaultError::PathEscape(_))
        ));

        let missing_src = outside_dir.join("missing.mp4");
        assert!(matches!(
            vault.import_asset_from_path("Guides/Demo.md", &missing_src),
            Err(VaultError::NotFound(_))
        ));
    }

    #[test]
    fn test_stream_sha256_and_len_retries_on_interrupted() {
        struct InterruptedReader {
            chunks: Vec<std::io::Result<Vec<u8>>>,
            pos: usize,
        }

        impl std::io::Read for InterruptedReader {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if self.pos >= self.chunks.len() {
                    return Ok(0);
                }
                let idx = self.pos;
                self.pos += 1;
                match &self.chunks[idx] {
                    Ok(bytes) => {
                        let n = bytes.len().min(buf.len());
                        buf[..n].copy_from_slice(&bytes[..n]);
                        Ok(n)
                    }
                    Err(err) => Err(std::io::Error::new(err.kind(), err.to_string())),
                }
            }
        }

        let mut reader = InterruptedReader {
            chunks: vec![
                Err(std::io::Error::from(std::io::ErrorKind::Interrupted)),
                Ok(b"hello ".to_vec()),
                Err(std::io::Error::from(std::io::ErrorKind::Interrupted)),
                Ok(b"world".to_vec()),
            ],
            pos: 0,
        };
        let (hash, len) = stream_sha256_and_len(&mut reader).unwrap();
        assert_eq!(len, 11);
        assert_eq!(hash, sha256_hex(b"hello world"));
    }

    #[test]
    fn test_create_note_atomic_unique_advances_on_existing_and_raced_collision() {
        let tmp = tempdir().unwrap();
        let vault = VaultFs::open(tmp.path().to_path_buf()).unwrap();

        let (p1, r1) = vault
            .create_note_atomic_unique("Imported", "Meeting", "# Existing 1\n")
            .unwrap();
        assert_eq!(p1, "Imported/Meeting.md");
        assert_eq!(r1.rel_path, "Imported/Meeting.md");
        assert_eq!(r1.hash, sha256_hex(b"# Existing 1\n"));
        assert!(r1.mtime_ms > 0);

        // Existing primary slot must remain untouched and advance to -2.md.
        let (p2, r2) = vault
            .create_note_atomic_unique("Imported", "Meeting", "# Second Copy\n")
            .unwrap();
        assert_eq!(p2, "Imported/Meeting-2.md");
        assert_eq!(r2.rel_path, "Imported/Meeting-2.md");
        assert_eq!(vault.read_note("Imported/Meeting.md").unwrap().content, "# Existing 1\n");
        assert_eq!(vault.read_note("Imported/Meeting-2.md").unwrap().content, "# Second Copy\n");

        // Simulate a concurrent race creating -3.md right before hard_link publishes it:
        // create-only hard_link must fail with AlreadyExists and advance to -4.md without overwrite.
        let raced_abs = vault.root().join("Imported").join("Meeting-3.md");
        let mut raced = false;
        let (p4, r4) = vault
            .create_note_atomic_unique_with_before_link(
                "Imported",
                "Meeting",
                "# Fourth Copy\n",
                |cand_rel, _| {
                    if !raced && cand_rel == "Imported/Meeting-3.md" {
                        raced = true;
                        std::fs::write(&raced_abs, "# Raced Concurrent Note\n").unwrap();
                    }
                },
            )
            .unwrap();
        assert!(raced);
        assert_eq!(p4, "Imported/Meeting-4.md");
        assert_eq!(r4.rel_path, "Imported/Meeting-4.md");
        assert_eq!(
            vault.read_note("Imported/Meeting-3.md").unwrap().content,
            "# Raced Concurrent Note\n"
        );
        assert_eq!(
            vault.read_note("Imported/Meeting-4.md").unwrap().content,
            "# Fourth Copy\n"
        );

        // Temp staging files must always be cleaned up.
        let leftovers: Vec<_> = std::fs::read_dir(vault.root().join("Imported"))
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().contains(".mynotion-tmp-"))
            .collect();
        assert!(leftovers.is_empty(), "leftover tmp files found: {leftovers:?}");
    }

    #[cfg(windows)]
    #[test]
    fn test_publish_staged_file_no_replace_windows_movefileex_fallback_and_collision() {
        let tmp = tempdir().unwrap();
        let vault = VaultFs::open(tmp.path().to_path_buf()).unwrap();

        let simulate_hard_link_unsupported = |tmp_path: &Path, dest_abs: &Path| {
            publish_staged_file_no_replace_with(
                tmp_path,
                dest_abs,
                |_, _| {
                    Err(std::io::Error::new(
                        ErrorKind::Unsupported,
                        "simulated FAT32/exFAT hard_link unsupported",
                    ))
                },
                move_staged_file_no_replace_platform,
            )
        };

        // 1. Fresh file publishes complete content atomically via MoveFileExW(..., 0).
        let fresh_body = "# Fresh FAT32 Note\n\nComplete payload.\n";
        let (p1, r1) = vault
            .create_note_atomic_unique_with_publisher(
                "Imported",
                "Fresh",
                fresh_body,
                |_, _| {},
                simulate_hard_link_unsupported,
            )
            .unwrap();
        assert_eq!(p1, "Imported/Fresh.md");
        assert_eq!(r1.rel_path, "Imported/Fresh.md");
        assert_eq!(r1.hash, sha256_hex(fresh_body.as_bytes()));
        assert_eq!(vault.read_note("Imported/Fresh.md").unwrap().content, fresh_body);

        // 2. Raced collision on Meeting.md: MoveFileExW(..., 0) fails with ERROR_ALREADY_EXISTS
        // mapped to ErrorKind::AlreadyExists without overwriting Meeting.md, then advances to
        // Meeting-2.md and publishes complete content atomically.
        let raced_abs = vault.root().join("Imported").join("Meeting.md");
        let mut raced = false;
        let new_body = "# New Note After MoveFileExW Collision\n";
        let (p2, r2) = vault
            .create_note_atomic_unique_with_publisher(
                "Imported",
                "Meeting",
                new_body,
                |cand_rel, _| {
                    if !raced && cand_rel == "Imported/Meeting.md" {
                        raced = true;
                        std::fs::write(&raced_abs, "# Existing Untouched Note\n").unwrap();
                    }
                },
                simulate_hard_link_unsupported,
            )
            .unwrap();
        assert!(raced);
        assert_eq!(p2, "Imported/Meeting-2.md");
        assert_eq!(r2.rel_path, "Imported/Meeting-2.md");
        assert_eq!(r2.hash, sha256_hex(new_body.as_bytes()));
        assert_eq!(
            vault.read_note("Imported/Meeting.md").unwrap().content,
            "# Existing Untouched Note\n"
        );
        assert_eq!(
            vault.read_note("Imported/Meeting-2.md").unwrap().content,
            new_body
        );

        let leftovers: Vec<_> = std::fs::read_dir(vault.root().join("Imported"))
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().contains(".mynotion-tmp-"))
            .collect();
        assert!(leftovers.is_empty(), "leftover tmp files found: {leftovers:?}");
    }

    #[test]
    fn test_create_note_atomic_unique_returns_error_without_creating_dest_when_atomic_publish_unsupported()
    {
        let tmp = tempdir().unwrap();
        let vault = VaultFs::open(tmp.path().to_path_buf()).unwrap();

        let err = vault
            .create_note_atomic_unique_with_publisher(
                "Imported",
                "NeverPartial",
                "# Must Never Be Exposed Partially\n",
                |_, _| {},
                |tmp_path, dest_abs| {
                    publish_staged_file_no_replace_with(
                        tmp_path,
                        dest_abs,
                        |_, _| {
                            Err(std::io::Error::new(
                                ErrorKind::Unsupported,
                                "simulated hard_link unsupported",
                            ))
                        },
                        |_, _| {
                            Err(std::io::Error::new(
                                ErrorKind::Unsupported,
                                "simulated no atomic no-replace primitive",
                            ))
                        },
                    )
                },
            )
            .expect_err("must fail when no atomic no-replace publish primitive is supported");

        match err {
            VaultError::Io(io_err) => {
                assert_eq!(io_err.kind(), ErrorKind::Unsupported);
                assert!(
                    io_err.to_string().contains("atomic no-replace"),
                    "unexpected error message: {io_err}"
                );
            }
            other => panic!("expected VaultError::Io(Unsupported), got {other:?}"),
        }

        let dest_abs = vault.root().join("Imported").join("NeverPartial.md");
        assert!(
            std::fs::symlink_metadata(&dest_abs).is_err(),
            "dest_abs must never be created when atomic publish is unsupported"
        );

        // Both dest_abs and the sibling .mynotion-tmp-* staging file must be absent.
        let entries: Vec<String> = std::fs::read_dir(vault.root().join("Imported"))
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert!(
            entries.is_empty(),
            "expected no partial note or leftover temp files, found: {entries:?}"
        );
    }
}
