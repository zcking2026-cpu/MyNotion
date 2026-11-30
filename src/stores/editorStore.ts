import type { Editor } from "@tiptap/core";
import { create } from "zustand";
import type { TocHeading } from "../components/editor/types";
import {
  getGlobalSetting,
  setGlobalSetting,
  setVersionRetentionLimit as apiSetVersionRetentionLimit,
} from "../lib/tauri";

export type NotionTheme = "light" | "dark";
export type RightDrawerTab = "outline" | "backlinks";

export const DEFAULT_VERSION_RETENTION_LIMIT = 30;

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
  sidebarOpen: boolean;
  rightDrawerOpen: boolean;
  rightDrawerTab: RightDrawerTab;
  rightAiPanelOpen: boolean;
  commandPaletteOpen: boolean;
  headingsByTab: Record<string, TocHeading[]>;
  statusToast: StatusToast | null;
  versionRetentionLimit: number;
  focusTitleTabId: string | null;

  hydrateUiSettings: () => Promise<void>;
  hydrateTheme: () => Promise<void>;
  setTheme: (theme: NotionTheme) => Promise<void>;
  toggleTheme: () => Promise<void>;
  setTabsEnabled: (enabled: boolean) => Promise<void>;
  setVersionRetentionLimit: (limit: number) => Promise<void>;
  setFocusTitleTabId: (id: string | null) => void;
  setSidebarOpen: (open: boolean) => void;
  toggleSidebar: () => void;
  setRightDrawerOpen: (open: boolean) => void;
  setRightDrawerTab: (tab: RightDrawerTab) => void;
  toggleRightDrawer: (tab?: RightDrawerTab) => void;
  setRightAiPanelOpen: (open: boolean) => void;
  toggleRightAiPanel: () => void;
  setCommandPaletteOpen: (open: boolean) => void;
  toggleCommandPalette: () => void;
  setHeadingsForTab: (tabId: string, headings: TocHeading[]) => void;
  showToast: (message: string, kind?: StatusToast["kind"]) => void;
  clearToast: () => void;
}

const editorRefMap = new Map<string, Editor>();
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
  if (!editor || editor.isDestroyed) {
    return;
  }
  const targetPos = Math.min(heading.pos + 1, editor.state.doc.content.size);
  editor.chain().focus().setTextSelection(targetPos).scrollIntoView().run();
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
  sidebarOpen: true,
  rightDrawerOpen: false,
  rightDrawerTab: "outline",
  rightAiPanelOpen: false,
  commandPaletteOpen: false,
  headingsByTab: {},
  statusToast: null,
  versionRetentionLimit: DEFAULT_VERSION_RETENTION_LIMIT,
  focusTitleTabId: null,

  hydrateUiSettings: async () => {
    try {
      const [savedTheme, savedTabs, savedVersionLimit] = await Promise.all([
        getGlobalSetting("ui.theme"),
        getGlobalSetting("ui.tabs_enabled"),
        getGlobalSetting("versions.max_per_note"),
      ]);
      const nextTheme: NotionTheme = savedTheme === "dark" ? "dark" : "light";
      const nextTabsEnabled = savedTabs === "true";
      const parsedLimit =
        savedVersionLimit !== null
          ? Number.parseInt(savedVersionLimit, 10)
          : Number.NaN;
      const nextVersionRetentionLimit = Number.isFinite(parsedLimit)
        ? clampVersionRetentionLimit(parsedLimit)
        : DEFAULT_VERSION_RETENTION_LIMIT;
      applyThemeToDocument(nextTheme);
      const state = get();
      if (
        state.theme !== nextTheme ||
        state.tabsEnabled !== nextTabsEnabled ||
        state.versionRetentionLimit !== nextVersionRetentionLimit
      ) {
        set({
          theme: nextTheme,
          tabsEnabled: nextTabsEnabled,
          versionRetentionLimit: nextVersionRetentionLimit,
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

  setRightAiPanelOpen: (open: boolean) => set({ rightAiPanelOpen: open }),
  toggleRightAiPanel: () =>
    set((s) => ({ rightAiPanelOpen: !s.rightAiPanelOpen })),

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
