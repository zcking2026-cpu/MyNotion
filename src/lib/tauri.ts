import { invoke } from "@tauri-apps/api/core";

export interface AppHealthInfo {
  version: string;
  platform: string;
}

export interface SavedAsset {
  asset_rel_path: string;
  markdown_rel_path: string;
}

export interface BookmarkMetadata {
  url: string;
  title: string;
  description: string | null;
  favicon: string | null;
  fetched_offline_fallback: boolean;
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function getAppHealth(): Promise<AppHealthInfo> {
  return invoke<AppHealthInfo>("app_health");
}

/**
 * Save image/media bytes into Vault-root `assets/` and return Markdown-relative path.
 */
export async function saveVaultAsset(
  noteRelPath: string,
  bytes: Uint8Array | number[],
  ext: string,
): Promise<SavedAsset> {
  const cleanExt = ext.replace(/^\.+/, "").toLowerCase() || "png";
  if (!isTauriRuntime()) {
    const assetRel = `assets/local-${Date.now()}.${cleanExt}`;
    const depth = Math.max(0, noteRelPath.replace(/\\/g, "/").split("/").length - 1);
    const prefix = "../".repeat(depth);
    return {
      asset_rel_path: assetRel,
      markdown_rel_path: `${prefix}${assetRel}`,
    };
  }
  return invoke<SavedAsset>("save_vault_asset", {
    noteRelPath,
    bytes: Array.isArray(bytes) ? bytes : Array.from(bytes),
    ext: cleanExt,
  });
}

/**
 * Fetch OpenGraph / HTML bookmark metadata with SSRF checks and offline fallback.
 */
export async function fetchBookmarkMetadata(url: string): Promise<BookmarkMetadata> {
  if (!isTauriRuntime()) {
    let title = url;
    try {
      const parsed = new URL(url);
      title = parsed.hostname || url;
    } catch {
      title = url;
    }
    return {
      url,
      title,
      description: null,
      favicon: null,
      fetched_offline_fallback: true,
    };
  }
  return invoke<BookmarkMetadata>("fetch_bookmark_metadata", { url });
}

/**
 * Retrieve persisted outline heading fold IDs for a note from AppData SQLite.
 */
export async function getFoldState(relPath: string): Promise<string[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<string[]>("get_fold_state", { relPath });
}

/**
 * Persist outline heading fold IDs for a note in AppData SQLite.
 */
export async function setFoldState(relPath: string, collapsedIds: string[]): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>("set_fold_state", { relPath, collapsedIds });
}
