import { create } from "zustand";
import type { NoteSummary } from "../components/editor/types";
import { parseFrontmatter, patchFrontmatter } from "../lib/markdown";
import {
  isDescendantPath,
  isReservedAssetsChildDir,
  type PageTreeNode,
  sanitizePageSlug,
} from "../lib/pageTree";
import { useEditorStore } from "./editorStore";
import {
  applyMoveNote,
  createFolder as apiCreateFolder,
  createNoteFile as apiCreateNoteFile,
  createStarterVault as apiCreateStarterVault,
  deleteVaultEntry as apiDeleteVaultEntry,
  getGlobalSetting,
  getRecentVaults,
  isTauriRuntime,
  listVaultTree,
  movePageSubtree,
  type NoteFileContent,
  openVault as apiOpenVault,
  patchNoteFrontmatter as apiPatchNoteFrontmatter,
  planMoveNote,
  readNoteFile,
  type RecentVault,
  searchNotes,
  setGlobalSetting,
  type VaultInfo,
  type VaultTreeNode,
  type VaultWatchEvent,
  type WriteReceipt,
  writeNoteFile,
} from "../lib/tauri";

export const AUTOSAVE_DEBOUNCE_MS = 800;

export type FolderViewMode = "documents" | "table" | "kanban";

export interface TabConflict {
  diskContent: string;
  diskHash: string;
  diskMtimeMs: number;
  detectedAt: number;
}

export interface OpenNoteTab {
  id: string;
  relPath: string;
  title: string;
  icon: string | null;
  cover: string | null;
  fullWidth: boolean;
  content: string;
  savedContent: string;
  diskHash: string;
  diskMtimeMs: number;
  isDirty: boolean;
  isSaving: boolean;
  lastSavedAt: number | null;
  saveError: string | null;
  conflict: TabConflict | null;
  deletedOnDisk: boolean;
  isVirtual?: boolean;
}

export interface MoveEntryResult {
  moved: boolean;
  fromRel: string;
  toRel: string;
  error?: string;
}

export interface AffectedTabStatus {
  tabId: string;
  relPath: string;
  title: string;
  isDirty: boolean;
  hasConflict: boolean;
  deletedOnDisk: boolean;
}

export interface PrepareTabsResult {
  ok: boolean;
  error?: string;
  flushedTabIds: string[];
  blockedTabs: AffectedTabStatus[];
}

export interface SyncAfterAiMutationOptions {
  affectedPaths: string[];
  movedFromTo?: { fromRel: string; toRel: string } | null;
  deletedPaths?: string[];
}

export interface VaultState {
  vaultPath: string | null;
  vaultHash: string | null;
  vaultAppDataDir: string | null;
  tree: VaultTreeNode[];
  notesCatalog: NoteSummary[];
  recentVaults: RecentVault[];
  favorites: string[];
  openTabs: OpenNoteTab[];
  activeTabId: string | null;
  splitTabId: string | null;
  focusedPane: "primary" | "split";
  activeFolderView: { folderRel: string; mode: FolderViewMode } | null;
  folderViewModes: Record<string, FolderViewMode>;
  isLoadingVault: boolean;
  vaultError: string | null;
  lastFsSyncAt: number;

  loadRecentVaults: () => Promise<RecentVault[]>;
  openVault: (path: string) => Promise<VaultInfo>;
  createStarterVault: (path: string) => Promise<VaultInfo>;
  closeVault: (options?: { force?: boolean }) => Promise<boolean>;
  refreshTree: () => Promise<void>;
  refreshNotesCatalog: () => Promise<void>;

  openNoteTab: (
    relPath: string,
    options?: { pane?: "primary" | "split"; forceNewTab?: boolean },
  ) => Promise<OpenNoteTab | null>;
  openVirtualParentTab: (
    childDirRel: string,
    title: string,
    options?: { pane?: "primary" | "split"; forceNewTab?: boolean },
  ) => Promise<OpenNoteTab>;
  setActiveTab: (tabIdOrPath: string, pane?: "primary" | "split") => Promise<void>;
  setFocusedPane: (pane: "primary" | "split") => void;
  closeTab: (tabIdOrPath: string) => Promise<boolean>;
  collapseTabsToActive: () => Promise<{ keptBlockedCount: number }>;
  toggleSplitPane: (tabIdOrPath?: string) => void;

  markTabDirty: (tabIdOrPath: string, nextContent: string) => void;
  flushSave: (tabIdOrPath?: string) => Promise<boolean>;
  reloadTabFromDisk: (tabIdOrPath: string) => Promise<void>;
  resolveConflictKeepMine: (tabIdOrPath: string) => Promise<void>;
  restoreDeletedTab: (tabIdOrPath: string) => Promise<boolean>;
  handleExternalFsEvent: (event: VaultWatchEvent) => Promise<void>;

  createNote: (dirRel: string, title: string, initialContent?: string) => Promise<OpenNoteTab | null>;
  createDatabaseNote: (dirRel: string, title: string, initialContent: string) => Promise<NoteFileContent>;
  patchNoteProperties: (relPath: string, updates: Record<string, unknown>) => Promise<WriteReceipt>;
  createFolder: (relPath: string) => Promise<string>;
  deleteEntry: (relPath: string) => Promise<void>;
  renameOrMoveEntry: (fromRel: string, toRel: string) => Promise<MoveEntryResult>;
  moveOrRenamePageNode: (
    node: PageTreeNode,
    params: { targetParentDirRel?: string; newTitle?: string },
  ) => Promise<MoveEntryResult>;
  deletePageNode: (node: PageTreeNode) => Promise<void>;
  toggleFavorite: (relPath: string) => Promise<void>;

  setFolderViewMode: (folderRel: string, mode: FolderViewMode) => void;
  syncFolderViewMode: (folderRel: string, mode: "table" | "kanban") => void;
  openFolderView: (folderRel: string, mode?: FolderViewMode) => void;
  closeFolderView: () => void;

  inspectAffectedOpenTabs: (paths: string[]) => AffectedTabStatus[];
  prepareTabsForAiMutation: (
    paths: string[],
    options?: { flushAllDirty?: boolean },
  ) => Promise<PrepareTabsResult>;
  syncAfterAiMutation: (options: SyncAfterAiMutationOptions) => Promise<void>;

  resetStore: () => void;
}

const autosaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
const inFlightSaves = new Map<string, Promise<boolean>>();
const inFlightOpens = new Map<string, Promise<OpenNoteTab | null>>();
let tabSequence = 0;

function isAutoSaveBlocked(tab: OpenNoteTab): boolean {
  return tab.conflict !== null || tab.deletedOnDisk;
}

function clearTimerForTab(tabId: string): void {
  const existing = autosaveTimers.get(tabId);
  if (existing !== undefined) {
    clearTimeout(existing);
    autosaveTimers.delete(tabId);
  }
}

function clearAllTimers(): void {
  for (const timer of autosaveTimers.values()) {
    clearTimeout(timer);
  }
  autosaveTimers.clear();
  inFlightSaves.clear();
  inFlightOpens.clear();
}

export function normalizeVaultPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

export function noteStemFromPath(relPath: string): string {
  const norm = normalizeVaultPath(relPath);
  const fileName = norm.split("/").pop() ?? norm;
  return fileName.toLowerCase().endsWith(".md")
    ? fileName.slice(0, -3)
    : fileName;
}

function extractFirstH1(body: string): string | null {
  let inFence = false;
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }
    const match = trimmed.match(/^#\s+(.+)$/);
    if (match) {
      const heading = match[1].replace(/\s+#+\s*$/, "").trim();
      if (heading.length > 0) {
        return heading;
      }
    }
  }
  return null;
}

export function extractNoteChrome(relPath: string, raw: string): {
  title: string;
  icon: string | null;
  cover: string | null;
  fullWidth: boolean;
} {
  const { frontmatter, body } = parseFrontmatter(raw);
  const rawTitle =
    typeof frontmatter.title === "string" && frontmatter.title.trim().length > 0
      ? frontmatter.title.trim()
      : null;
  const title = rawTitle ?? extractFirstH1(body) ?? noteStemFromPath(relPath);
  const icon =
    typeof frontmatter.icon === "string" && frontmatter.icon.trim().length > 0
      ? frontmatter.icon.trim()
      : null;
  const cover =
    typeof frontmatter.cover === "string" && frontmatter.cover.trim().length > 0
      ? frontmatter.cover.trim()
      : null;
  const fullWidth = Boolean(frontmatter.fullWidth);
  return { title, icon, cover, fullWidth };
}

function findTabIndex(tabs: OpenNoteTab[], tabIdOrPath: string): number {
  const byId = tabs.findIndex((t) => t.id === tabIdOrPath);
  if (byId !== -1) {
    return byId;
  }
  const norm = normalizeVaultPath(tabIdOrPath);
  return tabs.findIndex(
    (t) => t.relPath === norm || t.relPath.toLowerCase() === norm.toLowerCase(),
  );
}

function flattenTreeNotePaths(nodes: VaultTreeNode[]): string[] {
  const out: string[] = [];
  for (const node of nodes) {
    if (node.is_dir) {
      out.push(...flattenTreeNotePaths(node.children));
    } else {
      out.push(normalizeVaultPath(node.rel_path));
    }
  }
  return out;
}

function mergeNotesCatalog(
  tree: VaultTreeNode[],
  searchHits: { rel_path: string; title: string; icon: string | null }[],
  openTabs: OpenNoteTab[],
  existingCatalog: NoteSummary[],
): NoteSummary[] {
  const byRel = new Map<string, NoteSummary>();
  for (const prev of existingCatalog) {
    byRel.set(prev.relPath, prev);
  }
  for (const hit of searchHits) {
    const relPath = normalizeVaultPath(hit.rel_path);
    byRel.set(relPath, {
      relPath,
      title: hit.title || noteStemFromPath(relPath),
      icon: hit.icon,
      fileStem: noteStemFromPath(relPath),
    });
  }
  for (const treeRel of flattenTreeNotePaths(tree)) {
    if (!byRel.has(treeRel)) {
      byRel.set(treeRel, {
        relPath: treeRel,
        title: noteStemFromPath(treeRel),
        icon: null,
        fileStem: noteStemFromPath(treeRel),
      });
    }
  }
  // Remove paths no longer in tree when tree is non-empty
  if (tree.length > 0) {
    const liveTreeSet = new Set(flattenTreeNotePaths(tree));
    for (const rel of Array.from(byRel.keys())) {
      if (!liveTreeSet.has(rel)) {
        byRel.delete(rel);
      }
    }
  }
  for (const tab of openTabs) {
    if (tab.isVirtual) {
      continue;
    }
    byRel.set(tab.relPath, {
      relPath: tab.relPath,
      title: tab.title,
      icon: tab.icon,
      fileStem: noteStemFromPath(tab.relPath),
    });
  }
  return Array.from(byRel.values()).sort((a, b) =>
    a.relPath.localeCompare(b.relPath),
  );
}

function joinVaultPath(parentDirRel: string, leaf: string): string {
  const normParent = normalizeVaultPath(parentDirRel);
  return normParent ? `${normParent}/${leaf}` : leaf;
}

function remapPathPrefix(
  path: string,
  fromPrefix: string,
  toPrefix: string,
): string {
  const normPath = normalizeVaultPath(path);
  const normFrom = normalizeVaultPath(fromPrefix);
  const normTo = normalizeVaultPath(toPrefix);
  if (!normFrom || !normTo) {
    return normPath;
  }
  const pathLower = normPath.toLowerCase();
  const fromLower = normFrom.toLowerCase();
  if (pathLower === fromLower) {
    return normTo;
  }
  if (pathLower.startsWith(`${fromLower}/`)) {
    return `${normTo}${normPath.slice(normFrom.length)}`;
  }
  return normPath;
}

function favoritesSettingKey(vaultHash: string | null, vaultPath: string | null): string | null {
  if (vaultHash && vaultHash.trim().length > 0) {
    return `vault.${vaultHash}.favorites`;
  }
  if (vaultPath && vaultPath.trim().length > 0) {
    return `vault.${vaultPath}.favorites`;
  }
  return null;
}

function createInitialDataState() {
  return {
    vaultPath: null as string | null,
    vaultHash: null as string | null,
    vaultAppDataDir: null as string | null,
    tree: [] as VaultTreeNode[],
    notesCatalog: [] as NoteSummary[],
    recentVaults: [] as RecentVault[],
    favorites: [] as string[],
    openTabs: [] as OpenNoteTab[],
    activeTabId: null as string | null,
    splitTabId: null as string | null,
    focusedPane: "primary" as const,
    activeFolderView: null as { folderRel: string; mode: FolderViewMode } | null,
    folderViewModes: {} as Record<string, FolderViewMode>,
    isLoadingVault: false,
    vaultError: null as string | null,
    lastFsSyncAt: 0,
  };
}

export const useVaultStore = create<VaultState>((set, get) => {
  async function saveSingleTab(tabId: string): Promise<boolean> {
    let awaitedResult: boolean | null = null;
    while (inFlightSaves.has(tabId)) {
      const existingFlight = inFlightSaves.get(tabId);
      if (existingFlight) {
        awaitedResult = await existingFlight;
      }
    }

    clearTimerForTab(tabId);
    const current = get().openTabs.find((t) => t.id === tabId);
    if (!current || isAutoSaveBlocked(current)) {
      return false;
    }
    if (!current.isDirty) {
      return current.saveError === null && awaitedResult !== false;
    }

    const contentToSave = current.content;
    const relPathToSave = current.relPath;
    const wasVirtual = Boolean(current.isVirtual);

    const savePromise = (async () => {
      set((state) => ({
        openTabs: state.openTabs.map((t) =>
          t.id === tabId ? { ...t, isSaving: true, saveError: null } : t,
        ),
      }));

      try {
        const receipt = await writeNoteFile(relPathToSave, contentToSave);
        const now = Date.now();
        let needsFollowupFlush = false;
        let materializedCleanly = false;

        set((state) => {
          const nextTabs = state.openTabs.map((t) => {
            if (t.id !== tabId) {
              return t;
            }
            const unchangedSinceWriteStart = t.content === contentToSave;
            const blockedMidFlight = t.conflict !== null || t.deletedOnDisk;
            if (!unchangedSinceWriteStart && !blockedMidFlight) {
              needsFollowupFlush = true;
            }
            if (wasVirtual && !blockedMidFlight) {
              materializedCleanly = true;
            }
            return {
              ...t,
              savedContent: blockedMidFlight ? t.savedContent : contentToSave,
              diskHash: blockedMidFlight ? t.diskHash : receipt.hash,
              diskMtimeMs: blockedMidFlight ? t.diskMtimeMs : receipt.mtime_ms,
              isDirty: !unchangedSinceWriteStart || blockedMidFlight,
              isSaving: false,
              isVirtual: blockedMidFlight ? t.isVirtual : false,
              lastSavedAt: blockedMidFlight ? t.lastSavedAt : now,
              saveError: null,
              deletedOnDisk: t.deletedOnDisk,
            };
          });
          return {
            openTabs: nextTabs,
            lastFsSyncAt: now,
            notesCatalog: mergeNotesCatalog(
              state.tree,
              [],
              nextTabs,
              state.notesCatalog,
            ),
          };
        });

        if (needsFollowupFlush) {
          scheduleAutosave(tabId);
        }
        if (materializedCleanly && get().vaultPath) {
          await Promise.all([get().refreshTree(), get().refreshNotesCatalog()]);
        }
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        set((state) => ({
          openTabs: state.openTabs.map((t) =>
            t.id === tabId ? { ...t, isSaving: false, saveError: msg } : t,
          ),
        }));
        return false;
      } finally {
        inFlightSaves.delete(tabId);
      }
    })();

    inFlightSaves.set(tabId, savePromise);
    return savePromise;
  }

  function scheduleAutosave(tabId: string): void {
    clearTimerForTab(tabId);
    const tab = get().openTabs.find((t) => t.id === tabId);
    if (!tab || !tab.isDirty || isAutoSaveBlocked(tab)) {
      return;
    }
    const timer = setTimeout(() => {
      autosaveTimers.delete(tabId);
      void saveSingleTab(tabId);
    }, AUTOSAVE_DEBOUNCE_MS);
    autosaveTimers.set(tabId, timer);
  }

  async function activateLoadedVault(info: VaultInfo): Promise<VaultInfo> {
    clearAllTimers();
    set({
      vaultPath: info.root_path,
      vaultHash: info.vault_hash,
      vaultAppDataDir: info.app_data_dir,
      openTabs: [],
      activeTabId: null,
      splitTabId: null,
      focusedPane: "primary",
      activeFolderView: null,
      folderViewModes: {},
      favorites: [],
      vaultError: null,
      isLoadingVault: false,
    });

    await Promise.all([
      get().refreshTree(),
      get().refreshNotesCatalog(),
      get().loadRecentVaults(),
    ]);

    const favKey = favoritesSettingKey(info.vault_hash, info.root_path);
    if (favKey) {
      try {
        const rawFav = await getGlobalSetting(favKey);
        if (rawFav) {
          const parsed = JSON.parse(rawFav) as unknown;
          if (Array.isArray(parsed)) {
            set({
              favorites: parsed
                .filter((x): x is string => typeof x === "string")
                .map(normalizeVaultPath),
            });
          }
        }
      } catch {
        // Ignore invalid favorites JSON
      }
    }

    // Auto-open the first welcome/root note if vault has notes and nothing open yet
    const firstNote = flattenTreeNotePaths(get().tree)[0];
    if (firstNote && get().openTabs.length === 0) {
      await get().openNoteTab(firstNote);
    }

    return info;
  }

  function inspectLeavingTabForOpen(
    targetPane: "primary" | "split",
    normTargetRelPath: string,
    forceNewTab?: boolean,
  ): {
    blockedTab: OpenNoteTab | null;
    flushTabId: string | null;
    singlePageReplace: boolean;
  } {
    const stateBefore = get();
    const singlePageReplace =
      !useEditorStore.getState().tabsEnabled && !forceNewTab;
    const leavingTabId =
      targetPane === "split" ? stateBefore.splitTabId : stateBefore.activeTabId;
    const otherPaneTabId =
      targetPane === "split" ? stateBefore.activeTabId : stateBefore.splitTabId;
    const leaving = leavingTabId
      ? stateBefore.openTabs.find((t) => t.id === leavingTabId)
      : undefined;
    if (
      !leaving ||
      (normTargetRelPath &&
        leaving.relPath.toLowerCase() === normTargetRelPath.toLowerCase())
    ) {
      return { blockedTab: null, flushTabId: null, singlePageReplace };
    }
    const willEvictLeaving = singlePageReplace && leaving.id !== otherPaneTabId;
    if (willEvictLeaving && isAutoSaveBlocked(leaving)) {
      useEditorStore
        .getState()
        .showToast(
          `Resolve the conflict or deleted state in ${leaving.relPath} before switching pages.`,
          "warning",
        );
      return { blockedTab: leaving, flushTabId: null, singlePageReplace };
    }
    if (leaving.isDirty && !isAutoSaveBlocked(leaving)) {
      return { blockedTab: null, flushTabId: leaving.id, singlePageReplace };
    }
    return { blockedTab: null, flushTabId: null, singlePageReplace };
  }

  async function flushLeavingTabForOpen(
    tabId: string,
    singlePageReplace: boolean,
    targetPane: "primary" | "split",
  ): Promise<OpenNoteTab | null> {
    const saved = await saveSingleTab(tabId);
    const latestState = get();
    const latestLeaving = latestState.openTabs.find((t) => t.id === tabId);
    const otherPaneTabId =
      targetPane === "split" ? latestState.activeTabId : latestState.splitTabId;
    const willEvictLeaving = singlePageReplace && tabId !== otherPaneTabId;
    if (
      willEvictLeaving &&
      (!saved ||
        (latestLeaving &&
          (latestLeaving.isDirty || isAutoSaveBlocked(latestLeaving))))
    ) {
      const msg =
        latestLeaving?.saveError ??
        `Save or resolve changes in ${latestLeaving?.relPath ?? tabId} before switching pages.`;
      useEditorStore.getState().showToast(msg, "warning");
      return latestLeaving ?? null;
    }
    return null;
  }

  function buildOpenedTabPatch(
    state: VaultState,
    targetTab: OpenNoteTab,
    targetPane: "primary" | "split",
    forceNewTab?: boolean,
  ) {
    const singlePageReplace =
      !useEditorStore.getState().tabsEnabled && !forceNewTab;
    const leavingId = singlePageReplace
      ? targetPane === "split"
        ? state.splitTabId
        : state.activeTabId
      : null;
    const otherPaneTabId =
      targetPane === "split" ? state.activeTabId : state.splitTabId;
    const filteredTabs = leavingId
      ? state.openTabs.filter((t) => {
          if (t.id !== leavingId) {
            return true;
          }
          if (
            t.id === targetTab.id ||
            t.id === otherPaneTabId ||
            t.isDirty ||
            isAutoSaveBlocked(t)
          ) {
            return true;
          }
          clearTimerForTab(t.id);
          return false;
        })
      : state.openTabs;

    const alreadyPresent = filteredTabs.some(
      (t) =>
        t.id === targetTab.id ||
        t.relPath.toLowerCase() === targetTab.relPath.toLowerCase(),
    );
    const nextTabs = alreadyPresent
      ? filteredTabs
      : [...filteredTabs, targetTab];

    return {
      openTabs: nextTabs,
      activeTabId:
        targetPane === "primary" || !state.activeTabId
          ? targetTab.id
          : state.activeTabId,
      splitTabId: targetPane === "split" ? targetTab.id : state.splitTabId,
      focusedPane: targetPane,
      activeFolderView: null,
      notesCatalog: mergeNotesCatalog(
        state.tree,
        [],
        nextTabs,
        state.notesCatalog,
      ),
    };
  }

  return {
    ...createInitialDataState(),

    loadRecentVaults: async () => {
      try {
        const recents = await getRecentVaults();
        if (recents.length > 0 || get().recentVaults.length > 0) {
          set({ recentVaults: recents });
        }
        return recents;
      } catch {
        return [];
      }
    },

    openVault: async (path: string) => {
      const flushed = await get().flushSave();
      if (!flushed) {
        const msg = "Save or resolve open note issues before switching vaults.";
        set({ vaultError: msg });
        throw new Error(msg);
      }
      set({ isLoadingVault: true, vaultError: null });
      try {
        const info = await apiOpenVault(path);
        return await activateLoadedVault(info);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        set({ isLoadingVault: false, vaultError: msg });
        throw err;
      }
    },

    createStarterVault: async (path: string) => {
      const flushed = await get().flushSave();
      if (!flushed) {
        const msg = "Save or resolve open note issues before switching vaults.";
        set({ vaultError: msg });
        throw new Error(msg);
      }
      set({ isLoadingVault: true, vaultError: null });
      try {
        const info = await apiCreateStarterVault(path);
        return await activateLoadedVault(info);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        set({ isLoadingVault: false, vaultError: msg });
        throw err;
      }
    },

    closeVault: async (options?: { force?: boolean }) => {
      const flushed = await get().flushSave();
      if (!flushed && !options?.force) {
        useEditorStore
          .getState()
          .showToast("Failed to save open edits before closing vault.", "error");
        return false;
      }
      clearAllTimers();
      set({
        ...createInitialDataState(),
        recentVaults: get().recentVaults,
      });
      return true;
    },

    refreshTree: async () => {
      if (!get().vaultPath) {
        return;
      }
      try {
        const tree = await listVaultTree();
        set((state) => ({
          tree,
          notesCatalog: mergeNotesCatalog(
            tree,
            [],
            state.openTabs,
            state.notesCatalog,
          ),
          lastFsSyncAt: Date.now(),
        }));
      } catch {
        // Ignore transient tree refresh errors
      }
    },

    refreshNotesCatalog: async () => {
      if (!get().vaultPath) {
        return;
      }
      try {
        const hits = await searchNotes({ limit: 500 });
        set((state) => ({
          notesCatalog: mergeNotesCatalog(
            state.tree,
            hits,
            state.openTabs,
            state.notesCatalog,
          ),
        }));
      } catch {
        // Ignore search index refresh errors
      }
    },

    openNoteTab: async (
      relPath: string,
      options?: { pane?: "primary" | "split"; forceNewTab?: boolean },
    ) => {
      const normPath = normalizeVaultPath(relPath);
      if (!normPath) {
        return null;
      }

      const targetPane = options?.pane ?? get().focusedPane;
      const leavingCheck = inspectLeavingTabForOpen(
        targetPane,
        normPath,
        options?.forceNewTab,
      );
      if (leavingCheck.blockedTab) {
        return null;
      }
      if (leavingCheck.flushTabId) {
        const blockedAfterFlush = await flushLeavingTabForOpen(
          leavingCheck.flushTabId,
          leavingCheck.singlePageReplace,
          targetPane,
        );
        if (blockedAfterFlush) {
          return null;
        }
      }

      const existingIdx = findTabIndex(get().openTabs, normPath);
      if (existingIdx !== -1) {
        const existing = get().openTabs[existingIdx];
        set((state) =>
          buildOpenedTabPatch(
            state,
            existing,
            targetPane,
            options?.forceNewTab,
          ),
        );
        return existing;
      }

      const openKey = normPath.toLowerCase();
      const existingOpenFlight = inFlightOpens.get(openKey);
      if (existingOpenFlight) {
        const opened = await existingOpenFlight;
        if (opened) {
          set((state) =>
            buildOpenedTabPatch(
              state,
              opened,
              targetPane,
              options?.forceNewTab,
            ),
          );
        }
        return opened;
      }

      const openPromise = (async (): Promise<OpenNoteTab | null> => {
        try {
          const file = await readNoteFile(normPath);
          const cleanRel = normalizeVaultPath(file.rel_path || normPath);
          const chrome = extractNoteChrome(cleanRel, file.content);
          let resolvedTab: OpenNoteTab | null = null;

          set((state) => {
            const raceIdx = findTabIndex(state.openTabs, cleanRel);
            if (raceIdx !== -1) {
              resolvedTab = state.openTabs[raceIdx];
              return buildOpenedTabPatch(
                state,
                resolvedTab,
                targetPane,
                options?.forceNewTab,
              );
            }

            tabSequence += 1;
            const newTab: OpenNoteTab = {
              id: `tab-${tabSequence}`,
              relPath: cleanRel,
              title: chrome.title,
              icon: chrome.icon,
              cover: chrome.cover,
              fullWidth: chrome.fullWidth,
              content: file.content,
              savedContent: file.content,
              diskHash: file.hash,
              diskMtimeMs: file.mtime_ms,
              isDirty: false,
              isSaving: false,
              lastSavedAt: null,
              saveError: null,
              conflict: null,
              deletedOnDisk: false,
              isVirtual: false,
            };
            resolvedTab = newTab;
            return buildOpenedTabPatch(
              state,
              newTab,
              targetPane,
              options?.forceNewTab,
            );
          });

          return resolvedTab;
        } finally {
          inFlightOpens.delete(openKey);
        }
      })();

      inFlightOpens.set(openKey, openPromise);
      return openPromise;
    },

    openVirtualParentTab: async (
      childDirRel: string,
      title: string,
      options?: { pane?: "primary" | "split"; forceNewTab?: boolean },
    ) => {
      const normDir = normalizeVaultPath(childDirRel).replace(/\.md$/i, "");
      if (!normDir) {
        throw new Error("Virtual parent directory path cannot be empty.");
      }
      const virtualRelPath = `${normDir}.md`;
      const targetPane = options?.pane ?? get().focusedPane;
      const leavingCheck = inspectLeavingTabForOpen(
        targetPane,
        virtualRelPath,
        options?.forceNewTab,
      );
      if (leavingCheck.blockedTab) {
        return leavingCheck.blockedTab;
      }
      if (leavingCheck.flushTabId) {
        const blockedAfterFlush = await flushLeavingTabForOpen(
          leavingCheck.flushTabId,
          leavingCheck.singlePageReplace,
          targetPane,
        );
        if (blockedAfterFlush) {
          return blockedAfterFlush;
        }
      }

      const existingIdx = findTabIndex(get().openTabs, virtualRelPath);
      if (existingIdx !== -1) {
        const existing = get().openTabs[existingIdx];
        set((state) =>
          buildOpenedTabPatch(
            state,
            existing,
            targetPane,
            options?.forceNewTab,
          ),
        );
        return existing;
      }

      tabSequence += 1;
      const resolvedTitle =
        title.trim() || normDir.split("/").pop() || normDir;
      const virtualTab: OpenNoteTab = {
        id: `tab-${tabSequence}`,
        relPath: virtualRelPath,
        title: resolvedTitle,
        icon: null,
        cover: null,
        fullWidth: false,
        content: "",
        savedContent: "",
        diskHash: "",
        diskMtimeMs: 0,
        isDirty: false,
        isSaving: false,
        lastSavedAt: null,
        saveError: null,
        conflict: null,
        deletedOnDisk: false,
        isVirtual: true,
      };

      set((state) =>
        buildOpenedTabPatch(
          state,
          virtualTab,
          targetPane,
          options?.forceNewTab,
        ),
      );
      return virtualTab;
    },

    setActiveTab: async (tabIdOrPath: string, pane?: "primary" | "split") => {
      const targetPane = pane ?? get().focusedPane;
      const idx = findTabIndex(get().openTabs, tabIdOrPath);
      if (idx === -1) {
        return;
      }
      const nextTab = get().openTabs[idx];
      const currentTabId =
        targetPane === "split" ? get().splitTabId : get().activeTabId;
      if (currentTabId && currentTabId !== nextTab.id) {
        const currentTab = get().openTabs.find((t) => t.id === currentTabId);
        if (currentTab?.isDirty && !isAutoSaveBlocked(currentTab)) {
          await saveSingleTab(currentTab.id);
        }
      }
      set((state) => ({
        activeTabId: targetPane === "primary" ? nextTab.id : state.activeTabId,
        splitTabId: targetPane === "split" ? nextTab.id : state.splitTabId,
        focusedPane: targetPane,
        activeFolderView: null,
      }));
    },

    setFocusedPane: (pane: "primary" | "split") => {
      set({ focusedPane: pane });
    },

    closeTab: async (tabIdOrPath: string) => {
      const idx = findTabIndex(get().openTabs, tabIdOrPath);
      if (idx === -1) {
        return true;
      }
      const tab = get().openTabs[idx];
      if (tab.isDirty && !isAutoSaveBlocked(tab)) {
        const saved = await saveSingleTab(tab.id);
        if (!saved) {
          const errMsg =
            get().openTabs.find((t) => t.id === tab.id)?.saveError ??
            `Failed to save ${tab.relPath} before closing.`;
          useEditorStore.getState().showToast(errMsg, "error");
          return false;
        }
      }
      clearTimerForTab(tab.id);

      set((state) => {
        const currentIdx = state.openTabs.findIndex((t) => t.id === tab.id);
        if (currentIdx === -1) {
          return state;
        }
        const nextTabs = state.openTabs.filter((t) => t.id !== tab.id);
        let nextActive = state.activeTabId;
        if (nextActive === tab.id) {
          const fallback =
            nextTabs[Math.min(currentIdx, nextTabs.length - 1)] ?? null;
          nextActive = fallback ? fallback.id : null;
        }
        let nextSplit = state.splitTabId;
        if (nextSplit === tab.id) {
          nextSplit = null;
        }
        return {
          openTabs: nextTabs,
          activeTabId: nextActive,
          splitTabId: nextSplit,
          focusedPane: nextSplit ? state.focusedPane : "primary",
        };
      });
      return true;
    },

    collapseTabsToActive: async () => {
      const snapshot = get();
      const backgroundTabs = snapshot.openTabs.filter(
        (t) => t.id !== snapshot.activeTabId && t.id !== snapshot.splitTabId,
      );
      for (const tab of backgroundTabs) {
        if (tab.isDirty && !isAutoSaveBlocked(tab)) {
          await saveSingleTab(tab.id);
        }
      }

      const latest = get();
      let keptBlockedCount = 0;
      const nextTabs = latest.openTabs.filter((tab) => {
        const isForeground =
          tab.id === latest.activeTabId || tab.id === latest.splitTabId;
        if (isForeground) {
          return true;
        }
        const keepBlocked = isAutoSaveBlocked(tab) || tab.isDirty;
        if (keepBlocked) {
          keptBlockedCount += 1;
          return true;
        }
        clearTimerForTab(tab.id);
        return false;
      });

      set((state) => ({
        openTabs: nextTabs,
        notesCatalog: mergeNotesCatalog(
          state.tree,
          [],
          nextTabs,
          state.notesCatalog,
        ),
      }));

      if (keptBlockedCount > 0) {
        useEditorStore
          .getState()
          .showToast(
            `Kept ${keptBlockedCount} background ${
              keptBlockedCount === 1 ? "tab" : "tabs"
            } with conflicted/deleted state or unsaved edits.`,
            "warning",
          );
      }

      return { keptBlockedCount };
    },

    toggleSplitPane: (tabIdOrPath?: string) => {
      const state = get();
      if (tabIdOrPath) {
        const idx = findTabIndex(state.openTabs, tabIdOrPath);
        if (idx === -1) {
          return;
        }
        const targetId = state.openTabs[idx].id;
        if (state.splitTabId === targetId) {
          set({ splitTabId: null, focusedPane: "primary" });
        } else {
          set({ splitTabId: targetId, focusedPane: "split" });
        }
        return;
      }

      if (state.splitTabId) {
        set({ splitTabId: null, focusedPane: "primary" });
        return;
      }

      if (state.openTabs.length === 0) {
        return;
      }
      const otherTab = state.openTabs.find((t) => t.id !== state.activeTabId);
      const nextSplitId = otherTab?.id ?? state.activeTabId;
      if (nextSplitId) {
        set({ splitTabId: nextSplitId });
      }
    },

    markTabDirty: (tabIdOrPath: string, nextContent: string) => {
      const idx = findTabIndex(get().openTabs, tabIdOrPath);
      if (idx === -1) {
        return;
      }
      const existing = get().openTabs[idx];
      if (!existing.isDirty && nextContent === existing.savedContent) {
        return;
      }
      if (existing.content === nextContent && existing.isDirty) {
        return;
      }

      const chrome = extractNoteChrome(existing.relPath, nextContent);
      const isNowDirty =
        nextContent !== existing.savedContent || isAutoSaveBlocked(existing);

      set((state) => {
        const nextTabs = state.openTabs.map((t) =>
          t.id === existing.id
            ? {
                ...t,
                content: nextContent,
                title: chrome.title,
                icon: chrome.icon,
                cover: chrome.cover,
                fullWidth: chrome.fullWidth,
                isDirty: isNowDirty,
                saveError: null,
              }
            : t,
        );
        return {
          openTabs: nextTabs,
          notesCatalog: mergeNotesCatalog(
            state.tree,
            [],
            nextTabs,
            state.notesCatalog,
          ),
        };
      });

      if (isNowDirty && !isAutoSaveBlocked(existing)) {
        scheduleAutosave(existing.id);
      } else if (!isNowDirty) {
        clearTimerForTab(existing.id);
      }
    },

    flushSave: async (tabIdOrPath?: string) => {
      const state = get();
      if (tabIdOrPath) {
        const idx = findTabIndex(state.openTabs, tabIdOrPath);
        if (idx === -1) {
          return false;
        }
        return saveSingleTab(state.openTabs[idx].id);
      }

      const dirtyIds = state.openTabs
        .filter((t) => t.isDirty && !isAutoSaveBlocked(t))
        .map((t) => t.id);
      if (dirtyIds.length === 0) {
        return true;
      }
      const results = await Promise.all(dirtyIds.map((id) => saveSingleTab(id)));
      return results.every(Boolean);
    },

    reloadTabFromDisk: async (tabIdOrPath: string) => {
      const idx = findTabIndex(get().openTabs, tabIdOrPath);
      if (idx === -1) {
        return;
      }
      const target = get().openTabs[idx];
      clearTimerForTab(target.id);
      const diskNote = await readNoteFile(target.relPath);
      const chrome = extractNoteChrome(target.relPath, diskNote.content);

      set((state) => {
        const nextTabs = state.openTabs.map((t) =>
          t.id === target.id
            ? {
                ...t,
                title: chrome.title,
                icon: chrome.icon,
                cover: chrome.cover,
                fullWidth: chrome.fullWidth,
                content: diskNote.content,
                savedContent: diskNote.content,
                diskHash: diskNote.hash,
                diskMtimeMs: diskNote.mtime_ms,
                isDirty: false,
                isSaving: false,
                saveError: null,
                conflict: null,
                deletedOnDisk: false,
                isVirtual: false,
              }
            : t,
        );
        return {
          openTabs: nextTabs,
          lastFsSyncAt: Date.now(),
          notesCatalog: mergeNotesCatalog(
            state.tree,
            [],
            nextTabs,
            state.notesCatalog,
          ),
        };
      });
    },

    resolveConflictKeepMine: async (tabIdOrPath: string) => {
      const idx = findTabIndex(get().openTabs, tabIdOrPath);
      if (idx === -1) {
        return;
      }
      const target = get().openTabs[idx];
      const latestDiskHash = target.conflict?.diskHash ?? target.diskHash;

      set((state) => ({
        openTabs: state.openTabs.map((t) =>
          t.id === target.id
            ? {
                ...t,
                conflict: null,
                diskHash: latestDiskHash,
                isDirty: true,
              }
            : t,
        ),
      }));

      await saveSingleTab(target.id);
    },

    restoreDeletedTab: async (tabIdOrPath: string) => {
      const idx = findTabIndex(get().openTabs, tabIdOrPath);
      if (idx === -1) {
        return false;
      }
      const target = get().openTabs[idx];
      clearTimerForTab(target.id);

      set((state) => ({
        openTabs: state.openTabs.map((t) =>
          t.id === target.id
            ? {
                ...t,
                deletedOnDisk: false,
                conflict: null,
                isDirty: true,
                isVirtual: false,
              }
            : t,
        ),
      }));

      const ok = await saveSingleTab(target.id);
      if (ok) {
        await Promise.all([get().refreshTree(), get().refreshNotesCatalog()]);
      }
      return ok;
    },

    handleExternalFsEvent: async (event: VaultWatchEvent) => {
      const applyDiskNoteToTab = (
        tabId: string,
        diskNote: NoteFileContent,
      ) => {
        const latestTab = get().openTabs.find((t) => t.id === tabId);
        if (!latestTab) {
          return;
        }
        if (latestTab.isDirty) {
          // Preserve local dirty buffer and halt autosave until conflict is resolved
          clearTimerForTab(latestTab.id);
          set((state) => ({
            openTabs: state.openTabs.map((t) =>
              t.id === latestTab.id
                ? {
                    ...t,
                    deletedOnDisk: false,
                    conflict: {
                      diskContent: diskNote.content,
                      diskHash: diskNote.hash,
                      diskMtimeMs: diskNote.mtime_ms,
                      detectedAt: Date.now(),
                    },
                  }
                : t,
            ),
          }));
        } else {
          // Clean tab: silently hot-reload from disk with no conflict banner
          const chrome = extractNoteChrome(latestTab.relPath, diskNote.content);
          set((state) => {
            const nextTabs = state.openTabs.map((t) =>
              t.id === latestTab.id
                ? {
                    ...t,
                    title: chrome.title,
                    icon: chrome.icon,
                    cover: chrome.cover,
                    fullWidth: chrome.fullWidth,
                    content: diskNote.content,
                    savedContent: diskNote.content,
                    diskHash: diskNote.hash,
                    diskMtimeMs: diskNote.mtime_ms,
                    isDirty: false,
                    conflict: null,
                    deletedOnDisk: false,
                    isVirtual: false,
                  }
                : t,
            );
            return {
              openTabs: nextTabs,
              lastFsSyncAt: Date.now(),
              notesCatalog: mergeNotesCatalog(
                state.tree,
                [],
                nextTabs,
                state.notesCatalog,
              ),
            };
          });
        }
      };

      const normPath = normalizeVaultPath(event.rel_path);

      if (event.kind === "created") {
        const idx = findTabIndex(get().openTabs, normPath);
        if (
          idx !== -1 &&
          (get().openTabs[idx].deletedOnDisk || get().openTabs[idx].isVirtual)
        ) {
          const tab = get().openTabs[idx];
          try {
            const diskNote = await readNoteFile(tab.relPath);
            applyDiskNoteToTab(tab.id, diskNote);
          } catch {
            // Keep deletedOnDisk / virtual if the created file vanished before read.
          }
        }
        await Promise.all([get().refreshTree(), get().refreshNotesCatalog()]);
        return;
      }

      if (event.kind === "removed") {
        const idx = findTabIndex(get().openTabs, normPath);
        if (idx !== -1) {
          const tab = get().openTabs[idx];
          if (tab.isDirty) {
            clearTimerForTab(tab.id);
            set((state) => ({
              openTabs: state.openTabs.map((t) =>
                t.id === tab.id ? { ...t, deletedOnDisk: true } : t,
              ),
            }));
          } else {
            await get().closeTab(tab.id);
          }
        }
        await Promise.all([get().refreshTree(), get().refreshNotesCatalog()]);
        return;
      }

      // event.kind === "modified"
      const idx = findTabIndex(get().openTabs, normPath);
      if (idx === -1) {
        await Promise.all([get().refreshTree(), get().refreshNotesCatalog()]);
        return;
      }

      const tab = get().openTabs[idx];
      const latestKnownDiskHash = tab.conflict?.diskHash ?? tab.diskHash;
      if (event.hash === latestKnownDiskHash && !tab.deletedOnDisk) {
        return;
      }

      const diskNote = await readNoteFile(tab.relPath);
      if (diskNote.hash === tab.diskHash && !tab.conflict && !tab.deletedOnDisk) {
        return;
      }

      applyDiskNoteToTab(tab.id, diskNote);

      await get().refreshNotesCatalog();
    },

    createNote: async (dirRel: string, title: string, initialContent?: string) => {
      const targetPane = get().focusedPane;
      const leavingCheck = inspectLeavingTabForOpen(targetPane, "");
      if (leavingCheck.blockedTab) {
        return null;
      }
      if (leavingCheck.flushTabId) {
        const blockedAfterFlush = await flushLeavingTabForOpen(
          leavingCheck.flushTabId,
          leavingCheck.singlePageReplace,
          targetPane,
        );
        if (blockedAfterFlush) {
          return null;
        }
      }

      const created = await apiCreateNoteFile(
        normalizeVaultPath(dirRel),
        title,
        initialContent ?? null,
      );
      const cleanRel = normalizeVaultPath(created.rel_path);
      const chrome = extractNoteChrome(cleanRel, created.content);
      tabSequence += 1;
      const newTab: OpenNoteTab = {
        id: `tab-${tabSequence}`,
        relPath: cleanRel,
        title: chrome.title,
        icon: chrome.icon,
        cover: chrome.cover,
        fullWidth: chrome.fullWidth,
        content: created.content,
        savedContent: created.content,
        diskHash: created.hash,
        diskMtimeMs: created.mtime_ms,
        isDirty: false,
        isSaving: false,
        lastSavedAt: Date.now(),
        saveError: null,
        conflict: null,
        deletedOnDisk: false,
        isVirtual: false,
      };

      set((state) => buildOpenedTabPatch(state, newTab, targetPane));

      await Promise.all([get().refreshTree(), get().refreshNotesCatalog()]);
      return newTab;
    },

    createDatabaseNote: async (
      dirRel: string,
      title: string,
      initialContent: string,
    ) => {
      const created = await apiCreateNoteFile(
        normalizeVaultPath(dirRel),
        title,
        initialContent,
      );
      await Promise.all([get().refreshTree(), get().refreshNotesCatalog()]);
      return created;
    },

    patchNoteProperties: async (
      relPath: string,
      updates: Record<string, unknown>,
    ) => {
      const normPath = normalizeVaultPath(relPath);
      const receipt = await apiPatchNoteFrontmatter(normPath, updates);
      const cleanRel = normalizeVaultPath(receipt.rel_path || normPath);

      const tsUpdates: Record<string, unknown | undefined> = {};
      for (const [k, v] of Object.entries(updates)) {
        tsUpdates[k] = v === null ? undefined : v;
      }

      const openMatch = get().openTabs.find(
        (t) => t.relPath.toLowerCase() === cleanRel.toLowerCase(),
      );

      let cleanDiskContent: string | null = null;
      if (openMatch && !openMatch.isDirty && !openMatch.conflict && !openMatch.deletedOnDisk && isTauriRuntime()) {
        try {
          const fresh = await readNoteFile(cleanRel);
          cleanDiskContent = fresh.content;
        } catch {
          cleanDiskContent = null;
        }
      }

      set((state) => {
        const nextTabs = state.openTabs.map((tab) => {
          if (tab.relPath.toLowerCase() !== cleanRel.toLowerCase()) {
            return tab;
          }
          if (!tab.isDirty && !tab.conflict && !tab.deletedOnDisk) {
            const nextContent =
              cleanDiskContent ?? patchFrontmatter(tab.content, tsUpdates);
            const chrome = extractNoteChrome(tab.relPath, nextContent);
            return {
              ...tab,
              title: chrome.title,
              icon: chrome.icon,
              cover: chrome.cover,
              fullWidth: chrome.fullWidth,
              content: nextContent,
              savedContent: nextContent,
              diskHash: receipt.hash,
              diskMtimeMs: receipt.mtime_ms,
              isDirty: false,
            };
          }
          const nextContent = patchFrontmatter(tab.content, tsUpdates);
          const nextSaved = patchFrontmatter(tab.savedContent, tsUpdates);
          const chrome = extractNoteChrome(tab.relPath, nextContent);
          return {
            ...tab,
            title: chrome.title,
            icon: chrome.icon,
            cover: chrome.cover,
            fullWidth: chrome.fullWidth,
            content: nextContent,
            savedContent: nextSaved,
            diskHash: receipt.hash,
            diskMtimeMs: receipt.mtime_ms,
          };
        });

        return {
          openTabs: nextTabs,
          lastFsSyncAt: Date.now(),
          notesCatalog: mergeNotesCatalog(
            state.tree,
            [],
            nextTabs,
            state.notesCatalog,
          ),
        };
      });

      if (get().vaultPath) {
        await get().refreshNotesCatalog();
      }
      return receipt;
    },

    createFolder: async (relPath: string) => {
      const createdRel = await apiCreateFolder(normalizeVaultPath(relPath));
      await get().refreshTree();
      return createdRel;
    },

    deleteEntry: async (relPath: string) => {
      const norm = normalizeVaultPath(relPath);
      const normLower = norm.toLowerCase();
      const prefixLower = `${normLower}/`;
      const isDeletedPath = (path: string): boolean => {
        const lower = normalizeVaultPath(path).toLowerCase();
        return lower === normLower || lower.startsWith(prefixLower);
      };

      // Cancel pending autosave timers for affected tabs before deleting
      const affected = get().openTabs.filter((t) => isDeletedPath(t.relPath));
      for (const tab of affected) {
        clearTimerForTab(tab.id);
      }

      await apiDeleteVaultEntry(norm);

      set((state) => {
        const remainingTabs = state.openTabs.filter(
          (t) => !isDeletedPath(t.relPath),
        );
        const activeStillValid = remainingTabs.some(
          (t) => t.id === state.activeTabId,
        );
        const splitStillValid = remainingTabs.some(
          (t) => t.id === state.splitTabId,
        );
        const nextActive = activeStillValid
          ? state.activeTabId
          : (remainingTabs[0]?.id ?? null);
        const nextSplit = splitStillValid ? state.splitTabId : null;
        const nextFavorites = state.favorites.filter((f) => !isDeletedPath(f));
        return {
          openTabs: remainingTabs,
          activeTabId: nextActive,
          splitTabId: nextSplit,
          focusedPane: nextSplit ? state.focusedPane : "primary",
          favorites: nextFavorites,
          activeFolderView:
            state.activeFolderView &&
            isDeletedPath(state.activeFolderView.folderRel)
              ? null
              : state.activeFolderView,
        };
      });

      const favKey = favoritesSettingKey(get().vaultHash, get().vaultPath);
      if (favKey) {
        await setGlobalSetting(favKey, JSON.stringify(get().favorites));
      }

      await Promise.all([get().refreshTree(), get().refreshNotesCatalog()]);
    },

    renameOrMoveEntry: async (fromRel: string, toRel: string) => {
      const fromNorm = normalizeVaultPath(fromRel);
      let toNorm = normalizeVaultPath(toRel);
      if (!fromNorm || !toNorm) {
        return {
          moved: false,
          fromRel: fromNorm,
          toRel: toNorm,
          error: "Invalid source or destination path.",
        };
      }
      if (!toNorm.toLowerCase().endsWith(".md")) {
        toNorm = `${toNorm}.md`;
      }
      if (fromNorm === toNorm) {
        return { moved: false, fromRel: fromNorm, toRel: toNorm };
      }

      // Guard against conflict/deleted state on source tab
      const sourceIdx = findTabIndex(get().openTabs, fromNorm);
      if (sourceIdx !== -1) {
        const sourceTab = get().openTabs[sourceIdx];
        if (sourceTab.conflict || sourceTab.deletedOnDisk) {
          return {
            moved: false,
            fromRel: fromNorm,
            toRel: toNorm,
            error: `Resolve the conflict or deleted state in ${sourceTab.relPath} before moving.`,
          };
        }
      }

      // Flush all dirty, non-blocked open tabs BEFORE planning so SQLite backlinks reflect unsaved links
      const dirtyTabs = get().openTabs.filter(
        (t) => t.isDirty && !isAutoSaveBlocked(t),
      );
      for (const dirtyTab of dirtyTabs) {
        const ok = await saveSingleTab(dirtyTab.id);
        if (!ok) {
          return {
            moved: false,
            fromRel: fromNorm,
            toRel: toNorm,
            error: `Failed to flush unsaved changes in ${dirtyTab.relPath}.`,
          };
        }
      }

      try {
        const plan = await planMoveNote(fromNorm, toNorm);

        // Verify no affected open tab is conflicted or deleted on disk
        for (const patch of plan.affected_files) {
          const targetPath = patch.previous_rel_path ?? patch.rel_path;
          const tabIdx = findTabIndex(get().openTabs, targetPath);
          if (tabIdx === -1) {
            continue;
          }
          const affectedTab = get().openTabs[tabIdx];
          if (affectedTab.conflict || affectedTab.deletedOnDisk) {
            return {
              moved: false,
              fromRel: fromNorm,
              toRel: toNorm,
              error: `Resolve the conflict or deleted state in ${affectedTab.relPath} before moving.`,
            };
          }
        }

        const receipt = await applyMoveNote(plan);

        const receiptByRel = new Map(
          receipt.updated_files.map((u) => [normalizeVaultPath(u.rel_path), u]),
        );

        // Sync all affected open tabs and favorites
        set((state) => {
          const nextTabs = state.openTabs.map((tab) => {
            const matchingPatch = plan.affected_files.find((p) => {
              const orig = normalizeVaultPath(p.previous_rel_path ?? p.rel_path);
              return orig.toLowerCase() === tab.relPath.toLowerCase();
            });
            if (!matchingPatch) {
              return tab;
            }
            clearTimerForTab(tab.id);
            const nextRel = normalizeVaultPath(matchingPatch.rel_path);
            const nextReceipt = receiptByRel.get(nextRel);
            const chrome = extractNoteChrome(nextRel, matchingPatch.updated_content);
            return {
              ...tab,
              relPath: nextRel,
              title: chrome.title,
              icon: chrome.icon,
              cover: chrome.cover,
              fullWidth: chrome.fullWidth,
              content: matchingPatch.updated_content,
              savedContent: matchingPatch.updated_content,
              diskHash: nextReceipt?.hash ?? tab.diskHash,
              diskMtimeMs: nextReceipt?.mtime_ms ?? tab.diskMtimeMs,
              isDirty: false,
              conflict: null,
              deletedOnDisk: false,
            };
          });

          const finalFrom = normalizeVaultPath(receipt.from_rel);
          const finalTo = normalizeVaultPath(receipt.to_rel);
          const nextFavorites = state.favorites.map((fav) =>
            fav.toLowerCase() === finalFrom.toLowerCase() ? finalTo : fav,
          );

          return {
            openTabs: nextTabs,
            favorites: nextFavorites,
            notesCatalog: mergeNotesCatalog(
              state.tree,
              [],
              nextTabs,
              state.notesCatalog,
            ),
          };
        });

        const favKey = favoritesSettingKey(get().vaultHash, get().vaultPath);
        if (favKey) {
          await setGlobalSetting(favKey, JSON.stringify(get().favorites));
        }

        await Promise.all([get().refreshTree(), get().refreshNotesCatalog()]);

        return {
          moved: true,
          fromRel: receipt.from_rel,
          toRel: receipt.to_rel,
        };
      } catch (err) {
        return {
          moved: false,
          fromRel: fromNorm,
          toRel: toNorm,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    moveOrRenamePageNode: async (
      node: PageTreeNode,
      params: { targetParentDirRel?: string; newTitle?: string },
    ) => {
      const normChildDir = normalizeVaultPath(node.childDirRel);
      const lastSlash = normChildDir.lastIndexOf("/");
      const currentParentDirRel =
        lastSlash === -1 ? "" : normChildDir.slice(0, lastSlash);
      const destParentDirRel =
        params.targetParentDirRel !== undefined
          ? normalizeVaultPath(params.targetParentDirRel)
          : currentParentDirRel;

      let fromNoteRel = node.noteRelPath
        ? normalizeVaultPath(node.noteRelPath)
        : null;
      const fromDirRel = node.hasCompanionDir ? normChildDir : null;
      const fromSummaryRel = fromNoteRel ?? normChildDir;

      const hasTitleUpdate = params.newTitle !== undefined;
      const trimmedTitle = params.newTitle?.trim() ?? "";
      if (hasTitleUpdate && !trimmedTitle) {
        const error = "Page title cannot be empty.";
        useEditorStore.getState().showToast(error, "warning");
        return {
          moved: false,
          fromRel: fromSummaryRel,
          toRel: fromSummaryRel,
          error,
        };
      }

      const targetSlug = hasTitleUpdate
        ? sanitizePageSlug(trimmedTitle)
        : fromNoteRel
          ? noteStemFromPath(fromNoteRel)
          : (normChildDir.split("/").pop() ?? node.slug);

      let toNoteRel = fromNoteRel
        ? joinVaultPath(destParentDirRel, `${targetSlug}.md`)
        : null;
      const toDirRel = fromDirRel
        ? joinVaultPath(destParentDirRel, targetSlug)
        : null;
      const toSummaryRel = toNoteRel ?? toDirRel ?? fromSummaryRel;

      if (
        isReservedAssetsChildDir(destParentDirRel) ||
        (toDirRel !== null && isReservedAssetsChildDir(toDirRel)) ||
        (toNoteRel !== null && isReservedAssetsChildDir(toNoteRel))
      ) {
        const error =
          "Cannot move or nest pages inside Vault-root assets directory.";
        useEditorStore.getState().showToast(error, "error");
        return {
          moved: false,
          fromRel: fromSummaryRel,
          toRel: toSummaryRel,
          error,
        };
      }

      if (isDescendantPath(normChildDir, destParentDirRel)) {
        const error = "Cannot move a page into itself or a descendant page.";
        useEditorStore.getState().showToast(error, "error");
        return {
          moved: false,
          fromRel: fromSummaryRel,
          toRel: toSummaryRel,
          error,
        };
      }

      const sameNotePath = fromNoteRel === toNoteRel;
      const sameDirPath = fromDirRel === toDirRel;
      const titleChanged =
        hasTitleUpdate && fromNoteRel !== null && trimmedTitle !== node.title;
      if (sameNotePath && sameDirPath && !titleChanged) {
        return { moved: false, fromRel: fromSummaryRel, toRel: toSummaryRel };
      }

      const fromNoteLower = fromNoteRel?.toLowerCase() ?? null;
      const fromDirLower = fromDirRel?.toLowerCase() ?? null;
      const virtualNoteRel = `${normChildDir}.md`;
      const virtualNoteLower = virtualNoteRel.toLowerCase();

      const isSubtreeTab = (tab: OpenNoteTab): boolean => {
        const tabLower = tab.relPath.toLowerCase();
        if (fromNoteLower && tabLower === fromNoteLower) {
          return true;
        }
        if (fromDirLower && tabLower.startsWith(`${fromDirLower}/`)) {
          return true;
        }
        if (tab.isVirtual && tabLower === virtualNoteLower) {
          return true;
        }
        return false;
      };

      for (const tab of get().openTabs) {
        if (isSubtreeTab(tab) && isAutoSaveBlocked(tab)) {
          const error = `Resolve the conflict or deleted state in ${tab.relPath} before moving.`;
          useEditorStore.getState().showToast(error, "warning");
          return {
            moved: false,
            fromRel: fromSummaryRel,
            toRel: toSummaryRel,
            error,
          };
        }
      }

      const dirtyTabs = get().openTabs.filter(
        (t) => t.isDirty && !isAutoSaveBlocked(t),
      );
      for (const dirtyTab of dirtyTabs) {
        const ok = await saveSingleTab(dirtyTab.id);
        if (!ok) {
          const error = `Failed to flush unsaved changes in ${dirtyTab.relPath}.`;
          useEditorStore.getState().showToast(error, "error");
          return {
            moved: false,
            fromRel: fromSummaryRel,
            toRel: toSummaryRel,
            error,
          };
        }
      }

      if (!fromNoteRel) {
        const materializedTab = get().openTabs.find(
          (t) =>
            !t.isVirtual && t.relPath.toLowerCase() === virtualNoteLower,
        );
        if (materializedTab) {
          fromNoteRel = materializedTab.relPath;
          toNoteRel = joinVaultPath(destParentDirRel, `${targetSlug}.md`);
        }
      }

      const newTitlePayload =
        hasTitleUpdate && fromNoteRel !== null ? trimmedTitle : null;

      try {
        const receipt = await movePageSubtree({
          from_note_rel: fromNoteRel,
          from_dir_rel: fromDirRel,
          to_note_rel: toNoteRel,
          to_dir_rel: toDirRel,
          new_title: newTitlePayload,
        });

        const movedByFromLower = new Map<
          string,
          { toRel: string; receipt: WriteReceipt }
        >();
        for (const m of receipt.moved_notes) {
          movedByFromLower.set(normalizeVaultPath(m.from_rel).toLowerCase(), {
            toRel: normalizeVaultPath(m.to_rel),
            receipt: m.receipt,
          });
        }

        const linkReceiptByLower = new Map<string, WriteReceipt>();
        for (const lr of receipt.updated_link_files) {
          linkReceiptByLower.set(
            normalizeVaultPath(lr.rel_path).toLowerCase(),
            lr,
          );
        }

        const diskContentByTabId = new Map<string, string>();
        if (isTauriRuntime()) {
          for (const tab of get().openTabs) {
            const tabLower = tab.relPath.toLowerCase();
            const movedInfo = movedByFromLower.get(tabLower);
            if (movedInfo) {
              try {
                const fresh = await readNoteFile(movedInfo.toRel);
                diskContentByTabId.set(tab.id, fresh.content);
              } catch {
                // Fallback to local frontmatter patching below
              }
              continue;
            }
            const linkInfo = linkReceiptByLower.get(tabLower);
            if (linkInfo && !tab.isDirty && !isAutoSaveBlocked(tab)) {
              try {
                const fresh = await readNoteFile(
                  normalizeVaultPath(linkInfo.rel_path),
                );
                diskContentByTabId.set(tab.id, fresh.content);
              } catch {
                // Ignore transient read error
              }
            }
          }
        }

        const oldDirPrefix = normalizeVaultPath(
          receipt.from_dir_rel ?? fromDirRel ?? normChildDir,
        );
        const newDirPrefix = normalizeVaultPath(
          receipt.to_dir_rel ??
            toDirRel ??
            (toNoteRel ? toNoteRel.replace(/\.md$/i, "") : oldDirPrefix),
        );
        const nextVirtualNoteRel = `${newDirPrefix}.md`;

        set((state) => {
          const nextTabs = state.openTabs.map((tab) => {
            const tabLower = tab.relPath.toLowerCase();
            const movedInfo = movedByFromLower.get(tabLower);
            if (movedInfo) {
              clearTimerForTab(tab.id);
              const nextRel = movedInfo.toRel;
              const isRootNote =
                fromNoteRel !== null &&
                tabLower === fromNoteRel.toLowerCase();
              let nextContent = diskContentByTabId.get(tab.id);
              if (nextContent === undefined) {
                nextContent =
                  isRootNote && newTitlePayload !== null
                    ? patchFrontmatter(tab.content, { title: newTitlePayload })
                    : tab.content;
              }
              const chrome = extractNoteChrome(nextRel, nextContent);
              const resolvedTitle =
                isRootNote && newTitlePayload !== null
                  ? newTitlePayload
                  : chrome.title;
              return {
                ...tab,
                relPath: nextRel,
                title: resolvedTitle,
                icon: chrome.icon,
                cover: chrome.cover,
                fullWidth: chrome.fullWidth,
                content: nextContent,
                savedContent: nextContent,
                diskHash: movedInfo.receipt.hash,
                diskMtimeMs: movedInfo.receipt.mtime_ms,
                isDirty: false,
                isVirtual: false,
                conflict: null,
                deletedOnDisk: false,
              };
            }

            if (tab.isVirtual && tabLower === virtualNoteLower) {
              clearTimerForTab(tab.id);
              return {
                ...tab,
                relPath: nextVirtualNoteRel,
                title: trimmedTitle || noteStemFromPath(nextVirtualNoteRel),
              };
            }

            if (
              fromDirLower &&
              tabLower.startsWith(`${fromDirLower}/`) &&
              newDirPrefix
            ) {
              clearTimerForTab(tab.id);
              const remapped = remapPathPrefix(
                tab.relPath,
                oldDirPrefix,
                newDirPrefix,
              );
              const chrome = extractNoteChrome(remapped, tab.content);
              return {
                ...tab,
                relPath: remapped,
                title: chrome.title,
              };
            }

            const linkInfo = linkReceiptByLower.get(tabLower);
            if (linkInfo) {
              const freshContent = diskContentByTabId.get(tab.id);
              if (
                freshContent !== undefined &&
                !tab.isDirty &&
                !isAutoSaveBlocked(tab)
              ) {
                const chrome = extractNoteChrome(tab.relPath, freshContent);
                return {
                  ...tab,
                  title: chrome.title,
                  icon: chrome.icon,
                  cover: chrome.cover,
                  fullWidth: chrome.fullWidth,
                  content: freshContent,
                  savedContent: freshContent,
                  diskHash: linkInfo.hash,
                  diskMtimeMs: linkInfo.mtime_ms,
                  isDirty: false,
                };
              }
              if (!tab.isDirty && !isAutoSaveBlocked(tab)) {
                return {
                  ...tab,
                  diskHash: linkInfo.hash,
                  diskMtimeMs: linkInfo.mtime_ms,
                };
              }
            }

            return tab;
          });

          const nextFavorites = state.favorites.map((fav) => {
            const favLower = fav.toLowerCase();
            const movedFav = movedByFromLower.get(favLower);
            if (movedFav) {
              return movedFav.toRel;
            }
            if (oldDirPrefix && newDirPrefix) {
              return remapPathPrefix(fav, oldDirPrefix, newDirPrefix);
            }
            return fav;
          });

          const nextFolderViewModes: Record<string, FolderViewMode> = {};
          for (const [key, mode] of Object.entries(state.folderViewModes)) {
            const remappedKey =
              oldDirPrefix && newDirPrefix
                ? remapPathPrefix(key, oldDirPrefix, newDirPrefix)
                : key;
            nextFolderViewModes[remappedKey] = mode;
          }

          const nextActiveFolderView =
            state.activeFolderView && oldDirPrefix && newDirPrefix
              ? {
                  ...state.activeFolderView,
                  folderRel: remapPathPrefix(
                    state.activeFolderView.folderRel,
                    oldDirPrefix,
                    newDirPrefix,
                  ),
                }
              : state.activeFolderView;

          return {
            openTabs: nextTabs,
            favorites: nextFavorites,
            folderViewModes: nextFolderViewModes,
            activeFolderView: nextActiveFolderView,
            lastFsSyncAt: Date.now(),
            notesCatalog: mergeNotesCatalog(
              state.tree,
              [],
              nextTabs,
              state.notesCatalog,
            ),
          };
        });

        const favKey = favoritesSettingKey(get().vaultHash, get().vaultPath);
        if (favKey) {
          await setGlobalSetting(favKey, JSON.stringify(get().favorites));
        }

        await Promise.all([get().refreshTree(), get().refreshNotesCatalog()]);

        return {
          moved: true,
          fromRel: fromSummaryRel,
          toRel: toNoteRel ?? newDirPrefix,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        useEditorStore.getState().showToast(msg, "error");
        return {
          moved: false,
          fromRel: fromSummaryRel,
          toRel: toSummaryRel,
          error: msg,
        };
      }
    },

    deletePageNode: async (node: PageTreeNode) => {
      if (node.noteRelPath && !node.hasCompanionDir) {
        await get().deleteEntry(node.noteRelPath);
        return;
      }

      const noteNorm = node.noteRelPath
        ? normalizeVaultPath(node.noteRelPath)
        : null;
      const dirNorm = normalizeVaultPath(node.childDirRel);
      const noteLower = noteNorm?.toLowerCase() ?? null;
      const dirLower = dirNorm.toLowerCase();
      const dirPrefixLower = `${dirLower}/`;
      const virtualNoteLower = `${dirLower}.md`;

      const matchesScope = (
        tab: OpenNoteTab,
        includeNote: boolean,
        includeDir: boolean,
      ): boolean => {
        const tabLower = tab.relPath.toLowerCase();
        if (includeNote && noteLower && tabLower === noteLower) {
          return true;
        }
        if (includeDir && dirNorm) {
          if (tabLower.startsWith(dirPrefixLower)) {
            return true;
          }
          if (tab.isVirtual && tabLower === virtualNoteLower) {
            return true;
          }
        }
        return false;
      };

      let deletedNote = false;
      let deletedDir = false;
      let hasDeleteErr = false;
      let deleteErr: unknown;

      try {
        if (noteNorm) {
          for (const tab of get().openTabs) {
            if (matchesScope(tab, true, false)) {
              clearTimerForTab(tab.id);
            }
          }
          await apiDeleteVaultEntry(noteNorm);
          deletedNote = true;
        }
        if (node.hasCompanionDir && dirNorm) {
          for (const tab of get().openTabs) {
            if (matchesScope(tab, false, true)) {
              clearTimerForTab(tab.id);
            }
          }
          await apiDeleteVaultEntry(dirNorm);
          deletedDir = true;
        }
      } catch (err) {
        hasDeleteErr = true;
        deleteErr = err;
      } finally {
        if (deletedNote || deletedDir) {
          const isDeletedPath = (path: string): boolean => {
            const lower = normalizeVaultPath(path).toLowerCase();
            if (deletedNote && noteLower && lower === noteLower) {
              return true;
            }
            return (
              deletedDir &&
              Boolean(dirNorm) &&
              (lower === dirLower || lower.startsWith(dirPrefixLower))
            );
          };

          set((state) => {
            const remainingTabs = state.openTabs.filter(
              (t) => !matchesScope(t, deletedNote, deletedDir),
            );
            const activeStillValid = remainingTabs.some(
              (t) => t.id === state.activeTabId,
            );
            const splitStillValid = remainingTabs.some(
              (t) => t.id === state.splitTabId,
            );
            const nextActive = activeStillValid
              ? state.activeTabId
              : (remainingTabs[0]?.id ?? null);
            const nextSplit = splitStillValid ? state.splitTabId : null;

            const nextFavorites = state.favorites.filter(
              (f) => !isDeletedPath(f),
            );
            const nextFolderViewModes: Record<string, FolderViewMode> = {};
            for (const [key, mode] of Object.entries(state.folderViewModes)) {
              if (!isDeletedPath(key)) {
                nextFolderViewModes[key] = mode;
              }
            }

            const nextActiveFolderView =
              state.activeFolderView &&
              isDeletedPath(state.activeFolderView.folderRel)
                ? null
                : state.activeFolderView;

            return {
              openTabs: remainingTabs,
              activeTabId: nextActive,
              splitTabId: nextSplit,
              focusedPane: nextSplit ? state.focusedPane : "primary",
              favorites: nextFavorites,
              folderViewModes: nextFolderViewModes,
              activeFolderView: nextActiveFolderView,
            };
          });

          const favKey = favoritesSettingKey(get().vaultHash, get().vaultPath);
          if (favKey) {
            try {
              await setGlobalSetting(favKey, JSON.stringify(get().favorites));
            } catch (favErr) {
              if (!hasDeleteErr) {
                throw favErr;
              }
            }
          }

          await Promise.all([
            get().refreshTree(),
            get().refreshNotesCatalog(),
          ]);
        }
      }

      if (hasDeleteErr) {
        throw deleteErr;
      }
    },

    toggleFavorite: async (relPath: string) => {
      const norm = normalizeVaultPath(relPath);
      const current = get().favorites;
      const exists = current.includes(norm);
      const next = exists
        ? current.filter((item) => item !== norm)
        : [...current, norm];
      set({ favorites: next });
      const favKey = favoritesSettingKey(get().vaultHash, get().vaultPath);
      if (favKey) {
        await setGlobalSetting(favKey, JSON.stringify(next));
      }
    },

    setFolderViewMode: (folderRel: string, mode: FolderViewMode) => {
      const normFolder = normalizeVaultPath(folderRel);
      set((state) => ({
        folderViewModes: {
          ...state.folderViewModes,
          [normFolder]: mode,
        },
        activeFolderView:
          mode === "documents" ? null : { folderRel: normFolder, mode },
      }));
    },

    syncFolderViewMode: (folderRel: string, mode: "table" | "kanban") => {
      const normFolder = normalizeVaultPath(folderRel);
      set((state) => ({
        folderViewModes: {
          ...state.folderViewModes,
          [normFolder]: mode,
        },
        activeFolderView:
          state.activeFolderView && state.activeFolderView.folderRel === normFolder
            ? { folderRel: normFolder, mode }
            : state.activeFolderView,
      }));
    },

    openFolderView: (folderRel: string, mode?: FolderViewMode) => {
      const normFolder = normalizeVaultPath(folderRel);
      const resolvedMode =
        mode ?? get().folderViewModes[normFolder] ?? "table";
      set((state) => ({
        folderViewModes: {
          ...state.folderViewModes,
          [normFolder]: resolvedMode,
        },
        activeFolderView:
          resolvedMode === "documents"
            ? null
            : { folderRel: normFolder, mode: resolvedMode },
      }));
    },

    closeFolderView: () => {
      set({ activeFolderView: null });
    },

    inspectAffectedOpenTabs: (paths: string[]) => {
      const normalized = new Set(
        paths
          .map((p) => normalizeVaultPath(p).toLowerCase())
          .filter(Boolean),
      );
      if (normalized.size === 0) {
        return [];
      }
      return get()
        .openTabs.filter((tab) => normalized.has(tab.relPath.toLowerCase()))
        .map((tab) => ({
          tabId: tab.id,
          relPath: tab.relPath,
          title: tab.title,
          isDirty: tab.isDirty,
          hasConflict: tab.conflict !== null,
          deletedOnDisk: tab.deletedOnDisk,
        }));
    },

    prepareTabsForAiMutation: async (
      paths: string[],
      options?: { flushAllDirty?: boolean },
    ) => {
      const affected = get().inspectAffectedOpenTabs(paths);
      const blockedTabs = affected.filter((t) => t.hasConflict || t.deletedOnDisk);
      if (blockedTabs.length > 0) {
        const names = blockedTabs.map((t) => t.relPath).join(", ");
        return {
          ok: false,
          error: `Open tab(s) [${names}] have unresolved disk conflicts or unsaved deletions. Resolve them in the editor before applying AI changes.`,
          flushedTabIds: [],
          blockedTabs,
        };
      }

      const targetTabIds = new Set(affected.filter((t) => t.isDirty).map((t) => t.tabId));
      if (options?.flushAllDirty) {
        for (const tab of get().openTabs) {
          if (tab.isDirty && !isAutoSaveBlocked(tab)) {
            targetTabIds.add(tab.id);
          }
        }
      }

      const flushedTabIds: string[] = [];
      for (const tabId of targetTabIds) {
        const ok = await saveSingleTab(tabId);
        if (!ok) {
          const failedTab = get().openTabs.find((t) => t.id === tabId);
          return {
            ok: false,
            error: `Failed to flush unsaved changes in '${failedTab?.relPath ?? tabId}' before AI operation.`,
            flushedTabIds,
            blockedTabs: [],
          };
        }
        flushedTabIds.push(tabId);
      }

      return { ok: true, flushedTabIds, blockedTabs: [] };
    },

    syncAfterAiMutation: async (options: SyncAfterAiMutationOptions) => {
      const { affectedPaths, movedFromTo, deletedPaths = [] } = options;

      // 1. Remap moved/renamed open tab if applicable (never silently discard dirty edits or conflicts)
      if (movedFromTo) {
        const fromLower = normalizeVaultPath(movedFromTo.fromRel).toLowerCase();
        const toClean = normalizeVaultPath(movedFromTo.toRel);
        const matchingMoveTab = get().openTabs.find(
          (t) => t.relPath.toLowerCase() === fromLower,
        );
        if (matchingMoveTab) {
          clearTimerForTab(matchingMoveTab.id);
          try {
            const fresh = await readNoteFile(toClean);
            const finalRel = normalizeVaultPath(fresh.rel_path || toClean);
            const hasUnsafeBuffer =
              matchingMoveTab.isDirty ||
              matchingMoveTab.conflict !== null ||
              matchingMoveTab.deletedOnDisk;

            set((state) => {
              const nextTabs = state.openTabs.map((t) => {
                if (t.id !== matchingMoveTab.id) {
                  return t;
                }
                if (hasUnsafeBuffer) {
                  // Preserve local dirty buffer / existing conflict state without overwriting content
                  return {
                    ...t,
                    relPath: finalRel,
                    conflict: t.conflict ?? {
                      diskContent: fresh.content,
                      diskHash: fresh.hash,
                      diskMtimeMs: fresh.mtime_ms,
                      detectedAt: Date.now(),
                    },
                  };
                }
                const chrome = extractNoteChrome(finalRel, fresh.content);
                return {
                  ...t,
                  relPath: finalRel,
                  title: chrome.title,
                  icon: chrome.icon,
                  cover: chrome.cover,
                  fullWidth: chrome.fullWidth,
                  content: fresh.content,
                  savedContent: fresh.content,
                  diskHash: fresh.hash,
                  diskMtimeMs: fresh.mtime_ms,
                  isDirty: false,
                  isSaving: false,
                  saveError: null,
                  conflict: null,
                  deletedOnDisk: false,
                };
              });
              const nextFavorites = state.favorites.map((fav) =>
                fav.toLowerCase() === fromLower ? finalRel : fav,
              );
              return {
                openTabs: nextTabs,
                favorites: nextFavorites,
                lastFsSyncAt: Date.now(),
              };
            });
          } catch {
            // Fall through to normal path check if destination cannot be read
          }
        }
      }

      // 2. Close clean deleted tabs or flag dirty deleted tabs
      const deletedLowerSet = new Set(
        deletedPaths.map((p) => normalizeVaultPath(p).toLowerCase()).filter(Boolean),
      );
      for (const delLower of deletedLowerSet) {
        const tab = get().openTabs.find((t) => t.relPath.toLowerCase() === delLower);
        if (!tab) {
          continue;
        }
        clearTimerForTab(tab.id);
        if (!tab.isDirty && tab.conflict === null && !tab.deletedOnDisk) {
          await get().closeTab(tab.id);
        } else {
          set((state) => ({
            openTabs: state.openTabs.map((t) =>
              t.id === tab.id ? { ...t, deletedOnDisk: true } : t,
            ),
          }));
        }
      }

      // 3. Reload clean open tabs for all other affected paths; halt autosave & flag conflict on dirty tabs
      const movedTargetLower = movedFromTo
        ? normalizeVaultPath(movedFromTo.toRel).toLowerCase()
        : null;
      const uniqueAffected = Array.from(
        new Set(affectedPaths.map((p) => normalizeVaultPath(p)).filter(Boolean)),
      );
      for (const relPath of uniqueAffected) {
        const lower = relPath.toLowerCase();
        if (deletedLowerSet.has(lower) || lower === movedTargetLower) {
          continue;
        }
        const tab = get().openTabs.find((t) => t.relPath.toLowerCase() === lower);
        if (!tab) {
          continue;
        }
        if (tab.conflict || tab.deletedOnDisk) {
          clearTimerForTab(tab.id);
          continue;
        }
        if (tab.isDirty) {
          clearTimerForTab(tab.id);
          try {
            const diskNote = await readNoteFile(tab.relPath);
            if (diskNote.hash !== tab.diskHash) {
              set((state) => ({
                openTabs: state.openTabs.map((t) =>
                  t.id === tab.id
                    ? {
                        ...t,
                        conflict: {
                          diskContent: diskNote.content,
                          diskHash: diskNote.hash,
                          diskMtimeMs: diskNote.mtime_ms,
                          detectedAt: Date.now(),
                        },
                      }
                    : t,
                ),
              }));
            }
          } catch {
            set((state) => ({
              openTabs: state.openTabs.map((t) =>
                t.id === tab.id ? { ...t, deletedOnDisk: true } : t,
              ),
            }));
          }
          continue;
        }
        try {
          await get().reloadTabFromDisk(tab.id);
        } catch {
          // If file was removed (e.g. reverting create_note), close the clean open tab
          await get().closeTab(tab.id);
        }
      }

      if (get().vaultPath) {
        await Promise.all([get().refreshTree(), get().refreshNotesCatalog()]);
      }
    },

    resetStore: () => {
      clearAllTimers();
      tabSequence = 0;
      set(createInitialDataState());
    },
  };
});
