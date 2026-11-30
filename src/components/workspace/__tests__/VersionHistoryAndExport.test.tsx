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

const ORIGINAL_FLUSH_SAVE = useVaultStore.getState().flushSave;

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
    useVaultStore.setState({ flushSave: ORIGINAL_FLUSH_SAVE });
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

  it("test_restore_flushes_dirty_tab_aborts_on_flush_failure_and_snapshots_conflicted_or_deleted_tabs", async () => {
    const v1: tauriApi.NoteVersionSummary = {
      id: 301,
      rel_path: "notes/dirty.md",
      content_hash: "h-301",
      byte_len: 32,
      reason: "manual",
      created_at: 1_700_000_100_000,
      preview: "Old clean",
    };

    vi.spyOn(tauriApi, "listNoteVersions").mockResolvedValue([v1]);
    vi.spyOn(tauriApi, "getNoteVersion").mockResolvedValue({
      summary: v1,
      content: "---\ntitle: Dirty\n---\n\nRestored content\n",
    });

    // 1. Open modal when tab is dirty & flushSave fails on open -> shows non-blocking warning while still loading versions
    const dirtyTab = makeTab({
      id: "tab-dirty-restore",
      relPath: "notes/dirty.md",
      title: "Dirty",
      content: "---\ntitle: Dirty\n---\n\nUnsaved buffer edit\n",
      isDirty: true,
    });
    const callOrder: string[] = [];
    const flushSpy = vi
      .fn()
      .mockResolvedValueOnce(false) // initial modal-open flush fails
      .mockResolvedValueOnce(false) // restore flush fails -> abort
      .mockImplementationOnce(async () => {
        callOrder.push("flushSave");
        return true;
      });
    useVaultStore.setState({
      vaultPath: "D:/vault",
      openTabs: [dirtyTab],
      activeTabId: dirtyTab.id,
      flushSave: flushSpy,
    });

    const restoreSpy = vi
      .spyOn(tauriApi, "restoreNoteVersion")
      .mockImplementation(async () => {
        callOrder.push("restoreNoteVersion");
        return {
          rel_path: "notes/dirty.md",
          content: "---\ntitle: Dirty\n---\n\nRestored content\n",
          hash: "h-restored",
          mtime_ms: 9000,
        };
      });

    const onClose = vi.fn();
    const { rerender } = render(
      <VersionHistoryModal
        open={true}
        noteRelPath={dirtyTab.relPath}
        tabId={dirtyTab.id}
        currentContent={dirtyTab.content}
        onClose={onClose}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Old clean")).toBeTruthy();
      expect(screen.getByRole("status").textContent).toContain(
        "could not be flushed",
      );
    });

    // Click Restore Version while flushSave fails -> aborts restore and displays error
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Restore Version/i }));
    });
    expect(restoreSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("save pending edits");
    expect(onClose).not.toHaveBeenCalled();

    // Retry Restore Version when flushSave succeeds -> flushSave runs BEFORE restoreNoteVersion
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Restore Version/i }));
    });
    expect(callOrder).toEqual(["flushSave", "restoreNoteVersion"]);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 2. Conflicted tab -> saveNoteVersion("pre_restore", content) runs BEFORE restoreNoteVersion
    callOrder.length = 0;
    restoreSpy.mockClear();
    onClose.mockClear();

    const conflictedTab = makeTab({
      id: "tab-conflict-restore",
      relPath: "notes/dirty.md",
      content: "---\ntitle: Dirty\n---\n\nConflicted local draft\n",
      isDirty: true,
      conflict: {
        diskContent: "External disk edit",
        diskHash: "h-ext",
        diskMtimeMs: 2000,
        detectedAt: 2000,
      },
    });
    useVaultStore.setState({
      openTabs: [conflictedTab],
      activeTabId: conflictedTab.id,
    });
    const savePreRestoreSpy = vi
      .spyOn(tauriApi, "saveNoteVersion")
      .mockImplementation(async () => {
        callOrder.push("saveNoteVersion:pre_restore");
        return v1;
      });

    rerender(
      <VersionHistoryModal
        open={false}
        noteRelPath={conflictedTab.relPath}
        tabId={conflictedTab.id}
        currentContent={conflictedTab.content}
        onClose={onClose}
      />,
    );
    rerender(
      <VersionHistoryModal
        open={true}
        noteRelPath={conflictedTab.relPath}
        tabId={conflictedTab.id}
        currentContent={conflictedTab.content}
        onClose={onClose}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText("Old clean")).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Restore Version/i }));
    });
    expect(savePreRestoreSpy).toHaveBeenCalledWith(
      "notes/dirty.md",
      "pre_restore",
      conflictedTab.content,
    );
    expect(callOrder).toEqual(["saveNoteVersion:pre_restore", "restoreNoteVersion"]);

    // 3. Deleted-on-disk tab -> also preserves buffer via pre_restore and works when readNoteFile fails
    callOrder.length = 0;
    const deletedTab = makeTab({
      id: "tab-deleted-restore",
      relPath: "notes/dirty.md",
      content: "---\ntitle: Dirty\n---\n\nPreserved deleted draft\n",
      isDirty: true,
      deletedOnDisk: true,
    });
    useVaultStore.setState({
      openTabs: [deletedTab],
      activeTabId: deletedTab.id,
    });
    vi.spyOn(tauriApi, "readNoteFile").mockRejectedValue(
      new Error("ENOENT: missing on disk"),
    );

    rerender(
      <VersionHistoryModal
        open={false}
        noteRelPath={deletedTab.relPath}
        tabId={deletedTab.id}
        currentContent={null}
        onClose={onClose}
      />,
    );
    rerender(
      <VersionHistoryModal
        open={true}
        noteRelPath={deletedTab.relPath}
        tabId={deletedTab.id}
        currentContent={null}
        onClose={onClose}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText("Old clean")).toBeTruthy();
    });
    expect(screen.queryByRole("alert")).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Restore Version/i }));
    });
    expect(savePreRestoreSpy).toHaveBeenCalledWith(
      "notes/dirty.md",
      "pre_restore",
      deletedTab.content,
    );
    expect(callOrder).toEqual(["saveNoteVersion:pre_restore", "restoreNoteVersion"]);
  });

  it("test_busy_state_suppresses_close_and_timeline_and_handles_background_export_and_closed_tab_fallback", async () => {
    // 1. VersionHistoryModal busy-state Escape/backdrop/X/timeline guards + stale mutationSeqRef
    const v2: tauriApi.NoteVersionSummary = {
      id: 402,
      rel_path: "notes/busy.md",
      content_hash: "h-402",
      byte_len: 30,
      reason: "manual",
      created_at: 1_700_000_200_000,
      preview: "V2 snapshot",
    };
    const v1: tauriApi.NoteVersionSummary = {
      id: 401,
      rel_path: "notes/busy.md",
      content_hash: "h-401",
      byte_len: 20,
      reason: "checkpoint",
      created_at: 1_700_000_100_000,
      preview: "V1 snapshot",
    };

    vi.spyOn(tauriApi, "listNoteVersions").mockResolvedValue([v2, v1]);
    vi.spyOn(tauriApi, "getNoteVersion").mockResolvedValue({
      summary: v2,
      content: "---\ntitle: Busy\n---\n\nSnap\n",
    });

    let resolveRestore!: (val: tauriApi.NoteFileContent) => void;
    vi.spyOn(tauriApi, "restoreNoteVersion").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRestore = resolve;
        }),
    );

    const onCloseVh = vi.fn();
    const { rerender, unmount } = render(
      <VersionHistoryModal
        open={true}
        noteRelPath="notes/busy.md"
        tabId={null}
        currentContent="---\ntitle: Busy\n---\n\nCurrent\n"
        onClose={onCloseVh}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("V2 snapshot")).toBeTruthy();
      expect(screen.getByText("V1 snapshot")).toBeTruthy();
    });

    // Trigger restore (now busy)
    fireEvent.click(screen.getByRole("button", { name: /Restore Version/i }));

    const vhDialog = screen.getByRole("dialog", { name: "Version History" });
    const closeVhBtn = screen.getByRole("button", {
      name: "Close Version History",
    }) as HTMLButtonElement;
    const v1RowBtn = screen.getByText("V1 snapshot").closest("button") as HTMLButtonElement;

    expect(closeVhBtn.disabled).toBe(true);
    expect(v1RowBtn.disabled).toBe(true);

    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.mouseDown(vhDialog);
    fireEvent.click(closeVhBtn);
    expect(onCloseVh).not.toHaveBeenCalled();

    // Close & reopen modal for same note while prior restore was still pending -> stale restore must NOT close new modal
    rerender(
      <VersionHistoryModal
        open={false}
        noteRelPath="notes/busy.md"
        tabId={null}
        currentContent="---\ntitle: Busy\n---\n\nCurrent\n"
        onClose={onCloseVh}
      />,
    );
    rerender(
      <VersionHistoryModal
        open={true}
        noteRelPath="notes/busy.md"
        tabId={null}
        currentContent="---\ntitle: Busy\n---\n\nCurrent\n"
        onClose={onCloseVh}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText("V2 snapshot")).toBeTruthy();
    });

    await act(async () => {
      resolveRestore({
        rel_path: "notes/busy.md",
        content: "---\ntitle: Busy\n---\n\nSnap\n",
        hash: "h-snap",
        mtime_ms: 4000,
      });
      await Promise.resolve();
    });
    expect(onCloseVh).not.toHaveBeenCalled();
    unmount();

    // 2. ExportModal busy-state Escape/backdrop/X/Cancel suppression
    useVaultStore.setState({ vaultPath: "D:/vault", openTabs: [] });
    vi.spyOn(tauriApi, "pickExportZipPath").mockResolvedValue("D:/out.zip");
    let resolveExport!: (val: tauriApi.ExportReceipt) => void;
    vi.spyOn(tauriApi, "exportNoteBundle").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveExport = resolve;
        }),
    );

    const onCloseExport = vi.fn();
    const exportRender = render(
      <ExportModal
        open={true}
        noteRelPath="notes/busy.md"
        noteTitle="Busy"
        tabId={null}
        onClose={onCloseExport}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Export$/i }));
      await Promise.resolve();
    });

    const expDialog = screen.getByRole("dialog", { name: "Export Note" });
    const closeExpBtn = screen.getByRole("button", {
      name: "Close Export Note",
    }) as HTMLButtonElement;
    const cancelExpBtn = screen.getByRole("button", {
      name: "Cancel",
    }) as HTMLButtonElement;

    expect(closeExpBtn.disabled).toBe(true);
    expect(cancelExpBtn.disabled).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.mouseDown(expDialog);
    fireEvent.click(closeExpBtn);
    fireEvent.click(cancelExpBtn);
    expect(onCloseExport).not.toHaveBeenCalled();

    await act(async () => {
      resolveExport({
        dest_path: "D:/out.zip",
        format: "markdown_zip",
        included_assets: [],
        missing_assets: [],
        total_bytes: 128,
      });
    });
    exportRender.unmount();

    // 3. Exporting a dirty background tab via Sidebar ··· & closing it while ExportModal stays open
    vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "getFoldState").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([
      { rel_path: "Alpha.md", name: "Alpha.md", is_dir: false, mtime_ms: 1000, children: [] },
      { rel_path: "Beta.md", name: "Beta.md", is_dir: false, mtime_ms: 1000, children: [] },
    ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    const writeSpy = vi.spyOn(tauriApi, "writeNoteFile").mockResolvedValue({
      rel_path: "Beta.md",
      hash: "h-beta-saved",
      mtime_ms: 5000,
    });
    vi.spyOn(tauriApi, "pickExportZipPath").mockResolvedValue("D:/exports/beta.zip");
    const bundleSpy = vi
      .spyOn(tauriApi, "exportNoteBundle")
      .mockImplementation(async (_relPath, format, destPath) => ({
        dest_path: destPath,
        format,
        included_assets: [],
        missing_assets: [],
        total_bytes: 256,
      }));

    const alphaTab = makeTab({ id: "tab-alpha", relPath: "Alpha.md", title: "Alpha" });
    const betaDirtyTab = makeTab({
      id: "tab-beta-bg",
      relPath: "Beta.md",
      title: "Beta",
      content: "---\ntitle: Beta\n---\n\nBackground dirty edit\n",
      savedContent: "---\ntitle: Beta\n---\n\nOriginal Beta\n",
      isDirty: true,
    });
    useEditorStore.setState({ tabsEnabled: true, sidebarOpen: true });
    useVaultStore.setState({
      vaultPath: "D:/vault",
      vaultHash: "vh-bg",
      tree: [
        { rel_path: "Alpha.md", name: "Alpha.md", is_dir: false, mtime_ms: 1000, children: [] },
        { rel_path: "Beta.md", name: "Beta.md", is_dir: false, mtime_ms: 1000, children: [] },
      ],
      notesCatalog: [
        { relPath: "Alpha.md", title: "Alpha", icon: null, fileStem: "Alpha" },
        { relPath: "Beta.md", title: "Beta", icon: null, fileStem: "Beta" },
      ],
      openTabs: [alphaTab, betaDirtyTab],
      activeTabId: alphaTab.id,
    });

    render(<WorkspaceLayout />);

    // Open ExportModal for background dirty tab Beta via Sidebar ···
    fireEvent.click(screen.getByRole("button", { name: "Page actions for Beta" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Export Note..." }));
    const bgExportDialog = screen.getByRole("dialog", { name: "Export Note" });
    expect(bgExportDialog).toBeTruthy();

    await act(async () => {
      fireEvent.click(
        within(bgExportDialog).getByRole("button", { name: /^Export$/i }),
      );
    });
    expect(writeSpy).toHaveBeenCalledWith(
      "Beta.md",
      "---\ntitle: Beta\n---\n\nBackground dirty edit\n",
    );
    expect(bundleSpy).toHaveBeenCalledWith(
      "Beta.md",
      "markdown_zip",
      "D:/exports/beta.zip",
    );

    // Close Beta tab while ExportModal remains open -> WorkspaceLayout drops stale tabId to null so Export Again succeeds cleanly
    await act(async () => {
      await useVaultStore.getState().closeTab("tab-beta-bg");
    });
    bundleSpy.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Export Again" }));
    });
    expect(bundleSpy).toHaveBeenCalledWith(
      "Beta.md",
      "markdown_zip",
      "D:/exports/beta.zip",
    );
  });

  it("test_restore_ignores_stale_tabIdRef_on_note_switch_and_aborts_on_vault_switch", async () => {
    const tabA = makeTab({
      id: "tab-a",
      relPath: "NoteA.md",
      title: "Note A",
      content: "---\ntitle: Note A\n---\n\nCurrent A\n",
      savedContent: "---\ntitle: Note A\n---\n\nCurrent A\n",
    });
    const tabB = makeTab({
      id: "tab-b",
      relPath: "Other.md",
      title: "Other",
      content: "---\ntitle: Other\n---\n\nOther untouched body\n",
      savedContent: "---\ntitle: Other\n---\n\nOther untouched body\n",
    });

    useVaultStore.setState({
      vaultPath: "D:/vault-1",
      vaultHash: "vh-restore-1",
      openTabs: [tabA, tabB],
      activeTabId: tabA.id,
    });

    const summaryA: tauriApi.NoteVersionSummary = {
      id: 501,
      rel_path: "NoteA.md",
      content_hash: "h-a1",
      byte_len: 30,
      reason: "manual",
      created_at: 1_700_000_100_000,
      preview: "Snapshot A",
    };
    const summaryB: tauriApi.NoteVersionSummary = {
      id: 502,
      rel_path: "Other.md",
      content_hash: "h-b1",
      byte_len: 30,
      reason: "manual",
      created_at: 1_700_000_200_000,
      preview: "Snapshot B",
    };

    vi.spyOn(tauriApi, "listNoteVersions").mockImplementation(async (relPath) =>
      relPath === "NoteA.md" ? [summaryA] : [summaryB],
    );
    vi.spyOn(tauriApi, "getNoteVersion").mockImplementation(async (id) =>
      id === 501
        ? { summary: summaryA, content: "---\ntitle: Note A\n---\n\nRestored A\n" }
        : { summary: summaryB, content: "---\ntitle: Other\n---\n\nRestored B\n" },
    );

    let resolveRestoreA!: (val: tauriApi.NoteFileContent) => void;
    let resolveRestoreB!: (val: tauriApi.NoteFileContent) => void;
    vi.spyOn(tauriApi, "restoreNoteVersion")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRestoreA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRestoreB = resolve;
          }),
      );

    const onClose = vi.fn();
    const { rerender } = render(
      <VersionHistoryModal
        open={true}
        noteRelPath="NoteA.md"
        tabId={tabA.id}
        currentContent={tabA.content}
        onClose={onClose}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Snapshot A")).toBeTruthy();
    });

    // Start restoring NoteA.md
    fireEvent.click(screen.getByRole("button", { name: /Restore Version/i }));

    // While NoteA.md restore is in flight, switch modal props to Other.md (tabB)
    rerender(
      <VersionHistoryModal
        open={true}
        noteRelPath="Other.md"
        tabId={tabB.id}
        currentContent={tabB.content}
        onClose={onClose}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Snapshot B")).toBeTruthy();
    });

    // Resolve NoteA.md restore -> Other.md tab MUST NOT be overwritten, and Other.md modal must stay open
    await act(async () => {
      resolveRestoreA({
        rel_path: "NoteA.md",
        content: "---\ntitle: Note A\n---\n\nRestored A\n",
        hash: "h-a-restored",
        mtime_ms: 8888,
      });
      await Promise.resolve();
    });

    const tabsAfterA = useVaultStore.getState().openTabs;
    expect(tabsAfterA.find((t) => t.id === "tab-b")?.content).toBe(
      "---\ntitle: Other\n---\n\nOther untouched body\n",
    );
    expect(tabsAfterA.find((t) => t.id === "tab-a")?.content).toBe(
      "---\ntitle: Note A\n---\n\nRestored A\n",
    );
    expect(onClose).not.toHaveBeenCalled();

    // Part 2: Vault switch mid-restore aborts without touching the new vault's store
    fireEvent.click(screen.getByRole("button", { name: /Restore Version/i }));

    const vault2Tab = makeTab({
      id: "tab-v2",
      relPath: "Other.md",
      title: "Vault 2 Other",
      content: "---\ntitle: Vault 2 Other\n---\n\nVault 2 content\n",
      savedContent: "---\ntitle: Vault 2 Other\n---\n\nVault 2 content\n",
    });
    useVaultStore.setState({
      vaultPath: "D:/vault-2",
      vaultHash: "vh-restore-2",
      openTabs: [vault2Tab],
      activeTabId: vault2Tab.id,
    });

    await act(async () => {
      resolveRestoreB({
        rel_path: "Other.md",
        content: "---\ntitle: Other\n---\n\nRestored B from Vault 1\n",
        hash: "h-b-restored",
        mtime_ms: 9999,
      });
      await Promise.resolve();
    });

    expect(useVaultStore.getState().openTabs[0]?.content).toBe(
      "---\ntitle: Vault 2 Other\n---\n\nVault 2 content\n",
    );
  });
});
