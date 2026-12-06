import { TextSelection } from "@tiptap/pm/state";
import {
  AlertCircle,
  ArrowLeft,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ExternalToolExecutionOutput } from "../../lib/ai/agentLoop";
import type { AppToolHost } from "../../lib/ai/appTools";
import { applyInNoteDiffHunksToEditor } from "../../lib/ai/inNoteDiff";
import { resolveAnchorBlockPos } from "../../lib/ai/noteAnchors";
import type {
  InNoteChatMessage,
  McpPromptItem,
  McpResourceItem,
  ToolDefinition,
} from "../../lib/ai/types";
import {
  DEFAULT_AI_WORKSPACE_SHORTCUT,
  matchesShortcut,
} from "../../lib/shortcuts";
import {
  forceCloseWindow,
  isTauriRuntime,
  listenVaultFsEvents,
  registerWindowCloseFlush,
  saveNoteVersion,
} from "../../lib/tauri";
import { buildLiveAppWorkspaceSnapshot, useAiStore } from "../../stores/aiStore";
import {
  type EditorViewMode,
  getTabEditor,
  registerTabEditor,
  registerTabPreviewScrollHandler,
  useEditorStore,
} from "../../stores/editorStore";
import { useInNoteAiStore } from "../../stores/inNoteAiStore";
import { useMcpStore } from "../../stores/mcpStore";
import {
  extractNoteChrome,
  normalizeVaultPath,
  type OpenNoteTab,
  useVaultStore,
} from "../../stores/vaultStore";
import { AiWorkspaceView } from "../ai/AiWorkspaceView";
import { InNoteAiOverlay } from "../ai/InNoteAiOverlay";
import {
  EmbeddedDatabaseView,
  FolderDatabaseView,
} from "../database/DatabaseView";
import {
  aiDiffDecorationPluginKey,
  clearAiDiffDecorations,
  clearEditorBlockAnchor,
  flashEditorBlockAnchor,
} from "../editor/extensions";
import { extractInlineAiContext } from "../editor/inlineAiApply";
import {
  resolveWikilinkNote,
  splitWikilinkTarget,
} from "../editor/extensions/WikilinkNode";
import {
  type InlineAiTrigger,
  type NoteSummary,
  NotionEditor,
  type TocHeading,
} from "../editor/NotionEditor";
import { MarkdownSourceEditor } from "../editor/MarkdownSourceEditor";
import type { PageTreeNode } from "../../lib/pageTree";
import { SettingsModal, type SettingsTabId } from "../settings/SettingsModal";
import { CommandPalette } from "./CommandPalette";
import { ConflictBanner } from "./ConflictBanner";
import { ExportModal } from "./ExportModal";
import { OutlineBacklinksDrawer } from "./OutlineBacklinksDrawer";
import { PageHeader } from "./PageHeader";
import { PropertiesBar } from "./PropertiesBar";
import { Sidebar } from "./Sidebar";
import { TabBar } from "./TabBar";
import { VersionHistoryModal } from "./VersionHistoryModal";

export interface WorkspaceLayoutProps {
  renderFolderDatabaseView?: (folderRel: string) => ReactNode;
  renderDatabaseBlock?: (
    configYaml: string,
    onChangeYaml: (nextYaml: string) => void,
    options?: { readOnly?: boolean },
  ) => ReactNode;
  renderAiWorkspace?: () => ReactNode;
  renderMcpSettingsTab?: () => ReactNode;
  onOpenSettings?: () => void;
  onOpenHistory?: () => void;
  onRequestExport?: () => void;
  externalTools?: ToolDefinition[];
  executeExternalTool?: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<ExternalToolExecutionOutput>;
  mcpResources?: McpResourceItem[];
  mcpPrompts?: McpPromptItem[];
  onReadMcpResource?: (resource: McpResourceItem) => Promise<string>;
  onRunMcpPrompt?: (
    prompt: McpPromptItem,
    args?: Record<string, string>,
  ) => Promise<string | void> | string | void;
}

interface InlineAiSession {
  sessionId: number;
  tabId: string;
  pane: "primary" | "split";
  notePath: string;
  isExternal: boolean;
  capturedVaultGeneration: number;
  noteContext: string;
  trigger: InlineAiTrigger;
  anchorRect: { left: number; top: number; bottom: number } | null;
  restoredChatId?: string | null;
  restoredMessages?: InNoteChatMessage[] | null;
}

interface EditorPaneViewProps {
  tab: OpenNoteTab;
  pane: "primary" | "split";
  isFocused: boolean;
  hasWorkspaceSplit: boolean;
  editorViewMode: EditorViewMode;
  vaultPath: string | null;
  vaultTransitioning: boolean;
  notesCatalog: NoteSummary[];
  addPropertySignal: number;
  renderDatabaseBlock?: WorkspaceLayoutProps["renderDatabaseBlock"];
  onFocusPane: (pane: "primary" | "split") => void;
  onMarkDirty: (tabId: string, nextRaw: string) => void;
  onReload: (tabId: string) => void;
  onKeepMine: (tabId: string) => void;
  onRestoreDeleted: (tabId: string) => void;
  onRetrySave: (tabId: string) => void;
  onDiscardClose: (tabId: string) => void;
  onImportExternal: (tabId: string) => void;
  onOpenWikilink: (target: string, pane: "primary" | "split", tab: OpenNoteTab) => void;
  onTriggerInlineAi: (
    tab: OpenNoteTab,
    pane: "primary" | "split",
    trigger: InlineAiTrigger,
  ) => void;
  onHeadingsChange: (tabId: string, headings: TocHeading[]) => void;
  onAiDiffInvalidated: () => void;
  onRequestExport: (tab: OpenNoteTab) => void;
  onRequestAddProperty: (pane: "primary" | "split", tabId: string) => void;
  onOpenNote: (relPath: string, pane: "primary" | "split") => void;
  onEditorReady: (
    tabId: string,
    pane: "primary" | "split",
    editor: Parameters<typeof registerTabEditor>[1],
  ) => void;
}

function EditorPaneView({
  tab,
  pane,
  isFocused,
  hasWorkspaceSplit,
  editorViewMode,
  vaultPath,
  vaultTransitioning,
  notesCatalog,
  addPropertySignal,
  renderDatabaseBlock,
  onFocusPane,
  onMarkDirty,
  onReload,
  onKeepMine,
  onRestoreDeleted,
  onRetrySave,
  onDiscardClose,
  onImportExternal,
  onOpenWikilink,
  onTriggerInlineAi,
  onHeadingsChange,
  onAiDiffInvalidated,
  onRequestExport,
  onRequestAddProperty,
  onOpenNote,
  onEditorReady,
}: EditorPaneViewProps) {
  const isExternal = tab.sourceKind === "external";
  const isVaultFrozen = vaultTransitioning && !isExternal;
  const displayLabel = isExternal ? (tab.externalPath ?? tab.title) : tab.relPath;
  const previewScrollRef = useRef<HTMLDivElement | null>(null);

  const [previewRaw, setPreviewRaw] = useState(tab.content);
  const lastPreviewTabIdRef = useRef(tab.id);
  const prevEditorViewModeRef = useRef(editorViewMode);

  useEffect(() => {
    const enteredSplit =
      editorViewMode === "split" && prevEditorViewModeRef.current !== "split";
    prevEditorViewModeRef.current = editorViewMode;

    if (editorViewMode !== "split") {
      lastPreviewTabIdRef.current = tab.id;
      return;
    }
    if (enteredSplit || lastPreviewTabIdRef.current !== tab.id) {
      lastPreviewTabIdRef.current = tab.id;
      setPreviewRaw(tab.content);
      return;
    }
    const timer = window.setTimeout(() => {
      setPreviewRaw(tab.content);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [editorViewMode, tab.id, tab.content]);

  useEffect(() => {
    if (editorViewMode !== "visual") {
      registerTabEditor(tab.id, null, pane);
    }
    if (editorViewMode !== "split") {
      registerTabPreviewScrollHandler(tab.id, null, pane);
    }
    return () => {
      registerTabPreviewScrollHandler(tab.id, null, pane);
    };
  }, [editorViewMode, pane, tab.id]);

  const previewFallbackPath = isExternal
    ? (tab.externalPath ?? tab.relPath)
    : tab.relPath;

  const previewChrome = useMemo(
    () => extractNoteChrome(previewFallbackPath, previewRaw),
    [previewFallbackPath, previewRaw],
  );

  const previewTab = useMemo<OpenNoteTab>(
    () => ({
      ...tab,
      content: previewRaw,
      title: previewChrome.title,
      icon: previewChrome.icon,
      cover: previewChrome.cover,
      fullWidth: previewChrome.fullWidth,
    }),
    [tab, previewRaw, previewChrome],
  );

  const previewFullWidth = previewChrome.fullWidth;

  const handleSourceScrollRatio = useCallback((ratio: number) => {
    const el = previewScrollRef.current;
    if (!el) {
      return;
    }
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    el.scrollTop = Math.round(ratio * maxScroll);
  }, []);

  const paneRenderDatabaseBlock = useCallback(
    (
      configYaml: string,
      onChangeYaml: (nextYaml: string) => void,
      options?: { readOnly?: boolean },
    ) => {
      if (isExternal || vaultPath === null) {
        return (
          <div
            data-testid="external-database-notice"
            className="rounded-xl border border-[var(--mn-border)] bg-[var(--mn-elevated)]/60 px-4 py-3 text-xs text-[var(--mn-muted)]"
          >
            Database embeds require a Vault. Import this file into a Vault to
            view live database tables and boards.
          </div>
        );
      }
      if (renderDatabaseBlock) {
        return renderDatabaseBlock(configYaml, onChangeYaml, options);
      }
      return (
        <EmbeddedDatabaseView
          configYaml={configYaml}
          onChangeYaml={onChangeYaml}
          readOnly={Boolean(options?.readOnly)}
          onOpenNote={(relPath) => onOpenNote(relPath, pane)}
        />
      );
    },
    [isExternal, onOpenNote, pane, renderDatabaseBlock, vaultPath],
  );

  const editorWidthClass = tab.fullWidth
    ? "w-full px-8 sm:px-14 pb-28"
    : "mx-auto w-full max-w-[680px] px-8 sm:px-14 pb-28";

  const previewEditorWidthClass = previewFullWidth
    ? "w-full px-8 sm:px-14 pb-28"
    : "mx-auto w-full max-w-[680px] px-8 sm:px-14 pb-28";

  const showSaveErrorBanner =
    !tab.conflict &&
    !tab.deletedOnDisk &&
    Boolean(tab.saveError || tab.restoreUnavailableReason);

  return (
    <section
      onMouseDown={() => onFocusPane(pane)}
      className={`@container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--mn-bg)] ${
        hasWorkspaceSplit && isFocused
          ? "ring-1 ring-inset ring-[var(--mn-accent)]/20"
          : ""
      }`}
    >
      {tab.conflict && (
        <ConflictBanner
          relPath={displayLabel}
          localContent={tab.content}
          conflict={tab.conflict}
          onReload={() => onReload(tab.id)}
          onKeepMine={() => onKeepMine(tab.id)}
          onDiscardAndClose={
            isExternal ? () => onDiscardClose(tab.id) : undefined
          }
        />
      )}

      {tab.deletedOnDisk && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-red-500/20 bg-red-500/8 px-4 py-2 text-xs text-red-700 dark:text-red-300"
        >
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
              <span className="truncate">
                <strong>{displayLabel}</strong> was deleted on disk, but your
                unsaved buffer is preserved.
              </span>
            </div>
            {tab.restoreUnavailableReason && (
              <span className="pl-6 text-[11px] text-red-700/90 dark:text-red-200/90">
                {tab.restoreUnavailableReason}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => onRestoreDeleted(tab.id)}
              className="rounded-md bg-red-600 px-2.5 py-1 font-medium text-white hover:bg-red-700"
            >
              Save to Restore
            </button>
            {isExternal && vaultPath !== null && (
              <button
                type="button"
                onClick={() => onImportExternal(tab.id)}
                className="rounded-md border border-red-500/30 bg-[var(--mn-surface)] px-2.5 py-1 font-medium text-[var(--mn-text)] hover:bg-[var(--mn-hover)]"
              >
                Import to Vault
              </button>
            )}
            <button
              type="button"
              onClick={() => onDiscardClose(tab.id)}
              className="inline-flex items-center gap-1 rounded-md border border-red-500/30 px-2 py-1 hover:bg-red-500/10"
            >
              <Trash2 className="h-3 w-3" />
              <span>Discard &amp; Close</span>
            </button>
          </div>
        </div>
      )}

      {showSaveErrorBanner && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-red-500/20 bg-red-500/8 px-4 py-2 text-xs text-red-700 dark:text-red-300"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
            <span className="truncate">
              {tab.restoreUnavailableReason ?? tab.saveError}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => onRetrySave(tab.id)}
              className="rounded-md bg-red-600 px-2.5 py-1 font-medium text-white hover:bg-red-700"
            >
              Retry Save
            </button>
            {isExternal && (
              <button
                type="button"
                onClick={() => onDiscardClose(tab.id)}
                className="inline-flex items-center gap-1 rounded-md border border-red-500/30 px-2 py-1 hover:bg-red-500/10"
              >
                <Trash2 className="h-3 w-3" />
                <span>Discard &amp; Close</span>
              </button>
            )}
          </div>
        </div>
      )}

      {editorViewMode === "source" ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-4">
          <MarkdownSourceEditor
            value={tab.content}
            onChange={(nextRaw) => onMarkDirty(tab.id, nextRaw)}
            readOnly={isVaultFrozen}
            className="min-h-0 flex-1"
          />
        </div>
      ) : editorViewMode === "split" ? (
        <div
          data-testid="markdown-split-grid"
          className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-[var(--mn-border)] overflow-hidden @[760px]:grid-cols-2 @[760px]:divide-x @[760px]:divide-y-0"
        >
          <div className="flex min-h-0 min-w-0 flex-col overflow-hidden">
            <MarkdownSourceEditor
              value={tab.content}
              onChange={(nextRaw) => onMarkDirty(tab.id, nextRaw)}
              readOnly={isVaultFrozen}
              onScrollRatioChange={handleSourceScrollRatio}
              className="h-full min-h-0 rounded-none border-0"
            />
          </div>

          <div
            ref={previewScrollRef}
            data-testid="split-preview-pane"
            className="min-h-0 min-w-0 overflow-y-auto scroll-smooth bg-[var(--mn-bg)]"
          >
            <PageHeader
              key={`preview-hdr:${pane}:${tab.id}`}
              tab={previewTab}
              pane={pane}
              previewMode
            />
            <PropertiesBar
              key={`preview-props:${pane}:${tab.id}`}
              tab={previewTab}
              previewMode
            />
            <div className={previewEditorWidthClass}>
              <NotionEditor
                key={`preview-ed:${pane}:${tab.id}`}
                tabId={tab.id}
                notePath={tab.relPath}
                vaultPath={isExternal ? null : vaultPath}
                externalId={isExternal ? (tab.externalId ?? null) : null}
                initialRaw={previewRaw}
                notesCatalog={isExternal ? [] : notesCatalog}
                previewMode
                onContentChange={() => {}}
                onHeadingsChange={(headings) => onHeadingsChange(tab.id, headings)}
                onPreviewScrollHandlerReady={(handler) =>
                  registerTabPreviewScrollHandler(tab.id, handler, pane)
                }
                renderDatabaseBlock={paneRenderDatabaseBlock}
              />
            </div>
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <PageHeader
            key={`hdr:${pane}:${tab.id}`}
            tab={tab}
            pane={pane}
            onRequestExport={isExternal ? undefined : () => onRequestExport(tab)}
            onRequestAddProperty={() => onRequestAddProperty(pane, tab.id)}
          />
          <PropertiesBar
            key={`props:${pane}:${tab.id}`}
            tab={tab}
            openAddSignal={addPropertySignal}
          />
          <div className={editorWidthClass}>
            <NotionEditor
              tabId={tab.id}
              notePath={tab.relPath}
              vaultPath={isExternal ? null : vaultPath}
              externalId={isExternal ? (tab.externalId ?? null) : null}
              initialRaw={tab.content}
              notesCatalog={isExternal ? [] : notesCatalog}
              readOnly={isVaultFrozen}
              onContentChange={(nextRaw) => onMarkDirty(tab.id, nextRaw)}
              onOpenWikilink={(target) => onOpenWikilink(target, pane, tab)}
              onTriggerInlineAi={(trigger) =>
                onTriggerInlineAi(tab, pane, trigger)
              }
              onHeadingsChange={(headings) => onHeadingsChange(tab.id, headings)}
              onAiDiffInvalidated={onAiDiffInvalidated}
              renderDatabaseBlock={paneRenderDatabaseBlock}
              onEditorReady={(editor) => onEditorReady(tab.id, pane, editor)}
            />
          </div>
        </div>
      )}
    </section>
  );
}

interface AnchorReturnChipState {
  relPath: string;
  tabId: string;
  pane: "primary" | "split";
  blockId: string;
  chatId: string | null;
}

function isInsideEditableTarget(target: EventTarget | null): boolean {
  const targetEl =
    typeof Element !== "undefined" && target instanceof Element
      ? target
      : typeof Node !== "undefined" && target instanceof Node
        ? target.parentElement
        : null;
  return Boolean(
    targetEl?.closest(
      '.ProseMirror, input, textarea, [contenteditable="true"], [contenteditable=""]',
    ) ||
      (typeof HTMLElement !== "undefined" &&
        target instanceof HTMLElement &&
        target.isContentEditable),
  );
}

function hasBlockingDialogForNav(direction: "back" | "forward"): boolean {
  if (typeof document === "undefined") {
    return false;
  }
  const dialogs = Array.from(
    document.querySelectorAll('[role="dialog"]:not([data-ai-popover="true"])'),
  );
  if (dialogs.length === 0) {
    return false;
  }
  const hasModalDialog = dialogs.some(
    (el) => el.getAttribute("data-in-note-ai") !== "true",
  );
  if (hasModalDialog) {
    return true;
  }
  if (direction === "forward") {
    const vs = useVaultStore.getState();
    if (
      vs.navCurrent?.kind === "in_note_ai_chat" &&
      vs.navForwardStack.length > 0
    ) {
      return false;
    }
  }
  return true;
}

export function WorkspaceLayout({
  renderFolderDatabaseView,
  renderDatabaseBlock,
  renderAiWorkspace,
  renderMcpSettingsTab,
  onOpenSettings,
  onOpenHistory,
  onRequestExport,
  externalTools,
  executeExternalTool,
  mcpResources,
  mcpPrompts,
  onReadMcpResource,
  onRunMcpPrompt,
}: WorkspaceLayoutProps) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>("general");
  const [historyTarget, setHistoryTarget] = useState<{
    noteRelPath: string;
    tabId: string | null;
  } | null>(null);
  const [exportTarget, setExportTarget] = useState<{
    noteRelPath: string;
    noteTitle: string;
    tabId: string | null;
  } | null>(null);
  const [inlineAiSession, setInlineAiSession] =
    useState<InlineAiSession | null>(null);
  const inlineAiSessionIdRef = useRef(0);
  const [diffInvalidatedNonce, setDiffInvalidatedNonce] = useState(0);
  const [editorReadyNonce, setEditorReadyNonce] = useState(0);
  const [anchorReturnChip, setAnchorReturnChip] =
    useState<AnchorReturnChipState | null>(null);
  const [addPropertyRequest, setAddPropertyRequest] = useState<{
    primary: { tabId: string; nonce: number } | null;
    split: { tabId: string; nonce: number } | null;
  }>({ primary: null, split: null });
  const [windowCloseBlocked, setWindowCloseBlocked] = useState(false);

  const vaultPath = useVaultStore((s) => s.vaultPath);
  const vaultHash = useVaultStore((s) => s.vaultHash);
  const vaultTransitioning = useVaultStore((s) => s.vaultTransitioning);
  const openTabs = useVaultStore((s) => s.openTabs);
  const activeTabId = useVaultStore((s) => s.activeTabId);
  const splitTabId = useVaultStore((s) => s.splitTabId);
  const focusedPane = useVaultStore((s) => s.focusedPane);
  const notesCatalog = useVaultStore((s) => s.notesCatalog);
  const activeFolderView = useVaultStore((s) => s.activeFolderView);
  const aiHubOpen = useVaultStore((s) => s.aiHubOpen);
  const pendingInNoteChatRestore = useVaultStore(
    (s) => s.pendingInNoteChatRestore,
  );
  const clearPendingInNoteChatRestore = useVaultStore(
    (s) => s.clearPendingInNoteChatRestore,
  );
  const pendingAnchorHighlight = useVaultStore(
    (s) => s.pendingAnchorHighlight,
  );
  const clearPendingAnchorHighlight = useVaultStore(
    (s) => s.clearPendingAnchorHighlight,
  );
  const jumpToNoteAnchorFromDiscuss = useVaultStore(
    (s) => s.jumpToNoteAnchorFromDiscuss,
  );

  const openNoteTab = useVaultStore((s) => s.openNoteTab);
  const openAiHub = useVaultStore((s) => s.openAiHub);
  const createNote = useVaultStore((s) => s.createNote);
  const closeTab = useVaultStore((s) => s.closeTab);
  const setFocusedPane = useVaultStore((s) => s.setFocusedPane);
  const toggleSplitPane = useVaultStore((s) => s.toggleSplitPane);
  const markTabDirty = useVaultStore((s) => s.markTabDirty);
  const flushSave = useVaultStore((s) => s.flushSave);
  const reloadTabFromDisk = useVaultStore((s) => s.reloadTabFromDisk);
  const resolveConflictKeepMine = useVaultStore(
    (s) => s.resolveConflictKeepMine,
  );
  const restoreDeletedTab = useVaultStore((s) => s.restoreDeletedTab);
  const handleExternalFsEvent = useVaultStore((s) => s.handleExternalFsEvent);
  const importExternalTabToVault = useVaultStore(
    (s) => s.importExternalTabToVault,
  );
  const setFolderViewMode = useVaultStore((s) => s.setFolderViewMode);
  const navigateBack = useVaultStore((s) => s.navigateBack);
  const navigateForward = useVaultStore((s) => s.navigateForward);

  const sidebarOpen = useEditorStore((s) => s.sidebarOpen);
  const editorViewMode = useEditorStore((s) => s.editorViewMode);
  const toggleCommandPalette = useEditorStore((s) => s.toggleCommandPalette);
  const setCommandPaletteOpen = useEditorStore((s) => s.setCommandPaletteOpen);
  const setFocusTitleTabId = useEditorStore((s) => s.setFocusTitleTabId);
  const setHeadingsForTab = useEditorStore((s) => s.setHeadingsForTab);
  const statusToast = useEditorStore((s) => s.statusToast);
  const clearToast = useEditorStore((s) => s.clearToast);
  const syncVaultContext = useAiStore((s) => s.syncVaultContext);
  const agentStatus = useAiStore((s) => s.agentStatus);
  const pendingApproval = useAiStore((s) => s.pendingApproval);
  const pendingPostTurnAction = useAiStore((s) => s.pendingPostTurnAction);
  const clearPendingPostTurnAction = useAiStore(
    (s) => s.clearPendingPostTurnAction,
  );
  const syncMcpVaultContext = useMcpStore((s) => s.syncVaultContext);
  const isMountedRef = useRef(true);

  const aiVaultKey = vaultHash ?? vaultPath ?? null;
  useEffect(() => {
    if (useAiStore.getState().activeVaultKey !== aiVaultKey) {
      void syncVaultContext(aiVaultKey);
    }
    if (useMcpStore.getState().activeVaultKey !== aiVaultKey) {
      void syncMcpVaultContext(aiVaultKey);
    }
  }, [aiVaultKey, syncMcpVaultContext, syncVaultContext]);

  // Abort active AI turns and clear vault-scoped AI/MCP policies if WorkspaceLayout unmounts (e.g., on closeVault)
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      inlineAiSessionIdRef.current += 1;
      void useAiStore.getState().syncVaultContext(null);
      void useMcpStore.getState().syncVaultContext(null);
    };
  }, []);

  // Subscribe to Rust filesystem watcher events
  useEffect(() => {
    if (!vaultPath) {
      return;
    }
    let unlisten: (() => void) | null = null;
    let active = true;
    void listenVaultFsEvents((event) => {
      void handleExternalFsEvent(event);
    })
      .then((fn) => {
        if (active) {
          unlisten = fn;
        } else {
          fn();
        }
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, [vaultPath, handleExternalFsEvent]);

  const handleOpenSettings = useCallback(
    (tab: SettingsTabId = "general") => {
      setSettingsTab(tab);
      setSettingsOpen(true);
      onOpenSettings?.();
    },
    [onOpenSettings],
  );

  const closeInlineAiSession = useCallback(() => {
    inlineAiSessionIdRef.current += 1;
    setInlineAiSession((prev) => {
      if (prev) {
        const ed = getTabEditor(prev.tabId, prev.pane);
        if (ed && !ed.isDestroyed) {
          clearAiDiffDecorations(ed);
        }
      }
      return null;
    });
  }, []);

  const handleTriggerInlineAi = useCallback(
    (tab: OpenNoteTab, pane: "primary" | "split", trigger: InlineAiTrigger) => {
      const editor = getTabEditor(tab.id, pane);
      const { anchorRect, noteContext } = extractInlineAiContext(
        editor,
        trigger,
        tab.content,
      );

      setAnchorReturnChip(null);
      const sessionId = ++inlineAiSessionIdRef.current;
      const capturedVaultGeneration = useVaultStore.getState().vaultGeneration;
      setInlineAiSession((prev) => {
        if (prev) {
          const prevEd = getTabEditor(prev.tabId, prev.pane);
          if (prevEd && !prevEd.isDestroyed) {
            clearAiDiffDecorations(prevEd);
          }
        }
        return {
          sessionId,
          tabId: tab.id,
          pane,
          notePath: tab.relPath,
          isExternal: tab.sourceKind === "external",
          capturedVaultGeneration,
          noteContext,
          trigger,
          anchorRect,
          restoredChatId: null,
          restoredMessages: null,
        };
      });
    },
    [],
  );

  // Global AI Workspace shortcut (capture-phase when custom or Shift-modified so it works globally everywhere when no modal is open)
  const canTriggerGlobalAiShortcut = useCallback(
    () =>
      !settingsOpen &&
      historyTarget === null &&
      exportTarget === null &&
      inlineAiSession === null &&
      !useEditorStore.getState().commandPaletteOpen &&
      !(
        typeof document !== "undefined" &&
        document.querySelector('[role="dialog"]:not([data-ai-popover="true"])') !==
          null
      ),
    [exportTarget, historyTarget, inlineAiSession, settingsOpen],
  );

  const toggleAiHubFromShortcut = useCallback(() => {
    const vs = useVaultStore.getState();
    if (!vs.vaultPath) {
      return;
    }
    if (vs.aiHubOpen) {
      vs.closeAiHub();
    } else {
      vs.openAiHub(useAiStore.getState().activeSessionId);
    }
  }, []);

  useEffect(() => {
    const onCaptureAiShortcut = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        !canTriggerGlobalAiShortcut() ||
        (typeof document !== "undefined" &&
          document.querySelector('[data-shortcut-recording="true"]') !== null)
      ) {
        return;
      }
      const wsShortcut = useEditorStore.getState().aiWorkspaceShortcut;
      if (!matchesShortcut(e, wsShortcut)) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      toggleAiHubFromShortcut();
    };
    window.addEventListener("keydown", onCaptureAiShortcut, {
      capture: true,
    });
    return () =>
      window.removeEventListener("keydown", onCaptureAiShortcut, {
        capture: true,
      });
  }, [canTriggerGlobalAiShortcut, toggleAiHubFromShortcut]);

  // Global keyboard shortcuts: bare Ctrl+I (outside editable fields), Ctrl+K, Ctrl+S (+ manual version), Ctrl+J fallback, Ctrl+\, Ctrl+,, Alt+Left/Right
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        !e.defaultPrevented &&
        !settingsOpen &&
        !useEditorStore.getState().commandPaletteOpen
      ) {
        if (e.key === "ArrowLeft" && !hasBlockingDialogForNav("back")) {
          e.preventDefault();
          void navigateBack();
          return;
        }
        if (e.key === "ArrowRight" && !hasBlockingDialogForNav("forward")) {
          e.preventDefault();
          void navigateForward();
          return;
        }
      }

      const { aiWorkspaceShortcut, inNoteAiShortcut } =
        useEditorStore.getState();

      if (
        !e.defaultPrevented &&
        matchesShortcut(e, inNoteAiShortcut) &&
        canTriggerGlobalAiShortcut()
      ) {
        const state = useVaultStore.getState();
        const isDbView =
          Boolean(state.activeFolderView) &&
          state.activeFolderView?.mode !== "documents";
        const targetPane: "primary" | "split" =
          state.focusedPane === "split" && state.splitTabId
            ? "split"
            : "primary";
        const targetTabId =
          targetPane === "split" ? state.splitTabId : state.activeTabId;
        const targetTab = targetTabId
          ? state.openTabs.find((t) => t.id === targetTabId)
          : undefined;
        if (!state.aiHubOpen && !isDbView && targetTab) {
          e.preventDefault();
          if (useEditorStore.getState().editorViewMode !== "visual") {
            useEditorStore
              .getState()
              .showToast("Switch to Visual mode to use In-Note AI", "info");
            return;
          }
          const editor = getTabEditor(targetTab.id, targetPane);
          let trigger: InlineAiTrigger = {
            selectionText: "",
            range: { from: 1, to: 1 },
            mode: "slash",
          };
          if (editor && !editor.isDestroyed) {
            const { selection } = editor.state;
            if (selection instanceof TextSelection && !selection.empty) {
              trigger = {
                selectionText: editor.state.doc.textBetween(
                  selection.from,
                  selection.to,
                  "\n",
                ),
                range: { from: selection.from, to: selection.to },
                mode: "selection",
              };
            } else {
              const pos = selection.from;
              trigger = {
                selectionText: "",
                range: { from: pos, to: pos },
                mode: "slash",
              };
            }
          }
          handleTriggerInlineAi(targetTab, targetPane, trigger);
          return;
        }
      }

      if (
        !e.defaultPrevented &&
        aiWorkspaceShortcut === DEFAULT_AI_WORKSPACE_SHORTCUT &&
        matchesShortcut(e, "Ctrl+I") &&
        !matchesShortcut(e, inNoteAiShortcut) &&
        canTriggerGlobalAiShortcut() &&
        !isInsideEditableTarget(e.target)
      ) {
        e.preventDefault();
        toggleAiHubFromShortcut();
        return;
      }

      if (
        !e.defaultPrevented &&
        matchesShortcut(e, aiWorkspaceShortcut) &&
        canTriggerGlobalAiShortcut()
      ) {
        e.preventDefault();
        toggleAiHubFromShortcut();
        return;
      }

      if (e.defaultPrevented) {
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      if (
        mod &&
        e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "m" &&
        !settingsOpen &&
        !useEditorStore.getState().commandPaletteOpen
      ) {
        const state = useVaultStore.getState();
        const isDb =
          Boolean(state.activeFolderView) &&
          state.activeFolderView?.mode !== "documents";
        const targetId =
          state.focusedPane === "split" && state.splitTabId
            ? state.splitTabId
            : state.activeTabId;
        const hasActiveNote = Boolean(
          !state.aiHubOpen &&
            !isDb &&
            targetId &&
            state.openTabs.some((t) => t.id === targetId),
        );
        if (hasActiveNote) {
          e.preventDefault();
          void useEditorStore.getState().cycleEditorViewMode();
          return;
        }
      }
      if (!mod || e.shiftKey || e.altKey) {
        return;
      }
      const key = e.key.toLowerCase();
      if (key === "k") {
        e.preventDefault();
        toggleCommandPalette();
      } else if (key === "s") {
        e.preventDefault();
        void (async () => {
          const stateBefore = useVaultStore.getState();
          const targetId =
            stateBefore.focusedPane === "split" && stateBefore.splitTabId
              ? stateBefore.splitTabId
              : stateBefore.activeTabId;
          await flushSave();
          const stateAfter = useVaultStore.getState();
          const isDbView =
            Boolean(stateAfter.activeFolderView) &&
            stateAfter.activeFolderView?.mode !== "documents";
          const targetTab = targetId
            ? stateAfter.openTabs.find((t) => t.id === targetId)
            : undefined;
          if (
            stateAfter.vaultPath !== null &&
            !isDbView &&
            targetTab &&
            targetTab.sourceKind !== "external" &&
            !targetTab.isVirtual &&
            !targetTab.isDirty &&
            targetTab.conflict === null &&
            !targetTab.deletedOnDisk
          ) {
            try {
              await saveNoteVersion(targetTab.relPath, "manual", null);
            } catch {
              // Ignore non-fatal version snapshot errors outside Tauri
            }
          }
        })();
      } else if (e.key === "\\") {
        if (useVaultStore.getState().aiHubOpen) {
          return;
        }
        e.preventDefault();
        toggleSplitPane();
      } else if (e.key === ",") {
        e.preventDefault();
        handleOpenSettings("general");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    canTriggerGlobalAiShortcut,
    flushSave,
    handleOpenSettings,
    handleTriggerInlineAi,
    navigateBack,
    navigateForward,
    settingsOpen,
    toggleAiHubFromShortcut,
    toggleCommandPalette,
    toggleSplitPane,
  ]);

  // Mouse side buttons (button 3 = Back, button 4 = Forward)
  useEffect(() => {
    const onMouseUp = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) {
        return;
      }
      if (
        settingsOpen ||
        useEditorStore.getState().commandPaletteOpen ||
        hasBlockingDialogForNav(e.button === 3 ? "back" : "forward")
      ) {
        return;
      }
      e.preventDefault();
      if (e.button === 3) {
        void navigateBack();
      } else {
        void navigateForward();
      }
    };
    window.addEventListener("mouseup", onMouseUp);
    return () => window.removeEventListener("mouseup", onMouseUp);
  }, [navigateBack, navigateForward, settingsOpen]);

  // Multi-trigger auto-save: window blur, visibilitychange: hidden, and 30s dirty safety interval
  useEffect(() => {
    const onWindowBlur = () => {
      void flushSave();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        void flushSave();
      }
    };
    const intervalId = window.setInterval(() => {
      const hasEligibleDirty = useVaultStore
        .getState()
        .openTabs.some(
          (t) =>
            t.isDirty &&
            !t.isSaving &&
            t.conflict === null &&
            !t.deletedOnDisk,
        );
      if (hasEligibleDirty) {
        void flushSave();
      }
    }, 30_000);

    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.clearInterval(intervalId);
    };
  }, [flushSave]);

  // Flush dirty tabs on Tauri window close (aborting destroy if any tab blocks) & browser beforeunload
  useEffect(() => {
    let unlistenWindowClose: (() => void) | null = null;
    let active = true;

    void registerWindowCloseFlush(async () => {
      const canClose = await useVaultStore.getState().flushSaveForWindowClose();
      if (active) {
        setWindowCloseBlocked(!canClose);
      }
      return canClose;
    })
      .then((fn) => {
        if (active) {
          unlistenWindowClose = fn;
        } else {
          fn();
        }
      })
      .catch(() => {});

    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      const hasBlocking = useVaultStore
        .getState()
        .openTabs.some(
          (t) =>
            t.isDirty ||
            t.isSaving ||
            t.conflict !== null ||
            t.deletedOnDisk ||
            t.saveError !== null ||
            Boolean(t.restoreUnavailableReason),
        );
      if (hasBlocking) {
        void flushSave();
        if (!isTauriRuntime()) {
          e.preventDefault();
          e.returnValue = "";
        }
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      active = false;
      unlistenWindowClose?.();
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [flushSave]);

  useEffect(() => {
    if (!windowCloseBlocked) {
      return;
    }
    const stillBlocking = openTabs.some(
      (t) =>
        t.isDirty ||
        t.isSaving ||
        t.conflict !== null ||
        t.deletedOnDisk ||
        t.saveError !== null ||
        Boolean(t.restoreUnavailableReason),
    );
    if (!stillBlocking) {
      setWindowCloseBlocked(false);
    }
  }, [openTabs, windowCloseBlocked]);

  const handleOpenWikilink = useCallback(
    (target: string, pane: "primary" | "split", sourceTab?: OpenNoteTab) => {
      if (sourceTab?.sourceKind === "external" || !useVaultStore.getState().vaultPath) {
        useEditorStore
          .getState()
          .showToast("Import this file into a Vault to use wikilinks.", "info");
        return;
      }
      const { notePart } = splitWikilinkTarget(target);
      if (!notePart) {
        return;
      }
      const matched = resolveWikilinkNote(notePart, notesCatalog);
      if (matched) {
        void openNoteTab(matched.relPath, { pane });
        return;
      }
      void createNote("", notePart);
    },
    [createNote, notesCatalog, openNoteTab],
  );

  // Close active Inline AI overlay if its tab closes, AI Hub opens, or folder Database view opens.
  useEffect(() => {
    if (!inlineAiSession) {
      return;
    }
    const tabStillVisible =
      inlineAiSession.tabId === activeTabId ||
      inlineAiSession.tabId === splitTabId;
    const inFolderDbView =
      Boolean(activeFolderView) && activeFolderView?.mode !== "documents";
    if (
      !tabStillVisible ||
      inFolderDbView ||
      aiHubOpen ||
      editorViewMode !== "visual"
    ) {
      closeInlineAiSession();
    }
  }, [
    activeFolderView,
    activeTabId,
    aiHubOpen,
    closeInlineAiSession,
    editorViewMode,
    inlineAiSession,
    splitTabId,
  ]);

  // Consume pendingAnchorHighlight -> resolve block, scroll & flash highlight, show corner return chip.
  useEffect(() => {
    if (!pendingAnchorHighlight) {
      return;
    }
    const state = useVaultStore.getState();
    const inDbView =
      Boolean(state.activeFolderView) &&
      state.activeFolderView?.mode !== "documents";
    if (state.openTabs.length === 0 || state.aiHubOpen || inDbView) {
      return;
    }

    const targetNorm = normalizeVaultPath(
      pendingAnchorHighlight.relPath,
    ).toLowerCase();
    const primary = state.openTabs.find((t) => t.id === state.activeTabId);
    const split = state.openTabs.find((t) => t.id === state.splitTabId);
    const candidates: Array<{
      tab: OpenNoteTab | undefined;
      pane: "primary" | "split";
    }> =
      state.focusedPane === "split"
        ? [
            { tab: split, pane: "split" },
            { tab: primary, pane: "primary" },
          ]
        : [
            { tab: primary, pane: "primary" },
            { tab: split, pane: "split" },
          ];
    const match = candidates.find(
      (c) =>
        c.tab &&
        !c.tab.isVirtual &&
        normalizeVaultPath(c.tab.relPath).toLowerCase() === targetNorm,
    );
    if (!match?.tab) {
      return;
    }

    const editor = getTabEditor(match.tab.id, match.pane);
    if (!editor || editor.isDestroyed) {
      return;
    }

    if (inlineAiSession) {
      closeInlineAiSession();
    }

    const resolved = resolveAnchorBlockPos(
      editor,
      pendingAnchorHighlight.blockId,
      pendingAnchorHighlight.snippet,
    );
    if (resolved) {
      flashEditorBlockAnchor(editor, resolved);
    }

    const topBack = state.navBackStack.at(-1);
    const chatIdFromBack =
      topBack?.kind === "in_note_ai_chat" ? topBack.chatId : null;
    const chatIdFromForwardTransition =
      state.navCurrent?.kind === "in_note_ai_chat" &&
      state.navForwardStack.some(
        (e) =>
          e.kind === "note" &&
          e.anchorBlockId === pendingAnchorHighlight.blockId,
      )
        ? state.navCurrent.chatId
        : null;
    const resolvedChatId = chatIdFromBack ?? chatIdFromForwardTransition;
    if (resolvedChatId) {
      setAnchorReturnChip({
        relPath: match.tab.relPath,
        tabId: match.tab.id,
        pane: match.pane,
        blockId: resolved?.id ?? pendingAnchorHighlight.blockId,
        chatId: resolvedChatId,
      });
    } else {
      setAnchorReturnChip(null);
    }

    clearPendingAnchorHighlight();
  }, [
    activeFolderView,
    activeTabId,
    aiHubOpen,
    clearPendingAnchorHighlight,
    closeInlineAiSession,
    editorReadyNonce,
    focusedPane,
    inlineAiSession,
    openTabs,
    pendingAnchorHighlight,
    splitTabId,
    vaultPath,
  ]);

  // Consume pendingInNoteChatRestore -> reopen InNoteAiOverlay in 对话模式 with exact saved messages.
  useEffect(() => {
    if (!pendingInNoteChatRestore) {
      return;
    }
    const state = useVaultStore.getState();
    const inDbView =
      Boolean(state.activeFolderView) &&
      state.activeFolderView?.mode !== "documents";
    if (state.openTabs.length === 0 || state.aiHubOpen || inDbView) {
      return;
    }

    const saved = useInNoteAiStore
      .getState()
      .getSession(pendingInNoteChatRestore.chatId);
    if (!saved) {
      setAnchorReturnChip(null);
      clearPendingInNoteChatRestore();
      return;
    }

    const targetNorm = normalizeVaultPath(
      pendingInNoteChatRestore.relPath,
    ).toLowerCase();
    const primary = state.openTabs.find((t) => t.id === state.activeTabId);
    const split = state.openTabs.find((t) => t.id === state.splitTabId);
    const candidates: Array<{
      tab: OpenNoteTab | undefined;
      pane: "primary" | "split";
    }> =
      saved.pane === "split"
        ? [
            { tab: split, pane: "split" },
            { tab: primary, pane: "primary" },
          ]
        : [
            { tab: primary, pane: "primary" },
            { tab: split, pane: "split" },
          ];
    const match = candidates.find(
      (c) =>
        c.tab &&
        !c.tab.isVirtual &&
        normalizeVaultPath(c.tab.relPath).toLowerCase() === targetNorm,
    );
    if (!match?.tab) {
      return;
    }

    const editor = getTabEditor(match.tab.id, match.pane);
    if (!editor || editor.isDestroyed) {
      return;
    }

    clearPendingInNoteChatRestore();
    setAnchorReturnChip(null);
    clearEditorBlockAnchor(editor);

    const { selection } = editor.state;
    const trigger: InlineAiTrigger =
      selection instanceof TextSelection && !selection.empty
        ? {
            selectionText: editor.state.doc.textBetween(
              selection.from,
              selection.to,
              "\n",
            ),
            range: { from: selection.from, to: selection.to },
            mode: "selection",
          }
        : {
            selectionText: "",
            range: { from: selection.from, to: selection.from },
            mode: "slash",
          };

    const { anchorRect, noteContext } = extractInlineAiContext(
      editor,
      trigger,
      match.tab.content,
    );

    const sessionId = ++inlineAiSessionIdRef.current;
    setInlineAiSession({
      sessionId,
      tabId: match.tab.id,
      pane: match.pane,
      notePath: match.tab.relPath,
      isExternal: match.tab.sourceKind === "external",
      capturedVaultGeneration: useVaultStore.getState().vaultGeneration,
      noteContext,
      trigger,
      anchorRect,
      restoredChatId: saved.chatId,
      restoredMessages: saved.messages,
    });
  }, [
    activeFolderView,
    activeTabId,
    aiHubOpen,
    clearPendingInNoteChatRestore,
    editorReadyNonce,
    openTabs,
    pendingInNoteChatRestore,
    splitTabId,
    vaultPath,
  ]);

  // Auto-hide corner return chip when switching notes, closing vault, opening AI Hub/DB view, or opening overlay.
  useEffect(() => {
    if (!anchorReturnChip) {
      return;
    }
    const inDbView =
      Boolean(activeFolderView) && activeFolderView?.mode !== "documents";
    if (openTabs.length === 0 || aiHubOpen || inDbView || inlineAiSession) {
      setAnchorReturnChip(null);
      return;
    }
    const currentTabId =
      focusedPane === "split" && splitTabId ? splitTabId : activeTabId;
    const currentTab = openTabs.find((t) => t.id === currentTabId);
    if (
      !currentTab ||
      normalizeVaultPath(currentTab.relPath).toLowerCase() !==
        normalizeVaultPath(anchorReturnChip.relPath).toLowerCase()
    ) {
      setAnchorReturnChip(null);
    }
  }, [
    activeFolderView,
    activeTabId,
    aiHubOpen,
    anchorReturnChip,
    focusedPane,
    inlineAiSession,
    openTabs,
    splitTabId,
    vaultPath,
  ]);

  const primaryTab = openTabs.find((t) => t.id === activeTabId) ?? null;
  const splitTab = openTabs.find((t) => t.id === splitTabId) ?? null;
  const isDbView =
    Boolean(activeFolderView) && activeFolderView?.mode !== "documents";
  const focusedTab =
    focusedPane === "split" && splitTab ? splitTab : primaryTab;
  const activeNoteTab =
    !isDbView && focusedTab && !focusedTab.isVirtual ? focusedTab : null;

  const liveHistoryTab = historyTarget
    ? (openTabs.find(
        (t) =>
          !t.isVirtual &&
          ((historyTarget.tabId && t.id === historyTarget.tabId) ||
            t.relPath.toLowerCase() === historyTarget.noteRelPath.toLowerCase()),
      ) ?? null)
    : null;

  const liveExportTab = exportTarget
    ? (openTabs.find(
        (t) =>
          !t.isVirtual &&
          ((exportTarget.tabId && t.id === exportTarget.tabId) ||
            t.relPath.toLowerCase() === exportTarget.noteRelPath.toLowerCase()),
      ) ?? null)
    : null;

  useEffect(() => {
    if (!vaultPath) {
      setHistoryTarget(null);
      setExportTarget(null);
    }
  }, [vaultPath]);

  const handleOpenHistoryForTab = useCallback(
    (tab?: OpenNoteTab | null) => {
      const target = tab ?? activeNoteTab;
      if (
        !target ||
        target.isVirtual ||
        target.sourceKind === "external" ||
        !useVaultStore.getState().vaultPath
      ) {
        return;
      }
      setHistoryTarget({ noteRelPath: target.relPath, tabId: target.id });
      onOpenHistory?.();
    },
    [activeNoteTab, onOpenHistory],
  );

  const handleOpenHistoryForNode = useCallback(
    (node: PageTreeNode) => {
      if (!node.noteRelPath) {
        return;
      }
      const matchingTab = useVaultStore
        .getState()
        .openTabs.find(
          (t) =>
            !t.isVirtual &&
            t.relPath.toLowerCase() === node.noteRelPath!.toLowerCase(),
        );
      setHistoryTarget({
        noteRelPath: matchingTab?.relPath ?? node.noteRelPath,
        tabId: matchingTab?.id ?? null,
      });
      onOpenHistory?.();
    },
    [onOpenHistory],
  );

  const handleOpenExportForTab = useCallback(
    (tab?: OpenNoteTab | null) => {
      const target = tab ?? activeNoteTab;
      if (
        !target ||
        target.isVirtual ||
        target.sourceKind === "external" ||
        !useVaultStore.getState().vaultPath
      ) {
        return;
      }
      setExportTarget({
        noteRelPath: target.relPath,
        noteTitle: target.title,
        tabId: target.id,
      });
      onRequestExport?.();
    },
    [activeNoteTab, onRequestExport],
  );

  const handleOpenExportForNode = useCallback(
    (node: PageTreeNode) => {
      if (!node.noteRelPath) {
        return;
      }
      const matchingTab = useVaultStore
        .getState()
        .openTabs.find(
          (t) =>
            !t.isVirtual &&
            t.relPath.toLowerCase() === node.noteRelPath!.toLowerCase(),
        );
      setExportTarget({
        noteRelPath: matchingTab?.relPath ?? node.noteRelPath,
        noteTitle: matchingTab?.title ?? node.title,
        tabId: matchingTab?.id ?? null,
      });
      onRequestExport?.();
    },
    [onRequestExport],
  );

  useEffect(() => {
    setAddPropertyRequest((prev) => {
      const nextPrimary =
        prev.primary && prev.primary.tabId === activeTabId ? prev.primary : null;
      const nextSplit =
        prev.split && prev.split.tabId === splitTabId ? prev.split : null;
      if (nextPrimary === prev.primary && nextSplit === prev.split) {
        return prev;
      }
      return { primary: nextPrimary, split: nextSplit };
    });
  }, [activeTabId, splitTabId]);

  const appToolHost = useMemo<AppToolHost>(
    () => ({
      getWorkspaceState: buildLiveAppWorkspaceSnapshot,
      toggleFavorite: (relPath) =>
        useVaultStore.getState().toggleFavorite(relPath),
      setTheme: (theme) => useEditorStore.getState().setTheme(theme),
      setTabsEnabled: (enabled) =>
        useEditorStore.getState().setTabsEnabled(enabled),
      setSidebarOpen: (open) => useEditorStore.getState().setSidebarOpen(open),
      setRightDrawerOpen: (open) =>
        useEditorStore.getState().setRightDrawerOpen(open),
      setRightDrawerTab: (tab) =>
        useEditorStore.getState().setRightDrawerTab(tab),
      setVersionRetentionLimit: (limit) =>
        useEditorStore.getState().setVersionRetentionLimit(limit),
      queuePostTurnAction: () => {
        // Captured and published by useAiStore.sendPrompt upon clean turn completion
      },
    }),
    [],
  );

  const postTurnCallbacksRef = useRef({
    activeNoteTab,
    handleOpenSettings,
    handleOpenHistoryForTab,
    handleOpenHistoryForNode,
    handleOpenExportForTab,
    handleOpenExportForNode,
  });
  postTurnCallbacksRef.current = {
    activeNoteTab,
    handleOpenSettings,
    handleOpenHistoryForTab,
    handleOpenHistoryForNode,
    handleOpenExportForTab,
    handleOpenExportForNode,
  };

  useEffect(() => {
    if (!pendingPostTurnAction) {
      return;
    }
    const action = pendingPostTurnAction;
    clearPendingPostTurnAction();
    const capturedVaultPath = useVaultStore.getState().vaultPath;
    if (!capturedVaultPath) {
      return;
    }

    void (async () => {
      if (action.kind === "open_note") {
        const toastBefore = useEditorStore.getState().statusToast;
        try {
          const opened = await openNoteTab(action.relPath, {
            pane: action.pane ?? "primary",
          });
          if (
            !isMountedRef.current ||
            useVaultStore.getState().vaultPath !== capturedVaultPath
          ) {
            return;
          }
          if (!opened) {
            if (useEditorStore.getState().statusToast === toastBefore) {
              useEditorStore
                .getState()
                .showToast(
                  `Could not open ${action.title || action.relPath} due to an open tab conflict.`,
                  "error",
                );
            }
            return;
          }
          const displayTitle = opened.title || action.title || action.relPath;
          useEditorStore
            .getState()
            .showToast(
              `AI opened ${displayTitle} · Press ‹ to return to AI`,
              "info",
            );
        } catch (err) {
          if (
            isMountedRef.current &&
            useVaultStore.getState().vaultPath === capturedVaultPath
          ) {
            useEditorStore
              .getState()
              .showToast(
                err instanceof Error ? err.message : String(err),
                "error",
              );
          }
        }
        return;
      }

      if (action.kind === "open_folder_view") {
        if (
          !isMountedRef.current ||
          useVaultStore.getState().vaultPath !== capturedVaultPath
        ) {
          return;
        }
        setFolderViewMode(action.folderRel, action.mode);
        const folderLabel = action.folderRel || "Pages";
        const modeLabel = action.mode === "kanban" ? "Board" : "Table";
        useEditorStore
          .getState()
          .showToast(
            `AI opened ${folderLabel} (${modeLabel}) · Press ‹ to return to AI`,
            "info",
          );
        return;
      }

      if (action.kind === "open_modal") {
        if (
          !isMountedRef.current ||
          useVaultStore.getState().vaultPath !== capturedVaultPath
        ) {
          return;
        }
        const callbacks = postTurnCallbacksRef.current;
        if (action.modal === "settings") {
          callbacks.handleOpenSettings(action.settingsTab ?? "general");
          return;
        }

        const vs = useVaultStore.getState();
        const targetRel = action.relPath?.trim() || undefined;
        const matchingTab = targetRel
          ? (vs.openTabs.find(
              (t) =>
                !t.isVirtual &&
                t.relPath.toLowerCase() === targetRel.toLowerCase(),
            ) ?? null)
          : callbacks.activeNoteTab && !callbacks.activeNoteTab.isVirtual
            ? callbacks.activeNoteTab
            : null;
        const catalogEntry = targetRel
          ? (vs.notesCatalog.find(
              (n) => n.relPath.toLowerCase() === targetRel.toLowerCase(),
            ) ?? null)
          : null;

        const modalLabel =
          action.modal === "version_history" ? "Version History" : "Export";

        if (!matchingTab && !catalogEntry) {
          useEditorStore
            .getState()
            .showToast(
              targetRel
                ? `Cannot open ${modalLabel}: '${targetRel}' no longer exists in this Vault.`
                : `Open a saved note before opening ${modalLabel}.`,
              "warning",
            );
          return;
        }

        const fallbackNode: PageTreeNode | null = catalogEntry
          ? {
              id: catalogEntry.relPath,
              slug: catalogEntry.relPath,
              title: catalogEntry.title,
              noteRelPath: catalogEntry.relPath,
              childDirRel: catalogEntry.relPath.replace(/\.md$/i, ""),
              hasCompanionDir: false,
              children: [],
            }
          : null;

        if (action.modal === "version_history") {
          if (matchingTab) {
            callbacks.handleOpenHistoryForTab(matchingTab);
          } else if (fallbackNode) {
            callbacks.handleOpenHistoryForNode(fallbackNode);
          }
          return;
        }

        if (action.modal === "export") {
          if (matchingTab) {
            callbacks.handleOpenExportForTab(matchingTab);
          } else if (fallbackNode) {
            callbacks.handleOpenExportForNode(fallbackNode);
          }
          return;
        }
      }

      if (action.kind === "navigate") {
        const toastBefore = useEditorStore.getState().statusToast;
        const ok =
          action.direction === "back"
            ? await navigateBack()
            : await navigateForward();
        if (
          !ok &&
          isMountedRef.current &&
          useVaultStore.getState().vaultPath === capturedVaultPath &&
          useEditorStore.getState().statusToast === toastBefore
        ) {
          useEditorStore
            .getState()
            .showToast(`Cannot navigate ${action.direction}.`, "warning");
        }
      }
    })();
  }, [
    clearPendingPostTurnAction,
    navigateBack,
    navigateForward,
    openNoteTab,
    pendingPostTurnAction,
    setFolderViewMode,
  ]);

  const handleRequestAddProperty = useCallback(
    (pane: "primary" | "split", tabId: string) => {
      setAddPropertyRequest((prev) => ({
        ...prev,
        [pane]: {
          tabId,
          nonce: prev[pane]?.tabId === tabId ? prev[pane]!.nonce + 1 : 1,
        },
      }));
    },
    [],
  );

  const handleOpenNoteInPane = useCallback(
    (relPath: string, pane: "primary" | "split") => {
      void openNoteTab(relPath, { pane });
    },
    [openNoteTab],
  );

  const handleEditorReady = useCallback(
    (
      tabId: string,
      pane: "primary" | "split",
      editor: Parameters<typeof registerTabEditor>[1],
    ) => {
      registerTabEditor(tabId, editor, pane);
      if (editor) {
        setEditorReadyNonce((prev) => prev + 1);
      }
    },
    [],
  );

  const renderEditorPane = (tab: OpenNoteTab, pane: "primary" | "split") => (
    <EditorPaneView
      key={`${pane}:${tab.id}`}
      tab={tab}
      pane={pane}
      isFocused={focusedPane === pane}
      hasWorkspaceSplit={Boolean(splitTab)}
      editorViewMode={editorViewMode}
      vaultPath={vaultPath}
      vaultTransitioning={vaultTransitioning}
      notesCatalog={notesCatalog}
      addPropertySignal={
        addPropertyRequest[pane]?.tabId === tab.id
          ? addPropertyRequest[pane]!.nonce
          : 0
      }
      renderDatabaseBlock={renderDatabaseBlock}
      onFocusPane={setFocusedPane}
      onMarkDirty={markTabDirty}
      onReload={(tabId) => void reloadTabFromDisk(tabId)}
      onKeepMine={(tabId) => void resolveConflictKeepMine(tabId)}
      onRestoreDeleted={(tabId) => void restoreDeletedTab(tabId)}
      onRetrySave={(tabId) => void flushSave(tabId)}
      onDiscardClose={(tabId) => void closeTab(tabId, { forceDiscard: true })}
      onImportExternal={(tabId) => void importExternalTabToVault(tabId)}
      onOpenWikilink={handleOpenWikilink}
      onTriggerInlineAi={handleTriggerInlineAi}
      onHeadingsChange={setHeadingsForTab}
      onAiDiffInvalidated={() => setDiffInvalidatedNonce((prev) => prev + 1)}
      onRequestExport={handleOpenExportForTab}
      onRequestAddProperty={handleRequestAddProperty}
      onOpenNote={handleOpenNoteInPane}
      onEditorReady={handleEditorReady}
    />
  );

  const canShowVaultNoteModals = Boolean(
    activeNoteTab && activeNoteTab.sourceKind !== "external" && vaultPath !== null,
  );

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[var(--mn-bg)] text-[var(--mn-text)]">
      {sidebarOpen && (
        <Sidebar
          onOpenSettings={() => handleOpenSettings("general")}
          onOpenHistory={handleOpenHistoryForNode}
          onOpenExport={handleOpenExportForNode}
        />
      )}

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <TabBar
          onOpenHistory={() => handleOpenHistoryForTab()}
          onImportExternalTab={(tab) => void importExternalTabToVault(tab.id)}
        />

        {windowCloseBlocked && (
          <div
            role="alert"
            data-testid="window-close-guard-banner"
            className="mn-animate-toast flex flex-wrap items-center justify-between gap-2 border-b border-red-500/25 bg-red-500/10 px-4 py-2 text-xs text-red-700 dark:text-red-300"
          >
            <div className="flex items-center gap-2">
              <AlertCircle
                className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400"
                strokeWidth={1.7}
              />
              <span className="font-medium">
                Unsaved changes or conflicts could not be saved before closing.
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setWindowCloseBlocked(false)}
                className="rounded-lg border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] transition-colors hover:bg-[var(--mn-hover)]"
              >
                Stay &amp; Resolve
              </button>
              <button
                type="button"
                onClick={() => void forceCloseWindow()}
                className="rounded-lg bg-red-600 px-2.5 py-1 text-[11.5px] font-medium text-white transition-colors hover:bg-red-700"
              >
                Discard Unsaved &amp; Close Window
              </button>
            </div>
          </div>
        )}

        {statusToast && (
          <div
            role="status"
            className={`mn-animate-toast flex items-center justify-between border-b px-4 py-1.5 text-xs ${
              statusToast.kind === "error"
                ? "border-red-500/20 bg-red-500/8 text-red-700 dark:text-red-300"
                : statusToast.kind === "warning"
                  ? "border-amber-500/20 bg-amber-500/10 text-amber-800 dark:text-amber-300"
                  : "border-[var(--mn-border)] bg-[var(--mn-elevated)] text-[var(--mn-text-secondary)]"
            }`}
          >
            <span>{statusToast.message}</span>
            <button
              type="button"
              onClick={clearToast}
              className="ml-3 text-[11px] font-medium text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
            >
              Dismiss
            </button>
          </div>
        )}

        {!aiHubOpen && agentStatus === "awaiting_approval" && (
          <div
            role="status"
            data-testid="ai-approval-recovery-banner"
            className="mn-animate-toast flex items-center justify-between gap-3 border-b border-[#b25000]/25 bg-[#b25000]/[0.07] px-4 py-1.5 text-xs text-[#8f4000] dark:border-[#ff9f0a]/30 dark:bg-[#ff9f0a]/12 dark:text-[#ffd180]"
          >
            <div className="flex min-w-0 items-center gap-2">
              <Sparkles
                className="h-3.5 w-3.5 shrink-0 text-[#b25000] dark:text-[#ffb340]"
                strokeWidth={1.6}
              />
              <span className="truncate font-medium">
                AI is waiting for your approval
                {pendingApproval?.toolName ? ` (${pendingApproval.toolName})` : ""}
              </span>
            </div>
            <button
              type="button"
              onClick={() =>
                openAiHub(
                  pendingApproval?.sessionId ??
                    useAiStore.getState().activeSessionId,
                )
              }
              className="shrink-0 rounded-md border border-[#b25000]/30 bg-[var(--mn-surface)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] transition-colors hover:bg-[var(--mn-hover)]"
            >
              Open AI Workspace
            </button>
          </div>
        )}

        <div className="flex min-h-0 flex-1 overflow-hidden">
          {aiHubOpen ? (
            <main
              aria-label="AI Workspace"
              className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--mn-bg)]"
            >
              {renderAiWorkspace ? (
                renderAiWorkspace()
              ) : (
                <AiWorkspaceView
                  onOpenNoteCitation={(relPath) =>
                    void openNoteTab(relPath).catch((err) => {
                      useEditorStore
                        .getState()
                        .showToast(
                          err instanceof Error ? err.message : String(err),
                          "error",
                        );
                    })
                  }
                  onOpenSettings={() => handleOpenSettings("llm")}
                  onOpenMcpSettings={() => handleOpenSettings("mcp")}
                  appToolHost={appToolHost}
                  externalTools={externalTools}
                  executeExternalTool={executeExternalTool}
                  mcpResources={mcpResources}
                  mcpPrompts={mcpPrompts}
                  onReadMcpResource={onReadMcpResource}
                  onRunMcpPrompt={onRunMcpPrompt}
                />
              )}
            </main>
          ) : activeFolderView && activeFolderView.mode !== "documents" ? (
            <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--mn-bg)]">
              {renderFolderDatabaseView ? (
                renderFolderDatabaseView(activeFolderView.folderRel)
              ) : (
                <FolderDatabaseView
                  folderRel={activeFolderView.folderRel}
                  requestedMode={activeFolderView.mode}
                  onOpenNote={(relPath) => void openNoteTab(relPath)}
                  onBackToDocuments={() =>
                    setFolderViewMode(activeFolderView.folderRel, "documents")
                  }
                />
              )}
            </main>
          ) : !primaryTab ? (
            <main className="flex flex-1 flex-col items-center justify-center bg-[var(--mn-bg)] px-6 text-center">
              <div className="max-w-sm space-y-3">
                <h2 className="text-[17px] font-semibold tracking-[-0.02em] text-[var(--mn-text)]">
                  No page open
                </h2>
                <p className="text-[13px] leading-relaxed text-[var(--mn-muted)]">
                  Select a page from the sidebar, search with{" "}
                  <kbd className="rounded bg-[var(--mn-elevated)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--mn-text-secondary)]">
                    Ctrl+K
                  </kbd>
                  , or start a blank page.
                </p>
                <div className="flex items-center justify-center gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() =>
                      void createNote("", "Untitled").then((created) => {
                        if (created) {
                          setFocusTitleTabId(created.id);
                        }
                      })
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--mn-accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>New Page</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setCommandPaletteOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-3.5 py-1.5 text-xs font-medium text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                  >
                    <Search className="h-3.5 w-3.5" />
                    <span>Search Vault</span>
                  </button>
                </div>
              </div>
            </main>
          ) : (
            <main className="relative flex min-w-0 flex-1 divide-x divide-[var(--mn-border)] overflow-hidden">
              {renderEditorPane(primaryTab, "primary")}
              {splitTab && renderEditorPane(splitTab, "split")}

              {anchorReturnChip && !inlineAiSession && (
                <div
                  data-testid="anchor-return-chip"
                  className="mn-animate-pop absolute right-5 bottom-5 z-30 inline-flex items-center overflow-hidden rounded-full border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] text-[11.5px] font-medium text-[var(--mn-text)] shadow-[var(--mn-shadow-lg)] backdrop-blur-md"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setAnchorReturnChip(null);
                      void navigateBack();
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 transition-colors hover:bg-[var(--mn-hover)]"
                  >
                    <ArrowLeft
                      className="h-3.5 w-3.5 text-[var(--mn-accent)]"
                      strokeWidth={1.7}
                    />
                    <span>返回 AI 对话 · Alt+←</span>
                  </button>
                  <button
                    type="button"
                    aria-label="关闭返回提示"
                    onClick={() => setAnchorReturnChip(null)}
                    className="border-l border-[var(--mn-border)] px-2 py-1.5 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                  >
                    <X className="h-3 w-3" strokeWidth={1.6} />
                  </button>
                </div>
              )}
            </main>
          )}

          <OutlineBacklinksDrawer />
        </div>
      </div>

      {inlineAiSession && (
        <InNoteAiOverlay
          key={inlineAiSession.sessionId}
          editor={getTabEditor(inlineAiSession.tabId, inlineAiSession.pane)}
          trigger={inlineAiSession.trigger}
          notePath={inlineAiSession.notePath}
          isExternalNote={inlineAiSession.isExternal || vaultPath === null}
          noteContext={inlineAiSession.noteContext}
          anchorRect={inlineAiSession.anchorRect}
          restoredChatId={inlineAiSession.restoredChatId}
          restoredMessages={inlineAiSession.restoredMessages}
          diffInvalidatedNonce={diffInvalidatedNonce}
          onCommitDiff={async (hunks, applyPendingAsAccepted) => {
            const capturedSession = inlineAiSession;
            const capturedSessionId = capturedSession.sessionId;
            const preCommitEditor = getTabEditor(
              capturedSession.tabId,
              capturedSession.pane,
            );
            const docBeforeAwait =
              preCommitEditor && !preCommitEditor.isDestroyed
                ? preCommitEditor.state.doc
                : null;
            const preState = useVaultStore.getState();
            const currentTab = preState.openTabs.find(
              (t) => t.id === capturedSession.tabId,
            );
            if (
              currentTab &&
              !currentTab.isVirtual &&
              currentTab.sourceKind !== "external" &&
              preState.vaultPath !== null
            ) {
              await saveNoteVersion(
                currentTab.relPath,
                "pre_ai",
                currentTab.content,
              ).catch(() => {});
            }
            const postState = useVaultStore.getState();
            const expectedActiveTabId =
              capturedSession.pane === "split"
                ? postState.splitTabId
                : postState.activeTabId;
            const postIsDbView =
              Boolean(postState.activeFolderView) &&
              postState.activeFolderView?.mode !== "documents";
            const vaultTabSwitchedVault =
              !capturedSession.isExternal &&
              (!postState.vaultPath ||
                postState.vaultGeneration !==
                  capturedSession.capturedVaultGeneration);
            if (
              inlineAiSessionIdRef.current !== capturedSessionId ||
              vaultTabSwitchedVault ||
              postState.aiHubOpen ||
              postIsDbView ||
              expectedActiveTabId !== capturedSession.tabId
            ) {
              return false;
            }
            const editor = getTabEditor(
              capturedSession.tabId,
              capturedSession.pane,
            );
            if (!editor || editor.isDestroyed) {
              return false;
            }
            if (docBeforeAwait && editor.state.doc !== docBeforeAwait) {
              const pluginState = aiDiffDecorationPluginKey.getState(editor.state);
              if (pluginState && pluginState.hunks.length > 0) {
                clearAiDiffDecorations(editor);
                setDiffInvalidatedNonce((prev) => prev + 1);
              }
              return false;
            }
            const applied = applyInNoteDiffHunksToEditor(editor, hunks, {
              applyPendingAsAccepted,
            });
            clearAiDiffDecorations(editor);
            closeInlineAiSession();
            if (!editor.isDestroyed) {
              editor.view.focus();
            }
            return applied;
          }}
          onSaveDiscussSession={({ chatId, messages, lastAnchorBlockId }) => {
            const capturedSession = inlineAiSession;
            const liveTab = useVaultStore
              .getState()
              .openTabs.find((t) => t.id === capturedSession.tabId);
            const relPath = liveTab?.relPath ?? capturedSession.notePath;
            useInNoteAiStore.getState().saveSession({
              chatId,
              relPath,
              tabId: capturedSession.tabId,
              pane: capturedSession.pane,
              messages,
              lastAnchorBlockId,
              updatedAt: Date.now(),
            });
          }}
          onJumpToAnchor={({ chatId, blockId, snippet, messages }) => {
            const capturedSession = inlineAiSession;
            const liveTab = useVaultStore
              .getState()
              .openTabs.find((t) => t.id === capturedSession.tabId);
            const relPath = liveTab?.relPath ?? capturedSession.notePath;
            useInNoteAiStore.getState().saveSession({
              chatId,
              relPath,
              tabId: capturedSession.tabId,
              pane: capturedSession.pane,
              messages,
              lastAnchorBlockId: blockId,
              updatedAt: Date.now(),
            });
            closeInlineAiSession();
            jumpToNoteAnchorFromDiscuss({
              relPath,
              tabId: capturedSession.tabId,
              pane: capturedSession.pane,
              chatId,
              anchorBlockId: blockId,
              anchorSnippet: snippet,
            });
          }}
          onClose={() => {
            const capturedSession = inlineAiSession;
            const editor = getTabEditor(
              capturedSession.tabId,
              capturedSession.pane,
            );
            closeInlineAiSession();
            if (editor && !editor.isDestroyed) {
              editor.view.focus();
            }
          }}
          onOpenSettings={() => {
            closeInlineAiSession();
            handleOpenSettings("llm");
          }}
        />
      )}

      <CommandPalette
        onOpenSettings={() => handleOpenSettings("general")}
        onOpenHistory={
          canShowVaultNoteModals && activeNoteTab
            ? () => handleOpenHistoryForTab(activeNoteTab)
            : undefined
        }
        onOpenExport={
          canShowVaultNoteModals && activeNoteTab
            ? () => handleOpenExportForTab(activeNoteTab)
            : undefined
        }
      />
      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        initialTab={settingsTab}
        renderMcpTab={renderMcpSettingsTab}
      />
      <VersionHistoryModal
        open={historyTarget !== null}
        noteRelPath={liveHistoryTab?.relPath ?? historyTarget?.noteRelPath ?? null}
        tabId={liveHistoryTab?.id ?? null}
        currentContent={liveHistoryTab?.content ?? null}
        onClose={() => setHistoryTarget(null)}
      />
      <ExportModal
        open={exportTarget !== null}
        noteRelPath={liveExportTab?.relPath ?? exportTarget?.noteRelPath ?? null}
        noteTitle={liveExportTab?.title ?? exportTarget?.noteTitle ?? null}
        tabId={liveExportTab?.id ?? null}
        onClose={() => setExportTarget(null)}
      />
    </div>
  );
}
