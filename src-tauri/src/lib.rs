pub mod ai;
pub mod app_paths;
pub mod index;
pub mod llm;
pub mod secrets;
pub mod vault;

use ai::SnapshotStore;
use app_paths::AppPaths;
use index::{GlobalDb, IndexError, VaultDb};
use llm::StreamRegistry;
use secrets::SecretStore;
use std::sync::{Arc, Mutex};
use tauri::Manager;
use vault::{SelfWriteTracker, VaultError, VaultFs, VaultWatcher};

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
/// Subsequent tasks extend this with MCP managers.
pub struct AppState {
    pub app_paths: AppPaths,
    pub global_db: GlobalDb,
    pub secrets: SecretStore,
    pub llm_streams: StreamRegistry,
    pub ai_snapshots: SnapshotStore,
    pub active_vault: Mutex<Option<ActiveVault>>,
    pub self_writes: Arc<SelfWriteTracker>,
}

impl AppState {
    /// Construct application state with an explicit `AppPaths` root, returning any DB setup error.
    pub fn try_new(app_paths: AppPaths) -> Result<Self, IndexError> {
        let global_dir = app_paths.ensure_global_dir()?;
        let global_db = GlobalDb::open(&global_dir.join("global.sqlite"))?;
        let secrets = SecretStore::for_global_dir(&global_dir);
        Ok(Self {
            app_paths,
            global_db,
            secrets,
            llm_streams: StreamRegistry::default(),
            ai_snapshots: SnapshotStore::default(),
            active_vault: Mutex::new(None),
            self_writes: Arc::new(SelfWriteTracker::default()),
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
        execute_vault_tool_with_deps, list_vault_tool_definitions as list_vault_tools_impl,
        revert_ai_snapshot_with_deps, VaultToolDefinition, VaultToolResult,
    };
    use crate::app_paths::{sha256_hex, AppPaths};
    use crate::index::{
        ApprovalPolicy, BacklinkHit, ChatMessageRecord, ChatSessionRecord, DatabaseQuery,
        DatabaseRow, DatabaseViewSchema, LlmProviderRecord, RecentVault, SearchHit, SearchQuery,
        TaskFilter, TaskItem, ToolApprovalRecord, VaultDb,
    };
    use crate::llm::{
        delete_llm_provider_impl, list_llm_providers_impl, llm_abort_stream_impl,
        llm_stream_chat_impl, llm_test_connection_impl, save_llm_provider_impl, LlmChatRequest,
        LlmConnectionTestResult, LlmError, LlmStreamEvent, SaveLlmProviderInput,
    };
    use crate::vault::{
        apply_move_plan, extract_note_meta, fetch_bookmark_metadata as fetch_bookmark_impl,
        patch_yaml_frontmatter, plan_move_or_rename, BookmarkError, BookmarkMetadata, MovePlan,
        MoveReceipt, NoteFileContent, SavedAsset, SelfWriteTracker, VaultError, VaultFs,
        VaultTreeNode, VaultWatchEvent, VaultWatcher, WriteReceipt,
    };
    use crate::{ActiveVault, AppState};
    use serde::Serialize;
    use std::collections::HashMap;
    use std::path::PathBuf;
    use tauri::ipc::Channel;
    use tauri::{AppHandle, Emitter, State};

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

    /// Create a new starter Vault with 3 sample Markdown notes, index it, and open it.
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

    /// Read a UTF-8 Markdown note from the active Vault.
    #[tauri::command]
    pub fn read_note_file(
        rel_path: String,
        state: State<'_, AppState>,
    ) -> Result<NoteFileContent, VaultError> {
        active_fs(&state)?.read_note(&rel_path)
    }

    /// Atomically write a Markdown note while suppressing self-write watcher echoes
    /// and updating the SQLite + FTS5 index.
    #[tauri::command]
    pub fn write_note_file(
        rel_path: String,
        content: String,
        state: State<'_, AppState>,
    ) -> Result<WriteReceipt, VaultError> {
        let (fs, db) = active_fs_and_db(&state)?;
        let receipt = write_note_with_tracking(&fs, &state.self_writes, &rel_path, &content)?;
        let meta = extract_note_meta(&receipt.rel_path, &content);
        db.index_note(&meta, &receipt.hash, receipt.mtime_ms)?;
        Ok(receipt)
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

    /// Fetch webpage OpenGraph/HTML metadata with strict SSRF checks and offline fallback.
    #[tauri::command]
    pub async fn fetch_bookmark_metadata(url: String) -> Result<BookmarkMetadata, BookmarkError> {
        fetch_bookmark_impl(&url).await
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

    /// Return metadata and JSON schemas for all 10 built-in Vault AI tools.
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
        execute_vault_tool_with_deps(
            &fs,
            &db,
            &state.self_writes,
            &state.ai_snapshots,
            &name,
            args,
            preview_only,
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

    fn activate_vault(
        state: &AppState,
        app: &AppHandle,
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

        Ok(receipt)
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
    app_health, apply_move_note, chat_append_message, chat_create_session, chat_delete_session,
    chat_list_messages, chat_list_sessions, chat_rename_session, chat_update_message,
    chat_update_session_provider, create_folder, create_note_file, create_starter_vault,
    delete_llm_provider, delete_vault_entry, execute_vault_tool, extract_tasks,
    fetch_bookmark_metadata, get_backlinks, get_fold_state, get_folder_view_schema,
    get_global_setting, get_recent_vaults, get_tool_approval_policy, list_llm_providers,
    list_tool_approval_policies, list_vault_tool_definitions, list_vault_tree, llm_abort_stream,
    llm_stream_chat, llm_test_connection, open_vault, patch_note_frontmatter, plan_move_note,
    query_database_notes, read_note_file, revert_ai_snapshot, save_folder_view_schema,
    save_llm_provider, save_vault_asset, search_notes, set_fold_state, set_global_setting,
    set_tool_approval_policy, write_note_file, AppHealthInfo, VaultInfo,
};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .manage(AppState::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            commands::app_health,
            commands::open_vault,
            commands::create_starter_vault,
            commands::list_vault_tree,
            commands::read_note_file,
            commands::write_note_file,
            commands::create_note_file,
            commands::create_folder,
            commands::delete_vault_entry,
            commands::save_vault_asset,
            commands::search_notes,
            commands::get_backlinks,
            commands::extract_tasks,
            commands::plan_move_note,
            commands::apply_move_note,
            commands::fetch_bookmark_metadata,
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
        ])
        .build(tauri::generate_context!())
        .expect("error while building MyNotion application");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            let state = app_handle.state::<AppState>();
            state.llm_streams.cancel_all();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::mover::plan_move_or_rename;
    use crate::vault::VaultWatchEvent;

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
}
