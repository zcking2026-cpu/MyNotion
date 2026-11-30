use crate::index::schema::{init_global_schema, init_vault_schema};
use crate::vault::fs::{VaultError, VaultFs};
use crate::vault::parser::{extract_note_meta, normalize_wikilink_target, ParsedNoteMeta};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use thiserror::Error;
use uuid::Uuid;

const UI_SCOPE_FOLD_STATE: &str = "fold_state";

#[derive(Debug, Error)]
pub enum IndexError {
    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("vault error: {0}")]
    Vault(#[from] VaultError),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

impl Serialize for IndexError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecentVault {
    pub vault_hash: String,
    pub root_path: String,
    pub display_name: String,
    pub last_opened_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LlmProviderRecord {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub base_url: String,
    pub model_id: String,
    pub context_window: Option<i64>,
    pub temperature: Option<f64>,
    pub has_api_key: bool,
    pub is_default: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpServerRecord {
    pub id: String,
    pub name: String,
    pub transport: String,
    pub enabled: bool,
    pub command: Option<String>,
    pub args_json: String,
    pub env_json: String,
    pub url: Option<String>,
    pub headers_json: String,
    pub auth_type: String,
    pub oauth_client_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct FrontmatterFilter {
    pub field: String,
    pub value: serde_json::Value,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SearchQuery {
    pub text: Option<String>,
    #[serde(default)]
    pub frontmatter_filters: Vec<FrontmatterFilter>,
    pub tag: Option<String>,
    pub folder_rel: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SearchHit {
    pub rel_path: String,
    pub title: String,
    pub icon: Option<String>,
    pub snippet: String,
    pub score: f64,
    pub tags: Vec<String>,
    pub frontmatter: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BacklinkHit {
    pub source_rel_path: String,
    pub source_title: String,
    pub target_raw: String,
    pub alias: Option<String>,
    pub line: usize,
    pub snippet: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TaskFilter {
    pub checked: Option<bool>,
    pub folder_rel: Option<String>,
    pub rel_path: Option<String>,
    pub text_contains: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskItem {
    pub rel_path: String,
    pub note_title: String,
    pub line: usize,
    pub text: String,
    pub checked: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct DatabaseFilter {
    pub field: String,
    pub op: String,
    pub value: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DatabaseSort {
    pub field: String,
    pub direction: String,
}

fn default_option_color() -> String {
    "gray".to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectOptionSchema {
    pub value: String,
    #[serde(default = "default_option_color")]
    pub color: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseColumnSchema {
    pub key: String,
    pub label: String,
    #[serde(rename = "type")]
    pub col_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visible: Option<bool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<SelectOptionSchema>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseViewSchema {
    pub view: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_subfolders: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_by: Option<String>,
    #[serde(default)]
    pub columns: Vec<DatabaseColumnSchema>,
    #[serde(default)]
    pub filters: Vec<DatabaseFilter>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sort: Option<DatabaseSort>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DatabaseQuery {
    pub source_folder: String,
    #[serde(default = "default_true")]
    pub include_subfolders: bool,
    #[serde(default)]
    pub filters: Vec<DatabaseFilter>,
    pub sort: Option<DatabaseSort>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DatabaseRow {
    pub rel_path: String,
    pub title: String,
    pub icon: Option<String>,
    pub folder_rel: String,
    pub tags: Vec<String>,
    pub frontmatter: serde_json::Value,
    pub mtime_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReindexSummary {
    pub indexed: usize,
    pub removed: usize,
    pub unchanged: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalPolicy {
    #[default]
    Ask,
    AlwaysAllow,
    Disabled,
}

impl ApprovalPolicy {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Ask => "ask",
            Self::AlwaysAllow => "always_allow",
            Self::Disabled => "disabled",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "ask" => Some(Self::Ask),
            "always_allow" => Some(Self::AlwaysAllow),
            "disabled" => Some(Self::Disabled),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolApprovalRecord {
    pub tool_id: String,
    pub policy: ApprovalPolicy,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpVaultOverrideRecord {
    pub server_id: String,
    pub enabled: bool,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatSessionRecord {
    pub id: String,
    pub title: String,
    pub provider_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatMessageRecord {
    pub id: String,
    pub session_id: String,
    pub seq: i64,
    pub role: String,
    pub content_json: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NoteVersionSummary {
    pub id: i64,
    pub rel_path: String,
    pub content_hash: String,
    pub byte_len: usize,
    pub reason: String,
    pub created_at: i64,
    pub preview: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NoteVersionDetail {
    pub summary: NoteVersionSummary,
    pub content: String,
}

fn now_ms() -> i64 {
    i64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis(),
    )
    .unwrap_or(i64::MAX)
}

fn normalize_rel_path(path: &str) -> String {
    path.replace('\\', "/").trim_matches('/').to_string()
}

pub(crate) fn rel_paths_match(a: &str, b: &str) -> bool {
    let na = normalize_rel_path(a);
    let nb = normalize_rel_path(b);
    #[cfg(windows)]
    {
        na.eq_ignore_ascii_case(&nb)
    }
    #[cfg(not(windows))]
    {
        na == nb
    }
}

fn extract_version_preview(content: &str) -> String {
    let (fm_raw, body, _) = crate::vault::parser::split_frontmatter(content);
    let first_body_line = body
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty());
    let candidate = if let Some(line) = first_body_line {
        line.to_string()
    } else if let Some(fm) = fm_raw {
        let parsed = crate::vault::parser::parse_yaml_frontmatter_to_json(fm);
        parsed
            .get("title")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| {
                fm.lines()
                    .map(str::trim)
                    .find(|line| !line.is_empty())
                    .map(ToString::to_string)
            })
            .unwrap_or_default()
    } else {
        String::new()
    };
    candidate.chars().take(100).collect()
}

fn row_to_version_detail(row: &rusqlite::Row<'_>) -> Result<NoteVersionDetail, rusqlite::Error> {
    let content: String = row.get(2)?;
    let byte_len_i64: i64 = row.get(4)?;
    let preview = extract_version_preview(&content);
    let summary = NoteVersionSummary {
        id: row.get(0)?,
        rel_path: row.get(1)?,
        content_hash: row.get(3)?,
        byte_len: usize::try_from(byte_len_i64).unwrap_or(0),
        reason: row.get(5)?,
        created_at: row.get(6)?,
        preview,
    };
    Ok(NoteVersionDetail { summary, content })
}

fn normalize_folder_rel(folder: &str) -> String {
    let norm = normalize_rel_path(folder);
    if norm == "." {
        String::new()
    } else {
        norm
    }
}

fn folder_and_stem(rel_path: &str) -> (String, String) {
    let norm = normalize_rel_path(rel_path);
    let folder = match norm.rsplit_once('/') {
        Some((dir, _)) => dir.to_string(),
        None => String::new(),
    };
    let stem = Path::new(&norm)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    (folder, stem)
}

fn strip_md_ext(rel_path: &str) -> String {
    if let Some(suffix_start) = rel_path.len().checked_sub(3) {
        if suffix_start > 0 && rel_path.as_bytes()[suffix_start..].eq_ignore_ascii_case(b".md") {
            return rel_path[..suffix_start].to_string();
        }
    }
    rel_path.to_string()
}

/// Global AppData SQLite store (`global.sqlite`).
#[derive(Clone)]
pub struct GlobalDb {
    conn: Arc<Mutex<Connection>>,
}

impl GlobalDb {
    /// Open or initialize `global.sqlite` at `path`.
    pub fn open(path: &Path) -> Result<Self, IndexError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        init_global_schema(&conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    /// Open an isolated in-memory global DB for unit tests.
    pub fn open_in_memory() -> Result<Self, IndexError> {
        let conn = Connection::open_in_memory()?;
        init_global_schema(&conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    fn lock_conn(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Return recent vaults ordered by most recently opened first.
    pub fn get_recent_vaults(&self) -> Result<Vec<RecentVault>, IndexError> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT vault_hash, root_path, display_name, last_opened_at
             FROM recent_vaults
             ORDER BY last_opened_at DESC, display_name ASC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(RecentVault {
                    vault_hash: row.get(0)?,
                    root_path: row.get(1)?,
                    display_name: row.get(2)?,
                    last_opened_at: row.get(3)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Insert or update a recently opened vault record.
    pub fn touch_recent_vault(&self, root_path: &str, vault_hash: &str) -> Result<(), IndexError> {
        let display_name = Path::new(root_path)
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(root_path)
            .to_string();
        let ts = now_ms();
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO recent_vaults (vault_hash, root_path, display_name, last_opened_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(vault_hash) DO UPDATE SET
               root_path = excluded.root_path,
               display_name = excluded.display_name,
               last_opened_at = excluded.last_opened_at",
            params![vault_hash, root_path, display_name, ts],
        )?;
        Ok(())
    }

    /// Read a global setting string by key.
    pub fn get_setting(&self, key: &str) -> Result<Option<String>, IndexError> {
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT value FROM global_settings WHERE key = ?1",
            params![key],
            |row| row.get(0),
        )
        .optional()
        .map_err(IndexError::from)
    }

    /// Upsert a global setting string by key.
    pub fn set_setting(&self, key: &str, value: &str) -> Result<(), IndexError> {
        let ts = now_ms();
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO global_settings (key, value, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET
               value = excluded.value,
               updated_at = excluded.updated_at",
            params![key, value, ts],
        )?;
        Ok(())
    }

    /// List all configured LLM provider profiles.
    pub fn list_llm_providers(&self) -> Result<Vec<LlmProviderRecord>, IndexError> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, name, kind, base_url, model_id, context_window, temperature,
                    has_api_key, is_default, created_at, updated_at
             FROM llm_providers
             ORDER BY is_default DESC, created_at ASC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(LlmProviderRecord {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    kind: row.get(2)?,
                    base_url: row.get(3)?,
                    model_id: row.get(4)?,
                    context_window: row.get(5)?,
                    temperature: row.get(6)?,
                    has_api_key: row.get::<_, i64>(7)? != 0,
                    is_default: row.get::<_, i64>(8)? != 0,
                    created_at: row.get(9)?,
                    updated_at: row.get(10)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Fetch a single configured LLM provider profile by ID.
    pub fn get_llm_provider(&self, id: &str) -> Result<Option<LlmProviderRecord>, IndexError> {
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT id, name, kind, base_url, model_id, context_window, temperature,
                    has_api_key, is_default, created_at, updated_at
             FROM llm_providers
             WHERE id = ?1",
            params![id],
            |row| {
                Ok(LlmProviderRecord {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    kind: row.get(2)?,
                    base_url: row.get(3)?,
                    model_id: row.get(4)?,
                    context_window: row.get(5)?,
                    temperature: row.get(6)?,
                    has_api_key: row.get::<_, i64>(7)? != 0,
                    is_default: row.get::<_, i64>(8)? != 0,
                    created_at: row.get(9)?,
                    updated_at: row.get(10)?,
                })
            },
        )
        .optional()
        .map_err(IndexError::from)
    }

    /// Insert or update an LLM provider profile.
    pub fn upsert_llm_provider(&self, provider: &LlmProviderRecord) -> Result<(), IndexError> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        if provider.is_default {
            tx.execute("UPDATE llm_providers SET is_default = 0", [])?;
        }
        let ts = now_ms();
        let created_at = if provider.created_at > 0 {
            provider.created_at
        } else {
            ts
        };
        let updated_at = if provider.updated_at > 0 {
            provider.updated_at
        } else {
            ts
        };
        tx.execute(
            "INSERT INTO llm_providers (
                id, name, kind, base_url, model_id, context_window, temperature,
                has_api_key, is_default, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               kind = excluded.kind,
               base_url = excluded.base_url,
               model_id = excluded.model_id,
               context_window = excluded.context_window,
               temperature = excluded.temperature,
               has_api_key = excluded.has_api_key,
               is_default = excluded.is_default,
               updated_at = excluded.updated_at",
            params![
                provider.id,
                provider.name,
                provider.kind,
                provider.base_url,
                provider.model_id,
                provider.context_window,
                provider.temperature,
                i64::from(provider.has_api_key),
                i64::from(provider.is_default),
                created_at,
                updated_at,
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Delete an LLM provider profile by ID.
    pub fn delete_llm_provider(&self, id: &str) -> Result<(), IndexError> {
        let conn = self.lock_conn();
        conn.execute("DELETE FROM llm_providers WHERE id = ?1", params![id])?;
        Ok(())
    }

    /// List all global MCP server definitions.
    pub fn list_mcp_servers(&self) -> Result<Vec<McpServerRecord>, IndexError> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, name, transport, enabled, command, args_json, env_json,
                    url, headers_json, auth_type, oauth_client_id, created_at, updated_at
             FROM mcp_servers
             ORDER BY created_at ASC, name ASC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(McpServerRecord {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    transport: row.get(2)?,
                    enabled: row.get::<_, i64>(3)? != 0,
                    command: row.get(4)?,
                    args_json: row.get(5)?,
                    env_json: row.get(6)?,
                    url: row.get(7)?,
                    headers_json: row.get(8)?,
                    auth_type: row.get(9)?,
                    oauth_client_id: row.get(10)?,
                    created_at: row.get(11)?,
                    updated_at: row.get(12)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Insert or update an MCP server definition.
    pub fn upsert_mcp_server(&self, server: &McpServerRecord) -> Result<(), IndexError> {
        let ts = now_ms();
        let created_at = if server.created_at > 0 {
            server.created_at
        } else {
            ts
        };
        let updated_at = if server.updated_at > 0 {
            server.updated_at
        } else {
            ts
        };
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO mcp_servers (
                id, name, transport, enabled, command, args_json, env_json,
                url, headers_json, auth_type, oauth_client_id, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               transport = excluded.transport,
               enabled = excluded.enabled,
               command = excluded.command,
               args_json = excluded.args_json,
               env_json = excluded.env_json,
               url = excluded.url,
               headers_json = excluded.headers_json,
               auth_type = excluded.auth_type,
               oauth_client_id = excluded.oauth_client_id,
               updated_at = excluded.updated_at",
            params![
                server.id,
                server.name,
                server.transport,
                i64::from(server.enabled),
                server.command,
                server.args_json,
                server.env_json,
                server.url,
                server.headers_json,
                server.auth_type,
                server.oauth_client_id,
                created_at,
                updated_at,
            ],
        )?;
        Ok(())
    }

    /// Fetch a single global MCP server definition by ID.
    pub fn get_mcp_server(&self, id: &str) -> Result<Option<McpServerRecord>, IndexError> {
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT id, name, transport, enabled, command, args_json, env_json,
                    url, headers_json, auth_type, oauth_client_id, created_at, updated_at
             FROM mcp_servers
             WHERE id = ?1",
            params![id],
            |row| {
                Ok(McpServerRecord {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    transport: row.get(2)?,
                    enabled: row.get::<_, i64>(3)? != 0,
                    command: row.get(4)?,
                    args_json: row.get(5)?,
                    env_json: row.get(6)?,
                    url: row.get(7)?,
                    headers_json: row.get(8)?,
                    auth_type: row.get(9)?,
                    oauth_client_id: row.get(10)?,
                    created_at: row.get(11)?,
                    updated_at: row.get(12)?,
                })
            },
        )
        .optional()
        .map_err(IndexError::from)
    }

    /// Replace all global MCP server definitions atomically inside a transaction.
    pub fn replace_mcp_servers(&self, servers: &[McpServerRecord]) -> Result<(), IndexError> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let ts = now_ms();

        let keep_ids: HashSet<&str> = servers.iter().map(|s| s.id.as_str()).collect();
        let existing_ids: Vec<String> = {
            let mut stmt = tx.prepare("SELECT id FROM mcp_servers")?;
            let rows = stmt
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };

        for old_id in existing_ids {
            if !keep_ids.contains(old_id.as_str()) {
                tx.execute("DELETE FROM mcp_servers WHERE id = ?1", params![old_id])?;
            }
        }

        for server in servers {
            let created_at = if server.created_at > 0 {
                server.created_at
            } else {
                ts
            };
            let updated_at = if server.updated_at > 0 {
                server.updated_at
            } else {
                ts
            };
            tx.execute(
                "INSERT INTO mcp_servers (
                    id, name, transport, enabled, command, args_json, env_json,
                    url, headers_json, auth_type, oauth_client_id, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
                 ON CONFLICT(id) DO UPDATE SET
                   name = excluded.name,
                   transport = excluded.transport,
                   enabled = excluded.enabled,
                   command = excluded.command,
                   args_json = excluded.args_json,
                   env_json = excluded.env_json,
                   url = excluded.url,
                   headers_json = excluded.headers_json,
                   auth_type = excluded.auth_type,
                   oauth_client_id = excluded.oauth_client_id,
                   updated_at = excluded.updated_at",
                params![
                    server.id,
                    server.name,
                    server.transport,
                    i64::from(server.enabled),
                    server.command,
                    server.args_json,
                    server.env_json,
                    server.url,
                    server.headers_json,
                    server.auth_type,
                    server.oauth_client_id,
                    created_at,
                    updated_at,
                ],
            )?;
        }

        tx.commit()?;
        Ok(())
    }

    /// Delete an MCP server definition by ID.
    pub fn delete_mcp_server(&self, id: &str) -> Result<(), IndexError> {
        let conn = self.lock_conn();
        conn.execute("DELETE FROM mcp_servers WHERE id = ?1", params![id])?;
        Ok(())
    }
}

/// Per-vault AppData SQLite + FTS5 index (`index.sqlite`).
#[derive(Clone)]
pub struct VaultDb {
    conn: Arc<Mutex<Connection>>,
}

#[cfg(windows)]
const NOTE_VERSIONS_REL_PATH_FILTER: &str = "lower(rel_path) = lower(?1)";
#[cfg(not(windows))]
const NOTE_VERSIONS_REL_PATH_FILTER: &str = "rel_path = ?1";

impl VaultDb {
    /// Open or initialize `index.sqlite` at `path`.
    pub fn open(path: &Path) -> Result<Self, IndexError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        init_vault_schema(&conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    /// Open an isolated in-memory vault index DB for unit tests.
    pub fn open_in_memory() -> Result<Self, IndexError> {
        let conn = Connection::open_in_memory()?;
        init_vault_schema(&conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    fn lock_conn(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Incrementally synchronize `index.sqlite` with all `.md` files in `fs`.
    /// Removes stale notes and re-parses only added or modified files.
    pub fn reindex_all(&self, fs: &VaultFs) -> Result<ReindexSummary, IndexError> {
        let live_files = fs.list_md_files()?;
        let live_set: HashSet<&str> = live_files.iter().map(String::as_str).collect();

        let existing_hashes: HashMap<String, (String, i64)> = {
            let conn = self.lock_conn();
            let mut stmt = conn.prepare("SELECT rel_path, content_hash, mtime_ms FROM notes")?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        (row.get::<_, String>(1)?, row.get::<_, i64>(2)?),
                    ))
                })?
                .collect::<Result<HashMap<_, _>, _>>()?;
            rows
        };

        let stale_paths: Vec<String> = existing_hashes
            .keys()
            .filter(|rel| !live_set.contains(rel.as_str()))
            .cloned()
            .collect();

        let mut to_index = Vec::new();
        let mut unchanged = 0usize;

        for rel in &live_files {
            let Ok(note) = fs.read_note(rel) else {
                continue;
            };
            if let Some((old_hash, old_mtime)) = existing_hashes.get(&note.rel_path) {
                if *old_hash == note.hash && *old_mtime == note.mtime_ms {
                    unchanged += 1;
                    continue;
                }
            }
            let meta = extract_note_meta(&note.rel_path, &note.content);
            to_index.push((meta, note.hash, note.mtime_ms));
        }

        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let ts = now_ms();

        for stale in &stale_paths {
            Self::remove_note_in_tx(&tx, stale)?;
        }
        for (meta, hash, mtime_ms) in &to_index {
            Self::index_note_in_tx(&tx, meta, hash, *mtime_ms, ts)?;
        }
        tx.commit()?;

        Ok(ReindexSummary {
            indexed: to_index.len(),
            removed: stale_paths.len(),
            unchanged,
        })
    }

    /// Index or update a single parsed Markdown note inside a transaction.
    pub fn index_note(
        &self,
        meta: &ParsedNoteMeta,
        hash: &str,
        mtime_ms: i64,
    ) -> Result<(), IndexError> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        Self::index_note_in_tx(&tx, meta, hash, mtime_ms, now_ms())?;
        tx.commit()?;
        Ok(())
    }

    fn index_note_in_tx(
        tx: &rusqlite::Transaction<'_>,
        meta: &ParsedNoteMeta,
        hash: &str,
        mtime_ms: i64,
        indexed_at: i64,
    ) -> Result<(), IndexError> {
        let norm_rel = normalize_rel_path(&meta.rel_path);
        let (folder_rel, file_stem) = folder_and_stem(&norm_rel);
        let tags_json = serde_json::to_string(&meta.tags)?;

        tx.execute(
            "INSERT INTO notes (
                rel_path, file_stem, folder_rel, title, icon, frontmatter_json,
                tags_json, plain_text, content_hash, mtime_ms, indexed_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(rel_path) DO UPDATE SET
               file_stem = excluded.file_stem,
               folder_rel = excluded.folder_rel,
               title = excluded.title,
               icon = excluded.icon,
               frontmatter_json = excluded.frontmatter_json,
               tags_json = excluded.tags_json,
               plain_text = excluded.plain_text,
               content_hash = excluded.content_hash,
               mtime_ms = excluded.mtime_ms,
               indexed_at = excluded.indexed_at",
            params![
                norm_rel,
                file_stem,
                folder_rel,
                meta.title,
                meta.icon,
                meta.frontmatter_json,
                tags_json,
                meta.plain_text,
                hash,
                mtime_ms,
                indexed_at,
            ],
        )?;

        tx.execute("DELETE FROM notes_fts WHERE rel_path = ?1", params![norm_rel])?;
        let tags_fts = meta.tags.join(" ");
        let headings_fts = meta
            .headings
            .iter()
            .map(|h| h.text.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        tx.execute(
            "INSERT INTO notes_fts (rel_path, title, tags, headings, plain_text)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![norm_rel, meta.title, tags_fts, headings_fts, meta.plain_text],
        )?;

        tx.execute(
            "DELETE FROM wikilinks WHERE source_rel_path = ?1",
            params![norm_rel],
        )?;
        if !meta.wikilinks.is_empty() {
            let mut stmt = tx.prepare(
                "INSERT INTO wikilinks (source_rel_path, target_raw, target_norm, alias, line_no, context_line)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )?;
            for link in &meta.wikilinks {
                let target_norm = normalize_wikilink_target(&link.target);
                stmt.execute(params![
                    norm_rel,
                    link.raw,
                    target_norm,
                    link.alias,
                    link.line as i64,
                    link.context_line,
                ])?;
            }
        }

        tx.execute("DELETE FROM tasks WHERE rel_path = ?1", params![norm_rel])?;
        if !meta.tasks.is_empty() {
            let mut stmt = tx.prepare(
                "INSERT INTO tasks (rel_path, line_no, text, checked)
                 VALUES (?1, ?2, ?3, ?4)",
            )?;
            for task in &meta.tasks {
                stmt.execute(params![
                    norm_rel,
                    task.line as i64,
                    task.text,
                    i64::from(task.checked),
                ])?;
            }
        }

        tx.execute("DELETE FROM headings WHERE rel_path = ?1", params![norm_rel])?;
        if !meta.headings.is_empty() {
            let mut stmt = tx.prepare(
                "INSERT INTO headings (rel_path, level, text, slug, line_no)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )?;
            for heading in &meta.headings {
                stmt.execute(params![
                    norm_rel,
                    i64::from(heading.level),
                    heading.text,
                    heading.slug,
                    heading.line as i64,
                ])?;
            }
        }

        Ok(())
    }

    /// Remove a single note from the SQLite + FTS5 index.
    pub fn remove_note(&self, rel_path: &str) -> Result<(), IndexError> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        Self::remove_note_in_tx(&tx, rel_path)?;
        tx.commit()?;
        Ok(())
    }

    /// Remove a note or an entire folder subtree from the SQLite + FTS5 index.
    pub fn remove_path_or_prefix(&self, rel_path: &str) -> Result<(), IndexError> {
        let norm = normalize_rel_path(rel_path);
        if norm.is_empty() {
            return Ok(());
        }
        let prefix = format!("{}/%", escape_like(&norm));
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        tx.execute(
            "DELETE FROM notes_fts WHERE rel_path = ?1 OR rel_path LIKE ?2 ESCAPE '\\'",
            params![norm, prefix],
        )?;
        tx.execute(
            "DELETE FROM notes WHERE rel_path = ?1 OR rel_path LIKE ?2 ESCAPE '\\'",
            params![norm, prefix],
        )?;
        tx.commit()?;
        Ok(())
    }

    fn remove_note_in_tx(tx: &rusqlite::Transaction<'_>, rel_path: &str) -> Result<(), IndexError> {
        let norm = normalize_rel_path(rel_path);
        tx.execute("DELETE FROM notes_fts WHERE rel_path = ?1", params![norm])?;
        tx.execute("DELETE FROM notes WHERE rel_path = ?1", params![norm])?;
        Ok(())
    }

    /// Return total number of indexed notes.
    pub fn note_count(&self) -> Result<usize, IndexError> {
        let conn = self.lock_conn();
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM notes", [], |row| row.get(0))?;
        Ok(usize::try_from(count).unwrap_or(0))
    }

    /// Return true if another indexed note (other than `exclude_rel_path`) has filename stem `stem`.
    pub fn has_stem_collision(
        &self,
        stem: &str,
        exclude_rel_path: &str,
    ) -> Result<bool, IndexError> {
        let norm_exclude = normalize_rel_path(exclude_rel_path);
        let conn = self.lock_conn();
        let found: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM notes
                 WHERE lower(file_stem) = lower(?1) AND lower(rel_path) != lower(?2)
                 LIMIT 1",
                params![stem, norm_exclude],
                |row| row.get(0),
            )
            .optional()?;
        Ok(found.is_some())
    }

    /// Return distinct note relative paths that hold incoming wikilinks targeting `target_rel_path`.
    pub fn incoming_link_sources(&self, target_rel_path: &str) -> Result<Vec<String>, IndexError> {
        let hits = self.get_backlinks(target_rel_path)?;
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for hit in hits {
            if seen.insert(hit.source_rel_path.clone()) {
                out.push(hit.source_rel_path);
            }
        }
        Ok(out)
    }

    /// Full-text search across note titles, tags, headings, and body text,
    /// combined with optional Frontmatter property, tag, and folder filters.
    pub fn search_notes(&self, query: SearchQuery) -> Result<Vec<SearchHit>, IndexError> {
        let limit = query.limit.unwrap_or(50).clamp(1, 500);
        let folder_filter = query
            .folder_rel
            .as_deref()
            .map(normalize_folder_rel)
            .filter(|s| !s.is_empty());
        let tag_filter = query
            .tag
            .as_deref()
            .map(|t| t.trim().trim_start_matches('#').to_lowercase())
            .filter(|t| !t.is_empty());

        let raw_text = query.text.as_deref().unwrap_or("").trim();
        let fts_expr = if raw_text.is_empty() {
            None
        } else {
            build_fts_query(raw_text)
        };

        struct CandidateRow {
            rel_path: String,
            title: String,
            icon: Option<String>,
            folder_rel: String,
            frontmatter_json: String,
            tags_json: String,
            plain_text: String,
            snippet: String,
            score: f64,
        }

        let candidates: Vec<CandidateRow> = {
            let conn = self.lock_conn();
            if let Some(ref match_expr) = fts_expr {
                let mut stmt = conn.prepare(
                    "SELECT n.rel_path, n.title, n.icon, n.folder_rel, n.frontmatter_json,
                            n.tags_json, n.plain_text,
                            snippet(notes_fts, 4, '<mark>', '</mark>', '...', 24) AS snip,
                            -bm25(notes_fts, 0.0, 5.0, 2.5, 2.0, 1.0) AS score
                     FROM notes_fts
                     JOIN notes n ON n.rel_path = notes_fts.rel_path
                     WHERE notes_fts MATCH ?1
                     ORDER BY score DESC, n.mtime_ms DESC, n.rel_path ASC",
                )?;
                let rows = stmt
                    .query_map(params![match_expr], |row| {
                        Ok(CandidateRow {
                            rel_path: row.get(0)?,
                            title: row.get(1)?,
                            icon: row.get(2)?,
                            folder_rel: row.get(3)?,
                            frontmatter_json: row.get(4)?,
                            tags_json: row.get(5)?,
                            plain_text: row.get(6)?,
                            snippet: row.get(7)?,
                            score: row.get(8)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                rows
            } else if !raw_text.is_empty() {
                // Non-alphanumeric text query fallback via LIKE so punctuation queries don't fail.
                let pattern = format!("%{}%", escape_like(raw_text));
                let mut stmt = conn.prepare(
                    "SELECT rel_path, title, icon, folder_rel, frontmatter_json,
                            tags_json, plain_text, substr(plain_text, 1, 160), 0.0
                     FROM notes
                     WHERE title LIKE ?1 ESCAPE '\\' OR plain_text LIKE ?1 ESCAPE '\\'
                     ORDER BY mtime_ms DESC, rel_path ASC",
                )?;
                let rows = stmt
                    .query_map(params![pattern], |row| {
                        Ok(CandidateRow {
                            rel_path: row.get(0)?,
                            title: row.get(1)?,
                            icon: row.get(2)?,
                            folder_rel: row.get(3)?,
                            frontmatter_json: row.get(4)?,
                            tags_json: row.get(5)?,
                            plain_text: row.get(6)?,
                            snippet: row.get(7)?,
                            score: row.get(8)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                rows
            } else {
                let mut stmt = conn.prepare(
                    "SELECT rel_path, title, icon, folder_rel, frontmatter_json,
                            tags_json, plain_text, substr(plain_text, 1, 160), 0.0
                     FROM notes
                     ORDER BY mtime_ms DESC, rel_path ASC",
                )?;
                let rows = stmt
                    .query_map([], |row| {
                        Ok(CandidateRow {
                            rel_path: row.get(0)?,
                            title: row.get(1)?,
                            icon: row.get(2)?,
                            folder_rel: row.get(3)?,
                            frontmatter_json: row.get(4)?,
                            tags_json: row.get(5)?,
                            plain_text: row.get(6)?,
                            snippet: row.get(7)?,
                            score: row.get(8)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                rows
            }
        };

        let mut hits = Vec::new();
        for row in candidates {
            if let Some(ref folder) = folder_filter {
                if row.folder_rel != *folder && !row.folder_rel.starts_with(&format!("{folder}/")) {
                    continue;
                }
            }

            let tags: Vec<String> = serde_json::from_str(&row.tags_json).unwrap_or_default();
            if let Some(ref expected_tag) = tag_filter {
                if !tags.iter().any(|t| t.to_lowercase() == *expected_tag) {
                    continue;
                }
            }

            let frontmatter: serde_json::Value = serde_json::from_str(&row.frontmatter_json)
                .unwrap_or_else(|_| serde_json::Value::Object(serde_json::Map::new()));

            let fm_matches = query
                .frontmatter_filters
                .iter()
                .all(|f| matches_frontmatter_filter(&frontmatter, &f.field, &f.value));
            if !fm_matches {
                continue;
            }

            let snippet = if row.snippet.trim().is_empty() {
                truncate_preview(&row.plain_text, 160)
            } else {
                row.snippet
            };

            hits.push(SearchHit {
                rel_path: row.rel_path,
                title: row.title,
                icon: row.icon,
                snippet,
                score: row.score,
                tags,
                frontmatter,
            });

            if hits.len() >= limit {
                break;
            }
        }

        Ok(hits)
    }

    /// Find all incoming `[[wikilinks]]` targeting `target_rel_path` by relative path,
    /// filename stem, or Frontmatter title (case-insensitive).
    pub fn get_backlinks(&self, target_rel_path: &str) -> Result<Vec<BacklinkHit>, IndexError> {
        let norm_rel = normalize_rel_path(target_rel_path);
        let target_no_ext = strip_md_ext(&norm_rel);
        let (_, target_stem) = folder_and_stem(&norm_rel);

        let conn = self.lock_conn();
        let target_title: Option<String> = conn
            .query_row(
                "SELECT title FROM notes WHERE lower(rel_path) = lower(?1)",
                params![norm_rel],
                |row| row.get(0),
            )
            .optional()?;
        let target_title_clean = target_title.unwrap_or_default();

        let target_root_md = format!("{target_stem}.md");
        let target_is_indexed: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM notes WHERE lower(rel_path) = lower(?1))",
                params![norm_rel],
                |row| row.get(0),
            )?;
        let root_stem_exists_elsewhere: bool = conn
            .query_row(
                "SELECT EXISTS(
                    SELECT 1 FROM notes
                    WHERE lower(rel_path) = lower(?1) AND lower(rel_path) != lower(?2)
                )",
                params![target_root_md, norm_rel],
                |row| row.get(0),
            )?;
        let allow_stem_match = target_is_indexed && !root_stem_exists_elsewhere
            || (!target_is_indexed
                && !root_stem_exists_elsewhere
                && norm_rel.eq_ignore_ascii_case(&target_root_md));

        let mut stmt = conn.prepare(
            "SELECT w.source_rel_path, n.title, w.target_raw, w.alias, w.line_no, w.context_line
             FROM wikilinks w
             JOIN notes n ON n.rel_path = w.source_rel_path
             WHERE lower(w.source_rel_path) != lower(?1)
               AND (
                    lower(w.target_norm) = lower(?2)
                 OR (?5 = 1 AND instr(w.target_norm, '/') = 0 AND lower(w.target_norm) = lower(?3))
                 OR (
                      ?4 != ''
                      AND lower(?4) != lower(?3)
                      AND lower(w.target_norm) = lower(?4)
                      AND NOT EXISTS (
                          SELECT 1 FROM notes r
                          WHERE lower(r.rel_path) = lower(?4 || '.md')
                            AND lower(r.rel_path) != lower(?1)
                      )
                 )
               )
             ORDER BY w.source_rel_path ASC, w.line_no ASC",
        )?;

        let rows = stmt
            .query_map(
                params![
                    norm_rel,
                    target_no_ext,
                    target_stem,
                    target_title_clean,
                    i64::from(allow_stem_match)
                ],
                |row| {
                    let line_i64: i64 = row.get(4)?;
                    Ok(BacklinkHit {
                        source_rel_path: row.get(0)?,
                        source_title: row.get(1)?,
                        target_raw: row.get(2)?,
                        alias: row.get(3)?,
                        line: usize::try_from(line_i64).unwrap_or(0),
                        snippet: row.get(5)?,
                    })
                },
            )?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(rows)
    }

    /// Query tasks across indexed notes with optional completion, folder, note, and text filters.
    pub fn extract_tasks(&self, filter: TaskFilter) -> Result<Vec<TaskItem>, IndexError> {
        let limit = filter.limit.unwrap_or(500).clamp(1, 5000);
        let folder_filter = filter
            .folder_rel
            .as_deref()
            .map(normalize_folder_rel)
            .filter(|s| !s.is_empty());
        let rel_filter = filter
            .rel_path
            .as_deref()
            .map(normalize_rel_path)
            .filter(|s| !s.is_empty());
        let text_filter = filter
            .text_contains
            .as_deref()
            .map(|t| t.trim().to_lowercase())
            .filter(|t| !t.is_empty());

        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT t.rel_path, n.title, n.folder_rel, t.line_no, t.text, t.checked
             FROM tasks t
             JOIN notes n ON n.rel_path = t.rel_path
             ORDER BY t.rel_path ASC, t.line_no ASC",
        )?;

        let rows = stmt.query_map([], |row| {
            let line_i64: i64 = row.get(3)?;
            let checked_i64: i64 = row.get(5)?;
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                usize::try_from(line_i64).unwrap_or(0),
                row.get::<_, String>(4)?,
                checked_i64 != 0,
            ))
        })?;

        let mut items = Vec::new();
        for row_res in rows {
            let (rel_path, note_title, folder_rel, line, text, checked) = row_res?;
            if let Some(expected_checked) = filter.checked {
                if checked != expected_checked {
                    continue;
                }
            }
            if let Some(ref target_rel) = rel_filter {
                if rel_path != *target_rel {
                    continue;
                }
            }
            if let Some(ref folder) = folder_filter {
                if folder_rel != *folder && !folder_rel.starts_with(&format!("{folder}/")) {
                    continue;
                }
            }
            if let Some(ref needle) = text_filter {
                if !text.to_lowercase().contains(needle) {
                    continue;
                }
            }

            items.push(TaskItem {
                rel_path,
                note_title,
                line,
                text,
                checked,
            });
            if items.len() >= limit {
                break;
            }
        }

        Ok(items)
    }

    /// Query notes for Table/Kanban Database views with source folder scoping,
    /// property filters, and sorting.
    pub fn query_database_notes(&self, query: DatabaseQuery) -> Result<Vec<DatabaseRow>, IndexError> {
        let source_folder = normalize_folder_rel(&query.source_folder);
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT rel_path, title, icon, folder_rel, tags_json, frontmatter_json, mtime_ms
             FROM notes
             ORDER BY title ASC, rel_path ASC",
        )?;

        let all_rows = stmt
            .query_map([], |row| {
                let tags_json: String = row.get(4)?;
                let fm_json: String = row.get(5)?;
                let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
                let frontmatter: serde_json::Value = serde_json::from_str(&fm_json)
                    .unwrap_or_else(|_| serde_json::Value::Object(serde_json::Map::new()));
                Ok(DatabaseRow {
                    rel_path: row.get(0)?,
                    title: row.get(1)?,
                    icon: row.get(2)?,
                    folder_rel: row.get(3)?,
                    tags,
                    frontmatter,
                    mtime_ms: row.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        let mut rows: Vec<DatabaseRow> = all_rows
            .into_iter()
            .filter(|row| {
                if source_folder.is_empty() {
                    if query.include_subfolders {
                        true
                    } else {
                        row.folder_rel.is_empty()
                    }
                } else if query.include_subfolders {
                    row.folder_rel == source_folder
                        || row.folder_rel.starts_with(&format!("{source_folder}/"))
                } else {
                    row.folder_rel == source_folder
                }
            })
            .filter(|row| {
                query
                    .filters
                    .iter()
                    .all(|f| matches_database_filter(row, f))
            })
            .collect();

        if let Some(ref sort) = query.sort {
            let desc = sort.direction.eq_ignore_ascii_case("desc");
            rows.sort_by(|a, b| {
                let va = extract_row_field_value(a, &sort.field);
                let vb = extract_row_field_value(b, &sort.field);
                compare_sort_field_values(va.as_ref(), vb.as_ref(), desc)
                    .then_with(|| a.rel_path.cmp(&b.rel_path))
            });
        }

        Ok(rows)
    }

    /// Read the AppData-stored JSON view schema for a folder (`""` or `"."` for Vault root).
    pub fn get_folder_view_schema(&self, folder_rel: &str) -> Result<Option<String>, IndexError> {
        let norm = normalize_folder_rel(folder_rel);
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT schema_json FROM folder_views WHERE folder_rel = ?1",
            params![norm],
            |row| row.get(0),
        )
        .optional()
        .map_err(IndexError::from)
    }

    /// Persist a folder's Table/Kanban view schema JSON in AppData `index.sqlite`.
    pub fn save_folder_view_schema(
        &self,
        folder_rel: &str,
        schema_json: &str,
    ) -> Result<(), IndexError> {
        let norm = normalize_folder_rel(folder_rel);
        let ts = now_ms();
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO folder_views (folder_rel, schema_json, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(folder_rel) DO UPDATE SET
               schema_json = excluded.schema_json,
               updated_at = excluded.updated_at",
            params![norm, schema_json, ts],
        )?;
        Ok(())
    }

    /// Migrate persisted `folder_views` schemas from `from_dir_rel` (and any nested
    /// `from_dir_rel/...` subfolders) to `to_dir_rel` inside a single SQLite transaction.
    pub fn migrate_folder_view_prefix(
        &self,
        from_dir_rel: &str,
        to_dir_rel: &str,
    ) -> Result<(), IndexError> {
        let norm_from = normalize_folder_rel(from_dir_rel);
        let norm_to = normalize_folder_rel(to_dir_rel);
        if norm_from.is_empty() || norm_from == norm_to {
            return Ok(());
        }

        let from_prefix = format!("{norm_from}/");
        let like_pattern = format!("{}/%", escape_like(&norm_from));

        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;

        let rows: Vec<(String, String, i64)> = {
            let mut stmt = tx.prepare(
                "SELECT folder_rel, schema_json, updated_at
                 FROM folder_views
                 WHERE folder_rel = ?1 OR folder_rel LIKE ?2 ESCAPE '\\'",
            )?;
            let collected = stmt
                .query_map(params![norm_from, like_pattern], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            collected
        };

        let exact_matches: Vec<(String, String, String, i64)> = rows
            .into_iter()
            .filter_map(|(old_rel, schema_json, updated_at)| {
                let new_rel = if old_rel == norm_from {
                    norm_to.clone()
                } else {
                    let rest = old_rel.strip_prefix(&from_prefix)?;
                    if norm_to.is_empty() {
                        rest.to_string()
                    } else {
                        format!("{norm_to}/{rest}")
                    }
                };
                Some((old_rel, new_rel, schema_json, updated_at))
            })
            .collect();

        if exact_matches.is_empty() {
            return Ok(());
        }

        for (old_rel, _, _, _) in &exact_matches {
            tx.execute(
                "DELETE FROM folder_views WHERE folder_rel = ?1",
                params![old_rel],
            )?;
        }

        for (_, new_rel, schema_json, updated_at) in &exact_matches {
            tx.execute(
                "INSERT INTO folder_views (folder_rel, schema_json, updated_at)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(folder_rel) DO UPDATE SET
                   schema_json = excluded.schema_json,
                   updated_at = excluded.updated_at",
                params![new_rel, schema_json, updated_at],
            )?;
        }

        tx.commit()?;
        Ok(())
    }

    /// Retrieve persisted outline heading fold IDs for a note path.
    pub fn get_fold_state(&self, rel_path: &str) -> Result<Vec<String>, IndexError> {
        let norm = normalize_rel_path(rel_path);
        let conn = self.lock_conn();
        let raw: Option<String> = conn
            .query_row(
                "SELECT value_json FROM ui_state WHERE scope = ?1 AND key = ?2",
                params![UI_SCOPE_FOLD_STATE, norm],
                |row| row.get(0),
            )
            .optional()?;
        match raw {
            Some(json) => Ok(serde_json::from_str(&json).unwrap_or_default()),
            None => Ok(Vec::new()),
        }
    }

    /// Persist outline heading fold IDs for a note path in AppData `index.sqlite`.
    pub fn set_fold_state(
        &self,
        rel_path: &str,
        collapsed_ids: &[String],
    ) -> Result<(), IndexError> {
        let norm = normalize_rel_path(rel_path);
        let value_json = serde_json::to_string(collapsed_ids)?;
        let ts = now_ms();
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO ui_state (scope, key, value_json, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(scope, key) DO UPDATE SET
               value_json = excluded.value_json,
               updated_at = excluded.updated_at",
            params![UI_SCOPE_FOLD_STATE, norm, value_json, ts],
        )?;
        Ok(())
    }

    /// Read the per-vault approval policy for `tool_id`, falling back to the built-in tool's
    /// `default_policy` (`always_allow` for read-only Vault tools, `ask` for mutating/MCP/unknown tools).
    pub fn get_tool_approval_policy(&self, tool_id: &str) -> Result<ApprovalPolicy, IndexError> {
        let clean = tool_id.trim();
        if clean.is_empty() {
            return Ok(ApprovalPolicy::Ask);
        }
        let default_policy = crate::ai::default_policy_for_tool(clean);
        let conn = self.lock_conn();
        let raw: Option<String> = conn
            .query_row(
                "SELECT policy FROM tool_approvals WHERE tool_id = ?1",
                params![clean],
                |row| row.get(0),
            )
            .optional()?;
        Ok(raw
            .as_deref()
            .and_then(ApprovalPolicy::parse)
            .unwrap_or(default_policy))
    }

    /// Persist a per-vault approval policy for `tool_id` in AppData `index.sqlite`.
    pub fn set_tool_approval_policy(
        &self,
        tool_id: &str,
        policy: ApprovalPolicy,
    ) -> Result<(), IndexError> {
        let clean = tool_id.trim();
        if clean.is_empty() {
            return Err(IndexError::Vault(VaultError::InvalidPath(
                "tool_id must not be empty".to_string(),
            )));
        }
        let ts = now_ms();
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO tool_approvals (tool_id, policy, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(tool_id) DO UPDATE SET
               policy = excluded.policy,
               updated_at = excluded.updated_at",
            params![clean, policy.as_str(), ts],
        )?;
        Ok(())
    }

    /// List all explicitly configured tool approval policies for the active Vault.
    pub fn list_tool_approval_policies(&self) -> Result<Vec<ToolApprovalRecord>, IndexError> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT tool_id, policy, updated_at
             FROM tool_approvals
             ORDER BY tool_id ASC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                let raw_policy: String = row.get(1)?;
                Ok(ToolApprovalRecord {
                    tool_id: row.get(0)?,
                    policy: ApprovalPolicy::parse(&raw_policy).unwrap_or(ApprovalPolicy::Ask),
                    updated_at: row.get(2)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    fn next_session_timestamp(conn: &Connection) -> Result<i64, IndexError> {
        let max_existing: i64 = conn.query_row(
            "SELECT COALESCE(MAX(updated_at), 0) FROM chat_sessions",
            [],
            |row| row.get(0),
        )?;
        Ok(now_ms().max(max_existing.saturating_add(1)))
    }

    /// List persisted AI chat sessions for the active Vault ordered by most recently updated first.
    pub fn chat_list_sessions(&self) -> Result<Vec<ChatSessionRecord>, IndexError> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, title, provider_id, created_at, updated_at
             FROM chat_sessions
             ORDER BY updated_at DESC, created_at DESC, id ASC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(ChatSessionRecord {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    provider_id: row.get(2)?,
                    created_at: row.get(3)?,
                    updated_at: row.get(4)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Create a new AI chat session in the active Vault's AppData SQLite DB.
    pub fn chat_create_session(
        &self,
        title: Option<&str>,
        provider_id: Option<&str>,
    ) -> Result<ChatSessionRecord, IndexError> {
        let clean_title = title
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("New Chat")
            .to_string();
        let clean_provider = provider_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let id = Uuid::new_v4().to_string();

        let conn = self.lock_conn();
        let ts = Self::next_session_timestamp(&conn)?;
        conn.execute(
            "INSERT INTO chat_sessions (id, title, provider_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, clean_title, clean_provider, ts, ts],
        )?;

        Ok(ChatSessionRecord {
            id,
            title: clean_title,
            provider_id: clean_provider,
            created_at: ts,
            updated_at: ts,
        })
    }

    /// Rename an existing AI chat session in the active Vault.
    pub fn chat_rename_session(
        &self,
        session_id: &str,
        title: &str,
    ) -> Result<ChatSessionRecord, IndexError> {
        let clean_id = session_id.trim();
        let clean_title = title.trim();
        if clean_id.is_empty() {
            return Err(IndexError::Vault(VaultError::InvalidPath(
                "session_id must not be empty".to_string(),
            )));
        }
        if clean_title.is_empty() {
            return Err(IndexError::Vault(VaultError::InvalidPath(
                "session title must not be empty".to_string(),
            )));
        }

        let conn = self.lock_conn();
        let ts = Self::next_session_timestamp(&conn)?;
        let changed = conn.execute(
            "UPDATE chat_sessions SET title = ?1, updated_at = ?2 WHERE id = ?3",
            params![clean_title, ts, clean_id],
        )?;
        if changed == 0 {
            return Err(IndexError::Vault(VaultError::NotFound(format!(
                "chat session '{clean_id}' not found"
            ))));
        }

        conn.query_row(
            "SELECT id, title, provider_id, created_at, updated_at
             FROM chat_sessions
             WHERE id = ?1",
            params![clean_id],
            |row| {
                Ok(ChatSessionRecord {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    provider_id: row.get(2)?,
                    created_at: row.get(3)?,
                    updated_at: row.get(4)?,
                })
            },
        )
        .map_err(IndexError::from)
    }

    /// Update the active model provider ID associated with an AI chat session.
    pub fn chat_update_session_provider(
        &self,
        session_id: &str,
        provider_id: Option<&str>,
    ) -> Result<ChatSessionRecord, IndexError> {
        let clean_id = session_id.trim();
        if clean_id.is_empty() {
            return Err(IndexError::Vault(VaultError::InvalidPath(
                "session_id must not be empty".to_string(),
            )));
        }
        let clean_provider = provider_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        let conn = self.lock_conn();
        let ts = Self::next_session_timestamp(&conn)?;
        let changed = conn.execute(
            "UPDATE chat_sessions SET provider_id = ?1, updated_at = ?2 WHERE id = ?3",
            params![clean_provider, ts, clean_id],
        )?;
        if changed == 0 {
            return Err(IndexError::Vault(VaultError::NotFound(format!(
                "chat session '{clean_id}' not found"
            ))));
        }

        conn.query_row(
            "SELECT id, title, provider_id, created_at, updated_at
             FROM chat_sessions
             WHERE id = ?1",
            params![clean_id],
            |row| {
                Ok(ChatSessionRecord {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    provider_id: row.get(2)?,
                    created_at: row.get(3)?,
                    updated_at: row.get(4)?,
                })
            },
        )
        .map_err(IndexError::from)
    }

    /// Delete an AI chat session (cascading to all its messages).
    pub fn chat_delete_session(&self, session_id: &str) -> Result<(), IndexError> {
        let clean_id = session_id.trim();
        if clean_id.is_empty() {
            return Ok(());
        }
        let conn = self.lock_conn();
        conn.execute("DELETE FROM chat_sessions WHERE id = ?1", params![clean_id])?;
        Ok(())
    }

    /// List all persisted messages for a chat session in sequential order.
    pub fn chat_list_messages(&self, session_id: &str) -> Result<Vec<ChatMessageRecord>, IndexError> {
        let clean_id = session_id.trim();
        if clean_id.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, session_id, seq, role, content_json, created_at
             FROM chat_messages
             WHERE session_id = ?1
             ORDER BY seq ASC, created_at ASC, id ASC",
        )?;
        let rows = stmt
            .query_map(params![clean_id], |row| {
                Ok(ChatMessageRecord {
                    id: row.get(0)?,
                    session_id: row.get(1)?,
                    seq: row.get(2)?,
                    role: row.get(3)?,
                    content_json: row.get(4)?,
                    created_at: row.get(5)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Append a message to an AI chat session, assigning the next `seq` and updating session `updated_at`.
    pub fn chat_append_message(
        &self,
        session_id: &str,
        id: Option<&str>,
        role: &str,
        content_json: &str,
    ) -> Result<ChatMessageRecord, IndexError> {
        let clean_session = session_id.trim();
        let clean_role = role.trim();
        if clean_session.is_empty() {
            return Err(IndexError::Vault(VaultError::InvalidPath(
                "session_id must not be empty".to_string(),
            )));
        }
        if !matches!(clean_role, "user" | "assistant" | "tool" | "system") {
            return Err(IndexError::Vault(VaultError::InvalidPath(format!(
                "invalid chat message role '{clean_role}'"
            ))));
        }
        serde_json::from_str::<serde_json::Value>(content_json)?;

        let msg_id = id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        let mut conn = self.lock_conn();
        let ts = Self::next_session_timestamp(&conn)?;
        let tx = conn.transaction()?;

        let exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM chat_sessions WHERE id = ?1",
                params![clean_session],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(IndexError::Vault(VaultError::NotFound(format!(
                "chat session '{clean_session}' not found"
            ))));
        }

        let seq: i64 = tx.query_row(
            "SELECT COALESCE(MAX(seq), 0) + 1 FROM chat_messages WHERE session_id = ?1",
            params![clean_session],
            |row| row.get(0),
        )?;

        tx.execute(
            "INSERT INTO chat_messages (id, session_id, seq, role, content_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![msg_id, clean_session, seq, clean_role, content_json, ts],
        )?;
        tx.execute(
            "UPDATE chat_sessions SET updated_at = ?1 WHERE id = ?2",
            params![ts, clean_session],
        )?;
        tx.commit()?;

        Ok(ChatMessageRecord {
            id: msg_id,
            session_id: clean_session.to_string(),
            seq,
            role: clean_role.to_string(),
            content_json: content_json.to_string(),
            created_at: ts,
        })
    }

    /// Update the serialized JSON payload of an existing persisted chat message.
    pub fn chat_update_message(
        &self,
        message_id: &str,
        content_json: &str,
    ) -> Result<ChatMessageRecord, IndexError> {
        let clean_id = message_id.trim();
        if clean_id.is_empty() {
            return Err(IndexError::Vault(VaultError::InvalidPath(
                "message_id must not be empty".to_string(),
            )));
        }
        serde_json::from_str::<serde_json::Value>(content_json)?;

        let conn = self.lock_conn();
        let changed = conn.execute(
            "UPDATE chat_messages SET content_json = ?1 WHERE id = ?2",
            params![content_json, clean_id],
        )?;
        if changed == 0 {
            return Err(IndexError::Vault(VaultError::NotFound(format!(
                "chat message '{clean_id}' not found"
            ))));
        }

        conn.query_row(
            "SELECT id, session_id, seq, role, content_json, created_at
             FROM chat_messages
             WHERE id = ?1",
            params![clean_id],
            |row| {
                Ok(ChatMessageRecord {
                    id: row.get(0)?,
                    session_id: row.get(1)?,
                    seq: row.get(2)?,
                    role: row.get(3)?,
                    content_json: row.get(4)?,
                    created_at: row.get(5)?,
                })
            },
        )
        .map_err(IndexError::from)
    }

    /// List all per-vault MCP server enable/disable overrides (`mcp_vault_overrides`).
    pub fn get_mcp_vault_overrides(&self) -> Result<Vec<McpVaultOverrideRecord>, IndexError> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT server_id, enabled, updated_at
             FROM mcp_vault_overrides
             ORDER BY server_id ASC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(McpVaultOverrideRecord {
                    server_id: row.get(0)?,
                    enabled: row.get::<_, i64>(1)? != 0,
                    updated_at: row.get(2)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Return a map of `server_id -> enabled` overrides for the active Vault.
    pub fn get_mcp_vault_overrides_map(&self) -> Result<HashMap<String, bool>, IndexError> {
        Ok(self
            .get_mcp_vault_overrides()?
            .into_iter()
            .map(|r| (r.server_id, r.enabled))
            .collect())
    }

    /// Return the active Vault's explicit enable override for `server_id`, if configured.
    pub fn get_mcp_vault_override(&self, server_id: &str) -> Result<Option<bool>, IndexError> {
        let clean = server_id.trim();
        if clean.is_empty() {
            return Ok(None);
        }
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT enabled FROM mcp_vault_overrides WHERE server_id = ?1",
            params![clean],
            |row| Ok(row.get::<_, i64>(0)? != 0),
        )
        .optional()
        .map_err(IndexError::from)
    }

    /// Persist (or remove when `enabled` is `None`) a per-vault MCP enable override.
    pub fn set_mcp_vault_override(
        &self,
        server_id: &str,
        enabled: Option<bool>,
    ) -> Result<(), IndexError> {
        let clean = server_id.trim();
        if clean.is_empty() {
            return Err(IndexError::Vault(VaultError::InvalidPath(
                "server_id must not be empty".to_string(),
            )));
        }
        let conn = self.lock_conn();
        match enabled {
            Some(flag) => {
                let ts = now_ms();
                conn.execute(
                    "INSERT INTO mcp_vault_overrides (server_id, enabled, updated_at)
                     VALUES (?1, ?2, ?3)
                     ON CONFLICT(server_id) DO UPDATE SET
                       enabled = excluded.enabled,
                       updated_at = excluded.updated_at",
                    params![clean, i64::from(flag), ts],
                )?;
            }
            None => {
                conn.execute(
                    "DELETE FROM mcp_vault_overrides WHERE server_id = ?1",
                    params![clean],
                )?;
            }
        }
        Ok(())
    }

    fn prune_note_versions_in_tx(
        tx: &rusqlite::Transaction<'_>,
        norm_rel: &str,
        cap: usize,
    ) -> Result<(), IndexError> {
        let cap_i64 = i64::try_from(cap.clamp(1, 500)).unwrap_or(500);
        let sql = format!(
            "DELETE FROM note_versions
             WHERE {NOTE_VERSIONS_REL_PATH_FILTER}
               AND id NOT IN (
                   SELECT id FROM note_versions
                   WHERE {NOTE_VERSIONS_REL_PATH_FILTER}
                   ORDER BY created_at DESC, id DESC
                   LIMIT ?2
               )"
        );
        tx.execute(&sql, params![norm_rel, cap_i64])?;
        Ok(())
    }

    fn insert_note_version_in_tx(
        tx: &rusqlite::Transaction<'_>,
        norm_rel: &str,
        content: &str,
        content_hash: &str,
        reason: &str,
        created_at: i64,
        cap: usize,
    ) -> Result<NoteVersionSummary, IndexError> {
        let byte_len = content.len();
        let byte_len_i64 = i64::try_from(byte_len).unwrap_or(i64::MAX);
        tx.execute(
            "INSERT INTO note_versions (
                rel_path, content, content_hash, byte_len, reason, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                norm_rel,
                content,
                content_hash,
                byte_len_i64,
                reason,
                created_at
            ],
        )?;
        let id = tx.last_insert_rowid();
        Self::prune_note_versions_in_tx(tx, norm_rel, cap)?;
        Ok(NoteVersionSummary {
            id,
            rel_path: norm_rel.to_string(),
            content_hash: content_hash.to_string(),
            byte_len,
            reason: reason.to_string(),
            created_at,
            preview: extract_version_preview(content),
        })
    }

    /// Persist a deduplicated version snapshot for `rel_path`, pruning oldest rows beyond `max_versions`.
    pub fn save_note_version(
        &self,
        rel_path: &str,
        content: &str,
        content_hash: &str,
        reason: &str,
        max_versions: usize,
    ) -> Result<Option<NoteVersionSummary>, IndexError> {
        let norm_rel = normalize_rel_path(rel_path);
        if norm_rel.is_empty() {
            return Err(IndexError::Vault(VaultError::InvalidPath(
                "note path cannot be empty".to_string(),
            )));
        }
        let clean_reason = {
            let trimmed = reason.trim();
            if trimmed.is_empty() {
                "manual"
            } else {
                trimmed
            }
        };
        let cap = max_versions.clamp(1, 500);

        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let latest_sql = format!(
            "SELECT content_hash FROM note_versions
             WHERE {NOTE_VERSIONS_REL_PATH_FILTER}
             ORDER BY created_at DESC, id DESC
             LIMIT 1"
        );
        let latest_hash: Option<String> = tx
            .query_row(&latest_sql, params![norm_rel], |row| row.get(0))
            .optional()?;
        if latest_hash.as_deref() == Some(content_hash) {
            return Ok(None);
        }

        let summary = Self::insert_note_version_in_tx(
            &tx,
            &norm_rel,
            content,
            content_hash,
            clean_reason,
            now_ms(),
            cap,
        )?;
        tx.commit()?;
        Ok(Some(summary))
    }

    /// Conditionally persist a `"checkpoint"` version for non-empty notes when no version exists
    /// or `min_interval_ms` has elapsed since the latest version and `content_hash` differs.
    pub fn maybe_save_checkpoint_version(
        &self,
        rel_path: &str,
        content: &str,
        content_hash: &str,
        min_interval_ms: i64,
        max_versions: usize,
    ) -> Result<Option<NoteVersionSummary>, IndexError> {
        let norm_rel = normalize_rel_path(rel_path);
        if norm_rel.is_empty() {
            return Err(IndexError::Vault(VaultError::InvalidPath(
                "note path cannot be empty".to_string(),
            )));
        }
        if content.trim().is_empty() {
            return Ok(None);
        }
        let cap = max_versions.clamp(1, 500);
        let min_interval = min_interval_ms.max(0);

        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let latest_sql = format!(
            "SELECT content_hash, created_at FROM note_versions
             WHERE {NOTE_VERSIONS_REL_PATH_FILTER}
             ORDER BY created_at DESC, id DESC
             LIMIT 1"
        );
        let latest: Option<(String, i64)> = tx
            .query_row(&latest_sql, params![norm_rel], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })
            .optional()?;

        let ts = now_ms();
        if let Some((latest_hash, latest_created_at)) = latest {
            if latest_hash == content_hash {
                return Ok(None);
            }
            if ts.saturating_sub(latest_created_at) < min_interval {
                return Ok(None);
            }
        }

        let summary = Self::insert_note_version_in_tx(
            &tx,
            &norm_rel,
            content,
            content_hash,
            "checkpoint",
            ts,
            cap,
        )?;
        tx.commit()?;
        Ok(Some(summary))
    }

    /// List version summaries for `rel_path`, newest first.
    pub fn list_note_versions(
        &self,
        rel_path: &str,
    ) -> Result<Vec<NoteVersionSummary>, IndexError> {
        let norm_rel = normalize_rel_path(rel_path);
        if norm_rel.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.lock_conn();
        let list_sql = format!(
            "SELECT id, rel_path, content, content_hash, byte_len, reason, created_at
             FROM note_versions
             WHERE {NOTE_VERSIONS_REL_PATH_FILTER}
             ORDER BY created_at DESC, id DESC"
        );
        let mut stmt = conn.prepare(&list_sql)?;
        let rows = stmt
            .query_map(params![norm_rel], |row| {
                row_to_version_detail(row).map(|d| d.summary)
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Fetch full version content and metadata by `version_id`.
    pub fn get_note_version(
        &self,
        version_id: i64,
    ) -> Result<Option<NoteVersionDetail>, IndexError> {
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT id, rel_path, content, content_hash, byte_len, reason, created_at
             FROM note_versions
             WHERE id = ?1",
            params![version_id],
            row_to_version_detail,
        )
        .optional()
        .map_err(IndexError::from)
    }

    /// Delete a single version row by `version_id`.
    pub fn delete_note_version(&self, version_id: i64) -> Result<(), IndexError> {
        let conn = self.lock_conn();
        conn.execute("DELETE FROM note_versions WHERE id = ?1", params![version_id])?;
        Ok(())
    }

    /// Migrate persisted version history rows when a note is moved or renamed.
    pub fn migrate_note_versions_path(
        &self,
        from_rel: &str,
        to_rel: &str,
    ) -> Result<(), IndexError> {
        let norm_from = normalize_rel_path(from_rel);
        let norm_to = normalize_rel_path(to_rel);
        if norm_from.is_empty() || norm_to.is_empty() || norm_from == norm_to {
            return Ok(());
        }
        let conn = self.lock_conn();
        #[cfg(windows)]
        conn.execute(
            "UPDATE note_versions SET rel_path = ?2 WHERE lower(rel_path) = lower(?1)",
            params![norm_from, norm_to],
        )?;
        #[cfg(not(windows))]
        conn.execute(
            "UPDATE note_versions SET rel_path = ?2 WHERE rel_path = ?1",
            params![norm_from, norm_to],
        )?;
        Ok(())
    }

    /// Enforce `max_versions` FIFO retention cap across all notes in `note_versions`.
    pub fn prune_all_note_versions(&self, max_versions: usize) -> Result<(), IndexError> {
        let cap = max_versions.clamp(1, 500);
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        #[cfg(windows)]
        let distinct_sql = "SELECT DISTINCT lower(rel_path) FROM note_versions";
        #[cfg(not(windows))]
        let distinct_sql = "SELECT DISTINCT rel_path FROM note_versions";
        let paths: Vec<String> = {
            let mut stmt = tx.prepare(distinct_sql)?;
            let collected = stmt
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            collected
        };
        for rel_path in paths {
            Self::prune_note_versions_in_tx(&tx, &rel_path, cap)?;
        }
        tx.commit()?;
        Ok(())
    }
}

fn build_fts_query(raw: &str) -> Option<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    for ch in raw.chars() {
        if ch.is_alphanumeric() || ch == '_' {
            current.push(ch);
        } else if !current.is_empty() {
            tokens.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }

    if tokens.is_empty() {
        return None;
    }

    let clauses: Vec<String> = tokens
        .into_iter()
        .map(|tok| format!("\"{}\"*", tok.replace('"', "\"\"")))
        .collect();
    Some(clauses.join(" AND "))
}

fn escape_like(input: &str) -> String {
    input
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

fn truncate_preview(text: &str, max_chars: usize) -> String {
    let single_line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out: String = single_line.chars().take(max_chars).collect();
    if single_line.chars().count() > max_chars {
        out.push_str("...");
    }
    out
}

fn get_frontmatter_field<'a>(
    fm: &'a serde_json::Value,
    field: &str,
) -> Option<&'a serde_json::Value> {
    if let Some(direct) = fm.get(field) {
        return Some(direct);
    }
    if field.contains('.') {
        let mut cursor = fm;
        for part in field.split('.') {
            cursor = cursor.get(part)?;
        }
        return Some(cursor);
    }
    None
}

fn json_numbers_eq(a: &serde_json::Number, b: &serde_json::Number) -> bool {
    if let (Some(ia), Some(ib)) = (a.as_i64(), b.as_i64()) {
        ia == ib
    } else if let (Some(ua), Some(ub)) = (a.as_u64(), b.as_u64()) {
        ua == ub
    } else if let (Some(fa), Some(fb)) = (a.as_f64(), b.as_f64()) {
        (fa - fb).abs() < 1e-9
    } else {
        false
    }
}

fn parse_bool_str(s: &str) -> Option<bool> {
    match s.trim().to_ascii_lowercase().as_str() {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

fn parse_json_number_str(s: &str) -> Option<serde_json::Number> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(n) = serde_json::from_str::<serde_json::Number>(trimmed) {
        return Some(n);
    }
    trimmed
        .parse::<f64>()
        .ok()
        .filter(|f| f.is_finite())
        .and_then(serde_json::Number::from_f64)
}

fn json_scalar_eq(actual: &serde_json::Value, expected: &serde_json::Value) -> bool {
    match (actual, expected) {
        (serde_json::Value::String(a), serde_json::Value::String(b)) => a.eq_ignore_ascii_case(b),
        (serde_json::Value::Number(a), serde_json::Value::Number(b)) => json_numbers_eq(a, b),
        (serde_json::Value::Bool(a), serde_json::Value::Bool(b)) => a == b,
        (serde_json::Value::Bool(a), serde_json::Value::String(b)) => {
            parse_bool_str(b).is_some_and(|eb| *a == eb)
        }
        (serde_json::Value::String(a), serde_json::Value::Bool(b)) => {
            parse_bool_str(a).is_some_and(|ea| ea == *b)
        }
        (serde_json::Value::Number(a), serde_json::Value::String(b)) => {
            parse_json_number_str(b).is_some_and(|eb| json_numbers_eq(a, &eb))
        }
        (serde_json::Value::String(a), serde_json::Value::Number(b)) => {
            parse_json_number_str(a).is_some_and(|ea| json_numbers_eq(&ea, b))
        }
        (serde_json::Value::Null, serde_json::Value::Null) => true,
        _ => actual == expected,
    }
}

fn matches_frontmatter_filter(
    fm: &serde_json::Value,
    field: &str,
    expected: &serde_json::Value,
) -> bool {
    let Some(actual) = get_frontmatter_field(fm, field) else {
        return expected.is_null();
    };
    if let serde_json::Value::Array(items) = actual {
        items.iter().any(|item| json_scalar_eq(item, expected))
    } else {
        json_scalar_eq(actual, expected)
    }
}

fn extract_row_field_value(row: &DatabaseRow, field: &str) -> Option<serde_json::Value> {
    match field {
        "title" => Some(serde_json::Value::String(row.title.clone())),
        "rel_path" => Some(serde_json::Value::String(row.rel_path.clone())),
        "folder_rel" => Some(serde_json::Value::String(row.folder_rel.clone())),
        "icon" => row.icon.clone().map(serde_json::Value::String),
        "mtime_ms" => Some(serde_json::Value::Number(row.mtime_ms.into())),
        "tags" => {
            let mut merged = Vec::new();
            let mut seen_lower = HashSet::new();
            for tag in &row.tags {
                let clean = tag.trim().trim_start_matches('#').trim();
                if !clean.is_empty() && seen_lower.insert(clean.to_lowercase()) {
                    merged.push(serde_json::Value::String(clean.to_string()));
                }
            }
            if let Some(fm_tags) = row.frontmatter.get("tags") {
                match fm_tags {
                    serde_json::Value::Array(items) => {
                        for item in items {
                            if let Some(s) = item.as_str() {
                                let clean = s.trim().trim_start_matches('#').trim();
                                if !clean.is_empty() && seen_lower.insert(clean.to_lowercase()) {
                                    merged.push(serde_json::Value::String(clean.to_string()));
                                }
                            }
                        }
                    }
                    serde_json::Value::String(s) => {
                        for part in s.split([',', ' ']) {
                            let clean = part.trim().trim_start_matches('#').trim();
                            if !clean.is_empty() && seen_lower.insert(clean.to_lowercase()) {
                                merged.push(serde_json::Value::String(clean.to_string()));
                            }
                        }
                    }
                    _ => {}
                }
            }
            if merged.is_empty() {
                None
            } else {
                Some(serde_json::Value::Array(merged))
            }
        }
        _ => get_frontmatter_field(&row.frontmatter, field).cloned(),
    }
}

fn is_json_empty(val: Option<&serde_json::Value>) -> bool {
    match val {
        None | Some(serde_json::Value::Null) => true,
        Some(serde_json::Value::String(s)) => s.trim().is_empty(),
        Some(serde_json::Value::Array(arr)) => arr.is_empty(),
        Some(serde_json::Value::Object(obj)) => obj.is_empty(),
        _ => false,
    }
}

fn matches_database_filter(row: &DatabaseRow, filter: &DatabaseFilter) -> bool {
    let actual = extract_row_field_value(row, &filter.field);
    let op = filter.op.as_str();
    match op {
        "is_empty" => is_json_empty(actual.as_ref()),
        "is_not_empty" => !is_json_empty(actual.as_ref()),
        "eq" | "equals" | "" => match (actual.as_ref(), filter.value.as_ref()) {
            (Some(a), Some(exp)) => match a {
                serde_json::Value::Array(items) => items.iter().any(|i| json_scalar_eq(i, exp)),
                _ => json_scalar_eq(a, exp),
            },
            (None, None) | (None, Some(serde_json::Value::Null)) => true,
            _ => false,
        },
        "neq" | "not_equals" => match (actual.as_ref(), filter.value.as_ref()) {
            (Some(a), Some(exp)) => match a {
                serde_json::Value::Array(items) => !items.iter().any(|i| json_scalar_eq(i, exp)),
                _ => !json_scalar_eq(a, exp),
            },
            (None, Some(serde_json::Value::Null)) | (None, None) => false,
            (None, Some(_)) => true,
            (Some(_), None) => true,
        },
        "contains" => {
            let Some(needle) = filter
                .value
                .as_ref()
                .and_then(|v| v.as_str())
                .map(str::to_lowercase)
            else {
                return false;
            };
            match actual.as_ref() {
                Some(serde_json::Value::String(s)) => s.to_lowercase().contains(&needle),
                Some(serde_json::Value::Array(items)) => items.iter().any(|item| {
                    item.as_str()
                        .is_some_and(|s| s.to_lowercase().contains(&needle))
                }),
                _ => false,
            }
        }
        _ => true,
    }
}

fn compare_sort_field_values(
    a: Option<&serde_json::Value>,
    b: Option<&serde_json::Value>,
    desc: bool,
) -> Ordering {
    match (is_json_empty(a), is_json_empty(b)) {
        (true, true) => Ordering::Equal,
        (true, false) => Ordering::Greater,
        (false, true) => Ordering::Less,
        (false, false) => {
            let ord = compare_json_values(a, b);
            if desc {
                ord.reverse()
            } else {
                ord
            }
        }
    }
}

fn compare_json_values(
    a: Option<&serde_json::Value>,
    b: Option<&serde_json::Value>,
) -> Ordering {
    match (a, b) {
        (None | Some(serde_json::Value::Null), None | Some(serde_json::Value::Null)) => {
            Ordering::Equal
        }
        (None | Some(serde_json::Value::Null), _) => Ordering::Greater,
        (_, None | Some(serde_json::Value::Null)) => Ordering::Less,
        (Some(va), Some(vb)) => match (va, vb) {
            (serde_json::Value::Number(na), serde_json::Value::Number(nb)) => na
                .as_f64()
                .unwrap_or(0.0)
                .partial_cmp(&nb.as_f64().unwrap_or(0.0))
                .unwrap_or(Ordering::Equal),
            (serde_json::Value::Bool(ba), serde_json::Value::Bool(bb)) => ba.cmp(bb),
            _ => value_sort_string(va)
                .to_lowercase()
                .cmp(&value_sort_string(vb).to_lowercase()),
        },
    }
}

fn value_sort_string(v: &serde_json::Value) -> String {
    match v {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Number(n) => n.to_string(),
        serde_json::Value::Bool(b) => b.to_string(),
        serde_json::Value::Array(arr) => arr
            .iter()
            .map(value_sort_string)
            .collect::<Vec<_>>()
            .join(", "),
        _ => v.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::parser::extract_note_meta;
    use tempfile::tempdir;

    #[test]
    fn test_fts5_search_backlinks_and_frontmatter_filter() {
        let db = VaultDb::open_in_memory().unwrap();

        let note1 = r#"---
title: Rust Async Guide
status: Todo
tags:
  - rust
  - async
---

# Rust Async Guide

Tokio runtime and channels. See [[projects/roadmap|Roadmap]] and [[inbox]].
"#;
        let note2 = r#"---
title: Project Roadmap
status: Done
tags:
  - planning
---

# Project Roadmap

Mentions [[rust-async]] by stem and [[notes/rust-async]] by relative path.
- [ ] Finish milestone one
- [x] Setup SQLite FTS5
"#;
        let note3 = r#"---
title: Daily Inbox
status: Todo
---

# Inbox

Quick scratchpad referencing [[notes/rust-async|Async Guide]].
"#;

        db.index_note(
            &extract_note_meta("notes/rust-async.md", note1),
            "h1",
            1000,
        )
        .unwrap();
        db.index_note(
            &extract_note_meta("projects/roadmap.md", note2),
            "h2",
            2000,
        )
        .unwrap();
        db.index_note(&extract_note_meta("inbox.md", note3), "h3", 3000)
            .unwrap();

        // FTS5 body/title search
        let fts_hits = db
            .search_notes(SearchQuery {
                text: Some("Tokio".to_string()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(fts_hits.len(), 1);
        assert_eq!(fts_hits[0].rel_path, "notes/rust-async.md");

        let title_hits = db
            .search_notes(SearchQuery {
                text: Some("Roadmap".to_string()),
                ..Default::default()
            })
            .unwrap();
        assert!(title_hits
            .iter()
            .any(|h| h.rel_path == "projects/roadmap.md"));

        // Frontmatter status = "Todo" filter
        let todo_hits = db
            .search_notes(SearchQuery {
                frontmatter_filters: vec![FrontmatterFilter {
                    field: "status".to_string(),
                    value: serde_json::Value::String("Todo".to_string()),
                }],
                ..Default::default()
            })
            .unwrap();
        assert_eq!(todo_hits.len(), 2);
        let todo_paths: Vec<&str> = todo_hits.iter().map(|h| h.rel_path.as_str()).collect();
        assert!(todo_paths.contains(&"notes/rust-async.md"));
        assert!(todo_paths.contains(&"inbox.md"));

        // Backlink lookup matching both filename stem and relative path
        let backlinks = db.get_backlinks("notes/rust-async.md").unwrap();
        let sources: Vec<&str> = backlinks
            .iter()
            .map(|b| b.source_rel_path.as_str())
            .collect();
        assert!(sources.contains(&"projects/roadmap.md"));
        assert!(sources.contains(&"inbox.md"));
        assert!(backlinks.len() >= 3);

        // Task extraction check
        let open_tasks = db
            .extract_tasks(TaskFilter {
                checked: Some(false),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(open_tasks.len(), 1);
        assert_eq!(open_tasks[0].text, "Finish milestone one");
    }

    #[test]
    fn test_global_db_and_vault_db_persistence_database_views_and_fold_state() {
        let tmp = tempdir().unwrap();
        let global = GlobalDb::open(&tmp.path().join("global").join("global.sqlite")).unwrap();

        global
            .touch_recent_vault(r"C:\Vaults\Alpha", "hash_alpha")
            .unwrap();
        global
            .touch_recent_vault(r"C:\Vaults\Beta", "hash_beta")
            .unwrap();
        let recent = global.get_recent_vaults().unwrap();
        assert_eq!(recent.len(), 2);
        assert_eq!(recent[0].vault_hash, "hash_beta");
        assert_eq!(recent[0].display_name, "Beta");

        global.set_setting("theme", "dark").unwrap();
        assert_eq!(global.get_setting("theme").unwrap().as_deref(), Some("dark"));

        let provider = LlmProviderRecord {
            id: "openai-main".to_string(),
            name: "OpenAI".to_string(),
            kind: "openai_compatible".to_string(),
            base_url: "https://api.openai.com/v1".to_string(),
            model_id: "gpt-4o".to_string(),
            context_window: Some(128000),
            temperature: Some(0.2),
            has_api_key: true,
            is_default: true,
            created_at: 100,
            updated_at: 100,
        };
        global.upsert_llm_provider(&provider).unwrap();
        assert_eq!(global.list_llm_providers().unwrap().len(), 1);
        global.delete_llm_provider("openai-main").unwrap();
        assert!(global.list_llm_providers().unwrap().is_empty());

        let mcp = McpServerRecord {
            id: "gh".to_string(),
            name: "GitHub".to_string(),
            transport: "http".to_string(),
            enabled: true,
            command: None,
            args_json: "[]".to_string(),
            env_json: "{}".to_string(),
            url: Some("https://api.githubcopilot.com/mcp".to_string()),
            headers_json: "{}".to_string(),
            auth_type: "oauth".to_string(),
            oauth_client_id: None,
            created_at: 100,
            updated_at: 100,
        };
        global.upsert_mcp_server(&mcp).unwrap();
        assert_eq!(global.list_mcp_servers().unwrap().len(), 1);
        global.delete_mcp_server("gh").unwrap();
        assert!(global.list_mcp_servers().unwrap().is_empty());

        let vault_fs = VaultFs::open(tmp.path().join("vault")).unwrap_or_else(|_| {
            std::fs::create_dir_all(tmp.path().join("vault")).unwrap();
            VaultFs::open(tmp.path().join("vault")).unwrap()
        });
        vault_fs
            .write_note_atomic("work/a.md", "---\ntitle: Zebra\npriority: 1\ntags: [rust]\n---\n")
            .unwrap();
        vault_fs
            .write_note_atomic("work/b.md", "---\ntitle: Alpha\npriority: 2\ntags: [db]\n---\n")
            .unwrap();

        let vault_db = VaultDb::open(&tmp.path().join("vault_data").join("index.sqlite")).unwrap();
        let summary1 = vault_db.reindex_all(&vault_fs).unwrap();
        assert_eq!(summary1.indexed, 2);
        let summary2 = vault_db.reindex_all(&vault_fs).unwrap();
        assert_eq!(summary2.unchanged, 2);

        vault_db
            .save_folder_view_schema("work", r#"{"view":"kanban","groupBy":"status"}"#)
            .unwrap();
        assert_eq!(
            vault_db
                .get_folder_view_schema("work")
                .unwrap()
                .as_deref(),
            Some(r#"{"view":"kanban","groupBy":"status"}"#)
        );

        vault_db
            .set_fold_state("work/a.md", &["h1-0".to_string(), "h2-3".to_string()])
            .unwrap();
        assert_eq!(
            vault_db.get_fold_state("work\\a.md").unwrap(),
            vec!["h1-0".to_string(), "h2-3".to_string()]
        );

        let rows = vault_db
            .query_database_notes(DatabaseQuery {
                source_folder: "work".to_string(),
                include_subfolders: true,
                filters: vec![DatabaseFilter {
                    field: "tags".to_string(),
                    op: "eq".to_string(),
                    value: Some(serde_json::Value::String("rust".to_string())),
                }],
                sort: Some(DatabaseSort {
                    field: "title".to_string(),
                    direction: "asc".to_string(),
                }),
            })
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].title, "Zebra");
    }

    #[test]
    fn test_fts5_underscore_and_snake_case_queries_never_error() {
        let db = VaultDb::open_in_memory().unwrap();
        let code_note = "---\ntitle: Rust FFI\n---\n\nCalls `write_note_atomic` and `_internal_helper`.\n";
        db.index_note(&extract_note_meta("ffi.md", code_note), "h_ffi", 1000)
            .unwrap();

        // Underscore-only queries must not raise `fts5: syntax error`.
        let single_underscore = db
            .search_notes(SearchQuery {
                text: Some("_".to_string()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(single_underscore.len(), 1);
        assert_eq!(single_underscore[0].rel_path, "ffi.md");

        let triple_underscore = db
            .search_notes(SearchQuery {
                text: Some("___".to_string()),
                ..Default::default()
            })
            .unwrap();
        assert!(triple_underscore.is_empty());

        // Snake-case programming identifiers match cleanly as single tokens.
        let snake = db
            .search_notes(SearchQuery {
                text: Some("write_note_atomic".to_string()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(snake.len(), 1);
        assert_eq!(snake[0].rel_path, "ffi.md");
    }

    #[test]
    fn test_backlinks_root_stem_precedence_not_bypassed_by_stem_title_fallback() {
        let db = VaultDb::open_in_memory().unwrap();

        // Neither note has Frontmatter title or # H1, so both fall back to title = "alpha".
        db.index_note(
            &extract_note_meta("alpha.md", "Root alpha note body."),
            "h_root",
            1000,
        )
        .unwrap();
        db.index_note(
            &extract_note_meta("sub/alpha.md", "Subfolder alpha note body."),
            "h_sub",
            1000,
        )
        .unwrap();
        db.index_note(
            &extract_note_meta("sub/custom.md", "---\ntitle: Custom Architecture\n---\nBody."),
            "h_custom",
            1000,
        )
        .unwrap();
        db.index_note(
            &extract_note_meta("custom.md", "Root custom note."),
            "h_rcustom",
            1000,
        )
        .unwrap();
        db.index_note(
            &extract_note_meta(
                "index.md",
                "Points to [[alpha]] and [[sub/alpha]] and [[Custom Architecture]].",
            ),
            "h_idx",
            1000,
        )
        .unwrap();

        let root_bl = db.get_backlinks("alpha.md").unwrap();
        assert_eq!(root_bl.len(), 1);
        assert_eq!(root_bl[0].target_raw, "[[alpha]]");

        // sub/alpha.md must ONLY match explicit [[sub/alpha]], never stem-fallback [[alpha]].
        let sub_bl = db.get_backlinks("sub/alpha.md").unwrap();
        assert_eq!(sub_bl.len(), 1);
        assert_eq!(sub_bl[0].target_raw, "[[sub/alpha]]");

        // Distinct Frontmatter title still matches sub/custom.md even when root custom.md exists.
        let custom_bl = db.get_backlinks("sub/custom.md").unwrap();
        assert_eq!(custom_bl.len(), 1);
        assert_eq!(custom_bl[0].target_raw, "[[Custom Architecture]]");
    }

    #[test]
    fn test_query_database_notes_string_tags_inline_tags_and_scalar_coercion() {
        let db = VaultDb::open_in_memory().unwrap();
        let note_a = "---\ntitle: Note Alpha\ntags: \"alpha, #beta\"\ndone: true\npoints: 42\n---\n\nHas #inline_tag in body.\n";
        let note_b = "---\ntitle: Note Beta\ntags:\n  - gamma\ndone: false\npoints: 7\n---\n\nPlain body.\n";

        db.index_note(&extract_note_meta("work/a.md", note_a), "ha", 1000)
            .unwrap();
        db.index_note(&extract_note_meta("work/b.md", note_b), "hb", 2000)
            .unwrap();

        // String Frontmatter tags ("alpha, #beta") and inline body #inline_tag match `tags eq ...`
        for expected_tag in ["alpha", "beta", "inline_tag"] {
            let hits = db
                .query_database_notes(DatabaseQuery {
                    source_folder: "work".to_string(),
                    include_subfolders: true,
                    filters: vec![DatabaseFilter {
                        field: "tags".to_string(),
                        op: "eq".to_string(),
                        value: Some(serde_json::Value::String(expected_tag.to_string())),
                    }],
                    sort: None,
                })
                .unwrap();
            assert_eq!(hits.len(), 1, "expected match for tag {expected_tag}");
            assert_eq!(hits[0].rel_path, "work/a.md");
        }

        // Boolean vs string coercion (`done eq "true"`)
        let done_true = db
            .query_database_notes(DatabaseQuery {
                source_folder: "work".to_string(),
                include_subfolders: true,
                filters: vec![DatabaseFilter {
                    field: "done".to_string(),
                    op: "eq".to_string(),
                    value: Some(serde_json::Value::String("true".to_string())),
                }],
                sort: None,
            })
            .unwrap();
        assert_eq!(done_true.len(), 1);
        assert_eq!(done_true[0].rel_path, "work/a.md");

        // Number vs string coercion (`points eq "42"`)
        let points_42 = db
            .query_database_notes(DatabaseQuery {
                source_folder: "work".to_string(),
                include_subfolders: true,
                filters: vec![DatabaseFilter {
                    field: "points".to_string(),
                    op: "eq".to_string(),
                    value: Some(serde_json::Value::String("42".to_string())),
                }],
                sort: None,
            })
            .unwrap();
        assert_eq!(points_42.len(), 1);
        assert_eq!(points_42[0].rel_path, "work/a.md");
    }

    #[test]
    fn test_chat_sessions_and_messages_persistence_and_cascade_delete() {
        let tmp = tempdir().unwrap();
        let vault_a = VaultDb::open(&tmp.path().join("vault_a").join("index.sqlite")).unwrap();
        let vault_b = VaultDb::open(&tmp.path().join("vault_b").join("index.sqlite")).unwrap();

        let session = vault_a
            .chat_create_session(Some("Architecture Review"), Some("prov-openai"))
            .unwrap();
        assert_eq!(session.title, "Architecture Review");
        assert_eq!(session.provider_id.as_deref(), Some("prov-openai"));

        let default_session = vault_a.chat_create_session(None, None).unwrap();
        assert_eq!(default_session.title, "New Chat");
        assert!(default_session.provider_id.is_none());

        let m1 = vault_a
            .chat_append_message(
                &session.id,
                None,
                "user",
                r#"{"text":"Summarize [[rust.md]]"}"#,
            )
            .unwrap();
        let m2 = vault_a
            .chat_append_message(
                &session.id,
                Some("msg-custom-2"),
                "assistant",
                r#"{"text":"Summary of [[rust.md]]","toolCalls":[]}"#,
            )
            .unwrap();
        assert_eq!(m1.seq, 1);
        assert_eq!(m2.seq, 2);
        assert_eq!(m2.id, "msg-custom-2");

        let renamed = vault_a
            .chat_rename_session(&session.id, "Rust Notes Review")
            .unwrap();
        assert_eq!(renamed.title, "Rust Notes Review");

        let updated_provider = vault_a
            .chat_update_session_provider(&session.id, Some("prov-anthropic"))
            .unwrap();
        assert_eq!(updated_provider.provider_id.as_deref(), Some("prov-anthropic"));

        let updated_msg = vault_a
            .chat_update_message(
                &m2.id,
                r#"{"text":"Updated summary","snapshotReverted":true}"#,
            )
            .unwrap();
        assert!(updated_msg.content_json.contains("snapshotReverted"));

        let msgs = vault_a.chat_list_messages(&session.id).unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].role, "user");
        assert_eq!(msgs[1].role, "assistant");

        let sessions_a = vault_a.chat_list_sessions().unwrap();
        assert_eq!(sessions_a.len(), 2);
        assert_eq!(sessions_a[0].id, session.id);

        // Vault B isolation: Vault B must see zero sessions from Vault A
        assert!(vault_b.chat_list_sessions().unwrap().is_empty());

        // Deleting session cascades and deletes its messages
        vault_a.chat_delete_session(&session.id).unwrap();
        assert_eq!(vault_a.chat_list_sessions().unwrap().len(), 1);
        assert!(vault_a.chat_list_messages(&session.id).unwrap().is_empty());
    }

    #[test]
    fn test_query_database_notes_sort_puts_null_empty_and_empty_tags_last_in_asc_and_desc() {
        let db = VaultDb::open_in_memory().unwrap();

        let n_low = "---\ntitle: Low Priority\npriority: 2\ntags:\n  - alpha\n---\n\nBody.\n";
        let n_high = "---\ntitle: High Priority\npriority: 10\ntags:\n  - zeta\n---\n\nBody.\n";
        let n_null = "---\ntitle: Missing Priority\npriority: null\n---\n\nBody.\n";
        let n_empty_str = "---\ntitle: Empty String Priority\npriority: \"\"\ntags: []\n---\n\nBody.\n";

        db.index_note(&extract_note_meta("work/low.md", n_low), "h1", 1000)
            .unwrap();
        db.index_note(&extract_note_meta("work/high.md", n_high), "h2", 2000)
            .unwrap();
        db.index_note(&extract_note_meta("work/null.md", n_null), "h3", 3000)
            .unwrap();
        db.index_note(&extract_note_meta("work/empty.md", n_empty_str), "h4", 4000)
            .unwrap();

        let asc_priority = db
            .query_database_notes(DatabaseQuery {
                source_folder: "work".to_string(),
                include_subfolders: true,
                filters: Vec::new(),
                sort: Some(DatabaseSort {
                    field: "priority".to_string(),
                    direction: "asc".to_string(),
                }),
            })
            .unwrap();
        let asc_paths: Vec<&str> = asc_priority.iter().map(|r| r.rel_path.as_str()).collect();
        assert_eq!(
            asc_paths,
            vec!["work/low.md", "work/high.md", "work/empty.md", "work/null.md"]
        );

        let desc_priority = db
            .query_database_notes(DatabaseQuery {
                source_folder: "work".to_string(),
                include_subfolders: true,
                filters: Vec::new(),
                sort: Some(DatabaseSort {
                    field: "priority".to_string(),
                    direction: "desc".to_string(),
                }),
            })
            .unwrap();
        let desc_paths: Vec<&str> = desc_priority.iter().map(|r| r.rel_path.as_str()).collect();
        assert_eq!(
            desc_paths,
            vec!["work/high.md", "work/low.md", "work/empty.md", "work/null.md"]
        );

        let desc_tags = db
            .query_database_notes(DatabaseQuery {
                source_folder: "work".to_string(),
                include_subfolders: true,
                filters: Vec::new(),
                sort: Some(DatabaseSort {
                    field: "tags".to_string(),
                    direction: "desc".to_string(),
                }),
            })
            .unwrap();
        let desc_tag_paths: Vec<&str> = desc_tags.iter().map(|r| r.rel_path.as_str()).collect();
        assert_eq!(
            desc_tag_paths,
            vec!["work/high.md", "work/low.md", "work/empty.md", "work/null.md"]
        );

        assert!(extract_row_field_value(&desc_tags[2], "tags").is_none());
        assert!(extract_row_field_value(&desc_tags[3], "tags").is_none());
    }

    #[test]
    fn test_migrate_folder_view_prefix() {
        let db = VaultDb::open_in_memory().unwrap();
        let arch_schema = r#"{"view":"table","source":"Architecture"}"#;
        let sub_schema = r#"{"view":"kanban","groupBy":"status"}"#;
        let other_schema = r#"{"view":"table","source":"Other"}"#;
        let similar_schema = r#"{"view":"table","source":"Architecture Two"}"#;

        db.save_folder_view_schema("Architecture", arch_schema).unwrap();
        db.save_folder_view_schema("Architecture/Sub", sub_schema).unwrap();
        db.save_folder_view_schema("Other", other_schema).unwrap();
        db.save_folder_view_schema("Architecture Two", similar_schema)
            .unwrap();

        db.migrate_folder_view_prefix("Architecture", "System Design")
            .unwrap();

        assert_eq!(
            db.get_folder_view_schema("System Design")
                .unwrap()
                .as_deref(),
            Some(arch_schema)
        );
        assert_eq!(
            db.get_folder_view_schema("System Design/Sub")
                .unwrap()
                .as_deref(),
            Some(sub_schema)
        );
        assert_eq!(db.get_folder_view_schema("Architecture").unwrap(), None);
        assert_eq!(db.get_folder_view_schema("Architecture/Sub").unwrap(), None);
        assert_eq!(
            db.get_folder_view_schema("Other").unwrap().as_deref(),
            Some(other_schema)
        );
        assert_eq!(
            db.get_folder_view_schema("Architecture Two")
                .unwrap()
                .as_deref(),
            Some(similar_schema)
        );
    }

    #[test]
    fn test_note_versions_dedupe_fifo_cap_checkpoint_and_path_migration() {
        let db = VaultDb::open_in_memory().unwrap();

        // Save 4 distinct versions for "notes/a.md" with max_versions = 3
        let v1 = db
            .save_note_version("notes/a.md", "v1 body", "h1", "manual", 3)
            .unwrap()
            .expect("v1 saved");
        assert_eq!(v1.rel_path, "notes/a.md");
        assert_eq!(v1.byte_len, "v1 body".len());
        assert_eq!(v1.preview, "v1 body");

        let v2 = db
            .save_note_version("notes/a.md", "v2 body", "h2", "manual", 3)
            .unwrap()
            .expect("v2 saved");
        let v3 = db
            .save_note_version("notes/a.md", "v3 body", "h3", "manual", 3)
            .unwrap()
            .expect("v3 saved");
        let v4 = db
            .save_note_version("notes/a.md", "v4 body", "h4", "manual", 3)
            .unwrap()
            .expect("v4 saved");

        let list = db.list_note_versions("notes/a.md").unwrap();
        assert_eq!(list.len(), 3);
        // Newest first, oldest (v1) pruned
        assert_eq!(
            list.iter().map(|v| v.id).collect::<Vec<_>>(),
            vec![v4.id, v3.id, v2.id]
        );
        assert!(db.get_note_version(v1.id).unwrap().is_none());

        // Consecutive identical content_hash is deduplicated (Ok(None), count unchanged)
        let dup = db
            .save_note_version("notes/a.md", "v4 body", "h4", "manual", 3)
            .unwrap();
        assert!(dup.is_none());
        assert_eq!(db.list_note_versions("notes/a.md").unwrap().len(), 3);

        // maybe_save_checkpoint_version: skips empty content
        let empty_cp = db
            .maybe_save_checkpoint_version("notes/cp.md", "   \n ", "h_empty", 180_000, 10)
            .unwrap();
        assert!(empty_cp.is_none());

        // Saves first checkpoint when 0 versions exist for non-empty content
        let cp1 = db
            .maybe_save_checkpoint_version(
                "notes/cp.md",
                "---\ntitle: CP\n---\n\nFirst checkpoint line",
                "h_cp1",
                180_000,
                10,
            )
            .unwrap()
            .expect("initial checkpoint saved");
        assert_eq!(cp1.reason, "checkpoint");
        assert_eq!(cp1.preview, "First checkpoint line");

        // Skips within 180_000ms interval even if hash changed
        let cp_skipped = db
            .maybe_save_checkpoint_version(
                "notes/cp.md",
                "---\ntitle: CP\n---\n\nSecond checkpoint line",
                "h_cp2",
                180_000,
                10,
            )
            .unwrap();
        assert!(cp_skipped.is_none());

        // Backdate cp1 created_at by 180_001ms to simulate interval elapsed
        {
            let conn = db.lock_conn();
            conn.execute(
                "UPDATE note_versions SET created_at = created_at - 180001 WHERE id = ?1",
                params![cp1.id],
            )
            .unwrap();
        }
        let cp2 = db
            .maybe_save_checkpoint_version(
                "notes/cp.md",
                "---\ntitle: CP\n---\n\nSecond checkpoint line",
                "h_cp2",
                180_000,
                10,
            )
            .unwrap()
            .expect("checkpoint saved once interval passes");
        assert_eq!(cp2.reason, "checkpoint");
        assert_eq!(db.list_note_versions("notes/cp.md").unwrap().len(), 2);

        // Migrate path moves all versions and empties old path
        db.migrate_note_versions_path("notes/a.md", "docs/b.md")
            .unwrap();
        assert!(db.list_note_versions("notes/a.md").unwrap().is_empty());
        let migrated = db.list_note_versions("docs/b.md").unwrap();
        assert_eq!(migrated.len(), 3);
        assert!(migrated.iter().all(|v| v.rel_path == "docs/b.md"));

        // prune_all_note_versions(2) trims each note to at most 2 newest rows
        db.prune_all_note_versions(2).unwrap();
        let after_prune_b = db.list_note_versions("docs/b.md").unwrap();
        assert_eq!(after_prune_b.len(), 2);
        assert_eq!(
            after_prune_b.iter().map(|v| v.id).collect::<Vec<_>>(),
            vec![v4.id, v3.id]
        );
        assert_eq!(db.list_note_versions("notes/cp.md").unwrap().len(), 2);

        // delete_note_version deletes targeted row cleanly
        db.delete_note_version(v3.id).unwrap();
        let remaining_b = db.list_note_versions("docs/b.md").unwrap();
        assert_eq!(remaining_b.len(), 1);
        assert_eq!(remaining_b[0].id, v4.id);

        // Preview truncates cleanly to 100 Unicode scalar chars without panic
        let long_line = "中".repeat(120);
        let long_v = db
            .save_note_version(
                "notes/unicode.md",
                &format!("---\ntitle: Uni\n---\n\n{long_line}\nSecond"),
                "h_uni",
                "manual",
                30,
            )
            .unwrap()
            .expect("unicode version saved");
        assert_eq!(long_v.preview.chars().count(), 100);
    }

    #[test]
    fn test_vault_schema_v1_migrates_to_v2_without_losing_rows() {
        let tmp = tempdir().unwrap();
        let db_path = tmp.path().join("index.sqlite");

        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "
                CREATE TABLE notes (
                    rel_path TEXT PRIMARY KEY,
                    file_stem TEXT NOT NULL,
                    folder_rel TEXT NOT NULL,
                    title TEXT NOT NULL,
                    icon TEXT,
                    frontmatter_json TEXT NOT NULL DEFAULT '{}',
                    tags_json TEXT NOT NULL DEFAULT '[]',
                    plain_text TEXT NOT NULL DEFAULT '',
                    content_hash TEXT NOT NULL,
                    mtime_ms INTEGER NOT NULL,
                    indexed_at INTEGER NOT NULL
                );
                CREATE VIRTUAL TABLE notes_fts USING fts5(
                    rel_path UNINDEXED,
                    title,
                    tags,
                    headings,
                    plain_text,
                    tokenize='unicode61'
                );
                CREATE TABLE headings (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    rel_path TEXT NOT NULL REFERENCES notes(rel_path) ON DELETE CASCADE,
                    level INTEGER NOT NULL,
                    text TEXT NOT NULL,
                    slug TEXT NOT NULL,
                    line_no INTEGER NOT NULL
                );
                CREATE TABLE folder_views (
                    folder_rel TEXT PRIMARY KEY,
                    schema_json TEXT NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                INSERT INTO notes (
                    rel_path, file_stem, folder_rel, title, icon,
                    frontmatter_json, tags_json, plain_text, content_hash, mtime_ms, indexed_at
                ) VALUES (
                    'notes/legacy.md', 'legacy', 'notes', 'Legacy Note', NULL,
                    '{}', '[\"rust\"]', 'calls write_note_atomic helper', 'h_legacy', 1000, 1000
                );
                INSERT INTO headings (rel_path, level, text, slug, line_no)
                VALUES ('notes/legacy.md', 1, 'Legacy Heading', 'legacy-heading', 1);
                INSERT INTO notes_fts (rel_path, title, tags, headings, plain_text)
                VALUES ('notes/legacy.md', 'Legacy Note', 'rust', 'Legacy Heading', 'calls write_note_atomic helper');
                INSERT INTO folder_views (folder_rel, schema_json, updated_at)
                VALUES ('notes', '{\"view\":\"table\"}', 1000);
                PRAGMA user_version = 1;
                ",
            )
            .unwrap();
        }

        let db = VaultDb::open(&db_path).unwrap();
        {
            let conn = db.lock_conn();
            let user_ver: i32 = conn
                .query_row("PRAGMA user_version", [], |r| r.get(0))
                .unwrap();
            assert_eq!(user_ver, crate::index::schema::VAULT_SCHEMA_VERSION);
        }

        // Existing rows in notes and folder_views are preserved
        assert_eq!(db.note_count().unwrap(), 1);
        assert_eq!(
            db.get_folder_view_schema("notes").unwrap().as_deref(),
            Some(r#"{"view":"table"}"#)
        );
        // Rebuilt FTS5 supports underscore queries on migrated rows
        let hits = db
            .search_notes(SearchQuery {
                text: Some("write_note_atomic".to_string()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].rel_path, "notes/legacy.md");

        // note_versions table is ready for inserts
        let saved = db
            .save_note_version("notes/legacy.md", "legacy body", "h_legacy", "manual", 30)
            .unwrap();
        assert!(saved.is_some());
    }

    #[cfg(windows)]
    #[test]
    fn test_note_versions_windows_case_insensitive_queries() {
        let db = VaultDb::open_in_memory().unwrap();

        let v1 = db
            .save_note_version("Notes/Doc.md", "v1 body", "h1", "manual", 5)
            .unwrap()
            .expect("v1 saved");
        let v2 = db
            .save_note_version("notes/doc.md", "v2 body", "h2", "manual", 5)
            .unwrap()
            .expect("v2 saved");

        // Listing matches both mixed-case rows regardless of query casing
        let listed = db.list_note_versions("NOTES/DOC.md").unwrap();
        assert_eq!(
            listed.iter().map(|v| v.id).collect::<Vec<_>>(),
            vec![v2.id, v1.id]
        );

        // Consecutive-hash dedupe matches across differing path case
        assert!(db
            .save_note_version("NOTES/doc.md", "v2 body", "h2", "manual", 5)
            .unwrap()
            .is_none());
        assert!(db
            .maybe_save_checkpoint_version("notes/DOC.md", "v2 body", "h2", 0, 5)
            .unwrap()
            .is_none());

        // Checkpoint throttle applies across mixed-case rows
        let cp3 = db
            .maybe_save_checkpoint_version("notes/doc.md", "v3 body", "h3", 0, 5)
            .unwrap()
            .expect("cp3 saved");
        assert!(db
            .maybe_save_checkpoint_version("Notes/Doc.md", "v4 body", "h4", 180_000, 5)
            .unwrap()
            .is_none());

        // FIFO retention cap on insert prunes across mixed-case rows
        let v4 = db
            .save_note_version("Notes/Doc.md", "v4 body", "h4", "manual", 2)
            .unwrap()
            .expect("v4 saved");
        let after_insert_prune = db.list_note_versions("notes/doc.md").unwrap();
        assert_eq!(
            after_insert_prune.iter().map(|v| v.id).collect::<Vec<_>>(),
            vec![v4.id, cp3.id]
        );
        assert!(db.get_note_version(v1.id).unwrap().is_none());
        assert!(db.get_note_version(v2.id).unwrap().is_none());

        // prune_all_note_versions groups mixed-case rows into a single retention bucket
        let v5 = db
            .save_note_version("notes/doc.md", "v5 body", "h5", "manual", 5)
            .unwrap()
            .expect("v5 saved");
        assert_eq!(db.list_note_versions("Notes/Doc.md").unwrap().len(), 3);
        db.prune_all_note_versions(1).unwrap();
        let after_prune_all = db.list_note_versions("Notes/Doc.md").unwrap();
        assert_eq!(
            after_prune_all.iter().map(|v| v.id).collect::<Vec<_>>(),
            vec![v5.id]
        );
    }

    #[test]
    fn test_strip_md_ext_and_reindex_handle_multibyte_cjk_headings_and_wikilinks() {
        assert_eq!(strip_md_ext("关于AI"), "关于AI");
        assert_eq!(strip_md_ext("我的笔记1"), "我的笔记1");
        assert_eq!(strip_md_ext("关于AI.MD"), "关于AI");
        assert_eq!(strip_md_ext(".md"), ".md");

        let tmp = tempfile::tempdir().unwrap();
        let fs = crate::vault::fs::VaultFs::open(tmp.path().to_path_buf()).unwrap();
        let db = VaultDb::open_in_memory().unwrap();
        fs.write_note_atomic(
            "无标题.md",
            "---\ntitle: \"无标题\"\n---\n\n# 当 AI 开始接手整项任务，我们该怎样判断它好不好用？\n\n## 能读更多资料，也要找得准\n\n参见 [[关于AI]] 与 [[我的笔记1]]。\n",
        )
        .unwrap();
        fs.write_note_atomic("关于AI.md", "# 关于AI\n\n测试正文。\n")
            .unwrap();

        let stats = db.reindex_all(&fs).unwrap();
        assert_eq!(stats.indexed, 2);
        let backlinks = db.get_backlinks("关于AI.md").unwrap();
        assert_eq!(backlinks.len(), 1);
        assert_eq!(backlinks[0].source_rel_path, "无标题.md");
    }
}
