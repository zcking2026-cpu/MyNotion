# Standalone `.md` File Loading & Direct Markdown Auto-Rendering Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable MyNotion to open, watch, and edit standalone `.md`/`.markdown` files in-place (via Windows right-click "Open with", default `.md` editor association, single-instance CLI forwarding, drag-and-drop, and `Ctrl+O` picker, with or without a Vault) and support full direct Markdown authoring (H1–H6 parity, live input rules, parser-backed smart paste, and lossless `Visual | Split | Source` modes with a strictly passive Split preview).

**Architecture:** Extend Rust with an opaque `external_id` grant registry (`vault::external`), handle-bound file/media validation, ack-based StrictMode-safe open delivery, single-instance forwarding, and HKCU Windows registry associations (`os_assoc`). On the frontend, extend `OpenNoteTab` with discriminated `vault | external` ownership, upgrade the Markdown schema/parser/serializer/folding to H1–H6, add `MarkdownLiveRules` for live input and parser-backed smart paste, and add `MarkdownSourceEditor` + passive `previewMode` across `NotionEditor`, `PageHeader`, and `PropertiesBar` for `Visual | Split | Source`.

**Tech Stack:** Rust 2021, Tauri v2 (`2.13`), `tauri-plugin-single-instance` (`2.5`), `tauri-plugin-dialog` (`2.8`), `notify` (`9`), `winreg` (`0.55`), `windows-sys` (`Win32_UI_Shell`, `Win32_Storage_FileSystem`, `Win32_Foundation`), React 19, TypeScript 5.9, Tiptap v3 (`3.35.1`), Zustand 5, Tailwind CSS v4, Vitest 5.

**Spec:** [docs/superpowers/specs/2026-12-06-markdown-file-loading-and-live-authoring-design.md](../specs/2026-12-06-markdown-file-loading-and-live-authoring-design.md)

## Global Constraints

- **Vault Sandbox (`INV-1`):** Never weaken `VaultFs::resolve_safe`; standalone files never mutate Vault SQLite/watcher state unless explicitly promoted or imported.
- **Standalone Grant Boundary (`INV-2`):** New standalone Markdown commands (`read_external_markdown`, `write_external_markdown`, `close_external_markdown`, `resolve_external_media_asset`, `import_external_markdown_to_vault`) accept opaque Rust-minted `external_id` only — never raw host paths from the renderer.
- **Bounded Handle-Bound Validation (`INV-3`):** External Markdown reads/writes enforce `MAX_EXTERNAL_MD_BYTES = 10 * 1024 * 1024` (10 MiB) and UTF-8; file/media validation binds to the opened OS handle (`GetFinalPathNameByHandleW` on Windows / `fstat` on Unix) and checks safe media extensions on both `rel_src` and the resolved final path.
- **Single-File Asset Scope (`INV-4`):** External media uses `asset_protocol_scope().allow_file(&final_asset_path)` only — never `allow_directory` on an external parent directory.
- **Lossless Buffer & Passive Preview (`INV-5`):** Switching `Visual | Split | Source` never reformats untouched raw Markdown (`tab.content`); Split preview (`PageHeader`, `PropertiesBar`, `NotionEditor`, embedded databases) is 100% display-only.
- **Windows Release Invariants:** Preserve `#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]`, `CREATE_NO_WINDOW` on child processes, `#[tauri::command]` inside `pub mod commands`, zero-emoji Apple-editorial UI, and `pnpm` invoked via `& "$env:LOCALAPPDATA\pnpm\pnpm.exe"` on Windows PowerShell 5.1.

## Review Focus

1. **CJK / spaces / percent-encoded paths in Windows external `.md` and relative media** (e.g., `测试 文档.markdown` referencing `./图 片.png` or `./img%201.png`): must open, quote in HKCU command, validate handle identity, and render relative media without panic or broken images — pinned in Tasks 1, 2, and 4.
2. **Untouched CRLF + UTF-8 BOM + frontmatter-less external `.md` switched across `Visual → Split → Source → Visual`**: must remain byte-for-byte identical with `isDirty === false` and zero injected YAML frontmatter — pinned in Task 5.
3. **Typography `emDash` (`--` → `—`) firing while typing `| --- | --- |` in Visual mode**: pressing Enter after the delimiter row must still trigger GFM `table` conversion cleanly — pinned in Task 4.
4. **React StrictMode double-mount with out-of-order delayed `register_open_listener(1)` completing after mount #2 (`subscriptionGen = 2`)**: stale registration must be rejected so mount #2 stays active and receives subsequent warm single-instance opens — pinned in Tasks 1 and 6.
5. **External file hitting write-time `Conflict`, `DeletedOnDisk`, `RestoreUnavailable`, or read-only error when user clicks window Close (`X`)**: `win.destroy()` must abort, `closing` guard must reset, recovery UI must focus the blocking tab, and explicit discard must allow closing — pinned in Task 6.

---

## File Map

| Task | Creates | Modifies |
| --- | --- | --- |
| Task 1 | `src-tauri/src/vault/external.rs` | `src-tauri/Cargo.toml`, `src-tauri/src/vault/mod.rs`, `src-tauri/src/lib.rs` |
| Task 2 | `src-tauri/src/os_assoc.rs` | `src-tauri/tauri.conf.json`, `src-tauri/src/lib.rs`, `src/lib/tauri.ts`, `src/components/settings/GeneralSettings.tsx`, `src/components/settings/__tests__/GeneralSettings.test.tsx` |
| Task 3 | *(none)* | `src/lib/markdown/types.ts`, `src/components/editor/types.ts`, `src/lib/markdown/parse.ts`, `src/lib/markdown/serialize.ts`, `src/components/editor/extensions/index.ts`, `src/components/editor/extensions/HeadingFold.ts`, `src/components/workspace/OutlineBacklinksDrawer.tsx`, `src/index.css`, `src/lib/markdown/__tests__/roundtrip.test.ts`, `src/components/editor/__tests__/NotionEditor.test.tsx` |
| Task 4 | `src/components/editor/extensions/MarkdownLiveRules.ts`, `src/components/editor/__tests__/MarkdownLiveRules.test.tsx` | `src/components/editor/extensions/index.ts`, `src/components/editor/extensions/ImageEnhanced.tsx`, `src/components/editor/extensions/VideoNode.tsx` |
| Task 5 | `src/components/editor/MarkdownSourceEditor.tsx`, `src/components/editor/__tests__/EditorModesAndSplitPreview.test.tsx` | `src/stores/editorStore.ts`, `src/components/editor/NotionEditor.tsx`, `src/components/workspace/PageHeader.tsx`, `src/components/workspace/PropertiesBar.tsx`, `src/components/workspace/TabBar.tsx` |
| Task 6 | *(none)* | `src/stores/vaultStore.ts`, `src/lib/tauri.ts`, `src/stores/aiStore.ts`, `src/components/ai/InNoteAiOverlay.tsx`, `src/App.tsx`, `src/components/workspace/WelcomeScreen.tsx`, `src/components/workspace/Sidebar.tsx`, `src/components/workspace/WorkspaceLayout.tsx`, `src/components/workspace/OutlineBacklinksDrawer.tsx`, `src/components/workspace/CommandPalette.tsx`, `src/stores/__tests__/vaultStore.test.ts`, `src/lib/__tests__/tauri.test.ts`, `src/App.test.tsx`, `src/components/workspace/__tests__/PageHeaderAndSidebar.test.tsx` |

---

### Task 1: Rust External-File Grant Registry, Handle-Bound I/O, Commit Modes, Watcher & Single-Instance Intake

**Files:**
- Create: `src-tauri/src/vault/external.rs`
- Modify: `src-tauri/Cargo.toml`
- Modify: `src-tauri/src/vault/mod.rs`
- Modify: `src-tauri/src/lib.rs` (AppState fields, `pub mod commands` external & vault-lifecycle commands, `read_note_file` `expected_vault_hash`, `tauri-plugin-single-instance`, cold-start CLI intake, `WindowEvent::DragDrop`)

**Interfaces:**
- Consumes: `crate::vault::fs::{VaultFs, VaultError, is_markdown_filename, normalize_path_key}`, `crate::vault::watcher::SelfWriteTracker`, `crate::app_paths::{AppPaths, sha256_hex}`, `crate::index::VaultDb`
- Produces:
  - Rust structs/enums (serde JSON contracts consumed by Task 2 `src/lib/tauri.ts`):
    - `PendingOpenEnvelope { request_id: u64, targets: Vec<MarkdownOpenTarget> }`
    - `RegisterOpenListenerResult { accepted: bool, listener_id: u64, pending: Vec<PendingOpenEnvelope> }`
    - `MarkdownOpenTarget`: `#[serde(tag = "kind", rename_all = "snake_case")]` `VaultNote { vault_hash: String, rel_path: String, fallback_external_id: String }` | `ExternalFile { external_id: String, abs_path: String, file_name: String, content: String, hash: String, mtime_ms: i64 }`
    - `ExternalWriteMode`: `#[serde(tag = "kind", rename_all = "snake_case")]` `Normal { expected_hash: String }` | `KeepMine { reviewed_disk_hash: String }` | `Restore`
    - `ExternalWriteOutcome`: `#[serde(tag = "kind", rename_all = "snake_case")]` `Saved { hash: String, mtime_ms: i64 }` | `Conflict { disk_content: String, disk_hash: String, disk_mtime_ms: i64 }` | `DeletedOnDisk` | `RestoreUnavailable { reason: String }`
    - `ExternalWatchEvent`: `#[serde(tag = "kind", rename_all = "snake_case")]` `Modified { external_id: String, hash: String }` | `Removed { external_id: String }`
    - `VaultPromotionCandidate { external_id: String, rel_path: String }` and `VaultPromotionList { vault_hash: String, candidates: Vec<VaultPromotionCandidate> }`
    - `ImportedExternalNote { vault_hash: String, rel_path: String, imported_assets: Vec<String> }`
  - Tauri commands in `pub mod commands`: `register_open_listener`, `ack_open_requests`, `unregister_open_listener`, `close_vault`, `list_vault_promotion_candidates`, `pick_and_open_markdown_files`, `read_external_markdown`, `write_external_markdown`, `close_external_markdown`, `resolve_external_media_asset`, `import_external_markdown_to_vault`, plus optional `expected_vault_hash: Option<String>` on `read_note_file`.
  - Tauri events emitted: `"app:open-markdown"` (`PendingOpenEnvelope`), `"app:md-drag-state"` (`{ dragging: bool, count: usize }`), `"app:drop-media-files"` (`Vec<String>`), `"external:fs-event"` (`ExternalWatchEvent`).

- [ ] **Step 1: Add dependencies to `src-tauri/Cargo.toml`**
  - Add `tauri-plugin-single-instance = "2.5"` under `[dependencies]`.
  - Add `[target.'cfg(windows)'.dependencies]` with `winreg = "0.55"` and `windows-sys = { version = "0.61", features = ["Win32_Foundation", "Win32_Storage_FileSystem", "Win32_UI_Shell"] }`.
  - Verify lockfile resolution via `cargo check --manifest-path src-tauri/Cargo.toml`.

- [ ] **Step 2: Write failing unit tests in `src-tauri/src/vault/external.rs`**
  Add `#[cfg(test)] mod tests` asserting:
  - `test_open_delivery_state_strictmode_ack_replay_and_late_registration_rejection`: verifies producer enqueue before listener mount, `register_open_listener(1)` replays pending, `register_open_listener(2)` supersedes 1, delayed `register_open_listener(1)` returns `accepted: false`, stale `unregister_open_listener(1)` does not clear active listener 2, unacknowledged envelope replays cleanly, and `ack_open_requests(2, [id])` removes it.
  - `test_classify_vault_eligible_path_and_cjk_spaces_intake`: verifies `.md` inside Vault root returns `Some(rel_path)`, `.markdown` / `.hidden/a.md` / `assets/note.md` return `None`; verifies CJK & spaces path (`测试 文档.markdown`) resolves relative to forwarded `cwd` and deduplicates by canonical path; verifies existing external grant wins repeated opens until promotion releases it.
  - `test_open_validated_external_file_bounds_utf8_and_retargeting`: verifies `> 10 MiB` fails, invalid UTF-8 fails, missing/revoked `external_id` fails, and handle-bound path validation rejects retargeted symlinks/directories.
  - `test_write_external_markdown_commit_modes_normal_keep_mine_restore`: verifies `Normal` happy path + hash mismatch `Conflict` (leaving disk untouched) + `DeletedOnDisk`; `KeepMine` succeeds on matching `reviewed_disk_hash` and returns fresh `Conflict` if disk changed again; `Restore` publishes via atomic create-only `hard_link` when missing, returns `Conflict` without clobbering if recreated, and enforces `> 10 MiB` rejection before staging on all modes.
  - `test_validate_and_open_external_media_blocks_traversal_and_canonical_ext_bypass`: verifies safe relative image (`./图 片.png` & percent-decoded `./img%201.png`) opens from parent dir; rejects `..`, absolute paths, `.svg`/`.txt`, symlink escaping parent dir, and symlink `pic.png -> secret.txt` inside parent dir whose canonical extension is disallowed.
  - `test_external_file_watcher_emits_modify_remove_suppresses_self_write_and_ignores_siblings`: verifies watcher detects external edits/deletes, suppresses self-writes recorded by `write_external_markdown`, ignores unrelated sibling files, and un-watches parent dir after `close_external_markdown`.
  - `test_import_external_markdown_rewrites_safe_media_and_checks_vault_hash`: verifies importing copies external `.md` (or `content_override`), imports valid relative images into Vault `assets/` from the validated opened handle, rewrites links, indexes in `VaultDb`, leaves original external file intact, and fails on `VaultMismatch`.

- [ ] **Step 3: Run targeted Rust test to verify fail**
  Run: `Set-Location d:\Project\mynotion\src-tauri; cargo test vault::external`
  Expected: FAIL (module/functions not yet implemented).

- [ ] **Step 4: Implement `src-tauri/src/vault/external.rs` and wire `mod.rs` & `lib.rs`**
  - Implement `MAX_EXTERNAL_MD_BYTES = 10 * 1024 * 1024`, `is_external_markdown_extension` (`.md` | `.markdown`, case-insensitive), `classify_vault_eligible_path`, `OpenDeliveryState` (with `highest_seen_gen`, `active_listener_id`, `next_request_id`, `pending`), `ExternalFileRegistry`, `ExternalFileWatcher` (`notify::RecommendedWatcher` watching deduplicated parent dirs non-recursively).
  - Implement platform handle-bound verification (`final_path_from_file_handle` using `GetFinalPathNameByHandleW` on Windows / `fstat` device+inode + canonical comparison on Unix) shared by `open_validated_external_file`, `validate_parent_dir_handle`, and `validate_and_open_external_media` (also URL-decoding percent-encoded relative asset paths like `img%201.png` safely before rejecting traversal/control chars).
  - Implement `write_external_markdown_with_mode` with pre-stage size check, parent-dir handle validation, sibling temp file + `sync_all()`, per-attempt revalidation before `Normal`/`KeepMine` atomic replace, and atomic create-only `hard_link` + temp removal for `Restore` (returning `RestoreUnavailable` on `ErrorKind::Unsupported` without removing draft).
  - Wire `AppState` fields, all 11 new commands + `read_note_file(..., expected_vault_hash)` in `src-tauri/src/lib.rs`, `tauri-plugin-single-instance` registered first in `Builder::default()`, cold-start CLI args in `setup`, and `WindowEvent::DragDrop` routing (`.md`/`.markdown` opens, image-only emits `"app:drop-media-files"`, mixed opens Markdown and skips non-Markdown).
  - Add Rust test in `lib.rs` verifying `read_note_file` rejects mismatched `expected_vault_hash` and `close_vault` drops `ActiveVault` while keeping `ExternalFileRegistry` grants alive.

- [ ] **Step 5: Run Rust tests & clippy**
  Run: `Set-Location d:\Project\mynotion\src-tauri; cargo test; cargo clippy --all-targets -- -D warnings`
  Expected: All Rust tests PASS (120+ tests), 0 warnings.

- [ ] **Step 6: Commit Task 1**
  ```powershell
  git add src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/src/vault/external.rs src-tauri/src/vault/mod.rs src-tauri/src/lib.rs
  git commit -m "feat(rust): add standalone markdown grant registry, single-instance intake, and conflict-safe external IO"
  ```

---

### Task 2: Windows File Associations (`tauri.conf.json` + HKCU `os_assoc.rs` + Tauri Bridge & Settings UI)

**Files:**
- Create: `src-tauri/src/os_assoc.rs`
- Modify: `src-tauri/tauri.conf.json`
- Modify: `src-tauri/src/lib.rs`
- Modify: `src/lib/tauri.ts`
- Modify: `src/components/settings/GeneralSettings.tsx`
- Test: `src-tauri/src/os_assoc.rs` (`mod tests`), `src/components/settings/__tests__/GeneralSettings.test.tsx`

**Interfaces:**
- Consumes: Task 1 Rust commands & event payloads.
- Produces:
  - Rust commands: `get_markdown_association_status() -> MarkdownAssociationStatus`, `register_markdown_association() -> MarkdownAssociationStatus`, `unregister_markdown_association() -> MarkdownAssociationStatus`, `open_windows_default_apps_settings() -> Result<(), String>`.
  - `src/lib/tauri.ts` exports:
    - Types: `MarkdownOpenTarget`, `PendingOpenEnvelope`, `RegisterOpenListenerResult`, `ExternalWriteMode`, `ExternalWriteOutcome`, `ExternalWatchEvent`, `VaultPromotionList`, `ImportedExternalNote`, `MarkdownAssociationStatus`, `MdDragState`
    - Functions: `registerOpenListener(subscriptionGen)`, `ackOpenRequests(listenerId, requestIds)`, `unregisterOpenListener(subscriptionGen)`, `listenOpenMarkdownEvents(handler)`, `listenMdDragState(handler)`, `listenDropMediaFiles(handler)`, `listenExternalFsEvents(handler)`, `closeVaultBackend()`, `listVaultPromotionCandidates()`, `pickAndOpenMarkdownFiles()`, `readExternalMarkdown(externalId)`, `writeExternalMarkdown(externalId, content, mode)`, `closeExternalMarkdown(externalId)`, `resolveExternalMediaAsset(externalId, relSrc)`, `importExternalMarkdownToVault(externalId, expectedVaultHash, targetFolderRel, contentOverride)`, `readNoteFile(relPath, expectedVaultHash?)`, `getMarkdownAssociationStatus()`, `registerMarkdownAssociation()`, `unregisterMarkdownAssociation()`, `openWindowsDefaultAppsSettings()`.

- [ ] **Step 1: Write failing Rust tests in `src-tauri/src/os_assoc.rs` & frontend tests in `GeneralSettings.test.tsx`**
  - Rust tests (using an isolated temporary HKCU subkey root like `Software\MyNotionTest\<uuid>` cleaned up in `Drop` — NEVER mutating real HKCU keys during `cargo test`):
    - `test_register_status_moved_exe_and_unregister_with_spaces_and_cjk_path`: verifies quoting `"C:\My Apps\测试\mynotion.exe" "%1"`, writing `Classes\MyNotion.Markdown`, `.md\OpenWithProgids`, `.markdown\OpenWithProgids`, `Applications\mynotion.exe`, `Capabilities\FileAssociations`, `RegisteredApplications`, detecting `path_matches_current: false` when exe path changes, and clean removal on `unregister`.
  - Frontend test in `GeneralSettings.test.tsx`:
    - Verifies the **Markdown File Association** section renders status badge, calls `registerMarkdownAssociation()` on click, shows `Path changed — update needed` when `registered && !path_matches_current`, supports `Unregister`, and calls `openWindowsDefaultAppsSettings()` on "Open Default Apps Settings".

- [ ] **Step 2: Run tests to verify failure**
  Run: `Set-Location d:\Project\mynotion\src-tauri; cargo test os_assoc` and `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/components/settings/__tests__/GeneralSettings.test.tsx`
  Expected: FAIL.

- [ ] **Step 3: Implement `src-tauri/src/os_assoc.rs`, update `tauri.conf.json`, `lib.rs`, `src/lib/tauri.ts`, and `GeneralSettings.tsx`**
  - Add `bundle.fileAssociations` (`ext: ["md", "markdown"]`, `name: "Markdown Document"`, `description: "Markdown text document"`, `role: "Editor"`) in `src-tauri/tauri.conf.json`.
  - Implement `os_assoc.rs` (`#[cfg(windows)]` HKCU registry registration + `SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, null, null)` + `open_windows_default_apps_settings` using `explorer.exe ms-settings:defaultapps` with `CREATE_NO_WINDOW`; non-Windows stub returning `supported: false`).
  - Expose all 4 association commands in `src-tauri/src/lib.rs` and add all Task 1 + Task 2 typed wrappers to `src/lib/tauri.ts` (including non-Tauri browser test fallbacks).
  - Add the clean Apple-editorial **"Markdown File Association"** row in `GeneralSettings.tsx` (zero emojis, hidden cleanly when `supported === false`).

- [ ] **Step 4: Run Rust & frontend tests + clippy + typecheck**
  Run: `Set-Location d:\Project\mynotion\src-tauri; cargo test; cargo clippy --all-targets -- -D warnings` and `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck` and `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/components/settings/__tests__/GeneralSettings.test.tsx`
  Expected: PASS, 0 warnings, 0 TS errors.

- [ ] **Step 5: Commit Task 2**
  ```powershell
  git add src-tauri/tauri.conf.json src-tauri/src/os_assoc.rs src-tauri/src/lib.rs src/lib/tauri.ts src/components/settings/GeneralSettings.tsx src/components/settings/__tests__/GeneralSettings.test.tsx
  git commit -m "feat(windows): add HKCU and bundle .md/.markdown associations, IPC bridges, and settings controls"
  ```

---

### Task 3: Full H1–H6 Parity Across Markdown Parser, Serializer, Schema, Folding, Outline & Typography

**Files:**
- Modify: `src/lib/markdown/types.ts:155-161`
- Modify: `src/components/editor/types.ts:11-43`
- Modify: `src/lib/markdown/parse.ts` (export `splitTableRow`, `parseTableDelimiterRow`, `parseInline`; emit `heading` levels 1–6 at `:1856-1874`)
- Modify: `src/lib/markdown/serialize.ts:584-588`
- Modify: `src/components/editor/extensions/index.ts:209-211`
- Modify: `src/components/editor/extensions/HeadingFold.ts:53,85`
- Modify: `src/components/workspace/OutlineBacklinksDrawer.tsx`
- Modify: `src/index.css:153-220`
- Test: `src/lib/markdown/__tests__/roundtrip.test.ts`, `src/components/editor/__tests__/NotionEditor.test.tsx`

**Interfaces:**
- Produces:
  - `HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6` used consistently in `HeadingNode.attrs.level` and `TocHeading.level`.
  - Exported parser helpers from `src/lib/markdown/parse.ts` (consumed by Task 4): `splitTableRow(line: string): string[] | null`, `parseTableDelimiterRow(line: string): TableTextAlign[] | null`, `parseInline(text: string): JSONContent[]`.
  - Extended `NotionEditorProps` fields (`previewMode?: boolean`, `externalId?: string | null`, `onPreviewScrollHandlerReady?: (handler: ((heading: TocHeading) => void) | null) => void`) consumed by Tasks 4 & 5.

- [ ] **Step 1: Write failing tests in `roundtrip.test.ts` and `NotionEditor.test.tsx`**
  - In `roundtrip.test.ts`: update/add test asserting `# H1` through `###### H6` all parse into `{ type: "heading", attrs: { level: 1..6 } }` (not `rawBlock`) and serialize back verbatim as `#`..`######`.
  - In `NotionEditor.test.tsx`: assert rendering and folding an H4 nested under H3 and H5 nested under H4: collapsing H4 hides H5 and following paragraphs until the next H4 or H3, and `onHeadingsChange` reports exact levels `1..6`.

- [ ] **Step 2: Run Vitest to verify failure**
  Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/lib/markdown/__tests__/roundtrip.test.ts src/components/editor/__tests__/NotionEditor.test.tsx`
  Expected: FAIL (H4–H6 parsed as `rawBlock` / clamped to 3).

- [ ] **Step 3: Implement H1–H6 updates across all 8 files**
  - Update `HeadingNode`, `TocHeading`, `NotionEditorProps`, `parse.ts` (emit `heading` 1–6 + export `splitTableRow`, `parseTableDelimiterRow`, `parseInline`), `serialize.ts` (clamp `1..=6`), `extensions/index.ts` (`levels: [1, 2, 3, 4, 5, 6]`), `HeadingFold.ts` (clamp `1..=6`), `OutlineBacklinksDrawer.tsx` (progressive indentation up to level 6), and `src/index.css` (refined typography + fold-toggle hover selectors for `h4`, `h5`, `h6`).

- [ ] **Step 4: Run Vitest & typecheck**
  Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck; & "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/lib/markdown/__tests__/roundtrip.test.ts src/components/editor/__tests__/NotionEditor.test.tsx`
  Expected: PASS, 0 TS errors.

- [ ] **Step 5: Commit Task 3**
  ```powershell
  git add src/lib/markdown/types.ts src/components/editor/types.ts src/lib/markdown/parse.ts src/lib/markdown/serialize.ts src/components/editor/extensions/index.ts src/components/editor/extensions/HeadingFold.ts src/components/workspace/OutlineBacklinksDrawer.tsx src/index.css src/lib/markdown/__tests__/roundtrip.test.ts src/components/editor/__tests__/NotionEditor.test.tsx
  git commit -m "feat(editor): support full H1-H6 headings across parser, serializer, folding, outline, and typography"
  ```

---

### Task 4: Live Markdown Input Rules, Parser-Backed Smart Paste & External Media Rendering

**Files:**
- Create: `src/components/editor/extensions/MarkdownLiveRules.ts`
- Create: `src/components/editor/__tests__/MarkdownLiveRules.test.tsx`
- Modify: `src/components/editor/extensions/index.ts`
- Modify: `src/components/editor/extensions/ImageEnhanced.tsx`
- Modify: `src/components/editor/extensions/VideoNode.tsx`

**Interfaces:**
- Consumes: `parseMarkdownBodyToDoc`, `parseInline`, `splitTableRow`, `parseTableDelimiterRow` (Task 3); `resolveExternalMediaAsset`, `isSafeAssetReference` (Task 2).
- Produces:
  - `MarkdownLiveRules` extension + exported testable pure helpers `isInsideLiteralCodeContext(state)`, `shouldConvertPastedMarkdown(plain)`, `normalizeTypographyDashesForTable(line)`.
  - `getExternalId?: () => string | null` option on `CreateNotionExtensionsOptions`, `ImageEnhanced`, `VideoNode`, and `MarkdownLiveRules`.

- [ ] **Step 1: Write failing tests in `src/components/editor/__tests__/MarkdownLiveRules.test.tsx`**
  Cover all spec & Review Focus cases:
  - `isInsideLiteralCodeContext` returns `true` inside `codeBlock`, `rawBlock`, `mermaidBlock`, `mathBlock`, and inline `code` mark, and every input/paste conversion declines to act (`return false`).
  - Inline `[MyNotion](https://example.com)` converts to text with `link` mark and unsets stored mark afterward; `[xss](javascript:alert(1))` stays literal.
  - Standalone `![Logo](./pic.png)` converts paragraph to block `image` node; mid-sentence `See ![badge](./pic.png) here` stays literal; unsafe `![x](javascript:alert(1))` stays literal.
  - `==important==` converts to `highlight` mark.
  - ```` ```mermaid ```` + Space or Enter converts to `mermaidBlock`; `$$` + Enter converts to `mathBlock`.
  - GFM pipe table: typing `| A | B |` then `| --- | --- |` (and Typography-converted `| —- | —- |` / `| — | — |`) + Enter converts both paragraphs atomically into a `table` with alignments and places cursor in first body cell.
  - IME-safe Enter fallback: unconverted `# 标题`, `#### 四级标题`, `- [ ] 待办`, `> 引用` in a plain paragraph converts on Enter when `!isComposing`.
  - Parser-backed smart paste (`shouldConvertPastedMarkdown` + `handlePaste`):
    - Converts multi-line Markdown (headings, bold, lists, tasks, code fence, table), isolated `*italic*`, `_italic_`, `__bold__`, titled link `[Docs](https://example.com "Guide")`, single bullet/ordered/task list item, standalone `![alt](src)`, Mermaid fence, bookmark/database fences — all in one undoable transaction (`Ctrl+Z` restores prior state).
    - Negative cases stay plain text: plain prose, `snake_case_identifier`, `2 * 3 * 4`, `"Cost is $10 and $20"`.
    - Preserves clipboard precedence: clipboard image file passes to `ImageEnhanced`; standalone URL on empty paragraph passes to `BookmarkNode`; semantic rich HTML (`<p><strong>hi</strong></p>`) passes to default HTML paste; VS Code `<div><span># Heading</span></div>` wrapper converts as Markdown; `Ctrl+Shift+V` one-shot bypass pastes raw Markdown verbatim.
  - External relative media resolution test: `ImageEnhanced` & `VideoNode` with `externalId` call `resolveExternalMediaAsset(externalId, "./图 片.png")` and render resolved `convertFileSrc` URL, while pasting/dropping binary images when `externalId` is set shows clear toast instead of calling `saveVaultAsset`.

- [ ] **Step 2: Run Vitest to verify failure**
  Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/components/editor/__tests__/MarkdownLiveRules.test.tsx`
  Expected: FAIL.

- [ ] **Step 3: Implement `MarkdownLiveRules.ts`, update `extensions/index.ts`, `ImageEnhanced.tsx`, and `VideoNode.tsx`**
  - Implement `MarkdownLiveRules` using Tiptap `inputRules`, `handleKeyDown` (`Enter` for mermaid/math/GFM table/IME fallback, `Ctrl+Shift+V` one-shot literal paste flag), and `handlePaste` using `parseMarkdownBodyToDoc` semantic acceptance (`doc.content` has any non-plain-paragraph semantic node or inline mark/atom, excluding pure `rawBlock`-only fallback, plus narrow currency `$10 and $20` guard).
  - Register `MarkdownLiveRules` in `createNotionExtensions` AFTER `ImageEnhanced`, `BookmarkNode`, and `StarterKit`.
  - Update `ImageEnhanced.tsx` and `VideoNode.tsx` to resolve relative paths asynchronously via `resolveExternalMediaAsset` (with per-`(externalId, src)` in-memory cache clearable on external tab close) when `getExternalId()` returns non-null, and guard local binary image paste/drop with a non-destructive warning toast on external tabs.

- [ ] **Step 4: Run Vitest & typecheck**
  Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck; & "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/components/editor/__tests__/MarkdownLiveRules.test.tsx src/components/editor/__tests__/NotionEditor.test.tsx`
  Expected: PASS, 0 TS errors.

- [ ] **Step 5: Commit Task 4**
  ```powershell
  git add src/components/editor/extensions/MarkdownLiveRules.ts src/components/editor/__tests__/MarkdownLiveRules.test.tsx src/components/editor/extensions/index.ts src/components/editor/extensions/ImageEnhanced.tsx src/components/editor/extensions/VideoNode.tsx
  git commit -m "feat(editor): add live Markdown input rules, parser-backed smart paste, and external media resolution"
  ```

---

### Task 5: Three-Mode Editor (`Visual | Split | Source`), `MarkdownSourceEditor` & Passive Split Preview

**Files:**
- Create: `src/components/editor/MarkdownSourceEditor.tsx`
- Create: `src/components/editor/__tests__/EditorModesAndSplitPreview.test.tsx`
- Modify: `src/stores/editorStore.ts`
- Modify: `src/components/editor/NotionEditor.tsx`
- Modify: `src/components/workspace/PageHeader.tsx`
- Modify: `src/components/workspace/PropertiesBar.tsx`
- Modify: `src/components/workspace/TabBar.tsx`

**Interfaces:**
- Consumes: `NotionEditorProps` (`previewMode`, `externalId`, `onPreviewScrollHandlerReady` from Task 3); `TabSourceKind` (`sourceKind: "vault" | "external"`) prepared in `OpenNoteTab` (defaulting safely when `sourceKind` is omitted during Task 5 tests before Task 6 wires full external lifecycle).
- Produces:
  - `editorStore`: `EditorViewMode = "visual" | "split" | "source"`, `editorViewMode`, `setEditorViewMode(mode)`, `cycleEditorViewMode()`, `registerTabPreviewScrollHandler(tabId, handler, pane?)`, updated `scrollToEditorHeading(tabId, heading, pane?)`.
  - `MarkdownSourceEditor` props: `{ value, onChange, readOnly?, onScrollRatioChange?, placeholder?, className? }`.
  - `PageHeader` & `PropertiesBar` props: `previewMode?: boolean` (strictly display-only when `true`; hidden on frontmatter-less external tabs).
  - `TabBar` props: `onImportExternalTab?: (tab: OpenNoteTab) => void` + `Visual | Split | Source` segmented control + external badge / path tooltip / Import to Vault / breadcrumb Close button.

- [ ] **Step 1: Write failing tests in `src/components/editor/__tests__/EditorModesAndSplitPreview.test.tsx`**
  Assert:
  - `MarkdownSourceEditor` renders line numbers, preserves raw CRLF/BOM/frontmatter verbatim, supports `Tab` / `Shift+Tab`, `Ctrl+B` / `Ctrl+I` / `Ctrl+E`, and emits `onScrollRatioChange`.
  - Byte-exact mode switching: loading a CRLF + UTF-8 BOM + blank-line Markdown buffer and cycling `Visual → Split → Source → Visual` without editing leaves `tab.content` byte-identical and `isDirty === false`.
  - Passive preview contract (`previewMode={true}` on `NotionEditor`, `PageHeader`, `PropertiesBar`):
    - `NotionEditor` never calls `onContentChange`, `onEditorReady` (`registerTabEditor`), `getFoldState`, or `setFoldState`, mounts zero `DragHandleMenu` / `BubbleMenuBar` / `SlashMenu` / trailing click zone, and renders `DatabaseEmbedNode` read-only.
    - `PageHeader` and `PropertiesBar` in `previewMode={true}` render static title/cover/properties with zero `<input>` / mutation buttons and zero `markTabDirty` calls even while Source edits are newer than the debounced preview.
    - Plain external tab with no YAML frontmatter hides `PageHeader` and `PropertiesBar` completely.
    - `scrollToEditorHeading` invokes the registered preview scroll handler when no editable editor is registered in Split mode.
  - `TabBar` renders `Visual | Split | Source` toggle, switches `editorViewMode`, renders external badge + `Import to Vault` (when Vault open) + breadcrumb Close button when `!tabsEnabled` on external tab, and hides `History` on external tabs.

- [ ] **Step 2: Run Vitest to verify failure**
  Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/components/editor/__tests__/EditorModesAndSplitPreview.test.tsx`
  Expected: FAIL.

- [ ] **Step 3: Implement `editorStore.ts`, `MarkdownSourceEditor.tsx`, `NotionEditor.tsx`, `PageHeader.tsx`, `PropertiesBar.tsx`, and `TabBar.tsx`**
  - Add `editorViewMode` (`ui.editor_view_mode` global setting, default `"visual"`) and `previewScrollHandlerMap` (`registerTabPreviewScrollHandler`) to `src/stores/editorStore.ts`.
  - Build `MarkdownSourceEditor.tsx` with clean synchronized line-number gutter, monospace textarea (`spellCheck={false}`), keyboard formatting helpers, IME composition guard, and scroll-ratio reporting.
  - Update `NotionEditor.tsx` for strict `previewMode` passivity and `externalId` forwarding.
  - Update `PageHeader.tsx` and `PropertiesBar.tsx` with display-only `previewMode` and external-file frontmatter/rename guards.
  - Update `TabBar.tsx` with the Apple-style `Visual | Split | Source` segmented pill and external-tab chrome.

- [ ] **Step 4: Run Vitest & typecheck**
  Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck; & "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/components/editor/__tests__/EditorModesAndSplitPreview.test.tsx src/components/editor/__tests__/NotionEditor.test.tsx src/components/workspace/__tests__/PageHeaderAndSidebar.test.tsx`
  Expected: PASS, 0 TS errors.

- [ ] **Step 5: Commit Task 5**
  ```powershell
  git add src/stores/editorStore.ts src/components/editor/MarkdownSourceEditor.tsx src/components/editor/NotionEditor.tsx src/components/workspace/PageHeader.tsx src/components/workspace/PropertiesBar.tsx src/components/workspace/TabBar.tsx src/components/editor/__tests__/EditorModesAndSplitPreview.test.tsx
  git commit -m "feat(editor): add Visual/Split/Source modes, MarkdownSourceEditor, and passive Split preview"
  ```

---

### Task 6: External Tab Lifecycle, Zero-Vault Workspace, Window-Close Draft Guard & Full App Integration

**Files:**
- Modify: `src/stores/vaultStore.ts`
- Modify: `src/lib/tauri.ts:1580-1601` (`registerWindowCloseFlush`)
- Modify: `src/stores/aiStore.ts`
- Modify: `src/components/ai/InNoteAiOverlay.tsx`
- Modify: `src/App.tsx`
- Modify: `src/components/workspace/WelcomeScreen.tsx`
- Modify: `src/components/workspace/Sidebar.tsx`
- Modify: `src/components/workspace/WorkspaceLayout.tsx`
- Modify: `src/components/workspace/OutlineBacklinksDrawer.tsx`
- Modify: `src/components/workspace/CommandPalette.tsx`
- Test: `src/stores/__tests__/vaultStore.test.ts`, `src/lib/__tests__/tauri.test.ts`, `src/App.test.tsx`, `src/components/workspace/__tests__/PageHeaderAndSidebar.test.tsx`

**Interfaces:**
- Consumes: All Task 1–5 Rust commands, Tauri bridge functions, `MarkdownSourceEditor`, `editorViewMode`, `previewMode`, and `registerTabPreviewScrollHandler`.
- Produces: Complete end-to-end standalone `.md`/`.markdown` loading, zero-Vault workspace, draft-safe window/tab close, Vault promotion & import, and Split/Source/Visual workspace wiring.

- [ ] **Step 1: Write failing tests across `vaultStore.test.ts`, `tauri.test.ts`, `App.test.tsx`, and `PageHeaderAndSidebar.test.tsx`**
  Assert:
  - `tauri.test.ts`: `registerWindowCloseFlush` cancels `win.destroy()` and resets `closing = false` when `onFlushBeforeClose()` returns `false`, allowing a subsequent close attempt after resolution or explicit forced close.
  - `vaultStore.test.ts`:
    - `openMarkdownTargets` opens external tab when `vaultPath === null`; deduplicates repeated opens of same `externalId`; validates both `vaultHash` & `vaultGeneration` across async `readNoteFile` and falls back to `fallback_external_id` on `VaultMismatch` or mid-flight Vault switch (releasing `fallback_external_id` only after Vault commit).
    - `tabsEnabled === false` exempts external tabs from single-page eviction (`openNoteTab`, `openMarkdownTargets`, `collapseTabsToActive`), and `NavEntry` navigates back/forward across `{ kind: "external", externalId }` cleanly.
    - External autosave & recovery: `Conflict` sets `tab.conflict` and `KeepMine` sends `reviewed_disk_hash`; `DeletedOnDisk` sets `deletedOnDisk` and `Restore` handles `RestoreUnavailable` without losing draft; ordinary `closeTab` refuses to retire a dirty/conflicted/deleted/saveError external tab without `forceDiscard: true`.
    - `closeVault()` calls backend `closeVaultBackend()` while keeping open external tabs intact; `openVault()` uses `listVaultPromotionCandidates()` to promote clean eligible `.md` external tabs in-place (recording `promotedExternalRedirects` before calling `closeExternalMarkdown`), keeps `.markdown` and dirty tabs external, and routes repeated Sidebar/OS opens to the single writable owner.
    - `importExternalTabToVault` binds `expected_vault_hash`, replaces & revokes external tab only if `contentRevision` & `vaultGeneration` & `vaultHash` still match (otherwise preserves source external tab with newer edits and shows toast).
    - `aiStore.buildLiveAppWorkspaceSnapshot()` excludes `sourceKind === "external"` tabs.
  - `App.test.tsx`:
    - StrictMode double-mount + delayed `registerOpenListener(1)` completing after mount #2 (`subscriptionGen = 2`): mounts `WorkspaceLayout` in Zero-Vault mode when cold/warm open target arrives, acknowledges requests via `ackOpenRequests`, and returns to `WelcomeScreen` when the last external tab closes with `vaultPath === null`.
    - `WelcomeScreen` shows "Open `.md` File" button calling `pickAndOpenMarkdownFiles()`.
  - `PageHeaderAndSidebar.test.tsx`:
    - `Sidebar` shows "Open Files" section with external tabs in both Vault and Zero-Vault mode, hides Vault-only controls in Zero-Vault mode, and labels Vault close cleanly.
    - `WorkspaceLayout` Split mode renders `MarkdownSourceEditor` + 150ms debounced display-only preview + scroll sync + `Ctrl+Shift+M` mode cycling + `Ctrl+O` picker + window-close recovery banner ("Stay & Resolve" / "Discard Unsaved & Close Window") + external tab isolation for wikilinks/databases/export while keeping In-Note AI working.

- [ ] **Step 2: Run Vitest to verify failure**
  Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/stores/__tests__/vaultStore.test.ts src/lib/__tests__/tauri.test.ts src/App.test.tsx src/components/workspace/__tests__/PageHeaderAndSidebar.test.tsx`
  Expected: FAIL.

- [ ] **Step 3: Implement Task 6 across store, bridge, AI, and workspace components**
  - Update `src/lib/tauri.ts` (`registerWindowCloseFlush` conditionally destroys only when `onFlushBeforeClose()` resolves `true`, resetting `closing = false` on abort, plus `forceCloseWindow()` helper calling `getCurrentWindow().destroy()` after explicit user discard).
  - Update `src/stores/vaultStore.ts` with full `sourceKind`, `externalId`, `externalPath`, `contentRevision`, `vaultGeneration`, `blockedVaultPaths`, `promotedExternalRedirects`, external tab save/conflict/restore/close/import/promote flows, and `flushSaveForWindowClose()`.
  - Update `src/stores/aiStore.ts` & `src/components/ai/InNoteAiOverlay.tsx` so external tabs are excluded from Vault agent snapshots while In-Note AI works smoothly on external tabs and in Zero-Vault mode.
  - Update `src/App.tsx` (Zero-Vault `WorkspaceLayout` gating, StrictMode-safe `subscriptionGen` + ack delivery, `"external:fs-event"`, `"app:md-drag-state"` translucent overlay, `"app:drop-media-files"` Vault image insertion, global `Ctrl+O`).
  - Update `WelcomeScreen.tsx`, `Sidebar.tsx`, `WorkspaceLayout.tsx`, `OutlineBacklinksDrawer.tsx`, and `CommandPalette.tsx` for full 3-mode editor layout, external tab UI & isolation, and window-close recovery banner.

- [ ] **Step 4: Run full frontend & Rust verification suites**
  Run:
  1. `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck`
  2. `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test`
  3. `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" build`
  4. `Set-Location d:\Project\mynotion\src-tauri; cargo test; cargo clippy --all-targets -- -D warnings`
  Expected: 100% PASS, 0 TS errors, 0 clippy warnings.

- [ ] **Step 5: Commit Task 6**
  ```powershell
  git add src/stores/vaultStore.ts src/lib/tauri.ts src/stores/aiStore.ts src/components/ai/InNoteAiOverlay.tsx src/App.tsx src/components/workspace/WelcomeScreen.tsx src/components/workspace/Sidebar.tsx src/components/workspace/WorkspaceLayout.tsx src/components/workspace/OutlineBacklinksDrawer.tsx src/components/workspace/CommandPalette.tsx src/stores/__tests__/vaultStore.test.ts src/lib/__tests__/tauri.test.ts src/App.test.tsx src/components/workspace/__tests__/PageHeaderAndSidebar.test.tsx
  git commit -m "feat(workspace): wire external .md lifecycle, zero-vault mode, close guard, and Visual/Split/Source panes"
  ```

---

## Final Delivery & Verification Gate

- [ ] Run CrossVerify `code_delivery` audits in small parallel module batches (Backend Rust Tasks 1–2 + Frontend Editor Tasks 3–5 + Workspace Integration Task 6) with fresh `host_command_outputs`.
- [ ] Merge feature branch (`feat/markdown-loader-and-authoring`) into `main`.
- [ ] Build fresh standalone Windows release executable via `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" tauri build --no-bundle` and verify `src-tauri/target/release/mynotion.exe` timestamp, size, and zero-console subsystem.
- [ ] Provide clear Windows acceptance verification instructions for Explorer right-click "Open with", HKCU registration + Windows Default Apps selection, cold/warm double-click, and drag-and-drop.
