# MyNotion Milestone 1 Spec: Editor Craft, Video Embed & Export, Auto-Save / Version History & Back/Forward Navigation

- **Date:** 2026-11-30
- **Status:** Approved (2026-11-30)
- **Scope:** Milestone 1 of 2 (Milestone 2 will replace the right AI sidebar with the dedicated Left-Menu Full-Canvas AI Workspace + Dual-Mode In-Note `Ctrl+J` AI, building directly on Milestone 1's Version History and Back/Forward stack).

---

## 1. Intent & Why

After trying the newly redesigned Apple Editorial Release executable (`mynotion.exe`), the user identified concrete editor layout/editing defects and requested core Notion-grade writing & safety features:

1. **Title vs Body misalignment:** `NotionEditor`'s inner `pl-12` padding pushes Markdown prose 48px to the right of the Page Title and squeezes the reading column, while `+ ⋮⋮` sits inside the text column instead of floating in the left margin.
2. **Slash menu scroll & Ask AI clutter:** Pressing `ArrowDown`/`ArrowUp` past the visible height of `/` (`SlashMenu`) does not scroll the selected item into view; additionally, `Ask AI` belongs on a dedicated shortcut (`Ctrl+J`), not inside the `/` block menu.
3. **Broken block drag-and-drop on Windows WebView2:** `DragHandleMenu` combines HTML5 `draggable` with `onMouseDown={(e) => e.preventDefault()}`, which cancels native drag initiation in Chromium/WebView2 and provides zero visual drop-line feedback.
4. **Instant Notion-style page creation & fluid Apple motion:** Clicking `New Page` or hover `+` should immediately create and open an `"Untitled"` page, focus its title, live-update the sidebar name as the user types, and sync the on-disk filename on commit — paired with subtle Apple-style micro-interactions across popovers, menus, drawers, and drag operations.
5. **Local video embedding & portable export:** Users want to embed local videos directly inside Markdown articles and export a self-contained bundle (`.zip`) containing both the note and its referenced videos/images.
6. **Multi-trigger auto-save & capped version history:** Ensure edits are persisted reliably across multiple triggers and can be inspected/diffed/restored from a capped per-note version timeline without polluting the Vault folder.
7. **Back / Forward navigation history:** Allow effortless stepping backward and forward across visited pages, database views, and (in Milestone 2) AI workspace / in-note anchor jumps.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Flush Title/Properties/Prose alignment:** Align Page Title, PropertiesBar, and Markdown body text to the exact same left edge (`max-w-[680px] px-8 sm:px-14`), floating `+ ⋮⋮` cleanly in the left margin vertically aligned with the hovered block's first line.
- **Smooth keyboard & pointer editing:** Auto-scroll `SlashMenu`, `WikilinkSuggestPopover`, and `CommandPalette` on `↑/↓`; remove `Ask AI` from `/` and summon Inline AI via `Ctrl+J`; rewrite block dragging to Pointer Events with a crisp Apple Blue drop indicator line + `Alt+↑/↓` block movement; prevent frontmatter-only edits from re-replacing the ProseMirror document.
- **Instant `New Page` + live title-to-filename sync:** Clicking `New Page` or hover `+` creates & opens an `"Untitled"` note immediately, focuses the title input, updates sidebar/breadcrumbs live on keystroke, auto-renames `Untitled*.md` on blur/Enter to match the new title, and moves focus to the editor on Enter.
- **Cohesive Apple micro-interactions:** Spring-like ease-out animations for popovers, modals, menus, drawers, toasts, chevrons, and drag indicators, honoring `prefers-reduced-motion: reduce`.
- **Streaming Video Embed & Dual `.zip` Export:** Stream large local videos directly into `<vault>/assets/` in Rust (zero JS memory bloat), play inline via a resizable native `<video controls>` Tiptap block serialized as `<video src="..." controls></video>`, and export notes with all referenced videos/images as either a **Markdown Archive (`.zip`)** or an **Offline Web Archive (`.zip`)**.
- **Multi-trigger Auto-Save + Capped AppData Version History:** Auto-save on `800ms` debounce, window/visibility blur, 30s dirty safety interval, note switch, export/move/restore, and window close. Persist deduplicated version snapshots in AppData `index.sqlite` with a configurable per-note cap (default `30`; choices `10 / 30 / 50 / 100`), visual Diff viewer, and reversible one-click restore.
- **Extensible Back/Forward Navigation Stack:** Topbar `‹ ›` buttons + `Alt+←`/`Alt+→` + mouse side buttons (`button 3/4`), tracking notes, virtual parent pages, and folder database views (and designed so Milestone 2's AI views/anchors plug in directly).

### Non-Goals
- **Milestone 2 AI redesign is intentionally out of scope for Milestone 1:** Replacing the right AI sidebar with the Left-Menu AI Hub and Dual-Mode In-Note AI (`笔记模式` / `对话模式` with anchors) will be designed and implemented immediately after Milestone 1 ships.
- No cloud video transcoding or third-party iframe embeds (`youtube.com` etc.) — video blocks support local vault video files and direct media URLs (`https://` / `http://`).
- No storing version history files inside the user's Vault folder (versions live strictly in AppData `index.sqlite`).

### Anti-Goals
- **Never load large video files into WebView JS memory** when importing via the desktop file picker — Rust must stream bytes directly from source path to `<vault>/assets/`.
- **Never re-compress large media files in ZIP export** — store `.mp4/.webm/.mov/.m4v/.ogg/.png/.jpg/.jpeg/.gif/.webp/.avif` with `CompressionMethod::Stored` so exporting a 300MB video completes quickly without CPU stalls.
- **Never pollute the Vault folder** with `.versions/` or hidden sidecar files.
- **Never break existing Markdown files:** HTML `<video ...>` tags must round-trip cleanly without collapsing into `rawBlock`, and `mover.rs` must continue rewriting relative `<video src="../assets/...">` paths when notes change nesting depth.
- **Never lose edits on restore or auto-rename:** Restoring an older version always snapshots current content as `"pre_restore"` first; auto-renaming `Untitled*.md` on title blur/Enter must handle collisions safely (`-2`, `-3`) and never interrupt active typing.

---

## 3. Constraints & Technical Invariants

- **Stack:** Existing Tauri v2 (Rust) + React 19 + TypeScript + Tailwind v4 + Tiptap v3 + Zustand. Add `zip = { version = "2", default-features = false, features = ["deflate"] }` (pure Rust, zero C dependencies) to `src-tauri/Cargo.toml`.
- **Zero decorative emojis & Apple Editorial consistency:** Every new component (`VideoNode`, `ExportModal`, `VersionHistoryModal`, `TabBar` Back/Forward controls) must follow the `--mn-*` Light/Dark design tokens with zero emojis.
- **Security invariants:** Keep path sandbox validation on asset imports and exports (rejecting `..`, symlinks escaping Vault root, `file://`, `javascript:` schemes), dynamic `assetProtocol` vault scoping, `CREATE_NO_WINDOW`, and `windows_subsystem = "windows"` in Release builds.
- **Verification Gate:** `cargo test`, `cargo clippy --all-targets -- -D warnings`, `pnpm test`, `pnpm typecheck`, `pnpm build`, and Release `pnpm tauri build --no-bundle` (`src-tauri/target/release/mynotion.exe`) must all pass with 0 warnings.

---

## 4. Approaches Considered

### 4.1 Video Import & Storage
- **Selected — Rust Native Streaming Copy (`import_vault_asset_from_path`) + `<video src="../assets/..." controls></video>`:** Native Tauri dialog returns only the OS file path; Rust streams SHA-256 + buffered copy straight into `<vault>/assets/`. Instant even for 500MB+ videos, 100% pure Vault `.md` + `assets/`, and automatically compatible with `mover.rs`'s existing `HTML_SRC_RE` path rewriter.
- **Rejected — Passing video `Uint8Array` over Tauri IPC (`save_vault_asset`):** JSON-serializing raw bytes freezes or OOMs WebView2 on files > 30–50MB.

### 4.2 Video-Inclusive Note Export (User Approved Dual `.zip`)
- **Selected — Dual `.zip` Export (`MarkdownZip` + `HtmlZip`):**
  - `MarkdownZip`: `<Title>.md` (relative media paths rewritten to `assets/<name>`) + `assets/<videos & images>` (`Stored`). Universal for any Markdown editor or archive.
  - `HtmlZip`: `index.html` (Apple Editorial Light/Dark rendered article with native `<video src="assets/..." controls>`) + `assets/<videos & images>` (`Stored`). Opens cleanly by double-clicking in any browser without Base64 33% bloat or browser memory limits.
- **Rejected — Single-file Base64-embedded HTML:** Fails or freezes browsers on large videos (> 50MB).

### 4.3 Block Drag-and-Drop
- **Selected — Pointer Events (`pointerdown` / `pointermove` / `pointerup`) + `Alt+↑/↓`:** Completely avoids Chromium/WebView2's `mouseDown.preventDefault()` HTML5 drag cancellation bug, supports crisp custom Apple Blue horizontal drop-line indicators, works reliably in gaps between blocks, and keeps short clicks (`< 4px` movement) opening the block actions menu cleanly.
- **Rejected — Keeping HTML5 `draggable`:** Unreliable in WebView2 alongside ProseMirror focus management and lacks crisp drop-line visual affordances.

### 4.4 Version History Storage
- **Selected — AppData SQLite `note_versions` table (`VAULT_SCHEMA_VERSION = 2`) with FIFO per-note cap:** Keeps the Vault folder 100% pure `.md` + `assets/`, deduplicates consecutive identical hashes, migrates automatically on `move_page_subtree`/`apply_move_note`, and cleans up pruned versions transactionally.
- **Rejected — Hidden `.mynotion/versions/` inside Vault:** Violates our Pure Vault invariant and pollutes Git repositories.

---

## 5. Detailed Design

### 5.1 Editor Alignment, SlashMenu Scroll, `Ctrl+J` AI Shortcut & Pointer Drag-and-Drop

#### 5.1.1 Alignment & Non-Disruptive Frontmatter Sync
- **`NotionEditor.tsx`:**
  - Change `<EditorContent>` classes from `pl-12 pr-6 py-4` to `py-3 focus:outline-none` so Markdown prose aligns strictly flush on the exact left edge of `PageHeader` and `PropertiesBar` inside `WorkspaceLayout`'s `max-w-[680px] px-8 sm:px-14` container (giving the full `~568px–680px` reading width without the 48px inward shift!).
  - In the external-sync `useEffect` (`NotionEditor.tsx:360-408`), when `!noteChanged && rawChangedExternally`, compare `parseFrontmatter(initialRaw).body === parseFrontmatter(lastEmittedRawRef.current).body`. If the body is identical (only YAML frontmatter like `title`, `cover`, `fullWidth`, or properties changed), update `originalRawRef.current` and `lastEmittedRawRef.current` **without** replacing the ProseMirror doc (`tr.replaceWith`), preserving active editor selection and preventing unnecessary ProseMirror repaints!
- **`DragHandleMenu.tsx`:**
  - Position left gutter outside the text column: `left: blockRect.left - containerRect.left - 44` (removing the `Math.max(0, ...)` clamp; note `WorkspaceLayout`'s `px-8 sm:px-14` provides `32px–56px` left margin; on very narrow viewports `< 640px`, clamp softly to `-30` so icons stay visible inside the pane).
  - Vertically align the `24px` gutter cleanly to the first line of the hovered block: compute `firstLineOffset` (e.g., for headings use `(parseFloat(getComputedStyle(el).lineHeight) - 24) / 2`, capped cleanly for tall multi-line blocks at `2px–6px` top alignment so `+ ⋮⋮` sits centered beside the first line of text rather than floating above it!).
  - **Pointer-Event Dragging:**
    - Attach `onPointerDown` to the `GripVertical` button (do NOT use HTML5 `draggable` or `onMouseDown preventDefault` that breaks drag; call `e.preventDefault()` inside `onPointerDown` safely because we drive dragging ourselves via `window` `pointermove` / `pointerup` / `keydown` Escape listeners!).
    - Capture `startX`, `startY`, `sourcePos`, `sourceNode`.
    - When `Math.hypot(e.clientX - startX, e.clientY - startY) >= 4`, enter `dragging` state:
      - Mark the source block DOM element with class `.mynotion-block-dragging` (`opacity: 0.35`).
      - Compute nearest drop slot across all top-level children of `editor.view.dom` by comparing `e.clientY` against each block's vertical midpoint (`rect.top + rect.height / 2`), producing `{ targetPos, placement: "before" | "after", lineTop, lineLeft, lineWidth }`.
      - Render a crisp **2px Apple Blue drop indicator line** (`bg-[var(--mn-accent)]` with a 6px circular left dot) at `lineTop` across the full prose width, plus a small translucent floating drag badge following the pointer.
      - On `pointerup`: if `dragging`, execute single atomic ProseMirror `tr.delete` + `tr.insert` at the mapped target slot (no-op if dropping right back into the same position); if NOT `dragging` (`< 4px` move), toggle the block action menu open/closed!
      - On `Escape` during drag: cancel cleanly and restore opacity.
    - Keep `handleDropCapture` / programmatic block-move helper clean and unit-testable via `fireEvent.pointerDown` → `pointerMove` → `pointerUp`!
- **Keyboard Block Move (`Alt+ArrowUp` / `Alt+ArrowDown`):**
  - Add a tiny Tiptap extension (`BlockMoveShortcuts` in `src/components/editor/extensions/index.ts`) binding `Alt-ArrowUp` and `Alt-ArrowDown` to swap the top-level block containing `$from` with its previous/next top-level sibling in one atomic transaction while preserving relative cursor offset inside the moved block!

#### 5.1.2 SlashMenu & Suggestion Scroll + Remove Ask AI → `Ctrl+J`
- **`SlashMenu.tsx`:**
  - Remove the `"ai"` item (`Ask AI`) from `SLASH_ITEMS` and remove `"AI"` from `CATEGORY_ORDER`.
  - Add `"video"` item under `"Media"` category (`label: "Video"`, `description: "Embed a local video or media URL"`, `keywords: ["video", "mp4", "webm", "mov", "movie", "media"]`).
  - Add `role="option"`, `aria-selected={isSelected}`, and a ref map / `selectedBtnRef` with `useEffect(() => { selectedBtnRef.current?.scrollIntoView?.({ block: "nearest" }); }, [selectedIndex, state?.active])`.
- **`WikilinkSuggestPopover` (`NotionEditor.tsx`) & `CommandPalette.tsx`:**
  - Add the exact same `scrollIntoView({ block: "nearest" })` effect on `selectedIndex` change so keyboard navigation never loses sight of the highlighted row.
- **`Ctrl+J` Inline AI Shortcut:**
  - In `NotionEditor.tsx` (via Tiptap keyboard shortcut `Mod-j`) AND as a fallback in `WorkspaceLayout.tsx` (`(e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "j"` when a note tab is active): prevent default browser Downloads behavior and trigger `handleTriggerInlineAi`!
  - If editor has a non-empty text selection → `mode: "selection"`, `range: { from, to }`, `selectionText`.
  - If editor has an empty/collapsed selection → `mode: "slash"`, `range: { from, to: from }`, `selectionText: ""` (inserts AI output right at the cursor!).
  - Keep `BubbleMenuBar` `Ask AI` (showing subtle `Ctrl+J` tooltip) and `DragHandleMenu` `Ask AI` working cleanly.

#### 5.1.3 Instant `New Page` Creation, Auto-Focus Title & Auto-Rename on Commit
- **`Sidebar.tsx`:**
  - Clicking `New Page` (top quick action) or clicking hover `+` (`Add sub-page to <title>`) immediately calls `createNote(targetDir, "Untitled")` (still guarding root `assets/` with toast error!) — **no pre-creation sidebar input popup**!
  - When a sub-page is created under a parent node, automatically expand that parent node (`expandedNodes[parentId] = true`).
- **`WorkspaceLayout.tsx` & `PageHeader.tsx`:**
  - Track `focusTitleTabId` (set when `createNote` creates a fresh untitled tab via Sidebar `New Page` / `+` or Command Palette `Create New Note`).
  - When `PageHeader` mounts/updates for `focusTitleTabId === tab.id`, focus `titleInputRef.current` and select `"Untitled"` (or place caret cleanly if empty placeholder) so the user can type the real page title immediately, then clear `focusTitleTabId`.
  - **Live title display:** Typing updates `frontmatter.title` immediately (Sidebar and breadcrumbs update live!).
  - **Auto-rename `Untitled*.md` on Title blur or `Enter`:**
    - When `titleInputRef` blurs or receives `Enter`, if:
      1. `noteStemFromPath(tab.relPath)` matches `/^Untitled(?:-\d+)?$/i` (the page is still backed by a temporary `Untitled*.md` filename), AND
      2. `titleDraft.trim()` is non-empty and not matching `/^Untitled(?:-\d+)?$/i`,
      then invoke a helper `vaultStore.syncUntitledFilename(tab.id, titleDraft.trim())` which computes a collision-free sibling slug in the same parent directory (`<sanitizedSlug>.md`, falling back to `<slug>-2.md`, `<slug>-3.md` against existing tree entries) and calls `moveOrRenamePageNode` (keeping `frontmatter.title` equal to the exact `titleDraft.trim()`, preserving focus seamlessly).
    - Pressing `Enter` inside `PageHeader`'s Title input prevents form submit, triggers the filename sync if applicable, and moves focus cleanly to the start of `NotionEditor` (`getTabEditor(tab.id, pane)?.commands.focus("start")`)!

#### 5.1.4 Apple Micro-Interactions (`src/index.css` & Workspace/Editor Components)
- Add reusable Apple motion classes & keyframes in `src/index.css`:
  - `.mn-animate-pop`: `150ms cubic-bezier(0.22, 1, 0.36, 1)` (`opacity: 0; transform: scale(0.97) translateY(-4px)` → `opacity: 1; transform: scale(1) translateY(0)`). Applied to `SlashMenu`, `WikilinkSuggestPopover`, `BubbleMenuBar`, `DragHandleMenu` action menu, `Sidebar` `···` & Vault Switcher popovers, `PageHeader` cover popover, `CommandPalette`, `SettingsModal`, `InlineAiPopover`, `ExportModal`, `VersionHistoryModal`.
  - `.mn-animate-slide-right`: `180ms cubic-bezier(0.22, 1, 0.36, 1)` (`opacity: 0; transform: translateX(12px)` → `translateX(0)`). Applied to `OutlineBacklinksDrawer` and `AgentPanel`.
  - `.mn-animate-toast`: `160ms cubic-bezier(0.22, 1, 0.36, 1)` subtle top fade-slide.
  - Smooth chevron rotation (`transition-transform duration-150`) on Sidebar page disclosure arrows and Toggle blocks.
  - Subtle `active:scale-[0.98]` press feedback on primary buttons and segmented controls.
  - Full `@media (prefers-reduced-motion: reduce)` rule reducing animation/transition durations to `0.01ms`!

---

### 5.2 Video Embed & Dual `.zip` Export (Rust + Tiptap + Modal)

#### 5.2.1 Rust Streaming Media Import (`src-tauri/src/vault/fs.rs` & `lib.rs`)
- Add allowed media extension helper in `fs.rs`:
  - Images: `png`, `jpg`, `jpeg`, `gif`, `webp`, `avif`, `bmp`
  - Videos: `mp4`, `webm`, `mov`, `m4v`, `ogg`, `ogv`
- Add `VaultFs::import_asset_from_path(&self, note_rel_path: &str, source_abs_path: &Path) -> Result<SavedAsset, VaultError>`:
  - Validates `note_rel_path` inside sandbox, validates `source_abs_path` exists and is a regular file (rejects directories), extracts and validates lowercase extension against the allowlist.
  - Streams file with a `64 KiB` buffer to compute `sha256_hex` (without allocating full file size in RAM!).
  - Computes target `assets/<ts_ms>-<hash12>.<ext>` (deduplicating if an existing asset has identical byte length & SHA-256).
  - Copies to a temp file `.mynotion-tmp-*` inside `<vault>/assets/` via buffered `std::io::copy` + `sync_all`, then atomically renames into place (cleaning up temp on error).
  - Returns `SavedAsset { asset_rel_path, markdown_rel_path }` with depth-adjusted `../` prefix relative to `note_rel_path`.
- Expose Tauri command `import_vault_asset_from_path(note_rel_path: String, source_abs_path: String) -> Result<SavedAsset, VaultError>` inside `pub mod commands`.
- Frontend `src/lib/tauri.ts`:
  - Add `importVaultAssetFromPath(noteRelPath: string, sourceAbsPath: string): Promise<SavedAsset>`.
  - Add `pickMediaFile(kind: "video" | "image"): Promise<string | null>` using `@tauri-apps/plugin-dialog` `open({ multiple: false, filters: [...] })`.
  - Add `pickExportZipPath(defaultFilename: string): Promise<string | null>` using `@tauri-apps/plugin-dialog` `save({ defaultPath: defaultFilename, filters: [{ name: "ZIP Archive", extensions: ["zip"] }] })`.

#### 5.2.2 Video Block (`VideoNode.tsx` + Markdown Round-Trip)
- **Markdown Representation (`src/lib/markdown/types.ts`, `parse.ts`, `serialize.ts`):**
  - Add `video: "video"` to `NODE_TYPES` and `CustomNotionNodeType`.
  - Block syntax in Markdown:
    ```html
    <video src="../assets/1735-abcd1234.mp4" controls></video>
    ```
    (With optional `width="640"` and `title="Demo walkthrough"` attributes when set; quotes escaped safely).
  - `parse.ts`: Detect standalone `<video ...>...</video>` (or self-closing `<video ... />`) lines/blocks, extract `src`, optional `width` (positive integer), and optional `title`, producing `{ type: "video", attrs: { src, width, title } }` instead of `rawBlock`.
  - `serialize.ts`: Serialize `video` node back to `<video src="..." controls></video>` (including `width="..."` and `title="..."` if non-null).
  - Verify `mover.rs`'s existing `HTML_SRC_RE` rewrites `<video src="../assets/...">` automatically on note move/nesting (add an explicit Rust test in `mover.rs` pinning `<video src="...">` depth rewrite!).
- **Tiptap Extension (`src/components/editor/extensions/VideoNode.tsx`):**
  - Atom block node `video` with attrs `{ src: string, width: number | null, title: string | null }` and command `setVideo({ src, width?, title? })`.
  - NodeView renders:
    - Safe source resolution via `resolveVaultAssetSrc(vaultPath, notePath, src)`.
    - Apple-minimal `rounded-xl overflow-hidden border border-[var(--mn-border)] bg-[var(--mn-elevated)]` frame with `<video src={resolvedSrc} controls preload="metadata" className="block w-full max-h-[540px] bg-black/90" />`.
    - Left/right drag resize handles (same UX as `ImageEnhanced.tsx`, width `240px–1200px`).
    - Subtle caption input below player (visible when caption non-empty or hovered/selected).
    - Safe blocked/error placeholder if source is unsafe or missing on disk.
- **Insert Video Modal (`NotionEditor.tsx`):**
  - Triggered by `/video` in `SlashMenu`.
  - Offers **Choose Local Video...** (in Tauri: `pickMediaFile("video")` → `importVaultAssetFromPath`; in non-Tauri fallback: `<input type="file" accept="video/*">` → `saveVaultAsset`) AND a URL/relative-path input with `isSafeAssetReference` validation.

#### 5.2.3 Rust Note Export Bundle (`src-tauri/src/vault/exporter.rs` & `ExportModal.tsx`)
- Add `zip = { version = "2", default-features = false, features = ["deflate"] }` to `src-tauri/Cargo.toml`.
- Create `src-tauri/src/vault/exporter.rs` with:
  - `ExportFormat` enum (`markdown_zip`, `html_zip`).
  - `ExportReceipt { dest_path: String, format: ExportFormat, included_assets: Vec<String>, missing_assets: Vec<String>, total_bytes: u64 }`.
  - `export_note_bundle(fs: &VaultFs, rel_path: &str, format: ExportFormat, dest_zip_path: &Path) -> Result<ExportReceipt, VaultError>`:
    1. Reads note Markdown via `fs.read_note(rel_path)`.
    2. Scans frontmatter `cover:` + non-fenced Markdown images `![...](path)` + HTML `<img src="path">` + `<video src="path">` + `<source src="path">`.
    3. For each local vault-relative asset path (ignoring `http://`, `https://`, `data:`, `#` anchors):
       - Resolves relative to the note's parent directory and validates strictly inside `fs.root()` via `fs.resolve_safe(...)` (any escape attempt is skipped/rejected, never read!).
       - If the file exists on disk, assigns a unique export name `assets/<basename>` (appending `-2`, `-3` on filename collisions across different directories) and maps the original reference to `assets/<export_name>`; if missing, records in `missing_assets`.
    4. Writes the `.zip` to a temp file next to `dest_zip_path` and atomically renames into `dest_zip_path`:
       - Writes every collected asset into `assets/<export_name>` using **`CompressionMethod::Stored`** (streaming via `std::io::copy` so multi-hundred-MB videos export fast with tiny RAM footprint!).
       - If `format == MarkdownZip`: writes `<sanitized_title>.md` (with all local references rewritten to `assets/<export_name>`) using `CompressionMethod::Deflated`.
       - If `format == HtmlZip`: renders the rewritten Markdown into a clean, self-contained **Apple Editorial HTML5 document (`index.html`)** with inline Light/Dark responsive CSS, frontmatter title & property pills, headings, paragraphs, lists, task checkboxes, callouts, toggles, tables, code blocks, images, and `<video src="assets/..." controls preload="metadata"></video>` players (all text strictly HTML-escaped to prevent XSS!), written with `CompressionMethod::Deflated`.
- Expose Tauri command `export_note_bundle(rel_path: String, format: ExportFormat, dest_zip_path: String) -> Result<ExportReceipt, VaultError>` in `src-tauri/src/lib.rs`.
- **Frontend `ExportModal.tsx`:**
  - Triggered from `Sidebar ··· → Export Note...`, `PageHeader` hover strip (`Export`), or `CommandPalette` (`Export Current Note...`).
  - Flushes dirty edits on the active note before exporting!
  - Clean Apple frosted-glass modal with two selectable format cards (**Markdown Archive `.zip`** and **Offline Web Archive `.zip`**), native save-path picker (`pickExportZipPath`), progress state, and clear summary toast showing how many media assets were bundled (plus any missing assets warning).

---

### 5.3 Multi-Trigger Auto-Save & Capped Version History

#### 5.3.1 Multi-Trigger Auto-Save (`vaultStore.ts` & `WorkspaceLayout.tsx`)
- Keep existing `800ms` debounced autosave on `markTabDirty`.
- Add 3 additional triggers in `WorkspaceLayout.tsx`:
  1. **Window blur & visibility hidden:** `window.addEventListener("blur", () => void flushSave())` and `document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") void flushSave(); })`.
  2. **30-second periodic dirty safety flush:** `setInterval` every `30_000ms` checking if any open non-conflicted tab has `isDirty` (and not currently `isSaving`), calling `flushSave()` so continuous uninterrupted typing is still persisted every 30s!
  3. **Pre-action flush:** Always flush dirty edits before `export_note_bundle`, `restore_note_version`, `moveOrRenamePageNode`, and `closeTab` / note switch / window close.
- **Note:** Auto-save triggers respect `isAutoSaveBlocked(tab)` (never overwriting conflicted or `deletedOnDisk` notes).

#### 5.3.2 Version History Backend (`src-tauri/src/index/schema.rs`, `db.rs`, `lib.rs`)
- Bump `VAULT_SCHEMA_VERSION` from `1` to `2` in `src-tauri/src/index/schema.rs`; add `note_versions` table (`CREATE TABLE IF NOT EXISTS note_versions (...)` + index on `(rel_path, created_at DESC, id DESC)`) so both fresh and existing Vault DBs migrate seamlessly with zero data loss!
- Add structs & methods in `src-tauri/src/index/db.rs`:
  - `NoteVersionSummary { id: i64, rel_path: String, content_hash: String, byte_len: usize, reason: String, created_at: i64, preview: String }`
  - `NoteVersionDetail { summary: NoteVersionSummary, content: String }`
  - `VaultDb::save_note_version(&self, rel_path: &str, content: &str, content_hash: &str, reason: &str, max_versions: usize) -> Result<Option<NoteVersionSummary>, IndexError>`:
    - Clamps `max_versions` to `1..=500`.
    - Inside a transaction: checks latest version for `rel_path` — if its `content_hash == content_hash`, returns `Ok(None)` (deduplicated!).
    - Otherwise inserts row and deletes oldest rows for `rel_path` beyond `max_versions` (`DELETE FROM note_versions WHERE rel_path = ?1 AND id NOT IN (SELECT id FROM note_versions WHERE rel_path = ?1 ORDER BY created_at DESC, id DESC LIMIT ?2)`).
  - `VaultDb::maybe_save_checkpoint_version(&self, rel_path: &str, content: &str, content_hash: &str, min_interval_ms: i64, max_versions: usize)` — skips empty notes; inserts `"checkpoint"` only if no version exists yet OR `now_ms - latest_created_at >= min_interval_ms` (`180_000 ms` = 3 minutes) AND `content_hash != latest_hash`.
  - `VaultDb::list_note_versions(&self, rel_path: &str) -> Result<Vec<NoteVersionSummary>, IndexError>`
  - `VaultDb::get_note_version(&self, version_id: i64) -> Result<Option<NoteVersionDetail>, IndexError>`
  - `VaultDb::delete_note_version(&self, version_id: i64) -> Result<(), IndexError>`
  - `VaultDb::migrate_note_versions_path(&self, from_rel: &str, to_rel: &str) -> Result<(), IndexError>` (invoked inside `move_page_subtree` and `apply_move_with_tracking_and_index` so version history follows renamed/moved pages!).
  - `VaultDb::prune_all_note_versions(&self, max_versions: usize) -> Result<(), IndexError>` (invoked if user lowers the max cap in Settings so the cap applies promptly).
- Helper `read_max_versions(global_db: &GlobalDb) -> usize`: reads `"versions.max_per_note"` from `global.sqlite`, defaults to `30`, clamps `5..=200`.
- Hook automatic `"checkpoint"` capture in `commands::write_note_file` (using `180_000 ms` interval + `read_max_versions`) — zero extra frontend round-trips!
- **[Our Call] In-Memory Buffer Snapshots for `"pre_reload"` & Live `"pre_ai"` Capture:**
  - `save_note_version(rel_path: String, reason: String, content: Option<String>)` accepts optional in-memory `content`: when `Some(raw)` is passed, Rust validates `rel_path` inside the Vault sandbox and hashes/stores `raw` directly without reading disk; when `None`, Rust reads the current disk file via `fs.read_note(&rel_path)`.
  - **`"pre_reload"` (Conflict Reload safety):** Inside `vaultStore.reloadTabFromDisk`, when the tab has unsaved local edits (`tab.isDirty` or `tab.conflict !== null`), pass `tab.content` as `content: Some(tab.content)` to `save_note_version(rel_path, "pre_reload", ...)` BEFORE overwriting `tab.content` from disk — ensuring discarded local edits during a conflict are always recoverable from Version History.
  - **`"pre_ai"` (Live AI protection in Milestone 1):**
    - On Inline AI acceptance (`WorkspaceLayout.tsx` `InlineAiPopover` `onAccept`), capture `saveNoteVersion(notePath, "pre_ai", currentTab.content)` right before `applyInlineAiToEditor(...)`.
    - In Rust Vault Agent edit writes (`src-tauri/src/ai/vault_tools.rs`, when overwriting an existing note), also persist the pre-edit file content to `note_versions` with `reason = "pre_ai"` using `read_max_versions(&global_db)`.
- Expose Tauri commands in `src-tauri/src/lib.rs`:
  - `list_note_versions(rel_path: String)`
  - `get_note_version(version_id: i64)`
  - `save_note_version(rel_path: String, reason: String, content: Option<String>)` (called on `Ctrl+S` with `"manual"` & `None` after flush, on conflict reload with `"pre_reload"` & `tab.content`, and before Inline AI apply with `"pre_ai"` & `tab.content`)
  - `restore_note_version(rel_path: String, version_id: i64) -> Result<NoteFileContent, VaultError>` (snapshots current disk file as `"pre_restore"`, writes target version content atomically with self-write tracking + SQLite re-index, returns fresh `NoteFileContent`)
  - `delete_note_version(version_id: i64)`
  - `set_version_retention_limit(max_versions: usize)` (persists `"versions.max_per_note"` in `global.sqlite` and prunes active Vault's `note_versions` if a Vault is open).

#### 5.3.3 Version History UI (`VersionHistoryModal.tsx` & `GeneralSettings.tsx`)
- **`VersionHistoryModal.tsx`:**
  - Triggered from `TabBar` subtle `History` button (when a non-virtual note is active), `Sidebar ··· → Version History`, or Command Palette (`Version History`).
  - Flushes dirty edits before opening so "Current" reflects latest content.
  - 2-pane Apple frosted-glass modal:
    - Left column (`220px`): version timeline showing formatted time, subtle pill badge (`Manual`, `Auto`, `Before Restore`, `Before Reload`, `Before AI`), byte size, and hover delete button.
    - Right column: segmented toggle **`Diff`** (clean line-by-line red/green diff vs current note using existing `createUnifiedDiff` + `parseUnifiedDiff` in `src/lib/ai/diff.ts`!) vs **`Content`** (clean monospaced/readable preview), plus **`Restore Version`** primary button (updates active tab content cleanly via `vaultStore.applyRestoredNote(tabId, restored)` without triggering conflict false positives!).
- **`GeneralSettings.tsx`:**
  - Add **Version History** setting row with Apple segmented control for max versions per note: `10` | `30` (default) | `50` | `100`, calling `setVersionRetentionLimit(n)`.

---

### 5.4 Navigation Back / Forward History (`‹ ›`, `Alt+←/→`, Mouse Side Buttons)

- **State (`vaultStore.ts`):**
  - Export `NavEntry`:
    ```ts
    export type NavEntry =
      | { kind: "note"; relPath: string }
      | { kind: "virtual_note"; childDirRel: string; title: string }
      | { kind: "folder_view"; folderRel: string; mode: "table" | "kanban" };
    ```
  - Add `navBackStack: NavEntry[]`, `navForwardStack: NavEntry[]`, `navCurrent: NavEntry | null` to `VaultState` (max depth `100`).
  - Helper `recordNavEntry(entry: NavEntry)` invoked whenever the user navigates to a different note (`openNoteTab` / `setActiveTab` / `createNote`), virtual parent (`openVirtualParentTab`), or folder database view (`setFolderViewMode` / `openFolderView`) — skipped while `isRestoringNav` is true, deduplicated if `navEntryEquals(navCurrent, entry)`.
  - Actions `navigateBack(): Promise<boolean>` and `navigateForward(): Promise<boolean>`:
    - Pop from `navBackStack` (or `navForwardStack`), push `navCurrent` onto opposite stack, and activate the target entry (re-opening closed notes cleanly if needed; if a historical `.md` file was deleted and fails `readNoteFile`, skip it and try the next valid entry, or show a quiet `"Previous page no longer exists"` toast).
    - Respect conflict/deleted protection in single-page mode (do not silently drop conflicted tabs!).
  - Lifecycle hygiene:
    - `closeVault` / `openVault` / `resetStore` resets all 3 nav fields cleanly.
    - `moveOrRenamePageNode` / `renameOrMoveEntry` remaps matching `relPath` / `folderRel` entries inside `navBackStack`, `navForwardStack`, and `navCurrent`.
    - `deletePageNode` / `deleteEntry` prunes deleted entries from `navBackStack` and `navForwardStack`.
- **UI & Input Bindings (`TabBar.tsx` & `WorkspaceLayout.tsx`):**
  - In `TabBar.tsx` (left cluster, immediately after collapsed-sidebar button): render crisp hairline `<ChevronLeft>` (`aria-label="Go Back"`, `title="Back (Alt+Left)"`) and `<ChevronRight>` (`aria-label="Go Forward"`, `title="Forward (Alt+Right)"`) buttons, disabled with `opacity-30` when their stack is empty.
  - In `WorkspaceLayout.tsx`:
    - Bind `Alt+ArrowLeft` → `void navigateBack()` and `Alt+ArrowRight` → `void navigateForward()` (only when `!e.ctrlKey && !e.metaKey && !e.shiftKey`, so it never collides with `Alt+ArrowUp/Down` block moves!).
    - Bind `window` `mouseup` for `e.button === 3` (Back) and `e.button === 4` (Forward) with `e.preventDefault()`.

---

## 6. Verification & Testing Scope

- **Rust tests (`cargo test` + `clippy --all-targets -- -D warnings`):**
  - `import_vault_asset_from_path`: streaming copy, dedupe by SHA-256, extension allowlist, sandbox path rejection.
  - `export_note_bundle`: both `MarkdownZip` and `HtmlZip` verify valid `.zip` archives, `CompressionMethod::Stored` for video/image assets, `assets/...` link rewriting, frontmatter cover inclusion, sandbox traversal rejection, missing asset reporting, and HTML escaping.
  - `mover.rs`: `<video src="../assets/...">` depth rewrite on note move & `note_versions` path migration.
  - `db.rs` & `lib.rs`: `note_versions` schema v2 migration, consecutive-hash deduplication, FIFO pruning at cap (`max_versions`), checkpoint minimum interval, `restore_note_version` pre-restore snapshot + atomic write + index sync.
- **Frontend Vitest tests (`pnpm test` + `pnpm typecheck` + `pnpm build`):**
  - `NotionEditor.test.tsx`: Title/body flush alignment (no `pl-12`), frontmatter-only update does not reset ProseMirror doc, `SlashMenu` has NO `Ask AI`, includes `Video`, calls `scrollIntoView` on `ArrowDown`, `Ctrl+J` summons Inline AI, Pointer-Event block drag moves blocks cleanly with drop indicator, `Alt+ArrowUp/Down` swaps blocks, `<video>` Markdown parse/serialize round-trip + `VideoNode` rendering.
  - `PageHeaderAndSidebar.test.tsx`: `New Page` and hover `+` immediately call `createNote` with `"Untitled"` (no popup input), title auto-focus + `Enter` jumps to editor + blur/Enter auto-renames `Untitled.md`, Back/Forward buttons in `TabBar` enable/disable and navigate cleanly.
  - `vaultStore.test.ts`: Back/Forward stack deduplication, forward clear on new nav, rename remap, delete prune, deleted-file skip, `syncUntitledFilename` collision handling, multi-trigger `flushSave`.
  - `VersionHistoryModal.test.tsx` & `ExportModal.test.tsx` & `GeneralSettings.test.tsx`: timeline list, diff view, restore action, version limit selector (`10/30/50/100`), export format choice & flush-before-export.
- **Standalone Release Binary:** Rebuild `src-tauri\target\release\mynotion.exe` (`pnpm tauri build --no-bundle`) with 0 warnings.

---

## 7. What's Left to the Builder

- Exact HTML template CSS details inside `exporter.rs` for `HtmlZip` (matching Apple Editorial Light/Dark styling cleanly with pure Markdown-to-HTML rendering in Rust).
- Exact drag ghost pill appearance and animation easing curves (`cubic-bezier(0.22, 1, 0.36, 1)`), while honoring `prefers-reduced-motion`.
- Helper decomposition inside `VersionHistoryModal.tsx`, `ExportModal.tsx`, and `DragHandleMenu.tsx`.
