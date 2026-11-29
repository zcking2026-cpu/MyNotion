import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as tauriApi from "../../lib/tauri";
import { useEditorStore } from "../editorStore";
import { useVaultStore } from "../vaultStore";

function resetVaultStore() {
  useVaultStore.getState().resetStore?.();
  useEditorStore.getState().clearToast();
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

  it("test_deleted_on_disk_blocks_autosave_and_switch_flush_until_explicit_restore", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-del",
      app_data_dir: "D:/appdata/vh-del",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile")
      .mockResolvedValueOnce({
        rel_path: "ephemeral.md",
        content: "initial body",
        hash: "h-e1",
        mtime_ms: 1000,
      })
      .mockResolvedValueOnce({
        rel_path: "other.md",
        content: "other body",
        hash: "h-o1",
        mtime_ms: 1000,
      });
    const writeSpy = vi.spyOn(tauriApi, "writeNoteFile").mockResolvedValue({
      rel_path: "ephemeral.md",
      hash: "h-e2",
      mtime_ms: 3000,
    });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("ephemeral.md");
    });

    const tabId = useVaultStore.getState().activeTabId!;
    act(() => {
      useVaultStore.getState().markTabDirty(tabId, "unsaved draft");
    });

    await act(async () => {
      await useVaultStore.getState().handleExternalFsEvent({
        kind: "removed",
        rel_path: "ephemeral.md",
      });
    });

    expect(useVaultStore.getState().openTabs[0].deletedOnDisk).toBe(true);

    // Further edits, timer advance, flushSave, and tab switches must NOT recreate deleted file
    act(() => {
      useVaultStore.getState().markTabDirty(tabId, "unsaved draft v2");
    });
    await act(async () => {
      vi.advanceTimersByTime(2000);
      await useVaultStore.getState().flushSave();
      await useVaultStore.getState().openNoteTab("other.md");
      await useVaultStore.getState().setActiveTab(tabId);
    });
    expect(writeSpy).toHaveBeenCalledTimes(0);

    // Explicit restoreDeletedTab intentionally writes the preserved buffer (even if conflict existed)
    await act(async () => {
      const ok = await useVaultStore.getState().restoreDeletedTab(tabId);
      expect(ok).toBe(true);
    });
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy).toHaveBeenCalledWith("ephemeral.md", "unsaved draft v2");
    expect(useVaultStore.getState().openTabs[0].deletedOnDisk).toBe(false);
    expect(useVaultStore.getState().openTabs[0].isDirty).toBe(false);
  });

  it("test_concurrent_flush_save_serializes_writes_and_open_note_tab_dedupes", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-conc",
      app_data_dir: "D:/appdata/vh-conc",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);

    let resolveRead!: (v: tauriApi.NoteFileContent) => void;
    const readSpy = vi.spyOn(tauriApi, "readNoteFile").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );

    let resolveWrite!: (v: tauriApi.WriteReceipt) => void;
    const writeSpy = vi.spyOn(tauriApi, "writeNoteFile").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveWrite = resolve;
        }),
    );

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
    });

    // Double-click race: two concurrent openNoteTab calls before readNoteFile resolves
    let openP1!: Promise<unknown>;
    let openP2!: Promise<unknown>;
    act(() => {
      openP1 = useVaultStore.getState().openNoteTab("dup.md");
      openP2 = useVaultStore.getState().openNoteTab("dup.md");
    });

    await act(async () => {
      resolveRead({
        rel_path: "dup.md",
        content: "hello",
        hash: "h-1",
        mtime_ms: 1000,
      });
      await Promise.all([openP1, openP2]);
    });

    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(useVaultStore.getState().openTabs).toHaveLength(1);

    // Concurrent flushSave calls while writeNoteFile is in flight
    const tabId = useVaultStore.getState().activeTabId!;
    act(() => {
      useVaultStore.getState().markTabDirty(tabId, "updated text");
    });

    let flush1!: Promise<boolean>;
    let flush2!: Promise<boolean>;
    let flush3!: Promise<boolean>;
    act(() => {
      flush1 = useVaultStore.getState().flushSave(tabId);
      flush2 = useVaultStore.getState().flushSave(tabId);
      flush3 = useVaultStore.getState().flushSave(tabId);
    });

    expect(writeSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveWrite({ rel_path: "dup.md", hash: "h-2", mtime_ms: 2000 });
      const results = await Promise.all([flush1, flush2, flush3]);
      expect(results).toEqual([true, true, true]);
    });

    // Only a single writeNoteFile was issued across all 3 concurrent flushSave callers
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(useVaultStore.getState().openTabs[0].isDirty).toBe(false);

    // Mid-flight conflict test: external edit arrives while writeNoteFile is in flight
    let resolveMidFlight!: (v: tauriApi.WriteReceipt) => void;
    writeSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveMidFlight = resolve;
        }),
    );
    vi.spyOn(tauriApi, "readNoteFile").mockResolvedValueOnce({
      rel_path: "dup.md",
      content: "external disk edit",
      hash: "h-ext",
      mtime_ms: 4000,
    });

    act(() => {
      useVaultStore.getState().markTabDirty(tabId, "my mid-flight draft");
    });

    let midFlush!: Promise<boolean>;
    act(() => {
      midFlush = useVaultStore.getState().flushSave(tabId);
    });

    await act(async () => {
      await useVaultStore.getState().handleExternalFsEvent({
        kind: "modified",
        rel_path: "dup.md",
        hash: "h-ext",
      });
    });

    await act(async () => {
      resolveMidFlight({ rel_path: "dup.md", hash: "h-3", mtime_ms: 4500 });
      await midFlush;
    });

    const afterMid = useVaultStore.getState().openTabs[0];
    expect(afterMid.conflict).not.toBeNull();
    expect(afterMid.isDirty).toBe(true);
  });

  it("test_close_tab_preserves_dirty_buffer_on_write_failure_and_flushes_on_switch", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-close",
      app_data_dir: "D:/appdata/vh-close",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile")
      .mockResolvedValueOnce({
        rel_path: "a.md",
        content: "a initial",
        hash: "h-a1",
        mtime_ms: 1000,
      })
      .mockResolvedValueOnce({
        rel_path: "b.md",
        content: "b initial",
        hash: "h-b1",
        mtime_ms: 1000,
      });

    const writeSpy = vi
      .spyOn(tauriApi, "writeNoteFile")
      .mockResolvedValueOnce({ rel_path: "a.md", hash: "h-a2", mtime_ms: 2000 })
      .mockRejectedValueOnce(new Error("Disk full"));

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("a.md");
      await useVaultStore.getState().openNoteTab("b.md");
    });

    const [tabA, tabB] = useVaultStore.getState().openTabs;
    act(() => {
      useVaultStore.getState().markTabDirty(tabA.id, "a edited");
      useVaultStore.getState().markTabDirty(tabB.id, "b edited");
    });

    // setActiveTab from B -> A flushes B (which fails here!) - verify writeSpy called for B
    await act(async () => {
      // Switch from A (current activeTabId is B, so switching to A attempts to flush B)
      // Wait: first test switching A -> B when A succeeds:
      useVaultStore.setState({ activeTabId: tabA.id });
      await useVaultStore.getState().setActiveTab(tabB.id);
    });
    expect(writeSpy).toHaveBeenCalledWith("a.md", "a edited");
    expect(useVaultStore.getState().openTabs[0].isDirty).toBe(false);

    // Closing B when writeNoteFile rejects MUST preserve B and show toast
    await act(async () => {
      const closed = await useVaultStore.getState().closeTab(tabB.id);
      expect(closed).toBe(false);
    });

    const tabsAfterFail = useVaultStore.getState().openTabs;
    expect(tabsAfterFail).toHaveLength(2);
    expect(tabsAfterFail[1].content).toBe("b edited");
    expect(tabsAfterFail[1].isDirty).toBe(true);
    expect(tabsAfterFail[1].saveError).toBe("Disk full");
    expect(useEditorStore.getState().statusToast?.kind).toBe("error");
  });

  it("test_rename_flushes_all_dirty_tabs_before_plan_and_catches_errors", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-mv",
      app_data_dir: "D:/appdata/vh-mv",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile")
      .mockResolvedValueOnce({
        rel_path: "alpha.md",
        content: "alpha",
        hash: "h-a1",
        mtime_ms: 1000,
      })
      .mockResolvedValueOnce({
        rel_path: "notes.md",
        content: "unrelated",
        hash: "h-n1",
        mtime_ms: 1000,
      });

    const callOrder: string[] = [];
    vi.spyOn(tauriApi, "writeNoteFile").mockImplementation(async (rel) => {
      callOrder.push(`write:${rel}`);
      return { rel_path: rel, hash: "h-2", mtime_ms: 2000 };
    });
    vi.spyOn(tauriApi, "planMoveNote").mockImplementation(async () => {
      callOrder.push("plan");
      throw new Error("AlreadyExists: sub/alpha.md");
    });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("alpha.md");
      await useVaultStore.getState().openNoteTab("notes.md");
    });

    const notesTab = useVaultStore.getState().openTabs[1];
    act(() => {
      useVaultStore.getState().markTabDirty(notesTab.id, "newly typed [[alpha]]");
    });

    await act(async () => {
      const res = await useVaultStore
        .getState()
        .renameOrMoveEntry("alpha.md", "sub/alpha.md");
      expect(res.moved).toBe(false);
      expect(res.error).toContain("AlreadyExists");
    });

    // Unsaved notes.md was flushed BEFORE planMoveNote so SQLite backlinks would see [[alpha]]
    expect(callOrder).toEqual(["write:notes.md", "plan"]);
  });

  it("test_external_created_event_recovers_deleted_on_disk_dirty_and_clean_tabs", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-recreate",
      app_data_dir: "D:/appdata/vh-recreate",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile")
      .mockResolvedValueOnce({
        rel_path: "dirty.md",
        content: "dirty initial",
        hash: "h-d1",
        mtime_ms: 1000,
      })
      .mockResolvedValueOnce({
        rel_path: "clean.md",
        content: "clean initial",
        hash: "h-c1",
        mtime_ms: 1000,
      })
      .mockResolvedValueOnce({
        rel_path: "dirty.md",
        content: "recreated dirty disk content",
        hash: "h-d-new",
        mtime_ms: 5000,
      })
      .mockResolvedValueOnce({
        rel_path: "clean.md",
        content: "recreated clean disk content",
        hash: "h-c-new",
        mtime_ms: 6000,
      });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("dirty.md");
      await useVaultStore.getState().openNoteTab("clean.md");
    });

    const dirtyTab = useVaultStore
      .getState()
      .openTabs.find((t) => t.relPath === "dirty.md")!;
    const cleanTab = useVaultStore
      .getState()
      .openTabs.find((t) => t.relPath === "clean.md")!;

    act(() => {
      useVaultStore.getState().markTabDirty(dirtyTab.id, "my unsaved edits");
      useVaultStore.setState((s) => ({
        openTabs: s.openTabs.map((t) =>
          t.id === dirtyTab.id || t.id === cleanTab.id
            ? { ...t, deletedOnDisk: true }
            : t,
        ),
      }));
    });

    // 1. External created event on dirty deletedOnDisk tab transitions to conflict banner
    await act(async () => {
      await useVaultStore.getState().handleExternalFsEvent({
        kind: "created",
        rel_path: "dirty.md",
        hash: "h-d-new",
      });
    });

    const updatedDirty = useVaultStore
      .getState()
      .openTabs.find((t) => t.id === dirtyTab.id)!;
    expect(updatedDirty.deletedOnDisk).toBe(false);
    expect(updatedDirty.isDirty).toBe(true);
    expect(updatedDirty.content).toBe("my unsaved edits");
    expect(updatedDirty.conflict).toMatchObject({
      diskContent: "recreated dirty disk content",
      diskHash: "h-d-new",
      diskMtimeMs: 5000,
    });

    // 2. External created event on clean deletedOnDisk tab reloads from disk and clears flag
    await act(async () => {
      await useVaultStore.getState().handleExternalFsEvent({
        kind: "created",
        rel_path: "clean.md",
        hash: "h-c-new",
      });
    });

    const updatedClean = useVaultStore
      .getState()
      .openTabs.find((t) => t.id === cleanTab.id)!;
    expect(updatedClean.deletedOnDisk).toBe(false);
    expect(updatedClean.isDirty).toBe(false);
    expect(updatedClean.conflict).toBeNull();
    expect(updatedClean.content).toBe("recreated clean disk content");
    expect(updatedClean.diskHash).toBe("h-c-new");
  });
});
