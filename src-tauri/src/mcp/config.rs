use crate::index::McpServerRecord;
use crate::mcp::types::{McpAuthType, McpError, McpTransportKind};
use crate::secrets::SecretStore;
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashSet};
use url::Url;

const SECRET_PREFIX: &str = "${secret:";
const MCP_SECRET_KEY_PREFIX: &str = "mcp:";

#[derive(Clone, PartialEq, Eq)]
pub struct ResolvedMcpServerConfig {
    pub record: McpServerRecord,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub headers: BTreeMap<String, String>,
}

impl std::fmt::Debug for ResolvedMcpServerConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ResolvedMcpServerConfig")
            .field("id", &self.record.id)
            .field("transport", &self.record.transport)
            .field("env_keys", &self.env.keys().collect::<Vec<_>>())
            .field("header_keys", &self.headers.keys().collect::<Vec<_>>())
            .finish()
    }
}

/// Returns true when a config key name should be treated as a sensitive secret
/// (`Authorization`, `*TOKEN*`, `*KEY*`, `*SECRET*`, `*PASSWORD*`, case-insensitive).
pub fn is_sensitive_key(key: &str) -> bool {
    let upper = key.trim().to_ascii_uppercase();
    upper == "AUTHORIZATION"
        || upper.contains("TOKEN")
        || upper.contains("KEY")
        || upper.contains("SECRET")
        || upper.contains("PASSWORD")
}

/// Extract all `${secret:<id>}` secret IDs referenced anywhere in `input`.
pub fn extract_secret_refs(input: &str) -> Vec<String> {
    let mut ids = Vec::new();
    let mut cursor = input;
    while let Some(start) = cursor.find(SECRET_PREFIX) {
        let after_prefix = &cursor[start + SECRET_PREFIX.len()..];
        if let Some(end) = after_prefix.find('}') {
            let id = after_prefix[..end].trim();
            if !id.is_empty() {
                ids.push(id.to_string());
            }
            cursor = &after_prefix[end + 1..];
        } else {
            break;
        }
    }
    ids
}

fn contains_secret_ref(value: &str) -> bool {
    !extract_secret_refs(value).is_empty()
}

fn sanitize_secret_segment(raw: &str) -> String {
    let out: String = raw
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if out.is_empty() {
        "field".to_string()
    } else {
        out
    }
}

fn allocate_secret_id(
    server_id: &str,
    scope: &str,
    key: &str,
    used_ids: &mut HashSet<String>,
) -> String {
    let base = format!(
        "{MCP_SECRET_KEY_PREFIX}{}:{}:{}",
        sanitize_secret_segment(server_id),
        scope,
        sanitize_secret_segment(key)
    );
    if used_ids.insert(base.clone()) {
        return base;
    }
    let mut suffix = 2usize;
    loop {
        let candidate = format!("{base}_{suffix}");
        if used_ids.insert(candidate.clone()) {
            return candidate;
        }
        suffix += 1;
    }
}

fn extract_string_map(
    obj: &Map<String, Value>,
    field_name: &str,
    server_id: &str,
) -> Result<BTreeMap<String, String>, McpError> {
    let Some(val) = obj.get(field_name) else {
        return Ok(BTreeMap::new());
    };
    if val.is_null() {
        return Ok(BTreeMap::new());
    }
    let map = val.as_object().ok_or_else(|| {
        McpError::InvalidConfig(format!(
            "server '{server_id}' field '{field_name}' must be a JSON object"
        ))
    })?;
    let mut out = BTreeMap::new();
    for (k, v) in map {
        let clean_k = k.trim();
        if clean_k.is_empty() {
            return Err(McpError::InvalidConfig(format!(
                "server '{server_id}' has an empty key in '{field_name}'"
            )));
        }
        let str_v = match v {
            Value::String(s) => s.clone(),
            Value::Number(n) => n.to_string(),
            Value::Bool(b) => b.to_string(),
            Value::Null => continue,
            _ => {
                return Err(McpError::InvalidConfig(format!(
                    "server '{server_id}' field '{field_name}.{clean_k}' must be a scalar value"
                )));
            }
        };
        out.insert(clean_k.to_string(), str_v);
    }
    Ok(out)
}

fn sanitize_and_extract_map(
    raw_map: BTreeMap<String, String>,
    server_id: &str,
    scope: &str,
    secrets: &SecretStore,
    used_ids: &mut HashSet<String>,
) -> Result<BTreeMap<String, String>, McpError> {
    let mut out = BTreeMap::new();
    for (key, val) in raw_map {
        if val.is_empty() {
            out.insert(key, val);
            continue;
        }
        if contains_secret_ref(&val) {
            for ref_id in extract_secret_refs(&val) {
                used_ids.insert(ref_id);
            }
            out.insert(key, val);
            continue;
        }
        if is_sensitive_key(&key) {
            let secret_id = allocate_secret_id(server_id, scope, &key, used_ids);
            secrets
                .set_secret(&secret_id, &val)
                .map_err(|e| McpError::Secret(e.to_string()))?;
            out.insert(key, format!("{SECRET_PREFIX}{secret_id}}}"));
        } else {
            out.insert(key, val);
        }
    }
    Ok(out)
}

/// Import standard `{ "mcpServers": { ... } }` JSON, extracting sensitive header and env
/// values into `SecretStore` and replacing them with `${secret:<id>}` placeholders.
pub fn import_mcp_servers_json(
    raw_json: &str,
    secrets: &SecretStore,
) -> Result<Vec<McpServerRecord>, McpError> {
    let root: Value = serde_json::from_str(raw_json)
        .map_err(|e| McpError::InvalidConfig(format!("invalid JSON: {e}")))?;
    let root_obj = root
        .as_object()
        .ok_or_else(|| McpError::InvalidConfig("MCP config root must be a JSON object".into()))?;
    let servers_val = root_obj.get("mcpServers").ok_or_else(|| {
        McpError::InvalidConfig("JSON must contain a top-level \"mcpServers\" object".into())
    })?;
    let servers_obj = servers_val.as_object().ok_or_else(|| {
        McpError::InvalidConfig("\"mcpServers\" must be a JSON object".into())
    })?;

    let mut used_ids = HashSet::new();
    let mut out = Vec::with_capacity(servers_obj.len());

    // Deterministic order by server key.
    let mut sorted_keys: Vec<&String> = servers_obj.keys().collect();
    sorted_keys.sort();

    for raw_id in sorted_keys {
        let server_id = raw_id.trim();
        if server_id.is_empty() {
            return Err(McpError::InvalidConfig(
                "MCP server ID in \"mcpServers\" must not be empty".into(),
            ));
        }
        let entry = servers_obj[raw_id].as_object().ok_or_else(|| {
            McpError::InvalidConfig(format!("server '{server_id}' entry must be a JSON object"))
        })?;

        let name = entry
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(server_id)
            .to_string();

        let enabled = match entry.get("enabled").and_then(Value::as_bool) {
            Some(flag) => flag,
            None => !entry
                .get("disabled")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        };

        let command = entry
            .get("command")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        let url = entry
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        let explicit_transport = entry
            .get("transport")
            .or_else(|| entry.get("type"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let transport = match explicit_transport {
            Some(raw) => McpTransportKind::parse(raw)?,
            None if command.is_some() => McpTransportKind::Stdio,
            None if url.is_some() => McpTransportKind::Http,
            None => {
                return Err(McpError::InvalidConfig(format!(
                    "server '{server_id}' must specify 'command' (stdio) or 'url' (http)"
                )));
            }
        };

        match transport {
            McpTransportKind::Stdio => {
                if command.is_none() {
                    return Err(McpError::InvalidConfig(format!(
                        "stdio server '{server_id}' must specify a non-empty 'command'"
                    )));
                }
            }
            McpTransportKind::Http => {
                let Some(ref raw_url) = url else {
                    return Err(McpError::InvalidConfig(format!(
                        "http server '{server_id}' must specify a non-empty 'url'"
                    )));
                };
                let parsed = Url::parse(raw_url).map_err(|e| {
                    McpError::InvalidConfig(format!("server '{server_id}' has invalid URL: {e}"))
                })?;
                if parsed.scheme() != "http" && parsed.scheme() != "https" {
                    return Err(McpError::InvalidConfig(format!(
                        "server '{server_id}' URL must use http or https"
                    )));
                }
                if parsed.host_str().is_none_or(str::is_empty) {
                    return Err(McpError::InvalidConfig(format!(
                        "server '{server_id}' URL must include a host"
                    )));
                }
            }
        }

        let args: Vec<String> = match entry.get("args") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(items)) => items
                .iter()
                .map(|item| match item {
                    Value::String(s) => Ok(s.clone()),
                    Value::Number(n) => Ok(n.to_string()),
                    Value::Bool(b) => Ok(b.to_string()),
                    _ => Err(McpError::InvalidConfig(format!(
                        "server '{server_id}' 'args' items must be scalar values"
                    ))),
                })
                .collect::<Result<Vec<_>, _>>()?,
            Some(_) => {
                return Err(McpError::InvalidConfig(format!(
                    "server '{server_id}' field 'args' must be an array"
                )));
            }
        };

        let raw_env = extract_string_map(entry, "env", server_id)?;
        let raw_headers = extract_string_map(entry, "headers", server_id)?;

        let sanitized_env =
            sanitize_and_extract_map(raw_env, server_id, "env", secrets, &mut used_ids)?;
        let sanitized_headers =
            sanitize_and_extract_map(raw_headers, server_id, "header", secrets, &mut used_ids)?;

        let oauth_client_id = entry
            .get("oauthClientId")
            .or_else(|| entry.get("oauth_client_id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        let explicit_auth = entry
            .get("authType")
            .or_else(|| entry.get("auth_type"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let auth_type = match explicit_auth {
            Some(raw) => McpAuthType::parse(raw)?,
            None if oauth_client_id.is_some() => McpAuthType::OAuth,
            None if !sanitized_headers.is_empty() => McpAuthType::Headers,
            None => McpAuthType::None,
        };

        if auth_type == McpAuthType::OAuth && transport != McpTransportKind::Http {
            return Err(McpError::InvalidConfig(format!(
                "server '{server_id}' cannot use OAuth with stdio transport"
            )));
        }

        let args_json = serde_json::to_string(&args)
            .map_err(|e| McpError::InvalidConfig(format!("failed to encode args: {e}")))?;
        let env_json = serde_json::to_string(&sanitized_env)
            .map_err(|e| McpError::InvalidConfig(format!("failed to encode env: {e}")))?;
        let headers_json = serde_json::to_string(&sanitized_headers)
            .map_err(|e| McpError::InvalidConfig(format!("failed to encode headers: {e}")))?;

        out.push(McpServerRecord {
            id: server_id.to_string(),
            name,
            transport: transport.as_str().to_string(),
            enabled,
            command,
            args_json,
            env_json,
            url,
            headers_json,
            auth_type: auth_type.as_str().to_string(),
            oauth_client_id,
            created_at: 0,
            updated_at: 0,
        });
    }

    Ok(out)
}

/// Export `McpServerRecord` slice back into formatted `{ "mcpServers": { ... } }` JSON.
/// Never resolves `${secret:...}` placeholders so secrets never re-enter JSON text.
pub fn export_mcp_servers_json(servers: &[McpServerRecord]) -> String {
    let mut mcp_servers = Map::new();

    let mut sorted: Vec<&McpServerRecord> = servers.iter().collect();
    sorted.sort_by(|a, b| a.id.cmp(&b.id));

    for srv in sorted {
        let mut entry = Map::new();
        if srv.name != srv.id && !srv.name.trim().is_empty() {
            entry.insert("name".to_string(), Value::String(srv.name.clone()));
        }
        if !srv.enabled {
            entry.insert("enabled".to_string(), Value::Bool(false));
        }

        let args: Vec<String> = serde_json::from_str(&srv.args_json).unwrap_or_default();
        let env: BTreeMap<String, String> = serde_json::from_str(&srv.env_json).unwrap_or_default();
        let headers: BTreeMap<String, String> =
            serde_json::from_str(&srv.headers_json).unwrap_or_default();

        if let Some(ref cmd) = srv.command {
            entry.insert("command".to_string(), Value::String(cmd.clone()));
        }
        if !args.is_empty() {
            entry.insert(
                "args".to_string(),
                Value::Array(args.into_iter().map(Value::String).collect()),
            );
        }
        if let Some(ref url) = srv.url {
            entry.insert("url".to_string(), Value::String(url.clone()));
        }
        if !headers.is_empty() {
            let mut h_obj = Map::new();
            for (k, v) in headers {
                h_obj.insert(k, Value::String(v));
            }
            entry.insert("headers".to_string(), Value::Object(h_obj));
        }
        if !env.is_empty() {
            let mut e_obj = Map::new();
            for (k, v) in env {
                e_obj.insert(k, Value::String(v));
            }
            entry.insert("env".to_string(), Value::Object(e_obj));
        }

        let auth = McpAuthType::parse(&srv.auth_type).unwrap_or(McpAuthType::None);
        if auth == McpAuthType::OAuth {
            entry.insert("authType".to_string(), Value::String("oauth".to_string()));
        }
        if let Some(ref cid) = srv.oauth_client_id {
            if !cid.trim().is_empty() {
                entry.insert("oauthClientId".to_string(), Value::String(cid.clone()));
            }
        }

        mcp_servers.insert(srv.id.clone(), Value::Object(entry));
    }

    let root = Value::Object(
        [("mcpServers".to_string(), Value::Object(mcp_servers))]
            .into_iter()
            .collect(),
    );
    serde_json::to_string_pretty(&root).unwrap_or_else(|_| "{\n  \"mcpServers\": {}\n}".into())
}

fn resolve_string_placeholders(
    raw: &str,
    server_id: &str,
    secrets: &SecretStore,
) -> Result<String, McpError> {
    if !raw.contains(SECRET_PREFIX) {
        return Ok(raw.to_string());
    }
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find(SECRET_PREFIX) {
        out.push_str(&rest[..start]);
        let after_prefix = &rest[start + SECRET_PREFIX.len()..];
        let Some(end) = after_prefix.find('}') else {
            return Err(McpError::Secret(format!(
                "malformed secret placeholder in MCP server '{server_id}'"
            )));
        };
        let secret_id = after_prefix[..end].trim();
        if secret_id.is_empty() {
            return Err(McpError::Secret(format!(
                "empty secret placeholder ID in MCP server '{server_id}'"
            )));
        }
        let secret_val = secrets
            .get_secret(secret_id)
            .map_err(|e| McpError::Secret(e.to_string()))?
            .ok_or_else(|| {
                McpError::Secret(format!(
                    "missing secret '{secret_id}' in SecretStore for MCP server '{server_id}'"
                ))
            })?;
        out.push_str(&secret_val);
        rest = &after_prefix[end + 1..];
    }
    out.push_str(rest);
    Ok(out)
}

/// Resolve `${secret:<id>}` placeholders at runtime inside Rust immediately before connecting.
/// Resolved values are never written back to SQLite or returned to the frontend.
pub fn resolve_server_secrets(
    server: &McpServerRecord,
    secrets: &SecretStore,
) -> Result<ResolvedMcpServerConfig, McpError> {
    let raw_args: Vec<String> = serde_json::from_str(&server.args_json).map_err(|e| {
        McpError::InvalidConfig(format!("invalid args_json for '{}': {e}", server.id))
    })?;
    let raw_env: BTreeMap<String, String> =
        serde_json::from_str(&server.env_json).map_err(|e| {
            McpError::InvalidConfig(format!("invalid env_json for '{}': {e}", server.id))
        })?;
    let raw_headers: BTreeMap<String, String> =
        serde_json::from_str(&server.headers_json).map_err(|e| {
            McpError::InvalidConfig(format!("invalid headers_json for '{}': {e}", server.id))
        })?;

    let mut args = Vec::with_capacity(raw_args.len());
    for arg in raw_args {
        args.push(resolve_string_placeholders(&arg, &server.id, secrets)?);
    }

    let mut env = BTreeMap::new();
    for (k, v) in raw_env {
        env.insert(k, resolve_string_placeholders(&v, &server.id, secrets)?);
    }

    let mut headers = BTreeMap::new();
    for (k, v) in raw_headers {
        headers.insert(k, resolve_string_placeholders(&v, &server.id, secrets)?);
    }

    Ok(ResolvedMcpServerConfig {
        record: server.clone(),
        args,
        env,
        headers,
    })
}

/// Collect all `${secret:<id>}` IDs referenced by `servers`.
pub fn collect_referenced_secret_ids(servers: &[McpServerRecord]) -> HashSet<String> {
    let mut ids = HashSet::new();
    for srv in servers {
        if let Ok(args) = serde_json::from_str::<Vec<String>>(&srv.args_json) {
            for a in args {
                ids.extend(extract_secret_refs(&a));
            }
        }
        if let Ok(env) = serde_json::from_str::<BTreeMap<String, String>>(&srv.env_json) {
            for v in env.values() {
                ids.extend(extract_secret_refs(v));
            }
        }
        if let Ok(headers) = serde_json::from_str::<BTreeMap<String, String>>(&srv.headers_json) {
            for v in headers.values() {
                ids.extend(extract_secret_refs(v));
            }
        }
    }
    ids
}

/// Delete any extracted `mcp:` secrets that were referenced by `old_servers`
/// and are no longer referenced by `new_servers`.
pub fn cleanup_orphaned_mcp_secrets(
    old_servers: &[McpServerRecord],
    new_servers: &[McpServerRecord],
    secrets: &SecretStore,
) {
    let old_ids = collect_referenced_secret_ids(old_servers);
    let new_ids = collect_referenced_secret_ids(new_servers);
    for orphan in old_ids.difference(&new_ids) {
        if orphan.starts_with(MCP_SECRET_KEY_PREFIX) {
            let _ = secrets.delete_secret(orphan);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn test_mcp_json_extracts_secrets_to_keyring_placeholders() {
        let tmp = tempfile::tempdir().unwrap();
        let secrets = SecretStore::new_file_only(tmp.path().join("secrets.json"));

        let raw_json = r#"{
            "mcpServers": {
                "gh": {
                    "url": "https://api.example/mcp",
                    "headers": {
                        "Authorization": "Bearer ghp_secret123"
                    },
                    "env": {
                        "GITHUB_TOKEN": "tok_xyz",
                        "NODE_ENV": "prod"
                    }
                }
            }
        }"#;

        let records = import_mcp_servers_json(raw_json, &secrets).unwrap();
        assert_eq!(records.len(), 1);
        let gh = &records[0];
        assert_eq!(gh.id, "gh");
        assert_eq!(gh.transport, "http");

        let headers: BTreeMap<String, String> = serde_json::from_str(&gh.headers_json).unwrap();
        let auth_placeholder = headers.get("Authorization").unwrap();
        assert!(auth_placeholder.starts_with("${secret:") && auth_placeholder.ends_with('}'));
        assert!(!gh.headers_json.contains("ghp_secret123"));

        let env: BTreeMap<String, String> = serde_json::from_str(&gh.env_json).unwrap();
        let tok_placeholder = env.get("GITHUB_TOKEN").unwrap();
        assert!(tok_placeholder.starts_with("${secret:") && tok_placeholder.ends_with('}'));
        assert!(!gh.env_json.contains("tok_xyz"));
        assert_eq!(env.get("NODE_ENV").map(String::as_str), Some("prod"));

        // Export preserves placeholders and never leaks plaintext secrets
        let exported = export_mcp_servers_json(&records);
        assert!(!exported.contains("ghp_secret123"));
        assert!(!exported.contains("tok_xyz"));
        assert!(exported.contains(auth_placeholder));
        assert!(exported.contains(tok_placeholder));
        assert!(exported.contains("\"NODE_ENV\": \"prod\""));

        // Re-importing exported JSON preserves existing ${secret:...} placeholders without clobbering
        let reimported = import_mcp_servers_json(&exported, &secrets).unwrap();
        assert_eq!(reimported[0].headers_json, gh.headers_json);
        assert_eq!(reimported[0].env_json, gh.env_json);

        // Runtime resolver reconstructs exact originals from SecretStore
        let resolved = resolve_server_secrets(&reimported[0], &secrets).unwrap();
        assert_eq!(
            resolved.headers.get("Authorization").map(String::as_str),
            Some("Bearer ghp_secret123")
        );
        assert_eq!(
            resolved.env.get("GITHUB_TOKEN").map(String::as_str),
            Some("tok_xyz")
        );
        assert_eq!(
            resolved.env.get("NODE_ENV").map(String::as_str),
            Some("prod")
        );
    }

    #[test]
    fn test_sensitive_key_patterns_and_orphan_cleanup() {
        let tmp = tempfile::tempdir().unwrap();
        let secrets = SecretStore::new_file_only(tmp.path().join("secrets.json"));

        let initial = r#"{
            "mcpServers": {
                "svc": {
                    "command": "node",
                    "args": ["srv.js"],
                    "env": {
                        "API_KEY": "k1",
                        "CLIENT_SECRET": "s1",
                        "DB_PASSWORD": "p1",
                        "LOG_LEVEL": "info"
                    }
                }
            }
        }"#;
        let recs1 = import_mcp_servers_json(initial, &secrets).unwrap();
        let ids1 = collect_referenced_secret_ids(&recs1);
        assert_eq!(ids1.len(), 3);
        for id in &ids1 {
            assert!(secrets.get_secret(id).unwrap().is_some());
        }

        let updated = r#"{ "mcpServers": {} }"#;
        let recs2 = import_mcp_servers_json(updated, &secrets).unwrap();
        cleanup_orphaned_mcp_secrets(&recs1, &recs2, &secrets);
        for id in &ids1 {
            assert_eq!(secrets.get_secret(id).unwrap(), None);
        }
    }
}
