import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as tauriApi from "../../../lib/tauri";
import { useEditorStore } from "../../../stores/editorStore";
import { useVaultStore } from "../../../stores/vaultStore";
import { SettingsModal } from "../SettingsModal";

describe("SettingsModal & GeneralSettings", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useVaultStore.getState().resetStore?.();
    useEditorStore.setState({
      theme: "light",
      tabsEnabled: false,
      sidebarOpen: true,
      rightDrawerOpen: false,
      commandPaletteOpen: false,
      versionRetentionLimit: 30,
      aiWorkspaceShortcut: "Ctrl+Shift+I",
      inNoteAiShortcut: "Ctrl+J",
    });
    useEditorStore.getState().clearToast();
  });

  it("test_version_retention_limit_selector_persists_cap", async () => {
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    const setLimitSpy = vi
      .spyOn(tauriApi, "setVersionRetentionLimit")
      .mockImplementation(async (n) => n);

    render(<SettingsModal open={true} initialTab="general" onClose={vi.fn()} />);

    const limitGroup = screen.getByRole("group", {
      name: "Version History Limit",
    });
    expect(limitGroup).toBeTruthy();

    const btn10 = screen.getByRole("button", { name: "10" });
    const btn30 = screen.getByRole("button", { name: "30" });
    const btn50 = screen.getByRole("button", { name: "50" });
    const btn100 = screen.getByRole("button", { name: "100" });

    expect(btn30.getAttribute("aria-pressed")).toBe("true");
    expect(btn50.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      fireEvent.click(btn50);
    });

    expect(setLimitSpy).toHaveBeenCalledWith(50);
    expect(useEditorStore.getState().versionRetentionLimit).toBe(50);
    expect(btn50.getAttribute("aria-pressed")).toBe("true");
    expect(btn30.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      fireEvent.click(btn10);
    });
    expect(setLimitSpy).toHaveBeenCalledWith(10);
    expect(useEditorStore.getState().versionRetentionLimit).toBe(10);
    expect(btn10.getAttribute("aria-pressed")).toBe("true");

    await act(async () => {
      fireEvent.click(btn100);
    });
    expect(setLimitSpy).toHaveBeenCalledWith(100);
    expect(useEditorStore.getState().versionRetentionLimit).toBe(100);
    expect(btn100.getAttribute("aria-pressed")).toBe("true");
  });

  it("test_version_retention_limit_displays_non_standard_persisted_value", async () => {
    vi.spyOn(tauriApi, "getGlobalSetting").mockImplementation(async (key) =>
      key === "versions.max_per_note" ? "25" : null,
    );
    const setLimitSpy = vi
      .spyOn(tauriApi, "setVersionRetentionLimit")
      .mockImplementation(async (n) => n);

    await act(async () => {
      await useEditorStore.getState().hydrateUiSettings();
    });
    expect(useEditorStore.getState().versionRetentionLimit).toBe(25);

    render(<SettingsModal open={true} initialTab="general" onClose={vi.fn()} />);

    expect(screen.getByText("Custom (25)")).toBeTruthy();
    for (const preset of ["10", "30", "50", "100"]) {
      expect(
        screen.getByRole("button", { name: preset }).getAttribute("aria-pressed"),
      ).toBe("false");
    }

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "50" }));
    });
    expect(setLimitSpy).toHaveBeenCalledWith(50);
    expect(screen.queryByText("Custom (25)")).toBeNull();
    expect(
      screen.getByRole("button", { name: "50" }).getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("test_navigation_tabs_switch_persists_setting_and_collapses_tabs_safely", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-gen",
      app_data_dir: "D:/appdata/vh-gen",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    const setGlobalSpy = vi
      .spyOn(tauriApi, "setGlobalSetting")
      .mockResolvedValue();
    vi.spyOn(tauriApi, "readNoteFile")
      .mockResolvedValueOnce({
        rel_path: "a.md",
        content: "Alpha body",
        hash: "h-a",
        mtime_ms: 1000,
      })
      .mockResolvedValueOnce({
        rel_path: "b.md",
        content: "Beta body",
        hash: "h-b",
        mtime_ms: 1000,
      })
      .mockResolvedValueOnce({
        rel_path: "c.md",
        content: "Gamma body",
        hash: "h-c",
        mtime_ms: 1000,
      });

    // Render SettingsModal on the new "general" tab
    render(<SettingsModal open={true} initialTab="general" onClose={vi.fn()} />);

    const generalTab = screen.getByRole("tab", { name: "General" });
    expect(generalTab.getAttribute("aria-selected")).toBe("true");

    const tabsSwitch = screen.getByRole("switch", { name: "Navigation Tabs" });
    expect(tabsSwitch.getAttribute("aria-checked")).toBe("false");
    expect(useEditorStore.getState().tabsEnabled).toBe(false);

    // 1. Toggle Navigation Tabs ON
    await act(async () => {
      fireEvent.click(tabsSwitch);
    });

    expect(setGlobalSpy).toHaveBeenCalledWith("ui.tabs_enabled", "true");
    expect(useEditorStore.getState().tabsEnabled).toBe(true);
    expect(tabsSwitch.getAttribute("aria-checked")).toBe("true");

    // 2. Seed 3 open tabs: active A, clean B, conflicted C
    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("a.md");
      await useVaultStore.getState().openNoteTab("b.md");
      await useVaultStore.getState().openNoteTab("c.md");
    });

    const [tabA, , tabC] = useVaultStore.getState().openTabs;
    expect(useVaultStore.getState().openTabs).toHaveLength(3);

    act(() => {
      useVaultStore.setState({ activeTabId: tabA.id });
      useVaultStore.setState((s) => ({
        openTabs: s.openTabs.map((t) =>
          t.id === tabC.id
            ? {
                ...t,
                isDirty: true,
                content: "Gamma local edit",
                conflict: {
                  diskContent: "Gamma disk edit",
                  diskHash: "h-c-disk",
                  diskMtimeMs: 2000,
                  detectedAt: 2000,
                },
              }
            : t,
        ),
      }));
    });

    // 3. Toggle Navigation Tabs OFF -> collapses clean B, preserves active A + conflicted C, shows warning toast
    await act(async () => {
      fireEvent.click(tabsSwitch);
    });

    expect(setGlobalSpy).toHaveBeenCalledWith("ui.tabs_enabled", "false");
    expect(useEditorStore.getState().tabsEnabled).toBe(false);
    expect(tabsSwitch.getAttribute("aria-checked")).toBe("false");
    const switchThumb = tabsSwitch.querySelector("span") as HTMLElement;
    expect(switchThumb.className).toContain("bg-[var(--mn-accent-fg)]");

    await waitFor(() => {
      expect(
        useVaultStore.getState().openTabs.map((t) => t.relPath),
      ).toEqual(["a.md", "c.md"]);
    });

    expect(useEditorStore.getState().statusToast?.kind).toBe("warning");
    expect(useEditorStore.getState().statusToast?.message).toContain(
      "conflicted/deleted state or unsaved edits",
    );

    // 4. Switch Appearance to Dark (and back to Light)
    const darkBtn = screen.getByRole("button", { name: "Dark" });
    await act(async () => {
      fireEvent.click(darkBtn);
    });
    expect(useEditorStore.getState().theme).toBe("dark");
    expect(setGlobalSpy).toHaveBeenCalledWith("ui.theme", "dark");

    const lightBtn = screen.getByRole("button", { name: "Light" });
    await act(async () => {
      fireEvent.click(lightBtn);
    });
    expect(useEditorStore.getState().theme).toBe("light");
    expect(setGlobalSpy).toHaveBeenCalledWith("ui.theme", "light");
  });

  it("test_ai_keyboard_shortcuts_recorder_validation_escape_cancel_and_reset", async () => {
    vi.spyOn(tauriApi, "getGlobalSetting").mockImplementation(async (key) => {
      if (key === "shortcuts.ai_workspace") return "Ctrl+Shift+I";
      if (key === "shortcuts.in_note_ai") return "Ctrl+J";
      return null;
    });
    const setGlobalSpy = vi
      .spyOn(tauriApi, "setGlobalSetting")
      .mockResolvedValue();
    const onClose = vi.fn();

    await act(async () => {
      await useEditorStore.getState().hydrateUiSettings();
    });

    render(<SettingsModal open={true} initialTab="general" onClose={onClose} />);

    const wsBtn = screen.getByRole("button", {
      name: "Open AI Workspace shortcut",
    });
    const noteBtn = screen.getByRole("button", {
      name: "In-Note AI shortcut",
    });
    expect(wsBtn.textContent).toContain("Ctrl+Shift+I");
    expect(noteBtn.textContent).toContain("Ctrl+J");
    expect(screen.queryByRole("button", { name: /Reset defaults/i })).toBeNull();

    // 1. Click to record, then Escape cancels recording WITHOUT closing SettingsModal
    fireEvent.click(wsBtn);
    expect(wsBtn.textContent).toContain("Press shortcut... (Esc to cancel)");

    await act(async () => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(wsBtn.textContent).toContain("Ctrl+Shift+I");

    // 2. Recording bare key, reserved Ctrl+C, or duplicate Ctrl+J shows inline error & rejects save
    fireEvent.click(wsBtn);
    await act(async () => {
      fireEvent.keyDown(wsBtn, { key: "a", code: "KeyA" });
    });
    expect(screen.getByRole("alert").textContent).toMatch(/Ctrl|Alt|F1/i);
    expect(setGlobalSpy).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.keyDown(wsBtn, { key: "c", code: "KeyC", ctrlKey: true });
    });
    expect(screen.getByRole("alert").textContent).toMatch(/reserved/i);
    expect(setGlobalSpy).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.keyDown(wsBtn, { key: "j", code: "KeyJ", ctrlKey: true });
    });
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(setGlobalSpy).not.toHaveBeenCalled();

    // 3. Valid custom shortcut Alt+A saves immediately and reveals Reset + Reset defaults
    await act(async () => {
      fireEvent.keyDown(wsBtn, { key: "a", code: "KeyA", altKey: true });
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(setGlobalSpy).toHaveBeenCalledWith("shortcuts.ai_workspace", "Alt+A");
    expect(useEditorStore.getState().aiWorkspaceShortcut).toBe("Alt+A");
    expect(wsBtn.textContent).toContain("Alt+A");

    // 4. Record custom In-Note AI shortcut Alt+J (using macOS Option+J glyph + KeyJ code)
    //    IME composition events during recording must be ignored without stopping recording
    fireEvent.click(noteBtn);
    await act(async () => {
      fireEvent.keyDown(noteBtn, {
        key: "Process",
        code: "KeyJ",
        altKey: true,
        isComposing: true,
        keyCode: 229,
      });
    });
    expect(noteBtn.textContent).toContain("Press shortcut... (Esc to cancel)");
    await act(async () => {
      fireEvent.keyDown(noteBtn, { key: "∆", code: "KeyJ", altKey: true });
    });
    expect(setGlobalSpy).toHaveBeenCalledWith("shortcuts.in_note_ai", "Alt+J");
    expect(useEditorStore.getState().inNoteAiShortcut).toBe("Alt+J");
    expect(noteBtn.textContent).toContain("Alt+J");

    // 5. Per-row Reset restores Open AI Workspace only
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Reset Open AI Workspace shortcut" }),
      );
    });
    expect(useEditorStore.getState().aiWorkspaceShortcut).toBe("Ctrl+Shift+I");
    expect(useEditorStore.getState().inNoteAiShortcut).toBe("Alt+J");

    // 6. Reset defaults restores all shortcuts to default
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Reset defaults/i }));
    });
    expect(useEditorStore.getState().aiWorkspaceShortcut).toBe("Ctrl+Shift+I");
    expect(useEditorStore.getState().inNoteAiShortcut).toBe("Ctrl+J");
    expect(setGlobalSpy).toHaveBeenCalledWith(
      "shortcuts.in_note_ai",
      "Ctrl+J",
    );
  });

  it("test_windows_markdown_association_status_register_update_unregister_and_default_apps", async () => {
    const getStatusSpy = vi
      .spyOn(tauriApi, "getMarkdownAssociationStatus")
      .mockResolvedValue({
        supported: true,
        registered: false,
        exe_path: "C:\\My Apps\\测试\\mynotion.exe",
        registered_exe_path: null,
        path_matches_current: false,
      });
    const registerSpy = vi
      .spyOn(tauriApi, "registerMarkdownAssociation")
      .mockResolvedValueOnce({
        supported: true,
        registered: true,
        exe_path: "C:\\My Apps\\测试\\mynotion.exe",
        registered_exe_path: "C:\\My Apps\\测试\\mynotion.exe",
        path_matches_current: true,
      });
    const unregisterSpy = vi
      .spyOn(tauriApi, "unregisterMarkdownAssociation")
      .mockResolvedValueOnce({
        supported: true,
        registered: false,
        exe_path: "C:\\My Apps\\测试\\mynotion.exe",
        registered_exe_path: null,
        path_matches_current: false,
      });
    const openDefaultAppsSpy = vi
      .spyOn(tauriApi, "openWindowsDefaultAppsSettings")
      .mockResolvedValueOnce();

    render(<SettingsModal open={true} initialTab="general" onClose={vi.fn()} />);

    expect(await screen.findByText("Markdown File Association (Windows)")).toBeTruthy();
    expect(getStatusSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Not registered")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Unregister" })).toBeNull();

    // Register
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Register for .md & .markdown" }),
      );
    });
    expect(registerSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Registered")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Unregister" })).toBeTruthy();

    // Open Default Apps
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open Default Apps" }));
    });
    expect(openDefaultAppsSpy).toHaveBeenCalledTimes(1);

    // Unregister
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Unregister" }));
    });
    expect(unregisterSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Not registered")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Unregister" })).toBeNull();
  });

  it("test_windows_markdown_association_path_changed_and_error_feedback", async () => {
    vi.spyOn(tauriApi, "getMarkdownAssociationStatus").mockResolvedValue({
      supported: true,
      registered: true,
      exe_path: "D:\\Portable\\MyNotion\\mynotion.exe",
      registered_exe_path: "C:\\Old\\mynotion.exe",
      path_matches_current: false,
    });
    const registerSpy = vi
      .spyOn(tauriApi, "registerMarkdownAssociation")
      .mockRejectedValueOnce(new Error("Registry write denied"))
      .mockResolvedValueOnce({
        supported: true,
        registered: true,
        exe_path: "D:\\Portable\\MyNotion\\mynotion.exe",
        registered_exe_path: "D:\\Portable\\MyNotion\\mynotion.exe",
        path_matches_current: true,
      });

    render(<SettingsModal open={true} initialTab="general" onClose={vi.fn()} />);

    expect(
      await screen.findByText("Path changed — update needed"),
    ).toBeTruthy();
    const updateBtn = screen.getByRole("button", {
      name: "Update registration",
    });
    expect(updateBtn).toBeTruthy();

    // Failed update surfaces inline error alert
    await act(async () => {
      fireEvent.click(updateBtn);
    });
    expect(screen.getByRole("alert").textContent).toContain(
      "Registry write denied",
    );

    // Retry clears error and marks Registered
    await act(async () => {
      fireEvent.click(updateBtn);
    });
    expect(registerSpy).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Registered")).toBeTruthy();
  });

  it("test_windows_markdown_association_hidden_when_unsupported", async () => {
    vi.spyOn(tauriApi, "getMarkdownAssociationStatus").mockResolvedValue({
      supported: false,
      registered: false,
      exe_path: "",
      registered_exe_path: null,
      path_matches_current: false,
    });

    render(<SettingsModal open={true} initialTab="general" onClose={vi.fn()} />);

    await waitFor(() => {
      expect(tauriApi.getMarkdownAssociationStatus).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByText("Markdown File Association (Windows)")).toBeNull();
  });
});
