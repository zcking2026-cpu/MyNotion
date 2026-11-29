use crate::index::{GlobalDb, LlmProviderRecord};
use crate::llm::types::{
    extract_http_error_message, is_loopback_url, validate_base_url, LlmChatRequest,
    LlmConnectionTestResult, LlmError, LlmProviderKind, LlmStreamEvent, SaveLlmProviderInput,
};
use crate::llm::{anthropic, openai};
use crate::secrets::SecretStore;
use serde_json::json;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::ipc::Channel;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const TEST_CONNECTION_TIMEOUT: Duration = Duration::from_secs(10);

pub fn provider_secret_key(provider_id: &str) -> String {
    format!("llm_provider:{provider_id}:api_key")
}

struct RegisteredStream {
    generation: u64,
    token: CancellationToken,
}

#[derive(Default)]
struct StreamRegistryState {
    next_generation: u64,
    streams: HashMap<String, RegisteredStream>,
}

/// Registry of active streaming chat requests supporting cooperative cancellation.
#[derive(Clone, Default)]
pub struct StreamRegistry {
    inner: Arc<Mutex<StreamRegistryState>>,
}

impl StreamRegistry {
    /// Register a cancellation token under `stream_id`, returning its unique generation ID.
    /// Any existing active stream under the same `stream_id` is cancelled first so it cannot
    /// be orphaned or mis-attributed.
    pub fn register(&self, stream_id: String, token: CancellationToken) -> u64 {
        let (generation, prev) = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            guard.next_generation = guard.next_generation.wrapping_add(1);
            let generation = guard.next_generation;
            let prev = guard
                .streams
                .insert(stream_id, RegisteredStream { generation, token });
            (generation, prev)
        };
        if let Some(old) = prev {
            old.token.cancel();
        }
        generation
    }

    pub fn cancel(&self, stream_id: &str) -> bool {
        let token = {
            let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            guard.streams.get(stream_id).map(|entry| entry.token.clone())
        };
        if let Some(tok) = token {
            tok.cancel();
            true
        } else {
            false
        }
    }

    /// Remove `stream_id` only if its stored generation matches `generation`.
    pub fn remove(&self, stream_id: &str, generation: u64) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let matches = guard
            .streams
            .get(stream_id)
            .is_some_and(|entry| entry.generation == generation);
        if matches {
            guard.streams.remove(stream_id);
            true
        } else {
            false
        }
    }

    pub fn cancel_all(&self) {
        let drained: Vec<RegisteredStream> = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            guard.streams.drain().map(|(_, entry)| entry).collect()
        };
        for entry in drained {
            entry.token.cancel();
        }
    }
}

/// List all configured LLM provider profiles without ever returning plaintext API keys.
pub fn list_llm_providers_impl(global_db: &GlobalDb) -> Result<Vec<LlmProviderRecord>, LlmError> {
    global_db
        .list_llm_providers()
        .map_err(|err| LlmError::Storage(err.to_string()))
}

/// Save (create or update) an LLM provider profile, storing any API key exclusively in `SecretStore`.
pub fn save_llm_provider_impl(
    global_db: &GlobalDb,
    secrets: &SecretStore,
    input: SaveLlmProviderInput,
) -> Result<LlmProviderRecord, LlmError> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err(LlmError::InvalidConfig(
            "provider name must not be empty".to_string(),
        ));
    }

    let model_id = input.model_id.trim().to_string();
    if model_id.is_empty() {
        return Err(LlmError::InvalidConfig(
            "model ID must not be empty".to_string(),
        ));
    }

    let parsed_url = validate_base_url(&input.base_url)?;
    let base_url = parsed_url.as_str().trim_end_matches('/').to_string();

    if let Some(cw) = input.context_window {
        if cw <= 0 {
            return Err(LlmError::InvalidConfig(
                "context window must be positive".to_string(),
            ));
        }
    }
    if let Some(temp) = input.temperature {
        if !temp.is_finite() || !(0.0..=2.0).contains(&temp) {
            return Err(LlmError::InvalidConfig(
                "temperature must be between 0.0 and 2.0".to_string(),
            ));
        }
    }

    let existing = global_db
        .list_llm_providers()
        .map_err(|err| LlmError::Storage(err.to_string()))?;
    let id = input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    let secret_key = provider_secret_key(&id);
    let has_api_key = if input.clear_api_key {
        secrets
            .delete_secret(&secret_key)
            .map_err(|err| LlmError::Storage(err.to_string()))?;
        false
    } else if let Some(raw_key) = input.api_key.as_deref() {
        let trimmed = raw_key.trim();
        if trimmed.is_empty() {
            secrets
                .delete_secret(&secret_key)
                .map_err(|err| LlmError::Storage(err.to_string()))?;
            false
        } else {
            secrets
                .set_secret(&secret_key, trimmed)
                .map_err(|err| LlmError::Storage(err.to_string()))?;
            true
        }
    } else {
        secrets
            .get_secret(&secret_key)
            .map_err(|err| LlmError::Storage(err.to_string()))?
            .is_some()
    };

    let is_first = existing.is_empty();
    let record = LlmProviderRecord {
        id: id.clone(),
        name,
        kind: input.kind.as_str().to_string(),
        base_url,
        model_id,
        context_window: input.context_window,
        temperature: input.temperature,
        has_api_key,
        is_default: input.is_default || is_first,
        created_at: 0,
        updated_at: 0,
    };

    global_db
        .upsert_llm_provider(&record)
        .map_err(|err| LlmError::Storage(err.to_string()))?;

    global_db
        .get_llm_provider(&id)
        .map_err(|err| LlmError::Storage(err.to_string()))?
        .ok_or(LlmError::ProviderNotFound(id))
}

/// Delete an LLM provider profile and scrub its stored secret from `SecretStore`.
pub fn delete_llm_provider_impl(
    global_db: &GlobalDb,
    secrets: &SecretStore,
    id: &str,
) -> Result<(), LlmError> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Err(LlmError::ProviderNotFound(id.to_string()));
    }
    secrets
        .delete_secret(&provider_secret_key(trimmed))
        .map_err(|err| LlmError::Storage(err.to_string()))?;
    global_db
        .delete_llm_provider(trimmed)
        .map_err(|err| LlmError::Storage(err.to_string()))?;
    Ok(())
}

/// Test connectivity and authentication against a configured LLM provider.
pub async fn llm_test_connection_impl(
    global_db: &GlobalDb,
    secrets: &SecretStore,
    provider_id: &str,
) -> Result<LlmConnectionTestResult, LlmError> {
    let provider = global_db
        .get_llm_provider(provider_id)
        .map_err(|err| LlmError::Storage(err.to_string()))?
        .ok_or_else(|| LlmError::ProviderNotFound(provider_id.to_string()))?;
    let kind = LlmProviderKind::parse(&provider.kind)?;
    let parsed_url = validate_base_url(&provider.base_url)?;
    let api_key = secrets
        .get_secret(&provider_secret_key(&provider.id))
        .map_err(|err| LlmError::Storage(err.to_string()))?;

    if kind == LlmProviderKind::Anthropic
        && api_key
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
        && !is_loopback_url(&parsed_url)
    {
        return Ok(LlmConnectionTestResult {
            ok: false,
            message: format!("API key is required for Anthropic provider '{}'", provider.name),
            latency_ms: 0,
        });
    }

    let client = reqwest::Client::builder()
        .connect_timeout(TEST_CONNECTION_TIMEOUT)
        .timeout(TEST_CONNECTION_TIMEOUT)
        .build()
        .map_err(|err| LlmError::Http(err.to_string()))?;

    let started = Instant::now();
    let result = match kind {
        LlmProviderKind::OpenaiCompatible => {
            test_openai_connection(&client, &provider, api_key.as_deref()).await
        }
        LlmProviderKind::Anthropic => {
            test_anthropic_connection(&client, &provider, api_key.as_deref()).await
        }
    };
    let latency_ms = started.elapsed().as_millis() as u64;

    Ok(match result {
        Ok(msg) => LlmConnectionTestResult {
            ok: true,
            message: msg,
            latency_ms,
        },
        Err(msg) => LlmConnectionTestResult {
            ok: false,
            message: msg,
            latency_ms,
        },
    })
}

async fn test_openai_connection(
    client: &reqwest::Client,
    provider: &LlmProviderRecord,
    api_key: Option<&str>,
) -> Result<String, String> {
    let models_url = openai::build_models_url(&provider.base_url);
    let mut req = client.get(&models_url);
    if let Some(key) = api_key.map(str::trim).filter(|k| !k.is_empty()) {
        req = req.bearer_auth(key);
    }

    match req.send().await {
        Ok(resp) if resp.status().is_success() => {
            let body = resp.text().await.unwrap_or_default();
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(&body) {
                if let Some(items) = json.get("data").and_then(|d| d.as_array()) {
                    let has_model = items.iter().any(|item| {
                        item.get("id").and_then(|v| v.as_str()) == Some(provider.model_id.as_str())
                    });
                    if has_model {
                        return Ok(format!(
                            "Connected ({} models listed; '{}' verified)",
                            items.len(),
                            provider.model_id
                        ));
                    }
                    return Ok(format!(
                        "Connected ({} models listed)",
                        items.len()
                    ));
                }
            }
            Ok("Connected to OpenAI-compatible endpoint".to_string())
        }
        Ok(resp) if resp.status().as_u16() == 404 || resp.status().as_u16() == 405 => {
            // Some compatible gateways do not expose `/models`; probe `/chat/completions`.
            let chat_url = openai::build_chat_completions_url(&provider.base_url);
            let mut probe = client.post(&chat_url).json(&json!({
                "model": provider.model_id,
                "messages": [{ "role": "user", "content": "ping" }],
                "max_tokens": 1,
                "stream": false
            }));
            if let Some(key) = api_key.map(str::trim).filter(|k| !k.is_empty()) {
                probe = probe.bearer_auth(key);
            }
            let chat_resp = probe.send().await.map_err(|e| e.to_string())?;
            if chat_resp.status().is_success() {
                Ok(format!("Connected (model '{}' responded)", provider.model_id))
            } else {
                let status = chat_resp.status();
                let body = chat_resp.text().await.unwrap_or_default();
                Err(extract_http_error_message(status, &body))
            }
        }
        Ok(resp) => {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            Err(extract_http_error_message(status, &body))
        }
        Err(err) => Err(err.to_string()),
    }
}

async fn test_anthropic_connection(
    client: &reqwest::Client,
    provider: &LlmProviderRecord,
    api_key: Option<&str>,
) -> Result<String, String> {
    let models_url = anthropic::build_models_url(&provider.base_url);
    let mut req = client
        .get(&models_url)
        .header("anthropic-version", anthropic::ANTHROPIC_VERSION);
    if let Some(key) = api_key.map(str::trim).filter(|k| !k.is_empty()) {
        req = req.header("x-api-key", key);
    }

    match req.send().await {
        Ok(resp) if resp.status().is_success() => {
            Ok(format!("Connected to Anthropic (model '{}')", provider.model_id))
        }
        Ok(resp) if resp.status().as_u16() == 404 || resp.status().as_u16() == 405 => {
            let msg_url = anthropic::build_messages_url(&provider.base_url);
            let mut probe = client
                .post(&msg_url)
                .header("anthropic-version", anthropic::ANTHROPIC_VERSION)
                .json(&json!({
                    "model": provider.model_id,
                    "max_tokens": 1,
                    "messages": [{ "role": "user", "content": "hi" }],
                    "stream": false
                }));
            if let Some(key) = api_key.map(str::trim).filter(|k| !k.is_empty()) {
                probe = probe.header("x-api-key", key);
            }
            let msg_resp = probe.send().await.map_err(|e| e.to_string())?;
            if msg_resp.status().is_success() {
                Ok(format!("Connected to Anthropic (model '{}')", provider.model_id))
            } else {
                let status = msg_resp.status();
                let body = msg_resp.text().await.unwrap_or_default();
                Err(extract_http_error_message(status, &body))
            }
        }
        Ok(resp) => {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            Err(extract_http_error_message(status, &body))
        }
        Err(err) => Err(err.to_string()),
    }
}

/// Start an asynchronous SSE streaming chat call over a Tauri `Channel<LlmStreamEvent>`,
/// returning the `stream_id` immediately so callers can cancel via `llm_abort_stream_impl`.
pub fn llm_stream_chat_impl(
    global_db: &GlobalDb,
    secrets: &SecretStore,
    registry: &StreamRegistry,
    request: LlmChatRequest,
    on_event: Channel<LlmStreamEvent>,
) -> Result<String, LlmError> {
    let provider = global_db
        .get_llm_provider(&request.provider_id)
        .map_err(|err| LlmError::Storage(err.to_string()))?
        .ok_or_else(|| LlmError::ProviderNotFound(request.provider_id.clone()))?;
    let kind = LlmProviderKind::parse(&provider.kind)?;
    let parsed_url = validate_base_url(&provider.base_url)?;
    let api_key = secrets
        .get_secret(&provider_secret_key(&provider.id))
        .map_err(|err| LlmError::Storage(err.to_string()))?;

    if kind == LlmProviderKind::Anthropic
        && api_key
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
        && !is_loopback_url(&parsed_url)
    {
        return Err(LlmError::MissingApiKey(provider.name));
    }

    let client = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .build()
        .map_err(|err| LlmError::Http(err.to_string()))?;

    let stream_id = request
        .stream_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    let cancel = CancellationToken::new();
    let generation = registry.register(stream_id.clone(), cancel.clone());

    let registry_clone = registry.clone();
    let stream_id_clone = stream_id.clone();

    tokio::spawn(async move {
        let emit = |ev: LlmStreamEvent| {
            let _ = on_event.send(ev);
        };
        let res = match kind {
            LlmProviderKind::OpenaiCompatible => {
                openai::stream_chat(&client, &provider, api_key.as_deref(), &request, cancel, emit)
                    .await
            }
            LlmProviderKind::Anthropic => {
                anthropic::stream_chat(
                    &client,
                    &provider,
                    api_key.as_deref(),
                    &request,
                    cancel,
                    emit,
                )
                .await
            }
        };
        if let Err(err) = res {
            let _ = on_event.send(LlmStreamEvent::Error {
                message: err.to_string(),
            });
        }
        registry_clone.remove(&stream_id_clone, generation);
    });

    Ok(stream_id)
}

/// Cancel an active streaming chat request by `stream_id`.
pub fn llm_abort_stream_impl(registry: &StreamRegistry, stream_id: &str) -> bool {
    registry.cancel(stream_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::types::{
        LlmMessage, LlmMessageRole, LlmProviderKind, LlmToolCall, LlmToolDefinition,
    };
    use crate::llm::{anthropic, openai};
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_sse_server(
        chunks: Vec<String>,
        hold_open_after: bool,
    ) -> (u16, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let headers = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
                let _ = socket.write_all(headers.as_bytes()).await;
                let _ = socket.flush().await;
                for chunk in chunks {
                    if socket.write_all(chunk.as_bytes()).await.is_err() {
                        return;
                    }
                    let _ = socket.flush().await;
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                if hold_open_after {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                }
                let _ = socket.shutdown().await;
            }
        });
        (port, handle)
    }

    fn make_provider(kind: LlmProviderKind, base_url: String, model_id: &str) -> LlmProviderRecord {
        LlmProviderRecord {
            id: "test-provider".to_string(),
            name: "Test Provider".to_string(),
            kind: kind.as_str().to_string(),
            base_url,
            model_id: model_id.to_string(),
            context_window: Some(128000),
            temperature: Some(0.2),
            has_api_key: true,
            is_default: true,
            created_at: 1000,
            updated_at: 1000,
        }
    }

    #[tokio::test]
    async fn test_openai_compat_sse_streams_text_reasoning_and_tool_calls() {
        let chunks = vec![
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"Let me think\"}}]}\n\n"
                .to_string(),
            "data: {\"choices\":[{\"delta\":{\"content\":\"Hello \"}}]}\n\n".to_string(),
            "data: {\"choices\":[{\"delta\":{\"content\":\"world\"}}]}\n\n".to_string(),
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"type\":\"function\",\"function\":{\"name\":\"search_notes\",\"arguments\":\"{\\\"q\\\":\"}}]}}]}\n\n"
                .to_string(),
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"rust\\\"}\"}}]}}]}\n\n"
                .to_string(),
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":12,\"completion_tokens\":8}}\n\n"
                .to_string(),
            "data: [DONE]\n\n".to_string(),
        ];
        let (port, handle) = spawn_sse_server(chunks, false).await;

        let client = reqwest::Client::new();
        let provider = make_provider(
            LlmProviderKind::OpenaiCompatible,
            format!("http://127.0.0.1:{port}/v1"),
            "deepseek-reasoner",
        );
        let req = LlmChatRequest {
            provider_id: provider.id.clone(),
            stream_id: None,
            system: Some("You are helpful.".to_string()),
            messages: vec![LlmMessage {
                role: LlmMessageRole::User,
                content: "Find rust notes".to_string(),
                tool_calls: vec![],
                tool_call_id: None,
                name: None,
                is_error: None,
            }],
            tools: vec![LlmToolDefinition {
                name: "search_notes".to_string(),
                description: "Search notes".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": { "q": { "type": "string" } }
                }),
            }],
            max_tokens: None,
            temperature: None,
        };

        let mut events = Vec::new();
        openai::stream_chat(
            &client,
            &provider,
            Some("sk-test"),
            &req,
            CancellationToken::new(),
            |ev| events.push(ev),
        )
        .await
        .unwrap();
        handle.abort();

        assert_eq!(
            events,
            vec![
                LlmStreamEvent::ReasoningDelta {
                    text: "Let me think".to_string()
                },
                LlmStreamEvent::TextDelta {
                    text: "Hello ".to_string()
                },
                LlmStreamEvent::TextDelta {
                    text: "world".to_string()
                },
                LlmStreamEvent::ToolCallStart {
                    id: "call_1".to_string(),
                    name: "search_notes".to_string()
                },
                LlmStreamEvent::ToolCallArgsDelta {
                    id: "call_1".to_string(),
                    args_delta: "{\"q\":".to_string()
                },
                LlmStreamEvent::ToolCallArgsDelta {
                    id: "call_1".to_string(),
                    args_delta: "\"rust\"}".to_string()
                },
                LlmStreamEvent::ToolCallEnd {
                    id: "call_1".to_string()
                },
                LlmStreamEvent::Usage {
                    input_tokens: 12,
                    output_tokens: 8
                },
                LlmStreamEvent::Done {
                    stop_reason: "tool_calls".to_string()
                },
            ]
        );
    }

    #[tokio::test]
    async fn test_anthropic_sse_streams_text_and_tool_use() {
        let chunks = vec![
            "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"usage\":{\"input_tokens\":21}}}\n\n".to_string(),
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n".to_string(),
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Checking \"}}\n\n".to_string(),
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"notes.\"}}\n\n".to_string(),
            "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n".to_string(),
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_1\",\"name\":\"read_note\",\"input\":{}}}\n\n".to_string(),
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"rel_path\\\":\"}}\n\n".to_string(),
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"\\\"a.md\\\"}\"}}\n\n".to_string(),
            "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":1}\n\n".to_string(),
            "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":14}}\n\n".to_string(),
            "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n".to_string(),
        ];
        let (port, handle) = spawn_sse_server(chunks, false).await;

        let client = reqwest::Client::new();
        let provider = make_provider(
            LlmProviderKind::Anthropic,
            format!("http://127.0.0.1:{port}"),
            "claude-sonnet-4-20250514",
        );
        let req = LlmChatRequest {
            provider_id: provider.id.clone(),
            stream_id: None,
            system: Some("Be concise".to_string()),
            messages: vec![LlmMessage {
                role: LlmMessageRole::User,
                content: "Read a.md".to_string(),
                tool_calls: vec![],
                tool_call_id: None,
                name: None,
                is_error: None,
            }],
            tools: vec![LlmToolDefinition {
                name: "read_note".to_string(),
                description: "Read note".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": { "rel_path": { "type": "string" } }
                }),
            }],
            max_tokens: Some(1024),
            temperature: None,
        };

        let mut events = Vec::new();
        anthropic::stream_chat(
            &client,
            &provider,
            Some("sk-ant-test"),
            &req,
            CancellationToken::new(),
            |ev| events.push(ev),
        )
        .await
        .unwrap();
        handle.abort();

        assert_eq!(
            events,
            vec![
                LlmStreamEvent::TextDelta {
                    text: "Checking ".to_string()
                },
                LlmStreamEvent::TextDelta {
                    text: "notes.".to_string()
                },
                LlmStreamEvent::ToolCallStart {
                    id: "toolu_1".to_string(),
                    name: "read_note".to_string()
                },
                LlmStreamEvent::ToolCallArgsDelta {
                    id: "toolu_1".to_string(),
                    args_delta: "{\"rel_path\":".to_string()
                },
                LlmStreamEvent::ToolCallArgsDelta {
                    id: "toolu_1".to_string(),
                    args_delta: "\"a.md\"}".to_string()
                },
                LlmStreamEvent::ToolCallEnd {
                    id: "toolu_1".to_string()
                },
                LlmStreamEvent::Usage {
                    input_tokens: 21,
                    output_tokens: 14
                },
                LlmStreamEvent::Done {
                    stop_reason: "tool_use".to_string()
                },
            ]
        );
    }

    #[tokio::test]
    async fn test_stream_abort_cancels_in_flight_request() {
        let chunks = vec![
            "data: {\"choices\":[{\"delta\":{\"content\":\"First\"}}]}\n\n".to_string(),
        ];
        let (port, handle) = spawn_sse_server(chunks, true).await;

        let client = reqwest::Client::new();
        let provider = make_provider(
            LlmProviderKind::OpenaiCompatible,
            format!("http://127.0.0.1:{port}/v1"),
            "gpt-4o",
        );
        let req = LlmChatRequest {
            provider_id: provider.id.clone(),
            stream_id: None,
            system: None,
            messages: vec![LlmMessage {
                role: LlmMessageRole::User,
                content: "Stream forever".to_string(),
                tool_calls: vec![],
                tool_call_id: None,
                name: None,
                is_error: None,
            }],
            tools: vec![],
            max_tokens: None,
            temperature: None,
        };

        let cancel = CancellationToken::new();
        let cancel_trigger = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(60)).await;
            cancel_trigger.cancel();
        });

        let mut events = Vec::new();
        let outcome = tokio::time::timeout(
            Duration::from_secs(2),
            openai::stream_chat(&client, &provider, None, &req, cancel, |ev| {
                events.push(ev);
            }),
        )
        .await;
        handle.abort();

        let stream_res = outcome.expect("stream did not abort within timeout");
        assert!(stream_res.is_ok(), "unexpected error on abort: {stream_res:?}");
        assert!(events.contains(&LlmStreamEvent::TextDelta {
            text: "First".to_string()
        }));
        assert_eq!(
            events.last(),
            Some(&LlmStreamEvent::Done {
                stop_reason: "aborted".to_string()
            })
        );
    }

    #[test]
    fn test_save_provider_isolates_api_key_in_secret_store() {
        let tmp = tempfile::tempdir().unwrap();
        let db = GlobalDb::open(&tmp.path().join("global.sqlite")).unwrap();
        let secrets = SecretStore::new_file_only(tmp.path().join("secrets.json"));

        let saved = save_llm_provider_impl(
            &db,
            &secrets,
            SaveLlmProviderInput {
                id: Some("openai-1".to_string()),
                name: "OpenAI Main".to_string(),
                kind: LlmProviderKind::OpenaiCompatible,
                base_url: "https://api.openai.com/v1".to_string(),
                model_id: "gpt-4o".to_string(),
                context_window: Some(128000),
                temperature: Some(0.3),
                api_key: Some("sk-super-secret-plain-key".to_string()),
                clear_api_key: false,
                is_default: true,
            },
        )
        .unwrap();

        assert!(saved.has_api_key);
        let listed = list_llm_providers_impl(&db).unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].has_api_key);

        let serialized_json = serde_json::to_string(&listed).unwrap();
        assert!(
            !serialized_json.contains("sk-super-secret-plain-key"),
            "plaintext key leaked in list_llm_providers payload"
        );
        assert_eq!(
            secrets
                .get_secret("llm_provider:openai-1:api_key")
                .unwrap()
                .as_deref(),
            Some("sk-super-secret-plain-key")
        );

        // Updating model without re-passing api_key preserves existing secret
        let updated = save_llm_provider_impl(
            &db,
            &secrets,
            SaveLlmProviderInput {
                id: Some("openai-1".to_string()),
                name: "OpenAI Main".to_string(),
                kind: LlmProviderKind::OpenaiCompatible,
                base_url: "https://api.openai.com/v1".to_string(),
                model_id: "gpt-4.1".to_string(),
                context_window: Some(128000),
                temperature: Some(0.3),
                api_key: None,
                clear_api_key: false,
                is_default: true,
            },
        )
        .unwrap();
        assert!(updated.has_api_key);
        assert_eq!(
            secrets
                .get_secret("llm_provider:openai-1:api_key")
                .unwrap()
                .as_deref(),
            Some("sk-super-secret-plain-key")
        );

        // Deleting provider removes both DB row and SecretStore entry
        delete_llm_provider_impl(&db, &secrets, "openai-1").unwrap();
        assert!(list_llm_providers_impl(&db).unwrap().is_empty());
        assert_eq!(
            secrets
                .get_secret("llm_provider:openai-1:api_key")
                .unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn test_anthropic_request_coalesces_tool_results_and_test_connection_works() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                if let Ok((mut socket, _)) = listener.accept().await {
                    let mut buf = [0u8; 4096];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let body = if req.contains("GET /v1/models") {
                        r#"{"data":[{"id":"gpt-4o"}]}"#
                    } else {
                        r#"{"ok":true}"#
                    };
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                    let _ = socket.shutdown().await;
                }
            }
        });

        let tmp = tempfile::tempdir().unwrap();
        let db = GlobalDb::open(&tmp.path().join("global.sqlite")).unwrap();
        let secrets = SecretStore::new_file_only(tmp.path().join("secrets.json"));
        let saved = save_llm_provider_impl(
            &db,
            &secrets,
            SaveLlmProviderInput {
                id: Some("ollama-local".to_string()),
                name: "Ollama".to_string(),
                kind: LlmProviderKind::OpenaiCompatible,
                base_url: format!("http://127.0.0.1:{port}/v1"),
                model_id: "gpt-4o".to_string(),
                context_window: None,
                temperature: None,
                api_key: None,
                clear_api_key: false,
                is_default: true,
            },
        )
        .unwrap();
        assert!(!saved.has_api_key);

        let conn_res = llm_test_connection_impl(&db, &secrets, &saved.id)
            .await
            .unwrap();
        assert!(conn_res.ok, "expected test connection ok: {conn_res:?}");
        assert!(conn_res.message.contains("gpt-4o"));
        server.abort();

        // Verify Anthropic multi-turn tool call + consecutive tool result coalescing
        let anthropic_provider = make_provider(
            LlmProviderKind::Anthropic,
            "https://api.anthropic.com".to_string(),
            "claude-sonnet-4-20250514",
        );
        let req = LlmChatRequest {
            provider_id: anthropic_provider.id.clone(),
            stream_id: None,
            system: Some("System prompt".to_string()),
            messages: vec![
                LlmMessage {
                    role: LlmMessageRole::User,
                    content: "Check A and B".to_string(),
                    tool_calls: vec![],
                    tool_call_id: None,
                    name: None,
                    is_error: None,
                },
                LlmMessage {
                    role: LlmMessageRole::Assistant,
                    content: String::new(),
                    tool_calls: vec![
                        LlmToolCall {
                            id: "t1".to_string(),
                            name: "read_note".to_string(),
                            arguments: r#"{"rel_path":"a.md"}"#.to_string(),
                        },
                        LlmToolCall {
                            id: "t2".to_string(),
                            name: "read_note".to_string(),
                            arguments: r#"{"rel_path":"b.md"}"#.to_string(),
                        },
                    ],
                    tool_call_id: None,
                    name: None,
                    is_error: None,
                },
                LlmMessage {
                    role: LlmMessageRole::Tool,
                    content: "content A".to_string(),
                    tool_calls: vec![],
                    tool_call_id: Some("t1".to_string()),
                    name: Some("read_note".to_string()),
                    is_error: None,
                },
                LlmMessage {
                    role: LlmMessageRole::Tool,
                    content: "content B".to_string(),
                    tool_calls: vec![],
                    tool_call_id: Some("t2".to_string()),
                    name: Some("read_note".to_string()),
                    is_error: Some(true),
                },
            ],
            tools: vec![],
            max_tokens: None,
            temperature: None,
        };
        let payload = anthropic::build_request_body(&anthropic_provider, &req);
        let msgs = payload["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 3);
        assert_eq!(msgs[0]["role"], "user");
        assert_eq!(msgs[1]["role"], "assistant");
        assert_eq!(msgs[1]["content"].as_array().unwrap().len(), 2);
        assert_eq!(msgs[2]["role"], "user");
        let tool_results = msgs[2]["content"].as_array().unwrap();
        assert_eq!(tool_results.len(), 2);
        assert_eq!(tool_results[0]["type"], "tool_result");
        assert_eq!(tool_results[0]["tool_use_id"], "t1");
        assert_eq!(tool_results[1]["tool_use_id"], "t2");
        assert_eq!(tool_results[1]["is_error"], true);

        // Verify OpenAI multi-turn tool_calls + tool result formatting and StreamRegistry cancel
        let openai_provider = make_provider(
            LlmProviderKind::OpenaiCompatible,
            "https://api.openai.com/v1".to_string(),
            "gpt-4o",
        );
        let openai_payload = openai::build_request_body(&openai_provider, &req);
        let oai_msgs = openai_payload["messages"].as_array().unwrap();
        assert_eq!(oai_msgs.len(), 5);
        assert_eq!(oai_msgs[0]["role"], "system");
        assert_eq!(oai_msgs[1]["role"], "user");
        assert_eq!(oai_msgs[2]["role"], "assistant");
        assert_eq!(oai_msgs[2]["tool_calls"].as_array().unwrap().len(), 2);
        assert_eq!(oai_msgs[3]["role"], "tool");
        assert_eq!(oai_msgs[3]["tool_call_id"], "t1");
        assert_eq!(oai_msgs[4]["role"], "tool");
        assert_eq!(oai_msgs[4]["tool_call_id"], "t2");

        let registry = StreamRegistry::default();
        let token = CancellationToken::new();
        registry.register("stream-xyz".to_string(), token.clone());
        assert!(llm_abort_stream_impl(&registry, "stream-xyz"));
        assert!(token.is_cancelled());
        assert!(!llm_abort_stream_impl(&registry, "missing-stream"));
    }

    #[tokio::test]
    async fn test_anthropic_sse_streams_thinking_delta_and_verifies_headers() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let captured_headers = Arc::new(Mutex::new(String::new()));
        let captured_clone = captured_headers.clone();

        let server = tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                *captured_clone.lock().unwrap() =
                    String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();

                let body = concat!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
                    "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\"}}\n\n",
                    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"Step 1\"}}\n\n",
                    "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
                    "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"text\",\"text\":\"Answer\"}}\n\n",
                    "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
                );
                let _ = socket.write_all(body.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });

        let client = reqwest::Client::new();
        let provider = make_provider(
            LlmProviderKind::Anthropic,
            format!("http://127.0.0.1:{port}"),
            "claude-sonnet-4-20250514",
        );
        let req = LlmChatRequest {
            provider_id: provider.id.clone(),
            stream_id: None,
            system: None,
            messages: vec![LlmMessage {
                role: LlmMessageRole::User,
                content: "Think".to_string(),
                tool_calls: vec![],
                tool_call_id: None,
                name: None,
                is_error: None,
            }],
            tools: vec![],
            max_tokens: None,
            temperature: None,
        };

        let mut events = Vec::new();
        anthropic::stream_chat(
            &client,
            &provider,
            Some("sk-ant-header-check"),
            &req,
            CancellationToken::new(),
            |ev| events.push(ev),
        )
        .await
        .unwrap();
        server.abort();

        let raw_req = captured_headers.lock().unwrap().clone();
        assert!(raw_req.contains("post /v1/messages "));
        assert!(raw_req.contains("anthropic-version: 2023-06-01"));
        assert!(raw_req.contains("x-api-key: sk-ant-header-check"));

        assert_eq!(
            events,
            vec![
                LlmStreamEvent::ReasoningDelta {
                    text: "Step 1".to_string()
                },
                LlmStreamEvent::TextDelta {
                    text: "Answer".to_string()
                },
                LlmStreamEvent::Done {
                    stop_reason: "end_turn".to_string()
                },
            ]
        );
    }

    #[tokio::test]
    async fn test_openai_sse_ignores_null_error_and_serializes_object_error() {
        // 1. `"error": null` in normal gateway chunks must not abort the stream.
        let null_err_chunks = vec![
            "data: {\"error\":null,\"choices\":[{\"delta\":{\"content\":\"Hello \"}}]}\n\n"
                .to_string(),
            "data: {\"error\":null,\"choices\":[{\"delta\":{\"content\":\"there\"},\"finish_reason\":\"stop\"}]}\n\n"
                .to_string(),
            "data: [DONE]\n\n".to_string(),
        ];
        let (port_ok, handle_ok) = spawn_sse_server(null_err_chunks, false).await;
        let client = reqwest::Client::new();
        let provider_ok = make_provider(
            LlmProviderKind::OpenaiCompatible,
            format!("http://127.0.0.1:{port_ok}/v1"),
            "gpt-4o",
        );
        let req = LlmChatRequest {
            provider_id: provider_ok.id.clone(),
            stream_id: None,
            system: None,
            messages: vec![LlmMessage {
                role: LlmMessageRole::User,
                content: "Hi".to_string(),
                tool_calls: vec![],
                tool_call_id: None,
                name: None,
                is_error: None,
            }],
            tools: vec![],
            max_tokens: None,
            temperature: None,
        };

        let mut events_ok = Vec::new();
        openai::stream_chat(
            &client,
            &provider_ok,
            Some("sk-test"),
            &req,
            CancellationToken::new(),
            |ev| events_ok.push(ev),
        )
        .await
        .unwrap();
        handle_ok.abort();

        assert_eq!(
            events_ok,
            vec![
                LlmStreamEvent::TextDelta {
                    text: "Hello ".to_string()
                },
                LlmStreamEvent::TextDelta {
                    text: "there".to_string()
                },
                LlmStreamEvent::Done {
                    stop_reason: "stop".to_string()
                },
            ]
        );

        // 2. Object error without `.message` is serialized instead of replaced with a generic string.
        let obj_err_chunks = vec![
            "data: {\"error\":{\"code\":\"rate_limit_exceeded\",\"type\":\"tokens\"}}\n\n"
                .to_string(),
        ];
        let (port_err, handle_err) = spawn_sse_server(obj_err_chunks, false).await;
        let provider_err = make_provider(
            LlmProviderKind::OpenaiCompatible,
            format!("http://127.0.0.1:{port_err}/v1"),
            "gpt-4o",
        );
        let mut events_err = Vec::new();
        openai::stream_chat(
            &client,
            &provider_err,
            Some("sk-test"),
            &req,
            CancellationToken::new(),
            |ev| events_err.push(ev),
        )
        .await
        .unwrap();
        handle_err.abort();

        assert_eq!(events_err.len(), 1);
        match &events_err[0] {
            LlmStreamEvent::Error { message } => {
                assert!(
                    message.contains("rate_limit_exceeded"),
                    "expected serialized error object, got: {message}"
                );
            }
            other => panic!("expected Error event, got {other:?}"),
        }
    }

    #[test]
    fn test_stream_registry_duplicate_id_cancels_prior_and_guards_removal() {
        let registry = StreamRegistry::default();
        let token1 = CancellationToken::new();
        let token2 = CancellationToken::new();

        let gen1 = registry.register("dup-stream".to_string(), token1.clone());
        assert!(!token1.is_cancelled());

        // Re-registering the same custom stream_id cancels the superseded stream immediately.
        let gen2 = registry.register("dup-stream".to_string(), token2.clone());
        assert_ne!(gen1, gen2);
        assert!(token1.is_cancelled());
        assert!(!token2.is_cancelled());

        // Exiting first stream with stale generation MUST NOT remove the active second stream.
        assert!(!registry.remove("dup-stream", gen1));
        assert!(llm_abort_stream_impl(&registry, "dup-stream"));
        assert!(token2.is_cancelled());

        // Matching generation removes cleanly.
        assert!(registry.remove("dup-stream", gen2));
        assert!(!llm_abort_stream_impl(&registry, "dup-stream"));
    }
}
