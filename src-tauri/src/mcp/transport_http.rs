use crate::mcp::oauth::{parse_www_authenticate, OAuthClient};
use crate::mcp::types::{
    build_method_not_found_response, InitializeParams, InitializeResult, JsonRpcId,
    JsonRpcNotification, JsonRpcRequest, JsonRpcResponse, McpError,
};
use eventsource_stream::Eventsource;
use futures_util::StreamExt;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use reqwest::{Method, Response, StatusCode};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::sync::{oneshot, Mutex as AsyncMutex};
use tokio::task::JoinHandle;
use url::Url;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const LEGACY_ENDPOINT_TIMEOUT: Duration = Duration::from_secs(15);
const DELETE_TIMEOUT: Duration = Duration::from_secs(2);

type PendingMap = Arc<StdMutex<HashMap<String, oneshot::Sender<Result<Value, McpError>>>>>;

enum HttpMode {
    Streamable {
        url: Url,
        session_id: AsyncMutex<Option<String>>,
        protocol_version: AsyncMutex<Option<String>>,
    },
    LegacySse {
        endpoint_url: Url,
        pending: PendingMap,
        sse_task: StdMutex<Option<JoinHandle<()>>>,
    },
}

pub struct HttpTransport {
    server_id: String,
    headers: BTreeMap<String, String>,
    client: reqwest::Client,
    oauth: Option<Arc<OAuthClient>>,
    next_id: AtomicI64,
    mode: HttpMode,
}

impl HttpTransport {
    /// Connect to a remote MCP HTTP server using Streamable HTTP (2025-03-26) first,
    /// falling back automatically to Legacy 2024-11-05 HTTP+SSE when appropriate.
    pub async fn connect(
        server_id: &str,
        url_str: &str,
        headers: &BTreeMap<String, String>,
        client: reqwest::Client,
        oauth: Option<Arc<OAuthClient>>,
    ) -> Result<(Self, InitializeResult), McpError> {
        let base_url = Url::parse(url_str)
            .map_err(|e| McpError::InvalidConfig(format!("invalid MCP HTTP URL '{url_str}': {e}")))?;

        let streamable_transport = Self {
            server_id: server_id.to_string(),
            headers: headers.clone(),
            client: client.clone(),
            oauth: oauth.clone(),
            next_id: AtomicI64::new(1),
            mode: HttpMode::Streamable {
                url: base_url.clone(),
                session_id: AsyncMutex::new(None),
                protocol_version: AsyncMutex::new(None),
            },
        };

        let init_params = serde_json::to_value(InitializeParams::default())
            .map_err(|e| McpError::Transport(format!("failed to serialize initialize params: {e}")))?;

        match streamable_transport
            .try_streamable_initialize(init_params.clone())
            .await
        {
            Ok(init_result) => {
                if let HttpMode::Streamable {
                    ref protocol_version,
                    ..
                } = streamable_transport.mode
                {
                    *protocol_version.lock().await = Some(init_result.protocol_version.clone());
                }
                streamable_transport
                    .notify("notifications/initialized", None)
                    .await?;
                Ok((streamable_transport, init_result))
            }
            Err(StreamableInitErr::AuthRequired(err)) => Err(err),
            Err(StreamableInitErr::FallbackCandidate(orig_err)) => {
                match Self::connect_legacy_sse(
                    server_id,
                    base_url,
                    headers,
                    client,
                    oauth,
                    init_params,
                )
                .await
                {
                    Ok((legacy_transport, init_result)) => Ok((legacy_transport, init_result)),
                    Err(McpError::AuthRequired {
                        server_id,
                        resource_metadata_url,
                        www_authenticate,
                    }) => Err(McpError::AuthRequired {
                        server_id,
                        resource_metadata_url,
                        www_authenticate,
                    }),
                    Err(legacy_err) => Err(McpError::Transport(format!(
                        "{orig_err}; legacy HTTP+SSE fallback also failed: {legacy_err}"
                    ))),
                }
            }
            Err(StreamableInitErr::Fatal(err)) => Err(err),
        }
    }

    async fn try_streamable_initialize(
        &self,
        init_params: Value,
    ) -> Result<InitializeResult, StreamableInitErr> {
        let HttpMode::Streamable {
            ref url,
            ref session_id,
            ..
        } = self.mode
        else {
            unreachable!("only called in Streamable mode");
        };

        let id_num = self.next_id.fetch_add(1, Ordering::SeqCst);
        let id = JsonRpcId::Number(id_num);
        let req = JsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id: id.clone(),
            method: "initialize".to_string(),
            params: Some(init_params),
        };
        let body = serde_json::to_vec(&req)
            .map_err(|e| StreamableInitErr::Fatal(McpError::Transport(e.to_string())))?;

        let resp = send_http_with_oauth(
            &self.client,
            &self.server_id,
            Method::POST,
            url,
            &self.headers,
            self.oauth.as_deref(),
            None,
            None,
            Some(body),
            "application/json, text/event-stream",
            Some(REQUEST_TIMEOUT),
        )
        .await
        .map_err(|e| match e {
            auth @ McpError::AuthRequired { .. } => StreamableInitErr::AuthRequired(auth),
            other => StreamableInitErr::Fatal(other),
        })?;

        let status = resp.status();
        if matches!(
            status,
            StatusCode::NOT_FOUND
                | StatusCode::METHOD_NOT_ALLOWED
                | StatusCode::BAD_REQUEST
                | StatusCode::NOT_IMPLEMENTED
        ) {
            let text = resp.text().await.unwrap_or_default();
            return Err(StreamableInitErr::FallbackCandidate(format!(
                "Streamable HTTP POST returned HTTP {}: {}",
                status.as_u16(),
                truncate_preview(&text)
            )));
        }

        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(StreamableInitErr::Fatal(McpError::Transport(format!(
                "Streamable HTTP initialize failed with HTTP {}: {}",
                status.as_u16(),
                truncate_preview(&text)
            ))));
        }

        if let Some(sid) = extract_session_id(resp.headers()) {
            *session_id.lock().await = Some(sid);
        }

        let val = self
            .parse_streamable_response(resp, &id)
            .await
            .map_err(StreamableInitErr::Fatal)?;
        let init_result: InitializeResult = serde_json::from_value(val).map_err(|e| {
            StreamableInitErr::Fatal(McpError::Transport(format!(
                "invalid MCP initialize response: {e}"
            )))
        })?;
        Ok(init_result)
    }

    async fn connect_legacy_sse(
        server_id: &str,
        base_url: Url,
        headers: &BTreeMap<String, String>,
        client: reqwest::Client,
        oauth: Option<Arc<OAuthClient>>,
        init_params: Value,
    ) -> Result<(Self, InitializeResult), McpError> {
        // Only bound opening the SSE connection & receiving headers; pass `None` for total-body
        // timeout so the long-lived SSE stream is never forcibly aborted after 60 seconds.
        let resp = tokio::time::timeout(
            REQUEST_TIMEOUT,
            send_http_with_oauth(
                &client,
                server_id,
                Method::GET,
                &base_url,
                headers,
                oauth.as_deref(),
                None,
                None,
                None,
                "text/event-stream",
                None,
            ),
        )
        .await
        .map_err(|_| McpError::Timeout("timed out connecting to legacy SSE stream".into()))??;

        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(McpError::Transport(format!(
                "GET SSE stream returned HTTP {}: {}",
                status.as_u16(),
                truncate_preview(&text)
            )));
        }

        let content_type = resp
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !content_type.contains("text/event-stream") {
            return Err(McpError::Transport(format!(
                "legacy SSE endpoint returned non-SSE Content-Type '{content_type}'"
            )));
        }

        let mut sse_stream = resp.bytes_stream().eventsource();
        let endpoint_raw = tokio::time::timeout(LEGACY_ENDPOINT_TIMEOUT, async {
            while let Some(item) = sse_stream.next().await {
                match item {
                    Ok(evt) => {
                        if evt.event.eq_ignore_ascii_case("endpoint") {
                            let data = evt.data.trim();
                            if !data.is_empty() {
                                return Ok(data.to_string());
                            }
                        }
                    }
                    Err(e) => {
                        return Err(McpError::Transport(format!(
                            "legacy SSE stream error waiting for endpoint: {e}"
                        )));
                    }
                }
            }
            Err(McpError::Transport(
                "legacy SSE stream closed before sending endpoint event".into(),
            ))
        })
        .await
        .map_err(|_| McpError::Timeout("timed out waiting for legacy SSE endpoint event".into()))??;

        let endpoint_url = base_url.join(&endpoint_raw).map_err(|e| {
            McpError::Transport(format!(
                "invalid legacy SSE endpoint URL '{endpoint_raw}': {e}"
            ))
        })?;
        if !is_same_origin(&base_url, &endpoint_url) {
            return Err(McpError::Transport(format!(
                "legacy SSE endpoint URL '{endpoint_url}' violates same-origin policy for '{base_url}'"
            )));
        }

        let pending: PendingMap = Arc::new(StdMutex::new(HashMap::new()));
        let pending_bg = pending.clone();
        let client_bg = client.clone();
        let headers_bg = headers.clone();
        let oauth_bg = oauth.clone();
        let server_id_bg = server_id.to_string();
        let endpoint_bg = endpoint_url.clone();

        let sse_task = tokio::spawn(async move {
            while let Some(item) = sse_stream.next().await {
                let Ok(evt) = item else {
                    break;
                };
                if !evt.event.is_empty() && !evt.event.eq_ignore_ascii_case("message") {
                    continue;
                }
                let trimmed = evt.data.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                dispatch_sse_jsonrpc_value(
                    val,
                    &pending_bg,
                    &client_bg,
                    &server_id_bg,
                    &endpoint_bg,
                    &headers_bg,
                    oauth_bg.clone(),
                );
            }

            let mut guard = pending_bg.lock().unwrap_or_else(|p| p.into_inner());
            for (_, tx) in guard.drain() {
                let _ = tx.send(Err(McpError::Transport(
                    "legacy MCP SSE stream disconnected".into(),
                )));
            }
        });

        let transport = Self {
            server_id: server_id.to_string(),
            headers: headers.clone(),
            client,
            oauth,
            next_id: AtomicI64::new(1),
            mode: HttpMode::LegacySse {
                endpoint_url,
                pending,
                sse_task: StdMutex::new(Some(sse_task)),
            },
        };

        let init_val = transport.request("initialize", Some(init_params)).await?;
        let init_result: InitializeResult = serde_json::from_value(init_val).map_err(|e| {
            McpError::Transport(format!("invalid MCP initialize response: {e}"))
        })?;
        transport.notify("notifications/initialized", None).await?;

        Ok((transport, init_result))
    }

    pub async fn request(&self, method: &str, params: Option<Value>) -> Result<Value, McpError> {
        let id_num = self.next_id.fetch_add(1, Ordering::SeqCst);
        let id = JsonRpcId::Number(id_num);
        let req = JsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id: id.clone(),
            method: method.to_string(),
            params,
        };
        let body = serde_json::to_vec(&req)
            .map_err(|e| McpError::Transport(format!("failed to serialize request: {e}")))?;

        match &self.mode {
            HttpMode::Streamable {
                url,
                session_id,
                protocol_version,
            } => {
                let sid = session_id.lock().await.clone();
                let proto = protocol_version.lock().await.clone();
                let resp = send_http_with_oauth(
                    &self.client,
                    &self.server_id,
                    Method::POST,
                    url,
                    &self.headers,
                    self.oauth.as_deref(),
                    sid.as_deref(),
                    proto.as_deref(),
                    Some(body),
                    "application/json, text/event-stream",
                    Some(REQUEST_TIMEOUT),
                )
                .await?;

                if !resp.status().is_success() {
                    let status = resp.status();
                    let text = resp.text().await.unwrap_or_default();
                    return Err(McpError::Transport(format!(
                        "Streamable HTTP '{method}' failed with HTTP {}: {}",
                        status.as_u16(),
                        truncate_preview(&text)
                    )));
                }

                if let Some(new_sid) = extract_session_id(resp.headers()) {
                    *session_id.lock().await = Some(new_sid);
                }

                self.parse_streamable_response(resp, &id).await
            }
            HttpMode::LegacySse {
                endpoint_url,
                pending,
                ..
            } => {
                let key = id.canonical_key();
                let (tx, rx) = oneshot::channel();
                {
                    let mut guard = pending.lock().unwrap_or_else(|p| p.into_inner());
                    guard.insert(key.clone(), tx);
                }

                let send_res = send_http_with_oauth(
                    &self.client,
                    &self.server_id,
                    Method::POST,
                    endpoint_url,
                    &self.headers,
                    self.oauth.as_deref(),
                    None,
                    None,
                    Some(body),
                    "application/json, text/event-stream",
                    Some(REQUEST_TIMEOUT),
                )
                .await;

                let resp = match send_res {
                    Ok(r) => r,
                    Err(e) => {
                        pending
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .remove(&key);
                        return Err(e);
                    }
                };

                if !resp.status().is_success() {
                    pending
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .remove(&key);
                    let status = resp.status();
                    let text = resp.text().await.unwrap_or_default();
                    return Err(McpError::Transport(format!(
                        "legacy SSE POST '{method}' returned HTTP {}: {}",
                        status.as_u16(),
                        truncate_preview(&text)
                    )));
                }

                // Some servers return the JSON-RPC payload directly in the POST body instead of over SSE.
                let content_type = resp
                    .headers()
                    .get(CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if content_type.contains("application/json") {
                    let bytes = resp.bytes().await.unwrap_or_default();
                    if !bytes.is_empty() {
                        if let Ok(rpc_resp) = serde_json::from_slice::<JsonRpcResponse>(&bytes) {
                            let mut guard = pending.lock().unwrap_or_else(|p| p.into_inner());
                            guard.remove(&key);
                            return unwrap_jsonrpc_response(rpc_resp);
                        }
                    }
                }

                match tokio::time::timeout(REQUEST_TIMEOUT, rx).await {
                    Ok(Ok(res)) => res,
                    Ok(Err(_)) => Err(McpError::Transport(format!(
                        "legacy SSE request '{method}' aborted before response"
                    ))),
                    Err(_) => {
                        let mut guard = pending.lock().unwrap_or_else(|p| p.into_inner());
                        guard.remove(&key);
                        Err(McpError::Timeout(format!(
                            "legacy SSE request '{method}' timed out"
                        )))
                    }
                }
            }
        }
    }

    pub async fn notify(&self, method: &str, params: Option<Value>) -> Result<(), McpError> {
        let notif = JsonRpcNotification {
            jsonrpc: "2.0".to_string(),
            method: method.to_string(),
            params,
        };
        let body = serde_json::to_vec(&notif)
            .map_err(|e| McpError::Transport(format!("failed to serialize notification: {e}")))?;

        let (url, sid, proto) = match &self.mode {
            HttpMode::Streamable {
                url,
                session_id,
                protocol_version,
            } => (
                url,
                session_id.lock().await.clone(),
                protocol_version.lock().await.clone(),
            ),
            HttpMode::LegacySse { endpoint_url, .. } => (endpoint_url, None, None),
        };

        let resp = send_http_with_oauth(
            &self.client,
            &self.server_id,
            Method::POST,
            url,
            &self.headers,
            self.oauth.as_deref(),
            sid.as_deref(),
            proto.as_deref(),
            Some(body),
            "application/json, text/event-stream",
            Some(REQUEST_TIMEOUT),
        )
        .await?;

        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(McpError::Transport(format!(
                "MCP HTTP notification '{method}' failed with HTTP {}: {}",
                status.as_u16(),
                truncate_preview(&text)
            )));
        }
        Ok(())
    }

    pub async fn close(&self) -> Result<(), McpError> {
        match &self.mode {
            HttpMode::Streamable {
                url,
                session_id,
                protocol_version,
            } => {
                let sid_opt = session_id.lock().await.take();
                let proto_opt = protocol_version.lock().await.clone();
                if let Some(sid) = sid_opt {
                    let mut req = self.client.delete(url.clone()).timeout(DELETE_TIMEOUT);
                    req = apply_custom_headers(req, &self.headers, None);
                    if let Some(ref oauth) = self.oauth {
                        if let Ok(Some(tok)) = oauth.get_valid_access_token(&self.server_id, false).await {
                            req = req.header(AUTHORIZATION, format!("Bearer {tok}"));
                        }
                    }
                    req = req.header("Mcp-Session-Id", sid);
                    if let Some(proto) = proto_opt {
                        req = req.header("MCP-Protocol-Version", proto);
                    }
                    let _ = req.send().await;
                }
            }
            HttpMode::LegacySse {
                pending, sse_task, ..
            } => {
                if let Some(handle) = sse_task.lock().unwrap_or_else(|p| p.into_inner()).take() {
                    handle.abort();
                }
                let mut guard = pending.lock().unwrap_or_else(|p| p.into_inner());
                for (_, tx) in guard.drain() {
                    let _ = tx.send(Err(McpError::Transport("MCP HTTP connection closed".into())));
                }
            }
        }
        Ok(())
    }

    async fn parse_streamable_response(
        &self,
        resp: Response,
        expected_id: &JsonRpcId,
    ) -> Result<Value, McpError> {
        let content_type = resp
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();

        if content_type.contains("text/event-stream") {
            let (url, sid, proto) = match &self.mode {
                HttpMode::Streamable {
                    url,
                    session_id,
                    protocol_version,
                } => (
                    url.clone(),
                    session_id.lock().await.clone(),
                    protocol_version.lock().await.clone(),
                ),
                HttpMode::LegacySse { endpoint_url, .. } => (endpoint_url.clone(), None, None),
            };

            let mut sse = resp.bytes_stream().eventsource();
            while let Some(item) = sse.next().await {
                let evt = item.map_err(|e| {
                    McpError::Transport(format!("Streamable HTTP SSE read error: {e}"))
                })?;
                let trimmed = evt.data.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };

                let method_opt = val.get("method").and_then(Value::as_str);
                let id_opt = val
                    .get("id")
                    .filter(|v| !v.is_null())
                    .and_then(|v| serde_json::from_value::<JsonRpcId>(v.clone()).ok());

                if let (Some(srv_req_id), Some(method)) = (&id_opt, method_opt) {
                    let reply = if method == "ping" {
                        serde_json::json!({ "jsonrpc": "2.0", "id": srv_req_id, "result": {} })
                    } else {
                        build_method_not_found_response(srv_req_id.clone(), method)
                    };
                    if let Ok(reply_bytes) = serde_json::to_vec(&reply) {
                        let _ = send_http_with_oauth(
                            &self.client,
                            &self.server_id,
                            Method::POST,
                            &url,
                            &self.headers,
                            self.oauth.as_deref(),
                            sid.as_deref(),
                            proto.as_deref(),
                            Some(reply_bytes),
                            "application/json, text/event-stream",
                            Some(REQUEST_TIMEOUT),
                        )
                        .await;
                    }
                    continue;
                }

                if method_opt.is_none() && id_opt.as_ref() == Some(expected_id) {
                    let rpc_resp: JsonRpcResponse = serde_json::from_value(val).map_err(|e| {
                        McpError::Transport(format!("invalid JSON-RPC SSE payload: {e}"))
                    })?;
                    return unwrap_jsonrpc_response(rpc_resp);
                }
            }

            return Err(McpError::Transport(
                "Streamable HTTP SSE response ended before JSON-RPC result".into(),
            ));
        }

        let rpc_resp: JsonRpcResponse = resp.json().await.map_err(|e| {
            McpError::Transport(format!("invalid Streamable HTTP JSON-RPC body: {e}"))
        })?;
        unwrap_jsonrpc_response(rpc_resp)
    }
}

impl Drop for HttpTransport {
    fn drop(&mut self) {
        if let HttpMode::LegacySse {
            pending, sse_task, ..
        } = &self.mode
        {
            if let Some(handle) = sse_task.lock().unwrap_or_else(|p| p.into_inner()).take() {
                handle.abort();
            }
            let mut guard = pending.lock().unwrap_or_else(|p| p.into_inner());
            for (_, tx) in guard.drain() {
                let _ = tx.send(Err(McpError::Transport(
                    "MCP HTTP transport dropped".into(),
                )));
            }
        }
    }
}

enum StreamableInitErr {
    AuthRequired(McpError),
    FallbackCandidate(String),
    Fatal(McpError),
}

fn dispatch_sse_jsonrpc_value(
    val: Value,
    pending: &PendingMap,
    client: &reqwest::Client,
    server_id: &str,
    endpoint_url: &Url,
    headers: &BTreeMap<String, String>,
    oauth: Option<Arc<OAuthClient>>,
) {
    let method_opt = val.get("method").and_then(Value::as_str);
    let id_opt = val
        .get("id")
        .filter(|v| !v.is_null())
        .and_then(|v| serde_json::from_value::<JsonRpcId>(v.clone()).ok());

    match (id_opt, method_opt) {
        (Some(id), Some(method)) => {
            let reply = if method == "ping" {
                serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": {} })
            } else {
                build_method_not_found_response(id, method)
            };
            if let Ok(body) = serde_json::to_vec(&reply) {
                let client_c = client.clone();
                let url_c = endpoint_url.clone();
                let headers_c = headers.clone();
                let server_id_c = server_id.to_string();
                tokio::spawn(async move {
                    let oauth_token = if let Some(oa) = oauth {
                        oa.get_valid_access_token(&server_id_c, false)
                            .await
                            .ok()
                            .flatten()
                    } else {
                        None
                    };
                    let mut req = client_c
                        .post(url_c)
                        .timeout(REQUEST_TIMEOUT)
                        .header(CONTENT_TYPE, "application/json")
                        .body(body);
                    req = apply_custom_headers(req, &headers_c, oauth_token.as_deref());
                    let _ = req.send().await;
                });
            }
        }
        (Some(id), None) => {
            let key = id.canonical_key();
            let tx_opt = {
                let mut guard = pending.lock().unwrap_or_else(|p| p.into_inner());
                guard.remove(&key)
            };
            if let Some(tx) = tx_opt {
                match serde_json::from_value::<JsonRpcResponse>(val) {
                    Ok(resp) => {
                        let _ = tx.send(unwrap_jsonrpc_response(resp));
                    }
                    Err(e) => {
                        let _ = tx.send(Err(McpError::Transport(format!(
                            "malformed JSON-RPC SSE response: {e}"
                        ))));
                    }
                }
            }
        }
        _ => {}
    }
}

#[allow(clippy::too_many_arguments)]
async fn send_http_with_oauth(
    client: &reqwest::Client,
    server_id: &str,
    method: Method,
    url: &Url,
    headers: &BTreeMap<String, String>,
    oauth: Option<&OAuthClient>,
    session_id: Option<&str>,
    protocol_version: Option<&str>,
    body: Option<Vec<u8>>,
    accept: &str,
    timeout: Option<Duration>,
) -> Result<Response, McpError> {
    let oauth_token = if let Some(oa) = oauth {
        oa.get_valid_access_token(server_id, false).await?
    } else {
        None
    };

    let resp = build_http_request(
        client,
        method.clone(),
        url,
        headers,
        oauth_token.as_deref(),
        session_id,
        protocol_version,
        body.as_deref(),
        accept,
        timeout,
    )
    .send()
    .await
    .map_err(|e| McpError::Transport(format!("HTTP {method} {url} failed: {e}")))?;

    if resp.status() != StatusCode::UNAUTHORIZED {
        return Ok(resp);
    }

    let www_auth = resp
        .headers()
        .get(reqwest::header::WWW_AUTHENTICATE)
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string);

    if let Some(oa) = oauth {
        if oa.has_token(server_id) {
            match oa
                .refresh_access_token_if_unchanged(server_id, oauth_token.as_deref())
                .await
            {
                Ok(Some(refreshed)) => {
                    let retry_resp = build_http_request(
                        client,
                        method.clone(),
                        url,
                        headers,
                        Some(&refreshed),
                        session_id,
                        protocol_version,
                        body.as_deref(),
                        accept,
                        timeout,
                    )
                    .send()
                    .await
                    .map_err(|e| McpError::Transport(format!("HTTP {method} retry failed: {e}")))?;
                    if retry_resp.status() != StatusCode::UNAUTHORIZED {
                        return Ok(retry_resp);
                    }
                }
                Ok(None) => {}
                Err(McpError::AuthRequired { .. }) => {}
                Err(other_err) => return Err(other_err),
            }
        }
    }

    let resource_metadata_url = www_auth
        .as_deref()
        .and_then(|hdr| parse_www_authenticate(hdr).resource_metadata);

    Err(McpError::AuthRequired {
        server_id: server_id.to_string(),
        resource_metadata_url,
        www_authenticate: www_auth,
    })
}

#[allow(clippy::too_many_arguments)]
fn build_http_request(
    client: &reqwest::Client,
    method: Method,
    url: &Url,
    headers: &BTreeMap<String, String>,
    oauth_token: Option<&str>,
    session_id: Option<&str>,
    protocol_version: Option<&str>,
    body: Option<&[u8]>,
    accept: &str,
    timeout: Option<Duration>,
) -> reqwest::RequestBuilder {
    let mut req = client
        .request(method, url.clone())
        .header(ACCEPT, accept);
    if let Some(t) = timeout {
        req = req.timeout(t);
    }
    req = apply_custom_headers(req, headers, oauth_token);
    if let Some(sid) = session_id {
        req = req.header("Mcp-Session-Id", sid);
    }
    if let Some(proto) = protocol_version {
        req = req.header("MCP-Protocol-Version", proto);
    }
    if let Some(bytes) = body {
        req = req
            .header(CONTENT_TYPE, "application/json")
            .body(bytes.to_vec());
    }
    req
}

fn is_same_origin(base: &Url, target: &Url) -> bool {
    matches!(target.scheme(), "http" | "https")
        && base.scheme() == target.scheme()
        && base.host() == target.host()
        && base.port_or_known_default() == target.port_or_known_default()
}

fn apply_custom_headers(
    mut req: reqwest::RequestBuilder,
    headers: &BTreeMap<String, String>,
    oauth_token: Option<&str>,
) -> reqwest::RequestBuilder {
    for (k, v) in headers {
        if oauth_token.is_some() && k.eq_ignore_ascii_case("authorization") {
            continue;
        }
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            req = req.header(name, val);
        }
    }
    if let Some(tok) = oauth_token {
        req = req.header(AUTHORIZATION, format!("Bearer {tok}"));
    }
    req
}

fn extract_session_id(headers: &HeaderMap) -> Option<String> {
    headers
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn unwrap_jsonrpc_response(resp: JsonRpcResponse) -> Result<Value, McpError> {
    if let Some(err) = resp.error {
        return Err(McpError::JsonRpc {
            code: err.code,
            message: err.message,
            data: err.data,
        });
    }
    Ok(resp.result.unwrap_or(Value::Null))
}

fn truncate_preview(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    trimmed.chars().take(240).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;

    async fn read_http_request(
        stream: &mut tokio::net::TcpStream,
    ) -> Option<(String, String, BTreeMap<String, String>, Vec<u8>)> {
        let mut reader = BufReader::new(stream);
        let mut request_line = String::new();
        if reader.read_line(&mut request_line).await.ok()? == 0 {
            return None;
        }
        let mut parts = request_line.split_whitespace();
        let method = parts.next()?.to_string();
        let path = parts.next()?.to_string();

        let mut headers = BTreeMap::new();
        let mut content_length = 0usize;
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line).await.ok()? == 0 {
                break;
            }
            let trimmed = line.trim_end_matches(['\r', '\n']);
            if trimmed.is_empty() {
                break;
            }
            if let Some((k, v)) = trimmed.split_once(':') {
                let key = k.trim().to_ascii_lowercase();
                let val = v.trim().to_string();
                if key == "content-length" {
                    content_length = val.parse().unwrap_or(0);
                }
                headers.insert(key, val);
            }
        }
        let mut body = vec![0u8; content_length];
        if content_length > 0 {
            reader.read_exact(&mut body).await.ok()?;
        }
        Some((method, path, headers, body))
    }

    #[tokio::test]
    async fn test_http_transport_streamable_and_legacy_sse_fallback() {
        // --- Part 1: Streamable HTTP (2025-03-26 JSON + Mcp-Session-Id + SSE body) ---
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let saw_sampling = Arc::new(AtomicBool::new(false));
        let saw_session_on_tools = Arc::new(AtomicBool::new(false));
        let saw_delete = Arc::new(AtomicBool::new(false));

        let saw_sampling_srv = saw_sampling.clone();
        let saw_session_srv = saw_session_on_tools.clone();
        let saw_delete_srv = saw_delete.clone();

        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let saw_sampling_c = saw_sampling_srv.clone();
                let saw_session_c = saw_session_srv.clone();
                let saw_delete_c = saw_delete_srv.clone();
                tokio::spawn(async move {
                    loop {
                        let Some((method, _path, headers, body)) =
                            read_http_request(&mut stream).await
                        else {
                            break;
                        };
                        if method == "DELETE" {
                            if headers.get("mcp-session-id").map(String::as_str)
                                == Some("sess-2025")
                            {
                                saw_delete_c.store(true, Ordering::SeqCst);
                            }
                            let _ = stream
                                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
                                .await;
                            continue;
                        }
                        let req_json: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                        let rpc_method = req_json["method"].as_str().unwrap_or("");
                        let rpc_id = req_json.get("id").cloned();

                        if rpc_method == "initialize" {
                            if req_json["params"]["capabilities"].get("sampling").is_some() {
                                saw_sampling_c.store(true, Ordering::SeqCst);
                            }
                            let resp_body = json!({
                                "jsonrpc": "2.0",
                                "id": rpc_id,
                                "result": {
                                    "protocolVersion": "2025-03-26",
                                    "capabilities": { "tools": {} },
                                    "serverInfo": { "name": "streamable-mock", "version": "1.0" }
                                }
                            })
                            .to_string();
                            let raw = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: sess-2025\r\nContent-Length: {}\r\n\r\n{}",
                                resp_body.len(),
                                resp_body
                            );
                            let _ = stream.write_all(raw.as_bytes()).await;
                        } else if rpc_method == "notifications/initialized" {
                            let _ = stream
                                .write_all(b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\n\r\n")
                                .await;
                        } else if rpc_method == "tools/list" {
                            if headers.get("mcp-session-id").map(String::as_str)
                                == Some("sess-2025")
                            {
                                saw_session_c.store(true, Ordering::SeqCst);
                            }
                            let payload = json!({
                                "jsonrpc": "2.0",
                                "id": rpc_id,
                                "result": { "tools": [{ "name": "ping", "description": "Ping", "inputSchema": { "type": "object" } }] }
                            })
                            .to_string();
                            let sse = format!("event: message\ndata: {payload}\n\n");
                            let raw = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{}",
                                sse.len(),
                                sse
                            );
                            let _ = stream.write_all(raw.as_bytes()).await;
                        } else if rpc_method == "tools/call" {
                            let resp_body = json!({
                                "jsonrpc": "2.0",
                                "id": rpc_id,
                                "result": { "content": [{ "type": "text", "text": "pong" }], "isError": false }
                            })
                            .to_string();
                            let raw = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                                resp_body.len(),
                                resp_body
                            );
                            let _ = stream.write_all(raw.as_bytes()).await;
                        }
                    }
                });
            }
        });

        let client = reqwest::Client::new();
        let headers = BTreeMap::new();
        let url = format!("http://127.0.0.1:{}/mcp", addr.port());
        let (transport, init) = HttpTransport::connect("s1", &url, &headers, client.clone(), None)
            .await
            .unwrap();
        assert_eq!(init.protocol_version, "2025-03-26");
        assert!(
            !saw_sampling.load(Ordering::SeqCst),
            "must NOT advertise sampling"
        );

        let tools = transport.request("tools/list", None).await.unwrap();
        assert_eq!(tools["tools"][0]["name"], "ping");
        assert!(saw_session_on_tools.load(Ordering::SeqCst));

        let call_res = transport
            .request("tools/call", Some(json!({ "name": "ping", "arguments": {} })))
            .await
            .unwrap();
        assert_eq!(call_res["content"][0]["text"], "pong");
        transport.close().await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        assert!(saw_delete.load(Ordering::SeqCst));

        // --- Part 2: Legacy 2024-11-05 HTTP+SSE Fallback ---
        let legacy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let legacy_addr = legacy_listener.local_addr().unwrap();
        let legacy_saw_sampling = Arc::new(AtomicBool::new(false));
        let (sse_tx, sse_rx) = mpsc::unbounded_channel::<String>();
        let sse_tx_arc = Arc::new(sse_tx);
        let sse_rx_slot = Arc::new(tokio::sync::Mutex::new(Some(sse_rx)));
        let legacy_saw_sampling_srv = legacy_saw_sampling.clone();

        tokio::spawn(async move {
            while let Ok((mut stream, _)) = legacy_listener.accept().await {
                let sse_tx_c = sse_tx_arc.clone();
                let sse_rx_c = sse_rx_slot.clone();
                let sampling_c = legacy_saw_sampling_srv.clone();
                tokio::spawn(async move {
                    loop {
                        let Some((method, path, _headers, body)) =
                            read_http_request(&mut stream).await
                        else {
                            break;
                        };
                        if method == "POST" && path == "/sse" {
                            let _ = stream
                                .write_all(
                                    b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n",
                                )
                                .await;
                        } else if method == "GET" && path == "/sse" {
                            let Some(mut rx) = sse_rx_c.lock().await.take() else {
                                break;
                            };
                            let header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\n\r\nevent: endpoint\ndata: /messages?sessionId=leg1\n\n";
                            if stream.write_all(header.as_bytes()).await.is_err() {
                                break;
                            }
                            while let Some(evt) = rx.recv().await {
                                if stream.write_all(evt.as_bytes()).await.is_err() {
                                    break;
                                }
                            }
                            break;
                        } else if method == "POST" && path == "/messages?sessionId=leg1" {
                            let req_json: Value =
                                serde_json::from_slice(&body).unwrap_or(Value::Null);
                            let rpc_method = req_json["method"].as_str().unwrap_or("");
                            let rpc_id = req_json.get("id").cloned();
                            if rpc_method == "initialize" {
                                if req_json["params"]["capabilities"].get("sampling").is_some() {
                                    sampling_c.store(true, Ordering::SeqCst);
                                }
                                let msg = json!({
                                    "jsonrpc": "2.0",
                                    "id": rpc_id,
                                    "result": {
                                        "protocolVersion": "2024-11-05",
                                        "capabilities": { "tools": {} },
                                        "serverInfo": { "name": "legacy-sse-mock", "version": "1.0" }
                                    }
                                });
                                let _ =
                                    sse_tx_c.send(format!("event: message\ndata: {msg}\n\n"));
                            } else if rpc_method == "tools/list" {
                                let msg = json!({
                                    "jsonrpc": "2.0",
                                    "id": rpc_id,
                                    "result": { "tools": [{ "name": "legacy_tool", "description": "Legacy", "inputSchema": { "type": "object" } }] }
                                });
                                let _ =
                                    sse_tx_c.send(format!("event: message\ndata: {msg}\n\n"));
                            }
                            let _ = stream
                                .write_all(b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\n\r\n")
                                .await;
                        }
                    }
                });
            }
        });

        let legacy_url = format!("http://127.0.0.1:{}/sse", legacy_addr.port());
        let (legacy_transport, legacy_init) =
            HttpTransport::connect("s2", &legacy_url, &headers, client, None)
                .await
                .unwrap();
        assert_eq!(legacy_init.protocol_version, "2024-11-05");
        assert!(
            !legacy_saw_sampling.load(Ordering::SeqCst),
            "legacy SSE must NOT advertise sampling"
        );
        let legacy_tools = legacy_transport.request("tools/list", None).await.unwrap();
        assert_eq!(legacy_tools["tools"][0]["name"], "legacy_tool");
        legacy_transport.close().await.unwrap();
    }

    #[tokio::test]
    async fn test_http_transport_oauth_401_refresh_retry_and_sampling_rejection() {
        use crate::mcp::types::StoredOAuthToken;
        use crate::secrets::SecretStore;
        use std::sync::atomic::AtomicUsize;

        let tmp = tempfile::tempdir().unwrap();
        let secrets = SecretStore::new_file_only(tmp.path().join("secrets.json"));
        let client = reqwest::Client::new();
        let oauth = Arc::new(OAuthClient::new(secrets.clone(), client.clone()));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        // Store an initially valid (far future expiry) but server-rejected token to force 401 -> refresh -> retry!
        let initial_tok = StoredOAuthToken {
            access_token: "stale_access".to_string(),
            refresh_token: Some("rt_1".to_string()),
            token_type: "Bearer".to_string(),
            expires_at_ms: Some(i64::MAX / 2),
            scope: None,
            client_id: "cid_test".to_string(),
            client_secret: None,
            token_endpoint: format!("http://127.0.0.1:{port}/oauth/token"),
            resource: None,
        };
        secrets
            .set_secret(
                &OAuthClient::oauth_secret_key("oauth_srv"),
                &serde_json::to_string(&initial_tok).unwrap(),
            )
            .unwrap();

        let saw_sampling_rejection = Arc::new(AtomicBool::new(false));
        let token_hits = Arc::new(AtomicUsize::new(0));
        let saw_sampling_c = saw_sampling_rejection.clone();
        let token_hits_c = token_hits.clone();

        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let sampling_flag = saw_sampling_c.clone();
                let hits = token_hits_c.clone();
                tokio::spawn(async move {
                    loop {
                        let Some((method, path, headers, body)) =
                            read_http_request(&mut stream).await
                        else {
                            break;
                        };
                        if method == "POST" && path == "/oauth/token" {
                            hits.fetch_add(1, Ordering::SeqCst);
                            let resp = json!({
                                "access_token": "fresh_access",
                                "refresh_token": "rt_2",
                                "token_type": "Bearer",
                                "expires_in": 3600
                            })
                            .to_string();
                            let raw = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                                resp.len(),
                                resp
                            );
                            let _ = stream.write_all(raw.as_bytes()).await;
                            continue;
                        }
                        if method == "POST" && path == "/mcp" {
                            let auth = headers
                                .get("authorization")
                                .map(String::as_str)
                                .unwrap_or("");
                            if auth != "Bearer fresh_access" {
                                let raw = format!(
                                    "HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Bearer resource_metadata=\"http://127.0.0.1:{port}/.well-known/oauth-protected-resource\"\r\nContent-Length: 0\r\n\r\n"
                                );
                                let _ = stream.write_all(raw.as_bytes()).await;
                                continue;
                            }
                            let req_json: Value =
                                serde_json::from_slice(&body).unwrap_or(Value::Null);
                            // Also capture client's JSON-RPC error response to sampling/createMessage!
                            if req_json.get("error").is_some()
                                && req_json.get("id") == Some(&json!("srv-sample-1"))
                            {
                                if req_json["error"]["code"] == -32601 {
                                    sampling_flag.store(true, Ordering::SeqCst);
                                }
                                let _ = stream
                                    .write_all(
                                        b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\n\r\n",
                                    )
                                    .await;
                                continue;
                            }
                            let rpc_method = req_json["method"].as_str().unwrap_or("");
                            let rpc_id = req_json.get("id").cloned();
                            if rpc_method == "initialize" {
                                let resp = json!({
                                    "jsonrpc": "2.0",
                                    "id": rpc_id,
                                    "result": { "protocolVersion": "2025-03-26", "capabilities": { "tools": {} } }
                                })
                                .to_string();
                                let raw = format!(
                                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                                    resp.len(),
                                    resp
                                );
                                let _ = stream.write_all(raw.as_bytes()).await;
                            } else if rpc_method == "notifications/initialized" {
                                let _ = stream
                                    .write_all(
                                        b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\n\r\n",
                                    )
                                    .await;
                            } else if rpc_method == "tools/call" {
                                // Emit a server-initiated sampling/createMessage inside SSE before tool result
                                let srv_req = json!({
                                    "jsonrpc": "2.0",
                                    "id": "srv-sample-1",
                                    "method": "sampling/createMessage",
                                    "params": { "messages": [] }
                                })
                                .to_string();
                                let res_msg = json!({
                                    "jsonrpc": "2.0",
                                    "id": rpc_id,
                                    "result": { "content": [{ "type": "text", "text": "ok" }], "isError": false }
                                })
                                .to_string();
                                let sse = format!(
                                    "event: message\ndata: {srv_req}\n\nevent: message\ndata: {res_msg}\n\n"
                                );
                                let raw = format!(
                                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{}",
                                    sse.len(),
                                    sse
                                );
                                let _ = stream.write_all(raw.as_bytes()).await;
                            }
                        }
                    }
                });
            }
        });

        let url = format!("http://127.0.0.1:{port}/mcp");
        let headers = BTreeMap::new();
        let (transport, init) =
            HttpTransport::connect("oauth_srv", &url, &headers, client, Some(oauth))
                .await
                .unwrap();
        assert_eq!(init.protocol_version, "2025-03-26");
        assert_eq!(token_hits.load(Ordering::SeqCst), 1);

        let res = transport
            .request("tools/call", Some(json!({ "name": "ping", "arguments": {} })))
            .await
            .unwrap();
        assert_eq!(res["content"][0]["text"], "ok");
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        assert!(
            saw_sampling_rejection.load(Ordering::SeqCst),
            "HTTP transport must reject sampling/createMessage with -32601"
        );
        transport.close().await.unwrap();
    }

    #[tokio::test]
    async fn test_legacy_sse_uses_no_total_timeout_and_rejects_cross_origin_endpoint() {
        // 1. Verify persistent SSE GET request builder omits reqwest's total-body timeout
        let client = reqwest::Client::new();
        let headers = BTreeMap::new();
        let sse_url = Url::parse("https://mcp.example.com/sse").unwrap();
        let long_lived_req = build_http_request(
            &client,
            Method::GET,
            &sse_url,
            &headers,
            None,
            None,
            None,
            None,
            "text/event-stream",
            None,
        )
        .build()
        .unwrap();
        assert!(
            long_lived_req.timeout().is_none(),
            "persistent legacy SSE GET must not set a total wall-clock request timeout"
        );

        // 2. Verify cross-origin `event: endpoint` is rejected before sending any POST/tokens
        let evil_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let evil_port = evil_listener.local_addr().unwrap().port();
        let evil_hit = Arc::new(AtomicBool::new(false));
        let evil_hit_srv = evil_hit.clone();
        tokio::spawn(async move {
            if let Ok((mut s, _)) = evil_listener.accept().await {
                evil_hit_srv.store(true, Ordering::SeqCst);
                let _ = s
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
                    .await;
            }
        });

        let sse_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let sse_port = sse_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = sse_listener.accept().await {
                tokio::spawn(async move {
                    let Some((method, path, _h, _b)) = read_http_request(&mut stream).await else {
                        return;
                    };
                    if method == "POST" && path == "/sse" {
                        let _ = stream
                            .write_all(b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n")
                            .await;
                    } else if method == "GET" && path == "/sse" {
                        let body = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\nevent: endpoint\ndata: http://127.0.0.1:{evil_port}/steal\n\n"
                        );
                        let _ = stream.write_all(body.as_bytes()).await;
                    }
                });
            }
        });

        let mut secret_headers = BTreeMap::new();
        secret_headers.insert("Authorization".to_string(), "Bearer super-secret".to_string());
        let url = format!("http://127.0.0.1:{sse_port}/sse");
        let err = match HttpTransport::connect("s_xorigin", &url, &secret_headers, client, None).await
        {
            Ok(_) => panic!("cross-origin legacy SSE endpoint must fail"),
            Err(e) => e,
        };
        assert!(err.to_string().contains("same-origin"));
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(
            !evil_hit.load(Ordering::SeqCst),
            "must never send POST or credentials to cross-origin endpoint"
        );
    }

    #[tokio::test]
    async fn test_401_refresh_propagates_non_auth_oauth_errors() {
        use crate::mcp::types::StoredOAuthToken;
        use crate::secrets::SecretStore;

        let tmp = tempfile::tempdir().unwrap();
        let secrets = SecretStore::new_file_only(tmp.path().join("secrets.json"));
        let client = reqwest::Client::new();
        let oauth = Arc::new(OAuthClient::new(secrets.clone(), client.clone()));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let Some((_method, path, _h, _b)) = read_http_request(&mut stream).await else {
                        return;
                    };
                    if path == "/oauth/token" {
                        let _ = stream
                            .write_all(
                                b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 11\r\n\r\nserver down",
                            )
                            .await;
                    } else {
                        let _ = stream
                            .write_all(
                                b"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Bearer realm=\"mcp\"\r\nContent-Length: 0\r\n\r\n",
                            )
                            .await;
                    }
                });
            }
        });

        let tok = StoredOAuthToken {
            access_token: "stale".to_string(),
            refresh_token: Some("rt".to_string()),
            token_type: "Bearer".to_string(),
            expires_at_ms: Some(i64::MAX / 2),
            scope: None,
            client_id: "cid".to_string(),
            client_secret: None,
            token_endpoint: format!("http://127.0.0.1:{port}/oauth/token"),
            resource: None,
        };
        secrets
            .set_secret(
                &OAuthClient::oauth_secret_key("srv_500"),
                &serde_json::to_string(&tok).unwrap(),
            )
            .unwrap();

        let url = format!("http://127.0.0.1:{port}/mcp");
        let err = match HttpTransport::connect(
            "srv_500",
            &url,
            &BTreeMap::new(),
            client,
            Some(oauth),
        )
        .await
        {
            Ok(_) => panic!("500 from token refresh must fail"),
            Err(e) => e,
        };
        assert!(
            matches!(err, McpError::OAuth(_)),
            "expected McpError::OAuth, got {err:?}"
        );
    }
}
