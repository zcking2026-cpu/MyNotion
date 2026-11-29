pub mod commands {
    use serde::Serialize;

    #[derive(Debug, Clone, PartialEq, Eq, Serialize)]
    pub struct AppHealthInfo {
        pub version: String,
        pub platform: String,
    }

    /// Return application version and host operating system identifier.
    #[tauri::command]
    pub fn app_health() -> AppHealthInfo {
        AppHealthInfo {
            version: env!("CARGO_PKG_VERSION").to_string(),
            platform: std::env::consts::OS.to_string(),
        }
    }
}

pub use commands::{app_health, AppHealthInfo};

/// Shared application state managed by Tauri.
/// Subsequent tasks extend this with Vault, SQLite index, LLM, and MCP managers.
#[derive(Default)]
pub struct AppState {}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![commands::app_health])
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
}
