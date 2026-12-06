import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Code2,
  Columns2,
  Eye,
  History,
  PanelLeft,
  PanelRight,
  Sparkles,
  X,
} from "lucide-react";
import { useMemo } from "react";
import { buildPageTree, getPageAncestors } from "../../lib/pageTree";
import { toggleMaximizeWindow } from "../../lib/tauri";
import { type EditorViewMode, useEditorStore } from "../../stores/editorStore";
import { type OpenNoteTab, useVaultStore } from "../../stores/vaultStore";
import { WindowControls } from "./WindowControls";

export interface TabBarProps {
  onOpenHistory?: () => void;
  onImportExternalTab?: (tab: OpenNoteTab) => void;
}

const EDITOR_VIEW_MODES: ReadonlyArray<{
  id: EditorViewMode;
  label: string;
  Icon: typeof Eye;
}> = [
  { id: "visual", label: "Visual", Icon: Eye },
  { id: "split", label: "Split", Icon: Columns2 },
  { id: "source", label: "Source", Icon: Code2 },
];

interface BreadcrumbSegment {
  key: string;
  title: string;
  noteRelPath: string | null;
  childDirRel: string | null;
}

function renderQuietSaveStatus(tab: OpenNoteTab | null) {
  if (!tab) {
    return null;
  }
  if (tab.conflict) {
    return (
      <span
        aria-live="polite"
        className="ml-2 shrink-0 text-[11px] font-medium text-amber-600 dark:text-amber-400"
      >
        Conflict
      </span>
    );
  }
  if (tab.saveError) {
    return (
      <span
        aria-live="polite"
        title={tab.saveError}
        className="ml-2 shrink-0 text-[11px] font-medium text-red-600 dark:text-red-400"
      >
        Save failed
      </span>
    );
  }
  if (tab.isSaving) {
    return (
      <span
        aria-live="polite"
        className="ml-2 shrink-0 text-[11px] text-[var(--mn-muted)]"
      >
        Saving...
      </span>
    );
  }
  if (tab.isDirty) {
    return (
      <span
        aria-live="polite"
        className="ml-2 inline-flex shrink-0 items-center gap-1 text-[11px] text-[var(--mn-accent)]"
      >
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--mn-accent)]" />
        <span>Unsaved</span>
      </span>
    );
  }
  if (tab.isVirtual && !tab.lastSavedAt) {
    return null;
  }
  return (
    <span
      aria-live="polite"
      className="ml-2 shrink-0 text-[11px] text-[var(--mn-muted)]/75"
    >
      Saved
    </span>
  );
}

export function TabBar({ onOpenHistory, onImportExternalTab }: TabBarProps) {
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const tree = useVaultStore((s) => s.tree);
  const notesCatalog = useVaultStore((s) => s.notesCatalog);
  const openTabs = useVaultStore((s) => s.openTabs);
  const activeTabId = useVaultStore((s) => s.activeTabId);
  const splitTabId = useVaultStore((s) => s.splitTabId);
  const focusedPane = useVaultStore((s) => s.focusedPane);
  const activeFolderView = useVaultStore((s) => s.activeFolderView);
  const aiHubOpen = useVaultStore((s) => s.aiHubOpen);
  const canGoBack = useVaultStore((s) => s.navBackStack.length > 0);
  const canGoForward = useVaultStore((s) => s.navForwardStack.length > 0);
  const setActiveTab = useVaultStore((s) => s.setActiveTab);
  const closeTab = useVaultStore((s) => s.closeTab);
  const openNoteTab = useVaultStore((s) => s.openNoteTab);
  const openVirtualParentTab = useVaultStore((s) => s.openVirtualParentTab);
  const closeFolderView = useVaultStore((s) => s.closeFolderView);
  const toggleSplitPane = useVaultStore((s) => s.toggleSplitPane);
  const navigateBack = useVaultStore((s) => s.navigateBack);
  const navigateForward = useVaultStore((s) => s.navigateForward);

  const tabsEnabled = useEditorStore((s) => s.tabsEnabled);
  const editorViewMode = useEditorStore((s) => s.editorViewMode);
  const setEditorViewMode = useEditorStore((s) => s.setEditorViewMode);
  const sidebarOpen = useEditorStore((s) => s.sidebarOpen);
  const toggleSidebar = useEditorStore((s) => s.toggleSidebar);
  const rightDrawerOpen = useEditorStore((s) => s.rightDrawerOpen);
  const toggleRightDrawer = useEditorStore((s) => s.toggleRightDrawer);

  const pageTree = useMemo(() => {
    const catalogMap = new Map<string, { title: string }>();
    for (const item of notesCatalog) {
      catalogMap.set(item.relPath, { title: item.title });
    }
    for (const tab of openTabs) {
      if (tab.sourceKind !== "external") {
        catalogMap.set(tab.relPath, { title: tab.title });
      }
    }
    return buildPageTree(tree, catalogMap);
  }, [notesCatalog, openTabs, tree]);

  const targetTabId =
    focusedPane === "split" && splitTabId ? splitTabId : activeTabId;
  const activeTab =
    openTabs.find((t) => t.id === targetTabId) ??
    openTabs.find((t) => t.id === activeTabId) ??
    null;

  const isDatabaseViewActive =
    Boolean(activeFolderView) && activeFolderView?.mode !== "documents";
  const isNoteTabActive = !aiHubOpen && !isDatabaseViewActive && Boolean(activeTab);
  const isExternalActive = activeTab?.sourceKind === "external";

  const breadcrumbSegments = useMemo<BreadcrumbSegment[]>(() => {
    if (aiHubOpen) {
      return [
        {
          key: "ai-hub",
          title: "AI",
          noteRelPath: null,
          childDirRel: null,
        },
      ];
    }

    if (isDatabaseViewActive && activeFolderView) {
      const modeLabel =
        activeFolderView.mode === "kanban" ? "Board view" : "Table view";
      if (!activeFolderView.folderRel) {
        return [
          {
            key: "root-pages",
            title: "Pages",
            noteRelPath: null,
            childDirRel: "",
          },
          {
            key: `root-${activeFolderView.mode}`,
            title: modeLabel,
            noteRelPath: null,
            childDirRel: null,
          },
        ];
      }
      const folderAncestors = getPageAncestors(
        activeFolderView.folderRel,
        pageTree,
      );
      const baseSegments: BreadcrumbSegment[] =
        folderAncestors.length > 0
          ? folderAncestors.map((node) => ({
              key: node.id,
              title: node.title,
              noteRelPath: node.noteRelPath,
              childDirRel: node.childDirRel,
            }))
          : activeFolderView.folderRel
              .split("/")
              .filter(Boolean)
              .map((seg, idx, arr) => ({
                key: arr.slice(0, idx + 1).join("/"),
                title: seg,
                noteRelPath: null,
                childDirRel: arr.slice(0, idx + 1).join("/"),
              }));
      return [
        ...baseSegments,
        {
          key: `${activeFolderView.folderRel}-${activeFolderView.mode}`,
          title: modeLabel,
          noteRelPath: null,
          childDirRel: null,
        },
      ];
    }

    if (!activeTab) {
      return [];
    }

    if (activeTab.sourceKind === "external") {
      return [
        {
          key: activeTab.id,
          title: activeTab.title || "Untitled",
          noteRelPath: null,
          childDirRel: null,
        },
      ];
    }

    const ancestors = getPageAncestors(activeTab.relPath, pageTree);
    if (ancestors.length > 0) {
      return ancestors.map((node) => ({
        key: node.id,
        title: node.title,
        noteRelPath: node.noteRelPath,
        childDirRel: node.childDirRel,
      }));
    }

    const cleanParts = activeTab.relPath
      .replace(/\.md$/i, "")
      .split("/")
      .filter(Boolean);
    if (cleanParts.length === 0) {
      return [
        {
          key: activeTab.id,
          title: activeTab.title || "Untitled",
          noteRelPath: activeTab.relPath,
          childDirRel: null,
        },
      ];
    }
    return cleanParts.map((part, idx) => {
      const isLast = idx === cleanParts.length - 1;
      const prefix = cleanParts.slice(0, idx + 1).join("/");
      return {
        key: isLast ? activeTab.id : prefix,
        title: isLast ? activeTab.title || part : part,
        noteRelPath: isLast ? activeTab.relPath : null,
        childDirRel: prefix,
      };
    });
  }, [activeFolderView, activeTab, aiHubOpen, isDatabaseViewActive, pageTree]);

  const handleBreadcrumbClick = (segment: BreadcrumbSegment) => {
    if (segment.key === "root-pages") {
      closeFolderView();
      return;
    }
    if (segment.noteRelPath) {
      void openNoteTab(segment.noteRelPath);
      return;
    }
    if (segment.childDirRel) {
      void openVirtualParentTab(segment.childDirRel, segment.title);
    }
  };

  const handleHeaderDoubleClick = (e: React.MouseEvent<HTMLElement>) => {
    const target = e.target as HTMLElement | null;
    if (
      target?.closest("button, a, input, select, textarea, [role='tab']")
    ) {
      return;
    }
    void toggleMaximizeWindow().catch(() => {});
  };

  const showCompactBreadcrumbsInTabMode =
    tabsEnabled &&
    (aiHubOpen || breadcrumbSegments.length > 1 || isDatabaseViewActive);

  return (
    <header
      data-tauri-drag-region
      onDoubleClick={handleHeaderDoubleClick}
      className="flex h-[38px] shrink-0 items-center justify-between border-b border-[var(--mn-border)] bg-[var(--mn-bg)] px-2.5 text-xs select-none"
    >
      <div
        data-tauri-drag-region
        className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden"
      >
        {!sidebarOpen && (
          <button
            type="button"
            aria-label="Open sidebar"
            title="Open sidebar"
            onClick={toggleSidebar}
            className="inline-flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-[7px] text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          >
            <PanelLeft className="h-4 w-4" strokeWidth={1.6} />
          </button>
        )}

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            aria-label="Go Back"
            title="Back (Alt+Left)"
            disabled={!canGoBack}
            onClick={() => void navigateBack()}
            className="inline-flex h-[26px] w-[26px] items-center justify-center rounded-[7px] text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] disabled:pointer-events-none disabled:opacity-30"
          >
            <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.6} />
          </button>
          <button
            type="button"
            aria-label="Go Forward"
            title="Forward (Alt+Right)"
            disabled={!canGoForward}
            onClick={() => void navigateForward()}
            className="inline-flex h-[26px] w-[26px] items-center justify-center rounded-[7px] text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] disabled:pointer-events-none disabled:opacity-30"
          >
            <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.6} />
          </button>
        </div>

        {!tabsEnabled ? (
          <div
            data-tauri-drag-region
            className="flex min-w-0 items-center gap-1"
          >
            {breadcrumbSegments.length > 0 && (
              <nav
                aria-label="Page breadcrumbs"
                className="flex min-w-0 items-center gap-0.5 text-[12.5px]"
              >
                {breadcrumbSegments.map((seg, idx) => {
                  const isLast = idx === breadcrumbSegments.length - 1;
                  const interactive = Boolean(
                    seg.noteRelPath || seg.childDirRel !== null,
                  );
                  return (
                    <span
                      key={seg.key}
                      className="flex min-w-0 items-center gap-0.5"
                    >
                      {idx > 0 && (
                        <ChevronRight
                          className="h-3 w-3 shrink-0 text-[var(--mn-muted)]/65"
                          aria-hidden="true"
                        />
                      )}
                      {interactive ? (
                        <button
                          type="button"
                          aria-label={`Open page ${seg.title}`}
                          title={seg.title}
                          onClick={() => handleBreadcrumbClick(seg)}
                          className={`max-w-[200px] truncate rounded-md px-1.5 py-0.5 transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] ${
                            isLast
                              ? "font-medium text-[var(--mn-text)]"
                              : "text-[var(--mn-muted)]"
                          }`}
                        >
                          {seg.title}
                        </button>
                      ) : (
                        <span className="inline-flex max-w-[200px] items-center gap-1.5 truncate px-1.5 py-0.5 font-medium text-[var(--mn-text)]">
                          {seg.key === "ai-hub" && (
                            <Sparkles
                              className="h-3.5 w-3.5 shrink-0 text-[var(--mn-accent)]"
                              strokeWidth={1.6}
                            />
                          )}
                          <span className="truncate">{seg.title}</span>
                        </span>
                      )}
                    </span>
                  );
                })}
              </nav>
            )}

            {!aiHubOpen && !isDatabaseViewActive && renderQuietSaveStatus(activeTab)}
            {isNoteTabActive && activeTab && isExternalActive && (
              <button
                type="button"
                aria-label="Close external file"
                title="Close external file"
                onClick={() => void closeTab(activeTab.id)}
                className="ml-1 inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-md text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
              >
                <X className="h-3.5 w-3.5" strokeWidth={1.6} />
              </button>
            )}
          </div>
        ) : (
          <div
            data-tauri-drag-region
            className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden"
          >
            <div
              role="tablist"
              aria-label="Open pages"
              className="flex min-w-0 items-center gap-1 overflow-x-auto"
            >
              {openTabs.map((tab) => {
                const isPrimary = !aiHubOpen && !activeFolderView && tab.id === activeTabId;
                const isSplit = !aiHubOpen && !activeFolderView && tab.id === splitTabId;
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
                    className={`group flex h-[26px] max-w-[176px] shrink-0 items-center gap-1.5 rounded-[7px] px-2 transition-colors ${
                      isFocused
                        ? "bg-[var(--mn-active)] font-medium text-[var(--mn-text)]"
                        : isPrimary || isSplit
                          ? "bg-[var(--mn-hover)] text-[var(--mn-text)]"
                          : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                    }`}
                  >
                    <button
                      type="button"
                      title={
                        tab.sourceKind === "external"
                          ? (tab.externalPath ?? tab.title)
                          : tab.title
                      }
                      onClick={() => void setActiveTab(tab.id, focusedPane)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                    >
                      <span className="truncate text-[12px]">{tab.title}</span>
                    </button>

                    {tab.conflict ? (
                      <span title="Conflict with disk changes">
                        <AlertTriangle className="h-3 w-3 shrink-0 text-amber-500" />
                      </span>
                    ) : tab.isDirty ? (
                      <span
                        title="Unsaved changes"
                        className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--mn-accent)]"
                      />
                    ) : null}

                    <button
                      type="button"
                      aria-label={`Close ${tab.title}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void closeTab(tab.id);
                      }}
                      className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:bg-[var(--mn-hover)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                );
              })}
            </div>

            {showCompactBreadcrumbsInTabMode && (
              <>
                <span
                  aria-hidden="true"
                  className="h-3.5 w-px shrink-0 bg-[var(--mn-border)]"
                />
                <nav
                  aria-label="Page breadcrumbs"
                  className="flex shrink-0 items-center gap-0.5 text-[11.5px] text-[var(--mn-muted)]"
                >
                  {breadcrumbSegments.map((seg, idx) => {
                    const isLast = idx === breadcrumbSegments.length - 1;
                    const interactive = Boolean(
                      seg.noteRelPath || seg.childDirRel !== null,
                    );
                    return (
                      <span
                        key={seg.key}
                        className="flex items-center gap-0.5"
                      >
                        {idx > 0 && (
                          <ChevronRight
                            className="h-2.5 w-2.5 shrink-0 opacity-60"
                            aria-hidden="true"
                          />
                        )}
                        {interactive ? (
                          <button
                            type="button"
                            aria-label={`Open page ${seg.title}`}
                            title={seg.title}
                            onClick={() => handleBreadcrumbClick(seg)}
                            className={`max-w-[130px] truncate rounded px-1 py-0.5 transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] ${
                              isLast ? "text-[var(--mn-text-secondary)]" : ""
                            }`}
                          >
                            {seg.title}
                          </button>
                        ) : (
                          <span className="inline-flex max-w-[140px] items-center gap-1 truncate px-1 py-0.5 font-medium text-[var(--mn-text-secondary)]">
                            {seg.key === "ai-hub" && (
                              <Sparkles
                                className="h-3 w-3 shrink-0 text-[var(--mn-accent)]"
                                strokeWidth={1.6}
                              />
                            )}
                            <span className="truncate">{seg.title}</span>
                          </span>
                        )}
                      </span>
                    );
                  })}
                </nav>
              </>
            )}
          </div>
        )}
      </div>

      <div className="ml-2 flex shrink-0 items-center gap-0.5">
        {isNoteTabActive && activeTab && (
          <>
            {isExternalActive && (
              <>
                <span
                  title={activeTab.externalPath ?? undefined}
                  className="mr-1 inline-flex h-[22px] shrink-0 items-center rounded-md border border-[var(--mn-border)] bg-[var(--mn-elevated)]/70 px-1.5 text-[11px] font-medium text-[var(--mn-muted)]"
                >
                  External
                </span>
                {vaultPath !== null && onImportExternalTab && (
                  <button
                    type="button"
                    onClick={() => onImportExternalTab(activeTab)}
                    title="Copy this file and its relative media into the active Vault"
                    className="mr-1 inline-flex h-[24px] shrink-0 items-center gap-1 rounded-[7px] border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 text-[11.5px] font-medium text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] transition-colors hover:bg-[var(--mn-hover)]"
                  >
                    <span>Import to Vault</span>
                  </button>
                )}
              </>
            )}

            <div
              role="group"
              aria-label="Editor mode"
              title="Switch mode (Ctrl+Shift+M)"
              className="mr-1 inline-flex shrink-0 items-center rounded-lg border border-[var(--mn-border)] bg-[var(--mn-elevated)]/70 p-0.5"
            >
              {EDITOR_VIEW_MODES.map(({ id, label, Icon }) => {
                const active = editorViewMode === id;
                return (
                  <button
                    key={id}
                    type="button"
                    aria-label={label}
                    aria-pressed={active}
                    title="Switch mode (Ctrl+Shift+M)"
                    onClick={() => void setEditorViewMode(id)}
                    className={`inline-flex h-[22px] items-center gap-1 rounded-md px-2 text-[11.5px] font-medium transition-colors duration-150 ${
                      active
                        ? "bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)]"
                        : "text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
                    }`}
                  >
                    <Icon className="h-3 w-3 shrink-0" strokeWidth={1.6} />
                    <span className="hidden sm:inline">{label}</span>
                  </button>
                );
              })}
            </div>
          </>
        )}

        {onOpenHistory &&
          !aiHubOpen &&
          activeTab &&
          !activeTab.isVirtual &&
          !isExternalActive &&
          !isDatabaseViewActive && (
            <button
              type="button"
              onClick={() => onOpenHistory()}
              aria-label="Version History"
              title="Version History"
              className="inline-flex h-[26px] items-center gap-1 rounded-[7px] px-2 text-[12px] text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              <History className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span className="hidden lg:inline">History</span>
            </button>
          )}

        {!aiHubOpen && (
          <>
            <button
              type="button"
              onClick={() => toggleSplitPane()}
              disabled={openTabs.length === 0}
              aria-label="Toggle Split View"
              title="Toggle Split View (Ctrl+\)"
              className={`inline-flex h-[26px] items-center gap-1 rounded-[7px] px-2 text-[12px] transition-colors disabled:opacity-40 ${
                splitTabId
                  ? "bg-[var(--mn-active)] font-medium text-[var(--mn-text)]"
                  : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
              }`}
            >
              <Columns2 className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span className="hidden lg:inline">Split</span>
            </button>

            <button
              type="button"
              onClick={() => toggleRightDrawer()}
              aria-label="Toggle Outline and Backlinks"
              title="Outline & Backlinks"
              className={`inline-flex h-[26px] items-center gap-1 rounded-[7px] px-2 text-[12px] transition-colors ${
                rightDrawerOpen
                  ? "bg-[var(--mn-active)] font-medium text-[var(--mn-text)]"
                  : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
              }`}
            >
              <PanelRight className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span className="hidden lg:inline">Outline</span>
            </button>
          </>
        )}

        <WindowControls showDivider={!aiHubOpen} />
      </div>
    </header>
  );
}
