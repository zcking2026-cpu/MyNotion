# MyNotion Milestone 2.1 Implementation Plan: Autonomous In-Note AI Routing, Editorial AI Workspace Redesign & Custom AI Shortcuts

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** Upgrade In-Note AI (`Ctrl+J`) to autonomously decide Discuss vs Note-Edit mode and edit scope via native LLM tool calling (`propose_note_edit`) in a minimal floating capsule, redesign `AiWorkspaceView` into a spacious Apple Editorial single-canvas Spotlight layout (no permanent double sidebar), and add click-to-record customizable AI shortcuts in Settings → General.

**Architecture:** `src/lib/shortcuts.ts` provides unified shortcut parsing/matching/formatting persisted via `global.sqlite` (`shortcuts.ai_workspace`, `shortcuts.in_note_ai`) and hydrated in `editorStore.ts`, driving `GeneralSettings`, `NotionEditor`, `WorkspaceLayout`, `Sidebar`, `CommandPalette`, and `BubbleMenuBar`. `AiWorkspaceView` removes its permanent 220px left rail in favor of an on-demand History popover/drawer, centered Spotlight hero + elevated composer in empty state, quiet top-bar Model/MCP pills, and clean `TabBar` hiding `Split`/`Outline` in AI view. `InNoteAiOverlay` replaces manual mode/scope toggles with `src/lib/ai/inNoteRouter.ts` (`propose_note_edit` native tool + `<mynotion_edit>` fallback directive) so AI stays in Discuss mode when clarifying/diagnosing and seamlessly transitions into in-document red/green `AiDiffDecoration` preview when editing intent is clear.

**Tech Stack:** React 19, TypeScript, Tailwind CSS v4, Zustand (`editorStore`, `vaultStore`, `aiStore`, `inNoteAiStore`), Tiptap v3 / ProseMirror, Lucide React, Vitest + React Testing Library, Tauri v2.

**Spec:** `docs/superpowers/specs/2026-11-30-ai-ux-polish-and-shortcuts-design.md`

## Global Constraints

- **Zero decorative emojis** across all UI copy, presets, badges, and empty states (Lucide icons only).
- **Zero unapproved document mutation:** `propose_note_edit` renders in-doc red/green diffs purely via `AiDiffDecoration` without modifying `editor.state.doc` until explicit user confirmation (which captures `"pre_ai"` version snapshot and applies via single `closeHistory` undo transaction).
- **Windows Toolchain:** Run all frontend commands via `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" <cmd>` (never bare `pnpm`/`npm`). Preserve Rust tests/clippy (`102` tests, `0` warnings) and zero-console `mynotion.exe` build.
- **Accessibility & Motion:** Respect `prefers-reduced-motion: reduce`, IME composition guards, `Escape` closing, and keyboard-navigable shortcut recording.

## Review Focus

1. **Shortcut recording & runtime conflict safety:** Recording a shortcut in `GeneralSettings` must not trigger the active shortcut while recording, must reject invalid bare keys or duplicate AI shortcuts, and must take effect immediately inside `NotionEditor` without remounting. Pinned in Task 1 (`shortcuts.test.ts`, `GeneralSettings.test.tsx`, `NotionEditor.test.tsx`).
2. **Shift+letter `event.key` vs `event.code` matching on Windows:** Pressing `Ctrl+Shift+I` or `Ctrl+Shift+1` reports uppercase `"I"` or `"!"` in `event.key`; `matchesShortcut` and `shortcutFromKeyboardEvent` must normalize cleanly across Windows/macOS keyboards. Pinned in Task 1 (`shortcuts.test.ts`).
3. **History popover outside-click & Escape isolation in `AiWorkspaceView`:** Opening the on-demand History drawer/popover and clicking a session must switch cleanly without duplicate `chatListMessages`, auto-close on select, and close on `Escape` / outside click without interfering with the composer or `WindowControls`. Pinned in Task 2 (`AiWorkspaceView.test.tsx`).
4. **In-Note AI multi-turn pivot & malformed tool call resilience:** If the LLM outputs partial prose + malformed `propose_note_edit` arguments or an unknown `block_id`, `inNoteRouter.ts` must gracefully fall back to conversational text or safe cursor/selection scope rather than crashing or losing user input; and Turn 1 Discuss -> Turn 2 `"按刚才建议修改第3段"` -> `propose_note_edit({ scope: "block", block_id: "P3" })` must target `P3` cleanly. Pinned in Task 3 (`inNoteRouter.test.ts`, `InNoteAiOverlay.test.tsx`).

---

### Task 1: Custom AI Keyboard Shortcuts Engine, Store Persistence, Settings Recorder & Dynamic Wiring

**Files:**
- Create: `src/lib/shortcuts.ts`
- Modify: `src/stores/editorStore.ts`
- Modify: `src/components/settings/GeneralSettings.tsx`
- Modify: `src/components/editor/NotionEditor.tsx`
- Modify: `src/components/editor/BubbleMenuBar.tsx`
- Modify: `src/components/workspace/Sidebar.tsx`
- Modify: `src/components/workspace/CommandPalette.tsx`
- Modify: `src/components/workspace/WorkspaceLayout.tsx`
- Create Test: `src/lib/__tests__/shortcuts.test.ts`
- Modify Tests: `src/components/settings/__tests__/GeneralSettings.test.tsx`, `src/components/editor/__tests__/NotionEditor.test.tsx`, `src/components/workspace/__tests__/PageHeaderAndSidebar.test.tsx`, `src/components/ai/__tests__/AiWorkspaceView.test.tsx`

**Interfaces:**
- Produces `src/lib/shortcuts.ts`:
  - `DEFAULT_AI_WORKSPACE_SHORTCUT = "Ctrl+Shift+I"`
  - `DEFAULT_IN_NOTE_AI_SHORTCUT = "Ctrl+J"`
  - `ParsedShortcut`, `parseShortcut`, `normalizeShortcut`, `formatShortcutLabel`, `shortcutFromKeyboardEvent`, `matchesShortcut`, `validateAiShortcut`
- Produces `editorStore.ts`:
  - `aiWorkspaceShortcut: string`, `inNoteAiShortcut: string`
  - `setAiWorkspaceShortcut(shortcut: string): Promise<void>`
  - `setInNoteAiShortcut(shortcut: string): Promise<void>`
  - `resetAiShortcuts(): Promise<void>`

- [ ] **Step 1: Write failing tests for `shortcuts.ts`, `GeneralSettings` recorder, and dynamic `NotionEditor`/`WorkspaceLayout` shortcut execution**
- [ ] **Step 2: Implement `src/lib/shortcuts.ts`, hydrate/persist in `editorStore.ts`, add click-to-record Keyboard Shortcuts section in `GeneralSettings.tsx`, and wire dynamic matching & labels across `NotionEditor`, `BubbleMenuBar`, `Sidebar`, `CommandPalette`, and `WorkspaceLayout` (ensuring active recording inside Settings never triggers global AI shortcuts)**
- [ ] **Step 3: Run `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test && & "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck && & "$env:LOCALAPPDATA\pnpm\pnpm.exe" build` and commit**

---

### Task 2: Editorial Single-Canvas `AiWorkspaceView` Redesign & Clean `TabBar`

**Files:**
- Modify: `src/components/ai/AiWorkspaceView.tsx`
- Modify: `src/components/workspace/TabBar.tsx`
- Modify Tests: `src/components/ai/__tests__/AiWorkspaceView.test.tsx`, `src/App.test.tsx`, `src/components/workspace/__tests__/PageHeaderAndSidebar.test.tsx`

**Interfaces:**
- Keeps `AiWorkspaceViewProps` backwards-compatible (`onOpenNoteCitation`, `onOpenSettings`, `appToolHost`, `externalTools`, `executeExternalTool`, `mcpResources`, `mcpPrompts`, `onReadMcpResource`, `onRunMcpPrompt`) and adds optional `onOpenMcpSettings?: () => void` (wired from `WorkspaceLayout.tsx` if needed, falling back cleanly to `onOpenSettings`).

- [ ] **Step 1: Update tests in `AiWorkspaceView.test.tsx` and `PageHeaderAndSidebar.test.tsx` verifying single-canvas layout (no permanent 220px left rail), on-demand History popover/drawer (open, search, switch without duplicate `chatListMessages`, rename, delete, auto-close on select, Escape/outside close), centered Spotlight empty state (greeting + elevated composer + 4 single-line pills), top-bar Model & MCP pills (zero duplicate `Settings` / `"AI Workspace"` headers), and hidden `Split`/`Outline` buttons in `TabBar` when `aiHubOpen`**
- [ ] **Step 2: Redesign `AiWorkspaceView.tsx` and `TabBar.tsx` (and thread `onOpenMcpSettings` in `WorkspaceLayout.tsx`) following Apple Editorial visual craft with zero decorative emojis**
- [ ] **Step 3: Run `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test && & "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck && & "$env:LOCALAPPDATA\pnpm\pnpm.exe" build` and commit**

---

### Task 3: Autonomous In-Note AI Router (`inNoteRouter.ts`) & Minimal Capsule `InNoteAiOverlay`

**Files:**
- Create: `src/lib/ai/inNoteRouter.ts`
- Modify: `src/components/ai/InNoteAiOverlay.tsx`
- Modify: `src/components/workspace/WorkspaceLayout.tsx` (if minor prop alignment needed for restored discuss/handoff)
- Create Test: `src/lib/ai/__tests__/inNoteRouter.test.ts`
- Modify Test: `src/components/ai/__tests__/InNoteAiOverlay.test.tsx`

**Interfaces:**
- Consumes: `indexEditorBlocks`, `formatIndexedBlocksForDiscuss`, `parseDiscussAnchors`, `resolveAnchorBlockPos` (`noteAnchors.ts`), `resolveEditTargetRange`, `computeInNoteDiffHunks`, `applyInNoteDiffHunksToEditor` (`inNoteDiff.ts`), `setAiDiffDecorations`, `clearAiDiffDecorations` (`AiDiffDecoration.ts`).
- Produces `src/lib/ai/inNoteRouter.ts`:
  - `PROPOSE_NOTE_EDIT_TOOL_NAME = "propose_note_edit"`
  - `PROPOSE_NOTE_EDIT_TOOL: LlmToolDefinition`
  - `ProposedNoteEdit` (`{ scope: "selection" | "paragraph" | "cursor" | "block" | "whole_note"; blockId?: string; replacementMarkdown: string; summary?: string }`)
  - `buildInNoteSystemPrompt(params)`
  - `parseProposedEditFromToolCall(toolCall)`
  - `parseFallbackEditDirective(text)`
  - `resolveProposedEditTarget(editor, trigger, proposal)`

- [ ] **Step 1: Write failing tests in `src/lib/ai/__tests__/inNoteRouter.test.ts` and update `src/components/ai/__tests__/InNoteAiOverlay.test.tsx`**
  - Verify zero manual mode/scope switcher buttons exist in `InNoteAiOverlay`.
  - Verify Turn 1 clear edit request (`"扩写这段"` / `"润色全文"`) triggers LLM `propose_note_edit` tool call -> auto-enters in-doc red/green diff preview over the AI-chosen scope (`selection`, `cursor`, `block` `P3`, or `whole_note`) without mutating `editor.state.doc`, commits with `"pre_ai"` snapshot + single `Ctrl+Z` undo.
  - Verify Turn 1 diagnostic/ambiguous request (`"找找段落问题"` / `"改一下这里"`) stays in Discuss mode without calling `propose_note_edit`, renders clickable `[[#P2|...]]` anchors -> anchor jump + `.mn-ai-anchor-highlight` + global Back (`Alt+←` / `‹`) restores exact conversation -> Turn 2 user replies `"好，帮我把第2段按你的建议改了"` -> AI calls `propose_note_edit({ scope: "block", block_id: "P2", ... })` -> seamlessly switches into in-doc red/green diff review on `P2`!
  - Verify `<mynotion_edit scope="whole_note">...</mynotion_edit>` fallback directive works for non-tool-calling models, and malformed tool args degrade safely to text reply without crashing.
  - Preserve all `src/lib/ai/diff.ts` unit tests and existing invalidation/slow-save/Escape/zero-emoji guards.
- [ ] **Step 2: Implement `src/lib/ai/inNoteRouter.ts` and redesign `src/components/ai/InNoteAiOverlay.tsx` as a minimal Apple command capsule with autonomous tool routing & slim Diff Review Dock**
- [ ] **Step 3: Run `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test && & "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck && & "$env:LOCALAPPDATA\pnpm\pnpm.exe" build` and commit**

---

### Task 4: Full Verification Gate, Whole-Branch Review & Standalone Release `mynotion.exe` Build

- [ ] **Step 1: Run complete Rust (`cargo test`, `cargo clippy --all-targets -- -D warnings`) and Frontend (`pnpm test`, `pnpm typecheck`, `pnpm build`) verification**
- [ ] **Step 2: Perform Final Whole-Branch Review (+ single fix wave + scoped re-review if needed)**
- [ ] **Step 3: Build standalone zero-console `D:\Project\mynotion\src-tauri\target\release\mynotion.exe` (`pnpm tauri build --no-bundle`)**
