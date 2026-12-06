import { Channel, convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import type {
  ApprovalPolicy,
  ToolApprovalRecord,
  VaultToolDefinition,
  VaultToolResult,
} from "./ai/types";

export type {
  ApprovalPolicy,
  DiffChangeKind,
  FileDiffPreview,
  ToolApprovalRecord,
  VaultToolDefinition,
  VaultToolResult,
} from "./ai/types";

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

export interface NoteVersionSummary {
  id: number;
  rel_path: string;
  content_hash: string;
  byte_len: number;
  reason: string;
  created_at: number;
  preview: string;
}

export interface NoteVersionDetail {
  summary: NoteVersionSummary;
  content: string;
}

export type ExportFormat = "markdown_zip" | "html_zip";

export interface ExportReceipt {
  dest_path: string;
  format: ExportFormat;
  included_assets: string[];
  missing_assets: string[];
  total_bytes: number;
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

export interface PageSubtreeMoveInput {
  from_note_rel: string | null;
  from_dir_rel: string | null;
  to_note_rel: string | null;
  to_dir_rel: string | null;
  new_title: string | null;
}

export interface MovedNoteSummary {
  from_rel: string;
  to_rel: string;
  receipt: WriteReceipt;
}

export interface PageSubtreeMoveReceipt {
  moved_notes: MovedNoteSummary[];
  updated_link_files: WriteReceipt[];
  from_dir_rel: string | null;
  to_dir_rel: string | null;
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

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  published_at: string | null;
}

export interface WebSearchResponse {
  query: string;
  source: string;
  results: WebSearchResultItem[];
}

export interface WebFetchResponse {
  url: string;
  final_url: string;
  status: number;
  content_type: string;
  title: string | null;
  content: string;
  truncated: boolean;
}

export type DatabaseColumnType =
  | "title"
  | "text"
  | "select"
  | "multi_select"
  | "date"
  | "checkbox"
  | "number";

export type DatabaseOptionColor =
  | "gray"
  | "blue"
  | "green"
  | "amber"
  | "red"
  | "purple"
  | "pink";

export interface DatabaseSelectOption {
  value: string;
  color: DatabaseOptionColor;
}

export interface DatabaseColumnSchema {
  key: string;
  label: string;
  type: DatabaseColumnType;
  width?: number;
  visible?: boolean;
  options?: DatabaseSelectOption[];
}

export type DatabaseFilterOp =
  | "eq"
  | "neq"
  | "contains"
  | "is_empty"
  | "is_not_empty";

export interface DatabaseFilter {
  field: string;
  op: DatabaseFilterOp;
  value?: unknown;
}

export interface DatabaseSort {
  field: string;
  direction: "asc" | "desc";
}

export interface DatabaseQuery {
  source_folder: string;
  include_subfolders: boolean;
  filters: DatabaseFilter[];
  sort: DatabaseSort | null;
}

export interface DatabaseRow {
  rel_path: string;
  title: string;
  icon: string | null;
  folder_rel: string;
  tags: string[];
  frontmatter: Record<string, unknown>;
  mtime_ms: number;
}

export interface DatabaseViewSchema {
  view: "table" | "kanban";
  source?: string;
  includeSubfolders?: boolean;
  groupBy?: string;
  columns: DatabaseColumnSchema[];
  filters?: DatabaseFilter[];
  sort?: DatabaseSort | null;
}

export type VaultWatchEvent =
  | { kind: "created"; rel_path: string; hash: string }
  | { kind: "modified"; rel_path: string; hash: string }
  | { kind: "removed"; rel_path: string };

export interface ExternalMarkdownFile {
  external_id: string;
  abs_path: string;
  file_name: string;
  content: string;
  hash: string;
  mtime_ms: number;
}

export type MarkdownOpenTarget =
  | {
      kind: "vault_note";
      vault_hash: string;
      rel_path: string;
      fallback_external_id: string;
    }
  | ({
      kind: "external_file";
    } & ExternalMarkdownFile)
  | {
      kind: "external_focus";
      external_id: string;
    };

export interface PendingOpenEnvelope {
  request_id: number;
  targets: MarkdownOpenTarget[];
  notices?: string[];
}

export interface RegisterOpenListenerResult {
  accepted: boolean;
  listener_id: number;
  pending: PendingOpenEnvelope[];
}

export type ExternalWriteMode =
  | { kind: "normal"; expected_hash: string }
  | { kind: "keep_mine"; reviewed_disk_hash: string }
  | { kind: "restore" };

export type ExternalWriteOutcome =
  | { kind: "saved"; hash: string; mtime_ms: number }
  | {
      kind: "conflict";
      disk_content: string;
      disk_hash: string;
      disk_mtime_ms: number;
    }
  | { kind: "deleted_on_disk" }
  | { kind: "restore_unavailable"; reason: string };

export type ExternalWatchEvent =
  | { kind: "modified"; external_id: string; hash: string }
  | { kind: "removed"; external_id: string };

export interface VaultPromotionCandidate {
  external_id: string;
  rel_path: string;
}

export interface VaultPromotionList {
  vault_hash: string;
  candidates: VaultPromotionCandidate[];
}

export interface ImportedExternalNote {
  vault_hash: string;
  rel_path: string;
  imported_assets: string[];
}

export interface MdDragState {
  dragging: boolean;
  count: number;
}

export interface MarkdownAssociationStatus {
  supported: boolean;
  registered: boolean;
  exe_path: string;
  registered_exe_path: string | null;
  path_matches_current: boolean;
}

export type LlmProviderKind = "openai_compatible" | "anthropic";

export interface LlmProviderConfig {
  id: string;
  name: string;
  kind: LlmProviderKind;
  base_url: string;
  model_id: string;
  context_window: number | null;
  temperature: number | null;
  has_api_key: boolean;
  is_default: boolean;
  created_at: number;
  updated_at: number;
}

export interface SaveLlmProviderInput {
  id?: string | null;
  name: string;
  kind: LlmProviderKind;
  base_url: string;
  model_id: string;
  context_window?: number | null;
  temperature?: number | null;
  api_key?: string | null;
  clear_api_key?: boolean;
  is_default?: boolean;
}

export interface LlmConnectionTestResult {
  ok: boolean;
  message: string;
  latency_ms: number;
}

export type LlmMessageRole = "system" | "user" | "assistant" | "tool";

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface LlmMessage {
  role: LlmMessageRole;
  content: string;
  tool_calls?: LlmToolCall[];
  tool_call_id?: string | null;
  name?: string | null;
  is_error?: boolean | null;
}

export interface LlmToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmChatRequest {
  provider_id: string;
  stream_id?: string | null;
  system?: string | null;
  messages: LlmMessage[];
  tools?: LlmToolDefinition[];
  max_tokens?: number | null;
  temperature?: number | null;
}

export type LlmStreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | { type: "tool_call_start"; id: string; name: string }
  | { type: "tool_call_args_delta"; id: string; args_delta: string }
  | { type: "tool_call_end"; id: string }
  | { type: "usage"; input_tokens: number; output_tokens: number }
  | { type: "done"; stop_reason: string }
  | { type: "error"; message: string };

export interface ChatSessionRecord {
  id: string;
  title: string;
  provider_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface ChatMessageRecord {
  id: string;
  session_id: string;
  seq: number;
  role: string;
  content_json: string;
  created_at: number;
}

export type McpConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "auth_required"
  | "error";

export interface McpServerStatusInfo {
  id: string;
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  vault_enabled: boolean | null;
  effective_enabled: boolean;
  command: string | null;
  args: string[];
  env: Record<string, string>;
  url: string | null;
  headers: Record<string, string>;
  auth_type: "none" | "headers" | "oauth";
  oauth_client_id: string | null;
  oauth_authenticated: boolean;
  status: McpConnectionState;
  error: string | null;
  protocol_version: string | null;
  server_info: unknown | null;
  tool_count: number;
  resource_count: number;
  prompt_count: number;
}

export interface McpVaultOverrideRecord {
  server_id: string;
  enabled: boolean;
  updated_at: number;
}

export interface McpTool {
  server_id: string;
  server_name: string;
  name: string;
  namespaced_name: string;
  description: string | null;
  input_schema: Record<string, unknown>;
}

export interface McpToolCallResult {
  content: unknown[];
  structured_content?: unknown;
  is_error: boolean;
  text: string;
}

export interface McpResource {
  server_id: string;
  server_name: string;
  uri: string;
  name: string;
  description: string | null;
  mime_type: string | null;
}

export interface McpResourceTemplate {
  server_id: string;
  server_name: string;
  uri_template: string;
  name: string;
  description: string | null;
  mime_type: string | null;
}

export interface McpResourceContent {
  uri: string;
  mime_type: string | null;
  text: string | null;
  blob: string | null;
}

export interface McpReadResourceResult {
  contents: McpResourceContent[];
}

export interface McpPromptArgument {
  name: string;
  description: string | null;
  required: boolean;
}

export interface McpPrompt {
  server_id: string;
  server_name: string;
  name: string;
  description: string | null;
  arguments: McpPromptArgument[];
}

export interface McpPromptMessage {
  role: string;
  content: unknown;
  text: string;
}

export interface McpGetPromptResult {
  description: string | null;
  messages: McpPromptMessage[];
}

export interface McpCapabilitiesSnapshot {
  tools: McpTool[];
  resources: McpResource[];
  resource_templates: McpResourceTemplate[];
  prompts: McpPrompt[];
}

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

export async function readNoteFile(
  relPath: string,
  expectedVaultHash?: string | null,
): Promise<NoteFileContent> {
  if (!isTauriRuntime()) {
    return {
      rel_path: relPath,
      content: "",
      hash: fallbackHash(""),
      mtime_ms: Date.now(),
    };
  }
  return invoke<NoteFileContent>("read_note_file", {
    relPath,
    expectedVaultHash: expectedVaultHash ?? null,
  });
}

/**
 * Close the active Vault in Rust (stopping its watcher and DB handles) while keeping
 * open standalone external Markdown grants and the external watcher intact.
 */
export async function closeVaultBackend(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>("close_vault");
}

/**
 * Register a frontend open-request listener generation and replay pending unacknowledged
 * `"app:open-markdown"` envelopes non-destructively.
 */
export async function registerOpenListener(
  subscriptionGen: number,
): Promise<RegisterOpenListenerResult> {
  if (!isTauriRuntime()) {
    return {
      accepted: true,
      listener_id: subscriptionGen,
      pending: [],
    };
  }
  return invoke<RegisterOpenListenerResult>("register_open_listener", {
    subscriptionGen,
  });
}

/**
 * Acknowledge processed `"app:open-markdown"` envelopes for the active listener generation.
 */
export async function ackOpenRequests(
  listenerId: number,
  requestIds: number[],
): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>("ack_open_requests", { listenerId, requestIds });
}

/**
 * Unregister a frontend open-request listener generation safely (StrictMode-safe).
 */
export async function unregisterOpenListener(
  subscriptionGen: number,
): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>("unregister_open_listener", { subscriptionGen });
}

/**
 * List open standalone external `.md` grants that fall inside the active Vault
 * without revoking any grant.
 */
export async function listVaultPromotionCandidates(): Promise<VaultPromotionList> {
  if (!isTauriRuntime()) {
    return { vault_hash: "", candidates: [] };
  }
  return invoke<VaultPromotionList>("list_vault_promotion_candidates");
}

/**
 * Open a native OS multi-select Markdown file picker in Rust and ingest chosen `.md`/`.markdown` files.
 */
export async function pickAndOpenMarkdownFiles(): Promise<MarkdownOpenTarget[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<MarkdownOpenTarget[]>("pick_and_open_markdown_files");
}

/**
 * Read a granted standalone external Markdown file via opaque `externalId` (handle-validated in Rust).
 */
export async function readExternalMarkdown(
  externalId: string,
): Promise<ExternalMarkdownFile> {
  if (!isTauriRuntime()) {
    return {
      external_id: externalId,
      abs_path: externalId,
      file_name: `${externalId}.md`,
      content: "",
      hash: fallbackHash(""),
      mtime_ms: Date.now(),
    };
  }
  return invoke<ExternalMarkdownFile>("read_external_markdown", { externalId });
}

/**
 * Atomically write or restore a granted standalone external Markdown file under explicit
 * `normal` / `keep_mine` / `restore` commit semantics.
 */
export async function writeExternalMarkdown(
  externalId: string,
  content: string,
  mode: ExternalWriteMode,
): Promise<ExternalWriteOutcome> {
  if (!isTauriRuntime()) {
    return {
      kind: "saved",
      hash: fallbackHash(content),
      mtime_ms: Date.now(),
    };
  }
  return invoke<ExternalWriteOutcome>("write_external_markdown", {
    externalId,
    content,
    mode,
  });
}

/**
 * Revoke an open standalone external Markdown grant and unwatch its parent directory if unused.
 */
export async function closeExternalMarkdown(externalId: string): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>("close_external_markdown", { externalId });
}

/**
 * Validate a relative media asset under a granted external `.md` file's parent directory,
 * allow ONLY that single file in Tauri's asset protocol scope, and return its canonical OS path
 * (for `convertFileSrc`).
 */
export async function resolveExternalMediaAsset(
  externalId: string,
  relSrc: string,
): Promise<string> {
  if (!isTauriRuntime()) {
    return relSrc;
  }
  return invoke<string>("resolve_external_media_asset", { externalId, relSrc });
}

/**
 * Import a granted standalone external Markdown file (or `contentOverride`) and its safe relative
 * media into the active Vault while verifying `expectedVaultHash` under the Rust `ActiveVault` lock.
 */
export async function importExternalMarkdownToVault(
  externalId: string,
  expectedVaultHash: string,
  targetFolderRel: string,
  contentOverride?: string | null,
): Promise<ImportedExternalNote> {
  if (!isTauriRuntime()) {
    const stem = externalId.replace(/[:/\\?*<>|"]/g, "-") || "Imported";
    const relPath = targetFolderRel ? `${targetFolderRel}/${stem}.md` : `${stem}.md`;
    return {
      vault_hash: expectedVaultHash,
      rel_path: relPath,
      imported_assets: [],
    };
  }
  return invoke<ImportedExternalNote>("import_external_markdown_to_vault", {
    externalId,
    expectedVaultHash,
    targetFolderRel,
    contentOverride: contentOverride ?? null,
  });
}

/**
 * Inspect Windows HKCU `.md`/`.markdown` file association status for the running executable.
 */
export async function getMarkdownAssociationStatus(): Promise<MarkdownAssociationStatus> {
  if (!isTauriRuntime()) {
    return {
      supported: false,
      registered: false,
      exe_path: "",
      registered_exe_path: null,
      path_matches_current: false,
    };
  }
  return invoke<MarkdownAssociationStatus>("get_markdown_association_status");
}

/**
 * Register MyNotion in per-user Windows HKCU registry for `.md` and `.markdown` files (zero UAC).
 */
export async function registerMarkdownAssociation(): Promise<MarkdownAssociationStatus> {
  if (!isTauriRuntime()) {
    return {
      supported: false,
      registered: false,
      exe_path: "",
      registered_exe_path: null,
      path_matches_current: false,
    };
  }
  return invoke<MarkdownAssociationStatus>("register_markdown_association");
}

/**
 * Remove MyNotion-owned Windows HKCU `.md`/`.markdown` association keys and values.
 */
export async function unregisterMarkdownAssociation(): Promise<MarkdownAssociationStatus> {
  if (!isTauriRuntime()) {
    return {
      supported: false,
      registered: false,
      exe_path: "",
      registered_exe_path: null,
      path_matches_current: false,
    };
  }
  return invoke<MarkdownAssociationStatus>("unregister_markdown_association");
}

/**
 * Open Windows Default Apps settings (`ms-settings:defaultapps`) so users can choose MyNotion
 * as the double-click default editor for `.md`/`.markdown`.
 */
export async function openWindowsDefaultAppsSettings(): Promise<void> {
  if (!isTauriRuntime()) {
    throw new Error(
      "Windows Default Apps settings require the Tauri desktop runtime.",
    );
  }
  await invoke<void>("open_windows_default_apps_settings");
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

/**
 * Stream an image or video file from an OS path into Vault-root `assets/` without loading
 * bytes into WebView JS memory, returning its Markdown-relative path.
 */
export async function importVaultAssetFromPath(
  noteRelPath: string,
  sourceAbsPath: string,
  expectedVaultHash?: string | null,
): Promise<SavedAsset> {
  if (!isTauriRuntime()) {
    const ext =
      sourceAbsPath
        .split(/[\\/]/)
        .pop()
        ?.split(".")
        .pop()
        ?.replace(/^\.+/, "")
        .toLowerCase() || "mp4";
    const assetRel = `assets/local-${Date.now()}.${ext}`;
    const depth = Math.max(0, noteRelPath.replace(/\\/g, "/").split("/").length - 1);
    const prefix = "../".repeat(depth);
    return {
      asset_rel_path: assetRel,
      markdown_rel_path: `${prefix}${assetRel}`,
    };
  }
  return invoke<SavedAsset>(
    "import_vault_asset_from_path",
    expectedVaultHash !== undefined
      ? {
          noteRelPath,
          sourceAbsPath,
          expectedVaultHash: expectedVaultHash ?? null,
        }
      : {
          noteRelPath,
          sourceAbsPath,
        },
  );
}

/**
 * Export a Vault note and its referenced local media assets into a `.zip` bundle.
 */
export async function exportNoteBundle(
  relPath: string,
  format: ExportFormat,
  destZipPath: string,
): Promise<ExportReceipt> {
  if (!isTauriRuntime()) {
    return {
      dest_path: destZipPath,
      format,
      included_assets: [],
      missing_assets: [],
      total_bytes: 0,
    };
  }
  return invoke<ExportReceipt>("export_note_bundle", {
    relPath,
    format,
    destZipPath,
  });
}

/**
 * List persisted version history summaries for a note, newest first.
 */
export async function listNoteVersions(
  relPath: string,
): Promise<NoteVersionSummary[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<NoteVersionSummary[]>("list_note_versions", { relPath });
}

/**
 * Fetch a single persisted version snapshot detail by `versionId`.
 */
export async function getNoteVersion(
  versionId: number,
): Promise<NoteVersionDetail | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<NoteVersionDetail | null>("get_note_version", { versionId });
}

/**
 * Save a version snapshot for `relPath` from either an explicit in-memory buffer or disk.
 */
export async function saveNoteVersion(
  relPath: string,
  reason: string,
  content?: string | null,
): Promise<NoteVersionSummary | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<NoteVersionSummary | null>("save_note_version", {
    relPath,
    reason,
    content: content ?? null,
  });
}

/**
 * Snapshot current content as `"pre_restore"` and restore the chosen `versionId`.
 */
export async function restoreNoteVersion(
  relPath: string,
  versionId: number,
): Promise<NoteFileContent> {
  if (!isTauriRuntime()) {
    return {
      rel_path: relPath,
      content: "",
      hash: fallbackHash(""),
      mtime_ms: Date.now(),
    };
  }
  return invoke<NoteFileContent>("restore_note_version", {
    relPath,
    versionId,
  });
}

/**
 * Delete a specific persisted version snapshot by `versionId`.
 */
export async function deleteNoteVersion(versionId: number): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>("delete_note_version", { versionId });
}

/**
 * Persist the global per-note version retention limit (`5..=200`) and prune the active Vault.
 */
export async function setVersionRetentionLimit(
  maxVersions: number,
): Promise<number> {
  const safeValue = Number.isFinite(maxVersions) ? maxVersions : 30;
  const clamped = Math.max(5, Math.min(200, Math.round(safeValue)));
  if (!isTauriRuntime()) {
    return clamped;
  }
  return invoke<number>("set_version_retention_limit", {
    maxVersions: clamped,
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
 * Atomically move or rename a Notion page subtree (parent `.md` + companion directory +
 * descendant pages), syncing frontmatter `title`, `assets/` links, `[[wikilinks]]`, and
 * AppData `folder_views` keys.
 */
export async function movePageSubtree(
  input: PageSubtreeMoveInput,
): Promise<PageSubtreeMoveReceipt> {
  if (!isTauriRuntime()) {
    const moved_notes: MovedNoteSummary[] = [];
    if (input.from_note_rel && input.to_note_rel) {
      moved_notes.push({
        from_rel: input.from_note_rel,
        to_rel: input.to_note_rel,
        receipt: {
          rel_path: input.to_note_rel,
          hash: fallbackHash(`${input.to_note_rel}:${input.new_title ?? ""}`),
          mtime_ms: Date.now(),
        },
      });
    }
    return {
      moved_notes,
      updated_link_files: [],
      from_dir_rel: input.from_dir_rel,
      to_dir_rel: input.to_dir_rel,
    };
  }
  return invoke<PageSubtreeMoveReceipt>("move_page_subtree", { input });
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

const MAX_IPC_UINT = 0xffff_ffff;

function sanitizeOptionalUint(value: number | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  const rounded = Math.round(value);
  if (rounded <= 0) {
    return 0;
  }
  return Math.min(MAX_IPC_UINT, rounded);
}

/**
 * Search the public web via Rust's Bing RSS backend (with automatic fallback).
 */
export async function webSearch(
  query: string,
  limit?: number,
): Promise<WebSearchResponse> {
  if (!isTauriRuntime()) {
    throw new Error("Web search requires the Tauri desktop runtime.");
  }
  return invoke<WebSearchResponse>("web_search", {
    query,
    limit: sanitizeOptionalUint(limit),
  });
}

/**
 * Fetch a public URL via Rust's SSRF-hardened fetcher and return readable text.
 */
export async function webFetch(
  url: string,
  maxChars?: number,
): Promise<WebFetchResponse> {
  if (!isTauriRuntime()) {
    throw new Error("Web fetch requires the Tauri desktop runtime.");
  }
  return invoke<WebFetchResponse>("web_fetch", {
    url,
    maxChars: sanitizeOptionalUint(maxChars),
  });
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

/**
 * Non-destructively patch YAML Frontmatter properties on a note and re-index immediately.
 */
export async function patchNoteFrontmatter(
  relPath: string,
  updates: Record<string, unknown>,
): Promise<WriteReceipt> {
  if (!isTauriRuntime()) {
    return {
      rel_path: relPath,
      hash: fallbackHash(`${relPath}:${JSON.stringify(updates)}`),
      mtime_ms: Date.now(),
    };
  }
  return invoke<WriteReceipt>("patch_note_frontmatter", { relPath, updates });
}

/**
 * Query notes from AppData SQLite for folder-level or embedded Table/Kanban views.
 */
export async function queryDatabaseNotes(
  query: DatabaseQuery,
): Promise<DatabaseRow[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<DatabaseRow[]>("query_database_notes", { query });
}

/**
 * Load a folder's persisted Database view schema from AppData SQLite.
 */
export async function getFolderViewSchema(
  folderRel: string,
): Promise<DatabaseViewSchema | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  return invoke<DatabaseViewSchema | null>("get_folder_view_schema", { folderRel });
}

/**
 * Persist a folder's Database view schema in AppData SQLite (`folder_views`).
 */
export async function saveFolderViewSchema(
  folderRel: string,
  schema: DatabaseViewSchema,
): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>("save_folder_view_schema", { folderRel, schema });
}

/**
 * List all configured global LLM provider profiles (without plaintext API keys).
 */
export async function listLlmProviders(): Promise<LlmProviderConfig[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<LlmProviderConfig[]>("list_llm_providers");
}

/**
 * Create or update a global LLM provider profile; any API key is isolated in Rust `SecretStore`.
 */
export async function saveLlmProvider(
  input: SaveLlmProviderInput,
): Promise<LlmProviderConfig> {
  if (!isTauriRuntime()) {
    const now = Date.now();
    const trimmedKey = input.api_key?.trim() ?? "";
    return {
      id: input.id?.trim() || `mock-${now}`,
      name: input.name.trim(),
      kind: input.kind,
      base_url: input.base_url.trim().replace(/\/+$/, ""),
      model_id: input.model_id.trim(),
      context_window: input.context_window ?? null,
      temperature: input.temperature ?? null,
      has_api_key: !input.clear_api_key && trimmedKey.length > 0,
      is_default: Boolean(input.is_default),
      created_at: now,
      updated_at: now,
    };
  }
  return invoke<LlmProviderConfig>("save_llm_provider", { input });
}

/**
 * Delete a global LLM provider profile and its stored secret.
 */
export async function deleteLlmProvider(id: string): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>("delete_llm_provider", { id });
}

/**
 * Test connectivity and authentication against a configured LLM provider.
 */
export async function llmTestConnection(
  providerId: string,
): Promise<LlmConnectionTestResult> {
  if (!isTauriRuntime()) {
    return {
      ok: false,
      message: "LLM proxy requires the Tauri desktop runtime.",
      latency_ms: 0,
    };
  }
  return invoke<LlmConnectionTestResult>("llm_test_connection", { providerId });
}

/**
 * Start a CORS-free streaming LLM chat request via Rust and receive normalized `LlmStreamEvent`s.
 * Returns the `stream_id` which can be passed to `llmAbortStream`.
 */
export async function llmStreamChat(
  request: LlmChatRequest,
  onEvent: (event: LlmStreamEvent) => void,
): Promise<string> {
  if (!isTauriRuntime()) {
    const id = request.stream_id ?? `mock-stream-${Date.now()}`;
    onEvent({
      type: "error",
      message: "LLM streaming requires the Tauri desktop runtime.",
    });
    return id;
  }
  const channel = new Channel<LlmStreamEvent>();
  channel.onmessage = onEvent;
  return invoke<string>("llm_stream_chat", { request, onEvent: channel });
}

/**
 * Abort an in-flight LLM streaming request by `streamId`.
 */
export async function llmAbortStream(streamId: string): Promise<boolean> {
  if (!isTauriRuntime()) {
    return false;
  }
  return invoke<boolean>("llm_abort_stream", { streamId });
}

/**
 * Fetch metadata and JSON schemas for all 10 built-in Vault AI tools.
 */
export async function listVaultToolDefinitions(): Promise<VaultToolDefinition[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<VaultToolDefinition[]>("list_vault_tool_definitions");
}

/**
 * Execute (or preview without touching disk when `previewOnly` is true) a built-in Vault AI tool.
 */
export async function executeVaultTool(
  name: string,
  args: Record<string, unknown>,
  previewOnly = false,
): Promise<VaultToolResult> {
  if (!isTauriRuntime()) {
    throw new Error("Vault AI tools require the Tauri desktop runtime.");
  }
  return invoke<VaultToolResult>("execute_vault_tool", {
    name,
    args,
    previewOnly,
  });
}

/**
 * Revert a previously applied AI tool mutation by `snapshotId`.
 */
export async function revertAiSnapshot(snapshotId: string): Promise<string[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<string[]>("revert_ai_snapshot", { snapshotId });
}

const READONLY_VAULT_TOOLS = new Set([
  "list_notes",
  "search_notes",
  "read_note",
  "extract_tasks",
  "get_backlinks",
]);

/**
 * Get the per-vault approval policy for `toolId` (`ask` | `always_allow` | `disabled`).
 */
export async function getToolApprovalPolicy(
  toolId: string,
): Promise<ApprovalPolicy> {
  if (!isTauriRuntime()) {
    return READONLY_VAULT_TOOLS.has(toolId.trim()) ? "always_allow" : "ask";
  }
  return invoke<ApprovalPolicy>("get_tool_approval_policy", { toolId });
}

/**
 * Persist a per-vault approval policy for `toolId`.
 */
export async function setToolApprovalPolicy(
  toolId: string,
  policy: ApprovalPolicy,
): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>("set_tool_approval_policy", { toolId, policy });
}

/**
 * List all configured tool approval policies for the active Vault.
 */
export async function listToolApprovalPolicies(): Promise<ToolApprovalRecord[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<ToolApprovalRecord[]>("list_tool_approval_policies");
}

/**
 * List persisted AI chat sessions for the active Vault (newest updated first).
 */
export async function chatListSessions(): Promise<ChatSessionRecord[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<ChatSessionRecord[]>("chat_list_sessions");
}

/**
 * Create a new persisted AI chat session in the active Vault.
 */
export async function chatCreateSession(
  title?: string | null,
  providerId?: string | null,
): Promise<ChatSessionRecord> {
  if (!isTauriRuntime()) {
    const now = Date.now();
    return {
      id: `mock-chat-${now}`,
      title: title?.trim() || "New Chat",
      provider_id: providerId?.trim() || null,
      created_at: now,
      updated_at: now,
    };
  }
  return invoke<ChatSessionRecord>("chat_create_session", {
    title: title ?? null,
    providerId: providerId ?? null,
  });
}

/**
 * Rename an existing AI chat session in the active Vault.
 */
export async function chatRenameSession(
  sessionId: string,
  title: string,
): Promise<ChatSessionRecord> {
  if (!isTauriRuntime()) {
    const now = Date.now();
    return {
      id: sessionId,
      title: title.trim() || "New Chat",
      provider_id: null,
      created_at: now,
      updated_at: now,
    };
  }
  return invoke<ChatSessionRecord>("chat_rename_session", { sessionId, title });
}

/**
 * Update the model provider associated with an AI chat session.
 */
export async function chatUpdateSessionProvider(
  sessionId: string,
  providerId?: string | null,
): Promise<ChatSessionRecord> {
  if (!isTauriRuntime()) {
    const now = Date.now();
    return {
      id: sessionId,
      title: "New Chat",
      provider_id: providerId?.trim() || null,
      created_at: now,
      updated_at: now,
    };
  }
  return invoke<ChatSessionRecord>("chat_update_session_provider", {
    sessionId,
    providerId: providerId ?? null,
  });
}

/**
 * Delete a persisted AI chat session and all its messages in the active Vault.
 */
export async function chatDeleteSession(sessionId: string): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>("chat_delete_session", { sessionId });
}

/**
 * List persisted messages for an AI chat session in sequential order.
 */
export async function chatListMessages(
  sessionId: string,
): Promise<ChatMessageRecord[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<ChatMessageRecord[]>("chat_list_messages", { sessionId });
}

/**
 * Append a persisted message to an AI chat session.
 */
export async function chatAppendMessage(
  sessionId: string,
  role: string,
  contentJson: string,
  id?: string | null,
): Promise<ChatMessageRecord> {
  if (!isTauriRuntime()) {
    const now = Date.now();
    return {
      id: id?.trim() || `mock-msg-${now}`,
      session_id: sessionId,
      seq: 1,
      role,
      content_json: contentJson,
      created_at: now,
    };
  }
  return invoke<ChatMessageRecord>("chat_append_message", {
    sessionId,
    role,
    contentJson,
    id: id ?? null,
  });
}

/**
 * Update the serialized JSON payload of a persisted chat message.
 */
export async function chatUpdateMessage(
  messageId: string,
  contentJson: string,
): Promise<ChatMessageRecord> {
  if (!isTauriRuntime()) {
    const now = Date.now();
    return {
      id: messageId,
      session_id: "",
      seq: 1,
      role: "assistant",
      content_json: contentJson,
      created_at: now,
    };
  }
  return invoke<ChatMessageRecord>("chat_update_message", {
    messageId,
    contentJson,
  });
}

/**
 * Export global MCP server configuration JSON with `${secret:...}` placeholders (never plaintext secrets).
 */
export async function mcpGetConfigJson(): Promise<string> {
  if (!isTauriRuntime()) {
    return '{\n  "mcpServers": {}\n}';
  }
  return invoke<string>("mcp_get_config_json");
}

/**
 * Import and persist `{ "mcpServers": { ... } }` JSON, extracting sensitive values into Rust `SecretStore`.
 */
export async function mcpSaveConfigJson(
  rawJson: string,
): Promise<McpServerStatusInfo[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<McpServerStatusInfo[]>("mcp_save_config_json", { rawJson });
}

/**
 * List all global MCP servers with sanitized configuration, connection status, and active Vault overrides.
 */
export async function mcpListServers(): Promise<McpServerStatusInfo[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<McpServerStatusInfo[]>("mcp_list_servers");
}

/**
 * List per-vault MCP server enable/disable overrides for the active Vault.
 */
export async function mcpGetVaultOverrides(): Promise<McpVaultOverrideRecord[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<McpVaultOverrideRecord[]>("mcp_get_vault_overrides");
}

/**
 * Set (or clear with `null`) a per-vault enable/disable override for an MCP server.
 */
export async function mcpSetVaultOverride(
  serverId: string,
  enabled: boolean | null,
): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>("mcp_set_vault_override", { serverId, enabled });
}

/**
 * Connect (or reconnect) a configured MCP server and refresh its capabilities.
 */
export async function mcpConnect(serverId: string): Promise<McpServerStatusInfo> {
  if (!isTauriRuntime()) {
    throw new Error("MCP connections require the Tauri desktop runtime.");
  }
  return invoke<McpServerStatusInfo>("mcp_connect", { serverId });
}

/**
 * Disconnect an active MCP server connection and terminate any stdio child process.
 */
export async function mcpDisconnect(
  serverId: string,
): Promise<McpServerStatusInfo> {
  if (!isTauriRuntime()) {
    throw new Error("MCP connections require the Tauri desktop runtime.");
  }
  return invoke<McpServerStatusInfo>("mcp_disconnect", { serverId });
}

/**
 * Run OAuth 2.1 browser authorization + PKCE flow for `serverId` and connect if enabled.
 */
export async function mcpOauthLogin(
  serverId: string,
): Promise<McpServerStatusInfo> {
  if (!isTauriRuntime()) {
    throw new Error("MCP OAuth requires the Tauri desktop runtime.");
  }
  return invoke<McpServerStatusInfo>("mcp_oauth_login", { serverId });
}

/**
 * Remove stored OAuth tokens for `serverId` and disconnect any active session.
 */
export async function mcpOauthLogout(
  serverId: string,
): Promise<McpServerStatusInfo> {
  if (!isTauriRuntime()) {
    throw new Error("MCP OAuth requires the Tauri desktop runtime.");
  }
  return invoke<McpServerStatusInfo>("mcp_oauth_logout", { serverId });
}

/**
 * List discovered tools, resources, resource templates, and prompts across connected MCP servers.
 */
export async function mcpListCapabilities(
  onlyVaultEnabled: boolean | { onlyVaultEnabled?: boolean } = false,
): Promise<McpCapabilitiesSnapshot> {
  const flag =
    typeof onlyVaultEnabled === "boolean"
      ? onlyVaultEnabled
      : Boolean(onlyVaultEnabled?.onlyVaultEnabled);
  if (!isTauriRuntime()) {
    return {
      tools: [],
      resources: [],
      resource_templates: [],
      prompts: [],
    };
  }
  return invoke<McpCapabilitiesSnapshot>("mcp_list_capabilities", {
    onlyVaultEnabled: flag,
  });
}

/**
 * Execute a tool on a connected MCP server (enforces active Vault enablement in Rust).
 */
export async function mcpCallTool(
  serverId: string,
  toolName: string,
  args: Record<string, unknown> = {},
): Promise<McpToolCallResult> {
  if (!isTauriRuntime()) {
    throw new Error("MCP tool execution requires the Tauri desktop runtime.");
  }
  return invoke<McpToolCallResult>("mcp_call_tool", {
    serverId,
    toolName,
    args,
  });
}

/**
 * Read a resource URI from a connected MCP server (enforces active Vault enablement in Rust).
 */
export async function mcpReadResource(
  serverId: string,
  uri: string,
): Promise<McpReadResourceResult> {
  if (!isTauriRuntime()) {
    throw new Error("MCP resource reading requires the Tauri desktop runtime.");
  }
  return invoke<McpReadResourceResult>("mcp_read_resource", { serverId, uri });
}

/**
 * Hydrate a prompt template from a connected MCP server (enforces active Vault enablement in Rust).
 */
export async function mcpGetPrompt(
  serverId: string,
  name: string,
  args?: Record<string, string> | null,
): Promise<McpGetPromptResult> {
  if (!isTauriRuntime()) {
    throw new Error("MCP prompt hydration requires the Tauri desktop runtime.");
  }
  return invoke<McpGetPromptResult>("mcp_get_prompt", {
    serverId,
    name,
    args: args ?? null,
  });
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

/**
 * Open a native OS file picker for local video or image files, returning the chosen path.
 */
export async function pickMediaFile(
  kind: "video" | "image",
): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  const filters =
    kind === "video"
      ? [
          {
            name: "Videos",
            extensions: ["mp4", "webm", "mov", "m4v", "ogg", "ogv"],
          },
        ]
      : [
          {
            name: "Images",
            extensions: ["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp"],
          },
        ];
  const selected = await openDialog({
    directory: false,
    multiple: false,
    title: kind === "video" ? "Select Video" : "Select Image",
    filters,
  });
  return typeof selected === "string" ? selected : null;
}

/**
 * Open a native OS save dialog for `.zip` bundle exports.
 */
export async function pickExportZipPath(
  defaultFilename: string,
): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  const selected = await saveDialog({
    defaultPath: defaultFilename,
    title: "Export Note Bundle",
    filters: [{ name: "ZIP Archive", extensions: ["zip"] }],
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

export async function listenOpenMarkdownEvents(
  handler: (envelope: PendingOpenEnvelope) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  const unlisten: UnlistenFn = await listen<PendingOpenEnvelope>(
    "app:open-markdown",
    (evt) => {
      handler(evt.payload);
    },
  );
  return unlisten;
}

export async function listenMdDragState(
  handler: (state: MdDragState) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  const unlisten: UnlistenFn = await listen<MdDragState>(
    "app:md-drag-state",
    (evt) => {
      handler(evt.payload);
    },
  );
  return unlisten;
}

export async function listenDropMediaFiles(
  handler: (paths: string[]) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  const unlisten: UnlistenFn = await listen<string[]>(
    "app:drop-media-files",
    (evt) => {
      handler(evt.payload);
    },
  );
  return unlisten;
}

export async function listenExternalFsEvents(
  handler: (event: ExternalWatchEvent) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  const unlisten: UnlistenFn = await listen<ExternalWatchEvent>(
    "external:fs-event",
    (evt) => {
      handler(evt.payload);
    },
  );
  return unlisten;
}

export async function registerWindowCloseFlush(
  onFlushBeforeClose: () => Promise<boolean>,
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  const win = getCurrentWindow();
  let closing = false;
  const unlisten = await win.onCloseRequested(async (event) => {
    event.preventDefault();
    if (closing) {
      return;
    }
    closing = true;
    try {
      const canClose = await onFlushBeforeClose();
      if (canClose) {
        await win.destroy();
      } else {
        closing = false;
      }
    } catch {
      closing = false;
    }
  });
  return unlisten;
}

export async function forceCloseWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await getCurrentWindow().destroy();
}

export async function minimizeWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await getCurrentWindow().minimize();
}

export async function toggleMaximizeWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await getCurrentWindow().toggleMaximize();
}

export async function closeWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await getCurrentWindow().close();
}

export async function isWindowMaximized(): Promise<boolean> {
  if (!isTauriRuntime()) {
    return false;
  }
  return getCurrentWindow().isMaximized();
}

export async function startWindowDragging(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await getCurrentWindow().startDragging();
}

const SAFE_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif);(?:charset=[a-z0-9-]+;)?base64,[a-z0-9+/=\s]+$/i;

const SAFE_FAVICON_DATA_RE =
  /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);(?:charset=[a-z0-9-]+;)?base64,[a-z0-9+/=\s]+$/i;

const SAFE_UPLOAD_IMAGE_MIME_MAP: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/bmp": "bmp",
};

const SAFE_UPLOAD_IMAGE_EXTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "bmp",
]);

/**
 * Resolve a safe raster image extension for uploaded/pasted/dropped files,
 * rejecting SVGs (`image/svg+xml` / `.svg`) consistently with `SAFE_DATA_IMAGE_RE`.
 */
export function resolveSafeUploadImageExtension(file: File): string | null {
  const mime = file.type.trim().toLowerCase();
  const nameExt = file.name.split(".").pop()?.trim().toLowerCase() ?? "";
  if (mime === "image/svg+xml" || nameExt === "svg") {
    return null;
  }
  if (mime && mime in SAFE_UPLOAD_IMAGE_MIME_MAP) {
    if (nameExt && SAFE_UPLOAD_IMAGE_EXTS.has(nameExt)) {
      return nameExt;
    }
    return SAFE_UPLOAD_IMAGE_MIME_MAP[mime];
  }
  if (!mime && nameExt && SAFE_UPLOAD_IMAGE_EXTS.has(nameExt)) {
    return nameExt;
  }
  if (mime.startsWith("image/") && nameExt && SAFE_UPLOAD_IMAGE_EXTS.has(nameExt)) {
    return nameExt;
  }
  return null;
}

const SAFE_UPLOAD_VIDEO_MIME_MAP: Record<string, string> = {
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "video/x-m4v": "m4v",
  "video/ogg": "ogg",
  "application/ogg": "ogg",
};

const SAFE_UPLOAD_VIDEO_EXTS = new Set([
  "mp4",
  "webm",
  "mov",
  "m4v",
  "ogg",
  "ogv",
]);

/**
 * Resolve a safe video extension for uploaded files in non-Tauri browser fallback mode.
 */
export function resolveSafeUploadVideoExtension(file: File): string | null {
  const mime = file.type.trim().toLowerCase();
  const hasDot = file.name.includes(".");
  const nameExt = hasDot
    ? file.name.split(".").pop()?.trim().toLowerCase() ?? ""
    : "";
  if (mime && mime in SAFE_UPLOAD_VIDEO_MIME_MAP) {
    if (nameExt && SAFE_UPLOAD_VIDEO_EXTS.has(nameExt)) {
      return nameExt;
    }
    return SAFE_UPLOAD_VIDEO_MIME_MAP[mime];
  }
  if (!mime && nameExt && SAFE_UPLOAD_VIDEO_EXTS.has(nameExt)) {
    return nameExt;
  }
  if (mime.startsWith("video/") && nameExt && SAFE_UPLOAD_VIDEO_EXTS.has(nameExt)) {
    return nameExt;
  }
  return null;
}

/**
 * Sanitize a remote image or favicon URL (such as Bookmark favicons) so only `http:`, `https:`,
 * or safe raster/icon `data:image/*` base64 URIs are allowed.
 */
export function sanitizeRemoteImageSrc(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    trimmed.startsWith("//")
  ) {
    return null;
  }
  if (/^data:/i.test(trimmed)) {
    return SAFE_FAVICON_DATA_RE.test(trimmed) ? trimmed : null;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.href;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Resolve a safe vault-relative POSIX path relative to `noteRelPath`.
 * Returns `null` if the path attempts to escape the Vault root or contains invalid characters.
 */
export function resolveSafeVaultRelativePath(
  noteRelPath: string,
  relSrc: string,
): string | null {
  const trimmed = relSrc.trim();
  if (
    !trimmed ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    trimmed.includes(":")
  ) {
    return null;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return null;
  }

  const noteParts = noteRelPath
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .slice(0, -1);
  const relParts = trimmed.replace(/\\/g, "/").split("/");
  const combined = [...noteParts];

  for (const part of relParts) {
    if (!part || part === ".") {
      continue;
    }
    if (part === "..") {
      if (combined.length === 0) {
        return null;
      }
      combined.pop();
    } else {
      combined.push(part);
    }
  }

  if (combined.length === 0) {
    return null;
  }
  return combined.join("/");
}

/**
 * Validate whether an image/cover reference is safe (`https:`, `http:`, safe raster `data:image/*`,
 * or a non-escaping vault-relative path). Rejects `javascript:`, `file:`, `asset:`, `data:image/svg+xml`, etc.
 */
export function isSafeAssetReference(
  src: string,
  noteRelPath = "untitled.md",
): boolean {
  const trimmed = src.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed) || trimmed.startsWith("//")) {
    return false;
  }
  if (/^data:/i.test(trimmed)) {
    return SAFE_DATA_IMAGE_RE.test(trimmed);
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  }
  return resolveSafeVaultRelativePath(noteRelPath, trimmed) !== null;
}

/**
 * Resolve a cover or image source (safe remote HTTP(S) URL, raster data URI, or vault-relative path).
 * Returns `""` if the source uses a disallowed scheme or escapes the vault.
 */
export function resolveVaultAssetSrc(
  vaultPath: string | null,
  noteRelPath: string,
  src: string,
): string {
  const trimmed = src.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed) || trimmed.startsWith("//")) {
    return "";
  }
  if (/^data:/i.test(trimmed)) {
    return SAFE_DATA_IMAGE_RE.test(trimmed) ? trimmed : "";
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.href;
      }
    } catch {
      return "";
    }
    return "";
  }

  const resolvedRel = resolveSafeVaultRelativePath(noteRelPath, trimmed);
  if (!resolvedRel) {
    return "";
  }
  if (!vaultPath || !isTauriRuntime()) {
    return resolvedRel;
  }
  const normVault = vaultPath.replace(/[\\/]+$/, "");
  const sep = normVault.includes("\\") ? "\\" : "/";
  const absPath = `${normVault}${sep}${resolvedRel.split("/").join(sep)}`;
  return convertFileSrc(absPath);
}
