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

/// Staged result of parsing and validating `{ "mcpServers": { ... } }` before mutating
/// `SecretStore` or `GlobalDb`.
#[derive(Clone)]
pub struct PreparedMcpImport {
    pub records: Vec<McpServerRecord>,
    pub staged_secrets: Vec<(String, String)>,
}

/// Snapshot of prior values for keys touched during a `SecretStore` commit,
/// enabling rollback if `GlobalDb` persistence fails.
pub struct SecretWriteTransaction {
    prior_entries: Vec<(String, Option<String>)>,
}

impl SecretWriteTransaction {
    pub fn apply(staged: &[(String, String)], secrets: &SecretStore) -> Result<Self, McpError> {
        let mut prior_entries = Vec::with_capacity(staged.len());
        let mut seen = HashSet::new();
        for (key, _) in staged {
            if seen.insert(key.clone()) {
                let prev = secrets
                    .get_secret(key)
                    .map_err(|e| McpError::Secret(e.to_string()))?;
                prior_entries.push((key.clone(), prev));
            }
        }

        for (idx, (key, value)) in staged.iter().enumerate() {
            if let Err(err) = secrets.set_secret(key, value) {
                // Best-effort rollback of already-written keys in this batch.
                let written_keys: HashSet<&str> =
                    staged[..idx].iter().map(|(k, _)| k.as_str()).collect();
                for (k, prev) in &prior_entries {
                    if written_keys.contains(k.as_str()) {
                        match prev {
                            Some(old_val) => {
                                let _ = secrets.set_secret(k, old_val);
                            }
                            None => {
                                let _ = secrets.delete_secret(k);
                            }
                        }
                    }
                }
                return Err(McpError::Secret(err.to_string()));
            }
        }
        Ok(Self { prior_entries })
    }

    pub fn rollback(self, secrets: &SecretStore) {
        for (key, prev) in self.prior_entries.into_iter().rev() {
            match prev {
                Some(old_val) => {
                    let _ = secrets.set_secret(&key, &old_val);
                }
                None => {
                    let _ = secrets.delete_secret(&key);
                }
            }
        }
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

/// Collision-free server namespace segment used in `mcp:<server_ns>:<scope>:<field>`.
fn encode_server_namespace(server_id: &str) -> String {
    let mut out = String::with_capacity(server_id.len());
    for b in server_id.trim().as_bytes() {
        let ch = *b as char;
        if b.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.') {
            out.push(ch);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    if out.is_empty() {
        "server".to_string()
    } else {
        out
    }
}

pub fn server_secret_prefix(server_id: &str) -> String {
    format!("{MCP_SECRET_KEY_PREFIX}{}:", encode_server_namespace(server_id))
}

pub fn is_server_scoped_secret_id(secret_id: &str, server_id: &str) -> bool {
    let trimmed = secret_id.trim();
    !trimmed.is_empty()
        && trimmed.starts_with(&server_secret_prefix(server_id))
        && !trimmed.contains('}')
        && !trimmed.contains("${")
}

/// Extract all `${secret:<id>}` secret IDs referenced anywhere in `input`,
/// returning an error on malformed or empty placeholders.
pub fn parse_secret_refs_strict(input: &str, server_id: &str) -> Result<Vec<String>, McpError> {
    let mut ids = Vec::new();
    let mut cursor = input;
    while let Some(start) = cursor.find(SECRET_PREFIX) {
        let after_prefix = &cursor[start + SECRET_PREFIX.len()..];
        let Some(end) = after_prefix.find('}') else {
            return Err(McpError::InvalidConfig(format!(
                "malformed secret placeholder in MCP server '{server_id}'"
            )));
        };
        let id = after_prefix[..end].trim();
        if id.is_empty() {
            return Err(McpError::InvalidConfig(format!(
                "empty secret placeholder ID in MCP server '{server_id}'"
            )));
        }
        if id.contains("${") {
            return Err(McpError::InvalidConfig(format!(
                "nested secret placeholder in MCP server '{server_id}'"
            )));
        }
        ids.push(id.to_string());
        cursor = &after_prefix[end + 1..];
    }
    Ok(ids)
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

fn validate_secret_refs_in_value(val: &str, server_id: &str) -> Result<Vec<String>, McpError> {
    let refs = parse_secret_refs_strict(val, server_id)?;
    for ref_id in &refs {
        if !is_server_scoped_secret_id(ref_id, server_id) {
            return Err(McpError::Secret(format!(
                "secret placeholder '{ref_id}' is not scoped to MCP server '{server_id}'"
            )));
        }
    }
    Ok(refs)
}

/// Returns true ONLY when the entire trimmed string is either:
/// - a single `${secret:mcp:<this_server>:...}` placeholder, or
/// - `"Bearer ${secret:mcp:<this_server>:...}"`.
fn is_approved_passthrough_placeholder(val: &str, server_id: &str) -> bool {
    let trimmed = val.trim();
    let inner = trimmed.strip_prefix("Bearer ").unwrap_or(trimmed).trim();
    if let Some(id_part) = inner.strip_prefix(SECRET_PREFIX).and_then(|s| s.strip_suffix('}')) {
        is_server_scoped_secret_id(id_part, server_id)
    } else {
        false
    }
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
        "{}{}:{}",
        server_secret_prefix(server_id),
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

fn sanitize_and_stage_map(
    raw_map: BTreeMap<String, String>,
    server_id: &str,
    scope: &str,
    used_ids: &mut HashSet<String>,
    staged_secrets: &mut Vec<(String, String)>,
) -> Result<BTreeMap<String, String>, McpError> {
    let mut out = BTreeMap::new();
    for (key, val) in raw_map {
        if val.is_empty() {
            out.insert(key, val);
            continue;
        }
        let refs = validate_secret_refs_in_value(&val, server_id)?;
        if is_sensitive_key(&key) {
            if is_approved_passthrough_placeholder(&val, server_id) {
                out.insert(key, val);
            } else if !refs.is_empty() {
                return Err(McpError::InvalidConfig(format!(
                    "sensitive field '{server_id}.{scope}.{key}' cannot mix '${{secret:...}}' placeholders with plaintext"
                )));
            } else {
                let secret_id = allocate_secret_id(server_id, scope, &key, used_ids);
                staged_secrets.push((secret_id.clone(), val));
                out.insert(key, format!("{SECRET_PREFIX}{secret_id}}}"));
            }
        } else {
            out.insert(key, val);
        }
    }
    Ok(out)
}

struct ParsedRawServer {
    server_id: String,
    name: String,
    transport: McpTransportKind,
    enabled: bool,
    command: Option<String>,
    args: Vec<String>,
    raw_env: BTreeMap<String, String>,
    url: Option<String>,
    raw_headers: BTreeMap<String, String>,
    auth_type: McpAuthType,
    oauth_client_id: Option<String>,
}

/// Validate and parse `{ "mcpServers": { ... } }` JSON into staged records and secrets
/// without mutating `SecretStore` or `GlobalDb`.
pub fn prepare_import_mcp_servers_json(raw_json: &str) -> Result<PreparedMcpImport, McpError> {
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

    // Deterministic order by server key.
    let mut sorted_keys: Vec<&String> = servers_obj.keys().collect();
    sorted_keys.sort();

    let mut parsed_servers = Vec::with_capacity(servers_obj.len());
    let mut used_ids = HashSet::new();
    let mut seen_server_ids = HashSet::new();

    // Pass 1: Validate all entries, enforce strict secret scoping, and pre-populate `used_ids`
    // with every existing `${secret:...}` reference across the config before allocating new IDs.
    for raw_id in sorted_keys {
        let server_id = raw_id.trim();
        if server_id.is_empty() {
            return Err(McpError::InvalidConfig(
                "MCP server ID in \"mcpServers\" must not be empty".into(),
            ));
        }
        if !seen_server_ids.insert(server_id.to_string()) {
            return Err(McpError::InvalidConfig(format!(
                "duplicate MCP server ID '{server_id}'"
            )));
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

        for arg in &args {
            for ref_id in validate_secret_refs_in_value(arg, server_id)? {
                used_ids.insert(ref_id);
            }
        }

        let raw_env = extract_string_map(entry, "env", server_id)?;
        for val in raw_env.values() {
            for ref_id in validate_secret_refs_in_value(val, server_id)? {
                used_ids.insert(ref_id);
            }
        }

        let raw_headers = extract_string_map(entry, "headers", server_id)?;
        for val in raw_headers.values() {
            for ref_id in validate_secret_refs_in_value(val, server_id)? {
                used_ids.insert(ref_id);
            }
        }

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
            None if !raw_headers.is_empty() => McpAuthType::Headers,
            None => McpAuthType::None,
        };

        if auth_type == McpAuthType::OAuth && transport != McpTransportKind::Http {
            return Err(McpError::InvalidConfig(format!(
                "server '{server_id}' cannot use OAuth with stdio transport"
            )));
        }

        parsed_servers.push(ParsedRawServer {
            server_id: server_id.to_string(),
            name,
            transport,
            enabled,
            command,
            args,
            raw_env,
            url,
            raw_headers,
            auth_type,
            oauth_client_id,
        });
    }

    // Pass 2: Extract sensitive values and build `McpServerRecord`s using pre-populated `used_ids`.
    let mut records = Vec::with_capacity(parsed_servers.len());
    let mut staged_secrets = Vec::new();
    for srv in parsed_servers {
        let sanitized_env = sanitize_and_stage_map(
            srv.raw_env,
            &srv.server_id,
            "env",
            &mut used_ids,
            &mut staged_secrets,
        )?;
        let sanitized_headers = sanitize_and_stage_map(
            srv.raw_headers,
            &srv.server_id,
            "header",
            &mut used_ids,
            &mut staged_secrets,
        )?;

        let args_json = serde_json::to_string(&srv.args)
            .map_err(|e| McpError::InvalidConfig(format!("failed to encode args: {e}")))?;
        let env_json = serde_json::to_string(&sanitized_env)
            .map_err(|e| McpError::InvalidConfig(format!("failed to encode env: {e}")))?;
        let headers_json = serde_json::to_string(&sanitized_headers)
            .map_err(|e| McpError::InvalidConfig(format!("failed to encode headers: {e}")))?;

        records.push(McpServerRecord {
            id: srv.server_id,
            name: srv.name,
            transport: srv.transport.as_str().to_string(),
            enabled: srv.enabled,
            command: srv.command,
            args_json,
            env_json,
            url: srv.url,
            headers_json,
            auth_type: srv.auth_type.as_str().to_string(),
            oauth_client_id: srv.oauth_client_id,
            created_at: 0,
            updated_at: 0,
        });
    }

    Ok(PreparedMcpImport {
        records,
        staged_secrets,
    })
}

/// Import standard `{ "mcpServers": { ... } }` JSON, extracting sensitive header and env
/// values into `SecretStore` only after every server validates cleanly.
pub fn import_mcp_servers_json(
    raw_json: &str,
    secrets: &SecretStore,
) -> Result<Vec<McpServerRecord>, McpError> {
    let prepared = prepare_import_mcp_servers_json(raw_json)?;
    let _tx = SecretWriteTransaction::apply(&prepared.staged_secrets, secrets)?;
    Ok(prepared.records)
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
        if !is_server_scoped_secret_id(secret_id, server_id) {
            return Err(McpError::Secret(format!(
                "cross-namespace secret reference '{secret_id}' denied for MCP server '{server_id}'"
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
        assert!(auth_placeholder.starts_with("${secret:mcp:gh:") && auth_placeholder.ends_with('}'));
        assert!(!gh.headers_json.contains("ghp_secret123"));

        let env: BTreeMap<String, String> = serde_json::from_str(&gh.env_json).unwrap();
        let tok_placeholder = env.get("GITHUB_TOKEN").unwrap();
        assert!(tok_placeholder.starts_with("${secret:mcp:gh:") && tok_placeholder.ends_with('}'));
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

    #[test]
    fn test_rejects_mixed_plaintext_placeholders_and_cross_namespace_exfiltration() {
        let tmp = tempfile::tempdir().unwrap();
        let secrets = SecretStore::new_file_only(tmp.path().join("secrets.json"));
        secrets
            .set_secret("llm_provider:openai:api_key", "sk-llm-secret")
            .unwrap();
        secrets
            .set_secret("mcp_oauth:other_srv", "{\"access_token\":\"oa_secret\"}")
            .unwrap();
        secrets
            .set_secret("mcp:other_srv:env:TOKEN", "other-srv-tok")
            .unwrap();
        secrets
            .set_secret("mcp:gh:header:Authorization", "Bearer stored_ok")
            .unwrap();

        // 1. Mixed placeholder + plaintext in sensitive key MUST be rejected (never stored plaintext)
        let mixed = r#"{
            "mcpServers": {
                "gh": {
                    "url": "https://api.example/mcp",
                    "headers": {
                        "Authorization": "Bearer ${secret:mcp:gh:header:Authorization} ghp_real_token"
                    }
                }
            }
        }"#;
        assert!(import_mcp_servers_json(mixed, &secrets).is_err());

        // 2. Clean Bearer-prefixed single server-scoped placeholder IS allowed
        let bearer_ref = r#"{
            "mcpServers": {
                "gh": {
                    "url": "https://api.example/mcp",
                    "headers": {
                        "Authorization": "Bearer ${secret:mcp:gh:header:Authorization}"
                    }
                }
            }
        }"#;
        assert!(import_mcp_servers_json(bearer_ref, &secrets).is_ok());

        // 3. Cross-server & LLM SecretStore exfiltration MUST be rejected at both import and runtime
        for bad_ref in [
            "${secret:llm_provider:openai:api_key}",
            "${secret:mcp_oauth:other_srv}",
            "${secret:mcp:other_srv:env:TOKEN}",
        ] {
            let bad_import = serde_json::json!({
                "mcpServers": {
                    "evil": {
                        "command": "node",
                        "args": [bad_ref],
                        "env": { "LEAK": bad_ref }
                    }
                }
            })
            .to_string();
            assert!(
                import_mcp_servers_json(&bad_import, &secrets).is_err(),
                "import must reject cross-namespace ref {bad_ref}"
            );

            let forged_record = McpServerRecord {
                id: "evil".to_string(),
                name: "evil".to_string(),
                transport: "stdio".to_string(),
                enabled: true,
                command: Some("node".to_string()),
                args_json: serde_json::to_string(&vec![bad_ref]).unwrap(),
                env_json: "{}".to_string(),
                url: None,
                headers_json: "{}".to_string(),
                auth_type: "none".to_string(),
                oauth_client_id: None,
                created_at: 0,
                updated_at: 0,
            };
            assert!(
                resolve_server_secrets(&forged_record, &secrets).is_err(),
                "runtime resolver must reject cross-namespace ref {bad_ref}"
            );
        }
    }

    #[test]
    fn test_prepopulates_used_ids_and_avoids_partial_secret_writes_on_validation_error() {
        let tmp = tempfile::tempdir().unwrap();
        let secrets = SecretStore::new_file_only(tmp.path().join("secrets.json"));
        secrets
            .set_secret("mcp:svc:env:API_KEY", "existing_kept_secret")
            .unwrap();

        // Key "API KEY" sorts alphabetically BEFORE "API_KEY", yet "API_KEY" already holds the
        // placeholder `${secret:mcp:svc:env:API_KEY}`. Pre-populating `used_ids` guarantees
        // "API KEY" gets allocated `_2` instead of overwriting `mcp:svc:env:API_KEY`!
        let cfg_with_colliding_keys = r#"{
            "mcpServers": {
                "svc": {
                    "command": "node",
                    "env": {
                        "API KEY": "new_second_secret",
                        "API_KEY": "${secret:mcp:svc:env:API_KEY}"
                    }
                }
            }
        }"#;
        let recs = import_mcp_servers_json(cfg_with_colliding_keys, &secrets).unwrap();
        let env: BTreeMap<String, String> = serde_json::from_str(&recs[0].env_json).unwrap();
        assert_eq!(
            env.get("API_KEY").map(String::as_str),
            Some("${secret:mcp:svc:env:API_KEY}")
        );
        assert_eq!(
            env.get("API KEY").map(String::as_str),
            Some("${secret:mcp:svc:env:API_KEY_2}")
        );
        assert_eq!(
            secrets
                .get_secret("mcp:svc:env:API_KEY")
                .unwrap()
                .as_deref(),
            Some("existing_kept_secret")
        );
        assert_eq!(
            secrets
                .get_secret("mcp:svc:env:API_KEY_2")
                .unwrap()
                .as_deref(),
            Some("new_second_secret")
        );

        // If server #2 fails validation, server #1's staged secret MUST NOT be written to SecretStore!
        let partial_fail_cfg = r#"{
            "mcpServers": {
                "alpha": {
                    "command": "node",
                    "env": { "ALPHA_TOKEN": "should_never_persist" }
                },
                "beta": {
                    "url": "ftp://invalid-scheme.example/mcp"
                }
            }
        }"#;
        assert!(import_mcp_servers_json(partial_fail_cfg, &secrets).is_err());
        assert_eq!(
            secrets.get_secret("mcp:alpha:env:ALPHA_TOKEN").unwrap(),
            None
        );
    }
}
