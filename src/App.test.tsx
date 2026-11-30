import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { CommandPalette } from "./components/workspace/CommandPalette";
import { OutlineBacklinksDrawer } from "./components/workspace/OutlineBacklinksDrawer";
import { WorkspaceLayout } from "./components/workspace/WorkspaceLayout";
import * as tauriApi from "./lib/tauri";
import { useAiStore } from "./stores/aiStore";
import { useEditorStore } from "./stores/editorStore";
import { useMcpStore } from "./stores/mcpStore";
import { useVaultStore } from "./stores/vaultStore";

describe("App shell", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useAiStore.getState().resetStore();
    useMcpStore.getState().resetStore();
    useVaultStore.getState().resetStore?.();
    useEditorStore.setState({
      theme: "light",
      tabsEnabled: false,
      sidebarOpen: true,
      rightDrawerOpen: false,
      rightDrawerTab: "outline",
      commandPaletteOpen: false,
      headingsByTab: {},
      aiWorkspaceShortcut: "Ctrl+Shift+I",
      inNoteAiShortcut: "Ctrl+J",
    });
    useEditorStore.getState().clearToast();
  });

  it("renders MyNotion onboarding title, airy WelcomeScreen actions, theme toggle, and Tauri window controls", async () => {
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "getRecentVaults").mockResolvedValue([]);
    vi.spyOn(tauriApi, "setGlobalSetting").mockResolvedValue();

    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<App />);
    });
    expect(screen.getByText("MyNotion")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /Open Existing Folder/i }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /Create New Vault/i }),
    ).toBeTruthy();
    // Window controls are hidden outside Tauri runtime
    expect(screen.queryByRole("button", { name: "Minimize window" })).toBeNull();

    // Theme toggle works cleanly on WelcomeScreen
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Toggle Light/Dark theme" }),
      );
    });
    expect(useEditorStore.getState().theme).toBe("dark");

    // In Tauri runtime, WelcomeScreen top bar exposes frameless WindowControls
    vi.spyOn(tauriApi, "isTauriRuntime").mockReturnValue(true);
    vi.spyOn(tauriApi, "isWindowMaximized").mockResolvedValue(false);
    vi.spyOn(tauriApi, "getAppHealth").mockResolvedValue({
      version: "0.1.0",
      platform: "windows",
    });

    await act(async () => {
      view.rerender(<App />);
    });
    expect(
      await screen.findByRole("button", { name: "Minimize window" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close window" })).toBeTruthy();
  });

  it("opens General settings from Sidebar footer and Ctrl+, while AI Panel opens AI Models", async () => {
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});

    render(<WorkspaceLayout />);

    // 1. Sidebar footer Settings button opens General tab
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    await waitFor(() => {
      expect(
        screen.getByRole("tab", { name: "General" }).getAttribute("aria-selected"),
      ).toBe("true");
    });
    expect(
      screen.getByRole("switch", { name: "Navigation Tabs" }),
    ).toBeTruthy();

    // Switch manually to MCP tab then close, then verify Ctrl+, opens General again
    fireEvent.click(screen.getByRole("tab", { name: "MCP Servers" }));
    fireEvent.click(screen.getByRole("button", { name: "Close Settings" }));

    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    await waitFor(() => {
      expect(
        screen.getByRole("tab", { name: "General" }).getAttribute("aria-selected"),
      ).toBe("true");
    });
    fireEvent.click(screen.getByRole("button", { name: "Close Settings" }));

    // 2. Left Sidebar AI Workspace "Configure Model" pill opens AI Models ("llm") tab and "0 MCP" opens MCP Servers ("mcp") tab
    fireEvent.click(screen.getByRole("button", { name: /^AI$/i }));
    const configureModelBtn = await screen.findByRole("button", {
      name: "Configure Model",
    });
    expect(screen.queryByRole("button", { name: "Add Model" })).toBeNull();
    await act(async () => {
      fireEvent.click(configureModelBtn);
    });
    await waitFor(() => {
      expect(
        screen.getByRole("tab", { name: "AI Models" }).getAttribute("aria-selected"),
      ).toBe("true");
    });
    fireEvent.click(screen.getByRole("button", { name: "Close Settings" }));

    const mcpPillBtn = screen.getByRole("button", {
      name: "Active MCP servers: 0",
    });
    await act(async () => {
      fireEvent.click(mcpPillBtn);
    });
    await waitFor(() => {
      expect(
        screen.getByRole("tab", { name: "MCP Servers" }).getAttribute("aria-selected"),
      ).toBe("true");
    });
  });

  it("renders CommandPalette without decorative emojis and shows word/char stats in OutlineBacklinksDrawer", async () => {
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([
      {
        rel_path: "Architecture.md",
        title: "Architecture",
        icon: "🧱",
        snippet: "Local <mark>Markdown</mark> engine",
        score: 1,
        tags: ["design"],
        frontmatter: {},
      },
    ]);
    vi.spyOn(tauriApi, "getBacklinks").mockResolvedValue([]);

    useVaultStore.setState({
      openTabs: [
        {
          id: "tab-arch",
          relPath: "Architecture.md",
          title: "Architecture",
          icon: "🧱",
          cover: null,
          fullWidth: false,
          content: "---\ntitle: Architecture\n---\n\nHello Apple Editorial\n",
          savedContent: "---\ntitle: Architecture\n---\n\nHello Apple Editorial\n",
          diskHash: "h-arch",
          diskMtimeMs: 1000,
          isDirty: false,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
      activeTabId: "tab-arch",
    });
    useEditorStore.setState({
      commandPaletteOpen: true,
      rightDrawerOpen: true,
      rightDrawerTab: "outline",
      headingsByTab: {
        "tab-arch": [{ id: "h-1", text: "Overview", level: 1, pos: 1, collapsed: false }],
      },
    });

    render(
      <div>
        <CommandPalette />
        <OutlineBacklinksDrawer />
      </div>,
    );

    await waitFor(() => {
      expect(screen.getByText("Architecture.md")).toBeTruthy();
    });
    // Zero decorative emojis rendered even when hit.icon is present
    expect(screen.queryByText("🧱")).toBeNull();

    // Outline drawer header displays quiet word & char count for the active note body
    const statsEl = screen.getByTestId("outline-note-stats");
    expect(statsEl.textContent).toContain("3 words · 21 chars");
  });
});
