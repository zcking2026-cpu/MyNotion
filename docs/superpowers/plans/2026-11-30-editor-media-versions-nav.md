# Milestone 1 Implementation Plan: Editor Craft, Video Embed & Export, Auto-Save / Version History & Back/Forward Navigation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix editor title/body alignment, SlashMenu keyboard scroll, `Ctrl+J` Ask AI shortcut, Pointer-Event block dragging, instant `New Page` creation + auto-rename, and Apple micro-animations while adding Rust streaming Video embed, dual `.zip` note export (Markdown + Offline HTML), multi-trigger auto-save with capped AppData Version History, and Back/Forward navigation.

**Architecture:** The Rust backend upgrades `index.sqlite` to `VAULT_SCHEMA_VERSION = 2` with a capped, deduplicated `note_versions` table (supporting disk and in-memory buffer snapshots, path migration on moves, and reversible restores), adds buffered streaming asset import (`import_vault_asset_from_path`), and adds an atomic ZIP note exporter (`export_note_bundle` using `CompressionMethod::Stored` for media). On the frontend, Markdown parse/serialize gains `<video>` round-trip support, `NotionEditor` / `DragHandleMenu` / `SlashMenu` / `PageHeader` deliver Notion-grade alignment, Pointer-Event dragging, `Alt+↑/↓` block moves, `Ctrl+J` AI summoning, and instant untitled-page creation, while `vaultStore` adds Back/Forward history and multi-trigger autosave backed by `VersionHistoryModal` and `ExportModal`.

**Tech Stack:** Rust / Tauri v2 (`rusqlite`, `zip`, `sha2`, `serde`, `regex`), React 19, TypeScript, Tailwind CSS v4, Tiptap v3, Zustand, Lucide icons, Vitest, Testing Library.

**Spec:** `docs/superpowers/specs/2026-11-30-editor-media-versions-nav-design.md`

## Global Constraints

- **Windows pnpm invocation:** Always run frontend commands via PowerShell `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" <cmd>`.
- **Zero decorative emojis & Apple Editorial tokens:** Use only `--mn-*` CSS variables and zero emojis across all new/updated components (`VideoNode`, `ExportModal`, `VersionHistoryModal`, `TabBar`, `GeneralSettings`).
- **Pure Vault on disk:** Only `.md` files and `assets/` may live in the Vault folder — version history lives strictly in AppData `vaults/<hash>/index.sqlite`.
- **Zero WebView RAM blowup on large videos:** Desktop video import streams directly on disk in Rust via `import_vault_asset_from_path`; ZIP export streams media with `CompressionMethod::Stored`.
- **Security invariants:** Enforce Vault sandbox checks on asset import, video rendering (`isSafeAssetReference` / `resolveVaultAssetSrc`), and ZIP export (rejecting `..` traversal, symlinks escaping Vault root, `file://`, `javascript:` schemes), and HTML-escape all user content in `HtmlZip`.
- **Keep `#[tauri::command]` inside `pub mod commands` in `src-tauri/src/lib.rs`** to avoid crate-root `__cmd__` macro collisions.
- **Honest motion:** All new animations must use Apple cubic-bezier `(0.22, 1, 0.36, 1)` and respect `@media (prefers-reduced-motion: reduce)`.

## Review Focus

1. **Auto-renaming `Untitled*.md` when target filename collides:** Typing `"Notes"` into `Untitled.md` when `Notes.md` already exists must rename safely to `Notes-2.md` while keeping `frontmatter.title: "Notes"` and without losing edits or focus. *(Pinned in Task 4.)*
2. **Conflict reload preserves unsaved local buffer:** Calling `reloadTabFromDisk` on a dirty conflicted tab must call `save_note_version(rel_path, "pre_reload", Some(tab.content))` BEFORE reading disk so local edits remain recoverable in Version History. *(Pinned in Task 1 & Task 4.)*
3. **Export bundle sandbox & mixed-media resilience:** Exporting a note referencing a valid video (`../assets/clip.mp4`), a valid cover/image, a missing local asset, and a traversal attempt (`../../secret.mp4`) must bundle valid media with `Stored` compression, rewrite links to `assets/...`, report the missing asset, and never read outside the Vault root. *(Pinned in Task 2.)*
4. **Pointer block drag vs click vs Escape cancel:** Pointer move `< 4px` opens the block menu without mutating the doc; drag `>= 4px` moves the block in one atomic ProseMirror undo step with a visible drop indicator; pressing `Escape` cancels drag cleanly with zero mutations. *(Pinned in Task 3.)*
5. **Back/Forward navigation lifecycle & conflict safety:** History entries remap on page rename, prune on delete, skip missing files gracefully, and never silently drop an unresolved conflict tab when stepping Back/Forward in single-page mode. *(Pinned in Task 4.)*

---

## File Map

| Area | Files | Responsibility |
|---|---|---|
| Rust Version History | `src-tauri/src/index/schema.rs`, `src-tauri/src/index/db.rs`, `src-tauri/src/vault/mover.rs`, `src-tauri/src/ai/vault_tools.rs`, `src-tauri/src/lib.rs` | `VAULT_SCHEMA_VERSION = 2` `note_versions` table, dedupe & FIFO cap, auto-checkpoints, `pre_ai`/`pre_reload`/`pre_restore`, path migration on move, `<video src>` move test, 6 version IPC commands |
| Rust Media Import & ZIP Export | `src-tauri/Cargo.toml`, `src-tauri/src/vault/fs.rs`, `src-tauri/src/vault/exporter.rs` *(new)*, `src-tauri/src/vault/mod.rs`, `src-tauri/src/lib.rs` | `zip` dependency, streaming `import_asset_from_path`, dual `.zip` exporter (`MarkdownZip` + `HtmlZip` with `Stored` media & XSS-safe Apple HTML) |
| Markdown Video & Editor Craft | `src/lib/tauri.ts`, `src/lib/markdown/{types.ts,parse.ts,serialize.ts,__tests__/roundtrip.test.ts}`, `src/components/editor/extensions/{VideoNode.tsx,index.ts}`, `src/components/editor/{SlashMenu.tsx,DragHandleMenu.tsx,NotionEditor.tsx,__tests__/NotionEditor.test.tsx}`, `src/index.css` | All Task 1–2 IPC wrappers, `<video>` round-trip & resizable `VideoNode`, flush title/body alignment, frontmatter-safe sync, `SlashMenu`/`Wikilink` scroll + `Ctrl+J` AI shortcut, Pointer block drag + `Alt+↑/↓`, Apple animations |
| Navigation, Auto-Save & Instant New Page | `src/stores/{vaultStore.ts,editorStore.ts,__tests__/vaultStore.test.ts}`, `src/components/workspace/{Sidebar.tsx,TabBar.tsx,PageHeader.tsx,CommandPalette.tsx,WorkspaceLayout.tsx,__tests__/PageHeaderAndSidebar.test.tsx}` | Back/Forward `NavEntry` stack, multi-trigger auto-save (blur/visibility/30s/pre-action), instant `New Page` untitled + auto-focus + `syncUntitledFilename`, `pre_reload`/`pre_ai`/`manual` snapshot hooks, `TabBar` `‹ ›` & `History` buttons, `CommandPalette` scroll |
| Version History, Export & Settings UI | `src/components/workspace/{VersionHistoryModal.tsx,ExportModal.tsx,__tests__/VersionHistoryAndExport.test.tsx}` *(new)*, `src/components/settings/{GeneralSettings.tsx,__tests__/GeneralSettings.test.tsx}`, `src/components/workspace/{Sidebar.tsx,WorkspaceLayout.tsx}` | 2-pane Apple Version History modal (timeline, Diff/Content, Restore, Delete), Export Note `.zip` format modal, General Settings Version History Limit (`10/30/50/100`) |

---

### Task 1: Rust Backend — Version History Schema v2, Cap & Dedupe, `"pre_ai"` / `"pre_reload"` / `"pre_restore"`, & Path Migration

**Files:**
- Modify: `src-tauri/src/index/schema.rs`
- Modify: `src-tauri/src/index/db.rs`
- Modify: `src-tauri/src/vault/mover.rs`
- Modify: `src-tauri/src/ai/vault_tools.rs`
- Modify: `src-tauri/src/lib.rs`

**Interfaces:**
- Consumes: `VaultFs`, `VaultDb`, `GlobalDb`, `SelfWriteTracker`, `sha256_hex`, `extract_note_meta`
- Produces:
  - `VAULT_SCHEMA_VERSION = 2` with `note_versions (id, rel_path, content, content_hash, byte_len, reason, created_at)`
  - Structs: `NoteVersionSummary { id: i64, rel_path: String, content_hash: String, byte_len: usize, reason: String, created_at: i64, preview: String }`, `NoteVersionDetail { summary: NoteVersionSummary, content: String }`
  - `VaultDb` methods: `save_note_version`, `maybe_save_checkpoint_version`, `list_note_versions`, `get_note_version`, `delete_note_version`, `migrate_note_versions_path`, `prune_all_note_versions`
  - Tauri commands inside `pub mod commands`:
    - `list_note_versions(rel_path: String) -> Result<Vec<NoteVersionSummary>, VaultError>`
    - `get_note_version(version_id: i64) -> Result<Option<NoteVersionDetail>, VaultError>`
    - `save_note_version(rel_path: String, reason: String, content: Option<String>) -> Result<Option<NoteVersionSummary>, VaultError>`
    - `restore_note_version(rel_path: String, version_id: i64) -> Result<NoteFileContent, VaultError>`
    - `delete_note_version(version_id: i64) -> Result<(), VaultError>`
    - `set_version_retention_limit(max_versions: usize) -> Result<usize, VaultError>`

- [ ] **Step 1: Write failing Rust tests in `db.rs`, `mover.rs`, `vault_tools.rs`, and `lib.rs`**

- In `src-tauri/src/index/db.rs`:
  - `test_note_versions_dedupe_fifo_cap_checkpoint_and_path_migration`:
    - Save 4 distinct versions for `"notes/a.md"` with `max_versions = 3` → assert `list_note_versions` returns 3 entries (oldest pruned, newest first).
    - Saving the same `content_hash` consecutively returns `Ok(None)` without increasing count.
    - `maybe_save_checkpoint_version` with `min_interval_ms = 180_000` skips within the interval and saves once interval passes (or when 0 versions exist for non-empty content).
    - `migrate_note_versions_path("notes/a.md", "docs/b.md")` moves all versions to `"docs/b.md"` and empties `"notes/a.md"`.
    - `prune_all_note_versions(2)` trims each note to at most 2 newest rows.
- In `src-tauri/src/vault/mover.rs`:
  - `test_move_page_subtree_rewrites_video_src_and_migrates_note_versions`: create `Guide.md` with `<video src="assets/demo.mp4" controls></video>`, save a version in `VaultDb`, nest `Guide.md` into `Docs/Guide.md` via `move_page_subtree`, assert `Docs/Guide.md` contains `<video src="../assets/demo.mp4" controls></video>` AND `list_note_versions("Docs/Guide.md")` preserves the version!
- In `src-tauri/src/lib.rs`:
  - `test_save_note_version_in_memory_and_restore_creates_pre_restore_snapshot`: write `"doc.md"` (`"v1"`), save `"manual"` version (`None` reads disk), overwrite disk with `"v2"`, save `"pre_reload"` with `Some("unsaved local draft")` → verify both versions exist and `"pre_reload"` contains `"unsaved local draft"`, then call `restore_note_version` back to `"v1"` → assert disk is `"v1"` and a `"pre_restore"` snapshot of `"v2"` was automatically captured!
- In `src-tauri/src/ai/vault_tools.rs`:
  - Add assertion in `test_read_and_write_vault_tools_end_to_end` (or dedicated test `test_vault_tool_edit_captures_pre_ai_version`) confirming overwriting an existing note via `edit_note` records a `"pre_ai"` version in `note_versions`.

- [ ] **Step 2: Run `cargo test` to confirm RED**

Run: `cargo test --manifest-path src-tauri/Cargo.toml`
Expected: FAIL (missing `note_versions` methods and commands).

- [ ] **Step 3: Implement `schema.rs` v2 migration and `db.rs` version methods**

- Bump `VAULT_SCHEMA_VERSION` to `2` in `src-tauri/src/index/schema.rs` and add `CREATE TABLE IF NOT EXISTS note_versions (...)` + `CREATE INDEX IF NOT EXISTS idx_note_versions_path_time ON note_versions(rel_path, created_at DESC, id DESC);`. Ensure existing v1 DBs execute the `CREATE TABLE IF NOT EXISTS` migration cleanly without losing any existing tables.
- Implement `NoteVersionSummary`, `NoteVersionDetail`, and all 7 `VaultDb` methods in `src-tauri/src/index/db.rs` (`preview` extracts first non-empty body/title line truncated cleanly to 100 chars via `.chars().take(100)`).

- [ ] **Step 4: Wire version path migration in `mover.rs`/`lib.rs`, `"pre_ai"` in `vault_tools.rs`, `"checkpoint"` in `write_note_file`, and expose the 6 Tauri commands**

- Call `db.migrate_note_versions_path(&old, &new)` in both `move_page_subtree` (`mover.rs`) and `apply_move_with_tracking_and_index` (`lib.rs`).
- Add `max_versions: usize` parameter to `write_index_and_snapshot` (`vault_tools.rs`, passing `read_max_versions(&state.global_db)` from `commands::execute_vault_tool` and default `30` in unit tests): when `orig_bytes` is `Some(ref bytes)` and valid UTF-8, call `db.save_note_version(&receipt.rel_path, old_text, &sha256_hex(bytes), "pre_ai", max_versions)`.
- In `commands::write_note_file`, call `db.maybe_save_checkpoint_version(&receipt.rel_path, &content, &receipt.hash, 180_000, read_max_versions(&state.global_db))`.
- Implement and register `list_note_versions`, `get_note_version`, `save_note_version`, `restore_note_version`, `delete_note_version`, and `set_version_retention_limit` inside `pub mod commands` in `src-tauri/src/lib.rs`. Ensure `restore_note_version` verifies `version.rel_path` matches the normalized target `rel_path` (cross-note ID mismatch rejected with `VaultError::InvalidPath`!).

- [ ] **Step 5: Run Rust tests & clippy**

Run:
```powershell
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```
Expected: All Rust tests pass, 0 warnings.

- [ ] **Step 6: Commit**

```powershell
git add src-tauri/src/index/schema.rs src-tauri/src/index/db.rs src-tauri/src/vault/mover.rs src-tauri/src/ai/vault_tools.rs src-tauri/src/lib.rs
git commit -m "feat(versions): add SQLite v2 capped note_versions, auto-checkpoints, pre_ai/pre_reload snapshots, and restore"
```

---

### Task 2: Rust Backend — Streaming Media Asset Import (`import_vault_asset_from_path`) & Dual `.zip` Note Exporter (`export_note_bundle`)

**Files:**
- Modify: `src-tauri/Cargo.toml`
- Modify: `src-tauri/src/vault/fs.rs`
- Create: `src-tauri/src/vault/exporter.rs`
- Modify: `src-tauri/src/vault/mod.rs`
- Modify: `src-tauri/src/lib.rs`

**Interfaces:**
- Consumes: `VaultFs`, `VaultError`, `SavedAsset`, `extract_note_meta`, `parse_yaml_frontmatter` / `patch_yaml_frontmatter`
- Produces:
  - `VaultFs::import_asset_from_path(&self, note_rel_path: &str, source_abs_path: &Path) -> Result<SavedAsset, VaultError>`
  - `ExportFormat` (`markdown_zip` | `html_zip`), `ExportReceipt { dest_path: String, format: ExportFormat, included_assets: Vec<String>, missing_assets: Vec<String>, total_bytes: u64 }`
  - `export_note_bundle(fs: &VaultFs, rel_path: &str, format: ExportFormat, dest_zip_path: &Path) -> Result<ExportReceipt, VaultError>`
  - Tauri commands: `import_vault_asset_from_path(note_rel_path: String, source_abs_path: String) -> Result<SavedAsset, VaultError>`, `export_note_bundle(rel_path: String, format: ExportFormat, dest_zip_path: String) -> Result<ExportReceipt, VaultError>`

- [ ] **Step 1: Add `zip` dependency in `src-tauri/Cargo.toml` and write failing Rust unit tests in `fs.rs` and `exporter.rs`**

- Add `zip = { version = "2", default-features = false, features = ["deflate"] }` to `src-tauri/Cargo.toml`.
- In `src-tauri/src/vault/fs.rs`:
  - `test_import_asset_from_path_streams_video_dedupes_and_rejects_disallowed_ext`: create a temporary `.mp4` outside the Vault, import it for `"Guides/Demo.md"` → assert `markdown_rel_path` starts with `"../assets/"`, bytes match identically, importing the exact same `.mp4` again deduplicates to the same `asset_rel_path`, and importing a `.exe` or `.svg` returns `Err(VaultError::InvalidPath(_))`.
- In `src-tauri/src/vault/exporter.rs`:
  - `test_export_markdown_zip_bundles_video_cover_image_rewrites_links_and_blocks_traversal`: create `"Guides/Demo.md"` with `cover: "../assets/banner.png"`, `![Shot](../assets/shot.png)`, `<video src="../assets/clip.mp4" controls></video>`, `![Missing](../assets/missing.png)`, and `![Evil](../../outside.png)` (with an actual file outside the Vault). Export as `MarkdownZip` → inspect the `.zip` archive with `zip::ZipArchive`:
    - Assert `assets/banner.png`, `assets/shot.png`, `assets/clip.mp4` are present with `CompressionMethod::Stored` and exact bytes.
    - Assert `Demo.md` (with `Deflated`) rewrites those links to `assets/banner.png`, `assets/shot.png`, `assets/clip.mp4`.
    - Assert `receipt.missing_assets` contains `../assets/missing.png`, and `outside.png` is NEVER inside the ZIP!
  - `test_export_html_zip_renders_escaped_apple_html_with_video_player`: export the same note (plus `<script>alert(1)</script>` text in body) as `HtmlZip` → assert `index.html` is in the ZIP, contains `<video src="assets/clip.mp4" controls`, escapes `<script>` (`&lt;script&gt;`), and `assets/clip.mp4` is stored with `CompressionMethod::Stored`.

- [ ] **Step 2: Run `cargo test` to confirm RED**

Run: `cargo test --manifest-path src-tauri/Cargo.toml`
Expected: FAIL (missing `import_asset_from_path` and `exporter` module).

- [ ] **Step 3: Implement `VaultFs::import_asset_from_path` in `src-tauri/src/vault/fs.rs`**

Validate `note_rel_path` inside sandbox, validate `source_abs_path` is a regular file, check lowercase extension against `ALLOWED_ASSET_EXTENSIONS` (`png`, `jpg`, `jpeg`, `gif`, `webp`, `avif`, `bmp`, `mp4`, `webm`, `mov`, `m4v`, `ogg`, `ogv`). Stream-hash via `Sha256` with a `64 KiB` buffer, scan existing `assets/*-<hash12>.<ext>` for identical byte length + streaming SHA-256 dedupe, otherwise stream-copy to `.mynotion-tmp-*` + `sync_all` + atomic rename into `assets/<ts_ms>-<hash12>.<ext>` (with Windows rename retry). Return depth-adjusted `SavedAsset`.

- [ ] **Step 4: Implement `src-tauri/src/vault/exporter.rs`, export in `vault/mod.rs`, and wire commands in `lib.rs`**

Implement `export_note_bundle`:
- Resolve all vault-relative media references (frontmatter `cover:`, non-fenced Markdown `![alt](path)` images, HTML `<img src="...">`, `<video src="...">`, `<source src="...">`) relative to the note's parent directory via `fs.resolve_safe`. Reject/skip any `..` traversal escaping the Vault root, `http://`/`https://`/`data:`, or non-file paths.
- Deduplicate & disambiguate colliding asset basenames cleanly (`name.mp4`, `name-2.mp4`).
- Write `.zip` via temp file next to `dest_zip_path` + atomic rename:
  - Media files streamed directly from disk with `SimpleFileOptions::default().compression_method(CompressionMethod::Stored)`.
  - `MarkdownZip`: write `<sanitized_stem>.md` (rewritten frontmatter `cover` + body links) with `Deflated`.
  - `HtmlZip`: render frontmatter title/properties + Markdown blocks (headings, paragraphs, bold/italic/code/links, lists/tasks, blockquotes, callouts, toggles, tables, code blocks, images, `<video src="assets/..." controls preload="metadata">`) into clean HTML-escaped Apple Editorial Light/Dark `index.html` with `Deflated`.
- Expose `import_vault_asset_from_path` and `export_note_bundle` in `src-tauri/src/lib.rs` `pub mod commands` and `tauri::generate_handler!`.

- [ ] **Step 5: Verify Rust tests & clippy pass**

Run:
```powershell
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```
Expected: All Rust tests pass, 0 warnings.

- [ ] **Step 6: Commit**

```powershell
git add src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/src/vault/fs.rs src-tauri/src/vault/exporter.rs src-tauri/src/vault/mod.rs src-tauri/src/lib.rs
git commit -m "feat(media): add streaming asset import and dual zip note exporter with video bundling"
```

---

### Task 3: Video Block Round-Trip, Editor Alignment, `SlashMenu` Scroll & `Ctrl+J`, Pointer Block Drag + `Alt+↑/↓` & Apple Micro-Animations

**Files:**
- Modify: `src/lib/tauri.ts`
- Modify: `src/lib/markdown/types.ts`
- Modify: `src/lib/markdown/parse.ts`
- Modify: `src/lib/markdown/serialize.ts`
- Modify: `src/lib/markdown/__tests__/roundtrip.test.ts`
- Create: `src/components/editor/extensions/VideoNode.tsx`
- Modify: `src/components/editor/extensions/index.ts`
- Modify: `src/components/editor/SlashMenu.tsx`
- Modify: `src/components/editor/DragHandleMenu.tsx`
- Modify: `src/components/editor/BubbleMenuBar.tsx`
- Modify: `src/components/editor/NotionEditor.tsx`
- Modify: `src/index.css`
- Modify: `src/components/editor/__tests__/NotionEditor.test.tsx`

**Interfaces:**
- Consumes: Task 1 & 2 Tauri commands (`list_note_versions`, `get_note_version`, `save_note_version`, `restore_note_version`, `delete_note_version`, `set_version_retention_limit`, `import_vault_asset_from_path`, `export_note_bundle`)
- Produces:
  - `src/lib/tauri.ts`: TypeScript wrappers & types `NoteVersionSummary`, `NoteVersionDetail`, `ExportFormat`, `ExportReceipt`, `listNoteVersions`, `getNoteVersion`, `saveNoteVersion`, `restoreNoteVersion`, `deleteNoteVersion`, `setVersionRetentionLimit`, `importVaultAssetFromPath`, `exportNoteBundle`, `pickMediaFile`, `pickExportZipPath`
  - `VideoNode` (`type: "video"`, attrs `{ src, width, title }`, command `setVideo`) + `<video src="..." controls>` Markdown round-trip
  - `BlockMoveShortcuts` (`Alt-ArrowUp` / `Alt-ArrowDown`) & Pointer-Event `DragHandleMenu` with drop indicator (`data-testid="block-drop-indicator"`)
  - `SlashMenu` without `Ask AI`, with `Video`, and `scrollIntoView({ block: "nearest" })`; `Ctrl+J` Inline AI shortcut inside `NotionEditor`
  - `.mn-animate-pop`, `.mn-animate-slide-right`, `.mn-animate-toast` CSS animations in `src/index.css`

- [ ] **Step 1: Write failing tests in `roundtrip.test.ts` and `NotionEditor.test.tsx`**

- In `src/lib/markdown/__tests__/roundtrip.test.ts`:
  - `test_video_tag_roundtrip_preserves_src_width_and_title`: parse & serialize `<video src="../assets/demo.mp4" controls width="640" title="Walkthrough"></video>` → assert AST node is `type: "video"` (NOT `rawBlock`) with exact attrs, and serializes back cleanly without data loss.
- In `src/components/editor/__tests__/NotionEditor.test.tsx`:
  - `test_editor_aligns_flush_with_title_and_frontmatter_only_update_preserves_doc`: assert `.mynotion-prose` does NOT have `pl-12`; re-render with updated YAML `title:` while body is unchanged → assert ProseMirror selection/content is not reset.
  - `test_slash_menu_excludes_ask_ai_includes_video_scrolls_selection_and_ctrl_j_triggers_ai`: type `/` → assert `"Ask AI"` is NOT in `SlashMenu`, `"Video"` IS present; spy on `HTMLElement.prototype.scrollIntoView`, press `ArrowDown` → assert `scrollIntoView({ block: "nearest" })` called; press `Ctrl+J` → assert `onTriggerInlineAi` invoked!
  - `test_pointer_drag_handle_moves_block_with_indicator_and_short_click_opens_menu`: hover first block, short `pointerDown` + `pointerUp` (`< 4px`) opens `Block actions menu` without reordering; `pointerDown` + `pointerMove` (`>= 4px` past second block) renders `[data-testid="block-drop-indicator"]`, `Escape` cancels cleanly; second drag + `pointerUp` reorders blocks in one undo step (`editor.commands.undo()` restores original order!).
  - `test_alt_arrow_moves_block_and_video_node_renders_safely`: press `Alt+ArrowDown` on first paragraph → swaps with second paragraph; render `<video src="assets/demo.mp4" controls></video>` → renders `<video>` element, while `<video src="javascript:alert(1)" controls></video>` renders blocked fallback.

- [ ] **Step 2: Run focused Vitest suites to confirm RED**

Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/lib/markdown/__tests__/roundtrip.test.ts src/components/editor/__tests__/NotionEditor.test.tsx`
Expected: FAIL on all new assertions.

- [ ] **Step 3: Add Task 1–2 IPC wrappers & dialog pickers in `src/lib/tauri.ts`, and implement `<video>` Markdown parse/serialize**

- Add all version-history, streaming-import, export-bundle, and OS file/save dialog wrappers in `src/lib/tauri.ts` (matching Rust serde names 1:1 and degrading safely outside Tauri runtime).
- Add `video` to `src/lib/markdown/types.ts`, `tryParseStandaloneVideoTag` in `src/lib/markdown/parse.ts` (before Rule 11 HTML blocks), and `serializeVideoNode` in `src/lib/markdown/serialize.ts`.

- [ ] **Step 4: Implement `VideoNode.tsx`, `BlockMoveShortcuts`, updated `SlashMenu.tsx`, Pointer-Event `DragHandleMenu.tsx`, `NotionEditor.tsx`, and Apple motion in `src/index.css`**

- `VideoNode.tsx`: Apple-minimal resizable `<video controls preload="metadata">` NodeView with `resolveVaultAssetSrc` security check, width handles (`240px–1200px`), and subtle caption input.
- `extensions/index.ts`: register `VideoNode` and `BlockMoveShortcuts` (`Alt-ArrowUp` / `Alt-ArrowDown` swapping the active top-level block with its previous/next sibling while preserving caret offset).
- `SlashMenu.tsx`: remove `"ai"` & `"AI"` category, add `"video"` under `"Media"`, add `role="option"` + `aria-selected` + `scrollIntoView({ block: "nearest" })` on `selectedIndex` change, and apply `.mn-animate-pop`.
- `DragHandleMenu.tsx`:
  - Position left gutter outside the text column (`blockRect.left - containerRect.left - 44`, clamped to `-30` on narrow screens) and vertically aligned to the block's first line.
  - Replace HTML5 `draggable` + `onMouseDown preventDefault` with Pointer Events (`pointerdown` → `>= 4px` threshold → `.mynotion-block-dragging` + `[data-testid="block-drop-indicator"]` Apple Blue horizontal line + floating pill → `pointerup` atomic move; `< 4px` toggles block action menu; `Escape` cancels cleanly).
- `NotionEditor.tsx`:
  - Remove `pl-12 pr-6` from `EditorContent` (`py-3 focus:outline-none`).
  - Skip ProseMirror `tr.replaceWith` in external sync when `!noteChanged` and `parseFrontmatter(initialRaw).body === parseFrontmatter(lastEmittedRawRef.current).body`.
  - Bind `Mod-j` shortcut to `handleInlineAiTrigger` (`selection` mode when non-empty selection, `slash` mode when collapsed).
  - Add `scrollIntoView({ block: "nearest" })` to `WikilinkSuggestPopover` and wire `/video` Insert Video frosted-glass modal (calling `pickMediaFile("video")` → `importVaultAssetFromPath` in Tauri, or `<input type="file">` fallback + URL input).
- `src/index.css`: add `.mn-animate-pop`, `.mn-animate-slide-right`, `.mn-animate-toast`, `.mynotion-block-dragging`, and `@media (prefers-reduced-motion: reduce)`.

- [ ] **Step 5: Run Vitest & typecheck**

Run:
```powershell
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck
```
Expected: All tests PASS (updating any existing test in `NotionEditor.test.tsx` that previously triggered Inline AI via `/ai` to use `Ctrl+J`!), 0 TypeScript errors.

- [ ] **Step 6: Commit**

```powershell
git add src/lib/tauri.ts src/lib/markdown/ src/components/editor/ src/index.css
git commit -m "feat(editor): fix alignment, add VideoNode, SlashMenu scroll, Ctrl+J AI, Pointer drag, and Apple motion"
```

---

### Task 4: Navigation Back/Forward History, Multi-Trigger Auto-Save, Instant `New Page` + Auto-Rename, & Snapshot Hooks

**Files:**
- Modify: `src/stores/editorStore.ts`
- Modify: `src/stores/vaultStore.ts`
- Modify: `src/stores/__tests__/vaultStore.test.ts`
- Modify: `src/components/workspace/Sidebar.tsx`
- Modify: `src/components/workspace/TabBar.tsx`
- Modify: `src/components/workspace/PageHeader.tsx`
- Modify: `src/components/workspace/CommandPalette.tsx`
- Modify: `src/components/workspace/WorkspaceLayout.tsx`
- Modify: `src/components/workspace/__tests__/PageHeaderAndSidebar.test.tsx`

**Interfaces:**
- Consumes: Task 3's `src/lib/tauri.ts` (`saveNoteVersion`, `setVersionRetentionLimit`), `.mn-animate-pop` / `.mn-animate-slide-right` / `.mn-animate-toast`
- Produces:
  - `editorStore.ts`: `versionRetentionLimit: number` (default `30`, hydrated from `"versions.max_per_note"`), `setVersionRetentionLimit(limit: number)`, `focusTitleTabId: string | null`, `setFocusTitleTabId(id: string | null)`
  - `vaultStore.ts`: `NavEntry`, `navBackStack`, `navForwardStack`, `navCurrent`, `navigateBack()`, `navigateForward()`, `syncUntitledFilename(tabId: string, desiredTitle: string)`, `applyRestoredNote(tabIdOrPath: string, restored: NoteFileContent)`
  - `TabBar.tsx`: `‹` (`Go Back`) / `›` (`Go Forward`) buttons + `History` button (`onOpenHistory` prop)
  - `PageHeader.tsx`: auto-focus on `focusTitleTabId`, Enter → editor focus + blur/Enter `syncUntitledFilename`, hover `Export` button (`onRequestExport` prop)
  - `WorkspaceLayout.tsx`: multi-trigger autosave (blur, `visibilitychange`, 30s interval), `Ctrl+S` manual version save, `Ctrl+J` fallback, `Alt+ArrowLeft/Right` & mouse `button 3/4`, `pre_ai` snapshot before `applyInlineAiToEditor`

- [ ] **Step 1: Write failing tests in `vaultStore.test.ts` and `PageHeaderAndSidebar.test.tsx`**

- In `src/stores/__tests__/vaultStore.test.ts`:
  - `test_navigation_back_forward_dedupes_remaps_prunes_and_skips_deleted`: navigate A → B → C → Back (B) → Back (A) → Forward (B); navigate to D clears forward stack; rename B → B2 updates stack; delete D prunes/skips gracefully; conflict tab in single-page mode blocks Back cleanly.
  - `test_syncUntitledFilename_renames_untitled_and_avoids_sibling_collision`: create `Untitled.md` alongside existing `Notes.md`, call `syncUntitledFilename(tab.id, "Notes")` → renames cleanly to `Notes-2.md` with `new_title: "Notes"`; calling on a non-untitled file (`Architecture.md`) is a no-op.
  - `test_reloadTabFromDisk_captures_pre_reload_version_of_unsaved_buffer`: dirty conflicted tab calls `reloadTabFromDisk` → asserts `saveNoteVersion(relPath, "pre_reload", tab.content)` called BEFORE `readNoteFile`.
- In `src/components/workspace/__tests__/PageHeaderAndSidebar.test.tsx`:
  - `test_new_page_and_hover_plus_create_untitled_immediately_and_focus_title`: clicking `New Page` and clicking `Add sub-page to Architecture` call `createNote` immediately with `"Untitled"` without rendering a sidebar title input form, and set `focusTitleTabId`.
  - `test_page_header_enter_and_blur_auto_rename_untitled_and_tabbar_back_forward`: typing `"Q1 Plan"` on an `Untitled.md` tab and blurring calls `syncUntitledFilename`; `TabBar` `Go Back` / `Go Forward` buttons reflect stack state and invoke `navigateBack` / `navigateForward`.

- [ ] **Step 2: Run focused tests to confirm RED**

Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/stores/__tests__/vaultStore.test.ts src/components/workspace/__tests__/PageHeaderAndSidebar.test.tsx`
Expected: FAIL on new navigation, untitled auto-rename, pre_reload, and instant New Page tests.

- [ ] **Step 3: Implement Back/Forward, `syncUntitledFilename`, `applyRestoredNote`, and `"pre_reload"` snapshot in `editorStore.ts` and `vaultStore.ts`**

- In `editorStore.ts`: add `versionRetentionLimit: 30` (hydrated in `hydrateUiSettings` from `"versions.max_per_note"`), `setVersionRetentionLimit(limit)` calling `apiSetVersionRetentionLimit(limit)`, and `focusTitleTabId` / `setFocusTitleTabId`.
- In `vaultStore.ts`:
  - Implement `NavEntry` + `navBackStack`/`navForwardStack`/`navCurrent` + `navigateBack`/`navigateForward` (max depth 100, skip deleted files on `readNoteFile` error, clear on vault switch/close, remap in `moveOrRenamePageNode`/`renameOrMoveEntry`, prune in `deletePageNode`/`deleteEntry`, honor conflict protection).
  - Implement `syncUntitledFilename(tabId, desiredTitle)`: only triggers when `noteStemFromPath(tab.relPath)` matches `/^Untitled(?:-\d+)?$/i` and `desiredTitle` is non-empty and not `/^Untitled(?:-\d+)?$/i`; allocates a collision-free sibling slug against current `tree` & `openTabs`, flushes clean edits, and calls `moveOrRenamePageNode` (keeping exact `desiredTitle` in `frontmatter.title`).
  - Implement `applyRestoredNote(tabIdOrPath, restored)` updating `content`, `savedContent`, `diskHash`, `diskMtimeMs`, `isDirty: false`, `conflict: null`, `deletedOnDisk: false`, `isVirtual: false`, chrome, and catalog.
  - Update `reloadTabFromDisk`: if `target.isDirty || target.conflict !== null`, invoke `saveNoteVersion(target.relPath, "pre_reload", target.content)` (non-fatal `.catch(() => {})` outside Tauri) before `readNoteFile`.

- [ ] **Step 4: Update `Sidebar.tsx`, `TabBar.tsx`, `PageHeader.tsx`, `CommandPalette.tsx`, and `WorkspaceLayout.tsx`**

- `Sidebar.tsx`: remove `creatingKind` inline form popup — clicking `New Page` or hover `+` immediately creates `"Untitled"` via `createNote` (guarding root `assets/`), expands parent when creating sub-page, and calls `setFocusTitleTabId(created.id)`. Apply `.mn-animate-pop` to popovers and smooth chevron rotation.
- `PageHeader.tsx`: auto-focus & select title when `focusTitleTabId === tab.id`; on `blur` or `Enter`, invoke `void syncUntitledFilename(tab.id, titleDraft.trim())`; on `Enter`, focus start of `NotionEditor`; add quiet `Export` action in the hover strip (`onRequestExport`).
- `TabBar.tsx`: add hairline `Go Back` (`ChevronLeft`) and `Go Forward` (`ChevronRight`) buttons on left cluster; add quiet `History` button (`onOpenHistory`) when a non-virtual note is active.
- `CommandPalette.tsx`: add `scrollIntoView({ block: "nearest" })` on `selectedIndex` change, add `.mn-animate-pop`, and expose `onOpenHistory` / `onOpenExport` commands (`Version History`, `Export Current Note...`).
- `WorkspaceLayout.tsx`:
  - Add multi-trigger auto-save listeners: `window` `blur`, `document` `visibilitychange` (`hidden`), and `30_000ms` dirty safety interval.
  - On `Ctrl+S`: flush active/dirty tabs AND call `saveNoteVersion(activeTab.relPath, "manual", null)` for the focused non-virtual note.
  - On `Ctrl+J`: fallback shortcut to trigger Inline AI when an editor tab is active.
  - On `Alt+ArrowLeft` / `Alt+ArrowRight` and `window` `mouseup` `button === 3` / `4`: call `navigateBack()` / `navigateForward()`.
  - Inside `InlineAiPopover` `onAccept`: capture `void saveNoteVersion(inlineAiSession.notePath, "pre_ai", currentTab.content)` right before `applyInlineAiToEditor(...)`.
  - Apply `.mn-animate-slide-right` to right panels and `.mn-animate-toast` to status toast.

- [ ] **Step 5: Run full Vitest & typecheck**

Run:
```powershell
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck
```
Expected: All tests PASS (including updating any existing Sidebar test that previously typed into a pre-creation `New note title` input), 0 errors.

- [ ] **Step 6: Commit**

```powershell
git add src/stores/ src/components/workspace/Sidebar.tsx src/components/workspace/TabBar.tsx src/components/workspace/PageHeader.tsx src/components/workspace/CommandPalette.tsx src/components/workspace/WorkspaceLayout.tsx src/components/workspace/__tests__/PageHeaderAndSidebar.test.tsx
git commit -m "feat(workspace): add Back/Forward nav, multi-trigger autosave, instant New Page auto-rename, and snapshot hooks"
```

---

### Task 5: Version History Modal, Export Note Modal & General Settings Retention Cap

**Files:**
- Create: `src/components/workspace/VersionHistoryModal.tsx`
- Create: `src/components/workspace/ExportModal.tsx`
- Create: `src/components/workspace/__tests__/VersionHistoryAndExport.test.tsx`
- Modify: `src/components/settings/GeneralSettings.tsx`
- Modify: `src/components/settings/__tests__/GeneralSettings.test.tsx`
- Modify: `src/components/workspace/Sidebar.tsx` (wire `Version History` and `Export Note...` in `···` menu)
- Modify: `src/components/workspace/WorkspaceLayout.tsx` (mount `VersionHistoryModal` and `ExportModal` cleanly)

**Interfaces:**
- Consumes: Task 3's `listNoteVersions`, `getNoteVersion`, `restoreNoteVersion`, `deleteNoteVersion`, `exportNoteBundle`, `pickExportZipPath`; Task 4's `editorStore.versionRetentionLimit`, `editorStore.setVersionRetentionLimit`, `vaultStore.flushSave`, `vaultStore.applyRestoredNote`, `TabBar` `onOpenHistory`, `PageHeader` `onRequestExport`, `CommandPalette` `onOpenHistory`/`onOpenExport`; existing `createUnifiedDiff` & `parseUnifiedDiff` in `src/lib/ai/diff.ts`
- Produces:
  - `VersionHistoryModal({ open, noteRelPath, tabId, currentContent, onClose })`
  - `ExportModal({ open, noteRelPath, noteTitle, tabId, onClose })`
  - `GeneralSettings` **Version History Limit** segmented selector (`10` / `30` / `50` / `100`)

- [ ] **Step 1: Write failing tests in `VersionHistoryAndExport.test.tsx` and `GeneralSettings.test.tsx`**

- In `src/components/workspace/__tests__/VersionHistoryAndExport.test.tsx`:
  - `test_version_history_modal_lists_diffs_and_restores_version`: mock `listNoteVersions`, `getNoteVersion`, `restoreNoteVersion`; open modal → asserts timeline shows reason badges (`Manual`, `Auto`, `Before AI`), defaults to Diff view showing added/removed lines against `currentContent`, switching to `Content` shows full text, clicking `Restore Version` invokes `restoreNoteVersion` and updates the tab via `applyRestoredNote`.
  - `test_export_modal_flushes_dirty_tab_and_exports_selected_zip_format`: mock `flushSave`, `pickExportZipPath`, `exportNoteBundle`; select `Offline Web Archive (.zip)`, click `Export` → asserts `flushSave` ran first, `exportNoteBundle(relPath, "html_zip", destPath)` called, and success toast reports bundled asset count.
- In `src/components/settings/__tests__/GeneralSettings.test.tsx`:
  - `test_version_retention_limit_selector_persists_cap`: click `50` in Version History Limit control → asserts `setVersionRetentionLimit(50)` called and `useEditorStore.getState().versionRetentionLimit === 50`.

- [ ] **Step 2: Run new tests to confirm RED**

Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/components/workspace/__tests__/VersionHistoryAndExport.test.tsx src/components/settings/__tests__/GeneralSettings.test.tsx`
Expected: FAIL (missing modals and retention control).

- [ ] **Step 3: Implement `VersionHistoryModal.tsx`, `ExportModal.tsx`, and `GeneralSettings.tsx` retention selector**

- `VersionHistoryModal.tsx`: frosted-glass Apple 2-pane modal (`.mn-animate-pop`, `Escape` closes, click backdrop closes), zero emojis. Left `220px` version list with human-readable timestamps, semantic badge (`Manual`, `Auto`, `Before Restore`, `Before Reload`, `Before AI`), byte size, and hover delete button. Right pane with `Diff` / `Content` segmented switcher (line-level diff via `createUnifiedDiff` + `parseUnifiedDiff` in `src/lib/ai/diff.ts`) and primary Apple Blue `Restore Version` button calling `restoreNoteVersion` + `applyRestoredNote` + toast.
- `ExportModal.tsx`: frosted-glass Apple modal (`.mn-animate-pop`), zero emojis. Two selectable format cards (`Markdown Archive (.zip)` and `Offline Web Archive (.zip)`), flushes dirty tab via `flushSave(tabId)` before opening `pickExportZipPath`, calls `exportNoteBundle`, displays clear error alert on failure or toast with bundled/missing asset summary on success.
- `GeneralSettings.tsx`: add `Version History Limit` grouped row with segmented buttons `10 | 30 | 50 | 100` (`aria-pressed`), calling `setVersionRetentionLimit`.

- [ ] **Step 4: Wire `VersionHistoryModal` & `ExportModal` into `Sidebar.tsx` (`···` menu) and `WorkspaceLayout.tsx`**

- Add `Version History` and `Export Note...` actions to `Sidebar.tsx`'s `···` menu (disabled/hidden for unmaterialized virtual parent folders with `noteRelPath === null`).
- Mount `VersionHistoryModal` and `ExportModal` in `WorkspaceLayout.tsx`, connected to `TabBar` (`History`), `PageHeader` (`Export`), `Sidebar` (`···`), and `CommandPalette`.

- [ ] **Step 5: Run full Vitest & typecheck**

Run:
```powershell
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck
```
Expected: All tests PASS, 0 errors.

- [ ] **Step 6: Commit**

```powershell
git add src/components/workspace/VersionHistoryModal.tsx src/components/workspace/ExportModal.tsx src/components/workspace/__tests__/VersionHistoryAndExport.test.tsx src/components/settings/GeneralSettings.tsx src/components/settings/__tests__/GeneralSettings.test.tsx src/components/workspace/Sidebar.tsx src/components/workspace/WorkspaceLayout.tsx
git commit -m "feat(ui): add VersionHistoryModal, ExportModal, and General Settings version retention limit"
```

---

### Task 6: Full Verification Gate, Whole-Branch Review & Standalone Release `mynotion.exe` Build

**Files:**
- No planned code edits unless verification or Final Review surfaces an issue.

- [ ] **Step 1: Run complete Rust test & clippy suite**

Run:
```powershell
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```
Expected: All Rust tests pass, 0 warnings.

- [ ] **Step 2: Run complete frontend Vitest, typecheck & Vite production build**

Run:
```powershell
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" build
```
Expected: All test files pass with 0 failures/warnings, 0 TS errors, Vite build succeeds.

- [ ] **Step 3: Build standalone zero-console Windows Release executable**

Run:
```powershell
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" tauri build --no-bundle
```
Expected: Exits 0 with 0 warnings and produces `src-tauri\target\release\mynotion.exe`.
