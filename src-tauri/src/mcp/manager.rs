use crate::index::{GlobalDb, McpServerRecord};
use crate::mcp::config::{
    cleanup_orphaned_mcp_secrets, import_mcp_servers_json, resolve_server_secrets,
};
use crate::mcp::oauth::{BrowserOpener, OAuthClient};
use crate::mcp::transport_http::HttpTransport;
use crate::mcp::transport_stdio::StdioTransport;
use crate::mcp::types::{
    extract_text_from_mcp_content, extract_text_from_prompt_content, format_namespaced_tool_name,
    McpCapabilitiesSnapshot, McpConnectionState, McpError, McpGetPromptResult, McpPrompt,
    McpPromptArgument, McpPromptMessage, McpReadResourceResult, McpResource, McpResourceContent,
    McpResourceTemplate, McpServerStatusInfo, McpTool, McpToolCallResult, McpTransportKind,
};
use crate::secrets::SecretStore;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, RwLock as StdRwLock};
use std::time::Duration;
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;
use tokio::sync::{Mutex as AsyncMutex, RwLock as AsyncRwLock};

const MAX_PAGINATION_PAGES: usize = 50;
const SHUTDOWN_DISCONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

enum TransportClient {
    Stdio(StdioTransport),
    Http(HttpTransport),
}

impl TransportClient {
    async fn request(&self, method: &str, params: Option<Value>) -> Result<Value, McpError> {
        match self {
            Self::Stdio(t) => t.request(method, params).await,
            Self::Http(t) => t.request(method, params).await,
        }
    }

    async fn close(&self) -> Result<(), McpError> {
        match self {
            Self::Stdio(t) => t.close().await,
            Self::Http(t) => t.close().await,
        }
    }
}

struct ConnectedMcpSession {
    transport: TransportClient,
}

#[derive(Debug, Clone, Default)]
struct ServerRuntimeState {
    state: McpConnectionState,
    error: Option<String>,
    protocol_version: Option<String>,
    server_info: Option<Value>,
    tools: Vec<McpTool>,
    resources: Vec<McpResource>,
    resource_templates: Vec<McpResourceTemplate>,
    prompts: Vec<McpPrompt>,
}

struct McpManagerInner {
    global_db: GlobalDb,
    secrets: SecretStore,
    http_client: reqwest::Client,
    oauth: Arc<OAuthClient>,
    sessions: AsyncRwLock<HashMap<String, Arc<ConnectedMcpSession>>>,
    runtimes: StdRwLock<HashMap<String, ServerRuntimeState>>,
    server_locks: AsyncMutex<HashMap<String, Arc<AsyncMutex<()>>>>,
}

impl McpManagerInner {
    async fn lock_for_server(&self, server_id: &str) -> Arc<AsyncMutex<()>> {
        let mut guard = self.server_locks.lock().await;
        guard
            .entry(server_id.to_string())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }
}

#[derive(Clone)]
pub struct McpManager {
    inner: Arc<McpManagerInner>,
}

impl McpManager {
    pub fn new(global_db: GlobalDb, secrets: SecretStore) -> Self {
        let http_client = reqwest::Client::builder()
            .connect_timeout(HTTP_CONNECT_TIMEOUT)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        let oauth = Arc::new(OAuthClient::new(secrets.clone(), http_client.clone()));
        Self {
            inner: Arc::new(McpManagerInner {
                global_db,
                secrets,
                http_client,
                oauth,
                sessions: AsyncRwLock::new(HashMap::new()),
                runtimes: StdRwLock::new(HashMap::new()),
                server_locks: AsyncMutex::new(HashMap::new()),
            }),
        }
    }

    /// Save raw `{ "mcpServers": { ... } }` JSON: extracts secrets to `SecretStore`,
    /// disconnects removed/changed/disabled servers, replaces rows in `GlobalDb`,
    /// cleans up orphaned `mcp:` secrets, and returns updated sanitized server views.
    pub async fn save_config_json(
        &self,
        raw_json: &str,
        vault_overrides: &HashMap<String, bool>,
    ) -> Result<Vec<McpServerStatusInfo>, McpError> {
        let old_servers = self
            .inner
            .global_db
            .list_mcp_servers()
            .map_err(|e| McpError::Storage(e.to_string()))?;

        let new_servers = import_mcp_servers_json(raw_json, &self.inner.secrets)?;

        let old_by_id: HashMap<&str, &McpServerRecord> =
            old_servers.iter().map(|s| (s.id.as_str(), s)).collect();
        let new_by_id: HashMap<&str, &McpServerRecord> =
            new_servers.iter().map(|s| (s.id.as_str(), s)).collect();

        let mut to_disconnect = Vec::new();
        for old in &old_servers {
            match new_by_id.get(old.id.as_str()) {
                None => to_disconnect.push(old.id.clone()),
                Some(updated) => {
                    if !updated.enabled || server_connection_changed(old, updated) {
                        to_disconnect.push(old.id.clone());
                    }
                }
            }
        }
        // Also prune runtime state for deleted IDs.
        let removed_ids: Vec<String> = old_by_id
            .keys()
            .filter(|id| !new_by_id.contains_key(**id))
            .map(|id| (*id).to_string())
            .collect();

        for id in to_disconnect {
            let _ = self.disconnect_server(&id).await;
        }
        {
            let mut rt = self
                .inner
                .runtimes
                .write()
                .unwrap_or_else(|p| p.into_inner());
            for id in &removed_ids {
                rt.remove(id);
            }
        }
        for id in removed_ids {
            let _ = self.inner.oauth.logout(&id);
        }

        self.inner
            .global_db
            .replace_mcp_servers(&new_servers)
            .map_err(|e| McpError::Storage(e.to_string()))?;

        cleanup_orphaned_mcp_secrets(&old_servers, &new_servers, &self.inner.secrets);

        self.list_status(vault_overrides)
    }

    /// Connect (or reconnect) an MCP server by ID, perform the MCP handshake,
    /// and cache discovered tools, resources, resource templates, and prompts.
    pub async fn connect_server(&self, id: &str) -> Result<(), McpError> {
        let server_id = id.trim();
        if server_id.is_empty() {
            return Err(McpError::InvalidConfig("server_id must not be empty".into()));
        }

        let server_lock = self.inner.lock_for_server(server_id).await;
        let _guard = server_lock.lock().await;

        let record = self
            .inner
            .global_db
            .get_mcp_server(server_id)
            .map_err(|e| McpError::Storage(e.to_string()))?
            .ok_or_else(|| McpError::ServerNotFound(server_id.to_string()))?;

        if !record.enabled {
            return Err(McpError::Disabled(record.id));
        }

        // Disconnect any previous session cleanly before establishing a fresh connection.
        self.disconnect_locked(&record.id).await;

        self.set_runtime_state(
            &record.id,
            ServerRuntimeState {
                state: McpConnectionState::Connecting,
                ..Default::default()
            },
        );

        let resolved = match resolve_server_secrets(&record, &self.inner.secrets) {
            Ok(res) => res,
            Err(err) => {
                self.set_runtime_error(&record.id, McpConnectionState::Error, err.to_string());
                return Err(err);
            }
        };

        let transport_kind = match McpTransportKind::parse(&record.transport) {
            Ok(k) => k,
            Err(err) => {
                self.set_runtime_error(&record.id, McpConnectionState::Error, err.to_string());
                return Err(err);
            }
        };

        let (transport, init_result) = match transport_kind {
            McpTransportKind::Stdio => {
                let Some(ref cmd) = resolved.record.command else {
                    let err = McpError::InvalidConfig(format!(
                        "stdio server '{}' has no command",
                        record.id
                    ));
                    self.set_runtime_error(&record.id, McpConnectionState::Error, err.to_string());
                    return Err(err);
                };
                match StdioTransport::connect(cmd, &resolved.args, &resolved.env).await {
                    Ok((t, init)) => (TransportClient::Stdio(t), init),
                    Err(err) => {
                        self.set_runtime_error(
                            &record.id,
                            McpConnectionState::Error,
                            err.to_string(),
                        );
                        return Err(err);
                    }
                }
            }
            McpTransportKind::Http => {
                let Some(ref url) = resolved.record.url else {
                    let err = McpError::InvalidConfig(format!(
                        "http server '{}' has no URL",
                        record.id
                    ));
                    self.set_runtime_error(&record.id, McpConnectionState::Error, err.to_string());
                    return Err(err);
                };
                match HttpTransport::connect(
                    &record.id,
                    url,
                    &resolved.headers,
                    self.inner.http_client.clone(),
                    Some(self.inner.oauth.clone()),
                )
                .await
                {
                    Ok((t, init)) => (TransportClient::Http(t), init),
                    Err(err @ McpError::AuthRequired { .. }) => {
                        self.set_runtime_error(
                            &record.id,
                            McpConnectionState::AuthRequired,
                            err.to_string(),
                        );
                        return Err(err);
                    }
                    Err(err) => {
                        self.set_runtime_error(
                            &record.id,
                            McpConnectionState::Error,
                            err.to_string(),
                        );
                        return Err(err);
                    }
                }
            }
        };

        let tools = match discover_tools(&transport, &record, &init_result.capabilities).await {
            Ok(items) => items,
            Err(err) => {
                let _ = transport.close().await;
                self.set_runtime_error(&record.id, McpConnectionState::Error, err.to_string());
                return Err(err);
            }
        };

        let (resources, resource_templates) =
            match discover_resources(&transport, &record, &init_result.capabilities).await {
                Ok(pair) => pair,
                Err(err) => {
                    let _ = transport.close().await;
                    self.set_runtime_error(&record.id, McpConnectionState::Error, err.to_string());
                    return Err(err);
                }
            };

        let prompts = match discover_prompts(&transport, &record, &init_result.capabilities).await {
            Ok(items) => items,
            Err(err) => {
                let _ = transport.close().await;
                self.set_runtime_error(&record.id, McpConnectionState::Error, err.to_string());
                return Err(err);
            }
        };

        let session = Arc::new(ConnectedMcpSession { transport });

        {
            let mut guard = self.inner.sessions.write().await;
            guard.insert(record.id.clone(), session);
        }

        self.set_runtime_state(
            &record.id,
            ServerRuntimeState {
                state: McpConnectionState::Connected,
                error: None,
                protocol_version: Some(init_result.protocol_version),
                server_info: init_result.server_info,
                tools,
                resources,
                resource_templates,
                prompts,
            },
        );

        Ok(())
    }

    pub async fn disconnect_server(&self, id: &str) -> Result<(), McpError> {
        let server_id = id.trim();
        if server_id.is_empty() {
            return Ok(());
        }
        let server_lock = self.inner.lock_for_server(server_id).await;
        let _guard = server_lock.lock().await;
        self.disconnect_locked(server_id).await;
        Ok(())
    }

    async fn disconnect_locked(&self, server_id: &str) {
        let existing = {
            let mut guard = self.inner.sessions.write().await;
            guard.remove(server_id)
        };
        if let Some(session) = existing {
            let _ = tokio::time::timeout(SHUTDOWN_DISCONNECT_TIMEOUT, session.transport.close())
                .await;
        }
        self.set_runtime_state(
            server_id,
            ServerRuntimeState {
                state: McpConnectionState::Disconnected,
                ..Default::default()
            },
        );
    }

    /// Gracefully terminate all active stdio child processes and HTTP sessions.
    pub async fn disconnect_all(&self) {
        let drained: Vec<(String, Arc<ConnectedMcpSession>)> = {
            let mut guard = self.inner.sessions.write().await;
            guard.drain().collect()
        };
        {
            let mut rt = self
                .inner
                .runtimes
                .write()
                .unwrap_or_else(|p| p.into_inner());
            for (id, _) in &drained {
                rt.insert(id.clone(), ServerRuntimeState::default());
            }
        }
        for (_, session) in drained {
            let _ = tokio::time::timeout(SHUTDOWN_DISCONNECT_TIMEOUT, session.transport.close())
                .await;
        }
    }

    /// Synchronous shutdown helper invoked from `RunEvent::Exit`.
    pub fn shutdown_sync(&self) {
        let mgr = self.clone();
        if tokio::runtime::Handle::try_current().is_ok() {
            let handle = std::thread::spawn(move || {
                if let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    rt.block_on(async {
                        let _ =
                            tokio::time::timeout(SHUTDOWN_DISCONNECT_TIMEOUT, mgr.disconnect_all())
                                .await;
                    });
                }
            });
            let _ = handle.join();
        } else {
            tauri::async_runtime::block_on(async {
                let _ = tokio::time::timeout(SHUTDOWN_DISCONNECT_TIMEOUT, mgr.disconnect_all())
                    .await;
            });
        }
    }

    /// Return sanitized server configuration and runtime connection status for all configured servers.
    /// Plaintext secrets are NEVER returned — only `${secret:...}` placeholders.
    pub fn list_status(
        &self,
        vault_overrides: &HashMap<String, bool>,
    ) -> Result<Vec<McpServerStatusInfo>, McpError> {
        let servers = self
            .inner
            .global_db
            .list_mcp_servers()
            .map_err(|e| McpError::Storage(e.to_string()))?;

        let rt_guard = self
            .inner
            .runtimes
            .read()
            .unwrap_or_else(|p| p.into_inner());

        let mut out = Vec::with_capacity(servers.len());
        for srv in servers {
            let rt = rt_guard.get(&srv.id).cloned().unwrap_or_default();
            let args: Vec<String> = serde_json::from_str(&srv.args_json).unwrap_or_default();
            let env: BTreeMap<String, String> =
                serde_json::from_str(&srv.env_json).unwrap_or_default();
            let headers: BTreeMap<String, String> =
                serde_json::from_str(&srv.headers_json).unwrap_or_default();
            let vault_enabled = vault_overrides.get(&srv.id).copied();
            let effective_enabled = vault_enabled.unwrap_or(srv.enabled);
            let oauth_authenticated = self.inner.oauth.has_token(&srv.id);

            out.push(McpServerStatusInfo {
                id: srv.id,
                name: srv.name,
                transport: srv.transport,
                enabled: srv.enabled,
                vault_enabled,
                effective_enabled,
                command: srv.command,
                args,
                env,
                url: srv.url,
                headers,
                auth_type: srv.auth_type,
                oauth_client_id: srv.oauth_client_id,
                oauth_authenticated,
                status: rt.state,
                error: rt.error,
                protocol_version: rt.protocol_version,
                server_info: rt.server_info,
                tool_count: rt.tools.len(),
                resource_count: rt.resources.len(),
                prompt_count: rt.prompts.len(),
            });
        }
        Ok(out)
    }

    pub fn list_all_tools(&self) -> Vec<McpTool> {
        self.list_capabilities(None).tools
    }

    pub fn list_all_resources(&self) -> Vec<McpResource> {
        self.list_capabilities(None).resources
    }

    pub fn list_all_prompts(&self) -> Vec<McpPrompt> {
        self.list_capabilities(None).prompts
    }

    /// Resolve a cached namespaced tool identifier (`mcp__<server>__<tool>`) back to
    /// `(server_id, original_tool_name)`.
    pub fn resolve_namespaced_tool(&self, namespaced_name: &str) -> Option<(String, String)> {
        let rt_guard = self
            .inner
            .runtimes
            .read()
            .unwrap_or_else(|p| p.into_inner());
        for rt in rt_guard.values() {
            if rt.state != McpConnectionState::Connected {
                continue;
            }
            if let Some(tool) = rt.tools.iter().find(|t| t.namespaced_name == namespaced_name) {
                return Some((tool.server_id.clone(), tool.name.clone()));
            }
        }
        None
    }

    /// Return cached capabilities across connected servers. When `vault_overrides` is provided,
    /// servers disabled globally or overridden to `false` in the active Vault are omitted.
    pub fn list_capabilities(
        &self,
        vault_overrides: Option<&HashMap<String, bool>>,
    ) -> McpCapabilitiesSnapshot {
        let mut snap = McpCapabilitiesSnapshot::default();
        let servers = self.inner.global_db.list_mcp_servers().unwrap_or_default();
        let rt_guard = self
            .inner
            .runtimes
            .read()
            .unwrap_or_else(|p| p.into_inner());

        for srv in servers {
            if let Some(overrides) = vault_overrides {
                let effective = overrides.get(&srv.id).copied().unwrap_or(srv.enabled);
                if !effective {
                    continue;
                }
            }
            let Some(rt) = rt_guard.get(&srv.id) else {
                continue;
            };
            if rt.state != McpConnectionState::Connected {
                continue;
            }
            snap.tools.extend(rt.tools.iter().cloned());
            snap.resources.extend(rt.resources.iter().cloned());
            snap.resource_templates
                .extend(rt.resource_templates.iter().cloned());
            snap.prompts.extend(rt.prompts.iter().cloned());
        }
        snap
    }

    pub async fn call_tool(
        &self,
        server_id: &str,
        tool_name: &str,
        args: Value,
    ) -> Result<McpToolCallResult, McpError> {
        let arguments = match args {
            Value::Null => json!({}),
            other => other,
        };
        let res = self
            .request_session(
                server_id,
                "tools/call",
                Some(json!({
                    "name": tool_name,
                    "arguments": arguments,
                })),
            )
            .await?;

        let content = res
            .get("content")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let structured_content = res.get("structuredContent").cloned();
        let is_error = res
            .get("isError")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let text = extract_text_from_mcp_content(&content);

        Ok(McpToolCallResult {
            content,
            structured_content,
            is_error,
            text,
        })
    }

    pub async fn read_resource(
        &self,
        server_id: &str,
        uri: &str,
    ) -> Result<McpReadResourceResult, McpError> {
        let res = self
            .request_session(server_id, "resources/read", Some(json!({ "uri": uri })))
            .await?;

        let raw_contents = res
            .get("contents")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let contents = raw_contents
            .into_iter()
            .map(|item| McpResourceContent {
                uri: item
                    .get("uri")
                    .and_then(Value::as_str)
                    .unwrap_or(uri)
                    .to_string(),
                mime_type: item
                    .get("mimeType")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                text: item
                    .get("text")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                blob: item
                    .get("blob")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
            })
            .collect();

        Ok(McpReadResourceResult { contents })
    }

    pub async fn get_prompt(
        &self,
        server_id: &str,
        name: &str,
        args: Option<HashMap<String, String>>,
    ) -> Result<McpGetPromptResult, McpError> {
        let mut params = json!({ "name": name });
        if let Some(arg_map) = args.filter(|m| !m.is_empty()) {
            if let Some(obj) = params.as_object_mut() {
                obj.insert(
                    "arguments".to_string(),
                    serde_json::to_value(arg_map).unwrap_or_else(|_| json!({})),
                );
            }
        }
        let res = self
            .request_session(server_id, "prompts/get", Some(params))
            .await?;

        let description = res
            .get("description")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let raw_messages = res
            .get("messages")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        let messages = raw_messages
            .into_iter()
            .map(|m| {
                let role = m
                    .get("role")
                    .and_then(Value::as_str)
                    .unwrap_or("user")
                    .to_string();
                let content = m.get("content").cloned().unwrap_or(Value::Null);
                let text = extract_text_from_prompt_content(&content);
                McpPromptMessage {
                    role,
                    content,
                    text,
                }
            })
            .collect();

        Ok(McpGetPromptResult {
            description,
            messages,
        })
    }

    async fn request_session(
        &self,
        server_id: &str,
        method: &str,
        params: Option<Value>,
    ) -> Result<Value, McpError> {
        let session = self.get_connected_session(server_id).await?;
        match session.transport.request(method, params).await {
            Ok(val) => Ok(val),
            Err(err @ McpError::AuthRequired { .. }) => {
                self.set_runtime_error(server_id, McpConnectionState::AuthRequired, err.to_string());
                Err(err)
            }
            Err(err) => Err(err),
        }
    }

    pub async fn start_oauth_login(
        &self,
        server_id: &str,
        app_handle: &AppHandle,
    ) -> Result<(), McpError> {
        let handle = app_handle.clone();
        let opener: BrowserOpener = Arc::new(move |auth_url: &str| {
            let app_c = handle.clone();
            let url_c = auth_url.to_string();
            Box::pin(async move {
                app_c
                    .opener()
                    .open_url(&url_c, None::<&str>)
                    .map_err(|e| McpError::OAuth(format!("failed to open system browser: {e}")))
            })
        });
        self.start_oauth_login_with_opener(server_id, opener).await
    }

    pub async fn start_oauth_login_with_opener(
        &self,
        server_id: &str,
        open_browser: BrowserOpener,
    ) -> Result<(), McpError> {
        let mut record = self
            .inner
            .global_db
            .get_mcp_server(server_id)
            .map_err(|e| McpError::Storage(e.to_string()))?
            .ok_or_else(|| McpError::ServerNotFound(server_id.to_string()))?;

        if McpTransportKind::parse(&record.transport)? != McpTransportKind::Http {
            return Err(McpError::InvalidConfig(format!(
                "OAuth is only supported for HTTP MCP servers ('{}' is '{}')",
                record.id, record.transport
            )));
        }
        let url = record.url.clone().ok_or_else(|| {
            McpError::InvalidConfig(format!("MCP server '{}' has no URL", record.id))
        })?;

        self.inner
            .oauth
            .run_oauth_login(
                &record.id,
                &url,
                record.oauth_client_id.as_deref(),
                None,
                open_browser,
            )
            .await?;

        if record.auth_type != "oauth" {
            record.auth_type = "oauth".to_string();
            record.updated_at = 0;
            self.inner
                .global_db
                .upsert_mcp_server(&record)
                .map_err(|e| McpError::Storage(e.to_string()))?;
        }
        Ok(())
    }

    pub async fn logout_oauth(&self, server_id: &str) -> Result<(), McpError> {
        self.inner.oauth.logout(server_id)?;
        self.disconnect_server(server_id).await
    }

    async fn get_connected_session(
        &self,
        server_id: &str,
    ) -> Result<Arc<ConnectedMcpSession>, McpError> {
        let guard = self.inner.sessions.read().await;
        guard
            .get(server_id)
            .cloned()
            .ok_or_else(|| McpError::NotConnected(server_id.to_string()))
    }

    fn set_runtime_state(&self, server_id: &str, state: ServerRuntimeState) {
        let mut guard = self
            .inner
            .runtimes
            .write()
            .unwrap_or_else(|p| p.into_inner());
        guard.insert(server_id.to_string(), state);
    }

    fn set_runtime_error(&self, server_id: &str, state: McpConnectionState, err: String) {
        let mut guard = self
            .inner
            .runtimes
            .write()
            .unwrap_or_else(|p| p.into_inner());
        guard.insert(
            server_id.to_string(),
            ServerRuntimeState {
                state,
                error: Some(err),
                ..Default::default()
            },
        );
    }
}

fn server_connection_changed(a: &McpServerRecord, b: &McpServerRecord) -> bool {
    a.transport != b.transport
        || a.command != b.command
        || a.args_json != b.args_json
        || a.env_json != b.env_json
        || a.url != b.url
        || a.headers_json != b.headers_json
        || a.auth_type != b.auth_type
        || a.oauth_client_id != b.oauth_client_id
}

async fn request_optional_list(
    transport: &TransportClient,
    method: &str,
    cursor: Option<&str>,
) -> Result<Option<Value>, McpError> {
    let params = cursor.map(|c| json!({ "cursor": c }));
    match transport.request(method, params).await {
        Ok(val) => Ok(Some(val)),
        Err(McpError::JsonRpc { code: -32601, .. }) => Ok(None),
        Err(e) => Err(e),
    }
}

async fn discover_tools(
    transport: &TransportClient,
    server: &McpServerRecord,
    server_caps: &Value,
) -> Result<Vec<McpTool>, McpError> {
    if server_caps.get("tools").is_none() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..MAX_PAGINATION_PAGES {
        let Some(page) = request_optional_list(transport, "tools/list", cursor.as_deref()).await?
        else {
            break;
        };
        if let Some(items) = page.get("tools").and_then(Value::as_array) {
            for item in items {
                let Some(name) = item.get("name").and_then(Value::as_str) else {
                    continue;
                };
                out.push(McpTool {
                    server_id: server.id.clone(),
                    server_name: server.name.clone(),
                    name: name.to_string(),
                    namespaced_name: format_namespaced_tool_name(&server.id, name),
                    description: item
                        .get("description")
                        .and_then(Value::as_str)
                        .map(ToString::to_string),
                    input_schema: item
                        .get("inputSchema")
                        .cloned()
                        .unwrap_or_else(|| json!({ "type": "object" })),
                });
            }
        }
        cursor = page
            .get("nextCursor")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        if cursor.is_none() {
            break;
        }
    }
    Ok(out)
}

async fn discover_resources(
    transport: &TransportClient,
    server: &McpServerRecord,
    server_caps: &Value,
) -> Result<(Vec<McpResource>, Vec<McpResourceTemplate>), McpError> {
    if server_caps.get("resources").is_none() {
        return Ok((Vec::new(), Vec::new()));
    }

    let mut resources = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..MAX_PAGINATION_PAGES {
        let Some(page) =
            request_optional_list(transport, "resources/list", cursor.as_deref()).await?
        else {
            break;
        };
        if let Some(items) = page.get("resources").and_then(Value::as_array) {
            for item in items {
                let (Some(uri), Some(name)) = (
                    item.get("uri").and_then(Value::as_str),
                    item.get("name").and_then(Value::as_str),
                ) else {
                    continue;
                };
                resources.push(McpResource {
                    server_id: server.id.clone(),
                    server_name: server.name.clone(),
                    uri: uri.to_string(),
                    name: name.to_string(),
                    description: item
                        .get("description")
                        .and_then(Value::as_str)
                        .map(ToString::to_string),
                    mime_type: item
                        .get("mimeType")
                        .and_then(Value::as_str)
                        .map(ToString::to_string),
                });
            }
        }
        cursor = page
            .get("nextCursor")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        if cursor.is_none() {
            break;
        }
    }

    let mut templates = Vec::new();
    let mut tmpl_cursor: Option<String> = None;
    for _ in 0..MAX_PAGINATION_PAGES {
        let Some(page) =
            request_optional_list(transport, "resources/templates/list", tmpl_cursor.as_deref())
                .await?
        else {
            break;
        };
        if let Some(items) = page.get("resourceTemplates").and_then(Value::as_array) {
            for item in items {
                let (Some(uri_template), Some(name)) = (
                    item.get("uriTemplate").and_then(Value::as_str),
                    item.get("name").and_then(Value::as_str),
                ) else {
                    continue;
                };
                templates.push(McpResourceTemplate {
                    server_id: server.id.clone(),
                    server_name: server.name.clone(),
                    uri_template: uri_template.to_string(),
                    name: name.to_string(),
                    description: item
                        .get("description")
                        .and_then(Value::as_str)
                        .map(ToString::to_string),
                    mime_type: item
                        .get("mimeType")
                        .and_then(Value::as_str)
                        .map(ToString::to_string),
                });
            }
        }
        tmpl_cursor = page
            .get("nextCursor")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        if tmpl_cursor.is_none() {
            break;
        }
    }

    Ok((resources, templates))
}

async fn discover_prompts(
    transport: &TransportClient,
    server: &McpServerRecord,
    server_caps: &Value,
) -> Result<Vec<McpPrompt>, McpError> {
    if server_caps.get("prompts").is_none() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..MAX_PAGINATION_PAGES {
        let Some(page) =
            request_optional_list(transport, "prompts/list", cursor.as_deref()).await?
        else {
            break;
        };
        if let Some(items) = page.get("prompts").and_then(Value::as_array) {
            for item in items {
                let Some(name) = item.get("name").and_then(Value::as_str) else {
                    continue;
                };
                let arguments = item
                    .get("arguments")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|a| {
                                let arg_name = a.get("name").and_then(Value::as_str)?;
                                Some(McpPromptArgument {
                                    name: arg_name.to_string(),
                                    description: a
                                        .get("description")
                                        .and_then(Value::as_str)
                                        .map(ToString::to_string),
                                    required: a
                                        .get("required")
                                        .and_then(Value::as_bool)
                                        .unwrap_or(false),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();

                out.push(McpPrompt {
                    server_id: server.id.clone(),
                    server_name: server.name.clone(),
                    name: name.to_string(),
                    description: item
                        .get("description")
                        .and_then(Value::as_str)
                        .map(ToString::to_string),
                    arguments,
                });
            }
        }
        cursor = page
            .get("nextCursor")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        if cursor.is_none() {
            break;
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::VaultDb;

    #[tokio::test]
    async fn test_manager_lifecycle_namespacing_vault_overrides_and_secret_masking() {
        let tmp = tempfile::tempdir().unwrap();
        let global_db = GlobalDb::open_in_memory().unwrap();
        let secrets = SecretStore::new_file_only(tmp.path().join("secrets.json"));
        let manager = McpManager::new(global_db.clone(), secrets.clone());

        let node_script = r#"
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {}, resources: {}, prompts: {} }, serverInfo: { name: 'demo-srv', version: '1.0' } } });
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object' } }] } });
  } else if (msg.method === 'tools/call') {
    send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: process.env.API_TOKEN || 'missing' }], isError: false } });
  } else if (msg.method === 'resources/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { resources: [{ uri: 'demo://info', name: 'Info', mimeType: 'text/plain' }] } });
  } else if (msg.method === 'resources/templates/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { resourceTemplates: [] } });
  } else if (msg.method === 'resources/read') {
    send({ jsonrpc: '2.0', id: msg.id, result: { contents: [{ uri: msg.params.uri, text: 'resource-body' }] } });
  } else if (msg.method === 'prompts/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { prompts: [{ name: 'ask', arguments: [{ name: 'topic', required: true }] }] } });
  } else if (msg.method === 'prompts/get') {
    send({ jsonrpc: '2.0', id: msg.id, result: { messages: [{ role: 'user', content: { type: 'text', text: 'Topic: ' + msg.params.arguments.topic } }] } });
  }
});
"#;

        let raw_cfg = serde_json::json!({
            "mcpServers": {
                "demo": {
                    "command": "node",
                    "args": ["-e", node_script],
                    "env": {
                        "API_TOKEN": "super-secret-env-token",
                        "PUBLIC_FLAG": "yes"
                    }
                }
            }
        })
        .to_string();

        let no_overrides = HashMap::new();
        let saved = manager.save_config_json(&raw_cfg, &no_overrides).await.unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].status, McpConnectionState::Disconnected);
        // Never leak plaintext secret back in list_status!
        assert_ne!(
            saved[0].env.get("API_TOKEN").map(String::as_str),
            Some("super-secret-env-token")
        );
        assert!(saved[0]
            .env
            .get("API_TOKEN")
            .unwrap()
            .starts_with("${secret:"));

        manager.connect_server("demo").await.unwrap();

        let tools = manager.list_all_tools();
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].namespaced_name, "mcp__demo__ping");

        // Runtime connects with resolved secret in child env
        let call = manager.call_tool("demo", "ping", json!({})).await.unwrap();
        assert_eq!(call.text, "super-secret-env-token");

        let res = manager.read_resource("demo", "demo://info").await.unwrap();
        assert_eq!(res.contents[0].text.as_deref(), Some("resource-body"));

        let mut p_args = HashMap::new();
        p_args.insert("topic".to_string(), "Rust".to_string());
        let prompt = manager.get_prompt("demo", "ask", Some(p_args)).await.unwrap();
        assert_eq!(prompt.messages[0].text, "Topic: Rust");

        // Per-vault override isolation across Vault A & Vault B
        let vault_a = VaultDb::open_in_memory().unwrap();
        let vault_b = VaultDb::open_in_memory().unwrap();
        vault_a.set_mcp_vault_override("demo", Some(false)).unwrap();

        let overrides_a = vault_a.get_mcp_vault_overrides_map().unwrap();
        let overrides_b = vault_b.get_mcp_vault_overrides_map().unwrap();

        assert!(manager.list_capabilities(Some(&overrides_a)).tools.is_empty());
        assert_eq!(manager.list_capabilities(Some(&overrides_b)).tools.len(), 1);

        manager.disconnect_all().await;
        let after = manager.list_status(&no_overrides).unwrap();
        assert_eq!(after[0].status, McpConnectionState::Disconnected);
    }
}
