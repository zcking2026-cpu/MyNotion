pub use crate::app_paths::{canonical_vault_key, sha256_hex, strip_windows_verbatim};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering as CmpOrdering;
use std::collections::HashSet;
use std::io::{ErrorKind, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use thiserror::Error;

static TMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

const FORBIDDEN_FILENAME_CHARS: &[char] = &[':', '/', '\\', '?', '*', '<', '>', '|', '"'];

const WINDOWS_RESERVED_STEMS: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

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

        let upper_base = stem
            .split('.')
            .next()
            .unwrap_or(&stem)
            .to_ascii_uppercase();
        if WINDOWS_RESERVED_STEMS.contains(&upper_base.as_str()) {
            stem.push_str("-note");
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

        let mut stem = Self::sanitize_filename(title);
        if stem.to_ascii_lowercase().ends_with(".md") && stem.len() > 3 {
            let without_ext = stem[..stem.len() - 3]
                .trim_matches(|c: char| c.is_whitespace() || c == '.' || c == '-')
                .to_string();
            if !without_ext.is_empty() {
                stem = without_ext;
            }
        }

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

        let depth = note_norm.split('/').count().saturating_sub(1);
        let markdown_rel_path = format!("{}{}", "../".repeat(depth), asset_rel_path);

        Ok(SavedAsset {
            asset_rel_path,
            markdown_rel_path,
        })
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

fn metadata_mtime_ms(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

fn write_bytes_atomic(abs: &Path, bytes: &[u8]) -> Result<i64, VaultError> {
    let parent = abs.parent().ok_or_else(|| {
        VaultError::InvalidPath(format!("missing parent directory for {}", abs.display()))
    })?;
    std::fs::create_dir_all(parent)?;

    let seq = TMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(".mynotion-tmp-{}-{seq}.tmp", std::process::id()));

    {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        if let Err(err) = file.write_all(bytes).and_then(|_| file.sync_all()) {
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
}
