# MyNotion

A local-first desktop Markdown workspace and standalone `.md` editor built with **Tauri v2**, **Rust**, **React 19**, **TypeScript**, **Tailwind CSS v4**, and **Tiptap v3**.

> 本地优先的桌面端 Markdown 知识库与独立 `.md` 编辑器：既可像 Notion 一样以本地文件夹作为 Vault 管理多级页面、嵌入式表格/看板数据库与 AI 助手，也支持零 Vault 直接打开、拖放、右键「打开方式」及设为 Windows 默认 `.md` 编辑器，并提供 `Visual | Split | Source` 三模式实时渲染编辑体验。

---

## Key Features

### 1. Local Vault & Standalone `.md` / `.markdown` File Support
- **Plain-File Local Vaults**: Notes live as standard `.md` files with optional YAML frontmatter, local `assets/` media, nested page trees, full-text SQLite FTS5 indexing, backlinks, and per-note version history.
- **Zero-Vault Standalone Mode**: Open external `.md` / `.markdown` files directly without opening or creating a Vault (`Ctrl+O`, Welcome Screen, Sidebar **Open Files**, or Explorer drag-and-drop).
- **Windows File Associations & Single-Instance Intake**:
  - Packaged `bundle.fileAssociations` for `.md` and `.markdown`.
  - Per-user HKCU registration/unregistration in **Settings → General → Markdown File Association** (no administrator privileges required), plus a shortcut to Windows **Default Apps** to set MyNotion as your default `.md` editor.
  - Single-instance forwarding (`tauri-plugin-single-instance`) focuses the existing window and opens newly double-clicked or right-clicked files cleanly.
- **Atomic Saves with Conflict Detection & Draft Protection**:
  - Hash-verified atomic saves with conflict recovery (**Reload**, **Keep Mine**, **Restore**), disk file watching, and window-close / external-tab close guards to prevent silent draft loss.
  - Plain external Markdown files without YAML frontmatter (such as Git `README.md`) automatically hide page header and property chrome so no unwanted frontmatter is injected.
  - One-click **Import to Vault** copies a standalone file and its validated sibling relative images into the active Vault using collision-safe atomic publication.

### 2. Three-Mode Markdown Authoring (`Visual | Split | Source`)
- **Visual Mode (Live WYSIWYG)**:
  - Full H1–H6 heading parity across parser, serializer, hierarchical heading folding, and Outline drawer.
  - Live Markdown input rules (headings, task/bullet/ordered lists, blockquotes, horizontal rules, fenced code blocks, Mermaid diagrams, KaTeX math blocks, links/images with quoted titles and angle-bracket destinations, highlights, and GFM tables) plus parser-backed smart Markdown paste.
  - Rich blocks including Callouts, Toggles, Code blocks with syntax highlighting (`lowlight`), Mermaid diagrams, KaTeX math, Bookmarks, Images/Videos, and Columns.
- **Split Mode**: Responsive side-by-side raw Markdown source editor and strictly read-only debounced live preview (stacks automatically when the note pane narrows below `760px`), with synchronized scroll ratio and Outline navigation.
- **Source Mode**: Monospace raw Markdown editor with synchronized line-number gutter, lossless preservation of untouched BOM / CRLF / LF line endings, and keyboard shortcuts (`Tab` / `Shift+Tab`, `Ctrl+B`, `Ctrl+I`, `Ctrl+E`, `Ctrl+Shift+K`).

### 3. Embedded Databases & Folder Views
- Query notes by folder and YAML frontmatter properties into **Table** and **Kanban** views with filtering, sorting, grouping, inline property editing, drag-and-drop lane transitions, and embedded ```` ```database ```` blocks inside notes.

### 4. Built-In AI Workspace, In-Note AI & MCP Integration
- **Full-Canvas AI Workspace** (`Ctrl+Shift+I`, customizable; requires an open Vault): Multi-provider LLM support (OpenAI-compatible, Anthropic, Ollama) with OS keyring secret isolation, `@` note/MCP resource context, `/` prompt picker, citations, and approval-gated Vault tools with snapshot revert.
- **In-Note AI** (`Ctrl+J`, customizable; available in **Visual** mode): Discuss mode with clickable section anchors and inline red/green diff review with per-hunk accept/reject (works on both Vault notes and standalone external files).
- **MCP Client**: Supports `stdio` and HTTP/OAuth 2.1 MCP servers (Tools, Resources, and Prompts) with per-Vault approval policies.

---

## Architecture & Security Boundaries

- **Rust Backend (`src-tauri/`)**:
  - `src/vault/`: Vault filesystem sandbox (`fs.rs`), standalone opaque-ID external document grant registry (`external.rs`), Markdown/frontmatter parser (`parser.rs`), page subtree mover (`mover.rs`), HTML/Markdown exporter (`exporter.rs`), and file watcher (`watcher.rs`).
  - `src/index/`: Bundled SQLite + FTS5 metadata, backlinks, database queries, and note version snapshots (`db.rs`).
  - `src/os_assoc.rs`: Windows HKCU `.md` / `.markdown` ProgID and `OpenWithProgids` management.
  - `src/llm/`, `src/ai/`, `src/mcp/`, `src/secrets/`: Streaming LLM proxy, Vault/web tools with SSRF guards and undo snapshots, MCP transports, and keyring-backed secret storage.
- **Frontend (`src/`)**:
  - `src/lib/markdown/`: Bidirectional Markdown ↔ Tiptap JSON parser/serializer and YAML frontmatter utilities.
  - `src/components/editor/`: `NotionEditor`, `MarkdownSourceEditor`, `MarkdownLiveRules`, and custom Tiptap extensions.
  - `src/components/workspace/`, `database/`, `ai/`, `settings/`: Workspace panes, split views, Table/Kanban views, AI overlays, and settings modals.
  - `src/stores/`: Zustand state stores (`vaultStore`, `editorStore`, `aiStore`, `inNoteAiStore`, `mcpStore`).
- **Security Invariants**:
  - Vault operations enforce strict canonical path containment inside the active Vault root.
  - Standalone external files use opaque Rust-minted UUID grants (`external_id`), handle-bound parent directory verification, 10 MiB UTF-8 bounds, and single-file asset-protocol scoping — never broadening Vault sandboxes or allowing arbitrary path reads from the renderer. Closing a standalone tab revokes its document grant and evicts its frontend media cache, while previously authorized individual asset-protocol media permissions persist until process exit.

---

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `Ctrl+O` | Open standalone `.md` / `.markdown` file(s) |
| `Ctrl+S` | Save current file (and capture a manual version snapshot for Vault notes) |
| `Ctrl+Shift+M` | Cycle editor mode (`Visual` → `Split` → `Source`) |
| `Ctrl+K` | Open Command Palette |
| `Ctrl+\` | Toggle workspace dual-tab split pane |
| `Ctrl+,` | Open Settings |
| `Alt+Left` / `Alt+Right` | Navigate Back / Forward across notes and external files |
| `Ctrl+J` | Open In-Note AI in **Visual** mode (default, customizable in Settings; Vault notes and standalone files) |
| `Ctrl+Shift+I` | Open AI Workspace (default, customizable in Settings; requires an open Vault) |

---

## Windows `.md` Association Setup

1. Launch `mynotion.exe`. On a first/clean launch, choose **Open `.md` File** on the Welcome Screen (or open/create a Vault) to enter the workspace.
2. Press `Ctrl+,` (or click **Settings** in the Sidebar) and open **General → Markdown File Association (Windows)**.
3. Click **Register for `.md` & `.markdown`** (or **Update registration** if you moved the portable `mynotion.exe` to a new folder) so MyNotion appears in Windows Explorer's **Open with** menu for `.md` and `.markdown` files.
4. To set MyNotion as your default double-click editor, click **Open Default Apps**, search for `.md`, and select **MyNotion**.

---

## Development & Build

### Prerequisites
- **Node.js** `24.15.0+` (24.x LTS recommended; locked frontend/Vitest/`jsdom` dependencies require `^22.22.2 || ^24.15.0 || >=26.0.0`) and **pnpm**
- **Rust** (stable toolchain, 2021 edition)
- **Tauri v2** platform prerequisites (on Windows: Microsoft Edge WebView2 + Visual Studio C++ Build Tools)

### Commands

```bash
# Install dependencies
pnpm install

# Start desktop app in development mode
pnpm tauri dev

# Frontend checks and unit tests (Vitest)
pnpm typecheck
pnpm test
pnpm build

# Rust backend tests and Clippy lint
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings

# Build standalone release executable (outputs src-tauri/target/release/mynotion.exe on Windows)
pnpm tauri build --no-bundle

# Build full platform installer bundles
pnpm tauri build
```

---

## Project Layout

```text
mynotion/
├── src/                      # React 19 + TypeScript + Tailwind v4 frontend
│   ├── components/
│   │   ├── ai/               # AI Workspace & In-Note AI diff overlay
│   │   ├── database/         # Table & Kanban views, filter/sort bar
│   │   ├── editor/           # NotionEditor, MarkdownSourceEditor, Tiptap extensions
│   │   ├── settings/         # General, LLM, and MCP settings
│   │   └── workspace/        # Sidebar, TabBar, PageHeader, PropertiesBar, WorkspaceLayout
│   ├── lib/                  # Markdown parser/serializer, Tauri IPC bridge, AI/MCP helpers
│   └── stores/               # Zustand stores
├── src-tauri/                # Rust + Tauri v2 backend
│   ├── src/
│   │   ├── ai/               # Vault tools, web tools, undo snapshots
│   │   ├── index/            # SQLite FTS5 & version history database
│   │   ├── llm/              # Streaming LLM proxy
│   │   ├── mcp/              # Stdio & HTTP/OAuth 2.1 MCP client
│   │   ├── secrets/          # OS keyring secret store
│   │   ├── vault/            # Vault FS, external grant registry, parser, mover, watcher
│   │   ├── lib.rs            # Tauri commands, single-instance & drag-drop routing
│   │   └── os_assoc.rs       # Windows HKCU .md/.markdown association manager
│   └── tauri.conf.json
└── docs/                     # Design specs and implementation plans
```
