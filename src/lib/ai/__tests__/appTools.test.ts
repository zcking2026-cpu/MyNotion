import { describe, expect, it, vi } from "vitest";
import {
  APP_TOOL_DEFINITIONS,
  ALWAYS_CONFIRM_TOOL_NAMES,
  createAppToolExecutor,
  executeAppTool,
  type AppToolHost,
  type AppWorkspaceStateSnapshot,
  type PendingPostTurnAction,
} from "../appTools";

function createMockHost(
  overrides?: Partial<AppWorkspaceStateSnapshot>,
): {
  host: AppToolHost;
  state: AppWorkspaceStateSnapshot;
  queued: PendingPostTurnAction[];
  toggleFavorite: ReturnType<typeof vi.fn>;
  setTheme: ReturnType<typeof vi.fn>;
  setTabsEnabled: ReturnType<typeof vi.fn>;
  setSidebarOpen: ReturnType<typeof vi.fn>;
  setRightDrawerOpen: ReturnType<typeof vi.fn>;
  setRightDrawerTab: ReturnType<typeof vi.fn>;
  setVersionRetentionLimit: ReturnType<typeof vi.fn>;
} {
  const state: AppWorkspaceStateSnapshot = {
    vaultPath: "D:/Notes/MyVault",
    vaultName: "MyVault",
    openTabs: [
      { id: "tab-1", relPath: "notes/readme.md", title: "README", isDirty: false },
    ],
    activeTabId: "tab-1",
    splitTabId: null,
    favorites: ["notes/readme.md"],
    notesCatalog: [
      { relPath: "notes/readme.md", title: "README", fileStem: "readme" },
      { relPath: "Projects/Q3/plan.md", title: "Q3 Plan", fileStem: "plan" },
      { relPath: "inbox.md", title: "Inbox", fileStem: "inbox" },
    ],
    tree: [
      {
        rel_path: "notes",
        name: "notes",
        is_dir: true,
        mtime_ms: 1000,
        children: [
          {
            rel_path: "notes/readme.md",
            name: "readme.md",
            is_dir: false,
            mtime_ms: 1000,
            children: [],
          },
        ],
      },
      {
        rel_path: "Projects",
        name: "Projects",
        is_dir: true,
        mtime_ms: 1000,
        children: [
          {
            rel_path: "Projects/Q3",
            name: "Q3",
            is_dir: true,
            mtime_ms: 1000,
            children: [],
          },
        ],
      },
    ],
    activeFolderView: null,
    aiHubOpen: true,
    canNavigateBack: true,
    canNavigateForward: false,
    ui: {
      theme: "light",
      tabsEnabled: true,
      sidebarOpen: true,
      rightDrawerOpen: false,
      rightDrawerTab: "outline",
      versionRetentionLimit: 30,
    },
    ...overrides,
  };

  const queued: PendingPostTurnAction[] = [];

  const toggleFavorite = vi.fn(async (relPath: string) => {
    const idx = state.favorites.findIndex(
      (f) => f.toLowerCase() === relPath.toLowerCase(),
    );
    if (idx >= 0) {
      state.favorites.splice(idx, 1);
    } else {
      state.favorites.push(relPath);
    }
  });
  const setTheme = vi.fn(async (theme: "light" | "dark") => {
    state.ui.theme = theme;
  });
  const setTabsEnabled = vi.fn(async (enabled: boolean) => {
    state.ui.tabsEnabled = enabled;
  });
  const setSidebarOpen = vi.fn((open: boolean) => {
    state.ui.sidebarOpen = open;
  });
  const setRightDrawerOpen = vi.fn((open: boolean) => {
    state.ui.rightDrawerOpen = open;
  });
  const setRightDrawerTab = vi.fn((tab: "outline" | "backlinks") => {
    state.ui.rightDrawerTab = tab;
  });
  const setVersionRetentionLimit = vi.fn(async (limit: number) => {
    state.ui.versionRetentionLimit = limit;
  });

  const host: AppToolHost = {
    getWorkspaceState: () => state,
    toggleFavorite,
    setTheme,
    setTabsEnabled,
    setSidebarOpen,
    setRightDrawerOpen,
    setRightDrawerTab,
    setVersionRetentionLimit,
    queuePostTurnAction: (action) => {
      queued.push(action);
    },
  };

  return {
    host,
    state,
    queued,
    toggleFavorite,
    setTheme,
    setTabsEnabled,
    setSidebarOpen,
    setRightDrawerOpen,
    setRightDrawerTab,
    setVersionRetentionLimit,
  };
}

describe("appTools", () => {
  it("exposes 7 non-mutating always_allow app tool definitions and ALWAYS_CONFIRM_TOOL_NAMES", () => {
    expect(APP_TOOL_DEFINITIONS).toHaveLength(7);
    expect(APP_TOOL_DEFINITIONS.map((t) => t.name)).toEqual([
      "app_get_workspace_state",
      "app_open_note",
      "app_open_folder_view",
      "app_toggle_favorite",
      "app_set_ui_preferences",
      "app_open_modal",
      "app_navigate",
    ]);
    for (const def of APP_TOOL_DEFINITIONS) {
      expect(def.source).toBe("app");
      expect(def.mutating).toBe(false);
      expect(def.default_policy).toBe("always_allow");
    }
    expect(ALWAYS_CONFIRM_TOOL_NAMES.has("delete_note")).toBe(true);
  });

  it("executes app_get_workspace_state immediately with full workspace summary", async () => {
    const { host, queued } = createMockHost();
    const res = await executeAppTool("app_get_workspace_state", {}, host);
    expect(typeof res).toBe("object");
    if (typeof res === "string") throw new Error("expected object output");
    expect(res.isError).toBe(false);
    const data = JSON.parse(res.content ?? "{}");
    expect(data.vault_name).toBe("MyVault");
    expect(data.active_note).toEqual({
      rel_path: "notes/readme.md",
      title: "README",
      is_dirty: false,
    });
    expect(data.root_folders).toEqual(["notes", "Projects"]);
    expect(data.favorites).toEqual(["notes/readme.md"]);
    expect(data.theme).toBe("light");
    expect(data.tabs_enabled).toBe(true);
    expect(data.right_drawer).toBe("closed");
    expect(data.version_retention_limit).toBe(30);
    expect(queued).toHaveLength(0);
  });

  it("validates app_open_note immediately and defers UI navigation via queuePostTurnAction", async () => {
    const { host, queued } = createMockHost();
    const exec = createAppToolExecutor(host);

    const okRes = await exec("app_open_note", {
      rel_path: "[[Projects/Q3/plan]]",
      pane: "split",
    });
    expect(typeof okRes === "object" && okRes.isError).toBe(false);
    expect(queued).toEqual([
      {
        kind: "open_note",
        relPath: "Projects/Q3/plan.md",
        title: "Q3 Plan",
        pane: "split",
      },
    ]);

    const missingRes = await exec("app_open_note", { rel_path: "does-not-exist.md" });
    expect(typeof missingRes === "object" && missingRes.isError).toBe(true);
    expect(queued).toHaveLength(1);

    const badPaneRes = await exec("app_open_note", {
      rel_path: "inbox.md",
      pane: "floating",
    });
    expect(typeof badPaneRes === "object" && badPaneRes.isError).toBe(true);
    expect(queued).toHaveLength(1);
  });

  it("validates app_open_folder_view and defers folder view action", async () => {
    const { host, queued } = createMockHost();

    const okRes = await executeAppTool(
      "app_open_folder_view",
      { folder_rel: "projects/q3", mode: "kanban" },
      host,
    );
    expect(typeof okRes === "object" && okRes.isError).toBe(false);
    expect(queued).toEqual([
      { kind: "open_folder_view", folderRel: "Projects/Q3", mode: "kanban" },
    ]);

    const rootRes = await executeAppTool(
      "app_open_folder_view",
      { folder_rel: "", mode: "table" },
      host,
    );
    expect(typeof rootRes === "object" && rootRes.isError).toBe(false);
    expect(queued[1]).toEqual({
      kind: "open_folder_view",
      folderRel: "",
      mode: "table",
    });

    const missingFolder = await executeAppTool(
      "app_open_folder_view",
      { folder_rel: "MissingDir", mode: "table" },
      host,
    );
    expect(typeof missingFolder === "object" && missingFolder.isError).toBe(true);

    const badMode = await executeAppTool(
      "app_open_folder_view",
      { folder_rel: "Projects", mode: "calendar" },
      host,
    );
    expect(typeof badMode === "object" && badMode.isError).toBe(true);
    expect(queued).toHaveLength(2);
  });

  it("executes app_toggle_favorite immediately with idempotent boolean handling", async () => {
    const { host, state, toggleFavorite } = createMockHost();

    // Already favorited + favorite: true -> idempotent no-op
    const noopRes = await executeAppTool(
      "app_toggle_favorite",
      { rel_path: "notes/readme.md", favorite: true },
      host,
    );
    expect(typeof noopRes === "object" && noopRes.isError).toBe(false);
    expect(toggleFavorite).not.toHaveBeenCalled();

    // Favorite an unfavorited note
    const addRes = await executeAppTool(
      "app_toggle_favorite",
      { rel_path: "inbox.md", favorite: true },
      host,
    );
    expect(typeof addRes === "object" && addRes.isError).toBe(false);
    expect(toggleFavorite).toHaveBeenCalledWith("inbox.md");
    expect(state.favorites).toContain("inbox.md");

    // Toggle without boolean removes it
    const toggleRes = await executeAppTool(
      "app_toggle_favorite",
      { rel_path: "inbox.md" },
      host,
    );
    expect(typeof toggleRes === "object" && toggleRes.isError).toBe(false);
    expect(state.favorites).not.toContain("inbox.md");

    const badRes = await executeAppTool(
      "app_toggle_favorite",
      { rel_path: "missing.md" },
      host,
    );
    expect(typeof badRes === "object" && badRes.isError).toBe(true);
  });

  it("applies app_set_ui_preferences immediately and validates atomically", async () => {
    const {
      host,
      state,
      setTheme,
      setTabsEnabled,
      setSidebarOpen,
      setRightDrawerOpen,
      setRightDrawerTab,
      setVersionRetentionLimit,
    } = createMockHost();

    const invalid = await executeAppTool(
      "app_set_ui_preferences",
      { theme: "dark", right_drawer: "invalid_drawer" },
      host,
    );
    expect(typeof invalid === "object" && invalid.isError).toBe(true);
    expect(setTheme).not.toHaveBeenCalled();

    const invalidFloatLimit = await executeAppTool(
      "app_set_ui_preferences",
      { version_retention_limit: 25.5 },
      host,
    );
    expect(typeof invalidFloatLimit === "object" && invalidFloatLimit.isError).toBe(true);
    expect(setVersionRetentionLimit).not.toHaveBeenCalled();

    const empty = await executeAppTool("app_set_ui_preferences", {}, host);
    expect(typeof empty === "object" && empty.isError).toBe(true);

    const res = await executeAppTool(
      "app_set_ui_preferences",
      {
        theme: "dark",
        tabs_enabled: false,
        sidebar_open: false,
        right_drawer: "backlinks",
        version_retention_limit: 50,
      },
      host,
    );
    expect(typeof res === "object" && res.isError).toBe(false);
    expect(setTheme).toHaveBeenCalledWith("dark");
    expect(setTabsEnabled).toHaveBeenCalledWith(false);
    expect(setSidebarOpen).toHaveBeenCalledWith(false);
    expect(setRightDrawerTab).toHaveBeenCalledWith("backlinks");
    expect(setRightDrawerOpen).toHaveBeenCalledWith(true);
    expect(setVersionRetentionLimit).toHaveBeenCalledWith(50);
    expect(state.ui.theme).toBe("dark");
    expect(state.ui.rightDrawerOpen).toBe(true);

    await executeAppTool(
      "app_set_ui_preferences",
      { right_drawer: "closed" },
      host,
    );
    expect(state.ui.rightDrawerOpen).toBe(false);
  });

  it("validates app_open_modal and app_navigate and defers them via queuePostTurnAction", async () => {
    const { host, queued } = createMockHost();

    const settingsRes = await executeAppTool(
      "app_open_modal",
      { modal: "settings", settings_tab: "llm" },
      host,
    );
    expect(typeof settingsRes === "object" && settingsRes.isError).toBe(false);
    expect(queued[0]).toEqual({
      kind: "open_modal",
      modal: "settings",
      relPath: undefined,
      settingsTab: "llm",
    });

    const historyRes = await executeAppTool(
      "app_open_modal",
      { modal: "version_history", rel_path: "inbox.md" },
      host,
    );
    expect(typeof historyRes === "object" && historyRes.isError).toBe(false);
    expect(queued[1]).toEqual({
      kind: "open_modal",
      modal: "version_history",
      relPath: "inbox.md",
      settingsTab: undefined,
    });

    const badModal = await executeAppTool(
      "app_open_modal",
      { modal: "export", rel_path: "missing.md" },
      host,
    );
    expect(typeof badModal === "object" && badModal.isError).toBe(true);

    const navBack = await executeAppTool(
      "app_navigate",
      { direction: "back" },
      host,
    );
    expect(typeof navBack === "object" && navBack.isError).toBe(false);
    expect(queued[2]).toEqual({ kind: "navigate", direction: "back" });

    // canNavigateForward is false -> clean error without queuing
    const navForward = await executeAppTool(
      "app_navigate",
      { direction: "forward" },
      host,
    );
    expect(typeof navForward === "object" && navForward.isError).toBe(true);
    expect(queued).toHaveLength(3);
  });
});
