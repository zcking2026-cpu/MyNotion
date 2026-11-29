import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";

export interface AppHealthInfo {
  version: string;
  platform: string;
}

export interface VaultInfo {
  root_path: string;
  vault_hash: string;
  app_data_dir: string;
}

export interface VaultTreeNode {
  rel_path: string;
  name: string;
  is_dir: boolean;
  mtime_ms: number;
  children: VaultTreeNode[];
}

export interface NoteFileContent {
  rel_path: string;
  content: string;
  hash: string;
  mtime_ms: number;
}

export interface WriteReceipt {
  rel_path: string;
  hash: string;
  mtime_ms: number;
}

export interface SavedAsset {
  asset_rel_path: string;
  markdown_rel_path: string;
}

export interface FrontmatterFilter {
  field: string;
  value: unknown;
}

export interface SearchQuery {
  text?: string | null;
  frontmatter_filters?: FrontmatterFilter[];
  tag?: string | null;
  folder_rel?: string | null;
  limit?: number | null;
}

export interface SearchHit {
  rel_path: string;
  title: string;
  icon: string | null;
  snippet: string;
  score: number;
  tags: string[];
  frontmatter: Record<string, unknown>;
}

export interface BacklinkHit {
  source_rel_path: string;
  source_title: string;
  target_raw: string;
  alias: string | null;
  line: number;
  snippet: string;
}

export type MovePatchKind = "moved" | "link_updated";

export interface FilePatchPreview {
  rel_path: string;
  previous_rel_path: string | null;
  kind: MovePatchKind;
  original_hash: string;
  original_content: string;
  updated_content: string;
  unified_diff: string;
}

export interface MovePlan {
  from_rel: string;
  to_rel: string;
  is_case_only_rename: boolean;
  affected_files: FilePatchPreview[];
}

export interface MoveReceipt {
  from_rel: string;
  to_rel: string;
  updated_files: WriteReceipt[];
}

export interface RecentVault {
  vault_hash: string;
  root_path: string;
  display_name: string;
  last_opened_at: number;
}

export interface BookmarkMetadata {
  url: string;
  title: string;
  description: string | null;
  favicon: string | null;
  fetched_offline_fallback: boolean;
}

export type VaultWatchEvent =
  | { kind: "created"; rel_path: string; hash: string }
  | { kind: "modified"; rel_path: string; hash: string }
  | { kind: "removed"; rel_path: string };

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function fallbackHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `mock-${(h >>> 0).toString(16)}`;
}

export async function getAppHealth(): Promise<AppHealthInfo> {
  if (!isTauriRuntime()) {
    return { version: "0.1.0", platform: "browser" };
  }
  return invoke<AppHealthInfo>("app_health");
}

export async function openVault(path: string): Promise<VaultInfo> {
  if (!isTauriRuntime()) {
    return {
      root_path: path,
      vault_hash: fallbackHash(path),
      app_data_dir: "",
    };
  }
  return invoke<VaultInfo>("open_vault", { path });
}

export async function createStarterVault(path: string): Promise<VaultInfo> {
  if (!isTauriRuntime()) {
    return {
      root_path: path,
      vault_hash: fallbackHash(path),
      app_data_dir: "",
    };
  }
  return invoke<VaultInfo>("create_starter_vault", { path });
}

export async function listVaultTree(): Promise<VaultTreeNode[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<VaultTreeNode[]>("list_vault_tree");
}

export async function readNoteFile(relPath: string): Promise<NoteFileContent> {
  if (!isTauriRuntime()) {
    return {
      rel_path: relPath,
      content: "",
      hash: fallbackHash(""),
      mtime_ms: Date.now(),
    };
  }
  return invoke<NoteFileContent>("read_note_file", { relPath });
}

export async function writeNoteFile(
  relPath: string,
  content: string,
): Promise<WriteReceipt> {
  if (!isTauriRuntime()) {
    return {
      rel_path: relPath,
      hash: fallbackHash(content),
      mtime_ms: Date.now(),
    };
  }
  return invoke<WriteReceipt>("write_note_file", { relPath, content });
}

export async function createNoteFile(
  dirRel: string,
  title: string,
  initialContent?: string | null,
): Promise<NoteFileContent> {
  if (!isTauriRuntime()) {
    const cleanTitle = title.trim() || "Untitled";
    const stem = cleanTitle.replace(/[:/\\?*<>|"]/g, "-");
    const relPath = dirRel ? `${dirRel}/${stem}.md` : `${stem}.md`;
    const content = initialContent ?? `---\ntitle: ${JSON.stringify(cleanTitle)}\n---\n\n`;
    return {
      rel_path: relPath,
      content,
      hash: fallbackHash(content),
      mtime_ms: Date.now(),
    };
  }
  return invoke<NoteFileContent>("create_note_file", {
    dirRel,
    title,
    initialContent: initialContent ?? null,
  });
}

export async function createFolder(relPath: string): Promise<string> {
  if (!isTauriRuntime()) {
    return relPath;
  }
  return invoke<string>("create_folder", { relPath });
}

export async function deleteVaultEntry(relPath: string): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>("delete_vault_entry", { relPath });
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

export async function searchNotes(query: SearchQuery): Promise<SearchHit[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<SearchHit[]>("search_notes", { query });
}

export async function getBacklinks(targetRelPath: string): Promise<BacklinkHit[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<BacklinkHit[]>("get_backlinks", { targetRelPath });
}

export async function planMoveNote(
  fromRel: string,
  toRel: string,
): Promise<MovePlan> {
  if (!isTauriRuntime()) {
    return {
      from_rel: fromRel,
      to_rel: toRel,
      is_case_only_rename: fromRel.toLowerCase() === toRel.toLowerCase(),
      affected_files: [],
    };
  }
  return invoke<MovePlan>("plan_move_note", { fromRel, toRel });
}

export async function applyMoveNote(plan: MovePlan): Promise<MoveReceipt> {
  if (!isTauriRuntime()) {
    return {
      from_rel: plan.from_rel,
      to_rel: plan.to_rel,
      updated_files: [],
    };
  }
  return invoke<MoveReceipt>("apply_move_note", { plan });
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

export async function getRecentVaults(): Promise<RecentVault[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<RecentVault[]>("get_recent_vaults");
}

export async function getGlobalSetting(key: string): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<string | null>("get_global_setting", { key });
}

export async function setGlobalSetting(key: string, value: string): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>("set_global_setting", { key, value });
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

export async function pickVaultFolder(options?: {
  title?: string;
  canCreateDirectories?: boolean;
}): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  const selected = await openDialog({
    directory: true,
    multiple: false,
    title: options?.title ?? "Select Vault Folder",
    canCreateDirectories: options?.canCreateDirectories ?? true,
  });
  return typeof selected === "string" ? selected : null;
}

export async function listenVaultFsEvents(
  handler: (event: VaultWatchEvent) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  const unlisten: UnlistenFn = await listen<VaultWatchEvent>("vault:fs-event", (evt) => {
    handler(evt.payload);
  });
  return unlisten;
}

/**
 * Resolve a cover or image source (remote URL, data URI, or vault-relative path) for rendering.
 */
export function resolveVaultAssetSrc(
  vaultPath: string | null,
  noteRelPath: string,
  src: string,
): string {
  const trimmed = src.trim();
  if (!trimmed) {
    return "";
  }
  if (/^(?:https?:|data:|blob:|asset:)/i.test(trimmed)) {
    return trimmed;
  }
  if (!vaultPath || !isTauriRuntime()) {
    return trimmed;
  }
  const normVault = vaultPath.replace(/[\\/]+$/, "");
  const noteParts = noteRelPath.replace(/\\/g, "/").split("/").slice(0, -1);
  const relParts = trimmed.replace(/\\/g, "/").split("/");
  const combined = [...noteParts];
  for (const part of relParts) {
    if (!part || part === ".") {
      continue;
    }
    if (part === "..") {
      combined.pop();
    } else {
      combined.push(part);
    }
  }
  const sep = normVault.includes("\\") ? "\\" : "/";
  const absPath = `${normVault}${sep}${combined.join(sep)}`;
  return convertFileSrc(absPath);
}
