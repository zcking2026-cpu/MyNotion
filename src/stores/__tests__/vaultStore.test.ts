import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as editorExtensions from "../../components/editor/extensions";
import * as tauriApi from "../../lib/tauri";
import { buildLiveAppWorkspaceSnapshot, useAiStore } from "../aiStore";
import { useEditorStore } from "../editorStore";
import { useInNoteAiStore } from "../inNoteAiStore";
import { useMcpStore } from "../mcpStore";
import { type VaultState, useVaultStore } from "../vaultStore";

function resetVaultStore() {
  useVaultStore.getState().resetStore?.();
  useAiStore.getState().resetStore();
  useMcpStore.getState().resetStore();
  useInNoteAiStore.getState().clearAll();
  useEditorStore.setState({ tabsEnabled: false });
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
    useEditorStore.setState({ tabsEnabled: true });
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
    useEditorStore.setState({ tabsEnabled: true });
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
    useEditorStore.setState({ tabsEnabled: true });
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
    useEditorStore.setState({ tabsEnabled: true });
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
    useEditorStore.setState({ tabsEnabled: true });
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

  it("test_virtual_parent_tab_zero_write_on_open_and_lazy_materializes_on_edit", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-virt",
      app_data_dir: "D:/appdata/vh-virt",
    });
    const listTreeSpy = vi
      .spyOn(tauriApi, "listVaultTree")
      .mockResolvedValue([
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
      ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    const writeSpy = vi
      .spyOn(tauriApi, "writeNoteFile")
      .mockResolvedValue({
        rel_path: "Docs.md",
        hash: "h-docs-1",
        mtime_ms: 2000,
      });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
    });

    // Clear any initial auto-opened note so we focus cleanly on virtual parent open
    await act(async () => {
      const existing = useVaultStore.getState().openTabs[0];
      if (existing) {
        await useVaultStore.getState().closeTab(existing.id);
      }
    });

    const treeCallsBeforeOpen = listTreeSpy.mock.calls.length;

    let virtualTab!: ReturnType<typeof useVaultStore.getState>["openTabs"][number];
    await act(async () => {
      virtualTab = await useVaultStore
        .getState()
        .openVirtualParentTab("Docs", "Docs");
    });

    expect(writeSpy).toHaveBeenCalledTimes(0);
    expect(virtualTab.isVirtual).toBe(true);
    expect(virtualTab.relPath).toBe("Docs.md");
    expect(virtualTab.content).toBe("");
    expect(virtualTab.isDirty).toBe(false);

    // Closing clean virtual tab performs zero writes
    await act(async () => {
      const closed = await useVaultStore.getState().closeTab(virtualTab.id);
      expect(closed).toBe(true);
    });
    expect(writeSpy).toHaveBeenCalledTimes(0);

    // Reopen virtual parent tab, edit, and flushSave -> materializes Docs.md and clears isVirtual
    await act(async () => {
      virtualTab = await useVaultStore
        .getState()
        .openVirtualParentTab("Docs", "Docs");
    });
    act(() => {
      useVaultStore
        .getState()
        .markTabDirty(virtualTab.id, "---\ntitle: Docs\n---\n\nOverview\n");
    });
    await act(async () => {
      const ok = await useVaultStore.getState().flushSave(virtualTab.id);
      expect(ok).toBe(true);
    });

    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy).toHaveBeenCalledWith(
      "Docs.md",
      "---\ntitle: Docs\n---\n\nOverview\n",
    );
    const materialized = useVaultStore
      .getState()
      .openTabs.find((t) => t.id === virtualTab.id)!;
    expect(materialized.isVirtual).toBe(false);
    expect(materialized.isDirty).toBe(false);
    expect(listTreeSpy.mock.calls.length).toBeGreaterThan(treeCallsBeforeOpen);
  });

  it("test_single_page_mode_replaces_active_tab_and_protects_conflicted_tab", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-single",
      app_data_dir: "D:/appdata/vh-single",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile")
      .mockResolvedValueOnce({
        rel_path: "a.md",
        content: "content A",
        hash: "h-a1",
        mtime_ms: 1000,
      })
      .mockResolvedValueOnce({
        rel_path: "b.md",
        content: "content B",
        hash: "h-b1",
        mtime_ms: 1000,
      })
      .mockResolvedValueOnce({
        rel_path: "c.md",
        content: "content C",
        hash: "h-c1",
        mtime_ms: 1000,
      });
    const writeSpy = vi
      .spyOn(tauriApi, "writeNoteFile")
      .mockResolvedValue({ rel_path: "a.md", hash: "h-a2", mtime_ms: 1500 });

    expect(useEditorStore.getState().tabsEnabled).toBe(false);

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("a.md");
    });

    const tabAId = useVaultStore.getState().activeTabId!;
    act(() => {
      useVaultStore.getState().markTabDirty(tabAId, "edited A");
    });

    // Opening B in single-page mode flushes dirty A then replaces A with B
    await act(async () => {
      await useVaultStore.getState().openNoteTab("b.md");
    });

    expect(writeSpy).toHaveBeenCalledWith("a.md", "edited A");
    expect(useVaultStore.getState().openTabs).toHaveLength(1);
    expect(useVaultStore.getState().openTabs[0].relPath).toBe("b.md");

    // Mark B as conflicted; opening C must refuse replacement and show warning toast
    const tabBId = useVaultStore.getState().activeTabId!;
    act(() => {
      useVaultStore.setState((s) => ({
        openTabs: s.openTabs.map((t) =>
          t.id === tabBId
            ? {
                ...t,
                isDirty: true,
                content: "local B",
                conflict: {
                  diskContent: "disk B",
                  diskHash: "h-b-disk",
                  diskMtimeMs: 2000,
                  detectedAt: 2000,
                },
              }
            : t,
        ),
      }));
    });

    await act(async () => {
      const opened = await useVaultStore.getState().openNoteTab("c.md");
      expect(opened).toBeNull();
    });

    expect(useVaultStore.getState().openTabs).toHaveLength(1);
    expect(useVaultStore.getState().openTabs[0].relPath).toBe("b.md");
    expect(useVaultStore.getState().openTabs[0].content).toBe("local B");
    expect(useEditorStore.getState().statusToast?.kind).toBe("warning");
  });

  it("test_collapseTabsToActive_flushes_clean_and_preserves_conflicted_background_tabs", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-collapse",
      app_data_dir: "D:/appdata/vh-collapse",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    const getSettingSpy = vi
      .spyOn(tauriApi, "getGlobalSetting")
      .mockImplementation(async (key) => {
        if (key === "ui.tabs_enabled") {
          return "true";
        }
        if (key === "ui.theme") {
          return "dark";
        }
        return null;
      });
    const setSettingSpy = vi
      .spyOn(tauriApi, "setGlobalSetting")
      .mockResolvedValue();

    await act(async () => {
      await useEditorStore.getState().hydrateUiSettings();
    });
    expect(getSettingSpy).toHaveBeenCalledWith("ui.tabs_enabled");
    expect(useEditorStore.getState().tabsEnabled).toBe(true);
    expect(useEditorStore.getState().theme).toBe("dark");

    vi.spyOn(tauriApi, "readNoteFile")
      .mockResolvedValueOnce({
        rel_path: "a.md",
        content: "A",
        hash: "h-a",
        mtime_ms: 1000,
      })
      .mockResolvedValueOnce({
        rel_path: "b.md",
        content: "B",
        hash: "h-b",
        mtime_ms: 1000,
      })
      .mockResolvedValueOnce({
        rel_path: "c.md",
        content: "C",
        hash: "h-c",
        mtime_ms: 1000,
      });
    const writeSpy = vi
      .spyOn(tauriApi, "writeNoteFile")
      .mockResolvedValue({ rel_path: "b.md", hash: "h-b2", mtime_ms: 2000 });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("a.md");
      await useVaultStore.getState().openNoteTab("b.md");
      await useVaultStore.getState().openNoteTab("c.md");
    });

    const [tabA, tabB, tabC] = useVaultStore.getState().openTabs;
    act(() => {
      useVaultStore.setState({ activeTabId: tabA.id });
      useVaultStore.getState().markTabDirty(tabB.id, "B edited");
      useVaultStore.setState((s) => ({
        openTabs: s.openTabs.map((t) =>
          t.id === tabC.id
            ? {
                ...t,
                isDirty: true,
                content: "C local",
                conflict: {
                  diskContent: "C disk",
                  diskHash: "h-c-disk",
                  diskMtimeMs: 3000,
                  detectedAt: 3000,
                },
              }
            : t,
        ),
      }));
    });

    let collapseRes!: { keptBlockedCount: number };
    await act(async () => {
      collapseRes = await useVaultStore.getState().collapseTabsToActive();
      await useEditorStore.getState().setTabsEnabled(false);
    });

    expect(writeSpy).toHaveBeenCalledWith("b.md", "B edited");
    expect(collapseRes).toEqual({ keptBlockedCount: 1 });
    expect(setSettingSpy).toHaveBeenCalledWith("ui.tabs_enabled", "false");
    expect(useEditorStore.getState().tabsEnabled).toBe(false);

    const remainingPaths = useVaultStore
      .getState()
      .openTabs.map((t) => t.relPath);
    expect(remainingPaths).toEqual(["a.md", "c.md"]);
  });

  it("test_moveOrRenamePageNode_and_deletePageNode_sync_tabs_and_favorites", async () => {
    useEditorStore.setState({ tabsEnabled: true });
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-page",
      app_data_dir: "D:/appdata/vh-page",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    const setSettingSpy = vi
      .spyOn(tauriApi, "setGlobalSetting")
      .mockResolvedValue();
    vi.spyOn(tauriApi, "readNoteFile")
      .mockResolvedValueOnce({
        rel_path: "Architecture.md",
        content: "---\ntitle: Architecture\n---\n\nParent body\n",
        hash: "h-arch-1",
        mtime_ms: 1000,
      })
      .mockResolvedValueOnce({
        rel_path: "Architecture/Storage & Sync.md",
        content: "---\ntitle: Storage & Sync\n---\n\nChild body\n",
        hash: "h-child-1",
        mtime_ms: 1000,
      });
    const moveSubtreeSpy = vi
      .spyOn(tauriApi, "movePageSubtree")
      .mockResolvedValue({
        moved_notes: [
          {
            from_rel: "Architecture.md",
            to_rel: "System Design.md",
            receipt: {
              rel_path: "System Design.md",
              hash: "h-arch-2",
              mtime_ms: 2000,
            },
          },
          {
            from_rel: "Architecture/Storage & Sync.md",
            to_rel: "System Design/Storage & Sync.md",
            receipt: {
              rel_path: "System Design/Storage & Sync.md",
              hash: "h-child-2",
              mtime_ms: 2000,
            },
          },
        ],
        updated_link_files: [],
        from_dir_rel: "Architecture",
        to_dir_rel: "System Design",
      });
    const deleteSpy = vi
      .spyOn(tauriApi, "deleteVaultEntry")
      .mockResolvedValue();

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("Architecture.md");
      await useVaultStore
        .getState()
        .openNoteTab("Architecture/Storage & Sync.md");
      await useVaultStore.getState().toggleFavorite("Architecture.md");
      await useVaultStore
        .getState()
        .toggleFavorite("Architecture/Storage & Sync.md");
    });

    act(() => {
      useVaultStore.getState().setFolderViewMode("Architecture", "table");
      useVaultStore.getState().setFolderViewMode("Architecture/Sub", "kanban");
    });

    const archNode = {
      id: "Architecture",
      slug: "Architecture",
      title: "Architecture",
      noteRelPath: "Architecture.md",
      childDirRel: "Architecture",
      hasCompanionDir: true,
      children: [
        {
          id: "Architecture/Storage & Sync",
          slug: "Storage & Sync",
          title: "Storage & Sync",
          noteRelPath: "Architecture/Storage & Sync.md",
          childDirRel: "Architecture/Storage & Sync",
          hasCompanionDir: false,
          children: [],
        },
      ],
    };

    // Guard against reserved root assets/ and descendant cycles without calling IPC
    await act(async () => {
      const assetsRes = await useVaultStore
        .getState()
        .moveOrRenamePageNode(archNode, { targetParentDirRel: "Assets/sub" });
      expect(assetsRes.moved).toBe(false);
      expect(useEditorStore.getState().statusToast?.kind).toBe("error");

      useEditorStore.getState().clearToast();
      const cycleRes = await useVaultStore
        .getState()
        .moveOrRenamePageNode(archNode, {
          targetParentDirRel: "Architecture/Storage & Sync",
        });
      expect(cycleRes.moved).toBe(false);
      expect(useEditorStore.getState().statusToast?.kind).toBe("error");
    });
    expect(moveSubtreeSpy).toHaveBeenCalledTimes(0);

    // Rename Architecture -> System Design
    await act(async () => {
      const res = await useVaultStore
        .getState()
        .moveOrRenamePageNode(archNode, { newTitle: "System Design" });
      expect(res.moved).toBe(true);
    });

    expect(moveSubtreeSpy).toHaveBeenCalledWith({
      from_note_rel: "Architecture.md",
      from_dir_rel: "Architecture",
      to_note_rel: "System Design.md",
      to_dir_rel: "System Design",
      new_title: "System Design",
    });

    const stateAfterMove = useVaultStore.getState();
    expect(stateAfterMove.openTabs.map((t) => t.relPath)).toEqual([
      "System Design.md",
      "System Design/Storage & Sync.md",
    ]);
    expect(stateAfterMove.openTabs[0].title).toBe("System Design");
    expect(stateAfterMove.favorites).toEqual([
      "System Design.md",
      "System Design/Storage & Sync.md",
    ]);
    expect(stateAfterMove.folderViewModes).toEqual({
      "System Design": "table",
      "System Design/Sub": "kanban",
    });
    expect(stateAfterMove.activeFolderView).toEqual({
      folderRel: "System Design/Sub",
      mode: "kanban",
    });

    // Deleting the renamed node with companion dir deletes BOTH .md and directory
    const renamedNode = {
      ...archNode,
      id: "System Design",
      slug: "System Design",
      title: "System Design",
      noteRelPath: "System Design.md",
      childDirRel: "System Design",
      hasCompanionDir: true,
    };

    await act(async () => {
      await useVaultStore.getState().deletePageNode(renamedNode);
    });

    expect(deleteSpy).toHaveBeenCalledWith("System Design.md");
    expect(deleteSpy).toHaveBeenCalledWith("System Design");
    expect(useVaultStore.getState().openTabs).toHaveLength(0);
    expect(useVaultStore.getState().favorites).toEqual([]);
    expect(useVaultStore.getState().activeFolderView).toBeNull();
    expect(setSettingSpy).toHaveBeenLastCalledWith(
      "vault.vh-page.favorites",
      "[]",
    );
  });

  it("test_single_page_mode_split_pane_replaces_only_split_tab_and_protects_createNote", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-split-single",
      app_data_dir: "D:/appdata/vh-split-single",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile")
      .mockResolvedValueOnce({
        rel_path: "a.md",
        content: "content A",
        hash: "h-a1",
        mtime_ms: 1000,
      })
      .mockResolvedValueOnce({
        rel_path: "b.md",
        content: "content B",
        hash: "h-b1",
        mtime_ms: 1000,
      })
      .mockResolvedValueOnce({
        rel_path: "c.md",
        content: "content C",
        hash: "h-c1",
        mtime_ms: 1000,
      })
      .mockResolvedValueOnce({
        rel_path: "d.md",
        content: "content D",
        hash: "h-d1",
        mtime_ms: 1000,
      });
    const writeSpy = vi
      .spyOn(tauriApi, "writeNoteFile")
      .mockResolvedValue({ rel_path: "b.md", hash: "h-b2", mtime_ms: 1500 });
    const createSpy = vi
      .spyOn(tauriApi, "createNoteFile")
      .mockResolvedValue({
        rel_path: "new-split.md",
        content: "---\ntitle: New Split\n---\n\n",
        hash: "h-new",
        mtime_ms: 2000,
      });

    expect(useEditorStore.getState().tabsEnabled).toBe(false);

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("a.md");
      await useVaultStore.getState().openNoteTab("b.md", { pane: "split" });
    });

    const tabAId = useVaultStore.getState().activeTabId!;
    const tabBId = useVaultStore.getState().splitTabId!;
    expect(useVaultStore.getState().focusedPane).toBe("split");
    expect(useVaultStore.getState().openTabs.map((t) => t.relPath)).toEqual([
      "a.md",
      "b.md",
    ]);

    // Dirty split tab B is flushed then evicted when opening C while split pane is focused
    act(() => {
      useVaultStore.getState().markTabDirty(tabBId, "edited B");
    });

    await act(async () => {
      await useVaultStore.getState().openNoteTab("c.md");
    });

    expect(writeSpy).toHaveBeenCalledWith("b.md", "edited B");
    expect(useVaultStore.getState().openTabs.map((t) => t.relPath)).toEqual([
      "a.md",
      "c.md",
    ]);
    expect(useVaultStore.getState().activeTabId).toBe(tabAId);
    const tabCId = useVaultStore.getState().splitTabId!;
    expect(
      useVaultStore.getState().openTabs.find((t) => t.id === tabCId)?.relPath,
    ).toBe("c.md");

    // Mark split tab C conflicted; both openNoteTab and createNote must refuse replacement
    act(() => {
      useVaultStore.setState((s) => ({
        openTabs: s.openTabs.map((t) =>
          t.id === tabCId
            ? {
                ...t,
                isDirty: true,
                content: "local C",
                conflict: {
                  diskContent: "disk C",
                  diskHash: "h-c-disk",
                  diskMtimeMs: 2500,
                  detectedAt: 2500,
                },
              }
            : t,
        ),
      }));
    });

    await act(async () => {
      expect(await useVaultStore.getState().openNoteTab("d.md")).toBeNull();
    });
    expect(useEditorStore.getState().statusToast?.kind).toBe("warning");
    expect(useVaultStore.getState().openTabs.map((t) => t.relPath)).toEqual([
      "a.md",
      "c.md",
    ]);

    useEditorStore.getState().clearToast();
    await act(async () => {
      expect(
        await useVaultStore.getState().createNote("", "Blocked"),
      ).toBeNull();
    });
    expect(createSpy).not.toHaveBeenCalled();
    expect(useEditorStore.getState().statusToast?.kind).toBe("warning");
    expect(useVaultStore.getState().openTabs.map((t) => t.relPath)).toEqual([
      "a.md",
      "c.md",
    ]);

    // Dirty split tab whose save fails also blocks createNote without leaking an orphan
    act(() => {
      useVaultStore.setState((s) => ({
        openTabs: s.openTabs.map((t) =>
          t.id === tabCId
            ? { ...t, conflict: null, isDirty: true, content: "unsaved C" }
            : t,
        ),
      }));
    });
    writeSpy.mockRejectedValueOnce(new Error("Disk full"));
    useEditorStore.getState().clearToast();

    await act(async () => {
      expect(
        await useVaultStore.getState().createNote("", "SaveFail"),
      ).toBeNull();
    });
    expect(createSpy).not.toHaveBeenCalled();
    expect(useEditorStore.getState().statusToast?.kind).toBe("warning");
    expect(useVaultStore.getState().openTabs.map((t) => t.relPath)).toEqual([
      "a.md",
      "c.md",
    ]);

    // Clean split tab is replaced cleanly by createNote while keeping primary tab intact
    act(() => {
      useVaultStore.setState((s) => ({
        openTabs: s.openTabs.map((t) =>
          t.id === tabCId ? { ...t, isDirty: false, saveError: null } : t,
        ),
      }));
    });
    await act(async () => {
      const created = await useVaultStore.getState().createNote("", "New Split");
      expect(created?.relPath).toBe("new-split.md");
    });
    expect(useVaultStore.getState().openTabs.map((t) => t.relPath)).toEqual([
      "a.md",
      "new-split.md",
    ]);
    expect(useVaultStore.getState().activeTabId).toBe(tabAId);
    expect(
      useVaultStore
        .getState()
        .openTabs.find((t) => t.id === useVaultStore.getState().splitTabId)
        ?.relPath,
    ).toBe("new-split.md");
  });

  it("test_deletePageNode_partial_failure_cleans_deleted_note_and_refreshes_before_rethrowing", async () => {
    useEditorStore.setState({ tabsEnabled: true });
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-partial-del",
      app_data_dir: "D:/appdata/vh-partial-del",
    });
    const listTreeSpy = vi
      .spyOn(tauriApi, "listVaultTree")
      .mockResolvedValue([]);
    const searchSpy = vi
      .spyOn(tauriApi, "searchNotes")
      .mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    const setSettingSpy = vi
      .spyOn(tauriApi, "setGlobalSetting")
      .mockResolvedValue();
    vi.spyOn(tauriApi, "readNoteFile")
      .mockResolvedValueOnce({
        rel_path: "Architecture.md",
        content: "---\ntitle: Architecture\n---\n\nParent\n",
        hash: "h-arch",
        mtime_ms: 1000,
      })
      .mockResolvedValueOnce({
        rel_path: "Architecture/Child.md",
        content: "---\ntitle: Child\n---\n\nChild\n",
        hash: "h-child",
        mtime_ms: 1000,
      });
    vi.spyOn(tauriApi, "deleteVaultEntry").mockImplementation(async (relPath) => {
      if (relPath === "Architecture") {
        throw new Error("Companion dir locked");
      }
    });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("Architecture.md");
      await useVaultStore
        .getState()
        .openNoteTab("Architecture/Child.md", { pane: "split" });
      await useVaultStore.getState().toggleFavorite("Architecture.md");
      await useVaultStore.getState().toggleFavorite("Architecture/Child.md");
    });

    act(() => {
      useVaultStore.getState().setFolderViewMode("Architecture", "table");
      useVaultStore.getState().openFolderView("Architecture", "table");
    });

    const treeCallsBefore = listTreeSpy.mock.calls.length;
    const searchCallsBefore = searchSpy.mock.calls.length;

    const archNode = {
      id: "Architecture",
      slug: "Architecture",
      title: "Architecture",
      noteRelPath: "Architecture.md",
      childDirRel: "Architecture",
      hasCompanionDir: true,
      children: [
        {
          id: "Architecture/Child",
          slug: "Child",
          title: "Child",
          noteRelPath: "Architecture/Child.md",
          childDirRel: "Architecture/Child",
          hasCompanionDir: false,
          children: [],
        },
      ],
    };

    let caughtErr: unknown = null;
    await act(async () => {
      try {
        await useVaultStore.getState().deletePageNode(archNode);
      } catch (err) {
        caughtErr = err;
      }
    });

    expect((caughtErr as Error)?.message).toBe("Companion dir locked");
    const stateAfter = useVaultStore.getState();
    // Deleted Architecture.md was evicted from openTabs and favorites, while surviving child/dir state remains intact
    expect(stateAfter.openTabs.map((t) => t.relPath)).toEqual([
      "Architecture/Child.md",
    ]);
    expect(stateAfter.activeTabId).toBe(stateAfter.openTabs[0].id);
    expect(stateAfter.splitTabId).toBe(stateAfter.openTabs[0].id);
    expect(stateAfter.favorites).toEqual(["Architecture/Child.md"]);
    expect(stateAfter.folderViewModes).toEqual({ Architecture: "table" });
    expect(stateAfter.activeFolderView).toEqual({
      folderRel: "Architecture",
      mode: "table",
    });
    expect(setSettingSpy).toHaveBeenLastCalledWith(
      "vault.vh-partial-del.favorites",
      JSON.stringify(["Architecture/Child.md"]),
    );
    expect(listTreeSpy.mock.calls.length).toBeGreaterThan(treeCallsBefore);
    expect(searchSpy.mock.calls.length).toBeGreaterThan(searchCallsBefore);
  });

  it("test_deleteEntry_matches_paths_case_insensitively", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-ci-del",
      app_data_dir: "D:/appdata/vh-ci-del",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "setGlobalSetting").mockResolvedValue();
    vi.spyOn(tauriApi, "readNoteFile").mockResolvedValue({
      rel_path: "Docs/Guide.md",
      content: "# Guide",
      hash: "h-g",
      mtime_ms: 1000,
    });
    vi.spyOn(tauriApi, "deleteVaultEntry").mockResolvedValue();

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("Docs/Guide.md");
      await useVaultStore.getState().toggleFavorite("Docs/Guide.md");
    });

    act(() => {
      useVaultStore.getState().openFolderView("Docs/Sub", "table");
    });

    await act(async () => {
      await useVaultStore.getState().deleteEntry("docs");
    });

    const state = useVaultStore.getState();
    expect(state.openTabs).toHaveLength(0);
    expect(state.favorites).toEqual([]);
    expect(state.activeFolderView).toBeNull();
  });

  it("test_navigation_back_forward_dedupes_remaps_prunes_and_skips_deleted", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-nav",
      app_data_dir: "D:/appdata/vh-nav",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "setGlobalSetting").mockResolvedValue();
    vi.spyOn(tauriApi, "deleteVaultEntry").mockResolvedValue();

    const missingOnDisk = new Set<string>();
    vi.spyOn(tauriApi, "readNoteFile").mockImplementation(async (relPath) => {
      if (missingOnDisk.has(relPath)) {
        throw new Error(`NotFound: ${relPath}`);
      }
      return {
        rel_path: relPath,
        content: `---\ntitle: ${relPath.replace(/\.md$/, "")}\n---\n\nBody of ${relPath}\n`,
        hash: `h-${relPath}`,
        mtime_ms: 1000,
      };
    });

    vi.spyOn(tauriApi, "movePageSubtree").mockImplementation(async (input) => ({
      moved_notes:
        input.from_note_rel && input.to_note_rel
          ? [
              {
                from_rel: input.from_note_rel,
                to_rel: input.to_note_rel,
                receipt: {
                  rel_path: input.to_note_rel,
                  hash: "h-b2",
                  mtime_ms: 2000,
                },
              },
            ]
          : [],
      updated_link_files: [],
      from_dir_rel: input.from_dir_rel,
      to_dir_rel: input.to_dir_rel,
    }));

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("A.md");
      await useVaultStore.getState().openNoteTab("B.md");
      // Dedupe: navigating to B again must not push duplicate entry
      await useVaultStore.getState().openNoteTab("B.md");
      await useVaultStore.getState().openNoteTab("C.md");
    });

    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "note",
      relPath: "C.md",
    });
    expect(useVaultStore.getState().navBackStack).toEqual([
      { kind: "note", relPath: "A.md" },
      { kind: "note", relPath: "B.md" },
    ]);
    expect(useVaultStore.getState().navForwardStack).toEqual([]);

    // Back -> B, Back -> A, Forward -> B
    await act(async () => {
      expect(await useVaultStore.getState().navigateBack()).toBe(true);
    });
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "note",
      relPath: "B.md",
    });
    expect(useVaultStore.getState().navBackStack).toEqual([
      { kind: "note", relPath: "A.md" },
    ]);
    expect(useVaultStore.getState().navForwardStack).toEqual([
      { kind: "note", relPath: "C.md" },
    ]);

    await act(async () => {
      expect(await useVaultStore.getState().navigateBack()).toBe(true);
    });
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "note",
      relPath: "A.md",
    });
    expect(useVaultStore.getState().navForwardStack).toEqual([
      { kind: "note", relPath: "C.md" },
      { kind: "note", relPath: "B.md" },
    ]);

    await act(async () => {
      expect(await useVaultStore.getState().navigateForward()).toBe(true);
    });
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "note",
      relPath: "B.md",
    });
    expect(useVaultStore.getState().navBackStack).toEqual([
      { kind: "note", relPath: "A.md" },
    ]);
    expect(useVaultStore.getState().navForwardStack).toEqual([
      { kind: "note", relPath: "C.md" },
    ]);

    // Navigate to D clears forward stack
    await act(async () => {
      await useVaultStore.getState().openNoteTab("D.md");
    });
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "note",
      relPath: "D.md",
    });
    expect(useVaultStore.getState().navBackStack).toEqual([
      { kind: "note", relPath: "A.md" },
      { kind: "note", relPath: "B.md" },
    ]);
    expect(useVaultStore.getState().navForwardStack).toEqual([]);

    // Rename B -> B2 updates stack
    await act(async () => {
      await useVaultStore.getState().moveOrRenamePageNode(
        {
          id: "B",
          slug: "B",
          title: "B",
          noteRelPath: "B.md",
          childDirRel: "B",
          hasCompanionDir: false,
          children: [],
        },
        { newTitle: "B2" },
      );
    });
    expect(useVaultStore.getState().navBackStack).toEqual([
      { kind: "note", relPath: "A.md" },
      { kind: "note", relPath: "B2.md" },
    ]);

    // Navigate to E then delete D via deleteEntry -> D is pruned cleanly
    await act(async () => {
      await useVaultStore.getState().openNoteTab("E.md");
      await useVaultStore.getState().deleteEntry("D.md");
    });
    expect(useVaultStore.getState().navBackStack).toEqual([
      { kind: "note", relPath: "A.md" },
      { kind: "note", relPath: "B2.md" },
    ]);

    // Externally deleted file B2 on disk is skipped gracefully on Back -> lands on A
    missingOnDisk.add("B2.md");
    await act(async () => {
      expect(await useVaultStore.getState().navigateBack()).toBe(true);
    });
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "note",
      relPath: "A.md",
    });
    expect(useVaultStore.getState().navBackStack).toEqual([]);

    // If remaining forward target E is also missing on disk, skip & show toast
    missingOnDisk.add("E.md");
    await act(async () => {
      expect(await useVaultStore.getState().navigateForward()).toBe(false);
    });
    expect(useVaultStore.getState().navForwardStack).toEqual([]);
    expect(useEditorStore.getState().statusToast?.kind).toBe("info");

    // Conflict tab in single-page mode blocks Back cleanly without mutating stacks
    await act(async () => {
      await useVaultStore.getState().openNoteTab("C.md");
    });
    const tabCId = useVaultStore.getState().activeTabId!;
    act(() => {
      useVaultStore.setState((s) => ({
        openTabs: s.openTabs.map((t) =>
          t.id === tabCId
            ? {
                ...t,
                isDirty: true,
                content: "conflicted local C",
                conflict: {
                  diskContent: "disk C",
                  diskHash: "h-c-disk",
                  diskMtimeMs: 3000,
                  detectedAt: 3000,
                },
              }
            : t,
        ),
      }));
    });
    useEditorStore.getState().clearToast();

    await act(async () => {
      expect(await useVaultStore.getState().navigateBack()).toBe(false);
    });
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "note",
      relPath: "C.md",
    });
    expect(useVaultStore.getState().navBackStack).toEqual([
      { kind: "note", relPath: "A.md" },
    ]);
    expect(useEditorStore.getState().statusToast?.kind).toBe("warning");
  });

  it("test_syncUntitledFilename_renames_untitled_and_avoids_sibling_collision", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-untitled",
      app_data_dir: "D:/appdata/vh-untitled",
    });
    const treeNodes: tauriApi.VaultTreeNode[] = [
      {
        rel_path: "Notes.md",
        name: "Notes.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
      {
        rel_path: "Untitled.md",
        name: "Untitled.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
      {
        rel_path: "Architecture.md",
        name: "Architecture.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
    ];
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue(treeNodes);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile").mockImplementation(async (relPath) => ({
      rel_path: relPath,
      content: `---\ntitle: ${relPath.replace(/\.md$/, "")}\n---\n\nBody\n`,
      hash: `h-${relPath}`,
      mtime_ms: 1000,
    }));
    vi.spyOn(tauriApi, "createNoteFile").mockResolvedValue({
      rel_path: "Untitled.md",
      content: "---\ntitle: \"Untitled\"\n---\n\n",
      hash: "h-u1",
      mtime_ms: 1500,
    });
    const moveSpy = vi
      .spyOn(tauriApi, "movePageSubtree")
      .mockResolvedValue({
        moved_notes: [
          {
            from_rel: "Untitled.md",
            to_rel: "Notes-2.md",
            receipt: { rel_path: "Notes-2.md", hash: "h-n2", mtime_ms: 2000 },
          },
        ],
        updated_link_files: [],
        from_dir_rel: null,
        to_dir_rel: null,
      });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().createNote("", "Untitled");
    });

    const untitledTab = useVaultStore
      .getState()
      .openTabs.find((t) => t.relPath === "Untitled.md")!;
    expect(untitledTab).toBeTruthy();

    await act(async () => {
      const res = await useVaultStore
        .getState()
        .syncUntitledFilename(untitledTab.id, "Notes");
      expect(res.moved).toBe(true);
      expect(res.toRel).toBe("Notes-2.md");
    });

    expect(moveSpy).toHaveBeenCalledTimes(1);
    expect(moveSpy).toHaveBeenCalledWith({
      from_note_rel: "Untitled.md",
      from_dir_rel: null,
      to_note_rel: "Notes-2.md",
      to_dir_rel: null,
      new_title: "Notes",
    });
    const renamedTab = useVaultStore
      .getState()
      .openTabs.find((t) => t.id === untitledTab.id)!;
    expect(renamedTab.relPath).toBe("Notes-2.md");
    expect(renamedTab.title).toBe("Notes");

    // Calling on a non-untitled file (Architecture.md) is a no-op
    moveSpy.mockClear();
    await act(async () => {
      const archTab = await useVaultStore.getState().openNoteTab("Architecture.md");
      expect(archTab).toBeTruthy();
      const res = await useVaultStore
        .getState()
        .syncUntitledFilename(archTab!.id, "Completely Different");
      expect(res.moved).toBe(false);
    });
    expect(moveSpy).not.toHaveBeenCalled();
  });

  it("test_reloadTabFromDisk_captures_pre_reload_version_of_unsaved_buffer", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-prereload",
      app_data_dir: "D:/appdata/vh-prereload",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);

    const callOrder: string[] = [];
    const saveVersionSpy = vi
      .spyOn(tauriApi, "saveNoteVersion")
      .mockImplementation(async (relPath, reason, content) => {
        callOrder.push(`saveNoteVersion:${reason}:${relPath}`);
        return {
          id: 1,
          rel_path: relPath,
          content_hash: "h-pre",
          byte_len: (content ?? "").length,
          reason,
          created_at: 1000,
          preview: "unsaved",
        };
      });

    const readSpy = vi
      .spyOn(tauriApi, "readNoteFile")
      .mockImplementationOnce(async () => ({
        rel_path: "conflict.md",
        content: "initial content",
        hash: "h-1",
        mtime_ms: 1000,
      }))
      .mockImplementationOnce(async () => {
        callOrder.push("readNoteFile:conflict.md");
        return {
          rel_path: "conflict.md",
          content: "disk replaced content",
          hash: "h-2",
          mtime_ms: 2000,
        };
      });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("conflict.md");
    });

    const tabId = useVaultStore.getState().activeTabId!;
    act(() => {
      useVaultStore.getState().markTabDirty(tabId, "unsaved local buffer");
      useVaultStore.setState((s) => ({
        openTabs: s.openTabs.map((t) =>
          t.id === tabId
            ? {
                ...t,
                conflict: {
                  diskContent: "disk replaced content",
                  diskHash: "h-2",
                  diskMtimeMs: 2000,
                  detectedAt: 2000,
                },
              }
            : t,
        ),
      }));
    });

    await act(async () => {
      await useVaultStore.getState().reloadTabFromDisk(tabId);
    });

    expect(saveVersionSpy).toHaveBeenCalledWith(
      "conflict.md",
      "pre_reload",
      "unsaved local buffer",
    );
    expect(readSpy).toHaveBeenCalledTimes(2);
    expect(callOrder).toEqual([
      "saveNoteVersion:pre_reload:conflict.md",
      "readNoteFile:conflict.md",
    ]);

    const reloaded = useVaultStore.getState().openTabs[0];
    expect(reloaded.content).toBe("disk replaced content");
    expect(reloaded.isDirty).toBe(false);
    expect(reloaded.conflict).toBeNull();

    // applyRestoredNote cleanly resets state and updates catalog
    act(() => {
      useVaultStore.getState().markTabDirty(tabId, "dirty again");
      useVaultStore.getState().applyRestoredNote(tabId, {
        rel_path: "conflict.md",
        content: "---\ntitle: Restored Title\n---\n\nRestored body\n",
        hash: "h-restored",
        mtime_ms: 3000,
      });
    });

    const restoredTab = useVaultStore.getState().openTabs[0];
    expect(restoredTab.content).toContain("Restored body");
    expect(restoredTab.savedContent).toContain("Restored body");
    expect(restoredTab.diskHash).toBe("h-restored");
    expect(restoredTab.diskMtimeMs).toBe(3000);
    expect(restoredTab.title).toBe("Restored Title");
    expect(restoredTab.isDirty).toBe(false);
    expect(restoredTab.conflict).toBeNull();
    expect(restoredTab.deletedOnDisk).toBe(false);
    expect(restoredTab.isVirtual).toBe(false);
    expect(
      useVaultStore
        .getState()
        .notesCatalog.find((n) => n.relPath === "conflict.md")?.title,
    ).toBe("Restored Title");
  });

  it("test_nav_supports_virtual_folder_view_max_depth_100_closeVault_and_concurrent_untitled_dedupe", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-edge",
      app_data_dir: "D:/appdata/vh-edge",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockImplementation(async (key) => {
      if (key === "versions.max_per_note") {
        return "50";
      }
      return null;
    });
    vi.spyOn(tauriApi, "setGlobalSetting").mockResolvedValue();
    const limitSpy = vi
      .spyOn(tauriApi, "setVersionRetentionLimit")
      .mockResolvedValue(100);
    vi.spyOn(tauriApi, "readNoteFile").mockImplementation(async (relPath) => ({
      rel_path: relPath,
      content: `---\ntitle: ${relPath.replace(/\.md$/, "")}\n---\n\nBody\n`,
      hash: `h-${relPath}`,
      mtime_ms: 1000,
    }));

    // editorStore versionRetentionLimit hydration & update
    await act(async () => {
      await useEditorStore.getState().hydrateUiSettings();
    });
    expect(useEditorStore.getState().versionRetentionLimit).toBe(50);
    await act(async () => {
      await useEditorStore.getState().setVersionRetentionLimit(100);
    });
    expect(limitSpy).toHaveBeenCalledWith(100);
    expect(useEditorStore.getState().versionRetentionLimit).toBe(100);

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("Start.md");
      await useVaultStore.getState().openVirtualParentTab("Projects", "Projects");
      useVaultStore.getState().setFolderViewMode("Projects", "table");
    });

    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "folder_view",
      folderRel: "Projects",
      mode: "table",
    });
    expect(useVaultStore.getState().navBackStack).toEqual([
      { kind: "note", relPath: "Start.md" },
      { kind: "virtual_note", childDirRel: "Projects", title: "Projects" },
    ]);

    await act(async () => {
      expect(await useVaultStore.getState().navigateBack()).toBe(true);
    });
    expect(useVaultStore.getState().activeFolderView).toBeNull();
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "virtual_note",
      childDirRel: "Projects",
      title: "Projects",
    });

    await act(async () => {
      expect(await useVaultStore.getState().navigateForward()).toBe(true);
    });
    expect(useVaultStore.getState().activeFolderView).toEqual({
      folderRel: "Projects",
      mode: "table",
    });

    // Max depth 100 cap
    await act(async () => {
      for (let i = 1; i <= 105; i += 1) {
        await useVaultStore.getState().openNoteTab(`Note-${i}.md`);
      }
    });
    expect(useVaultStore.getState().navBackStack).toHaveLength(100);

    // Concurrent syncUntitledFilename (e.g. Enter + blur race) issues only ONE movePageSubtree
    vi.spyOn(tauriApi, "createNoteFile").mockResolvedValue({
      rel_path: "Untitled-2.md",
      content: "---\ntitle: \"Untitled\"\n---\n\n",
      hash: "h-u2",
      mtime_ms: 1500,
    });
    const moveSpy = vi.spyOn(tauriApi, "movePageSubtree").mockResolvedValue({
      moved_notes: [
        {
          from_rel: "Untitled-2.md",
          to_rel: "Roadmap.md",
          receipt: { rel_path: "Roadmap.md", hash: "h-rm", mtime_ms: 2000 },
        },
      ],
      updated_link_files: [],
      from_dir_rel: null,
      to_dir_rel: null,
    });

    await act(async () => {
      await useVaultStore.getState().createNote("", "Untitled");
    });
    const uTab = useVaultStore
      .getState()
      .openTabs.find((t) => t.relPath === "Untitled-2.md")!;

    // Empty / "Untitled" desired title is a no-op
    await act(async () => {
      const r1 = await useVaultStore.getState().syncUntitledFilename(uTab.id, "");
      const r2 = await useVaultStore
        .getState()
        .syncUntitledFilename(uTab.id, "Untitled");
      expect(r1.moved).toBe(false);
      expect(r2.moved).toBe(false);
    });
    expect(moveSpy).not.toHaveBeenCalled();

    // Concurrent calls for "Roadmap" deduplicate to 1 IPC call
    await act(async () => {
      const [resA, resB] = await Promise.all([
        useVaultStore.getState().syncUntitledFilename(uTab.id, "Roadmap"),
        useVaultStore.getState().syncUntitledFilename(uTab.id, "Roadmap"),
      ]);
      expect(resA.moved).toBe(true);
      expect(resB.moved).toBe(true);
    });
    expect(moveSpy).toHaveBeenCalledTimes(1);

    // closeVault clears all navigation history cleanly
    await act(async () => {
      expect(await useVaultStore.getState().closeVault()).toBe(true);
    });
    expect(useVaultStore.getState().navBackStack).toEqual([]);
    expect(useVaultStore.getState().navForwardStack).toEqual([]);
    expect(useVaultStore.getState().navCurrent).toBeNull();
  });

  it("test_concurrent_navigateBack_steps_sequentially_and_preserves_midflight_mutations", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-nav-race",
      app_data_dir: "D:/appdata/vh-nav-race",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([
      { rel_path: "A.md", name: "A.md", is_dir: false, mtime_ms: 1000, children: [] },
      { rel_path: "B.md", name: "B.md", is_dir: false, mtime_ms: 1000, children: [] },
      { rel_path: "C.md", name: "C.md", is_dir: false, mtime_ms: 1000, children: [] },
      { rel_path: "X.md", name: "X.md", is_dir: false, mtime_ms: 1000, children: [] },
    ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "setGlobalSetting").mockResolvedValue();

    let deferredB: ((v: tauriApi.NoteFileContent) => void) | null = null;
    let deferredA: ((v: tauriApi.NoteFileContent) => void) | null = null;
    let delayTargetB = false;
    let delayTargetA = false;

    const readSpy = vi
      .spyOn(tauriApi, "readNoteFile")
      .mockImplementation(async (relPath) => {
        if (relPath === "B.md" && delayTargetB) {
          return new Promise<tauriApi.NoteFileContent>((resolve) => {
            deferredB = resolve;
          });
        }
        if (relPath === "A.md" && delayTargetA) {
          return new Promise<tauriApi.NoteFileContent>((resolve) => {
            deferredA = resolve;
          });
        }
        return {
          rel_path: relPath,
          content: `---\ntitle: ${relPath.replace(/\.md$/, "")}\n---\n\nBody of ${relPath}\n`,
          hash: `h-${relPath}`,
          mtime_ms: 1000,
        };
      });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("A.md");
      await useVaultStore.getState().openNoteTab("B.md");
      await useVaultStore.getState().openNoteTab("C.md");
    });

    // Enable delayed reads when stepping back twice concurrently
    delayTargetB = true;
    delayTargetA = true;
    readSpy.mockClear();

    let p1!: Promise<boolean>;
    let p2!: Promise<boolean>;
    act(() => {
      p1 = useVaultStore.getState().navigateBack();
      p2 = useVaultStore.getState().navigateBack();
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // First navigation must be waiting on B.md before second navigation reads A.md
    expect(deferredB).not.toBeNull();
    expect(deferredA).toBeNull();

    await act(async () => {
      deferredB!({
        rel_path: "B.md",
        content: "---\ntitle: B\n---\n\nBody of B.md\n",
        hash: "h-B-back",
        mtime_ms: 1500,
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(deferredA).not.toBeNull();

    let results!: [boolean, boolean];
    await act(async () => {
      deferredA!({
        rel_path: "A.md",
        content: "---\ntitle: A\n---\n\nBody of A.md\n",
        hash: "h-A-back",
        mtime_ms: 1600,
      });
      results = await Promise.all([p1, p2]);
    });

    expect(results).toEqual([true, true]);
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "note",
      relPath: "A.md",
    });
    expect(useVaultStore.getState().navBackStack).toEqual([]);
    expect(useVaultStore.getState().navForwardStack).toEqual([
      { kind: "note", relPath: "C.md" },
      { kind: "note", relPath: "B.md" },
    ]);

    // Part 2: Mid-flight moveOrRenamePageNode & deleteEntry during await activateNavEntry must survive
    delayTargetB = false;
    delayTargetA = false;
    await act(async () => {
      await useVaultStore.getState().closeVault({ force: true });
      await useVaultStore.getState().openVault("D:/vault");
    });
    // openVault auto-opens the first file (A.md); reset stack cleanly before building X -> A -> B -> C
    await act(async () => {
      await useVaultStore.getState().openNoteTab("X.md");
      useVaultStore.setState({
        navBackStack: [],
        navForwardStack: [],
        navCurrent: { kind: "note", relPath: "X.md" },
      });
      await useVaultStore.getState().openNoteTab("A.md");
      await useVaultStore.getState().openNoteTab("B.md");
      await useVaultStore.getState().openNoteTab("C.md");
    });
    expect(useVaultStore.getState().navBackStack).toEqual([
      { kind: "note", relPath: "X.md" },
      { kind: "note", relPath: "A.md" },
      { kind: "note", relPath: "B.md" },
    ]);

    vi.spyOn(tauriApi, "movePageSubtree").mockResolvedValue({
      moved_notes: [
        {
          from_rel: "A.md",
          to_rel: "A2.md",
          receipt: { rel_path: "A2.md", hash: "h-a2", mtime_ms: 2100 },
        },
      ],
      updated_link_files: [],
      from_dir_rel: null,
      to_dir_rel: null,
    });
    vi.spyOn(tauriApi, "deleteVaultEntry").mockResolvedValue();

    deferredB = null;
    delayTargetB = true;
    let midFlightNav!: Promise<boolean>;
    act(() => {
      midFlightNav = useVaultStore.getState().navigateBack();
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(deferredB).not.toBeNull();

    // Mutate stacks mid-flight while B.md read is unresolved
    await act(async () => {
      await useVaultStore.getState().moveOrRenamePageNode(
        {
          id: "A",
          slug: "A",
          title: "A",
          noteRelPath: "A.md",
          childDirRel: "A",
          hasCompanionDir: false,
          children: [],
        },
        { newTitle: "A2" },
      );
      await useVaultStore.getState().deleteEntry("X.md");
    });

    let navDone = false;
    await act(async () => {
      deferredB!({
        rel_path: "B.md",
        content: "---\ntitle: B\n---\n\nBody of B.md\n",
        hash: "h-B-mid",
        mtime_ms: 2200,
      });
      navDone = await midFlightNav;
    });

    expect(navDone).toBe(true);
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "note",
      relPath: "B.md",
    });
    expect(useVaultStore.getState().navBackStack).toEqual([
      { kind: "note", relPath: "A2.md" },
    ]);
    expect(useVaultStore.getState().navForwardStack).toEqual([
      { kind: "note", relPath: "C.md" },
    ]);
  });

  it("test_syncUntitledFilename_still_renames_when_evicted_in_single_page_mode", async () => {
    useEditorStore.setState({ tabsEnabled: false });
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-evict",
      app_data_dir: "D:/appdata/vh-evict",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([
      { rel_path: "Untitled.md", name: "Untitled.md", is_dir: false, mtime_ms: 1000, children: [] },
      { rel_path: "Untitled-2.md", name: "Untitled-2.md", is_dir: false, mtime_ms: 1000, children: [] },
      { rel_path: "Other.md", name: "Other.md", is_dir: false, mtime_ms: 1000, children: [] },
    ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "setGlobalSetting").mockResolvedValue();
    vi.spyOn(tauriApi, "readNoteFile").mockImplementation(async (relPath) => ({
      rel_path: relPath,
      content:
        relPath === "Untitled.md" || relPath === "Untitled-2.md"
          ? "---\ntitle: \"Untitled\"\n---\n\n"
          : "---\ntitle: Other\n---\n\nOther body\n",
      hash: `h-${relPath}`,
      mtime_ms: 1000,
    }));

    let resolveWrite!: (v: tauriApi.WriteReceipt) => void;
    const writeSpy = vi.spyOn(tauriApi, "writeNoteFile").mockImplementation(
      () =>
        new Promise<tauriApi.WriteReceipt>((resolve) => {
          resolveWrite = resolve;
        }),
    );
    const moveSpy = vi
      .spyOn(tauriApi, "movePageSubtree")
      .mockImplementation(async (req) => ({
        moved_notes: [
          {
            from_rel: req.from_note_rel!,
            to_rel: req.to_note_rel!,
            receipt: {
              rel_path: req.to_note_rel!,
              hash: "h-renamed",
              mtime_ms: 2100,
            },
          },
        ],
        updated_link_files: [],
        from_dir_rel: null,
        to_dir_rel: null,
      }));

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("Untitled.md");
    });

    const untitledTab = useVaultStore.getState().openTabs[0];
    act(() => {
      useVaultStore
        .getState()
        .markTabDirty(untitledTab.id, "---\ntitle: Q1 Plan\n---\n\nDraft\n");
    });

    // Case 1: Concurrent syncUntitledFilename + single-page openNoteTab("Other.md")
    let syncPromise!: ReturnType<VaultState["syncUntitledFilename"]>;
    let switchPromise!: ReturnType<VaultState["openNoteTab"]>;
    act(() => {
      syncPromise = useVaultStore
        .getState()
        .syncUntitledFilename(untitledTab.id, "Q1 Plan");
      switchPromise = useVaultStore.getState().openNoteTab("Other.md");
    });

    expect(writeSpy).toHaveBeenCalledWith(
      "Untitled.md",
      "---\ntitle: Q1 Plan\n---\n\nDraft\n",
    );

    await act(async () => {
      resolveWrite({ rel_path: "Untitled.md", hash: "h-u-saved", mtime_ms: 1500 });
      const [syncRes] = await Promise.all([syncPromise, switchPromise]);
      expect(syncRes).toMatchObject({
        moved: true,
        fromRel: "Untitled.md",
        toRel: "Q1 Plan.md",
      });
    });

    expect(moveSpy).toHaveBeenCalledWith({
      from_note_rel: "Untitled.md",
      from_dir_rel: null,
      to_note_rel: "Q1 Plan.md",
      to_dir_rel: null,
      new_title: "Q1 Plan",
    });
    expect(useVaultStore.getState().openTabs.map((t) => t.relPath)).toEqual([
      "Other.md",
    ]);
    expect(useVaultStore.getState().navBackStack).toEqual([
      { kind: "note", relPath: "Q1 Plan.md" },
    ]);

    // Case 2: Explicit eviction completes before syncUntitledFilename finishes awaiting saveSingleTab
    moveSpy.mockClear();
    await act(async () => {
      await useVaultStore.getState().openNoteTab("Untitled-2.md");
    });
    const untitled2 = useVaultStore
      .getState()
      .openTabs.find((t) => t.relPath === "Untitled-2.md")!;
    act(() => {
      useVaultStore
        .getState()
        .markTabDirty(untitled2.id, "---\ntitle: Evicted Plan\n---\n\nDraft 2\n");
    });

    let closePromise!: Promise<boolean>;
    let syncEvictedPromise!: ReturnType<VaultState["syncUntitledFilename"]>;
    act(() => {
      closePromise = useVaultStore.getState().closeTab(untitled2.id);
      syncEvictedPromise = useVaultStore
        .getState()
        .syncUntitledFilename(untitled2.id, "Evicted Plan");
    });

    await act(async () => {
      resolveWrite({ rel_path: "Untitled-2.md", hash: "h-u2-saved", mtime_ms: 1700 });
      const [closed, evictedSync] = await Promise.all([
        closePromise,
        syncEvictedPromise,
      ]);
      expect(closed).toBe(true);
      expect(evictedSync).toMatchObject({
        moved: true,
        fromRel: "Untitled-2.md",
        toRel: "Evicted Plan.md",
      });
    });
    expect(moveSpy).toHaveBeenCalledWith({
      from_note_rel: "Untitled-2.md",
      from_dir_rel: null,
      to_note_rel: "Evicted Plan.md",
      to_dir_rel: null,
      new_title: "Evicted Plan",
    });
  });

  it("test_mid_move_autosave_waits_for_movePageSubtree_and_writes_to_new_path", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-mid-move",
      app_data_dir: "D:/appdata/vh-mid-move",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([
      { rel_path: "Untitled.md", name: "Untitled.md", is_dir: false, mtime_ms: 1000, children: [] },
    ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "setGlobalSetting").mockResolvedValue();

    vi.spyOn(tauriApi, "readNoteFile").mockImplementation(async (relPath) => ({
      rel_path: relPath,
      content:
        relPath === "Renamed.md"
          ? "---\ntitle: \"Renamed\"\n---\n\n"
          : "---\ntitle: \"Untitled\"\n---\n\n",
      hash: `h-${relPath}`,
      mtime_ms: 1000,
    }));

    type MoveReceipt = Awaited<ReturnType<typeof tauriApi.movePageSubtree>>;
    let resolveMove!: (v: MoveReceipt) => void;
    const moveSpy = vi.spyOn(tauriApi, "movePageSubtree").mockImplementation(
      () =>
        new Promise<MoveReceipt>((resolve) => {
          resolveMove = resolve;
        }),
    );
    const writeSpy = vi
      .spyOn(tauriApi, "writeNoteFile")
      .mockImplementation(async (relPath) => ({
        rel_path: relPath,
        hash: "h-mid-saved",
        mtime_ms: 3000,
      }));

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("Untitled.md");
    });

    const tab = useVaultStore.getState().openTabs[0];

    // Start rename while tab is clean so movePageSubtree begins immediately and stays pending
    let movePromise!: ReturnType<VaultState["syncUntitledFilename"]>;
    act(() => {
      movePromise = useVaultStore
        .getState()
        .syncUntitledFilename(tab.id, "Renamed");
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(moveSpy).toHaveBeenCalledTimes(1);

    // Edit note mid-move and advance the 800ms autosave debounce timer while movePageSubtree is still pending
    act(() => {
      useVaultStore
        .getState()
        .markTabDirty(tab.id, "---\ntitle: Untitled\n---\n\nMid-move body\n");
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });

    // Must NOT write against pre-move Untitled.md while movePageSubtree is in flight
    expect(writeSpy).not.toHaveBeenCalled();

    // Resolve movePageSubtree; blocked autosave must wake up and write to Renamed.md
    await act(async () => {
      resolveMove({
        moved_notes: [
          {
            from_rel: "Untitled.md",
            to_rel: "Renamed.md",
            receipt: { rel_path: "Renamed.md", hash: "h-moved", mtime_ms: 2000 },
          },
        ],
        updated_link_files: [],
        from_dir_rel: null,
        to_dir_rel: null,
      });
      const res = await movePromise;
      expect(res.moved).toBe(true);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy).toHaveBeenCalledWith(
      "Renamed.md",
      expect.stringContaining("Mid-move body"),
    );
    expect(writeSpy).not.toHaveBeenCalledWith("Untitled.md", expect.anything());
    const updatedTab = useVaultStore
      .getState()
      .openTabs.find((t) => t.id === tab.id)!;
    expect(updatedTab.relPath).toBe("Renamed.md");
    expect(updatedTab.title).toBe("Renamed");
    expect(updatedTab.isDirty).toBe(false);
  });

  it("test_renameOrMoveEntry_awaits_inFlightSaves_and_stale_nav_epoch_does_not_clobber_navRestoreDepth", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-minor-9-10",
      app_data_dir: "D:/appdata/vh-minor-9-10",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "setGlobalSetting").mockResolvedValue();

    // Part A: renameOrMoveEntry awaits active inFlightSaves before planMoveNote
    const callOrder: string[] = [];
    let resolveWrite!: (receipt: tauriApi.WriteReceipt) => void;
    vi.spyOn(tauriApi, "writeNoteFile").mockImplementation(
      () =>
        new Promise((resolve) => {
          callOrder.push("writeNoteFile:start");
          resolveWrite = resolve;
        }),
    );
    vi.spyOn(tauriApi, "readNoteFile").mockImplementation(async (relPath) => ({
      rel_path: relPath,
      content: `---\ntitle: ${relPath.replace(/\.md$/, "")}\n---\n\nClean\n`,
      hash: `h-${relPath}`,
      mtime_ms: 1000,
    }));
    vi.spyOn(tauriApi, "planMoveNote").mockImplementation(async (fromRel, toRel) => {
      callOrder.push("planMoveNote");
      return {
        from_rel: fromRel,
        to_rel: toRel,
        is_case_only_rename: false,
        affected_files: [
          {
            rel_path: toRel,
            previous_rel_path: fromRel,
            kind: "moved",
            original_hash: "h-saved",
            original_content: "---\ntitle: Source\n---\n\nSaved body\n",
            updated_content: "---\ntitle: Moved\n---\n\nSaved body\n",
            unified_diff: "",
          },
        ],
      };
    });
    vi.spyOn(tauriApi, "applyMoveNote").mockImplementation(async (plan) => {
      callOrder.push("applyMoveNote");
      return {
        from_rel: plan.from_rel,
        to_rel: plan.to_rel,
        updated_files: [
          { rel_path: plan.to_rel, hash: "h-moved", mtime_ms: 2000 },
        ],
      };
    });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("Source.md");
    });

    const sourceTab = useVaultStore.getState().openTabs[0]!;
    act(() => {
      useVaultStore
        .getState()
        .markTabDirty(sourceTab.id, "---\ntitle: Source\n---\n\nSaved body\n");
    });

    // Start an in-flight save, then immediately call renameOrMoveEntry while save is still pending
    const pendingFlush = useVaultStore.getState().flushSave(sourceTab.id);
    const pendingMove = useVaultStore
      .getState()
      .renameOrMoveEntry("Source.md", "Moved.md");

    await Promise.resolve();
    expect(callOrder).toEqual(["writeNoteFile:start"]);

    await act(async () => {
      resolveWrite({ rel_path: "Source.md", hash: "h-saved", mtime_ms: 1500 });
      await pendingFlush;
      const moveRes = await pendingMove;
      expect(moveRes.moved).toBe(true);
    });
    expect(callOrder).toEqual(["writeNoteFile:start", "planMoveNote", "applyMoveNote"]);

    // Part B: Stale nav epoch stepNavigation finally does not corrupt navRestoreDepth after reset/reopen
    let rejectSlowRead!: (err: Error) => void;
    let resolveReadA!: (val: tauriApi.NoteFileContent) => void;
    let slowReadCount = 0;
    let readACount = 0;
    vi.spyOn(tauriApi, "readNoteFile").mockImplementation(async (relPath) => {
      if (relPath === "A.md") {
        readACount += 1;
        if (readACount === 1) {
          return {
            rel_path: "A.md",
            content: "---\ntitle: A\n---\n\nA\n",
            hash: "ha",
            mtime_ms: 1000,
          };
        }
        return new Promise((resolve) => {
          resolveReadA = resolve;
        });
      }
      if (relPath === "B.md") {
        return {
          rel_path: "B.md",
          content: "---\ntitle: B\n---\n\nB\n",
          hash: "hb",
          mtime_ms: 1000,
        };
      }
      slowReadCount += 1;
      if (slowReadCount === 1) {
        return {
          rel_path: "Slow.md",
          content: "---\ntitle: Slow\n---\n\nSlow\n",
          hash: "hs",
          mtime_ms: 1000,
        };
      }
      return new Promise((_resolve, reject) => {
        rejectSlowRead = reject;
      });
    });

    await act(async () => {
      await useVaultStore.getState().openNoteTab("Slow.md");
      await useVaultStore.getState().openNoteTab("B.md");
    });

    // Navigate back to Slow.md (in-flight in old navEpoch)
    const staleBack = useVaultStore.getState().navigateBack();
    await Promise.resolve();

    // Reset store (bumps navEpoch) and start fresh navigation in new session
    act(() => {
      useVaultStore.getState().resetStore();
    });
    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("A.md");
      await useVaultStore.getState().openNoteTab("B.md");
    });

    // Start fresh navigateBack (navRestoreDepth becomes 1 while awaiting A.md)
    const freshBack = useVaultStore.getState().navigateBack();
    await Promise.resolve();

    // Settle stale epoch's stepNavigation while freshBack is in flight -> must NOT decrement navRestoreDepth
    await act(async () => {
      rejectSlowRead(new Error("aborted stale open"));
      expect(await staleBack).toBe(false);
    });

    // Finish freshBack -> navRestoreDepth remained 1 so openNoteTab("A.md") does not record extra history
    await act(async () => {
      resolveReadA({
        rel_path: "A.md",
        content: "---\ntitle: A\n---\n\nA\n",
        hash: "ha",
        mtime_ms: 1000,
      });
      expect(await freshBack).toBe(true);
    });

    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "note",
      relPath: "A.md",
    });
    expect(useVaultStore.getState().navBackStack).toEqual([]);
    expect(useVaultStore.getState().navForwardStack).toEqual([
      { kind: "note", relPath: "B.md" },
    ]);
  });

  it("test_ai_hub_integrates_with_back_forward_nav_stack", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-aihub-nav",
      app_data_dir: "D:/appdata/vh-aihub-nav",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([
      { rel_path: "NoteA.md", name: "NoteA.md", is_dir: false, mtime_ms: 1000, children: [] },
      { rel_path: "NoteB.md", name: "NoteB.md", is_dir: false, mtime_ms: 1000, children: [] },
    ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile").mockImplementation(async (relPath) => ({
      rel_path: relPath,
      content: `---\ntitle: ${relPath.replace(/\.md$/, "")}\n---\n\nBody\n`,
      hash: `h-${relPath}`,
      mtime_ms: 1000,
    }));
    vi.spyOn(tauriApi, "chatListMessages").mockResolvedValue([]);

    useAiStore.setState({
      activeVaultKey: "vh-aihub-nav",
      sessions: [
        {
          id: "sess-1",
          title: "Session 1",
          provider_id: null,
          created_at: 1000,
          updated_at: 1000,
        },
        {
          id: "sess-2",
          title: "Session 2",
          provider_id: null,
          created_at: 1000,
          updated_at: 1000,
        },
      ],
      activeSessionId: "sess-2",
    });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("NoteA.md");
    });

    expect(useVaultStore.getState().aiHubOpen).toBe(false);
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "note",
      relPath: "NoteA.md",
    });

    act(() => {
      useVaultStore.getState().openAiHub("sess-1");
    });

    expect(useVaultStore.getState().aiHubOpen).toBe(true);
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "ai_hub",
      sessionId: "sess-1",
    });
    expect(useVaultStore.getState().navBackStack).toEqual([
      { kind: "note", relPath: "NoteA.md" },
    ]);

    // Calling openAiHub while already on ai_hub does not push a duplicate ai_hub entry
    act(() => {
      useVaultStore.getState().openAiHub("sess-1");
    });
    expect(useVaultStore.getState().navBackStack).toEqual([
      { kind: "note", relPath: "NoteA.md" },
    ]);

    await act(async () => {
      await useVaultStore.getState().openNoteTab("NoteB.md");
    });

    expect(useVaultStore.getState().aiHubOpen).toBe(false);
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "note",
      relPath: "NoteB.md",
    });
    expect(useVaultStore.getState().navBackStack).toEqual([
      { kind: "note", relPath: "NoteA.md" },
      { kind: "ai_hub", sessionId: "sess-1" },
    ]);

    // Back 1 -> AI Hub ("sess-1")
    await act(async () => {
      expect(await useVaultStore.getState().navigateBack()).toBe(true);
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(true);
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "ai_hub",
      sessionId: "sess-1",
    });
    expect(useAiStore.getState().activeSessionId).toBe("sess-1");

    // Back 2 -> NoteA.md
    await act(async () => {
      expect(await useVaultStore.getState().navigateBack()).toBe(true);
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "note",
      relPath: "NoteA.md",
    });

    // Forward 1 -> AI Hub ("sess-1")
    await act(async () => {
      expect(await useVaultStore.getState().navigateForward()).toBe(true);
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(true);
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "ai_hub",
      sessionId: "sess-1",
    });

    // Forward 2 -> NoteB.md
    await act(async () => {
      expect(await useVaultStore.getState().navigateForward()).toBe(true);
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "note",
      relPath: "NoteB.md",
    });
  });

  it("test_in_note_ai_anchor_jump_back_restores_chat_and_forward_rehighlights_anchor", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-in-note-nav",
      app_data_dir: "D:/appdata/vh-in-note-nav",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([
      { rel_path: "NoteA.md", name: "NoteA.md", is_dir: false, mtime_ms: 1000, children: [] },
    ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile").mockImplementation(async (relPath) => ({
      rel_path: relPath,
      content: "---\ntitle: NoteA\n---\n\nBody\n",
      hash: `h-${relPath}`,
      mtime_ms: 1000,
    }));

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("NoteA.md");
    });

    const tabId = useVaultStore.getState().activeTabId!;
    useInNoteAiStore.getState().saveSession({
      chatId: "chat-1",
      relPath: "NoteA.md",
      tabId,
      pane: "primary",
      messages: [
        { id: "m1", role: "user", text: "Find issues", createdAt: 1000 },
        {
          id: "m2",
          role: "assistant",
          text: "Issue at [[#P4|Logic flaw]]",
          createdAt: 1001,
        },
      ],
      lastAnchorBlockId: "P4",
      updatedAt: 1001,
    });

    act(() => {
      useVaultStore.getState().jumpToNoteAnchorFromDiscuss({
        relPath: "NoteA.md",
        tabId,
        pane: "primary",
        chatId: "chat-1",
        anchorBlockId: "P4",
        anchorSnippet: "Logic flaw",
      });
    });

    expect(useVaultStore.getState().pendingAnchorHighlight).toMatchObject({
      relPath: "NoteA.md",
      blockId: "P4",
      snippet: "Logic flaw",
    });
    const firstHighlightNonce =
      useVaultStore.getState().pendingAnchorHighlight!.nonce;
    expect(useVaultStore.getState().navBackStack).toEqual([
      { kind: "in_note_ai_chat", relPath: "NoteA.md", chatId: "chat-1" },
    ]);
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "note",
      relPath: "NoteA.md",
      anchorBlockId: "P4",
      anchorSnippet: "Logic flaw",
    });

    // Clear highlight signal like WorkspaceLayout would do after scrolling/flashing
    act(() => {
      useVaultStore.getState().clearPendingAnchorHighlight();
    });
    expect(useVaultStore.getState().pendingAnchorHighlight).toBeNull();

    // Back -> restores in-note AI chat
    await act(async () => {
      expect(await useVaultStore.getState().navigateBack()).toBe(true);
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);
    expect(useVaultStore.getState().pendingInNoteChatRestore).toMatchObject({
      chatId: "chat-1",
      relPath: "NoteA.md",
    });
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "in_note_ai_chat",
      relPath: "NoteA.md",
      chatId: "chat-1",
    });
    expect(useVaultStore.getState().navForwardStack).toEqual([
      {
        kind: "note",
        relPath: "NoteA.md",
        anchorBlockId: "P4",
        anchorSnippet: "Logic flaw",
      },
    ]);

    act(() => {
      useVaultStore.getState().clearPendingInNoteChatRestore();
    });
    expect(useVaultStore.getState().pendingInNoteChatRestore).toBeNull();

    // Forward -> re-highlights P4 with a fresh nonce
    await act(async () => {
      expect(await useVaultStore.getState().navigateForward()).toBe(true);
    });
    expect(useVaultStore.getState().pendingAnchorHighlight).toMatchObject({
      relPath: "NoteA.md",
      blockId: "P4",
      snippet: "Logic flaw",
    });
    expect(useVaultStore.getState().pendingAnchorHighlight!.nonce).toBeGreaterThan(
      firstHighlightNonce,
    );
    expect(useVaultStore.getState().navBackStack).toEqual([
      { kind: "in_note_ai_chat", relPath: "NoteA.md", chatId: "chat-1" },
    ]);
  });

  it("test_rename_and_delete_sync_in_note_ai_chat_entries_and_store", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-sync-in-note",
      app_data_dir: "D:/appdata/vh-sync-in-note",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([
      { rel_path: "Home.md", name: "Home.md", is_dir: false, mtime_ms: 1000, children: [] },
      { rel_path: "NoteA.md", name: "NoteA.md", is_dir: false, mtime_ms: 1000, children: [] },
      { rel_path: "Other.md", name: "Other.md", is_dir: false, mtime_ms: 1000, children: [] },
    ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "setGlobalSetting").mockResolvedValue();
    vi.spyOn(tauriApi, "readNoteFile").mockImplementation(async (relPath) => ({
      rel_path: relPath,
      content: `---\ntitle: ${relPath.replace(/\.md$/, "")}\n---\n\nBody\n`,
      hash: `h-${relPath}`,
      mtime_ms: 1000,
    }));
    vi.spyOn(tauriApi, "planMoveNote").mockResolvedValue({
      from_rel: "NoteA.md",
      to_rel: "Renamed.md",
      is_case_only_rename: false,
      affected_files: [
        {
          rel_path: "Renamed.md",
          previous_rel_path: "NoteA.md",
          kind: "moved",
          original_hash: "h-NoteA.md",
          original_content: "---\ntitle: NoteA\n---\n\nBody\n",
          updated_content: "---\ntitle: Renamed\n---\n\nBody\n",
          unified_diff: "",
        },
      ],
    });
    vi.spyOn(tauriApi, "applyMoveNote").mockResolvedValue({
      from_rel: "NoteA.md",
      to_rel: "Renamed.md",
      updated_files: [{ rel_path: "Renamed.md", hash: "h-renamed", mtime_ms: 2000 }],
    });
    vi.spyOn(tauriApi, "deleteVaultEntry").mockResolvedValue();

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("Home.md");
      await useVaultStore.getState().openNoteTab("NoteA.md");
    });

    const tabAId = useVaultStore
      .getState()
      .openTabs.find((t) => t.relPath === "NoteA.md")!.id;
    useInNoteAiStore.getState().saveSession({
      chatId: "chat-rename-1",
      relPath: "NoteA.md",
      tabId: tabAId,
      pane: "primary",
      messages: [
        { id: "m1", role: "user", text: "Review", createdAt: 1000 },
      ],
      lastAnchorBlockId: "P2",
      updatedAt: 1000,
    });

    act(() => {
      useVaultStore.getState().jumpToNoteAnchorFromDiscuss({
        relPath: "NoteA.md",
        tabId: tabAId,
        pane: "primary",
        chatId: "chat-rename-1",
        anchorBlockId: "P2",
        anchorSnippet: "Snippet",
      });
    });

    // Rename NoteA.md -> Renamed.md updates navBackStack, navCurrent, and inNoteAiStore
    await act(async () => {
      const moved = await useVaultStore
        .getState()
        .renameOrMoveEntry("NoteA.md", "Renamed.md");
      expect(moved.moved).toBe(true);
    });

    expect(useVaultStore.getState().navBackStack).toEqual([
      { kind: "note", relPath: "Home.md" },
      { kind: "in_note_ai_chat", relPath: "Renamed.md", chatId: "chat-rename-1" },
    ]);
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "note",
      relPath: "Renamed.md",
      anchorBlockId: "P2",
      anchorSnippet: "Snippet",
    });
    expect(useInNoteAiStore.getState().getSession("chat-rename-1")?.relPath).toBe(
      "Renamed.md",
    );

    // Navigate to Other.md so Home.md and Renamed's chat sit in navBackStack, then delete Renamed.md
    await act(async () => {
      await useVaultStore.getState().openNoteTab("Other.md");
      await useVaultStore.getState().deleteEntry("Renamed.md");
    });

    expect(useInNoteAiStore.getState().getSession("chat-rename-1")).toBeUndefined();
    expect(useVaultStore.getState().navBackStack).toEqual([
      { kind: "note", relPath: "Home.md" },
    ]);

    // Navigate back skips pruned entry cleanly and lands on Home.md
    await act(async () => {
      expect(await useVaultStore.getState().navigateBack()).toBe(true);
    });
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "note",
      relPath: "Home.md",
    });

    // Also verify if an in_note_ai_chat entry remains in navBackStack after session eviction, Back skips it cleanly
    useVaultStore.setState({
      navBackStack: [
        { kind: "note", relPath: "Home.md" },
        { kind: "in_note_ai_chat", relPath: "Other.md", chatId: "evicted-chat" },
      ],
      navCurrent: { kind: "note", relPath: "Other.md" },
    });
    await act(async () => {
      expect(await useVaultStore.getState().navigateBack()).toBe(true);
    });
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "note",
      relPath: "Home.md",
    });
  });

  it("test_ai_store_defers_post_turn_navigation_until_turn_completes_and_blocks_delete_always_allow", async () => {
    const editToolDef: tauriApi.VaultToolDefinition = {
      name: "edit_note",
      description: "Edit note",
      parameters: {
        type: "object",
        properties: {
          rel_path: { type: "string" },
          old_text: { type: "string" },
          new_text: { type: "string" },
        },
        required: ["rel_path"],
      },
      mutating: true,
      default_policy: "ask",
    };
    const deleteToolDef: tauriApi.VaultToolDefinition = {
      name: "delete_note",
      description: "Delete note",
      parameters: {
        type: "object",
        properties: { rel_path: { type: "string" } },
        required: ["rel_path"],
      },
      mutating: true,
      default_policy: "ask",
    };

    vi.spyOn(tauriApi, "listVaultToolDefinitions").mockResolvedValue([
      editToolDef,
      deleteToolDef,
    ]);
    vi.spyOn(tauriApi, "getToolApprovalPolicy").mockImplementation(async (id) => {
      if (id === "delete_note") {
        // Simulate stale always_allow in SQLite — must still force ask!
        return "always_allow";
      }
      return "ask";
    });
    const setPolicySpy = vi
      .spyOn(tauriApi, "setToolApprovalPolicy")
      .mockResolvedValue();
    vi.spyOn(tauriApi, "chatCreateSession").mockResolvedValue({
      id: "sess-post-turn",
      title: "Post Turn",
      provider_id: "prov-1",
      created_at: 1000,
      updated_at: 1000,
    });
    vi.spyOn(tauriApi, "chatAppendMessage").mockImplementation(
      async (sid, role, contentJson, id) => ({
        id: id ?? `msg-${Date.now()}-${Math.random()}`,
        session_id: sid,
        seq: 1,
        role,
        content_json: contentJson,
        created_at: Date.now(),
      }),
    );
    vi.spyOn(tauriApi, "executeVaultTool").mockImplementation(
      async (name, _args, previewOnly) => ({
        tool_name: name,
        mutating: true,
        preview_only: Boolean(previewOnly),
        applied: !previewOnly,
        summary: `${previewOnly ? "Preview" : "Applied"} ${name}`,
        data: { rel_path: "Target.md" },
        diffs: [],
        snapshot_id: previewOnly ? null : `snap-${name}`,
        affected_paths: ["Target.md"],
      }),
    );

    useVaultStore.setState({
      vaultPath: "D:/vault",
      vaultHash: "vh-ai-post-turn",
      notesCatalog: [
        { relPath: "Target.md", title: "Target", fileStem: "Target" },
      ],
    });
    useAiStore.setState({
      activeVaultKey: "vh-ai-post-turn",
      providers: [
        {
          id: "prov-1",
          name: "OpenAI",
          kind: "openai_compatible",
          base_url: "https://api.openai.com/v1",
          model_id: "gpt-4o",
          context_window: 128000,
          temperature: 0.2,
          has_api_key: true,
          is_default: true,
          created_at: 1000,
          updated_at: 1000,
        },
      ],
      activeProviderId: "prov-1",
      activeSessionId: "sess-post-turn",
    });

    // Part 1: app_open_note + edit_note in same turn keeps pendingPostTurnAction === null while awaiting_approval
    let step = 0;
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (_req, onEvent) => {
      step += 1;
      if (step === 1) {
        queueMicrotask(() => {
          onEvent({
            type: "tool_call_start",
            id: "tc-open",
            name: "app_open_note",
          });
          onEvent({
            type: "tool_call_args_delta",
            id: "tc-open",
            args_delta: '{"rel_path":"Target.md"}',
          });
          onEvent({ type: "tool_call_end", id: "tc-open" });

          onEvent({
            type: "tool_call_start",
            id: "tc-edit",
            name: "edit_note",
          });
          onEvent({
            type: "tool_call_args_delta",
            id: "tc-edit",
            args_delta: '{"rel_path":"Target.md","old_text":"a","new_text":"b"}',
          });
          onEvent({ type: "tool_call_end", id: "tc-edit" });

          onEvent({ type: "done", stop_reason: "tool_calls" });
        });
        return "s-post-1";
      }
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: "Edited and opening Target.md." });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return "s-post-2";
    });

    const promptPromise = useAiStore.getState().sendPrompt({
      text: "Edit Target.md and open it",
    });

    await vi.waitFor(() => {
      expect(useAiStore.getState().agentStatus).toBe("awaiting_approval");
    });

    // Must remain null while waiting on edit_note approval!
    expect(useAiStore.getState().pendingApproval?.toolName).toBe("edit_note");
    expect(useAiStore.getState().pendingPostTurnAction).toBeNull();

    act(() => {
      useAiStore.getState().resolvePendingApproval({ action: "approve" });
    });

    await promptPromise;

    expect(useAiStore.getState().agentStatus).toBe("idle");
    expect(useAiStore.getState().pendingPostTurnAction).toEqual({
      kind: "open_note",
      relPath: "Target.md",
      title: "Target",
      pane: "primary",
    });

    act(() => {
      useAiStore.getState().clearPendingPostTurnAction();
    });
    expect(useAiStore.getState().pendingPostTurnAction).toBeNull();

    // Part 2: delete_note ALWAYS prompts even if stored policy was always_allow,
    // and resolvePendingApproval({ action: "always_allow" }) NEVER persists always_allow.
    let delStep = 0;
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (_req, onEvent) => {
      delStep += 1;
      if (delStep === 1) {
        queueMicrotask(() => {
          onEvent({
            type: "tool_call_start",
            id: "tc-del",
            name: "delete_note",
          });
          onEvent({
            type: "tool_call_args_delta",
            id: "tc-del",
            args_delta: '{"rel_path":"Target.md"}',
          });
          onEvent({ type: "tool_call_end", id: "tc-del" });
          onEvent({ type: "done", stop_reason: "tool_calls" });
        });
        return "s-del-1";
      }
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: "Deleted Target.md." });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return "s-del-2";
    });

    const deletePromise = useAiStore.getState().sendPrompt({
      text: "Delete Target.md",
    });

    await vi.waitFor(() => {
      expect(useAiStore.getState().agentStatus).toBe("awaiting_approval");
    });
    expect(useAiStore.getState().pendingApproval?.toolName).toBe("delete_note");
    expect(useAiStore.getState().pendingApproval?.requireAlwaysConfirm).toBe(true);

    act(() => {
      useAiStore.getState().resolvePendingApproval({ action: "always_allow" });
    });

    await deletePromise;
    expect(setPolicySpy).not.toHaveBeenCalledWith("delete_note", "always_allow");
    expect(useMcpStore.getState().toolPolicies.delete_note).not.toBe(
      "always_allow",
    );

    // Part 3: Abort mid-turn discards queued post-turn navigation action
    let abortStep = 0;
    vi.spyOn(tauriApi, "llmAbortStream").mockResolvedValue(true);
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (_req, onEvent) => {
      abortStep += 1;
      if (abortStep === 1) {
        queueMicrotask(() => {
          onEvent({
            type: "tool_call_start",
            id: "tc-open-abort",
            name: "app_open_note",
          });
          onEvent({
            type: "tool_call_args_delta",
            id: "tc-open-abort",
            args_delta: '{"rel_path":"Target.md"}',
          });
          onEvent({ type: "tool_call_end", id: "tc-open-abort" });

          onEvent({
            type: "tool_call_start",
            id: "tc-edit-abort",
            name: "edit_note",
          });
          onEvent({
            type: "tool_call_args_delta",
            id: "tc-edit-abort",
            args_delta: '{"rel_path":"Target.md","old_text":"a","new_text":"b"}',
          });
          onEvent({ type: "tool_call_end", id: "tc-edit-abort" });
          onEvent({ type: "done", stop_reason: "tool_calls" });
        });
        return "s-abort-1";
      }
      return "s-abort-2";
    });

    const abortPromptPromise = useAiStore.getState().sendPrompt({
      text: "Open and edit then abort",
    });

    await vi.waitFor(() => {
      expect(useAiStore.getState().agentStatus).toBe("awaiting_approval");
    });

    act(() => {
      useAiStore.getState().stopAgentTurn();
    });

    await abortPromptPromise;
    expect(useAiStore.getState().pendingPostTurnAction).toBeNull();
  });

  it("covers aiHubOpen exit transitions, single-page conflicts, closeVault cleanup, and last-navigation-wins", async () => {
    useEditorStore.setState({ tabsEnabled: false });
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-aihub-edge",
      app_data_dir: "D:/appdata/vh-aihub-edge",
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
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "setGlobalSetting").mockResolvedValue();
    vi.spyOn(tauriApi, "readNoteFile").mockImplementation(async (relPath) => ({
      rel_path: relPath,
      content: `---\ntitle: ${relPath.replace(/\.md$/, "")}\n---\n\nBody\n`,
      hash: `h-${relPath}`,
      mtime_ms: 1000,
    }));
    vi.spyOn(tauriApi, "createNoteFile").mockResolvedValue({
      rel_path: "Fresh.md",
      content: "---\ntitle: Fresh\n---\n\n",
      hash: "h-fresh",
      mtime_ms: 1500,
    });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("Alpha.md");
    });

    // 1. openVirtualParentTab closes aiHubOpen and keeps ai_hub in navBackStack
    act(() => {
      useVaultStore.getState().openAiHub("sess-a");
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(true);
    await act(async () => {
      await useVaultStore.getState().openVirtualParentTab("Docs", "Docs");
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);
    expect(useVaultStore.getState().navBackStack.at(-1)).toEqual({
      kind: "ai_hub",
      sessionId: "sess-a",
    });

    // 2. createNote closes aiHubOpen and keeps ai_hub in navBackStack
    act(() => {
      useVaultStore.getState().openAiHub("sess-b");
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(true);
    await act(async () => {
      await useVaultStore.getState().createNote("", "Fresh");
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);
    expect(useVaultStore.getState().navBackStack.at(-1)).toEqual({
      kind: "ai_hub",
      sessionId: "sess-b",
    });

    // 3. setFolderViewMode("documents") preserves aiHubOpen; non-documents closes aiHubOpen
    act(() => {
      useVaultStore.getState().openAiHub("sess-c");
      useVaultStore.getState().setFolderViewMode("Docs", "documents");
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(true);

    act(() => {
      useVaultStore.getState().setFolderViewMode("Docs", "table");
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);
    expect(useVaultStore.getState().activeFolderView).toEqual({
      folderRel: "Docs",
      mode: "table",
    });
    expect(useVaultStore.getState().navBackStack.at(-1)).toEqual({
      kind: "ai_hub",
      sessionId: "sess-c",
    });

    // 4. closeAiHub closes AI Hub and returns to active tab/folder view
    act(() => {
      useVaultStore.getState().openAiHub("sess-d");
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(true);
    act(() => {
      useVaultStore.getState().closeAiHub();
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "folder_view",
      folderRel: "Docs",
      mode: "table",
    });

    // 5. Single-page conflict on openTab prevents leaving AI Hub
    await act(async () => {
      await useVaultStore.getState().openNoteTab("Alpha.md");
    });
    const alphaId = useVaultStore.getState().activeTabId!;
    act(() => {
      useVaultStore.setState((s) => ({
        openTabs: s.openTabs.map((t) =>
          t.id === alphaId
            ? {
                ...t,
                isDirty: true,
                conflict: {
                  diskContent: "disk",
                  diskHash: "hd",
                  diskMtimeMs: 2000,
                  detectedAt: 2000,
                },
              }
            : t,
        ),
      }));
      useVaultStore.getState().openAiHub("sess-conflict");
    });
    await act(async () => {
      const opened = await useVaultStore.getState().openNoteTab("Docs/Guide.md");
      expect(opened).toBeNull();
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(true);
    expect(useEditorStore.getState().statusToast?.kind).toBe("warning");

    // Clear conflict and verify closeVault clears aiHubOpen, pending signals, and inNoteAiStore
    act(() => {
      useVaultStore.setState((s) => ({
        openTabs: s.openTabs.map((t) =>
          t.id === alphaId ? { ...t, isDirty: false, conflict: null } : t,
        ),
      }));
      useInNoteAiStore.getState().saveSession({
        chatId: "chat-before-close",
        relPath: "Alpha.md",
        tabId: alphaId,
        pane: "primary",
        messages: [],
        updatedAt: 1000,
      });
    });
    await act(async () => {
      expect(await useVaultStore.getState().closeVault({ force: true })).toBe(
        true,
      );
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);
    expect(useVaultStore.getState().pendingAnchorHighlight).toBeNull();
    expect(useVaultStore.getState().pendingInNoteChatRestore).toBeNull();
    expect(useInNoteAiStore.getState().sessionsById).toEqual({});

    // 6. mcpStore.setToolPolicy blocks persisting always_allow for delete_note
    const setPolicySpy = vi
      .spyOn(tauriApi, "setToolApprovalPolicy")
      .mockResolvedValue();
    await act(async () => {
      await useMcpStore.getState().setToolPolicy("delete_note", "always_allow");
    });
    expect(setPolicySpy).toHaveBeenCalledWith("delete_note", "ask");
    expect(useMcpStore.getState().toolPolicies.delete_note).toBe("ask");

    // 7. Last navigation action wins in aiStore & vault switch discards queued action
    vi.spyOn(tauriApi, "listVaultToolDefinitions").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getToolApprovalPolicy").mockResolvedValue("ask");
    vi.spyOn(tauriApi, "chatListSessions").mockResolvedValue([]);
    vi.spyOn(tauriApi, "chatCreateSession").mockResolvedValue({
      id: "sess-last-wins",
      title: "Last Wins",
      provider_id: "prov-1",
      created_at: 1000,
      updated_at: 1000,
    });
    vi.spyOn(tauriApi, "chatAppendMessage").mockImplementation(
      async (sid, role, json, id) => ({
        id: id ?? `msg-${Date.now()}-${Math.random()}`,
        session_id: sid,
        seq: 1,
        role,
        content_json: json,
        created_at: Date.now(),
      }),
    );

    useVaultStore.setState({
      vaultPath: "D:/vault",
      vaultHash: "vh-last-wins",
      notesCatalog: [{ relPath: "Alpha.md", title: "Alpha", fileStem: "Alpha" }],
      tree: [
        {
          rel_path: "Docs",
          name: "Docs",
          is_dir: true,
          mtime_ms: 1000,
          children: [],
        },
      ],
    });
    useAiStore.setState({
      activeVaultKey: "vh-last-wins",
      providers: [
        {
          id: "prov-1",
          name: "OpenAI",
          kind: "openai_compatible",
          base_url: "https://api.openai.com/v1",
          model_id: "gpt-4o",
          context_window: 128000,
          temperature: 0.2,
          has_api_key: true,
          is_default: true,
          created_at: 1000,
          updated_at: 1000,
        },
      ],
      activeProviderId: "prov-1",
      activeSessionId: "sess-last-wins",
    });

    let turnIdx = 0;
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (_req, onEvent) => {
      turnIdx += 1;
      if (turnIdx === 1) {
        queueMicrotask(() => {
          onEvent({
            type: "tool_call_start",
            id: "tc-1",
            name: "app_open_note",
          });
          onEvent({
            type: "tool_call_args_delta",
            id: "tc-1",
            args_delta: '{"rel_path":"Alpha.md"}',
          });
          onEvent({ type: "tool_call_end", id: "tc-1" });

          onEvent({
            type: "tool_call_start",
            id: "tc-2",
            name: "app_open_folder_view",
          });
          onEvent({
            type: "tool_call_args_delta",
            id: "tc-2",
            args_delta: '{"folder_rel":"Docs","mode":"kanban"}',
          });
          onEvent({ type: "tool_call_end", id: "tc-2" });
          onEvent({ type: "done", stop_reason: "tool_calls" });
        });
        return "s-lw-1";
      }
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: "Done." });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return "s-lw-2";
    });

    await useAiStore.getState().sendPrompt({ text: "Open note then folder" });
    expect(useAiStore.getState().pendingPostTurnAction).toEqual({
      kind: "open_folder_view",
      folderRel: "Docs",
      mode: "kanban",
    });

    // Vault switch clears pendingPostTurnAction
    await useAiStore.getState().syncVaultContext("vh-other");
    expect(useAiStore.getState().pendingPostTurnAction).toBeNull();
  });

  it("prunes inNoteAiStore and nav stacks on external FS removed event unless retained as dirty tab, and polishes anchor/ai_hub history", async () => {
    useEditorStore.setState({ tabsEnabled: true });
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-ext-rem",
      app_data_dir: "D:/appdata/vh-ext-rem",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([
      { rel_path: "Home.md", name: "Home.md", is_dir: false, mtime_ms: 1000, children: [] },
      { rel_path: "NoteA.md", name: "NoteA.md", is_dir: false, mtime_ms: 1000, children: [] },
      { rel_path: "Other.md", name: "Other.md", is_dir: false, mtime_ms: 1000, children: [] },
    ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile").mockImplementation(async (relPath) => ({
      rel_path: relPath,
      content: `---\ntitle: ${relPath.replace(/\.md$/, "")}\n---\n\nBody\n`,
      hash: `h-${relPath}`,
      mtime_ms: 1000,
    }));

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("Home.md");
      await useVaultStore.getState().openNoteTab("NoteA.md");
    });

    const noteATabId = useVaultStore
      .getState()
      .openTabs.find((t) => t.relPath === "NoteA.md")!.id;

    // Polish check 1: jumping from NoteA.md#P2 to NoteA.md#P4 preserves NoteA.md#P2 in navBackStack
    useInNoteAiStore.getState().saveSession({
      chatId: "chat-ext-1",
      relPath: "NoteA.md",
      tabId: noteATabId,
      pane: "primary",
      messages: [{ id: "m1", role: "user", text: "Check P2", createdAt: 1000 }],
      lastAnchorBlockId: "P2",
      updatedAt: 1000,
    });
    act(() => {
      useVaultStore.getState().jumpToNoteAnchorFromDiscuss({
        relPath: "NoteA.md",
        tabId: noteATabId,
        pane: "primary",
        chatId: "chat-ext-1",
        anchorBlockId: "P2",
        anchorSnippet: "First issue",
      });
    });
    useInNoteAiStore.getState().saveSession({
      chatId: "chat-ext-2",
      relPath: "NoteA.md",
      tabId: noteATabId,
      pane: "primary",
      messages: [{ id: "m2", role: "user", text: "Check P4", createdAt: 1001 }],
      lastAnchorBlockId: "P4",
      updatedAt: 1001,
    });
    act(() => {
      useVaultStore.getState().jumpToNoteAnchorFromDiscuss({
        relPath: "NoteA.md",
        tabId: noteATabId,
        pane: "primary",
        chatId: "chat-ext-2",
        anchorBlockId: "P4",
        anchorSnippet: "Second issue",
      });
    });
    expect(useVaultStore.getState().navBackStack).toEqual([
      { kind: "note", relPath: "Home.md" },
      { kind: "in_note_ai_chat", relPath: "NoteA.md", chatId: "chat-ext-1" },
      {
        kind: "note",
        relPath: "NoteA.md",
        anchorBlockId: "P2",
        anchorSnippet: "First issue",
      },
      { kind: "in_note_ai_chat", relPath: "NoteA.md", chatId: "chat-ext-2" },
    ]);

    // Polish check 2: openAiHub with same sessionId while already on ai_hub preserves navForwardStack
    act(() => {
      useVaultStore.getState().openAiHub("sess-keep");
    });
    await act(async () => {
      await useVaultStore.getState().openNoteTab("Other.md");
      expect(await useVaultStore.getState().navigateBack()).toBe(true);
    });
    expect(useVaultStore.getState().navForwardStack).toEqual([
      { kind: "note", relPath: "Other.md" },
    ]);
    act(() => {
      useVaultStore.getState().openAiHub("sess-keep");
    });
    expect(useVaultStore.getState().navForwardStack).toEqual([
      { kind: "note", relPath: "Other.md" },
    ]);

    // Case A: Unopened NoteA.md removed externally -> prunes inNoteAiStore & navBackStack cleanly
    await act(async () => {
      await useVaultStore.getState().openNoteTab("Other.md");
      await useVaultStore.getState().closeTab(noteATabId);
      await useVaultStore.getState().handleExternalFsEvent({
        kind: "removed",
        rel_path: "NoteA.md",
      });
    });
    expect(useInNoteAiStore.getState().getSession("chat-ext-1")).toBeUndefined();
    expect(useInNoteAiStore.getState().getSession("chat-ext-2")).toBeUndefined();
    expect(
      useVaultStore
        .getState()
        .navBackStack.some(
          (e) =>
            (e.kind === "in_note_ai_chat" || e.kind === "note") &&
            e.relPath === "NoteA.md",
        ),
    ).toBe(false);

    // Case B: Clean open NoteA.md removed externally -> closes tab and prunes inNoteAiStore & nav stacks
    await act(async () => {
      await useVaultStore.getState().openNoteTab("NoteA.md");
    });
    const cleanATabId = useVaultStore
      .getState()
      .openTabs.find((t) => t.relPath === "NoteA.md")!.id;
    useInNoteAiStore.getState().saveSession({
      chatId: "chat-ext-clean",
      relPath: "NoteA.md",
      tabId: cleanATabId,
      pane: "primary",
      messages: [{ id: "m3", role: "user", text: "Clean", createdAt: 1002 }],
      updatedAt: 1002,
    });
    act(() => {
      useVaultStore.getState().jumpToNoteAnchorFromDiscuss({
        relPath: "NoteA.md",
        tabId: cleanATabId,
        pane: "primary",
        chatId: "chat-ext-clean",
        anchorBlockId: "P1",
        anchorSnippet: "Clean anchor",
      });
    });
    await act(async () => {
      await useVaultStore.getState().handleExternalFsEvent({
        kind: "removed",
        rel_path: "NoteA.md",
      });
    });
    expect(
      useVaultStore.getState().openTabs.some((t) => t.relPath === "NoteA.md"),
    ).toBe(false);
    expect(useInNoteAiStore.getState().getSession("chat-ext-clean")).toBeUndefined();
    expect(useVaultStore.getState().pendingAnchorHighlight).toBeNull();
    expect(
      useVaultStore
        .getState()
        .navBackStack.some((e) => e.kind === "in_note_ai_chat"),
    ).toBe(false);

    // Case C: Dirty open NoteA.md removed externally -> retains deletedOnDisk tab, inNoteAiStore & navBackStack for recovery
    await act(async () => {
      await useVaultStore.getState().openNoteTab("NoteA.md");
    });
    const dirtyATabId = useVaultStore
      .getState()
      .openTabs.find((t) => t.relPath === "NoteA.md")!.id;
    useInNoteAiStore.getState().saveSession({
      chatId: "chat-ext-dirty",
      relPath: "NoteA.md",
      tabId: dirtyATabId,
      pane: "primary",
      messages: [{ id: "m4", role: "user", text: "Dirty", createdAt: 1003 }],
      updatedAt: 1003,
    });
    act(() => {
      useVaultStore.getState().markTabDirty(dirtyATabId, "unsaved user draft");
      useVaultStore.getState().jumpToNoteAnchorFromDiscuss({
        relPath: "NoteA.md",
        tabId: dirtyATabId,
        pane: "primary",
        chatId: "chat-ext-dirty",
        anchorBlockId: "P3",
        anchorSnippet: "Dirty anchor",
      });
    });
    await act(async () => {
      await useVaultStore.getState().handleExternalFsEvent({
        kind: "removed",
        rel_path: "NoteA.md",
      });
    });
    const dirtyAfter = useVaultStore
      .getState()
      .openTabs.find((t) => t.id === dirtyATabId);
    expect(dirtyAfter?.deletedOnDisk).toBe(true);
    expect(useInNoteAiStore.getState().getSession("chat-ext-dirty")).toBeDefined();
    expect(useVaultStore.getState().navBackStack).toContainEqual({
      kind: "in_note_ai_chat",
      relPath: "NoteA.md",
      chatId: "chat-ext-dirty",
    });
  });

  it("preserves dirty descendant open tab, inNoteAiStore session, and nav entries when parent folder is removed externally, and prunes cleanly when no dirty descendants exist", async () => {
    useEditorStore.setState({ tabsEnabled: true });
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-ext-folder-rem",
      app_data_dir: "D:/appdata/vh-ext-folder-rem",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    const writeSpy = vi.spyOn(tauriApi, "writeNoteFile").mockResolvedValue({
      rel_path: "Guides/Doc.md",
      hash: "h-written",
      mtime_ms: 2000,
    });
    vi.spyOn(tauriApi, "readNoteFile").mockImplementation(async (relPath) => ({
      rel_path: relPath,
      content: `---\ntitle: ${relPath.replace(/\.md$/, "")}\n---\n\nBody\n`,
      hash: `h-${relPath}`,
      mtime_ms: 1000,
    }));

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("Home.md");
      await useVaultStore.getState().openNoteTab("Guides/Clean.md");
      await useVaultStore.getState().openNoteTab("Guides/Doc.md");
    });

    const docTabId = useVaultStore
      .getState()
      .openTabs.find((t) => t.relPath === "Guides/Doc.md")!.id;

    useInNoteAiStore.getState().saveSession({
      chatId: "chat-guides-dirty",
      relPath: "Guides/Doc.md",
      tabId: docTabId,
      pane: "primary",
      messages: [{ id: "m-g1", role: "user", text: "Check P2", createdAt: 1000 }],
      lastAnchorBlockId: "P2",
      updatedAt: 1000,
    });

    act(() => {
      useVaultStore.getState().jumpToNoteAnchorFromDiscuss({
        relPath: "Guides/Doc.md",
        tabId: docTabId,
        pane: "primary",
        chatId: "chat-guides-dirty",
        anchorBlockId: "P2",
        anchorSnippet: "Draft paragraph",
      });
    });

    await act(async () => {
      await useVaultStore.getState().openNoteTab("Other.md");
    });

    act(() => {
      useVaultStore.getState().markTabDirty(docTabId, "unsaved folder draft");
      // Seed a forward entry under Guides/ as well to verify neither back nor forward is pruned
      useVaultStore.setState({
        navForwardStack: [{ kind: "note", relPath: "Guides/Clean.md" }],
      });
    });

    await act(async () => {
      await useVaultStore.getState().handleExternalFsEvent({
        kind: "removed",
        rel_path: "Guides",
      });
    });

    // Clean descendant tab was closed, while dirty descendant tab was preserved with deletedOnDisk: true
    expect(
      useVaultStore.getState().openTabs.some((t) => t.relPath === "Guides/Clean.md"),
    ).toBe(false);
    const dirtyDocAfter = useVaultStore
      .getState()
      .openTabs.find((t) => t.id === docTabId);
    expect(dirtyDocAfter?.deletedOnDisk).toBe(true);
    expect(dirtyDocAfter?.isDirty).toBe(true);

    // Autosave timer for the dirty descendant tab was cancelled
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(writeSpy).not.toHaveBeenCalled();

    // inNoteAiStore discuss session & Back/Forward nav entries are preserved while dirty descendant exists
    expect(useInNoteAiStore.getState().getSession("chat-guides-dirty")).toBeDefined();
    expect(useVaultStore.getState().navBackStack).toContainEqual({
      kind: "in_note_ai_chat",
      relPath: "Guides/Doc.md",
      chatId: "chat-guides-dirty",
    });
    expect(useVaultStore.getState().navBackStack).toContainEqual({
      kind: "note",
      relPath: "Guides/Doc.md",
      anchorBlockId: "P2",
      anchorSnippet: "Draft paragraph",
    });
    expect(useVaultStore.getState().navForwardStack).toEqual([
      { kind: "note", relPath: "Guides/Clean.md" },
    ]);

    // Case 2: Once no dirty descendant tabs exist, external folder removal prunes tabs, discuss sessions, and nav entries
    act(() => {
      useVaultStore.setState((s) => ({
        openTabs: s.openTabs.map((t) =>
          t.id === docTabId ? { ...t, isDirty: false, deletedOnDisk: false } : t,
        ),
      }));
    });

    await act(async () => {
      await useVaultStore.getState().handleExternalFsEvent({
        kind: "removed",
        rel_path: "Guides",
      });
    });

    expect(
      useVaultStore.getState().openTabs.some((t) => t.relPath.startsWith("Guides/")),
    ).toBe(false);
    expect(useInNoteAiStore.getState().getSession("chat-guides-dirty")).toBeUndefined();
    expect(
      useVaultStore
        .getState()
        .navBackStack.some(
          (e) =>
            (e.kind === "note" || e.kind === "in_note_ai_chat") &&
            e.relPath.startsWith("Guides/"),
        ),
    ).toBe(false);
    expect(useVaultStore.getState().navForwardStack).toEqual([]);
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "note",
      relPath: "Other.md",
    });
  });

  it("opens standalone external targets in zero-vault mode, deduplicates opens, and excludes external tabs from notesCatalog and AI snapshots", async () => {
    const extTarget: tauriApi.MarkdownOpenTarget = {
      kind: "external_file",
      external_id: "ext-readme",
      abs_path: "C:/Users/demo/Desktop/README.md",
      file_name: "README.md",
      content: "# Standalone Readme\n\nBody text\n",
      hash: "h-ext-1",
      mtime_ms: 1000,
    };

    await act(async () => {
      await useVaultStore
        .getState()
        .openMarkdownTargets([extTarget], { requestId: 101 });
      // Duplicate replay of same requestId & duplicate target open must not duplicate tabs
      await useVaultStore
        .getState()
        .openMarkdownTargets([extTarget], { requestId: 101 });
      await useVaultStore.getState().openMarkdownTargets([extTarget]);
    });

    const state = useVaultStore.getState();
    expect(state.vaultPath).toBeNull();
    expect(state.openTabs).toHaveLength(1);
    const tab = state.openTabs[0];
    expect(tab.sourceKind).toBe("external");
    expect(tab.externalId).toBe("ext-readme");
    expect(tab.externalPath).toBe("C:/Users/demo/Desktop/README.md");
    expect(tab.relPath).toBe("external:ext-readme");
    expect(tab.title).toBe("Standalone Readme");
    expect(state.notesCatalog).toEqual([]);
    expect(buildLiveAppWorkspaceSnapshot().openTabs).toEqual([]);
  });

  it("verifies both vaultHash and vaultGeneration on vault_note delivery and falls back to fallback_external_id without premature revocation", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault-a",
      vault_hash: "vh-a",
      app_data_dir: "D:/appdata/vh-a",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "listVaultPromotionCandidates").mockResolvedValue({
      vault_hash: "vh-a",
      candidates: [],
    });
    const closeExtSpy = vi
      .spyOn(tauriApi, "closeExternalMarkdown")
      .mockResolvedValue();

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault-a");
    });

    // Case 1: Backend returns VaultMismatch -> preserves fallback_external_id and opens external tab
    const readNoteSpy = vi
      .spyOn(tauriApi, "readNoteFile")
      .mockRejectedValueOnce(new Error("VaultMismatch: expected vh-a"));
    const readExtSpy = vi
      .spyOn(tauriApi, "readExternalMarkdown")
      .mockResolvedValueOnce({
        external_id: "fb-1",
        abs_path: "D:/vault-a/Guide.md",
        file_name: "Guide.md",
        content: "# Fallback Guide\n",
        hash: "h-fb-1",
        mtime_ms: 1200,
      });

    await act(async () => {
      await useVaultStore.getState().openMarkdownTargets([
        {
          kind: "vault_note",
          vault_hash: "vh-a",
          rel_path: "Guide.md",
          fallback_external_id: "fb-1",
        },
      ]);
    });

    expect(readNoteSpy).toHaveBeenCalledWith("Guide.md", "vh-a");
    expect(readExtSpy).toHaveBeenCalledWith("fb-1");
    expect(closeExtSpy).not.toHaveBeenCalled();
    expect(
      useVaultStore.getState().openTabs.some((t) => t.externalId === "fb-1"),
    ).toBe(true);

    // Case 2: Happy VaultNote commit revokes fallback_external_id ONLY after Vault tab commits
    let resolveRead!: (file: tauriApi.NoteFileContent) => void;
    readNoteSpy.mockImplementationOnce(
      () =>
        new Promise<tauriApi.NoteFileContent>((resolve) => {
          resolveRead = resolve;
        }),
    );

    const openPromise = useVaultStore.getState().openMarkdownTargets([
      {
        kind: "vault_note",
        vault_hash: "vh-a",
        rel_path: "Notes/Spec.md",
        fallback_external_id: "fb-2",
      },
    ]);
    expect(closeExtSpy).not.toHaveBeenCalled();

    await act(async () => {
      resolveRead({
        rel_path: "Notes/Spec.md",
        content: "---\ntitle: Spec\n---\n\nBody\n",
        hash: "h-spec",
        mtime_ms: 2000,
      });
      await openPromise;
    });

    expect(closeExtSpy).toHaveBeenCalledWith("fb-2");
    expect(
      useVaultStore
        .getState()
        .openTabs.some(
          (t) => t.sourceKind === "vault" && t.relPath === "Notes/Spec.md",
        ),
    ).toBe(true);

    // Case 3: Mid-flight vault switch invalidates vaultGeneration -> falls back to fallback_external_id
    closeExtSpy.mockClear();
    let resolveSlowRead!: (file: tauriApi.NoteFileContent) => void;
    readNoteSpy.mockImplementationOnce(
      () =>
        new Promise<tauriApi.NoteFileContent>((resolve) => {
          resolveSlowRead = resolve;
        }),
    );
    readExtSpy.mockResolvedValueOnce({
      external_id: "fb-3",
      abs_path: "D:/vault-a/Raced.md",
      file_name: "Raced.md",
      content: "# Raced File\n",
      hash: "h-fb-3",
      mtime_ms: 2100,
    });

    const racedPromise = useVaultStore.getState().openMarkdownTargets([
      {
        kind: "vault_note",
        vault_hash: "vh-a",
        rel_path: "Raced.md",
        fallback_external_id: "fb-3",
      },
    ]);

    // Switch Vault while readNoteFile is still in flight
    vi.spyOn(tauriApi, "openVault").mockResolvedValueOnce({
      root_path: "D:/vault-b",
      vault_hash: "vh-b",
      app_data_dir: "D:/appdata/vh-b",
    });
    vi.spyOn(tauriApi, "listVaultPromotionCandidates").mockResolvedValue({
      vault_hash: "vh-b",
      candidates: [],
    });
    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault-b");
    });

    await act(async () => {
      resolveSlowRead({
        rel_path: "Raced.md",
        content: "# Stale Vault A Note\n",
        hash: "h-stale",
        mtime_ms: 2050,
      });
      await racedPromise;
    });

    expect(closeExtSpy).not.toHaveBeenCalledWith("fb-3");
    expect(
      useVaultStore.getState().openTabs.some((t) => t.relPath === "Raced.md"),
    ).toBe(false);
    expect(
      useVaultStore
        .getState()
        .openTabs.some((t) => t.sourceKind === "external" && t.externalId === "fb-3"),
    ).toBe(true);
  });

  it("exempts external tabs from single-page eviction and supports NavEntry back/forward across external tabs", async () => {
    useEditorStore.setState({ tabsEnabled: false });
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-sp",
      app_data_dir: "D:/appdata/vh-sp",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile").mockResolvedValue({
      rel_path: "PageA.md",
      content: "# Page A\n",
      hash: "h-pa",
      mtime_ms: 1000,
    });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openMarkdownTargets([
        {
          kind: "external_file",
          external_id: "ext-1",
          abs_path: "C:/Docs/One.md",
          file_name: "One.md",
          content: "# One\n",
          hash: "h-1",
          mtime_ms: 1000,
        },
        {
          kind: "external_file",
          external_id: "ext-2",
          abs_path: "C:/Docs/Two.md",
          file_name: "Two.md",
          content: "# Two\n",
          hash: "h-2",
          mtime_ms: 1000,
        },
      ]);
      await useVaultStore.getState().openNoteTab("PageA.md");
    });

    // Both external tabs remain alive alongside PageA in single-page mode
    expect(useVaultStore.getState().openTabs.map((t) => t.relPath)).toEqual([
      "external:ext-1",
      "external:ext-2",
      "PageA.md",
    ]);

    await act(async () => {
      await useVaultStore.getState().collapseTabsToActive();
    });
    expect(
      useVaultStore
        .getState()
        .openTabs.filter((t) => t.sourceKind === "external"),
    ).toHaveLength(2);

    // Navigate back -> ext-2 -> ext-1, then forward -> ext-2
    await act(async () => {
      expect(await useVaultStore.getState().navigateBack()).toBe(true);
    });
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "external",
      externalId: "ext-2",
    });

    await act(async () => {
      expect(await useVaultStore.getState().navigateBack()).toBe(true);
    });
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "external",
      externalId: "ext-1",
    });

    await act(async () => {
      expect(await useVaultStore.getState().navigateForward()).toBe(true);
    });
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "external",
      externalId: "ext-2",
    });
  });

  it("handles external conflict/keep_mine/restore_unavailable/watcher events and protects dirty external tabs on closeTab and flushSaveForWindowClose", async () => {
    const clearCacheSpy = vi.spyOn(editorExtensions, "clearExternalMediaCache");
    const closeExtSpy = vi
      .spyOn(tauriApi, "closeExternalMarkdown")
      .mockResolvedValue();
    const writeExtSpy = vi.spyOn(tauriApi, "writeExternalMarkdown");
    const readExtSpy = vi.spyOn(tauriApi, "readExternalMarkdown");

    await act(async () => {
      await useVaultStore.getState().openMarkdownTargets([
        {
          kind: "external_file",
          external_id: "ext-life",
          abs_path: "C:/Docs/测试 文档.markdown",
          file_name: "测试 文档.markdown",
          content: "initial\n",
          hash: "h-init",
          mtime_ms: 1000,
        },
      ]);
    });

    const tabId = useVaultStore.getState().activeTabId!;

    // 1. Clean external tab auto-reloads on watcher modified event
    readExtSpy.mockResolvedValueOnce({
      external_id: "ext-life",
      abs_path: "C:/Docs/测试 文档.markdown",
      file_name: "测试 文档.markdown",
      content: "reloaded from disk\n",
      hash: "h-disk-2",
      mtime_ms: 1500,
    });
    await act(async () => {
      await useVaultStore.getState().handleExternalFileEvent({
        kind: "modified",
        external_id: "ext-life",
        hash: "h-disk-2",
      });
    });
    expect(useVaultStore.getState().openTabs[0].content).toBe(
      "reloaded from disk\n",
    );
    expect(useVaultStore.getState().openTabs[0].isDirty).toBe(false);

    // 2. Edit locally and hit write-time Conflict
    act(() => {
      useVaultStore.getState().markTabDirty(tabId, "my local draft\n");
    });
    writeExtSpy.mockResolvedValueOnce({
      kind: "conflict",
      disk_content: "newer disk version\n",
      disk_hash: "h-disk-3",
      disk_mtime_ms: 2000,
    });
    await act(async () => {
      const ok = await useVaultStore.getState().flushSave(tabId);
      expect(ok).toBe(false);
    });
    expect(useVaultStore.getState().openTabs[0].conflict?.diskHash).toBe(
      "h-disk-3",
    );

    // Ordinary closeTab refuses to close conflicted external tab and never revokes grant
    await act(async () => {
      expect(await useVaultStore.getState().closeTab(tabId)).toBe(false);
    });
    expect(useVaultStore.getState().openTabs).toHaveLength(1);
    expect(closeExtSpy).not.toHaveBeenCalled();

    // flushSaveForWindowClose returns false while conflicted
    await act(async () => {
      expect(await useVaultStore.getState().flushSaveForWindowClose()).toBe(false);
    });

    // 3. KeepMine sends reviewed_disk_hash; if disk changed again -> fresh conflict, then succeeds
    writeExtSpy
      .mockResolvedValueOnce({
        kind: "conflict",
        disk_content: "even newer disk\n",
        disk_hash: "h-disk-4",
        disk_mtime_ms: 2500,
      })
      .mockResolvedValueOnce({
        kind: "saved",
        hash: "h-saved-mine",
        mtime_ms: 3000,
      });

    await act(async () => {
      await useVaultStore.getState().resolveConflictKeepMine(tabId);
    });
    expect(writeExtSpy).toHaveBeenCalledWith("ext-life", "my local draft\n", {
      kind: "keep_mine",
      reviewed_disk_hash: "h-disk-3",
    });
    expect(useVaultStore.getState().openTabs[0].conflict?.diskHash).toBe(
      "h-disk-4",
    );

    await act(async () => {
      await useVaultStore.getState().resolveConflictKeepMine(tabId);
    });
    expect(writeExtSpy).toHaveBeenLastCalledWith("ext-life", "my local draft\n", {
      kind: "keep_mine",
      reviewed_disk_hash: "h-disk-4",
    });
    expect(useVaultStore.getState().openTabs[0].conflict).toBeNull();
    expect(useVaultStore.getState().openTabs[0].isDirty).toBe(false);

    // 4. Watcher removed -> deletedOnDisk; restore -> RestoreUnavailable preserves draft & blocks close
    await act(async () => {
      await useVaultStore.getState().handleExternalFileEvent({
        kind: "removed",
        external_id: "ext-life",
      });
    });
    expect(useVaultStore.getState().openTabs[0].deletedOnDisk).toBe(true);

    writeExtSpy.mockResolvedValueOnce({
      kind: "restore_unavailable",
      reason: "Filesystem does not support atomic create-only restore.",
    });
    await act(async () => {
      expect(await useVaultStore.getState().restoreDeletedTab(tabId)).toBe(false);
    });
    const afterRestoreFail = useVaultStore.getState().openTabs[0];
    expect(afterRestoreFail.content).toBe("my local draft\n");
    expect(afterRestoreFail.restoreUnavailableReason).toContain(
      "atomic create-only restore",
    );

    await act(async () => {
      expect(await useVaultStore.getState().flushSaveForWindowClose()).toBe(false);
      expect(await useVaultStore.getState().closeTab(tabId)).toBe(false);
    });
    expect(closeExtSpy).not.toHaveBeenCalled();

    // 5. Explicit forceDiscard closes tab, clears external media cache, and revokes grant
    await act(async () => {
      expect(
        await useVaultStore.getState().closeTab(tabId, { forceDiscard: true }),
      ).toBe(true);
    });
    expect(useVaultStore.getState().openTabs).toHaveLength(0);
    expect(clearCacheSpy).toHaveBeenCalledWith("ext-life");
    expect(closeExtSpy).toHaveBeenCalledWith("ext-life");
  });

  it("preserves external tabs across closeVault and promotes clean eligible .md tabs safely on openVault while enforcing single-owner blockedVaultPaths", async () => {
    const clearCacheSpy = vi.spyOn(editorExtensions, "clearExternalMediaCache");
    const closeVaultBackendSpy = vi
      .spyOn(tauriApi, "closeVaultBackend")
      .mockResolvedValue();
    const closeExtSpy = vi
      .spyOn(tauriApi, "closeExternalMarkdown")
      .mockResolvedValue();
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([
      {
        rel_path: "Clean.md",
        name: "Clean.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
      {
        rel_path: "Dirty.md",
        name: "Dirty.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
    ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);

    // Open 3 external files in zero-vault mode: Clean.md (clean), Dirty.md (dirty), Notes.markdown (ineligible)
    await act(async () => {
      await useVaultStore.getState().openMarkdownTargets([
        {
          kind: "external_file",
          external_id: "ext-clean",
          abs_path: "D:/vault/Clean.md",
          file_name: "Clean.md",
          content: "# Clean\n",
          hash: "h-c",
          mtime_ms: 1000,
        },
        {
          kind: "external_file",
          external_id: "ext-dirty",
          abs_path: "D:/vault/Dirty.md",
          file_name: "Dirty.md",
          content: "# Dirty\n",
          hash: "h-d",
          mtime_ms: 1000,
        },
        {
          kind: "external_file",
          external_id: "ext-markdown",
          abs_path: "D:/vault/Notes.markdown",
          file_name: "Notes.markdown",
          content: "# Markdown Ext\n",
          hash: "h-m",
          mtime_ms: 1000,
        },
      ]);
    });

    const dirtyTab = useVaultStore
      .getState()
      .openTabs.find((t) => t.externalId === "ext-dirty")!;
    act(() => {
      useVaultStore.getState().markTabDirty(dirtyTab.id, "# Dirty edited\n");
    });

    // Open Vault containing Clean.md and Dirty.md
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-promo",
      app_data_dir: "D:/appdata/vh-promo",
    });
    vi.spyOn(tauriApi, "listVaultPromotionCandidates").mockResolvedValue({
      vault_hash: "vh-promo",
      candidates: [
        { external_id: "ext-clean", rel_path: "Clean.md" },
        { external_id: "ext-dirty", rel_path: "Dirty.md" },
      ],
    });
    const readNoteSpy = vi
      .spyOn(tauriApi, "readNoteFile")
      .mockImplementation(async (relPath) => ({
        rel_path: relPath,
        content: `# Vault ${relPath}\n`,
        hash: `h-v-${relPath}`,
        mtime_ms: 2000,
      }));

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
    });

    const stateAfterOpen = useVaultStore.getState();
    expect(stateAfterOpen.vaultGeneration).toBeGreaterThan(0);

    // Clean.md promoted in-place to Vault tab, recorded redirect, and revoked external grant
    const promoted = stateAfterOpen.openTabs.find((t) => t.relPath === "Clean.md");
    expect(promoted?.sourceKind).toBe("vault");
    expect(promoted?.externalId ?? null).toBeNull();
    expect(stateAfterOpen.promotedExternalRedirects["ext-clean"]).toEqual({
      vaultGeneration: stateAfterOpen.vaultGeneration,
      relPath: "Clean.md",
    });
    expect(closeExtSpy).toHaveBeenCalledWith("ext-clean");
    expect(clearCacheSpy).toHaveBeenCalledWith("ext-clean");

    // Dirty.md stays external and blocks Vault duplicate via blockedVaultPaths
    expect(stateAfterOpen.blockedVaultPaths["dirty.md"]).toBe("ext-dirty");
    expect(closeExtSpy).not.toHaveBeenCalledWith("ext-dirty");
    // Notes.markdown stays external
    expect(
      stateAfterOpen.openTabs.some(
        (t) => t.sourceKind === "external" && t.externalId === "ext-markdown",
      ),
    ).toBe(true);

    // Repeated open of Dirty.md from Sidebar routes to the single writable external owner!
    readNoteSpy.mockClear();
    await act(async () => {
      const focused = await useVaultStore.getState().openNoteTab("Dirty.md");
      expect(focused?.id).toBe(dirtyTab.id);
      expect(focused?.sourceKind).toBe("external");
    });
    expect(readNoteSpy).not.toHaveBeenCalled();

    // Repeated OS open of already-promoted ext-clean redirects to Vault Clean.md without duplicating
    // (keep ext-dirty blocked by returning conflict on auto-flush when switching away)
    const writeExtSpy = vi
      .spyOn(tauriApi, "writeExternalMarkdown")
      .mockResolvedValueOnce({
        kind: "conflict",
        disk_content: "# Disk Dirty\n",
        disk_hash: "h-d-conflict",
        disk_mtime_ms: 1500,
      });
    await act(async () => {
      await useVaultStore.getState().openMarkdownTargets([
        {
          kind: "external_file",
          external_id: "ext-clean",
          abs_path: "D:/vault/Clean.md",
          file_name: "Clean.md",
          content: "# Clean\n",
          hash: "h-c",
          mtime_ms: 1000,
        },
      ]);
    });
    expect(
      useVaultStore.getState().openTabs.filter((t) => t.relPath === "Clean.md"),
    ).toHaveLength(1);

    // closeVault calls closeVaultBackend, drops Vault tabs, and keeps external tabs alive
    await act(async () => {
      expect(await useVaultStore.getState().closeVault()).toBe(true);
    });
    expect(closeVaultBackendSpy).toHaveBeenCalledTimes(1);
    expect(useVaultStore.getState().vaultPath).toBeNull();
    expect(useVaultStore.getState().openTabs.map((t) => t.externalId)).toEqual([
      "ext-dirty",
      "ext-markdown",
    ]);

    // Re-open Vault, resolve ext-dirty conflict via KeepMine -> saving clean triggers promotion re-check!
    writeExtSpy.mockResolvedValueOnce({
      kind: "saved",
      hash: "h-d-saved",
      mtime_ms: 3000,
    });
    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
    });
    expect(useVaultStore.getState().blockedVaultPaths["dirty.md"]).toBe("ext-dirty");
    await act(async () => {
      await useVaultStore.getState().resolveConflictKeepMine(dirtyTab.id);
      await Promise.resolve();
      await Promise.resolve();
    });
    const promotedDirty = useVaultStore
      .getState()
      .openTabs.find((t) => t.relPath === "Dirty.md");
    expect(promotedDirty?.sourceKind).toBe("vault");
    expect(closeExtSpy).toHaveBeenCalledWith("ext-dirty");
  });

  it("importExternalTabToVault replaces external tab only when contentRevision, vaultGeneration, and vaultHash still match", async () => {
    const clearCacheSpy = vi.spyOn(editorExtensions, "clearExternalMediaCache");
    const closeExtSpy = vi
      .spyOn(tauriApi, "closeExternalMarkdown")
      .mockResolvedValue();
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-imp",
      app_data_dir: "D:/appdata/vh-imp",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "listVaultPromotionCandidates").mockResolvedValue({
      vault_hash: "vh-imp",
      candidates: [],
    });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openMarkdownTargets([
        {
          kind: "external_file",
          external_id: "ext-imp-1",
          abs_path: "C:/Desktop/First.md",
          file_name: "First.md",
          content: "# First\n",
          hash: "h-f1",
          mtime_ms: 1000,
        },
        {
          kind: "external_file",
          external_id: "ext-imp-2",
          abs_path: "C:/Desktop/Second.md",
          file_name: "Second.md",
          content: "# Second\n",
          hash: "h-f2",
          mtime_ms: 1000,
        },
      ]);
    });

    // Case 1: Clean import with matching revision/generation/hash replaces in-place & revokes externalId
    const tab1 = useVaultStore
      .getState()
      .openTabs.find((t) => t.externalId === "ext-imp-1")!;
    const importSpy = vi
      .spyOn(tauriApi, "importExternalMarkdownToVault")
      .mockResolvedValueOnce({
        vault_hash: "vh-imp",
        rel_path: "First.md",
        imported_assets: [],
      });
    vi.spyOn(tauriApi, "readNoteFile").mockResolvedValueOnce({
      rel_path: "First.md",
      content: "# First\n",
      hash: "h-v-f1",
      mtime_ms: 2000,
    });

    await act(async () => {
      await useVaultStore.getState().importExternalTabToVault(tab1.id);
    });

    expect(importSpy).toHaveBeenCalledWith("ext-imp-1", "vh-imp", "", null);
    expect(closeExtSpy).toHaveBeenCalledWith("ext-imp-1");
    expect(clearCacheSpy).toHaveBeenCalledWith("ext-imp-1");
    const replaced = useVaultStore
      .getState()
      .openTabs.find((t) => t.id === tab1.id)!;
    expect(replaced.sourceKind).toBe("vault");
    expect(replaced.relPath).toBe("First.md");

    // Case 2: User continues editing while import is in flight -> preserves external tab & does NOT revoke externalId
    const tab2 = useVaultStore
      .getState()
      .openTabs.find((t) => t.externalId === "ext-imp-2")!;
    let resolveImport2!: (res: tauriApi.ImportedExternalNote) => void;
    importSpy.mockImplementationOnce(
      () =>
        new Promise<tauriApi.ImportedExternalNote>((resolve) => {
          resolveImport2 = resolve;
        }),
    );

    const import2Promise = useVaultStore
      .getState()
      .importExternalTabToVault(tab2.id);

    // User edits tab2 mid-flight -> advances contentRevision
    act(() => {
      useVaultStore
        .getState()
        .markTabDirty(tab2.id, "# Second with newer unsaved edits\n");
    });

    await act(async () => {
      resolveImport2({
        vault_hash: "vh-imp",
        rel_path: "Second.md",
        imported_assets: [],
      });
      await import2Promise;
    });

    expect(closeExtSpy).not.toHaveBeenCalledWith("ext-imp-2");
    const keptTab2 = useVaultStore
      .getState()
      .openTabs.find((t) => t.id === tab2.id)!;
    expect(keptTab2.sourceKind).toBe("external");
    expect(keptTab2.content).toBe("# Second with newer unsaved edits\n");
    expect(useEditorStore.getState().statusToast?.message).toContain("Second.md");
  });

  it("importExternalTabToVault preserves external tab when a save is in flight, vaultGeneration switches, or handleExternalFileEvent clean-reloads mid-import", async () => {
    const closeExtSpy = vi
      .spyOn(tauriApi, "closeExternalMarkdown")
      .mockResolvedValue();
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault-1",
      vault_hash: "vh-1",
      app_data_dir: "D:/appdata/vh-1",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "listVaultPromotionCandidates").mockResolvedValue({
      vault_hash: "vh-1",
      candidates: [],
    });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault-1");
      await useVaultStore.getState().openMarkdownTargets([
        {
          kind: "external_file",
          external_id: "ext-inflight",
          abs_path: "C:/Desktop/InFlight.md",
          file_name: "InFlight.md",
          content: "# Initial\n",
          hash: "h-1",
          mtime_ms: 1000,
        },
        {
          kind: "external_file",
          external_id: "ext-reload",
          abs_path: "C:/Desktop/Reload.md",
          file_name: "Reload.md",
          content: "# Clean\n",
          hash: "h-r1",
          mtime_ms: 1000,
        },
        {
          kind: "external_file",
          external_id: "ext-switch",
          abs_path: "C:/Desktop/Switch.md",
          file_name: "Switch.md",
          content: "# Switch\n",
          hash: "h-s1",
          mtime_ms: 1000,
        },
      ]);
    });

    // 1. In-flight saveSingleTab prevents in-place replacement during import
    const tabInFlight = useVaultStore
      .getState()
      .openTabs.find((t) => t.externalId === "ext-inflight")!;
    act(() => {
      useVaultStore.getState().markTabDirty(tabInFlight.id, "# Edited\n");
    });

    let resolveWrite!: (outcome: tauriApi.ExternalWriteOutcome) => void;
    vi.spyOn(tauriApi, "writeExternalMarkdown").mockImplementationOnce(
      () =>
        new Promise<tauriApi.ExternalWriteOutcome>((resolve) => {
          resolveWrite = resolve;
        }),
    );
    const saveFlight = useVaultStore.getState().flushSave(tabInFlight.id);

    const importSpy = vi
      .spyOn(tauriApi, "importExternalMarkdownToVault")
      .mockResolvedValueOnce({
        vault_hash: "vh-1",
        rel_path: "InFlight.md",
        imported_assets: [],
      });

    await act(async () => {
      await useVaultStore.getState().importExternalTabToVault(tabInFlight.id);
    });
    expect(closeExtSpy).not.toHaveBeenCalledWith("ext-inflight");
    expect(
      useVaultStore.getState().openTabs.find((t) => t.id === tabInFlight.id)
        ?.sourceKind,
    ).toBe("external");

    await act(async () => {
      resolveWrite({ kind: "saved", hash: "h-2", mtime_ms: 2000 });
      await saveFlight;
    });

    // 2. Clean external watcher reload mid-import increments contentRevision and blocks replacement
    const tabReload = useVaultStore
      .getState()
      .openTabs.find((t) => t.externalId === "ext-reload")!;
    let resolveReloadImport!: (res: tauriApi.ImportedExternalNote) => void;
    importSpy.mockImplementationOnce(
      () =>
        new Promise<tauriApi.ImportedExternalNote>((resolve) => {
          resolveReloadImport = resolve;
        }),
    );
    vi.spyOn(tauriApi, "readExternalMarkdown").mockResolvedValueOnce({
      external_id: "ext-reload",
      abs_path: "C:/Desktop/Reload.md",
      file_name: "Reload.md",
      content: "# Reloaded on disk\n",
      hash: "h-r2",
      mtime_ms: 2500,
    });

    const reloadImportPromise = useVaultStore
      .getState()
      .importExternalTabToVault(tabReload.id);

    await act(async () => {
      await useVaultStore.getState().handleExternalFileEvent({
        kind: "modified",
        external_id: "ext-reload",
        hash: "h-r2",
      });
    });

    await act(async () => {
      resolveReloadImport({
        vault_hash: "vh-1",
        rel_path: "Reload.md",
        imported_assets: [],
      });
      await reloadImportPromise;
    });
    expect(closeExtSpy).not.toHaveBeenCalledWith("ext-reload");
    const afterReload = useVaultStore
      .getState()
      .openTabs.find((t) => t.id === tabReload.id)!;
    expect(afterReload.sourceKind).toBe("external");
    expect(afterReload.content).toBe("# Reloaded on disk\n");
    expect(afterReload.contentRevision).toBeGreaterThan(0);

    // 3. Switching vault mid-import increments vaultGeneration and blocks replacement
    const tabSwitch = useVaultStore
      .getState()
      .openTabs.find((t) => t.externalId === "ext-switch")!;
    let resolveSwitchImport!: (res: tauriApi.ImportedExternalNote) => void;
    importSpy.mockImplementationOnce(
      () =>
        new Promise<tauriApi.ImportedExternalNote>((resolve) => {
          resolveSwitchImport = resolve;
        }),
    );
    const switchImportPromise = useVaultStore
      .getState()
      .importExternalTabToVault(tabSwitch.id);

    vi.spyOn(tauriApi, "openVault").mockResolvedValueOnce({
      root_path: "D:/vault-2",
      vault_hash: "vh-2",
      app_data_dir: "D:/appdata/vh-2",
    });
    vi.spyOn(tauriApi, "listVaultPromotionCandidates").mockResolvedValueOnce({
      vault_hash: "vh-2",
      candidates: [],
    });
    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault-2");
    });

    await act(async () => {
      resolveSwitchImport({
        vault_hash: "vh-1",
        rel_path: "Switch.md",
        imported_assets: [],
      });
      await switchImportPromise;
    });
    expect(closeExtSpy).not.toHaveBeenCalledWith("ext-switch");
    expect(
      useVaultStore.getState().openTabs.find((t) => t.id === tabSwitch.id)
        ?.sourceKind,
    ).toBe("external");
  });

  it("restoreDeletedTab re-triggers promotion for blockedVaultPaths and watcher removed clears stale conflict", async () => {
    const closeExtSpy = vi
      .spyOn(tauriApi, "closeExternalMarkdown")
      .mockResolvedValue();
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-restore-promo",
      app_data_dir: "D:/appdata/vh-rp",
    });
    const treeSpy = vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);

    await act(async () => {
      await useVaultStore.getState().openMarkdownTargets([
        {
          kind: "external_file",
          external_id: "ext-del",
          abs_path: "D:/vault/DeletedInside.md",
          file_name: "DeletedInside.md",
          content: "# Draft\n",
          hash: "h-del-1",
          mtime_ms: 1000,
        },
      ]);
    });
    const tabId = useVaultStore.getState().openTabs[0].id;

    // Put tab into conflict first, then watcher removed clears conflict + marks deletedOnDisk
    act(() => {
      useVaultStore.setState((s) => ({
        openTabs: s.openTabs.map((t) =>
          t.id === tabId
            ? {
                ...t,
                isDirty: true,
                conflict: {
                  diskContent: "old disk",
                  diskHash: "h-old",
                  diskMtimeMs: 1200,
                  detectedAt: 1200,
                },
              }
            : t,
        ),
      }));
    });
    await act(async () => {
      await useVaultStore.getState().handleExternalFileEvent({
        kind: "removed",
        external_id: "ext-del",
      });
    });
    expect(useVaultStore.getState().openTabs[0].deletedOnDisk).toBe(true);
    expect(useVaultStore.getState().openTabs[0].conflict).toBeNull();

    // Open Vault containing DeletedInside.md -> remains blocked while deletedOnDisk
    vi.spyOn(tauriApi, "listVaultPromotionCandidates").mockResolvedValue({
      vault_hash: "vh-restore-promo",
      candidates: [{ external_id: "ext-del", rel_path: "DeletedInside.md" }],
    });
    vi.spyOn(tauriApi, "readNoteFile").mockResolvedValue({
      rel_path: "DeletedInside.md",
      content: "# Draft\n",
      hash: "h-restored",
      mtime_ms: 2000,
    });
    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
    });
    expect(useVaultStore.getState().blockedVaultPaths["deletedinside.md"]).toBe(
      "ext-del",
    );

    // Restoring deleted tab cleanly re-triggers promotion & refreshes Vault tree
    treeSpy.mockClear();
    vi.spyOn(tauriApi, "writeExternalMarkdown").mockResolvedValueOnce({
      kind: "saved",
      hash: "h-restored",
      mtime_ms: 2000,
    });
    await act(async () => {
      expect(await useVaultStore.getState().restoreDeletedTab(tabId)).toBe(true);
    });
    const promoted = useVaultStore
      .getState()
      .openTabs.find((t) => t.id === tabId)!;
    expect(promoted.sourceKind).toBe("vault");
    expect(promoted.relPath).toBe("DeletedInside.md");
    expect(closeExtSpy).toHaveBeenCalledWith("ext-del");
    expect(treeSpy).toHaveBeenCalled();
  });

  it("enforces single-owner blockedVaultPaths mid-flight, cleans up fallbackExternalId on non-VaultMismatch failure, separates expectedVaultHash openKeys, and rolls back failed requestId", async () => {
    const closeExtSpy = vi
      .spyOn(tauriApi, "closeExternalMarkdown")
      .mockResolvedValue();
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-f2",
      app_data_dir: "D:/appdata/vh-f2",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "listVaultPromotionCandidates").mockResolvedValue({
      vault_hash: "vh-f2",
      candidates: [],
    });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
    });

    // 1. Mid-flight blockedVaultPaths population prevents duplicate Vault tab & preserves external owner
    let resolveSlowNote!: (file: tauriApi.NoteFileContent) => void;
    const readNoteSpy = vi
      .spyOn(tauriApi, "readNoteFile")
      .mockImplementationOnce(
        () =>
          new Promise<tauriApi.NoteFileContent>((resolve) => {
            resolveSlowNote = resolve;
          }),
      );

    const openBlockedRace = useVaultStore.getState().openNoteTab("Owned.md", {
      expectedVaultHash: "vh-f2",
      fallbackExternalId: "fb-ext-owner",
    });

    // Simulate external owner arriving mid-flight and populating blockedVaultPaths
    act(() => {
      useVaultStore.setState((s) => ({
        openTabs: [
          ...s.openTabs,
          {
            id: "tab-ext-owner",
            sourceKind: "external",
            externalId: "fb-ext-owner",
            externalPath: "D:/vault/Owned.md",
            relPath: "external:fb-ext-owner",
            title: "Owned",
            icon: null,
            cover: null,
            fullWidth: false,
            content: "# Local Dirty Owner\n",
            savedContent: "# Base\n",
            diskHash: "h-o",
            diskMtimeMs: 1000,
            isDirty: true,
            isSaving: false,
            lastSavedAt: null,
            saveError: null,
            conflict: null,
            deletedOnDisk: false,
            contentRevision: 1,
          },
        ],
        blockedVaultPaths: { ...s.blockedVaultPaths, "owned.md": "fb-ext-owner" },
      }));
    });

    await act(async () => {
      resolveSlowNote({
        rel_path: "Owned.md",
        content: "# Base\n",
        hash: "h-o",
        mtime_ms: 1000,
      });
      const result = await openBlockedRace;
      expect(result?.id).toBe("tab-ext-owner");
      expect(result?.sourceKind).toBe("external");
    });
    // Must NOT create duplicate Vault tab and must NOT revoke external owner!
    expect(
      useVaultStore.getState().openTabs.filter((t) => t.relPath === "Owned.md"),
    ).toHaveLength(0);
    expect(closeExtSpy).not.toHaveBeenCalledWith("fb-ext-owner");

    // 2. Non-OS openNoteTab failure revokes fallbackExternalId, while OS replayable openMarkdownTargets preserves fallbackExternalId & rolls back requestId
    closeExtSpy.mockClear();
    readNoteSpy.mockRejectedValueOnce(new Error("Permission denied reading direct"));
    await act(async () => {
      await expect(
        useVaultStore.getState().openNoteTab("BrokenDirect.md", {
          expectedVaultHash: "vh-f2",
          fallbackExternalId: "fb-direct-broken",
        }),
      ).rejects.toThrow("Permission denied");
    });
    expect(closeExtSpy).toHaveBeenCalledWith("fb-direct-broken");

    closeExtSpy.mockClear();
    readNoteSpy.mockRejectedValueOnce(new Error("Permission denied reading file"));
    await act(async () => {
      await expect(
        useVaultStore.getState().openMarkdownTargets(
          [
            {
              kind: "vault_note",
              vault_hash: "vh-f2",
              rel_path: "Broken.md",
              fallback_external_id: "fb-broken",
            },
          ],
          { requestId: 909 },
        ),
      ).rejects.toThrow("Permission denied");
    });
    expect(closeExtSpy).not.toHaveBeenCalledWith("fb-broken");

    // Retrying same requestId=909 succeeds using the same preserved fallback and revokes it upon Vault commit
    readNoteSpy.mockResolvedValueOnce({
      rel_path: "Broken.md",
      content: "# Recovered\n",
      hash: "h-rec",
      mtime_ms: 2000,
    });
    await act(async () => {
      const opened = await useVaultStore.getState().openMarkdownTargets(
        [
          {
            kind: "vault_note",
            vault_hash: "vh-f2",
            rel_path: "Broken.md",
            fallback_external_id: "fb-broken",
          },
        ],
        { requestId: 909 },
      );
      expect(opened).toHaveLength(1);
    });
    expect(closeExtSpy).toHaveBeenCalledWith("fb-broken");

    // 3. Partial multi-file drop opens valid sibling target even when one target fails
    readNoteSpy.mockRejectedValueOnce(new Error("Missing file"));
    await act(async () => {
      const opened = await useVaultStore.getState().openMarkdownTargets([
        {
          kind: "vault_note",
          vault_hash: "vh-f2",
          rel_path: "Missing.md",
          fallback_external_id: "fb-missing",
        },
        {
          kind: "external_file",
          external_id: "ext-sibling",
          abs_path: "C:/Desktop/Sibling.md",
          file_name: "Sibling.md",
          content: "# Sibling\n",
          hash: "h-sib",
          mtime_ms: 1500,
        },
      ]);
      expect(opened).toHaveLength(1);
      expect(opened[0].externalId).toBe("ext-sibling");
    });
    expect(closeExtSpy).toHaveBeenCalledWith("fb-missing");

    // 4. 1-arg Sidebar openNoteTab and 2-arg expectedVaultHash openNoteTab do NOT coalesce
    readNoteSpy.mockClear();
    let resolve1Arg!: (file: tauriApi.NoteFileContent) => void;
    let resolve2Arg!: (file: tauriApi.NoteFileContent) => void;
    readNoteSpy
      .mockImplementationOnce(
        () =>
          new Promise<tauriApi.NoteFileContent>((resolve) => {
            resolve1Arg = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<tauriApi.NoteFileContent>((resolve) => {
            resolve2Arg = resolve;
          }),
      );

    const p1Arg = useVaultStore.getState().openNoteTab("RaceHash.md");
    const p2Arg = useVaultStore.getState().openNoteTab("RaceHash.md", {
      expectedVaultHash: "vh-f2",
      fallbackExternalId: "fb-rh",
    });
    expect(readNoteSpy).toHaveBeenCalledTimes(2);
    expect(readNoteSpy).toHaveBeenNthCalledWith(1, "RaceHash.md");
    expect(readNoteSpy).toHaveBeenNthCalledWith(2, "RaceHash.md", "vh-f2");

    await act(async () => {
      resolve1Arg({
        rel_path: "RaceHash.md",
        content: "# RH\n",
        hash: "h-rh",
        mtime_ms: 1000,
      });
      resolve2Arg({
        rel_path: "RaceHash.md",
        content: "# RH\n",
        hash: "h-rh",
        mtime_ms: 1000,
      });
      await Promise.all([p1Arg, p2Arg]);
    });

    // 5. openExternalById checks promotedExternalRedirects[file.external_id] for coalesced owner IDs,
    //    and external_file opened while Vault is active triggers reconcileVaultPromotions
    useVaultStore.setState((s) => ({
      promotedExternalRedirects: {
        ...s.promotedExternalRedirects,
        "ext-canonical": {
          vaultGeneration: s.vaultGeneration,
          relPath: "RaceHash.md",
        },
      },
    }));
    vi.spyOn(tauriApi, "readExternalMarkdown").mockResolvedValueOnce({
      external_id: "ext-canonical",
      abs_path: "D:/vault/RaceHash.md",
      file_name: "RaceHash.md",
      content: "# RH\n",
      hash: "h-rh",
      mtime_ms: 1000,
    });
    await act(async () => {
      const redirected = await useVaultStore
        .getState()
        .openExternalById("ext-alias");
      expect(redirected?.sourceKind).toBe("vault");
      expect(redirected?.relPath).toBe("RaceHash.md");
    });

    vi.spyOn(tauriApi, "listVaultPromotionCandidates").mockResolvedValueOnce({
      vault_hash: "vh-f2",
      candidates: [{ external_id: "ext-in-vault", rel_path: "InsideNow.md" }],
    });
    readNoteSpy.mockResolvedValueOnce({
      rel_path: "InsideNow.md",
      content: "# Inside Now\n",
      hash: "h-in",
      mtime_ms: 2000,
    });
    await act(async () => {
      const opened = await useVaultStore.getState().openMarkdownTargets([
        {
          kind: "external_file",
          external_id: "ext-in-vault",
          abs_path: "D:/vault/InsideNow.md",
          file_name: "InsideNow.md",
          content: "# Inside Now\n",
          hash: "h-in",
          mtime_ms: 2000,
        },
      ]);
      expect(opened[0]?.sourceKind).toBe("vault");
      expect(opened[0]?.relPath).toBe("InsideNow.md");
    });
    expect(closeExtSpy).toHaveBeenCalledWith("ext-in-vault");
  });

  it("activateNavEntry supports in_note_ai_chat and anchored note navigation on external:<id> tabs without deleting chat sessions", async () => {
    await act(async () => {
      await useVaultStore.getState().openMarkdownTargets([
        {
          kind: "external_file",
          external_id: "ext-ai-nav",
          abs_path: "C:/Desktop/Discuss.md",
          file_name: "Discuss.md",
          content: "# Discuss\n\nTarget paragraph.\n",
          hash: "h-ai-nav",
          mtime_ms: 1000,
        },
      ]);
    });

    const extTab = useVaultStore.getState().openTabs[0];
    useInNoteAiStore.getState().saveSession({
      chatId: "chat-ext-1",
      relPath: extTab.relPath,
      tabId: extTab.id,
      pane: "primary",
      messages: [
        { id: "m1", role: "user", text: "Explain this", createdAt: 1000 },
      ],
      lastAnchorBlockId: "blk-1",
      updatedAt: 1000,
    });

    const readNoteSpy = vi.spyOn(tauriApi, "readNoteFile");

    act(() => {
      useVaultStore.getState().jumpToNoteAnchorFromDiscuss({
        relPath: extTab.relPath,
        tabId: extTab.id,
        pane: "primary",
        chatId: "chat-ext-1",
        anchorBlockId: "blk-1",
        anchorSnippet: "Target paragraph.",
      });
    });

    // Navigate back to in_note_ai_chat -> must succeed & keep session intact without calling readNoteFile
    await act(async () => {
      expect(await useVaultStore.getState().navigateBack()).toBe(true);
    });
    expect(readNoteSpy).not.toHaveBeenCalled();
    expect(useInNoteAiStore.getState().getSession("chat-ext-1")).toBeTruthy();
    expect(useVaultStore.getState().pendingInNoteChatRestore?.chatId).toBe(
      "chat-ext-1",
    );
    expect(useVaultStore.getState().pendingInNoteChatRestore?.relPath).toBe(
      "external:ext-ai-nav",
    );

    // Navigate forward back to anchored note -> sets pendingAnchorHighlight cleanly
    await act(async () => {
      expect(await useVaultStore.getState().navigateForward()).toBe(true);
    });
    expect(readNoteSpy).not.toHaveBeenCalled();
    expect(useVaultStore.getState().pendingAnchorHighlight?.relPath).toBe(
      "external:ext-ai-nav",
    );
    expect(useVaultStore.getState().pendingAnchorHighlight?.blockId).toBe("blk-1");
  });

  it("flushSaveForWindowClose awaits in-flight KeepMine and Restore writes and focuses splitTabId without duplicating it into activeTabId", async () => {
    await act(async () => {
      await useVaultStore.getState().openMarkdownTargets([
        {
          kind: "external_file",
          external_id: "ext-primary",
          abs_path: "C:/Desktop/Primary.md",
          file_name: "Primary.md",
          content: "# Primary\n",
          hash: "h-p",
          mtime_ms: 1000,
        },
        {
          kind: "external_file",
          external_id: "ext-split-km",
          abs_path: "C:/Desktop/SplitKM.md",
          file_name: "SplitKM.md",
          content: "# Split KM\n",
          hash: "h-skm",
          mtime_ms: 1000,
        },
      ]);
    });

    const [primaryTab, splitTab] = useVaultStore.getState().openTabs;
    act(() => {
      useVaultStore.setState({
        activeTabId: primaryTab.id,
        splitTabId: splitTab.id,
        focusedPane: "primary",
        openTabs: useVaultStore.getState().openTabs.map((t) =>
          t.id === splitTab.id
            ? {
                ...t,
                isDirty: true,
                conflict: {
                  diskContent: "disk",
                  diskHash: "h-disk",
                  diskMtimeMs: 1200,
                  detectedAt: 1200,
                },
              }
            : t,
        ),
      });
    });

    let resolveKeepMine!: (outcome: tauriApi.ExternalWriteOutcome) => void;
    const writeSpy = vi
      .spyOn(tauriApi, "writeExternalMarkdown")
      .mockImplementationOnce(
        () =>
          new Promise<tauriApi.ExternalWriteOutcome>((resolve) => {
            resolveKeepMine = resolve;
          }),
      );

    const keepMineFlight = useVaultStore
      .getState()
      .resolveConflictKeepMine(splitTab.id);

    // Trigger window close while KeepMine is still in flight -> must await KeepMine before returning!
    let closeResolved = false;
    const closeFlight = useVaultStore
      .getState()
      .flushSaveForWindowClose()
      .then((res) => {
        closeResolved = true;
        return res;
      });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(closeResolved).toBe(false);

    let canClose = false;
    await act(async () => {
      resolveKeepMine({ kind: "saved", hash: "h-km-ok", mtime_ms: 2000 });
      await keepMineFlight;
      canClose = await closeFlight;
    });
    expect(canClose).toBe(true);

    // Now test in-flight Restore failing with restore_unavailable -> awaits Restore and focuses split pane cleanly
    act(() => {
      useVaultStore.setState({
        openTabs: useVaultStore.getState().openTabs.map((t) =>
          t.id === splitTab.id ? { ...t, deletedOnDisk: true } : t,
        ),
      });
    });
    let resolveRestore!: (outcome: tauriApi.ExternalWriteOutcome) => void;
    writeSpy.mockImplementationOnce(
      () =>
        new Promise<tauriApi.ExternalWriteOutcome>((resolve) => {
          resolveRestore = resolve;
        }),
    );
    const restoreFlight = useVaultStore.getState().restoreDeletedTab(splitTab.id);
    const closeFlight2 = useVaultStore.getState().flushSaveForWindowClose();

    let canClose2 = true;
    await act(async () => {
      resolveRestore({
        kind: "restore_unavailable",
        reason: "Cannot recreate deleted path.",
      });
      await restoreFlight;
      canClose2 = await closeFlight2;
    });

    expect(canClose2).toBe(false);
    // Split tab focused in split pane WITHOUT duplicating splitTab.id into activeTabId!
    expect(useVaultStore.getState().activeTabId).toBe(primaryTab.id);
    expect(useVaultStore.getState().splitTabId).toBe(splitTab.id);
    expect(useVaultStore.getState().focusedPane).toBe("split");
  });

  it("F-001: reserves conflicted external paths atomically on Vault activation before tree refresh completes and gates Vault opens if candidate discovery fails", async () => {
    await act(async () => {
      await useVaultStore.getState().openMarkdownTargets([
        {
          kind: "external_file",
          external_id: "ext-conflicted",
          abs_path: "D:/vault/Conflict.md",
          file_name: "Conflict.md",
          content: "# Local Draft\n",
          hash: "h-ext-1",
          mtime_ms: 1000,
        },
      ]);
    });

    const extTab = useVaultStore.getState().openTabs[0];
    act(() => {
      useVaultStore.setState({
        openTabs: useVaultStore.getState().openTabs.map((t) =>
          t.id === extTab.id
            ? {
                ...t,
                isDirty: true,
                conflict: {
                  diskContent: "# Disk Version\n",
                  diskHash: "h-disk",
                  diskMtimeMs: 1500,
                  detectedAt: 1500,
                },
              }
            : t,
        ),
      });
    });

    vi.spyOn(tauriApi, "openVault").mockResolvedValueOnce({
      root_path: "D:/vault",
      vault_hash: "vh-atomic",
      app_data_dir: "D:/appdata/vh-atomic",
    });
    const listPromoSpy = vi
      .spyOn(tauriApi, "listVaultPromotionCandidates")
      .mockResolvedValueOnce({
        vault_hash: "vh-atomic",
        candidates: [{ external_id: "ext-conflicted", rel_path: "Conflict.md" }],
      });

    // Hold listVaultTree pending so we can race openNoteTab right after vaultPath is published
    let resolveTree!: (nodes: tauriApi.VaultTreeNode[]) => void;
    vi.spyOn(tauriApi, "listVaultTree").mockImplementationOnce(
      () =>
        new Promise<tauriApi.VaultTreeNode[]>((resolve) => {
          resolveTree = resolve;
        }),
    );
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    const readNoteSpy = vi.spyOn(tauriApi, "readNoteFile").mockResolvedValue({
      rel_path: "Conflict.md",
      content: "# Duplicate Read\n",
      hash: "h-dup",
      mtime_ms: 2000,
    });

    const openVaultFlight = useVaultStore.getState().openVault("D:/vault");

    // Wait for vaultPath to publish while listVaultTree is still unresolved
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(useVaultStore.getState().vaultPath).toBe("D:/vault");
    expect(useVaultStore.getState().vaultHash).toBe("vh-atomic");
    expect(useVaultStore.getState().externalOwnershipVerified).toBe(true);
    expect(useVaultStore.getState().blockedVaultPaths["conflict.md"]).toBe(
      "ext-conflicted",
    );

    // Racing openNoteTab("Conflict.md") before tree/reconcile finishes MUST focus ext-conflicted and skip readNoteFile
    await act(async () => {
      const racedOpened = await useVaultStore.getState().openNoteTab("Conflict.md");
      expect(racedOpened?.id).toBe(extTab.id);
      expect(racedOpened?.sourceKind).toBe("external");
    });
    expect(readNoteSpy).not.toHaveBeenCalled();

    await act(async () => {
      resolveTree([
        {
          rel_path: "Conflict.md",
          name: "Conflict.md",
          is_dir: false,
          mtime_ms: 2000,
          children: [],
        },
      ]);
      await openVaultFlight;
    });
    expect(readNoteSpy).not.toHaveBeenCalled();
    expect(
      useVaultStore.getState().openTabs.filter((t) => !t.externalId),
    ).toHaveLength(0);

    // Now simulate discovery failure (stale hash / IPC failure) -> blocks Vault note commit cleanly
    vi.spyOn(tauriApi, "openVault").mockResolvedValueOnce({
      root_path: "D:/vault-2",
      vault_hash: "vh-fail",
      app_data_dir: "D:/appdata/vh-fail",
    });
    listPromoSpy.mockResolvedValue({
      vault_hash: "vh-stale-wrong",
      candidates: [],
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault-2");
    });
    expect(useVaultStore.getState().externalOwnershipVerified).toBe(false);

    let blockedCommit: unknown = "unset";
    await act(async () => {
      blockedCommit = await useVaultStore.getState().openNoteTab("Conflict.md");
    });
    expect(blockedCommit).toBeNull();
    expect(readNoteSpy).not.toHaveBeenCalled();
    expect(useEditorStore.getState().statusToast?.kind).toBe("error");
    expect(useEditorStore.getState().statusToast?.message).toContain(
      "Conflict.md",
    );
  });

  it("F-002: single-file OS vault_note open in single-page mode preserves conflicted foreground tab without evicting, replaces clean foreground tab, and keeps fallbackExternalId on deferred failure", async () => {
    useEditorStore.setState({ tabsEnabled: false });
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-sp-os",
      app_data_dir: "D:/appdata/vh-sp-os",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    const closeExtSpy = vi
      .spyOn(tauriApi, "closeExternalMarkdown")
      .mockResolvedValue();
    const readNoteSpy = vi
      .spyOn(tauriApi, "readNoteFile")
      .mockImplementation(async (relPath) => ({
        rel_path: relPath,
        content: `# ${relPath}\n`,
        hash: `h-${relPath}`,
        mtime_ms: 1000,
      }));

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("Blocked.md");
    });

    const blockedTab = useVaultStore.getState().openTabs[0];
    act(() => {
      useVaultStore.setState({
        openTabs: [
          {
            ...blockedTab,
            content: "# Unsaved Conflicted Draft\n",
            isDirty: true,
            conflict: {
              diskContent: "# Disk\n",
              diskHash: "h-disk",
              diskMtimeMs: 1200,
              detectedAt: 1200,
            },
          },
        ],
      });
    });

    // 1. Single-file OS vault_note open keeps Blocked.md intact AND opens Target.md cleanly
    await act(async () => {
      const opened = await useVaultStore.getState().openMarkdownTargets(
        [
          {
            kind: "vault_note",
            vault_hash: "vh-sp-os",
            rel_path: "Target.md",
            fallback_external_id: "fb-target",
          },
        ],
        { requestId: 401 },
      );
      expect(opened).toHaveLength(1);
      expect(opened[0].relPath).toBe("Target.md");
    });
    expect(useVaultStore.getState().openTabs.map((t) => t.relPath)).toEqual([
      "Blocked.md",
      "Target.md",
    ]);
    expect(useVaultStore.getState().openTabs[0].content).toBe(
      "# Unsaved Conflicted Draft\n",
    );
    expect(useVaultStore.getState().openTabs[0].conflict).not.toBeNull();
    expect(useVaultStore.getState().activeTabId).toBe(
      useVaultStore.getState().openTabs[1].id,
    );
    expect(closeExtSpy).toHaveBeenCalledWith("fb-target");

    // 2. When foreground tab (Target.md) is clean, single-file OS open keeps normal single-page replacement
    closeExtSpy.mockClear();
    await act(async () => {
      await useVaultStore.getState().openMarkdownTargets(
        [
          {
            kind: "vault_note",
            vault_hash: "vh-sp-os",
            rel_path: "CleanNext.md",
            fallback_external_id: "fb-next",
          },
        ],
        { requestId: 402 },
      );
    });
    expect(useVaultStore.getState().openTabs.map((t) => t.relPath)).toEqual([
      "Blocked.md",
      "CleanNext.md",
    ]);
    expect(closeExtSpy).toHaveBeenCalledWith("fb-next");

    // 3. When open is deferred/blocked (e.g. unverified external ownership fails), do NOT revoke fallbackExternalId and reject so App does not ack
    closeExtSpy.mockClear();
    readNoteSpy.mockClear();
    vi.spyOn(tauriApi, "listVaultPromotionCandidates").mockRejectedValueOnce(
      new Error("discovery offline"),
    );
    act(() => {
      useVaultStore.setState((s) => ({
        externalOwnershipVerified: false,
        openTabs: [
          ...s.openTabs,
          {
            id: "tab-ext-guard",
            sourceKind: "external",
            externalId: "ext-guard",
            externalPath: "C:/Other.md",
            relPath: "external:ext-guard",
            title: "Other",
            icon: null,
            cover: null,
            fullWidth: false,
            content: "# Other\n",
            savedContent: "# Other\n",
            diskHash: "h-o",
            diskMtimeMs: 1000,
            isDirty: false,
            isSaving: false,
            lastSavedAt: null,
            saveError: null,
            conflict: null,
            deletedOnDisk: false,
            contentRevision: 0,
          },
        ],
      }));
    });

    await act(async () => {
      await expect(
        useVaultStore.getState().openMarkdownTargets(
          [
            {
              kind: "vault_note",
              vault_hash: "vh-sp-os",
              rel_path: "Deferred.md",
              fallback_external_id: "fb-keep-alive",
            },
          ],
          { requestId: 403 },
        ),
      ).rejects.toThrow("Deferred.md");
    });
    expect(closeExtSpy).not.toHaveBeenCalledWith("fb-keep-alive");
  });

  it("F-003: reloadTabFromDisk skips overwrite and preserves newer draft & conflict recovery when user types mid-flight (external and Vault)", async () => {
    // 1. External branch
    await act(async () => {
      await useVaultStore.getState().openMarkdownTargets([
        {
          kind: "external_file",
          external_id: "ext-reload-race",
          abs_path: "C:/Desktop/Race.md",
          file_name: "Race.md",
          content: "# Initial\n",
          hash: "h-init",
          mtime_ms: 1000,
        },
      ]);
    });
    const extTab = useVaultStore.getState().openTabs[0];
    act(() => {
      useVaultStore.setState({
        openTabs: [
          {
            ...extTab,
            content: "# Local v1\n",
            isDirty: true,
            contentRevision: 1,
            conflict: {
              diskContent: "# Disk v1\n",
              diskHash: "h-d1",
              diskMtimeMs: 1500,
              detectedAt: 1500,
            },
          },
        ],
      });
    });

    let resolveExtRead!: (file: tauriApi.ExternalMarkdownFile) => void;
    vi.spyOn(tauriApi, "readExternalMarkdown").mockImplementationOnce(
      () =>
        new Promise<tauriApi.ExternalMarkdownFile>((resolve) => {
          resolveExtRead = resolve;
        }),
    );

    const extReloadPromise = useVaultStore.getState().reloadTabFromDisk(extTab.id);

    // User edits while external disk read is in flight
    act(() => {
      useVaultStore.getState().markTabDirty(extTab.id, "# Newer External Draft\n");
    });

    await act(async () => {
      resolveExtRead({
        external_id: "ext-reload-race",
        abs_path: "C:/Desktop/Race.md",
        file_name: "Race.md",
        content: "# Disk v2\n",
        hash: "h-d2",
        mtime_ms: 2500,
      });
      await extReloadPromise;
    });

    const extAfter = useVaultStore.getState().openTabs[0];
    expect(extAfter.content).toBe("# Newer External Draft\n");
    expect(extAfter.isDirty).toBe(true);
    expect(extAfter.conflict?.diskContent).toBe("# Disk v2\n");
    expect(extAfter.conflict?.diskHash).toBe("h-d2");
    expect(useEditorStore.getState().statusToast?.message).toBe(
      "Reload skipped because you edited the file.",
    );

    // 2. Vault branch
    useEditorStore.getState().clearToast();
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-reload-race",
      app_data_dir: "D:/appdata/vh-reload-race",
    });
    vi.spyOn(tauriApi, "listVaultPromotionCandidates").mockResolvedValue({
      vault_hash: "vh-reload-race",
      candidates: [],
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "saveNoteVersion").mockResolvedValue(null);
    const readNoteSpy = vi
      .spyOn(tauriApi, "readNoteFile")
      .mockResolvedValueOnce({
        rel_path: "VaultRace.md",
        content: "# Vault Init\n",
        hash: "h-v0",
        mtime_ms: 1000,
      });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("VaultRace.md");
    });

    const vaultTab = useVaultStore
      .getState()
      .openTabs.find((t) => t.relPath === "VaultRace.md")!;
    act(() => {
      useVaultStore.setState({
        openTabs: useVaultStore.getState().openTabs.map((t) =>
          t.id === vaultTab.id
            ? {
                ...t,
                content: "# Vault Draft v1\n",
                isDirty: true,
                contentRevision: 1,
                conflict: {
                  diskContent: "# Vault Disk v1\n",
                  diskHash: "h-vd1",
                  diskMtimeMs: 1500,
                  detectedAt: 1500,
                },
              }
            : t,
        ),
      });
    });

    let resolveVaultRead!: (file: tauriApi.NoteFileContent) => void;
    readNoteSpy.mockImplementationOnce(
      () =>
        new Promise<tauriApi.NoteFileContent>((resolve) => {
          resolveVaultRead = resolve;
        }),
    );

    const vaultReloadPromise = useVaultStore
      .getState()
      .reloadTabFromDisk(vaultTab.id);

    await act(async () => {
      await Promise.resolve();
      useVaultStore.getState().markTabDirty(vaultTab.id, "# Newer Vault Draft\n");
    });

    await act(async () => {
      resolveVaultRead({
        rel_path: "VaultRace.md",
        content: "# Vault Disk v2\n",
        hash: "h-vd2",
        mtime_ms: 3000,
      });
      await vaultReloadPromise;
    });

    const vaultAfter = useVaultStore
      .getState()
      .openTabs.find((t) => t.id === vaultTab.id)!;
    expect(vaultAfter.content).toBe("# Newer Vault Draft\n");
    expect(vaultAfter.isDirty).toBe(true);
    expect(vaultAfter.conflict?.diskContent).toBe("# Vault Disk v2\n");
    expect(vaultAfter.conflict?.diskHash).toBe("h-vd2");
    expect(useEditorStore.getState().statusToast?.message).toBe(
      "Reload skipped because you edited the file.",
    );
  });

  it("F-004 & external_focus: concurrent duplicate openMarkdownTargets shares in-flight promise (both reject on failure) and external_focus focuses live tab without rereading disk", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-inflight",
      app_data_dir: "D:/appdata/vh-inflight",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "closeExternalMarkdown").mockResolvedValue();

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
    });

    // 1. Concurrent duplicate requestId shares in-flight promise and BOTH reject on failure
    let rejectRead!: (err: Error) => void;
    const readNoteSpy = vi
      .spyOn(tauriApi, "readNoteFile")
      .mockImplementationOnce(
        () =>
          new Promise<tauriApi.NoteFileContent>((_, reject) => {
            rejectRead = reject;
          }),
      );

    const targets: tauriApi.MarkdownOpenTarget[] = [
      {
        kind: "vault_note",
        vault_hash: "vh-inflight",
        rel_path: "Flaky.md",
        fallback_external_id: "fb-flaky",
      },
    ];

    const call1 = useVaultStore
      .getState()
      .openMarkdownTargets(targets, { requestId: 777 });
    const call2 = useVaultStore
      .getState()
      .openMarkdownTargets(targets, { requestId: 777 });

    expect(readNoteSpy).toHaveBeenCalledTimes(1);

    let err1: unknown = null;
    let err2: unknown = null;
    await act(async () => {
      rejectRead(new Error("Transient disk error"));
      await Promise.all([
        call1.catch((e) => {
          err1 = e;
        }),
        call2.catch((e) => {
          err2 = e;
        }),
      ]);
    });
    expect((err1 as Error)?.message).toContain("Transient disk error");
    expect((err2 as Error)?.message).toContain("Transient disk error");

    // Replay after rejection is still eligible and succeeds cleanly
    readNoteSpy.mockResolvedValueOnce({
      rel_path: "Flaky.md",
      content: "# Recovered\n",
      hash: "h-rec",
      mtime_ms: 2000,
    });
    await act(async () => {
      const retryOpened = await useVaultStore
        .getState()
        .openMarkdownTargets(targets, { requestId: 777 });
      expect(retryOpened).toHaveLength(1);
      expect(retryOpened[0].relPath).toBe("Flaky.md");
    });

    // 2. external_focus focuses live external tab WITHOUT calling readExternalMarkdown
    vi.spyOn(tauriApi, "listVaultPromotionCandidates").mockResolvedValue({
      vault_hash: "vh-inflight",
      candidates: [],
    });
    await act(async () => {
      await useVaultStore.getState().openMarkdownTargets([
        {
          kind: "external_file",
          external_id: "ext-live-focus",
          abs_path: "C:/Desktop/Live.md",
          file_name: "Live.md",
          content: "# Live Tab\n",
          hash: "h-live",
          mtime_ms: 1000,
        },
      ]);
      await useVaultStore.getState().openNoteTab("Flaky.md");
    });

    const liveExtTab = useVaultStore
      .getState()
      .openTabs.find((t) => t.externalId === "ext-live-focus")!;
    expect(useVaultStore.getState().activeTabId).not.toBe(liveExtTab.id);

    const readExtSpy = vi.spyOn(tauriApi, "readExternalMarkdown");
    await act(async () => {
      const focused = await useVaultStore.getState().openMarkdownTargets([
        { kind: "external_focus", external_id: "ext-live-focus" },
      ]);
      expect(focused).toHaveLength(1);
      expect(focused[0].id).toBe(liveExtTab.id);
    });
    expect(readExtSpy).not.toHaveBeenCalled();
    expect(useVaultStore.getState().activeTabId).toBe(liveExtTab.id);
  });

  it("F-005: freezes outgoing Vault tab edits during openVault transition while keeping external tabs editable and restoring editing on abort", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValueOnce({
      root_path: "D:/vault-1",
      vault_hash: "vh-t1",
      app_data_dir: "D:/appdata/vh-t1",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "listVaultPromotionCandidates").mockResolvedValue({
      vault_hash: "vh-t1",
      candidates: [],
    });
    vi.spyOn(tauriApi, "readNoteFile").mockResolvedValue({
      rel_path: "Outgoing.md",
      content: "# Initial Outgoing\n",
      hash: "h-out-1",
      mtime_ms: 1000,
    });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault-1");
      await useVaultStore.getState().openNoteTab("Outgoing.md");
      await useVaultStore.getState().openMarkdownTargets([
        {
          kind: "external_file",
          external_id: "ext-alive",
          abs_path: "C:/Desktop/Alive.md",
          file_name: "Alive.md",
          content: "# Alive\n",
          hash: "h-alive",
          mtime_ms: 1000,
        },
      ]);
    });

    const vaultTab = useVaultStore
      .getState()
      .openTabs.find((t) => t.relPath === "Outgoing.md")!;
    const extTab = useVaultStore
      .getState()
      .openTabs.find((t) => t.externalId === "ext-alive")!;

    act(() => {
      useVaultStore.getState().markTabDirty(vaultTab.id, "# Edited Before Switch\n");
    });

    let rejectWrite!: (err: Error) => void;
    vi.spyOn(tauriApi, "writeNoteFile").mockImplementationOnce(
      () =>
        new Promise<tauriApi.WriteReceipt>((_, reject) => {
          rejectWrite = reject;
        }),
    );

    const switchFlight = useVaultStore.getState().openVault("D:/vault-2");

    // During transition flush: vaultTransitioning is true -> Vault edits ignored, external edits allowed
    expect(useVaultStore.getState().vaultTransitioning).toBe(true);
    act(() => {
      useVaultStore.getState().markTabDirty(vaultTab.id, "# Late Frozen Keystroke\n");
      useVaultStore.getState().markTabDirty(extTab.id, "# External Still Editable\n");
    });

    expect(
      useVaultStore.getState().openTabs.find((t) => t.id === vaultTab.id)?.content,
    ).toBe("# Edited Before Switch\n");
    expect(
      useVaultStore.getState().openTabs.find((t) => t.id === extTab.id)?.content,
    ).toBe("# External Still Editable\n");

    // Abort switch via flush failure -> vaultTransitioning resets to false and Vault editing resumes
    await act(async () => {
      rejectWrite(new Error("Disk full"));
      await expect(switchFlight).rejects.toThrow("Save or resolve open note issues");
    });

    expect(useVaultStore.getState().vaultTransitioning).toBe(false);
    act(() => {
      useVaultStore.getState().markTabDirty(vaultTab.id, "# Restored Editing\n");
    });
    expect(
      useVaultStore.getState().openTabs.find((t) => t.id === vaultTab.id)?.content,
    ).toBe("# Restored Editing\n");
  });

  it("Round 2 Batch 1 F-007: replays of a settled standalone-only envelope (vaultPath === null) return [] and never steal focus", async () => {
    expect(useVaultStore.getState().vaultPath).toBeNull();

    const firstTarget: tauriApi.MarkdownOpenTarget[] = [
      {
        kind: "external_file",
        external_id: "ext-solo-1",
        abs_path: "C:/Desktop/Solo1.md",
        file_name: "Solo1.md",
        content: "# Solo 1\n",
        hash: "h-solo-1",
        mtime_ms: 1000,
      },
    ];

    let tab1Id = "";
    let tab2Id = "";
    await act(async () => {
      const opened1 = await useVaultStore
        .getState()
        .openMarkdownTargets(firstTarget, { requestId: 601 });
      expect(opened1).toHaveLength(1);
      tab1Id = opened1[0].id;

      const opened2 = await useVaultStore.getState().openMarkdownTargets(
        [
          {
            kind: "external_file",
            external_id: "ext-solo-2",
            abs_path: "C:/Desktop/Solo2.md",
            file_name: "Solo2.md",
            content: "# Solo 2\n",
            hash: "h-solo-2",
            mtime_ms: 1100,
          },
        ],
        { requestId: 602 },
      );
      expect(opened2).toHaveLength(1);
      tab2Id = opened2[0].id;
    });

    expect(useVaultStore.getState().activeTabId).toBe(tab2Id);
    expect(tab2Id).not.toBe(tab1Id);

    // Replaying requestId=601 after it settled MUST return [] and leave focus on tab2
    await act(async () => {
      const replayed = await useVaultStore
        .getState()
        .openMarkdownTargets(firstTarget, { requestId: 601 });
      expect(replayed).toEqual([]);
    });
    expect(useVaultStore.getState().activeTabId).toBe(tab2Id);
    expect(useVaultStore.getState().openTabs).toHaveLength(2);
  });

  it("Round 2 Batch 3 F-001: resolves late external_file ownership before publishing, focuses existing Vault tab without duplicate external tab, and blocks publication when discovery fails", async () => {
    const clearCacheSpy = vi.spyOn(editorExtensions, "clearExternalMediaCache");
    const closeExtSpy = vi
      .spyOn(tauriApi, "closeExternalMarkdown")
      .mockResolvedValue();
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault-late",
      vault_hash: "vh-late",
      app_data_dir: "D:/appdata/vh-late",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    const listPromoSpy = vi
      .spyOn(tauriApi, "listVaultPromotionCandidates")
      .mockResolvedValue({
        vault_hash: "vh-late",
        candidates: [],
      });
    vi.spyOn(tauriApi, "readNoteFile").mockImplementation(async (relPath) => ({
      rel_path: relPath,
      content: `# ${relPath}\n`,
      hash: `h-${relPath}`,
      mtime_ms: 1000,
    }));

    useEditorStore.setState({ tabsEnabled: true });
    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault-late");
      await useVaultStore.getState().openNoteTab("AlreadyOpen.md");
      await useVaultStore.getState().openNoteTab("OtherNote.md");
    });

    const alreadyOpenTab = useVaultStore
      .getState()
      .openTabs.find((t) => t.relPath === "AlreadyOpen.md")!;
    const otherTab = useVaultStore
      .getState()
      .openTabs.find((t) => t.relPath === "OtherNote.md")!;
    expect(useVaultStore.getState().activeTabId).toBe(otherTab.id);

    // Track every state transition to guarantee zero transient duplicate external tab is ever inserted
    let everSawExternalTab = false;
    const unsub = useVaultStore.subscribe((state) => {
      if (state.openTabs.some((t) => t.sourceKind === "external")) {
        everSawExternalTab = true;
      }
    });

    try {
      // 1. Late external_file matching an already-open Vault tab focuses it, records redirect, and revokes grant
      listPromoSpy.mockResolvedValueOnce({
        vault_hash: "vh-late",
        candidates: [
          { external_id: "ext-late-dup", rel_path: "alreadyopen.md" },
        ],
      });

      await act(async () => {
        const opened = await useVaultStore.getState().openMarkdownTargets([
          {
            kind: "external_file",
            external_id: "ext-late-dup",
            abs_path: "D:/vault-late/AlreadyOpen.md",
            file_name: "AlreadyOpen.md",
            content: "# AlreadyOpen.md\n",
            hash: "h-AlreadyOpen.md",
            mtime_ms: 1000,
          },
        ]);
        expect(opened).toHaveLength(1);
        expect(opened[0].id).toBe(alreadyOpenTab.id);
        expect(opened[0].sourceKind).toBe("vault");
      });

      expect(everSawExternalTab).toBe(false);
      expect(useVaultStore.getState().activeTabId).toBe(alreadyOpenTab.id);
      expect(useVaultStore.getState().openTabs).toHaveLength(2);
      expect(
        useVaultStore.getState().promotedExternalRedirects["ext-late-dup"],
      ).toEqual({
        vaultGeneration: useVaultStore.getState().vaultGeneration,
        relPath: "AlreadyOpen.md",
      });
      expect(clearCacheSpy).toHaveBeenCalledWith("ext-late-dup");
      expect(closeExtSpy).toHaveBeenCalledWith("ext-late-dup");

      // 2. Discovery error refuses to publish a second writable standalone tab
      listPromoSpy.mockRejectedValueOnce(new Error("promotion IPC failed"));
      await act(async () => {
        await expect(
          useVaultStore.getState().openMarkdownTargets([
            {
              kind: "external_file",
              external_id: "ext-disc-err",
              abs_path: "D:/vault-late/AlreadyOpen.md",
              file_name: "AlreadyOpen.md",
              content: "# Duplicate\n",
              hash: "h-dup",
              mtime_ms: 1000,
            },
          ]),
        ).rejects.toThrow("unable to verify Vault ownership");
      });
      expect(everSawExternalTab).toBe(false);
      expect(useVaultStore.getState().openTabs).toHaveLength(2);

      // 3. Mismatched vault_hash while active Vault hasn't changed refuses to publish standalone tab
      listPromoSpy.mockResolvedValueOnce({
        vault_hash: "vh-wrong-vault",
        candidates: [],
      });
      await act(async () => {
        await expect(
          useVaultStore.getState().openMarkdownTargets([
            {
              kind: "external_file",
              external_id: "ext-disc-mismatch",
              abs_path: "D:/vault-late/AlreadyOpen.md",
              file_name: "AlreadyOpen.md",
              content: "# Duplicate\n",
              hash: "h-dup-2",
              mtime_ms: 1000,
            },
          ]),
        ).rejects.toThrow("unable to verify Vault ownership");
      });
      expect(everSawExternalTab).toBe(false);
      expect(useVaultStore.getState().openTabs).toHaveLength(2);

      // 4. openExternalById also refuses to publish standalone tab when candidate discovery fails
      vi.spyOn(tauriApi, "readExternalMarkdown").mockResolvedValueOnce({
        external_id: "ext-byid-fail",
        abs_path: "D:/vault-late/AlreadyOpen.md",
        file_name: "AlreadyOpen.md",
        content: "# ById Duplicate\n",
        hash: "h-byid",
        mtime_ms: 1000,
      });
      listPromoSpy.mockRejectedValueOnce(new Error("promotion IPC failed"));
      await act(async () => {
        const res = await useVaultStore
          .getState()
          .openExternalById("ext-byid-fail");
        expect(res).toBeNull();
      });
      expect(everSawExternalTab).toBe(false);
      expect(useVaultStore.getState().openTabs).toHaveLength(2);
    } finally {
      unsub();
    }
  });

  it("Round 2 Batch 3 F-004: tracks per-target completion for multi-file OS requestId=77, preserves fallback on error, and skips completed target on replay after Vault switch", async () => {
    const closeExtSpy = vi
      .spyOn(tauriApi, "closeExternalMarkdown")
      .mockResolvedValue();
    vi.spyOn(tauriApi, "openVault").mockResolvedValueOnce({
      root_path: "D:/vault-1",
      vault_hash: "vh-multi-1",
      app_data_dir: "D:/appdata/vh-multi-1",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    const listPromoSpy = vi
      .spyOn(tauriApi, "listVaultPromotionCandidates")
      .mockResolvedValue({
        vault_hash: "vh-multi-1",
        candidates: [],
      });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault-1");
    });

    const readNoteSpy = vi
      .spyOn(tauriApi, "readNoteFile")
      .mockResolvedValueOnce({
        rel_path: "One.md",
        content: "# One\n",
        hash: "h-one",
        mtime_ms: 1000,
      })
      .mockRejectedValueOnce(new Error("Transient EBUSY on Two.md"));

    const targets: tauriApi.MarkdownOpenTarget[] = [
      {
        kind: "vault_note",
        vault_hash: "vh-multi-1",
        rel_path: "One.md",
        fallback_external_id: "fb-one-77",
      },
      {
        kind: "vault_note",
        vault_hash: "vh-multi-1",
        rel_path: "Two.md",
        fallback_external_id: "fb-two-77",
      },
    ];

    // Attempt 1: Target #1 opens (revoking fb-one-77), Target #2 fails transiently (preserving fb-two-77), and envelope rejects
    await act(async () => {
      await expect(
        useVaultStore
          .getState()
          .openMarkdownTargets(targets, { requestId: 77 }),
      ).rejects.toThrow("Transient EBUSY on Two.md");
    });
    expect(
      useVaultStore.getState().openTabs.some((t) => t.relPath === "One.md"),
    ).toBe(true);
    expect(closeExtSpy).toHaveBeenCalledWith("fb-one-77");
    expect(closeExtSpy).not.toHaveBeenCalledWith("fb-two-77");

    // Switch Vaults to Vault 2
    vi.spyOn(tauriApi, "openVault").mockResolvedValueOnce({
      root_path: "D:/vault-2",
      vault_hash: "vh-multi-2",
      app_data_dir: "D:/appdata/vh-multi-2",
    });
    listPromoSpy.mockResolvedValue({
      vault_hash: "vh-multi-2",
      candidates: [],
    });
    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault-2");
    });

    readNoteSpy.mockClear();
    const readExtSpy = vi
      .spyOn(tauriApi, "readExternalMarkdown")
      .mockResolvedValueOnce({
        external_id: "fb-two-77",
        abs_path: "D:/vault-1/Two.md",
        file_name: "Two.md",
        content: "# Two Preserved Fallback\n",
        hash: "h-two-fb",
        mtime_ms: 1500,
      });

    // Replay requestId=77 -> skips completed Target #1 and opens Target #2 via its preserved fallback!
    await act(async () => {
      const replayed = await useVaultStore
        .getState()
        .openMarkdownTargets(targets, { requestId: 77 });
      expect(replayed).toHaveLength(1);
      expect(replayed[0].sourceKind).toBe("external");
      expect(replayed[0].externalId).toBe("fb-two-77");
    });
    expect(readNoteSpy).not.toHaveBeenCalled();
    expect(readExtSpy).toHaveBeenCalledTimes(1);
    expect(readExtSpy).toHaveBeenCalledWith("fb-two-77");

    // A subsequent replay of requestId=77 now returns [] cleanly
    await act(async () => {
      const thirdReplay = await useVaultStore
        .getState()
        .openMarkdownTargets(targets, { requestId: 77 });
      expect(thirdReplay).toEqual([]);
    });
  });
});
