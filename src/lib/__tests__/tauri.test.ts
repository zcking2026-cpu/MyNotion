import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  deleteNoteVersion,
  exportNoteBundle,
  forceCloseWindow,
  getNoteVersion,
  importVaultAssetFromPath,
  listNoteVersions,
  pickExportZipPath,
  pickMediaFile,
  registerWindowCloseFlush,
  resolveSafeUploadVideoExtension,
  restoreNoteVersion,
  saveNoteVersion,
  setVersionRetentionLimit,
  webFetch,
  webSearch,
} from "../tauri";

vi.mock("@tauri-apps/api/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tauri-apps/api/core")>();
  return {
    ...actual,
    invoke: vi.fn(),
  };
});

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
  save: vi.fn(),
}));

describe("Task 1 & 2 Tauri IPC wrappers", () => {
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    vi.clearAllMocks();
  });

  it("degrades safely outside Tauri runtime", async () => {
    expect(await listNoteVersions("notes/a.md")).toEqual([]);
    expect(await getNoteVersion(1)).toBeNull();
    expect(await saveNoteVersion("notes/a.md", "manual", "hi")).toBeNull();
    expect(await deleteNoteVersion(1)).toBeUndefined();
    expect(await setVersionRetentionLimit(2)).toBe(5);
    expect(await setVersionRetentionLimit(999)).toBe(200);
    expect(await pickMediaFile("video")).toBeNull();
    expect(await pickExportZipPath("demo.zip")).toBeNull();
    const exported = await exportNoteBundle("notes/a.md", "markdown_zip", "D:/out.zip");
    expect(exported.format).toBe("markdown_zip");
    expect(exported.dest_path).toBe("D:/out.zip");
    const imported = await importVaultAssetFromPath("notes/a.md", "C:/video.mp4");
    expect(imported.markdown_rel_path).toMatch(/^\.\.\/assets\/.*\.mp4$/);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("invokes Tauri commands with camelCase parameter keys matching Rust commands", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    vi.mocked(invoke).mockResolvedValue(undefined);

    await listNoteVersions("notes/a.md");
    expect(invoke).toHaveBeenLastCalledWith("list_note_versions", {
      relPath: "notes/a.md",
    });

    await getNoteVersion(42);
    expect(invoke).toHaveBeenLastCalledWith("get_note_version", {
      versionId: 42,
    });

    await saveNoteVersion("notes/a.md", "pre_ai");
    expect(invoke).toHaveBeenLastCalledWith("save_note_version", {
      relPath: "notes/a.md",
      reason: "pre_ai",
      content: null,
    });

    await saveNoteVersion("notes/a.md", "pre_reload", "draft");
    expect(invoke).toHaveBeenLastCalledWith("save_note_version", {
      relPath: "notes/a.md",
      reason: "pre_reload",
      content: "draft",
    });

    await restoreNoteVersion("notes/a.md", 42);
    expect(invoke).toHaveBeenLastCalledWith("restore_note_version", {
      relPath: "notes/a.md",
      versionId: 42,
    });

    await deleteNoteVersion(42);
    expect(invoke).toHaveBeenLastCalledWith("delete_note_version", {
      versionId: 42,
    });

    await setVersionRetentionLimit(50);
    expect(invoke).toHaveBeenLastCalledWith("set_version_retention_limit", {
      maxVersions: 50,
    });

    await importVaultAssetFromPath("notes/a.md", "C:/clips/demo.mp4");
    expect(invoke).toHaveBeenLastCalledWith("import_vault_asset_from_path", {
      noteRelPath: "notes/a.md",
      sourceAbsPath: "C:/clips/demo.mp4",
    });

    await exportNoteBundle("notes/a.md", "html_zip", "D:/export/demo.zip");
    expect(invoke).toHaveBeenLastCalledWith("export_note_bundle", {
      relPath: "notes/a.md",
      format: "html_zip",
      destZipPath: "D:/export/demo.zip",
    });

    vi.mocked(openDialog).mockResolvedValueOnce("C:/clips/demo.mp4");
    expect(await pickMediaFile("video")).toBe("C:/clips/demo.mp4");
    expect(openDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        multiple: false,
        filters: [{ name: "Videos", extensions: ["mp4", "webm", "mov", "m4v", "ogg", "ogv"] }],
      }),
    );

    vi.mocked(saveDialog).mockResolvedValueOnce("D:/export/demo.zip");
    expect(await pickExportZipPath("demo.zip")).toBe("D:/export/demo.zip");
    expect(saveDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultPath: "demo.zip",
        filters: [{ name: "ZIP Archive", extensions: ["zip"] }],
      }),
    );
  });

  it("clamps setVersionRetentionLimit in Tauri mode for floats, low, high, and NaN", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    vi.mocked(invoke).mockImplementation(async (_cmd, args) => {
      const payload = args as { maxVersions: number };
      return payload.maxVersions;
    });

    expect(await setVersionRetentionLimit(25.5)).toBe(26);
    expect(invoke).toHaveBeenLastCalledWith("set_version_retention_limit", {
      maxVersions: 26,
    });

    expect(await setVersionRetentionLimit(2)).toBe(5);
    expect(invoke).toHaveBeenLastCalledWith("set_version_retention_limit", {
      maxVersions: 5,
    });

    expect(await setVersionRetentionLimit(999)).toBe(200);
    expect(invoke).toHaveBeenLastCalledWith("set_version_retention_limit", {
      maxVersions: 200,
    });

    expect(await setVersionRetentionLimit(Number.NaN)).toBe(30);
    expect(invoke).toHaveBeenLastCalledWith("set_version_retention_limit", {
      maxVersions: 30,
    });
  });

  it("resolveSafeUploadVideoExtension rejects extensionless filenames without MIME", () => {
    const extensionless = new File(["bytes"], "mp4", { type: "" });
    expect(resolveSafeUploadVideoExtension(extensionless)).toBeNull();

    const validMp4 = new File(["bytes"], "clip.mp4", { type: "" });
    expect(resolveSafeUploadVideoExtension(validMp4)).toBe("mp4");
  });

  it("registerWindowCloseFlush calls preventDefault on every close event while flush is pending", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    let closeHandler!: (event: { preventDefault: () => void }) => Promise<void>;
    const destroyMock = vi.fn().mockResolvedValue(undefined);
    const unlistenMock = vi.fn();

    vi.mocked(getCurrentWindow).mockReturnValue({
      onCloseRequested: vi.fn(async (cb) => {
        closeHandler = cb as typeof closeHandler;
        return unlistenMock;
      }),
      destroy: destroyMock,
    } as unknown as ReturnType<typeof getCurrentWindow>);

    let resolveFlush!: (ok: boolean) => void;
    const onFlush = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveFlush = resolve;
        }),
    );

    const unlisten = await registerWindowCloseFlush(onFlush);
    expect(typeof unlisten).toBe("function");

    const prevent1 = vi.fn();
    const prevent2 = vi.fn();
    const p1 = closeHandler({ preventDefault: prevent1 });
    const p2 = closeHandler({ preventDefault: prevent2 });

    expect(prevent1).toHaveBeenCalledTimes(1);
    expect(prevent2).toHaveBeenCalledTimes(1);
    expect(onFlush).toHaveBeenCalledTimes(1);
    expect(destroyMock).not.toHaveBeenCalled();

    resolveFlush(true);
    await Promise.all([p1, p2]);
    expect(destroyMock).toHaveBeenCalledTimes(1);
  });

  it("registerWindowCloseFlush aborts destroy and resets closing guard when flush returns false or throws", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    let closeHandler!: (event: { preventDefault: () => void }) => Promise<void>;
    const destroyMock = vi.fn().mockResolvedValue(undefined);
    const unlistenMock = vi.fn();

    vi.mocked(getCurrentWindow).mockReturnValue({
      onCloseRequested: vi.fn(async (cb) => {
        closeHandler = cb as typeof closeHandler;
        return unlistenMock;
      }),
      destroy: destroyMock,
    } as unknown as ReturnType<typeof getCurrentWindow>);

    const onFlush = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("flush error"))
      .mockResolvedValueOnce(true);

    await registerWindowCloseFlush(onFlush);

    // 1. Flush returns false -> window is NOT destroyed and closing guard resets
    const p1 = vi.fn();
    await closeHandler({ preventDefault: p1 });
    expect(p1).toHaveBeenCalledTimes(1);
    expect(onFlush).toHaveBeenCalledTimes(1);
    expect(destroyMock).not.toHaveBeenCalled();

    // 2. Flush throws -> window is NOT destroyed and closing guard resets
    const p2 = vi.fn();
    await closeHandler({ preventDefault: p2 });
    expect(p2).toHaveBeenCalledTimes(1);
    expect(onFlush).toHaveBeenCalledTimes(2);
    expect(destroyMock).not.toHaveBeenCalled();

    // 3. After user resolves issue, next close succeeds and destroys window
    const p3 = vi.fn();
    await closeHandler({ preventDefault: p3 });
    expect(p3).toHaveBeenCalledTimes(1);
    expect(onFlush).toHaveBeenCalledTimes(3);
    expect(destroyMock).toHaveBeenCalledTimes(1);

    // 4. forceCloseWindow destroys window directly in Tauri runtime
    await forceCloseWindow();
    expect(destroyMock).toHaveBeenCalledTimes(2);

    // 5. Outside Tauri runtime, forceCloseWindow is a safe no-op
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    await forceCloseWindow();
    expect(destroyMock).toHaveBeenCalledTimes(2);
  });

  it("webSearch and webFetch reject outside Tauri desktop runtime", async () => {
    await expect(webSearch("rust")).rejects.toThrow(/Tauri desktop runtime/i);
    await expect(webFetch("https://example.com")).rejects.toThrow(
      /Tauri desktop runtime/i,
    );
    expect(invoke).not.toHaveBeenCalled();
  });

  it("webSearch and webFetch sanitize optional uint arguments safely in Tauri mode", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    vi.mocked(invoke).mockResolvedValue({
      query: "q",
      source: "bing_rss",
      results: [],
    });

    const cases: Array<[number | undefined, number | null]> = [
      [undefined, null],
      [Number.NaN, null],
      [Number.POSITIVE_INFINITY, null],
      [Number.NEGATIVE_INFINITY, null],
      [-5, 0],
      [-0.4, 0],
      [3.6, 4],
      [6, 6],
      [1e30, 0xffff_ffff],
      [Number.MAX_VALUE, 0xffff_ffff],
    ];

    for (const [rawLimit, expected] of cases) {
      await webSearch("latest news", rawLimit);
      const lastCall = vi.mocked(invoke).mock.calls.at(-1);
      expect(lastCall?.[0]).toBe("web_search");
      const payload = lastCall?.[1] as { query: string; limit: number | null };
      expect(payload.query).toBe("latest news");
      if (expected === 0) {
        expect(Object.is(payload.limit, 0)).toBe(true);
      } else {
        expect(payload.limit).toBe(expected);
      }
    }

    for (const [rawMaxChars, expected] of cases) {
      await webFetch("https://example.com/news", rawMaxChars);
      const lastCall = vi.mocked(invoke).mock.calls.at(-1);
      expect(lastCall?.[0]).toBe("web_fetch");
      const payload = lastCall?.[1] as { url: string; maxChars: number | null };
      expect(payload.url).toBe("https://example.com/news");
      if (expected === 0) {
        expect(Object.is(payload.maxChars, 0)).toBe(true);
      } else {
        expect(payload.maxChars).toBe(expected);
      }
    }
  });
});
