# MyNotion Milestone 2 Design Spec: Full-Canvas AI Workspace & Immersive Dual-Mode In-Note AI

**Date:** 2026-11-30
**Branch (planned):** `feat/m2-ai-hub-and-in-note-ai` (forked from `main` at `1389010`)
**Prerequisite:** Milestone 1 merged at `1389010` (Editor alignment, Video/ZIP export, Multi-trigger auto-save, Capped Version History, Global `NavEntry` Back/Forward history).

---

## 1. Intent & Why

Users want AI to feel native to a local-first knowledge workspace rather than bolted on as a cramped right-hand sidebar:

1. **Remove the right-hand AI sidebar completely.** Sidebars compete horizontally with focused writing and are too narrow for rich tool diffs, multi-note summaries, and batch organization workflows.
2. **Promote AI to a dedicated Left-Menu Full-Canvas Workspace (`AI`).** Clicking `AI` in the left Sidebar opens a full-canvas center workspace where AI acts as the primary controller of the entire MyNotion application and Vault — searching, summarizing, organizing, creating/editing/deleting notes, controlling app views/themes/modals, and running connected MCP tools under a clean tiered-approval safety model.
3. **Upgrade `Ctrl+J` inside notes into an Immersive Dual-Mode Editor Assistant:**
   - **笔记模式 (Note Edit / Diff Mode):** AI edits the selected range or active note body (expanding, rewriting, condensing, restructuring, translating, generating sections) and displays **in-document red-delete / green-insert diff highlights directly on the editor canvas** without mutating the underlying document until the user explicitly confirms adoption (with per-hunk or accept-all controls, `"pre_ai"` version snapshot, and single-step `Ctrl+Z` undo).
   - **对话模式 (Discuss / Review Mode):** Read-only note analysis, proofreading, and Q&A (finding logical flaws, grammar/typo issues, structural feedback, argument critique, action-item extraction). AI cites specific passages via **clickable paragraph anchors** (`P1..Pn`); clicking an anchor collapses the dialog, scrolls to and pulses the target block in the note, and pressing the global **Back control (`‹` / `Alt+←` / mouse side button)** returns directly to that exact in-note AI conversation (and Forward `›` / `Alt+→` jumps back to the passage).

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- Remove the right-side AI `<aside>` panel (`rightAiPanelOpen`) and the top-bar `Assistant` toggle button.
- Add a first-class **`AI`** menu entry in the left Sidebar quick rows (and `Ctrl+I` shortcut + `CommandPalette` entry) that activates a full-canvas `AiWorkspaceView` integrated into `vaultStore`'s global `NavEntry` Back/Forward history stack.
- Give the full-canvas AI assistant unified **Vault + App + MCP** tool execution with **Tiered Approval** (User-selected Policy #1):
  - **Tier 1 — Auto-execute (No prompt):** Read-only Vault tools (`list_notes`, `search_notes`, `read_note`, `extract_tasks`, `get_backlinks`) and reversible App Control tools (`app_get_workspace_state`, `app_open_note`, `app_open_folder_view`, `app_toggle_favorite`, `app_set_ui_preferences`, `app_open_modal`, `app_navigate`).
  - **Tier 2 — Preview & Confirm (with "Always Allow in This Vault" option):** Non-destructive mutating Vault tools (`create_note`, `edit_note`, `move_or_rename_note`, `update_frontmatter`, plus new `create_folder` / `batch_organize_notes` if needed — see §5.2) and MCP tools. Every mutation records `"pre_ai"` version snapshots and snapshot-backed one-click Undo.
  - **Tier 3 — Always Confirm (Never auto-allowed):** Destructive `delete_note` ALWAYS prompts explicit approval (hides `"Always Allow"` even if a stale vault policy existed), moves files to the OS Trash / Recycle Bin, and keeps snapshot revert.
- Upgrade `Ctrl+J` into a dual-mode **`InNoteAiOverlay`** (`笔记模式` | `对话模式`):
  - **笔记模式:** ProseMirror `DecorationSet` inline red/green Diff highlights directly in the note canvas (zero document mutation prior to confirmation), per-hunk Accept/Reject + Accept All / Discard / Follow-up Refine bar, `"pre_ai"` version snapshot on commit, single `closeHistory` ProseMirror undo step.
  - **对话模式:** Deterministic top-level block indexing (`[P1]..[Pn]`), rich scenario presets, clickable paragraph anchor pills (`[[#P3|label]]` / `[P3]`) that scroll and pulse-highlight the target block in the note, seamless integration with global Back (`‹` / `Alt+←` / mouse button 3) to restore the exact conversation, Forward (`›` / `Alt+→` / mouse button 4) to jump back to the anchor, and one-click `"在笔记模式中修改此段"` handoff from any anchor.
- Maintain **Apple Editorial** visual consistency (`--mn-*` CSS variables, crisp hairlines, `.mn-animate-pop`, `prefers-reduced-motion`, **zero decorative emojis** — Lucide icons only).

### Non-Goals
- Background autonomous scheduled/daemon AI agents running while the user isn't prompting.
- Cloud sync, multi-user collaborative editing, or external web browsing outside connected MCP servers.
- Voice input / TTS audio playback.
- Multi-note simultaneous in-editor red/green ProseMirror diff review (multi-note edits belong in the Left-Menu Full-Canvas AI Hub using unified `ToolApprovalCard` diffs).

### Anti-Goals (Failure Conditions)
- **Silent data corruption:** AI writing unapproved edits directly into the ProseMirror document or disk file before confirmation in 笔记模式.
- **Unrecoverable deletion:** `delete_note` executing silently without explicit per-call user approval.
- **Broken Back/Forward flow:** Clicking a paragraph anchor in 对话模式 and having `‹` / `Alt+←` navigate away to another note instead of returning to the exact in-note AI conversation.
- **Stale anchor/diff drift:** Leaving inline diff decorations or paragraph positions attached after the user switches tabs, switches vaults, or manually edits the document beneath them.

---

## 3. Architectural Approaches Considered

### Approach A (Selected): Native ProseMirror Diff Decorations + Unified `NavEntry` History Stack
- **Full-Canvas AI Hub:** Mounted in `WorkspaceLayout`'s main canvas when active view is `"ai_hub"`, registered as `{ kind: "ai_hub", sessionId }` inside `vaultStore.navBackStack` / `navCurrent` / `navForwardStack`. App control capabilities implemented as first-class `source: "app"` client tools inside `agentLoop.ts` alongside Rust `source: "vault"` and `source: "mcp"` tools.
- **In-Note 笔记模式:** Custom Tiptap/ProseMirror plugin (`AiDiffDecoration`) renders deleted text with red inline/block decorations (`.mn-ai-diff-del`) and inserted text with green widget decorations (`.mn-ai-diff-add`) + per-hunk accept/reject buttons directly inside the editor canvas without mutating `editor.state.doc` until confirmed.
- **In-Note 对话模式:** Top-level ProseMirror blocks are deterministically indexed `[P1]..[Pn]` with exact `(from, to, blockHash)` snapshots. Clicking an anchor stores the live chat session in a transient per-vault in-memory map (`inNoteChatSessions`), pushes `{ kind: "in_note_ai_chat", relPath, chatId }` onto `navBackStack`, collapses the overlay, scrolls and highlights the block via a transient `AiAnchorHighlight` decoration, and restores the exact overlay when the user triggers global Back.
- **Trade-off:** Higher ProseMirror decoration engineering rigor than a detached modal card, in exchange for authentic in-context document diffing and unified Back/Forward navigation.

### Approach B (Rejected): Detached Modal Diff Card + Floating Return Pill
- Renders red/green diff only inside a floating popover card and uses a separate corner "Return to AI" button instead of `NavEntry` Back/Forward integration.
- **Why rejected:** Detaches diff review from the note's real typography/layout and breaks the user's explicit request to highlight edits in the note body and return to AI discussion via the Back button.

### Approach C (Rejected): Split-Pane Side-by-Side Diff + Modal AI Hub
- Splits the editor into left-original/right-proposed panes during inline editing and opens the left-menu AI as a modal dialog.
- **Why rejected:** Conflicts with existing split-pane editing, breaks Apple Editorial calm single-column layout, and cramps long AI organization workflows.

---

## 4. Constraints & Invariants

- **Pure Vault on disk:** Vault directory contains only `.md` files and `assets/`. All AI chat sessions, messages, tool policies, and version snapshots remain inside AppData SQLite (`vault.sqlite` / `global.sqlite`).
- **Zero decorative emojis:** All UI labels, presets, badges, and empty states use Lucide icons and typography only.
- **Tauri v2 & Windows Safety:** Preserve `windows_subsystem = "windows"`, `CREATE_NO_WINDOW`, `#[tauri::command]` inside `pub mod commands`, Vault sandbox path checks, and existing 100 Rust tests + 159 frontend tests (updating `AgentPanel.test.tsx` / `InlineAiPopover.test.tsx` / `PageHeaderAndSidebar.test.tsx` cleanly for the new AI Hub & dual-mode in-note UX).
- **Pre-AI Version Safety:** Every accepted 笔记模式 edit and every mutating Vault tool call captures a `"pre_ai"` version snapshot before disk/document mutation.
- **Accessibility & Motion:** Every floating panel/dialog supports `Escape`, `role="dialog"`, keyboard focus management, and `@media (prefers-reduced-motion: reduce)`.

---

## 5. Detailed Design

### 5.1 Removing Right AI Sidebar & Adding Left-Menu Full-Canvas AI Hub

#### 5.1.1 Layout & Navigation Entry Points
- **Remove:**
  - Right-hand `<aside aria-label="AI Assistant Panel">` in `WorkspaceLayout.tsx`.
  - Top-bar `Assistant` toggle button (`hasAiPanel` / `toggleRightAiPanel`) in `TabBar.tsx`.
  - `rightAiPanelOpen` / `setRightAiPanelOpen` / `toggleRightAiPanel` in `editorStore.ts` (replace with workspace navigation state in `vaultStore.ts`).
- **Add Left Sidebar `AI` Menu Entry (`Sidebar.tsx`):**
  - Placed in the borderless Quick Rows right between `Search` (`Ctrl K`) and `New Page` (`+`):
    - Icon: `Sparkles` (`1.6` stroke), Label: `AI`, Shortcut hint: `Ctrl I`.
    - Active visual state (`bg-[var(--mn-active)] font-medium text-[var(--mn-text)]` with accent icon) when `aiHubOpen` is active (i.e. `mainView === "ai_hub"`).
  - Clicking `AI` (or pressing `Ctrl+I` / `Cmd+I` globally, or choosing `Open AI Workspace` in `CommandPalette`) activates the full-canvas AI Hub.
  - Clicking any page in the Sidebar, opening a tab, opening a Folder Database view, or clicking a note citation inside AI Hub automatically switches back from AI Hub to that document/view — while pushing `{ kind: "ai_hub", sessionId }` onto `navBackStack` so pressing Back (`‹` / `Alt+←` / mouse button 3) returns straight to the AI Hub!

#### 5.1.2 Full-Canvas `AiWorkspaceView` Layout (`src/components/ai/AiWorkspaceView.tsx`)
Replaces `AgentPanel.tsx` as a spacious, editorial full-canvas two-column layout inside `<main>`:
- **Left Inner Session Rail (220px, collapsible on `< 900px` narrow windows):**
  - Header: `AI Workspace` + `+ New Chat` button.
  - Searchable/scrollable list of persisted Vault chat sessions (from `useAiStore.sessions`), inline rename, delete, and active indicator.
  - Bottom quick status pill: active LLM model/provider selector dropdown + `Settings` gear shortcut (opens Settings → LLM tab) + MCP status indicator (active server count).
- **Center Conversation Stage (`max-w-[820px] mx-auto w-full`):**
  - **Empty State (Welcome / Starter Capabilities):** Clean zero-emoji heading (`AI Workspace`) + provider readiness prompt if unconfigured + 4–6 actionable starter prompt cards showcasing program-wide control:
    1. *Search & Summarize* — "搜索并总结本库中关于某个主题的所有笔记"
    2. *Organize & Tag* — "整理根目录零散笔记，按主题归类文件夹并补全标签"
    3. *Extract Open Tasks* — "汇总整个笔记库所有未完成的待办事项并按优先级整理"
    4. *Clean Up & Deduplicate* — "检查重复或空白笔记，列出清理建议（删除前会逐一确认）"
  - **Message Stream:**
    - Full-width comfortable typography (`14px` prose, `leading-relaxed`), collapsible reasoning block, clickable `[[wikilink]]` note citations (opening the note & pushing AI Hub to Back history), rich `ToolApprovalCard`s (unified diffs for file mutations, clean summary chips for auto-executed Vault/App tools, one-click `Revert` for applied snapshots).
    - **Destructive Delete Guard in `ToolApprovalCard`:** When `toolName === "delete_note"` (or `requireAlwaysConfirm === true`), render a distinct red destructive badge (`Moves to OS Trash · Reversible via Undo`), display ONLY `Approve Delete` and `Reject` (NEVER render `"Always Allow in This Vault"`!).
  - **Bottom Composer:**
    - Multi-line auto-growing textarea (`Enter` to send, `Shift+Enter` newline), `@` Context Picker (attach notes, folders, MCP resources), `/` MCP Prompt Picker, optional `"Include Last Active Note"` toggle (defaults to `true` when the user entered AI Hub from an open note, showing that note's title pill with `×` to detach), Send / Stop button.

#### 5.1.3 Unified `Vault + App + MCP` Program Control Tools & Tiered Permissions

Extend `ToolDefinition` & `ToolInvocationRecord` in `src/lib/ai/types.ts` with:
- `source?: "vault" | "app" | "mcp"`
- `requireAlwaysConfirm?: boolean` (enforced inside `agentLoop.ts`: even if SQLite `tool_approvals` somehow contains `"always_allow"`, tools with `requireAlwaysConfirm: true` — specifically `delete_note` — are coerced to `"ask"` unless `"disabled"`).

Create `src/lib/ai/appTools.ts` providing client-side **App Control Tools** (`source: "app"`, `mutating: false`, `default_policy: "always_allow"`):

| Tool Name | Purpose | Parameters | Behavior & Safety |
|---|---|---|---|
| `app_get_workspace_state` | Inspect live app & workspace state | `{}` | Returns active vault name, open tabs, active note path/title, favorites, root folders, theme, `tabsEnabled`, `versionRetentionLimit`, sidebar/outline state, and active folder view. |
| `app_open_note` | Navigate to a note | `{ rel_path: string, pane?: "primary" \| "split" }` | Validates note exists in catalog (or resolves wikilink) immediately and **queues UI navigation until the current agent turn completes** (see Mid-Turn Navigation & Approval Safety below), then opens via `vaultStore.openNoteTab`, leaving AI Hub while keeping `{ kind: "ai_hub", sessionId }` in `navBackStack` for instant `‹` return. |
| `app_open_folder_view` | Open folder Table / Kanban view | `{ folder_rel: string, mode: "table" \| "kanban" }` | Validates folder immediately and queues `vaultStore.setFolderViewMode(folder_rel, mode)` for turn completion, keeping AI Hub in `navBackStack`. |
| `app_toggle_favorite` | Star / unstar a note | `{ rel_path: string, favorite?: boolean }` | Calls `vaultStore.toggleFavorite(rel_path)` immediately (idempotent when `favorite` boolean specified). |
| `app_set_ui_preferences` | Control app appearance & layout | `{ theme?: "light" \| "dark", tabs_enabled?: boolean, sidebar_open?: boolean, right_drawer?: "outline" \| "backlinks" \| "closed", version_retention_limit?: number }` | Applies requested UI/settings changes immediately via `editorStore` and returns updated state summary. |
| `app_open_modal` | Open History, Export, or Settings | `{ modal: "version_history" \| "export" \| "settings", rel_path?: string, settings_tab?: "general" \| "llm" \| "mcp" }` | Validates target immediately and queues modal open for turn completion so active streaming/approvals are never obscured. |
| `app_navigate` | Go Back or Forward in history | `{ direction: "back" \| "forward" }` | Queues `vaultStore.navigateBack()` / `navigateForward()` for turn completion. |

##### Mid-Turn Navigation & Approval Safety *(Builder-Check Engineering Call)*
- **Deferred UI Navigation (`app_open_note`, `app_open_folder_view`, `app_open_modal`, `app_navigate`):** Because `AiWorkspaceView` occupies `<main>` with no persistent right sidebar, leaving AI Hub mid-turn would unmount `ToolApprovalCard` and deadlock multi-step tool turns requiring Tier 2/3 approval. Therefore, navigation/modal App Control tools validate arguments immediately and enqueue a `PendingPostTurnAction` inside `aiStore` (last navigation action wins per turn), executing automatically as soon as `runAgentTurn` reaches `status === "completed"` with zero pending approvals (and surfacing a subtle toast e.g. `"AI opened <Title> · Press ‹ to return to AI"`). If single-page conflict blocks opening a note, keep AI Hub open and surface the conflict error toast cleanly.
- **Background AI Status & Approval Safety Net:** If the user manually clicks away from `AI` while an agent turn is still running in the background:
  - The Sidebar `AI` item displays a subtle pulsing accent dot while `agentStatus !== "idle"`.
  - If `agentStatus === "awaiting_approval"` while `!aiHubOpen`, `WorkspaceLayout` renders a slim top banner (`AI is waiting for your approval — Open AI Workspace`) so an approval can never be silently stranded out of sight.

Additionally, add one lightweight Rust Vault tool in `src-tauri/src/ai/vault_tools.rs` (optional but high-value for "整理" workflows):
- `create_folder` (`mutating: true`, `default_policy: ApprovalPolicy::Ask`): creates a vault-sandboxed directory (blocking reserved root `assets` collisions & traversal) so AI can organize scattered notes into new topic folders before calling `move_or_rename_note`, with snapshot revert support (removes empty created dir on revert).

Update `DEFAULT_AGENT_SYSTEM_PROMPT` in `src/lib/ai/agentLoop.ts` so the AI understands:
- It has full workspace visibility via `app_get_workspace_state` and the 11 Vault tools + 7 App Control tools + MCP tools.
- It should inspect/search first, summarize clearly with clickable `[[note.md]]` citations, batch-plan organization steps logically, respect user rejections, and explain clearly before deleting anything.

In `agentLoop.ts` policy resolution:
- For `source: "app"` tools (`mutating: false`, `default_policy: "always_allow"`): check `getPolicyFn(rec.name)` only for explicit `"disabled"` overrides; otherwise default to `"always_allow"` (do NOT fall back to `"ask"` like unknown MCP tools!).
- For `delete_note` (and any tool with `requireAlwaysConfirm: true`): if policy resolves to `"always_allow"`, downgrade to `"ask"` in `agentLoop.ts` and reject persisting `"always_allow"` for it.

---

### 5.2 Immersive Dual-Mode In-Note AI (`Ctrl+J`)

Replace `InlineAiPopover.tsx` with a dual-mode **`InNoteAiOverlay`** (we may keep/re-export `InlineAiPopover` or replace cleanly while updating tests) anchored neatly to the cursor/selection or centered smoothly near the target paragraph.

#### 5.2.1 Shared Shell & Mode Switcher
- **Trigger:** `Ctrl+J` / `Cmd+J` (works inside ProseMirror, and window-level fallback in `WorkspaceLayout` when a real note tab is active and no modal dialog is open; also triggered by BubbleMenu `Ask AI`).
- **Header Bar:**
  - Segmented Mode Switcher:
    - **`笔记模式`** (`PenLine` icon) — Edit & In-Document Diff Review
    - **`对话模式`** (`MessageSquare` icon) — Read-Only Analysis & Anchor Jump
  - Scope Indicator Pill (in 笔记模式):
    - If opened with non-empty text selection: `选中文本 (N 字)` (can toggle to `整篇笔记`).
    - If opened with collapsed cursor: defaults to `当前段落 / 光标处` (can toggle to `整篇笔记` when user wants whole-document restructuring/polishing!).
  - Provider badge (clickable to open Settings → LLM if unconfigured) + Close (`X` / `Escape`).
- **Mode persistence:** Switching between `笔记模式` and `对话模式` preserves each mode's draft/state within the active session; when opened with a text selection, defaults to `笔记模式`; when reopened from Back history (`in_note_ai_chat`), opens directly in `对话模式` with the full conversation restored.

#### 5.2.2 Mode 1 — 笔记模式 (Edit & In-Document Red/Green Diff Review)

##### Presets
- When selection or paragraph scope:
  1. `扩写内容` — Expand with clear reasoning, concrete details, and examples matching the note's style.
  2. `润色改写` — Improve clarity, flow, and phrasing while preserving meaning.
  3. `精简提炼` — Condense redundancies into sharper, tighter prose.
  4. `重构排版` — Reorganize into structured headings, bullet lists, or callouts.
  5. `续写下文` — Continue naturally from the current passage.
  6. `中英互译` — Translate cleanly between Chinese and English preserving Markdown.
  7. `代码 / 表格` — Explain/generate fenced code or organize data into a Markdown table.
- When whole-note scope: `润色全文`, `补全大纲与扩写`, `精简压缩全文`, `重构文档结构`, `全文翻译`.

##### In-Document Diff Engine (`src/lib/ai/inNoteDiff.ts` + `src/components/editor/extensions/AiDiffDecoration.ts`)
1. **Target Range Resolution (`resolveEditTargetRange(editor, trigger, scope)`):**
   - **Selection scope (`mode === "selection"`):** exact `[from, to]` selection range, capturing `originalMarkdown` serialized strictly from that slice (or text if inline within a single textblock, or full top-level block slice if spanning multiple blocks!).
     - *Builder Call (marked explicitly):* For multi-block selections or whole-note scope, snap `[from, to]` cleanly to complete top-level block boundaries (`blockStart..blockEnd`) so Markdown serialization & diff hunks align cleanly with ProseMirror blocks; for intra-paragraph selections, keep exact `[from, to]` inline bounds so inline word-level red/green diff highlights inside the sentence!
   - **Cursor / Paragraph scope (`mode === "insert"`):**
     - If cursor is inside a non-empty paragraph and user requests an edit preset (e.g. "扩写这段内容", "润色", "精简", "重构", "翻译") rather than pure insertion ("续写" / "写草稿"), default target range to that **current paragraph block** so red/green diff highlights appear right on that paragraph!
     - If cursor is on an empty line or user requests pure insertion ("续写" / "写草稿"), `originalMarkdown = ""` and the entire proposed content renders as a crisp green insert preview widget at the insertion position!
   - **Whole-note scope (`scope === "whole_note"`):** `[0, editor.state.doc.content.size]`, `originalMarkdown` serialized via `serializeDocToMarkdown(editor.getJSON())` (body only, preserving YAML frontmatter untouched!).

2. **Computing Structured Diff Hunks (`computeInNoteDiffHunks(editor, targetRange, proposedMarkdown)`):** *(Builder-Check Engineering Call — Safe Plain-Text Inline Fast-Path + Atomic Slice/Block Escalation)*
   - **Plain-Text Inline Fast-Path (`kind: "inline"`):** Used ONLY when ALL three hold: (a) target `[from, to]` is within a single `textblock` paragraph containing **zero inline marks** (`bold`, `italic`, `link`, `code`, etc.) and **zero inline atom nodes** (`wikilink`, `mathInline`), AND (b) `parseMarkdownBodyToDoc(proposedMarkdown)` parses to a single plain unformatted `paragraph` with zero marks/atoms. Under these exact conditions, string offsets map 1:1 to ProseMirror doc offsets (`pmFrom = baseFrom + offset`), so `diffWordsWithSpace(originalText, proposedText)` emits exact word-level inline hunks `{ id, kind: "inline", pmFrom, pmTo, deletedText, insertedText, status }`, grouping adjacent del+ins changes into single reviewable hunks.
   - **Formatted / Atom / Structural Slice Escalation (`kind: "slice"`):** When an intra-paragraph or single-paragraph target contains inline marks or atom nodes (`[[wikilink]]`, `$math$`), OR when the AI returns Markdown formatting or multi-block structures (e.g. from `重构排版`, `代码 / 表格`, lists, headings, callouts), promote the target cleanly to **one atomic slice/block hunk** (`pmFrom..pmTo` decorated red in the document, proposed formatted Markdown rendered cleanly in `.mn-ai-diff-add-block` via a safe preview renderer right below/after it, and committed atomically via `parseMarkdownBodyToDoc` with the same nested-container `canReplace` safety logic already proven in `src/components/editor/inlineAiApply.ts`).
   - **Multi-Block / Whole-Note Diff (`kind: "block"`):** For multi-block selections or whole-note scope, snap target bounds to complete top-level block boundaries (`blockStart..blockEnd`), serialize each original top-level block cleanly via `serializeDocToMarkdown`, parse `proposedMarkdown` into top-level blocks via `parseMarkdownBodyToDoc` + per-block serialization, and run `diffArrays` (from `diff@^9`) over the block sequences. Unchanged blocks receive zero decorations; changed/deleted/inserted block ranges become independent reviewable `{ id, kind: "block", pmFrom, pmTo, deletedBlocksMarkdown, insertedBlocksMarkdown, status }` hunks so users can accept or reject edits block-by-block!
   - **Zero-change edge case:** If normalized original and proposed Markdown match (`original.trim() === proposed.trim()`), inform the user `"AI 未提出实质改动"` without entering an empty diff review state.

3. **ProseMirror Decoration Rendering (`AiDiffDecoration` Extension):**
   - Pure ProseMirror `Plugin` with `PluginKey("aiDiffDecoration")` controlled via transaction meta (`setAiDiffSession` / `updateAiDiffHunkStatus` / `clearAiDiffSession`).
   - **Zero document mutation before confirmation:** The ProseMirror `doc` stays 100% untouched during preview!
   - Visual decorations:
     - **Deleted content** (`pmFrom < pmTo`): `Decoration.inline(pmFrom, pmTo, { class: "mn-ai-diff-del" })` (for inline text) or `Decoration.node(blockPos, blockEnd, { class: "mn-ai-diff-del-block" })` (for whole deleted/replaced blocks) — Apple soft red tint (`rgba(239, 68, 68, 0.14)` light / `rgba(248, 113, 113, 0.18)` dark) + subtle strikethrough.
     - **Inserted content** (`insertedText / insertedBlocksMarkdown`): `Decoration.widget(pmTo, renderWidgetDom, { side: 1 })` — renders `.mn-ai-diff-add` (inline span) or `.mn-ai-diff-add-block` (formatted preview block with Apple soft green tint `rgba(34, 197, 94, 0.14)` light / `rgba(74, 222, 128, 0.16)` dark + `2px` green left accent bar).
     - **Per-hunk micro-actions** (when there are ≥ 2 pending hunks): compact inline widget buttons `采纳` (`Check`) / `拒绝` (`X`) attached to each hunk widget; clicking `采纳` marks that hunk `accepted` (or immediately stages it) and `拒绝` hides its green widget and removes its red strikethrough!
   - **Bottom Floating Review Action Bar (replaces input bar once diff is ready):**
     - Diff stats summary: `+N 新增 · -M 删除` (and pending hunk count if multi-hunk).
     - Primary button: **`采用全部修改`** (`Check`, Apple Blue accent) — or **`应用已选修改`** when user accepted/rejected individual hunks.
     - Secondary buttons: **`继续调整`** (opens follow-up instruction input keeping conversation history to refine the diff), **`重新生成`**, **`放弃`** (`Escape`).
   - **Commit Transaction (on Confirm):**
     1. Call `await saveNoteVersion(currentTab.relPath, "pre_ai", currentTab.content)` first!
     2. Verify session/tab currency and that document hasn't been edited underneath (check captured `docVersion` / snapshot hash).
     3. Apply all accepted hunks (descending by `pmFrom` so positions never shift earlier hunks!) inside a **single `closeHistory(editor.state.tr)` transaction** + trailing `closeHistory`, parsing block Markdown via `parseMarkdownBodyToDoc` so rich Markdown (headings, lists, callouts, code blocks, bold/italic) inserts natively into Tiptap!
     4. Clear `AiDiffDecoration` plugin state and focus the editor cleanly.
   - **Safety Invariant:** If the user manually types/modifies the ProseMirror document while a diff preview is active (any `tr.docChanged` without our commit meta), `AiDiffDecoration` automatically clears the stale diff state and notifies the overlay to prevent position drift.

#### 5.2.3 Mode 2 — 对话模式 (Read-Only Analysis, Paragraph Anchors & Back-to-Chat Return)

##### Presets (Read-Only Note Diagnostics & Collaboration)
1. `找出段落问题` — Inspect the note for unclear logic, contradictions, abrupt transitions, or missing context; cite each specific paragraph anchor.
2. `错别字与语病` — Proofread spelling, punctuation, grammar, and awkward phrasing with exact paragraph citations.
3. `结构与大纲评审` — Evaluate heading hierarchy, section pacing, and structural balance across paragraphs.
4. `论据与盲点质疑` — Challenge weak claims, unstated assumptions, or missing evidence by citing exact paragraphs.
5. `提炼要点与待办` — Summarize key takeaways and actionable next steps linked back to source paragraphs.

##### Deterministic Paragraph Indexing (`src/lib/ai/noteAnchors.ts`)
- `indexEditorBlocks(editor)`: iterates `editor.state.doc.forEach((node, offset, index) => ...)`, assigning 1-based `blockId = "P" + (index + 1)` to every top-level block:
  ```ts
  export interface IndexedNoteBlock {
    id: string;        // "P1", "P2", ...
    index: number;     // 1-based
    from: number;      // ProseMirror node start pos
    to: number;        // ProseMirror node end pos
    nodeType: string;  // "paragraph" | "heading" | "bulletList" | "callout" | ...
    text: string;      // Plain text content of the block
    snippet: string;   // Trimmed first ~48 chars for fallback matching & tooltip
  }
  ```
- **Prompt Framing:** Sends the numbered block list (`[P1] ...\n[P2] ...`) plus any highlighted selection (`User is currently focused on [P3]`) with a strict system instruction:
  - Operate strictly in **read-only discussion mode** (do not emit full document replacements unless explaining a brief example).
  - For every issue, suggestion, or reference to the note, **cite the exact block anchor using `[[#P<n>|简短定位说明]]`** (for example: `[[#P4|第4段：结论缺少数据支撑]]`).
  - Note: For very long notes (> 12,000 chars), include all headings plus full text around cursor/selection and truncated previews of distant blocks so token usage stays bounded while keeping accurate `P<n>` numbering.

##### Anchor Parsing & Rendering (`parseDiscussAnchors`)
- Parses inline tokens in AI replies supporting **all common model formats** gracefully:
  1. Preferred: `[[#P3|第3段：论述跳跃]]` -> label `"P3 · 第3段：论述跳跃"`, target `"P3"`.
  2. Shorthand: `[[#P3]]` or `[P3]` (when `P3` exists in `indexedBlocks`) -> label `"P3"`, target `"P3"`.
- Renders each anchor as a crisp clickable Apple pill button (`MapPin` / `ArrowUpRight` icon + label):
  - **Primary click:** Jump to paragraph anchor in the note (see workflow below).
  - **Secondary subtle action icon (`PenLine`, tooltip `"用笔记模式修改此段"`):** Immediately selects that block (`P3`) in the editor and switches `InNoteAiOverlay` to **`笔记模式`** pre-scoped to that exact paragraph with the AI's diagnostic issue pre-filled as guidance! (Directly elevates the user's "可以根据这些场景来进行增加" request!)

##### Click-to-Anchor + Global Back-to-Chat Navigation Flow
Extend `NavEntry` in `src/stores/vaultStore.ts`:
```ts
export type NavEntry =
  | { kind: "note"; relPath: string; anchorBlockId?: string; anchorSnippet?: string }
  | { kind: "virtual_note"; childDirRel: string; title: string }
  | { kind: "folder_view"; folderRel: string; mode: "table" | "kanban" }
  | { kind: "ai_hub"; sessionId?: string | null }
  | { kind: "in_note_ai_chat"; relPath: string; chatId: string };
```

Store active/suspended in-note discuss conversations in a lightweight in-memory map (inside a dedicated store slice or `useInNoteAiStore` in `src/stores/inNoteAiStore.ts`, cleared on vault switch/close and capped at e.g. 20 recent chats):
```ts
export interface InNoteChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  reasoning?: string;
  createdAt: number;
}

export interface SavedInNoteDiscussSession {
  chatId: string;
  relPath: string;
  tabId: string;
  pane: "primary" | "split";
  messages: InNoteChatMessage[];
  lastAnchorBlockId?: string;
  updatedAt: number;
}
```

**Exact step-by-step flow when user clicks anchor `[[#P4|第4段：逻辑跳跃]]`:**
1. Save/update the current 对话模式 conversation under `chatId` in `useInNoteAiStore`.
2. Push `{ kind: "in_note_ai_chat", relPath: currentTab.relPath, chatId }` onto `vaultStore.navBackStack` and set `navCurrent` to `{ kind: "note", relPath: currentTab.relPath, anchorBlockId: "P4", anchorSnippet }` (clearing `navForwardStack`, matching standard browser/editor navigation semantics).
3. Collapse `InNoteAiOverlay` cleanly so the full note canvas is visible.
4. Resolve block `P4` in the live ProseMirror editor (first by exact `P4` index if snippet still matches; if the user edited earlier paragraphs, fall back to matching `anchorSnippet` across current blocks so jumps remain accurate even after manual edits!).
5. Scroll the block smoothly to the center of the viewport (`scrollIntoView({ behavior: "smooth", block: "center" })` — or `"instant"` under `prefers-reduced-motion`) and apply a transient **`AiAnchorHighlight`** ProseMirror node decoration (`.mn-ai-anchor-highlight`: soft Apple Blue ring/glow pulsing gently for ~2.6s then fading out).
6. Show a quiet non-blocking floating return chip at the bottom-right corner of the editor pane (`← 返回 AI 对话 · Alt+←`, auto-dismissible or clickable as a visual reminder alongside the topbar `‹` button!).
7. **When user presses Back (`‹` in TopBar, `Alt+ArrowLeft`, mouse button 3, or the subtle return chip):**
   - `vaultStore.navigateBack()` pops `{ kind: "in_note_ai_chat", relPath, chatId }`, ensures `relPath` is open/focused, and signals `WorkspaceLayout` to **reopen `InNoteAiOverlay` directly in `对话模式`** hydrated with `SavedInNoteDiscussSession(chatId)` — preserving every message and scroll position!
   - Meanwhile `{ kind: "note", relPath, anchorBlockId: "P4", anchorSnippet }` is pushed onto `navForwardStack`, so pressing **Forward (`›` / `Alt+ArrowRight` / mouse button 4)** jumps right back to paragraph `P4` and highlights it again!
8. **Path Move/Delete Consistency:** When a note is moved/renamed (`moveOrRenamePageNode` / `renameOrMoveEntry`), update `relPath` inside both `navBackStack`/`navForwardStack` entries (`in_note_ai_chat` & `note`) and `useInNoteAiStore`; when a note is deleted, prune matching `in_note_ai_chat` entries cleanly.

---

## 6. Key Files to Add / Modify

### Backend (`src-tauri/`)
- `src-tauri/src/ai/vault_tools.rs`: Add `create_folder` Vault tool (with sandbox check & snapshot revert) so AI Hub can create target directories when organizing notes; ensure `delete_note` metadata clearly documents always-ask semantics.
- `src-tauri/src/ai/snapshots.rs`: Add `RevertAction::RemoveEmptyDir` (if not already present) to revert `create_folder` cleanly.

### Frontend AI Core & Stores (`src/lib/ai/`, `src/stores/`)
- `src/lib/ai/types.ts`: Extend `ToolDefinition` & `ToolInvocationRecord` (`source: "vault" | "app" | "mcp"`, `requireAlwaysConfirm?: boolean`), add `InNoteAiMode = "edit" | "discuss"`, `InNoteEditScope`, `InNoteDiffHunk`, `IndexedNoteBlock`, `InNoteChatMessage`.
- `src/lib/ai/appTools.ts` *(new)*: Define & execute the 7 client-side App Control tools (`app_get_workspace_state`, `app_open_note`, `app_open_folder_view`, `app_toggle_favorite`, `app_set_ui_preferences`, `app_open_modal`, `app_navigate`).
- `src/lib/ai/agentLoop.ts`: Support `source: "app"` auto-execution policy (only blocked if explicitly `"disabled"`), enforce `requireAlwaysConfirm` for `delete_note` (cannot be bypassed by `"always_allow"`), update `DEFAULT_AGENT_SYSTEM_PROMPT`.
- `src/lib/ai/inNoteDiff.ts` *(new)*: Inline word-level & block-level diff computation (`computeInNoteDiffHunks`), hunk accept/reject state transitions, and single-transaction `applyInNoteDiffHunksToEditor`.
- `src/lib/ai/noteAnchors.ts` *(new)*: Deterministic top-level block indexing (`indexEditorBlocks`), prompt context serialization (`formatIndexedBlocksForDiscuss`), anchor parser (`parseDiscussAnchors`), and resilient block resolution (`resolveAnchorBlockPos`).
- `src/stores/vaultStore.ts`: Extend `NavEntry` with `ai_hub` and `in_note_ai_chat` (plus optional `anchorBlockId`/`anchorSnippet` on `note`), add `aiHubOpen` / `openAiHub()` / `closeAiHub()`, `enterInNoteAiAnchorJump()`, pending restore/highlight signals (`pendingInNoteChatRestore`, `pendingAnchorHighlight`), and path rewrite/pruning for the new `NavEntry` kinds.
- `src/stores/inNoteAiStore.ts` *(new)*: Transient per-vault storage for suspended `SavedInNoteDiscussSession` chats (capped at 20, cleared on vault close/switch, path-updated on rename/move).
- `src/stores/editorStore.ts`: Remove `rightAiPanelOpen` / `setRightAiPanelOpen` / `toggleRightAiPanel`.
- `src/stores/aiStore.ts`: Wire `appTools` + `executeAppTool` alongside MCP tools; enforce `delete_note` never saving `"always_allow"`.

### Frontend Editor & UI Components (`src/components/`)
- `src/components/editor/extensions/AiDiffDecoration.ts` *(new)*: ProseMirror plugin rendering `.mn-ai-diff-del`, `.mn-ai-diff-del-block`, `.mn-ai-diff-add`, `.mn-ai-diff-add-block`, per-hunk accept/reject widgets, and auto-clearing on external doc edits.
- `src/components/editor/extensions/AiAnchorHighlight.ts` *(new)*: ProseMirror plugin rendering transient `.mn-ai-anchor-highlight` pulse on jumped paragraph blocks.
- `src/components/editor/extensions/index.ts` & `NotionEditor.tsx`: Register `AiDiffDecoration` and `AiAnchorHighlight`, expose clean imperative helpers or react to `pendingAnchorHighlight` / active diff review.
- `src/components/ai/AiWorkspaceView.tsx` *(new, replacing `AgentPanel.tsx`)*: Full-canvas AI Hub with collapsible session rail, welcome starter prompts, rich message stream with citations & approval cards, and full-width composer with `@` context & `/` MCP prompts.
- `src/components/ai/ToolApprovalCard.tsx`: Support `"app"` source badge, hide `"Always Allow in This Vault"` when `requireAlwaysConfirm` / `toolName === "delete_note"`, highlight destructive Trash warning clearly.
- `src/components/ai/InNoteAiOverlay.tsx` *(new, replacing `InlineAiPopover.tsx`)*: Dual-mode (`笔记模式` | `对话模式`) immersive editor overlay, preset chips for both modes, in-doc diff review bar, multi-turn read-only discuss chat with clickable paragraph anchor pills + one-click `"在笔记模式中修改此段"` handoff.
- `src/components/workspace/Sidebar.tsx`: Add Left-Menu `AI` entry (`Ctrl I`) with active highlight state.
- `src/components/workspace/TabBar.tsx`: Remove right `Assistant` toggle button; show clean `AI Workspace` breadcrumb when `aiHubOpen` is active (with `‹ ›` Back/Forward still working!).
- `src/components/workspace/WorkspaceLayout.tsx`: Remove right `<aside>` AI sidebar; render `<AiWorkspaceView />` in `<main>` when `aiHubOpen` is active; add `Ctrl+I` shortcut; wire `InNoteAiOverlay`, anchor-jump scroll/highlight, return-to-chat chip, and `app_open_modal` callbacks.
- `src/components/workspace/CommandPalette.tsx`: Replace `"Toggle AI Assistant"` with `"Open AI Workspace"` (`Ctrl+I`).
- `src/index.css`: Add Light & Dark CSS tokens and styles for `.mn-ai-diff-del`, `.mn-ai-diff-del-block`, `.mn-ai-diff-add`, `.mn-ai-diff-add-block`, `.mn-ai-anchor-highlight` (with `prefers-reduced-motion` fallback).

---

## 7. Left to the Builder

- Exact Tailwind spacing, icon sizes, and responsive breakpoint thresholds for collapsing the `AiWorkspaceView` left session rail (within the Apple Editorial aesthetic and zero-emoji constraint).
- Exact DOM structure of per-hunk `Decoration.widget` action buttons inside `AiDiffDecoration.ts` (provided they do not interfere with ProseMirror selection or leak listeners).
- Exact prompt wording for `笔记模式` and `对话模式` presets (provided `对话模式` strictly instructs `[[#P<n>|label]]` anchor citations and `笔记模式` strictly returns clean Markdown without conversational wrapper prose).
- Exact test file organization (updating `AgentPanel.test.tsx` -> `AiWorkspaceView.test.tsx` and `InlineAiPopover.test.tsx` -> `InNoteAiOverlay.test.tsx` plus unit tests for `appTools`, `inNoteDiff`, `noteAnchors`, `vaultStore` `ai_hub`/`in_note_ai_chat` navigation, and Rust `create_folder`).

---

## 8. Verification Plan

1. **Rust:** `cargo test --manifest-path src-tauri/Cargo.toml` (all existing 100 tests + new `create_folder` + snapshot revert tests) and `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` (0 warnings).
2. **Frontend:** `pnpm test` (Vitest coverage for `appTools`, `delete_note` always-ask enforcement, `AiWorkspaceView`, `inNoteDiff` inline/block hunks + single-step undo + `"pre_ai"` snapshot, `AiDiffDecoration` no-mutation-until-confirm + stale-edit clear, `noteAnchors` indexing/parsing/fallback, `InNoteAiOverlay` dual-mode switching + anchor jump + Back/Forward restore to exact conversation, and right-sidebar removal), `pnpm typecheck`, and `pnpm build`.
3. **Standalone Release Build:** `pnpm tauri build --no-bundle` producing updated zero-console `src-tauri\target\release\mynotion.exe`.
