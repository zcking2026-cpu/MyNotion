import {
  AlertTriangle,
  Columns2,
  FileText,
  PanelLeft,
  PanelRight,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { useEditorStore } from "../../stores/editorStore";
import { useVaultStore } from "../../stores/vaultStore";

export interface TabBarProps {
  hasAiPanel?: boolean;
}

export function TabBar({ hasAiPanel = false }: TabBarProps) {
  const openTabs = useVaultStore((s) => s.openTabs);
  const activeTabId = useVaultStore((s) => s.activeTabId);
  const splitTabId = useVaultStore((s) => s.splitTabId);
  const focusedPane = useVaultStore((s) => s.focusedPane);
  const activeFolderView = useVaultStore((s) => s.activeFolderView);
  const setActiveTab = useVaultStore((s) => s.setActiveTab);
  const closeTab = useVaultStore((s) => s.closeTab);
  const toggleSplitPane = useVaultStore((s) => s.toggleSplitPane);

  const sidebarOpen = useEditorStore((s) => s.sidebarOpen);
  const toggleSidebar = useEditorStore((s) => s.toggleSidebar);
  const rightDrawerOpen = useEditorStore((s) => s.rightDrawerOpen);
  const toggleRightDrawer = useEditorStore((s) => s.toggleRightDrawer);
  const rightAiPanelOpen = useEditorStore((s) => s.rightAiPanelOpen);
  const toggleRightAiPanel = useEditorStore((s) => s.toggleRightAiPanel);
  const setCommandPaletteOpen = useEditorStore((s) => s.setCommandPaletteOpen);

  return (
    <header className="flex h-10 shrink-0 items-center justify-between border-b border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 text-xs">
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        {!sidebarOpen && (
          <button
            type="button"
            aria-label="Open sidebar"
            title="Open sidebar"
            onClick={toggleSidebar}
            className="mr-1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          >
            <PanelLeft className="h-4 w-4" />
          </button>
        )}

        {openTabs.map((tab) => {
          const isPrimary = !activeFolderView && tab.id === activeTabId;
          const isSplit = !activeFolderView && tab.id === splitTabId;
          const isFocused =
            (focusedPane === "primary" && isPrimary) ||
            (focusedPane === "split" && isSplit);

          return (
            <div
              key={tab.id}
              role="tab"
              aria-selected={isPrimary || isSplit}
              onMouseDown={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  void closeTab(tab.id);
                }
              }}
              className={`group flex h-7 max-w-[180px] shrink-0 items-center gap-1.5 rounded-md border px-2 transition-colors ${
                isFocused
                  ? "border-[var(--mn-border)] bg-[var(--mn-bg)] text-[var(--mn-text)] shadow-2xs"
                  : isPrimary || isSplit
                    ? "border-[var(--mn-border)] bg-[var(--mn-bg)]/70 text-[var(--mn-text)]"
                    : "border-transparent text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
              }`}
            >
              <button
                type="button"
                onClick={() => void setActiveTab(tab.id, focusedPane)}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                {tab.icon ? (
                  <span className="shrink-0 text-xs">{tab.icon}</span>
                ) : (
                  <FileText className="h-3.5 w-3.5 shrink-0 opacity-65" />
                )}
                <span className="truncate font-medium">{tab.title}</span>
              </button>

              {tab.conflict ? (
                <span title="Conflict with disk changes">
                  <AlertTriangle className="h-3 w-3 shrink-0 text-amber-500" />
                </span>
              ) : tab.isDirty ? (
                <span
                  title="Unsaved changes"
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-blue-500"
                />
              ) : null}

              <button
                type="button"
                aria-label={`Close ${tab.title}`}
                onClick={(e) => {
                  e.stopPropagation();
                  void closeTab(tab.id);
                }}
                className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded opacity-0 transition-opacity group-hover:opacity-100 hover:bg-[var(--mn-hover)]"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          );
        })}
      </div>

      <div className="ml-2 flex shrink-0 items-center gap-1">
        <button
          type="button"
          onClick={() => setCommandPaletteOpen(true)}
          title="Command Palette (Ctrl+K)"
          aria-label="Open Command Palette"
          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2 text-[11px] text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
        >
          <Search className="h-3 w-3" />
          <span className="hidden sm:inline">Search</span>
          <kbd className="rounded border border-[var(--mn-border)] px-1 text-[10px]">
            Ctrl+K
          </kbd>
        </button>

        <button
          type="button"
          onClick={() => toggleSplitPane()}
          disabled={openTabs.length === 0}
          aria-label="Toggle Split View"
          title="Toggle Split View (Ctrl+\)"
          className={`inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors disabled:opacity-40 ${
            splitTabId
              ? "bg-[var(--mn-hover)] text-[var(--mn-text)]"
              : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          }`}
        >
          <Columns2 className="h-4 w-4" />
        </button>

        <button
          type="button"
          onClick={() => toggleRightDrawer()}
          aria-label="Toggle Outline and Backlinks"
          title="Outline & Backlinks"
          className={`inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors ${
            rightDrawerOpen
              ? "bg-[var(--mn-hover)] text-[var(--mn-text)]"
              : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          }`}
        >
          <PanelRight className="h-4 w-4" />
        </button>

        {hasAiPanel && (
          <button
            type="button"
            onClick={toggleRightAiPanel}
            aria-label="Toggle AI Assistant Panel"
            title="Toggle AI Assistant"
            className={`inline-flex h-7 items-center gap-1 rounded-md px-2 transition-colors ${
              rightAiPanelOpen
                ? "bg-[var(--mn-accent)] text-[var(--mn-accent-fg)]"
                : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            }`}
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span className="hidden md:inline font-medium">AI</span>
          </button>
        )}
      </div>
    </header>
  );
}
