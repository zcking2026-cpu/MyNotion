use serde::{Deserialize, Serialize};
use thiserror::Error;
use url::{Host, Url};

#[derive(Debug, Error)]
pub enum LlmError {
    #[error("provider not found: {0}")]
    ProviderNotFound(String),
    #[error("invalid provider configuration: {0}")]
    InvalidConfig(String),
    #[error("missing API key for provider '{0}'")]
    MissingApiKey(String),
    #[error("HTTP request error: {0}")]
    Http(String),
    #[error("stream parse error: {0}")]
    StreamParse(String),
    #[error("storage error: {0}")]
    Storage(String),
}

impl Serialize for LlmError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LlmProviderKind {
    OpenaiCompatible,
    Anthropic,
}

impl LlmProviderKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::OpenaiCompatible => "openai_compatible",
            Self::Anthropic => "anthropic",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, LlmError> {
        match raw.trim() {
            "openai_compatible" => Ok(Self::OpenaiCompatible),
            "anthropic" => Ok(Self::Anthropic),
            other => Err(LlmError::InvalidConfig(format!(
                "unsupported provider kind '{other}'"
            ))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SaveLlmProviderInput {
    pub id: Option<String>,
    pub name: String,
    pub kind: LlmProviderKind,
    pub base_url: String,
    pub model_id: String,
    pub context_window: Option<i64>,
    pub temperature: Option<f64>,
    /// `None` preserves existing stored secret when updating; `Some("")` clears it;
    /// `Some(non_empty)` stores/overwrites it in `SecretStore`.
    pub api_key: Option<String>,
    #[serde(default)]
    pub clear_api_key: bool,
    #[serde(default)]
    pub is_default: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmConnectionTestResult {
    pub ok: bool,
    pub message: String,
    pub latency_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LlmMessageRole {
    System,
    User,
    Assistant,
    Tool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LlmMessage {
    pub role: LlmMessageRole,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub tool_calls: Vec<LlmToolCall>,
    #[serde(default)]
    pub tool_call_id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub is_error: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LlmToolDefinition {
    pub name: String,
    pub description: String,
    pub parameters: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LlmChatRequest {
    pub provider_id: String,
    #[serde(default)]
    pub stream_id: Option<String>,
    #[serde(default)]
    pub system: Option<String>,
    pub messages: Vec<LlmMessage>,
    #[serde(default)]
    pub tools: Vec<LlmToolDefinition>,
    #[serde(default)]
    pub max_tokens: Option<u32>,
    #[serde(default)]
    pub temperature: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum LlmStreamEvent {
    TextDelta { text: String },
    ReasoningDelta { text: String },
    ToolCallStart { id: String, name: String },
    ToolCallArgsDelta { id: String, args_delta: String },
    ToolCallEnd { id: String },
    Usage { input_tokens: u64, output_tokens: u64 },
    Done { stop_reason: String },
    Error { message: String },
}

/// Validate that a provider base URL uses `http:` or `https:` and has a host.
pub fn validate_base_url(raw: &str) -> Result<Url, LlmError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(LlmError::InvalidConfig(
            "base URL must not be empty".to_string(),
        ));
    }
    let parsed = Url::parse(trimmed)
        .map_err(|err| LlmError::InvalidConfig(format!("invalid base URL: {err}")))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(LlmError::InvalidConfig(format!(
            "unsupported URL scheme '{}': only http and https are allowed",
            parsed.scheme()
        )));
    }
    if parsed.host_str().is_none_or(str::is_empty) {
        return Err(LlmError::InvalidConfig(
            "base URL must include a host".to_string(),
        ));
    }
    Ok(parsed)
}

/// Return true if `url` targets a local loopback host (e.g. Ollama/LM Studio or local test mock).
pub fn is_loopback_url(url: &Url) -> bool {
    match url.host() {
        Some(Host::Ipv4(v4)) => v4.is_loopback(),
        Some(Host::Ipv6(v6)) => v6.is_loopback(),
        Some(Host::Domain(domain)) => {
            let clean = domain.trim_end_matches('.').to_ascii_lowercase();
            clean == "localhost" || clean.ends_with(".localhost")
        }
        None => false,
    }
}

/// Extract a concise human-readable error message from a provider HTTP error body.
pub fn extract_http_error_message(status: reqwest::StatusCode, body: &str) -> String {
    let trimmed = body.trim();
    if let Ok(json) = serde_json::from_str::<serde_json::Value>(trimmed) {
        if let Some(msg) = json
            .get("error")
            .and_then(|e| e.get("message").or(Some(e)))
            .and_then(|v| v.as_str())
            .or_else(|| json.get("message").and_then(|v| v.as_str()))
            .or_else(|| json.get("detail").and_then(|v| v.as_str()))
        {
            if !msg.trim().is_empty() {
                return format!("HTTP {}: {}", status.as_u16(), msg.trim());
            }
        }
    }
    if trimmed.is_empty() {
        format!("HTTP {}", status.as_u16())
    } else {
        let preview: String = trimmed.chars().take(240).collect();
        format!("HTTP {}: {}", status.as_u16(), preview)
    }
}

/// Extract a descriptive error message from a non-null JSON stream error payload.
pub fn extract_stream_error_message(err_val: &serde_json::Value) -> String {
    if let Some(msg) = err_val
        .get("message")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return msg.to_string();
    }
    if let Some(raw) = err_val
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return raw.to_string();
    }
    err_val.to_string()
}
