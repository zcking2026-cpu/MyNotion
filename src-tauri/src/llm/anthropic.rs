use crate::index::LlmProviderRecord;
use crate::llm::types::{
    extract_http_error_message, extract_stream_error_message, LlmChatRequest, LlmError,
    LlmMessageRole, LlmStreamEvent,
};
use eventsource_stream::Eventsource;
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use tokio_util::sync::CancellationToken;

pub const ANTHROPIC_VERSION: &str = "2023-06-01";
const DEFAULT_MAX_TOKENS: u32 = 4096;

/// Build the Anthropic `/v1/messages` endpoint URL from `base_url`.
pub fn build_messages_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.ends_with("/v1/messages") || trimmed.ends_with("/messages") {
        trimmed.to_string()
    } else if trimmed.ends_with("/v1") {
        format!("{trimmed}/messages")
    } else {
        format!("{trimmed}/v1/messages")
    }
}

/// Build the Anthropic `/v1/models` endpoint URL from `base_url`.
pub fn build_models_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if let Some(root) = trimmed.strip_suffix("/messages") {
        format!("{root}/models")
    } else if trimmed.ends_with("/v1") {
        format!("{trimmed}/models")
    } else {
        format!("{trimmed}/v1/models")
    }
}

fn push_user_block(messages: &mut Vec<Value>, block: Value) {
    if let Some(last) = messages.last_mut() {
        if last.get("role").and_then(Value::as_str) == Some("user") {
            if let Some(arr) = last.get_mut("content").and_then(Value::as_array_mut) {
                arr.push(block);
                return;
            }
        }
    }
    messages.push(json!({
        "role": "user",
        "content": [block],
    }));
}

fn parse_tool_input_object(raw_args: &str) -> Value {
    let trimmed = raw_args.trim();
    if trimmed.is_empty() {
        return json!({});
    }
    match serde_json::from_str::<Value>(trimmed) {
        Ok(Value::Object(map)) => Value::Object(map),
        Ok(other) => json!({ "value": other }),
        Err(_) => json!({ "_raw": raw_args }),
    }
}

/// Convert a normalized `LlmChatRequest` into an Anthropic Messages API JSON payload.
pub fn build_request_body(provider: &LlmProviderRecord, request: &LlmChatRequest) -> Value {
    let mut system_parts = Vec::new();
    if let Some(sys) = request
        .system
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        system_parts.push(sys.to_string());
    }

    let mut messages: Vec<Value> = Vec::new();
    for msg in &request.messages {
        match msg.role {
            LlmMessageRole::System => {
                let trimmed = msg.content.trim();
                if !trimmed.is_empty() {
                    system_parts.push(trimmed.to_string());
                }
            }
            LlmMessageRole::User => {
                push_user_block(
                    &mut messages,
                    json!({
                        "type": "text",
                        "text": msg.content,
                    }),
                );
            }
            LlmMessageRole::Assistant => {
                let mut blocks = Vec::new();
                if !msg.content.is_empty() {
                    blocks.push(json!({
                        "type": "text",
                        "text": msg.content,
                    }));
                }
                for tc in &msg.tool_calls {
                    blocks.push(json!({
                        "type": "tool_use",
                        "id": tc.id,
                        "name": tc.name,
                        "input": parse_tool_input_object(&tc.arguments),
                    }));
                }
                if blocks.is_empty() {
                    blocks.push(json!({
                        "type": "text",
                        "text": "",
                    }));
                }
                messages.push(json!({
                    "role": "assistant",
                    "content": blocks,
                }));
            }
            LlmMessageRole::Tool => {
                let mut result_block = json!({
                    "type": "tool_result",
                    "tool_use_id": msg.tool_call_id.as_deref().unwrap_or(""),
                    "content": msg.content,
                });
                if msg.is_error == Some(true) {
                    if let Some(obj) = result_block.as_object_mut() {
                        obj.insert("is_error".to_string(), Value::Bool(true));
                    }
                }
                push_user_block(&mut messages, result_block);
            }
        }
    }

    let mut body = json!({
        "model": provider.model_id,
        "max_tokens": request.max_tokens.unwrap_or(DEFAULT_MAX_TOKENS),
        "messages": messages,
        "stream": true,
    });

    if let Some(obj) = body.as_object_mut() {
        if !system_parts.is_empty() {
            obj.insert("system".to_string(), Value::String(system_parts.join("\n\n")));
        }
        if let Some(temp) = request.temperature.or(provider.temperature) {
            obj.insert("temperature".to_string(), json!(temp));
        }
        if !request.tools.is_empty() {
            let tools: Vec<Value> = request
                .tools
                .iter()
                .map(|t| {
                    json!({
                        "name": t.name,
                        "description": t.description,
                        "input_schema": t.parameters,
                    })
                })
                .collect();
            obj.insert("tools".to_string(), Value::Array(tools));
        }
    }

    body
}

enum AnthropicBlockKind {
    Text,
    Thinking,
    ToolUse { id: String },
}

fn flush_open_tool_blocks<F>(blocks: &mut BTreeMap<usize, AnthropicBlockKind>, emit: &mut F)
where
    F: FnMut(LlmStreamEvent),
{
    let remaining: Vec<usize> = blocks.keys().copied().collect();
    for idx in remaining {
        if let Some(AnthropicBlockKind::ToolUse { id }) = blocks.remove(&idx) {
            emit(LlmStreamEvent::ToolCallEnd { id });
        }
    }
}

/// Stream a chat completion request against an Anthropic Messages SSE endpoint.
pub async fn stream_chat<F>(
    client: &reqwest::Client,
    provider: &LlmProviderRecord,
    api_key: Option<&str>,
    request: &LlmChatRequest,
    cancel: CancellationToken,
    mut emit: F,
) -> Result<(), LlmError>
where
    F: FnMut(LlmStreamEvent) + Send,
{
    let endpoint = build_messages_url(&provider.base_url);
    let body = build_request_body(provider, request);

    let mut req_builder = client
        .post(&endpoint)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header(reqwest::header::ACCEPT, "text/event-stream")
        .header("anthropic-version", ANTHROPIC_VERSION)
        .json(&body);

    if let Some(key) = api_key.map(str::trim).filter(|k| !k.is_empty()) {
        req_builder = req_builder.header("x-api-key", key);
    }

    let response = tokio::select! {
        biased;
        _ = cancel.cancelled() => {
            emit(LlmStreamEvent::Done { stop_reason: "aborted".to_string() });
            return Ok(());
        }
        res = req_builder.send() => {
            res.map_err(|err| LlmError::Http(err.to_string()))?
        }
    };

    if !response.status().is_success() {
        let status = response.status();
        let err_body = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                emit(LlmStreamEvent::Done { stop_reason: "aborted".to_string() });
                return Ok(());
            }
            text = response.text() => text.unwrap_or_default()
        };
        return Err(LlmError::Http(extract_http_error_message(status, &err_body)));
    }

    let mut sse_stream = response.bytes_stream().eventsource();
    let mut blocks: BTreeMap<usize, AnthropicBlockKind> = BTreeMap::new();
    let mut tracked_input_tokens: u64 = 0;
    let mut stop_reason: Option<String> = None;

    loop {
        let next_event = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                emit(LlmStreamEvent::Done { stop_reason: "aborted".to_string() });
                return Ok(());
            }
            ev = sse_stream.next() => ev
        };

        let Some(event_res) = next_event else {
            flush_open_tool_blocks(&mut blocks, &mut emit);
            emit(LlmStreamEvent::Done {
                stop_reason: stop_reason.unwrap_or_else(|| "end_turn".to_string()),
            });
            return Ok(());
        };

        let event = event_res.map_err(|err| LlmError::StreamParse(err.to_string()))?;
        let data_raw = event.data.trim();
        if data_raw.is_empty() {
            continue;
        }

        let payload: Value = serde_json::from_str(data_raw).map_err(|err| {
            LlmError::StreamParse(format!("invalid Anthropic SSE JSON: {err}"))
        })?;

        let event_type = payload
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or(event.event.as_str());

        match event_type {
            "ping" => {}
            "message_start" => {
                if let Some(input_tokens) = payload
                    .get("message")
                    .and_then(|m| m.get("usage"))
                    .and_then(|u| u.get("input_tokens"))
                    .and_then(Value::as_u64)
                {
                    tracked_input_tokens = input_tokens;
                }
            }
            "content_block_start" => {
                let idx = payload
                    .get("index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                if let Some(block) = payload.get("content_block") {
                    match block.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            blocks.insert(idx, AnthropicBlockKind::Text);
                            if let Some(text) = block
                                .get("text")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                            {
                                emit(LlmStreamEvent::TextDelta {
                                    text: text.to_string(),
                                });
                            }
                        }
                        Some("thinking") => {
                            blocks.insert(idx, AnthropicBlockKind::Thinking);
                            if let Some(thinking) = block
                                .get("thinking")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                            {
                                emit(LlmStreamEvent::ReasoningDelta {
                                    text: thinking.to_string(),
                                });
                            }
                        }
                        Some("tool_use") => {
                            let id = block
                                .get("id")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let name = block
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            blocks.insert(idx, AnthropicBlockKind::ToolUse { id: id.clone() });
                            emit(LlmStreamEvent::ToolCallStart { id, name });
                        }
                        _ => {}
                    }
                }
            }
            "content_block_delta" => {
                let idx = payload
                    .get("index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                if let Some(delta) = payload.get("delta") {
                    match delta.get("type").and_then(Value::as_str) {
                        Some("text_delta") => {
                            if let Some(text) = delta
                                .get("text")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                            {
                                emit(LlmStreamEvent::TextDelta {
                                    text: text.to_string(),
                                });
                            }
                        }
                        Some("thinking_delta") => {
                            if let Some(thinking) = delta
                                .get("thinking")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                            {
                                emit(LlmStreamEvent::ReasoningDelta {
                                    text: thinking.to_string(),
                                });
                            }
                        }
                        Some("input_json_delta") => {
                            if let Some(partial) = delta
                                .get("partial_json")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                            {
                                if let Some(AnthropicBlockKind::ToolUse { id }) = blocks.get(&idx) {
                                    emit(LlmStreamEvent::ToolCallArgsDelta {
                                        id: id.clone(),
                                        args_delta: partial.to_string(),
                                    });
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            "content_block_stop" => {
                let idx = payload
                    .get("index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                if let Some(AnthropicBlockKind::ToolUse { id }) = blocks.remove(&idx) {
                    emit(LlmStreamEvent::ToolCallEnd { id });
                }
            }
            "message_delta" => {
                if let Some(reason) = payload
                    .get("delta")
                    .and_then(|d| d.get("stop_reason"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    stop_reason = Some(reason.to_string());
                }
                if let Some(usage) = payload.get("usage").filter(|u| u.is_object()) {
                    let input_tokens = usage
                        .get("input_tokens")
                        .and_then(Value::as_u64)
                        .unwrap_or(tracked_input_tokens);
                    let output_tokens = usage
                        .get("output_tokens")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    emit(LlmStreamEvent::Usage {
                        input_tokens,
                        output_tokens,
                    });
                }
            }
            "message_stop" => {
                flush_open_tool_blocks(&mut blocks, &mut emit);
                emit(LlmStreamEvent::Done {
                    stop_reason: stop_reason.unwrap_or_else(|| "end_turn".to_string()),
                });
                return Ok(());
            }
            "error" => {
                let message = payload
                    .get("error")
                    .filter(|v| !v.is_null())
                    .map(extract_stream_error_message)
                    .or_else(|| {
                        payload
                            .get("message")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                    })
                    .unwrap_or_else(|| "Anthropic stream error".to_string());
                emit(LlmStreamEvent::Error { message });
                return Ok(());
            }
            _ => {}
        }
    }
}
