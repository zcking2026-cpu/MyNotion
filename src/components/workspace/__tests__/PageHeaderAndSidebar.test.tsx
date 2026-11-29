import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as tauriApi from "../../../lib/tauri";
import { useEditorStore } from "../../../stores/editorStore";
import { useVaultStore } from "../../../stores/vaultStore";
import {
  PageHeader,
  resolveCoverStyle,
  sanitizeCoverGradient,
  validateCoverInput,
} from "../PageHeader";
import { Sidebar } from "../Sidebar";

describe("PageHeader cover sanitization & Sidebar drag/rename safety", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useVaultStore.getState().resetStore?.();
    useEditorStore.getState().clearToast();
  });

  it("test_cover_sanitization_blocks_css_url_injection_and_unsafe_schemes", () => {
    expect(
      sanitizeCoverGradient(
        "linear-gradient(red, red), url(https://attacker.example/leak)",
      ),
    ).toBeNull();
    expect(
      sanitizeCoverGradient("linear-gradient(red, expression(alert(1)))"),
    ).toBeNull();
    expect(
      sanitizeCoverGradient("linear-gradient(135deg, #2563eb 0%, #06b6d4 100%)"),
    ).toBe("linear-gradient(135deg, #2563eb 0%, #06b6d4 100%)");

    expect(
      resolveCoverStyle(
        "linear-gradient(red, red), url(https://attacker.example/leak)",
        "D:/vault",
        "note.md",
      ),
    ).toEqual({ kind: "invalid" });

    expect(
      tauriApi.resolveVaultAssetSrc("D:/vault", "note.md", "javascript:alert(1)"),
    ).toBe("");
    expect(
      tauriApi.resolveVaultAssetSrc("D:/vault", "note.md", "data:text/html,<script>"),
    ).toBe("");
    expect(
      tauriApi.resolveVaultAssetSrc(
        "D:/vault",
        "note.md",
        "data:image/svg+xml,<svg/>",
      ),
    ).toBe("");
    expect(
      tauriApi.resolveVaultAssetSrc("D:/vault", "note.md", "file:///etc/passwd"),
    ).toBe("");
    expect(
      tauriApi.resolveVaultAssetSrc("D:/vault", "note.md", "asset://evil"),
    ).toBe("");
    expect(
      tauriApi.resolveVaultAssetSrc("D:/vault", "notes/a.md", "../../escape.png"),
    ).toBe("");

    expect(
      tauriApi.resolveVaultAssetSrc("D:/vault", "notes/a.md", "../assets/pic.png"),
    ).toBe("assets/pic.png");
    expect(
      tauriApi.resolveVaultAssetSrc(
        "D:/vault",
        "notes/a.md",
        "https://example.com/banner.png",
      ),
    ).toBe("https://example.com/banner.png");

    // PageHeader blocks injected gradient cover in Frontmatter & invalid URL input
    const injectedTab = {
      id: "tab-sec",
      relPath: "notes/sec.md",
      title: "Security",
      icon: null,
      cover: "linear-gradient(red, red), url(https://attacker.example/leak)",
      fullWidth: false,
      content:
        '---\ntitle: Security\ncover: "linear-gradient(red, red), url(https://attacker.example/leak)"\n---\n\nBody\n',
      savedContent: "",
      diskHash: "h-1",
      diskMtimeMs: 1000,
      isDirty: false,
      isSaving: false,
      lastSavedAt: null,
      saveError: null,
      conflict: null,
      deletedOnDisk: false,
    };

    render(<PageHeader tab={injectedTab} />);
    expect(screen.getByText("Blocked unsafe cover source")).toBeTruthy();

    // Cover URL input rejects javascript: scheme without mutating Frontmatter
    const coverValidation = validateCoverInput("javascript:alert(1)", "notes/sec.md");
    expect(coverValidation.valid).toBe(false);

    fireEvent.click(screen.getAllByText("Change cover")[0]);
    const urlInput = screen.getByLabelText("Cover image URL");
    fireEvent.change(urlInput, { target: { value: "data:image/svg+xml,<svg/>" } });
    fireEvent.submit(urlInput.closest("form")!);
    expect(screen.getByRole("alert").textContent).toContain("Only https://");
  });

  it("test_sidebar_folder_dragover_preserves_highlight_and_rename_error_shows_toast", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-sb",
      app_data_dir: "D:/appdata/vh-sb",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([
      {
        rel_path: "docs",
        name: "docs",
        is_dir: true,
        mtime_ms: 1000,
        children: [],
      },
      {
        rel_path: "alpha.md",
        name: "alpha.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
    ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile").mockResolvedValue({
      rel_path: "alpha.md",
      content: "---\ntitle: Alpha\n---\n\nHi\n",
      hash: "h-1",
      mtime_ms: 1000,
    });
    vi.spyOn(tauriApi, "planMoveNote").mockRejectedValue(
      new Error("AlreadyExists: beta.md"),
    );

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
    });

    const { container } = render(<Sidebar />);
    const folderRow = container.querySelector('[data-folder-rel="docs"]') as HTMLElement;
    expect(folderRow).toBeTruthy();

    fireEvent.dragOver(folderRow, {
      dataTransfer: { types: ["text/mynotion-relpath"] },
    });
    expect(folderRow.getAttribute("data-drag-over")).toBe("true");

    // Rename alpha.md -> beta, causing planMoveNote to fail cleanly with toast
    fireEvent.click(screen.getByRole("button", { name: "Rename alpha.md" }));
    const renameInput = screen.getByLabelText("New file name");
    fireEvent.change(renameInput, { target: { value: "beta" } });
    await act(async () => {
      fireEvent.submit(renameInput.closest("form")!);
    });

    await waitFor(() => {
      expect(useEditorStore.getState().statusToast?.message).toContain(
        "AlreadyExists: beta.md",
      );
    });
  });

  it("test_sidebar_surfaces_errors_for_open_vault_create_starter_and_delete_entry", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-err",
      app_data_dir: "D:/appdata/vh-err",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([
      {
        rel_path: "docs",
        name: "docs",
        is_dir: true,
        mtime_ms: 1000,
        children: [],
      },
      {
        rel_path: "alpha.md",
        name: "alpha.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
    ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
    });
    useVaultStore.setState({
      recentVaults: [
        {
          vault_hash: "vh-bad",
          root_path: "D:/missing-vault",
          display_name: "missing-vault",
          last_opened_at: 999,
        },
      ],
    });

    const openSpy = vi
      .spyOn(tauriApi, "openVault")
      .mockRejectedValue(new Error("Vault root missing"));
    const starterSpy = vi
      .spyOn(tauriApi, "createStarterVault")
      .mockRejectedValue(new Error("Permission denied creating vault"));
    const pickSpy = vi
      .spyOn(tauriApi, "pickVaultFolder")
      .mockResolvedValue("D:/picked-folder");
    vi.spyOn(tauriApi, "deleteVaultEntry").mockRejectedValue(
      new Error("Trash daemon unavailable"),
    );

    render(<Sidebar />);

    // 1. Delete note failure surfaces error toast
    fireEvent.click(screen.getByRole("button", { name: "Delete alpha.md" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Trash" }));
    });
    await waitFor(() => {
      expect(useEditorStore.getState().statusToast).toEqual({
        message: "Trash daemon unavailable",
        kind: "error",
      });
    });

    // 2. Delete folder failure surfaces error toast
    useEditorStore.getState().clearToast();
    fireEvent.click(screen.getByRole("button", { name: "Delete folder docs" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Trash" }));
    });
    await waitFor(() => {
      expect(useEditorStore.getState().statusToast).toEqual({
        message: "Trash daemon unavailable",
        kind: "error",
      });
    });

    // 3. Recent vault switch failure surfaces error toast
    useEditorStore.getState().clearToast();
    const openSwitcher = () =>
      fireEvent.click(screen.getByText("vault").closest("button")!);
    openSwitcher();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "missing-vault" }));
    });
    expect(openSpy).toHaveBeenCalledWith("D:/missing-vault");
    await waitFor(() => {
      expect(useEditorStore.getState().statusToast).toEqual({
        message: "Vault root missing",
        kind: "error",
      });
    });

    // 4. Open Another Folder failure surfaces error toast
    useEditorStore.getState().clearToast();
    openSwitcher();
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Open Another Folder..." }),
      );
    });
    expect(pickSpy).toHaveBeenCalled();
    await waitFor(() => {
      expect(useEditorStore.getState().statusToast).toEqual({
        message: "Vault root missing",
        kind: "error",
      });
    });

    // 5. Create New Vault failure surfaces error toast
    useEditorStore.getState().clearToast();
    openSwitcher();
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Create New Vault..." }),
      );
    });
    expect(starterSpy).toHaveBeenCalledWith("D:/picked-folder");
    await waitFor(() => {
      expect(useEditorStore.getState().statusToast).toEqual({
        message: "Permission denied creating vault",
        kind: "error",
      });
    });
  });
});
