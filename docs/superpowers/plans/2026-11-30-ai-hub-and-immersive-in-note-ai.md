# MyNotion Milestone 2 Implementation Plan: Full-Canvas AI Workspace & Immersive Dual-Mode In-Note AI

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the right-hand AI sidebar, promote AI to a dedicated left-menu full-canvas Workspace with tiered program-wide Vault + App + MCP control, and upgrade `Ctrl+J` inside notes to an immersive dual-mode assistant (`笔记模式` with in-document ProseMirror red/green diff review + `对话模式` with clickable paragraph anchors and global Back/Forward return-to-chat navigation).

**Architecture:** The full-canvas `AiWorkspaceView` renders in `WorkspaceLayout`'s `<main>` and registers as `{ kind: "ai_hub" }` inside `vaultStore`'s global `NavEntry` Back/Forward stack, backed by 11 Rust Vault tools (adding `create_folder`), 7 client-side App Control tools (`source: "app"`, deferred UI navigation on turn completion so mid-turn approvals never deadlock), MCP tools, and enforced always-confirm guards on `delete_note`. Inside notes, `InNoteAiOverlay` (`Ctrl+J`) pairs an in-document `AiDiffDecoration` ProseMirror plugin (plain-text word-level inline fast-path + atomic slice/block escalation, zero doc mutation before confirmation, `"pre_ai"` snapshot + single `closeHistory` undo) with a read-only `对话模式` (`noteAnchors.ts` `[P1..Pn]` indexing, `AiAnchorHighlight` pulse, `{ kind: "in_note_ai_chat" }` Back/Forward restoration, and one-click handoff to `笔记模式`).

**Tech Stack:** Rust / Tauri v2 (`vault_tools.rs`, `snapshots.rs`), React 19, TypeScript, Tailwind CSS v4, Zustand (`vaultStore`, `aiStore`, `editorStore`, `inNoteAiStore`), Tiptap v3 / ProseMirror (`Decoration`, `DecorationSet`, `Plugin`, `closeHistory`), `diff@^9` (`diffWordsWithSpace`, `diffArrays`), Lucide React, Vitest + React Testing Library.

**Spec:** `docs/superpowers/specs/2026-11-30-ai-hub-and-immersive-in-note-ai-design.md`

## Global Constraints

- **Pure Vault on disk:** Vault directory stores only `.md` files and `assets/`; chat sessions, tool policies, and version snapshots live exclusively in AppData SQLite (`vault.sqlite` / `global.sqlite`).
- **Zero decorative emojis:** All UI labels, presets, empty states, badges, and tool summaries use Lucide icons and Apple Editorial typography (`--mn-*` CSS variables) only.
- **Tiered Approval Invariant:** Tier 1 read-only Vault tools & reversible App Control tools (`source: "app"`) auto-execute unless explicitly `"disabled"`; Tier 2 mutating non-delete Vault tools & MCP tools preview/confirm with optional per-Vault `"always_allow"`; Tier 3 `delete_note` ALWAYS confirms (`requireAlwaysConfirm: true`), never permits `"always_allow"`, moves files to OS Trash, and supports snapshot revert.
- **Zero Unapproved Document Mutation:** `笔记模式` renders inline red/green diffs solely via ProseMirror decorations; `editor.state.doc` and disk files remain untouched until explicit user confirmation, which records a `"pre_ai"` version snapshot before applying a single `closeHistory` transaction.
- **Windows Toolchain & Safety:** Run frontend commands in PowerShell via `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" <cmd>` (never bare `pnpm`/`npm`). Keep `windows_subsystem = "windows"`, `CREATE_NO_WINDOW`, `#[tauri::command]` strictly inside `pub mod commands`, Vault path sandboxing, and `@media (prefers-reduced-motion: reduce)` CSS support.

## Review Focus

1. **Mid-turn navigation + pending approval deadlock:** When an AI turn invokes `app_open_note` / `app_open_folder_view` / `app_open_modal` AND a Tier 2/3 tool (`edit_note`, `delete_note`) in the same turn, UI navigation must defer until `runAgentTurn` completes with zero pending approvals (and manually clicking away while `agentStatus === "awaiting_approval"` must surface a visible top recovery banner). Pinned in Task 2 (`aiStore`) and Task 3 (`AiWorkspaceView.test.tsx`).
2. **`delete_note` stale `"always_allow"` policy bypass:** Even if SQLite already contains `policy = "always_allow"` for `delete_note`, `runAgentTurn` must coerce it to `"ask"`, `aiStore` must refuse persisting `"always_allow"` for it, and `ToolApprovalCard` must never render `"Always Allow in This Vault"` for it. Pinned in Task 1 (`agentLoop.test.ts`), Task 2 (`aiStore`), and Task 3 (`AiWorkspaceView.test.tsx`).
3. **Formatted / `[[wikilink]]` / `$math$` selection & multi-block output in `笔记模式`:** Selecting a paragraph containing marks or inline atom nodes (`wikilink`, `mathInline`) or receiving multi-block Markdown (`重构排版` / `代码 / 表格`) must cleanly escalate to atomic slice/block diff hunks (never misaligning ProseMirror offsets or corrupting atoms) and undo cleanly in one `Ctrl+Z`. Pinned in Task 4 (`inNoteDiff.test.ts` & `NotionEditor.test.tsx`).
4. **Manual edits beneath active Diff preview or before Anchor jump:** Typing into ProseMirror while `AiDiffDecoration` is active must auto-clear the stale diff decorations to prevent position drift; editing earlier paragraphs before clicking an anchor from `对话模式` must still locate the target block via `anchorSnippet` fallback. Pinned in Task 4 (`NotionEditor.test.tsx` & `noteAnchors.test.ts`).
5. **Note move/rename or delete with suspended `in_note_ai_chat` in `navBackStack`:** Moving/renaming a note must update `relPath` across `navBackStack`, `navForwardStack`, and `inNoteAiStore` so Back restores the chat cleanly; deleting the note must prune `in_note_ai_chat` so Back skips to the previous valid entry without errors. Pinned in Task 2 (`vaultStore.test.ts`).

---

### Task 1: Rust `create_folder` Vault Tool & Snapshot Revert + Frontend AI Tool Types, App Control Tools & Tiered Loop Enforcement

**Files:**
- Modify: `src-tauri/src/ai/snapshots.rs` (add `RevertAction::RemoveEmptyDir` and revert execution)
- Modify: `src-tauri/src/ai/vault_tools.rs` (add 11th built-in tool `create_folder` + Rust unit tests)
- Modify: `src/lib/ai/types.ts` (add `source: "vault" | "app" | "mcp"`, `requireAlwaysConfirm?: boolean`, and Milestone 2 In-Note AI types)
- Create: `src/lib/ai/appTools.ts` (7 client-side App Control tool definitions, `AppToolHost` interface, `PendingPostTurnAction`, `createAppToolExecutor`)
- Modify: `src/lib/ai/agentLoop.ts` (support `source: "app"` auto-allow default unless `"disabled"`, enforce `requireAlwaysConfirm` for `delete_note`, update `DEFAULT_AGENT_SYSTEM_PROMPT`)
- Test: `src/lib/ai/__tests__/agentLoop.test.ts`
- Create Test: `src/lib/ai/__tests__/appTools.test.ts`

**Interfaces:**
- Consumes: Existing `VaultFs::resolve_safe`, `SnapshotStore`, `runAgentTurn` in `src/lib/ai/agentLoop.ts`, `diff` package.
- Produces:
  - Rust tool `create_folder` (`{ folder_rel: string }`, `mutating: true`, `default_policy: ApprovalPolicy::Ask`) + `RevertAction::RemoveEmptyDir { rel_path: String }`.
  - `src/lib/ai/types.ts`:
    - `ToolSource = "vault" | "app" | "mcp"`
    - `ToolDefinition.source?: ToolSource`, `ToolDefinition.requireAlwaysConfirm?: boolean`
    - `ToolInvocationRecord.source: ToolSource`, `ToolInvocationRecord.requireAlwaysConfirm?: boolean`
    - `InNoteAiMode = "edit" | "discuss"`
    - `InNoteEditScope = "selection" | "paragraph" | "cursor" | "whole_note"`
    - `InNoteDiffHunkStatus = "pending" | "accepted" | "rejected"`
    - `InNoteDiffHunk` (`{ id: string; kind: "inline" | "slice" | "block"; pmFrom: number; pmTo: number; deletedText: string; insertedText: string; status: InNoteDiffHunkStatus }`)
    - `IndexedNoteBlock` (`{ id: string; index: number; from: number; to: number; nodeType: string; text: string; snippet: string }`)
    - `InNoteChatMessage` (`{ id: string; role: "user" | "assistant"; text: string; reasoning?: string; createdAt: number }`)
  - `src/lib/ai/appTools.ts`:
    - `APP_TOOL_DEFINITIONS: ToolDefinition[]` (all 7 tools with `source: "app"`, `mutating: false`, `default_policy: "always_allow"`)
    - `PendingPostTurnAction` union (`open_note` | `open_folder_view` | `open_modal` | `navigate`)
    - `AppToolHost` interface & `executeAppTool(name, args, host)` returning `Promise<ExternalToolExecutionOutput>`
    - `ALWAYS_CONFIRM_TOOL_NAMES: ReadonlySet<string>` (`new Set(["delete_note"])`)

- [ ] **Step 1: Add Rust unit test for `create_folder` tool & empty-dir revert**

Add `test_create_folder_tool_creates_and_reverts_empty_dir_and_blocks_assets_or_traversal` in `src-tauri/src/ai/vault_tools.rs` verifying:
- `list_vault_tool_definitions()` includes `"create_folder"` (`mutating: true`, `default_policy: ApprovalPolicy::Ask`).
- Preview returns `applied: false`, `affected_paths: ["Projects/Q3"]` without creating directory on disk.
- Apply creates `Projects/Q3`, returns `snapshot_id: Some(...)`, and `revert_snapshot` removes `Projects/Q3` when empty (and refuses/leaves intact without deleting user files if a note was later added inside it).
- Rejects `"assets"`, `"assets/sub"`, and `"../outside"`.

- [ ] **Step 2: Run Rust test to verify failure**

Run: `cargo test --manifest-path src-tauri/Cargo.toml test_create_folder_tool`
Expected: FAIL (`create_folder` not yet implemented).

- [ ] **Step 3: Implement `RevertAction::RemoveEmptyDir` in `src-tauri/src/ai/snapshots.rs` and `create_folder` in `src-tauri/src/ai/vault_tools.rs`**

- In `snapshots.rs`, add `RevertAction::RemoveEmptyDir { rel_path: String }`. When reverting `RemoveEmptyDir`, safely resolve inside Vault and call `std::fs::remove_dir(&abs)` only if the directory exists and is empty (if non-empty or already removed, do not delete user files; return clean note/noop). Record only newly created directory segments (deepest first) when nested directories like `Projects/Q3` were created.
- In `vault_tools.rs`, add `create_folder` definition (`folder_rel: string`, required) and `run_create_folder`, validating non-empty normalized path via `fs.resolve_safe`, blocking root `assets` / `assets/...` (case-insensitive) and colliding existing files, creating missing segments with `create_dir_all`, and recording `RevertAction::RemoveEmptyDir` for each newly created segment (deepest-first).

- [ ] **Step 4: Run Rust tests & clippy**

Run: `cargo test --manifest-path src-tauri/Cargo.toml && cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
Expected: PASS (all existing + new Rust tests, 0 warnings).

- [ ] **Step 5: Write failing frontend tests for `appTools.ts` and `agentLoop.ts` tiered permissions**

- In `src/lib/ai/__tests__/appTools.test.ts`: test all 7 tools (`app_get_workspace_state`, `app_open_note`, `app_open_folder_view`, `app_toggle_favorite`, `app_set_ui_preferences`, `app_open_modal`, `app_navigate`), verifying immediate execution for state/prefs/favorite tools, immediate validation + `queuePostTurnAction` deferral for navigation/modal tools, and clean error outputs on missing notes or invalid params.
- In `src/lib/ai/__tests__/agentLoop.test.ts`:
  - `test_app_tools_auto_execute_without_approval_unless_disabled`: verifies `source: "app"` tool runs automatically even when `getToolApprovalPolicy` returns `"ask"` for unknown tools, and is blocked only when `"disabled"`.
  - `test_delete_note_enforces_always_ask_even_when_stored_policy_is_always_allow`: verifies when `getToolApprovalPolicy("delete_note")` returns `"always_allow"`, `runAgentTurn` still calls `requestApproval` with `requireAlwaysConfirm: true`, and if decision is `{ action: "always_allow" }` it executes once WITHOUT calling `setToolApprovalPolicy("delete_note", "always_allow")`.

- [ ] **Step 6: Run Vitest on focused tests to verify failure**

Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/lib/ai/__tests__/appTools.test.ts src/lib/ai/__tests__/agentLoop.test.ts`
Expected: FAIL.

- [ ] **Step 7: Implement `src/lib/ai/types.ts`, `src/lib/ai/appTools.ts`, and `src/lib/ai/agentLoop.ts`**

- Update `src/lib/ai/types.ts` with the Interfaces listed above (`PendingApprovalRequest` in `agentLoop.ts` also gains `source: ToolSource` and `requireAlwaysConfirm?: boolean`).
- Create `src/lib/ai/appTools.ts` implementing `APP_TOOL_DEFINITIONS` (7 tools), `ALWAYS_CONFIRM_TOOL_NAMES`, `PendingPostTurnAction`, `AppToolHost`, and `executeAppTool`.
- Update `src/lib/ai/agentLoop.ts`:
  - Preserve `tool.source ?? "mcp"` on `externalToolMap` (stop clobbering `"app"` into `"mcp"`!).
  - When `extDef?.source === "app"` and `extDef.default_policy === "always_allow"`: query `getPolicyFn(rec.name)` only to honor `"disabled"`; treat `"ask"` (default unknown-tool fallback from Rust DB) as `"always_allow"` for `source: "app"` tools.
  - Determine `requireAlwaysConfirm = Boolean(extDef?.requireAlwaysConfirm || ALWAYS_CONFIRM_TOOL_NAMES.has(rec.name))`. When `requireAlwaysConfirm` is true and `policy === "always_allow"`, coerce `policy = "ask"`; pass `requireAlwaysConfirm` on `PendingApprovalRequest` & `ToolInvocationRecord`; ignore persisting `"always_allow"` if `decision.action === "always_allow"`.
  - Update `DEFAULT_AGENT_SYSTEM_PROMPT` to describe full-workspace Vault + App Control + MCP capabilities cleanly (zero emojis).

- [ ] **Step 8: Run full Rust + Frontend test & typecheck verification and commit**

Run: `cargo test --manifest-path src-tauri/Cargo.toml && & "$env:LOCALAPPDATA\pnpm\pnpm.exe" test && & "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck`
Expected: PASS, 0 errors.
Commit: `feat(ai): add Rust create_folder tool, client App Control tools, and tiered delete_note approval enforcement`

---

### Task 2: Unified Navigation & Store Architecture (`inNoteAiStore`, `vaultStore`, `aiStore`)

**Files:**
- Create: `src/stores/inNoteAiStore.ts` (transient bounded store for suspended `SavedInNoteDiscussSession` chats)
- Modify: `src/stores/vaultStore.ts` (`NavEntry` extended with `ai_hub`, `in_note_ai_chat`, optional `anchorBlockId`/`anchorSnippet`; `aiHubOpen`, `openAiHub`, `closeAiHub`, `jumpToNoteAnchorFromDiscuss`, `pendingInNoteChatRestore`, `pendingAnchorHighlight`, path remap/pruning)
- Modify: `src/stores/aiStore.ts` (wire `APP_TOOL_DEFINITIONS` + `executeAppTool` + `PendingPostTurnAction` turn-end deferral, block `always_allow` for `delete_note`, expose `pendingPostTurnAction` / `clearPendingPostTurnAction`)
- Create Test: `src/stores/__tests__/inNoteAiStore.test.ts`
- Modify Test: `src/stores/__tests__/vaultStore.test.ts`

**Interfaces:**
- Consumes: `APP_TOOL_DEFINITIONS`, `executeAppTool`, `AppToolHost`, `PendingPostTurnAction`, `ALWAYS_CONFIRM_TOOL_NAMES` from Task 1.
- Produces:
  - `src/stores/inNoteAiStore.ts`: `SavedInNoteDiscussSession`, `useInNoteAiStore` (`sessionsById`, `saveSession`, `getSession`, `renameNotePath`, `removeByNotePath`, `clearAll`).
  - `src/stores/vaultStore.ts`:
    - `NavEntry` union including `{ kind: "note"; relPath: string; anchorBlockId?: string; anchorSnippet?: string }`, `{ kind: "ai_hub"; sessionId?: string | null }`, `{ kind: "in_note_ai_chat"; relPath: string; chatId: string }`.
    - `aiHubOpen: boolean`
    - `openAiHub: (sessionId?: string | null) => void`
    - `closeAiHub: () => void`
    - `jumpToNoteAnchorFromDiscuss: (params: { relPath: string; tabId: string; pane: "primary" | "split"; chatId: string; anchorBlockId: string; anchorSnippet: string }) => void`
    - `pendingInNoteChatRestore: { chatId: string; relPath: string; nonce: number } | null` & `clearPendingInNoteChatRestore: () => void`
    - `pendingAnchorHighlight: { relPath: string; blockId: string; snippet?: string; nonce: number } | null` & `clearPendingAnchorHighlight: () => void`
  - `src/stores/aiStore.ts`:
    - `pendingPostTurnAction: PendingPostTurnAction | null`
    - `clearPendingPostTurnAction: () => void`
    - `sendPrompt` accepts optional `appToolHost?: AppToolHost` (merging `APP_TOOL_DEFINITIONS` with MCP/external tools and dispatching `"app"` tools to `executeAppTool` while queueing navigation/modal actions until turn completion with zero pending approvals).

- [ ] **Step 1: Write failing unit tests for `inNoteAiStore` and `vaultStore` AI Hub / In-Note Chat Back-Forward navigation**

- In `src/stores/__tests__/inNoteAiStore.test.ts`: verify saving/retrieving sessions, FIFO cap at 20 sessions, `renameNotePath` (case-insensitive on Windows-style slashes), `removeByNotePath`, and `clearAll`.
- In `src/stores/__tests__/vaultStore.test.ts`:
  - `test_ai_hub_integrates_with_back_forward_nav_stack`: open `NoteA.md` -> `openAiHub("sess-1")` -> `openNoteTab("NoteB.md")` -> `navigateBack()` returns to `aiHubOpen === true` (`sessionId === "sess-1"`) -> `navigateBack()` returns to `NoteA.md` -> `navigateForward()` returns to AI Hub -> `navigateForward()` returns to `NoteB.md`.
  - `test_in_note_ai_anchor_jump_back_restores_chat_and_forward_rehighlights_anchor`: open `NoteA.md` -> save discuss session in `inNoteAiStore` -> `jumpToNoteAnchorFromDiscuss({ ..., chatId: "chat-1", anchorBlockId: "P4", anchorSnippet: "Logic flaw" })` sets `pendingAnchorHighlight` and pushes `{ kind: "in_note_ai_chat", relPath: "NoteA.md", chatId: "chat-1" }` -> `navigateBack()` sets `pendingInNoteChatRestore` (`chatId: "chat-1"`) -> `navigateForward()` sets `pendingAnchorHighlight` (`blockId: "P4"`).
  - `test_rename_and_delete_sync_in_note_ai_chat_entries_and_store` (Review Focus #5): renaming `NoteA.md` -> `Renamed.md` updates `navBackStack` and `inNoteAiStore`; deleting `Renamed.md` prunes `in_note_ai_chat` from `navBackStack` and `inNoteAiStore` so `navigateBack()` skips cleanly.
  - `test_ai_store_defers_post_turn_navigation_until_turn_completes_and_blocks_delete_always_allow` (Review Focus #1 & #2): verify `aiStore.sendPrompt` with `app_open_note` + `edit_note` (awaiting approval) keeps `pendingPostTurnAction === null` while `agentStatus === "awaiting_approval"` and publishes `pendingPostTurnAction` only after approval completes and `runAgentTurn` returns `"completed"`, AND verify `resolvePendingApproval({ action: "always_allow" })` on `delete_note` never persists `"always_allow"`.

- [ ] **Step 2: Run focused Vitest tests to verify failure**

Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/stores/__tests__/inNoteAiStore.test.ts src/stores/__tests__/vaultStore.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/stores/inNoteAiStore.ts`, update `src/stores/vaultStore.ts` and `src/stores/aiStore.ts`**

- Create `src/stores/inNoteAiStore.ts` (capped at 20 sessions, ordered by `updatedAt`).
- Update `src/stores/vaultStore.ts`:
  - Add `aiHubOpen`, `pendingInNoteChatRestore`, `pendingAnchorHighlight` (all reset on `openVault`, `createStarterVault`, `closeVault`, `resetStore`, plus calling `useInNoteAiStore.getState().clearAll()`).
  - `openAiHub(sessionId)` pushes current `navCurrent` onto `navBackStack` (unless already on `ai_hub`), sets `aiHubOpen: true`, `navCurrent: { kind: "ai_hub", sessionId: sessionId ?? null }`, clears `navForwardStack`.
  - Opening any note (`openNoteTab`), virtual parent tab (`openVirtualParentTab`), creating a note (`createNote`), or opening a non-documents folder view (`setFolderViewMode`) sets `aiHubOpen: false` so the opened target is immediately visible while preserving `{ kind: "ai_hub" }` in `navBackStack`.
  - `jumpToNoteAnchorFromDiscuss(...)` pushes `{ kind: "in_note_ai_chat", relPath, chatId }` onto `navBackStack`, sets `navCurrent: { kind: "note", relPath, anchorBlockId, anchorSnippet }`, clears `navForwardStack`, and emits `pendingAnchorHighlight`.
  - Update `activateNavEntry` inside serialized `stepNavigation`:
    - `ai_hub`: sets `aiHubOpen: true`, updates active session in `useAiStore` if `entry.sessionId` exists.
    - `in_note_ai_chat`: checks `useInNoteAiStore.getState().getSession(entry.chatId)` exists (if missing, returns `false` so `stepNavigation` skips to previous entry!); opens `entry.relPath` if needed, sets `aiHubOpen: false`, and emits `pendingInNoteChatRestore`.
    - `note`: opens `entry.relPath`, sets `aiHubOpen: false`, and if `entry.anchorBlockId` is present emits `pendingAnchorHighlight`.
  - Update `remapNavEntryPath` and `pruneNavEntriesForDeletedPath` to handle `in_note_ai_chat` and call `useInNoteAiStore.getState().renameNotePath` / `removeByNotePath`.
- Update `src/stores/aiStore.ts`: wire `APP_TOOL_DEFINITIONS` + `executeAppTool` with a per-turn `queuedPostTurnAction` variable; only publish `pendingPostTurnAction` to store state when `result.status === "completed"` and `activeRunGeneration === myRunGen` (discarding on `"aborted"` / `"error"` / vault switch). Guard `delete_note` against saving `"always_allow"`.

- [ ] **Step 4: Run Vitest & typecheck and commit**

Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test && & "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck`
Expected: PASS, 0 TS errors.
Commit: `feat(stores): add inNoteAiStore, ai_hub and in_note_ai_chat nav entries, and deferred post-turn app actions`

---

### Task 3: Full-Canvas `AiWorkspaceView`, Destructive `delete_note` Card, Left-Menu `AI` Entry & Right Sidebar Removal

**Files:**
- Modify: `src/stores/editorStore.ts` (remove `rightAiPanelOpen`, `setRightAiPanelOpen`, `toggleRightAiPanel`)
- Modify: `src/components/ai/ToolApprovalCard.tsx` (add `"app"` badge styling, enforce hiding `"Always Allow in This Vault"` when `requireAlwaysConfirm` or `toolName === "delete_note"`, destructive Trash warning styling)
- Create: `src/components/ai/AiWorkspaceView.tsx` (full-canvas 2-column AI Hub replacing `AgentPanel.tsx`; export `resolveNoteCitationPath` cleanly)
- Delete: `src/components/ai/AgentPanel.tsx`
- Modify: `src/components/workspace/Sidebar.tsx` (add `AI` (`Ctrl I`) quick row between `Search` and `New Page`, active state, pulsing dot while `agentStatus !== "idle"`)
- Modify: `src/components/workspace/TabBar.tsx` (remove `hasAiPanel` / `Assistant` button, show `AI Workspace` breadcrumb when `aiHubOpen`)
- Modify: `src/components/workspace/CommandPalette.tsx` (replace `"Toggle AI Assistant"` with `"Open AI Workspace"` (`Ctrl+I`))
- Modify: `src/components/workspace/WorkspaceLayout.tsx` (remove right `<aside>` AI sidebar & `renderRightAiPanel`; render `<AiWorkspaceView />` in `<main>` when `aiHubOpen`; add `Ctrl+I` shortcut; wire `appToolHost`, post-turn navigation consumer, and top `"AI is waiting for approval"` recovery banner when `!aiHubOpen && agentStatus === "awaiting_approval"`)
- Delete Test: `src/components/ai/__tests__/AgentPanel.test.tsx`
- Create Test: `src/components/ai/__tests__/AiWorkspaceView.test.tsx`
- Modify Test: `src/components/workspace/__tests__/PageHeaderAndSidebar.test.tsx`

**Interfaces:**
- Consumes: Task 1 (`APP_TOOL_DEFINITIONS`, `AppToolHost`, `PendingPostTurnAction`) & Task 2 (`useVaultStore.aiHubOpen`, `openAiHub`, `closeAiHub`, `useAiStore.pendingPostTurnAction`).
- Produces:
  - `AiWorkspaceView` props (`onOpenNoteCitation`, `onOpenSettings`, `appToolHost`, `externalTools`, `executeExternalTool`, `mcpResources`, `mcpPrompts`, `onReadMcpResource`, `onRunMcpPrompt`).
  - `WorkspaceLayoutProps`: removes `renderRightAiPanel`, adds optional `renderAiWorkspace?: () => ReactNode`.

- [ ] **Step 1: Write/update tests in `AiWorkspaceView.test.tsx` and `PageHeaderAndSidebar.test.tsx`**

Verify:
- Right `<aside aria-label="AI Assistant Panel">` and top-bar `Assistant` button are completely gone.
- Clicking left-sidebar `AI` button (or pressing `Ctrl+I`) opens full-canvas `AiWorkspaceView` in `<main>` and shows `AI Workspace` in `TabBar`; clicking a note citation opens the note and pressing Back (`‹` / `Alt+←`) returns to `AiWorkspaceView`.
- Session rail creates, switches, renames, and deletes persisted sessions; welcome state renders 4 zero-emoji starter cards; `@` ContextPicker and `/` MCP PromptPicker work identically to before.
- `ToolApprovalCard` for `delete_note` shows destructive warning and NEVER renders `"Always Allow in This Vault"`, while `edit_note` still offers `"Always Allow in This Vault"` and one-click `Revert`.
- `app_set_ui_preferences` toggles theme automatically without approval; `app_open_note` combined with a pending `edit_note` approval waits until approval completes before navigating (and manually leaving AI Hub while `awaiting_approval` displays the top `"AI is waiting for approval"` banner with a button that returns to AI Hub).

- [ ] **Step 2: Run focused Vitest tests to verify failure**

Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/components/ai/__tests__/AiWorkspaceView.test.tsx src/components/workspace/__tests__/PageHeaderAndSidebar.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement `ToolApprovalCard.tsx`, `AiWorkspaceView.tsx`, `editorStore.ts`, `Sidebar.tsx`, `TabBar.tsx`, `CommandPalette.tsx`, and `WorkspaceLayout.tsx`**

- Remove `AgentPanel.tsx` and `AgentPanel.test.tsx` (confirm zero remaining imports of `AgentPanel` or `rightAiPanelOpen` across `src/`).
- Ensure `Sidebar.tsx` renders `AI` with `Sparkles` (`strokeWidth={1.6}`), `Ctrl I` hint, active styling when `aiHubOpen`, and a subtle pulsing accent dot when `agentStatus !== "idle"`.
- In `WorkspaceLayout.tsx`, build `appToolHost` connecting `vaultStore`, `editorStore`, `handleOpenHistoryForTab`/`Node`, `handleOpenExportForTab`/`Node`, and `handleOpenSettings`, and consume `useAiStore((s) => s.pendingPostTurnAction)` in a `useEffect` (clearing immediately before executing so it runs once cleanly, with a subtle toast `"AI opened <Title> · Press ‹ to return to AI"`).

- [ ] **Step 4: Run full frontend test, typecheck & build and commit**

Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test && & "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck && & "$env:LOCALAPPDATA\pnpm\pnpm.exe" build`
Expected: PASS, 0 TS errors, clean Vite build.
Commit: `feat(ai-hub): replace right AI sidebar with left-menu full-canvas AiWorkspaceView and App Control tools`

---

### Task 4: In-Note Diff & Anchor Engines + ProseMirror Decoration Extensions (`inNoteDiff`, `noteAnchors`, `AiDiffDecoration`, `AiAnchorHighlight`, CSS)

**Files:**
- Create: `src/lib/ai/inNoteDiff.ts` (`resolveEditTargetRange`, `computeInNoteDiffHunks`, `applyInNoteDiffHunksToEditor`, `isPlainSingleParagraphSlice`)
- Create: `src/lib/ai/noteAnchors.ts` (`indexEditorBlocks`, `formatIndexedBlocksForDiscuss`, `parseDiscussAnchors`, `resolveAnchorBlockPos`)
- Create: `src/components/editor/extensions/AiDiffDecoration.ts` (`AiDiffDecoration`, `aiDiffDecorationPluginKey`, `setAiDiffDecorations`, `clearAiDiffDecorations`)
- Create: `src/components/editor/extensions/AiAnchorHighlight.ts` (`AiAnchorHighlight`, `aiAnchorHighlightPluginKey`, `flashEditorBlockAnchor`, `clearEditorBlockAnchor`)
- Modify: `src/components/editor/extensions/index.ts` (register `AiDiffDecoration` and `AiAnchorHighlight`)
- Modify: `src/components/editor/NotionEditor.tsx` (optional `onAiDiffInvalidated?: () => void` callback when manual doc edits auto-clear active diff decorations)
- Modify: `src/components/editor/types.ts` (add `onAiDiffInvalidated?: () => void` to `NotionEditorProps`)
- Modify: `src/index.css` (Light & Dark CSS styles for `.mn-ai-diff-del`, `.mn-ai-diff-del-block`, `.mn-ai-diff-add`, `.mn-ai-diff-add-block`, `.mn-ai-anchor-highlight`, with `prefers-reduced-motion: reduce`)
- Create Test: `src/lib/ai/__tests__/inNoteDiff.test.ts`
- Create Test: `src/lib/ai/__tests__/noteAnchors.test.ts`
- Modify Test: `src/components/editor/__tests__/NotionEditor.test.tsx`

**Interfaces:**
- Consumes: `InNoteDiffHunk`, `InNoteEditScope`, `IndexedNoteBlock` from `src/lib/ai/types.ts`; `diffWordsWithSpace`, `diffArrays` from `diff`; `parseMarkdownBodyToDoc`, `serializeDocToMarkdown` from `src/lib/markdown`.
- Produces:
  - `src/lib/ai/inNoteDiff.ts`:
    - `ResolvedEditTarget` (`{ scope: InNoteEditScope; from: number; to: number; originalMarkdown: string; isPlainInline: boolean; blockCount: number }`)
    - `resolveEditTargetRange(editor: Editor, trigger: InlineAiTrigger, scope: InNoteEditScope): ResolvedEditTarget`
    - `computeInNoteDiffHunks(editor: Editor, target: ResolvedEditTarget, proposedMarkdown: string): { hunks: InNoteDiffHunk[]; additions: number; deletions: number; unchanged: boolean }`
    - `applyInNoteDiffHunksToEditor(editor: Editor, hunks: InNoteDiffHunk[], options?: { applyPendingAsAccepted?: boolean }): boolean`
  - `src/lib/ai/noteAnchors.ts`:
    - `ParsedDiscussSegment = { type: "text"; text: string } | { type: "anchor"; blockId: string; label: string; snippet?: string }`
    - `indexEditorBlocks(editor: Editor): IndexedNoteBlock[]`
    - `formatIndexedBlocksForDiscuss(blocks: IndexedNoteBlock[], options?: { focusBlockId?: string; maxChars?: number }): string`
    - `parseDiscussAnchors(text: string, knownBlockIds: ReadonlySet<string>): ParsedDiscussSegment[]`
    - `resolveAnchorBlockPos(editor: Editor, blockId: string, fallbackSnippet?: string): IndexedNoteBlock | null`
  - `src/components/editor/extensions/AiDiffDecoration.ts`:
    - `setAiDiffDecorations(editor: Editor, hunks: InNoteDiffHunk[], handlers?: { onAcceptHunk?: (id: string) => void; onRejectHunk?: (id: string) => void }): void`
    - `clearAiDiffDecorations(editor: Editor): void`
  - `src/components/editor/extensions/AiAnchorHighlight.ts`:
    - `flashEditorBlockAnchor(editor: Editor, block: Pick<IndexedNoteBlock, "from" | "to">, durationMs?: number): void`
    - `clearEditorBlockAnchor(editor: Editor): void`

- [ ] **Step 1: Write failing unit & editor tests for `inNoteDiff`, `noteAnchors`, `AiDiffDecoration`, and `AiAnchorHighlight`**

- In `src/lib/ai/__tests__/inNoteDiff.test.ts`:
  - Plain single-paragraph word-level inline diff produces exact `kind: "inline"` hunks mapped 1:1 to ProseMirror `[pmFrom, pmTo]`, leaving unchanged words undecorated.
  - Formatted selection (`**bold**`), `[[wikilink]]`, or `$E=mc^2$` atom in target slice OR multi-block AI output (`重构排版` heading + bullet list) escalates cleanly to atomic `kind: "slice"` hunk without splitting atoms or misaligning positions (Review Focus #3).
  - Whole-note multi-block edit computes `kind: "block"` hunks only for changed blocks; partial hunk acceptance (`hunk1: accepted`, `hunk2: rejected`) applies only `hunk1` in a single `closeHistory` transaction so one `undo()` restores exact pre-edit document!
  - Identical output returns `unchanged: true`, `hunks: []`.
- In `src/lib/ai/__tests__/noteAnchors.test.ts`:
  - `indexEditorBlocks` assigns deterministic `P1..Pn` across headings, paragraphs, lists, callouts, and code blocks.
  - `parseDiscussAnchors` parses `[[#P3|第3段：论述跳跃]]`, `[[#P3]]`, and `[P3]`, ignoring unknown `[P99]` or normal brackets.
  - `resolveAnchorBlockPos` finds `P3` directly when intact, and falls back to `anchorSnippet` match when a new paragraph was inserted above `P3` shifting it to `P4` (Review Focus #4).
  - `formatIndexedBlocksForDiscuss` preserves headings + focus neighborhood while bounding >12,000-char notes cleanly.
- In `src/components/editor/__tests__/NotionEditor.test.tsx`:
  - `test_ai_diff_decoration_renders_red_del_green_add_without_mutating_doc_and_auto_clears_on_manual_edit` (Review Focus #4): calls `setAiDiffDecorations`, asserts `.mn-ai-diff-del` & `.mn-ai-diff-add` appear in DOM while `editor.getText()` is 100% unchanged, tests per-hunk accept/reject widget buttons, and verifies manual typing triggers `onAiDiffInvalidated` and removes all decorations cleanly.
  - `test_ai_anchor_highlight_applies_and_clears_node_decoration`: calls `flashEditorBlockAnchor`, asserts `.mn-ai-anchor-highlight` on target block and clears cleanly.

- [ ] **Step 2: Run focused Vitest tests to verify failure**

Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/lib/ai/__tests__/inNoteDiff.test.ts src/lib/ai/__tests__/noteAnchors.test.ts src/components/editor/__tests__/NotionEditor.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement `inNoteDiff.ts`, `noteAnchors.ts`, `AiDiffDecoration.ts`, `AiAnchorHighlight.ts`, `extensions/index.ts`, `NotionEditor.tsx`, `types.ts`, and `src/index.css`**

- In `AiDiffDecoration.ts`, build widget DOM strictly via safe `document.createElement` + `textContent` (zero `innerHTML` XSS risk!), render clean formatted block previews for `block`/`slice` insertions, stop `mousedown` propagation on per-hunk `采纳`/`拒绝` buttons so ProseMirror selection doesn't hijack clicks, and auto-clear plugin state whenever `tr.docChanged && !tr.getMeta(aiDiffDecorationPluginKey)` firing `onAiDiffInvalidated` via plugin view update / option callback.
- In `AiAnchorHighlight.ts`, support `prefers-reduced-motion` (`scrollIntoView({ behavior: reduced ? "instant" : "smooth", block: "center" })`), clean up pending `setTimeout` handles on `destroy()` or subsequent flash calls so zero timer leaks occur.
- In `applyInNoteDiffHunksToEditor`, sort accepted hunks descending by `pmFrom` (tie-break by `pmTo`), apply inside one `closeHistory(editor.state.tr)` + trailing `closeHistory`, mirroring `inlineAiApply.ts`'s `canReplace` guard for nested containers.

- [ ] **Step 4: Run full frontend tests, typecheck & build and commit**

Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test && & "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck && & "$env:LOCALAPPDATA\pnpm\pnpm.exe" build`
Expected: PASS, 0 TS errors.
Commit: `feat(editor): add in-note diff and anchor engines with ProseMirror red/green diff and anchor highlight plugins`

---

### Task 5: Dual-Mode `InNoteAiOverlay` (`Ctrl+J`) & End-to-End Anchor-Jump / Back-to-Chat Wiring

**Files:**
- Create: `src/components/ai/InNoteAiOverlay.tsx` (replaces `InlineAiPopover.tsx` with segmented `笔记模式` | `对话模式`, presets for both modes, in-doc diff review bar, clickable paragraph anchors, and one-click `"在笔记模式中修改此段"` handoff)
- Delete: `src/components/ai/InlineAiPopover.tsx`
- Modify: `src/components/workspace/WorkspaceLayout.tsx` (mount `InNoteAiOverlay`, wire `pendingAnchorHighlight` -> scroll + `flashEditorBlockAnchor` + subtle `"← 返回 AI 对话 · Alt+←"` return chip, wire `pendingInNoteChatRestore` -> reopen `InNoteAiOverlay` in `对话模式` with exact saved messages, wire `onAiDiffInvalidated`, clear active diff decorations on unmount/tab switch)
- Delete Test: `src/components/ai/__tests__/InlineAiPopover.test.tsx` (preserve its `src/lib/ai/diff.ts` unit tests inside `InNoteAiOverlay.test.tsx` or `src/lib/ai/__tests__/inNoteDiff.test.ts` so zero `diff.ts` coverage is lost)
- Create Test: `src/components/ai/__tests__/InNoteAiOverlay.test.tsx`

**Interfaces:**
- Consumes: Task 2 (`useVaultStore.jumpToNoteAnchorFromDiscuss`, `pendingInNoteChatRestore`, `pendingAnchorHighlight`, `useInNoteAiStore`), Task 4 (`inNoteDiff.ts`, `noteAnchors.ts`, `AiDiffDecoration.ts`, `AiAnchorHighlight.ts`).
- Produces: Complete Milestone 2 user-facing `Ctrl+J` dual-mode in-note experience.

- [ ] **Step 1: Write failing component & integration tests in `src/components/ai/__tests__/InNoteAiOverlay.test.tsx`**

Verify end-to-end flows:
1. **笔记模式 in-document diff review & commit:** Press `Ctrl+J` on selected text -> run `扩写内容` preset -> verifies LLM streams proposed edit, renders `.mn-ai-diff-del` / `.mn-ai-diff-add` directly in the ProseMirror editor WITHOUT changing `editor.getText()` yet -> clicking `采用全部修改` calls `saveNoteVersion(relPath, "pre_ai", currentContent)` FIRST, applies edit in one undo step (`Ctrl+Z` reverts completely), and clears decorations; clicking `放弃` / `Escape` leaves document untouched.
2. **笔记模式 per-hunk accept/reject + double-click & mid-flight guard:** Multi-block edit allows rejecting one hunk and applying only accepted hunks; double-clicking `采用全部修改` during slow `saveNoteVersion` only commits once, and manual edits / note switches cancel stale diff cleanly.
3. **对话模式 paragraph anchor jump + Back-to-Chat & Forward-to-Anchor:** Switch to `对话模式` -> run `找出段落问题` -> mock LLM returns `第2段逻辑跳跃：[[#P2|第2段：缺少过渡]]` -> click anchor pill -> overlay collapses, `P2` gets `.mn-ai-anchor-highlight`, subtle return chip appears, and `navBackStack` contains `{ kind: "in_note_ai_chat" }` -> press `Alt+ArrowLeft` (or click `‹`) -> `InNoteAiOverlay` reopens immediately in `对话模式` with the exact prior user + assistant messages preserved -> press `Alt+ArrowRight` (or click `›`) -> jumps back to `P2` and highlights it again!
4. **Handoff from `对话模式` anchor to `笔记模式`:** Click secondary `PenLine` (`在笔记模式中修改此段`) button on anchor `P2` -> switches to `笔记模式` targeted at block `P2` with issue description pre-filled in the instruction input.

- [ ] **Step 2: Run focused Vitest test to verify failure**

Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test src/components/ai/__tests__/InNoteAiOverlay.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement `InNoteAiOverlay.tsx`, delete `InlineAiPopover.tsx`, and wire `WorkspaceLayout.tsx`**

- In `InNoteAiOverlay.tsx`:
  - Disable ALL submit/preset/mode-switch inputs while `isAccepting` is true (fixing the narrow `isAccepting` re-submit race noted in Milestone 1!).
  - Cleanly abort any active `llmStreamChat` and call `clearAiDiffDecorations(editor)` on close, mode switch (`笔记模式` -> `对话模式`), or unmount.
  - Render `笔记模式` scope pills (`选中文本` / `当前段落` / `整篇笔记`), 7 edit presets, streaming status + Stop, and bottom Diff Review Bar (`+N / -M`, `采用全部修改` / `应用已选修改`, `继续调整`, `重新生成`, `放弃`).
  - Render `对话模式` with 5 diagnostic presets, scrollable multi-turn message list with `parseDiscussAnchors` rendering clickable anchor pills (`MapPin` + label + subtle `PenLine` handoff button), and live re-indexing via `indexEditorBlocks(editor)` on each new question.
  - Zero decorative emojis across all presets, badges, placeholders, and tooltips.
- In `WorkspaceLayout.tsx`:
  - Replace `InlineAiPopover` with `InNoteAiOverlay`.
  - When `pendingAnchorHighlight` matches an active editor tab, resolve block via `resolveAnchorBlockPos`, call `flashEditorBlockAnchor`, clear the pending signal, and display a quiet dismissible corner pill `← 返回 AI 对话 · Alt+←` (auto-hidden when Back is used, when another note opens, or after dismissal).
  - When `pendingInNoteChatRestore` fires for an active tab, retrieve `SavedInNoteDiscussSession` from `useInNoteAiStore`, reopen `InNoteAiOverlay` directly in `mode: "discuss"` with `restoredChatId` and `restoredMessages`, and clear the pending signal.

- [ ] **Step 4: Run full frontend tests, typecheck & build and commit**

Run: `& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test && & "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck && & "$env:LOCALAPPDATA\pnpm\pnpm.exe" build`
Expected: PASS (0 failures, 0 TS errors, clean Vite build).
Commit: `feat(in-note-ai): replace InlineAiPopover with dual-mode InNoteAiOverlay diff review and anchor back-navigation`

---

### Task 6: Full Verification Gate, Whole-Branch Review & Standalone Release `mynotion.exe` Build

**Files:**
- No planned code edits unless verification or Final Whole-Branch Review surfaces findings.

- [ ] **Step 1: Run complete Rust test & clippy suite**

Run:
```powershell
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```
Expected: All Rust tests pass, 0 warnings.

- [ ] **Step 2: Run complete Frontend Vitest, typecheck & Vite build**

Run:
```powershell
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" test
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" typecheck
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" build
```
Expected: All Vitest suites pass with 0 failures/warnings, 0 TS errors, clean Vite build.

- [ ] **Step 3: Perform Final Whole-Branch Review (+ single fix wave + scoped re-review if needed)**

- Verify all Milestone 2 spec requirements, zero decorative emojis, zero right-sidebar remnants, clean `delete_note` guard, and concurrency safety across `AiWorkspaceView` & `InNoteAiOverlay`.

- [ ] **Step 4: Build standalone zero-console Windows Release executable**

Run:
```powershell
& "$env:LOCALAPPDATA\pnpm\pnpm.exe" tauri build --no-bundle
```
Expected: Exits 0 with 0 warnings and produces `D:\Project\mynotion\src-tauri\target\release\mynotion.exe`.
