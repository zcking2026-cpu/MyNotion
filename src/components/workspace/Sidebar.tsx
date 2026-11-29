import {
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  Kanban,
  Moon,
  MoreHorizontal,
  PanelLeftClose,
  Pencil,
  Plus,
  Search,
  Settings,
  Star,
  Sun,
  Table2,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  buildPageTree,
  countDescendantPages,
  isDescendantPath,
  isReservedAssetsChildDir,
  type PageTreeNode,
} from "../../lib/pageTree";
import { pickVaultFolder, toggleMaximizeWindow } from "../../lib/tauri";
import { useEditorStore } from "../../stores/editorStore";
import { noteStemFromPath, useVaultStore } from "../../stores/vaultStore";

export interface SidebarProps {
  onOpenSettings?: () => void;
}

function reportSidebarError(err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  useEditorStore.getState().showToast(message, "error");
}

function flattenPageNodes(nodes: PageTreeNode[]): PageTreeNode[] {
  const result: PageTreeNode[] = [];
  for (const node of nodes) {
    result.push(node);
    if (node.children.length > 0) {
      result.push(...flattenPageNodes(node.children));
    }
  }
  return result;
}

export function Sidebar({ onOpenSettings }: SidebarProps) {
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const tree = useVaultStore((s) => s.tree);
  const notesCatalog = useVaultStore((s) => s.notesCatalog);
  const recentVaults = useVaultStore((s) => s.recentVaults);
  const favorites = useVaultStore((s) => s.favorites);
  const openTabs = useVaultStore((s) => s.openTabs);
  const activeTabId = useVaultStore((s) => s.activeTabId);
  const splitTabId = useVaultStore((s) => s.splitTabId);
  const activeFolderView = useVaultStore((s) => s.activeFolderView);

  const openVault = useVaultStore((s) => s.openVault);
  const createStarterVault = useVaultStore((s) => s.createStarterVault);
  const closeVault = useVaultStore((s) => s.closeVault);
  const openNoteTab = useVaultStore((s) => s.openNoteTab);
  const openVirtualParentTab = useVaultStore((s) => s.openVirtualParentTab);
  const createNote = useVaultStore((s) => s.createNote);
  const moveOrRenamePageNode = useVaultStore((s) => s.moveOrRenamePageNode);
  const deletePageNode = useVaultStore((s) => s.deletePageNode);
  const toggleFavorite = useVaultStore((s) => s.toggleFavorite);
  const setFolderViewMode = useVaultStore((s) => s.setFolderViewMode);

  const theme = useEditorStore((s) => s.theme);
  const toggleTheme = useEditorStore((s) => s.toggleTheme);
  const setSidebarOpen = useEditorStore((s) => s.setSidebarOpen);
  const setCommandPaletteOpen = useEditorStore((s) => s.setCommandPaletteOpen);
  const showToast = useEditorStore((s) => s.showToast);

  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [creatingTarget, setCreatingTarget] = useState<{ dirRel: string } | null>(
    null,
  );
  const [createDraft, setCreateDraft] = useState("");
  const [menuNodeId, setMenuNodeId] = useState<string | null>(null);
  const [renamingNodeId, setRenamingNodeId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDeleteNodeId, setConfirmDeleteNodeId] = useState<string | null>(
    null,
  );
  const [dragOverDir, setDragOverDir] = useState<string | null>(null);

  const draggingDirRef = useRef<string | null>(null);
  const switcherRef = useRef<HTMLDivElement | null>(null);
  const activeMenuRef = useRef<HTMLDivElement | null>(null);
  const activeMenuTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!switcherOpen && !menuNodeId) {
      return;
    }
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (switcherOpen && switcherRef.current && !switcherRef.current.contains(target)) {
        setSwitcherOpen(false);
      }
      if (
        menuNodeId &&
        activeMenuRef.current &&
        !activeMenuRef.current.contains(target) &&
        !activeMenuTriggerRef.current?.contains(target)
      ) {
        setMenuNodeId(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSwitcherOpen(false);
        setMenuNodeId(null);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuNodeId, switcherOpen]);

  const catalogMap = useMemo(() => {
    const map = new Map<string, { title: string }>();
    for (const item of notesCatalog) {
      map.set(item.relPath, { title: item.title });
    }
    for (const tab of openTabs) {
      map.set(tab.relPath, { title: tab.title });
    }
    return map;
  }, [notesCatalog, openTabs]);

  const pageTree = useMemo(
    () => buildPageTree(tree, catalogMap),
    [tree, catalogMap],
  );

  const allPageNodes = useMemo(() => flattenPageNodes(pageTree), [pageTree]);

  const activeNoteRel =
    openTabs.find((t) => t.id === activeTabId)?.relPath ?? null;
  const splitNoteRel =
    openTabs.find((t) => t.id === splitTabId)?.relPath ?? null;

  const vaultName = useMemo(() => {
    if (!vaultPath) {
      return "MyNotion";
    }
    const parts = vaultPath.replace(/\\/g, "/").split("/").filter(Boolean);
    return parts[parts.length - 1] ?? vaultPath;
  }, [vaultPath]);

  const isNodeExpanded = (node: PageTreeNode, depth: number): boolean => {
    if (node.childDirRel in expandedDirs) {
      return expandedDirs[node.childDirRel];
    }
    return depth === 0 && node.children.length > 0;
  };

  const toggleNode = (node: PageTreeNode, depth: number) => {
    const currentlyExpanded = isNodeExpanded(node, depth);
    setExpandedDirs((prev) => ({
      ...prev,
      [node.childDirRel]: !currentlyExpanded,
    }));
  };

  const findDraggedNode = (e: React.DragEvent): PageTreeNode | null => {
    const byDir =
      e.dataTransfer?.getData("text/mynotion-pagedir") ||
      draggingDirRef.current ||
      "";
    const byRel = e.dataTransfer?.getData("text/mynotion-relpath") || "";

    if (byDir) {
      const match = allPageNodes.find(
        (n) => n.childDirRel.toLowerCase() === byDir.toLowerCase(),
      );
      if (match) {
        return match;
      }
    }
    if (byRel) {
      const normRel = byRel.replace(/\\/g, "/").toLowerCase();
      const match = allPageNodes.find(
        (n) =>
          (n.noteRelPath && n.noteRelPath.toLowerCase() === normRel) ||
          n.childDirRel.toLowerCase() === normRel,
      );
      if (match) {
        return match;
      }
    }
    return null;
  };

  const hasDragPayload = (e: React.DragEvent): boolean => {
    if (draggingDirRef.current !== null) {
      return true;
    }
    const types = e.dataTransfer?.types;
    if (!types) {
      return false;
    }
    return (
      types.includes("text/mynotion-pagedir") ||
      types.includes("text/mynotion-relpath")
    );
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!creatingTarget) {
      return;
    }
    const trimmed = createDraft.trim();
    if (!trimmed) {
      setCreatingTarget(null);
      setCreateDraft("");
      return;
    }
    if (isReservedAssetsChildDir(creatingTarget.dirRel)) {
      showToast(
        "Cannot create sub-pages inside Vault-root assets directory.",
        "error",
      );
      setCreatingTarget(null);
      setCreateDraft("");
      return;
    }
    const targetDir = creatingTarget.dirRel;
    setCreatingTarget(null);
    setCreateDraft("");
    try {
      await createNote(targetDir, trimmed);
      if (targetDir) {
        setExpandedDirs((prev) => ({ ...prev, [targetDir]: true }));
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleRenameSubmit = async (node: PageTreeNode) => {
    const nextTitle = renameDraft.trim();
    setRenamingNodeId(null);
    if (!nextTitle || nextTitle === node.title) {
      return;
    }
    try {
      const result = await moveOrRenamePageNode(node, { newTitle: nextTitle });
      if (!result.moved && result.error) {
        showToast(result.error, "warning");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleDropIntoPage = async (
    e: React.DragEvent,
    targetParentDirRel: string,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOverDir(null);

    const draggedNode = findDraggedNode(e);
    draggingDirRef.current = null;
    if (!draggedNode) {
      return;
    }

    const normChild = draggedNode.childDirRel;
    const lastSlash = normChild.lastIndexOf("/");
    const currentParent = lastSlash === -1 ? "" : normChild.slice(0, lastSlash);
    if (currentParent.toLowerCase() === targetParentDirRel.toLowerCase()) {
      return;
    }

    try {
      const result = await moveOrRenamePageNode(draggedNode, {
        targetParentDirRel,
      });
      if (result.moved && targetParentDirRel) {
        setExpandedDirs((prev) => ({ ...prev, [targetParentDirRel]: true }));
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleStartAddSubpage = (node: PageTreeNode) => {
    setMenuNodeId(null);
    if (isReservedAssetsChildDir(node.childDirRel)) {
      showToast(
        "Cannot create sub-pages inside Vault-root assets directory.",
        "error",
      );
      return;
    }
    setExpandedDirs((prev) => ({ ...prev, [node.childDirRel]: true }));
    setCreatingTarget({ dirRel: node.childDirRel });
    setCreateDraft("");
  };

  const handleOpenPage = (node: PageTreeNode) => {
    if (node.noteRelPath !== null) {
      void openNoteTab(node.noteRelPath);
    } else {
      void openVirtualParentTab(node.childDirRel, node.title);
    }
  };

  const renderPageNode = (node: PageTreeNode, depth: number) => {
    const hasChildren = node.children.length > 0;
    const expanded = isNodeExpanded(node, depth);
    const virtualPath = `${node.childDirRel}.md`;
    const isNoteActive =
      !activeFolderView &&
      ((node.noteRelPath !== null &&
        (node.noteRelPath === activeNoteRel ||
          node.noteRelPath === splitNoteRel)) ||
        (node.noteRelPath === null &&
          (activeNoteRel?.toLowerCase() === virtualPath.toLowerCase() ||
            splitNoteRel?.toLowerCase() === virtualPath.toLowerCase())));
    const isDbActive =
      activeFolderView?.folderRel === node.childDirRel &&
      activeFolderView.mode !== "documents";
    const isActive = isNoteActive || isDbActive;

    const openTab = node.noteRelPath
      ? openTabs.find((t) => t.relPath === node.noteRelPath)
      : openTabs.find(
          (t) => t.relPath.toLowerCase() === virtualPath.toLowerCase(),
        );
    const isFav =
      node.noteRelPath !== null && favorites.includes(node.noteRelPath);
    const isMenuOpen = menuNodeId === node.id;
    const isCreatingChild = creatingTarget?.dirRel === node.childDirRel;
    const descendantCount = countDescendantPages(node);

    return (
      <div key={node.id} className="relative">
        {renamingNodeId === node.id ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleRenameSubmit(node);
            }}
            style={{ paddingLeft: `${depth * 14 + 24}px` }}
            className="flex h-[29px] items-center gap-1 pr-1.5"
          >
            <input
              type="text"
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setRenamingNodeId(null);
                }
              }}
              aria-label={`Rename ${node.title}`}
              className="min-w-0 flex-1 rounded-md border border-[var(--mn-accent)] bg-[var(--mn-bg)] px-1.5 py-0.5 text-[12.5px] text-[var(--mn-text)] focus:outline-none"
              autoFocus
            />
            <button
              type="submit"
              aria-label="Confirm rename"
              className="rounded p-0.5 text-[var(--mn-accent)] hover:bg-[var(--mn-hover)]"
            >
              <Check className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label="Cancel rename"
              onClick={() => setRenamingNodeId(null)}
              className="rounded p-0.5 text-[var(--mn-muted)] hover:bg-[var(--mn-hover)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </form>
        ) : (
          <div
            data-page-dir={node.childDirRel}
            data-drag-over={dragOverDir === node.childDirRel ? "true" : "false"}
            draggable
            onDragStart={(e) => {
              draggingDirRef.current = node.childDirRel;
              e.dataTransfer?.setData("text/mynotion-pagedir", node.childDirRel);
              e.dataTransfer?.setData(
                "text/mynotion-relpath",
                node.noteRelPath ?? node.childDirRel,
              );
              if (e.dataTransfer) {
                e.dataTransfer.effectAllowed = "move";
              }
            }}
            onDragEnd={() => {
              draggingDirRef.current = null;
              setDragOverDir(null);
            }}
            onDragOver={(e) => {
              if (!hasDragPayload(e)) {
                return;
              }
              const draggingDir = draggingDirRef.current;
              if (
                (draggingDir && isDescendantPath(draggingDir, node.childDirRel)) ||
                isReservedAssetsChildDir(node.childDirRel)
              ) {
                e.stopPropagation();
                setDragOverDir(null);
                return;
              }
              e.preventDefault();
              e.stopPropagation();
              setDragOverDir(node.childDirRel);
            }}
            onDragLeave={(e) => {
              if (
                dragOverDir === node.childDirRel &&
                !e.currentTarget.contains(e.relatedTarget as Node | null)
              ) {
                setDragOverDir(null);
              }
            }}
            onDrop={(e) => void handleDropIntoPage(e, node.childDirRel)}
            style={{ paddingLeft: `${depth * 14 + 6}px` }}
            className={`group flex h-[29px] items-center gap-0.5 rounded-[7px] pr-1 text-[13px] transition-colors ${
              dragOverDir === node.childDirRel
                ? "bg-[var(--mn-accent-soft)] ring-1 ring-[var(--mn-accent)]"
                : isActive
                  ? "bg-[var(--mn-active)] font-medium text-[var(--mn-text)]"
                  : "text-[var(--mn-text-secondary)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            }`}
          >
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                if (hasChildren) {
                  toggleNode(node, depth);
                }
              }}
              aria-label={
                expanded ? `Collapse ${node.title}` : `Expand ${node.title}`
              }
              aria-expanded={hasChildren ? expanded : undefined}
              className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded transition-opacity ${
                hasChildren
                  ? "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                  : "text-[var(--mn-muted)] opacity-0 group-hover:opacity-25"
              }`}
            >
              {hasChildren && expanded ? (
                <ChevronDown className="h-3 w-3" strokeWidth={1.75} />
              ) : (
                <ChevronRight className="h-3 w-3" strokeWidth={1.75} />
              )}
            </button>

            <button
              type="button"
              onClick={() => handleOpenPage(node)}
              className="flex min-w-0 flex-1 items-center gap-1.5 py-0.5 text-left"
            >
              <span className="truncate">{node.title}</span>
              {openTab?.isDirty && (
                <span
                  title="Unsaved changes"
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--mn-accent)]"
                />
              )}
            </button>

            <div
              className={`flex shrink-0 items-center gap-0.5 transition-opacity ${
                isMenuOpen
                  ? "opacity-100"
                  : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"
              }`}
            >
              <button
                type="button"
                title={`Add sub-page to ${node.title}`}
                aria-label={`Add sub-page to ${node.title}`}
                onClick={(e) => {
                  e.stopPropagation();
                  handleStartAddSubpage(node);
                }}
                className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--mn-muted)] hover:bg-[var(--mn-active)] hover:text-[var(--mn-text)]"
              >
                <Plus className="h-3 w-3" strokeWidth={1.75} />
              </button>
              <button
                ref={isMenuOpen ? activeMenuTriggerRef : undefined}
                type="button"
                title={`Page actions for ${node.title}`}
                aria-label={`Page actions for ${node.title}`}
                aria-expanded={isMenuOpen}
                aria-haspopup="menu"
                onClick={(e) => {
                  e.stopPropagation();
                  setMenuNodeId((prev) => (prev === node.id ? null : node.id));
                }}
                className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--mn-muted)] hover:bg-[var(--mn-active)] hover:text-[var(--mn-text)]"
              >
                <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            </div>
          </div>
        )}

        {isMenuOpen && (
          <div
            ref={activeMenuRef}
            role="menu"
            aria-label={`Actions for ${node.title}`}
            className="absolute top-7 right-1.5 z-40 w-44 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-1 text-[12px] text-[var(--mn-text)] shadow-[var(--mn-shadow-lg)] backdrop-blur-md"
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuNodeId(null);
                setFolderViewMode(node.childDirRel, "table");
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--mn-hover)]"
            >
              <Table2 className="h-3.5 w-3.5 text-[var(--mn-muted)]" />
              <span>Table view</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuNodeId(null);
                setFolderViewMode(node.childDirRel, "kanban");
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--mn-hover)]"
            >
              <Kanban className="h-3.5 w-3.5 text-[var(--mn-muted)]" />
              <span>Board view</span>
            </button>

            {node.noteRelPath !== null && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const targetRel = node.noteRelPath!;
                  setMenuNodeId(null);
                  void toggleFavorite(targetRel);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--mn-hover)]"
              >
                <Star
                  className={`h-3.5 w-3.5 ${
                    isFav
                      ? "fill-amber-400 text-amber-500"
                      : "text-[var(--mn-muted)]"
                  }`}
                />
                <span>{isFav ? "Remove from Favorites" : "Add to Favorites"}</span>
              </button>
            )}

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuNodeId(null);
                if (node.noteRelPath !== null) {
                  void openNoteTab(node.noteRelPath, { pane: "split" });
                } else {
                  void openVirtualParentTab(node.childDirRel, node.title, {
                    pane: "split",
                  });
                }
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--mn-hover)]"
            >
              <Columns2 className="h-3.5 w-3.5 text-[var(--mn-muted)]" />
              <span>Open in Split</span>
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuNodeId(null);
                setRenamingNodeId(node.id);
                setRenameDraft(node.title);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--mn-hover)]"
            >
              <Pencil className="h-3.5 w-3.5 text-[var(--mn-muted)]" />
              <span>Rename</span>
            </button>

            <div className="my-1 h-px bg-[var(--mn-border)]" />

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuNodeId(null);
                setConfirmDeleteNodeId(node.id);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-red-600 hover:bg-red-500/10 dark:text-red-400"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>Move to Trash</span>
            </button>
          </div>
        )}

        {confirmDeleteNodeId === node.id && (
          <div className="mx-1.5 my-1 flex items-center justify-between gap-2 rounded-lg border border-red-500/25 bg-red-500/8 px-2.5 py-1.5 text-[11px] text-red-700 dark:text-red-300">
            <span className="truncate">
              {descendantCount > 0
                ? `Move "${node.title}" and ${descendantCount} ${
                    descendantCount === 1 ? "sub-page" : "sub-pages"
                  } to Trash?`
                : `Move "${node.title}" to Trash?`}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  setConfirmDeleteNodeId(null);
                  void deletePageNode(node).catch(reportSidebarError);
                }}
                className="rounded-md bg-red-600 px-2 py-0.5 font-medium text-white hover:bg-red-700"
              >
                Trash
              </button>
              <button
                type="button"
                onClick={() => setConfirmDeleteNodeId(null)}
                className="rounded-md px-1.5 py-0.5 text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {isCreatingChild && (
          <form
            onSubmit={(e) => void handleCreateSubmit(e)}
            style={{ paddingLeft: `${(depth + 1) * 14 + 22}px` }}
            className="py-0.5 pr-1.5"
          >
            <input
              type="text"
              value={createDraft}
              onChange={(e) => setCreateDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setCreatingTarget(null);
                  setCreateDraft("");
                }
              }}
              placeholder="Sub-page title..."
              aria-label={`New sub-page in ${node.title}`}
              className="h-[27px] w-full rounded-md border border-[var(--mn-accent)] bg-[var(--mn-bg)] px-2 text-[12.5px] text-[var(--mn-text)] placeholder:text-[var(--mn-muted)]/60 focus:outline-none"
              autoFocus
            />
          </form>
        )}

        {expanded && hasChildren && (
          <div className="space-y-0.5">
            {node.children.map((child) => renderPageNode(child, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  const handleHeaderDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, a, input")) {
      return;
    }
    void toggleMaximizeWindow().catch(() => {});
  };

  return (
    <aside
      aria-label="Vault Sidebar"
      className="flex h-full w-[240px] shrink-0 flex-col border-r border-[var(--mn-border)] bg-[var(--mn-sidebar)] text-[var(--mn-text)] select-none"
    >
      {/* Top Vault Switcher (aligned to unified 38px bar) */}
      <div
        ref={switcherRef}
        data-tauri-drag-region
        onDoubleClick={handleHeaderDoubleClick}
        className="group relative flex h-[38px] shrink-0 items-center justify-between px-2.5"
      >
        <button
          type="button"
          onClick={() => setSwitcherOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1 rounded-[7px] px-1.5 py-1 text-left transition-colors hover:bg-[var(--mn-hover)]"
        >
          <span className="truncate text-[13px] font-semibold tracking-[-0.015em] text-[var(--mn-text)]">
            {vaultName}
          </span>
          <ChevronDown
            className="h-3.5 w-3.5 shrink-0 text-[var(--mn-muted)] opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
            strokeWidth={1.6}
          />
        </button>

        <button
          type="button"
          aria-label="Collapse sidebar"
          title="Collapse sidebar"
          onClick={() => setSidebarOpen(false)}
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--mn-muted)] opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
        >
          <PanelLeftClose className="h-3.5 w-3.5" strokeWidth={1.6} />
        </button>

        {switcherOpen && (
          <div className="absolute top-10 left-2 right-2 z-40 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-1.5 text-xs shadow-[var(--mn-shadow-lg)] backdrop-blur-md">
            <div className="mb-1 truncate px-2 py-1 text-[11px] text-[var(--mn-muted)]">
              {vaultPath}
            </div>
            {recentVaults.length > 0 && (
              <div className="mb-1.5 max-h-36 overflow-y-auto border-b border-[var(--mn-border)] pb-1.5">
                {recentVaults.map((rv) => (
                  <button
                    key={rv.vault_hash}
                    type="button"
                    onClick={() => {
                      setSwitcherOpen(false);
                      void openVault(rv.root_path).catch(reportSidebarError);
                    }}
                    className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left hover:bg-[var(--mn-hover)]"
                  >
                    <span className="truncate font-medium">{rv.display_name}</span>
                    {rv.root_path === vaultPath && (
                      <Check className="h-3.5 w-3.5 shrink-0 text-[var(--mn-accent)]" />
                    )}
                  </button>
                ))}
              </div>
            )}
            <button
              type="button"
              onClick={async () => {
                setSwitcherOpen(false);
                try {
                  const folder = await pickVaultFolder({
                    title: "Open Existing Vault Folder",
                  });
                  if (folder) {
                    await openVault(folder);
                  }
                } catch (err) {
                  reportSidebarError(err);
                }
              }}
              className="flex w-full items-center rounded-lg px-2 py-1.5 text-left hover:bg-[var(--mn-hover)]"
            >
              Open Another Folder...
            </button>
            <button
              type="button"
              onClick={async () => {
                setSwitcherOpen(false);
                try {
                  const folder = await pickVaultFolder({
                    title: "Create New Starter Vault",
                    canCreateDirectories: true,
                  });
                  if (folder) {
                    await createStarterVault(folder);
                  }
                } catch (err) {
                  reportSidebarError(err);
                }
              }}
              className="flex w-full items-center rounded-lg px-2 py-1.5 text-left hover:bg-[var(--mn-hover)]"
            >
              Create New Vault...
            </button>
            <button
              type="button"
              onClick={() => {
                setSwitcherOpen(false);
                void closeVault();
              }}
              className="flex w-full items-center rounded-lg px-2 py-1.5 text-left text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              Return to Welcome Screen
            </button>
          </div>
        )}
      </div>

      {/* Borderless Quick Rows */}
      <div className="space-y-0.5 px-2 pt-1 pb-2">
        <button
          type="button"
          onClick={() => setCommandPaletteOpen(true)}
          className="flex h-[29px] w-full items-center justify-between rounded-[7px] px-2 text-[13px] text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
        >
          <span className="flex items-center gap-2">
            <Search className="h-3.5 w-3.5 text-[var(--mn-muted)]" strokeWidth={1.6} />
            <span>Search</span>
          </span>
          <span className="font-mono text-[10.5px] text-[var(--mn-muted)]">
            Ctrl K
          </span>
        </button>

        <button
          type="button"
          onClick={() => {
            setCreatingTarget({ dirRel: "" });
            setCreateDraft("");
          }}
          className="flex h-[29px] w-full items-center justify-between rounded-[7px] px-2 text-[13px] text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
        >
          <span>New Page</span>
          <Plus className="h-3.5 w-3.5 text-[var(--mn-muted)]" strokeWidth={1.6} />
        </button>

        {creatingTarget?.dirRel === "" && (
          <form onSubmit={(e) => void handleCreateSubmit(e)} className="pt-1">
            <input
              type="text"
              value={createDraft}
              onChange={(e) => setCreateDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setCreatingTarget(null);
                  setCreateDraft("");
                }
              }}
              placeholder="Page title..."
              aria-label="New page title"
              className="h-[28px] w-full rounded-[7px] border border-[var(--mn-accent)] bg-[var(--mn-bg)] px-2 text-[12.5px] text-[var(--mn-text)] placeholder:text-[var(--mn-muted)]/60 focus:outline-none"
              autoFocus
            />
          </form>
        )}
      </div>

      {/* Favorites & Nested Page Tree */}
      <div
        className="flex-1 overflow-y-auto px-2 pb-3"
        onDragOver={(e) => {
          if (hasDragPayload(e)) {
            e.preventDefault();
            setDragOverDir("");
          }
        }}
        onDragLeave={(e) => {
          if (
            dragOverDir === "" &&
            !e.currentTarget.contains(e.relatedTarget as Node | null)
          ) {
            setDragOverDir(null);
          }
        }}
        onDrop={(e) => void handleDropIntoPage(e, "")}
      >
        {favorites.length > 0 && (
          <div className="mb-3">
            <div className="mb-1 px-2 text-[10px] font-semibold tracking-[0.06em] text-[var(--mn-muted)] uppercase">
              Favorites
            </div>
            <div className="space-y-0.5">
              {favorites.map((favRel) => {
                const meta = catalogMap.get(favRel);
                const title = meta?.title || noteStemFromPath(favRel);
                const isFavActive =
                  !activeFolderView &&
                  (favRel === activeNoteRel || favRel === splitNoteRel);
                return (
                  <div
                    key={favRel}
                    className={`group flex h-[29px] items-center justify-between rounded-[7px] px-2 text-[13px] transition-colors ${
                      isFavActive
                        ? "bg-[var(--mn-active)] font-medium text-[var(--mn-text)]"
                        : "text-[var(--mn-text-secondary)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => void openNoteTab(favRel)}
                      className="min-w-0 flex-1 truncate text-left"
                    >
                      {title}
                    </button>
                    <button
                      type="button"
                      aria-label={`Remove ${title} from favorites`}
                      title="Remove from Favorites"
                      onClick={() => void toggleFavorite(favRel)}
                      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--mn-muted)] opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:bg-[var(--mn-active)] hover:text-[var(--mn-text)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Pages Section Header (Root Dropzone + Subtle Root Views) */}
        <div
          data-page-root="true"
          data-drag-over={dragOverDir === "" ? "true" : "false"}
          className={`group/root mb-1 flex items-center justify-between rounded-[7px] px-2 py-1 transition-colors ${
            dragOverDir === ""
              ? "bg-[var(--mn-accent-soft)] ring-1 ring-[var(--mn-accent)]"
              : ""
          }`}
        >
          <span className="text-[10px] font-semibold tracking-[0.06em] text-[var(--mn-muted)] uppercase">
            Pages
          </span>
          <div className="flex items-center gap-1.5 text-[10.5px] text-[var(--mn-muted)] opacity-0 transition-opacity group-hover/root:opacity-100 focus-within:opacity-100">
            <button
              type="button"
              aria-label="Vault Table view"
              onClick={() => setFolderViewMode("", "table")}
              className="rounded px-1 py-0.5 hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              Table
            </button>
            <button
              type="button"
              aria-label="Vault Board view"
              onClick={() => setFolderViewMode("", "kanban")}
              className="rounded px-1 py-0.5 hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              Board
            </button>
          </div>
        </div>

        {pageTree.length === 0 ? (
          <p className="px-2 py-4 text-center text-[12px] text-[var(--mn-muted)]">
            No pages yet. Click New Page to begin.
          </p>
        ) : (
          <div className="space-y-0.5">
            {pageTree.map((node) => renderPageNode(node, 0))}
          </div>
        )}
      </div>

      {/* Footer: Appearance & Settings */}
      <div className="flex items-center justify-between border-t border-[var(--mn-border)] px-2.5 py-2 text-[12px]">
        <button
          type="button"
          onClick={() => void toggleTheme()}
          aria-label="Toggle theme"
          title={theme === "dark" ? "Switch to Light appearance" : "Switch to Dark appearance"}
          className="inline-flex items-center gap-1.5 rounded-[7px] px-2 py-1 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
        >
          {theme === "dark" ? (
            <Sun className="h-3.5 w-3.5" strokeWidth={1.6} />
          ) : (
            <Moon className="h-3.5 w-3.5" strokeWidth={1.6} />
          )}
          <span>Appearance</span>
        </button>

        <button
          type="button"
          onClick={() => onOpenSettings?.()}
          aria-label="Open Settings"
          className="inline-flex items-center gap-1.5 rounded-[7px] px-2 py-1 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
        >
          <Settings className="h-3.5 w-3.5" strokeWidth={1.6} />
          <span>Settings</span>
        </button>
      </div>
    </aside>
  );
}
