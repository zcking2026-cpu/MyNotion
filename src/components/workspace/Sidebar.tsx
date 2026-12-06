import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  Download,
  FileText,
  History,
  Kanban,
  Moon,
  MoreHorizontal,
  PanelLeftClose,
  Pencil,
  Plus,
  Search,
  Settings,
  Sparkles,
  Star,
  Sun,
  Table2,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildPageTree,
  countDescendantPages,
  isDescendantPath,
  isReservedAssetsChildDir,
  type PageTreeNode,
} from "../../lib/pageTree";
import {
  pickAndOpenMarkdownFiles,
  pickVaultFolder,
  toggleMaximizeWindow,
} from "../../lib/tauri";
import { formatShortcutLabel } from "../../lib/shortcuts";
import { useAiStore } from "../../stores/aiStore";
import { useEditorStore } from "../../stores/editorStore";
import { noteStemFromPath, useVaultStore } from "../../stores/vaultStore";

export interface SidebarProps {
  onOpenSettings?: () => void;
  onOpenHistory?: (node: PageTreeNode) => void;
  onOpenExport?: (node: PageTreeNode) => void;
}

const SIDEBAR_DRAG_THRESHOLD_PX = 8;
const POINTER_CLICK_SUPPRESS_MS = 80;

interface PointerDragSession {
  node: PageTreeNode;
  startX: number;
  startY: number;
  pointerId: number;
  moved: boolean;
  cancelled: boolean;
  targetDir: string | null;
}

interface PointerDragVisual {
  title: string;
  x: number;
  y: number;
}

function isSidebarActionTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  return (
    target.closest(
      'button[data-sidebar-action="true"], [role="menu"], input, form',
    ) !== null
  );
}

function resolvePointerDropTarget(
  clientX: number,
  clientY: number,
  draggingDir: string,
): string | null {
  if (typeof document === "undefined") {
    return null;
  }
  const hitElements: Element[] =
    typeof document.elementsFromPoint === "function"
      ? document.elementsFromPoint(clientX, clientY)
      : (() => {
          const single = document.elementFromPoint?.(clientX, clientY);
          return single ? [single] : [];
        })();

  for (const el of hitElements) {
    const pageRow = el.closest("[data-page-dir]");
    if (pageRow) {
      const targetDir = pageRow.getAttribute("data-page-dir") ?? "";
      if (
        !targetDir ||
        isDescendantPath(draggingDir, targetDir) ||
        isReservedAssetsChildDir(targetDir)
      ) {
        return null;
      }
      return targetDir;
    }
    if (
      el.closest('[data-page-root="true"], [data-sidebar-root-dropzone="true"]')
    ) {
      return "";
    }
  }
  return null;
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

export function Sidebar({
  onOpenSettings,
  onOpenHistory,
  onOpenExport,
}: SidebarProps) {
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const tree = useVaultStore((s) => s.tree);
  const notesCatalog = useVaultStore((s) => s.notesCatalog);
  const recentVaults = useVaultStore((s) => s.recentVaults);
  const favorites = useVaultStore((s) => s.favorites);
  const openTabs = useVaultStore((s) => s.openTabs);
  const activeTabId = useVaultStore((s) => s.activeTabId);
  const splitTabId = useVaultStore((s) => s.splitTabId);
  const activeFolderView = useVaultStore((s) => s.activeFolderView);
  const aiHubOpen = useVaultStore((s) => s.aiHubOpen);

  const openAiHub = useVaultStore((s) => s.openAiHub);
  const openVault = useVaultStore((s) => s.openVault);
  const createStarterVault = useVaultStore((s) => s.createStarterVault);
  const closeVault = useVaultStore((s) => s.closeVault);
  const openNoteTab = useVaultStore((s) => s.openNoteTab);
  const openMarkdownTargets = useVaultStore((s) => s.openMarkdownTargets);
  const openVirtualParentTab = useVaultStore((s) => s.openVirtualParentTab);
  const setActiveTab = useVaultStore((s) => s.setActiveTab);
  const closeTab = useVaultStore((s) => s.closeTab);
  const createNote = useVaultStore((s) => s.createNote);
  const moveOrRenamePageNode = useVaultStore((s) => s.moveOrRenamePageNode);
  const deletePageNode = useVaultStore((s) => s.deletePageNode);
  const toggleFavorite = useVaultStore((s) => s.toggleFavorite);
  const setFolderViewMode = useVaultStore((s) => s.setFolderViewMode);

  const theme = useEditorStore((s) => s.theme);
  const toggleTheme = useEditorStore((s) => s.toggleTheme);
  const setSidebarOpen = useEditorStore((s) => s.setSidebarOpen);
  const setCommandPaletteOpen = useEditorStore((s) => s.setCommandPaletteOpen);
  const setFocusTitleTabId = useEditorStore((s) => s.setFocusTitleTabId);
  const showToast = useEditorStore((s) => s.showToast);
  const aiWorkspaceShortcut = useEditorStore((s) => s.aiWorkspaceShortcut);
  const aiShortcutLabel = formatShortcutLabel(aiWorkspaceShortcut);
  const agentStatus = useAiStore((s) => s.agentStatus);

  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [menuNodeId, setMenuNodeId] = useState<string | null>(null);
  const [renamingNodeId, setRenamingNodeId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDeleteNodeId, setConfirmDeleteNodeId] = useState<string | null>(
    null,
  );
  const [dragOverDir, setDragOverDir] = useState<string | null>(null);
  const [pointerDragVisual, setPointerDragVisual] =
    useState<PointerDragVisual | null>(null);

  const draggingDirRef = useRef<string | null>(null);
  const pointerSessionRef = useRef<PointerDragSession | null>(null);
  const pointerCleanupRef = useRef<(() => void) | null>(null);
  const suppressClickNodeRef = useRef<string | null>(null);
  const suppressClickTimerRef = useRef<number | null>(null);
  const switcherRef = useRef<HTMLDivElement | null>(null);
  const activeMenuRef = useRef<HTMLDivElement | null>(null);
  const activeMenuTriggerRef = useRef<HTMLButtonElement | null>(null);

  const clearSuppressClick = useCallback(() => {
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
    suppressClickNodeRef.current = null;
  }, []);

  const scheduleSuppressClick = useCallback(
    (nodeId: string) => {
      clearSuppressClick();
      suppressClickNodeRef.current = nodeId;
      suppressClickTimerRef.current = window.setTimeout(() => {
        suppressClickTimerRef.current = null;
        suppressClickNodeRef.current = null;
      }, POINTER_CLICK_SUPPRESS_MS);
    },
    [clearSuppressClick],
  );

  const cancelPointerSession = useCallback(() => {
    pointerCleanupRef.current?.();
    pointerCleanupRef.current = null;
    pointerSessionRef.current = null;
    draggingDirRef.current = null;
    setPointerDragVisual(null);
    setDragOverDir(null);
  }, []);

  useEffect(() => {
    cancelPointerSession();
    clearSuppressClick();
  }, [cancelPointerSession, clearSuppressClick, vaultPath]);

  useEffect(() => {
    return () => {
      cancelPointerSession();
      clearSuppressClick();
    };
  }, [cancelPointerSession, clearSuppressClick]);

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

  useEffect(() => {
    if (menuNodeId) {
      activeMenuRef.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [menuNodeId]);

  const catalogMap = useMemo(() => {
    const map = new Map<string, { title: string }>();
    for (const item of notesCatalog) {
      map.set(item.relPath, { title: item.title });
    }
    for (const tab of openTabs) {
      if (tab.sourceKind !== "external") {
        map.set(tab.relPath, { title: tab.title });
      }
    }
    return map;
  }, [notesCatalog, openTabs]);

  const externalTabs = useMemo(
    () => openTabs.filter((t) => t.sourceKind === "external"),
    [openTabs],
  );
  const isZeroVault = vaultPath === null;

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
      return "Standalone Files";
    }
    const parts = vaultPath.replace(/\\/g, "/").split("/").filter(Boolean);
    return parts[parts.length - 1] ?? vaultPath;
  }, [vaultPath]);

  const handleOpenExternalMarkdown = useCallback(async () => {
    try {
      const targets = await pickAndOpenMarkdownFiles();
      if (targets.length > 0) {
        await openMarkdownTargets(targets);
      }
    } catch (err) {
      reportSidebarError(err);
    }
  }, [openMarkdownTargets]);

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

  const handleCreateInstantPage = async (targetDirRel: string) => {
    setMenuNodeId(null);
    if (isReservedAssetsChildDir(targetDirRel)) {
      showToast(
        "Cannot create sub-pages inside Vault-root assets directory.",
        "error",
      );
      return;
    }
    try {
      const created = await createNote(targetDirRel, "Untitled");
      if (created) {
        if (targetDirRel) {
          setExpandedDirs((prev) => ({ ...prev, [targetDirRel]: true }));
        }
        setFocusTitleTabId(created.id);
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
      await moveOrRenamePageNode(node, { newTitle: nextTitle });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const movePageIntoTargetDir = useCallback(
    async (draggedNode: PageTreeNode, targetParentDirRel: string) => {
      const normChild = draggedNode.childDirRel;
      const lastSlash = normChild.lastIndexOf("/");
      const currentParent =
        lastSlash === -1 ? "" : normChild.slice(0, lastSlash);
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
    },
    [moveOrRenamePageNode, showToast],
  );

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

    await movePageIntoTargetDir(draggedNode, targetParentDirRel);
  };

  const handleOpenPage = useCallback(
    (node: PageTreeNode) => {
      if (node.noteRelPath !== null) {
        void openNoteTab(node.noteRelPath).catch(reportSidebarError);
      } else {
        void openVirtualParentTab(node.childDirRel, node.title).catch(
          reportSidebarError,
        );
      }
    },
    [openNoteTab, openVirtualParentTab],
  );

  const handleRowPointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    node: PageTreeNode,
  ) => {
    if (e.button !== 0 || isSidebarActionTarget(e.target)) {
      return;
    }
    cancelPointerSession();
    clearSuppressClick();

    const session: PointerDragSession = {
      node,
      startX: e.clientX,
      startY: e.clientY,
      pointerId: e.pointerId,
      moved: false,
      cancelled: false,
      targetDir: null,
    };
    pointerSessionRef.current = session;

    const onPointerMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== session.pointerId) {
        return;
      }
      if (
        moveEvent.pointerType === "mouse" &&
        typeof moveEvent.buttons === "number" &&
        (moveEvent.buttons & 1) === 0
      ) {
        cancelPointerSession();
        return;
      }
      if (session.cancelled) {
        return;
      }
      const dist = Math.hypot(
        moveEvent.clientX - session.startX,
        moveEvent.clientY - session.startY,
      );
      if (!session.moved && dist >= SIDEBAR_DRAG_THRESHOLD_PX) {
        session.moved = true;
        draggingDirRef.current = session.node.childDirRel;
      }
      if (session.moved) {
        const targetDir = resolvePointerDropTarget(
          moveEvent.clientX,
          moveEvent.clientY,
          session.node.childDirRel,
        );
        session.targetDir = targetDir;
        setDragOverDir(targetDir);
        setPointerDragVisual({
          title: session.node.title,
          x: moveEvent.clientX,
          y: moveEvent.clientY,
        });
      }
    };

    const onPointerUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== session.pointerId) {
        return;
      }
      const { moved, cancelled, targetDir, node: pressedNode } = session;
      cancelPointerSession();
      scheduleSuppressClick(pressedNode.id);
      if (cancelled) {
        return;
      }
      if (moved) {
        if (targetDir !== null) {
          void movePageIntoTargetDir(pressedNode, targetDir);
        }
        return;
      }
      if (upEvent.button === 0 || upEvent.button === undefined) {
        handleOpenPage(pressedNode);
      }
    };

    const onPointerCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.pointerId !== session.pointerId) {
        return;
      }
      cancelPointerSession();
    };

    const onWindowBlur = () => {
      cancelPointerSession();
    };

    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === "Escape" && session.moved && !session.cancelled) {
        keyEvent.preventDefault();
        session.cancelled = true;
        session.targetDir = null;
        draggingDirRef.current = null;
        setPointerDragVisual(null);
        setDragOverDir(null);
      }
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("keydown", onKeyDown);
    };
    pointerCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("keydown", onKeyDown);
  };

  const handleRowClick = (
    e: React.MouseEvent<HTMLDivElement>,
    node: PageTreeNode,
  ) => {
    if (isSidebarActionTarget(e.target)) {
      return;
    }
    if (suppressClickNodeRef.current === node.id) {
      clearSuppressClick();
      return;
    }
    clearSuppressClick();
    handleOpenPage(node);
  };

  const renderPageNode = (node: PageTreeNode, depth: number) => {
    const hasChildren = node.children.length > 0;
    const expanded = isNodeExpanded(node, depth);
    const virtualPath = `${node.childDirRel}.md`;
    const isNoteActive =
      !aiHubOpen &&
      !activeFolderView &&
      ((node.noteRelPath !== null &&
        (node.noteRelPath === activeNoteRel ||
          node.noteRelPath === splitNoteRel)) ||
        (node.noteRelPath === null &&
          (activeNoteRel?.toLowerCase() === virtualPath.toLowerCase() ||
            splitNoteRel?.toLowerCase() === virtualPath.toLowerCase())));
    const isDbActive =
      !aiHubOpen &&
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
            onPointerDown={(e) => handleRowPointerDown(e, node)}
            onClick={(e) => handleRowClick(e, node)}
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
            className={`group flex h-[29px] cursor-pointer items-center gap-0.5 rounded-[7px] pr-1 text-[13px] transition-colors select-none ${
              dragOverDir === node.childDirRel
                ? "bg-[var(--mn-accent-soft)] ring-1 ring-[var(--mn-accent)]"
                : isActive
                  ? "bg-[var(--mn-active)] font-medium text-[var(--mn-text)]"
                  : "text-[var(--mn-text-secondary)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            }`}
          >
            {hasChildren ? (
              <button
                type="button"
                data-sidebar-action="true"
                onClick={(e) => {
                  e.stopPropagation();
                  toggleNode(node, depth);
                }}
                aria-label={
                  expanded ? `Collapse ${node.title}` : `Expand ${node.title}`
                }
                aria-expanded={expanded}
                className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--mn-muted)] transition-opacity hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
              >
                <ChevronRight
                  className={`h-3 w-3 transition-transform duration-150 ${
                    expanded ? "rotate-90" : ""
                  }`}
                  strokeWidth={1.75}
                />
              </button>
            ) : (
              <span className="h-4 w-4 shrink-0" aria-hidden="true" />
            )}

            <button
              type="button"
              className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left"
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
                data-sidebar-action="true"
                title={`Add sub-page to ${node.title}`}
                aria-label={`Add sub-page to ${node.title}`}
                onClick={(e) => {
                  e.stopPropagation();
                  void handleCreateInstantPage(node.childDirRel);
                }}
                className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--mn-muted)] hover:bg-[var(--mn-active)] hover:text-[var(--mn-text)]"
              >
                <Plus className="h-3 w-3" strokeWidth={1.75} />
              </button>
              <button
                ref={isMenuOpen ? activeMenuTriggerRef : undefined}
                type="button"
                data-sidebar-action="true"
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
            className="mn-animate-pop absolute top-7 right-1.5 z-40 w-44 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-1 text-[12px] text-[var(--mn-text)] shadow-[var(--mn-shadow-lg)] backdrop-blur-md"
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
                  void toggleFavorite(targetRel).catch(reportSidebarError);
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
                  void openNoteTab(node.noteRelPath, { pane: "split" }).catch(
                    reportSidebarError,
                  );
                } else {
                  void openVirtualParentTab(node.childDirRel, node.title, {
                    pane: "split",
                  }).catch(reportSidebarError);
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

            {node.noteRelPath !== null && (onOpenHistory || onOpenExport) && (
              <>
                {onOpenHistory && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuNodeId(null);
                      onOpenHistory(node);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--mn-hover)]"
                  >
                    <History className="h-3.5 w-3.5 text-[var(--mn-muted)]" />
                    <span>Version History</span>
                  </button>
                )}
                {onOpenExport && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuNodeId(null);
                      onOpenExport(node);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--mn-hover)]"
                  >
                    <Download className="h-3.5 w-3.5 text-[var(--mn-muted)]" />
                    <span>Export Note...</span>
                  </button>
                )}
              </>
            )}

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
          <div className="mn-animate-pop absolute top-10 left-2 right-2 z-40 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-1.5 text-xs shadow-[var(--mn-shadow-lg)] backdrop-blur-md">
            <div className="mb-1 truncate px-2 py-1 text-[11px] text-[var(--mn-muted)]">
              {vaultPath ?? "No Vault open"}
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
              {isZeroVault ? "Open Vault Folder..." : "Open Another Folder..."}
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
            {!isZeroVault && (
              <button
                type="button"
                onClick={() => {
                  setSwitcherOpen(false);
                  void closeVault();
                }}
                className="flex w-full items-center rounded-lg px-2 py-1.5 text-left text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
              >
                {externalTabs.length > 0
                  ? "Close Vault"
                  : "Return to Welcome Screen"}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Borderless Quick Rows (Vault-only actions hidden in Zero-Vault mode) */}
      {!isZeroVault && (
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
            onClick={() => openAiHub(useAiStore.getState().activeSessionId)}
            aria-current={aiHubOpen ? "page" : undefined}
            title={`Open AI Workspace (${aiShortcutLabel})`}
            className={`flex h-[29px] w-full items-center justify-between rounded-[7px] px-2 text-[13px] transition-colors ${
              aiHubOpen
                ? "bg-[var(--mn-active)] font-medium text-[var(--mn-text)]"
                : "text-[var(--mn-text-secondary)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            }`}
          >
            <span className="flex items-center gap-2">
              <Sparkles
                className={`h-3.5 w-3.5 ${
                  aiHubOpen ? "text-[var(--mn-accent)]" : "text-[var(--mn-muted)]"
                }`}
                strokeWidth={1.6}
              />
              <span>AI</span>
              {agentStatus !== "idle" && (
                <span
                  data-testid="sidebar-ai-busy-dot"
                  aria-label="AI is active"
                  className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[var(--mn-accent)]"
                />
              )}
            </span>
            <span
              aria-hidden="true"
              className="max-w-[96px] shrink-0 truncate font-mono text-[10.5px] text-[var(--mn-muted)]"
            >
              {aiShortcutLabel}
            </span>
          </button>

          <button
            type="button"
            onClick={() => void handleCreateInstantPage("")}
            className="flex h-[29px] w-full items-center justify-between rounded-[7px] px-2 text-[13px] text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          >
            <span>New Page</span>
            <Plus className="h-3.5 w-3.5 text-[var(--mn-muted)]" strokeWidth={1.6} />
          </button>
        </div>
      )}

      {/* Open External Files, Favorites & Nested Page Tree */}
      <div
        data-sidebar-root-dropzone="true"
        className="flex-1 overflow-y-auto px-2 pb-3"
        onDragOver={(e) => {
          if (!isZeroVault && hasDragPayload(e)) {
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
        onDrop={(e) => {
          if (!isZeroVault) {
            void handleDropIntoPage(e, "");
          }
        }}
      >
        {(externalTabs.length > 0 || isZeroVault) && (
          <div className="mb-3 pt-1">
            <div className="mb-1 flex items-center justify-between px-2">
              <span className="text-[10px] font-semibold tracking-[0.06em] text-[var(--mn-muted)] uppercase">
                Open Files
              </span>
              <button
                type="button"
                onClick={() => void handleOpenExternalMarkdown()}
                title="Open .md File... (Ctrl+O)"
                className="rounded px-1 py-0.5 text-[10.5px] text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
              >
                Open .md File...
              </button>
            </div>
            <div className="space-y-0.5">
              {externalTabs.map((tab) => {
                const isExtActive =
                  !aiHubOpen &&
                  !activeFolderView &&
                  (tab.id === activeTabId || tab.id === splitTabId);
                return (
                  <div
                    key={tab.id}
                    title={tab.externalPath ?? tab.title}
                    onClick={(e) => {
                      if (isSidebarActionTarget(e.target)) {
                        return;
                      }
                      void setActiveTab(tab.id);
                    }}
                    className={`group flex h-[29px] cursor-pointer items-center justify-between gap-1 rounded-[7px] px-2 text-[13px] transition-colors select-none ${
                      isExtActive
                        ? "bg-[var(--mn-active)] font-medium text-[var(--mn-text)]"
                        : "text-[var(--mn-text-secondary)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                    }`}
                  >
                    <button
                      type="button"
                      className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left"
                    >
                      <FileText
                        className="h-3.5 w-3.5 shrink-0 text-[var(--mn-muted)]"
                        strokeWidth={1.6}
                      />
                      <span className="truncate">{tab.title}</span>
                      {tab.conflict || tab.deletedOnDisk ? (
                        <span title="Conflict or deleted on disk">
                          <AlertTriangle className="h-3 w-3 shrink-0 text-amber-500" />
                        </span>
                      ) : tab.isDirty ? (
                        <span
                          title="Unsaved changes"
                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--mn-accent)]"
                        />
                      ) : null}
                    </button>
                    <button
                      type="button"
                      data-sidebar-action="true"
                      aria-label={`Close ${tab.title}`}
                      title={`Close ${tab.title}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void closeTab(tab.id);
                      }}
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

        {!isZeroVault && favorites.length > 0 && (
          <div className="mb-3">
            <div className="mb-1 px-2 text-[10px] font-semibold tracking-[0.06em] text-[var(--mn-muted)] uppercase">
              Favorites
            </div>
            <div className="space-y-0.5">
              {favorites.map((favRel) => {
                const meta = catalogMap.get(favRel);
                const title = meta?.title || noteStemFromPath(favRel);
                const isFavActive =
                  !aiHubOpen &&
                  !activeFolderView &&
                  (favRel === activeNoteRel || favRel === splitNoteRel);
                return (
                  <div
                    key={favRel}
                    onClick={(e) => {
                      if (isSidebarActionTarget(e.target)) {
                        return;
                      }
                      void openNoteTab(favRel).catch(reportSidebarError);
                    }}
                    className={`group flex h-[29px] cursor-pointer items-center justify-between rounded-[7px] px-2 text-[13px] transition-colors select-none ${
                      isFavActive
                        ? "bg-[var(--mn-active)] font-medium text-[var(--mn-text)]"
                        : "text-[var(--mn-text-secondary)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                    }`}
                  >
                    <button
                      type="button"
                      className="flex h-full min-w-0 flex-1 items-center truncate text-left"
                    >
                      <span className="truncate">{title}</span>
                    </button>
                    <button
                      type="button"
                      data-sidebar-action="true"
                      aria-label={`Remove ${title} from favorites`}
                      title="Remove from Favorites"
                      onClick={(e) => {
                        e.stopPropagation();
                        void toggleFavorite(favRel).catch(reportSidebarError);
                      }}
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

        {/* Pages Section Header (Root Dropzone + Subtle Root Views — Vault mode only) */}
        {!isZeroVault && (
          <>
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
          </>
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

      {pointerDragVisual && (
        <div
          data-testid="sidebar-drag-ghost"
          aria-hidden="true"
          style={{
            position: "fixed",
            left: pointerDragVisual.x + 12,
            top: pointerDragVisual.y - 12,
          }}
          className="pointer-events-none z-50 max-w-[200px] truncate rounded-lg border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--mn-text)] shadow-[var(--mn-shadow-md)] backdrop-blur-md"
        >
          {pointerDragVisual.title}
        </div>
      )}
    </aside>
  );
}
