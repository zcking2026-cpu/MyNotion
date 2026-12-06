import { create } from "zustand";
import { clearExternalMediaCache } from "../components/editor/extensions";
import type { NoteSummary } from "../components/editor/types";
import { parseFrontmatter, patchFrontmatter } from "../lib/markdown";
import {
  buildPageTree,
  isDescendantPath,
  isReservedAssetsChildDir,
  type PageTreeNode,
  sanitizePageSlug,
} from "../lib/pageTree";
import { useEditorStore } from "./editorStore";
import { useInNoteAiStore } from "./inNoteAiStore";
import {
  applyMoveNote,
  closeExternalMarkdown,
  closeVaultBackend,
  createFolder as apiCreateFolder,
  createNoteFile as apiCreateNoteFile,
  createStarterVault as apiCreateStarterVault,
  deleteVaultEntry as apiDeleteVaultEntry,
  type ExternalMarkdownFile,
  type ExternalWatchEvent,
  getGlobalSetting,
  getRecentVaults,
  importExternalMarkdownToVault,
  type ImportedExternalNote,
  isTauriRuntime,
  listVaultPromotionCandidates,
  listVaultTree,
  type MarkdownOpenTarget,
  movePageSubtree,
  type NoteFileContent,
  openVault as apiOpenVault,
  patchNoteFrontmatter as apiPatchNoteFrontmatter,
  planMoveNote,
  readExternalMarkdown,
  readNoteFile,
  type RecentVault,
  saveNoteVersion,
  searchNotes,
  setGlobalSetting,
  type VaultInfo,
  type VaultPromotionList,
  type VaultTreeNode,
  type VaultWatchEvent,
  writeExternalMarkdown,
  type WriteReceipt,
  writeNoteFile,
} from "../lib/tauri";

export const AUTOSAVE_DEBOUNCE_MS = 800;
export const MAX_NAV_HISTORY = 100;
const UNTITLED_STEM_RE = /^Untitled(?:-\d+)?$/i;

export type FolderViewMode = "documents" | "table" | "kanban";

export type NavEntry =
  | {
      kind: "note";
      relPath: string;
      anchorBlockId?: string;
      anchorSnippet?: string;
    }
  | { kind: "external"; externalId: string }
  | { kind: "virtual_note"; childDirRel: string; title: string }
  | { kind: "folder_view"; folderRel: string; mode: "table" | "kanban" }
  | { kind: "ai_hub"; sessionId?: string | null }
  | { kind: "in_note_ai_chat"; relPath: string; chatId: string };

export interface TabConflict {
  diskContent: string;
  diskHash: string;
  diskMtimeMs: number;
  detectedAt: number;
}

export type TabSourceKind = "vault" | "external";

export interface OpenNoteTab {
  id: string;
  sourceKind?: TabSourceKind;
  externalId?: string | null;
  externalPath?: string | null;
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
  contentRevision?: number;
  restoreUnavailableReason?: string | null;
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
  vaultGeneration: number;
  blockedVaultPaths: Record<string, string>;
  externalOwnershipVerified: boolean;
  vaultTransitioning: boolean;
  promotedExternalRedirects: Record<
    string,
    { vaultGeneration: number; relPath: string }
  >;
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
  navBackStack: NavEntry[];
  navForwardStack: NavEntry[];
  navCurrent: NavEntry | null;
  aiHubOpen: boolean;
  pendingAiHubSessionId: string | null;
  pendingInNoteChatRestore: {
    chatId: string;
    relPath: string;
    nonce: number;
  } | null;
  pendingAnchorHighlight: {
    relPath: string;
    blockId: string;
    snippet?: string;
    nonce: number;
  } | null;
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
    options?: {
      pane?: "primary" | "split";
      forceNewTab?: boolean;
      allowNonEvictingOnBlock?: boolean;
      expectedVaultHash?: string | null;
      fallbackExternalId?: string | null;
      preserveFallbackOnError?: boolean;
    },
  ) => Promise<OpenNoteTab | null>;
  openMarkdownTargets: (
    targets: MarkdownOpenTarget[],
    options?: { requestId?: number; pane?: "primary" | "split" },
  ) => Promise<OpenNoteTab[]>;
  openExternalById: (
    externalId: string,
    options?: {
      pane?: "primary" | "split";
      allowNonEvictingOnBlock?: boolean;
    },
  ) => Promise<OpenNoteTab | null>;
  openVirtualParentTab: (
    childDirRel: string,
    title: string,
    options?: { pane?: "primary" | "split"; forceNewTab?: boolean },
  ) => Promise<OpenNoteTab>;
  setActiveTab: (tabIdOrPath: string, pane?: "primary" | "split") => Promise<void>;
  setFocusedPane: (pane: "primary" | "split") => void;
  closeTab: (
    tabIdOrPath: string,
    options?: { forceDiscard?: boolean },
  ) => Promise<boolean>;
  collapseTabsToActive: () => Promise<{ keptBlockedCount: number }>;
  toggleSplitPane: (tabIdOrPath?: string) => void;
  navigateBack: () => Promise<boolean>;
  navigateForward: () => Promise<boolean>;

  markTabDirty: (tabIdOrPath: string, nextContent: string) => void;
  flushSave: (tabIdOrPath?: string) => Promise<boolean>;
  flushSaveForWindowClose: () => Promise<boolean>;
  reloadTabFromDisk: (tabIdOrPath: string) => Promise<void>;
  applyRestoredNote: (tabIdOrPath: string, restored: NoteFileContent) => void;
  resolveConflictKeepMine: (tabIdOrPath: string) => Promise<void>;
  restoreDeletedTab: (tabIdOrPath: string) => Promise<boolean>;
  handleExternalFsEvent: (event: VaultWatchEvent) => Promise<void>;
  handleExternalFileEvent: (event: ExternalWatchEvent) => Promise<void>;
  importExternalTabToVault: (
    tabIdOrPath: string,
    targetFolderRel?: string,
  ) => Promise<ImportedExternalNote | null>;

  createNote: (dirRel: string, title: string, initialContent?: string) => Promise<OpenNoteTab | null>;
  createDatabaseNote: (dirRel: string, title: string, initialContent: string) => Promise<NoteFileContent>;
  patchNoteProperties: (relPath: string, updates: Record<string, unknown>) => Promise<WriteReceipt>;
  createFolder: (relPath: string) => Promise<string>;
  deleteEntry: (relPath: string) => Promise<void>;
  renameOrMoveEntry: (fromRel: string, toRel: string) => Promise<MoveEntryResult>;
  moveOrRenamePageNode: (
    node: PageTreeNode,
    params: { targetParentDirRel?: string; newTitle?: string; targetSlug?: string },
  ) => Promise<MoveEntryResult>;
  syncUntitledFilename: (tabId: string, desiredTitle: string) => Promise<MoveEntryResult>;
  deletePageNode: (node: PageTreeNode) => Promise<void>;
  toggleFavorite: (relPath: string) => Promise<void>;

  setFolderViewMode: (folderRel: string, mode: FolderViewMode) => void;
  syncFolderViewMode: (folderRel: string, mode: "table" | "kanban") => void;
  openFolderView: (folderRel: string, mode?: FolderViewMode) => void;
  closeFolderView: () => void;

  openAiHub: (
    sessionId?: string | null,
    options?: { syncActivator?: boolean },
  ) => void;
  closeAiHub: () => void;
  clearPendingAiHubSessionId: () => void;
  jumpToNoteAnchorFromDiscuss: (params: {
    relPath: string;
    tabId: string;
    pane: "primary" | "split";
    chatId: string;
    anchorBlockId: string;
    anchorSnippet: string;
  }) => void;
  clearPendingInNoteChatRestore: () => void;
  clearPendingAnchorHighlight: () => void;

  inspectAffectedOpenTabs: (paths: string[]) => AffectedTabStatus[];
  prepareTabsForAiMutation: (
    paths: string[],
    options?: { flushAllDirty?: boolean },
  ) => Promise<PrepareTabsResult>;
  syncAfterAiMutation: (options: SyncAfterAiMutationOptions) => Promise<void>;

  resetStore: () => void;
}

interface ActiveMoveFlight {
  tabIds: Set<string>;
  pathsLower: Set<string>;
  dirPrefixLower: string | null;
  promise: Promise<void>;
  resolve: () => void;
}

const autosaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
const inFlightSaves = new Map<string, Promise<boolean>>();
const inFlightOpens = new Map<string, Promise<OpenNoteTab | null>>();
const inFlightExternalOpens = new Map<string, Promise<OpenNoteTab | null>>();
const processedOpenRequestIds = new Set<number>();
const inFlightOpenRequests = new Map<number, Promise<OpenNoteTab[]>>();
const completedTargetsByRequestId = new Map<number, Set<number>>();
let openRequestEpoch = 0;
const inFlightUntitledSyncs = new Map<string, Promise<MoveEntryResult>>();
const deletedTabIds = new Set<string>();
const activeMoveFlights: ActiveMoveFlight[] = [];
let navStepQueue: Promise<unknown> = Promise.resolve();
let navEpoch = 0;
let navRestoreDepth = 0;
let tabSequence = 0;
let navSignalNonce = 0;
let vaultTransitionCount = 0;

type AiHubSessionActivator = (sessionId: string) => void;
let aiHubSessionActivator: AiHubSessionActivator | null = null;

export function registerAiHubSessionActivator(
  activator: AiHubSessionActivator | null,
): void {
  aiHubSessionActivator = activator;
}

function findInFlightMoveForTab(
  tabId: string,
  relPath: string,
): Promise<void> | null {
  const normLower = normalizeVaultPath(relPath).toLowerCase();
  for (const flight of activeMoveFlights) {
    if (
      flight.tabIds.has(tabId) ||
      flight.pathsLower.has(normLower) ||
      (flight.dirPrefixLower !== null &&
        normLower.startsWith(flight.dirPrefixLower))
    ) {
      return flight.promise;
    }
  }
  return null;
}

function registerMoveFlight(
  tabIds: Set<string>,
  pathsLower: Set<string>,
  dirPrefixLower: string | null,
): ActiveMoveFlight {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  const flight: ActiveMoveFlight = {
    tabIds,
    pathsLower,
    dirPrefixLower,
    promise,
    resolve,
  };
  activeMoveFlights.push(flight);
  return flight;
}

function finishMoveFlight(flight: ActiveMoveFlight): void {
  const idx = activeMoveFlights.indexOf(flight);
  if (idx !== -1) {
    activeMoveFlights.splice(idx, 1);
  }
  flight.resolve();
}

function isAutoSaveBlocked(tab: OpenNoteTab): boolean {
  return (
    tab.conflict !== null ||
    tab.deletedOnDisk ||
    Boolean(tab.restoreUnavailableReason)
  );
}

function isTabBlockingClose(tab: OpenNoteTab): boolean {
  return (
    tab.isDirty ||
    tab.isSaving ||
    tab.conflict !== null ||
    tab.deletedOnDisk ||
    tab.saveError !== null ||
    Boolean(tab.restoreUnavailableReason)
  );
}

function isExternalTab(tab: OpenNoteTab | null | undefined): boolean {
  return tab?.sourceKind === "external";
}

function clearTimerForTab(tabId: string): void {
  const existing = autosaveTimers.get(tabId);
  if (existing !== undefined) {
    clearTimeout(existing);
    autosaveTimers.delete(tabId);
  }
}

function clearVaultScopedTimers(vaultTabIds: Set<string>): void {
  for (const tabId of vaultTabIds) {
    clearTimerForTab(tabId);
    inFlightSaves.delete(tabId);
    inFlightUntitledSyncs.delete(tabId);
  }
  inFlightOpens.clear();
  deletedTabIds.clear();
  while (activeMoveFlights.length > 0) {
    const flight = activeMoveFlights.pop();
    flight?.resolve();
  }
  navEpoch += 1;
  navStepQueue = Promise.resolve();
  navRestoreDepth = 0;
}

function clearAllTimers(): void {
  for (const timer of autosaveTimers.values()) {
    clearTimeout(timer);
  }
  autosaveTimers.clear();
  inFlightSaves.clear();
  inFlightOpens.clear();
  inFlightExternalOpens.clear();
  processedOpenRequestIds.clear();
  inFlightOpenRequests.clear();
  completedTargetsByRequestId.clear();
  openRequestEpoch += 1;
  inFlightUntitledSyncs.clear();
  deletedTabIds.clear();
  while (activeMoveFlights.length > 0) {
    const flight = activeMoveFlights.pop();
    flight?.resolve();
  }
  navEpoch += 1;
  navStepQueue = Promise.resolve();
  navRestoreDepth = 0;
  vaultTransitionCount = 0;
}

export function normalizeVaultPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

export function noteStemFromPath(relPath: string): string {
  const norm = normalizeVaultPath(relPath);
  const fileName = norm.split("/").pop() ?? norm;
  return fileName.replace(/\.(?:md|markdown)$/i, "");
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
  const byExtId = tabs.findIndex(
    (t) => t.sourceKind === "external" && t.externalId === tabIdOrPath,
  );
  if (byExtId !== -1) {
    return byExtId;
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
    if (tab.isVirtual || tab.sourceKind === "external") {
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

function normalizeNavEntry(entry: NavEntry): NavEntry {
  if (entry.kind === "note") {
    const normalized: Extract<NavEntry, { kind: "note" }> = {
      kind: "note",
      relPath: normalizeVaultPath(entry.relPath),
    };
    if (entry.anchorBlockId !== undefined) {
      normalized.anchorBlockId = entry.anchorBlockId;
    }
    if (entry.anchorSnippet !== undefined) {
      normalized.anchorSnippet = entry.anchorSnippet;
    }
    return normalized;
  }
  if (entry.kind === "external") {
    return { kind: "external", externalId: entry.externalId };
  }
  if (entry.kind === "virtual_note") {
    return {
      kind: "virtual_note",
      childDirRel: normalizeVaultPath(entry.childDirRel).replace(/\.md$/i, ""),
      title: entry.title,
    };
  }
  if (entry.kind === "folder_view") {
    return {
      kind: "folder_view",
      folderRel: normalizeVaultPath(entry.folderRel),
      mode: entry.mode,
    };
  }
  if (entry.kind === "ai_hub") {
    return {
      kind: "ai_hub",
      sessionId: entry.sessionId ?? null,
    };
  }
  return {
    kind: "in_note_ai_chat",
    relPath: normalizeVaultPath(entry.relPath),
    chatId: entry.chatId,
  };
}

function navEntryEquals(a: NavEntry | null, b: NavEntry | null): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b || a.kind !== b.kind) {
    return false;
  }
  if (a.kind === "note" && b.kind === "note") {
    return (
      normalizeVaultPath(a.relPath).toLowerCase() ===
        normalizeVaultPath(b.relPath).toLowerCase() &&
      (a.anchorBlockId ?? "") === (b.anchorBlockId ?? "")
    );
  }
  if (a.kind === "external" && b.kind === "external") {
    return a.externalId === b.externalId;
  }
  if (a.kind === "virtual_note" && b.kind === "virtual_note") {
    return (
      normalizeVaultPath(a.childDirRel).replace(/\.md$/i, "").toLowerCase() ===
      normalizeVaultPath(b.childDirRel).replace(/\.md$/i, "").toLowerCase()
    );
  }
  if (a.kind === "folder_view" && b.kind === "folder_view") {
    return (
      normalizeVaultPath(a.folderRel).toLowerCase() ===
        normalizeVaultPath(b.folderRel).toLowerCase() && a.mode === b.mode
    );
  }
  if (a.kind === "ai_hub" && b.kind === "ai_hub") {
    return (a.sessionId ?? null) === (b.sessionId ?? null);
  }
  if (a.kind === "in_note_ai_chat" && b.kind === "in_note_ai_chat") {
    return (
      a.chatId === b.chatId &&
      normalizeVaultPath(a.relPath).toLowerCase() ===
        normalizeVaultPath(b.relPath).toLowerCase()
    );
  }
  return false;
}

function remapNavEntryPath(
  entry: NavEntry,
  remapPath: (relPath: string) => string,
  options?: {
    remapVirtual?: (
      entry: Extract<NavEntry, { kind: "virtual_note" }>,
    ) => NavEntry;
    remapFolder?: (folderRel: string) => string;
  },
): NavEntry {
  if (entry.kind === "note") {
    const normRel = normalizeVaultPath(entry.relPath);
    const nextRel = normalizeVaultPath(remapPath(normRel));
    if (!nextRel || nextRel === normRel) {
      return entry;
    }
    return normalizeNavEntry({ ...entry, relPath: nextRel });
  }
  if (entry.kind === "in_note_ai_chat") {
    const normRel = normalizeVaultPath(entry.relPath);
    const nextRel = normalizeVaultPath(remapPath(normRel));
    if (!nextRel || nextRel === normRel) {
      return entry;
    }
    return { ...entry, relPath: nextRel };
  }
  if (entry.kind === "external") {
    return { kind: "external", externalId: entry.externalId };
  }
  if (entry.kind === "virtual_note") {
    return options?.remapVirtual ? options.remapVirtual(entry) : entry;
  }
  if (entry.kind === "folder_view") {
    if (!options?.remapFolder) {
      return entry;
    }
    const normFolder = normalizeVaultPath(entry.folderRel);
    const nextFolder = normalizeVaultPath(options.remapFolder(normFolder));
    return nextFolder !== normFolder
      ? { ...entry, folderRel: nextFolder }
      : entry;
  }
  return entry;
}

function isNavEntryDeleted(
  entry: NavEntry,
  isDeletedPath: (path: string) => boolean,
): boolean {
  if (entry.kind === "note" || entry.kind === "in_note_ai_chat") {
    return isDeletedPath(entry.relPath);
  }
  if (entry.kind === "virtual_note") {
    return (
      isDeletedPath(entry.childDirRel) ||
      isDeletedPath(`${entry.childDirRel}.md`)
    );
  }
  if (entry.kind === "ai_hub" || entry.kind === "external") {
    return false;
  }
  return isDeletedPath(entry.folderRel);
}

function pruneNavEntriesForDeletedPath(
  entries: NavEntry[],
  isDeletedPath: (path: string) => boolean,
  excludeTail?: NavEntry | null,
): NavEntry[] {
  return collapseNavStack(
    entries.filter((e) => !isNavEntryDeleted(e, isDeletedPath)),
    excludeTail,
  );
}

function entryForTab(tab: OpenNoteTab): NavEntry {
  if (tab.sourceKind === "external" && tab.externalId) {
    return { kind: "external", externalId: tab.externalId };
  }
  const normRel = normalizeVaultPath(tab.relPath);
  if (tab.isVirtual) {
    return {
      kind: "virtual_note",
      childDirRel: normRel.replace(/\.md$/i, ""),
      title: tab.title,
    };
  }
  return { kind: "note", relPath: normRel };
}

function remapExternalNavEntryToVaultNote(
  entry: NavEntry,
  externalId: string,
  relPath: string,
): NavEntry {
  const nextRel = normalizeVaultPath(relPath);
  if (entry.kind === "external" && entry.externalId === externalId) {
    return { kind: "note", relPath: nextRel };
  }
  const extRelLower = `external:${externalId}`.toLowerCase();
  if (
    (entry.kind === "note" || entry.kind === "in_note_ai_chat") &&
    normalizeVaultPath(entry.relPath).toLowerCase() === extRelLower
  ) {
    return normalizeNavEntry({ ...entry, relPath: nextRel });
  }
  return entry;
}

function collapseNavStack(
  entries: NavEntry[],
  excludeTail?: NavEntry | null,
): NavEntry[] {
  const collapsed: NavEntry[] = [];
  for (const raw of entries) {
    const entry = normalizeNavEntry(raw);
    if (
      collapsed.length === 0 ||
      !navEntryEquals(collapsed[collapsed.length - 1], entry)
    ) {
      collapsed.push(entry);
    }
  }
  while (
    excludeTail &&
    collapsed.length > 0 &&
    navEntryEquals(collapsed[collapsed.length - 1], excludeTail)
  ) {
    collapsed.pop();
  }
  return collapsed.slice(-MAX_NAV_HISTORY);
}

function pruneDeletedNavState(
  state: {
    navBackStack: NavEntry[];
    navForwardStack: NavEntry[];
    navCurrent: NavEntry | null;
    pendingInNoteChatRestore: {
      chatId: string;
      relPath: string;
      nonce: number;
    } | null;
    pendingAnchorHighlight: {
      relPath: string;
      blockId: string;
      snippet?: string;
      nonce: number;
    } | null;
  },
  nextTabs: OpenNoteTab[],
  nextActive: string | null,
  nextSplit: string | null,
  nextFocused: "primary" | "split",
  nextActiveFolderView: { folderRel: string; mode: FolderViewMode } | null,
  isDeletedPath: (path: string) => boolean,
): {
  navBackStack: NavEntry[];
  navForwardStack: NavEntry[];
  navCurrent: NavEntry | null;
  pendingInNoteChatRestore: {
    chatId: string;
    relPath: string;
    nonce: number;
  } | null;
  pendingAnchorHighlight: {
    relPath: string;
    blockId: string;
    snippet?: string;
    nonce: number;
  } | null;
} {
  let nextNavCurrent = state.navCurrent;
  if (nextNavCurrent && isNavEntryDeleted(nextNavCurrent, isDeletedPath)) {
    const nextFgId =
      nextFocused === "split" && nextSplit ? nextSplit : nextActive;
    const nextFgTab = nextFgId
      ? nextTabs.find((t) => t.id === nextFgId)
      : undefined;
    nextNavCurrent =
      nextActiveFolderView && nextActiveFolderView.mode !== "documents"
        ? {
            kind: "folder_view",
            folderRel: nextActiveFolderView.folderRel,
            mode: nextActiveFolderView.mode,
          }
        : nextFgTab
          ? entryForTab(nextFgTab)
          : null;
  }

  return {
    navBackStack: pruneNavEntriesForDeletedPath(
      state.navBackStack,
      isDeletedPath,
      nextNavCurrent,
    ),
    navForwardStack: pruneNavEntriesForDeletedPath(
      state.navForwardStack,
      isDeletedPath,
      nextNavCurrent,
    ),
    navCurrent: nextNavCurrent,
    pendingInNoteChatRestore:
      state.pendingInNoteChatRestore &&
      isDeletedPath(state.pendingInNoteChatRestore.relPath)
        ? null
        : state.pendingInNoteChatRestore,
    pendingAnchorHighlight:
      state.pendingAnchorHighlight &&
      isDeletedPath(state.pendingAnchorHighlight.relPath)
        ? null
        : state.pendingAnchorHighlight,
  };
}

function findSiblingTreeChildren(
  nodes: VaultTreeNode[],
  parentDirRel: string,
): VaultTreeNode[] {
  const normParent = normalizeVaultPath(parentDirRel);
  if (!normParent) {
    return nodes;
  }
  const segments = normParent.split("/").filter(Boolean);
  let current = nodes;
  for (const seg of segments) {
    const segLower = seg.toLowerCase();
    const dirNode = current.find(
      (n) =>
        n.is_dir &&
        (n.name.toLowerCase() === segLower ||
          normalizeVaultPath(n.rel_path).split("/").pop()?.toLowerCase() ===
            segLower),
    );
    if (!dirNode) {
      return [];
    }
    current = dirNode.children ?? [];
  }
  return current;
}

function findPageNodeByNotePath(
  nodes: PageTreeNode[],
  noteRelPath: string,
): PageTreeNode | null {
  const targetLower = normalizeVaultPath(noteRelPath).toLowerCase();
  for (const node of nodes) {
    if (
      node.noteRelPath &&
      normalizeVaultPath(node.noteRelPath).toLowerCase() === targetLower
    ) {
      return node;
    }
    if (node.children.length > 0) {
      const nested = findPageNodeByNotePath(node.children, noteRelPath);
      if (nested) {
        return nested;
      }
    }
  }
  return null;
}

function createInitialDataState() {
  return {
    vaultPath: null as string | null,
    vaultHash: null as string | null,
    vaultAppDataDir: null as string | null,
    vaultGeneration: 0,
    blockedVaultPaths: {} as Record<string, string>,
    externalOwnershipVerified: true,
    vaultTransitioning: false,
    promotedExternalRedirects: {} as Record<
      string,
      { vaultGeneration: number; relPath: string }
    >,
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
    navBackStack: [] as NavEntry[],
    navForwardStack: [] as NavEntry[],
    navCurrent: null as NavEntry | null,
    aiHubOpen: false,
    pendingAiHubSessionId: null as string | null,
    pendingInNoteChatRestore: null as {
      chatId: string;
      relPath: string;
      nonce: number;
    } | null,
    pendingAnchorHighlight: null as {
      relPath: string;
      blockId: string;
      snippet?: string;
      nonce: number;
    } | null,
    isLoadingVault: false,
    vaultError: null as string | null,
    lastFsSyncAt: 0,
  };
}

export const useVaultStore = create<VaultState>((set, get) => {
  async function saveSingleTab(tabId: string): Promise<boolean> {
    let awaitedResult: boolean | null = null;
    while (true) {
      if (inFlightSaves.has(tabId)) {
        const existingFlight = inFlightSaves.get(tabId);
        if (existingFlight) {
          awaitedResult = await existingFlight;
          continue;
        }
      }
      const tabBeforeMoveCheck = get().openTabs.find((t) => t.id === tabId);
      if (tabBeforeMoveCheck) {
        const activeMove = findInFlightMoveForTab(
          tabBeforeMoveCheck.id,
          tabBeforeMoveCheck.relPath,
        );
        if (activeMove) {
          await activeMove;
          continue;
        }
      }
      break;
    }

    clearTimerForTab(tabId);
    const current = get().openTabs.find((t) => t.id === tabId);
    if (!current) {
      return awaitedResult === true;
    }
    if (isAutoSaveBlocked(current)) {
      return false;
    }
    if (!current.isDirty) {
      return current.saveError === null && awaitedResult !== false;
    }

    const contentToSave = current.content;
    const relPathToSave = current.relPath;
    const wasVirtual = Boolean(current.isVirtual);
    const isExt = isExternalTab(current);
    const externalId = current.externalId ?? null;
    const expectedHash = current.diskHash;
    let shouldReconcilePromotion = false;

    const matchesTargetTab = (t: OpenNoteTab): boolean =>
      isExt && externalId
        ? t.id === tabId && isExternalTab(t) && t.externalId === externalId
        : t.id === tabId && !isExternalTab(t);

    let savePromise!: Promise<boolean>;
    savePromise = (async () => {
      set((state) => ({
        openTabs: state.openTabs.map((t) =>
          matchesTargetTab(t) ? { ...t, isSaving: true, saveError: null } : t,
        ),
      }));

      try {
        if (isExt && externalId) {
          const outcome = await writeExternalMarkdown(
            externalId,
            contentToSave,
            { kind: "normal", expected_hash: expectedHash },
          );
          const now = Date.now();
          if (outcome.kind === "saved") {
            let applied = false;
            let needsFollowupFlush = false;
            set((state) => {
              const nextTabs = state.openTabs.map((t) => {
                if (!matchesTargetTab(t)) {
                  return t;
                }
                applied = true;
                const unchangedSinceWriteStart = t.content === contentToSave;
                const blockedMidFlight = isAutoSaveBlocked(t);
                if (!unchangedSinceWriteStart && !blockedMidFlight) {
                  needsFollowupFlush = true;
                }
                return {
                  ...t,
                  savedContent: blockedMidFlight ? t.savedContent : contentToSave,
                  diskHash: blockedMidFlight ? t.diskHash : outcome.hash,
                  diskMtimeMs: blockedMidFlight ? t.diskMtimeMs : outcome.mtime_ms,
                  isDirty: !unchangedSinceWriteStart || blockedMidFlight,
                  isSaving: false,
                  lastSavedAt: blockedMidFlight ? t.lastSavedAt : now,
                  saveError: null,
                  restoreUnavailableReason: blockedMidFlight
                    ? t.restoreUnavailableReason
                    : null,
                };
              });
              return applied ? { openTabs: nextTabs, lastFsSyncAt: now } : state;
            });

            if (applied && needsFollowupFlush) {
              scheduleAutosave(tabId);
            } else if (applied) {
              shouldReconcilePromotion = true;
            }
            return true;
          }

          clearTimerForTab(tabId);
          if (outcome.kind === "conflict") {
            set((state) => ({
              openTabs: state.openTabs.map((t) =>
                matchesTargetTab(t)
                  ? {
                      ...t,
                      isSaving: false,
                      isDirty: true,
                      deletedOnDisk: false,
                      conflict: {
                        diskContent: outcome.disk_content,
                        diskHash: outcome.disk_hash,
                        diskMtimeMs: outcome.disk_mtime_ms,
                        detectedAt: now,
                      },
                    }
                  : t,
              ),
            }));
            return false;
          }

          if (outcome.kind === "deleted_on_disk") {
            set((state) => ({
              openTabs: state.openTabs.map((t) =>
                matchesTargetTab(t)
                  ? {
                      ...t,
                      isSaving: false,
                      isDirty: true,
                      deletedOnDisk: true,
                      conflict: null,
                    }
                  : t,
              ),
            }));
            return false;
          }

          set((state) => ({
            openTabs: state.openTabs.map((t) =>
              matchesTargetTab(t)
                ? {
                    ...t,
                    isSaving: false,
                    isDirty: true,
                    restoreUnavailableReason: outcome.reason,
                    saveError: outcome.reason,
                  }
                : t,
            ),
          }));
          return false;
        }

        const receipt = await writeNoteFile(relPathToSave, contentToSave);
        const now = Date.now();
        let needsFollowupFlush = false;
        let materializedCleanly = false;

        set((state) => {
          const nextTabs = state.openTabs.map((t) => {
            if (!matchesTargetTab(t)) {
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
            matchesTargetTab(t) ? { ...t, isSaving: false, saveError: msg } : t,
          ),
        }));
        return false;
      } finally {
        if (inFlightSaves.get(tabId) === savePromise) {
          inFlightSaves.delete(tabId);
        }
      }
    })();

    inFlightSaves.set(tabId, savePromise);
    const saved = await savePromise;
    if (saved && shouldReconcilePromotion && isExt && externalId) {
      const live = get();
      const isBlockedCandidate = Object.values(live.blockedVaultPaths).includes(
        externalId,
      );
      if (isBlockedCandidate && live.vaultPath && live.vaultHash) {
        void reconcileVaultPromotions(live.vaultGeneration, live.vaultHash);
      }
    }
    return saved;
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

  async function discoverExternalVaultOwnership(
    expectedVaultHash: string,
  ): Promise<{
    ok: boolean;
    list: VaultPromotionList | null;
    blockedPaths: Record<string, string>;
  }> {
    try {
      const promoList = await listVaultPromotionCandidates();
      if (!promoList || !Array.isArray(promoList.candidates)) {
        return { ok: false, list: null, blockedPaths: {} };
      }
      const hasHashMismatch =
        (Boolean(promoList.vault_hash) &&
          promoList.vault_hash !== expectedVaultHash) ||
        (promoList.candidates.length > 0 &&
          promoList.vault_hash !== expectedVaultHash) ||
        (isTauriRuntime() && promoList.vault_hash !== expectedVaultHash);
      if (hasHashMismatch) {
        return { ok: false, list: null, blockedPaths: {} };
      }
      const blockedPaths: Record<string, string> = {};
      for (const candidate of promoList.candidates) {
        const normRel = normalizeVaultPath(candidate.rel_path);
        if (normRel && candidate.external_id) {
          blockedPaths[normRel.toLowerCase()] = candidate.external_id;
        }
      }
      return { ok: true, list: promoList, blockedPaths };
    } catch {
      return { ok: false, list: null, blockedPaths: {} };
    }
  }

  async function ensureExternalOwnershipVerified(
    expectedGeneration: number,
    expectedVaultHash: string,
  ): Promise<boolean> {
    const live = get();
    if (
      live.vaultGeneration !== expectedGeneration ||
      live.vaultHash !== expectedVaultHash
    ) {
      return false;
    }
    if (
      live.externalOwnershipVerified ||
      !live.openTabs.some((t) => isExternalTab(t))
    ) {
      if (!live.externalOwnershipVerified) {
        set((s) =>
          s.vaultGeneration === expectedGeneration &&
          s.vaultHash === expectedVaultHash
            ? { externalOwnershipVerified: true }
            : s,
        );
      }
      return true;
    }
    const discovery = await discoverExternalVaultOwnership(expectedVaultHash);
    const after = get();
    if (
      after.vaultGeneration !== expectedGeneration ||
      after.vaultHash !== expectedVaultHash
    ) {
      return false;
    }
    if (!discovery.ok) {
      return false;
    }
    const liveExtIds = new Set(
      after.openTabs
        .filter((t) => isExternalTab(t) && t.externalId)
        .map((t) => t.externalId!),
    );
    set((state) => {
      if (
        state.vaultGeneration !== expectedGeneration ||
        state.vaultHash !== expectedVaultHash
      ) {
        return state;
      }
      const mergedBlocked = { ...state.blockedVaultPaths };
      for (const [relLower, extId] of Object.entries(discovery.blockedPaths)) {
        if (liveExtIds.has(extId)) {
          mergedBlocked[relLower] = extId;
        }
      }
      return {
        blockedVaultPaths: mergedBlocked,
        externalOwnershipVerified: true,
      };
    });
    return true;
  }

  async function reconcileVaultPromotions(
    expectedGeneration: number,
    expectedVaultHash: string,
    prefetchedList?: VaultPromotionList | null,
  ): Promise<void> {
    const initial = get();
    if (
      initial.vaultGeneration !== expectedGeneration ||
      initial.vaultHash !== expectedVaultHash
    ) {
      return;
    }
    if (!initial.openTabs.some((t) => isExternalTab(t))) {
      if (!initial.externalOwnershipVerified) {
        set((s) =>
          s.vaultGeneration === expectedGeneration &&
          s.vaultHash === expectedVaultHash
            ? { externalOwnershipVerified: true }
            : s,
        );
      }
      return;
    }

    let promoList: VaultPromotionList;
    if (prefetchedList) {
      promoList = prefetchedList;
    } else {
      const discovery = await discoverExternalVaultOwnership(expectedVaultHash);
      if (
        get().vaultGeneration !== expectedGeneration ||
        get().vaultHash !== expectedVaultHash
      ) {
        return;
      }
      if (!discovery.ok || !discovery.list) {
        set((s) =>
          s.vaultGeneration === expectedGeneration &&
          s.vaultHash === expectedVaultHash
            ? { externalOwnershipVerified: false }
            : s,
        );
        return;
      }
      promoList = discovery.list;
      set((state) => {
        if (
          state.vaultGeneration !== expectedGeneration ||
          state.vaultHash !== expectedVaultHash
        ) {
          return state;
        }
        const liveExtIds = new Set(
          state.openTabs
            .filter((t) => isExternalTab(t) && t.externalId)
            .map((t) => t.externalId!),
        );
        const mergedBlocked = { ...state.blockedVaultPaths };
        for (const [relLower, extId] of Object.entries(discovery.blockedPaths)) {
          if (liveExtIds.has(extId)) {
            mergedBlocked[relLower] = extId;
          }
        }
        return {
          blockedVaultPaths: mergedBlocked,
          externalOwnershipVerified: true,
        };
      });
    }

    for (const candidate of promoList.candidates) {
      if (
        get().vaultGeneration !== expectedGeneration ||
        get().vaultHash !== expectedVaultHash
      ) {
        return;
      }
      const normRel = normalizeVaultPath(candidate.rel_path);
      if (!normRel) {
        continue;
      }
      const normLower = normRel.toLowerCase();
      const extTab = get().openTabs.find(
        (t) => isExternalTab(t) && t.externalId === candidate.external_id,
      );
      if (!extTab) {
        continue;
      }

      const isPromotable =
        !isTabBlockingClose(extTab) &&
        !extTab.isSaving &&
        !inFlightSaves.has(extTab.id);

      if (!isPromotable) {
        set((state) => ({
          blockedVaultPaths: {
            ...state.blockedVaultPaths,
            [normLower]: candidate.external_id,
          },
        }));
        continue;
      }

      const capturedRevision = extTab.contentRevision ?? 0;
      let diskNote: NoteFileContent;
      try {
        diskNote = await readNoteFile(normRel, expectedVaultHash);
      } catch {
        if (get().vaultGeneration === expectedGeneration) {
          set((state) => ({
            blockedVaultPaths: {
              ...state.blockedVaultPaths,
              [normLower]: candidate.external_id,
            },
          }));
        }
        continue;
      }

      const cleanRel = normalizeVaultPath(diskNote.rel_path || normRel);
      const chrome = extractNoteChrome(cleanRel, diskNote.content);
      let committed = false;

      set((state) => {
        if (
          state.vaultGeneration !== expectedGeneration ||
          state.vaultHash !== expectedVaultHash
        ) {
          return state;
        }
        const liveExt = state.openTabs.find(
          (t) =>
            t.id === extTab.id &&
            isExternalTab(t) &&
            t.externalId === candidate.external_id,
        );
        if (
          !liveExt ||
          (liveExt.contentRevision ?? 0) !== capturedRevision ||
          isTabBlockingClose(liveExt) ||
          liveExt.isSaving ||
          inFlightSaves.has(liveExt.id)
        ) {
          if (liveExt) {
            return {
              blockedVaultPaths: {
                ...state.blockedVaultPaths,
                [normLower]: candidate.external_id,
              },
            };
          }
          return state;
        }

        const existingVaultTab = state.openTabs.find(
          (t) =>
            !isExternalTab(t) &&
            t.relPath.toLowerCase() === cleanRel.toLowerCase(),
        );
        let nextTabs: OpenNoteTab[];
        let nextActive = state.activeTabId;
        let nextSplit = state.splitTabId;
        if (existingVaultTab) {
          nextTabs = state.openTabs.filter((t) => t.id !== liveExt.id);
          if (nextActive === liveExt.id) {
            nextActive = existingVaultTab.id;
          }
          if (nextSplit === liveExt.id) {
            nextSplit = existingVaultTab.id;
          }
        } else {
          nextTabs = state.openTabs.map((t) =>
            t.id === liveExt.id
              ? {
                  ...t,
                  sourceKind: "vault" as const,
                  externalId: null,
                  externalPath: null,
                  relPath: cleanRel,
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
                  restoreUnavailableReason: null,
                }
              : t,
          );
        }

        const nextBlocked = { ...state.blockedVaultPaths };
        delete nextBlocked[normLower];
        delete nextBlocked[cleanRel.toLowerCase()];

        const remapEntry = (entry: NavEntry) =>
          remapExternalNavEntryToVaultNote(entry, candidate.external_id, cleanRel);
        const nextNavCurrent = state.navCurrent
          ? remapEntry(state.navCurrent)
          : null;

        committed = true;
        clearTimerForTab(liveExt.id);
        return {
          openTabs: nextTabs,
          activeTabId: nextActive,
          splitTabId: nextSplit,
          blockedVaultPaths: nextBlocked,
          promotedExternalRedirects: {
            ...state.promotedExternalRedirects,
            [candidate.external_id]: {
              vaultGeneration: expectedGeneration,
              relPath: cleanRel,
            },
          },
          navCurrent: nextNavCurrent,
          navBackStack: collapseNavStack(
            state.navBackStack.map(remapEntry),
            nextNavCurrent,
          ),
          navForwardStack: collapseNavStack(
            state.navForwardStack.map(remapEntry),
            nextNavCurrent,
          ),
          notesCatalog: mergeNotesCatalog(
            state.tree,
            [],
            nextTabs,
            state.notesCatalog,
          ),
        };
      });

      if (committed) {
        useInNoteAiStore
          .getState()
          .renameNotePath(`external:${candidate.external_id}`, cleanRel);
        clearExternalMediaCache(candidate.external_id);
        void closeExternalMarkdown(candidate.external_id).catch(() => {});
      }
    }
  }

  async function activateLoadedVault(info: VaultInfo): Promise<VaultInfo> {
    const preDiscoveryState = get();
    const initialExternalIds = new Set(
      preDiscoveryState.openTabs
        .filter((t) => isExternalTab(t) && t.externalId)
        .map((t) => t.externalId!),
    );
    const hasLiveExternalBefore = preDiscoveryState.openTabs.some((t) =>
      isExternalTab(t),
    );

    let initialBlockedPaths: Record<string, string> = {};
    let ownershipVerified = !hasLiveExternalBefore;
    let prefetchedPromoList: VaultPromotionList | null = null;

    if (hasLiveExternalBefore) {
      const discovery = await discoverExternalVaultOwnership(info.vault_hash);
      if (discovery.ok && discovery.list) {
        initialBlockedPaths = discovery.blockedPaths;
        prefetchedPromoList = discovery.list;
        ownershipVerified = true;
      } else {
        ownershipVerified = false;
      }
    }

    const prevState = get();
    const vaultTabIds = new Set(
      prevState.openTabs.filter((t) => !isExternalTab(t)).map((t) => t.id),
    );
    clearVaultScopedTimers(vaultTabIds);
    useInNoteAiStore.getState().clearAll();

    const nextGeneration = prevState.vaultGeneration + 1;
    const preservedExternalTabs = prevState.openTabs.filter((t) =>
      isExternalTab(t),
    );
    const preservedExternalIds = new Set(
      preservedExternalTabs
        .map((t) => t.externalId)
        .filter((id): id is string => Boolean(id)),
    );
    let newExternalAppearedDuringDiscovery = false;
    for (const id of preservedExternalIds) {
      if (!initialExternalIds.has(id)) {
        newExternalAppearedDuringDiscovery = true;
        break;
      }
    }
    if (newExternalAppearedDuringDiscovery) {
      ownershipVerified = false;
      prefetchedPromoList = null;
    }
    const seededBlockedPaths: Record<string, string> = {};
    for (const [relLower, extId] of Object.entries(initialBlockedPaths)) {
      if (preservedExternalIds.has(extId)) {
        seededBlockedPaths[relLower] = extId;
      }
    }

    const prevActiveIsExternal = preservedExternalTabs.some(
      (t) => t.id === prevState.activeTabId,
    );
    const prevSplitIsExternal = preservedExternalTabs.some(
      (t) => t.id === prevState.splitTabId,
    );
    const nextActiveId = prevActiveIsExternal
      ? prevState.activeTabId
      : (preservedExternalTabs[0]?.id ?? null);
    const nextSplitId = prevSplitIsExternal ? prevState.splitTabId : null;
    const nextFocused = nextSplitId ? prevState.focusedPane : "primary";
    const nextFgTab = nextActiveId
      ? preservedExternalTabs.find((t) => t.id === nextActiveId)
      : undefined;

    set({
      vaultPath: info.root_path,
      vaultHash: info.vault_hash,
      vaultAppDataDir: info.app_data_dir,
      vaultGeneration: nextGeneration,
      blockedVaultPaths: seededBlockedPaths,
      externalOwnershipVerified: ownershipVerified,
      promotedExternalRedirects: {},
      openTabs: preservedExternalTabs,
      activeTabId: nextActiveId,
      splitTabId: nextSplitId,
      focusedPane: nextFocused,
      activeFolderView: null,
      folderViewModes: {},
      navBackStack: [],
      navForwardStack: [],
      navCurrent: nextFgTab ? entryForTab(nextFgTab) : null,
      aiHubOpen: false,
      pendingAiHubSessionId: null,
      pendingInNoteChatRestore: null,
      pendingAnchorHighlight: null,
      favorites: [],
      vaultError: null,
      isLoadingVault: false,
    });

    await Promise.all([
      get().refreshTree(),
      get().refreshNotesCatalog(),
      get().loadRecentVaults(),
    ]);

    if (get().vaultGeneration !== nextGeneration) {
      return info;
    }

    const favKey = favoritesSettingKey(info.vault_hash, info.root_path);
    if (favKey) {
      try {
        const rawFav = await getGlobalSetting(favKey);
        if (rawFav && get().vaultGeneration === nextGeneration) {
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

    const stateBeforeReconcile = get();
    const newExternalAfterRefresh = stateBeforeReconcile.openTabs.some(
      (t) =>
        isExternalTab(t) &&
        Boolean(t.externalId) &&
        !preservedExternalIds.has(t.externalId!),
    );
    await reconcileVaultPromotions(
      nextGeneration,
      info.vault_hash,
      !newExternalAfterRefresh &&
        stateBeforeReconcile.externalOwnershipVerified
        ? prefetchedPromoList
        : null,
    );

    if (get().vaultGeneration !== nextGeneration) {
      return info;
    }

    const liveAfterPromo = get();
    const liveActiveTab = liveAfterPromo.openTabs.find(
      (t) => t.id === liveAfterPromo.activeTabId,
    );
    const hasActiveUnresolvedExternal = Boolean(
      liveActiveTab &&
        isExternalTab(liveActiveTab) &&
        isTabBlockingClose(liveActiveTab),
    );
    const firstNote = flattenTreeNotePaths(liveAfterPromo.tree)[0];
    if (
      firstNote &&
      !hasActiveUnresolvedExternal &&
      (!liveActiveTab || isExternalTab(liveActiveTab))
    ) {
      await get().openNoteTab(firstNote);
    }

    return info;
  }

  function inspectLeavingTabForOpen(
    targetPane: "primary" | "split",
    normTargetRelPath: string,
    forceNewTab?: boolean,
    suppressBlockedToast?: boolean,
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
    const willEvictLeaving =
      singlePageReplace &&
      leaving.id !== otherPaneTabId &&
      !isExternalTab(leaving);
    if (willEvictLeaving && isAutoSaveBlocked(leaving)) {
      if (!suppressBlockedToast) {
        useEditorStore
          .getState()
          .showToast(
            `Resolve the conflict or deleted state in ${leaving.relPath} before switching pages.`,
            "warning",
          );
      }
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
    suppressBlockedToast?: boolean,
  ): Promise<OpenNoteTab | null> {
    const saved = await saveSingleTab(tabId);
    const latestState = get();
    const latestLeaving = latestState.openTabs.find((t) => t.id === tabId);
    const otherPaneTabId =
      targetPane === "split" ? latestState.activeTabId : latestState.splitTabId;
    const willEvictLeaving =
      singlePageReplace &&
      tabId !== otherPaneTabId &&
      !isExternalTab(latestLeaving);
    if (
      willEvictLeaving &&
      (!saved ||
        (latestLeaving &&
          (latestLeaving.isDirty || isAutoSaveBlocked(latestLeaving))))
    ) {
      if (!suppressBlockedToast) {
        const msg =
          latestLeaving?.saveError ??
          `Save or resolve changes in ${latestLeaving?.relPath ?? tabId} before switching pages.`;
        useEditorStore.getState().showToast(msg, "warning");
      }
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
            isExternalTab(t) ||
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
      aiHubOpen: false,
      ...(navRestoreDepth === 0
        ? {
            pendingInNoteChatRestore: null,
            pendingAnchorHighlight: null,
          }
        : {}),
      notesCatalog: mergeNotesCatalog(
        state.tree,
        [],
        nextTabs,
        state.notesCatalog,
      ),
    };
  }

  function recordNavEntry(entry: NavEntry): void {
    if (navRestoreDepth > 0) {
      return;
    }
    const nextEntry = normalizeNavEntry(entry);
    set((state) => {
      if (navEntryEquals(state.navCurrent, nextEntry)) {
        return state;
      }
      const nextBack = state.navCurrent
        ? collapseNavStack([...state.navBackStack, state.navCurrent], nextEntry)
        : state.navBackStack;
      return {
        navBackStack: nextBack,
        navForwardStack: [],
        navCurrent: nextEntry,
      };
    });
  }

  function recordActiveTabFallback(): void {
    if (navRestoreDepth > 0) {
      return;
    }
    const state = get();
    const targetId =
      state.focusedPane === "split" && state.splitTabId
        ? state.splitTabId
        : state.activeTabId;
    const activeTab = targetId
      ? state.openTabs.find((t) => t.id === targetId)
      : undefined;
    if (activeTab) {
      recordNavEntry(entryForTab(activeTab));
      return;
    }
    set((s) => {
      if (!s.navCurrent) {
        return s;
      }
      return {
        navBackStack: collapseNavStack([...s.navBackStack, s.navCurrent]),
        navForwardStack: [],
        navCurrent: null,
      };
    });
  }

  async function openNavTargetByRelPath(
    relPath: string,
    pane: "primary" | "split",
  ): Promise<{ tab: OpenNoteTab | null; missing: boolean }> {
    const normRel = normalizeVaultPath(relPath);
    if (normRel.startsWith("external:")) {
      const extId = normRel.slice("external:".length);
      const live = get();
      const redirect = live.promotedExternalRedirects[extId];
      if (redirect && redirect.vaultGeneration === live.vaultGeneration) {
        try {
          const opened = await get().openNoteTab(redirect.relPath, { pane });
          return { tab: opened, missing: false };
        } catch {
          return { tab: null, missing: true };
        }
      }
      const existingExt = live.openTabs.find(
        (t) => isExternalTab(t) && t.externalId === extId,
      );
      if (!existingExt) {
        return { tab: null, missing: true };
      }
      await get().setActiveTab(existingExt.id, pane);
      const after = get();
      const stillOpen =
        after.openTabs.find((t) => t.id === existingExt.id) ?? null;
      return { tab: stillOpen, missing: !stillOpen };
    }
    try {
      const opened = await get().openNoteTab(normRel, { pane });
      return { tab: opened, missing: false };
    } catch {
      return { tab: null, missing: true };
    }
  }

  async function activateNavEntry(
    entry: NavEntry,
    runEpoch: number,
  ): Promise<"ok" | "blocked" | "missing"> {
    if (runEpoch !== navEpoch) {
      return "blocked";
    }
    const stateBefore = get();
    const targetPane = stateBefore.focusedPane;

    if (entry.kind === "ai_hub") {
      const sessionId = entry.sessionId ?? null;
      set({
        aiHubOpen: true,
        pendingAiHubSessionId: sessionId,
        pendingInNoteChatRestore: null,
        pendingAnchorHighlight: null,
      });
      if (sessionId) {
        aiHubSessionActivator?.(sessionId);
      }
      return "ok";
    }

    if (entry.kind === "in_note_ai_chat") {
      const saved = useInNoteAiStore.getState().getSession(entry.chatId);
      if (!saved) {
        return "missing";
      }
      const paneToUse: "primary" | "split" =
        saved.pane === "split" && stateBefore.splitTabId
          ? "split"
          : targetPane;
      const res = await openNavTargetByRelPath(entry.relPath, paneToUse);
      if (res.missing) {
        useInNoteAiStore.getState().removeByNotePath(entry.relPath);
        return "missing";
      }
      if (!res.tab || runEpoch !== navEpoch) {
        return "blocked";
      }
      navSignalNonce += 1;
      set({
        aiHubOpen: false,
        pendingAnchorHighlight: null,
        pendingInNoteChatRestore: {
          chatId: entry.chatId,
          relPath: normalizeVaultPath(res.tab.relPath),
          nonce: navSignalNonce,
        },
      });
      return "ok";
    }

    if (entry.kind === "folder_view") {
      set({
        pendingInNoteChatRestore: null,
        pendingAnchorHighlight: null,
      });
      get().openFolderView(entry.folderRel, entry.mode);
      return "ok";
    }

    if (entry.kind === "external") {
      const stateLive = get();
      const redirect = stateLive.promotedExternalRedirects[entry.externalId];
      if (redirect && redirect.vaultGeneration === stateLive.vaultGeneration) {
        try {
          const opened = await get().openNoteTab(redirect.relPath, {
            pane: targetPane,
          });
          if (!opened || runEpoch !== navEpoch) {
            return "blocked";
          }
          set({
            pendingInNoteChatRestore: null,
            pendingAnchorHighlight: null,
          });
          return "ok";
        } catch {
          return "missing";
        }
      }
      const existingExt = stateLive.openTabs.find(
        (t) => isExternalTab(t) && t.externalId === entry.externalId,
      );
      if (!existingExt) {
        return "missing";
      }
      await get().setActiveTab(existingExt.id, targetPane);
      if (runEpoch !== navEpoch) {
        return "blocked";
      }
      set({
        pendingInNoteChatRestore: null,
        pendingAnchorHighlight: null,
      });
      return "ok";
    }

    if (entry.kind === "virtual_note") {
      const expectedRel = `${normalizeVaultPath(entry.childDirRel).replace(/\.md$/i, "")}.md`;
      const opened = await get().openVirtualParentTab(
        entry.childDirRel,
        entry.title,
        { pane: targetPane },
      );
      if (runEpoch !== navEpoch) {
        return "blocked";
      }
      const after = get();
      const activeId =
        targetPane === "split" ? after.splitTabId : after.activeTabId;
      const activeTab = after.openTabs.find((t) => t.id === activeId);
      if (
        after.activeFolderView !== null ||
        after.aiHubOpen ||
        !activeTab ||
        activeTab.id !== opened.id ||
        activeTab.relPath.toLowerCase() !== expectedRel.toLowerCase()
      ) {
        return "blocked";
      }
      set({
        pendingInNoteChatRestore: null,
        pendingAnchorHighlight: null,
      });
      return "ok";
    }

    const res = await openNavTargetByRelPath(entry.relPath, targetPane);
    if (res.missing) {
      return "missing";
    }
    if (!res.tab || runEpoch !== navEpoch) {
      return "blocked";
    }
    if (entry.anchorBlockId) {
      navSignalNonce += 1;
      set({
        aiHubOpen: false,
        pendingInNoteChatRestore: null,
        pendingAnchorHighlight: {
          relPath: normalizeVaultPath(res.tab.relPath),
          blockId: entry.anchorBlockId,
          snippet: entry.anchorSnippet,
          nonce: navSignalNonce,
        },
      });
    } else {
      set({
        pendingInNoteChatRestore: null,
        pendingAnchorHighlight: null,
      });
    }
    return "ok";
  }

  async function stepNavigation(
    direction: "back" | "forward",
    runEpoch: number,
  ): Promise<boolean> {
    if (runEpoch !== navEpoch) {
      return false;
    }
    const isBack = direction === "back";
    if ((isBack ? get().navBackStack : get().navForwardStack).length === 0) {
      return false;
    }

    navRestoreDepth += 1;
    try {
      while (true) {
        if (runEpoch !== navEpoch) {
          return false;
        }
        const liveState = get();
        const liveSource = isBack
          ? liveState.navBackStack
          : liveState.navForwardStack;
        if (liveSource.length === 0) {
          break;
        }

        const candidate = liveSource[liveSource.length - 1];
        if (
          liveState.navCurrent &&
          navEntryEquals(candidate, liveState.navCurrent)
        ) {
          set((s) => {
            const curSource = isBack ? s.navBackStack : s.navForwardStack;
            const popped =
              curSource.length > 0 &&
              navEntryEquals(curSource[curSource.length - 1], candidate)
                ? curSource.slice(0, -1)
                : curSource.filter((e) => !navEntryEquals(e, candidate));
            return isBack
              ? { navBackStack: collapseNavStack(popped, s.navCurrent) }
              : { navForwardStack: collapseNavStack(popped, s.navCurrent) };
          });
          continue;
        }

        const outcome = await activateNavEntry(candidate, runEpoch);
        if (runEpoch !== navEpoch) {
          return false;
        }
        if (outcome === "blocked") {
          return false;
        }
        if (outcome === "missing") {
          set((s) => {
            const curSource = isBack ? s.navBackStack : s.navForwardStack;
            const curOpposite = isBack ? s.navForwardStack : s.navBackStack;
            const nextSource = collapseNavStack(
              curSource.filter((e) => !navEntryEquals(e, candidate)),
              s.navCurrent,
            );
            const nextOpposite = collapseNavStack(
              curOpposite.filter((e) => !navEntryEquals(e, candidate)),
              s.navCurrent,
            );
            return isBack
              ? { navBackStack: nextSource, navForwardStack: nextOpposite }
              : { navForwardStack: nextSource, navBackStack: nextOpposite };
          });
          continue;
        }

        set((s) => {
          const liveTarget: NavEntry = (() => {
            if (
              candidate.kind === "folder_view" ||
              candidate.kind === "ai_hub"
            ) {
              return normalizeNavEntry(candidate);
            }
            const fgId =
              s.focusedPane === "split" && s.splitTabId
                ? s.splitTabId
                : s.activeTabId;
            const fgTab = fgId
              ? s.openTabs.find((t) => t.id === fgId)
              : undefined;
            if (
              candidate.kind === "in_note_ai_chat" ||
              (candidate.kind === "note" && candidate.anchorBlockId !== undefined)
            ) {
              return normalizeNavEntry({
                ...candidate,
                relPath: fgTab ? fgTab.relPath : candidate.relPath,
              });
            }
            return fgTab ? entryForTab(fgTab) : normalizeNavEntry(candidate);
          })();

          const curSource = isBack ? s.navBackStack : s.navForwardStack;
          const poppedSource =
            curSource.length > 0 &&
            (navEntryEquals(curSource[curSource.length - 1], candidate) ||
              navEntryEquals(curSource[curSource.length - 1], liveTarget))
              ? curSource.slice(0, -1)
              : curSource.filter(
                  (e) =>
                    !navEntryEquals(e, candidate) &&
                    !navEntryEquals(e, liveTarget),
                );
          const nextSource = collapseNavStack(poppedSource, liveTarget);

          const curOpposite = isBack ? s.navForwardStack : s.navBackStack;
          const nextOpposite =
            s.navCurrent && !navEntryEquals(s.navCurrent, liveTarget)
              ? collapseNavStack([...curOpposite, s.navCurrent], liveTarget)
              : collapseNavStack(curOpposite, liveTarget);

          return isBack
            ? {
                navBackStack: nextSource,
                navForwardStack: nextOpposite,
                navCurrent: liveTarget,
              }
            : {
                navForwardStack: nextSource,
                navBackStack: nextOpposite,
                navCurrent: liveTarget,
              };
        });
        return true;
      }

      useEditorStore
        .getState()
        .showToast(
          isBack
            ? "Previous page no longer exists"
            : "Next page no longer exists",
          "info",
        );
      return false;
    } finally {
      if (runEpoch === navEpoch) {
        navRestoreDepth = Math.max(0, navRestoreDepth - 1);
      }
    }
  }

  function enqueueNavigationStep(
    direction: "back" | "forward",
  ): Promise<boolean> {
    const runEpoch = navEpoch;
    const next = navStepQueue.then(
      () => stepNavigation(direction, runEpoch),
      () => stepNavigation(direction, runEpoch),
    );
    navStepQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function flushVaultTabsForSwitch(): Promise<boolean> {
    const dirtyVaultIds = get()
      .openTabs.filter(
        (t) => !isExternalTab(t) && t.isDirty && !isAutoSaveBlocked(t),
      )
      .map((t) => t.id);
    if (dirtyVaultIds.length === 0) {
      return !get().openTabs.some(
        (t) => !isExternalTab(t) && (t.conflict !== null || t.deletedOnDisk),
      );
    }
    const results = await Promise.all(dirtyVaultIds.map((id) => saveSingleTab(id)));
    return (
      results.every(Boolean) &&
      !get().openTabs.some(
        (t) => !isExternalTab(t) && (t.isDirty || t.conflict !== null || t.deletedOnDisk),
      )
    );
  }

  type LateStandaloneOwnershipResult =
    | { outcome: "vault_tab"; tab: OpenNoteTab }
    | { outcome: "standalone_allowed" }
    | { outcome: "failed"; reason: string };

  async function resolveLateStandaloneOwnership(
    externalId: string,
    targetPane: "primary" | "split",
    options?: {
      forceNewTab?: boolean;
      allowNonEvictingOnBlock?: boolean;
      preserveFallbackOnError?: boolean;
      fromOpenExternalById?: boolean;
      aliasExternalId?: string | null;
    },
  ): Promise<LateStandaloneOwnershipResult> {
    const forceNewTab = Boolean(options?.forceNewTab);
    const allowNonEvictingOnBlock = Boolean(options?.allowNonEvictingOnBlock);
    const preserveFallbackOnError = Boolean(options?.preserveFallbackOnError);
    const fromOpenExternalById = Boolean(options?.fromOpenExternalById);
    const aliasExternalId =
      options?.aliasExternalId && options.aliasExternalId !== externalId
        ? options.aliasExternalId
        : null;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = get();
      if (before.vaultPath === null || before.vaultHash === null) {
        return { outcome: "standalone_allowed" };
      }

      const activeVaultHash = before.vaultHash;
      const activeVaultGen = before.vaultGeneration;

      const liveRedirect =
        before.promotedExternalRedirects[externalId] ??
        (aliasExternalId
          ? before.promotedExternalRedirects[aliasExternalId]
          : undefined);
      if (liveRedirect && liveRedirect.vaultGeneration === activeVaultGen) {
        try {
          const redirectedTab = await get().openNoteTab(liveRedirect.relPath, {
            pane: targetPane,
            forceNewTab: true,
            allowNonEvictingOnBlock,
            expectedVaultHash: activeVaultHash,
            fallbackExternalId: fromOpenExternalById ? null : externalId,
            preserveFallbackOnError,
          });
          if (redirectedTab) {
            if (fromOpenExternalById && !isExternalTab(redirectedTab)) {
              clearExternalMediaCache(externalId);
              void closeExternalMarkdown(externalId).catch(() => {});
            }
            return { outcome: "vault_tab", tab: redirectedTab };
          }
        } catch (err) {
          const afterErr = get();
          if (
            afterErr.vaultGeneration !== activeVaultGen ||
            afterErr.vaultHash !== activeVaultHash
          ) {
            continue;
          }
          return {
            outcome: "failed",
            reason: err instanceof Error ? err.message : String(err),
          };
        }
        const afterNull = get();
        if (
          afterNull.vaultGeneration !== activeVaultGen ||
          afterNull.vaultHash !== activeVaultHash
        ) {
          continue;
        }
        return {
          outcome: "failed",
          reason: `Unable to open ${liveRedirect.relPath}.`,
        };
      }

      const discovery = await discoverExternalVaultOwnership(activeVaultHash);
      const after = get();

      if (after.vaultPath === null || after.vaultHash === null) {
        return { outcome: "standalone_allowed" };
      }

      if (
        after.vaultGeneration !== activeVaultGen ||
        after.vaultHash !== activeVaultHash
      ) {
        continue;
      }

      if (!discovery.ok || !discovery.list) {
        return {
          outcome: "failed",
          reason: `Cannot open standalone file ${externalId}: unable to verify Vault ownership.`,
        };
      }

      const matchedCandidate =
        discovery.list.vault_hash === activeVaultHash
          ? discovery.list.candidates.find((c) => c.external_id === externalId)
          : undefined;

      if (!matchedCandidate) {
        return { outcome: "standalone_allowed" };
      }

      const normRel = normalizeVaultPath(matchedCandidate.rel_path);
      if (!normRel) {
        return {
          outcome: "failed",
          reason: `Cannot open standalone file ${externalId}: invalid Vault path.`,
        };
      }

      let focusedVaultTab: OpenNoteTab | null = null;
      set((state) => {
        if (
          state.vaultGeneration !== activeVaultGen ||
          state.vaultHash !== activeVaultHash
        ) {
          return state;
        }
        const existingVaultTab = state.openTabs.find(
          (t) =>
            !isExternalTab(t) &&
            t.relPath.toLowerCase() === normRel.toLowerCase(),
        );
        if (!existingVaultTab) {
          return state;
        }
        focusedVaultTab = existingVaultTab;
        return {
          ...buildOpenedTabPatch(state, existingVaultTab, targetPane, true),
          promotedExternalRedirects: {
            ...state.promotedExternalRedirects,
            [externalId]: {
              vaultGeneration: activeVaultGen,
              relPath: existingVaultTab.relPath,
            },
            ...(aliasExternalId
              ? {
                  [aliasExternalId]: {
                    vaultGeneration: activeVaultGen,
                    relPath: existingVaultTab.relPath,
                  },
                }
              : {}),
          },
        };
      });

      if (focusedVaultTab) {
        recordNavEntry(entryForTab(focusedVaultTab));
        clearExternalMediaCache(externalId);
        void closeExternalMarkdown(externalId).catch(() => {});
        return { outcome: "vault_tab", tab: focusedVaultTab };
      }

      const stateBeforeOpenNote = get();
      if (
        stateBeforeOpenNote.vaultGeneration !== activeVaultGen ||
        stateBeforeOpenNote.vaultHash !== activeVaultHash
      ) {
        continue;
      }

      try {
        const openedTab = await get().openNoteTab(normRel, {
          pane: targetPane,
          forceNewTab,
          allowNonEvictingOnBlock,
          expectedVaultHash: activeVaultHash,
          fallbackExternalId: fromOpenExternalById ? null : externalId,
          preserveFallbackOnError,
        });
        if (openedTab) {
          if (!isExternalTab(openedTab)) {
            set((state) => {
              if (
                state.vaultGeneration !== activeVaultGen ||
                state.vaultHash !== activeVaultHash
              ) {
                return state;
              }
              return {
                promotedExternalRedirects: {
                  ...state.promotedExternalRedirects,
                  [externalId]: {
                    vaultGeneration: activeVaultGen,
                    relPath: openedTab.relPath,
                  },
                  ...(aliasExternalId
                    ? {
                        [aliasExternalId]: {
                          vaultGeneration: activeVaultGen,
                          relPath: openedTab.relPath,
                        },
                      }
                    : {}),
                },
              };
            });
            clearExternalMediaCache(externalId);
            if (fromOpenExternalById) {
              void closeExternalMarkdown(externalId).catch(() => {});
            }
          } else if (
            fromOpenExternalById &&
            openedTab.externalId !== externalId
          ) {
            clearExternalMediaCache(externalId);
            void closeExternalMarkdown(externalId).catch(() => {});
          }
          return { outcome: "vault_tab", tab: openedTab };
        }
      } catch (err) {
        const afterErr = get();
        const msg = err instanceof Error ? err.message : String(err);
        if (
          fromOpenExternalById &&
          (msg.includes("VaultMismatch") ||
            msg.includes("no vault is currently open") ||
            afterErr.vaultGeneration !== activeVaultGen ||
            afterErr.vaultHash !== activeVaultHash)
        ) {
          continue;
        }
        return {
          outcome: "failed",
          reason: msg,
        };
      }

      const afterNull = get();
      if (
        afterNull.vaultGeneration !== activeVaultGen ||
        afterNull.vaultHash !== activeVaultHash
      ) {
        continue;
      }
      return {
        outcome: "failed",
        reason: `Unable to open ${normRel}.`,
      };
    }

    return {
      outcome: "failed",
      reason: `Cannot open standalone file ${externalId}: Vault changed repeatedly during ownership verification.`,
    };
  }

  function upsertExternalTabFromFile(
    file: ExternalMarkdownFile,
    targetPane: "primary" | "split",
  ): OpenNoteTab {
    const existing = get().openTabs.find(
      (t) => isExternalTab(t) && t.externalId === file.external_id,
    );
    if (existing) {
      set((state) => buildOpenedTabPatch(state, existing, targetPane, true));
      recordNavEntry(entryForTab(existing));
      return existing;
    }

    const chrome = extractNoteChrome(
      file.file_name || file.abs_path,
      file.content,
    );
    let resolvedTab!: OpenNoteTab;
    set((state) => {
      const race = state.openTabs.find(
        (t) => isExternalTab(t) && t.externalId === file.external_id,
      );
      if (race) {
        resolvedTab = race;
        return buildOpenedTabPatch(state, race, targetPane, true);
      }
      tabSequence += 1;
      const newTab: OpenNoteTab = {
        id: `tab-${tabSequence}`,
        sourceKind: "external",
        externalId: file.external_id,
        externalPath: file.abs_path,
        relPath: `external:${file.external_id}`,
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
        contentRevision: 0,
        restoreUnavailableReason: null,
      };
      resolvedTab = newTab;
      return buildOpenedTabPatch(state, newTab, targetPane, true);
    });
    recordNavEntry(entryForTab(resolvedTab));
    return resolvedTab;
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
      vaultTransitionCount += 1;
      set({ vaultTransitioning: true });
      try {
        const flushed = await flushVaultTabsForSwitch();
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
      } finally {
        vaultTransitionCount = Math.max(0, vaultTransitionCount - 1);
        if (vaultTransitionCount === 0) {
          set({ vaultTransitioning: false });
        }
      }
    },

    createStarterVault: async (path: string) => {
      vaultTransitionCount += 1;
      set({ vaultTransitioning: true });
      try {
        const flushed = await flushVaultTabsForSwitch();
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
      } finally {
        vaultTransitionCount = Math.max(0, vaultTransitionCount - 1);
        if (vaultTransitionCount === 0) {
          set({ vaultTransitioning: false });
        }
      }
    },

    closeVault: async (options?: { force?: boolean }) => {
      vaultTransitionCount += 1;
      set({ vaultTransitioning: true });
      try {
        const flushed = await flushVaultTabsForSwitch();
        if (!flushed && !options?.force) {
          useEditorStore
            .getState()
            .showToast("Failed to save open edits before closing vault.", "error");
          return false;
        }
        try {
          await closeVaultBackend();
        } catch {
          // Non-fatal outside Tauri runtime
        }
        const prevState = get();
        const vaultTabIds = new Set(
          prevState.openTabs.filter((t) => !isExternalTab(t)).map((t) => t.id),
        );
        clearVaultScopedTimers(vaultTabIds);
        useInNoteAiStore.getState().clearAll();

        set((state) => {
          const remainingExternal = state.openTabs.filter((t) => isExternalTab(t));
          const activeStillExternal = remainingExternal.some(
            (t) => t.id === state.activeTabId,
          );
          const splitStillExternal = remainingExternal.some(
            (t) => t.id === state.splitTabId,
          );
          const nextActive = activeStillExternal
            ? state.activeTabId
            : (remainingExternal[0]?.id ?? null);
          const nextSplit = splitStillExternal ? state.splitTabId : null;
          const nextFocused = nextSplit ? state.focusedPane : "primary";
          const nextFgTab = nextActive
            ? remainingExternal.find((t) => t.id === nextActive)
            : undefined;
          return {
            ...createInitialDataState(),
            vaultTransitioning: vaultTransitionCount > 1,
            vaultGeneration: state.vaultGeneration + 1,
            recentVaults: state.recentVaults,
            openTabs: remainingExternal,
            activeTabId: nextActive,
            splitTabId: nextSplit,
            focusedPane: nextFocused,
            navCurrent: nextFgTab ? entryForTab(nextFgTab) : null,
          };
        });
        return true;
      } finally {
        vaultTransitionCount = Math.max(0, vaultTransitionCount - 1);
        if (vaultTransitionCount === 0) {
          set({ vaultTransitioning: false });
        }
      }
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
      options?: {
        pane?: "primary" | "split";
        forceNewTab?: boolean;
        allowNonEvictingOnBlock?: boolean;
        expectedVaultHash?: string | null;
        fallbackExternalId?: string | null;
        preserveFallbackOnError?: boolean;
      },
    ) => {
      const fallbackExternalId = options?.fallbackExternalId ?? null;
      const preserveFallbackOnError = Boolean(options?.preserveFallbackOnError);
      const allowNonEvictingOnBlock = Boolean(options?.allowNonEvictingOnBlock);
      let effectiveForceNewTab = Boolean(options?.forceNewTab);
      const normPath = normalizeVaultPath(relPath);
      if (!normPath) {
        if (fallbackExternalId && !preserveFallbackOnError) {
          void closeExternalMarkdown(fallbackExternalId).catch(() => {});
        }
        return null;
      }

      const targetPane = options?.pane ?? get().focusedPane;
      const expectedVaultHash = options?.expectedVaultHash ?? null;
      const capturedVaultGeneration = get().vaultGeneration;
      const capturedVaultHash = get().vaultHash;

      if (expectedVaultHash && capturedVaultHash !== expectedVaultHash) {
        if (fallbackExternalId) {
          return get().openExternalById(fallbackExternalId, {
            pane: targetPane,
            allowNonEvictingOnBlock,
          });
        }
        return null;
      }

      const statePreCheck = get();
      if (
        !statePreCheck.externalOwnershipVerified &&
        statePreCheck.openTabs.some((t) => isExternalTab(t)) &&
        capturedVaultHash
      ) {
        const verified = await ensureExternalOwnershipVerified(
          capturedVaultGeneration,
          capturedVaultHash,
        );
        if (
          get().vaultGeneration !== capturedVaultGeneration ||
          (expectedVaultHash && get().vaultHash !== expectedVaultHash)
        ) {
          if (fallbackExternalId) {
            return get().openExternalById(fallbackExternalId, {
              pane: targetPane,
              allowNonEvictingOnBlock,
            });
          }
          return null;
        }
        if (!verified) {
          useEditorStore
            .getState()
            .showToast(
              `Cannot open ${normPath}: unable to verify whether an open standalone file already owns this path.`,
              "error",
            );
          return null;
        }
      }

      const normLower = normPath.toLowerCase();
      const blockingExternalId = get().blockedVaultPaths[normLower];
      if (blockingExternalId) {
        const existingExt = get().openTabs.find(
          (t) => isExternalTab(t) && t.externalId === blockingExternalId,
        );
        if (existingExt) {
          if (fallbackExternalId && fallbackExternalId !== blockingExternalId) {
            void closeExternalMarkdown(fallbackExternalId).catch(() => {});
          }
          await get().setActiveTab(existingExt.id, targetPane);
          return existingExt;
        }
        set((state) => {
          const next = { ...state.blockedVaultPaths };
          delete next[normLower];
          return { blockedVaultPaths: next };
        });
      }

      const leavingCheck = inspectLeavingTabForOpen(
        targetPane,
        normPath,
        effectiveForceNewTab,
        allowNonEvictingOnBlock,
      );
      if (leavingCheck.blockedTab) {
        if (allowNonEvictingOnBlock) {
          effectiveForceNewTab = true;
        } else {
          return null;
        }
      } else if (leavingCheck.flushTabId) {
        const blockedAfterFlush = await flushLeavingTabForOpen(
          leavingCheck.flushTabId,
          leavingCheck.singlePageReplace,
          targetPane,
          allowNonEvictingOnBlock,
        );
        if (blockedAfterFlush) {
          if (allowNonEvictingOnBlock) {
            effectiveForceNewTab = true;
          } else {
            return null;
          }
        }
      }

      if (
        get().vaultGeneration !== capturedVaultGeneration ||
        (expectedVaultHash && get().vaultHash !== expectedVaultHash)
      ) {
        if (fallbackExternalId) {
          return get().openExternalById(fallbackExternalId, {
            pane: targetPane,
            allowNonEvictingOnBlock,
          });
        }
        return null;
      }

      const existingIdx = findTabIndex(get().openTabs, normPath);
      if (existingIdx !== -1 && !isExternalTab(get().openTabs[existingIdx])) {
        const existing = get().openTabs[existingIdx];
        set((state) =>
          buildOpenedTabPatch(
            state,
            existing,
            targetPane,
            effectiveForceNewTab,
          ),
        );
        recordNavEntry(entryForTab(existing));
        if (fallbackExternalId) {
          void closeExternalMarkdown(fallbackExternalId).catch(() => {});
        }
        return existing;
      }

      const openKey = `${capturedVaultGeneration}:${capturedVaultHash ?? ""}:${expectedVaultHash ?? ""}:${normLower}`;
      const existingOpenFlight = inFlightOpens.get(openKey);
      if (existingOpenFlight) {
        let opened: OpenNoteTab | null = null;
        try {
          opened = await existingOpenFlight;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const isVaultMismatch =
            msg.includes("VaultMismatch") ||
            msg.includes("no vault is currently open") ||
            get().vaultGeneration !== capturedVaultGeneration ||
            (expectedVaultHash !== null && get().vaultHash !== expectedVaultHash);
          if (fallbackExternalId && isVaultMismatch) {
            return get().openExternalById(fallbackExternalId, {
              pane: targetPane,
              allowNonEvictingOnBlock,
            });
          }
          if (fallbackExternalId && !preserveFallbackOnError) {
            void closeExternalMarkdown(fallbackExternalId).catch(() => {});
          }
          throw err;
        }
        const vaultSwitched =
          get().vaultGeneration !== capturedVaultGeneration ||
          (expectedVaultHash !== null && get().vaultHash !== expectedVaultHash);
        if (vaultSwitched) {
          if (fallbackExternalId) {
            return get().openExternalById(fallbackExternalId, {
              pane: targetPane,
              allowNonEvictingOnBlock,
            });
          }
          return null;
        }
        if (opened) {
          let finalTab: OpenNoteTab = opened;
          let blockedOwnerExternalId: string | null = null;
          let committed = false;
          let blockedUnverifiedOwnership = false;
          set((state) => {
            if (
              state.vaultGeneration !== capturedVaultGeneration ||
              (expectedVaultHash && state.vaultHash !== expectedVaultHash)
            ) {
              return state;
            }
            if (
              !state.externalOwnershipVerified &&
              state.openTabs.some((t) => isExternalTab(t))
            ) {
              blockedUnverifiedOwnership = true;
              return state;
            }
            const blockedExtId =
              state.blockedVaultPaths[opened!.relPath.toLowerCase()] ??
              state.blockedVaultPaths[normLower];
            if (blockedExtId) {
              const existingExt = state.openTabs.find(
                (t) => isExternalTab(t) && t.externalId === blockedExtId,
              );
              if (existingExt) {
                blockedOwnerExternalId = blockedExtId;
                finalTab = existingExt;
                committed = true;
                return buildOpenedTabPatch(
                  state,
                  existingExt,
                  targetPane,
                  effectiveForceNewTab,
                );
              }
            }
            committed = true;
            return buildOpenedTabPatch(
              state,
              opened!,
              targetPane,
              effectiveForceNewTab,
            );
          });
          if (!committed) {
            if (blockedUnverifiedOwnership) {
              useEditorStore
                .getState()
                .showToast(
                  `Cannot open ${normPath}: unable to verify whether an open standalone file already owns this path.`,
                  "error",
                );
              return null;
            }
            if (fallbackExternalId) {
              return get().openExternalById(fallbackExternalId, {
                pane: targetPane,
                allowNonEvictingOnBlock,
              });
            }
            return null;
          }
          recordNavEntry(entryForTab(finalTab));
          if (
            fallbackExternalId &&
            fallbackExternalId !== blockedOwnerExternalId
          ) {
            void closeExternalMarkdown(fallbackExternalId).catch(() => {});
          }
          return finalTab;
        }
        return null;
      }

      let fellBackToExternal = false;
      const openPromise = (async (): Promise<OpenNoteTab | null> => {
        try {
          let file: NoteFileContent;
          try {
            file = expectedVaultHash
              ? await readNoteFile(normPath, expectedVaultHash)
              : await readNoteFile(normPath);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const isVaultMismatch =
              msg.includes("VaultMismatch") ||
              msg.includes("no vault is currently open") ||
              get().vaultGeneration !== capturedVaultGeneration ||
              (expectedVaultHash !== null && get().vaultHash !== expectedVaultHash);
            if (fallbackExternalId && isVaultMismatch) {
              fellBackToExternal = true;
              return get().openExternalById(fallbackExternalId, {
                pane: targetPane,
                allowNonEvictingOnBlock,
              });
            }
            if (fallbackExternalId && !preserveFallbackOnError) {
              void closeExternalMarkdown(fallbackExternalId).catch(() => {});
            }
            throw err;
          }

          if (
            get().vaultGeneration !== capturedVaultGeneration ||
            (expectedVaultHash && get().vaultHash !== expectedVaultHash)
          ) {
            if (fallbackExternalId) {
              fellBackToExternal = true;
              return get().openExternalById(fallbackExternalId, {
                pane: targetPane,
                allowNonEvictingOnBlock,
              });
            }
            return null;
          }

          const cleanRel = normalizeVaultPath(file.rel_path || normPath);
          const chrome = extractNoteChrome(cleanRel, file.content);
          let resolvedTab: OpenNoteTab | null = null;
          let committed = false;
          let blockedOwnerExternalId: string | null = null;
          let blockedUnverifiedOwnership = false;

          set((state) => {
            if (
              state.vaultGeneration !== capturedVaultGeneration ||
              (expectedVaultHash && state.vaultHash !== expectedVaultHash)
            ) {
              return state;
            }
            if (
              !state.externalOwnershipVerified &&
              state.openTabs.some((t) => isExternalTab(t))
            ) {
              blockedUnverifiedOwnership = true;
              return state;
            }
            const blockedExtId =
              state.blockedVaultPaths[cleanRel.toLowerCase()] ??
              state.blockedVaultPaths[normLower];
            if (blockedExtId) {
              const existingExt = state.openTabs.find(
                (t) => isExternalTab(t) && t.externalId === blockedExtId,
              );
              if (existingExt) {
                blockedOwnerExternalId = blockedExtId;
                resolvedTab = existingExt;
                committed = true;
                return buildOpenedTabPatch(
                  state,
                  existingExt,
                  targetPane,
                  effectiveForceNewTab,
                );
              }
            }
            const raceIdx = findTabIndex(state.openTabs, cleanRel);
            if (raceIdx !== -1 && !isExternalTab(state.openTabs[raceIdx])) {
              resolvedTab = state.openTabs[raceIdx];
              committed = true;
              return buildOpenedTabPatch(
                state,
                resolvedTab,
                targetPane,
                effectiveForceNewTab,
              );
            }

            tabSequence += 1;
            const newTab: OpenNoteTab = {
              id: `tab-${tabSequence}`,
              sourceKind: "vault",
              externalId: null,
              externalPath: null,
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
              contentRevision: 0,
              restoreUnavailableReason: null,
            };
            resolvedTab = newTab;
            committed = true;
            return buildOpenedTabPatch(
              state,
              newTab,
              targetPane,
              effectiveForceNewTab,
            );
          });

          if (!committed) {
            if (blockedUnverifiedOwnership) {
              useEditorStore
                .getState()
                .showToast(
                  `Cannot open ${normPath}: unable to verify whether an open standalone file already owns this path.`,
                  "error",
                );
              return null;
            }
            if (fallbackExternalId) {
              fellBackToExternal = true;
              return get().openExternalById(fallbackExternalId, {
                pane: targetPane,
                allowNonEvictingOnBlock,
              });
            }
            return null;
          }

          if (resolvedTab) {
            recordNavEntry(entryForTab(resolvedTab));
          }
          if (
            fallbackExternalId &&
            !fellBackToExternal &&
            fallbackExternalId !== blockedOwnerExternalId
          ) {
            void closeExternalMarkdown(fallbackExternalId).catch(() => {});
          }
          return resolvedTab;
        } finally {
          inFlightOpens.delete(openKey);
        }
      })();

      inFlightOpens.set(openKey, openPromise);
      return openPromise;
    },

    openExternalById: async (
      externalId: string,
      options?: {
        pane?: "primary" | "split";
        allowNonEvictingOnBlock?: boolean;
      },
    ) => {
      if (!externalId) {
        return null;
      }
      const targetPane = options?.pane ?? get().focusedPane;
      const allowNonEvictingOnBlock = Boolean(options?.allowNonEvictingOnBlock);

      const stateNow = get();
      const redirect = stateNow.promotedExternalRedirects[externalId];
      if (redirect && redirect.vaultGeneration === stateNow.vaultGeneration) {
        return get().openNoteTab(redirect.relPath, {
          pane: targetPane,
          allowNonEvictingOnBlock,
        });
      }

      const existing = stateNow.openTabs.find(
        (t) => isExternalTab(t) && t.externalId === externalId,
      );
      if (existing) {
        set((state) => buildOpenedTabPatch(state, existing, targetPane, true));
        recordNavEntry(entryForTab(existing));
        return existing;
      }

      const existingFlight = inFlightExternalOpens.get(externalId);
      if (existingFlight) {
        const opened = await existingFlight;
        if (opened) {
          const liveOpened =
            get().openTabs.find((t) => t.id === opened.id) ?? opened;
          set((state) =>
            buildOpenedTabPatch(state, liveOpened, targetPane, true),
          );
          recordNavEntry(entryForTab(liveOpened));
          return liveOpened;
        }
        return opened;
      }

      const openPromise = (async (): Promise<OpenNoteTab | null> => {
        try {
          const file = await readExternalMarkdown(externalId);
          const stateAfterRead = get();
          const liveRedirect =
            stateAfterRead.promotedExternalRedirects[file.external_id] ??
            stateAfterRead.promotedExternalRedirects[externalId];
          if (
            liveRedirect &&
            liveRedirect.vaultGeneration === stateAfterRead.vaultGeneration
          ) {
            return get().openNoteTab(liveRedirect.relPath, {
              pane: targetPane,
              allowNonEvictingOnBlock,
            });
          }
          const existingCanonical = stateAfterRead.openTabs.find(
            (t) => isExternalTab(t) && t.externalId === file.external_id,
          );
          if (existingCanonical) {
            set((state) =>
              buildOpenedTabPatch(state, existingCanonical, targetPane, true),
            );
            recordNavEntry(entryForTab(existingCanonical));
            return existingCanonical;
          }
          if (
            stateAfterRead.vaultPath !== null &&
            stateAfterRead.vaultHash !== null
          ) {
            const ownership = await resolveLateStandaloneOwnership(
              file.external_id,
              targetPane,
              {
                forceNewTab: true,
                allowNonEvictingOnBlock,
                fromOpenExternalById: true,
                aliasExternalId: externalId,
              },
            );
            if (ownership.outcome === "vault_tab") {
              return ownership.tab;
            }
            if (ownership.outcome === "failed") {
              useEditorStore.getState().showToast(ownership.reason, "error");
              return null;
            }
          }
          const tab = upsertExternalTabFromFile(file, targetPane);
          return get().openTabs.find((t) => t.id === tab.id) ?? tab;
        } finally {
          inFlightExternalOpens.delete(externalId);
        }
      })();

      inFlightExternalOpens.set(externalId, openPromise);
      return openPromise;
    },

    openMarkdownTargets: async (
      targets: MarkdownOpenTarget[],
      options?: { requestId?: number; pane?: "primary" | "split" },
    ) => {
      const requestId = options?.requestId;
      if (requestId !== undefined) {
        if (processedOpenRequestIds.has(requestId)) {
          return [];
        }
        const existingFlight = inFlightOpenRequests.get(requestId);
        if (existingFlight) {
          return await existingFlight;
        }
      }

      const capturedRequestEpoch = openRequestEpoch;
      let resolveFlight!: (tabs: OpenNoteTab[]) => void;
      let rejectFlight!: (err: unknown) => void;
      const flightPromise =
        requestId !== undefined
          ? new Promise<OpenNoteTab[]>((resolve, reject) => {
              resolveFlight = resolve;
              rejectFlight = reject;
            })
          : null;
      if (requestId !== undefined && flightPromise) {
        inFlightOpenRequests.set(requestId, flightPromise);
      }

      const workPromise = (async (): Promise<OpenNoteTab[]> => {
        try {
          const targetPane = options?.pane ?? get().focusedPane;
          const seenKeys = new Set<string>();
          const openedTabs: OpenNoteTab[] = [];
          const errors: string[] = [];
          const preserveFallbackOnError = requestId !== undefined;
          const completedSet =
            requestId !== undefined
              ? new Set<number>(completedTargetsByRequestId.get(requestId))
              : null;

          for (let idx = 0; idx < targets.length; idx += 1) {
            if (completedSet?.has(idx)) {
              continue;
            }
            const target = targets[idx];
            try {
              if (target.kind === "external_focus") {
                const dedupeKey = `ext:${target.external_id}`;
                if (seenKeys.has(dedupeKey)) {
                  completedSet?.add(idx);
                  continue;
                }

                const tab = await get().openExternalById(target.external_id, {
                  pane: targetPane,
                  allowNonEvictingOnBlock: targets.length === 1,
                });
                if (tab) {
                  seenKeys.add(dedupeKey);
                  openedTabs.push(tab);
                  completedSet?.add(idx);
                } else {
                  errors.push(
                    `Unable to open standalone file ${target.external_id}.`,
                  );
                }
                continue;
              }

              if (target.kind === "external_file") {
                const dedupeKey = `ext:${target.external_id}`;
                if (seenKeys.has(dedupeKey)) {
                  completedSet?.add(idx);
                  continue;
                }

                const live = get();
                const redirect =
                  live.promotedExternalRedirects[target.external_id];
                if (
                  redirect &&
                  redirect.vaultGeneration === live.vaultGeneration
                ) {
                  const tab = await get().openNoteTab(redirect.relPath, {
                    pane: targetPane,
                    forceNewTab: true,
                    preserveFallbackOnError,
                  });
                  if (tab) {
                    seenKeys.add(dedupeKey);
                    openedTabs.push(tab);
                    completedSet?.add(idx);
                  } else {
                    errors.push(`Unable to open ${redirect.relPath}.`);
                  }
                  continue;
                }

                const existingExt = live.openTabs.find(
                  (t) =>
                    isExternalTab(t) && t.externalId === target.external_id,
                );
                if (existingExt) {
                  const tab = upsertExternalTabFromFile(target, targetPane);
                  seenKeys.add(dedupeKey);
                  openedTabs.push(tab);
                  completedSet?.add(idx);
                  continue;
                }

                if (live.vaultPath !== null && live.vaultHash !== null) {
                  const ownership = await resolveLateStandaloneOwnership(
                    target.external_id,
                    targetPane,
                    {
                      forceNewTab: targets.length > 1,
                      allowNonEvictingOnBlock: targets.length === 1,
                      preserveFallbackOnError,
                    },
                  );
                  if (ownership.outcome === "vault_tab") {
                    seenKeys.add(dedupeKey);
                    openedTabs.push(ownership.tab);
                    completedSet?.add(idx);
                    continue;
                  }
                  if (ownership.outcome === "failed") {
                    errors.push(ownership.reason);
                    continue;
                  }
                }

                const tab = upsertExternalTabFromFile(target, targetPane);
                seenKeys.add(dedupeKey);
                openedTabs.push(tab);
                completedSet?.add(idx);
                continue;
              }

              const normRel = normalizeVaultPath(target.rel_path);
              const dedupeKey = `vault:${target.vault_hash}:${normRel.toLowerCase()}`;
              if (seenKeys.has(dedupeKey)) {
                completedSet?.add(idx);
                continue;
              }

              const live = get();
              const redirect =
                live.promotedExternalRedirects[target.fallback_external_id];
              if (
                redirect &&
                redirect.vaultGeneration === live.vaultGeneration
              ) {
                const tab = await get().openNoteTab(redirect.relPath, {
                  pane: targetPane,
                  forceNewTab: true,
                  preserveFallbackOnError,
                });
                if (tab) {
                  seenKeys.add(dedupeKey);
                  openedTabs.push(tab);
                  completedSet?.add(idx);
                } else {
                  errors.push(`Unable to open ${redirect.relPath}.`);
                }
                continue;
              }

              const tab = await get().openNoteTab(normRel, {
                pane: targetPane,
                forceNewTab: targets.length > 1,
                allowNonEvictingOnBlock: targets.length === 1,
                expectedVaultHash: target.vault_hash,
                fallbackExternalId: target.fallback_external_id,
                preserveFallbackOnError,
              });
              if (tab) {
                seenKeys.add(dedupeKey);
                openedTabs.push(tab);
                completedSet?.add(idx);
              } else {
                errors.push(`Unable to open ${normRel}.`);
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              errors.push(msg);
            }
          }

          if (errors.length > 0) {
            if (
              requestId !== undefined &&
              completedSet &&
              completedSet.size > 0 &&
              capturedRequestEpoch === openRequestEpoch
            ) {
              completedTargetsByRequestId.set(requestId, completedSet);
              if (completedTargetsByRequestId.size > 500) {
                const oldest = completedTargetsByRequestId.keys().next().value;
                if (oldest !== undefined && oldest !== requestId) {
                  completedTargetsByRequestId.delete(oldest);
                }
              }
            }
            if (
              requestId !== undefined ||
              (openedTabs.length === 0 && targets.length > 0)
            ) {
              throw new Error(errors.join("; "));
            }
            useEditorStore.getState().showToast(errors[0], "error");
          }

          if (
            requestId !== undefined &&
            capturedRequestEpoch === openRequestEpoch
          ) {
            processedOpenRequestIds.add(requestId);
            completedTargetsByRequestId.delete(requestId);
            if (processedOpenRequestIds.size > 500) {
              const oldest = processedOpenRequestIds.values().next().value;
              if (oldest !== undefined) {
                processedOpenRequestIds.delete(oldest);
              }
            }
          }

          return openedTabs;
        } finally {
          if (
            requestId !== undefined &&
            flightPromise &&
            inFlightOpenRequests.get(requestId) === flightPromise
          ) {
            inFlightOpenRequests.delete(requestId);
          }
        }
      })();

      if (flightPromise) {
        workPromise.then(resolveFlight, rejectFlight);
        return flightPromise;
      }

      return workPromise;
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
        recordNavEntry(entryForTab(existing));
        return existing;
      }

      tabSequence += 1;
      const resolvedTitle =
        title.trim() || normDir.split("/").pop() || normDir;
      const virtualTab: OpenNoteTab = {
        id: `tab-${tabSequence}`,
        sourceKind: "vault",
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
      recordNavEntry(entryForTab(virtualTab));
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
        aiHubOpen: false,
        pendingInNoteChatRestore: null,
        pendingAnchorHighlight: null,
      }));
      recordNavEntry(entryForTab(nextTab));
    },

    setFocusedPane: (pane: "primary" | "split") => {
      set({ focusedPane: pane });
    },

    closeTab: async (
      tabIdOrPath: string,
      options?: { forceDiscard?: boolean },
    ) => {
      const idx = findTabIndex(get().openTabs, tabIdOrPath);
      if (idx === -1) {
        return true;
      }
      const tab = get().openTabs[idx];
      const forceDiscard = Boolean(options?.forceDiscard);

      if (isExternalTab(tab)) {
        if (!forceDiscard) {
          if (tab.isDirty && !isAutoSaveBlocked(tab)) {
            await saveSingleTab(tab.id);
          } else if (inFlightSaves.has(tab.id)) {
            await inFlightSaves.get(tab.id);
          }

          const latest = get().openTabs.find((t) => t.id === tab.id);
          if (!latest) {
            return true;
          }
          if (isTabBlockingClose(latest)) {
            set((state) => {
              const inSplitOnly =
                state.splitTabId === latest.id &&
                state.activeTabId !== latest.id;
              return {
                activeTabId: inSplitOnly ? state.activeTabId : latest.id,
                focusedPane: inSplitOnly ? "split" : "primary",
                activeFolderView: null,
                aiHubOpen: false,
              };
            });
            const msg =
              latest.restoreUnavailableReason ??
              latest.saveError ??
              `Resolve unsaved changes or conflicts in ${latest.title} before closing, or choose Discard & Close.`;
            useEditorStore.getState().showToast(msg, "warning");
            return false;
          }
        }
      } else if (!forceDiscard && tab.isDirty && !isAutoSaveBlocked(tab)) {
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
      let closingExternalId: string | null = null;

      set((state) => {
        const currentIdx = state.openTabs.findIndex((t) => t.id === tab.id);
        if (currentIdx === -1) {
          return state;
        }
        const liveClosingTab = state.openTabs[currentIdx];
        closingExternalId = isExternalTab(liveClosingTab)
          ? (liveClosingTab.externalId ?? null)
          : null;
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
        const nextFocused = nextSplit ? state.focusedPane : "primary";
        let nextNavCurrent = state.navCurrent;
        let nextNavBackStack = state.navBackStack;
        if (!state.activeFolderView && !state.aiHubOpen) {
          const nextForegroundId =
            nextFocused === "split" && nextSplit ? nextSplit : nextActive;
          const nextForegroundTab = nextForegroundId
            ? nextTabs.find((t) => t.id === nextForegroundId)
            : undefined;
          nextNavCurrent = nextForegroundTab
            ? entryForTab(nextForegroundTab)
            : null;
          nextNavBackStack = collapseNavStack(
            state.navBackStack,
            nextNavCurrent,
          );
        }
        let nextBlocked = state.blockedVaultPaths;
        if (closingExternalId) {
          const filtered: Record<string, string> = {};
          for (const [k, v] of Object.entries(state.blockedVaultPaths)) {
            if (v !== closingExternalId) {
              filtered[k] = v;
            }
          }
          nextBlocked = filtered;
        }
        return {
          openTabs: nextTabs,
          activeTabId: nextActive,
          splitTabId: nextSplit,
          focusedPane: nextFocused,
          navCurrent: nextNavCurrent,
          navBackStack: nextNavBackStack,
          blockedVaultPaths: nextBlocked,
          externalOwnershipVerified: nextTabs.some((t) => isExternalTab(t))
            ? state.externalOwnershipVerified
            : true,
        };
      });

      if (closingExternalId) {
        clearExternalMediaCache(closingExternalId);
        void closeExternalMarkdown(closingExternalId).catch(() => {});
      }
      return true;
    },

    collapseTabsToActive: async () => {
      const snapshot = get();
      const backgroundTabs = snapshot.openTabs.filter(
        (t) =>
          !isExternalTab(t) &&
          t.id !== snapshot.activeTabId &&
          t.id !== snapshot.splitTabId,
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
        if (isForeground || isExternalTab(tab)) {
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

    navigateBack: async () => enqueueNavigationStep("back"),

    navigateForward: async () => enqueueNavigationStep("forward"),

    markTabDirty: (tabIdOrPath: string, nextContent: string) => {
      const stateBefore = get();
      const idx = findTabIndex(stateBefore.openTabs, tabIdOrPath);
      if (idx === -1) {
        return;
      }
      const existing = stateBefore.openTabs[idx];
      if (stateBefore.vaultTransitioning && !isExternalTab(existing)) {
        return;
      }
      if (!existing.isDirty && nextContent === existing.savedContent) {
        return;
      }
      if (existing.content === nextContent && existing.isDirty) {
        return;
      }

      const chromePath = isExternalTab(existing)
        ? (existing.externalPath ?? existing.title)
        : existing.relPath;
      const chrome = extractNoteChrome(chromePath, nextContent);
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
                contentRevision: (t.contentRevision ?? 0) + 1,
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

    flushSaveForWindowClose: async () => {
      if (inFlightSaves.size > 0) {
        await Promise.allSettled(Array.from(inFlightSaves.values()));
      }
      await get().flushSave();
      if (inFlightSaves.size > 0) {
        await Promise.allSettled(Array.from(inFlightSaves.values()));
      }
      const live = get();
      const firstBlocking = live.openTabs.find((t) => isTabBlockingClose(t));
      if (firstBlocking) {
        const inSplitOnly =
          live.splitTabId === firstBlocking.id &&
          live.activeTabId !== firstBlocking.id;
        set({
          activeTabId: inSplitOnly ? live.activeTabId : firstBlocking.id,
          focusedPane: inSplitOnly ? "split" : "primary",
          activeFolderView: null,
          aiHubOpen: false,
        });
        return false;
      }
      return true;
    },

    reloadTabFromDisk: async (tabIdOrPath: string) => {
      const stateBefore = get();
      const idx = findTabIndex(stateBefore.openTabs, tabIdOrPath);
      if (idx === -1) {
        return;
      }
      const target = stateBefore.openTabs[idx];
      const capturedRevision = target.contentRevision ?? 0;
      const capturedVaultGeneration = stateBefore.vaultGeneration;
      const capturedVaultHash = stateBefore.vaultHash;
      clearTimerForTab(target.id);

      if (isExternalTab(target) && target.externalId) {
        const externalId = target.externalId;
        const diskFile = await readExternalMarkdown(externalId);
        const chrome = extractNoteChrome(
          diskFile.file_name || diskFile.abs_path,
          diskFile.content,
        );
        let applied = false;
        let skippedDueToEdit = false;
        const now = Date.now();
        set((state) => {
          let mutated = false;
          const nextTabs = state.openTabs.map((t) => {
            if (
              t.id !== target.id ||
              !isExternalTab(t) ||
              t.externalId !== externalId
            ) {
              return t;
            }
            if ((t.contentRevision ?? 0) !== capturedRevision) {
              skippedDueToEdit = true;
              if (t.conflict !== null) {
                mutated = true;
                return {
                  ...t,
                  conflict: {
                    diskContent: diskFile.content,
                    diskHash: diskFile.hash,
                    diskMtimeMs: diskFile.mtime_ms,
                    detectedAt: now,
                  },
                };
              }
              return t;
            }
            applied = true;
            mutated = true;
            return {
              ...t,
              externalPath: diskFile.abs_path,
              title: chrome.title,
              icon: chrome.icon,
              cover: chrome.cover,
              fullWidth: chrome.fullWidth,
              content: diskFile.content,
              savedContent: diskFile.content,
              diskHash: diskFile.hash,
              diskMtimeMs: diskFile.mtime_ms,
              isDirty: false,
              isSaving: false,
              saveError: null,
              conflict: null,
              deletedOnDisk: false,
              restoreUnavailableReason: null,
              contentRevision: (t.contentRevision ?? 0) + 1,
            };
          });
          if (!mutated) {
            return state;
          }
          return applied
            ? { openTabs: nextTabs, lastFsSyncAt: now }
            : { openTabs: nextTabs };
        });
        if (skippedDueToEdit) {
          useEditorStore
            .getState()
            .showToast("Reload skipped because you edited the file.", "info");
          return;
        }
        if (applied) {
          const live = get();
          if (
            Object.values(live.blockedVaultPaths).includes(externalId) &&
            live.vaultPath &&
            live.vaultHash
          ) {
            await reconcileVaultPromotions(live.vaultGeneration, live.vaultHash);
          }
        }
        return;
      }

      if (target.isDirty || target.conflict !== null) {
        try {
          await saveNoteVersion(target.relPath, "pre_reload", target.content);
        } catch {
          // Non-fatal outside Tauri or if snapshot fails
        }
      }
      if (
        get().vaultGeneration !== capturedVaultGeneration ||
        get().vaultHash !== capturedVaultHash
      ) {
        return;
      }
      const diskNote = await readNoteFile(target.relPath);
      const chrome = extractNoteChrome(target.relPath, diskNote.content);

      let applied = false;
      let skippedDueToEdit = false;
      const now = Date.now();
      set((state) => {
        if (
          state.vaultGeneration !== capturedVaultGeneration ||
          state.vaultHash !== capturedVaultHash
        ) {
          return state;
        }
        let mutated = false;
        const nextTabs = state.openTabs.map((t) => {
          if (t.id !== target.id || isExternalTab(t)) {
            return t;
          }
          if ((t.contentRevision ?? 0) !== capturedRevision) {
            skippedDueToEdit = true;
            if (t.conflict !== null) {
              mutated = true;
              return {
                ...t,
                conflict: {
                  diskContent: diskNote.content,
                  diskHash: diskNote.hash,
                  diskMtimeMs: diskNote.mtime_ms,
                  detectedAt: now,
                },
              };
            }
            return t;
          }
          applied = true;
          mutated = true;
          return {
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
            contentRevision: (t.contentRevision ?? 0) + 1,
          };
        });
        if (!mutated) {
          return state;
        }
        if (!applied) {
          return { openTabs: nextTabs };
        }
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
      if (skippedDueToEdit) {
        useEditorStore
          .getState()
          .showToast("Reload skipped because you edited the file.", "info");
      }
    },

    applyRestoredNote: (tabIdOrPath: string, restored: NoteFileContent) => {
      const state = get();
      let idx = findTabIndex(state.openTabs, tabIdOrPath);
      if (idx === -1 && restored.rel_path) {
        idx = findTabIndex(state.openTabs, restored.rel_path);
      }
      if (idx === -1) {
        return;
      }
      const target = state.openTabs[idx];
      clearTimerForTab(target.id);
      const nextRel = normalizeVaultPath(restored.rel_path || target.relPath);
      const chrome = extractNoteChrome(nextRel, restored.content);
      const now = Date.now();

      set((prev) => {
        const nextTabs = prev.openTabs.map((t) =>
          t.id === target.id
            ? {
                ...t,
                relPath: nextRel,
                title: chrome.title,
                icon: chrome.icon,
                cover: chrome.cover,
                fullWidth: chrome.fullWidth,
                content: restored.content,
                savedContent: restored.content,
                diskHash: restored.hash,
                diskMtimeMs: restored.mtime_ms,
                isDirty: false,
                isSaving: false,
                lastSavedAt: now,
                saveError: null,
                conflict: null,
                deletedOnDisk: false,
                isVirtual: false,
              }
            : t,
        );
        return {
          openTabs: nextTabs,
          lastFsSyncAt: now,
          notesCatalog: mergeNotesCatalog(
            prev.tree,
            [],
            nextTabs,
            prev.notesCatalog,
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

      if (isExternalTab(target) && target.externalId) {
        const externalId = target.externalId;
        while (inFlightSaves.has(target.id)) {
          const existingFlight = inFlightSaves.get(target.id);
          if (existingFlight) {
            await existingFlight;
          }
        }
        const liveTarget = get().openTabs.find(
          (t) =>
            t.id === target.id &&
            isExternalTab(t) &&
            t.externalId === externalId,
        );
        if (!liveTarget) {
          return;
        }
        clearTimerForTab(target.id);
        const contentToSave = liveTarget.content;
        const reviewedDiskHash =
          liveTarget.conflict?.diskHash ?? liveTarget.diskHash;
        const matchesExt = (t: OpenNoteTab) =>
          t.id === target.id && isExternalTab(t) && t.externalId === externalId;
        let shouldReconcilePromotion = false;

        let keepMinePromise!: Promise<boolean>;
        keepMinePromise = (async (): Promise<boolean> => {
          set((state) => ({
            openTabs: state.openTabs.map((t) =>
              matchesExt(t) ? { ...t, isSaving: true, saveError: null } : t,
            ),
          }));
          try {
            const outcome = await writeExternalMarkdown(
              externalId,
              contentToSave,
              {
                kind: "keep_mine",
                reviewed_disk_hash: reviewedDiskHash,
              },
            );
            const now = Date.now();
            if (outcome.kind === "saved") {
              let applied = false;
              let needsFollowup = false;
              set((state) => {
                const nextTabs = state.openTabs.map((t) => {
                  if (!matchesExt(t)) {
                    return t;
                  }
                  applied = true;
                  const unchanged = t.content === contentToSave;
                  if (!unchanged) {
                    needsFollowup = true;
                  }
                  return {
                    ...t,
                    savedContent: contentToSave,
                    diskHash: outcome.hash,
                    diskMtimeMs: outcome.mtime_ms,
                    isDirty: !unchanged,
                    isSaving: false,
                    lastSavedAt: now,
                    saveError: null,
                    conflict: null,
                    deletedOnDisk: false,
                    restoreUnavailableReason: null,
                  };
                });
                return applied ? { openTabs: nextTabs, lastFsSyncAt: now } : state;
              });
              if (applied && needsFollowup) {
                scheduleAutosave(target.id);
              } else if (applied) {
                shouldReconcilePromotion = true;
              }
              return true;
            }
            if (outcome.kind === "conflict") {
              let applied = false;
              set((state) => {
                const nextTabs = state.openTabs.map((t) => {
                  if (!matchesExt(t)) {
                    return t;
                  }
                  applied = true;
                  return {
                    ...t,
                    isSaving: false,
                    isDirty: true,
                    deletedOnDisk: false,
                    conflict: {
                      diskContent: outcome.disk_content,
                      diskHash: outcome.disk_hash,
                      diskMtimeMs: outcome.disk_mtime_ms,
                      detectedAt: now,
                    },
                  };
                });
                return applied ? { openTabs: nextTabs } : state;
              });
              if (applied) {
                useEditorStore
                  .getState()
                  .showToast(
                    "File changed again on disk while saving. Please review the latest diff.",
                    "warning",
                  );
              }
              return false;
            }
            if (outcome.kind === "deleted_on_disk") {
              set((state) => ({
                openTabs: state.openTabs.map((t) =>
                  matchesExt(t)
                    ? {
                        ...t,
                        isSaving: false,
                        isDirty: true,
                        conflict: null,
                        deletedOnDisk: true,
                      }
                    : t,
                ),
              }));
              return false;
            }
            let applied = false;
            set((state) => {
              const nextTabs = state.openTabs.map((t) => {
                if (!matchesExt(t)) {
                  return t;
                }
                applied = true;
                return {
                  ...t,
                  isSaving: false,
                  restoreUnavailableReason: outcome.reason,
                  saveError: outcome.reason,
                };
              });
              return applied ? { openTabs: nextTabs } : state;
            });
            if (applied) {
              useEditorStore.getState().showToast(outcome.reason, "warning");
            }
            return false;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            let applied = false;
            set((state) => {
              const nextTabs = state.openTabs.map((t) => {
                if (!matchesExt(t)) {
                  return t;
                }
                applied = true;
                return { ...t, isSaving: false, saveError: msg };
              });
              return applied ? { openTabs: nextTabs } : state;
            });
            if (applied) {
              useEditorStore.getState().showToast(msg, "error");
            }
            return false;
          } finally {
            if (inFlightSaves.get(target.id) === keepMinePromise) {
              inFlightSaves.delete(target.id);
            }
          }
        })();

        inFlightSaves.set(target.id, keepMinePromise);
        const ok = await keepMinePromise;
        if (ok && shouldReconcilePromotion) {
          const live = get();
          if (
            Object.values(live.blockedVaultPaths).includes(externalId) &&
            live.vaultPath &&
            live.vaultHash
          ) {
            await reconcileVaultPromotions(live.vaultGeneration, live.vaultHash);
          }
        }
        return;
      }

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

      if (isExternalTab(target) && target.externalId) {
        const externalId = target.externalId;
        while (inFlightSaves.has(target.id)) {
          const existingFlight = inFlightSaves.get(target.id);
          if (existingFlight) {
            await existingFlight;
          }
        }
        const liveTarget = get().openTabs.find(
          (t) =>
            t.id === target.id &&
            isExternalTab(t) &&
            t.externalId === externalId,
        );
        if (!liveTarget) {
          return false;
        }
        clearTimerForTab(target.id);
        const contentToSave = liveTarget.content;
        const matchesExt = (t: OpenNoteTab) =>
          t.id === target.id && isExternalTab(t) && t.externalId === externalId;
        let shouldReconcilePromotion = false;

        let restorePromise!: Promise<boolean>;
        restorePromise = (async (): Promise<boolean> => {
          set((state) => ({
            openTabs: state.openTabs.map((t) =>
              matchesExt(t)
                ? {
                    ...t,
                    isSaving: true,
                    saveError: null,
                    restoreUnavailableReason: null,
                  }
                : t,
            ),
          }));
          try {
            const outcome = await writeExternalMarkdown(
              externalId,
              contentToSave,
              {
                kind: "restore",
              },
            );
            const now = Date.now();
            if (outcome.kind === "saved") {
              let applied = false;
              let needsFollowup = false;
              set((state) => {
                const nextTabs = state.openTabs.map((t) => {
                  if (!matchesExt(t)) {
                    return t;
                  }
                  applied = true;
                  const unchanged = t.content === contentToSave;
                  if (!unchanged) {
                    needsFollowup = true;
                  }
                  return {
                    ...t,
                    savedContent: contentToSave,
                    diskHash: outcome.hash,
                    diskMtimeMs: outcome.mtime_ms,
                    isDirty: !unchanged,
                    isSaving: false,
                    lastSavedAt: now,
                    saveError: null,
                    conflict: null,
                    deletedOnDisk: false,
                    restoreUnavailableReason: null,
                  };
                });
                return applied ? { openTabs: nextTabs, lastFsSyncAt: now } : state;
              });
              if (applied && needsFollowup) {
                scheduleAutosave(target.id);
              } else if (applied) {
                shouldReconcilePromotion = true;
              }
              return true;
            }
            if (outcome.kind === "conflict") {
              let applied = false;
              set((state) => {
                const nextTabs = state.openTabs.map((t) => {
                  if (!matchesExt(t)) {
                    return t;
                  }
                  applied = true;
                  return {
                    ...t,
                    isSaving: false,
                    isDirty: true,
                    deletedOnDisk: false,
                    restoreUnavailableReason: null,
                    conflict: {
                      diskContent: outcome.disk_content,
                      diskHash: outcome.disk_hash,
                      diskMtimeMs: outcome.disk_mtime_ms,
                      detectedAt: now,
                    },
                  };
                });
                return applied ? { openTabs: nextTabs } : state;
              });
              if (applied) {
                useEditorStore
                  .getState()
                  .showToast(
                    "File was recreated on disk. Review the conflict before saving.",
                    "warning",
                  );
              }
              return false;
            }
            if (outcome.kind === "restore_unavailable") {
              let applied = false;
              set((state) => {
                const nextTabs = state.openTabs.map((t) => {
                  if (!matchesExt(t)) {
                    return t;
                  }
                  applied = true;
                  return {
                    ...t,
                    isSaving: false,
                    isDirty: true,
                    deletedOnDisk: true,
                    restoreUnavailableReason: outcome.reason,
                    saveError: outcome.reason,
                  };
                });
                return applied ? { openTabs: nextTabs } : state;
              });
              if (applied) {
                useEditorStore.getState().showToast(outcome.reason, "warning");
              }
              return false;
            }
            set((state) => ({
              openTabs: state.openTabs.map((t) =>
                matchesExt(t)
                  ? { ...t, isSaving: false, deletedOnDisk: true }
                  : t,
              ),
            }));
            return false;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            let applied = false;
            set((state) => {
              const nextTabs = state.openTabs.map((t) => {
                if (!matchesExt(t)) {
                  return t;
                }
                applied = true;
                return { ...t, isSaving: false, saveError: msg };
              });
              return applied ? { openTabs: nextTabs } : state;
            });
            if (applied) {
              useEditorStore.getState().showToast(msg, "error");
            }
            return false;
          } finally {
            if (inFlightSaves.get(target.id) === restorePromise) {
              inFlightSaves.delete(target.id);
            }
          }
        })();

        inFlightSaves.set(target.id, restorePromise);
        const ok = await restorePromise;
        if (ok && shouldReconcilePromotion) {
          const live = get();
          if (
            Object.values(live.blockedVaultPaths).includes(externalId) &&
            live.vaultPath &&
            live.vaultHash
          ) {
            await reconcileVaultPromotions(live.vaultGeneration, live.vaultHash);
            if (get().vaultPath) {
              await Promise.all([
                get().refreshTree(),
                get().refreshNotesCatalog(),
              ]);
            }
          }
        }
        return ok;
      }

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
        if (normPath) {
          const normLower = normPath.toLowerCase();
          const prefixLower = `${normLower}/`;
          const isDeletedPath = (path: string): boolean => {
            const lower = normalizeVaultPath(path).toLowerCase();
            return lower === normLower || lower.startsWith(prefixLower);
          };

          const matchingTabs = get().openTabs.filter((t) =>
            isDeletedPath(t.relPath),
          );
          const dirtyTabIds = new Set<string>();
          const cleanTabIds: string[] = [];
          for (const tab of matchingTabs) {
            if (tab.isDirty) {
              dirtyTabIds.add(tab.id);
              clearTimerForTab(tab.id);
            } else {
              cleanTabIds.push(tab.id);
            }
          }

          if (dirtyTabIds.size > 0) {
            set((state) => ({
              openTabs: state.openTabs.map((t) =>
                dirtyTabIds.has(t.id) ? { ...t, deletedOnDisk: true } : t,
              ),
            }));
          }

          for (const cleanId of cleanTabIds) {
            await get().closeTab(cleanId);
          }

          const stillHasDirtyTab = get().openTabs.some(
            (t) => isDeletedPath(t.relPath) && t.isDirty,
          );
          if (!stillHasDirtyTab) {
            useInNoteAiStore.getState().removeByNotePath(normPath);
            set((state) =>
              pruneDeletedNavState(
                state,
                state.openTabs,
                state.activeTabId,
                state.splitTabId,
                state.focusedPane,
                state.activeFolderView,
                isDeletedPath,
              ),
            );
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

    handleExternalFileEvent: async (event: ExternalWatchEvent) => {
      const tab = get().openTabs.find(
        (t) => isExternalTab(t) && t.externalId === event.external_id,
      );
      if (!tab) {
        return;
      }

      const matchesExt = (t: OpenNoteTab) =>
        t.id === tab.id &&
        isExternalTab(t) &&
        t.externalId === event.external_id;

      if (event.kind === "removed") {
        clearTimerForTab(tab.id);
        set((state) => ({
          openTabs: state.openTabs.map((t) =>
            matchesExt(t) ? { ...t, deletedOnDisk: true, conflict: null } : t,
          ),
        }));
        return;
      }

      const latestKnownDiskHash = tab.conflict?.diskHash ?? tab.diskHash;
      if (event.hash === latestKnownDiskHash && !tab.deletedOnDisk) {
        return;
      }

      let diskFile: ExternalMarkdownFile;
      try {
        diskFile = await readExternalMarkdown(event.external_id);
      } catch {
        return;
      }

      const latestTab = get().openTabs.find((t) => matchesExt(t));
      if (!latestTab) {
        return;
      }
      if (
        diskFile.hash === latestTab.diskHash &&
        !latestTab.conflict &&
        !latestTab.deletedOnDisk
      ) {
        return;
      }

      if (latestTab.isDirty) {
        clearTimerForTab(latestTab.id);
        set((state) => ({
          openTabs: state.openTabs.map((t) =>
            matchesExt(t)
              ? {
                  ...t,
                  deletedOnDisk: false,
                  conflict: {
                    diskContent: diskFile.content,
                    diskHash: diskFile.hash,
                    diskMtimeMs: diskFile.mtime_ms,
                    detectedAt: Date.now(),
                  },
                }
              : t,
          ),
        }));
        return;
      }

      const chrome = extractNoteChrome(
        diskFile.file_name || diskFile.abs_path,
        diskFile.content,
      );
      set((state) => ({
        openTabs: state.openTabs.map((t) =>
          matchesExt(t)
            ? {
                ...t,
                externalPath: diskFile.abs_path,
                title: chrome.title,
                icon: chrome.icon,
                cover: chrome.cover,
                fullWidth: chrome.fullWidth,
                content: diskFile.content,
                savedContent: diskFile.content,
                diskHash: diskFile.hash,
                diskMtimeMs: diskFile.mtime_ms,
                isDirty: false,
                conflict: null,
                deletedOnDisk: false,
                restoreUnavailableReason: null,
                contentRevision: (t.contentRevision ?? 0) + 1,
              }
            : t,
        ),
        lastFsSyncAt: Date.now(),
      }));
    },

    importExternalTabToVault: async (
      tabIdOrPath: string,
      targetFolderRel = "",
    ) => {
      const stateBefore = get();
      if (!stateBefore.vaultPath || !stateBefore.vaultHash) {
        useEditorStore
          .getState()
          .showToast("Open a Vault before importing this file.", "warning");
        return null;
      }

      const idx = findTabIndex(stateBefore.openTabs, tabIdOrPath);
      if (idx === -1) {
        return null;
      }
      const tab = stateBefore.openTabs[idx];
      if (!isExternalTab(tab) || !tab.externalId) {
        return null;
      }

      const tabId = tab.id;
      const externalId = tab.externalId;
      const capturedRevision = tab.contentRevision ?? 0;
      const capturedVaultGeneration = stateBefore.vaultGeneration;
      const capturedVaultHash = stateBefore.vaultHash;
      const contentOverride = tab.isDirty ? tab.content : null;

      let imported: ImportedExternalNote;
      try {
        imported = await importExternalMarkdownToVault(
          externalId,
          capturedVaultHash,
          normalizeVaultPath(targetFolderRel),
          contentOverride,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        useEditorStore.getState().showToast(msg, "error");
        return null;
      }

      const liveAfterImport = get();
      const liveTabAfterImport = liveAfterImport.openTabs.find(
        (t) => t.id === tabId && isExternalTab(t) && t.externalId === externalId,
      );
      const canReplace =
        Boolean(liveTabAfterImport) &&
        !liveTabAfterImport!.isSaving &&
        !inFlightSaves.has(tabId) &&
        (liveTabAfterImport!.contentRevision ?? 0) === capturedRevision &&
        liveAfterImport.vaultGeneration === capturedVaultGeneration &&
        liveAfterImport.vaultHash === capturedVaultHash;

      if (!canReplace) {
        if (
          liveAfterImport.vaultGeneration === capturedVaultGeneration &&
          liveAfterImport.vaultHash === capturedVaultHash
        ) {
          await Promise.all([get().refreshTree(), get().refreshNotesCatalog()]);
        }
        useEditorStore
          .getState()
          .showToast(
            `Saved a Vault copy at ${imported.rel_path}. Your external file tab remains open.`,
            "info",
          );
        return imported;
      }

      let vaultFile: NoteFileContent;
      try {
        vaultFile = await readNoteFile(imported.rel_path, capturedVaultHash);
      } catch {
        if (
          get().vaultGeneration === capturedVaultGeneration &&
          get().vaultHash === capturedVaultHash
        ) {
          await Promise.all([get().refreshTree(), get().refreshNotesCatalog()]);
        }
        useEditorStore
          .getState()
          .showToast(
            `Saved a Vault copy at ${imported.rel_path}. Your external file tab remains open.`,
            "info",
          );
        return imported;
      }

      const cleanRel = normalizeVaultPath(vaultFile.rel_path || imported.rel_path);
      const chrome = extractNoteChrome(cleanRel, vaultFile.content);
      let replaced = false;

      set((state) => {
        const liveTab = state.openTabs.find(
          (t) =>
            t.id === tabId && isExternalTab(t) && t.externalId === externalId,
        );
        if (
          !liveTab ||
          liveTab.isSaving ||
          inFlightSaves.has(tabId) ||
          (liveTab.contentRevision ?? 0) !== capturedRevision ||
          state.vaultGeneration !== capturedVaultGeneration ||
          state.vaultHash !== capturedVaultHash
        ) {
          return state;
        }

        const nextTabs = state.openTabs.map((t) =>
          t.id === tabId
            ? {
                ...t,
                sourceKind: "vault" as const,
                externalId: null,
                externalPath: null,
                relPath: cleanRel,
                title: chrome.title,
                icon: chrome.icon,
                cover: chrome.cover,
                fullWidth: chrome.fullWidth,
                content: vaultFile.content,
                savedContent: vaultFile.content,
                diskHash: vaultFile.hash,
                diskMtimeMs: vaultFile.mtime_ms,
                isDirty: false,
                isSaving: false,
                lastSavedAt: Date.now(),
                saveError: null,
                conflict: null,
                deletedOnDisk: false,
                isVirtual: false,
                restoreUnavailableReason: null,
              }
            : t,
        );

        const nextBlocked: Record<string, string> = {};
        for (const [k, v] of Object.entries(state.blockedVaultPaths)) {
          if (v !== externalId) {
            nextBlocked[k] = v;
          }
        }

        const remapEntry = (entry: NavEntry) =>
          remapExternalNavEntryToVaultNote(entry, externalId, cleanRel);
        const nextNavCurrent = state.navCurrent
          ? remapEntry(state.navCurrent)
          : null;

        replaced = true;
        clearTimerForTab(tabId);
        return {
          openTabs: nextTabs,
          blockedVaultPaths: nextBlocked,
          promotedExternalRedirects: {
            ...state.promotedExternalRedirects,
            [externalId]: {
              vaultGeneration: capturedVaultGeneration,
              relPath: cleanRel,
            },
          },
          navCurrent: nextNavCurrent,
          navBackStack: collapseNavStack(
            state.navBackStack.map(remapEntry),
            nextNavCurrent,
          ),
          navForwardStack: collapseNavStack(
            state.navForwardStack.map(remapEntry),
            nextNavCurrent,
          ),
          notesCatalog: mergeNotesCatalog(
            state.tree,
            [],
            nextTabs,
            state.notesCatalog,
          ),
        };
      });

      if (replaced) {
        useInNoteAiStore
          .getState()
          .renameNotePath(`external:${externalId}`, cleanRel);
        clearExternalMediaCache(externalId);
        void closeExternalMarkdown(externalId).catch(() => {});
        await Promise.all([get().refreshTree(), get().refreshNotesCatalog()]);
        useEditorStore
          .getState()
          .showToast(`Imported to Vault as ${cleanRel}.`, "info");
      } else {
        if (
          get().vaultGeneration === capturedVaultGeneration &&
          get().vaultHash === capturedVaultHash
        ) {
          await Promise.all([get().refreshTree(), get().refreshNotesCatalog()]);
        }
        useEditorStore
          .getState()
          .showToast(
            `Saved a Vault copy at ${imported.rel_path}. Your external file tab remains open.`,
            "info",
          );
      }

      return imported;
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
        sourceKind: "vault",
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
      recordNavEntry(entryForTab(newTab));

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
      useInNoteAiStore.getState().removeByNotePath(norm);
      for (const tab of affected) {
        deletedTabIds.add(tab.id);
      }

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
        const nextFocused = nextSplit ? state.focusedPane : "primary";
        const nextFavorites = state.favorites.filter((f) => !isDeletedPath(f));
        const nextActiveFolderView =
          state.activeFolderView &&
          isDeletedPath(state.activeFolderView.folderRel)
            ? null
            : state.activeFolderView;
        const navState = pruneDeletedNavState(
          state,
          remainingTabs,
          nextActive,
          nextSplit,
          nextFocused,
          nextActiveFolderView,
          isDeletedPath,
        );

        return {
          openTabs: remainingTabs,
          activeTabId: nextActive,
          splitTabId: nextSplit,
          focusedPane: nextFocused,
          favorites: nextFavorites,
          activeFolderView: nextActiveFolderView,
          ...navState,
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

      // Flush all dirty, non-blocked open Vault tabs BEFORE planning so SQLite backlinks reflect unsaved links
      const dirtyTabs = get().openTabs.filter(
        (t) => !isExternalTab(t) && t.isDirty && !isAutoSaveBlocked(t),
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

      for (const tab of get().openTabs) {
        clearTimerForTab(tab.id);
        const activeSave = inFlightSaves.get(tab.id);
        if (activeSave) {
          await activeSave;
        }
      }
      for (const activeSave of Array.from(inFlightSaves.values())) {
        await activeSave;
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

        const moveTabIds = new Set<string>();
        const movePathsLower = new Set<string>([
          fromNorm.toLowerCase(),
          toNorm.toLowerCase(),
        ]);
        for (const patch of plan.affected_files) {
          const orig = normalizeVaultPath(
            patch.previous_rel_path ?? patch.rel_path,
          );
          movePathsLower.add(orig.toLowerCase());
          const affectedTab = get().openTabs.find(
            (t) => t.relPath.toLowerCase() === orig.toLowerCase(),
          );
          if (affectedTab) {
            moveTabIds.add(affectedTab.id);
            clearTimerForTab(affectedTab.id);
          }
        }
        const moveFlight = registerMoveFlight(moveTabIds, movePathsLower, null);
        let receipt!: Awaited<ReturnType<typeof applyMoveNote>>;
        try {
          receipt = await applyMoveNote(plan);

          const receiptByRel = new Map(
            receipt.updated_files.map((u) => [normalizeVaultPath(u.rel_path), u]),
          );

          // Sync all affected open tabs and favorites
          set((state) => {
            const nextTabs = state.openTabs.map((tab) => {
              const matchingPatch = plan.affected_files.find((p) => {
                const orig = normalizeVaultPath(
                  p.previous_rel_path ?? p.rel_path,
                );
                return orig.toLowerCase() === tab.relPath.toLowerCase();
              });
              if (!matchingPatch) {
                return tab;
              }
              clearTimerForTab(tab.id);
              const nextRel = normalizeVaultPath(matchingPatch.rel_path);
              const nextReceipt = receiptByRel.get(nextRel);
              const chrome = extractNoteChrome(
                nextRel,
                matchingPatch.updated_content,
              );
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

            const movedNoteMap = new Map<string, string>();
            for (const p of plan.affected_files) {
              if (p.previous_rel_path) {
                movedNoteMap.set(
                  normalizeVaultPath(p.previous_rel_path).toLowerCase(),
                  normalizeVaultPath(p.rel_path),
                );
              }
            }
            movedNoteMap.set(finalFrom.toLowerCase(), finalTo);
            const remapPath = (relPath: string): string =>
              movedNoteMap.get(normalizeVaultPath(relPath).toLowerCase()) ??
              relPath;
            const remapMovedNavEntry = (entry: NavEntry): NavEntry =>
              remapNavEntryPath(entry, remapPath);
            const nextNavCurrent = state.navCurrent
              ? remapMovedNavEntry(state.navCurrent)
              : null;

            return {
              openTabs: nextTabs,
              favorites: nextFavorites,
              navBackStack: collapseNavStack(
                state.navBackStack.map(remapMovedNavEntry),
                nextNavCurrent,
              ),
              navForwardStack: collapseNavStack(
                state.navForwardStack.map(remapMovedNavEntry),
                nextNavCurrent,
              ),
              navCurrent: nextNavCurrent,
              pendingInNoteChatRestore: state.pendingInNoteChatRestore
                ? {
                    ...state.pendingInNoteChatRestore,
                    relPath: normalizeVaultPath(
                      remapPath(state.pendingInNoteChatRestore.relPath),
                    ),
                  }
                : null,
              pendingAnchorHighlight: state.pendingAnchorHighlight
                ? {
                    ...state.pendingAnchorHighlight,
                    relPath: normalizeVaultPath(
                      remapPath(state.pendingAnchorHighlight.relPath),
                    ),
                  }
                : null,
              notesCatalog: mergeNotesCatalog(
                state.tree,
                [],
                nextTabs,
                state.notesCatalog,
              ),
            };
          });
          useInNoteAiStore
            .getState()
            .renameNotePath(receipt.from_rel, receipt.to_rel);
          for (const p of plan.affected_files) {
            if (p.previous_rel_path) {
              useInNoteAiStore
                .getState()
                .renameNotePath(p.previous_rel_path, p.rel_path);
            }
          }
        } finally {
          finishMoveFlight(moveFlight);
        }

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
      params: { targetParentDirRel?: string; newTitle?: string; targetSlug?: string },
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

      const explicitSlug = params.targetSlug?.trim();
      const targetSlug = explicitSlug
        ? sanitizePageSlug(explicitSlug)
        : hasTitleUpdate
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
        (t) => !isExternalTab(t) && t.isDirty && !isAutoSaveBlocked(t),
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

      for (const tab of get().openTabs) {
        if (!isSubtreeTab(tab)) {
          continue;
        }
        clearTimerForTab(tab.id);
        const activeSave = inFlightSaves.get(tab.id);
        if (activeSave) {
          await activeSave;
        }
      }

      const preMoveContentByTabId = new Map(
        get().openTabs.map((t) => [t.id, t.content]),
      );
      const midFlightEditedTabIds: string[] = [];

      const moveTabIds = new Set<string>();
      const movePathsLower = new Set<string>();
      if (fromNoteLower) {
        movePathsLower.add(fromNoteLower);
      }
      if (toNoteRel) {
        movePathsLower.add(normalizeVaultPath(toNoteRel).toLowerCase());
      }
      for (const tab of get().openTabs) {
        if (isSubtreeTab(tab)) {
          moveTabIds.add(tab.id);
          movePathsLower.add(normalizeVaultPath(tab.relPath).toLowerCase());
          clearTimerForTab(tab.id);
        }
      }

      const moveFlight = registerMoveFlight(
        moveTabIds,
        movePathsLower,
        fromDirLower ? `${fromDirLower}/` : null,
      );
      let resolvedToRel = toSummaryRel;

      try {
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
                let diskSavedContent = diskContentByTabId.get(tab.id);
                if (diskSavedContent === undefined) {
                  diskSavedContent =
                    isRootNote && newTitlePayload !== null
                      ? patchFrontmatter(tab.content, { title: newTitlePayload })
                      : tab.content;
                }
                const hadMidFlightEdit =
                  tab.isDirty &&
                  tab.content !== preMoveContentByTabId.get(tab.id);
                const nextContent = hadMidFlightEdit
                  ? isRootNote && newTitlePayload !== null
                    ? patchFrontmatter(tab.content, { title: newTitlePayload })
                    : tab.content
                  : diskSavedContent;
                if (hadMidFlightEdit) {
                  midFlightEditedTabIds.push(tab.id);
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
                  savedContent: diskSavedContent,
                  diskHash: movedInfo.receipt.hash,
                  diskMtimeMs: movedInfo.receipt.mtime_ms,
                  isDirty: hadMidFlightEdit,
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

            const remapSubtreePath = (relPath: string): string => {
              const normRel = normalizeVaultPath(relPath);
              const moved = movedByFromLower.get(normRel.toLowerCase());
              if (moved) {
                return moved.toRel;
              }
              if (oldDirPrefix && newDirPrefix) {
                return remapPathPrefix(normRel, oldDirPrefix, newDirPrefix);
              }
              return normRel;
            };

            const remapSubtreeNavEntry = (entry: NavEntry): NavEntry =>
              remapNavEntryPath(entry, remapSubtreePath, {
                remapVirtual: (vEntry) => {
                  const normDir = normalizeVaultPath(vEntry.childDirRel).replace(
                    /\.md$/i,
                    "",
                  );
                  const movedVirtual = movedByFromLower.get(
                    `${normDir.toLowerCase()}.md`,
                  );
                  if (movedVirtual) {
                    return { kind: "note", relPath: movedVirtual.toRel };
                  }
                  if (oldDirPrefix && newDirPrefix) {
                    const remappedDir = remapPathPrefix(
                      normDir,
                      oldDirPrefix,
                      newDirPrefix,
                    );
                    if (remappedDir !== normDir) {
                      const isRootDir =
                        normDir.toLowerCase() === oldDirPrefix.toLowerCase();
                      return {
                        kind: "virtual_note",
                        childDirRel: remappedDir,
                        title:
                          isRootDir && trimmedTitle ? trimmedTitle : vEntry.title,
                      };
                    }
                  }
                  return vEntry;
                },
                remapFolder: (folderRel) =>
                  oldDirPrefix && newDirPrefix
                    ? remapPathPrefix(folderRel, oldDirPrefix, newDirPrefix)
                    : folderRel,
              });

            const nextNavCurrent = state.navCurrent
              ? remapSubtreeNavEntry(state.navCurrent)
              : null;

            return {
              openTabs: nextTabs,
              favorites: nextFavorites,
              folderViewModes: nextFolderViewModes,
              activeFolderView: nextActiveFolderView,
              navBackStack: collapseNavStack(
                state.navBackStack.map(remapSubtreeNavEntry),
                nextNavCurrent,
              ),
              navForwardStack: collapseNavStack(
                state.navForwardStack.map(remapSubtreeNavEntry),
                nextNavCurrent,
              ),
              navCurrent: nextNavCurrent,
              pendingInNoteChatRestore: state.pendingInNoteChatRestore
                ? {
                    ...state.pendingInNoteChatRestore,
                    relPath: remapSubtreePath(
                      state.pendingInNoteChatRestore.relPath,
                    ),
                  }
                : null,
              pendingAnchorHighlight: state.pendingAnchorHighlight
                ? {
                    ...state.pendingAnchorHighlight,
                    relPath: remapSubtreePath(
                      state.pendingAnchorHighlight.relPath,
                    ),
                  }
                : null,
              lastFsSyncAt: Date.now(),
              notesCatalog: mergeNotesCatalog(
                state.tree,
                [],
                nextTabs,
                state.notesCatalog,
              ),
            };
          });
          for (const [fromLower, moved] of movedByFromLower.entries()) {
            useInNoteAiStore.getState().renameNotePath(fromLower, moved.toRel);
          }
          if (oldDirPrefix && newDirPrefix && oldDirPrefix !== newDirPrefix) {
            useInNoteAiStore
              .getState()
              .renameNotePath(oldDirPrefix, newDirPrefix);
          }
          resolvedToRel = toNoteRel ?? newDirPrefix;
        } finally {
          finishMoveFlight(moveFlight);
        }

        for (const tabId of midFlightEditedTabIds) {
          scheduleAutosave(tabId);
        }

        const favKey = favoritesSettingKey(get().vaultHash, get().vaultPath);
        if (favKey) {
          await setGlobalSetting(favKey, JSON.stringify(get().favorites));
        }

        await Promise.all([get().refreshTree(), get().refreshNotesCatalog()]);

        return {
          moved: true,
          fromRel: fromSummaryRel,
          toRel: resolvedToRel,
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

    syncUntitledFilename: async (tabId: string, desiredTitle: string) => {
      const existingFlight = inFlightUntitledSyncs.get(tabId);
      if (existingFlight) {
        return existingFlight;
      }

      const promise = (async (): Promise<MoveEntryResult> => {
        const initialTab = get().openTabs.find((t) => t.id === tabId);
        if (
          !initialTab ||
          isExternalTab(initialTab) ||
          initialTab.isVirtual ||
          isAutoSaveBlocked(initialTab)
        ) {
          return {
            moved: false,
            fromRel: initialTab?.relPath ?? "",
            toRel: initialTab?.relPath ?? "",
          };
        }

        const initialStem = noteStemFromPath(initialTab.relPath);
        if (!UNTITLED_STEM_RE.test(initialStem)) {
          return {
            moved: false,
            fromRel: initialTab.relPath,
            toRel: initialTab.relPath,
          };
        }

        const trimmedTitle = desiredTitle.trim();
        if (!trimmedTitle || UNTITLED_STEM_RE.test(trimmedTitle)) {
          return {
            moved: false,
            fromRel: initialTab.relPath,
            toRel: initialTab.relPath,
          };
        }

        const baseSlug = sanitizePageSlug(trimmedTitle);
        if (UNTITLED_STEM_RE.test(baseSlug)) {
          return {
            moved: false,
            fromRel: initialTab.relPath,
            toRel: initialTab.relPath,
          };
        }

        const capturedTabId = initialTab.id;
        const capturedRelPath = normalizeVaultPath(initialTab.relPath);
        const capturedTitle = initialTab.title;
        const capturedWasDirty = initialTab.isDirty;

        let activeTab: OpenNoteTab | undefined = initialTab;
        if (
          (initialTab.isDirty || inFlightSaves.has(capturedTabId)) &&
          !isAutoSaveBlocked(initialTab)
        ) {
          const flushed = await saveSingleTab(capturedTabId);
          activeTab = get().openTabs.find((t) => t.id === capturedTabId);
          if (activeTab) {
            if (!flushed) {
              const errMsg =
                activeTab.saveError ??
                `Failed to save ${activeTab.relPath} before renaming.`;
              return {
                moved: false,
                fromRel: activeTab.relPath,
                toRel: activeTab.relPath,
                error: errMsg,
              };
            }
            if (
              activeTab.isVirtual ||
              isAutoSaveBlocked(activeTab) ||
              !UNTITLED_STEM_RE.test(noteStemFromPath(activeTab.relPath))
            ) {
              return {
                moved: false,
                fromRel: activeTab.relPath,
                toRel: activeTab.relPath,
              };
            }
          } else {
            if (deletedTabIds.has(capturedTabId)) {
              return {
                moved: false,
                fromRel: capturedRelPath,
                toRel: capturedRelPath,
              };
            }
            if (!flushed && capturedWasDirty) {
              return {
                moved: false,
                fromRel: capturedRelPath,
                toRel: capturedRelPath,
                error: `Failed to save ${capturedRelPath} before renaming.`,
              };
            }
          }
        }

        const normPath = activeTab
          ? normalizeVaultPath(activeTab.relPath)
          : capturedRelPath;
        const activeTitle = activeTab?.title ?? capturedTitle;
        const currentStem = noteStemFromPath(normPath);
        if (!UNTITLED_STEM_RE.test(currentStem)) {
          return {
            moved: false,
            fromRel: normPath,
            toRel: normPath,
          };
        }
        const currentStemLower = currentStem.toLowerCase();
        const lastSlash = normPath.lastIndexOf("/");
        const parentDirRel = lastSlash === -1 ? "" : normPath.slice(0, lastSlash);

        const occupiedLower = new Set<string>();
        const siblingTreeNodes = findSiblingTreeChildren(
          get().tree,
          parentDirRel,
        );
        for (const sibling of siblingTreeNodes) {
          const siblingName =
            sibling.name ||
            normalizeVaultPath(sibling.rel_path).split("/").pop() ||
            "";
          if (!siblingName) {
            continue;
          }
          const siblingStem = sibling.is_dir
            ? siblingName
            : siblingName.toLowerCase().endsWith(".md")
              ? siblingName.slice(0, -3)
              : "";
          if (!siblingStem) {
            continue;
          }
          const stemLower = siblingStem.toLowerCase();
          if (stemLower !== currentStemLower) {
            occupiedLower.add(stemLower);
          }
        }

        for (const other of get().openTabs) {
          const otherNorm = normalizeVaultPath(other.relPath);
          if (
            other.id === capturedTabId ||
            otherNorm.toLowerCase() === normPath.toLowerCase()
          ) {
            continue;
          }
          const otherSlash = otherNorm.lastIndexOf("/");
          const otherParent =
            otherSlash === -1 ? "" : otherNorm.slice(0, otherSlash);
          if (otherParent.toLowerCase() === parentDirRel.toLowerCase()) {
            occupiedLower.add(noteStemFromPath(otherNorm).toLowerCase());
          }
        }

        if (parentDirRel === "") {
          occupiedLower.add("assets");
        }

        let candidateSlug = baseSlug;
        let suffix = 2;
        while (occupiedLower.has(candidateSlug.toLowerCase())) {
          candidateSlug = `${baseSlug}-${suffix}`;
          suffix += 1;
        }

        const pageTree = buildPageTree(get().tree, new Map());
        const matchedNode = findPageNodeByNotePath(pageTree, normPath);
        const childDirRel = normPath.replace(/\.md$/i, "");
        const node: PageTreeNode = matchedNode ?? {
          id: childDirRel,
          slug: currentStem,
          title: activeTitle,
          noteRelPath: normPath,
          childDirRel,
          hasCompanionDir: false,
          children: [],
        };

        return get().moveOrRenamePageNode(node, {
          newTitle: trimmedTitle,
          targetSlug: candidateSlug,
        });
      })();

      inFlightUntitledSyncs.set(tabId, promise);
      try {
        return await promise;
      } finally {
        inFlightUntitledSyncs.delete(tabId);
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
          if (deletedNote && noteNorm) {
            useInNoteAiStore.getState().removeByNotePath(noteNorm);
          }
          if (deletedDir && dirNorm) {
            useInNoteAiStore.getState().removeByNotePath(dirNorm);
          }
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

          for (const tab of get().openTabs) {
            if (matchesScope(tab, deletedNote, deletedDir)) {
              deletedTabIds.add(tab.id);
            }
          }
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
            const nextFocused = nextSplit ? state.focusedPane : "primary";
            const navState = pruneDeletedNavState(
              state,
              remainingTabs,
              nextActive,
              nextSplit,
              nextFocused,
              nextActiveFolderView,
              isDeletedPath,
            );

            return {
              openTabs: remainingTabs,
              activeTabId: nextActive,
              splitTabId: nextSplit,
              focusedPane: nextFocused,
              favorites: nextFavorites,
              folderViewModes: nextFolderViewModes,
              activeFolderView: nextActiveFolderView,
              ...navState,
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
        aiHubOpen: mode === "documents" ? state.aiHubOpen : false,
        ...(mode !== "documents"
          ? {
              pendingInNoteChatRestore: null,
              pendingAnchorHighlight: null,
            }
          : {}),
      }));
      if (mode === "documents") {
        if (!get().aiHubOpen) {
          recordActiveTabFallback();
        }
      } else {
        recordNavEntry({ kind: "folder_view", folderRel: normFolder, mode });
      }
    },

    syncFolderViewMode: (folderRel: string, mode: "table" | "kanban") => {
      const normFolder = normalizeVaultPath(folderRel);
      set((state) => {
        const isCurrentFolder =
          state.activeFolderView?.folderRel === normFolder;
        const nextNavCurrent =
          isCurrentFolder &&
          state.navCurrent?.kind === "folder_view" &&
          state.navCurrent.folderRel.toLowerCase() === normFolder.toLowerCase()
            ? { kind: "folder_view" as const, folderRel: normFolder, mode }
            : state.navCurrent;
        return {
          folderViewModes: {
            ...state.folderViewModes,
            [normFolder]: mode,
          },
          activeFolderView: isCurrentFolder
            ? { folderRel: normFolder, mode }
            : state.activeFolderView,
          navCurrent: nextNavCurrent,
        };
      });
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
        aiHubOpen: false,
        pendingInNoteChatRestore: null,
        pendingAnchorHighlight: null,
      }));
      if (resolvedMode === "documents") {
        recordActiveTabFallback();
      } else {
        recordNavEntry({
          kind: "folder_view",
          folderRel: normFolder,
          mode: resolvedMode,
        });
      }
    },

    closeFolderView: () => {
      set({
        activeFolderView: null,
        pendingInNoteChatRestore: null,
        pendingAnchorHighlight: null,
      });
      if (!get().aiHubOpen) {
        recordActiveTabFallback();
      }
    },

    openAiHub: (
      sessionId?: string | null,
      options?: { syncActivator?: boolean },
    ) => {
      const syncActivator = options?.syncActivator ?? true;
      const current = get();
      if (current.navCurrent?.kind === "ai_hub") {
        if (
          current.aiHubOpen &&
          (sessionId === undefined ||
            (sessionId ?? null) === (current.navCurrent.sessionId ?? null))
        ) {
          return;
        }
        const resolvedSessionId =
          sessionId !== undefined
            ? (sessionId ?? null)
            : (current.navCurrent.sessionId ?? null);
        set({
          aiHubOpen: true,
          navCurrent: { kind: "ai_hub", sessionId: resolvedSessionId },
          pendingAiHubSessionId: syncActivator ? resolvedSessionId : null,
          pendingInNoteChatRestore: null,
          pendingAnchorHighlight: null,
          ...(sessionId !== undefined ? { navForwardStack: [] } : {}),
        });
        if (syncActivator && resolvedSessionId) {
          aiHubSessionActivator?.(resolvedSessionId);
        }
        return;
      }

      const nextEntry: NavEntry = {
        kind: "ai_hub",
        sessionId: sessionId ?? null,
      };
      set((state) => ({
        aiHubOpen: true,
        navBackStack: state.navCurrent
          ? collapseNavStack([...state.navBackStack, state.navCurrent], nextEntry)
          : state.navBackStack,
        navForwardStack: [],
        navCurrent: nextEntry,
        pendingAiHubSessionId: syncActivator ? (sessionId ?? null) : null,
        pendingInNoteChatRestore: null,
        pendingAnchorHighlight: null,
      }));
      if (syncActivator && sessionId) {
        aiHubSessionActivator?.(sessionId);
      }
    },

    closeAiHub: () => {
      if (!get().aiHubOpen) {
        return;
      }
      set({
        aiHubOpen: false,
        pendingInNoteChatRestore: null,
        pendingAnchorHighlight: null,
      });
      const state = get();
      if (state.activeFolderView && state.activeFolderView.mode !== "documents") {
        recordNavEntry({
          kind: "folder_view",
          folderRel: state.activeFolderView.folderRel,
          mode: state.activeFolderView.mode,
        });
      } else {
        recordActiveTabFallback();
      }
    },

    clearPendingAiHubSessionId: () => {
      set({ pendingAiHubSessionId: null });
    },

    jumpToNoteAnchorFromDiscuss: (params) => {
      const normRel = normalizeVaultPath(params.relPath);
      if (!normRel || !params.chatId.trim() || !params.anchorBlockId.trim()) {
        return;
      }
      const chatEntry: NavEntry = {
        kind: "in_note_ai_chat",
        relPath: normRel,
        chatId: params.chatId,
      };
      const anchorEntry: NavEntry = normalizeNavEntry({
        kind: "note",
        relPath: normRel,
        anchorBlockId: params.anchorBlockId,
        anchorSnippet: params.anchorSnippet,
      });

      navSignalNonce += 1;
      const nonce = navSignalNonce;

      set((state) => {
        const cur = state.navCurrent;
        const shouldPushCurBeforeChat =
          cur !== null &&
          !navEntryEquals(cur, chatEntry) &&
          !(
            cur.kind === "note" &&
            !cur.anchorBlockId &&
            normalizeVaultPath(cur.relPath).toLowerCase() ===
              normRel.toLowerCase()
          ) &&
          !(
            cur.kind === "external" &&
            `external:${cur.externalId}`.toLowerCase() === normRel.toLowerCase()
          );
        const baseBack = shouldPushCurBeforeChat
          ? [...state.navBackStack, cur]
          : state.navBackStack;
        const hasTab = state.openTabs.some((t) => t.id === params.tabId);

        return {
          aiHubOpen: false,
          activeFolderView: null,
          ...(hasTab
            ? params.pane === "split"
              ? { splitTabId: params.tabId, focusedPane: "split" as const }
              : { activeTabId: params.tabId, focusedPane: "primary" as const }
            : {}),
          navBackStack: collapseNavStack([...baseBack, chatEntry], anchorEntry),
          navForwardStack: [],
          navCurrent: anchorEntry,
          pendingInNoteChatRestore: null,
          pendingAnchorHighlight: {
            relPath: normRel,
            blockId: params.anchorBlockId,
            snippet: params.anchorSnippet,
            nonce,
          },
        };
      });
    },

    clearPendingInNoteChatRestore: () => {
      set({ pendingInNoteChatRestore: null });
    },

    clearPendingAnchorHighlight: () => {
      set({ pendingAnchorHighlight: null });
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
          if (!isExternalTab(tab) && tab.isDirty && !isAutoSaveBlocked(tab)) {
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
        const remapAiPath = (relPath: string): string =>
          normalizeVaultPath(relPath).toLowerCase() === fromLower
            ? toClean
            : relPath;
        const remapAiMoved = (entry: NavEntry): NavEntry =>
          remapNavEntryPath(entry, remapAiPath);
        set((state) => {
          const nextCurrent = state.navCurrent
            ? remapAiMoved(state.navCurrent)
            : null;
          return {
            navBackStack: collapseNavStack(
              state.navBackStack.map(remapAiMoved),
              nextCurrent,
            ),
            navForwardStack: collapseNavStack(
              state.navForwardStack.map(remapAiMoved),
              nextCurrent,
            ),
            navCurrent: nextCurrent,
            pendingInNoteChatRestore: state.pendingInNoteChatRestore
              ? {
                  ...state.pendingInNoteChatRestore,
                  relPath: normalizeVaultPath(
                    remapAiPath(state.pendingInNoteChatRestore.relPath),
                  ),
                }
              : null,
            pendingAnchorHighlight: state.pendingAnchorHighlight
              ? {
                  ...state.pendingAnchorHighlight,
                  relPath: normalizeVaultPath(
                    remapAiPath(state.pendingAnchorHighlight.relPath),
                  ),
                }
              : null,
          };
        });
        useInNoteAiStore
          .getState()
          .renameNotePath(movedFromTo.fromRel, movedFromTo.toRel);
      }

      // 2. Close clean deleted tabs or flag dirty deleted tabs
      const deletedLowerSet = new Set(
        deletedPaths.map((p) => normalizeVaultPath(p).toLowerCase()).filter(Boolean),
      );
      if (deletedLowerSet.size > 0) {
        for (const delPath of deletedPaths) {
          useInNoteAiStore.getState().removeByNotePath(delPath);
        }
        const isAiDeletedPath = (path: string): boolean =>
          deletedLowerSet.has(normalizeVaultPath(path).toLowerCase());
        set((state) => {
          const nextCurrent =
            state.navCurrent && isNavEntryDeleted(state.navCurrent, isAiDeletedPath)
              ? null
              : state.navCurrent;
          return {
            navBackStack: pruneNavEntriesForDeletedPath(
              state.navBackStack,
              isAiDeletedPath,
              nextCurrent,
            ),
            navForwardStack: pruneNavEntriesForDeletedPath(
              state.navForwardStack,
              isAiDeletedPath,
              nextCurrent,
            ),
            navCurrent: nextCurrent,
            pendingInNoteChatRestore:
              state.pendingInNoteChatRestore &&
              isAiDeletedPath(state.pendingInNoteChatRestore.relPath)
                ? null
                : state.pendingInNoteChatRestore,
            pendingAnchorHighlight:
              state.pendingAnchorHighlight &&
              isAiDeletedPath(state.pendingAnchorHighlight.relPath)
                ? null
                : state.pendingAnchorHighlight,
          };
        });
      }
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
      useInNoteAiStore.getState().clearAll();
      set(createInitialDataState());
    },
  };
});
