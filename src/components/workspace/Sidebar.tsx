import {
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Kanban,
  Moon,
  PanelLeftClose,
  Pencil,
  Search,
  Settings,
  Star,
  Sun,
  Table2,
  Trash2,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import { pickVaultFolder, type VaultTreeNode } from "../../lib/tauri";
import { useEditorStore } from "../../stores/editorStore";
import {
  type FolderViewMode,
  noteStemFromPath,
  useVaultStore,
} from "../../stores/vaultStore";

export interface SidebarProps {
  onOpenSettings?: () => void;
}

const VIEW_MODES: { mode: FolderViewMode; label: string; Icon: typeof FileText }[] = [
  { mode: "documents", label: "Docs", Icon: FileText },
  { mode: "table", label: "Table", Icon: Table2 },
  { mode: "kanban", label: "Kanban", Icon: Kanban },
];

function reportSidebarError(err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  useEditorStore.getState().showToast(message, "error");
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
  const folderViewModes = useVaultStore((s) => s.folderViewModes);
  const activeFolderView = useVaultStore((s) => s.activeFolderView);

  const openVault = useVaultStore((s) => s.openVault);
  const createStarterVault = useVaultStore((s) => s.createStarterVault);
  const closeVault = useVaultStore((s) => s.closeVault);
  const openNoteTab = useVaultStore((s) => s.openNoteTab);
  const createNote = useVaultStore((s) => s.createNote);
  const createFolder = useVaultStore((s) => s.createFolder);
  const deleteEntry = useVaultStore((s) => s.deleteEntry);
  const renameOrMoveEntry = useVaultStore((s) => s.renameOrMoveEntry);
  const toggleFavorite = useVaultStore((s) => s.toggleFavorite);
  const setFolderViewMode = useVaultStore((s) => s.setFolderViewMode);

  const theme = useEditorStore((s) => s.theme);
  const toggleTheme = useEditorStore((s) => s.toggleTheme);
  const setSidebarOpen = useEditorStore((s) => s.setSidebarOpen);
  const setCommandPaletteOpen = useEditorStore((s) => s.setCommandPaletteOpen);
  const showToast = useEditorStore((s) => s.showToast);

  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [creatingKind, setCreatingKind] = useState<
    { kind: "note" | "folder"; dirRel: string } | null
  >(null);
  const [createDraft, setCreateDraft] = useState("");
  const [renamingRel, setRenamingRel] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDeleteRel, setConfirmDeleteRel] = useState<string | null>(null);
  const [dragOverDir, setDragOverDir] = useState<string | null>(null);

  const catalogMap = useMemo(() => {
    const map = new Map<string, { title: string; icon: string | null }>();
    for (const item of notesCatalog) {
      map.set(item.relPath, {
        title: item.title,
        icon: item.icon ?? null,
      });
    }
    for (const tab of openTabs) {
      map.set(tab.relPath, {
        title: tab.title,
        icon: tab.icon,
      });
    }
    return map;
  }, [notesCatalog, openTabs]);

  const activeNoteRel = openTabs.find((t) => t.id === activeTabId)?.relPath ?? null;
  const splitNoteRel = openTabs.find((t) => t.id === splitTabId)?.relPath ?? null;

  const vaultName = useMemo(() => {
    if (!vaultPath) {
      return "MyNotion";
    }
    const parts = vaultPath.replace(/\\/g, "/").split("/").filter(Boolean);
    return parts[parts.length - 1] ?? vaultPath;
  }, [vaultPath]);

  const isDirExpanded = (dirRel: string): boolean => {
    if (dirRel in expandedDirs) {
      return expandedDirs[dirRel];
    }
    return true;
  };

  const toggleDir = (dirRel: string) => {
    setExpandedDirs((prev) => ({
      ...prev,
      [dirRel]: !isDirExpanded(dirRel),
    }));
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!creatingKind) {
      return;
    }
    const trimmed = createDraft.trim();
    if (!trimmed) {
      setCreatingKind(null);
      return;
    }
    try {
      if (creatingKind.kind === "note") {
        await createNote(creatingKind.dirRel, trimmed);
      } else {
        const nextFolder = creatingKind.dirRel
          ? `${creatingKind.dirRel}/${trimmed}`
          : trimmed;
        await createFolder(nextFolder);
        setExpandedDirs((prev) => ({ ...prev, [nextFolder]: true }));
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setCreatingKind(null);
      setCreateDraft("");
    }
  };

  const handleRenameSubmit = async (fromRel: string) => {
    const cleanStem = renameDraft.trim().replace(/\.md$/i, "");
    setRenamingRel(null);
    if (!cleanStem) {
      return;
    }
    const parent = fromRel.includes("/")
      ? fromRel.slice(0, fromRel.lastIndexOf("/"))
      : "";
    const toRel = parent ? `${parent}/${cleanStem}.md` : `${cleanStem}.md`;
    if (toRel === fromRel) {
      return;
    }
    try {
      const result = await renameOrMoveEntry(fromRel, toRel);
      if (!result.moved && result.error) {
        showToast(result.error, "warning");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleDropIntoDir = async (
    e: React.DragEvent,
    targetDirRel: string,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOverDir(null);
    const fromRel = e.dataTransfer.getData("text/mynotion-relpath");
    if (!fromRel) {
      return;
    }
    const fileName = fromRel.split("/").pop() ?? fromRel;
    const toRel = targetDirRel ? `${targetDirRel}/${fileName}` : fileName;
    if (toRel === fromRel) {
      return;
    }

    const dirtyAffected = openTabs.some(
      (t) => t.isDirty && !t.conflict && !t.deletedOnDisk,
    );
    if (dirtyAffected) {
      showToast("Saving unsaved edits before moving note...", "info");
    }

    try {
      const res = await renameOrMoveEntry(fromRel, toRel);
      if (!res.moved && res.error) {
        showToast(res.error, "warning");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const renderTreeNode = (node: VaultTreeNode, depth: number) => {
    if (node.is_dir) {
      const expanded = isDirExpanded(node.rel_path);
      const currentMode = folderViewModes[node.rel_path] ?? "documents";
      const isFolderActive =
        activeFolderView?.folderRel === node.rel_path &&
        activeFolderView.mode !== "documents";

      return (
        <div key={node.rel_path}>
          <div
            data-folder-rel={node.rel_path}
            data-drag-over={dragOverDir === node.rel_path ? "true" : "false"}
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes("text/mynotion-relpath")) {
                e.preventDefault();
                e.stopPropagation();
                setDragOverDir(node.rel_path);
              }
            }}
            onDragLeave={(e) => {
              if (
                dragOverDir === node.rel_path &&
                !e.currentTarget.contains(e.relatedTarget as Node | null)
              ) {
                setDragOverDir(null);
              }
            }}
            onDrop={(e) => void handleDropIntoDir(e, node.rel_path)}
            style={{ paddingLeft: `${depth * 12 + 6}px` }}
            className={`group flex items-center gap-1 rounded-md py-1 pr-1 text-xs transition-colors ${
              dragOverDir === node.rel_path
                ? "bg-blue-500/15 ring-1 ring-blue-500"
                : isFolderActive
                  ? "bg-[var(--mn-hover)] text-[var(--mn-text)]"
                  : "text-[var(--mn-text)] hover:bg-[var(--mn-hover)]"
            }`}
          >
            <button
              type="button"
              onClick={() => toggleDir(node.rel_path)}
              aria-label={`Toggle folder ${node.name}`}
              className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--mn-muted)] hover:bg-[var(--mn-hover)]"
            >
              {expanded ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
            </button>

            <button
              type="button"
              onClick={() => toggleDir(node.rel_path)}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
            >
              {expanded ? (
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--mn-muted)]" />
              ) : (
                <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--mn-muted)]" />
              )}
              <span className="truncate font-medium">{node.name}</span>
            </button>

            {/* Folder View Switcher (Docs / Table / Kanban) */}
            <div
              className={`flex shrink-0 items-center gap-0.5 transition-opacity ${
                isFolderActive
                  ? "opacity-100"
                  : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"
              }`}
            >
              {VIEW_MODES.map(({ mode, label, Icon }) => (
                <button
                  key={mode}
                  type="button"
                  title={`${label} view for ${node.name}`}
                  aria-label={`${node.name} ${label} view`}
                  onClick={() => setFolderViewMode(node.rel_path, mode)}
                  className={`rounded p-0.5 ${
                    currentMode === mode && isFolderActive
                      ? "bg-[var(--mn-accent)] text-[var(--mn-accent-fg)]"
                      : "text-[var(--mn-muted)] hover:bg-[var(--mn-bg)] hover:text-[var(--mn-text)]"
                  }`}
                >
                  <Icon className="h-3 w-3" />
                </button>
              ))}
              <button
                type="button"
                title={`New note in ${node.name}`}
                aria-label={`New note in ${node.name}`}
                onClick={() => {
                  setExpandedDirs((p) => ({ ...p, [node.rel_path]: true }));
                  setCreatingKind({ kind: "note", dirRel: node.rel_path });
                  setCreateDraft("");
                }}
                className="rounded p-0.5 text-[var(--mn-muted)] hover:bg-[var(--mn-bg)] hover:text-[var(--mn-text)]"
              >
                <FilePlus className="h-3 w-3" />
              </button>
              <button
                type="button"
                title={`Delete folder ${node.name}`}
                aria-label={`Delete folder ${node.name}`}
                onClick={() => setConfirmDeleteRel(node.rel_path)}
                className="rounded p-0.5 text-[var(--mn-muted)] hover:bg-[var(--mn-bg)] hover:text-red-600"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </div>
          </div>

          {confirmDeleteRel === node.rel_path && (
            <div className="mx-2 my-1 flex items-center justify-between rounded border border-red-300 bg-red-50 px-2 py-1 text-[11px] text-red-900 dark:border-red-800 dark:bg-red-950/60 dark:text-red-100">
              <span className="truncate">Trash folder?</span>
              <div className="flex gap-1">
                <button
                  type="button"
                  onClick={() => {
                    setConfirmDeleteRel(null);
                    void deleteEntry(node.rel_path).catch(reportSidebarError);
                  }}
                  className="rounded bg-red-600 px-1.5 py-0.5 text-white"
                >
                  Trash
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteRel(null)}
                  className="rounded px-1.5 py-0.5 hover:bg-black/10"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {expanded && (
            <div>
              {node.children.map((child) => renderTreeNode(child, depth + 1))}
            </div>
          )}
        </div>
      );
    }

    const meta = catalogMap.get(node.rel_path);
    const displayTitle = meta?.title || noteStemFromPath(node.rel_path);
    const icon = meta?.icon ?? null;
    const isActive =
      !activeFolderView &&
      (node.rel_path === activeNoteRel || node.rel_path === splitNoteRel);
    const openTab = openTabs.find((t) => t.relPath === node.rel_path);
    const isFav = favorites.includes(node.rel_path);

    if (renamingRel === node.rel_path) {
      return (
        <form
          key={node.rel_path}
          onSubmit={(e) => {
            e.preventDefault();
            void handleRenameSubmit(node.rel_path);
          }}
          style={{ paddingLeft: `${depth * 12 + 22}px` }}
          className="flex items-center gap-1 py-1 pr-1"
        >
          <input
            type="text"
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setRenamingRel(null);
              }
            }}
            aria-label="New file name"
            className="min-w-0 flex-1 rounded border border-blue-500 bg-[var(--mn-bg)] px-1.5 py-0.5 text-xs focus:outline-none"
            autoFocus
          />
          <button
            type="submit"
            aria-label="Confirm rename"
            className="rounded p-0.5 text-emerald-600 hover:bg-[var(--mn-hover)]"
          >
            <Check className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            aria-label="Cancel rename"
            onClick={() => setRenamingRel(null)}
            className="rounded p-0.5 text-[var(--mn-muted)] hover:bg-[var(--mn-hover)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </form>
      );
    }

    return (
      <div key={node.rel_path}>
        <div
          draggable
          onDragStart={(e) => {
            e.dataTransfer.setData("text/mynotion-relpath", node.rel_path);
            e.dataTransfer.effectAllowed = "move";
          }}
          style={{ paddingLeft: `${depth * 12 + 20}px` }}
          className={`group flex items-center gap-1.5 rounded-md py-1 pr-1 text-xs transition-colors ${
            isActive
              ? "bg-[var(--mn-hover)] font-medium text-[var(--mn-text)]"
              : "text-[var(--mn-text)]/90 hover:bg-[var(--mn-hover)]"
          }`}
        >
          <button
            type="button"
            onClick={() => void openNoteTab(node.rel_path)}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          >
            {icon ? (
              <span className="shrink-0 text-xs">{icon}</span>
            ) : (
              <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--mn-muted)]" />
            )}
            <span className="truncate">{displayTitle}</span>
            {openTab?.isDirty && (
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-blue-500" />
            )}
          </button>

          <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
            <button
              type="button"
              title={isFav ? "Remove from Favorites" : "Add to Favorites"}
              aria-label={isFav ? `Unfavorite ${displayTitle}` : `Favorite ${displayTitle}`}
              onClick={() => void toggleFavorite(node.rel_path)}
              className="rounded p-0.5 text-[var(--mn-muted)] hover:bg-[var(--mn-bg)] hover:text-amber-500"
            >
              <Star
                className={`h-3 w-3 ${isFav ? "fill-amber-400 text-amber-500" : ""}`}
              />
            </button>
            <button
              type="button"
              title="Open in Split Pane"
              aria-label={`Open ${displayTitle} in split pane`}
              onClick={() => void openNoteTab(node.rel_path, { pane: "split" })}
              className="rounded p-0.5 text-[var(--mn-muted)] hover:bg-[var(--mn-bg)] hover:text-[var(--mn-text)]"
            >
              <Columns2 className="h-3 w-3" />
            </button>
            <button
              type="button"
              title="Rename file"
              aria-label={`Rename ${node.name}`}
              onClick={() => {
                setRenamingRel(node.rel_path);
                setRenameDraft(noteStemFromPath(node.rel_path));
              }}
              className="rounded p-0.5 text-[var(--mn-muted)] hover:bg-[var(--mn-bg)] hover:text-[var(--mn-text)]"
            >
              <Pencil className="h-3 w-3" />
            </button>
            <button
              type="button"
              title="Move to Trash"
              aria-label={`Delete ${node.name}`}
              onClick={() => setConfirmDeleteRel(node.rel_path)}
              className="rounded p-0.5 text-[var(--mn-muted)] hover:bg-[var(--mn-bg)] hover:text-red-600"
            >
              <Trash2 className="h-3 w-3" />
            </button>
          </div>
        </div>

        {confirmDeleteRel === node.rel_path && (
          <div className="mx-2 my-1 flex items-center justify-between rounded border border-red-300 bg-red-50 px-2 py-1 text-[11px] text-red-900 dark:border-red-800 dark:bg-red-950/60 dark:text-red-100">
            <span className="truncate">Move to Trash?</span>
            <div className="flex gap-1">
              <button
                type="button"
                onClick={() => {
                  setConfirmDeleteRel(null);
                  void deleteEntry(node.rel_path).catch(reportSidebarError);
                }}
                className="rounded bg-red-600 px-1.5 py-0.5 text-white"
              >
                Trash
              </button>
              <button
                type="button"
                onClick={() => setConfirmDeleteRel(null)}
                className="rounded px-1.5 py-0.5 hover:bg-black/10"
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
    );
  };

  const rootViewMode = folderViewModes[""] ?? "documents";
  const isRootViewActive =
    activeFolderView?.folderRel === "" && activeFolderView.mode !== "documents";

  return (
    <aside
      aria-label="Vault Sidebar"
      className="flex h-full w-64 shrink-0 flex-col border-r border-[var(--mn-border)] bg-[var(--mn-sidebar)] text-[var(--mn-text)] select-none"
    >
      {/* Vault Switcher Header */}
      <div className="relative flex h-10 items-center justify-between border-b border-[var(--mn-border)] px-2.5">
        <button
          type="button"
          onClick={() => setSwitcherOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs font-semibold hover:bg-[var(--mn-hover)]"
        >
          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-[var(--mn-accent)] text-[10px] font-bold text-[var(--mn-accent-fg)]">
            {vaultName.slice(0, 1).toUpperCase()}
          </span>
          <span className="truncate">{vaultName}</span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--mn-muted)]" />
        </button>

        <button
          type="button"
          aria-label="Collapse sidebar"
          title="Collapse sidebar"
          onClick={() => setSidebarOpen(false)}
          className="rounded p-1 text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
        >
          <PanelLeftClose className="h-4 w-4" />
        </button>

        {switcherOpen && (
          <div className="absolute top-10 left-2 right-2 z-40 rounded-xl border border-[var(--mn-border)] bg-[var(--mn-surface)] p-2 text-xs shadow-xl">
            <div className="mb-1.5 truncate px-2 text-[11px] text-[var(--mn-muted)]">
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
                    className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left hover:bg-[var(--mn-hover)]"
                  >
                    <span className="truncate font-medium">{rv.display_name}</span>
                    {rv.root_path === vaultPath && (
                      <Check className="h-3 w-3 shrink-0 text-blue-500" />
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
              className="flex w-full items-center rounded-md px-2 py-1.5 text-left hover:bg-[var(--mn-hover)]"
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
              className="flex w-full items-center rounded-md px-2 py-1.5 text-left hover:bg-[var(--mn-hover)]"
            >
              Create New Vault...
            </button>
            <button
              type="button"
              onClick={() => {
                setSwitcherOpen(false);
                void closeVault();
              }}
              className="flex w-full items-center rounded-md px-2 py-1.5 text-left text-[var(--mn-muted)] hover:bg-[var(--mn-hover)]"
            >
              Return to Welcome Screen
            </button>
          </div>
        )}
      </div>

      {/* Quick Actions */}
      <div className="space-y-1 border-b border-[var(--mn-border)]/70 p-2">
        <button
          type="button"
          onClick={() => setCommandPaletteOpen(true)}
          className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-xs text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
        >
          <span className="flex items-center gap-1.5">
            <Search className="h-3.5 w-3.5" />
            <span>Quick Find</span>
          </span>
          <kbd className="rounded border border-[var(--mn-border)] px-1 text-[10px]">
            Ctrl+K
          </kbd>
        </button>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              setCreatingKind({ kind: "note", dirRel: "" });
              setCreateDraft("");
            }}
            className="flex flex-1 items-center justify-center gap-1 rounded-md border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-1 text-xs font-medium hover:bg-[var(--mn-hover)]"
          >
            <FilePlus className="h-3.5 w-3.5" />
            <span>New Note</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setCreatingKind({ kind: "folder", dirRel: "" });
              setCreateDraft("");
            }}
            aria-label="New Folder"
            title="New Folder"
            className="inline-flex items-center justify-center rounded-md border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-1 text-xs hover:bg-[var(--mn-hover)]"
          >
            <FolderPlus className="h-3.5 w-3.5" />
          </button>
        </div>

        {creatingKind && (
          <form onSubmit={(e) => void handleCreateSubmit(e)} className="pt-1">
            <input
              type="text"
              value={createDraft}
              onChange={(e) => setCreateDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setCreatingKind(null);
                }
              }}
              placeholder={
                creatingKind.kind === "note"
                  ? "Note title..."
                  : "Folder name..."
              }
              aria-label={
                creatingKind.kind === "note"
                  ? "New note title"
                  : "New folder name"
              }
              className="w-full rounded-md border border-blue-500 bg-[var(--mn-bg)] px-2 py-1 text-xs focus:outline-none"
              autoFocus
            />
          </form>
        )}
      </div>

      {/* Tree & Favorites */}
      <div
        className="flex-1 overflow-y-auto px-1.5 py-2"
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes("text/mynotion-relpath")) {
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
        onDrop={(e) => void handleDropIntoDir(e, "")}
      >
        {favorites.length > 0 && (
          <div className="mb-3">
            <div className="mb-1 px-2 text-[10px] font-semibold tracking-wider text-[var(--mn-muted)] uppercase">
              Favorites
            </div>
            {favorites.map((favRel) => {
              const meta = catalogMap.get(favRel);
              const title = meta?.title || noteStemFromPath(favRel);
              return (
                <div
                  key={favRel}
                  className="group flex items-center gap-1.5 rounded-md px-2 py-1 text-xs hover:bg-[var(--mn-hover)]"
                >
                  <button
                    type="button"
                    onClick={() => void openNoteTab(favRel)}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  >
                    {meta?.icon ? (
                      <span className="shrink-0 text-xs">{meta.icon}</span>
                    ) : (
                      <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--mn-muted)]" />
                    )}
                    <span className="truncate">{title}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`Remove ${title} from favorites`}
                    onClick={() => void toggleFavorite(favRel)}
                    className="rounded p-0.5 text-amber-500 opacity-0 group-hover:opacity-100 hover:bg-[var(--mn-bg)]"
                  >
                    <Star className="h-3 w-3 fill-amber-400" />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {/* Vault Root Header with Folder View Mode Switcher */}
        <div
          className={`mb-1 flex items-center justify-between rounded-md px-2 py-1 ${
            dragOverDir === ""
              ? "bg-blue-500/15 ring-1 ring-blue-500"
              : ""
          }`}
        >
          <span className="text-[10px] font-semibold tracking-wider text-[var(--mn-muted)] uppercase">
            Pages
          </span>
          <div className="flex items-center gap-0.5">
            {VIEW_MODES.map(({ mode, label, Icon }) => (
              <button
                key={mode}
                type="button"
                title={`Vault ${label} view`}
                aria-label={`Vault ${label} view`}
                onClick={() => setFolderViewMode("", mode)}
                className={`rounded p-0.5 ${
                  rootViewMode === mode && isRootViewActive
                    ? "bg-[var(--mn-accent)] text-[var(--mn-accent-fg)]"
                    : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                }`}
              >
                <Icon className="h-3 w-3" />
              </button>
            ))}
          </div>
        </div>

        {tree.length === 0 ? (
          <p className="px-2 py-4 text-center text-xs text-[var(--mn-muted)]">
            No notes yet. Click New Note to begin.
          </p>
        ) : (
          <div className="space-y-0.5">
            {tree.map((node) => renderTreeNode(node, 0))}
          </div>
        )}
      </div>

      {/* Footer: Theme & Settings */}
      <div className="flex items-center justify-between border-t border-[var(--mn-border)] px-2.5 py-2 text-xs">
        <button
          type="button"
          onClick={() => void toggleTheme()}
          aria-label="Toggle theme"
          className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
        >
          {theme === "dark" ? (
            <>
              <Sun className="h-3.5 w-3.5" />
              <span>Light</span>
            </>
          ) : (
            <>
              <Moon className="h-3.5 w-3.5" />
              <span>Dark</span>
            </>
          )}
        </button>

        <button
          type="button"
          onClick={() => onOpenSettings?.()}
          aria-label="Open Settings"
          className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
        >
          <Settings className="h-3.5 w-3.5" />
          <span>Settings</span>
        </button>
      </div>
    </aside>
  );
}
