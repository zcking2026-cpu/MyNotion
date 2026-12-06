pub mod ai;
pub mod app_paths;
pub mod index;
pub mod llm;
pub mod mcp;
pub mod os_assoc;
pub mod secrets;
pub mod vault;

use ai::SnapshotStore;
use app_paths::AppPaths;
use index::{GlobalDb, IndexError, VaultDb};
use llm::StreamRegistry;
use mcp::McpManager;
use secrets::SecretStore;
use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::Manager;
use vault::{
    ExternalFileRegistry, OpenDeliveryState, SelfWriteTracker, VaultError, VaultFs, VaultWatcher,
};

impl From<IndexError> for VaultError {
    fn from(err: IndexError) -> Self {
        match err {
            IndexError::Vault(v) => v,
            IndexError::Io(io) => VaultError::Io(io),
            other => VaultError::Database(other.to_string()),
        }
    }
}

/// Active Vault filesystem handle, SQLite FTS5 index, and live file watcher.
pub struct ActiveVault {
    pub fs: VaultFs,
    pub db: VaultDb,
    pub watcher: VaultWatcher,
}

/// Shared application state managed by Tauri.
pub struct AppState {
    pub app_paths: AppPaths,
    pub global_db: GlobalDb,
    pub secrets: SecretStore,
    pub llm_streams: StreamRegistry,
    pub ai_snapshots: SnapshotStore,
    pub mcp: McpManager,
    pub active_vault: Mutex<Option<ActiveVault>>,
    pub self_writes: Arc<SelfWriteTracker>,
    pub open_delivery: Mutex<OpenDeliveryState>,
    pub external_files: Arc<ExternalFileRegistry>,
}

impl AppState {
    /// Construct application state with an explicit `AppPaths` root, returning any DB setup error.
    pub fn try_new(app_paths: AppPaths) -> Result<Self, IndexError> {
        let global_dir = app_paths.ensure_global_dir()?;
        let global_db = GlobalDb::open(&global_dir.join("global.sqlite"))?;
        let secrets = SecretStore::for_global_dir(&global_dir);
        let mcp = McpManager::new(global_db.clone(), secrets.clone());
        Ok(Self {
            app_paths,
            global_db,
            secrets,
            llm_streams: StreamRegistry::default(),
            ai_snapshots: SnapshotStore::default(),
            mcp,
            active_vault: Mutex::new(None),
            self_writes: Arc::new(SelfWriteTracker::default()),
            open_delivery: Mutex::new(OpenDeliveryState::default()),
            external_files: Arc::new(ExternalFileRegistry::new()),
        })
    }

    /// Construct application state with an explicit `AppPaths` root.
    pub fn new(app_paths: AppPaths) -> Self {
        Self::try_new(app_paths).expect("failed to initialize MyNotion global database")
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new(AppPaths::resolve_default())
    }
}

pub mod commands {
    use crate::ai::{
        execute_vault_tool_with_max_versions, list_vault_tool_definitions as list_vault_tools_impl,
        revert_ai_snapshot_with_deps, VaultToolDefinition, VaultToolResult,
    };
    use crate::app_paths::{sha256_hex, strip_windows_verbatim, AppPaths};
    use crate::index::db::rel_paths_match;
    use crate::index::{
        ApprovalPolicy, BacklinkHit, ChatMessageRecord, ChatSessionRecord, DatabaseQuery,
        DatabaseRow, DatabaseViewSchema, GlobalDb, LlmProviderRecord, McpVaultOverrideRecord,
        NoteVersionDetail, NoteVersionSummary, RecentVault, SearchHit, SearchQuery, TaskFilter,
        TaskItem, ToolApprovalRecord, VaultDb,
    };
    use crate::llm::{
        delete_llm_provider_impl, list_llm_providers_impl, llm_abort_stream_impl,
        llm_stream_chat_impl, llm_test_connection_impl, save_llm_provider_impl, LlmChatRequest,
        LlmConnectionTestResult, LlmError, LlmStreamEvent, SaveLlmProviderInput,
    };
    use crate::mcp::{
        export_mcp_servers_json, McpCapabilitiesSnapshot, McpGetPromptResult,
        McpReadResourceResult, McpServerStatusInfo, McpToolCallResult,
    };
    use crate::os_assoc::MarkdownAssociationStatus;
    use crate::vault::fs::is_markdown_filename;
    use crate::vault::{
        apply_move_plan, export_note_bundle as export_note_bundle_impl, extract_note_meta,
        fetch_bookmark_metadata as fetch_bookmark_impl, ingest_os_markdown_paths,
        is_external_markdown_extension, is_safe_raster_image_extension,
        move_page_subtree as move_page_subtree_impl, patch_yaml_frontmatter, plan_move_or_rename,
        BookmarkError, BookmarkMetadata, ExportFormat, ExportReceipt, ExternalMarkdownFile,
        ExternalWriteMode, ExternalWriteOutcome, ImportedExternalNote, MarkdownOpenTarget,
        MovePlan, MoveReceipt, NoteFileContent, PageSubtreeMoveInput, PageSubtreeMoveReceipt,
        RegisterOpenListenerResult, SavedAsset, SelfWriteTracker, VaultError, VaultFs,
        VaultPromotionList, VaultTreeNode, VaultWatchEvent, VaultWatcher, WriteReceipt,
    };
    use crate::{ActiveVault, AppState};
    use serde::Serialize;
    use std::collections::HashMap;
    use std::ffi::OsString;
    use std::path::{Path, PathBuf};
    use tauri::ipc::Channel;
    use tauri::{AppHandle, Emitter, Manager, State};
    use tauri_plugin_dialog::DialogExt;

    const VERSION_RETENTION_SETTING_KEY: &str = "versions.max_per_note";
    const DEFAULT_MAX_VERSIONS: usize = 30;
    const MIN_MAX_VERSIONS: usize = 5;
    const MAX_MAX_VERSIONS: usize = 200;
    const CHECKPOINT_MIN_INTERVAL_MS: i64 = 180_000;

    /// Read the per-note version retention limit from `global.sqlite` (default 30, clamped 5..=200).
    pub fn read_max_versions(global_db: &GlobalDb) -> usize {
        global_db
            .get_setting(VERSION_RETENTION_SETTING_KEY)
            .ok()
            .flatten()
            .and_then(|raw| raw.trim().parse::<usize>().ok())
            .unwrap_or(DEFAULT_MAX_VERSIONS)
            .clamp(MIN_MAX_VERSIONS, MAX_MAX_VERSIONS)
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize)]
    pub struct AppHealthInfo {
        pub version: String,
        pub platform: String,
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize)]
    pub struct VaultInfo {
        pub root_path: String,
        pub vault_hash: String,
        pub app_data_dir: String,
    }

    /// Return application version and host operating system identifier.
    #[tauri::command]
    pub fn app_health() -> AppHealthInfo {
        AppHealthInfo {
            version: env!("CARGO_PKG_VERSION").to_string(),
            platform: std::env::consts::OS.to_string(),
        }
    }

    /// Inspect Windows HKCU `.md`/`.markdown` file association status for the running executable.
    #[tauri::command]
    pub fn get_markdown_association_status() -> Result<MarkdownAssociationStatus, String> {
        crate::os_assoc::get_markdown_association_status()
    }

    /// Register MyNotion in per-user Windows HKCU registry for `.md` and `.markdown` files (zero UAC).
    #[tauri::command]
    pub fn register_markdown_association() -> Result<MarkdownAssociationStatus, String> {
        crate::os_assoc::register_markdown_association()
    }

    /// Remove MyNotion-owned Windows HKCU `.md`/`.markdown` association keys and values.
    #[tauri::command]
    pub fn unregister_markdown_association() -> Result<MarkdownAssociationStatus, String> {
        crate::os_assoc::unregister_markdown_association()
    }

    /// Open Windows Default Apps settings (`ms-settings:defaultapps`) without spawning a console window.
    #[tauri::command]
    pub fn open_windows_default_apps_settings() -> Result<(), String> {
        crate::os_assoc::open_windows_default_apps_settings()
    }

    /// Open an existing directory as the active Vault, sync its SQLite index, and start its watcher.
    #[tauri::command]
    pub fn open_vault(
        path: String,
        state: State<'_, AppState>,
        app: AppHandle,
    ) -> Result<VaultInfo, VaultError> {
        let fs = VaultFs::open(PathBuf::from(path))?;
        activate_vault(&state, &app, fs)
    }

    /// Create a new starter Vault with 6 clean nested sample Markdown pages, index it, and open it.
    #[tauri::command]
    pub fn create_starter_vault(
        path: String,
        state: State<'_, AppState>,
        app: AppHandle,
    ) -> Result<VaultInfo, VaultError> {
        let fs = VaultFs::create_starter_vault(PathBuf::from(path))?;
        activate_vault(&state, &app, fs)
    }

    /// Return the nested folder & Markdown file tree for the active Vault.
    #[tauri::command]
    pub fn list_vault_tree(state: State<'_, AppState>) -> Result<Vec<VaultTreeNode>, VaultError> {
        active_fs(&state)?.list_tree()
    }

    /// Read a UTF-8 Markdown note from the active Vault, optionally verifying
    /// `expected_vault_hash` while holding the `ActiveVault` lock.
    #[tauri::command]
    pub fn read_note_file(
        rel_path: String,
        expected_vault_hash: Option<String>,
        state: State<'_, AppState>,
    ) -> Result<NoteFileContent, VaultError> {
        read_note_file_with_state(&state, &rel_path, expected_vault_hash.as_deref())
    }

    pub fn read_note_file_with_state(
        state: &AppState,
        rel_path: &str,
        expected_vault_hash: Option<&str>,
    ) -> Result<NoteFileContent, VaultError> {
        active_fs_matching_hash(state, expected_vault_hash)?.read_note(rel_path)
    }

    /// Register a frontend open-request listener generation and replay pending unacknowledged
    /// envelopes non-destructively.
    #[tauri::command]
    pub fn register_open_listener(
        subscription_gen: u64,
        state: State<'_, AppState>,
    ) -> RegisterOpenListenerResult {
        state
            .open_delivery
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .register_listener(subscription_gen)
    }

    /// Acknowledge processed `"app:open-markdown"` envelopes for the active `listener_id`.
    #[tauri::command]
    pub fn ack_open_requests(
        listener_id: u64,
        request_ids: Vec<u64>,
        state: State<'_, AppState>,
    ) {
        state
            .open_delivery
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .ack_requests(listener_id, &request_ids);
    }

    /// Unregister a frontend open-request listener generation safely.
    #[tauri::command]
    pub fn unregister_open_listener(subscription_gen: u64, state: State<'_, AppState>) {
        state
            .open_delivery
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .unregister_listener(subscription_gen);
    }

    pub fn close_vault_with_state(state: &AppState) {
        let mut guard = state
            .active_vault
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = None;
        state.self_writes.clear();
    }

    /// Close the active Vault (stopping its watcher and closing DB handles) while keeping
    /// open standalone external grants and the external watcher intact.
    #[tauri::command]
    pub fn close_vault(state: State<'_, AppState>) {
        close_vault_with_state(&state);
    }

    /// List open standalone external `.md` grants that fall inside the active Vault
    /// without revoking any grant.
    #[tauri::command]
    pub fn list_vault_promotion_candidates(
        state: State<'_, AppState>,
    ) -> Result<VaultPromotionList, VaultError> {
        let (root, vault_hash) = active_vault_root_and_hash(&state)
            .ok_or(VaultError::NoActiveVault)?;
        Ok(state
            .external_files
            .list_promotion_candidates(&root, &vault_hash))
    }

    /// Open a native OS multi-select Markdown file picker and ingest chosen `.md`/`.markdown` files.
    #[tauri::command]
    pub async fn pick_and_open_markdown_files(
        app: AppHandle,
        state: State<'_, AppState>,
    ) -> Result<Vec<MarkdownOpenTarget>, VaultError> {
        let registry = state.external_files.clone();
        let active_info = active_vault_root_and_hash(&state);
        tokio::task::spawn_blocking(move || {
            let Some(selected) = app
                .dialog()
                .file()
                .add_filter("Markdown Files", &["md", "markdown"])
                .blocking_pick_files()
            else {
                return Ok(Vec::new());
            };
            let raw_paths: Vec<OsString> = selected
                .into_iter()
                .filter_map(|fp| fp.into_path().ok().map(PathBuf::into_os_string))
                .collect();
            ingest_os_markdown_paths(
                &registry,
                active_info.as_ref().map(|(r, h)| (r.as_path(), h.as_str())),
                &raw_paths,
                None,
            )
        })
        .await
        .map_err(|err| VaultError::Io(std::io::Error::other(err.to_string())))?
    }

    /// Read a granted standalone external Markdown file via handle-bound validation and ensure
    /// its parent directory is watched.
    #[tauri::command]
    pub fn read_external_markdown(
        external_id: String,
        state: State<'_, AppState>,
    ) -> Result<ExternalMarkdownFile, VaultError> {
        state.external_files.read_external_markdown(&external_id)
    }

    /// Atomically write or restore a granted standalone external Markdown file under explicit
    /// `Normal` / `KeepMine` / `Restore` commit semantics.
    #[tauri::command]
    pub fn write_external_markdown(
        external_id: String,
        content: String,
        mode: ExternalWriteMode,
        state: State<'_, AppState>,
    ) -> Result<ExternalWriteOutcome, VaultError> {
        state
            .external_files
            .write_external_markdown(&external_id, &content, mode)
    }

    /// Revoke an open standalone external grant and unwatch its parent directory if unused.
    #[tauri::command]
    pub fn close_external_markdown(external_id: String, state: State<'_, AppState>) {
        state.external_files.revoke_grant(&external_id);
    }

    /// Validate a relative media asset under a granted external `.md` file's parent directory,
    /// allow ONLY that single file in Tauri's asset protocol scope, and return its canonical path.
    #[tauri::command]
    pub fn resolve_external_media_asset(
        external_id: String,
        rel_src: String,
        app: AppHandle,
        state: State<'_, AppState>,
    ) -> Result<String, VaultError> {
        let final_asset_path = state
            .external_files
            .resolve_external_media_path(&external_id, &rel_src)?;
        allow_external_asset_file(&app, &final_asset_path)?;
        Ok(final_asset_path.to_string_lossy().to_string())
    }

    /// Import a granted standalone external Markdown file (or `content_override`) and its safe
    /// relative media into the active Vault while verifying `expected_vault_hash` under lock.
    #[tauri::command]
    pub async fn import_external_markdown_to_vault(
        external_id: String,
        expected_vault_hash: String,
        target_folder_rel: String,
        content_override: Option<String>,
        state: State<'_, AppState>,
    ) -> Result<ImportedExternalNote, VaultError> {
        import_external_markdown_to_vault_with_state(
            &state,
            &external_id,
            &expected_vault_hash,
            &target_folder_rel,
            content_override,
        )
        .await
    }

    pub async fn import_external_markdown_to_vault_with_state(
        state: &AppState,
        external_id: &str,
        expected_vault_hash: &str,
        target_folder_rel: &str,
        content_override: Option<String>,
    ) -> Result<ImportedExternalNote, VaultError> {
        let (fs, db, vault_hash) = active_fs_and_db_matching_hash(state, expected_vault_hash)?;
        let registry = state.external_files.clone();
        let self_writes = state.self_writes.clone();
        let ext_id = external_id.to_string();
        let folder_rel = target_folder_rel.to_string();

        tokio::task::spawn_blocking(move || {
            registry.import_to_vault(
                &ext_id,
                &fs,
                &db,
                &self_writes,
                &vault_hash,
                &folder_rel,
                content_override.as_deref(),
            )
        })
        .await
        .map_err(|err| VaultError::Io(std::io::Error::other(err.to_string())))?
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct DragDropClassification {
        pub md_paths: Vec<OsString>,
        pub media_paths: Vec<String>,
        pub skipped_count: usize,
    }

    pub fn format_mixed_drop_skipped_notice(skipped_count: usize) -> Option<String> {
        if skipped_count == 0 {
            None
        } else if skipped_count == 1 {
            Some("Skipped 1 non-Markdown file.".to_string())
        } else {
            Some(format!("Skipped {skipped_count} non-Markdown files."))
        }
    }

    pub fn ingest_and_deliver_markdown_paths<R: tauri::Runtime>(
        state: &AppState,
        app: &AppHandle<R>,
        raw_paths: &[OsString],
        base_cwd: Option<&Path>,
    ) -> crate::vault::external::IngestMarkdownReport {
        ingest_and_deliver_markdown_paths_with_notices(
            state,
            app,
            raw_paths,
            base_cwd,
            Vec::new(),
        )
    }

    pub fn ingest_and_deliver_markdown_paths_with_notices<R: tauri::Runtime>(
        state: &AppState,
        app: &AppHandle<R>,
        raw_paths: &[OsString],
        base_cwd: Option<&Path>,
        extra_notices: Vec<String>,
    ) -> crate::vault::external::IngestMarkdownReport {
        let active_info = active_vault_root_and_hash(state);
        let mut report = crate::vault::external::ingest_os_markdown_paths_with_diagnostics(
            &state.external_files,
            active_info.as_ref().map(|(r, h)| (r.as_path(), h.as_str())),
            raw_paths,
            base_cwd,
        );
        report.notices.extend(extra_notices);
        if !report.targets.is_empty() || !report.notices.is_empty() {
            let queued = {
                let mut delivery = state
                    .open_delivery
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                delivery.enqueue_with_notices(report.targets.clone(), report.notices.clone())
            };
            if let Some((envelope, true)) = queued {
                let _ = app.emit("app:open-markdown", envelope);
            }
        }
        report
    }

    pub fn classify_drag_drop_paths(paths: &[PathBuf]) -> DragDropClassification {
        let md_paths: Vec<OsString> = paths
            .iter()
            .filter(|p| {
                is_external_markdown_extension(p)
                    && std::fs::metadata(p).is_ok_and(|m| m.is_file())
            })
            .map(|p| p.as_os_str().to_os_string())
            .collect();
        if !md_paths.is_empty() {
            let skipped_count = paths.len().saturating_sub(md_paths.len());
            return DragDropClassification {
                md_paths,
                media_paths: Vec::new(),
                skipped_count,
            };
        }

        let mut media_paths = Vec::new();
        for p in paths {
            if !is_safe_raster_image_extension(p) {
                continue;
            }
            if !std::fs::metadata(p).is_ok_and(|m| m.is_file()) {
                continue;
            }
            if let Ok(canon) = std::fs::canonicalize(p) {
                let clean = strip_windows_verbatim(&canon);
                if is_safe_raster_image_extension(&clean) {
                    media_paths.push(clean.to_string_lossy().to_string());
                }
            }
        }
        let skipped_count = paths.len().saturating_sub(media_paths.len());
        DragDropClassification {
            md_paths: Vec::new(),
            media_paths,
            skipped_count,
        }
    }

    /// Atomically write a Markdown note while suppressing self-write watcher echoes,
    /// updating the SQLite + FTS5 index, and recording periodic `"checkpoint"` snapshots.
    #[tauri::command]
    pub fn write_note_file(
        rel_path: String,
        content: String,
        state: State<'_, AppState>,
    ) -> Result<WriteReceipt, VaultError> {
        let (fs, db) = active_fs_and_db(&state)?;
        write_note_file_with_deps(
            &fs,
            &db,
            &state.self_writes,
            &state.global_db,
            &rel_path,
            &content,
        )
    }

    /// List version history summaries for a Vault note, newest first.
    #[tauri::command]
    pub fn list_note_versions(
        rel_path: String,
        state: State<'_, AppState>,
    ) -> Result<Vec<NoteVersionSummary>, VaultError> {
        let (fs, db) = active_fs_and_db(&state)?;
        list_note_versions_with_deps(&fs, &db, &rel_path)
    }

    /// Fetch full version content and metadata by `version_id`.
    #[tauri::command]
    pub fn get_note_version(
        version_id: i64,
        state: State<'_, AppState>,
    ) -> Result<Option<NoteVersionDetail>, VaultError> {
        Ok(active_db(&state)?.get_note_version(version_id)?)
    }

    /// Save a version snapshot for `rel_path` from either an explicit in-memory buffer or disk.
    #[tauri::command]
    pub fn save_note_version(
        rel_path: String,
        reason: String,
        content: Option<String>,
        state: State<'_, AppState>,
    ) -> Result<Option<NoteVersionSummary>, VaultError> {
        let (fs, db) = active_fs_and_db(&state)?;
        save_note_version_with_deps(&fs, &db, &state.global_db, &rel_path, &reason, content)
    }

    /// Snapshot current disk content as `"pre_restore"` and restore the chosen `version_id`
    /// atomically with self-write tracking and SQLite re-index.
    #[tauri::command]
    pub fn restore_note_version(
        rel_path: String,
        version_id: i64,
        state: State<'_, AppState>,
    ) -> Result<NoteFileContent, VaultError> {
        let (fs, db) = active_fs_and_db(&state)?;
        restore_note_version_with_deps(
            &fs,
            &db,
            &state.self_writes,
            &state.global_db,
            &rel_path,
            version_id,
        )
    }

    /// Delete a specific version snapshot by `version_id`.
    #[tauri::command]
    pub fn delete_note_version(
        version_id: i64,
        state: State<'_, AppState>,
    ) -> Result<(), VaultError> {
        active_db(&state)?.delete_note_version(version_id)?;
        Ok(())
    }

    /// Persist the global per-note version retention cap (`5..=200`) and prune the active Vault.
    #[tauri::command]
    pub fn set_version_retention_limit(
        max_versions: usize,
        state: State<'_, AppState>,
    ) -> Result<usize, VaultError> {
        let maybe_db = active_db(&state).ok();
        set_version_retention_limit_with_deps(&state.global_db, maybe_db.as_ref(), max_versions)
    }

    /// Create a new note inside `dir_rel` with a collision-safe filename from `title`
    /// and index it immediately.
    #[tauri::command]
    pub fn create_note_file(
        dir_rel: String,
        title: String,
        initial_content: Option<String>,
        state: State<'_, AppState>,
    ) -> Result<NoteFileContent, VaultError> {
        let (fs, db) = active_fs_and_db(&state)?;
        let rel_path = fs.allocate_unique_note_path(&dir_rel, &title)?;
        let content = match initial_content {
            Some(raw) => raw,
            None => build_default_note_content(&title),
        };
        let receipt = write_note_with_tracking(&fs, &state.self_writes, &rel_path, &content)?;
        let meta = extract_note_meta(&receipt.rel_path, &content);
        db.index_note(&meta, &receipt.hash, receipt.mtime_ms)?;
        Ok(NoteFileContent {
            rel_path: receipt.rel_path,
            content,
            hash: receipt.hash,
            mtime_ms: receipt.mtime_ms,
        })
    }

    /// Create a folder (including missing parent segments) inside the active Vault.
    #[tauri::command]
    pub fn create_folder(
        rel_path: String,
        state: State<'_, AppState>,
    ) -> Result<String, VaultError> {
        active_fs(&state)?.create_folder(&rel_path)
    }

    /// Soft-delete a Vault note or folder into the operating system's Trash / Recycle Bin
    /// and purge matching entries from the Vault index.
    #[tauri::command]
    pub fn delete_vault_entry(
        rel_path: String,
        state: State<'_, AppState>,
    ) -> Result<(), VaultError> {
        let (fs, db) = active_fs_and_db(&state)?;
        let (_, norm) = fs.resolve_safe(&rel_path)?;
        fs.delete_to_trash(&norm)?;
        db.remove_path_or_prefix(&norm)?;
        Ok(())
    }

    /// Save binary image/media bytes into Vault-root `assets/` and return Markdown-relative path.
    #[tauri::command]
    pub fn save_vault_asset(
        note_rel_path: String,
        bytes: Vec<u8>,
        ext: String,
        state: State<'_, AppState>,
    ) -> Result<SavedAsset, VaultError> {
        active_fs(&state)?.save_asset(&note_rel_path, &bytes, &ext)
    }

    /// Stream an image or video file from an OS filesystem path into Vault-root `assets/`
    /// and return its Markdown-relative link, optionally verifying `expected_vault_hash`
    /// while holding the `ActiveVault` lock.
    #[tauri::command]
    pub async fn import_vault_asset_from_path(
        note_rel_path: String,
        source_abs_path: String,
        expected_vault_hash: Option<String>,
        state: State<'_, AppState>,
    ) -> Result<SavedAsset, VaultError> {
        import_vault_asset_from_path_with_state(
            &state,
            &note_rel_path,
            &source_abs_path,
            expected_vault_hash.as_deref(),
        )
        .await
    }

    pub async fn import_vault_asset_from_path_with_state(
        state: &AppState,
        note_rel_path: &str,
        source_abs_path: &str,
        expected_vault_hash: Option<&str>,
    ) -> Result<SavedAsset, VaultError> {
        let fs = active_fs_matching_hash(state, expected_vault_hash)?;
        let note_rel = note_rel_path.to_string();
        let src_path = PathBuf::from(source_abs_path);
        tokio::task::spawn_blocking(move || fs.import_asset_from_path(&note_rel, &src_path))
            .await
            .map_err(|err| VaultError::Io(std::io::Error::other(err.to_string())))?
    }

    /// Export a Vault note and its sandbox-validated media assets into a self-contained `.zip` bundle.
    #[tauri::command]
    pub async fn export_note_bundle(
        rel_path: String,
        format: ExportFormat,
        dest_zip_path: String,
        state: State<'_, AppState>,
    ) -> Result<ExportReceipt, VaultError> {
        let fs = active_fs(&state)?;
        tokio::task::spawn_blocking(move || {
            export_note_bundle_impl(&fs, &rel_path, format, Path::new(&dest_zip_path))
        })
        .await
        .map_err(|err| VaultError::Io(std::io::Error::other(err.to_string())))?
    }

    /// Full-text search across notes with optional Frontmatter, tag, and folder filters.
    #[tauri::command]
    pub fn search_notes(
        query: SearchQuery,
        state: State<'_, AppState>,
    ) -> Result<Vec<SearchHit>, VaultError> {
        Ok(active_db(&state)?.search_notes(query)?)
    }

    /// Return incoming `[[wikilinks]]` referencing `target_rel_path`.
    #[tauri::command]
    pub fn get_backlinks(
        target_rel_path: String,
        state: State<'_, AppState>,
    ) -> Result<Vec<BacklinkHit>, VaultError> {
        Ok(active_db(&state)?.get_backlinks(&target_rel_path)?)
    }

    /// Extract `- [ ]` / `- [x]` tasks across the active Vault.
    #[tauri::command]
    pub fn extract_tasks(
        filter: Option<TaskFilter>,
        state: State<'_, AppState>,
    ) -> Result<Vec<TaskItem>, VaultError> {
        Ok(active_db(&state)?.extract_tasks(filter.unwrap_or_default())?)
    }

    /// Preview a transactional note move/rename with updated asset paths and incoming wikilink diffs.
    #[tauri::command]
    pub fn plan_move_note(
        from_rel: String,
        to_rel: String,
        state: State<'_, AppState>,
    ) -> Result<MovePlan, VaultError> {
        let (fs, db) = active_fs_and_db(&state)?;
        plan_move_or_rename(&fs, &db, &from_rel, &to_rel)
    }

    /// Atomically apply a previewed note move/rename, suppressing self-write echoes and syncing SQLite.
    #[tauri::command]
    pub fn apply_move_note(
        plan: MovePlan,
        state: State<'_, AppState>,
    ) -> Result<MoveReceipt, VaultError> {
        let (fs, db) = active_fs_and_db(&state)?;
        apply_move_with_tracking_and_index(&fs, &db, &state.self_writes, &plan)
    }

    /// Atomically move or rename a Notion page subtree (parent `.md` + companion directory + child pages).
    #[tauri::command]
    pub fn move_page_subtree(
        input: PageSubtreeMoveInput,
        state: State<'_, AppState>,
    ) -> Result<PageSubtreeMoveReceipt, VaultError> {
        let (fs, db) = active_fs_and_db(&state)?;
        move_page_subtree_impl(&fs, &db, &state.self_writes, &input)
    }

    /// Fetch webpage OpenGraph/HTML metadata with strict SSRF checks and offline fallback.
    #[tauri::command]
    pub async fn fetch_bookmark_metadata(url: String) -> Result<BookmarkMetadata, BookmarkError> {
        fetch_bookmark_impl(&url).await
    }

    /// Search the public web via Bing RSS (with fallback) and return structured results.
    #[tauri::command]
    pub async fn web_search(
        query: String,
        limit: Option<usize>,
    ) -> Result<crate::ai::WebSearchResponse, String> {
        crate::ai::web_search(&query, limit).await
    }

    /// Fetch a public web page with strict SSRF protection and extract readable text.
    #[tauri::command]
    pub async fn web_fetch(
        url: String,
        max_chars: Option<usize>,
    ) -> Result<crate::ai::WebFetchResponse, String> {
        crate::ai::web_fetch(&url, max_chars).await
    }

    /// List recently opened Vaults from AppData `global.sqlite`.
    #[tauri::command]
    pub fn get_recent_vaults(state: State<'_, AppState>) -> Result<Vec<RecentVault>, VaultError> {
        Ok(state.global_db.get_recent_vaults()?)
    }

    /// Read a global UI/app setting from `global.sqlite`.
    #[tauri::command]
    pub fn get_global_setting(
        key: String,
        state: State<'_, AppState>,
    ) -> Result<Option<String>, VaultError> {
        Ok(state.global_db.get_setting(&key)?)
    }

    /// Persist a global UI/app setting in `global.sqlite`.
    #[tauri::command]
    pub fn set_global_setting(
        key: String,
        value: String,
        state: State<'_, AppState>,
    ) -> Result<(), VaultError> {
        state.global_db.set_setting(&key, &value)?;
        Ok(())
    }

    /// Get persisted outline heading fold IDs for a note in the active Vault.
    #[tauri::command]
    pub fn get_fold_state(
        rel_path: String,
        state: State<'_, AppState>,
    ) -> Result<Vec<String>, VaultError> {
        Ok(active_db(&state)?.get_fold_state(&rel_path)?)
    }

    /// Persist outline heading fold IDs for a note in the active Vault.
    #[tauri::command]
    pub fn set_fold_state(
        rel_path: String,
        collapsed_ids: Vec<String>,
        state: State<'_, AppState>,
    ) -> Result<(), VaultError> {
        active_db(&state)?.set_fold_state(&rel_path, &collapsed_ids)?;
        Ok(())
    }

    /// Atomically patch YAML Frontmatter properties on a note without modifying body bytes
    /// and immediately re-index the note in AppData SQLite.
    #[tauri::command]
    pub fn patch_note_frontmatter(
        rel_path: String,
        updates: serde_json::Map<String, serde_json::Value>,
        state: State<'_, AppState>,
    ) -> Result<WriteReceipt, VaultError> {
        let (fs, db) = active_fs_and_db(&state)?;
        patch_note_frontmatter_with_tracking_and_index(
            &fs,
            &db,
            &state.self_writes,
            &rel_path,
            &updates,
        )
    }

    /// Query indexed notes for folder-level or embedded Table/Kanban Database views.
    #[tauri::command]
    pub fn query_database_notes(
        query: DatabaseQuery,
        state: State<'_, AppState>,
    ) -> Result<Vec<DatabaseRow>, VaultError> {
        Ok(active_db(&state)?.query_database_notes(query)?)
    }

    /// Read a folder's persisted Database view schema from AppData SQLite (`folder_views`).
    #[tauri::command]
    pub fn get_folder_view_schema(
        folder_rel: String,
        state: State<'_, AppState>,
    ) -> Result<Option<DatabaseViewSchema>, VaultError> {
        let raw = active_db(&state)?.get_folder_view_schema(&folder_rel)?;
        match raw {
            Some(json) => {
                let parsed = serde_json::from_str::<DatabaseViewSchema>(&json)
                    .map_err(|err| VaultError::Database(err.to_string()))?;
                Ok(Some(parsed))
            }
            None => Ok(None),
        }
    }

    /// Persist a folder's Database view schema in AppData SQLite (`folder_views`).
    #[tauri::command]
    pub fn save_folder_view_schema(
        folder_rel: String,
        schema: DatabaseViewSchema,
        state: State<'_, AppState>,
    ) -> Result<(), String> {
        let db = active_db(&state).map_err(|err| err.to_string())?;
        let json = serde_json::to_string(&schema).map_err(|err| err.to_string())?;
        db.save_folder_view_schema(&folder_rel, &json)
            .map_err(|err| err.to_string())?;
        Ok(())
    }

    /// List all configured LLM provider profiles (never returning raw API keys).
    #[tauri::command]
    pub fn list_llm_providers(
        state: State<'_, AppState>,
    ) -> Result<Vec<LlmProviderRecord>, LlmError> {
        list_llm_providers_impl(&state.global_db)
    }

    /// Create or update an LLM provider profile, storing any API key in `SecretStore`.
    #[tauri::command]
    pub fn save_llm_provider(
        input: SaveLlmProviderInput,
        state: State<'_, AppState>,
    ) -> Result<LlmProviderRecord, LlmError> {
        save_llm_provider_impl(&state.global_db, &state.secrets, input)
    }

    /// Delete an LLM provider profile and its stored secret.
    #[tauri::command]
    pub fn delete_llm_provider(id: String, state: State<'_, AppState>) -> Result<(), LlmError> {
        delete_llm_provider_impl(&state.global_db, &state.secrets, &id)
    }

    /// Probe connectivity and authentication against a configured LLM provider.
    #[tauri::command]
    pub async fn llm_test_connection(
        provider_id: String,
        state: State<'_, AppState>,
    ) -> Result<LlmConnectionTestResult, LlmError> {
        llm_test_connection_impl(&state.global_db, &state.secrets, &provider_id).await
    }

    /// Start an SSE streaming chat request, pushing normalized `LlmStreamEvent`s on `on_event`.
    #[tauri::command]
    pub async fn llm_stream_chat(
        request: LlmChatRequest,
        on_event: Channel<LlmStreamEvent>,
        state: State<'_, AppState>,
    ) -> Result<String, String> {
        llm_stream_chat_impl(
            &state.global_db,
            &state.secrets,
            &state.llm_streams,
            request,
            on_event,
        )
        .map_err(|err| err.to_string())
    }

    /// Cancel an in-flight LLM stream by `stream_id`.
    #[tauri::command]
    pub async fn llm_abort_stream(
        stream_id: String,
        state: State<'_, AppState>,
    ) -> Result<bool, String> {
        Ok(llm_abort_stream_impl(&state.llm_streams, &stream_id))
    }

    /// Return metadata and JSON schemas for all 11 built-in Vault AI tools.
    #[tauri::command]
    pub fn list_vault_tool_definitions() -> Vec<VaultToolDefinition> {
        list_vault_tools_impl()
    }

    /// Execute (or dry-run preview) a built-in Vault AI tool against the active Vault.
    #[tauri::command]
    pub fn execute_vault_tool(
        name: String,
        args: serde_json::Value,
        preview_only: bool,
        state: State<'_, AppState>,
    ) -> Result<VaultToolResult, String> {
        let (fs, db) = active_fs_and_db(&state).map_err(|err| err.to_string())?;
        let max_versions = read_max_versions(&state.global_db);
        execute_vault_tool_with_max_versions(
            &fs,
            &db,
            &state.self_writes,
            &state.ai_snapshots,
            &name,
            args,
            preview_only,
            max_versions,
        )
    }

    /// Revert a previously applied AI tool mutation by `snapshot_id` inside the active Vault.
    #[tauri::command]
    pub fn revert_ai_snapshot(
        snapshot_id: String,
        state: State<'_, AppState>,
    ) -> Result<Vec<String>, String> {
        let (fs, db) = active_fs_and_db(&state).map_err(|err| err.to_string())?;
        revert_ai_snapshot_with_deps(&fs, &db, &state.self_writes, &state.ai_snapshots, &snapshot_id)
    }

    /// Get the per-vault approval policy for `tool_id` (defaults to built-in tool `default_policy`, or `ask` for mutating/MCP tools).
    #[tauri::command]
    pub fn get_tool_approval_policy(
        tool_id: String,
        state: State<'_, AppState>,
    ) -> Result<ApprovalPolicy, String> {
        let db = active_db(&state).map_err(|err| err.to_string())?;
        db.get_tool_approval_policy(&tool_id)
            .map_err(|err| err.to_string())
    }

    /// Set the per-vault approval policy for `tool_id` in the active Vault's SQLite DB.
    #[tauri::command]
    pub fn set_tool_approval_policy(
        tool_id: String,
        policy: ApprovalPolicy,
        state: State<'_, AppState>,
    ) -> Result<(), String> {
        let db = active_db(&state).map_err(|err| err.to_string())?;
        db.set_tool_approval_policy(&tool_id, policy)
            .map_err(|err| err.to_string())
    }

    /// List all explicitly configured tool approval policies for the active Vault.
    #[tauri::command]
    pub fn list_tool_approval_policies(
        state: State<'_, AppState>,
    ) -> Result<Vec<ToolApprovalRecord>, String> {
        let db = active_db(&state).map_err(|err| err.to_string())?;
        db.list_tool_approval_policies()
            .map_err(|err| err.to_string())
    }

    /// List persisted AI chat sessions for the active Vault (newest updated first).
    #[tauri::command]
    pub fn chat_list_sessions(
        state: State<'_, AppState>,
    ) -> Result<Vec<ChatSessionRecord>, String> {
        let db = active_db(&state).map_err(|err| err.to_string())?;
        db.chat_list_sessions().map_err(|err| err.to_string())
    }

    /// Create a new persisted AI chat session in the active Vault's SQLite DB.
    #[tauri::command]
    pub fn chat_create_session(
        title: Option<String>,
        provider_id: Option<String>,
        state: State<'_, AppState>,
    ) -> Result<ChatSessionRecord, String> {
        let db = active_db(&state).map_err(|err| err.to_string())?;
        db.chat_create_session(title.as_deref(), provider_id.as_deref())
            .map_err(|err| err.to_string())
    }

    /// Rename a persisted AI chat session in the active Vault.
    #[tauri::command]
    pub fn chat_rename_session(
        session_id: String,
        title: String,
        state: State<'_, AppState>,
    ) -> Result<ChatSessionRecord, String> {
        let db = active_db(&state).map_err(|err| err.to_string())?;
        db.chat_rename_session(&session_id, &title)
            .map_err(|err| err.to_string())
    }

    /// Update the selected model provider ID on a persisted AI chat session.
    #[tauri::command]
    pub fn chat_update_session_provider(
        session_id: String,
        provider_id: Option<String>,
        state: State<'_, AppState>,
    ) -> Result<ChatSessionRecord, String> {
        let db = active_db(&state).map_err(|err| err.to_string())?;
        db.chat_update_session_provider(&session_id, provider_id.as_deref())
            .map_err(|err| err.to_string())
    }

    /// Delete a persisted AI chat session and all its messages in the active Vault.
    #[tauri::command]
    pub fn chat_delete_session(
        session_id: String,
        state: State<'_, AppState>,
    ) -> Result<(), String> {
        let db = active_db(&state).map_err(|err| err.to_string())?;
        db.chat_delete_session(&session_id)
            .map_err(|err| err.to_string())
    }

    /// List all persisted messages for a chat session in sequential order.
    #[tauri::command]
    pub fn chat_list_messages(
        session_id: String,
        state: State<'_, AppState>,
    ) -> Result<Vec<ChatMessageRecord>, String> {
        let db = active_db(&state).map_err(|err| err.to_string())?;
        db.chat_list_messages(&session_id)
            .map_err(|err| err.to_string())
    }

    /// Append a message to a persisted AI chat session in the active Vault.
    #[tauri::command]
    pub fn chat_append_message(
        session_id: String,
        role: String,
        content_json: String,
        id: Option<String>,
        state: State<'_, AppState>,
    ) -> Result<ChatMessageRecord, String> {
        let db = active_db(&state).map_err(|err| err.to_string())?;
        db.chat_append_message(&session_id, id.as_deref(), &role, &content_json)
            .map_err(|err| err.to_string())
    }

    /// Update the serialized JSON payload of an existing persisted chat message.
    #[tauri::command]
    pub fn chat_update_message(
        message_id: String,
        content_json: String,
        state: State<'_, AppState>,
    ) -> Result<ChatMessageRecord, String> {
        let db = active_db(&state).map_err(|err| err.to_string())?;
        db.chat_update_message(&message_id, &content_json)
            .map_err(|err| err.to_string())
    }

    /// Export global MCP server definitions as `{ "mcpServers": { ... } }` JSON with
    /// `${secret:...}` placeholders (never plaintext secrets).
    #[tauri::command]
    pub fn mcp_get_config_json(state: State<'_, AppState>) -> Result<String, String> {
        let servers = state
            .global_db
            .list_mcp_servers()
            .map_err(|err| err.to_string())?;
        Ok(export_mcp_servers_json(&servers))
    }

    /// Import and persist `{ "mcpServers": { ... } }` JSON, extracting sensitive header/env
    /// values into `SecretStore` as `${secret:...}` placeholders.
    #[tauri::command]
    pub async fn mcp_save_config_json(
        raw_json: String,
        state: State<'_, AppState>,
    ) -> Result<Vec<McpServerStatusInfo>, String> {
        let overrides = active_vault_overrides_map(&state);
        state
            .mcp
            .save_config_json(&raw_json, &overrides)
            .await
            .map_err(|err| err.to_string())
    }

    /// List all global MCP servers with sanitized config, runtime status, and active vault overrides.
    #[tauri::command]
    pub fn mcp_list_servers(state: State<'_, AppState>) -> Result<Vec<McpServerStatusInfo>, String> {
        let overrides = active_vault_overrides_map(&state);
        state
            .mcp
            .list_status(&overrides)
            .map_err(|err| err.to_string())
    }

    /// List per-vault MCP server enable/disable overrides for the active Vault.
    #[tauri::command]
    pub fn mcp_get_vault_overrides(
        state: State<'_, AppState>,
    ) -> Result<Vec<McpVaultOverrideRecord>, String> {
        let db = active_db(&state).map_err(|err| err.to_string())?;
        db.get_mcp_vault_overrides().map_err(|err| err.to_string())
    }

    /// Set (or clear when `enabled` is `null`) a per-vault enable/disable override for `server_id`.
    #[tauri::command]
    pub fn mcp_set_vault_override(
        server_id: String,
        enabled: Option<bool>,
        state: State<'_, AppState>,
    ) -> Result<(), String> {
        let db = active_db(&state).map_err(|err| err.to_string())?;
        db.set_mcp_vault_override(&server_id, enabled)
            .map_err(|err| err.to_string())
    }

    /// Connect (or reconnect) a configured MCP server and refresh its discovered capabilities.
    #[tauri::command]
    pub async fn mcp_connect(
        server_id: String,
        state: State<'_, AppState>,
    ) -> Result<McpServerStatusInfo, String> {
        state
            .mcp
            .connect_server(&server_id)
            .await
            .map_err(|err| err.to_string())?;
        find_server_status(&state, &server_id)
    }

    /// Disconnect an active MCP server connection and terminate any stdio child process.
    #[tauri::command]
    pub async fn mcp_disconnect(
        server_id: String,
        state: State<'_, AppState>,
    ) -> Result<McpServerStatusInfo, String> {
        state
            .mcp
            .disconnect_server(&server_id)
            .await
            .map_err(|err| err.to_string())?;
        find_server_status(&state, &server_id)
    }

    /// Run OAuth 2.1 browser authorization + PKCE exchange for `server_id`, then connect it.
    #[tauri::command]
    pub async fn mcp_oauth_login(
        server_id: String,
        app: AppHandle,
        state: State<'_, AppState>,
    ) -> Result<McpServerStatusInfo, String> {
        state
            .mcp
            .start_oauth_login(&server_id, &app)
            .await
            .map_err(|err| err.to_string())?;
        if state
            .global_db
            .get_mcp_server(&server_id)
            .map_err(|err| err.to_string())?
            .is_some_and(|s| s.enabled)
        {
            state
                .mcp
                .connect_server(&server_id)
                .await
                .map_err(|err| err.to_string())?;
        }
        find_server_status(&state, &server_id)
    }

    /// Remove stored OAuth tokens for `server_id` and disconnect its active session.
    #[tauri::command]
    pub async fn mcp_oauth_logout(
        server_id: String,
        state: State<'_, AppState>,
    ) -> Result<McpServerStatusInfo, String> {
        state
            .mcp
            .logout_oauth(&server_id)
            .await
            .map_err(|err| err.to_string())?;
        find_server_status(&state, &server_id)
    }

    /// List discovered tools, resources, resource templates, and prompts across connected MCP servers.
    #[tauri::command]
    pub fn mcp_list_capabilities(
        only_vault_enabled: Option<bool>,
        state: State<'_, AppState>,
    ) -> Result<McpCapabilitiesSnapshot, String> {
        if only_vault_enabled.unwrap_or(false) {
            let overrides = active_vault_overrides_map(&state);
            Ok(state.mcp.list_capabilities(Some(&overrides)))
        } else {
            Ok(state.mcp.list_capabilities(None))
        }
    }

    /// Execute a tool on a connected MCP server.
    #[tauri::command]
    pub async fn mcp_call_tool(
        server_id: String,
        tool_name: String,
        args: serde_json::Value,
        state: State<'_, AppState>,
    ) -> Result<McpToolCallResult, String> {
        ensure_server_enabled_in_active_vault(&state, &server_id)?;
        state
            .mcp
            .call_tool(&server_id, &tool_name, args)
            .await
            .map_err(|err| err.to_string())
    }

    /// Read a resource URI from a connected MCP server.
    #[tauri::command]
    pub async fn mcp_read_resource(
        server_id: String,
        uri: String,
        state: State<'_, AppState>,
    ) -> Result<McpReadResourceResult, String> {
        ensure_server_enabled_in_active_vault(&state, &server_id)?;
        state
            .mcp
            .read_resource(&server_id, &uri)
            .await
            .map_err(|err| err.to_string())
    }

    /// Hydrate a prompt template from a connected MCP server.
    #[tauri::command]
    pub async fn mcp_get_prompt(
        server_id: String,
        name: String,
        args: Option<HashMap<String, String>>,
        state: State<'_, AppState>,
    ) -> Result<McpGetPromptResult, String> {
        ensure_server_enabled_in_active_vault(&state, &server_id)?;
        state
            .mcp
            .get_prompt(&server_id, &name, args)
            .await
            .map_err(|err| err.to_string())
    }

    fn active_vault_overrides_map(state: &AppState) -> HashMap<String, bool> {
        let Ok(db) = active_db(state) else {
            return HashMap::new();
        };
        db.get_mcp_vault_overrides_map().unwrap_or_default()
    }

    fn find_server_status(state: &AppState, server_id: &str) -> Result<McpServerStatusInfo, String> {
        let overrides = active_vault_overrides_map(state);
        state
            .mcp
            .list_status(&overrides)
            .map_err(|err| err.to_string())?
            .into_iter()
            .find(|s| s.id == server_id)
            .ok_or_else(|| format!("MCP server '{server_id}' not found"))
    }

    fn ensure_server_enabled_in_active_vault(
        state: &AppState,
        server_id: &str,
    ) -> Result<(), String> {
        let srv = state
            .global_db
            .get_mcp_server(server_id)
            .map_err(|err| err.to_string())?
            .ok_or_else(|| format!("MCP server '{server_id}' not found"))?;
        let vault_override = active_db(state)
            .ok()
            .and_then(|db| db.get_mcp_vault_override(server_id).ok().flatten());
        let effective = vault_override.unwrap_or(srv.enabled);
        if !effective {
            return Err(format!(
                "MCP server '{server_id}' is disabled in the active Vault"
            ));
        }
        Ok(())
    }

    fn active_fs(state: &AppState) -> Result<VaultFs, VaultError> {
        let guard = state
            .active_vault
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .as_ref()
            .map(|active| active.fs.clone())
            .ok_or(VaultError::NoActiveVault)
    }

    fn active_db(state: &AppState) -> Result<VaultDb, VaultError> {
        let guard = state
            .active_vault
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .as_ref()
            .map(|active| active.db.clone())
            .ok_or(VaultError::NoActiveVault)
    }

    fn active_fs_and_db(state: &AppState) -> Result<(VaultFs, VaultDb), VaultError> {
        let guard = state
            .active_vault
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .as_ref()
            .map(|active| (active.fs.clone(), active.db.clone()))
            .ok_or(VaultError::NoActiveVault)
    }

    fn active_fs_matching_hash(
        state: &AppState,
        expected_vault_hash: Option<&str>,
    ) -> Result<VaultFs, VaultError> {
        let guard = state
            .active_vault
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match (guard.as_ref(), expected_vault_hash) {
            (None, Some(expected)) => Err(VaultError::VaultMismatch(format!(
                "expected vault hash '{expected}', but no vault is active"
            ))),
            (None, None) => Err(VaultError::NoActiveVault),
            (Some(active), Some(expected)) => {
                let actual = AppPaths::vault_hash(active.fs.root());
                if actual != expected {
                    return Err(VaultError::VaultMismatch(format!(
                        "expected vault hash '{expected}', active vault is '{actual}'"
                    )));
                }
                Ok(active.fs.clone())
            }
            (Some(active), None) => Ok(active.fs.clone()),
        }
    }

    fn active_fs_and_db_matching_hash(
        state: &AppState,
        expected_vault_hash: &str,
    ) -> Result<(VaultFs, VaultDb, String), VaultError> {
        let guard = state
            .active_vault
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(active) = guard.as_ref() else {
            return Err(VaultError::VaultMismatch(format!(
                "expected vault hash '{expected_vault_hash}', but no vault is active"
            )));
        };
        let actual = AppPaths::vault_hash(active.fs.root());
        if actual != expected_vault_hash {
            return Err(VaultError::VaultMismatch(format!(
                "expected vault hash '{expected_vault_hash}', active vault is '{actual}'"
            )));
        }
        Ok((active.fs.clone(), active.db.clone(), actual))
    }

    fn active_vault_root_and_hash(state: &AppState) -> Option<(PathBuf, String)> {
        let guard = state
            .active_vault
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.as_ref().map(|active| {
            (
                active.fs.root().to_path_buf(),
                AppPaths::vault_hash(active.fs.root()),
            )
        })
    }

    /// Grant Tauri's asset protocol dynamic read access to a single external media file.
    pub fn allow_external_asset_file<R: tauri::Runtime>(
        app: &AppHandle<R>,
        final_asset_path: &std::path::Path,
    ) -> Result<(), VaultError> {
        app.asset_protocol_scope()
            .allow_file(final_asset_path)
            .map_err(|err| {
                VaultError::Io(std::io::Error::other(format!(
                    "failed to grant external asset protocol scope for {}: {err}",
                    final_asset_path.display()
                )))
            })
    }

    /// Grant Tauri's asset protocol dynamic read access to `vault_root` recursively.
    /// Note: Tauri 2.13's `Scope::forbid_directory` permanently overrides any later `allow_directory`
    /// with no `unforbid`/`clear` API, so previously opened vaults are intentionally not forbidden
    /// in order to preserve switching back via Recent Vaults.
    pub fn allow_vault_asset_scope<R: tauri::Runtime>(
        app: &AppHandle<R>,
        vault_root: &std::path::Path,
    ) -> Result<(), VaultError> {
        app.asset_protocol_scope()
            .allow_directory(vault_root, true)
            .map_err(|err| {
                VaultError::Io(std::io::Error::other(format!(
                    "failed to grant asset protocol scope for {}: {err}",
                    vault_root.display()
                )))
            })
    }

    pub fn activate_vault<R: tauri::Runtime>(
        state: &AppState,
        app: &AppHandle<R>,
        fs: VaultFs,
    ) -> Result<VaultInfo, VaultError> {
        let mut guard = state
            .active_vault
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // Drop any previous watcher before switching vaults.
        *guard = None;
        state.self_writes.clear();

        state.app_paths.ensure_global_dir()?;
        let app_data_dir = state.app_paths.ensure_vault_dir(fs.root())?;
        let vault_hash = AppPaths::vault_hash(fs.root());

        let db = VaultDb::open(&app_data_dir.join("index.sqlite"))?;
        db.reindex_all(&fs)?;

        allow_vault_asset_scope(app, fs.root())?;

        let root_path_str = fs.root().to_string_lossy().to_string();
        state
            .global_db
            .touch_recent_vault(&root_path_str, &vault_hash)?;

        let emit_handle = app.clone();
        let watcher_fs = fs.clone();
        let watcher_db = db.clone();
        let watcher = VaultWatcher::start(
            fs.root().to_path_buf(),
            state.self_writes.clone(),
            Box::new(move |event| {
                sync_vault_db_on_watch_event(&watcher_fs, &watcher_db, &event);
                let _ = emit_handle.emit("vault:fs-event", event);
            }),
        )?;

        let info = VaultInfo {
            root_path: root_path_str,
            vault_hash,
            app_data_dir: app_data_dir.to_string_lossy().to_string(),
        };

        *guard = Some(ActiveVault { fs, db, watcher });
        Ok(info)
    }

    pub fn sync_vault_db_on_watch_event(fs: &VaultFs, db: &VaultDb, event: &VaultWatchEvent) {
        match event {
            VaultWatchEvent::Created { rel_path, .. }
            | VaultWatchEvent::Modified { rel_path, .. } => {
                if let Ok(note) = fs.read_note(rel_path) {
                    let meta = extract_note_meta(&note.rel_path, &note.content);
                    let _ = db.index_note(&meta, &note.hash, note.mtime_ms);
                }
            }
            VaultWatchEvent::Removed { rel_path } => {
                let _ = db.remove_note(rel_path);
            }
        }
    }

    /// Record self-write hash BEFORE writing raw bytes to disk so watcher threads never race ahead.
    pub fn write_note_bytes_with_tracking(
        fs: &VaultFs,
        self_writes: &SelfWriteTracker,
        rel_path: &str,
        bytes: &[u8],
    ) -> Result<WriteReceipt, VaultError> {
        let (_, norm) = fs.resolve_safe(rel_path)?;
        if !norm.is_empty() {
            let expected_hash = sha256_hex(bytes);
            self_writes.record(&norm, &expected_hash);
        }
        fs.write_note_bytes_atomic(rel_path, bytes)
    }

    /// Record self-write hash BEFORE writing to disk so watcher threads never race ahead.
    pub fn write_note_with_tracking(
        fs: &VaultFs,
        self_writes: &SelfWriteTracker,
        rel_path: &str,
        content: &str,
    ) -> Result<WriteReceipt, VaultError> {
        write_note_bytes_with_tracking(fs, self_writes, rel_path, content.as_bytes())
    }

    /// Patch YAML Frontmatter atomically with self-write tracking and immediate SQLite re-index.
    pub fn patch_note_frontmatter_with_tracking_and_index(
        fs: &VaultFs,
        db: &VaultDb,
        self_writes: &SelfWriteTracker,
        rel_path: &str,
        updates: &serde_json::Map<String, serde_json::Value>,
    ) -> Result<WriteReceipt, VaultError> {
        let note = fs.read_note(rel_path)?;
        let patched = patch_yaml_frontmatter(&note.content, updates)?;
        if patched == note.content {
            return Ok(WriteReceipt {
                rel_path: note.rel_path,
                hash: note.hash,
                mtime_ms: note.mtime_ms,
            });
        }
        let receipt = write_note_with_tracking(fs, self_writes, &note.rel_path, &patched)?;
        let meta = extract_note_meta(&receipt.rel_path, &patched);
        db.index_note(&meta, &receipt.hash, receipt.mtime_ms)?;
        Ok(receipt)
    }

    /// Record all moved/updated self-write hashes before applying move plan, then update `VaultDb`.
    pub fn apply_move_with_tracking_and_index(
        fs: &VaultFs,
        db: &VaultDb,
        self_writes: &SelfWriteTracker,
        plan: &MovePlan,
    ) -> Result<MoveReceipt, VaultError> {
        let mut content_by_rel: HashMap<String, String> =
            HashMap::with_capacity(plan.affected_files.len());
        for patch in &plan.affected_files {
            let expected_hash = sha256_hex(patch.updated_content.as_bytes());
            self_writes.record(&patch.rel_path, &expected_hash);
            content_by_rel.insert(patch.rel_path.clone(), patch.updated_content.clone());
        }

        let receipt = apply_move_plan(fs, plan)?;
        db.remove_note(&receipt.from_rel)?;
        for written in &receipt.updated_files {
            if let Some(content) = content_by_rel.get(&written.rel_path) {
                let meta = extract_note_meta(&written.rel_path, content);
                db.index_note(&meta, &written.hash, written.mtime_ms)?;
            }
        }
        db.migrate_note_versions_path(&receipt.from_rel, &receipt.to_rel)?;

        Ok(receipt)
    }

    fn validate_version_note_path(fs: &VaultFs, rel_path: &str) -> Result<String, VaultError> {
        let (_, norm) = fs.resolve_safe(rel_path)?;
        if norm.is_empty() || !is_markdown_filename(&norm) {
            return Err(VaultError::InvalidPath(format!(
                "note path must be a non-empty .md path: '{rel_path}'"
            )));
        }
        Ok(norm)
    }

    pub fn write_note_file_with_deps(
        fs: &VaultFs,
        db: &VaultDb,
        self_writes: &SelfWriteTracker,
        global_db: &GlobalDb,
        rel_path: &str,
        content: &str,
    ) -> Result<WriteReceipt, VaultError> {
        let receipt = write_note_with_tracking(fs, self_writes, rel_path, content)?;
        let meta = extract_note_meta(&receipt.rel_path, content);
        db.index_note(&meta, &receipt.hash, receipt.mtime_ms)?;
        let max_versions = read_max_versions(global_db);
        db.maybe_save_checkpoint_version(
            &receipt.rel_path,
            content,
            &receipt.hash,
            CHECKPOINT_MIN_INTERVAL_MS,
            max_versions,
        )?;
        Ok(receipt)
    }

    pub fn list_note_versions_with_deps(
        fs: &VaultFs,
        db: &VaultDb,
        rel_path: &str,
    ) -> Result<Vec<NoteVersionSummary>, VaultError> {
        let norm = validate_version_note_path(fs, rel_path)?;
        Ok(db.list_note_versions(&norm)?)
    }

    pub fn save_note_version_with_deps(
        fs: &VaultFs,
        db: &VaultDb,
        global_db: &GlobalDb,
        rel_path: &str,
        reason: &str,
        content: Option<String>,
    ) -> Result<Option<NoteVersionSummary>, VaultError> {
        let norm = validate_version_note_path(fs, rel_path)?;
        let clean_reason = reason.trim();
        if clean_reason.is_empty() {
            return Err(VaultError::InvalidPath(
                "version reason cannot be empty".to_string(),
            ));
        }

        let (final_rel, raw_content, hash) = match content {
            Some(raw) => {
                let hash = sha256_hex(raw.as_bytes());
                (norm, raw, hash)
            }
            None => {
                let note = fs.read_note(&norm)?;
                (note.rel_path, note.content, note.hash)
            }
        };

        let max_versions = read_max_versions(global_db);
        Ok(db.save_note_version(&final_rel, &raw_content, &hash, clean_reason, max_versions)?)
    }

    pub fn restore_note_version_with_deps(
        fs: &VaultFs,
        db: &VaultDb,
        self_writes: &SelfWriteTracker,
        global_db: &GlobalDb,
        rel_path: &str,
        version_id: i64,
    ) -> Result<NoteFileContent, VaultError> {
        let norm = validate_version_note_path(fs, rel_path)?;
        let detail = db
            .get_note_version(version_id)?
            .ok_or_else(|| VaultError::NotFound(format!("note version {version_id} not found")))?;
        if !rel_paths_match(&detail.summary.rel_path, &norm) {
            return Err(VaultError::InvalidPath(format!(
                "version {version_id} belongs to '{}', not '{norm}'",
                detail.summary.rel_path
            )));
        }

        let max_versions = read_max_versions(global_db);
        match fs.read_note(&norm) {
            Ok(current_note) => {
                db.save_note_version(
                    &current_note.rel_path,
                    &current_note.content,
                    &current_note.hash,
                    "pre_restore",
                    max_versions,
                )?;
            }
            Err(VaultError::NotFound(_)) => {}
            Err(err) => return Err(err),
        }

        let receipt = write_note_with_tracking(fs, self_writes, &norm, &detail.content)?;
        let meta = extract_note_meta(&receipt.rel_path, &detail.content);
        db.index_note(&meta, &receipt.hash, receipt.mtime_ms)?;

        Ok(NoteFileContent {
            rel_path: receipt.rel_path,
            content: detail.content,
            hash: receipt.hash,
            mtime_ms: receipt.mtime_ms,
        })
    }

    pub fn set_version_retention_limit_with_deps(
        global_db: &GlobalDb,
        active_vault_db: Option<&VaultDb>,
        max_versions: usize,
    ) -> Result<usize, VaultError> {
        let clamped = max_versions.clamp(MIN_MAX_VERSIONS, MAX_MAX_VERSIONS);
        global_db.set_setting(VERSION_RETENTION_SETTING_KEY, &clamped.to_string())?;
        if let Some(db) = active_vault_db {
            db.prune_all_note_versions(clamped)?;
        }
        Ok(clamped)
    }

    pub fn build_default_note_content(title: &str) -> String {
        let trimmed = title.trim();
        let display_title = if trimmed.is_empty() {
            "Untitled"
        } else {
            trimmed
        };
        let yaml_title =
            serde_json::to_string(display_title).unwrap_or_else(|_| "\"Untitled\"".to_string());
        format!("---\ntitle: {yaml_title}\n---\n\n")
    }

    #[cfg(test)]
    pub(crate) fn test_default_note_content(title: &str) -> String {
        build_default_note_content(title)
    }
}

pub use commands::{
    ack_open_requests, app_health, apply_move_note, chat_append_message, chat_create_session,
    chat_delete_session, chat_list_messages, chat_list_sessions, chat_rename_session,
    chat_update_message, chat_update_session_provider, close_external_markdown, close_vault,
    create_folder, create_note_file, create_starter_vault, delete_llm_provider,
    delete_note_version, delete_vault_entry, execute_vault_tool, export_note_bundle, extract_tasks,
    fetch_bookmark_metadata, get_backlinks, get_fold_state, get_folder_view_schema,
    get_global_setting, get_markdown_association_status, get_note_version, get_recent_vaults,
    get_tool_approval_policy, import_external_markdown_to_vault, import_vault_asset_from_path,
    list_llm_providers, list_note_versions, list_tool_approval_policies,
    list_vault_promotion_candidates, list_vault_tool_definitions, list_vault_tree,
    llm_abort_stream, llm_stream_chat, llm_test_connection, mcp_call_tool, mcp_connect,
    mcp_disconnect, mcp_get_config_json, mcp_get_prompt, mcp_get_vault_overrides,
    mcp_list_capabilities, mcp_list_servers, mcp_oauth_login, mcp_oauth_logout,
    mcp_read_resource, mcp_save_config_json, mcp_set_vault_override, move_page_subtree,
    open_vault, open_windows_default_apps_settings, patch_note_frontmatter,
    pick_and_open_markdown_files, plan_move_note, query_database_notes, read_external_markdown,
    read_note_file, register_markdown_association, register_open_listener,
    resolve_external_media_asset, restore_note_version, revert_ai_snapshot,
    save_folder_view_schema, save_llm_provider, save_note_version, save_vault_asset, search_notes,
    set_fold_state, set_global_setting, set_tool_approval_policy, set_version_retention_limit,
    unregister_markdown_association, unregister_open_listener, web_fetch, web_search,
    write_external_markdown, write_note_file, AppHealthInfo, VaultInfo,
};
pub use os_assoc::MarkdownAssociationStatus;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    use tauri::Emitter;

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
            let state = app.state::<AppState>();
            let raw_paths: Vec<OsString> = argv.into_iter().skip(1).map(OsString::from).collect();
            if !raw_paths.is_empty() {
                let cwd_path = PathBuf::from(cwd);
                let _ = commands::ingest_and_deliver_markdown_paths(
                    &state,
                    app,
                    &raw_paths,
                    Some(cwd_path.as_path()),
                );
            }
        }))
        .manage(AppState::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let state = app.state::<AppState>();
            let ext_emit_handle = app.handle().clone();
            state.external_files.set_event_handler(Arc::new(move |ev| {
                let _ = ext_emit_handle.emit("external:fs-event", ev);
            }));

            let raw_args: Vec<OsString> = std::env::args_os().skip(1).collect();
            if !raw_args.is_empty() {
                let cwd = std::env::current_dir().ok();
                let _ = commands::ingest_and_deliver_markdown_paths(
                    &state,
                    app.handle(),
                    &raw_args,
                    cwd.as_deref(),
                );
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::DragDrop(drag_event) = event {
                let app_handle = window.app_handle();
                match drag_event {
                    tauri::DragDropEvent::Enter { paths, .. } => {
                        let count = paths
                            .iter()
                            .filter(|p| {
                                crate::vault::is_external_markdown_extension(p)
                                    && std::fs::metadata(p).is_ok_and(|m| m.is_file())
                            })
                            .count();
                        let _ = app_handle.emit(
                            "app:md-drag-state",
                            crate::vault::MdDragState {
                                dragging: count > 0,
                                count,
                            },
                        );
                    }
                    tauri::DragDropEvent::Over { .. } => {}
                    tauri::DragDropEvent::Leave => {
                        let _ = app_handle.emit(
                            "app:md-drag-state",
                            crate::vault::MdDragState {
                                dragging: false,
                                count: 0,
                            },
                        );
                    }
                    tauri::DragDropEvent::Drop { paths, .. } => {
                        let _ = app_handle.emit(
                            "app:md-drag-state",
                            crate::vault::MdDragState {
                                dragging: false,
                                count: 0,
                            },
                        );
                        let classified = commands::classify_drag_drop_paths(paths);
                        if !classified.md_paths.is_empty() {
                            let state = app_handle.state::<AppState>();
                            let extra_notices: Vec<String> =
                                commands::format_mixed_drop_skipped_notice(classified.skipped_count)
                                    .into_iter()
                                    .collect();
                            let _ = commands::ingest_and_deliver_markdown_paths_with_notices(
                                &state,
                                app_handle,
                                &classified.md_paths,
                                None,
                                extra_notices,
                            );
                        } else if !classified.media_paths.is_empty() {
                            let _ = app_handle.emit("app:drop-media-files", classified.media_paths);
                        }
                    }
                    _ => {}
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_health,
            commands::get_markdown_association_status,
            commands::register_markdown_association,
            commands::unregister_markdown_association,
            commands::open_windows_default_apps_settings,
            commands::open_vault,
            commands::create_starter_vault,
            commands::close_vault,
            commands::list_vault_tree,
            commands::read_note_file,
            commands::write_note_file,
            commands::create_note_file,
            commands::create_folder,
            commands::delete_vault_entry,
            commands::save_vault_asset,
            commands::import_vault_asset_from_path,
            commands::export_note_bundle,
            commands::list_note_versions,
            commands::get_note_version,
            commands::save_note_version,
            commands::restore_note_version,
            commands::delete_note_version,
            commands::set_version_retention_limit,
            commands::search_notes,
            commands::get_backlinks,
            commands::extract_tasks,
            commands::plan_move_note,
            commands::apply_move_note,
            commands::move_page_subtree,
            commands::register_open_listener,
            commands::ack_open_requests,
            commands::unregister_open_listener,
            commands::list_vault_promotion_candidates,
            commands::pick_and_open_markdown_files,
            commands::read_external_markdown,
            commands::write_external_markdown,
            commands::close_external_markdown,
            commands::resolve_external_media_asset,
            commands::import_external_markdown_to_vault,
            commands::fetch_bookmark_metadata,
            commands::web_search,
            commands::web_fetch,
            commands::get_recent_vaults,
            commands::get_global_setting,
            commands::set_global_setting,
            commands::get_fold_state,
            commands::set_fold_state,
            commands::patch_note_frontmatter,
            commands::query_database_notes,
            commands::get_folder_view_schema,
            commands::save_folder_view_schema,
            commands::list_llm_providers,
            commands::save_llm_provider,
            commands::delete_llm_provider,
            commands::llm_test_connection,
            commands::llm_stream_chat,
            commands::llm_abort_stream,
            commands::list_vault_tool_definitions,
            commands::execute_vault_tool,
            commands::revert_ai_snapshot,
            commands::get_tool_approval_policy,
            commands::set_tool_approval_policy,
            commands::list_tool_approval_policies,
            commands::chat_list_sessions,
            commands::chat_create_session,
            commands::chat_rename_session,
            commands::chat_update_session_provider,
            commands::chat_delete_session,
            commands::chat_list_messages,
            commands::chat_append_message,
            commands::chat_update_message,
            commands::mcp_get_config_json,
            commands::mcp_save_config_json,
            commands::mcp_list_servers,
            commands::mcp_get_vault_overrides,
            commands::mcp_set_vault_override,
            commands::mcp_connect,
            commands::mcp_disconnect,
            commands::mcp_oauth_login,
            commands::mcp_oauth_logout,
            commands::mcp_list_capabilities,
            commands::mcp_call_tool,
            commands::mcp_read_resource,
            commands::mcp_get_prompt,
        ])
        .build(tauri::generate_context!())
        .expect("error while building MyNotion application");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            let state = app_handle.state::<AppState>();
            state.llm_streams.cancel_all();
            state.mcp.shutdown_sync();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::mover::plan_move_or_rename;
    use crate::vault::VaultWatchEvent;
    use std::collections::HashMap;

    #[test]
    fn test_app_health_reports_version() {
        let health = app_health();
        assert!(!health.version.is_empty());
        assert_eq!(health.platform, std::env::consts::OS);
    }

    #[test]
    fn test_default_note_frontmatter_quotes_special_titles() {
        let md = commands::test_default_note_content("HTTP/2 vs gRPC: \"Bench\"?");
        assert!(md.starts_with("---\ntitle: \"HTTP/2 vs gRPC: \\\"Bench\\\"?\"\n---\n\n"));
    }

    #[test]
    fn test_write_note_with_tracking_records_before_write() {
        let tmp = tempfile::tempdir().unwrap();
        let fs = VaultFs::open(tmp.path().to_path_buf()).unwrap();
        let tracker = SelfWriteTracker::default();
        let content = "# Tracked";
        let receipt =
            commands::write_note_with_tracking(&fs, &tracker, "dir\\tracked.md", content).unwrap();
        assert_eq!(receipt.rel_path, "dir/tracked.md");
        assert!(tracker.is_suppressed("dir/tracked.md", &receipt.hash));
    }

    #[test]
    fn test_apply_move_and_watcher_keep_vault_db_and_appdata_isolation_consistent() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        let app_dir = tmp.path().join("appdata");
        std::fs::create_dir_all(&vault_dir).unwrap();

        let state = AppState::new(AppPaths::new(app_dir.clone()));
        let fs = VaultFs::open(vault_dir.clone()).unwrap();
        let vault_data_dir = state.app_paths.ensure_vault_dir(fs.root()).unwrap();
        let db = VaultDb::open(&vault_data_dir.join("index.sqlite")).unwrap();

        fs.write_note_atomic("sub/alpha.md", "![Pic](../assets/a.png)\n")
            .unwrap();
        fs.write_note_atomic("home.md", "Link [[sub/alpha]]\n")
            .unwrap();
        db.reindex_all(&fs).unwrap();
        commands::save_note_version_with_deps(
            &fs,
            &db,
            &state.global_db,
            "sub/alpha.md",
            "manual",
            None,
        )
        .unwrap();

        let plan = plan_move_or_rename(&fs, &db, "sub/alpha.md", "alpha.md").unwrap();
        let receipt =
            commands::apply_move_with_tracking_and_index(&fs, &db, &state.self_writes, &plan)
                .unwrap();

        assert_eq!(receipt.to_rel, "alpha.md");
        assert!(state
            .self_writes
            .is_suppressed("alpha.md", &receipt.updated_files[0].hash));
        assert_eq!(db.get_backlinks("alpha.md").unwrap().len(), 1);
        assert!(db.get_backlinks("sub/alpha.md").unwrap().is_empty());
        assert!(db.list_note_versions("sub/alpha.md").unwrap().is_empty());
        assert_eq!(db.list_note_versions("alpha.md").unwrap().len(), 1);

        // Watcher event sync
        fs.write_note_atomic("external.md", "# External\n[[alpha]]\n")
            .unwrap();
        let ext = fs.read_note("external.md").unwrap();
        commands::sync_vault_db_on_watch_event(
            &fs,
            &db,
            &VaultWatchEvent::Created {
                rel_path: "external.md".to_string(),
                hash: ext.hash,
            },
        );
        assert_eq!(db.get_backlinks("alpha.md").unwrap().len(), 2);

        // Vault remains pure: no sqlite files inside vault_dir
        let has_sqlite_in_vault = std::fs::read_dir(&vault_dir)
            .unwrap()
            .filter_map(Result::ok)
            .any(|e| e.file_name().to_string_lossy().contains("sqlite"));
        assert!(!has_sqlite_in_vault);
        assert!(app_dir.join("global").join("global.sqlite").is_file());
        assert!(vault_data_dir.join("index.sqlite").is_file());
    }

    #[test]
    fn test_patch_note_frontmatter_tracks_self_write_and_updates_database_index() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        let app_dir = tmp.path().join("appdata");
        std::fs::create_dir_all(&vault_dir).unwrap();

        let state = AppState::new(AppPaths::new(app_dir));
        let fs = VaultFs::open(vault_dir).unwrap();
        let vault_data_dir = state.app_paths.ensure_vault_dir(fs.root()).unwrap();
        let db = VaultDb::open(&vault_data_dir.join("index.sqlite")).unwrap();

        let initial = "---\ntitle: Sprint Task\nauthor: alice\nstatus: Todo\n---\n\n```ts\nconst status = \"unchanged\";\n```\n";
        fs.write_note_atomic("work/task.md", initial).unwrap();
        db.reindex_all(&fs).unwrap();

        let mut updates = serde_json::Map::new();
        updates.insert(
            "status".to_string(),
            serde_json::Value::String("Done".to_string()),
        );
        updates.insert(
            "priority".to_string(),
            serde_json::Value::String("High".to_string()),
        );

        let receipt = commands::patch_note_frontmatter_with_tracking_and_index(
            &fs,
            &db,
            &state.self_writes,
            "work/task.md",
            &updates,
        )
        .unwrap();

        assert!(state.self_writes.is_suppressed("work/task.md", &receipt.hash));

        let rows = db
            .query_database_notes(crate::index::DatabaseQuery {
                source_folder: "work".to_string(),
                include_subfolders: true,
                filters: vec![crate::index::DatabaseFilter {
                    field: "status".to_string(),
                    op: "eq".to_string(),
                    value: Some(serde_json::Value::String("Done".to_string())),
                }],
                sort: None,
            })
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].frontmatter["author"], "alice");
        assert_eq!(rows[0].frontmatter["status"], "Done");
        assert_eq!(rows[0].frontmatter["priority"], "High");

        let on_disk = fs.read_note("work/task.md").unwrap();
        assert!(on_disk.content.ends_with("```ts\nconst status = \"unchanged\";\n```\n"));
    }

    #[test]
    fn test_app_state_mcp_vault_override_isolation_and_sync_shutdown() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_a_dir = tmp.path().join("vault_a");
        let vault_b_dir = tmp.path().join("vault_b");
        let app_dir = tmp.path().join("appdata");
        std::fs::create_dir_all(&vault_a_dir).unwrap();
        std::fs::create_dir_all(&vault_b_dir).unwrap();

        let state = AppState::new(AppPaths::new(app_dir));
        let fs_a = VaultFs::open(vault_a_dir).unwrap();
        let db_a = VaultDb::open(&state.app_paths.ensure_vault_dir(fs_a.root()).unwrap().join("index.sqlite")).unwrap();
        let fs_b = VaultFs::open(vault_b_dir).unwrap();
        let db_b = VaultDb::open(&state.app_paths.ensure_vault_dir(fs_b.root()).unwrap().join("index.sqlite")).unwrap();

        let raw_cfg = r#"{
            "mcpServers": {
                "demo": {
                    "url": "https://mcp.example.com/mcp",
                    "headers": { "Authorization": "Bearer top_secret" }
                }
            }
        }"#;

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let status = state
                .mcp
                .save_config_json(raw_cfg, &HashMap::new())
                .await
                .unwrap();
            assert_eq!(status.len(), 1);
            assert!(status[0].headers["Authorization"].starts_with("${secret:"));
        });

        // Disable in Vault A, leave default in Vault B
        db_a.set_mcp_vault_override("demo", Some(false)).unwrap();
        assert_eq!(db_a.get_mcp_vault_override("demo").unwrap(), Some(false));
        assert_eq!(db_b.get_mcp_vault_override("demo").unwrap(), None);

        let status_a = state
            .mcp
            .list_status(&db_a.get_mcp_vault_overrides_map().unwrap())
            .unwrap();
        assert_eq!(status_a[0].vault_enabled, Some(false));
        assert!(!status_a[0].effective_enabled);

        let status_b = state
            .mcp
            .list_status(&db_b.get_mcp_vault_overrides_map().unwrap())
            .unwrap();
        assert_eq!(status_b[0].vault_enabled, None);
        assert!(status_b[0].effective_enabled);

        // Clearing override restores global enabled state
        db_a.set_mcp_vault_override("demo", None).unwrap();
        assert!(db_a.get_mcp_vault_overrides().unwrap().is_empty());

        // Shutdown helper runs cleanly without panic
        state.mcp.shutdown_sync();
    }

    #[test]
    fn test_asset_protocol_config_and_dynamic_vault_scope_switching() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_a = tmp.path().join("vault_a");
        let vault_b = tmp.path().join("vault_b");
        let outside = tmp.path().join("outside");
        std::fs::create_dir_all(vault_a.join("assets")).unwrap();
        std::fs::create_dir_all(vault_b.join("assets")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let img_a = vault_a.join("assets").join("pic.png");
        let img_b = vault_b.join("assets").join("banner.png");
        let img_out = outside.join("secret.png");
        std::fs::write(&img_a, [1, 2, 3]).unwrap();
        std::fs::write(&img_b, [4, 5, 6]).unwrap();
        std::fs::write(&img_out, [7, 8, 9]).unwrap();

        let conf_json: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(
            conf_json["app"]["security"]["assetProtocol"]["enable"],
            serde_json::Value::Bool(true)
        );
        assert_eq!(
            conf_json["app"]["security"]["assetProtocol"]["scope"],
            serde_json::json!([])
        );

        let app = tauri::test::mock_builder()
            .build(tauri::generate_context!())
            .expect("mock tauri app should build with tauri.conf.json");

        assert!(
            !app.asset_protocol_scope().is_allowed(&img_a),
            "static assetProtocol scope must start empty"
        );
        assert!(!app.asset_protocol_scope().is_allowed(&img_out));

        let fs_a = VaultFs::open(vault_a).unwrap();
        commands::allow_vault_asset_scope(app.handle(), fs_a.root()).unwrap();
        assert!(app.asset_protocol_scope().is_allowed(&img_a));
        assert!(!app.asset_protocol_scope().is_allowed(&img_b));
        assert!(!app.asset_protocol_scope().is_allowed(&img_out));

        // Switching to Vault B allows Vault B assets while keeping Vault A switchable back
        let fs_b = VaultFs::open(vault_b).unwrap();
        commands::allow_vault_asset_scope(app.handle(), fs_b.root()).unwrap();
        assert!(app.asset_protocol_scope().is_allowed(&img_b));
        assert!(!app.asset_protocol_scope().is_allowed(&img_out));

        commands::allow_vault_asset_scope(app.handle(), fs_a.root()).unwrap();
        assert!(app.asset_protocol_scope().is_allowed(&img_a));
    }

    #[test]
    fn test_frameless_window_config_and_capabilities_permissions() {
        let conf_json: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(
            conf_json["app"]["windows"][0]["decorations"],
            serde_json::Value::Bool(false)
        );

        let cap_json: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        let perms = cap_json["permissions"]
            .as_array()
            .expect("permissions array")
            .iter()
            .filter_map(|v| v.as_str())
            .collect::<Vec<_>>();

        for required in [
            "core:window:allow-minimize",
            "core:window:allow-toggle-maximize",
            "core:window:allow-close",
            "core:window:allow-start-dragging",
            "core:window:allow-is-maximized",
        ] {
            assert!(
                perms.contains(&required),
                "missing capability permission: {required}"
            );
        }
    }

    #[test]
    fn test_move_page_subtree_records_self_writes_and_updates_index() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        let app_dir = tmp.path().join("appdata");
        std::fs::create_dir_all(&vault_dir).unwrap();

        let state = AppState::new(AppPaths::new(app_dir));
        let fs = VaultFs::open(vault_dir).unwrap();
        let vault_data_dir = state.app_paths.ensure_vault_dir(fs.root()).unwrap();
        let db = VaultDb::open(&vault_data_dir.join("index.sqlite")).unwrap();

        fs.write_note_atomic("Guide.md", "---\ntitle: Guide\n---\n\nSee [[Sub]].\n")
            .unwrap();
        fs.write_note_atomic("Guide/Sub.md", "---\ntitle: Sub\n---\n\nParent [[Guide]].\n")
            .unwrap();
        fs.write_note_atomic("Ref.md", "Link [[Guide]] and [[Guide/Sub]].\n")
            .unwrap();
        db.reindex_all(&fs).unwrap();

        let receipt = crate::vault::move_page_subtree(
            &fs,
            &db,
            &state.self_writes,
            &crate::vault::PageSubtreeMoveInput {
                from_note_rel: Some("Guide.md".to_string()),
                from_dir_rel: Some("Guide".to_string()),
                to_note_rel: Some("Handbook.md".to_string()),
                to_dir_rel: Some("Handbook".to_string()),
                new_title: Some("Handbook".to_string()),
            },
        )
        .unwrap();

        assert_eq!(receipt.moved_notes.len(), 2);
        assert_eq!(receipt.updated_link_files.len(), 1);
        for moved in &receipt.moved_notes {
            assert!(state
                .self_writes
                .is_suppressed(&moved.to_rel, &moved.receipt.hash));
        }
        for linked in &receipt.updated_link_files {
            assert!(state
                .self_writes
                .is_suppressed(&linked.rel_path, &linked.hash));
        }
        assert_eq!(db.get_backlinks("Handbook.md").unwrap().len(), 2);
        assert!(db.get_backlinks("Guide.md").unwrap().is_empty());
    }

    #[test]
    fn test_save_note_version_in_memory_and_restore_creates_pre_restore_snapshot() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        let app_dir = tmp.path().join("appdata");
        std::fs::create_dir_all(&vault_dir).unwrap();

        let state = AppState::new(AppPaths::new(app_dir));
        let fs = VaultFs::open(vault_dir).unwrap();
        let vault_data_dir = state.app_paths.ensure_vault_dir(fs.root()).unwrap();
        let db = VaultDb::open(&vault_data_dir.join("index.sqlite")).unwrap();

        fs.write_note_atomic("doc.md", "v1").unwrap();
        db.reindex_all(&fs).unwrap();

        // Save "manual" version reading from disk (content = None)
        let v1 = commands::save_note_version_with_deps(
            &fs,
            &db,
            &state.global_db,
            "doc.md",
            "manual",
            None,
        )
        .unwrap()
        .expect("v1 saved");
        assert_eq!(v1.reason, "manual");

        // Overwrite disk with v2, then save "pre_reload" using in-memory buffer directly
        fs.write_note_atomic("doc.md", "v2").unwrap();
        let pre_reload = commands::save_note_version_with_deps(
            &fs,
            &db,
            &state.global_db,
            "doc.md",
            "pre_reload",
            Some("unsaved local draft".to_string()),
        )
        .unwrap()
        .expect("pre_reload saved");
        assert_eq!(pre_reload.reason, "pre_reload");
        assert_eq!(pre_reload.byte_len, "unsaved local draft".len());

        let list_before = commands::list_note_versions_with_deps(&fs, &db, "doc.md").unwrap();
        assert_eq!(list_before.len(), 2);
        let reload_detail = db.get_note_version(pre_reload.id).unwrap().unwrap();
        assert_eq!(reload_detail.content, "unsaved local draft");

        // Restore back to v1 -> disk becomes v1, self_writes suppresses echo, and "pre_restore" of v2 is captured
        let restored = commands::restore_note_version_with_deps(
            &fs,
            &db,
            &state.self_writes,
            &state.global_db,
            "doc.md",
            v1.id,
        )
        .unwrap();
        assert_eq!(restored.content, "v1");
        assert_eq!(fs.read_note("doc.md").unwrap().content, "v1");
        assert!(state.self_writes.is_suppressed("doc.md", &restored.hash));

        let list_after = commands::list_note_versions_with_deps(&fs, &db, "doc.md").unwrap();
        assert_eq!(list_after.len(), 3);
        let pre_restore = &list_after[0];
        assert_eq!(pre_restore.reason, "pre_restore");
        let pre_restore_detail = db.get_note_version(pre_restore.id).unwrap().unwrap();
        assert_eq!(pre_restore_detail.content, "v2");

        // Sandbox validation & cross-note restore rejection
        assert!(matches!(
            commands::save_note_version_with_deps(&fs, &db, &state.global_db, "", "manual", None),
            Err(VaultError::InvalidPath(_))
        ));
        assert!(matches!(
            commands::save_note_version_with_deps(
                &fs,
                &db,
                &state.global_db,
                "../escape.md",
                "manual",
                None
            ),
            Err(VaultError::PathEscape(_))
        ));
        assert!(matches!(
            commands::save_note_version_with_deps(
                &fs,
                &db,
                &state.global_db,
                "notes/image.png",
                "manual",
                Some("data".to_string())
            ),
            Err(VaultError::InvalidPath(_))
        ));

        fs.write_note_atomic("other.md", "other content").unwrap();
        assert!(matches!(
            commands::restore_note_version_with_deps(
                &fs,
                &db,
                &state.self_writes,
                &state.global_db,
                "other.md",
                v1.id
            ),
            Err(VaultError::InvalidPath(_))
        ));

        // Checkpoint via write_note_file_with_deps + retention limit pruning
        let receipt = commands::write_note_file_with_deps(
            &fs,
            &db,
            &state.self_writes,
            &state.global_db,
            "other.md",
            "other updated",
        )
        .unwrap();
        assert!(state.self_writes.is_suppressed("other.md", &receipt.hash));
        assert_eq!(
            commands::list_note_versions_with_deps(&fs, &db, "other.md")
                .unwrap()
                .len(),
            1
        );

        let limit =
            commands::set_version_retention_limit_with_deps(&state.global_db, Some(&db), 2)
                .unwrap();
        assert_eq!(limit, 5); // clamped to 5..=200

        // Add more versions to doc.md and prune down to 5
        for idx in 1..=5 {
            commands::save_note_version_with_deps(
                &fs,
                &db,
                &state.global_db,
                "doc.md",
                "manual",
                Some(format!("draft {idx}")),
            )
            .unwrap();
        }
        assert_eq!(
            commands::list_note_versions_with_deps(&fs, &db, "doc.md")
                .unwrap()
                .len(),
            5
        );
    }

    #[test]
    fn test_read_note_file_expected_vault_hash_and_close_vault_keeps_external_grants() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_a_dir = tmp.path().join("vault_a");
        let vault_b_dir = tmp.path().join("vault_b");
        let ext_dir = tmp.path().join("external");
        let app_dir = tmp.path().join("appdata");
        std::fs::create_dir_all(&vault_a_dir).unwrap();
        std::fs::create_dir_all(&vault_b_dir).unwrap();
        std::fs::create_dir_all(&ext_dir).unwrap();

        let state = AppState::new(AppPaths::new(app_dir));
        let fs_a = VaultFs::open(vault_a_dir).unwrap();
        fs_a.write_note_atomic("a.md", "# Vault A Note").unwrap();
        let fs_b = VaultFs::open(vault_b_dir).unwrap();
        fs_b.write_note_atomic("b.md", "# Vault B Note").unwrap();

        let ext_file = ext_dir.join("standalone.markdown");
        std::fs::write(&ext_file, "# External Standalone").unwrap();
        let ext_img_a = ext_dir.join("a.png");
        let ext_img_b = ext_dir.join("b.png");
        std::fs::write(&ext_img_a, b"PNG_A").unwrap();
        std::fs::write(&ext_img_b, b"PNG_B").unwrap();

        let ext_targets = crate::vault::ingest_os_markdown_paths(
            &state.external_files,
            None,
            &[ext_file.as_os_str().to_os_string()],
            None,
        )
        .unwrap();
        let ext_id = match &ext_targets[0] {
            crate::vault::MarkdownOpenTarget::ExternalFile { external_id, .. } => {
                external_id.clone()
            }
            other => panic!("expected ExternalFile, got {other:?}"),
        };

        let app = tauri::test::mock_builder()
            .build(tauri::generate_context!())
            .expect("mock tauri app should build");

        let info_a = commands::activate_vault(&state, app.handle(), fs_a).unwrap();
        let hash_b = AppPaths::vault_hash(fs_b.root());

        // Matching expected_vault_hash & None both succeed
        let note_ok =
            commands::read_note_file_with_state(&state, "a.md", Some(&info_a.vault_hash))
                .unwrap();
        assert_eq!(note_ok.content, "# Vault A Note");
        assert_eq!(
            commands::read_note_file_with_state(&state, "a.md", None)
                .unwrap()
                .content,
            "# Vault A Note"
        );

        // Mismatched expected_vault_hash fails with VaultMismatch
        assert!(matches!(
            commands::read_note_file_with_state(&state, "a.md", Some(&hash_b)),
            Err(VaultError::VaultMismatch(_))
        ));

        // import_external_markdown_to_vault rejects mismatched vault hash under ActiveVault lock
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let import_err = rt.block_on(commands::import_external_markdown_to_vault_with_state(
            &state,
            &ext_id,
            &hash_b,
            "",
            None,
        ));
        assert!(matches!(import_err, Err(VaultError::VaultMismatch(_))));

        // Single-file asset protocol scope allows ONLY the resolved file, NOT its siblings
        let resolved_img = state
            .external_files
            .resolve_external_media_path(&ext_id, "./a.png")
            .unwrap();
        commands::allow_external_asset_file(app.handle(), &resolved_img).unwrap();
        assert!(app.asset_protocol_scope().is_allowed(&ext_img_a));
        assert!(!app.asset_protocol_scope().is_allowed(&ext_img_b));

        // close_vault drops ActiveVault & clears Vault self_writes, while keeping external grants alive
        state.self_writes.record("a.md", "dummy-hash");
        commands::close_vault_with_state(&state);
        assert!(matches!(
            commands::read_note_file_with_state(&state, "a.md", None),
            Err(VaultError::NoActiveVault)
        ));
        assert!(matches!(
            commands::read_note_file_with_state(&state, "a.md", Some(&info_a.vault_hash)),
            Err(VaultError::VaultMismatch(_))
        ));
        assert!(!state.self_writes.is_suppressed("a.md", "dummy-hash"));
        assert_eq!(
            state
                .external_files
                .read_external_markdown(&ext_id)
                .unwrap()
                .content,
            "# External Standalone"
        );

        // Mixed drag-drop prefers Markdown and counts skipped non-Markdown files;
        // media-only emits safe raster images.
        let mixed = commands::classify_drag_drop_paths(&[
            ext_file.clone(),
            ext_img_a.clone(),
            ext_dir.join("ignored.svg"),
        ]);
        assert_eq!(mixed.md_paths.len(), 1);
        assert!(mixed.media_paths.is_empty());
        assert_eq!(mixed.skipped_count, 2);

        let media_only = commands::classify_drag_drop_paths(&[
            ext_img_a,
            ext_dir.join("ignored.svg"),
        ]);
        assert!(media_only.md_paths.is_empty());
        assert_eq!(media_only.media_paths.len(), 1);
        assert_eq!(media_only.skipped_count, 1);
    }

    #[test]
    fn test_f001_os_intake_delivers_notices_only_envelope_and_mixed_drop_notice() {
        let tmp = tempfile::tempdir().unwrap();
        let app_dir = tmp.path().join("appdata");
        let ext_dir = tmp.path().join("external");
        std::fs::create_dir_all(&ext_dir).unwrap();

        let state = AppState::new(AppPaths::new(app_dir));
        let app = tauri::test::mock_builder()
            .build(tauri::generate_context!())
            .expect("mock tauri app should build");

        let huge_md = ext_dir.join("huge.md");
        let bad_utf8 = ext_dir.join("broken.markdown");
        let good_md = ext_dir.join("readme.md");
        let extra_png = ext_dir.join("photo.png");
        let extra_txt = ext_dir.join("notes.txt");
        std::fs::write(&huge_md, vec![b'a'; crate::vault::MAX_EXTERNAL_MD_BYTES + 1]).unwrap();
        std::fs::write(&bad_utf8, [0xff, 0xfe, 0x00]).unwrap();
        std::fs::write(&good_md, "# Valid Drop\n").unwrap();
        std::fs::write(&extra_png, b"PNG").unwrap();
        std::fs::write(&extra_txt, b"plain").unwrap();

        // Cold-start intake before any frontend listener registers: failed files still enqueue
        // a notices-only PendingOpenEnvelope that replays upon register_listener.
        let cold_report = commands::ingest_and_deliver_markdown_paths(
            &state,
            app.handle(),
            &[
                huge_md.as_os_str().to_os_string(),
                bad_utf8.as_os_str().to_os_string(),
            ],
            None,
        );
        assert!(cold_report.targets.is_empty());
        assert_eq!(cold_report.notices.len(), 2);
        assert_eq!(state.external_files.watched_dir_count(), 0);

        let replayed = state
            .open_delivery
            .lock()
            .unwrap()
            .register_listener(1);
        assert!(replayed.accepted);
        assert_eq!(replayed.pending.len(), 1);
        assert!(replayed.pending[0].targets.is_empty());
        assert_eq!(replayed.pending[0].notices.len(), 2);
        assert!(replayed.pending[0].notices[0].contains("huge.md"));
        assert!(replayed.pending[0].notices[1].contains("broken.markdown"));

        let cold_req_id = replayed.pending[0].request_id;
        state
            .open_delivery
            .lock()
            .unwrap()
            .ack_requests(1, &[cold_req_id]);

        // Mixed drag-drop delivers the valid `.md` target together with the skipped-files notice.
        let classified = commands::classify_drag_drop_paths(&[
            good_md.clone(),
            extra_png,
            extra_txt,
        ]);
        assert_eq!(classified.md_paths.len(), 1);
        assert_eq!(classified.skipped_count, 2);

        let extra_notices: Vec<String> =
            commands::format_mixed_drop_skipped_notice(classified.skipped_count)
                .into_iter()
                .collect();
        let drop_report = commands::ingest_and_deliver_markdown_paths_with_notices(
            &state,
            app.handle(),
            &classified.md_paths,
            None,
            extra_notices,
        );
        assert_eq!(drop_report.targets.len(), 1);
        assert_eq!(
            drop_report.notices,
            vec!["Skipped 2 non-Markdown files.".to_string()]
        );

        let drop_pending = state
            .open_delivery
            .lock()
            .unwrap()
            .register_listener(2);
        assert!(drop_pending.accepted);
        assert_eq!(drop_pending.pending.len(), 1);
        assert_eq!(drop_pending.pending[0].targets.len(), 1);
        assert_eq!(
            drop_pending.pending[0].notices,
            vec!["Skipped 2 non-Markdown files.".to_string()]
        );
    }

    #[test]
    fn test_tauri_conf_declares_markdown_bundle_file_associations() {
        let conf_json: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let associations = conf_json["bundle"]["fileAssociations"]
            .as_array()
            .expect("bundle.fileAssociations must be an array");
        let md_assoc = associations
            .iter()
            .find(|entry| {
                entry["ext"]
                    .as_array()
                    .is_some_and(|exts| {
                        let strs: Vec<&str> = exts.iter().filter_map(|v| v.as_str()).collect();
                        strs.contains(&"md") && strs.contains(&"markdown")
                    })
            })
            .expect("bundle.fileAssociations must declare md and markdown");
        assert_eq!(md_assoc["name"], "Markdown Document");
        assert_eq!(md_assoc["description"], "Markdown text document");
        assert_eq!(md_assoc["role"], "Editor");
    }

    #[test]
    fn test_import_vault_asset_from_path_enforces_expected_vault_hash() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_a_dir = tmp.path().join("vault_a");
        let vault_b_dir = tmp.path().join("vault_b");
        let outside_dir = tmp.path().join("outside");
        let app_dir = tmp.path().join("appdata");
        std::fs::create_dir_all(&vault_a_dir).unwrap();
        std::fs::create_dir_all(&vault_b_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        let img_bytes = b"\x89PNG\r\n\x1a\nfakepngpayload";
        let src_img = outside_dir.join("dropped.png");
        std::fs::write(&src_img, img_bytes).unwrap();
        let src_img_str = src_img.to_string_lossy().to_string();

        let state = AppState::new(AppPaths::new(app_dir));
        let fs_a = VaultFs::open(vault_a_dir).unwrap();
        let fs_b = VaultFs::open(vault_b_dir).unwrap();
        let vault_a_root = fs_a.root().to_path_buf();
        let hash_b = AppPaths::vault_hash(fs_b.root());

        let app = tauri::test::mock_builder()
            .build(tauri::generate_context!())
            .expect("mock tauri app should build");
        let info_a = commands::activate_vault(&state, app.handle(), fs_a).unwrap();

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        // 1. Mismatched expected_vault_hash must fail with VaultMismatch and copy nothing into assets/.
        let mismatch_err = rt
            .block_on(commands::import_vault_asset_from_path_with_state(
                &state,
                "Guides/Doc.md",
                &src_img_str,
                Some(&hash_b),
            ))
            .expect_err("mismatched vault hash must be rejected");
        assert!(matches!(mismatch_err, VaultError::VaultMismatch(_)));
        assert!(
            mismatch_err.to_string().contains("VaultMismatch"),
            "unexpected error string: {mismatch_err}"
        );
        assert!(
            !vault_a_root.join("assets").exists(),
            "assets/ directory must not be created or populated on VaultMismatch"
        );

        // 2. Matching expected_vault_hash succeeds and copies the asset into vault_a/assets/.
        let saved = rt
            .block_on(commands::import_vault_asset_from_path_with_state(
                &state,
                "Guides/Doc.md",
                &src_img_str,
                Some(&info_a.vault_hash),
            ))
            .expect("matching vault hash must succeed");
        assert!(saved.asset_rel_path.starts_with("assets/"));
        assert_eq!(
            saved.markdown_rel_path,
            format!("../{}", saved.asset_rel_path)
        );
        assert_eq!(
            std::fs::read(vault_a_root.join(&saved.asset_rel_path)).unwrap(),
            img_bytes
        );

        // 3. Omitted expected_vault_hash (None) remains backward compatible.
        let saved_compat = rt
            .block_on(commands::import_vault_asset_from_path_with_state(
                &state,
                "Guides/Doc.md",
                &src_img_str,
                None,
            ))
            .expect("omitted expected_vault_hash must stay backward compatible");
        assert_eq!(saved_compat.asset_rel_path, saved.asset_rel_path);

        // 4. After close_vault, passing an expected_vault_hash fails with VaultMismatch
        //    and omitting it fails with NoActiveVault.
        commands::close_vault_with_state(&state);
        assert!(matches!(
            rt.block_on(commands::import_vault_asset_from_path_with_state(
                &state,
                "Guides/Doc.md",
                &src_img_str,
                Some(&info_a.vault_hash),
            )),
            Err(VaultError::VaultMismatch(_))
        ));
        assert!(matches!(
            rt.block_on(commands::import_vault_asset_from_path_with_state(
                &state,
                "Guides/Doc.md",
                &src_img_str,
                None,
            )),
            Err(VaultError::NoActiveVault)
        ));
    }
}
