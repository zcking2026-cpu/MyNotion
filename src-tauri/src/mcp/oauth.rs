use crate::mcp::types::{McpError, StoredOAuthToken};
use crate::secrets::SecretStore;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rand::Rng as _;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::Mutex as AsyncMutex;
use url::Url;

const CALLBACK_TIMEOUT: Duration = Duration::from_secs(180);
const REFRESH_SKEW_MS: i64 = 30_000;

pub type BrowserOpener =
    Arc<dyn Fn(&str) -> Pin<Box<dyn Future<Output = Result<(), McpError>> + Send>> + Send + Sync>;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WwwAuthenticateChallenge {
    pub resource_metadata: Option<String>,
    pub scope: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct ProtectedResourceMetadata {
    #[serde(default)]
    resource: Option<String>,
    #[serde(default)]
    authorization_servers: Vec<String>,
    #[serde(default)]
    scopes_supported: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
struct AuthorizationServerMetadata {
    #[allow(dead_code)]
    #[serde(default)]
    issuer: Option<String>,
    authorization_endpoint: String,
    token_endpoint: String,
    #[serde(default)]
    registration_endpoint: Option<String>,
    #[serde(default)]
    scopes_supported: Option<Vec<String>>,
    #[serde(default)]
    code_challenge_methods_supported: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
struct DynamicRegistrationResponse {
    client_id: String,
    #[serde(default)]
    client_secret: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct OAuthTokenResponse {
    access_token: String,
    #[serde(default)]
    token_type: Option<String>,
    #[serde(default)]
    expires_in: Option<i64>,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    scope: Option<String>,
}

#[derive(Clone)]
pub struct OAuthClient {
    secrets: SecretStore,
    http_client: reqwest::Client,
    refresh_lock: Arc<AsyncMutex<()>>,
}

impl OAuthClient {
    pub fn new(secrets: SecretStore, http_client: reqwest::Client) -> Self {
        Self {
            secrets,
            http_client,
            refresh_lock: Arc::new(AsyncMutex::new(())),
        }
    }

    pub fn oauth_secret_key(server_id: &str) -> String {
        format!("mcp_oauth:{server_id}")
    }

    pub fn has_token(&self, server_id: &str) -> bool {
        self.load_token(server_id).ok().flatten().is_some()
    }

    fn load_token(&self, server_id: &str) -> Result<Option<StoredOAuthToken>, McpError> {
        let key = Self::oauth_secret_key(server_id);
        let Some(raw) = self
            .secrets
            .get_secret(&key)
            .map_err(|e| McpError::Secret(e.to_string()))?
        else {
            return Ok(None);
        };
        let parsed: StoredOAuthToken = serde_json::from_str(&raw)
            .map_err(|e| McpError::OAuth(format!("corrupt stored OAuth token: {e}")))?;
        Ok(Some(parsed))
    }

    fn save_token(&self, server_id: &str, token: &StoredOAuthToken) -> Result<(), McpError> {
        let key = Self::oauth_secret_key(server_id);
        let json = serde_json::to_string(token)
            .map_err(|e| McpError::OAuth(format!("failed to serialize OAuth token: {e}")))?;
        self.secrets
            .set_secret(&key, &json)
            .map_err(|e| McpError::Secret(e.to_string()))
    }

    /// Execute full OAuth 2.1 authorization code + PKCE S256 flow via ephemeral
    /// loopback callback server (`127.0.0.1:0`), storing tokens in `SecretStore`.
    pub async fn run_oauth_login(
        &self,
        server_id: &str,
        resource_url: &str,
        manual_client_id: Option<&str>,
        www_authenticate: Option<&str>,
        open_browser: BrowserOpener,
    ) -> Result<StoredOAuthToken, McpError> {
        let parsed_resource = Url::parse(resource_url)
            .map_err(|e| McpError::InvalidConfig(format!("invalid MCP server URL: {e}")))?;

        let mut challenge = www_authenticate
            .map(parse_www_authenticate)
            .unwrap_or_default();

        // If caller didn't pass a WWW-Authenticate header, probe the resource URL once to check
        // for a `401` + RFC 9728 `resource_metadata` hint.
        if challenge.resource_metadata.is_none() {
            if let Ok(resp) = self
                .http_client
                .get(parsed_resource.clone())
                .header("Accept", "application/json, text/event-stream")
                .send()
                .await
            {
                if resp.status() == reqwest::StatusCode::UNAUTHORIZED {
                    if let Some(hdr) = resp
                        .headers()
                        .get(reqwest::header::WWW_AUTHENTICATE)
                        .and_then(|v| v.to_str().ok())
                    {
                        let probed = parse_www_authenticate(hdr);
                        if probed.resource_metadata.is_some() {
                            challenge.resource_metadata = probed.resource_metadata;
                        }
                        if challenge.scope.is_none() {
                            challenge.scope = probed.scope;
                        }
                    }
                }
            }
        }

        let pr_meta = self
            .discover_protected_resource_metadata(&parsed_resource, challenge.resource_metadata.as_deref())
            .await?;

        let issuer = pr_meta
            .as_ref()
            .and_then(|m| m.authorization_servers.first().cloned())
            .unwrap_or_else(|| origin_string(&parsed_resource));

        let as_meta = self.discover_authorization_server_metadata(&issuer).await?;

        if let Some(ref methods) = as_meta.code_challenge_methods_supported {
            if !methods.iter().any(|m| m.eq_ignore_ascii_case("S256")) {
                return Err(McpError::OAuth(
                    "authorization server does not advertise PKCE S256 support".into(),
                ));
            }
        }

        // Bind ephemeral loopback listener first so redirect_uri port is known for RFC 7591 registration.
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| McpError::OAuth(format!("failed to bind OAuth loopback listener: {e}")))?;
        let port = listener
            .local_addr()
            .map_err(|e| McpError::OAuth(format!("failed to inspect loopback port: {e}")))?
            .port();
        let redirect_uri = format!("http://127.0.0.1:{port}/callback");

        let (client_id, client_secret) = match manual_client_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(cid) => (cid.to_string(), None),
            None => {
                let reg_endpoint = as_meta.registration_endpoint.as_deref().ok_or_else(|| {
                    McpError::OAuth(
                        "authorization server lacks RFC 7591 registration_endpoint; configure an OAuth Client ID manually".into(),
                    )
                })?;
                self.dynamic_client_register(reg_endpoint, &redirect_uri)
                    .await?
            }
        };

        let code_verifier = generate_random_token(32);
        let code_challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(code_verifier.as_bytes()));
        let state = generate_random_token(24);

        let scope_str = challenge
            .scope
            .or_else(|| {
                pr_meta
                    .as_ref()
                    .and_then(|m| m.scopes_supported.as_ref())
                    .or(as_meta.scopes_supported.as_ref())
                    .map(|s| s.join(" "))
            })
            .filter(|s| !s.trim().is_empty());

        let canonical_resource = pr_meta
            .as_ref()
            .and_then(|m| m.resource.clone())
            .unwrap_or_else(|| resource_url.to_string());

        let mut auth_url = Url::parse(&as_meta.authorization_endpoint).map_err(|e| {
            McpError::OAuth(format!("invalid authorization_endpoint URL: {e}"))
        })?;
        {
            let mut pairs = auth_url.query_pairs_mut();
            pairs.append_pair("response_type", "code");
            pairs.append_pair("client_id", &client_id);
            pairs.append_pair("redirect_uri", &redirect_uri);
            pairs.append_pair("code_challenge", &code_challenge);
            pairs.append_pair("code_challenge_method", "S256");
            pairs.append_pair("state", &state);
            pairs.append_pair("resource", &canonical_resource);
            if let Some(ref sc) = scope_str {
                pairs.append_pair("scope", sc);
            }
        }

        open_browser(auth_url.as_str()).await?;

        let code = wait_for_loopback_callback(listener, &state).await?;

        let token_resp = self
            .exchange_authorization_code(
                &as_meta.token_endpoint,
                &code,
                &redirect_uri,
                &client_id,
                client_secret.as_deref(),
                &code_verifier,
                Some(&canonical_resource),
            )
            .await?;

        let stored = build_stored_token(
            token_resp,
            client_id,
            client_secret,
            as_meta.token_endpoint,
            Some(canonical_resource),
        );
        self.save_token(server_id, &stored)?;
        Ok(stored)
    }

    /// Return a valid OAuth access token for `server_id`, automatically performing
    /// refresh-token rotation when expired, near expiry, or when `force_refresh` is true.
    pub async fn get_valid_access_token(
        &self,
        server_id: &str,
        force_refresh: bool,
    ) -> Result<Option<String>, McpError> {
        let _guard = self.refresh_lock.lock().await;
        let Some(existing) = self.load_token(server_id)? else {
            return Ok(None);
        };

        let needs_refresh = force_refresh
            || existing
                .expires_at_ms
                .is_some_and(|exp| now_ms() + REFRESH_SKEW_MS >= exp);

        if !needs_refresh {
            return Ok(Some(existing.access_token));
        }

        let Some(ref refresh_tok) = existing.refresh_token else {
            let expired = existing
                .expires_at_ms
                .is_some_and(|exp| now_ms() >= exp);
            if force_refresh || expired {
                return Err(McpError::AuthRequired {
                    server_id: server_id.to_string(),
                    resource_metadata_url: None,
                    www_authenticate: None,
                });
            }
            return Ok(Some(existing.access_token));
        };

        let mut form: Vec<(&str, &str)> = vec![
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_tok.as_str()),
            ("client_id", existing.client_id.as_str()),
        ];
        if let Some(ref sec) = existing.client_secret {
            form.push(("client_secret", sec.as_str()));
        }
        if let Some(ref res) = existing.resource {
            form.push(("resource", res.as_str()));
        }

        let form_body = encode_form_urlencoded(&form);
        let resp = self
            .http_client
            .post(&existing.token_endpoint)
            .header(
                reqwest::header::CONTENT_TYPE,
                "application/x-www-form-urlencoded",
            )
            .body(form_body)
            .send()
            .await
            .map_err(|e| McpError::OAuth(format!("OAuth refresh request failed: {e}")))?;

        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            if status == reqwest::StatusCode::BAD_REQUEST
                || status == reqwest::StatusCode::UNAUTHORIZED
            {
                return Err(McpError::AuthRequired {
                    server_id: server_id.to_string(),
                    resource_metadata_url: None,
                    www_authenticate: Some(text),
                });
            }
            return Err(McpError::OAuth(format!(
                "OAuth token refresh returned HTTP {}: {text}",
                status.as_u16()
            )));
        }

        let parsed: OAuthTokenResponse = resp
            .json()
            .await
            .map_err(|e| McpError::OAuth(format!("invalid OAuth refresh response JSON: {e}")))?;

        let updated = StoredOAuthToken {
            access_token: parsed.access_token,
            refresh_token: parsed.refresh_token.or(existing.refresh_token),
            token_type: parsed.token_type.unwrap_or(existing.token_type),
            expires_at_ms: parsed
                .expires_in
                .map(|sec| now_ms().saturating_add(sec.saturating_mul(1000))),
            scope: parsed.scope.or(existing.scope),
            client_id: existing.client_id,
            client_secret: existing.client_secret,
            token_endpoint: existing.token_endpoint,
            resource: existing.resource,
        };
        self.save_token(server_id, &updated)?;
        Ok(Some(updated.access_token))
    }

    pub fn logout(&self, server_id: &str) -> Result<(), McpError> {
        self.secrets
            .delete_secret(&Self::oauth_secret_key(server_id))
            .map_err(|e| McpError::Secret(e.to_string()))
    }

    async fn discover_protected_resource_metadata(
        &self,
        resource_url: &Url,
        explicit_metadata_url: Option<&str>,
    ) -> Result<Option<ProtectedResourceMetadata>, McpError> {
        let mut candidates = Vec::new();
        if let Some(explicit) = explicit_metadata_url {
            if !explicit.trim().is_empty() {
                candidates.push(explicit.trim().to_string());
            }
        }

        let origin = origin_string(resource_url);
        let path = resource_url.path().trim_matches('/');
        if !path.is_empty() {
            candidates.push(format!("{origin}/.well-known/oauth-protected-resource/{path}"));
        }
        candidates.push(format!("{origin}/.well-known/oauth-protected-resource"));

        for candidate in candidates {
            let Ok(resp) = self.http_client.get(&candidate).send().await else {
                continue;
            };
            if resp.status().is_success() {
                if let Ok(meta) = resp.json::<ProtectedResourceMetadata>().await {
                    return Ok(Some(meta));
                }
            }
        }
        Ok(None)
    }

    async fn discover_authorization_server_metadata(
        &self,
        issuer: &str,
    ) -> Result<AuthorizationServerMetadata, McpError> {
        let parsed = Url::parse(issuer).map_err(|e| {
            McpError::OAuth(format!("invalid authorization server issuer '{issuer}': {e}"))
        })?;
        let origin = origin_string(&parsed);
        let path = parsed.path().trim_end_matches('/');

        let mut candidates = Vec::new();
        if path.is_empty() {
            candidates.push(format!("{origin}/.well-known/oauth-authorization-server"));
            candidates.push(format!("{origin}/.well-known/openid-configuration"));
        } else {
            candidates.push(format!(
                "{origin}/.well-known/oauth-authorization-server{path}"
            ));
            candidates.push(format!("{origin}/.well-known/openid-configuration{path}"));
            candidates.push(format!("{origin}{path}/.well-known/openid-configuration"));
        }

        for candidate in &candidates {
            let Ok(resp) = self.http_client.get(candidate).send().await else {
                continue;
            };
            if resp.status().is_success() {
                if let Ok(meta) = resp.json::<AuthorizationServerMetadata>().await {
                    return Ok(meta);
                }
            }
        }

        Err(McpError::OAuth(format!(
            "failed to discover OAuth authorization server metadata from issuer '{issuer}'"
        )))
    }

    async fn dynamic_client_register(
        &self,
        registration_endpoint: &str,
        redirect_uri: &str,
    ) -> Result<(String, Option<String>), McpError> {
        let body = serde_json::json!({
            "client_name": "MyNotion",
            "redirect_uris": [redirect_uri],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none"
        });
        let resp = self
            .http_client
            .post(registration_endpoint)
            .json(&body)
            .send()
            .await
            .map_err(|e| McpError::OAuth(format!("RFC 7591 client registration failed: {e}")))?;

        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(McpError::OAuth(format!(
                "RFC 7591 registration returned HTTP {}: {text}",
                status.as_u16()
            )));
        }

        let reg: DynamicRegistrationResponse = resp.json().await.map_err(|e| {
            McpError::OAuth(format!("invalid RFC 7591 registration response: {e}"))
        })?;
        Ok((reg.client_id, reg.client_secret))
    }

    #[allow(clippy::too_many_arguments)]
    async fn exchange_authorization_code(
        &self,
        token_endpoint: &str,
        code: &str,
        redirect_uri: &str,
        client_id: &str,
        client_secret: Option<&str>,
        code_verifier: &str,
        resource: Option<&str>,
    ) -> Result<OAuthTokenResponse, McpError> {
        let mut form: Vec<(&str, &str)> = vec![
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", redirect_uri),
            ("client_id", client_id),
            ("code_verifier", code_verifier),
        ];
        if let Some(sec) = client_secret {
            form.push(("client_secret", sec));
        }
        if let Some(res) = resource {
            form.push(("resource", res));
        }

        let form_body = encode_form_urlencoded(&form);
        let resp = self
            .http_client
            .post(token_endpoint)
            .header(
                reqwest::header::CONTENT_TYPE,
                "application/x-www-form-urlencoded",
            )
            .body(form_body)
            .send()
            .await
            .map_err(|e| McpError::OAuth(format!("OAuth token exchange failed: {e}")))?;

        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(McpError::OAuth(format!(
                "OAuth token exchange returned HTTP {}: {text}",
                status.as_u16()
            )));
        }

        resp.json::<OAuthTokenResponse>()
            .await
            .map_err(|e| McpError::OAuth(format!("invalid OAuth token response JSON: {e}")))
    }
}

/// Parse `WWW-Authenticate` header parameters such as `resource_metadata="..."` and `scope="..."`.
pub fn parse_www_authenticate(header_value: &str) -> WwwAuthenticateChallenge {
    let mut challenge = WwwAuthenticateChallenge::default();
    let trimmed = header_value.trim();
    let rest = if trimmed.len() >= 6 && trimmed[..6].eq_ignore_ascii_case("bearer") {
        trimmed[6..].trim()
    } else {
        trimmed
    };

    let mut chars = rest.char_indices().peekable();
    while let Some((_, ch)) = chars.peek().copied() {
        if ch == ',' || ch.is_whitespace() {
            chars.next();
            continue;
        }
        let key_start = chars.peek().map(|(i, _)| *i).unwrap_or(0);
        let mut key_end = key_start;
        while let Some((i, c)) = chars.peek().copied() {
            if c == '=' || c == ',' || c.is_whitespace() {
                break;
            }
            key_end = i + c.len_utf8();
            chars.next();
        }
        let key = rest[key_start..key_end].trim().to_ascii_lowercase();

        // Skip whitespace before '='
        while let Some((_, c)) = chars.peek().copied() {
            if c.is_whitespace() {
                chars.next();
            } else {
                break;
            }
        }
        if chars.peek().map(|(_, c)| *c) != Some('=') {
            while let Some((_, c)) = chars.peek().copied() {
                chars.next();
                if c == ',' {
                    break;
                }
            }
            continue;
        }
        chars.next(); // consume '='

        while let Some((_, c)) = chars.peek().copied() {
            if c.is_whitespace() {
                chars.next();
            } else {
                break;
            }
        }

        let value = if chars.peek().map(|(_, c)| *c) == Some('"') {
            chars.next(); // opening quote
            let mut buf = String::new();
            while let Some((_, c)) = chars.next() {
                if c == '\\' {
                    if let Some((_, esc)) = chars.next() {
                        buf.push(esc);
                    }
                } else if c == '"' {
                    break;
                } else {
                    buf.push(c);
                }
            }
            buf
        } else {
            let mut buf = String::new();
            while let Some((_, c)) = chars.peek().copied() {
                if c == ',' {
                    break;
                }
                buf.push(c);
                chars.next();
            }
            buf.trim().to_string()
        };

        if !value.is_empty() {
            match key.as_str() {
                "resource_metadata" => challenge.resource_metadata = Some(value),
                "scope" => challenge.scope = Some(value),
                _ => {}
            }
        }
    }

    challenge
}

fn encode_form_urlencoded(pairs: &[(&str, &str)]) -> String {
    let mut ser = url::form_urlencoded::Serializer::new(String::new());
    for (k, v) in pairs {
        ser.append_pair(k, v);
    }
    ser.finish()
}

fn origin_string(url: &Url) -> String {
    match url.port() {
        Some(port) => format!("{}://{}:{}", url.scheme(), url.host_str().unwrap_or(""), port),
        None => format!("{}://{}", url.scheme(), url.host_str().unwrap_or("")),
    }
}

fn generate_random_token(num_bytes: usize) -> String {
    let mut bytes = vec![0u8; num_bytes];
    rand::rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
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

fn build_stored_token(
    resp: OAuthTokenResponse,
    client_id: String,
    client_secret: Option<String>,
    token_endpoint: String,
    resource: Option<String>,
) -> StoredOAuthToken {
    StoredOAuthToken {
        access_token: resp.access_token,
        refresh_token: resp.refresh_token,
        token_type: resp.token_type.unwrap_or_else(|| "Bearer".to_string()),
        expires_at_ms: resp
            .expires_in
            .map(|sec| now_ms().saturating_add(sec.saturating_mul(1000))),
        scope: resp.scope,
        client_id,
        client_secret,
        token_endpoint,
        resource,
    }
}

async fn wait_for_loopback_callback(
    listener: TcpListener,
    expected_state: &str,
) -> Result<String, McpError> {
    let accept_loop = async {
        loop {
            let (mut stream, _) = listener
                .accept()
                .await
                .map_err(|e| McpError::OAuth(format!("loopback accept failed: {e}")))?;

            let mut reader = BufReader::new(&mut stream);
            let mut request_line = String::new();
            if reader.read_line(&mut request_line).await.unwrap_or(0) == 0 {
                continue;
            }
            // Drain remaining request headers cleanly
            loop {
                let mut line = String::new();
                match reader.read_line(&mut line).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) if line.trim().is_empty() => break,
                    Ok(_) => {}
                }
            }

            let target = request_line
                .split_whitespace()
                .nth(1)
                .unwrap_or("/");
            let Ok(parsed) = Url::parse(&format!("http://127.0.0.1{target}")) else {
                let _ = write_http_html(
                    &mut stream,
                    "400 Bad Request",
                    "Invalid OAuth callback URL.",
                )
                .await;
                continue;
            };

            if parsed.path() != "/callback" {
                let _ = write_http_html(&mut stream, "404 Not Found", "Not Found").await;
                continue;
            }

            let params: HashMap<String, String> = parsed
                .query_pairs()
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect();

            if let Some(err_code) = params.get("error") {
                let desc = params
                    .get("error_description")
                    .map(String::as_str)
                    .unwrap_or("");
                let _ = write_http_html(
                    &mut stream,
                    "400 Bad Request",
                    "Authorization failed. You may close this tab.",
                )
                .await;
                return Err(McpError::OAuth(format!(
                    "OAuth authorization error '{err_code}': {desc}"
                )));
            }

            let Some(received_state) = params.get("state") else {
                let _ = write_http_html(
                    &mut stream,
                    "400 Bad Request",
                    "Missing OAuth state parameter.",
                )
                .await;
                return Err(McpError::OAuth("missing OAuth state parameter".into()));
            };
            if received_state != expected_state {
                let _ = write_http_html(
                    &mut stream,
                    "400 Bad Request",
                    "OAuth state verification failed.",
                )
                .await;
                return Err(McpError::OAuth("OAuth state verification failed".into()));
            }

            let Some(code) = params.get("code").filter(|c| !c.is_empty()) else {
                let _ = write_http_html(
                    &mut stream,
                    "400 Bad Request",
                    "Missing OAuth authorization code.",
                )
                .await;
                return Err(McpError::OAuth("missing OAuth authorization code".into()));
            };

            let _ = write_http_html(
                &mut stream,
                "200 OK",
                "MyNotion authorization succeeded. You can close this browser tab and return to MyNotion.",
            )
            .await;
            return Ok(code.clone());
        }
    };

    tokio::time::timeout(CALLBACK_TIMEOUT, accept_loop)
        .await
        .map_err(|_| McpError::Timeout("timed out waiting for OAuth browser callback".into()))?
}

async fn write_http_html(
    stream: &mut tokio::net::TcpStream,
    status: &str,
    message: &str,
) -> std::io::Result<()> {
    let body = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>MyNotion OAuth</title></head><body style=\"font-family:sans-serif;padding:2rem;\"><h2>MyNotion</h2><p>{message}</p></body></html>"
    );
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    stream.write_all(resp.as_bytes()).await?;
    stream.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::collections::BTreeMap;
    use std::sync::Mutex;
    use tokio::io::AsyncReadExt;

    async fn read_http_req(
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

    fn parse_form(body: &[u8]) -> HashMap<String, String> {
        url::form_urlencoded::parse(body)
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect()
    }

    #[test]
    fn test_parse_www_authenticate_extracts_resource_metadata_and_scope() {
        let hdr = r#"Bearer realm="mcp", resource_metadata="https://rs.example/.well-known/oauth-protected-resource", scope="mcp:read mcp:write""#;
        let parsed = parse_www_authenticate(hdr);
        assert_eq!(
            parsed.resource_metadata.as_deref(),
            Some("https://rs.example/.well-known/oauth-protected-resource")
        );
        assert_eq!(parsed.scope.as_deref(), Some("mcp:read mcp:write"));
    }

    #[tokio::test]
    async fn test_oauth21_discovery_pkce_loopback_and_refresh() {
        let tmp = tempfile::tempdir().unwrap();
        let secrets = SecretStore::new_file_only(tmp.path().join("secrets.json"));
        let client = reqwest::Client::new();
        let oauth = OAuthClient::new(secrets.clone(), client.clone());

        let auth_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let auth_port = auth_listener.local_addr().unwrap().port();
        let rs_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let rs_port = rs_listener.local_addr().unwrap().port();

        let captured_challenge = Arc::new(Mutex::new(Option::<String>::None));
        let captured_challenge_srv = captured_challenge.clone();

        // Mock Resource Server (RFC 9728)
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = rs_listener.accept().await {
                tokio::spawn(async move {
                    let Some((method, path, _headers, _body)) = read_http_req(&mut stream).await
                    else {
                        return;
                    };
                    if path == "/.well-known/oauth-protected-resource" && method == "GET" {
                        let body = json!({
                            "resource": format!("http://127.0.0.1:{rs_port}/mcp"),
                            "authorization_servers": [format!("http://127.0.0.1:{auth_port}")],
                            "scopes_supported": ["mcp:read", "mcp:write"]
                        })
                        .to_string();
                        let raw = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(raw.as_bytes()).await;
                    } else {
                        let www = format!(
                            "Bearer resource_metadata=\"http://127.0.0.1:{rs_port}/.well-known/oauth-protected-resource\", scope=\"mcp:read\""
                        );
                        let raw = format!(
                            "HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: {www}\r\nContent-Length: 0\r\n\r\n"
                        );
                        let _ = stream.write_all(raw.as_bytes()).await;
                    }
                });
            }
        });

        // Mock Auth Server (RFC 8414 + RFC 7591 + /token)
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = auth_listener.accept().await {
                let cap = captured_challenge_srv.clone();
                tokio::spawn(async move {
                    let Some((method, path, _headers, body)) = read_http_req(&mut stream).await
                    else {
                        return;
                    };
                    if method == "GET" && path == "/.well-known/oauth-authorization-server" {
                        let body = json!({
                            "issuer": format!("http://127.0.0.1:{auth_port}"),
                            "authorization_endpoint": format!("http://127.0.0.1:{auth_port}/authorize"),
                            "token_endpoint": format!("http://127.0.0.1:{auth_port}/token"),
                            "registration_endpoint": format!("http://127.0.0.1:{auth_port}/register"),
                            "code_challenge_methods_supported": ["S256"]
                        })
                        .to_string();
                        let raw = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(raw.as_bytes()).await;
                    } else if method == "POST" && path == "/register" {
                        let req_json: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                        assert!(req_json["redirect_uris"].as_array().is_some());
                        let body = json!({
                            "client_id": "dyn_client_123",
                            "token_endpoint_auth_method": "none"
                        })
                        .to_string();
                        let raw = format!(
                            "HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(raw.as_bytes()).await;
                    } else if method == "POST" && path == "/token" {
                        let form = parse_form(&body);
                        let grant_type = form.get("grant_type").map(String::as_str).unwrap_or("");
                        if grant_type == "authorization_code" {
                            assert_eq!(
                                form.get("client_id").map(String::as_str),
                                Some("dyn_client_123")
                            );
                            assert_eq!(
                                form.get("code").map(String::as_str),
                                Some("auth_code_xyz")
                            );
                            let verifier =
                                form.get("code_verifier").expect("code_verifier required");
                            let expected_challenge =
                                cap.lock().unwrap().clone().expect("challenge captured");
                            let computed =
                                URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
                            assert_eq!(computed, expected_challenge);

                            let resp = json!({
                                "access_token": "access_v1",
                                "refresh_token": "refresh_v1",
                                "token_type": "Bearer",
                                "expires_in": 1
                            })
                            .to_string();
                            let raw = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                                resp.len(),
                                resp
                            );
                            let _ = stream.write_all(raw.as_bytes()).await;
                        } else if grant_type == "refresh_token" {
                            assert_eq!(
                                form.get("refresh_token").map(String::as_str),
                                Some("refresh_v1")
                            );
                            assert_eq!(
                                form.get("client_id").map(String::as_str),
                                Some("dyn_client_123")
                            );
                            let resp = json!({
                                "access_token": "access_v2",
                                "refresh_token": "refresh_v2",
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
                        }
                    }
                });
            }
        });

        let captured_for_browser = captured_challenge.clone();
        let browser_client = client.clone();
        let opener: BrowserOpener = Arc::new(move |auth_url: &str| {
            let url_str = auth_url.to_string();
            let cap = captured_for_browser.clone();
            let http = browser_client.clone();
            Box::pin(async move {
                let parsed = Url::parse(&url_str).unwrap();
                let params: HashMap<String, String> = parsed
                    .query_pairs()
                    .map(|(k, v)| (k.into_owned(), v.into_owned()))
                    .collect();
                assert_eq!(
                    params.get("response_type").map(String::as_str),
                    Some("code")
                );
                assert_eq!(
                    params.get("code_challenge_method").map(String::as_str),
                    Some("S256")
                );
                assert_eq!(
                    params.get("client_id").map(String::as_str),
                    Some("dyn_client_123")
                );
                let challenge = params.get("code_challenge").unwrap().clone();
                *cap.lock().unwrap() = Some(challenge);

                let redirect_uri = params.get("redirect_uri").unwrap().clone();
                let state = params.get("state").unwrap().clone();
                tokio::spawn(async move {
                    let mut callback_url = Url::parse(&redirect_uri).unwrap();
                    callback_url
                        .query_pairs_mut()
                        .append_pair("code", "auth_code_xyz")
                        .append_pair("state", &state);
                    let _ = http.get(callback_url).send().await;
                });
                Ok(())
            })
        });

        let resource_url = format!("http://127.0.0.1:{rs_port}/mcp");
        let token = oauth
            .run_oauth_login("gh", &resource_url, None, None, opener)
            .await
            .unwrap();
        assert_eq!(token.access_token, "access_v1");
        assert_eq!(token.refresh_token.as_deref(), Some("refresh_v1"));
        assert!(oauth.has_token("gh"));

        // Verify automatic refresh on near-expiry / expiry (expires_in=1 triggers 30s refresh window)
        let refreshed_access = oauth
            .get_valid_access_token("gh", false)
            .await
            .unwrap()
            .expect("access token should be present");
        assert_eq!(refreshed_access, "access_v2");

        // Verify rotated refresh token persisted in SecretStore
        let stored_raw = secrets
            .get_secret(&OAuthClient::oauth_secret_key("gh"))
            .unwrap()
            .unwrap();
        let stored: StoredOAuthToken = serde_json::from_str(&stored_raw).unwrap();
        assert_eq!(stored.access_token, "access_v2");
        assert_eq!(stored.refresh_token.as_deref(), Some("refresh_v2"));
    }
}
