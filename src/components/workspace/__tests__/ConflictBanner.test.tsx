import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as tauriApi from "../../../lib/tauri";
import { useVaultStore } from "../../../stores/vaultStore";
import { ConflictBanner } from "../ConflictBanner";

describe("ConflictBanner", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useVaultStore.getState().resetStore?.();
  });

  it("test_conflict_banner_preserves_dirty_buffer_on_external_edit", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-cb",
      app_data_dir: "D:/appdata/vh-cb",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile")
      .mockResolvedValueOnce({
        rel_path: "notes/spec.md",
        content: "base draft",
        hash: "hash-base",
        mtime_ms: 1000,
      })
      .mockResolvedValueOnce({
        rel_path: "notes/spec.md",
        content: "disk draft",
        hash: "hash-disk",
        mtime_ms: 2000,
      });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("notes/spec.md");
    });

    const tabId = useVaultStore.getState().activeTabId!;
    act(() => {
      useVaultStore.getState().markTabDirty(tabId, "local draft");
    });

    await act(async () => {
      await useVaultStore.getState().handleExternalFsEvent({
        kind: "modified",
        rel_path: "notes/spec.md",
        hash: "hash-disk",
      });
    });

    const tab = useVaultStore.getState().openTabs[0];
    expect(tab.content).toBe("local draft");
    expect(tab.conflict).not.toBeNull();

    const onReload = vi.fn(() => {
      void useVaultStore.getState().reloadTabFromDisk(tab.id);
    });
    const onKeepMine = vi.fn(() => {
      void useVaultStore.getState().resolveConflictKeepMine(tab.id);
    });

    render(
      <ConflictBanner
        relPath={tab.relPath}
        localContent={tab.content}
        conflict={tab.conflict!}
        onReload={onReload}
        onKeepMine={onKeepMine}
      />,
    );

    const reloadBtn = screen.getByRole("button", { name: "Reload" });
    const keepMineBtn = screen.getByRole("button", { name: "Keep Mine" });
    const viewDiffBtn = screen.getByRole("button", { name: "View Diff" });

    expect(reloadBtn).toBeTruthy();
    expect(keepMineBtn).toBeTruthy();
    expect(viewDiffBtn).toBeTruthy();

    // Open Diff view and verify both disk and local lines appear
    fireEvent.click(viewDiffBtn);
    expect(screen.getByText(/disk draft/)).toBeTruthy();
    expect(screen.getByText(/local draft/)).toBeTruthy();

    fireEvent.click(keepMineBtn);
    expect(onKeepMine).toHaveBeenCalledTimes(1);
    expect(useVaultStore.getState().openTabs[0].content).toBe("local draft");

    fireEvent.click(reloadBtn);
    expect(onReload).toHaveBeenCalledTimes(1);
  });
});
