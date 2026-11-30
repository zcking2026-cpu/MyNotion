# MyNotion Milestone 2.1 Design Spec: Autonomous In-Note AI Routing, Editorial AI Workspace Redesign & Custom AI Shortcuts

**Date:** 2026-11-30
**Branch (planned):** `feat/m2-ai-ux-polish-and-shortcuts` (forked from `main` at `5952fec`)

---

## 1. Intent & Why

Real-world visual and interaction testing of Milestone 2 revealed three concrete UX upgrades needed for daily desktop use:

1. **In-Note AI (`Ctrl+J`) should detect intent and scope autonomously** instead of forcing the user to manually toggle `笔记模式 | 对话模式` and `光标处 | 整篇笔记` before typing. When intent is ambiguous or conversational, AI stays in Discuss mode (asking clarifying questions or returning clickable `[P1..Pn]` paragraph anchors with global Back/Forward return); the moment editing intent is clear (either on Turn 1 or after clarifying in Turn 2+), AI invokes `propose_note_edit` to switch seamlessly into in-document red/green Diff preview over the right scope (`selection`, `paragraph`, `cursor`, `block`, or `whole_note`).
2. **Full-Canvas `AiWorkspaceView` needs an Apple Editorial / Spotlight-grade visual overhaul:** remove the permanent 220px second sidebar (eliminating 460px of double-sidebar clutter, 3× repeated `"AI Workspace"` titles, and duplicate bottom `Settings` buttons), hide irrelevant `Split`/`Outline` buttons in `TabBar`, center the greeting + elevated composer + lightweight single-line prompt chips in empty state, and move chat history into a clean on-demand drawer/popover.
3. **Customizable AI Shortcuts in Settings → General:** let users record and persist custom keyboard shortcuts for both **Open AI Workspace** (default `Ctrl+Shift+I`, with bare `Ctrl+I` outside editables still supported when default) and **In-Note AI** (default `Ctrl+J`), syncing dynamically across `WorkspaceLayout`, `NotionEditor`, `BubbleMenuBar`, `Sidebar`, and `CommandPalette`.

---

## 2. Approaches Considered

### Approach A (Selected): Native LLM Tool Routing (`propose_note_edit`) + Single-Canvas Spotlight AI Hub + Shared `shortcuts.ts` Engine
- **In-Note AI Routing:** Pass a single built-in tool `propose_note_edit({ scope, block_id?, replacement_markdown, summary })` to `llmStreamChat` (with a lightweight `<mynotion_edit scope="..." block_id="...">...</mynotion_edit>` text-directive fallback for models that emit inline markup instead of native tool calls). No manual mode/scope switchers; AI decides autonomously per turn and can seamlessly pivot from Discuss to Note Edit in multi-turn conversations.
- **AI Workspace UI:** Single spacious canvas with a minimal quiet canvas top bar (History drawer toggle + `+ New Chat` on left, sleek Model selector pill + MCP dot on right), vertically centered Spotlight-style hero + rounded-2xl composer + 4 lightweight horizontal prompt pills in empty state, transitioning smoothly to a clean bottom dock once messages exist.
- **Shortcuts:** `src/lib/shortcuts.ts` (`parseShortcut`, `matchesShortcut`, `formatShortcutLabel`, `validateAiShortcut`) persisted via `global.sqlite` (`shortcuts.ai_workspace`, `shortcuts.in_note_ai`) and hydrated in `editorStore.ts`, editable via Click-to-Record keycaps in `GeneralSettings.tsx`.

### Approach B (Rejected): Frontend Regex Intent Classifier + Keeping Permanent Session Rail
- Keyword heuristics misclassify ambiguous prompts like `"改一下这里"` or `"看看第三段通顺吗"`, cannot naturally pivot from Turn 1 discussion to Turn 2 editing, and keeping a permanent second sidebar preserves the double-sidebar visual clutter.

---

## 3. Detailed Design

### 3.1 Autonomous In-Note AI (`InNoteAiOverlay.tsx` + `src/lib/ai/inNoteRouter.ts`)
- **Single Minimal Floating Capsule (`max-w-[560px]`):**
  - **Idle / Prompting State:** One clean row (`Sparkles` + borderless input `"让 AI 编辑、续写，或分析这篇笔记..."` + subtle selected-text chip `已选 N 字` only when text is selected + circular/pill Send button + subtle `配置模型` pill only when unconfigured + close `X`). Below the input (when no conversation/diff yet): a single clean wrap row of 5 lightweight unified quick pills (`扩写润色`, `精简提炼`, `找出段落问题`, `校对语病`, `整理成表格`). Zero manual `笔记模式 | 对话模式` or `光标处 | 整篇笔记` switchers.
  - **System Prompt & Tool Contract (`inNoteRouter.ts`):**
    - Always injects numbered blocks `[P1..Pn]` (via `indexEditorBlocks` + `formatIndexedBlocksForDiscuss`), plus explicit cursor/selection metadata (`selection` text + block IDs, or `cursor` block ID `P<k>` and whether cursor line is empty).
    - Exposes native tool `propose_note_edit`:
      ```json
      {
        "scope": "selection | paragraph | cursor | block | whole_note",
        "block_id": "Optional P<n> when scope is 'block' or 'paragraph'",
        "replacement_markdown": "Clean Markdown replacement or insertion content",
        "summary": "Brief one-line description of the proposed edit"
      }
      ```
    - **Decision Rules in System Prompt:**
      - If the user asks questions, requests diagnosis/critique/proofreading, OR their editing intent/target is ambiguous -> reply conversationally WITHOUT calling `propose_note_edit`, citing passages with `[[#P<n>|简短说明]]` anchors or asking a crisp clarifying question.
      - If the user clearly wants text written, expanded, rewritten, condensed, translated, formatted, or fixed (including after clarifying in Turn 2+ of a conversation!) -> call `propose_note_edit` with the exact `scope` (choosing `selection` when editing selected text, `cursor` when inserting/continuing at cursor, `paragraph`/`block` when targeting a specific paragraph `P<n>`, or `whole_note` when editing/restructuring/polishing the entire note).
    - **Fallback Directive Parser (`parseFallbackEditDirective`):** If a non-tool-calling model returns `<mynotion_edit scope="..." block_id="...">...</mynotion_edit>`, parse it into the identical `ProposedNoteEdit` structure cleanly.
  - **Seamless Mode Transitions:**
    - **Discuss Output:** Expands smoothly into a clean multi-turn editorial conversation pane with clickable `MapPin` paragraph anchor pills (clicking still jumps, highlights with `.mn-ai-anchor-highlight`, pushes `{ kind: "in_note_ai_chat" }`, and returns via Back `‹` / `Alt+←` / mouse side button!). Secondary `PenLine` icon on an anchor prefills `"请修改第 N 段：..."` and submits directly (so AI calls `propose_note_edit` for that block!).
    - **Edit Proposal (`propose_note_edit` invoked):** Resolves target range (`selection`, `paragraph`, `cursor`, `block` via `resolveAnchorBlockPos(editor, block_id)`, or `whole_note`), computes hunks via `computeInNoteDiffHunks`, renders in-document red/green decorations via `setAiDiffDecorations` (zero doc mutation prior to confirmation!), and collapses the overlay into a slim **Diff Review Dock**:
      - Quiet scope badge (e.g. `修改预览 · 整篇笔记` / `修改预览 · 第 3 段` / `修改预览 · 选中文本`) + `+N / -M` stats.
      - Primary `采用修改` / `应用已选修改` (saves `"pre_ai"` version snapshot first, single `closeHistory` undo transaction), `继续调整` (switches back to inline input keeping full chat history so user can say `"再简短一点"` or `"改成改全文"`), and `放弃` (`Escape`).

### 3.2 Editorial Redesign of Full-Canvas `AiWorkspaceView` & `TabBar`
- **Remove permanent 220px left session rail:** The AI conversation fills 100% of `<main>` cleanly.
- **Clean Canvas Top Bar (`h-11 px-4`, no bottom heavy divider):**
  - Left: compact `History` drawer toggle button (shows session count subtly on hover; clicking opens a sleek `.mn-animate-pop` slide-over/popover history panel anchored top-left with search, inline rename, delete, and auto-close on session select) + quiet `+ New Chat` icon button.
  - Right: borderless **Model selector pill** (dropdown of configured LLM providers, or subtle accent `配置模型` pill if none configured) + quiet `MCP` status pill (dot + server count, clicking opens Settings → MCP). Zero repeated `"AI Workspace"` headers and zero duplicate `Settings` buttons!
- **`TabBar.tsx` when `aiHubOpen`:** Hide irrelevant `Split` and `Outline` buttons (instead of rendering greyed-out disabled buttons), keeping only Back/Forward `‹ ›`, quiet `AI` breadcrumb, and `WindowControls`.
- **Empty State (Centered Spotlight Hero):**
  - Vertically centered container (`max-w-[680px] mx-auto w-full px-6`):
    - Quiet refined heading (`有什么可以帮你？`, `text-[24px] font-semibold tracking-[-0.025em]`).
    - **Centered Elevated Composer (`rounded-2xl`):** Soft elevated surface (`bg-[var(--mn-surface)]`), subtle `1px` border (`border-[var(--mn-border-strong)]`), calm ambient shadow (`shadow-[var(--mn-shadow-md)]`), focus ring on accent, multi-line auto-grow textarea, and clean bottom utility row inside the composer (`@` Context button, compact detachable `Last Active Note` pill, circular/pill Send button).
    - Below composer: 4 lightweight single-line pill suggestions (`搜索并总结`, `整理归类与标签`, `汇总未完成待办`, `排查重复笔记`) — zero heavy 2-line boxed SaaS cards, zero full-width empty void!
- **Active Conversation State:**
  - Smoothly docks composer cleanly at the bottom (`max-w-[740px] mx-auto w-full pb-5 px-6`, no harsh full-width horizontal divider) below a spacious centered message stream (`max-w-[740px] mx-auto`).

### 3.3 Customizable AI Keyboard Shortcuts (`src/lib/shortcuts.ts` + `editorStore.ts` + `GeneralSettings.tsx`)
- **Defaults & Persistence (`global.sqlite`):**
  - `shortcuts.ai_workspace` -> default `"Ctrl+Shift+I"`
  - `shortcuts.in_note_ai` -> default `"Ctrl+J"`
- **`src/lib/shortcuts.ts`:**
  - `DEFAULT_AI_WORKSPACE_SHORTCUT = "Ctrl+Shift+I"`
  - `DEFAULT_IN_NOTE_AI_SHORTCUT = "Ctrl+J"`
  - `ParsedShortcut`, `parseShortcut`, `normalizeShortcut`, `formatShortcutLabel`, `shortcutFromKeyboardEvent`, `matchesShortcut`, `validateAiShortcut` (requires at least one non-Shift modifier like `Ctrl`/`Alt` or `Ctrl+Shift`, rejects bare letters/digits/Space/Enter/Escape/Tab, warns/rejects duplicate across the two AI shortcuts).
- **`editorStore.ts`:**
  - Hydrates `aiWorkspaceShortcut` and `inNoteAiShortcut` inside `hydrateUiSettings()`, exposes `setAiWorkspaceShortcut(shortcut)`, `setInNoteAiShortcut(shortcut)`, and `resetAiShortcuts()`.
- **`GeneralSettings.tsx`:**
  - Adds a clean **Keyboard Shortcuts** section with two rows:
    1. `打开 AI 工作区` — click-to-record keycap button + `恢复默认`
    2. `呼出笔记内 AI` — click-to-record keycap button + `恢复默认`
  - Recording state displays `"请按下组合键... (Esc 取消)"`, captures the next valid modifier+key combo, shows inline validation message if invalid or conflicting with the other AI shortcut, and persists immediately on valid input.
- **Dynamic Runtime Wiring:**
  - `WorkspaceLayout.tsx` uses `matchesShortcut(e, aiWorkspaceShortcut)` (plus keeps non-editable bare `Ctrl+I` convenience only when `aiWorkspaceShortcut === DEFAULT_AI_WORKSPACE_SHORTCUT` and not colliding with `inNoteAiShortcut`) and `matchesShortcut(e, inNoteAiShortcut)` for window-level In-Note AI fallback.
  - `NotionEditor.tsx` checks `matchesShortcut(e, useEditorStore.getState().inNoteAiShortcut)` cleanly in ProseMirror `handleKeyDown` (replacing hardcoded `Mod-j`) so changing the In-Note AI shortcut takes effect immediately inside the editor without reloading!
  - `Sidebar.tsx`, `CommandPalette.tsx`, and `BubbleMenuBar.tsx` display `formatShortcutLabel(...)` dynamically.

---

## 4. Verification Plan
- `cargo test --manifest-path src-tauri/Cargo.toml` & `cargo clippy --all-targets -- -D warnings` (0 warnings).
- `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test` (unit tests for `shortcuts.ts`, `inNoteRouter.ts`, updated `GeneralSettings.test.tsx`, `AiWorkspaceView.test.tsx`, `InNoteAiOverlay.test.tsx`, `PageHeaderAndSidebar.test.tsx`, `NotionEditor.test.tsx`), `typecheck`, `build`.
- Rebuild standalone zero-console `src-tauri\target\release\mynotion.exe` (`pnpm tauri build --no-bundle`).
