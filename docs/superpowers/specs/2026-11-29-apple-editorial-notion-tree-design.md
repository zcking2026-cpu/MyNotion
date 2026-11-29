# MyNotion Redesign Spec: Apple Editorial UI & Notion Nested Page Tree

- **Date:** 2026-11-29
- **Status:** Approved (2026-11-29)
- **Scope:** Full-app visual & typographic redesign (Direction A: Apple Editorial), zero-emoji Markdown editor block redesign, unified 38px frameless top bar with configurable Tabs setting, and Notion-style nested page tree over local `.md` files.

---

## 1. Intent & Why

After using the compiled Release build of MyNotion, the user identified three core gaps between the current app and what they want to write in every day:

1. **Too much visual chrome compared to Notion:** The window currently stacks three top horizontal bars (Windows native titlebar + `TabBar` + `PageHeader` breadcrumbs/stats bar), repeats Search and Outline controls in multiple places, leaves `Add icon / Add cover` permanently visible, and renders an always-present `Properties (0)` row even on plain notes.
2. **Not Apple-like and too icon/emoji-heavy:** Warm beige fills (`#f7f6f3`), hard `1px` borders around buttons/toggles/callouts/columns, hardcoded dark code blocks in Light mode, hardcoded `bg-white`/`stone-*` editor popovers, and decorative emojis (page icons, callout icons, starter notes) make the app feel busy rather than quiet, typographic, and Apple-native.
3. **Obsidian folder-vs-file structure instead of Notion nested pages:** The sidebar currently forces a split between non-editable Folders (`New Folder`, folder icons) and leaf Notes (`FileText` icons). Users expect Notion's model where every sidebar entry is a **Page** that can be clicked to edit directly and can hold arbitrarily nested child sub-pages.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Apple Editorial visual language across the entire app:** Cool neutral surfaces (`#F5F5F7` sidebar + `#FFFFFF` writing canvas in Light; `#1C1C1E` + `#161618` in Dark), whisper-thin hairline dividers, Apple ink hierarchy (`#1D1D1F` / `#6E6E73` / `#86868B`), sparing Apple Blue (`#0071E3` / `#0A84FF`) active/link accents, and refined optical typography.
- **Zero-emoji, typography-first interface and Markdown editor:** Remove decorative emojis and redundant icons from the sidebar, top bar, page header, callouts, database cards, and starter vault notes. Establish structure purely through type scale, weight, whitespace, alignment, and subtle hairlines.
- **Unified single 38px frameless top bar:** Replace the native Windows titlebar + double header stack with one calm, draggable top bar (`decorations: false` in Tauri) combining breadcrumbs, contextual multi-tab switcher, minimal actions, and hairline window controls.
- **Notion-style nested Page tree on top of 100% pure local `.md` files:** Every node in the sidebar is an editable Page with expand/collapse disclosure (`▸`/`▾`), hover `+` to add a sub-page directly inside it, drag-and-drop nesting, and transactional rename/move/trash of parent pages together with their child sub-pages.
- **Complete Dark & Light coherence:** Eliminate all hardcoded `bg-white` / `stone-*` classes in editor blocks and popovers (`BubbleMenuBar`, `SlashMenu`, `DragHandleMenu`, `CodeBlockEnhanced`, `BookmarkNode`, `MermaidNode`, `DatabaseEmbedNode`) so every surface adapts cleanly to both themes.

### Non-Goals
- No cloud sync, user accounts, or proprietary binary/JSON page storage inside the Vault.
- No auto-injected sub-page directory listing inside parent page bodies (the user explicitly chose **keep parent page body pure Markdown / 保持干净**, navigating via sidebar tree and top breadcrumbs only).
- No removal of existing core capabilities (Tiptap rich blocks, Wikilinks, Frontmatter Properties, Folder & Embedded Table/Kanban Database views, Split Pane, Outline/Backlinks, Command Palette, Inline AI, Vault Agent, MCP client).

### Anti-Goals (Must Never Happen)
- **Never pollute the Vault folder** with hidden metadata files, `.json` trees, or sidecar configs — only clean `.md` files and `assets/`.
- **Never write to disk on read-only page open** (including clicking a legacy external folder that has no companion `.md` yet).
- **Never destroy existing `icon:` YAML frontmatter** when editing notes that came from an external vault (preserve unknown/hidden frontmatter keys non-destructively on save).
- **Never re-introduce emojis** into default UI chrome, callouts, or starter notes.
- **Never break window usability on Windows:** Custom frameless window controls must reliably support drag-to-move, double-click titlebar to maximize/restore, edge resize, minimize, maximize/restore, and close (with flush-on-close preserved).

---

## 3. Constraints & Technical Invariants

- **Stack:** Existing Tauri v2 (Rust) + React 19 + TypeScript + Tailwind CSS v4 + Tiptap v3 + Zustand. No new heavy UI libraries.
- **Security & Runtime Invariants:** Preserve dynamic `assetProtocol` vault scoping, Vault sandbox path checks, `CREATE_NO_WINDOW` on Windows stdio MCP processes, `windows_subsystem = "windows"` in Release builds, and cover/asset sanitization.
- **Testing & Build Gate:** All Rust tests (`cargo test`), `cargo clippy --all-targets -- -D warnings`, Vitest suite (`pnpm test`), `pnpm typecheck`, `pnpm build`, and standalone Release build (`pnpm tauri build --no-bundle` producing `src-tauri/target/release/mynotion.exe`) must pass cleanly with zero warnings.

---

## 4. Approaches Considered

### 4.1 Visual & Markdown Design Approaches (User Selected **A**)

| Approach | Summary | Trade-offs |
|---|---|---|
| **A. Apple Editorial (Selected)** | Unified 38px frameless single top bar, cool `#F5F5F7` borderless sidebar + `#FFFFFF` writing canvas, zero emojis, hairline accent callouts, borderless toggles, Light/Dark adaptive code blocks, horizontal-rule editorial tables, hover-reveal metadata. | Balances Notion-grade minimalism with clear spatial anchors for Split Pane, Database views, Outline, and AI Assistant. Requires custom frameless Tauri window chrome. |
| **B. Pure Paper (iA Writer / Bear)** | Micro-warm paper tint, auto-fading borderless top bar, single-line inline metadata, zero filled surfaces inside Markdown blocks. | Maximum literary immersion, but makes multi-tab switching, complex block boundaries, and database/AI workflows feel overly faint. |
| **C. macOS Sequoia Layered** | Recessed cool window shell framing an elevated rounded pure-white document card, vibrant Apple Blue active pills, segmented top controls, subtle card containers for structured blocks. | Strong native macOS desktop feel for heavy multi-pane workflows, but heavier visual framing than Notion-level minimalism. |

### 4.2 Notion Nested Page Storage Approaches (One Sensible Way: Companion Directory)

| Approach | On-Disk Layout | Trade-offs |
|---|---|---|
| **Companion Directory (`Page.md` + `Page/`) — Selected** | Leaf page is `Architecture.md`. Adding a child creates `Architecture/Storage & Sync.md`. Sidebar merges sibling `<stem>.md` + `<stem>/` into one `PageTreeNode`. | Parent `.md` never moves when gaining its first child; relative `../assets/...` links and `[[Architecture]]` wikilinks never break; every file in Explorer/Git retains a readable name. Requires coordinated subtree move/rename/trash when a parent has children. |
| **Page Bundle (`Page/index.md`) — Rejected** | Every parent page lives at `Architecture/index.md`. | Adding a first child forces relocating `Architecture.md` -> `Architecture/index.md` (breaking relative image depth & wikilink stems), and pollutes Git/Explorer with dozens of identically named `index.md` files. |

---

## 5. Detailed Design

### 5.1 Design System Tokens & Typography (`src/index.css`)

Define clean semantic tokens under `:root` (Light) and `[data-theme="dark"]` (Dark):

| Token | Light Mode | Dark Mode | Usage |
|---|---|---|---|
| `--mn-bg` | `#ffffff` | `#161618` | Primary writing canvas |
| `--mn-sidebar` | `#f5f5f7` | `#1c1c1e` | Sidebar & recessed drawers |
| `--mn-surface` | `#ffffff` | `#222225` | Popovers, modals, elevated cards |
| `--mn-elevated` | `#f5f5f7` | `#1f1f22` | Code blocks, callout wash, tag pills, inputs |
| `--mn-hover` | `rgba(0, 0, 0, 0.045)` | `rgba(255, 255, 255, 0.06)` | Borderless hover state |
| `--mn-active` | `rgba(0, 0, 0, 0.075)` | `rgba(255, 255, 255, 0.10)` | Active sidebar item / active tab |
| `--mn-border` | `rgba(0, 0, 0, 0.07)` | `rgba(255, 255, 255, 0.09)` | Hairline dividers & subtle borders |
| `--mn-border-strong` | `rgba(0, 0, 0, 0.13)` | `rgba(255, 255, 255, 0.16)` | Focused inputs, floating popover outlines |
| `--mn-text` | `#1d1d1f` | `#f5f5f7` | Primary ink |
| `--mn-text-secondary` | `#424245` | `#c7c7cc` | Secondary body / callout body |
| `--mn-muted` | `#86868b` | `#8e8e93` | Labels, placeholders, timestamps, chevrons |
| `--mn-accent` | `#0071e3` | `#0a84ff` | Sparing Apple Blue accent (links, active AI, focus ring, primary CTA) |
| `--mn-accent-soft` | `rgba(0, 113, 227, 0.10)` | `rgba(10, 132, 255, 0.16)` | Tinted pill/highlight background |
| `--mn-accent-fg` | `#ffffff` | `#ffffff` | Text on solid accent button |
| `--mn-glass` | `rgba(255, 255, 255, 0.86)` | `rgba(34, 34, 37, 0.86)` | Translucent floating menus/modals (`backdrop-filter: blur(18px)`) |
| `--mn-shadow-sm` | `0 1px 2px rgba(0,0,0,0.05)` | `0 1px 2px rgba(0,0,0,0.35)` | Subtle control elevation |
| `--mn-shadow-lg` | `0 12px 36px rgba(0,0,0,0.12), 0 0 0 1px rgba(0,0,0,0.06)` | `0 16px 44px rgba(0,0,0,0.55), 0 0 0 1px rgba(255,255,255,0.08)` | Popovers, command palette, modals |

**Typography System:**
- UI & Body stack: `"SF Pro Text", "SF Pro Display", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Segoe UI", system-ui, sans-serif`.
- Mono stack: `"SF Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`.
- Page Title: `2rem` (`32px`), weight `700`, tracking `-0.032em`, line-height `1.2`.
- Editor Prose: `0.95rem` (`15.2px`), line-height `1.78`, standard reading container `max-w-[680px]` centered with generous horizontal padding (`px-8 sm:px-14`), generous top/bottom canvas breathing room (`pt-10 pb-28`).
- Headings inside Markdown:
  - `H1`: `1.65rem`, weight `700`, tracking `-0.026em`, `mt-7 mb-2`.
  - `H2`: `1.28rem`, weight `600`, tracking `-0.02em`, `mt-6 mb-1.5`.
  - `H3`: `1.06rem`, weight `600`, tracking `-0.012em`, `mt-4 mb-1`.
- Custom ultra-thin Apple-style scrollbars (`6px` transparent track, subtle thumb appearing cleanly on scroll/hover).

---

### 5.2 Unified 38px Frameless Window & Top Bar

- **Tauri Window Config (`src-tauri/tauri.conf.json` & `src-tauri/capabilities/default.json`):**
  - Set `"decorations": false` on the `"main"` window in `tauri.conf.json` (keeping `"resizable": true` default).
  - Add Tauri v2 window permissions to `src-tauri/capabilities/default.json`:
    - `"core:window:allow-minimize"`
    - `"core:window:allow-toggle-maximize"`
    - `"core:window:allow-close"`
    - `"core:window:allow-start-dragging"`
    - `"core:window:allow-is-maximized"`
  - Add safe wrappers in `src/lib/tauri.ts` (`minimizeWindow`, `toggleMaximizeWindow`, `closeWindow`, `isWindowMaximized`, `startWindowDragging`) that no-op cleanly outside Tauri runtime (Vitest/jsdom/browser).
- **Unified Top Bar (`TabBar.tsx`, `h-[38px]`):**
  - Acts as the single top bar for the entire window (`data-tauri-drag-region` on empty header space; interactive buttons stop propagation / omit drag attribute; double-clicking the drag region calls `toggleMaximizeWindow`).
  - **When on WelcomeScreen:** Renders an ultra-minimal transparent draggable top strip (`h-9`) with only the hairline theme toggle + window controls on the top right (zero borders or chrome).
  - **Configurable Tabs Mode (`tabsEnabled` in `editorStore`, persisted via `global.sqlite` key `"ui.tabs_enabled"`, default `false`):**
    - Controlled from a new **General** section in `SettingsModal` (alongside `AI Models` and `MCP Servers`), with an Apple-style toggle switch for **Navigation Tabs** plus an Appearance (Light / Dark) selector.
    - **When Tabs are OFF (default — Notion Pure Single-Page Mode):**
      - Clicking any page in the Sidebar, Command Palette, wikilink, or breadcrumb **replaces the active primary pane tab** (after flushing dirty edits on the previous page; if the current tab has an unresolved conflict or `deletedOnDisk`, refuses silent replacement with a toast warning).
      - Left side of the 38px top bar displays pure clickable typographic breadcrumbs (`Architecture / Storage & Sync` — NEVER raw `.md` extensions) plus a whisper-quiet save status (`Saved` / `Saving...` / `Unsaved` / `Conflict`).
      - Split Pane (`Ctrl+\` or `Open in Split`) still works cleanly side-by-side without enabling top tabs.
    - **When Tabs are ON (Multi-Tab Mode):**
      - Clicking a page appends a tab (or activates it if already open) in the 38px top bar as compact, borderless pill tabs (`h-[26px]`, active tab uses `bg-[var(--mn-active)]`, close `×` on hover, middle-click closes), with a compact clickable ancestor breadcrumb shown right beside the tab strip when viewing a nested page — still strictly **one 38px bar total**.
    - **Toggling Tabs from ON → OFF cleanly:** Flushes clean dirty background tabs and collapses `openTabs` down to the active tab (plus `splitTabId` if split pane is open); any background tab with an unresolved conflict or `deletedOnDisk` is preserved safely (not silently discarded) with a toast notice.
  - **Left side (Workspace):**
    - Sidebar expand button (only when sidebar is collapsed), followed by either pure breadcrumbs (Tabs OFF) or pill tabs + compact breadcrumb (Tabs ON).
  - **Right side (Workspace):**
    - Minimal, borderless text/icon actions (`Split`, `Outline`, `Assistant` in subtle `--mn-accent` when active) — **no duplicate Search button** (Search lives in Sidebar + `Ctrl+K`), **no duplicate Outline button** (removed from `PageHeader`).
    - When `isTauriRuntime()` is true, separated by a subtle vertical hairline: three minimal hairline Windows window controls (`Minimize`, `Maximize/Restore`, `Close` with soft red hover only on Close).
  - **Remove the old PageHeader top utility bar completely** (no second horizontal bar below `TabBar`). Word/character count moves cleanly to the Outline drawer header so the writing canvas stays completely unobstructed.

---

### 5.3 Notion Nested Page Tree (`src/lib/pageTree.ts`, `Sidebar.tsx`, `vaultStore.ts`, Rust Backend)

#### 5.3.1 On-Disk Companion Directory Mapping & Tree Projection
- Keep `VaultTreeNode` Rust IPC unchanged for full backward compatibility.
- Add `src/lib/pageTree.ts` with pure, unit-tested helpers:
  - `buildPageTree(tree: VaultTreeNode[], catalogMap): PageTreeNode[]`:
    - At every directory level, collect `.md` notes (keyed by lowercase stem) and subdirectories (keyed by lowercase directory name).
    - Pair any `<Stem>.md` with its sibling `<Stem>/` directory into a single `PageTreeNode`:
      - `noteRelPath`: e.g. `"Architecture.md"` (or `null` if only an external plain folder `Docs/` exists with no companion `.md`).
      - `childDirRel`: e.g. `"Architecture"` (exact folder relPath if companion dir exists, otherwise derived from `noteRelPath` without `.md`).
      - `hasCompanionDir`: `boolean`.
      - `slug`: exact stem/folder name.
      - `title`: catalog frontmatter/H1 title if `noteRelPath` exists, else `slug`.
      - `children`: recursively built from the companion directory's `children`.
    - Sort all sibling `PageTreeNode`s uniformly by display `title` (case-insensitive, then `slug`) — **no "folders first, files second" Obsidian split**.
  - `getPageAncestors(relPath: string, tree: PageTreeNode[]): PageTreeNode[]`: resolves clean breadcrumb segments (display titles + clickable `noteRelPath` / `childDirRel`).
  - `isReservedAssetsChildDir(dirRel: string): boolean`: returns `true` if the top-level directory segment equals `"assets"` (case-insensitive), blocking sub-page creation or moves into Vault-root `assets/`.
  - `isDescendantPath(ancestorDirRel: string, candidateDirRel: string): boolean`: prevents dragging a page into itself or any of its descendants.

#### 5.3.2 Virtual Parent Tabs for Legacy External Plain Folders
- If an external Vault contains a plain folder `Docs/` with no `Docs.md`, `Docs` appears normally in the sidebar as an expandable `PageTreeNode` (`noteRelPath: null`, `hasCompanionDir: true`, `childDirRel: "Docs"`).
- Clicking `Docs` opens a lightweight **virtual draft tab** in `vaultStore` (`OpenNoteTab` gains optional `isVirtual?: boolean`, `relPath: "Docs.md"`, `title: "Docs"`, `content: ""`, `isDirty: false`, `diskHash: ""`).
- **Zero disk writes occur on open.**
- As soon as the user types a title or content (triggering `markTabDirty`), the normal debounced autosave or `Ctrl+S` calls `writeNoteFile("Docs.md", content)`, atomically creating `Docs.md` on disk, clearing `isVirtual: false`, indexing it, and refreshing the tree seamlessly!
- If the user closes a clean virtual tab without editing, nothing was ever written to disk.

#### 5.3.3 Transactional Subtree Move/Rename, Title Sync & Trash (Rust + Store)
- **Rust guard in `VaultFs::allocate_unique_note_path`:** Reject creating notes when the first path segment of `dir_rel` equals `"assets"` (case-insensitive) with `VaultError::InvalidPath("cannot create notes inside Vault-root assets directory")`.
- **Rename & `frontmatter.title` Sync Policy (User Approved):**
  - **Sidebar `Rename`** updates **both** the on-disk filename/companion directory AND YAML `frontmatter.title`:
    - Sanitize the new name into a safe filesystem slug (`sanitize_filename`) for `<slug>.md` and companion `<slug>/` directory.
    - When `from_note_rel` exists on disk, atomically patch its YAML `frontmatter.title` to the exact user-entered name (preserving all other frontmatter fields) alongside the move/rename so the sidebar, top bar, breadcrumbs, page header, and on-disk path stay 100% consistent.
    - When renaming an unmaterialized legacy external plain folder (`from_note_rel: None`, `from_dir_rel: Some("Docs")`), rename ONLY the directory and its descendants — do NOT create a `.md` file!
  - **`PageHeader` title editing** remains lightweight and updates ONLY `frontmatter.title` (never triggering filesystem moves or vault-wide link rewrites on every keystroke/blur).
- **New Rust command `move_page_subtree`** (in `src-tauri/src/vault/mover.rs` & exposed in `src-tauri/src/lib.rs`, plus wrapper in `src/lib/tauri.ts`):
  - Input: `{ from_note_rel: Option<String>, from_dir_rel: Option<String>, to_note_rel: Option<String>, to_dir_rel: Option<String>, new_title: Option<String> }`.
  - Validates sandbox safety, rejects root `assets/` destination, rejects moving `from_dir_rel` into itself or a descendant (`to_dir_rel == from_dir_rel || to_dir_rel.starts_with(from_dir_rel + "/")`), and checks destination collisions (allowing case-only renames on case-insensitive filesystems like Windows NTFS).
  - Collects all Markdown notes to move: `from_note_rel` (if present) + every descendant `.md` under `from_dir_rel` (if present), paired with their destination paths (`to_note_rel` + corresponding paths under `to_dir_rel`).
  - Plans and atomically applies all note moves while:
    1. Patching `frontmatter.title` on the moved root note when `new_title` is provided (via existing YAML frontmatter patcher).
    2. Rewriting relative `assets/` links inside every moved note when nesting depth changes.
    3. Rewriting incoming `[[wikilinks]]` across the entire Vault (both from outside notes AND between sibling/parent/child notes moving together in the same subtree!).
  - If `from_dir_rel` contained non-Markdown files/empty subdirs, moves remaining non-hidden entries to `to_dir_rel` (or cleans up empty source directories) so nothing is stranded or lost.
  - Migrates matching AppData `folder_views` schema keys in `vault.sqlite` (`from_dir_rel` and any `from_dir_rel/...` prefixes -> `to_dir_rel` prefixes).
  - Suppresses watcher self-write echoes and updates SQLite index (re-indexing new paths and removing old paths).
  - Returns a `PageSubtreeMoveReceipt { moved_notes: Vec<{ from_rel, to_rel, receipt }> }` so `vaultStore` updates all open tabs, favorites, active/split tab paths, and folder view keys atomically!
- **[Our Call] AI Vault Tools Scope:** Built-in AI Vault Agent tools (`move_or_rename_note`, `delete_note`) and `AiSnapshot` undo remain single-file operations in this release (keeping subtree-aware AI snapshots as a dedicated follow-up so the AI undo engine stays stable and focused).
- **[Our Call] Embedded Database Block `source:` Scope:** `move_page_subtree` rewrites relative `assets/` links, incoming `[[wikilinks]]`, and migrates AppData `folder_views` keys, but intentionally does NOT scan or rewrite fenced ```` ```database ```` YAML code blocks inside Markdown files (preserving `mover.rs`'s rule of never mutating fenced code blocks). Starter Vault's `Projects.md` uses `source: "."` so it stays resilient under renames.
- **Trash Parent Page with Children (`vaultStore.deletePageNode`):**
  - If a page has `hasCompanionDir && children.length > 0`, confirmation prompt clearly displays `"Move \"<Title>\" and N sub-pages to Trash?"`.
  - On confirm: flushes/closes affected open tabs cleanly, calls `deleteVaultEntry` on `noteRelPath` (if present) AND `childDirRel` (if `hasCompanionDir`), removes matching favorites, and refreshes the tree/catalog.
  - Note: For a leaf page with no companion dir, delegates to existing single-entry `deleteEntry(noteRelPath)`.

#### 5.3.4 Sidebar UI (`Sidebar.tsx`)
- Width `240px`, background `var(--mn-sidebar)`, right hairline `border-r border-[var(--mn-border)]`, zero internal horizontal borders except subtle bottom footer hairline.
- **No "New Folder" button, no folder/file icons, zero emojis!**
- **Top Vault Switcher (`h-[38px]` aligned with unified top bar, draggable empty space):** Clean Vault name (`font-semibold text-[13px] tracking-[-0.015em]`) + subtle chevron on hover to open frosted-glass Vault Switcher popover + sidebar collapse icon on hover.
- **Quiet Quick Rows (borderless, no boxed outlines):**
  - `Search` (with subtle `Ctrl K` mono hint on right)
  - `New Page` (with subtle `+` on right)
- **Favorites section** (only shown when `favorites.length > 0`): crisp uppercase 10px muted label `FAVORITES` + pure-text page rows.
- **Pages section:**
  - Header row: `PAGES` label on left + hover-revealed subtle `Table · Board` database view links for Vault root on right.
  - Each `PageTreeNode` row (`h-[29px]`, `rounded-[7px]`, indentation `depth * 14 + 6` px):
    - Left: `16px` disclosure button (`▸` / `▾`, crisp thin chevron — muted when `children.length > 0`, faint `opacity-25` on leaf hover so structure feels consistent like Notion).
    - Middle: pure page title text (`truncate`, `text-[13px]`), subtle blue dot if unsaved (`isDirty`).
    - Right (hover-revealed only, `opacity-0 group-hover:opacity-100 focus-within:opacity-100`):
      - `+` button (`aria-label="Add sub-page to <title>"`) -> opens clean inline title input indented directly beneath that parent row to create a child page inside `node.childDirRel`!
      - `···` button (`aria-label="Page actions for <title>"`) -> opens compact frosted-glass context menu containing:
        - `Table view` / `Board view` (when `hasCompanionDir` or to inspect sub-pages)
        - `Add to Favorites` / `Remove from Favorites`
        - `Open in Split`
        - `Rename` (inline rename input, synced via `movePageSubtree` if it has children or `renameOrMoveEntry` if leaf)
        - `Move to Trash` (inline confirmation)
  - **Drag-and-drop nesting:**
    - Dragging any page row onto another page row highlights the target with a soft Apple Blue hairline ring (`ring-1 ring-[var(--mn-accent)] bg-[var(--mn-accent-soft)]`); dropping nests the dragged page inside `target.childDirRel` (calling `movePageSubtree` if dragged page has children, else `renameOrMoveEntry`).
    - Dragging a nested page onto the `Pages` root dropzone un-nests it to Vault root.
- **Footer:** Ultra-quiet hairline-separated bottom bar with `Appearance` (Light/Dark toggle) and `Settings`.

---

### 5.4 Page Header & Hover-Reveal Properties (`PageHeader.tsx`, `PropertiesBar.tsx`)

- **Zero second header bar:** Remove the entire breadcrumbs/stats/outline utility bar from `PageHeader.tsx`.
- **Cover Banner (when present):** Full-bleed `h-44` banner with refined Apple-curated subtle gradients (`Mist`, `Dusk`, `Ocean`, `Sage`, `Slate`, `Rose`) alongside URL/local upload; `Change cover` / `Remove` pill buttons use frosted glass and appear only on cover hover.
- **Hover-Reveal Page Actions (above Title):**
  - Strictly `opacity-0 group-hover:opacity-100 focus-within:opacity-100` (completely invisible at rest!).
  - Contains three quiet text-only buttons (no emojis, no `Add icon` emoji picker):
    - `Add cover` / `Change cover`
    - `Add property` (opens the add-property form in `PropertiesBar`)
    - `Full width` / `Standard width`
- **Page Title:** Pure `32px` bold input (`tracking-[-0.032em]`), zero emoji icon box beside it. Existing `icon:` YAML frontmatter on external files is untouched on save.
- **Properties (`PropertiesBar.tsx`):**
  - **Hidden completely when `propertyEntries.length === 0 && !adding`** — zero vertical space wasted between title and prose!
  - Triggered via hover `Add property` (via a lightweight callback/prop from `PageHeader` or shared pane state) when empty.
  - When properties exist, renders a clean, borderless 2-column typographic definition grid (`grid-cols-[100px_1fr]`, muted `12px` keys on left, crisp borderless editable values / soft tinted pills on right, subtle delete action on row hover, hairline bottom divider separating metadata from prose, plus a quiet `+ Add property` text link on hover at the bottom of the grid).
  - Can still be collapsed/expanded via a quiet subtle toggle when properties exist.

---

### 5.5 Markdown Editor Content & Block Redesign

Every editor component migrates off hardcoded `bg-white` / `stone-*` classes onto `--mn-*` CSS variables and Apple Editorial styling:

1. **Prose & Lists (`src/index.css`):**
   - Clean `1.78` line-height, comfortable `0.65rem` paragraph rhythm, subtle `#0071E3` / `#0A84FF` text links & wikilinks with whisper-thin underline (`text-underline-offset: 3px`, no heavy grey pill background behind wikilinks!).
   - Blockquotes: `2px solid var(--mn-border-strong)`, muted secondary ink, generous left padding (`1rem`), no background fill.
   - Task lists: clean Apple-style rounded checkboxes (`accent-color: var(--mn-accent)`), subtle muted strikethrough on checked items.
   - Inline code: subtle `--mn-elevated` pill (`border-radius: 5px`, `padding: 0.12em 0.4em`, `font-size: 0.86em`).
   - Horizontal rule (`<hr>`): single `1px solid var(--mn-border)` with generous vertical margin (`my-6`).
   - Heading fold toggle (`HeadingFold.ts`): completely invisible (`opacity-0`) until heading hover (or when folded), crisp minimal vector chevron.

2. **Callout (`CalloutNode.ts` & `src/index.css`):**
   - **Zero emojis!** Remove `ℹ️ 💡 ⚠️ 🚨 📝` completely from both the DOM and `<select>` option labels (`Info`, `Tip`, `Warning`, `Danger`, `Note`).
   - Layout: `border-left: 2.5px solid <variant-accent>`, soft neutral wash (`background: var(--mn-elevated)` — subtle tint for `warning`/`danger` only), `border-radius: 0 8px 8px 0`, zero outer 4-sided border!
   - Header: Compact inline uppercase typographic variant selector (`font-size: 10.5px`, `font-weight: 600`, `letter-spacing: 0.08em`, `text-transform: uppercase`, borderless transparent `<select aria-label="Callout type">` styled cleanly so clicking it switches tone seamlessly while preserving accessibility & tests!) followed by an optional borderless title input (`placeholder` only visible on focus/hover so untitled callouts stay spotless!).
   - Variant left-bar accent colors (Apple semantic palette):
     - `info`: Apple Blue (`#0071e3` / `#0a84ff`)
     - `tip`: Apple Green (`#248a3d` / `#30d158`)
     - `warning`: Apple Orange (`#b25000` / `#ff9f0a`)
     - `danger`: Apple Red (`#d70015` / `#ff453a`)
     - `note`: Neutral Muted (`#86868b` / `#98989d`)

3. **Toggle (`ToggleNode.ts` & `src/index.css`):**
   - **Zero outer border box and zero background fill.**
   - Crisp subtle disclosure button (`▸` / `▾` clean vector SVG or refined small glyph, rotated smoothly on open) + medium-weight borderless summary input.
   - Expanded content indented with a whisper-thin `1px solid var(--mn-border)` vertical guide rail on the left.

4. **Code Block (`CodeBlockEnhanced.tsx` & `src/index.css`):**
   - **Light & Dark adaptive!** Uses `bg-[var(--mn-elevated)]` + `text-[var(--mn-text)]` + `rounded-[10px]` + subtle hairline `border border-[var(--mn-border)]` (no harsh black box in Light mode!).
   - Dual-theme Xcode-inspired Lowlight syntax tokens in `src/index.css` (Light: crisp plum keywords, Apple blue functions, crimson strings, muted green/grey comments; Dark: Xcode Dark pink/cyan/coral tokens).
   - Quiet single-line top bar (`px-3.5 py-2`, no heavy dark header fill or bottom bar border): muted language select + optional filename on left; `Lines` and `Copy` buttons subtle (`opacity-50 group-hover:opacity-100`) on right.

5. **Columns (`ColumnsNode.ts` & `src/index.css`):**
   - Remove permanent `1px dashed` borders around `.mynotion-column`!
   - At rest: clean borderless editorial multi-column layout (`gap: 1.5rem`).
   - On hover/focus-within: whisper-thin `1px solid var(--mn-border)` column outline + subtle hover toolbar (`+ Column` / `- Column`).

6. **Tables (`src/index.css`):**
   - Swiss/Apple editorial style: horizontal hairlines ONLY (`border-bottom: 1px solid var(--mn-border)` on `th` and `td`; zero vertical gridlines and zero outer box border).
   - `th` uses subtle transparent background, `font-size: 0.78rem`, `font-weight: 600`, `color: var(--mn-muted)`.

7. **Floating Editor Menus & Media Blocks (`BubbleMenuBar.tsx`, `SlashMenu.tsx`, `DragHandleMenu.tsx`, `BookmarkNode.tsx`, `MermaidNode.tsx`, `MathNodes.ts`, `DatabaseEmbedNode.tsx`, `ImageEnhanced.tsx`):**
   - All floating popovers use frosted glass (`bg-[var(--mn-glass)] backdrop-blur-md border border-[var(--mn-border-strong)] rounded-xl shadow-[var(--mn-shadow-lg)]`) and semantic `--mn-*` text/hover tokens.
   - `SlashMenu`: compact clean typographic rows (remove bordered square icon boxes — render lightweight 14px muted icon + crisp title + muted description, highlighted with `bg-[var(--mn-hover)]`).
   - `BubbleMenuBar`: sleek floating dark/light adaptive pill bar with refined Apple Blue `Ask AI` action (instead of jarring purple), clean hairline dividers, full dark mode support.
   - `DragHandleMenu`: subtle left gutter `+` and grip handle matching `--mn-muted`, frosted-glass action menu.
   - `BookmarkNode`, `MermaidNode`, `MathNodes`, `DatabaseEmbedNode`: soft `rounded-[10px]`, `border-[var(--mn-border)]`, `bg-[var(--mn-elevated)]`/`var(--mn-surface)`, subtle hover controls, zero `stone-*` hardcodes.

---

### 5.6 Whole-App Chrome Consistency & Starter Vault

- **Welcome Screen (`WelcomeScreen.tsx`):**
  - Generous airy whitespace on `var(--mn-bg)`, centered typographic wordmark (`MyNotion`, refined subtitle, zero boxed logo badge or heavy bordered card container).
  - Clean minimal two-action row (`Open Existing Folder` / `Create New Vault`) with soft hairline cards (`rounded-xl`, smooth hover surface) and a quiet hairline-separated `Recent Vaults` list below.
- **Database Views (`DatabaseView.tsx`, `TableView.tsx`, `KanbanView.tsx`, `FilterSortBar.tsx`, `types.ts`):**
  - Remove decorative emojis from table rows and Kanban cards (render pure page titles!).
  - Refined muted Apple-tinted status/tag pills in `OPTION_COLOR_CLASSES` (softer opacity, zero harsh saturated Tailwind badges).
  - Open horizontal-rule `TableView` and clean borderless lane columns (`bg-[var(--mn-sidebar)] rounded-xl`) with elevated crisp cards in `KanbanView`.
- **AI Panel, Inline AI, Command Palette, Outline Drawer, Settings Modal (`AgentPanel.tsx`, `InlineAiPopover.tsx`, `ToolApprovalCard.tsx`, `CommandPalette.tsx`, `OutlineBacklinksDrawer.tsx`, `SettingsModal.tsx`, `LlmSettings.tsx`, `McpSettings.tsx`, `ConflictBanner.tsx`):**
  - Migrate onto the unified `--mn-*` palette, hairline dividers, frosted glass backdrops for modals/palettes (`bg-black/25 backdrop-blur-xs`), Apple Blue focus rings & primary CTAs, softened typography (`text-[13px]`), and consistent `10px`/`12px` radii.
  - Add a **General** tab in `SettingsModal` (`General` | `AI Models` | `MCP Servers`) with an Apple-style Appearance selector (Light / Dark) and a **Navigation Tabs** toggle switch (`ui.tabs_enabled`, persisted in `global.sqlite`, default OFF for pure Notion breadcrumb navigation).
  - Move active-note word/character count quietly into the Outline drawer header (non-intrusive, still accessible).
- **Starter Vault (`src-tauri/src/vault/fs.rs`):**
  - Replace the 3 emoji-laden starter notes with a clean, **zero-emoji nested starter vault** showcasing both Apple Editorial Markdown blocks AND Notion nested pages:
    - `Welcome.md` (overview, emoji-free `[!tip]` callout, toggle block, two-column checklist + TypeScript code block, Mermaid diagram — NO `icon:` emoji, NO redundant `# Welcome` H1)
    - `Welcome/Quick Start.md` (sub-page demonstrating nested pages, slash commands, AI & wikilinks)
    - `Architecture.md` (parent page)
    - `Architecture/Storage & Sync.md` (sub-page with editorial Markdown table, display KaTeX math, Rust code block)
    - `Projects.md` (parent page with embedded `database` view querying `source: "."`)
    - `Projects/Q4 Release.md` (sub-page with `status`, `priority`, `tags` frontmatter so the embedded Table/Kanban view works immediately!)

---

### 5.7 Accessibility, Test Compatibility & Verification

- Preserve accessible `aria-label`s, roles (`tab`, `tablist`, `dialog`, `listbox`, `menu`, `alert`, `status`), and keyboard shortcuts (`Ctrl+K`, `Ctrl+S`, `Ctrl+\`, `Ctrl+,`, `Escape`).
- Update existing tests whose assertions depended on old Obsidian folder-only sidebar buttons (`New Folder`, folder-vs-file icons), old starter vault filenames (`Welcome to MyNotion.md` -> `Welcome.md`), or always-visible `Properties (0)` / `Add icon` chrome, while keeping 100% behavioral test coverage.
- Add dedicated new unit & component tests:
  - Rust: `test_allocate_unique_note_path_blocks_root_assets`, `test_move_page_subtree_moves_parent_and_children_with_wikilink_and_asset_rewrites`, `test_move_page_subtree_blocks_cycle_and_root_assets`, `test_starter_vault_creates_nested_emoji_free_pages`.
  - Frontend: `src/lib/__tests__/pageTree.test.ts` (companion pairing, case-insensitive match, uniform sort, cycle detection, reserved `assets` guard, breadcrumb resolution), virtual parent tab zero-write-on-open & lazy-materialize-on-edit test, `tabsEnabled` setting toggle & single-page replacement vs multi-tab mode tests (including safe conflict preservation when turning tabs OFF), hover-reveal empty properties test, emoji-free Callout test, and unified single top bar / nested sidebar create-subpage & drag-to-nest tests.

---

## 6. What's Left to the Builder

- Exact Tailwind utility class composition and micro-animation timings (`120ms–180ms ease`), provided they strictly adhere to the `--mn-*` tokens and Apple Editorial visual direction above.
- Internal helper decomposition inside `src-tauri/src/vault/mover.rs` for batching parent + descendant note rewrites inside `move_page_subtree`.
- Exact hover-menu positioning/click-outside dismissal mechanics for the Sidebar `···` page actions popover and Callout inline tone selector.
- Adapting existing Vitest/Rust test fixtures to the refreshed nested starter vault and Notion page tree sidebar while adding the new coverage listed in §5.7.
