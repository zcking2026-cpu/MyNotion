import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as tauriApi from "../../../lib/tauri";
import { useAiStore } from "../../../stores/aiStore";
import { useEditorStore } from "../../../stores/editorStore";
import { useMcpStore } from "../../../stores/mcpStore";
import { type OpenNoteTab, useVaultStore } from "../../../stores/vaultStore";
import { ExportModal } from "../ExportModal";
import { Sidebar } from "../Sidebar";
import { VersionHistoryModal } from "../VersionHistoryModal";
import { WorkspaceLayout } from "../WorkspaceLayout";

function makeTab(overrides: Partial<OpenNoteTab> = {}): OpenNoteTab {
  return {
    id: "tab-1",
    relPath: "notes/demo.md",
    title: "Demo Note",
    icon: null,
    cover: null,
    fullWidth: false,
    content: "---\ntitle: Demo Note\n---\n\nCurrent line\n",
    savedContent: "---\ntitle: Demo Note\n---\n\nCurrent line\n",
    diskHash: "h-current",
    diskMtimeMs: 1000,
    isDirty: false,
    isSaving: false,
    lastSavedAt: null,
    saveError: null,
    conflict: null,
    deletedOnDisk: false,
    ...overrides,
  };
}

describe("VersionHistoryModal, ExportModal, Sidebar & WorkspaceLayout integration", () => {
  afterEach(() => {
    vi.useRealTimers();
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
      rightAiPanelOpen: false,
      commandPaletteOpen: false,
      focusTitleTabId: null,
      versionRetentionLimit: 30,
    });
    useEditorStore.getState().clearToast();
  });

  it("test_version_history_modal_lists_diffs_and_restores_version", async () => {
    const tab = makeTab({
      content: "---\ntitle: Demo Note\n---\n\nUpdated line\n",
      savedContent: "---\ntitle: Demo Note\n---\n\nUpdated line\n",
    });

    useVaultStore.setState({
      vaultPath: "D:/vault",
      vaultHash: "vh-vh1",
      openTabs: [tab],
      activeTabId: tab.id,
    });
    useEditorStore.setState({ versionRetentionLimit: 30 });

    const summaries: tauriApi.NoteVersionSummary[] = [
      {
        id: 103,
        rel_path: "notes/demo.md",
        content_hash: "h-103",
        byte_len: 44,
        reason: "manual",
        created_at: 1_700_000_300_000,
        preview: "Manual snapshot line",
      },
      {
        id: 102,
        rel_path: "notes/demo.md",
        content_hash: "h-102",
        byte_len: 1200,
        reason: "checkpoint",
        created_at: 1_700_000_200_000,
        preview: "Checkpoint line",
      },
      {
        id: 101,
        rel_path: "notes/demo.md",
        content_hash: "h-101",
        byte_len: 40,
        reason: "pre_ai",
        created_at: 1_700_000_100_000,
        preview: "Before AI line",
      },
    ];

    const detailsById: Record<number, tauriApi.NoteVersionDetail> = {
      103: {
        summary: summaries[0],
        content: "---\ntitle: Demo Note\n---\n\nHistorical manual line\n",
      },
      102: {
        summary: summaries[1],
        content: "---\ntitle: Demo Note\n---\n\nCheckpoint body\n",
      },
      101: {
        summary: summaries[2],
        content: "---\ntitle: Demo Note\n---\n\nBefore AI body\n",
      },
    };

    const listSpy = vi
      .spyOn(tauriApi, "listNoteVersions")
      .mockResolvedValue(summaries);
    const getSpy = vi
      .spyOn(tauriApi, "getNoteVersion")
      .mockImplementation(async (id) => detailsById[id] ?? null);
    const restoreSpy = vi
      .spyOn(tauriApi, "restoreNoteVersion")
      .mockResolvedValue({
        rel_path: "notes/demo.md",
        content: "---\ntitle: Demo Note\n---\n\nBefore AI body\n",
        hash: "h-restored-101",
        mtime_ms: 5000,
      });

    const onClose = vi.fn();

    render(
      <VersionHistoryModal
        open={true}
        noteRelPath={tab.relPath}
        tabId={tab.id}
        currentContent={tab.content}
        onClose={onClose}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Version History" });
    expect(dialog).toBeTruthy();

    await waitFor(() => {
      expect(listSpy).toHaveBeenCalledWith("notes/demo.md");
      expect(getSpy).toHaveBeenCalledWith(103);
    });

    // Reason badges and retention limit caption
    expect(screen.getAllByText("Manual").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Auto").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Before AI").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/30/)).toBeTruthy();

    // Defaults to Diff view showing added/removed lines vs currentContent
    const diffToggle = screen.getByRole("button", { name: "Diff" });
    const contentToggle = screen.getByRole("button", { name: "Content" });
    expect(diffToggle.getAttribute("aria-pressed")).toBe("true");
    expect(contentToggle.getAttribute("aria-pressed")).toBe("false");

    await waitFor(() => {
      expect(dialog.querySelector('[data-diff-line="del"]')?.textContent).toContain(
        "Historical manual line",
      );
      expect(dialog.querySelector('[data-diff-line="add"]')?.textContent).toContain(
        "Updated line",
      );
    });

    // Select Before AI version and switch to Content view
    await act(async () => {
      fireEvent.click(screen.getByText("Before AI line"));
    });
    await waitFor(() => {
      expect(getSpy).toHaveBeenCalledWith(101);
      expect(dialog.querySelector('[data-diff-line="del"]')?.textContent).toContain(
        "Before AI body",
      );
    });

    fireEvent.click(contentToggle);
    expect(contentToggle.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText(/Before AI body/)).toBeTruthy();

    // Restore Version invokes restoreNoteVersion and applies restored content to tab
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Restore Version/i }));
    });

    expect(restoreSpy).toHaveBeenCalledWith("notes/demo.md", 101);
    const updatedTab = useVaultStore.getState().openTabs[0];
    expect(updatedTab.content).toBe(
      "---\ntitle: Demo Note\n---\n\nBefore AI body\n",
    );
    expect(updatedTab.savedContent).toBe(
      "---\ntitle: Demo Note\n---\n\nBefore AI body\n",
    );
    expect(updatedTab.diskHash).toBe("h-restored-101");
    expect(updatedTab.isDirty).toBe(false);
    expect(updatedTab.conflict).toBeNull();
    expect(useEditorStore.getState().statusToast?.kind).toBe("info");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("test_version_history_modal_snapshot_delete_stale_guard_empty_and_error", async () => {
    const tab = makeTab();
    useVaultStore.setState({
      vaultPath: "D:/vault",
      openTabs: [tab],
      activeTabId: tab.id,
    });

    const v2: tauriApi.NoteVersionSummary = {
      id: 202,
      rel_path: "notes/demo.md",
      content_hash: "h-202",
      byte_len: 50,
      reason: "pre_restore",
      created_at: 1_700_000_200_000,
      preview: "V2 preview",
    };
    const v1: tauriApi.NoteVersionSummary = {
      id: 201,
      rel_path: "notes/demo.md",
      content_hash: "h-201",
      byte_len: 40,
      reason: "pre_reload",
      created_at: 1_700_000_100_000,
      preview: "V1 preview",
    };

    let listVersions = [v2, v1];
    vi.spyOn(tauriApi, "listNoteVersions").mockImplementation(async () => listVersions);

    let resolveSlowDetail!: (val: tauriApi.NoteVersionDetail | null) => void;
    let slowOnce = true;
    vi.spyOn(tauriApi, "getNoteVersion").mockImplementation(async (id) => {
      if (id === 201 && slowOnce) {
        slowOnce = false;
        return new Promise((resolve) => {
          resolveSlowDetail = resolve;
        });
      }
      if (id === 201) {
        return {
          summary: v1,
          content: "---\ntitle: Demo Note\n---\n\nV1 content\n",
        };
      }
      return {
        summary: v2,
        content: "---\ntitle: Demo Note\n---\n\nV2 content\n",
      };
    });

    const saveSpy = vi
      .spyOn(tauriApi, "saveNoteVersion")
      .mockImplementation(async () => {
        const v3: tauriApi.NoteVersionSummary = {
          id: 203,
          rel_path: "notes/demo.md",
          content_hash: "h-203",
          byte_len: 55,
          reason: "manual",
          created_at: 1_700_000_300_000,
          preview: "Manual new",
        };
        listVersions = [v3, ...listVersions];
        return v3;
      });
    const deleteSpy = vi
      .spyOn(tauriApi, "deleteNoteVersion")
      .mockImplementation(async (id) => {
        listVersions = listVersions.filter((item) => item.id !== id);
      });

    const onClose = vi.fn();
    const { rerender } = render(
      <VersionHistoryModal
        open={true}
        noteRelPath={tab.relPath}
        tabId={tab.id}
        currentContent={tab.content}
        onClose={onClose}
      />,
    );

    await waitFor(() => {
      expect(screen.getAllByText("Before Restore").length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText("Before Reload").length).toBeGreaterThanOrEqual(1);
    });

    // Rapidly switch to slow v1, then switch back to v2 -> late v1 resolution must be ignored
    fireEvent.click(screen.getByText("V1 preview"));
    await act(async () => {
      fireEvent.click(screen.getByText("V2 preview"));
    });
    await act(async () => {
      resolveSlowDetail({
        summary: v1,
        content: "---\ntitle: Demo Note\n---\n\nSTALE V1 CONTENT\n",
      });
    });

    fireEvent.click(screen.getByRole("button", { name: "Content" }));
    expect(screen.getByText(/V2 content/)).toBeTruthy();
    expect(screen.queryByText(/STALE V1 CONTENT/)).toBeNull();

    // Save Snapshot triggers manual snapshot and updates timeline
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Save Snapshot/i }));
    });
    expect(saveSpy).toHaveBeenCalledWith("notes/demo.md", "manual", tab.content);
    await waitFor(() => {
      expect(screen.getByText("Manual new")).toBeTruthy();
    });

    // Deduplicated manual snapshot shows quiet status notice
    saveSpy.mockResolvedValueOnce(null);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Save Snapshot/i }));
    });
    expect(screen.getByRole("status").textContent).toContain(
      "matches the latest snapshot",
    );

    // Deleting the currently selected version ("Manual new") advances selection to "V2 preview"
    const delV3Btn = screen.getByRole("button", {
      name: /Delete version.*Manual new/i,
    });
    await act(async () => {
      fireEvent.click(delV3Btn);
    });
    await waitFor(() => {
      expect(screen.getByText(/V2 content/)).toBeTruthy();
    });

    // Delete remaining versions -> renders empty state
    for (const label of ["V2 preview", "V1 preview"]) {
      const delBtn = screen.getByRole("button", {
        name: new RegExp(`Delete version.*${label}|Delete snapshot`, "i"),
      });
      await act(async () => {
        fireEvent.click(delBtn);
      });
    }
    expect(deleteSpy).toHaveBeenCalledTimes(3);
    expect(screen.getByText(/No saved snapshots yet/i)).toBeTruthy();

    // Escape and backdrop click both close modal
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.mouseDown(screen.getByRole("dialog", { name: "Version History" }));
    expect(onClose).toHaveBeenCalledTimes(2);

    // Error state when listNoteVersions fails
    vi.spyOn(tauriApi, "listNoteVersions").mockRejectedValueOnce(
      new Error("SQLite read failure"),
    );
    rerender(
      <VersionHistoryModal
        open={false}
        noteRelPath={tab.relPath}
        tabId={tab.id}
        currentContent={tab.content}
        onClose={onClose}
      />,
    );
    rerender(
      <VersionHistoryModal
        open={true}
        noteRelPath={tab.relPath}
        tabId={tab.id}
        currentContent={tab.content}
        onClose={onClose}
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "SQLite read failure",
      );
    });
  });

  it("test_export_modal_flushes_dirty_tab_and_exports_selected_zip_format", async () => {
    const callOrder: string[] = [];
    const flushSpy = vi.fn().mockImplementation(async () => {
      callOrder.push("flushSave");
      return true;
    });
    useVaultStore.setState({
      vaultPath: "D:/vault",
      flushSave: flushSpy,
    });

    const pickZipSpy = vi
      .spyOn(tauriApi, "pickExportZipPath")
      .mockImplementation(async () => {
        callOrder.push("pickExportZipPath");
        return "D:/exports/demo-note.zip";
      });

    const exportSpy = vi
      .spyOn(tauriApi, "exportNoteBundle")
      .mockImplementation(async (_relPath, format, destPath) => {
        callOrder.push("exportNoteBundle");
        return {
          dest_path: destPath,
          format,
          included_assets: ["assets/video.mp4", "assets/cover.png"],
          missing_assets: [],
          total_bytes: 2048,
        };
      });

    const onClose = vi.fn();
    render(
      <ExportModal
        open={true}
        noteRelPath="notes/demo.md"
        noteTitle="Demo Note"
        tabId="tab-dirty"
        onClose={onClose}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Export Note" });
    expect(dialog).toBeTruthy();

    // Select Offline Web Archive (.zip)
    fireEvent.click(
      screen.getByRole("button", { name: /Offline Web Archive/i }),
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Export$/i }));
    });

    expect(flushSpy).toHaveBeenCalledWith("tab-dirty");
    expect(pickZipSpy).toHaveBeenCalledWith("Demo Note.zip");
    expect(exportSpy).toHaveBeenCalledWith(
      "notes/demo.md",
      "html_zip",
      "D:/exports/demo-note.zip",
    );
    expect(callOrder).toEqual([
      "flushSave",
      "pickExportZipPath",
      "exportNoteBundle",
    ]);

    // Receipt & toast report bundled asset count
    expect(screen.getByText(/2 bundled assets/i)).toBeTruthy();
    expect(screen.getByText("D:/exports/demo-note.zip")).toBeTruthy();
    expect(useEditorStore.getState().statusToast?.kind).toBe("info");
    expect(useEditorStore.getState().statusToast?.message).toContain("2");
  });

  it("test_export_modal_missing_assets_warning_cancel_and_error_handling", async () => {
    const flushSpy = vi.fn().mockResolvedValue(true);
    useVaultStore.setState({
      vaultPath: "D:/vault",
      flushSave: flushSpy,
    });

    // 1. User cancels save dialog -> exportNoteBundle never called
    const pickZipSpy = vi
      .spyOn(tauriApi, "pickExportZipPath")
      .mockResolvedValueOnce(null);
    const exportSpy = vi.spyOn(tauriApi, "exportNoteBundle");

    const onClose = vi.fn();
    render(
      <ExportModal
        open={true}
        noteRelPath="notes/demo.md"
        noteTitle="Demo Note"
        tabId="tab-1"
        onClose={onClose}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Export$/i }));
    });
    expect(exportSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 2. Export succeeds with missing assets warning
    pickZipSpy.mockResolvedValueOnce("D:/exports/demo-md.zip");
    exportSpy.mockResolvedValueOnce({
      dest_path: "D:/exports/demo-md.zip",
      format: "markdown_zip",
      included_assets: ["assets/pic.png"],
      missing_assets: ["../assets/missing-clip.mp4"],
      total_bytes: 512,
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Export$/i }));
    });

    expect(exportSpy).toHaveBeenCalledWith(
      "notes/demo.md",
      "markdown_zip",
      "D:/exports/demo-md.zip",
    );
    expect(screen.getByText(/missing-clip\.mp4/i)).toBeTruthy();
    expect(useEditorStore.getState().statusToast?.kind).toBe("warning");
    expect(useEditorStore.getState().statusToast?.message).toContain("1");

    // 3. Export error renders alert cleanly
    fireEvent.click(
      screen.getByRole("button", { name: /Offline Web Archive/i }),
    );
    pickZipSpy.mockResolvedValueOnce("D:/exports/fail.zip");
    exportSpy.mockRejectedValueOnce(new Error("Disk full"));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Export$/i }));
    });

    expect(screen.getByRole("alert").textContent).toContain("Disk full");

    // 4. Flush failure aborts export before picker opens
    flushSpy.mockResolvedValueOnce(false);
    pickZipSpy.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Export$/i }));
    });
    expect(pickZipSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("save");
  });

  it("test_sidebar_context_menu_and_workspace_layout_modal_wiring", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-wire",
      app_data_dir: "D:/appdata/vh-wire",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([
      {
        rel_path: "Docs",
        name: "Docs",
        is_dir: true,
        mtime_ms: 1000,
        children: [
          {
            rel_path: "Docs/Guide.md",
            name: "Guide.md",
            is_dir: false,
            mtime_ms: 1000,
            children: [],
          },
        ],
      },
      {
        rel_path: "Alpha.md",
        name: "Alpha.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
    ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([
      {
        rel_path: "Alpha.md",
        title: "Alpha",
        icon: null,
        snippet: "",
        score: 1,
        tags: [],
        frontmatter: {},
      },
      {
        rel_path: "Docs/Guide.md",
        title: "Guide",
        icon: null,
        snippet: "",
        score: 1,
        tags: [],
        frontmatter: {},
      },
    ]);
    vi.spyOn(tauriApi, "readNoteFile").mockImplementation(async (relPath) => {
      const stem = relPath.replace(/\.md$/i, "").split("/").pop() ?? relPath;
      return {
        rel_path: relPath,
        content: `---\ntitle: ${stem}\n---\n\nBody of ${relPath}\n`,
        hash: `h-${relPath}`,
        mtime_ms: 1000,
      };
    });
    vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "getFoldState").mockResolvedValue([]);
    const listVersionsSpy = vi
      .spyOn(tauriApi, "listNoteVersions")
      .mockResolvedValue([]);

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
    });

    // Part A: Standalone Sidebar guards virtual-only parent folders vs real notes
    const sidebarHistorySpy = vi.fn();
    const sidebarExportSpy = vi.fn();
    const { unmount } = render(
      <Sidebar
        onOpenHistory={sidebarHistorySpy}
        onOpenExport={sidebarExportSpy}
      />,
    );

    // Virtual parent folder "Docs" (noteRelPath === null) hides Version History & Export Note...
    fireEvent.click(screen.getByRole("button", { name: "Page actions for Docs" }));
    expect(screen.queryByRole("menuitem", { name: "Version History" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Export Note..." })).toBeNull();

    // Real note "Alpha" shows both and invokes callbacks
    fireEvent.click(screen.getByRole("button", { name: "Page actions for Alpha" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Version History" }));
    expect(sidebarHistorySpy).toHaveBeenCalledWith(
      expect.objectContaining({ noteRelPath: "Alpha.md" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Page actions for Alpha" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Export Note..." }));
    expect(sidebarExportSpy).toHaveBeenCalledWith(
      expect.objectContaining({ noteRelPath: "Alpha.md" }),
    );
    unmount();

    // Part B: Full WorkspaceLayout mounts VersionHistoryModal and ExportModal cleanly
    await act(async () => {
      await useVaultStore.getState().openNoteTab("Alpha.md");
    });

    render(<WorkspaceLayout />);

    // 1. TabBar History button opens VersionHistoryModal
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Version History" }));
    });
    expect(
      screen.getByRole("dialog", { name: "Version History" }),
    ).toBeTruthy();
    expect(listVersionsSpy).toHaveBeenCalledWith("Alpha.md");

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Version History" })).toBeNull();
    });

    // 2. PageHeader Export button opens ExportModal
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    expect(screen.getByRole("dialog", { name: "Export Note" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Export Note" })).toBeNull();

    // 3. Sidebar ··· on a CLOSED note ("Guide") opens VersionHistoryModal & ExportModal for Guide.md
    fireEvent.click(screen.getByRole("button", { name: "Page actions for Guide" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Version History" }));
    });
    expect(
      screen.getByRole("dialog", { name: "Version History" }),
    ).toBeTruthy();
    expect(listVersionsSpy).toHaveBeenCalledWith("Docs/Guide.md");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Version History" })).toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: "Page actions for Guide" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Export Note..." }));
    expect(screen.getByRole("dialog", { name: "Export Note" })).toBeTruthy();
    expect(screen.getByText(/Docs\/Guide\.md/)).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Export Note" })).toBeNull();

    // 4. CommandPalette Version History & Export Current Note... open modals for active note
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const paletteInput = screen.getByLabelText("Search notes and commands");
    fireEvent.change(paletteInput, { target: { value: "> Export" } });
    fireEvent.click(
      screen.getByRole("button", { name: /Export Current Note/i }),
    );
    const exportDialog = screen.getByRole("dialog", { name: "Export Note" });
    expect(within(exportDialog).getByText(/Alpha\.md/)).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const paletteDialog2 = screen.getByRole("dialog", { name: "Command Palette" });
    const paletteInput2 = within(paletteDialog2).getByLabelText(
      "Search notes and commands",
    );
    fireEvent.change(paletteInput2, { target: { value: "> Version History" } });
    await act(async () => {
      fireEvent.click(
        within(paletteDialog2).getByRole("button", { name: /Version History/i }),
      );
    });
    expect(
      screen.getByRole("dialog", { name: "Version History" }),
    ).toBeTruthy();
    expect(listVersionsSpy).toHaveBeenCalledWith("Alpha.md");
  });
});
