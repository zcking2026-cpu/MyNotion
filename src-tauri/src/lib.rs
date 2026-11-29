pub mod app_paths;
pub mod vault;

use app_paths::AppPaths;
use std::sync::{Arc, Mutex};
use vault::{SelfWriteTracker, VaultFs, VaultWatcher};

/// Active Vault filesystem handle and live file watcher.
pub struct ActiveVault {
    pub fs: VaultFs,
    pub watcher: VaultWatcher,
}

/// Shared application state managed by Tauri.
/// Subsequent tasks extend this with SQLite index, LLM, and MCP managers.
pub struct AppState {
    pub app_paths: AppPaths,
    pub active_vault: Mutex<Option<ActiveVault>>,
    pub self_writes: Arc<SelfWriteTracker>,
}

impl AppState {
    /// Construct application state with an explicit `AppPaths` root.
    pub fn new(app_paths: AppPaths) -> Self {
        Self {
            app_paths,
            active_vault: Mutex::new(None),
            self_writes: Arc::new(SelfWriteTracker::default()),
        }
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new(AppPaths::resolve_default())
    }
}

pub mod commands {
    use crate::app_paths::{sha256_hex, AppPaths};
    use crate::vault::{
        NoteFileContent, SavedAsset, SelfWriteTracker, VaultError, VaultFs, VaultTreeNode,
        VaultWatcher, WriteReceipt,
    };
    use crate::{ActiveVault, AppState};
    use serde::Serialize;
    use std::path::PathBuf;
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

    /// Open an existing directory as the active Vault and start its file watcher.
    #[tauri::command]
    pub fn open_vault(
        path: String,
        state: State<'_, AppState>,
        app: AppHandle,
    ) -> Result<VaultInfo, VaultError> {
        let fs = VaultFs::open(PathBuf::from(path))?;
        activate_vault(&state, &app, fs)
    }

    /// Create a new starter Vault with 3 sample Markdown notes and open it.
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

    /// Atomically write a Markdown note while suppressing self-write watcher echoes.
    #[tauri::command]
    pub fn write_note_file(
        rel_path: String,
        content: String,
        state: State<'_, AppState>,
    ) -> Result<WriteReceipt, VaultError> {
        let fs = active_fs(&state)?;
        write_note_with_tracking(&fs, &state.self_writes, &rel_path, &content)
    }

    /// Create a new note inside `dir_rel` with a collision-safe filename from `title`.
    #[tauri::command]
    pub fn create_note_file(
        dir_rel: String,
        title: String,
        initial_content: Option<String>,
        state: State<'_, AppState>,
    ) -> Result<NoteFileContent, VaultError> {
        let fs = active_fs(&state)?;
        let rel_path = fs.allocate_unique_note_path(&dir_rel, &title)?;
        let content = match initial_content {
            Some(raw) => raw,
            None => build_default_note_content(&title),
        };
        let receipt = write_note_with_tracking(&fs, &state.self_writes, &rel_path, &content)?;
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

    /// Soft-delete a Vault note or folder into the operating system's Trash / Recycle Bin.
    #[tauri::command]
    pub fn delete_vault_entry(
        rel_path: String,
        state: State<'_, AppState>,
    ) -> Result<(), VaultError> {
        active_fs(&state)?.delete_to_trash(&rel_path)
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

    fn activate_vault(
        state: &AppState,
        app: &AppHandle,
        fs: VaultFs,
    ) -> Result<VaultInfo, VaultError> {
        let mut guard = state
            .active_vault
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // Drop any previous watcher before creating/starting the new Vault watcher.
        *guard = None;

        state.app_paths.ensure_global_dir()?;
        let app_data_dir = state.app_paths.ensure_vault_dir(fs.root())?;
        let vault_hash = AppPaths::vault_hash(fs.root());

        let emit_handle = app.clone();
        let watcher = VaultWatcher::start(
            fs.root().to_path_buf(),
            state.self_writes.clone(),
            Box::new(move |event| {
                let _ = emit_handle.emit("vault:fs-event", event);
            }),
        )?;

        let info = VaultInfo {
            root_path: fs.root().to_string_lossy().to_string(),
            vault_hash,
            app_data_dir: app_data_dir.to_string_lossy().to_string(),
        };

        *guard = Some(ActiveVault { fs, watcher });
        Ok(info)
    }

    /// Record self-write hash BEFORE writing to disk so watcher threads never race ahead.
    pub fn write_note_with_tracking(
        fs: &VaultFs,
        self_writes: &SelfWriteTracker,
        rel_path: &str,
        content: &str,
    ) -> Result<WriteReceipt, VaultError> {
        let (_, norm) = fs.resolve_safe(rel_path)?;
        if !norm.is_empty() {
            let expected_hash = sha256_hex(content.as_bytes());
            self_writes.record(&norm, &expected_hash);
        }
        fs.write_note_atomic(rel_path, content)
    }

    fn build_default_note_content(title: &str) -> String {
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
    app_health, create_folder, create_note_file, create_starter_vault, delete_vault_entry,
    list_vault_tree, open_vault, read_note_file, save_vault_asset, write_note_file, AppHealthInfo,
    VaultInfo,
};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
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
        ])
        .run(tauri::generate_context!())
        .expect("error while running MyNotion application");
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
