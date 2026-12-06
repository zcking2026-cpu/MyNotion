# MyNotion: Standalone `.md` File Loading & Direct Markdown Auto-Rendering Design

Date: 2026-12-06  
Status: Revised after CrossVerify & Builder Check (pending user approval)  
Chosen Approach: **Option A — Explicit External-File Tabs + Unified Tiptap/NotionEditor Visual/Split/Source Pipeline**

---

## 1. Intent & Why

Users expect a local-first Markdown workspace on Windows to work both as:
1. **A full desktop Markdown file editor** — opening any `.md` / `.markdown` file from Windows Explorer via **right-click "Open with"**, **default `.md` editor double-click**, **drag-and-drop into the app window**, or an **in-app file picker**, editing and saving **in-place** without copying the file or indexing unrelated folders (such as the user's Desktop).
2. **A frictionless direct Markdown writing environment** — typing or pasting full Markdown syntax directly with immediate, accurate auto-rendering, plus an on-demand switch between **Visual (WYSIWYG)**, **Split (Markdown source + live rendered preview)**, and **Source (raw Markdown)** modes without silent reformatting.

Today, MyNotion can only open folders as Vaults (`WelcomeScreen` / `Sidebar` folder switcher), lacks single-instance CLI argument forwarding and Windows `.md` file association support, does not convert pasted Markdown or several common typed Markdown constructs (H4–H6, inline links/images, GFM tables, Mermaid fences, `$$` + Enter), and has no Source or Split live-preview mode.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- Open `.md` and `.markdown` files from:
  1. Cold-start OS CLI launch (`mynotion.exe "path\to\file.md"`),
  2. Warm single-instance handoff (double-clicking a `.md` file when MyNotion is already running focuses the window and opens the file without launching a duplicate process),
  3. Native OS drag-and-drop of `.md` / `.markdown` file(s) onto Welcome Screen or Workspace (while preserving OS media drops),
  4. In-app file picker ("Open `.md` File..." on Welcome Screen / Sidebar / Command Palette / `Ctrl+O`).
- Support Windows right-click **"Open with"** and setting MyNotion as **Default `.md` Editor** for both packaged installers (`tauri.conf.json` `bundle.fileAssociations`) and standalone portable `mynotion.exe` (via per-user `HKCU` registry registration in Settings, requiring zero UAC admin rights).
- Allow opening and editing standalone external `.md` files **in-place** both alongside an active Vault and with **no Vault open** (zero-Vault standalone mode), with atomic writes, write-time conflict/deletion recovery, live external change watching, safe relative media rendering, and an optional one-click "Import to Vault" action.
- Upgrade direct Markdown authoring in Visual mode:
  - Full H1–H6 parity across schema, parser, serializer, folding, outline, and typography.
  - Complete live Markdown input triggers (inline links, standalone images, highlights, Mermaid fences, `$$` + Enter math blocks, GFM pipe tables, IME-safe Enter triggers).
  - Smart Markdown paste conversion aligned with `src/lib/markdown/parse.ts` that preserves existing image-file paste, standalone URL bookmark paste, link-on-paste, rich HTML paste, literal code-block paste, and explicit plain-text paste (`Ctrl+Shift+V`).
- Provide a clean 3-mode editor switcher (**Visual** | **Split** | **Source**) backed by a single authoritative Markdown buffer (`tab.content`), reusing `NotionEditor` + display-only page chrome in a strict passive preview mode (`previewMode={true}`) so Split preview renders Mermaid, KaTeX, Callouts, Toggles, Columns, Tables, and local media identically to Visual mode.

### Non-Goals
- Replacing the Source textarea with a full CodeMirror 6 / Monaco IDE engine.
- Building a second, separate HTML Markdown renderer for Split preview.
- Supporting true inline images (`inline: true`) inside mid-sentence paragraphs (images remain block-level `ImageEnhanced` nodes matching `parse.ts`).
- Indexing standalone external files into Vault SQLite FTS5 search, backlinks, version history, or database views (unless the user explicitly imports the file into a Vault).
- Supporting ZIP Export or AI Workspace sessions for standalone external files without a Vault.
- Rewriting legacy Vault-dialog IPC commands (`open_vault`, `import_vault_asset_from_path`, `export_note_bundle`) to use opaque handles (those existing trusted-local-webview flows are documented in Section 4).
- Bypassing Windows 10/11 `UserChoice` hash protection programmatically (we register HKCU ProgID + `OpenWithProgids` + `RegisteredApplications` + `Capabilities` cleanly and provide a one-click button to open Windows Default Apps settings for final user selection).

### Anti-Goals (Failure Conditions)
- **Promoting arbitrary parent folders into Vaults:** Double-clicking `C:\Users\...\Desktop\README.md` must NEVER index the Desktop folder or displace the user's open Vault tabs.
- **Unbounded standalone file access:** New standalone Markdown commands must NEVER accept raw renderer-supplied filesystem paths to read, write, watch, resolve media for, or import arbitrary host files.
- **Recursive asset scope leaks:** Rendering a relative image inside `Desktop\README.md` must NEVER call `asset_protocol_scope().allow_directory(Desktop, true)`.
- **Silent file reformatting or frontmatter injection:** Switching `Visual ↔ Split ↔ Source` without making a Visual edit must leave untouched frontmatter, BOM, blank lines, and CRLF/LF endings byte-for-byte unchanged; opening a plain frontmatter-less external `.md` (like a Git `README.md`) must NOT inject Notion YAML frontmatter.
- **Silent draft loss on conflict or window close:** Saving a changed/deleted external file must route to recovery, and closing the app window while any draft remains unsaved, conflicted, deleted-on-disk, or failed to save must abort close until the user resolves or explicitly discards it.

---

## 3. Architectural Approaches Evaluated

Evaluated blindly with CrossVerify (`aud_38143cc655605d76`, `codex/gpt-6.2-sol`) before drafting this spec:

| Option | Summary | Trade-offs | Verdict |
| --- | --- | --- | --- |
| **A (Selected)** | Explicit backend external-file grant registry (opaque `external_id`) + zero-Vault standalone tabs + unified Tiptap/NotionEditor pipeline for `Visual \| Split \| Source` | Requires discriminated tab identity (`vault` vs `external`), write-time conflict checks, window-close draft guard, and passive `previewMode` across preview editor & page chrome; preserves Vault sandbox and guarantees 100% Visual/Split rendering parity with minimal dependencies. | **Unanimously recommended (Host + CrossVerify) & selected by user** |
| **B** | Vault-only storage (open parent folder as Vault or copy-import) + Visual/Raw toggle | Minimal backend changes, but opening a Desktop `.md` indexes the Desktop and displaces the active Vault; copying edits the wrong file; no live Split preview. | Infeasible |
| **C** | External-file registry (same as A) + CodeMirror 6 + separate HTML Split preview renderer | Richer source editor, but adds large dependencies and creates dual-renderer drift (existing Rust HTML exporter does not render Mermaid/KaTeX). | Risky |

---

## 4. Core System Invariants & Trust Boundaries

1. **Vault Sandbox Preservation (`INV-1`):** `VaultFs` remains strictly rooted inside the active Vault directory. No external-file code path weakens `VaultFs::resolve_safe`.
2. **Standalone External Markdown Grant Boundary (`INV-2`):** All standalone external Markdown IPC commands (`read_external_markdown`, `write_external_markdown`, `close_external_markdown`, `resolve_external_media_asset`, `import_external_markdown_to_vault`) NEVER accept raw host file paths from the renderer. Every external document is addressed exclusively by an opaque `external_id` (UUID v4) minted inside Rust by trusted OS intake:
   - Cold-start CLI arguments (`std::env::args_os().skip(1)`),
   - Single-instance forwarded `(args, cwd)` (`tauri-plugin-single-instance`),
   - Native Tauri window `WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. })`,
   - Rust-side native file dialog (`tauri-plugin-dialog` `DialogExt::dialog().file()...` invoked inside `pick_and_open_markdown_files`).
   - *Existing IPC Trust Scope (documented explicitly):* Pre-existing Vault-scoped commands (`open_vault`, `create_starter_vault`, `import_vault_asset_from_path`, `export_note_bundle`) continue to operate under the repository's existing trusted-local-webview assumption where the frontend invokes the native dialog plugin and passes the chosen path; tightening those legacy Vault commands is explicitly out of scope for this milestone.
3. **Shared Handle-Bound Use-Time Validation (`INV-3`):** Every Rust operation touching a granted external Markdown file (`read`, `write` pre-commit check, `ExternalFileWatcher` hashing, `import`) uses a single shared helper `open_validated_external_file(grant)` that opens the target without following unexpected retargets, binds target validation directly to the **opened OS handle** (`GetFinalPathNameByHandleW` on Windows / `fstat` device+inode & path check on Unix — failing closed if handle identity does not match `grant.canonical_path` or is not a regular file), reads from that **same opened `File` handle** with a strict bounded cap (`MAX_EXTERNAL_MD_BYTES = 10 * 1024 * 1024` via `.take(MAX + 1)`), and validates UTF-8. Every external write mode (`Normal`, `KeepMine`, `Restore`) enforces `content.len() <= MAX_EXTERNAL_MD_BYTES` **before** staging any temp file. Every external relative media lookup (both rendering and import-with-override) uses a single shared helper `validate_and_open_external_media(parent_dir, rel_src)` that opens the media target, verifies handle-bound final path containment under `grant.parent_dir` (blocking symlink escapes), checks safe media extensions on **both** `rel_src` and the handle's resolved final path, checks regular-file metadata on that handle, and streams bytes from that **same opened handle** on import (failing safely if handle-to-parent verification cannot be established).
4. **Scoped Asset Access vs. Grant Revocation Lifetime (`INV-4`):** Standalone external files NEVER call `asset_protocol_scope().allow_directory(...)`. Resolved relative media files are granted individually via `asset_protocol_scope().allow_file(&canonical_asset)`. Two distinct lifetimes apply:
   - **Document-Grant Lifetime (Backend & Frontend Cache):** Closing an external tab immediately revokes its `external_id` in `ExternalFileRegistry`, stops watching its path, blocks any future `read`/`write`/`resolve_external_media_asset`/`import` call for that ID, and evicts its frontend cached media URLs.
   - **WebView Asset-Protocol Lifetime (Process-Lifetime):** Because Tauri 2.13's `asset_protocol_scope()` has irreversible `forbid_*` semantics with no `unforbid`/`clear` API (`src-tauri/src/lib.rs:1041`), individual media files previously granted via `allow_file(&canonical_asset)` remain readable via `asset://` until process exit (matching existing multi-Vault behavior so shared media across tabs or reopening the same file never breaks).
5. **Single Authoritative Markdown Buffer & Passive Split Preview (`INV-5`):** Each `OpenNoteTab` maintains one authoritative `content: string` buffer. Source edits update `tab.content` directly; Visual edits serialize into `tab.content` only on real ProseMirror `docChanged` user edits; the entire Split preview pane (including `PageHeader`, `PropertiesBar`, `NotionEditor`, and embedded database views) is strictly display-only and emits zero buffer mutations or Vault persistence side effects.

---

## 5. Detailed Design — Part 1: Standalone `.md` Loading & Windows Integration

### 5.1 Unified Rust Intake Pipeline, Lock-Coherent Delivery & Single-Instance Forwarding

Add `tauri-plugin-single-instance = "2.5"` to `src-tauri/Cargo.toml` and `winreg = "0.55"` + `windows-sys` (`Win32_UI_Shell` feature) under `[target.'cfg(windows)'.dependencies]`.

New Rust module `src-tauri/src/vault/external.rs` owns:
- **`OpenDeliveryState`** (protected by ONE `Mutex<OpenDeliveryState>` in `AppState`):
  ```rust
  pub struct PendingOpenEnvelope {
      pub request_id: u64,
      pub targets: Vec<MarkdownOpenTarget>,
  }

  pub struct OpenDeliveryState {
      next_listener_id: u64,
      next_request_id: u64,
      active_listener_id: Option<u64>,
      pending: Vec<PendingOpenEnvelope>,
  }
  ```
  - **Ack-Based StrictMode & Remount-Safe Delivery Protocol (`F-001`):**
    1. Every producer (cold start, single-instance handoff, native drop) acquires the `OpenDeliveryState` mutex, allocates `request_id = next_request_id + 1`, and **always** pushes `PendingOpenEnvelope { request_id, targets }` into `state.pending` (keeping ownership in Rust until acknowledged!). If `active_listener_id.is_some()`, it also emits `"app:open-markdown"` with that envelope (so live listeners process immediately).
    2. Frontend tracks a module-scoped monotonic `subscriptionGen` counter (`++nextSubscriptionGen` synchronously inside each effect mount). It subscribes to `"app:open-markdown"` FIRST, then invokes `register_open_listener(subscriptionGen)`. Rust locks `OpenDeliveryState` and accepts registration **only if `subscriptionGen > highest_seen_gen`** (returning `{ accepted: false, pending: [] }` if a delayed mount #1 arrives after mount #2 already registered or unregistered!), setting `active_listener_id = Some(subscriptionGen)` and returning `{ accepted: true, listener_id: subscriptionGen, pending: state.pending.clone() }`.
    3. Only after a live frontend listener accepts an envelope (checking its own `subscriptionGen` is still active), it calls `ack_open_requests(listener_id, request_ids)`, which locks `OpenDeliveryState` and removes matching `request_id`s ONLY if `active_listener_id == Some(listener_id)`.
    4. On cleanup/unmount (including React StrictMode double-mount), frontend marks its local subscription inactive, unsubscribes, and invokes `unregister_open_listener(subscriptionGen)`, which advances `highest_seen_gen = highest_seen_gen.max(subscriptionGen)` and clears `active_listener_id` ONLY if `active_listener_id == Some(subscriptionGen)` (so a delayed registration or stale cleanup from mount #1 can NEVER displace mount #2!).
    5. Frontend `openMarkdownTargets` deduplicates idempotently by `request_id`, `external_id`, and `(vault_hash, rel_path)` so replay + live event delivery never duplicates tabs.

- **`ExternalFileRegistry`** (stored in `AppState`):
  - `grants: Mutex<HashMap<String, ExternalFileGrant>>` (`external_id -> { id, canonical_path, display_name, parent_dir, write_lock: Arc<Mutex<()>> }`)
  - `by_canonical_path: HashMap<PathBuf, String>` (case-folded normalized key on Windows so the same physical file always maps to one `external_id`)
  - `self_writes: Arc<SelfWriteTracker>` (keyed by `external_id`)
  - `watcher: Mutex<Option<ExternalFileWatcher>>` (watches deduplicated parent directories of open grants with `RecursiveMode::NonRecursive`; filters events strictly to granted canonical paths; reads changed files exclusively via `open_validated_external_file(grant)` to compute SHA-256 and suppress self-writes; emits `"external:fs-event"` with `{ kind: "modified" | "removed", external_id, hash? }`).

- **Single Shared Vault-Eligibility Predicate (`classify_vault_eligible_path`)**:
  Used identically by **both** intake routing and post-`openVault` reconciliation:
  ```rust
  /// Returns `Some(norm_rel_path)` iff `canonical_path` is strictly inside `vault_root`,
  /// has `.md` extension (case-insensitive, matching `VaultFs::is_markdown_filename`),
  /// contains no hidden `.` path segments, and is not inside root `assets/` (case-insensitive).
  pub fn classify_vault_eligible_path(vault_root: &Path, canonical_path: &Path) -> Option<String>
  ```
  - Note: `.markdown` files (even physically located inside a Vault folder) return `None` because `VaultFs` discovery/watcher/indexing (`src-tauri/src/vault/fs.rs:630,910`) supports `.md` only; `.markdown` files therefore stay cleanly external with full external watching and conflict protection.

- **Unified Intake Function `ingest_os_markdown_paths(state, app, raw_paths, base_cwd)`**:
  1. Resolves each raw path against `base_cwd` (critical for relative CLI args from cold start or warm second-instance `cwd`).
  2. Skips CLI flags (args starting with `-` that are not existing files) and ignores non-`.md`/`.markdown` files in multi-file drops/CLI args; returns clear error for unreadable/oversized/non-UTF-8 Markdown files.
  3. Canonicalizes path (`VaultFs`-consistent canonicalization) and checks regular file + `.md`/`.markdown` extension.
  4. **Origin-Bound Routing & Single-Owner Invariant (`F-002`, `F-003`):**
     - **Existing External Ownership First:** If an active external grant ALREADY exists in `ExternalFileRegistry` for `canonical_path` (whether clean pending promotion, dirty, or conflicted), intake ALWAYS returns `ExternalFile` with that existing `external_id` so repeated opens focus the existing writable owner until promotion explicitly commits!
     - Otherwise, if an `ActiveVault` is open AND `classify_vault_eligible_path(fs.root(), &canonical_path)` returns `Some(rel_path)`:
       - Captures `vault_hash` from the active Vault AND mints an OS-authorized `fallback_external_id` grant (not yet watched until fallback is used, or cleaned up on Vault commit):
         ```rust
         #[derive(Debug, Clone, Serialize)]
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
         }
         ```
       - **Both-Side Vault Identity Verification (`F-002`):** Frontend requires **both** checks across the async boundary:
         1. Captures `capturedVaultGeneration` and `currentVaultHash` before reading; keys in-flight note-open deduplication by `(capturedVaultGeneration, currentVaultHash, relPath)`.
         2. Passes `expected_vault_hash = Some(target.vault_hash)` to `read_note_file`, which validates `expected_vault_hash` **while holding the `ActiveVault` lock** when capturing the backend read context (returning `VaultMismatch` if the backend Vault switched or closed).
         3. Before committing the Vault tab into Zustand state, rechecks `vaultGeneration === capturedVaultGeneration && vaultHash === target.vault_hash`.
         4. Only AFTER the Vault tab commits does frontend release `fallback_external_id` via `close_external_markdown`. If EITHER check fails (backend `VaultMismatch` OR frontend generation changed), frontend preserves `fallback_external_id` and opens it as an external tab via `read_external_markdown(fallback_external_id)` (attaching its watcher) — never opening the wrong Vault's note and never dropping the open request!
     - Otherwise: registers/reuses external grant, attaches watcher, reads via `open_validated_external_file`, and returns `MarkdownOpenTarget::ExternalFile`.

- **4 Intake Entry Points:**
  1. **Cold-start CLI (`lib.rs` `setup`):** Parses `std::env::args_os().skip(1)` with `std::env::current_dir()`, ingests valid Markdown paths, and queues them under `OpenDeliveryState`.
  2. **Warm single-instance (`tauri_plugin_single_instance::init`):** Registered **first** in `tauri::Builder::default()`. Callback receives `(app, argv, cwd)`:
     - Unminimizes, shows, and focuses `"main"` window.
     - Calls `ingest_os_markdown_paths(&state, &app, argv.into_iter().skip(1), Some(PathBuf::from(cwd)))` and delivers via `OpenDeliveryState`.
  3. **Native Window Drag-and-Drop (`on_window_event` in `lib.rs`, `F-010`):**
     - On Windows with Tauri v2's default `dragDropEnabled: true`, OS Explorer drops arrive at Rust `WindowEvent::DragDrop` rather than DOM `handleDrop`. Therefore Rust handles **all 3 drop classes** explicitly:
       - **Markdown-only drop (`.md` / `.markdown`):** On `Enter`/`Over`, emits `"app:md-drag-state"` (`{ dragging: true, count }`); on `Leave`/`Drop`, clears it (`dragging: false`). On `Drop`, runs `ingest_os_markdown_paths` and delivers via `OpenDeliveryState`.
       - **Media-only drop (safe raster images `.png`/`.jpg`/`.jpeg`/`.gif`/`.webp`/`.avif`/`.bmp`):** On `Drop`, emits `"app:drop-media-files"` carrying validated paths (or Rust imports directly when active Vault note is open, reusing `import_vault_asset_from_path`) so dragging an image from Windows Explorer onto an active Vault note inserts the image into the editor!
       - **Mixed drop (e.g., `.md` + `.png`):** Opens the `.md`/`.markdown` files via `ingest_os_markdown_paths` and ignores non-Markdown files for opening (with an informative toast if unsupported non-Markdown files were skipped, avoiding accidentally inserting an unrelated image into the newly opened `.md`).
       - Note: In-webview HTML/browser drags (not OS file drops) still flow normally to DOM `ImageEnhanced.handleDrop`.
  4. **In-App File Picker (`pick_and_open_markdown_files`):** Runs `tauri_plugin_dialog::DialogExt` multi-file picker (`"Markdown Files"`, `&["md", "markdown"]`) on a blocking worker thread inside Rust, runs `ingest_os_markdown_paths`, and returns `Vec<MarkdownOpenTarget>`.

### 5.2 External File IPC Commands, Commit Modes & Save Guarantees (`F-005`, `F-007`)

All commands live in `pub mod commands` in `src-tauri/src/lib.rs`:

| Command | Arguments | Behavior |
| --- | --- | --- |
| `register_open_listener` | `subscription_gen: u64` | Locks `OpenDeliveryState`; rejects stale `subscription_gen <= highest_seen_gen`, otherwise updates `highest_seen_gen` & `active_listener_id = Some(subscription_gen)` and returns `{ accepted: true, listener_id, pending }` (non-destructive replay of all unacknowledged envelopes). |
| `ack_open_requests` | `listener_id: u64, request_ids: Vec<u64>` | Locks `OpenDeliveryState`; if `active_listener_id == Some(listener_id)`, removes acknowledged `request_ids` from `pending`. |
| `unregister_open_listener` | `subscription_gen: u64` | Locks `OpenDeliveryState`, advances `highest_seen_gen = highest_seen_gen.max(subscription_gen)`, clears `active_listener_id` iff it equals `subscription_gen`. |
| `close_vault` | *(none)* | Drops `ActiveVault` (stops Vault watcher and closes Vault DB handles) and clears Vault `self_writes`, while keeping `ExternalFileRegistry` and its watcher completely intact (`F-002`). |
| `list_vault_promotion_candidates` | *(none)* | Inspects all open external grants against the active `ActiveVault` using `classify_vault_eligible_path` **without revoking any grant** (`F-003`). Returns `{ vault_hash, candidates: Vec<{ external_id, rel_path }> }`. Frontend verifies for each candidate that `vaultGeneration` still matches, the tab is clean (`!isDirty && !isSaving && !conflict && !deletedOnDisk`), and its `contentRevision` has not advanced; records `promotedExternalRedirects.set(external_id, { vaultGeneration, relPath })` atomically while transferring ownership to the Vault tab so any repeated open arriving before grant release redirects straight to that single Vault tab, and ONLY THEN calls `close_external_markdown(external_id)`. Any unpromoted eligible external tab remains mapped in `blockedVaultPaths` (`norm_rel_path -> external_id`) so Sidebar opens focus the existing external tab. |
| `pick_and_open_markdown_files` | *(none)* | Opens native OS multi-select picker for `.md`/`.markdown` in Rust, runs `ingest_os_markdown_paths`, returns `Vec<MarkdownOpenTarget>`. |
| `read_external_markdown` | `external_id: String` | Acquires per-grant `write_lock`, ensures watcher is attached (handles promoted fallback grants), reads via `open_validated_external_file(grant)` (handle-bound identity check, bounded 10 MiB, UTF-8), returns `{ external_id, abs_path, file_name, content, hash, mtime_ms }`. |
| `write_external_markdown` | `external_id: String, content: String, mode: ExternalWriteMode` | Enforces `content.len() <= MAX_EXTERNAL_MD_BYTES` **before** staging on all modes (`F-007`). Acquires per-grant `write_lock`, opens and validates the destination parent directory handle (`validate_parent_dir_handle(&grant.parent_dir)` verifying handle final path matches `grant.parent_dir` — failing safely with draft intact if parent changed/retargeted!), and stages & `sync_all()`s `content` to a temp file inside that validated directory. `ExternalWriteMode` is an explicit tagged enum (`F-005`):<br>• `Normal { expected_hash: String }`: before **each** replacement attempt (including any Windows retry loop iteration) re-validates parent directory handle + live target via `open_validated_external_file(grant)`. If missing → delete temp file and return `DeletedOnDisk`; if live SHA-256 != `expected_hash` → delete temp file and return `Conflict { disk_content, disk_hash, disk_mtime_ms }`; otherwise record self-write hash BEFORE atomic replace and return `Saved { hash, mtime_ms }`.<br>• `KeepMine { reviewed_disk_hash: String }`: before **each** replacement attempt re-validates parent directory handle + live target via `open_validated_external_file(grant)`. If missing → return `DeletedOnDisk`; if live SHA-256 != `reviewed_disk_hash` → return fresh `Conflict` with newer disk content; otherwise record self-write hash BEFORE atomic replace and return `Saved`.<br>• `Restore`: re-validates parent dir handle matches `grant.parent_dir`; publishes **strictly via atomic create-only** `std::fs::hard_link(&tmp, &target)` + remove `tmp` (never falling back to non-atomic partial writes). If `AlreadyExists` → remove temp file, read existing file via `open_validated_external_file`, and return `Conflict` without clobbering it; if the target filesystem does not support atomic create-only link (`ErrorKind::Unsupported`) → remove temp file, keep the in-memory draft intact, and return `ExternalWriteOutcome::RestoreUnavailable { reason }` so the user can Import to Vault or copy out safely.<br>*Platform Save Guarantee Caveat:* Staging before per-attempt parent+target revalidation closes all in-process races and staging-window races. On NTFS, FAT32/exFAT, APFS, ext4, and SMB, OS file replacement (`rename` / `MoveFileExW`) has no kernel compare-and-swap primitive against an independent external process modifying the target or parent between final validation and the replace syscall; this residual independent-writer race exists across supported desktop filesystems. |
| `close_external_markdown` | `external_id: String` | Removes grant from `ExternalFileRegistry` and stops watching its parent directory if no remaining grants share it. |
| `resolve_external_media_asset` | `external_id: String, rel_src: String` | Looks up active `grant`; runs shared handle-bound `validate_and_open_external_media(&grant.parent_dir, &rel_src)` (rejects `..`, drive/leading slashes, schemes; binds parent containment and safe media ext check to BOTH `rel_src` and the opened handle's resolved final path; checks regular file); calls `app.asset_protocol_scope().allow_file(&final_asset_path)` (single-file scope only); returns final path string for `convertFileSrc`. |
| `import_external_markdown_to_vault` | `external_id: String, expected_vault_hash: String, target_folder_rel: String, content_override: Option<String>` | Validates `expected_vault_hash` **while holding `ActiveVault` lock** (`VaultMismatch` if Vault switched/closed, `F-013`). If `content_override` is `None`, reads external Markdown via `open_validated_external_file(grant)`; if `Some(raw)`, enforces `raw.len() <= MAX_EXTERNAL_MD_BYTES`. Scans Markdown image/video references; for each local relative reference, validates and opens via shared handle-bound `validate_and_open_external_media(&grant.parent_dir, rel_src)` and streams from that **same opened handle** into Vault `assets/` with SHA-256 dedup, rewriting links for `target_folder_rel` depth. Writes new note atomically into `target_folder_rel` with collision-safe sanitized filename, indexes into `VaultDb`, and returns `{ vault_hash, rel_path, imported_assets }`. Original external file on disk is untouched. |
| `read_note_file` *(existing, enhanced)* | `rel_path: String, expected_vault_hash: Option<String>` | Validates optional `expected_vault_hash` **while holding the `ActiveVault` lock** when capturing the backend read context; fails immediately with `VaultMismatch` if the active Vault changed (`F-002`). |

### 5.3 Windows Right-Click "Open With" & Default `.md` Editor Integration

1. **Packaged Installer Support (`src-tauri/tauri.conf.json`):**
   Add `bundle.fileAssociations` for `["md", "markdown"]` (`name: "Markdown Document"`, `role: "Editor"`).
2. **Portable & Per-User Windows Registry Support (`src-tauri/src/os_assoc.rs`, `#[cfg(windows)]` with no-op unsupported stub on non-Windows):**
   - Strictly under `HKEY_CURRENT_USER\Software\...` (**zero UAC / admin prompt required**).
   - Resolves `exe_path = std::env::current_exe()?` (normalized verbatim-stripped Windows path).
   - **`register_markdown_association()`**:
     - `HKCU\Software\Classes\MyNotion.Markdown`: default `"Markdown Document"`, `FriendlyTypeName = "Markdown Document"`, `DefaultIcon = "\"<exe_path>\",0"`, `shell\open\command = "\"<exe_path>\" \"%1\""`.
     - `HKCU\Software\Classes\.md\OpenWithProgids`: `"MyNotion.Markdown" = ""`.
     - `HKCU\Software\Classes\.markdown\OpenWithProgids`: `"MyNotion.Markdown" = ""`.
     - `HKCU\Software\Classes\Applications\mynotion.exe`: `FriendlyAppName = "MyNotion"`, `shell\open\command = "\"<exe_path>\" \"%1\""`, `SupportedTypes\.md = ""`, `SupportedTypes\.markdown = ""`.
     - `HKCU\Software\MyNotion\Capabilities`: `ApplicationName = "MyNotion"`, `ApplicationDescription = "Local-First Markdown Workspace & Editor"`, `FileAssociations\.md = "MyNotion.Markdown"`, `FileAssociations\.markdown = "MyNotion.Markdown"`.
     - `HKCU\Software\RegisteredApplications`: `"MyNotion" = "Software\\MyNotion\\Capabilities"`.
     - Calls `SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, null, null)` so Windows Explorer refreshes right-click menus immediately.
   - **`unregister_markdown_association()`**: removes only the `MyNotion`-owned HKCU keys/values above and calls `SHChangeNotify`. Never touches other apps' keys or `UserChoice`.
   - **`get_markdown_association_status()`**: returns `{ supported, registered, exe_path, registered_exe_path, path_matches_current }` (detects if `mynotion.exe` was moved so the user can update in one click).
   - **`open_windows_default_apps_settings()`**: launches `ms-settings:defaultapps` via Windows `ShellExecuteW` / `explorer.exe ms-settings:defaultapps` (`CREATE_NO_WINDOW`) so the user can finish setting MyNotion as double-click default `.md` editor in Windows 10/11 Default Apps.
   - **Settings UI (`GeneralSettings.tsx`):** Adds **"Markdown File Association (Windows)"** row with status badge, **"Register for .md & .markdown"** / **"Update"** / **"Unregister"** buttons, and **"Open Default Apps Settings"** button.

### 5.4 Frontend State, Tab Lifecycle, Window-Close Safety & Zero-Vault Mode

#### Discriminated `OpenNoteTab` & `NavEntry` (`src/stores/vaultStore.ts`)
```ts
export type TabSourceKind = "vault" | "external";

export interface OpenNoteTab {
  id: string;
  sourceKind: TabSourceKind; // "vault" | "external"
  externalId?: string | null; // present iff sourceKind === "external"
  externalPath?: string | null; // display-only full disk path
  relPath: string; // Vault-relative path for vault tabs; opaque `external:${externalId}` for external tabs
  // ...existing buffer/hash/dirty/saving/conflict/deletedOnDisk/isVirtual fields
}

export type NavEntry =
  | { kind: "note"; relPath: string; anchorBlockId?: string; anchorSnippet?: string }
  | { kind: "external"; externalId: string }
  | { kind: "virtual_note"; childDirRel: string; title: string }
  | { kind: "folder_view"; folderRel: string; mode: "table" | "kanban" }
  | { kind: "ai_hub"; sessionId?: string | null }
  | { kind: "in_note_ai_chat"; relPath: string; chatId: string };
```

#### Single-Page Mode (`tabsEnabled === false`) & Sidebar "Open Files" (Builder Q1 Decision)
- External tabs (`sourceKind === "external"`) are **exempt** from single-page auto-eviction in `inspectLeavingTabForOpen`, `buildOpenedTabPatch`, and `collapseTabsToActive` so multi-select `Ctrl+O`, multi-file drag-drop, and clicking a Vault page NEVER silently drop/close open external files.
- `Sidebar` displays a dedicated **"Open Files"** section whenever `externalTabs.length > 0` (**both** when a Vault is open AND in Zero-Vault mode!), showing each external file's name, dirty/conflict indicator, and hover Close (`X`) button, plus an **"Open `.md` File..."** action button.
- In breadcrumb mode (`tabsEnabled === false`), whenever the active tab is an external file, `TabBar` displays a compact Close (`X`) button right beside the external badge so closing an external file works even if the Sidebar is collapsed.

#### Complete Feature & Routing Matrix (`vault` vs `external`, Builder Q2–Q5 Decisions)
| Capability / Surface | Vault Tab (`sourceKind: "vault"`) | Standalone External Tab (`sourceKind: "external"`) |
| --- | --- | --- |
| **Save / Autosave / `Ctrl+S`** | `writeNoteFile(relPath, content)` + `saveNoteVersion` on `Ctrl+S` | `writeExternalMarkdown(externalId, content, { kind: "normal", expected_hash: diskHash })` — `Conflict` → `ConflictBanner`, `DeletedOnDisk` → Restore banner; skips `saveNoteVersion` |
| **Conflict Reload / Keep Mine / Restore** | Existing Vault reload/overwrite/restore | Reload → `readExternalMarkdown(externalId)`; Keep Mine → `writeExternalMarkdown(..., { kind: "keep_mine", reviewed_disk_hash: conflict.diskHash })`; Restore → `writeExternalMarkdown(..., { kind: "restore" })` |
| **External FS Watcher** | `"vault:fs-event"` (active when `vaultPath !== null`) | `"external:fs-event"` (always subscribed in `App.tsx`, even when `vaultPath === null`) |
| **Window Close (`registerWindowCloseFlush`, `F-004`)** | Await pending saves + flush eligible tabs; if any tab (Vault or external) remains dirty, conflicted, `deletedOnDisk`, or has `saveError`, **cancel window destruction**, reset `closing = false`, focus the first blocking tab, and show a close-guard banner with **"Stay & Resolve"** and **"Discard Unsaved & Close Window"** (explicit escape hatch so a read-only/conflicted file never traps the window, while never silently discarding drafts!). | Same close-guard contract applies identically to external tabs. |
| **Vault Close (`closeVault`, `F-002`)** | Calls Rust `close_vault()` (dropping `ActiveVault`), closes Vault tabs, sets `vaultPath = null`. | Open external tabs remain open in Zero-Vault standalone mode; if zero external tabs remain, `App.tsx` returns to `WelcomeScreen`. Sidebar shows "Close Vault" when external tabs exist (or "Return to Welcome Screen" when none exist). |
| **Vault Open / Switch (`openVault`, `F-003`)** | Activates Vault (incrementing `vaultGeneration`), calls `list_vault_promotion_candidates()` (non-revoking). | Clean eligible `.md` external tabs whose `contentRevision`, `!isDirty && !isSaving && !conflict && !deletedOnDisk`, and `vaultGeneration` all still match at commit time promote in-place to Vault tabs, and ONLY THEN call `close_external_markdown(externalId)`. Ineligible (`.markdown`/hidden/`assets/`) and dirty/saving/conflicted tabs remain external (with `blockedVaultPaths` routing repeated opens to the existing external tab; re-checking promotion once saved cleanly). Focus moves to the Vault's first note unless an unresolved external tab was active. |
| **Tab Close (`closeTab`, `F-013`)** | Closes Vault tab (flushes if dirty). | Ordinary `closeTab` flushes cleanable edits first; if the external tab remains dirty, conflicted, `deletedOnDisk`, or hit `saveError` / `RestoreUnavailable`, **refuses to close or revoke the external grant**, focuses the tab, and requires explicit **"Discard & Close"** (`closeTab(id, { forceDiscard: true })`) before retiring the tab and calling `close_external_markdown(externalId)`. |
| **Import to Vault (Builder Q4, `F-013`)** | N/A | One-click **"Import to Vault"** button in `TabBar` when `vaultPath !== null`: captures `capturedRevision = tab.contentRevision`, `capturedVaultGeneration = vaultGeneration`, and `capturedVaultHash = vaultHash`, then calls `import_external_markdown_to_vault(externalId, capturedVaultHash, "", ...)`. When import completes, replaces the external tab in-place with the new Vault tab and revokes `externalId` **only if `tab.contentRevision === capturedRevision` AND `vaultGeneration === capturedVaultGeneration` AND `vaultHash === capturedVaultHash`**; if the user continued editing OR switched/closed the Vault in flight, keeps the external tab open intact and shows a toast reporting where the Vault copy was written. |
| **PageHeader & PropertiesBar (Builder Q5)** | Full editable title, icon, cover, properties, full-width | **If external file has NO YAML frontmatter:** hide `PageHeader` & `PropertiesBar` completely (opens directly into Markdown body — zero duplicate H1 and zero YAML frontmatter injection into Git `README.md`!). **If external file ALREADY has YAML frontmatter:** show `PageHeader` (frontmatter `title` edit only without renaming disk file; no Vault `assets/` cover upload) and `PropertiesBar`. |
| **In-Note AI (`Ctrl+J`, Builder Q2)** | Full inline AI editing + `pre_ai` snapshot + Vault tool approval policy | **Enabled** (works in Zero-Vault mode too using global LLM profiles in `global.sqlite`!): skips `pre_ai` Vault version snapshot and uses default web-only/no-vault-write policy when no Vault is active. |
| **AI Workspace (`Ctrl+Shift+I`), Export ZIP, Backlinks, Search, Databases, Wikilinks (Builder Q2)** | Full Vault capabilities | Excluded from `notesCatalog` and `aiStore.buildLiveAppWorkspaceSnapshot()`; AI Workspace hidden in Zero-Vault mode; Export ZIP & History hidden on external tabs; Backlinks tab notes Vault is required; clicking `[[wikilink]]` shows non-destructive toast ("Import into a Vault to use wikilinks"); ```` ```database ```` renders a read-only "Requires a Vault" notice. |
| **Relative Media & Upload** | Sync `resolveVaultAssetSrc`; uploads save to Vault `assets/` | Async `resolveExternalMediaAsset(externalId, src)` → `convertFileSrc` (cached per `(externalId, src)`, cleared on tab close); local binary upload/paste disabled on external tabs with clear toast ("Import file to a Vault to store local image assets, or insert an image URL"); `https://` image/video URLs work normally. |
| **Zero-Vault Mode (`vaultPath === null`)** | Shows `WelcomeScreen` when `openTabs.length === 0` | `App.tsx` renders `<WorkspaceLayout />` whenever `vaultPath !== null \|\| openTabs.length > 0`. `WelcomeScreen` adds **"Open `.md` File"** card and accepts OS drag-drop. Closing the last external tab with `vaultPath === null` returns cleanly to `WelcomeScreen`. |

---

## 6. Detailed Design — Part 2: Direct Markdown Authoring, Auto-Rendering & Editor Modes

### 6.1 Full H1–H6 Parity (`F-003`)

Update all 7 layers in lockstep so H1–H6 work identically across loading, typing, pasting, folding, outline, serialization, and reopening:
1. `src/lib/markdown/types.ts`: `HeadingNode.attrs.level: 1 | 2 | 3 | 4 | 5 | 6`
2. `src/components/editor/types.ts`: `TocHeading.level: 1 | 2 | 3 | 4 | 5 | 6`
3. `src/components/editor/extensions/index.ts`: `StarterKit.configure({ heading: { levels: [1, 2, 3, 4, 5, 6] } })`
4. `src/lib/markdown/parse.ts`: emit `heading` nodes for all ATX levels `1..=6` (remove the `level <= 3` fallback to `rawBlock`).
5. `src/lib/markdown/serialize.ts`: clamp heading level to `Math.min(6, Math.max(1, ...))`.
6. `src/components/editor/extensions/HeadingFold.ts`: clamp levels to `1..=6` in both `extractHeadingsWithFold` and `buildFoldDecorations`.
7. `src/components/workspace/OutlineBacklinksDrawer.tsx` & `src/index.css`: progressive left indentation for levels 1–6 in Outline, editorial typography for `h4`, `h5`, `h6`, and hover fold-toggle selectors for `h4`–`h6`.

### 6.2 Expanded Live Markdown Input Rules (`MarkdownLiveRules.ts`)

Create `src/components/editor/extensions/MarkdownLiveRules.ts` registered in `createNotionExtensions` (ordered **after** `ImageEnhanced`, `BookmarkNode`, and `StarterKit`).

Every input rule, Enter trigger, and paste handler checks `isInsideLiteralCodeContext(state)`: it returns `true` whenever the selection is inside `codeBlock`, `rawBlock`, `mermaidBlock`, `mathBlock`, or has an active inline `code` mark, and **each conversion handler then declines to act (returns `false`)** so code contexts remain strictly literal.

#### Live Input Rules & Enter Triggers
1. **Inline Markdown Links `[label](url)`**: typing closing `)` (not preceded by `!`, non-empty `label`, safe `url`: `https://`, `http://`, `mailto:`, `#anchor`, or safe relative path — rejecting `javascript:`/`vbscript:`/`data:`) converts to `label` with `link` mark and unsets stored `link` mark after the match.
2. **Standalone Block Markdown Image `![alt](src)` (Builder Q6)**: matches ONLY when the paragraph contains solely `![alt](src)` (matching `parse.ts:tryParseStandaloneMarkdownImage` 1:1; mid-sentence images stay literal text because `ImageEnhanced` is `inline: false`). Validates `src` via `isSafeAssetReference` (or safe relative path for external files) and converts the paragraph into an `image` block node.
3. **Inline Highlight `==text==`**: ensures typing closing `==` around non-empty text converts to `highlight` mark (consistent with `parse.ts` / `serialize.ts`).
4. **Mermaid Fenced Block ```` ```mermaid ```` + Space or Enter**: converts directly to `mermaidBlock` node (matching `parse.ts:1696`), rather than a generic `codeBlock`.
5. **Display Math Block `$$` + Enter**: in addition to `MathBlockNode`'s `$$ ` rule, pressing `Enter` on a paragraph whose trimmed text is `$$` converts it into a `mathBlock` node.
6. **GFM Pipe Table Trigger (Header + Delimiter + Enter)**:
   - Reuses exported `splitTableRow` and `parseTableDelimiterRow` from `src/lib/markdown/parse.ts`.
   - Accounts for `@tiptap/extension-typography`'s `emDash` substitution (`--` → `—` U+2014): normalizes `—` back to `--` when checking a candidate GFM delimiter row (or suppresses emDash inside pipe rows) so typing `| --- | --- |` + Enter always triggers cleanly!
   - Atomically replaces both header and delimiter paragraphs with a `table` node (`tableHeader` cells parsed via `parseInline`, column `textAlign` applied, plus one empty body `tableRow`) and moves cursor into the first body cell.
7. **IME-Safe Block Trigger Fallback on Enter**:
   - Outside IME active composition (`!event.isComposing`), pressing `Enter` on an unconverted plain paragraph matching block Markdown (`#{1,6}\s+\S`, `>\s+\S`, `[-*+]\s+\[[ xX]\]\s+`, `[-*+]\s+\S`, `\d+[.)]\s+\S`, `^(?:---|___|\*\*\*)$`) converts that paragraph via `parseMarkdownBodyToDoc` before creating the following paragraph.

### 6.3 Smart Markdown Paste Conversion (`MarkdownLiveRules.ts`, `F-004`, `F-009`)

ProseMirror `handlePaste(view, event)` inside `MarkdownLiveRules`:
1. **Strict Precedence & Bypass Checks:**
   - Clipboard has files (`event.clipboardData?.files.length > 0`) → return `false` (`ImageEnhanced` handles image files).
   - `isInsideLiteralCodeContext(view.state)` → return `false` (paste literally in code).
   - `Ctrl+Shift+V` one-shot literal bypass flag set → consume flag and return `false` (pastes raw Markdown characters verbatim).
   - `plain` is empty or is a single bare URL (`https?://...`) → return `false` (`BookmarkNode` handles standalone URL on empty paragraph; `StarterKit` `linkOnPaste` handles URL over selected text).
   - **Rich HTML Preservation:** If `text/html` contains semantic rich tags (`<h[1-6]\b`, `<ul\b`, `<ol\b`, `<table\b`, `<strong\b`, `<b\b`, `<em\b`, `<i\b`, `<a\b`, `<img\b`, `<blockquote\b`), return `false` so formatted web/Word/Notion pastes stay rich HTML. (Plain code-editor wrappers like VS Code `<div><span>...</span></div>` have no semantic rich tags and proceed to Markdown detection.)
2. **Parser-Backed Markdown Recognition (`shouldConvertPastedMarkdown(plain)`, `F-009`):**
   Rather than maintaining a diverging parallel regex grammar, recognition uses a **conservative prefilter + `parseMarkdownBodyToDoc(plain)` acceptance** directly backed by `src/lib/markdown/parse.ts`:
   - **Fast prefilter:** If `plain` contains none of the Markdown syntax characters (`#`, `*`, `_`, `~`, `=`, `` ` ``, `[`, `]`, `>`, `-`, `+`, `.`, `|`, `$`, `<`, `:`), return `false` immediately without invoking the parser.
   - **Narrow currency false-positive guard:** If the only candidate syntax in `plain` is `$` currency amounts (e.g., `"Cost is $10 and $20"` where the span between `$` signs starts with digits followed by whitespace/prose), reject before conversion.
   - **Parser-backed semantic acceptance:** Parse `plain` via `parseMarkdownBodyToDoc(plain)` and accept conversion **if and only if** the resulting Tiptap JSON contains **any** semantic node other than plain unmarked `paragraph` + `text`/`hardBreak` (i.e., ANY non-paragraph block node — including `heading`, `bulletList`, `orderedList`, `taskList`, `table`, `blockquote`, `callout`, `codeBlock`, `mermaidBlock`, `mathBlock`, `horizontalRule`, `image`, `video`, `toggle`, `columns`, `bookmark`, `databaseEmbed` — OR any inline mark/atom node such as `bold`, `italic`, `strike`, `code`, `highlight`, `underline`, `link`, `wikilink`, `mathInline`; explicitly excluding pure `rawBlock`-only documents where the parser fell back to raw text)!
   - Because acceptance is directly derived from `parseMarkdownBodyToDoc`'s semantic output, **every** supported construct in `parse.ts` — including isolated `*italic*`, `_italic_`, `__bold__`, titled links (`[Docs](https://example.com "Guide")`), single-item bullet/ordered/task lists, standalone `![alt](src)`, GFM tables, Mermaid fences, bookmark/database fences, and callouts — is recognized automatically with 100% parity, while `parse.ts`'s own delimiter rules ensure plain prose, `snake_case_identifier`, and `2 * 3 * 4` produce plain unmarked paragraphs and fall through to standard plain-text paste!
3. **Conversion & Atomic Undoable Insertion:**
   - Single-line inline-only Markdown (parses to one `paragraph` node) inserts inline child nodes at the cursor cleanly without splitting the current paragraph.
   - Block/multi-line Markdown parses via `parseMarkdownBodyToDoc(plain)` and inserts in one undoable ProseMirror transaction (replacing an empty current paragraph cleanly so no extra leading blank line appears).

### 6.4 Three-Mode Editor (`Visual` | `Split` | `Source`) & Passive Preview (`F-008`, `F-009`, `F-012`)

#### Mode State (`src/stores/editorStore.ts`)
- `export type EditorViewMode = "visual" | "split" | "source";`
- `editorViewMode: EditorViewMode` (default `"visual"`, persisted globally under `ui.editor_view_mode`).
- `setEditorViewMode(mode)` and `cycleEditorViewMode()` (`visual -> split -> source -> visual`, bound to `Ctrl+Shift+M` when a note tab is active).
- Separate read-only scroll target registry (`registerTabPreviewScrollHandler(tabId, pane, handler)`) completely distinct from `registerTabEditor` (editable editors only) so Outline clicks scroll the Split preview cleanly (`F-012`) while editable AI/command callers never touch the preview instance!

#### Top Bar Switcher (`src/components/workspace/TabBar.tsx`)
- Compact Apple-style segmented control (`Visual` | `Split` | `Source`) in the right action group whenever a note tab is visible (`!aiHubOpen && !isDatabaseViewActive && activeTab`).
- Reuses the segmented pill design from `OutlineBacklinksDrawer.tsx` & `GeneralSettings.tsx` with Lucide icons (`Eye`, `Columns2`, `Code2`) and `Ctrl+Shift+M` tooltip.
- Works cleanly alongside existing workspace dual-tab Split Pane (`Ctrl+\`): Markdown `split` mode renders a `50/50` responsive grid (`min-w-0`, gracefully stacking vertically if container width `< 760px`) inside the note pane.

#### `MarkdownSourceEditor.tsx` (`src/components/editor/MarkdownSourceEditor.tsx`)
- Zero-dependency editorial monospace editor bound directly to `tab.content`:
  - Synchronized line-number gutter + `<textarea spellCheck={false}>` using `--mn-bg` / `--mn-text` / `--mn-border`.
  - Edits the complete raw Markdown string including YAML frontmatter.
  - Ergonomics: `Tab` / `Shift+Tab` indentation, `Ctrl+B` (`**...**`), `Ctrl+I` (`*...*`), `Ctrl+E` (`` `...` ``), `Ctrl+Shift+K` (`[text](url)`), IME-safe (`isComposing`) handling, and `onScrollRatioChange` callback for Split scroll sync.

#### Strictly Display-Only Split Preview (`F-008`, `F-009`)
- **`NotionEditorProps` additions:** `previewMode?: boolean`, `externalId?: string | null`, `onPreviewScrollHandlerReady?: (handler: ((heading: TocHeading) => void) | null) => void`.
- When `previewMode === true`:
  - `editable` is forced `false`; `onUpdate` is a complete no-op; `onCreate`/`onDestroy` NEVER call `onEditorReady` (never touches `registerTabEditor`).
  - `HeadingFold` omits `onFoldChange` and skips `getFoldState`/`setFoldState`, while still reporting live headings via `onHeadingsChange` and exposing a read-only DOM scroll handler (`onPreviewScrollHandlerReady`) for Outline navigation (`F-012`).
  - `DragHandleMenu`, `BubbleMenuBar`, `SlashMenu`, `WikilinkSuggestPopover`, `InNoteAiOverlay`, and the bottom trailing click-to-insert zone are NOT mounted.
  - `DatabaseEmbedNode` receives a read-only preview renderer (no-op `onChangeYaml`, write controls disabled/hidden).
- **Display-Only Preview Chrome (`PageHeader` & `PropertiesBar`, `F-008`):**
  - Add `previewMode?: boolean` prop to `PageHeader` and `PropertiesBar`.
  - When `previewMode === true`: render title, cover image/gradient, and existing properties strictly as static read-only elements (no `<input>`, no cover/icon/property/full-width/export mutation controls, zero `markTabDirty` calls!).
  - In `Source` mode: hide `PageHeader` and `PropertiesBar` (user edits raw frontmatter directly in `MarkdownSourceEditor`).
  - In `Split` mode: left pane renders pure `MarkdownSourceEditor` editing `tab.content` directly; right pane receives a `150ms`-debounced snapshot (`previewRaw`) and renders display-only `PageHeader` (when frontmatter/Vault note warrants it) + display-only `PropertiesBar` + passive `<NotionEditor previewMode initialRaw={previewRaw} ... />`.
- **Byte-Exact Mode Switching (`F-009`):**
  - Switching `Visual → Source` reads `tab.content` directly without serializing.
  - Switching `Source / Split → Visual` hydrates `NotionEditor` with `isExternalSyncRef = true` (zero `onUpdate`, zero `isDirty` flip). Untouched BOM, frontmatter, CRLF/LF, and blank lines stay byte-for-byte identical.

---

## 7. Verification & Testing Strategy

### Rust Backend Tests (`cargo test` & `cargo clippy --all-targets -- -D warnings`)
- `vault::external`:
  - `OpenDeliveryState` ack-based delivery tests: cold start queue, warm emit while active, producer arriving during drain, both StrictMode teardown orderings (mount-1 unregisters before mount-2 vs stale mount-1 unregisters after mount-2), replay of unacknowledged envelopes, and idempotent duplicate acceptance.
  - Unified intake & `classify_vault_eligible_path`: `.md` inside Vault routes to `VaultNote { vault_hash, rel_path, fallback_external_id }`; existing external owner always wins repeated opens until promotion commits; `.markdown` / hidden `.` / `assets/` inside Vault stays external; `close_vault` drops `ActiveVault` while preserving external grants; `list_vault_promotion_candidates` returns candidates without prematurely revoking grants.
  - `read_note_file` validates `expected_vault_hash` under the `ActiveVault` lock and rejects stale Vault hashes with `VaultMismatch`.
  - Shared handle-bound `open_validated_external_file`: rejects symlink retargeting, directories, files `> 10 MiB`, invalid UTF-8, and unknown/revoked `external_id` on read, write, watcher hashing, and import; all write modes reject `content.len() > MAX_EXTERNAL_MD_BYTES` before staging.
  - `write_external_markdown` commit modes: `Normal` (happy path, pre-stage & per-attempt replacement hash mismatch `Conflict`, `DeletedOnDisk`), `KeepMine` (matching `reviewed_disk_hash` succeeds; stale `reviewed_disk_hash` after second external edit returns fresh `Conflict`), `Restore` (atomic create-only hard-link publish succeeds when missing; returns `Conflict` without clobbering when file reappears; returns `RestoreUnavailable` while preserving draft when atomic create-only link is unsupported).
  - Shared handle-bound `validate_and_open_external_media`: allows safe relative images/videos under parent dir; rejects `..`, absolute paths, disallowed extensions on EITHER `rel_src` OR handle-resolved final target (e.g. symlink `pic.png -> secret.txt` inside parent dir!), and symlinks escaping parent dir — tested for both `resolve_external_media_asset` and `import_external_markdown_to_vault` (including `content_override`).
  - `ExternalFileWatcher`: detects external modifications/deletions, suppresses self-writes, ignores unrelated sibling files, and stops watching parent dir after `close_external_markdown`.
- `os_assoc` (Windows):
  - Isolated HKCU test subkey prefix verifying ProgID, `OpenWithProgids`, `Applications\mynotion.exe`, `Capabilities\FileAssociations`, `RegisteredApplications`, path quoting with spaces, moved-exe detection (`path_matches_current: false`), and clean `unregister`.

### Frontend Vitest Suites (`pnpm test` & `pnpm typecheck`)
- **H1–H6 parity:** `roundtrip.test.ts` + `NotionEditor.test.tsx` covering parse, render, live typing (`#### `–`###### `), fold, outline indentation, serialize, and reopen.
- **Live input & smart paste (`MarkdownLiveRules`):**
  - Inline `[text](https://...)` + `javascript:` rejection; standalone `![alt](src)` + mid-sentence non-conversion; `==highlight==`; ```` ```mermaid ```` → `mermaidBlock`; `$$` + Enter → `mathBlock`; GFM pipe table (both ASCII `---` and Typography `—`) → `table` with alignments; IME Enter fallback; code-block literal exclusion.
  - Parser-backed smart paste: multi-line Markdown, isolated `*italic*`, `_italic_`, `__bold__`, titled link `[Docs](https://example.com "Guide")`, single bullet/ordered/task list item, negative false-positive cases (`plain prose`, `snake_case_var`, `2 * 3 * 4`, `$10 and $20`), rich HTML preservation, clipboard image file passthrough (`ImageEnhanced`), bare URL bookmark passthrough (`BookmarkNode`), `Ctrl+Shift+V` literal bypass, single-step undo.
- **3-Mode Editor (`Visual | Split | Source`):**
  - Byte-identical mode switching (frontmatter, BOM, CRLF, blank lines, `isDirty === false`).
  - Full Split layout test while Source edits are newer than debounced preview: verifies `PageHeader`, `PropertiesBar`, `NotionEditor`, and embedded database controls cannot mutate `tab.content`, preview never calls `registerTabEditor` or `setFoldState`, and Outline heading clicks scroll the Split preview via `registerTabPreviewScrollHandler`.
- **Standalone External Tabs, Tab Close / Import Safety, Window Close Guard & Zero-Vault Mode (`vaultStore.test.ts`, `App.test.tsx`, `tauri.test.ts`):**
  - Zero-Vault open mounts `WorkspaceLayout`; plain external `.md` hides `PageHeader`/`PropertiesBar`; `tabsEnabled === false` keeps multiple external tabs alive in Sidebar "Open Files" and renders breadcrumb Close button; closing last external tab returns to `WelcomeScreen`.
  - Ordinary `closeTab` refuses to retire a dirty/conflicted/deleted/saveError external tab without explicit `forceDiscard`; import completion replaces & revokes external tab only if `contentRevision` did not advance during async import (otherwise keeps source tab open with newer edits).
  - Window close (`registerWindowCloseFlush`) cancels `win.destroy()` and resets `closing` guard when an external/Vault tab hits `Conflict`, `DeletedOnDisk`, `RestoreUnavailable`, or save failure, and closes only after resolution or explicit discard.
  - Vault close (`closeVault`) invokes backend `close_vault` while preserving external tabs; Vault open commits promotion only after verifying clean `contentRevision` & `vaultGeneration`, then releases external grant; `.markdown` & dirty tabs stay external without duplicate buffers.
  - Stale `VaultNote` delivery (either backend `VaultMismatch` OR frontend `vaultGeneration` change across await) preserves and falls back to `fallback_external_id`.

### Windows Release & Acceptance Matrix
- Build & checks: `pnpm typecheck`, `pnpm test`, `cargo test`, `cargo clippy --all-targets -- -D warnings`, `pnpm tauri build --no-bundle` (verifying zero-console `src-tauri/target/release/mynotion.exe`).
- Windows acceptance matrix (verified during delivery / smoke checklist):
  1. Portable HKCU Register → Windows Explorer right-click **"Open with → MyNotion"** on `.md` and `.markdown` (including paths with spaces & Chinese characters).
  2. Windows Settings → Default Apps selection → cold double-click opens standalone file directly into Workspace; warm double-click of a second `.md` focuses existing window and opens second tab without spawning duplicate process.
  3. Native Explorer drag-and-drop: Markdown-only (single & multi-file), image-only onto active Vault note, and mixed `.md` + `.png` drop.
  4. Packaged installer `bundle.fileAssociations` config verified in `tauri.conf.json`.

---

## 8. What's Left to the Builder

The implementation plan and builders may reasonably decide:
- Exact internal helper decomposition inside `src-tauri/src/vault/external.rs` and `src-tauri/src/os_assoc.rs`.
- Exact CSS spacing, responsive stacking threshold (`~760px`), and Lucide icon styling for the `Visual | Split | Source` segmented control and `MarkdownSourceEditor` line-number gutter (matching `src/index.css` Apple-editorial variables and zero-emoji UI guidelines).
- Debounce tuning (`120–200ms`) and smooth scroll-ratio sync details in Split mode.
- Commit batching and `__tests__` file organization following existing repository conventions.
