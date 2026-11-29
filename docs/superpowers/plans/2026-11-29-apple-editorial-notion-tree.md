# Apple Editorial UI & Notion Nested Page Tree Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Redesign MyNotion's entire UI and Markdown editor into a zero-emoji Apple Editorial aesthetic with a unified 38px frameless top bar, a configurable Navigation Tabs setting, and a Notion-style nested page tree backed by companion directories (`Page.md` + `Page/`).

**Architecture:** The Rust backend keeps `VaultTreeNode` unchanged while adding a transactional `move_page_subtree` command (handling parent + descendant `.md` moves, YAML `title` syncing, relative `assets/` + vault-wide/intra-subtree `[[wikilink]]` rewrites, and SQLite `folder_views` prefix migration), a root `assets/` creation guard, frameless Tauri window capabilities, and a zero-emoji nested starter vault. On the frontend, a pure `src/lib/pageTree.ts` projection merges sibling `<stem>.md` + `<stem>/` entries into Notion `PageTreeNode`s, `editorStore`/`vaultStore` manage virtual parent tabs and configurable single-page vs multi-tab navigation, and every workspace, editor, database, settings, and AI component migrates onto unified Apple Editorial `--mn-*` CSS variables.

**Tech Stack:** Rust / Tauri v2 (`rusqlite`, `serde`, `trash`), React 19, TypeScript, Tailwind CSS v4, Tiptap v3, Zustand, Lucide icons, Vitest, Testing Library.

**Spec:** `docs/superpowers/specs/2026-11-29-apple-editorial-notion-tree-design.md`

## Global Constraints

- **Windows pnpm invocation:** Always run frontend commands via PowerShell `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" <cmd>` (system `npm` / bare `pnpm` shims are broken on this host).
- **Zero decorative emojis:** Never render emoji icons in sidebar rows, top bar/tabs, page headers, callouts, database rows/cards, or starter vault notes. Existing `icon:` YAML frontmatter on external files must be preserved non-destructively on save.
- **Pure Vault on disk:** Only `.md` files and `assets/` may live in the Vault folder — never write hidden metadata files or sidecars into the Vault.
- **Zero disk writes on read-only open:** Clicking any note or legacy external plain folder (`isVirtual: true`) must not invoke `writeNoteFile` until the user actually edits content.
- **Keep parent page bodies pure:** Never auto-inject a sub-pages listing footer into parent page editor content.
- **Preserve all security & runtime invariants:** Keep dynamic `assetProtocol` scoping, path sandbox checks, cover/asset URL sanitization, `CREATE_NO_WINDOW` on Windows stdio MCP processes, and `windows_subsystem = "windows"` in Release builds.
- **No hardcoded light-only editor colors:** Eliminate all `bg-white` / `stone-*` classes in editor blocks and floating menus in favor of `--mn-*` CSS tokens so Light and Dark modes stay 100% consistent.
- **Explicit `[Our Call]` boundaries:** Keep AI Vault Agent built-in `move_or_rename_note` / `delete_note` single-file, and do not mutate fenced ```` ```database ```` YAML blocks during `move_page_subtree`.

## Review Focus

1. **Parent rename with `frontmatter.title` + nested children + intra-subtree wikilinks:** Renaming `Architecture` → `System Design` must move `Architecture.md` and `Architecture/Storage & Sync.md`, patch `frontmatter.title` to `"System Design"`, rewrite wikilinks in both external notes and children, and migrate `folder_views` key `"Architecture"` → `"System Design"`. *(Pinned in Task 1 & Task 2.)*
2. **External plain folder open-and-close vs open-and-edit:** Clicking a legacy folder `Docs/` (no `Docs.md`) must perform zero disk writes; closing clean leaves no `Docs.md`; editing materializes `Docs.md` atomically and clears `isVirtual`. *(Pinned in Task 2.)*
3. **Reserved root `assets/` collision & self/descendant drag cycle:** Attempting to create a sub-page under top-level `assets` (case-insensitive) or nest a parent page inside itself/its descendant must fail cleanly with a user-visible error and zero disk changes. *(Pinned in Task 1 & Task 2.)*
4. **Conflict & `deletedOnDisk` protection when switching pages (Tabs OFF) or turning Tabs OFF:** Unresolved conflict or `deletedOnDisk` tabs must never be silently dropped; clean dirty tabs flush before switching/collapsing while conflicted/deleted tabs stay preserved with a warning toast. *(Pinned in Task 2 & Task 5.)*
5. **Windows case-only rename & special title characters during Sidebar Rename:** Renaming `notes` → `Notes` must succeed on NTFS without `AlreadyExists`, and renaming to `"Q4: Plan / Draft"` must sanitize the on-disk slug (`Q4- Plan - Draft.md` + `Q4- Plan - Draft/`) while preserving the exact `"Q4: Plan / Draft"` string in `frontmatter.title`. *(Pinned in Task 1.)*

---

## File Map

| Area | Files | Responsibility |
|---|---|---|
| Rust Vault & Window | `src-tauri/src/vault/fs.rs`, `src-tauri/src/vault/mover.rs`, `src-tauri/src/index/db.rs`, `src-tauri/src/lib.rs`, `src-tauri/tauri.conf.json`, `src-tauri/capabilities/default.json` | Root `assets/` guard, zero-emoji nested starter vault, transactional `move_page_subtree` + `folder_views` prefix migration, frameless window config & permissions |
| Page Tree & Stores | `src/lib/pageTree.ts` *(new)*, `src/lib/__tests__/pageTree.test.ts` *(new)*, `src/lib/tauri.ts`, `src/stores/editorStore.ts`, `src/stores/vaultStore.ts`, `src/stores/__tests__/vaultStore.test.ts` | Companion-dir `PageTreeNode` projection, Tauri window & subtree-move IPC wrappers, `tabsEnabled` setting persistence, virtual parent tabs, single-page vs multi-tab navigation, subtree move/delete actions |
| Design System & Editor | `src/index.css`, `src/components/editor/extensions/{CalloutNode.ts,ToggleNode.ts,CodeBlockEnhanced.tsx,ColumnsNode.ts,HeadingFold.ts,BookmarkNode.tsx,MermaidNode.tsx,MathNodes.ts,DatabaseEmbedNode.tsx,ImageEnhanced.tsx}`, `src/components/editor/{BubbleMenuBar.tsx,SlashMenu.tsx,DragHandleMenu.tsx,NotionEditor.tsx}`, `src/components/editor/__tests__/NotionEditor.test.tsx` | Apple Editorial Light/Dark CSS tokens, typography, dual-theme code highlighting, emoji-free Callout, borderless Toggle, adaptive CodeBlock, horizontal-hairline tables, frosted-glass floating menus |
| Workspace Shell | `src/components/workspace/WindowControls.tsx` *(new)*, `src/components/workspace/{TabBar.tsx,Sidebar.tsx,WorkspaceLayout.tsx,PageHeader.tsx,PropertiesBar.tsx}`, `src/App.tsx`, `src/components/workspace/__tests__/PageHeaderAndSidebar.test.tsx` | 38px frameless single top bar (breadcrumbs / conditional tabs + window controls), Notion nested sidebar tree (`+` sub-page, `···` actions, drag-to-nest), hover-reveal PageHeader & PropertiesBar |
| Settings & Auxiliary Chrome | `src/components/settings/GeneralSettings.tsx` *(new)*, `src/components/settings/{SettingsModal.tsx,LlmSettings.tsx,McpSettings.tsx}`, `src/components/settings/__tests__/GeneralSettings.test.tsx` *(new)*, `src/components/workspace/{WelcomeScreen.tsx,CommandPalette.tsx,OutlineBacklinksDrawer.tsx,ConflictBanner.tsx}`, `src/App.test.tsx` | `General` settings tab (Appearance + Navigation Tabs toggle), airy WelcomeScreen, frosted CommandPalette, Outline header word stats, Apple styling across settings & banners |
| Database & AI Surfaces | `src/components/database/{types.ts,DatabaseView.tsx,TableView.tsx,KanbanView.tsx,FilterSortBar.tsx}`, `src/components/ai/{AgentPanel.tsx,InlineAiPopover.tsx,ToolApprovalCard.tsx,ContextPicker.tsx,PromptPicker.tsx}` | Muted Apple pill palette, zero-emoji Table/Kanban titles, open hairline TableView, calm Kanban lanes, unified Apple Editorial AI panel & popovers |

---

### Task 1: Rust Backend — Subtree Move/Rename, Root `assets/` Guard, `folder_views` Migration, Nested Starter Vault & Frameless Window Config

**Files:**
- Modify: `src-tauri/src/vault/fs.rs` (`allocate_unique_note_path`, `create_starter_vault`, unit tests)
- Modify: `src-tauri/src/index/db.rs` (add `migrate_folder_view_prefix`, unit test)
- Modify: `src-tauri/src/vault/mover.rs` (add `PageSubtreeMoveInput`, `MovedNoteSummary`, `PageSubtreeMoveReceipt`, `move_page_subtree`, unit tests)
- Modify: `src-tauri/src/vault/mod.rs` (re-export new subtree move types & function)
- Modify: `src-tauri/src/lib.rs` (add `commands::move_page_subtree`, register in `generate_handler!`)
- Modify: `src-tauri/tauri.conf.json` (`"decorations": false`)
- Modify: `src-tauri/capabilities/default.json` (window control permissions)

**Interfaces:**
- Consumes: `VaultFs::resolve_safe`, `VaultFs::sanitize_filename`, `VaultFs::list_md_files`, `VaultFs::write_note_atomic`, `patch_yaml_frontmatter`, `VaultDb::index_note`, `VaultDb::remove_path_or_prefix`, `SelfWriteTracker`
- Produces:
  - Rust structs & Tauri command `move_page_subtree(input: PageSubtreeMoveInput) -> Result<PageSubtreeMoveReceipt, VaultError>`:
    - `PageSubtreeMoveInput { from_note_rel: Option<String>, from_dir_rel: Option<String>, to_note_rel: Option<String>, to_dir_rel: Option<String>, new_title: Option<String> }`
    - `MovedNoteSummary { from_rel: String, to_rel: String, receipt: WriteReceipt }`
    - `PageSubtreeMoveReceipt { moved_notes: Vec<MovedNoteSummary>, updated_link_files: Vec<WriteReceipt>, from_dir_rel: Option<String>, to_dir_rel: Option<String> }`
  - `VaultDb::migrate_folder_view_prefix(&self, from_dir_rel: &str, to_dir_rel: &str) -> Result<(), IndexError>`
  - Updated starter vault paths: `Welcome.md`, `Welcome/Quick Start.md`, `Architecture.md`, `Architecture/Storage & Sync.md`, `Projects.md` (`source: "."`), `Projects/Q4 Release.md` (zero `icon:` fields, zero duplicate `# Title` H1s)
  - Tauri window config `"decorations": false` + permissions `core:window:allow-minimize`, `core:window:allow-toggle-maximize`, `core:window:allow-close`, `core:window:allow-start-dragging`, `core:window:allow-is-maximized`

- [ ] **Step 1: Write failing Rust unit tests in `fs.rs`, `db.rs`, and `mover.rs`**

Add tests pinning all backend requirements and Review Focus items #1, #3, #5:
- In `src-tauri/src/vault/fs.rs` (`mod tests`):
  - `test_allocate_unique_note_path_blocks_root_assets`: assert `vault.allocate_unique_note_path("assets", "Sub")` and `vault.allocate_unique_note_path("Assets/nested", "Sub")` return `Err(VaultError::InvalidPath(_))`.
  - Update existing starter vault test (`test_create_starter_vault` / add `test_starter_vault_creates_nested_emoji_free_pages`): assert all 6 files (`Welcome.md`, `Welcome/Quick Start.md`, `Architecture.md`, `Architecture/Storage & Sync.md`, `Projects.md`, `Projects/Q4 Release.md`) exist, none contain `icon:`, `Projects.md` contains `source: "."`, and none repeat their frontmatter title as a leading `# ` H1.
- In `src-tauri/src/index/db.rs` (`mod tests`):
  - `test_migrate_folder_view_prefix`: save schemas for `"Architecture"`, `"Architecture/Sub"`, and `"Other"`, call `migrate_folder_view_prefix("Architecture", "System Design")`, assert `"System Design"` and `"System Design/Sub"` return the migrated schemas, old keys return `None`, and `"Other"` is untouched.
- In `src-tauri/src/vault/mover.rs` (`mod tests`):
  - `test_move_page_subtree_moves_parent_children_patches_title_and_rewrites_links`: create `Architecture.md` (`title: Architecture`), `Architecture/Storage & Sync.md` (linking `[[Architecture]]` and `![img](../assets/pic.png)`), and `Outside.md` (linking `[[Architecture]]` and `[[Storage & Sync]]`), plus `folder_views` entry for `"Architecture"`. Call `move_page_subtree` renaming `Architecture` → `System Design` with `new_title: Some("System Design")`. Assert `System Design.md` has `title: System Design`, `System Design/Storage & Sync.md` exists and links `[[System Design]]`, `Outside.md` links `[[System Design]]`, old paths do not exist, and `folder_views` migrated to `"System Design"`.
  - `test_move_page_subtree_nests_parent_and_adjusts_asset_depth`: nest `Architecture` under `Engineering` (`Engineering/Architecture.md` + `Engineering/Architecture/Storage & Sync.md`), assert child's `../assets/pic.png` becomes `../../assets/pic.png`.
  - `test_move_page_subtree_blocks_cycle_and_root_assets`: assert moving `Architecture` into `Architecture/Sub` or into `assets` returns `Err(VaultError::InvalidPath(_))` with disk untouched.
  - `test_move_page_subtree_handles_case_only_rename_and_sanitized_title`: test case-only rename (`notes` → `Notes`) and special-char `new_title` (`"Q4: Plan / Draft"` with sanitized `to_note_rel: "Q4- Plan - Draft.md"`), asserting exact `frontmatter.title` preserved and disk moved cleanly.
  - `test_move_page_subtree_virtual_plain_folder_does_not_create_md`: move `from_note_rel: None, from_dir_rel: Some("Docs")` → `to_note_rel: None, to_dir_rel: Some("Guides")`, assert `Guides/a.md` exists and NO `Guides.md` was created.

- [ ] **Step 2: Run Rust tests to verify the new tests fail**

Run: `cargo test --manifest-path src-tauri/Cargo.toml`
Expected: FAIL (missing `move_page_subtree`, missing `migrate_folder_view_prefix`, starter vault & root `assets` assertions fail).

- [ ] **Step 3: Implement `fs.rs` root `assets/` guard and refreshed nested zero-emoji starter vault**

- In `VaultFs::allocate_unique_note_path` (`src-tauri/src/vault/fs.rs`): after `resolve_safe(dir_rel)`, reject when `dir_norm.split('/').next().is_some_and(|seg| seg.eq_ignore_ascii_case("assets"))` with `VaultError::InvalidPath("cannot create notes inside Vault-root assets directory".to_string())`.
- In `VaultFs::create_starter_vault`: replace the 3 emoji-laden starter notes with the 6 clean nested Markdown pages (`Welcome.md`, `Welcome/Quick Start.md`, `Architecture.md`, `Architecture/Storage & Sync.md`, `Projects.md` with `source: "."`, `Projects/Q4 Release.md`) — zero `icon:` keys, zero emojis, zero redundant `# Title` H1s.

- [ ] **Step 4: Implement `VaultDb::migrate_folder_view_prefix` in `src-tauri/src/index/db.rs`**

Implement `pub fn migrate_folder_view_prefix(&self, from_dir_rel: &str, to_dir_rel: &str) -> Result<(), IndexError>`: inside a transaction, query all rows in `folder_views` where `folder_rel = ?1 OR folder_rel LIKE ?2` (`format!("{norm_from}/%")`), delete old rows, and upsert under the remapped `to_dir_rel` prefix (preserving `schema_json` and `updated_at`). No-op if `norm_from.is_empty()` or `norm_from == norm_to`.

- [ ] **Step 5: Implement `move_page_subtree` in `src-tauri/src/vault/mover.rs`, export in `vault/mod.rs`, and wire Tauri command in `src-tauri/src/lib.rs`**

Implement `pub fn move_page_subtree(fs: &VaultFs, db: &VaultDb, tracker: &SelfWriteTracker, input: &PageSubtreeMoveInput) -> Result<PageSubtreeMoveReceipt, VaultError>`:
- Validate at least one of `from_note_rel` / `from_dir_rel` is `Some`, validate sandbox safety, reject root `assets/` targets, reject cycle (`to_dir_norm == from_dir_norm || to_dir_norm.starts_with(&format!("{from_dir_norm}/"))` case-insensitively when both dirs exist, except case-only rename where `to_dir_norm.eq_ignore_ascii_case(&from_dir_norm)` AND `to_dir_norm != from_dir_norm`).
- Collect all `(old_md_rel, new_md_rel)` pairs: parent note (if present) + all `.md` files discovered recursively under `from_dir_rel` (if present). Validate no destination collides with an existing file outside the moving set.
- Read all moving notes and all other vault notes into memory. For every moving note:
  - If it is `from_note_rel` and `input.new_title` is `Some(title)`, patch YAML `title` via `patch_yaml_frontmatter`.
  - Rewrite relative `assets/` paths for its old→new depth change (reusing existing `mover.rs` helper).
  - Rewrite `[[wikilinks]]` referencing any moved `(old_md_rel → new_md_rel)` pair (using existing non-fenced wikilink rewriter across every pair sequentially so intra-subtree sibling/parent links also update cleanly!).
- For every non-moving vault note: apply wikilink rewrites for all moved `(old_md_rel → new_md_rel)` pairs; keep only notes whose content changed.
- Handle Windows case-only renames safely (write via temp staging or move through unique `.mynotion-case-tmp-*` rename before writing final paths), suppress watcher echoes via `tracker.record_write`, write all updated/moved notes atomically, remove old moved `.md` source files, move any remaining non-hidden non-`.md` files from `from_dir_rel` to `to_dir_rel`, remove empty old `from_dir_rel` directories, sync SQLite (`remove_path_or_prefix` + `index_note` + `migrate_folder_view_prefix`), and return `PageSubtreeMoveReceipt`.
- Expose `#[tauri::command] pub fn move_page_subtree(input: PageSubtreeMoveInput, state: State<'_, AppState>) -> Result<PageSubtreeMoveReceipt, VaultError>` inside `pub mod commands` in `src-tauri/src/lib.rs` and register in `tauri::generate_handler!`.

- [ ] **Step 6: Update `src-tauri/tauri.conf.json` and `src-tauri/capabilities/default.json`**

- Add `"decorations": false` to the `"main"` window in `src-tauri/tauri.conf.json`.
- Add `"core:window:allow-minimize"`, `"core:window:allow-toggle-maximize"`, `"core:window:allow-close"`, `"core:window:allow-start-dragging"`, `"core:window:allow-is-maximized"` to `src-tauri/capabilities/default.json`.

- [ ] **Step 7: Verify Rust tests & clippy pass**

Run:
```powershell
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```
Expected: All Rust tests pass (including all 8+ new tests), 0 warnings.

- [ ] **Step 8: Commit**

```powershell
git add src-tauri/src/vault/fs.rs src-tauri/src/vault/mover.rs src-tauri/src/vault/mod.rs src-tauri/src/index/db.rs src-tauri/src/lib.rs src-tauri/tauri.conf.json src-tauri/capabilities/default.json
git commit -m "feat(vault): add move_page_subtree, assets guard, nested starter vault, and frameless window config"
```

---

### Task 2: Page Tree Projection (`pageTree.ts`), IPC Wrappers, Virtual Parent Tabs & Configurable Tabs Store

**Files:**
- Create: `src/lib/pageTree.ts`
- Create: `src/lib/__tests__/pageTree.test.ts`
- Modify: `src/lib/tauri.ts` (add `movePageSubtree` + frameless window control wrappers)
- Modify: `src/stores/editorStore.ts` (add `tabsEnabled`, `hydrateUiSettings`, `setTabsEnabled`)
- Modify: `src/stores/vaultStore.ts` (add `isVirtual`, `openVirtualParentTab`, `tabsEnabled`-aware `openNoteTab`, `collapseTabsToActive`, `moveOrRenamePageNode`, `deletePageNode`)
- Modify: `src/stores/__tests__/vaultStore.test.ts`

**Interfaces:**
- Consumes: Task 1's Tauri command `move_page_subtree` (`PageSubtreeMoveInput`, `PageSubtreeMoveReceipt`)
- Produces:
  - `src/lib/pageTree.ts`:
    - `export interface PageTreeNode { id: string; slug: string; title: string; noteRelPath: string | null; childDirRel: string; hasCompanionDir: boolean; children: PageTreeNode[]; }`
    - `export function buildPageTree(tree: VaultTreeNode[], catalogMap: Map<string, { title: string }>): PageTreeNode[]`
    - `export function getPageAncestors(relPathOrChildDir: string, pages: PageTreeNode[]): PageTreeNode[]`
    - `export function isReservedAssetsChildDir(dirRel: string): boolean`
    - `export function isDescendantPath(ancestorDirRel: string, candidateDirRel: string): boolean`
    - `export function countDescendantPages(node: PageTreeNode): number`
    - `export function sanitizePageSlug(title: string): string`
  - `src/lib/tauri.ts`:
    - `export interface PageSubtreeMoveInput { from_note_rel: string | null; from_dir_rel: string | null; to_note_rel: string | null; to_dir_rel: string | null; new_title: string | null; }`
    - `export interface PageSubtreeMoveReceipt { moved_notes: { from_rel: string; to_rel: string; receipt: WriteReceipt }[]; updated_link_files: WriteReceipt[]; from_dir_rel: string | null; to_dir_rel: string | null; }`
    - `export function movePageSubtree(input: PageSubtreeMoveInput): Promise<PageSubtreeMoveReceipt>`
    - `export function minimizeWindow(): Promise<void>`, `toggleMaximizeWindow(): Promise<void>`, `closeWindow(): Promise<void>`, `isWindowMaximized(): Promise<boolean>`, `startWindowDragging(): Promise<void>`
  - `src/stores/editorStore.ts`:
    - `tabsEnabled: boolean` (default `false`), `hydrateUiSettings: () => Promise<void>`, `setTabsEnabled: (enabled: boolean) => Promise<void>`
  - `src/stores/vaultStore.ts`:
    - `OpenNoteTab.isVirtual?: boolean`
    - `openNoteTab(relPath: string, options?: { pane?: "primary" | "split"; forceNewTab?: boolean })`
    - `openVirtualParentTab(childDirRel: string, title: string, options?: { pane?: "primary" | "split"; forceNewTab?: boolean }) => Promise<OpenNoteTab>`
    - `collapseTabsToActive: () => Promise<{ keptBlockedCount: number }>`
    - `moveOrRenamePageNode: (node: PageTreeNode, params: { targetParentDirRel?: string; newTitle?: string }) => Promise<MoveEntryResult>`
    - `deletePageNode: (node: PageTreeNode) => Promise<void>`

- [ ] **Step 1: Write failing unit tests in `src/lib/__tests__/pageTree.test.ts` and `src/stores/__tests__/vaultStore.test.ts`**

- In `src/lib/__tests__/pageTree.test.ts`:
  - `test_pairs_companion_md_and_dir_case_insensitively`: `Architecture.md` + `Architecture/` (and `docs.md` + `Docs/`) merge into one `PageTreeNode` with `hasCompanionDir: true` and nested `children`.
  - `test_sorts_pages_uniformly_without_folder_first_split`: assert `Alpha.md` sorts before `Beta/` (plain folder) which sorts before `Gamma.md`.
  - `test_external_plain_folder_has_null_noteRelPath`: plain folder `Docs/` produces `noteRelPath: null, childDirRel: "Docs", hasCompanionDir: true`.
  - `test_getPageAncestors_resolves_titles_without_md_suffix`: given nested `Architecture` → `Storage & Sync`, `getPageAncestors("Architecture/Storage & Sync.md", pages)` returns `[ArchitectureNode, StorageNode]`.
  - `test_blocks_reserved_root_assets_and_descendant_cycles`: `isReservedAssetsChildDir("assets")` and `isReservedAssetsChildDir("Assets/sub")` return `true`; `isReservedAssetsChildDir("Guides/assets")` returns `false`; `isDescendantPath("A", "A")` and `isDescendantPath("A", "A/B")` return `true`; `isDescendantPath("A", "AB")` returns `false`.
- In `src/stores/__tests__/vaultStore.test.ts`:
  - `test_virtual_parent_tab_zero_write_on_open_and_lazy_materializes_on_edit`: call `openVirtualParentTab("Docs", "Docs")` → assert `writeNoteFile` was NOT called, tab has `isVirtual: true, relPath: "Docs.md", isDirty: false`; close clean → still 0 writes; open again, call `markTabDirty` + `flushSave` → assert `writeNoteFile("Docs.md", ...)` called once and `isVirtual` becomes `false`.
  - `test_single_page_mode_replaces_active_tab_and_protects_conflicted_tab`: with `tabsEnabled: false`, opening note B replaces note A in `openTabs` (after flushing clean edits); when note B has `conflict !== null`, opening note C refuses replacement, keeps note B intact, and shows warning toast.
  - `test_collapseTabsToActive_flushes_clean_and_preserves_conflicted_background_tabs`: with `tabsEnabled: true` and 3 open tabs (active A, clean B, conflicted C), calling `collapseTabsToActive()` removes B, keeps A and C, and returns `{ keptBlockedCount: 1 }`.
  - `test_moveOrRenamePageNode_and_deletePageNode_sync_tabs_and_favorites`: verify `moveOrRenamePageNode` calls `movePageSubtree` with `new_title`, remaps open tabs + favorites + `folderViewModes`, and `deletePageNode` deletes both `noteRelPath` and `childDirRel` when `hasCompanionDir` is true.

- [ ] **Step 2: Run Vitest on the new tests to confirm failure**

Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/lib/__tests__/pageTree.test.ts src/stores/__tests__/vaultStore.test.ts`
Expected: FAIL (module not found / missing store methods).

- [ ] **Step 3: Implement `src/lib/pageTree.ts` and IPC wrappers in `src/lib/tauri.ts`**

Implement all exported functions in `src/lib/pageTree.ts` per the Interfaces block above. In `src/lib/tauri.ts`, add `movePageSubtree` (invoking `"move_page_subtree"`) and safe `getCurrentWindow()` wrappers (`minimizeWindow`, `toggleMaximizeWindow`, `closeWindow`, `isWindowMaximized`, `startWindowDragging`) guarded by `isTauriRuntime()`.

- [ ] **Step 4: Implement `tabsEnabled` persistence in `src/stores/editorStore.ts` and Notion page actions in `src/stores/vaultStore.ts`**

- In `src/stores/editorStore.ts`: add `tabsEnabled: false`, `hydrateUiSettings()` loading both `"ui.theme"` and `"ui.tabs_enabled"` (`saved === "true"`), make `hydrateTheme()` call `hydrateUiSettings()` so existing callers stay compatible, and add `setTabsEnabled(enabled)` persisting `"true"` / `"false"` to `"ui.tabs_enabled"`.
- In `src/stores/vaultStore.ts`:
  - Support `isVirtual?: boolean` on `OpenNoteTab` (in `saveSingleTab`, when `isVirtual` succeeds writing to disk, clear `isVirtual: false` and trigger `refreshTree()`).
  - Implement `openVirtualParentTab`.
  - Update `openNoteTab` to check `useEditorStore.getState().tabsEnabled`: when `!tabsEnabled && targetPane === "primary" && !options?.forceNewTab`, replace the currently active primary tab cleanly (unless leaving tab has `conflict` or `deletedOnDisk`, in which case warn via `showToast` and abort replacement; never drop a tab that is still shown in `splitTabId`). Note: keep existing multi-tab unit tests aligned by explicitly enabling `tabsEnabled: true` where multi-tab appending is tested, or passing `forceNewTab: true`.
  - Implement `collapseTabsToActive`, `moveOrRenamePageNode` (blocking reserved root `assets/` and cycles with toast errors; flushing dirty affected tabs first; invoking `movePageSubtree` and remapping `openTabs`, `activeTabId`, `splitTabId`, `favorites`, `folderViewModes`, `activeFolderView`), and `deletePageNode` (deleting both `noteRelPath` and `childDirRel` if `hasCompanionDir`, cleaning open tabs & favorites).

- [ ] **Step 5: Run Vitest & typecheck to verify Task 2 passes**

Run:
```powershell
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/lib/__tests__/pageTree.test.ts src/stores/__tests__/vaultStore.test.ts
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck
```
Expected: All tests PASS, 0 TypeScript errors.

- [ ] **Step 6: Commit**

```powershell
git add src/lib/pageTree.ts src/lib/__tests__/pageTree.test.ts src/lib/tauri.ts src/stores/editorStore.ts src/stores/vaultStore.ts src/stores/__tests__/vaultStore.test.ts
git commit -m "feat(tree): add Notion pageTree projection, virtual parent tabs, subtree store actions, and tabsEnabled setting"
```

---

### Task 3: Apple Editorial Design System Tokens & Markdown Editor Blocks Redesign

**Files:**
- Modify: `src/index.css`
- Modify: `src/components/editor/extensions/CalloutNode.ts`
- Modify: `src/components/editor/extensions/ToggleNode.ts`
- Modify: `src/components/editor/extensions/CodeBlockEnhanced.tsx`
- Modify: `src/components/editor/extensions/ColumnsNode.ts`
- Modify: `src/components/editor/extensions/HeadingFold.ts`
- Modify: `src/components/editor/extensions/BookmarkNode.tsx`
- Modify: `src/components/editor/extensions/MermaidNode.tsx`
- Modify: `src/components/editor/extensions/MathNodes.ts`
- Modify: `src/components/editor/extensions/DatabaseEmbedNode.tsx`
- Modify: `src/components/editor/extensions/ImageEnhanced.tsx`
- Modify: `src/components/editor/BubbleMenuBar.tsx`
- Modify: `src/components/editor/SlashMenu.tsx`
- Modify: `src/components/editor/DragHandleMenu.tsx`
- Modify: `src/components/editor/NotionEditor.tsx`
- Modify: `src/components/editor/__tests__/NotionEditor.test.tsx`

**Interfaces:**
- Consumes: CSS tokens defined in Spec §5.1
- Produces: Complete `:root` and `[data-theme="dark"]` `--mn-*` CSS variables (`--mn-bg`, `--mn-sidebar`, `--mn-surface`, `--mn-elevated`, `--mn-hover`, `--mn-active`, `--mn-border`, `--mn-border-strong`, `--mn-text`, `--mn-text-secondary`, `--mn-muted`, `--mn-accent`, `--mn-accent-soft`, `--mn-accent-fg`, `--mn-glass`, `--mn-shadow-sm`, `--mn-shadow-lg`) and redesigned Markdown block NodeViews & floating menus with zero emojis and zero hardcoded `stone-*` / `bg-white` classes.

- [ ] **Step 1: Add failing assertions in `src/components/editor/__tests__/NotionEditor.test.tsx`**

Add test `test_callout_is_emoji_free_and_editor_chrome_uses_semantic_tokens`:
- Render `NotionEditor` with a `[!tip]` callout, a `<details>` toggle, and a `ts` code block.
- Assert the rendered callout DOM contains NO emoji characters (`/[ℹ️💡⚠️🚨📝]/u`), its `<select aria-label="Callout type">` options are pure text (`["Info", "Tip", "Warning", "Danger", "Note"]`), and switching the variant still emits updated Markdown (`> [!warning]`).
- Assert the code block wrapper does NOT contain hardcoded `bg-stone-900` class.

- [ ] **Step 2: Run editor tests to confirm new test fails**

Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/components/editor/__tests__/NotionEditor.test.tsx`
Expected: FAIL (Callout still renders emojis and CodeBlock uses `bg-stone-900`).

- [ ] **Step 3: Rewrite `src/index.css` with Apple Editorial Light/Dark tokens, typography, thin scrollbars & Markdown block styles**

Implement exact Spec §5.1 and §5.5 rules:
- Complete `:root` and `[data-theme="dark"]` semantic tokens (`--mn-bg` `#ffffff`/`#161618`, `--mn-sidebar` `#f5f5f7`/`#1c1c1e`, `--mn-elevated` `#f5f5f7`/`#1f1f22`, `--mn-text` `#1d1d1f`/`#f5f5f7`, `--mn-accent` `#0071e3`/`#0a84ff`, `--mn-glass`, `--mn-shadow-*`, etc.).
- SF Pro / PingFang SC / Segoe UI body font stack and SF Mono code stack; refined heading optical tracking & `1.78` prose line-height; subtle thin scrollbars.
- Callout: left `2.5px` Apple semantic accent bar (`info`/`tip`/`warning`/`danger`/`note`), soft `--mn-elevated` background, `border-radius: 0 8px 8px 0`, zero outer 4-sided border, uppercase borderless `.mynotion-callout-select`, title placeholder hidden until hover/focus.
- Toggle: zero border box, zero background fill, clean disclosure chevron rotation (`data-open="true"`), subtle left hairline guide (`1px solid var(--mn-border)`) on `.mynotion-toggle-content`.
- Columns: zero border at rest; subtle `1px solid var(--mn-border)` on hover/focus-within.
- Heading fold toggle: `opacity: 0` at rest, revealed on heading hover or when folded.
- Tables: open horizontal hairline rules ONLY (no vertical cell borders, no outer box border), transparent muted header cells.
- Wikilinks: Apple Blue text with subtle underline (`text-underline-offset: 3px`), no boxed grey pill background.
- Dual-theme Xcode-inspired Lowlight syntax tokens for Light and `[data-theme="dark"]`.

- [ ] **Step 4: Redesign editor NodeViews & floating menus**

- `CalloutNode.ts`: remove `iconSpan` and all emojis from `VARIANT_META`; `<select aria-label="Callout type">` options use pure text (`Info`, `Tip`, `Warning`, `Danger`, `Note`); title placeholder subtle (`Optional title...`).
- `ToggleNode.ts`: replace clunky `▼`/`▶` with crisp subtle `▾`/`▸` inside `.mynotion-toggle-btn` (borderless Notion look).
- `CodeBlockEnhanced.tsx`: replace `bg-stone-900 text-stone-100` with adaptive `bg-[var(--mn-elevated)] text-[var(--mn-text)] border-[var(--mn-border)] rounded-[10px]` and quiet top bar (`opacity-60 group-hover:opacity-100`) using semantic tokens.
- `BubbleMenuBar.tsx`, `SlashMenu.tsx`, `DragHandleMenu.tsx`: migrate all `bg-white`, `border-stone-*`, `text-stone-*`, `text-purple-*` classes to `--mn-glass` (`backdrop-blur-md`), `--mn-border-strong`, `--mn-shadow-lg`, `--mn-hover`, `--mn-text`, `--mn-muted`, and `--mn-accent` (for `Ask AI`). In `SlashMenu`, remove bordered square icon boxes for cleaner typographic rows.
- `BookmarkNode.tsx`, `MermaidNode.tsx`, `MathNodes.ts`, `DatabaseEmbedNode.tsx`, `ImageEnhanced.tsx`, `NotionEditor.tsx`: migrate all remaining `stone-*` / `bg-white` classes to `--mn-*` tokens and crisp `rounded-[10px]` / `rounded-xl` Apple Editorial surfaces (also sync Mermaid `theme` cleanly with `data-theme="dark"` if active).

- [ ] **Step 5: Verify editor tests & typecheck pass**

Run:
```powershell
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/components/editor/__tests__/NotionEditor.test.tsx
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck
```
Expected: All editor tests PASS, 0 errors.

- [ ] **Step 6: Commit**

```powershell
git add src/index.css src/components/editor/
git commit -m "feat(editor): apply Apple Editorial tokens and emoji-free Markdown block redesign"
```

---

### Task 4: Unified 38px Frameless Top Bar, Notion Nested Page Sidebar, Hover-Reveal PageHeader & PropertiesBar

**Files:**
- Create: `src/components/workspace/WindowControls.tsx`
- Modify: `src/components/workspace/TabBar.tsx`
- Modify: `src/components/workspace/Sidebar.tsx`
- Modify: `src/components/workspace/PageHeader.tsx`
- Modify: `src/components/workspace/PropertiesBar.tsx`
- Modify: `src/components/workspace/WorkspaceLayout.tsx`
- Modify: `src/App.tsx`
- Modify: `src/components/workspace/__tests__/PageHeaderAndSidebar.test.tsx`

**Interfaces:**
- Consumes: Task 2's `src/lib/pageTree.ts`, `src/lib/tauri.ts` window controls, `editorStore.tabsEnabled`, `editorStore.hydrateUiSettings`, `vaultStore.openVirtualParentTab`, `vaultStore.moveOrRenamePageNode`, `vaultStore.deletePageNode`
- Produces:
  - `WindowControls` component (`aria-label="Minimize window"`, `"Maximize window"`/`"Restore window"`, `"Close window"`)
  - Unified 38px `TabBar` supporting both Pure Breadcrumbs (`tabsEnabled: false`) and Pill Tabs + Compact Breadcrumb (`tabsEnabled: true`)
  - Pure-text zero-emoji Notion Nested Page `Sidebar` (no `New Folder`, no folder/file icons, hover `+` sub-page, hover `···` menu, drag-to-nest)
  - Single-header `PageHeader` (hover-reveal `Add cover` / `Add property` / `Full width`, no `Add icon` emoji picker) + zero-height-when-empty `PropertiesBar` (`addTriggerNonce` or `adding` prop wired from `WorkspaceLayout`)

- [ ] **Step 1: Update & add failing tests in `src/components/workspace/__tests__/PageHeaderAndSidebar.test.tsx`**

Keep cover sanitization & error-surfacing coverage intact while updating to the Notion page tree and adding new tests:
- `test_page_header_has_no_emoji_icon_picker_and_hides_empty_properties`: render `PageHeader` + `PropertiesBar` for a note with 0 custom frontmatter properties; assert `Add icon` is NOT in the document, `Properties (0)` is NOT rendered when empty, and clicking `Add property` opens the inline add-property form.
- `test_sidebar_renders_unified_notion_nested_pages_without_new_folder_button`: given tree with `Architecture.md` + `Architecture/Storage & Sync.md`, assert only ONE `"Architecture"` row exists (no duplicate folder + file rows), `"New Folder"` button does not exist, expanding shows `"Storage & Sync"`, clicking `+` (`Add sub-page to Architecture`) creates a note under `"Architecture"`, and drag-dropping `"Alpha"` onto `"Architecture"` calls `movePageSubtree` / `planMoveNote` into `"Architecture"`.
- `test_tabbar_switches_between_pure_breadcrumbs_and_multitab_mode`: with `tabsEnabled: false`, `TabBar` renders clickable parent/child breadcrumbs (`Architecture` / `Storage & Sync`) with no `role="tab"` strip and no duplicate Search button; with `tabsEnabled: true`, `TabBar` renders `role="tab"` pills alongside compact breadcrumbs.

- [ ] **Step 2: Run workspace tests to confirm failure**

Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/components/workspace/__tests__/PageHeaderAndSidebar.test.tsx`
Expected: FAIL against old Obsidian sidebar & always-visible PageHeader/PropertiesBar.

- [ ] **Step 3: Create `WindowControls.tsx` and rebuild `TabBar.tsx` as unified 38px frameless top bar**

- `WindowControls.tsx`: returns `null` when `!isTauriRuntime()`. Otherwise renders 3 subtle hairline buttons (`Minimize`, `Maximize`/`Restore` tracking `isWindowMaximized()`, `Close` with soft red hover) using `minimizeWindow`, `toggleMaximizeWindow`, `closeWindow`.
- `TabBar.tsx`: `h-[38px]` single bar with `data-tauri-drag-region` on non-interactive empty space and `onDoubleClick` calling `toggleMaximizeWindow()`.
  - Left: sidebar expand button (when collapsed) + either pure clickable breadcrumbs via `getPageAncestors` + quiet save status (`Saved`/`Saving...`/`Unsaved`/`Conflict`) when `!tabsEnabled`, OR borderless pill tabs (`role="tab"`, zero emoji icons) + compact ancestor breadcrumb when `tabsEnabled`. Clicking an ancestor breadcrumb opens that ancestor's page (`openNoteTab` or `openVirtualParentTab`).
  - Right: borderless minimal actions (`Split`, `Outline`, `Assistant`) + `<WindowControls />`. No Search button.

- [ ] **Step 4: Rebuild `Sidebar.tsx` as pure-text zero-emoji Notion Nested Page Tree**

- Width `240px`, `bg-[var(--mn-sidebar)]`, hairline right border, zero emojis, zero folder/file icons, no `New Folder` button.
- Top Vault Switcher aligned to `h-[38px]` (draggable empty space, clean Vault name + subtle chevron + collapse button on hover, frosted-glass Vault Switcher popover).
- Borderless quick rows: `Search` (`Ctrl K`) and `New Page` (`+`).
- `FAVORITES` section (only when non-empty) and `PAGES` section (hover-revealed root `Table` / `Board` links) rendering `buildPageTree(tree, catalogMap)` recursively:
  - Left `16px` disclosure button (`▸`/`▾`) toggling expansion (defaults expanded for root pages with children).
  - Clicking title opens `node.noteRelPath` via `openNoteTab` or opens `openVirtualParentTab(node.childDirRel, node.title)` when `noteRelPath === null`.
  - Hover right actions: `+` (`aria-label="Add sub-page to <title>"`) revealing an inline input indented under that parent (blocking root `assets` with toast!), and `···` (`aria-label="Page actions for <title>"`) opening a compact frosted-glass menu (`Table view`, `Board view`, `Favorite`/`Unfavorite`, `Open in Split`, `Rename`, `Move to Trash`).
  - Inline `Rename` calls `moveOrRenamePageNode(node, { newTitle })`; inline delete confirmation displays sub-page count (`countDescendantPages(node)`) and calls `deletePageNode(node)`.
  - Drag-and-drop: drag any page onto another page (`data-page-dir={node.childDirRel}`, `data-drag-over`) to nest via `moveOrRenamePageNode(draggedNode, { targetParentDirRel: target.childDirRel })`, or drop on `PAGES` root to un-nest to `""`.
- Clean bottom footer: `Appearance` (Light/Dark toggle) + `Settings`.

- [ ] **Step 5: Redesign `PageHeader.tsx`, `PropertiesBar.tsx`, `WorkspaceLayout.tsx`, and `App.tsx`**

- `PageHeader.tsx`:
  - Remove the entire top utility bar (breadcrumbs, stats, Outline).
  - Remove `EMOJI_PRESETS`, `emojiMenuOpen`, `Add icon` button, and big emoji icon display beside the title. Update `COVER_GRADIENTS` shown in the picker to 6 subtle Apple-curated gradients (`Mist`, `Dusk`, `Ocean`, `Sage`, `Slate`, `Rose`) while keeping legacy preset IDs (`gradient:sunset`, `gradient:ocean`, `gradient:forest`, `gradient:lavender`, `gradient:amber`, `gradient:slate`) resolved in `sanitizeCoverGradient` & `validateCoverInput` for backward compatibility.
  - Render hover-reveal strip (`opacity-0 group-hover:opacity-100 focus-within:opacity-100`) above title with `Add cover` / `Change cover`, `Add property` (calling `onRequestAddProperty?.()`), and `Full width` / `Standard width`.
  - Use `max-w-[680px]` standard width container and `32px` (`text-[32px] font-bold tracking-[-0.032em]`) title input.
- `PropertiesBar.tsx`:
  - Accept optional `openAddSignal?: number` prop (when incremented, expands and opens the inline add-property form).
  - Return `null` completely when `propertyEntries.length === 0 && !adding` (zero vertical clutter!).
  - When properties exist, render clean borderless 2-column typographic definition grid (`grid-cols-[100px_1fr]`, subtle hover delete, hairline bottom divider, quiet hover `+ Add property` button).
- `WorkspaceLayout.tsx`: wire `addPropertySignal` per pane between `PageHeader` and `PropertiesBar`, use `max-w-[680px]` standard prose width with generous breathing room (`px-8 sm:px-14 pb-28`), and ensure empty-state view uses Apple Editorial styling.
- `App.tsx`: call `hydrateUiSettings()` on mount.

- [ ] **Step 6: Verify workspace tests & typecheck pass**

Run:
```powershell
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/components/workspace/__tests__/PageHeaderAndSidebar.test.tsx
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck
```
Expected: All tests PASS, 0 errors.

- [ ] **Step 7: Commit**

```powershell
git add src/components/workspace/WindowControls.tsx src/components/workspace/TabBar.tsx src/components/workspace/Sidebar.tsx src/components/workspace/PageHeader.tsx src/components/workspace/PropertiesBar.tsx src/components/workspace/WorkspaceLayout.tsx src/App.tsx src/components/workspace/__tests__/PageHeaderAndSidebar.test.tsx
git commit -m "feat(workspace): implement unified 38px frameless topbar, Notion nested sidebar, and hover-reveal page chrome"
```

---

### Task 5: Settings Modal (`General` Tab with Navigation Tabs Switch), Welcome Screen, Command Palette & Outline Drawer

**Files:**
- Create: `src/components/settings/GeneralSettings.tsx`
- Create: `src/components/settings/__tests__/GeneralSettings.test.tsx`
- Modify: `src/components/settings/SettingsModal.tsx`
- Modify: `src/components/settings/LlmSettings.tsx`
- Modify: `src/components/settings/McpSettings.tsx`
- Modify: `src/components/workspace/WelcomeScreen.tsx`
- Modify: `src/components/workspace/CommandPalette.tsx`
- Modify: `src/components/workspace/OutlineBacklinksDrawer.tsx`
- Modify: `src/components/workspace/ConflictBanner.tsx`
- Modify: `src/components/workspace/WorkspaceLayout.tsx` (default Settings open from Sidebar footer -> `"general"`, from AI panel -> `"llm"`)
- Modify: `src/App.test.tsx`

**Interfaces:**
- Consumes: Task 2's `editorStore.tabsEnabled`, `editorStore.setTabsEnabled`, `vaultStore.collapseTabsToActive`; Task 4's `WindowControls`
- Produces:
  - `SettingsTabId = "general" | "llm" | "mcp"`
  - `GeneralSettings` component with Light/Dark segmented Appearance selector and `role="switch"` `"Navigation Tabs"` toggle (`aria-checked={tabsEnabled}`)

- [ ] **Step 1: Write failing test in `src/components/settings/__tests__/GeneralSettings.test.tsx`**

- `test_navigation_tabs_switch_persists_setting_and_collapses_tabs_safely`:
  - Render `SettingsModal` with `open={true}` and `initialTab="general"`.
  - Assert `"Navigation Tabs"` switch defaults to `aria-checked="false"`.
  - Click switch → assert `setGlobalSetting("ui.tabs_enabled", "true")` called and `useEditorStore.getState().tabsEnabled === true`.
  - Seed 3 open tabs (active A, clean B, conflicted C), click switch again to turn OFF → assert `setGlobalSetting("ui.tabs_enabled", "false")`, clean tab B closed, active tab A and conflicted tab C preserved, and warning toast surfaced.
  - Click Dark appearance button → assert `useEditorStore.getState().theme === "dark"`.

- [ ] **Step 2: Run new settings test to confirm failure**

Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/components/settings/__tests__/GeneralSettings.test.tsx`
Expected: FAIL (module not found / no `"general"` tab).

- [ ] **Step 3: Create `GeneralSettings.tsx` and update `SettingsModal.tsx`, `LlmSettings.tsx`, `McpSettings.tsx`**

- `GeneralSettings.tsx`: clean Apple Preferences grouped rows (`rounded-xl border border-[var(--mn-border)] bg-[var(--mn-elevated)]/50`):
  - **Appearance**: Apple segmented control (`Light` / `Dark`).
  - **Navigation Tabs**: clear title + 1-line description ("Show open pages as tabs in the top bar. When off, clicking a page replaces the current view with Notion-style breadcrumbs.") + Apple pill toggle switch (`role="switch"`, `aria-label="Navigation Tabs"`, `aria-checked={tabsEnabled}`). Turning OFF invokes `await useVaultStore.getState().collapseTabsToActive()` and surfaces a subtle warning toast if `keptBlockedCount > 0`.
- `SettingsModal.tsx`: update `SettingsTabId = "general" | "llm" | "mcp"`, add `General` tab first in the segmented tab strip, apply frosted glass modal backdrop (`bg-black/25 backdrop-blur-xs`) and Apple Editorial elevation (`shadow-[var(--mn-shadow-lg)]`). Keep `initialTab` prop defaulting to `"llm"` for existing callers/tests while `Sidebar` footer & `Ctrl+,` open `"general"` and AI Panel's Settings button opens `"llm"`.
- Polish `LlmSettings.tsx` and `McpSettings.tsx` with consistent `--mn-*` surface tokens, hairline borders, and Apple Blue primary buttons & focus rings (zero functional changes; all existing `LlmSettings.test.tsx` and `McpSettings.test.tsx` selectors preserved).

- [ ] **Step 4: Redesign `WelcomeScreen.tsx`, `CommandPalette.tsx`, `OutlineBacklinksDrawer.tsx`, and `ConflictBanner.tsx`**

- `WelcomeScreen.tsx`: add transparent draggable `h-9` top bar with quiet theme toggle + `<WindowControls />`; remove heavy outer bordered card & solid icon badge; render airy centered `MyNotion` typographic wordmark, soft hairline action cards (`Open Existing Folder` / `Create New Vault`), and quiet hairline-separated `Recent Vaults` list.
- `CommandPalette.tsx`: frosted glass overlay (`bg-black/25 backdrop-blur-xs`) and Spotlight-inspired centered palette (`rounded-2xl bg-[var(--mn-glass)] backdrop-blur-md shadow-[var(--mn-shadow-lg)]`), refined search highlight (`bg-[var(--mn-accent-soft)] text-[var(--mn-accent)]`), zero emojis.
- `OutlineBacklinksDrawer.tsx`: calm recessed `bg-[var(--mn-sidebar)]`, clean segmented `Outline` / `Backlinks` switcher, display active note's quiet `words · chars` stat in the Outline header/footer, clean typographic indentation.
- `ConflictBanner.tsx`: refined soft Apple amber tinted banner with hairline divider and crisp rounded action buttons (preserving all accessible labels/roles for `ConflictBanner.test.tsx`).

- [ ] **Step 5: Run settings, workspace & App tests**

Run:
```powershell
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/components/settings/__tests__/ src/components/workspace/__tests__/ src/App.test.tsx
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck
```
Expected: All tests PASS, 0 errors.

- [ ] **Step 6: Commit**

```powershell
git add src/components/settings/ src/components/workspace/WelcomeScreen.tsx src/components/workspace/CommandPalette.tsx src/components/workspace/OutlineBacklinksDrawer.tsx src/components/workspace/ConflictBanner.tsx src/components/workspace/WorkspaceLayout.tsx src/App.test.tsx
git commit -m "feat(settings): add General tab with Navigation Tabs toggle and apply Apple Editorial styling to chrome"
```

---

### Task 6: Database Views & AI Assistant Panel Apple Editorial Redesign

**Files:**
- Modify: `src/components/database/types.ts`
- Modify: `src/components/database/DatabaseView.tsx`
- Modify: `src/components/database/TableView.tsx`
- Modify: `src/components/database/KanbanView.tsx`
- Modify: `src/components/database/FilterSortBar.tsx`
- Modify: `src/components/ai/AgentPanel.tsx`
- Modify: `src/components/ai/InlineAiPopover.tsx`
- Modify: `src/components/ai/ToolApprovalCard.tsx`
- Modify: `src/components/ai/ContextPicker.tsx`
- Modify: `src/components/ai/PromptPicker.tsx`

**Interfaces:**
- Consumes: Task 3's `--mn-*` tokens in `src/index.css`
- Produces: Zero-emoji, Apple Editorial styled Database views (Table + Kanban + FilterSortBar) and AI Assistant surfaces (AgentPanel, InlineAiPopover, ToolApprovalCard, ContextPicker, PromptPicker) preserving 100% of existing interactive roles & test contracts.

- [ ] **Step 1: Add/verify zero-emoji assertion in `src/components/database/__tests__/DatabaseView.test.tsx`**

Add a lightweight assertion in `DatabaseView.test.tsx` confirming that even when a row carries `icon: "🚀"`, neither `TableView` nor `KanbanView` renders decorative emoji icons beside the page title (pure typography!).

- [ ] **Step 2: Run database tests to confirm the new zero-emoji assertion fails**

Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/components/database/__tests__/DatabaseView.test.tsx`
Expected: FAIL (`row.icon` currently renders in TableView & KanbanView).

- [ ] **Step 3: Redesign Database components (`types.ts`, `DatabaseView.tsx`, `TableView.tsx`, `KanbanView.tsx`, `FilterSortBar.tsx`)**

- `types.ts`: soften `OPTION_COLOR_CLASSES` to refined Apple-tinted translucent pills (matching both Light and Dark mode without harsh saturated Tailwind badges).
- `TableView.tsx` & `KanbanView.tsx`: remove `row.icon` emoji rendering and redundant `FileText` row icons so page titles read with pure editorial clarity; apply open horizontal-hairline table borders (`border-b border-[var(--mn-border)]`, no vertical grid boxes) in `TableView`; use calm `bg-[var(--mn-sidebar)] rounded-xl` lane backgrounds with crisp `bg-[var(--mn-surface)] rounded-[10px] shadow-[var(--mn-shadow-sm)]` cards in `KanbanView`.
- `DatabaseView.tsx` & `FilterSortBar.tsx`: clean hairline toolbars, Apple segmented `Table / Board` switcher, unified `--mn-*` inputs and popovers.

- [ ] **Step 4: Redesign AI Assistant surfaces (`AgentPanel.tsx`, `InlineAiPopover.tsx`, `ToolApprovalCard.tsx`, `ContextPicker.tsx`, `PromptPicker.tsx`)**

- Migrate all surfaces onto `--mn-sidebar` / `--mn-surface` / `--mn-elevated` / `--mn-glass` / `--mn-border` / `--mn-accent` (Apple Blue citations, active pills, and send buttons instead of harsh purple/stone accents).
- Clean borderless header (`h-[38px]` aligned cleanly with top bar), quiet typographic message spacing, frosted-glass `InlineAiPopover`, `ContextPicker`, and `PromptPicker`, crisp hairline `ToolApprovalCard` diff blocks with subtle red/green semantic tints.

- [ ] **Step 5: Run Database & AI test suites**

Run:
```powershell
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/components/database/__tests__/ src/components/ai/__tests__/
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck
```
Expected: All Database & AI tests PASS, 0 errors.

- [ ] **Step 6: Commit**

```powershell
git add src/components/database/ src/components/ai/
git commit -m "feat(ui): apply Apple Editorial zero-emoji styling to Database views and AI Assistant"
```

---

### Task 7: Full Verification Suite & Standalone Release Build (`mynotion.exe`)

**Files:**
- No planned code edits unless verification surfaces a regression.

- [ ] **Step 1: Run complete Rust test & clippy suite**

Run:
```powershell
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```
Expected: All Rust tests pass (0 failed, 0 warnings), clippy exits 0.

- [ ] **Step 2: Run complete frontend Vitest, typecheck & production bundle**

Run:
```powershell
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" build
```
Expected: All Vitest files & tests pass with 0 failures and 0 React warnings, typecheck 0 errors, Vite production build succeeds.

- [ ] **Step 3: Audit zero stray emojis & zero hardcoded `bg-stone-` / `bg-white` in editor/workspace chrome**

Run a quick grep check across `src/components/` and `src-tauri/src/vault/fs.rs` (starter notes) to verify no decorative emojis or light-only hardcoded editor popovers were missed.

- [ ] **Step 4: Build standalone zero-console Windows Release executable**

Run:
```powershell
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" tauri build --no-bundle
```
Expected: Exits 0 with 0 warnings and produces `src-tauri\target\release\mynotion.exe`.
