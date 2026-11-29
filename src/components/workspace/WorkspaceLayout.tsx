import {
  AlertCircle,
  ArrowLeft,
  FilePlus,
  Search,
  Table2,
  Trash2,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect } from "react";
import { NotionEditor } from "../editor/NotionEditor";
import { splitWikilinkTarget } from "../editor/extensions/WikilinkNode";
import { resolveWikilinkNote } from "../editor/extensions/WikilinkNode";
import {
  isTauriRuntime,
  listenVaultFsEvents,
  registerWindowCloseFlush,
} from "../../lib/tauri";
import {
  registerTabEditor,
  useEditorStore,
} from "../../stores/editorStore";
import { type OpenNoteTab, useVaultStore } from "../../stores/vaultStore";
import { CommandPalette } from "./CommandPalette";
import { ConflictBanner } from "./ConflictBanner";
import { OutlineBacklinksDrawer } from "./OutlineBacklinksDrawer";
import { PageHeader } from "./PageHeader";
import { PropertiesBar } from "./PropertiesBar";
import { Sidebar } from "./Sidebar";
import { TabBar } from "./TabBar";

export interface WorkspaceLayoutProps {
  renderFolderDatabaseView?: (folderRel: string) => ReactNode;
  renderDatabaseBlock?: (
    configYaml: string,
    onChangeYaml: (nextYaml: string) => void,
  ) => ReactNode;
  renderRightAiPanel?: () => ReactNode;
  onOpenSettings?: () => void;
}

export function WorkspaceLayout({
  renderFolderDatabaseView,
  renderDatabaseBlock,
  renderRightAiPanel,
  onOpenSettings,
}: WorkspaceLayoutProps) {
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const openTabs = useVaultStore((s) => s.openTabs);
  const activeTabId = useVaultStore((s) => s.activeTabId);
  const splitTabId = useVaultStore((s) => s.splitTabId);
  const focusedPane = useVaultStore((s) => s.focusedPane);
  const notesCatalog = useVaultStore((s) => s.notesCatalog);
  const activeFolderView = useVaultStore((s) => s.activeFolderView);

  const openNoteTab = useVaultStore((s) => s.openNoteTab);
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
  const closeFolderView = useVaultStore((s) => s.closeFolderView);

  const sidebarOpen = useEditorStore((s) => s.sidebarOpen);
  const rightAiPanelOpen = useEditorStore((s) => s.rightAiPanelOpen);
  const toggleCommandPalette = useEditorStore((s) => s.toggleCommandPalette);
  const setCommandPaletteOpen = useEditorStore((s) => s.setCommandPaletteOpen);
  const setHeadingsForTab = useEditorStore((s) => s.setHeadingsForTab);
  const statusToast = useEditorStore((s) => s.statusToast);
  const clearToast = useEditorStore((s) => s.clearToast);

  // Subscribe to Rust filesystem watcher events
  useEffect(() => {
    if (!vaultPath) {
      return;
    }
    let unlisten: (() => void) | null = null;
    let active = true;
    void listenVaultFsEvents((event) => {
      void handleExternalFsEvent(event);
    }).then((fn) => {
      if (active) {
        unlisten = fn;
      } else {
        fn();
      }
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [vaultPath, handleExternalFsEvent]);

  // Global keyboard shortcuts: Ctrl+K, Ctrl+S, Ctrl+\
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) {
        return;
      }
      const key = e.key.toLowerCase();
      if (key === "k") {
        e.preventDefault();
        toggleCommandPalette();
      } else if (key === "s") {
        e.preventDefault();
        void flushSave();
      } else if (e.key === "\\") {
        e.preventDefault();
        toggleSplitPane();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [flushSave, toggleCommandPalette, toggleSplitPane]);

  // Flush dirty non-conflicted tabs on Tauri window close & browser beforeunload
  useEffect(() => {
    let unlistenWindowClose: (() => void) | null = null;
    let active = true;

    void registerWindowCloseFlush(() => flushSave()).then((fn) => {
      if (active) {
        unlistenWindowClose = fn;
      } else {
        fn();
      }
    });

    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      const hasDirty = useVaultStore
        .getState()
        .openTabs.some((t) => t.isDirty);
      if (hasDirty) {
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

  const handleOpenWikilink = useCallback(
    (target: string, pane: "primary" | "split") => {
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

  const primaryTab = openTabs.find((t) => t.id === activeTabId) ?? null;
  const splitTab = openTabs.find((t) => t.id === splitTabId) ?? null;

  const renderEditorPane = (
    tab: OpenNoteTab,
    pane: "primary" | "split",
  ) => {
    const editorWidthClass = tab.fullWidth
      ? "w-full px-6 sm:px-10 pb-20"
      : "mx-auto w-full max-w-3xl px-4 sm:px-8 pb-20";

    const isFocused = focusedPane === pane;

    return (
      <section
        key={`${pane}:${tab.id}`}
        onMouseDown={() => setFocusedPane(pane)}
        className={`flex min-w-0 flex-1 flex-col overflow-y-auto bg-[var(--mn-bg)] ${
          splitTab && isFocused ? "ring-1 ring-inset ring-blue-500/20" : ""
        }`}
      >
        {tab.conflict && (
          <ConflictBanner
            relPath={tab.relPath}
            localContent={tab.content}
            conflict={tab.conflict}
            onReload={() => void reloadTabFromDisk(tab.id)}
            onKeepMine={() => void resolveConflictKeepMine(tab.id)}
          />
        )}

        {tab.deletedOnDisk && (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 border-b border-red-300 bg-red-50 px-4 py-2 text-xs text-red-950 dark:border-red-800 dark:bg-red-950/50 dark:text-red-100"
          >
            <div className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4 text-red-600" />
              <span>
                <strong>{tab.relPath}</strong> was deleted on disk, but your
                unsaved buffer is preserved.
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void restoreDeletedTab(tab.id)}
                className="rounded bg-red-700 px-2.5 py-1 font-medium text-white hover:bg-red-800"
              >
                Save to Restore
              </button>
              <button
                type="button"
                onClick={() => void closeTab(tab.id)}
                className="inline-flex items-center gap-1 rounded border border-red-300 px-2 py-1 hover:bg-red-100 dark:border-red-700 dark:hover:bg-red-900"
              >
                <Trash2 className="h-3 w-3" />
                <span>Discard &amp; Close</span>
              </button>
            </div>
          </div>
        )}

        <PageHeader key={`hdr:${pane}:${tab.id}`} tab={tab} />
        <PropertiesBar key={`props:${pane}:${tab.id}`} tab={tab} />

        <div className={editorWidthClass}>
          <NotionEditor
            notePath={tab.relPath}
            initialRaw={tab.content}
            notesCatalog={notesCatalog}
            onContentChange={(nextRaw) => markTabDirty(tab.id, nextRaw)}
            onOpenWikilink={(target) => handleOpenWikilink(target, pane)}
            onHeadingsChange={(headings) => setHeadingsForTab(tab.id, headings)}
            renderDatabaseBlock={renderDatabaseBlock}
            onEditorReady={(editor) => registerTabEditor(tab.id, editor, pane)}
          />
        </div>
      </section>
    );
  };

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[var(--mn-bg)] text-[var(--mn-text)]">
      {sidebarOpen && <Sidebar onOpenSettings={onOpenSettings} />}

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <TabBar hasAiPanel={Boolean(renderRightAiPanel)} />

        {statusToast && (
          <div
            role="status"
            className={`flex items-center justify-between border-b px-4 py-1.5 text-xs ${
              statusToast.kind === "error"
                ? "border-red-300 bg-red-50 text-red-900 dark:border-red-800 dark:bg-red-950/60 dark:text-red-100"
                : statusToast.kind === "warning"
                  ? "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-100"
                  : "border-blue-200 bg-blue-50 text-blue-900 dark:border-blue-800 dark:bg-blue-950/50 dark:text-blue-100"
            }`}
          >
            <span>{statusToast.message}</span>
            <button
              type="button"
              onClick={clearToast}
              className="ml-3 text-[11px] underline"
            >
              Dismiss
            </button>
          </div>
        )}

        <div className="flex min-h-0 flex-1 overflow-hidden">
          {activeFolderView && activeFolderView.mode !== "documents" ? (
            <main className="flex min-w-0 flex-1 flex-col overflow-auto bg-[var(--mn-bg)]">
              {renderFolderDatabaseView ? (
                renderFolderDatabaseView(activeFolderView.folderRel)
              ) : (
                <div className="mx-auto flex max-w-2xl flex-col items-center justify-center px-6 py-16 text-center">
                  <Table2 className="mb-3 h-10 w-10 text-[var(--mn-muted)]" />
                  <h2 className="text-lg font-semibold">
                    {activeFolderView.folderRel || "Vault Root"} ·{" "}
                    {activeFolderView.mode === "kanban"
                      ? "Kanban View"
                      : "Table View"}
                  </h2>
                  <p className="mt-1 text-xs text-[var(--mn-muted)]">
                    Database view slot ready for{" "}
                    <code>{activeFolderView.folderRel || "."}</code>.
                  </p>
                  <button
                    type="button"
                    onClick={closeFolderView}
                    className="mt-4 inline-flex items-center gap-1.5 rounded-lg border border-[var(--mn-border)] px-3 py-1.5 text-xs hover:bg-[var(--mn-hover)]"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    <span>Back to Documents</span>
                  </button>
                </div>
              )}
            </main>
          ) : !primaryTab ? (
            <main className="flex flex-1 flex-col items-center justify-center px-6 text-center">
              <div className="max-w-sm space-y-3">
                <h2 className="text-base font-semibold">No note open</h2>
                <p className="text-xs text-[var(--mn-muted)]">
                  Pick a page from the sidebar, search with{" "}
                  <kbd className="rounded border border-[var(--mn-border)] px-1">
                    Ctrl+K
                  </kbd>
                  , or create a fresh note.
                </p>
                <div className="flex items-center justify-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => void createNote("", "Untitled")}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--mn-accent)] px-3 py-1.5 text-xs font-medium text-[var(--mn-accent-fg)] hover:opacity-90"
                  >
                    <FilePlus className="h-3.5 w-3.5" />
                    <span>New Note</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setCommandPaletteOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--mn-border)] px-3 py-1.5 text-xs hover:bg-[var(--mn-hover)]"
                  >
                    <Search className="h-3.5 w-3.5" />
                    <span>Search Vault</span>
                  </button>
                </div>
              </div>
            </main>
          ) : (
            <main className="flex min-w-0 flex-1 divide-x divide-[var(--mn-border)] overflow-hidden">
              {renderEditorPane(primaryTab, "primary")}
              {splitTab && renderEditorPane(splitTab, "split")}
            </main>
          )}

          <OutlineBacklinksDrawer />

          {rightAiPanelOpen && renderRightAiPanel && (
            <aside
              aria-label="AI Assistant Panel"
              className="flex w-96 shrink-0 flex-col border-l border-[var(--mn-border)] bg-[var(--mn-surface)]"
            >
              {renderRightAiPanel()}
            </aside>
          )}
        </div>
      </div>

      <CommandPalette onOpenSettings={onOpenSettings} />
    </div>
  );
}
