import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as tauriApi from "../../lib/tauri";
import { useVaultStore } from "../vaultStore";

function resetVaultStore() {
  useVaultStore.getState().resetStore?.();
}

describe("vaultStore auto-save and conflict protection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetVaultStore();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("test_opening_note_readonly_never_triggers_write_note_file", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-1",
      app_data_dir: "D:/appdata/vh-1",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([
      {
        rel_path: "notes/guide.md",
        name: "guide.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
    ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile").mockResolvedValue({
      rel_path: "notes/guide.md",
      content: "---\ntitle: Guide\n---\n\nRead only content.\n",
      hash: "hash-guide-1",
      mtime_ms: 1000,
    });
    const writeSpy = vi.spyOn(tauriApi, "writeNoteFile").mockResolvedValue({
      rel_path: "notes/guide.md",
      hash: "hash-guide-2",
      mtime_ms: 2000,
    });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("notes/guide.md");
    });

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });

    const state = useVaultStore.getState();
    expect(state.openTabs).toHaveLength(1);
    expect(state.openTabs[0].isDirty).toBe(false);
    expect(writeSpy).toHaveBeenCalledTimes(0);
  });

  it("test_autosave_debounces_800ms_and_ctrl_s_flushes_immediately", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-2",
      app_data_dir: "D:/appdata/vh-2",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile").mockResolvedValue({
      rel_path: "draft.md",
      content: "---\ntitle: Draft\n---\n\nInitial\n",
      hash: "hash-1",
      mtime_ms: 1000,
    });
    const writeSpy = vi
      .spyOn(tauriApi, "writeNoteFile")
      .mockImplementation(async (relPath, content) => ({
        rel_path: relPath,
        hash: `hash-${content.length}`,
        mtime_ms: 2000,
      }));

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("draft.md");
    });

    const tabId = useVaultStore.getState().activeTabId!;
    act(() => {
      useVaultStore
        .getState()
        .markTabDirty(tabId, "---\ntitle: Draft\n---\n\nFirst edit\n");
    });

    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(writeSpy).toHaveBeenCalledTimes(0);

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy).toHaveBeenLastCalledWith(
      "draft.md",
      "---\ntitle: Draft\n---\n\nFirst edit\n",
    );
    expect(useVaultStore.getState().openTabs[0].isDirty).toBe(false);

    // Edit again and flush immediately (as Ctrl+S does)
    act(() => {
      useVaultStore
        .getState()
        .markTabDirty(tabId, "---\ntitle: Draft\n---\n\nSecond edit\n");
    });
    expect(useVaultStore.getState().openTabs[0].isDirty).toBe(true);

    await act(async () => {
      await useVaultStore.getState().flushSave();
    });
    expect(writeSpy).toHaveBeenCalledTimes(2);
    expect(writeSpy).toHaveBeenLastCalledWith(
      "draft.md",
      "---\ntitle: Draft\n---\n\nSecond edit\n",
    );
    expect(useVaultStore.getState().openTabs[0].isDirty).toBe(false);
  });

  it("test_conflict_banner_preserves_dirty_buffer_on_external_edit", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-3",
      app_data_dir: "D:/appdata/vh-3",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    const readSpy = vi
      .spyOn(tauriApi, "readNoteFile")
      .mockResolvedValueOnce({
        rel_path: "conflict.md",
        content: "original content",
        hash: "hash-orig",
        mtime_ms: 1000,
      })
      .mockResolvedValueOnce({
        rel_path: "conflict.md",
        content: "disk draft",
        hash: "hash-disk",
        mtime_ms: 3000,
      });
    const writeSpy = vi.spyOn(tauriApi, "writeNoteFile");

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("conflict.md");
    });

    const tabId = useVaultStore.getState().activeTabId!;
    act(() => {
      useVaultStore.getState().markTabDirty(tabId, "local draft");
    });

    await act(async () => {
      await useVaultStore.getState().handleExternalFsEvent({
        kind: "modified",
        rel_path: "conflict.md",
        hash: "hash-disk",
      });
    });

    // Even if auto-save timer reaches 800ms, conflicted tab MUST NOT overwrite disk
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    const tab = useVaultStore.getState().openTabs[0];
    expect(readSpy).toHaveBeenCalledTimes(2);
    expect(writeSpy).toHaveBeenCalledTimes(0);
    expect(tab.content).toBe("local draft");
    expect(tab.isDirty).toBe(true);
    expect(tab.conflict).not.toBeNull();
    expect(tab.conflict?.diskContent).toBe("disk draft");
    expect(tab.conflict?.diskHash).toBe("hash-disk");
  });

  it("test_clean_tab_reloads_silently_on_external_edit", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-4",
      app_data_dir: "D:/appdata/vh-4",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile")
      .mockResolvedValueOnce({
        rel_path: "clean.md",
        content: "initial disk version",
        hash: "hash-v1",
        mtime_ms: 1000,
      })
      .mockResolvedValueOnce({
        rel_path: "clean.md",
        content: "updated disk version",
        hash: "hash-v2",
        mtime_ms: 2500,
      });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("clean.md");
    });

    await act(async () => {
      await useVaultStore.getState().handleExternalFsEvent({
        kind: "modified",
        rel_path: "clean.md",
        hash: "hash-v2",
      });
    });

    const tab = useVaultStore.getState().openTabs[0];
    expect(tab.content).toBe("updated disk version");
    expect(tab.savedContent).toBe("updated disk version");
    expect(tab.diskHash).toBe("hash-v2");
    expect(tab.isDirty).toBe(false);
    expect(tab.conflict).toBeNull();
  });

  it("flushes dirty tabs on switch/close and syncs moved/link-updated tabs on renameOrMoveEntry", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-5",
      app_data_dir: "D:/appdata/vh-5",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile")
      .mockResolvedValueOnce({
        rel_path: "alpha.md",
        content: "---\ntitle: Alpha\n---\n\n![Img](assets/a.png)\n",
        hash: "h-a1",
        mtime_ms: 1000,
      })
      .mockResolvedValueOnce({
        rel_path: "home.md",
        content: "---\ntitle: Home\n---\n\nSee [[alpha]]\n",
        hash: "h-h1",
        mtime_ms: 1000,
      });

    const writeSpy = vi
      .spyOn(tauriApi, "writeNoteFile")
      .mockResolvedValue({ rel_path: "alpha.md", hash: "h-a2", mtime_ms: 1500 });

    const planSpy = vi.spyOn(tauriApi, "planMoveNote").mockResolvedValue({
      from_rel: "alpha.md",
      to_rel: "sub/alpha.md",
      is_case_only_rename: false,
      affected_files: [
        {
          rel_path: "sub/alpha.md",
          previous_rel_path: "alpha.md",
          kind: "moved",
          original_hash: "h-a2",
          original_content: "---\ntitle: Alpha\n---\n\nEdited body\n",
          updated_content:
            "---\ntitle: Alpha\n---\n\n![Img](../assets/a.png)\nEdited body\n",
          unified_diff: "...",
        },
        {
          rel_path: "home.md",
          previous_rel_path: null,
          kind: "link_updated",
          original_hash: "h-h1",
          original_content: "---\ntitle: Home\n---\n\nSee [[alpha]]\n",
          updated_content: "---\ntitle: Home\n---\n\nSee [[sub/alpha]]\n",
          unified_diff: "...",
        },
      ],
    });
    const applySpy = vi.spyOn(tauriApi, "applyMoveNote").mockResolvedValue({
      from_rel: "alpha.md",
      to_rel: "sub/alpha.md",
      updated_files: [
        { rel_path: "sub/alpha.md", hash: "h-a3", mtime_ms: 2000 },
        { rel_path: "home.md", hash: "h-h2", mtime_ms: 2000 },
      ],
    });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("alpha.md");
      await useVaultStore.getState().openNoteTab("home.md");
    });

    const alphaTab = useVaultStore
      .getState()
      .openTabs.find((t) => t.relPath === "alpha.md")!;

    act(() => {
      useVaultStore
        .getState()
        .markTabDirty(alphaTab.id, "---\ntitle: Alpha\n---\n\nEdited body\n");
    });

    // Moving alpha.md should flush dirty alpha.md before planning, then apply & sync both tabs
    await act(async () => {
      const res = await useVaultStore
        .getState()
        .renameOrMoveEntry("alpha.md", "sub/alpha.md");
      expect(res.moved).toBe(true);
    });

    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(planSpy).toHaveBeenCalledWith("alpha.md", "sub/alpha.md");
    expect(applySpy).toHaveBeenCalledTimes(1);

    const updatedTabs = useVaultStore.getState().openTabs;
    const movedTab = updatedTabs.find((t) => t.id === alphaTab.id)!;
    const linkedTab = updatedTabs.find((t) => t.relPath === "home.md")!;
    expect(movedTab.relPath).toBe("sub/alpha.md");
    expect(movedTab.content).toContain("../assets/a.png");
    expect(movedTab.isDirty).toBe(false);
    expect(linkedTab.content).toContain("[[sub/alpha]]");
    expect(linkedTab.diskHash).toBe("h-h2");
  });
});
