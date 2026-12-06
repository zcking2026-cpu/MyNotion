import type { Editor } from "@tiptap/core";
import { create } from "zustand";
import type { TocHeading } from "../components/editor/types";
import {
  DEFAULT_AI_WORKSPACE_SHORTCUT,
  DEFAULT_IN_NOTE_AI_SHORTCUT,
  validateAiShortcut,
} from "../lib/shortcuts";
import {
  getGlobalSetting,
  setGlobalSetting,
  setVersionRetentionLimit as apiSetVersionRetentionLimit,
} from "../lib/tauri";

export type NotionTheme = "light" | "dark";
export type RightDrawerTab = "outline" | "backlinks";
export type EditorViewMode = "visual" | "split" | "source";
export type PreviewScrollHandler = (heading: TocHeading) => void;

export const DEFAULT_VERSION_RETENTION_LIMIT = 30;
export const EDITOR_VIEW_MODE_SETTING_KEY = "ui.editor_view_mode";
export const AI_WORKSPACE_SHORTCUT_SETTING_KEY = "shortcuts.ai_workspace";
export const IN_NOTE_AI_SHORTCUT_SETTING_KEY = "shortcuts.in_note_ai";

function normalizeEditorViewMode(raw: string | null | undefined): EditorViewMode {
  if (raw === "split" || raw === "source") {
    return raw;
  }
  return "visual";
}

function clampVersionRetentionLimit(limit: number): number {
  const safe = Number.isFinite(limit) ? limit : DEFAULT_VERSION_RETENTION_LIMIT;
  return Math.max(5, Math.min(200, Math.round(safe)));
}

export interface StatusToast {
  message: string;
  kind: "info" | "warning" | "error";
}

export interface EditorUiState {
  theme: NotionTheme;
  tabsEnabled: boolean;
  editorViewMode: EditorViewMode;
  sidebarOpen: boolean;
  rightDrawerOpen: boolean;
  rightDrawerTab: RightDrawerTab;
  commandPaletteOpen: boolean;
  headingsByTab: Record<string, TocHeading[]>;
  statusToast: StatusToast | null;
  versionRetentionLimit: number;
  focusTitleTabId: string | null;
  aiWorkspaceShortcut: string;
  inNoteAiShortcut: string;

  hydrateUiSettings: () => Promise<void>;
  hydrateTheme: () => Promise<void>;
  setTheme: (theme: NotionTheme) => Promise<void>;
  toggleTheme: () => Promise<void>;
  setTabsEnabled: (enabled: boolean) => Promise<void>;
  setEditorViewMode: (mode: EditorViewMode) => Promise<void>;
  cycleEditorViewMode: () => Promise<void>;
  setVersionRetentionLimit: (limit: number) => Promise<void>;
  setAiWorkspaceShortcut: (shortcut: string) => Promise<void>;
  setInNoteAiShortcut: (shortcut: string) => Promise<void>;
  resetAiShortcuts: () => Promise<void>;
  setFocusTitleTabId: (id: string | null) => void;
  setSidebarOpen: (open: boolean) => void;
  toggleSidebar: () => void;
  setRightDrawerOpen: (open: boolean) => void;
  setRightDrawerTab: (tab: RightDrawerTab) => void;
  toggleRightDrawer: (tab?: RightDrawerTab) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  toggleCommandPalette: () => void;
  setHeadingsForTab: (tabId: string, headings: TocHeading[]) => void;
  showToast: (message: string, kind?: StatusToast["kind"]) => void;
  clearToast: () => void;
}

const editorRefMap = new Map<string, Editor>();
const previewScrollHandlerMap = new Map<string, PreviewScrollHandler>();
let toastTimer: ReturnType<typeof setTimeout> | null = null;

export function registerTabEditor(
  tabId: string,
  editor: Editor | null,
  pane: "primary" | "split" = "primary",
): void {
  const key = `${pane}:${tabId}`;
  if (editor) {
    editorRefMap.set(key, editor);
  } else {
    editorRefMap.delete(key);
  }
}

export function registerTabPreviewScrollHandler(
  tabId: string,
  handler: PreviewScrollHandler | null,
  pane: "primary" | "split" = "primary",
): void {
  const key = `${pane}:${tabId}`;
  if (handler) {
    previewScrollHandlerMap.set(key, handler);
  } else {
    previewScrollHandlerMap.delete(key);
  }
}

export function getTabEditor(
  tabId: string,
  pane: "primary" | "split" = "primary",
): Editor | null {
  return (
    editorRefMap.get(`${pane}:${tabId}`) ??
    editorRefMap.get(`primary:${tabId}`) ??
    null
  );
}

export function scrollToEditorHeading(
  tabId: string,
  heading: TocHeading,
  pane: "primary" | "split" = "primary",
): void {
  const editor = getTabEditor(tabId, pane);
  if (editor && !editor.isDestroyed) {
    const targetPos = Math.min(heading.pos + 1, editor.state.doc.content.size);
    editor.chain().focus().setTextSelection(targetPos).scrollIntoView().run();
    return;
  }
  const previewHandler =
    previewScrollHandlerMap.get(`${pane}:${tabId}`) ??
    previewScrollHandlerMap.get(`primary:${tabId}`) ??
    null;
  previewHandler?.(heading);
}

function applyThemeToDocument(theme: NotionTheme): void {
  if (typeof document === "undefined") {
    return;
  }
  const root = document.documentElement;
  root.setAttribute("data-theme", theme);
  if (theme === "dark") {
    root.classList.add("dark");
  } else {
    root.classList.remove("dark");
  }
}

export const useEditorStore = create<EditorUiState>((set, get) => ({
  theme: "light",
  tabsEnabled: false,
  editorViewMode: "visual",
  sidebarOpen: true,
  rightDrawerOpen: false,
  rightDrawerTab: "outline",
  commandPaletteOpen: false,
  headingsByTab: {},
  statusToast: null,
  versionRetentionLimit: DEFAULT_VERSION_RETENTION_LIMIT,
  focusTitleTabId: null,
  aiWorkspaceShortcut: DEFAULT_AI_WORKSPACE_SHORTCUT,
  inNoteAiShortcut: DEFAULT_IN_NOTE_AI_SHORTCUT,

  hydrateUiSettings: async () => {
    try {
      const [
        savedTheme,
        savedTabs,
        savedEditorViewMode,
        savedVersionLimit,
        savedAiWorkspaceShortcut,
        savedInNoteAiShortcut,
      ] = await Promise.all([
        getGlobalSetting("ui.theme"),
        getGlobalSetting("ui.tabs_enabled"),
        getGlobalSetting(EDITOR_VIEW_MODE_SETTING_KEY),
        getGlobalSetting("versions.max_per_note"),
        getGlobalSetting(AI_WORKSPACE_SHORTCUT_SETTING_KEY),
        getGlobalSetting(IN_NOTE_AI_SHORTCUT_SETTING_KEY),
      ]);
      const nextTheme: NotionTheme = savedTheme === "dark" ? "dark" : "light";
      const nextTabsEnabled = savedTabs === "true";
      const nextEditorViewMode = normalizeEditorViewMode(savedEditorViewMode);
      const parsedLimit =
        savedVersionLimit !== null
          ? Number.parseInt(savedVersionLimit, 10)
          : Number.NaN;
      const nextVersionRetentionLimit = Number.isFinite(parsedLimit)
        ? clampVersionRetentionLimit(parsedLimit)
        : DEFAULT_VERSION_RETENTION_LIMIT;

      const wsValidation = savedAiWorkspaceShortcut
        ? validateAiShortcut(savedAiWorkspaceShortcut)
        : null;
      let nextAiWorkspaceShortcut =
        wsValidation?.valid && wsValidation.normalized
          ? wsValidation.normalized
          : DEFAULT_AI_WORKSPACE_SHORTCUT;

      const noteValidation = savedInNoteAiShortcut
        ? validateAiShortcut(savedInNoteAiShortcut, nextAiWorkspaceShortcut)
        : null;
      let nextInNoteAiShortcut =
        noteValidation?.valid && noteValidation.normalized
          ? noteValidation.normalized
          : DEFAULT_IN_NOTE_AI_SHORTCUT;

      if (nextAiWorkspaceShortcut === nextInNoteAiShortcut) {
        nextAiWorkspaceShortcut = DEFAULT_AI_WORKSPACE_SHORTCUT;
        nextInNoteAiShortcut = DEFAULT_IN_NOTE_AI_SHORTCUT;
      }

      applyThemeToDocument(nextTheme);
      const state = get();
      if (
        state.theme !== nextTheme ||
        state.tabsEnabled !== nextTabsEnabled ||
        state.editorViewMode !== nextEditorViewMode ||
        state.versionRetentionLimit !== nextVersionRetentionLimit ||
        state.aiWorkspaceShortcut !== nextAiWorkspaceShortcut ||
        state.inNoteAiShortcut !== nextInNoteAiShortcut
      ) {
        set({
          theme: nextTheme,
          tabsEnabled: nextTabsEnabled,
          editorViewMode: nextEditorViewMode,
          versionRetentionLimit: nextVersionRetentionLimit,
          aiWorkspaceShortcut: nextAiWorkspaceShortcut,
          inNoteAiShortcut: nextInNoteAiShortcut,
        });
      }
    } catch {
      applyThemeToDocument("light");
    }
  },

  hydrateTheme: async () => {
    await get().hydrateUiSettings();
  },

  setTheme: async (theme: NotionTheme) => {
    applyThemeToDocument(theme);
    set({ theme });
    try {
      await setGlobalSetting("ui.theme", theme);
    } catch {
      // Ignore persistence error outside Tauri
    }
  },

  toggleTheme: async () => {
    const next: NotionTheme = get().theme === "dark" ? "light" : "dark";
    await get().setTheme(next);
  },

  setTabsEnabled: async (enabled: boolean) => {
    set({ tabsEnabled: enabled });
    try {
      await setGlobalSetting("ui.tabs_enabled", enabled ? "true" : "false");
    } catch {
      // Ignore persistence error outside Tauri
    }
  },

  setEditorViewMode: async (mode: EditorViewMode) => {
    const next = normalizeEditorViewMode(mode);
    set({ editorViewMode: next });
    try {
      await setGlobalSetting(EDITOR_VIEW_MODE_SETTING_KEY, next);
    } catch {
      // Ignore persistence error outside Tauri
    }
  },

  cycleEditorViewMode: async () => {
    const current = get().editorViewMode;
    const next: EditorViewMode =
      current === "visual" ? "split" : current === "split" ? "source" : "visual";
    await get().setEditorViewMode(next);
  },

  setVersionRetentionLimit: async (limit: number) => {
    const clamped = clampVersionRetentionLimit(limit);
    set({ versionRetentionLimit: clamped });
    try {
      const persisted = await apiSetVersionRetentionLimit(clamped);
      if (
        typeof persisted === "number" &&
        Number.isFinite(persisted) &&
        persisted !== get().versionRetentionLimit
      ) {
        set({ versionRetentionLimit: clampVersionRetentionLimit(persisted) });
      }
    } catch {
      // Ignore persistence error outside Tauri
    }
  },

  setAiWorkspaceShortcut: async (shortcut: string) => {
    const validation = validateAiShortcut(shortcut, get().inNoteAiShortcut);
    if (!validation.valid || !validation.normalized) {
      return;
    }
    set({ aiWorkspaceShortcut: validation.normalized });
    try {
      await setGlobalSetting(
        AI_WORKSPACE_SHORTCUT_SETTING_KEY,
        validation.normalized,
      );
    } catch {
      // Ignore persistence error outside Tauri
    }
  },

  setInNoteAiShortcut: async (shortcut: string) => {
    const validation = validateAiShortcut(
      shortcut,
      get().aiWorkspaceShortcut,
    );
    if (!validation.valid || !validation.normalized) {
      return;
    }
    set({ inNoteAiShortcut: validation.normalized });
    try {
      await setGlobalSetting(
        IN_NOTE_AI_SHORTCUT_SETTING_KEY,
        validation.normalized,
      );
    } catch {
      // Ignore persistence error outside Tauri
    }
  },

  resetAiShortcuts: async () => {
    set({
      aiWorkspaceShortcut: DEFAULT_AI_WORKSPACE_SHORTCUT,
      inNoteAiShortcut: DEFAULT_IN_NOTE_AI_SHORTCUT,
    });
    try {
      await Promise.all([
        setGlobalSetting(
          AI_WORKSPACE_SHORTCUT_SETTING_KEY,
          DEFAULT_AI_WORKSPACE_SHORTCUT,
        ),
        setGlobalSetting(
          IN_NOTE_AI_SHORTCUT_SETTING_KEY,
          DEFAULT_IN_NOTE_AI_SHORTCUT,
        ),
      ]);
    } catch {
      // Ignore persistence error outside Tauri
    }
  },

  setFocusTitleTabId: (id: string | null) => set({ focusTitleTabId: id }),

  setSidebarOpen: (open: boolean) => set({ sidebarOpen: open }),
  toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),

  setRightDrawerOpen: (open: boolean) => set({ rightDrawerOpen: open }),
  setRightDrawerTab: (tab: RightDrawerTab) => set({ rightDrawerTab: tab }),
  toggleRightDrawer: (tab?: RightDrawerTab) =>
    set((s) => {
      if (tab && (!s.rightDrawerOpen || s.rightDrawerTab !== tab)) {
        return { rightDrawerOpen: true, rightDrawerTab: tab };
      }
      return { rightDrawerOpen: !s.rightDrawerOpen };
    }),

  setCommandPaletteOpen: (open: boolean) => set({ commandPaletteOpen: open }),
  toggleCommandPalette: () =>
    set((s) => ({ commandPaletteOpen: !s.commandPaletteOpen })),

  setHeadingsForTab: (tabId: string, headings: TocHeading[]) =>
    set((s) => ({
      headingsByTab: {
        ...s.headingsByTab,
        [tabId]: headings,
      },
    })),

  showToast: (message: string, kind: StatusToast["kind"] = "info") => {
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
    }
    set({ statusToast: { message, kind } });
    toastTimer = setTimeout(() => {
      toastTimer = null;
      set({ statusToast: null });
    }, 3500);
  },

  clearToast: () => {
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    set({ statusToast: null });
  },
}));
