use crate::index::LlmProviderRecord;
use crate::llm::types::{
    extract_http_error_message, LlmChatRequest, LlmError, LlmMessageRole, LlmStreamEvent,
};
use eventsource_stream::Eventsource;
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use tokio_util::sync::CancellationToken;

/// Build the OpenAI-compatible `/chat/completions` endpoint URL from `base_url`.
pub fn build_chat_completions_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.ends_with("/chat/completions") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/chat/completions")
    }
}

/// Build the OpenAI-compatible `/models` endpoint URL from `base_url`.
pub fn build_models_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if let Some(root) = trimmed.strip_suffix("/chat/completions") {
        format!("{root}/models")
    } else {
        format!("{trimmed}/models")
    }
}

/// Convert a normalized `LlmChatRequest` into an OpenAI-compatible JSON payload.
pub fn build_request_body(provider: &LlmProviderRecord, request: &LlmChatRequest) -> Value {
    let mut messages = Vec::new();
    if let Some(system) = request
        .system
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        messages.push(json!({
            "role": "system",
            "content": system,
        }));
    }

    for msg in &request.messages {
        match msg.role {
            LlmMessageRole::System => {
                messages.push(json!({
                    "role": "system",
                    "content": msg.content,
                }));
            }
            LlmMessageRole::User => {
                messages.push(json!({
                    "role": "user",
                    "content": msg.content,
                }));
            }
            LlmMessageRole::Assistant => {
                if msg.tool_calls.is_empty() {
                    messages.push(json!({
                        "role": "assistant",
                        "content": msg.content,
                    }));
                } else {
                    let tool_calls: Vec<Value> = msg
                        .tool_calls
                        .iter()
                        .map(|tc| {
                            json!({
                                "id": tc.id,
                                "type": "function",
                                "function": {
                                    "name": tc.name,
                                    "arguments": tc.arguments,
                                }
                            })
                        })
                        .collect();
                    let content_val = if msg.content.is_empty() {
                        Value::Null
                    } else {
                        Value::String(msg.content.clone())
                    };
                    messages.push(json!({
                        "role": "assistant",
                        "content": content_val,
                        "tool_calls": tool_calls,
                    }));
                }
            }
            LlmMessageRole::Tool => {
                let mut item = json!({
                    "role": "tool",
                    "tool_call_id": msg.tool_call_id.as_deref().unwrap_or(""),
                    "content": msg.content,
                });
                if let Some(name) = msg.name.as_deref().filter(|s| !s.is_empty()) {
                    if let Some(obj) = item.as_object_mut() {
                        obj.insert("name".to_string(), Value::String(name.to_string()));
                    }
                }
                messages.push(item);
            }
        }
    }

    let mut body = json!({
        "model": provider.model_id,
        "messages": messages,
        "stream": true,
    });

    if let Some(obj) = body.as_object_mut() {
        if let Some(temp) = request.temperature.or(provider.temperature) {
            obj.insert("temperature".to_string(), json!(temp));
        }
        if let Some(max_tokens) = request.max_tokens {
            obj.insert("max_tokens".to_string(), json!(max_tokens));
        }
        if !request.tools.is_empty() {
            let tools: Vec<Value> = request
                .tools
                .iter()
                .map(|t| {
                    json!({
                        "type": "function",
                        "function": {
                            "name": t.name,
                            "description": t.description,
                            "parameters": t.parameters,
                        }
                    })
                })
                .collect();
            obj.insert("tools".to_string(), Value::Array(tools));
        }
    }

    body
}

#[derive(Default)]
struct ToolCallAccum {
    id: Option<String>,
    name: Option<String>,
    started: bool,
    ended: bool,
    pending_args: String,
}

fn flush_open_tool_calls<F>(tool_calls: &mut BTreeMap<usize, ToolCallAccum>, emit: &mut F)
where
    F: FnMut(LlmStreamEvent),
{
    for (idx, tc) in tool_calls.iter_mut() {
        if tc.ended {
            continue;
        }
        if !tc.started && (tc.id.is_some() || tc.name.is_some() || !tc.pending_args.is_empty()) {
            let id = tc.id.clone().unwrap_or_else(|| format!("call_{idx}"));
            let name = tc.name.clone().unwrap_or_else(|| "tool".to_string());
            tc.id = Some(id.clone());
            tc.name = Some(name.clone());
            tc.started = true;
            emit(LlmStreamEvent::ToolCallStart {
                id: id.clone(),
                name,
            });
            if !tc.pending_args.is_empty() {
                let args = std::mem::take(&mut tc.pending_args);
                emit(LlmStreamEvent::ToolCallArgsDelta {
                    id,
                    args_delta: args,
                });
            }
        }
        if tc.started {
            if let Some(id) = tc.id.as_ref() {
                emit(LlmStreamEvent::ToolCallEnd { id: id.clone() });
            }
            tc.ended = true;
        }
    }
}

/// Stream a chat completion request against an OpenAI-compatible SSE endpoint.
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
    let endpoint = build_chat_completions_url(&provider.base_url);
    let body = build_request_body(provider, request);

    let mut req_builder = client
        .post(&endpoint)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header(reqwest::header::ACCEPT, "text/event-stream")
        .json(&body);

    if let Some(key) = api_key.map(str::trim).filter(|k| !k.is_empty()) {
        req_builder = req_builder.bearer_auth(key);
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
    let mut tool_calls: BTreeMap<usize, ToolCallAccum> = BTreeMap::new();
    let mut last_finish_reason: Option<String> = None;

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
            flush_open_tool_calls(&mut tool_calls, &mut emit);
            emit(LlmStreamEvent::Done {
                stop_reason: last_finish_reason.unwrap_or_else(|| "stop".to_string()),
            });
            return Ok(());
        };

        let event = event_res.map_err(|err| LlmError::StreamParse(err.to_string()))?;
        let data = event.data.trim();
        if data.is_empty() {
            continue;
        }
        if data == "[DONE]" {
            flush_open_tool_calls(&mut tool_calls, &mut emit);
            emit(LlmStreamEvent::Done {
                stop_reason: last_finish_reason.unwrap_or_else(|| "stop".to_string()),
            });
            return Ok(());
        }

        let payload: Value = serde_json::from_str(data)
            .map_err(|err| LlmError::StreamParse(format!("invalid OpenAI SSE JSON: {err}")))?;

        if let Some(err_val) = payload.get("error") {
            let message = err_val
                .get("message")
                .and_then(Value::as_str)
                .or_else(|| err_val.as_str())
                .unwrap_or("upstream stream error")
                .to_string();
            emit(LlmStreamEvent::Error { message });
            return Ok(());
        }

        if let Some(choices) = payload.get("choices").and_then(Value::as_array) {
            if let Some(choice) = choices.first() {
                if let Some(delta) = choice.get("delta") {
                    if let Some(reasoning) = delta
                        .get("reasoning_content")
                        .and_then(Value::as_str)
                        .or_else(|| delta.get("reasoning").and_then(Value::as_str))
                    {
                        if !reasoning.is_empty() {
                            emit(LlmStreamEvent::ReasoningDelta {
                                text: reasoning.to_string(),
                            });
                        }
                    }

                    if let Some(content) = delta.get("content").and_then(Value::as_str) {
                        if !content.is_empty() {
                            emit(LlmStreamEvent::TextDelta {
                                text: content.to_string(),
                            });
                        }
                    }

                    if let Some(tc_deltas) = delta.get("tool_calls").and_then(Value::as_array) {
                        for tc_val in tc_deltas {
                            let idx = tc_val
                                .get("index")
                                .and_then(Value::as_u64)
                                .unwrap_or(0) as usize;
                            let entry = tool_calls.entry(idx).or_default();

                            if let Some(id) = tc_val
                                .get("id")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                            {
                                entry.id = Some(id.to_string());
                            }

                            if let Some(func) = tc_val.get("function") {
                                if let Some(name) = func
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .filter(|s| !s.is_empty())
                                {
                                    entry.name = Some(name.to_string());
                                }
                                if !entry.started {
                                    if let (Some(id), Some(name)) =
                                        (entry.id.clone(), entry.name.clone())
                                    {
                                        entry.started = true;
                                        emit(LlmStreamEvent::ToolCallStart {
                                            id: id.clone(),
                                            name,
                                        });
                                        if !entry.pending_args.is_empty() {
                                            let pending = std::mem::take(&mut entry.pending_args);
                                            emit(LlmStreamEvent::ToolCallArgsDelta {
                                                id,
                                                args_delta: pending,
                                            });
                                        }
                                    }
                                }
                                if let Some(args_delta) =
                                    func.get("arguments").and_then(Value::as_str)
                                {
                                    if !args_delta.is_empty() {
                                        if entry.started {
                                            if let Some(id) = entry.id.as_ref() {
                                                emit(LlmStreamEvent::ToolCallArgsDelta {
                                                    id: id.clone(),
                                                    args_delta: args_delta.to_string(),
                                                });
                                            }
                                        } else {
                                            entry.pending_args.push_str(args_delta);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                if let Some(finish) = choice
                    .get("finish_reason")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    last_finish_reason = Some(finish.to_string());
                    flush_open_tool_calls(&mut tool_calls, &mut emit);
                }
            }
        }

        if let Some(usage) = payload.get("usage").filter(|u| u.is_object()) {
            let input_tokens = usage
                .get("prompt_tokens")
                .or_else(|| usage.get("input_tokens"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let output_tokens = usage
                .get("completion_tokens")
                .or_else(|| usage.get("output_tokens"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            emit(LlmStreamEvent::Usage {
                input_tokens,
                output_tokens,
            });
        }
    }
}
