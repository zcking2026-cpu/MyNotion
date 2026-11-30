use crate::ai::snapshots::{AiSnapshot, RevertAction, SnapshotStore};
use crate::app_paths::{canonical_vault_key, sha256_hex};
use crate::commands::{
    apply_move_with_tracking_and_index, build_default_note_content, write_note_with_tracking,
};
use crate::index::{
    ApprovalPolicy, DatabaseQuery, DatabaseRow, FrontmatterFilter, SearchQuery, TaskFilter, VaultDb,
};
use crate::llm::LlmToolDefinition;
use crate::vault::fs::{is_markdown_filename, is_windows_reserved_stem};
use crate::vault::mover::build_unified_diff;
use crate::vault::{
    extract_note_meta, patch_yaml_frontmatter, plan_move_or_rename, MovePatchKind,
    SelfWriteTracker, VaultFs,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffChangeKind {
    Create,
    Edit,
    Move,
    Frontmatter,
    Delete,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileDiffPreview {
    pub rel_path: String,
    pub previous_rel_path: Option<String>,
    pub kind: DiffChangeKind,
    pub unified_diff: String,
    pub additions: usize,
    pub deletions: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VaultToolResult {
    pub tool_name: String,
    pub mutating: bool,
    pub preview_only: bool,
    pub applied: bool,
    pub summary: String,
    pub data: Value,
    #[serde(default)]
    pub diffs: Vec<FileDiffPreview>,
    pub snapshot_id: Option<String>,
    #[serde(default)]
    pub affected_paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VaultToolDefinition {
    pub name: String,
    pub description: String,
    pub parameters: Value,
    pub mutating: bool,
    pub default_policy: ApprovalPolicy,
}

/// Return full metadata and JSON schemas for all 11 built-in Vault tools.
pub fn list_vault_tool_definitions() -> Vec<VaultToolDefinition> {
    vec![
        VaultToolDefinition {
            name: "list_notes".to_string(),
            description: "List Markdown notes in the active Vault, optionally scoped to a folder.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "folder_rel": { "type": "string", "description": "Optional vault-relative folder path (e.g. 'docs'). Omit for entire Vault." },
                    "recursive": { "type": "boolean", "description": "Include notes in subfolders (default true)." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 1000, "description": "Maximum number of notes to return (default 200)." }
                },
                "additionalProperties": false
            }),
            mutating: false,
            default_policy: ApprovalPolicy::AlwaysAllow,
        },
        VaultToolDefinition {
            name: "search_notes".to_string(),
            description: "Full-text search (FTS5) across note titles, tags, headings, and body text, with optional tag, folder, and frontmatter filters.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Full-text search keywords." },
                    "tag": { "type": "string", "description": "Filter by tag name (with or without #)." },
                    "folder_rel": { "type": "string", "description": "Optional vault-relative folder filter." },
                    "frontmatter_filters": {
                        "type": "array",
                        "description": "Optional YAML frontmatter equality filters.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "field": { "type": "string" },
                                "value": {}
                            },
                            "required": ["field", "value"]
                        }
                    },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "Maximum hits to return (default 20)." }
                },
                "additionalProperties": false
            }),
            mutating: false,
            default_policy: ApprovalPolicy::AlwaysAllow,
        },
        VaultToolDefinition {
            name: "read_note".to_string(),
            description: "Read the raw UTF-8 Markdown contents (and optional 1-based line slice) of a note in the active Vault.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "rel_path": { "type": "string", "description": "Vault-relative path to the .md note." },
                    "start_line": { "type": "integer", "minimum": 1, "description": "Optional 1-based start line." },
                    "end_line": { "type": "integer", "minimum": 1, "description": "Optional 1-based inclusive end line." }
                },
                "required": ["rel_path"],
                "additionalProperties": false
            }),
            mutating: false,
            default_policy: ApprovalPolicy::AlwaysAllow,
        },
        VaultToolDefinition {
            name: "extract_tasks".to_string(),
            description: "Extract Markdown checklist tasks (- [ ] / - [x]) across the active Vault with optional completion, folder, note, or text filters.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "checked": { "type": "boolean", "description": "Filter by completion status (false = open, true = done). Omit for all." },
                    "folder_rel": { "type": "string", "description": "Optional vault-relative folder filter." },
                    "rel_path": { "type": "string", "description": "Optional specific note path filter." },
                    "text_contains": { "type": "string", "description": "Optional case-insensitive substring filter." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 1000, "description": "Maximum tasks to return (default 100)." }
                },
                "additionalProperties": false
            }),
            mutating: false,
            default_policy: ApprovalPolicy::AlwaysAllow,
        },
        VaultToolDefinition {
            name: "get_backlinks".to_string(),
            description: "Find all incoming [[wikilinks]] across the active Vault referencing a target note.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "rel_path": { "type": "string", "description": "Vault-relative path of the target .md note." }
                },
                "required": ["rel_path"],
                "additionalProperties": false
            }),
            mutating: false,
            default_policy: ApprovalPolicy::AlwaysAllow,
        },
        VaultToolDefinition {
            name: "create_note".to_string(),
            description: "Create a new Markdown note in the active Vault. Provide rel_path or title (and optional dir_rel/content).".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "rel_path": { "type": "string", "description": "Explicit vault-relative .md path for the new note." },
                    "dir_rel": { "type": "string", "description": "Target folder when creating from title (default root '')." },
                    "title": { "type": "string", "description": "Title used for filename allocation and default YAML frontmatter." },
                    "content": { "type": "string", "description": "Full Markdown content to write. If omitted, creates default title frontmatter." },
                    "overwrite": { "type": "boolean", "description": "Allow overwriting if rel_path already exists (default false)." }
                },
                "additionalProperties": false
            }),
            mutating: true,
            default_policy: ApprovalPolicy::Ask,
        },
        VaultToolDefinition {
            name: "edit_note".to_string(),
            description: "Edit an existing Markdown note using either contextual search-and-replace (edits or old_text/new_text) or full_content replacement.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "rel_path": { "type": "string", "description": "Vault-relative path of the note to edit." },
                    "edits": {
                        "type": "array",
                        "description": "Ordered list of contextual search-and-replace patches.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "old_text": { "type": "string", "description": "Exact existing text with enough surrounding context to match uniquely." },
                                "new_text": { "type": "string", "description": "Replacement text." },
                                "expected_occurrences": { "type": "integer", "minimum": 1, "description": "Expected match count (default 1)." }
                            },
                            "required": ["old_text", "new_text"]
                        }
                    },
                    "old_text": { "type": "string", "description": "Single contextual search text (alternative to edits array)." },
                    "new_text": { "type": "string", "description": "Replacement text paired with old_text." },
                    "expected_occurrences": { "type": "integer", "minimum": 1, "description": "Expected match count for old_text (default 1)." },
                    "full_content": { "type": "string", "description": "Complete replacement Markdown content (mutually exclusive with edits/old_text)." }
                },
                "required": ["rel_path"],
                "additionalProperties": false
            }),
            mutating: true,
            default_policy: ApprovalPolicy::Ask,
        },
        VaultToolDefinition {
            name: "move_or_rename_note".to_string(),
            description: "Transactionally move or rename a Markdown note, updating relative assets/ links inside the note and incoming [[wikilinks]] across all referencing notes.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "from_rel": { "type": "string", "description": "Current vault-relative .md path." },
                    "to_rel": { "type": "string", "description": "Destination vault-relative .md path." }
                },
                "required": ["from_rel", "to_rel"],
                "additionalProperties": false
            }),
            mutating: true,
            default_policy: ApprovalPolicy::Ask,
        },
        VaultToolDefinition {
            name: "update_frontmatter".to_string(),
            description: "Non-destructively update or remove (via null) YAML Frontmatter properties on a note while preserving body bytes.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "rel_path": { "type": "string", "description": "Vault-relative path to the .md note." },
                    "updates": {
                        "type": "object",
                        "description": "Map of YAML frontmatter keys to new JSON values (use null to remove a key)."
                    }
                },
                "required": ["rel_path", "updates"],
                "additionalProperties": false
            }),
            mutating: true,
            default_policy: ApprovalPolicy::Ask,
        },
        VaultToolDefinition {
            name: "delete_note".to_string(),
            description: "Soft-delete a note by moving it to the system Trash / Recycle Bin and removing it from the Vault index (can be undone via snapshot).".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "rel_path": { "type": "string", "description": "Vault-relative path of the .md note to soft-delete." }
                },
                "required": ["rel_path"],
                "additionalProperties": false
            }),
            mutating: true,
            default_policy: ApprovalPolicy::Ask,
        },
        VaultToolDefinition {
            name: "create_folder".to_string(),
            description: "Create a folder (and any missing parent folders) inside the active Vault (cannot target root assets/).".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "folder_rel": { "type": "string", "description": "Vault-relative folder path to create (e.g. 'Projects/Q3')." }
                },
                "required": ["folder_rel"],
                "additionalProperties": false
            }),
            mutating: true,
            default_policy: ApprovalPolicy::Ask,
        },
    ]
}

/// Return LLM-compatible tool definitions for all 11 built-in Vault tools.
pub fn vault_tool_llm_definitions() -> Vec<LlmToolDefinition> {
    list_vault_tool_definitions()
        .into_iter()
        .map(|d| LlmToolDefinition {
            name: d.name,
            description: d.description,
            parameters: d.parameters,
        })
        .collect()
}

/// Return the default approval policy for `tool_id` when no per-vault override exists in SQLite.
/// Read-only built-in Vault tools default to `AlwaysAllow`; mutating, MCP, and unknown tools default to `Ask`.
pub fn default_policy_for_tool(tool_id: &str) -> ApprovalPolicy {
    let clean = tool_id.trim();
    if clean.is_empty() {
        return ApprovalPolicy::Ask;
    }
    list_vault_tool_definitions()
        .into_iter()
        .find(|def| def.name == clean)
        .map(|def| def.default_policy)
        .unwrap_or(ApprovalPolicy::Ask)
}

/// Default per-note version cap used by standalone `execute_vault_tool_with_deps`.
pub const DEFAULT_MAX_VERSIONS_PER_NOTE: usize = 30;

/// Dispatch any of the 11 built-in Vault AI tools against `VaultFs` and `VaultDb`
/// using the default per-note version retention cap (`30`).
pub fn execute_vault_tool_with_deps(
    fs: &VaultFs,
    db: &VaultDb,
    self_writes: &SelfWriteTracker,
    snapshots: &SnapshotStore,
    name: &str,
    args: Value,
    preview_only: bool,
) -> Result<VaultToolResult, String> {
    execute_vault_tool_with_max_versions(
        fs,
        db,
        self_writes,
        snapshots,
        name,
        args,
        preview_only,
        DEFAULT_MAX_VERSIONS_PER_NOTE,
    )
}

/// Dispatch any of the 11 built-in Vault AI tools against `VaultFs` and `VaultDb`.
/// Enforces per-vault `ApprovalPolicy::Disabled`, validates all paths with `VaultFs::resolve_safe`,
/// supports `preview_only: true` (unified diffs without disk writes) and `preview_only: false`
/// (pre-write `AiSnapshot` capture + `"pre_ai"` version snapshot + tracked atomic writes + SQLite re-index).
#[allow(clippy::too_many_arguments)]
pub fn execute_vault_tool_with_max_versions(
    fs: &VaultFs,
    db: &VaultDb,
    self_writes: &SelfWriteTracker,
    snapshots: &SnapshotStore,
    name: &str,
    args: Value,
    preview_only: bool,
    max_versions: usize,
) -> Result<VaultToolResult, String> {
    let tool_name = name.trim();
    if tool_name.is_empty() {
        return Err("tool name must not be empty".to_string());
    }

    let known = list_vault_tool_definitions()
        .into_iter()
        .find(|d| d.name == tool_name)
        .ok_or_else(|| format!("unknown vault tool '{tool_name}'"))?;

    let policy = db
        .get_tool_approval_policy(tool_name)
        .map_err(|e| e.to_string())?;
    if policy == ApprovalPolicy::Disabled {
        return Err(format!("tool '{tool_name}' is disabled in this Vault"));
    }

    let obj = match args {
        Value::Object(map) => map,
        Value::Null => Map::new(),
        _ => return Err("tool arguments must be a JSON object".to_string()),
    };

    let result = match tool_name {
        "list_notes" => run_list_notes(fs, db, &obj),
        "search_notes" => run_search_notes(fs, db, &obj),
        "read_note" => run_read_note(fs, &obj),
        "extract_tasks" => run_extract_tasks(fs, db, &obj),
        "get_backlinks" => run_get_backlinks(fs, db, &obj),
        "create_note" => run_create_note(
            fs,
            db,
            self_writes,
            snapshots,
            &obj,
            preview_only,
            max_versions,
        ),
        "edit_note" => run_edit_note(
            fs,
            db,
            self_writes,
            snapshots,
            &obj,
            preview_only,
            max_versions,
        ),
        "move_or_rename_note" => run_move_or_rename_note(fs, db, self_writes, snapshots, &obj, preview_only),
        "update_frontmatter" => run_update_frontmatter(
            fs,
            db,
            self_writes,
            snapshots,
            &obj,
            preview_only,
            max_versions,
        ),
        "delete_note" => run_delete_note(fs, db, snapshots, &obj, preview_only),
        "create_folder" => run_create_folder(fs, snapshots, &obj, preview_only),
        _ => Err(format!("unknown vault tool '{tool_name}'")),
    }?;

    debug_assert_eq!(result.mutating, known.mutating);
    Ok(result)
}

fn validate_note_rel_path(fs: &VaultFs, rel_path: &str) -> Result<(PathBuf, String), String> {
    let (abs, norm) = fs.resolve_safe(rel_path).map_err(|e| e.to_string())?;
    if norm.is_empty() {
        return Err("note path cannot be empty".to_string());
    }
    if norm.split('/').any(|seg| seg.starts_with('.')) {
        return Err(format!("hidden path segment is not allowed: '{norm}'"));
    }
    if norm
        .split('/')
        .next()
        .is_some_and(|first| first.eq_ignore_ascii_case("assets"))
    {
        return Err("cannot access notes inside Vault-root assets directory".to_string());
    }
    if !is_markdown_filename(&norm) {
        return Err(format!("note path must end with .md: '{norm}'"));
    }
    Ok((abs, norm))
}

fn get_opt_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    obj.get(key).and_then(Value::as_str)
}

fn get_req_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Result<&'a str, String> {
    get_opt_str(obj, key)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("missing required string argument '{key}'"))
}

fn get_opt_usize(obj: &Map<String, Value>, key: &str) -> Result<Option<usize>, String> {
    let Some(val) = obj.get(key) else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let Some(num) = val.as_u64() else {
        return Err(format!("argument '{key}' must be a non-negative integer"));
    };
    usize::try_from(num)
        .map(Some)
        .map_err(|_| format!("argument '{key}' is too large"))
}

fn count_diff_stats(unified_diff: &str) -> (usize, usize) {
    let mut additions = 0usize;
    let mut deletions = 0usize;
    for line in unified_diff.lines() {
        if line.starts_with("+++") || line.starts_with("---") || line.starts_with("@@") {
            continue;
        }
        if line.starts_with('+') {
            additions += 1;
        } else if line.starts_with('-') {
            deletions += 1;
        }
    }
    (additions, deletions)
}

fn make_diff_preview(
    rel_path: String,
    previous_rel_path: Option<String>,
    kind: DiffChangeKind,
    unified_diff: String,
) -> FileDiffPreview {
    let (additions, deletions) = count_diff_stats(&unified_diff);
    FileDiffPreview {
        rel_path,
        previous_rel_path,
        kind,
        unified_diff,
        additions,
        deletions,
    }
}

fn note_stem_fallback(rel_path: &str) -> String {
    Path::new(rel_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("Untitled")
        .to_string()
}

fn run_list_notes(
    fs: &VaultFs,
    db: &VaultDb,
    obj: &Map<String, Value>,
) -> Result<VaultToolResult, String> {
    let folder_filter = match get_opt_str(obj, "folder_rel") {
        Some(raw) if !raw.trim().is_empty() && raw.trim() != "." => {
            let (_, norm) = fs.resolve_safe(raw.trim()).map_err(|e| e.to_string())?;
            norm
        }
        _ => String::new(),
    };
    let recursive = obj
        .get("recursive")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let limit = get_opt_usize(obj, "limit")?.unwrap_or(200).clamp(1, 1000);

    let md_files = fs.list_md_files().map_err(|e| e.to_string())?;
    let indexed_rows: HashMap<String, DatabaseRow> = db
        .query_database_notes(DatabaseQuery::default())
        .unwrap_or_default()
        .into_iter()
        .map(|row| (row.rel_path.clone(), row))
        .collect();

    let mut matching = Vec::new();
    for rel in md_files {
        let row = indexed_rows.get(&rel);
        let folder_rel = row.map(|r| r.folder_rel.as_str()).unwrap_or_else(|| {
            rel.rsplit_once('/').map(|(d, _)| d).unwrap_or("")
        });

        let in_scope = if folder_filter.is_empty() {
            recursive || folder_rel.is_empty()
        } else if recursive {
            folder_rel == folder_filter || folder_rel.starts_with(&format!("{folder_filter}/"))
        } else {
            folder_rel == folder_filter
        };

        if !in_scope {
            continue;
        }

        let title = row
            .map(|r| r.title.clone())
            .unwrap_or_else(|| note_stem_fallback(&rel));
        let tags = row.map(|r| r.tags.clone()).unwrap_or_default();
        let icon = row.and_then(|r| r.icon.clone());
        matching.push(json!({
            "rel_path": rel,
            "title": title,
            "icon": icon,
            "folder_rel": folder_rel,
            "tags": tags,
        }));
    }

    let total = matching.len();
    matching.truncate(limit);

    Ok(VaultToolResult {
        tool_name: "list_notes".to_string(),
        mutating: false,
        preview_only: false,
        applied: false,
        summary: format!("Listed {} note(s)", matching.len()),
        data: json!({
            "notes": matching,
            "total": total,
        }),
        diffs: Vec::new(),
        snapshot_id: None,
        affected_paths: Vec::new(),
    })
}

fn run_search_notes(
    fs: &VaultFs,
    db: &VaultDb,
    obj: &Map<String, Value>,
) -> Result<VaultToolResult, String> {
    let text = get_opt_str(obj, "query")
        .or_else(|| get_opt_str(obj, "text"))
        .map(ToString::to_string);
    let tag = get_opt_str(obj, "tag").map(ToString::to_string);
    let folder_rel = match get_opt_str(obj, "folder_rel") {
        Some(raw) if !raw.trim().is_empty() && raw.trim() != "." => {
            let (_, norm) = fs.resolve_safe(raw.trim()).map_err(|e| e.to_string())?;
            Some(norm)
        }
        _ => None,
    };
    let frontmatter_filters: Vec<FrontmatterFilter> = match obj.get("frontmatter_filters") {
        Some(val) if !val.is_null() => {
            serde_json::from_value(val.clone()).map_err(|e| e.to_string())?
        }
        _ => Vec::new(),
    };
    let limit = get_opt_usize(obj, "limit")?.unwrap_or(20).clamp(1, 100);

    let hits = db
        .search_notes(SearchQuery {
            text,
            frontmatter_filters,
            tag,
            folder_rel,
            limit: Some(limit),
        })
        .map_err(|e| e.to_string())?;
    let count = hits.len();

    Ok(VaultToolResult {
        tool_name: "search_notes".to_string(),
        mutating: false,
        preview_only: false,
        applied: false,
        summary: format!("Found {count} matching note(s)"),
        data: json!({
            "hits": hits,
            "count": count,
        }),
        diffs: Vec::new(),
        snapshot_id: None,
        affected_paths: Vec::new(),
    })
}

fn run_read_note(fs: &VaultFs, obj: &Map<String, Value>) -> Result<VaultToolResult, String> {
    let rel_path = get_req_str(obj, "rel_path")?;
    let (_, norm) = validate_note_rel_path(fs, rel_path)?;
    let note = fs.read_note(&norm).map_err(|e| e.to_string())?;

    let start_line = get_opt_usize(obj, "start_line")?;
    let end_line = get_opt_usize(obj, "end_line")?;

    let lines: Vec<&str> = note.content.split_inclusive('\n').collect();
    let total_lines = if note.content.is_empty() {
        0
    } else {
        lines.len()
    };

    let (sliced_content, actual_start, actual_end) = if start_line.is_some() || end_line.is_some()
    {
        if total_lines == 0 {
            (String::new(), 1usize, 0usize)
        } else {
            let s = start_line.unwrap_or(1).max(1).min(total_lines);
            let e = end_line.unwrap_or(total_lines).max(s).min(total_lines);
            (lines[s - 1..e].concat(), s, e)
        }
    } else {
        (note.content.clone(), 1usize, total_lines)
    };

    Ok(VaultToolResult {
        tool_name: "read_note".to_string(),
        mutating: false,
        preview_only: false,
        applied: false,
        summary: format!("Read '{}'", note.rel_path),
        data: json!({
            "rel_path": note.rel_path,
            "content": sliced_content,
            "hash": note.hash,
            "mtime_ms": note.mtime_ms,
            "total_lines": total_lines,
            "start_line": actual_start,
            "end_line": actual_end,
        }),
        diffs: Vec::new(),
        snapshot_id: None,
        affected_paths: vec![note.rel_path],
    })
}

fn run_extract_tasks(
    fs: &VaultFs,
    db: &VaultDb,
    obj: &Map<String, Value>,
) -> Result<VaultToolResult, String> {
    let checked = obj.get("checked").and_then(Value::as_bool);
    let folder_rel = match get_opt_str(obj, "folder_rel") {
        Some(raw) if !raw.trim().is_empty() && raw.trim() != "." => {
            let (_, norm) = fs.resolve_safe(raw.trim()).map_err(|e| e.to_string())?;
            Some(norm)
        }
        _ => None,
    };
    let rel_path = match get_opt_str(obj, "rel_path") {
        Some(raw) if !raw.trim().is_empty() => {
            let (_, norm) = validate_note_rel_path(fs, raw.trim())?;
            Some(norm)
        }
        _ => None,
    };
    let text_contains = get_opt_str(obj, "text_contains").map(ToString::to_string);
    let limit = get_opt_usize(obj, "limit")?.unwrap_or(100).clamp(1, 1000);

    let tasks = db
        .extract_tasks(TaskFilter {
            checked,
            folder_rel,
            rel_path,
            text_contains,
            limit: Some(limit),
        })
        .map_err(|e| e.to_string())?;
    let count = tasks.len();

    Ok(VaultToolResult {
        tool_name: "extract_tasks".to_string(),
        mutating: false,
        preview_only: false,
        applied: false,
        summary: format!("Extracted {count} task(s)"),
        data: json!({
            "tasks": tasks,
            "count": count,
        }),
        diffs: Vec::new(),
        snapshot_id: None,
        affected_paths: Vec::new(),
    })
}

fn run_get_backlinks(
    fs: &VaultFs,
    db: &VaultDb,
    obj: &Map<String, Value>,
) -> Result<VaultToolResult, String> {
    let raw_path = get_opt_str(obj, "rel_path")
        .or_else(|| get_opt_str(obj, "target_rel_path"))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing required string argument 'rel_path'".to_string())?;
    let (_, norm) = fs.resolve_safe(raw_path).map_err(|e| e.to_string())?;
    if norm.is_empty() {
        return Err("rel_path must not be empty".to_string());
    }

    let backlinks = db.get_backlinks(&norm).map_err(|e| e.to_string())?;
    let count = backlinks.len();

    Ok(VaultToolResult {
        tool_name: "get_backlinks".to_string(),
        mutating: false,
        preview_only: false,
        applied: false,
        summary: format!("Found {count} backlink(s) to '{norm}'"),
        data: json!({
            "rel_path": norm,
            "backlinks": backlinks,
            "count": count,
        }),
        diffs: Vec::new(),
        snapshot_id: None,
        affected_paths: vec![norm],
    })
}

#[allow(clippy::too_many_arguments)]
fn write_index_and_snapshot(
    fs: &VaultFs,
    db: &VaultDb,
    self_writes: &SelfWriteTracker,
    snapshots: &SnapshotStore,
    tool_name: &str,
    summary_prefix: &str,
    rel_path: &str,
    content: &str,
    orig_bytes: Option<Vec<u8>>,
    diffs: Vec<FileDiffPreview>,
    max_versions: usize,
) -> Result<VaultToolResult, String> {
    if let Some(ref bytes) = orig_bytes {
        if let Ok(old_text) = std::str::from_utf8(bytes) {
            let (_, norm_rel) = fs.resolve_safe(rel_path).map_err(|e| e.to_string())?;
            db.save_note_version(
                &norm_rel,
                old_text,
                &sha256_hex(bytes),
                "pre_ai",
                max_versions,
            )
            .map_err(|e| e.to_string())?;
        }
    }

    let receipt =
        write_note_with_tracking(fs, self_writes, rel_path, content).map_err(|e| e.to_string())?;
    let meta = extract_note_meta(&receipt.rel_path, content);
    db.index_note(&meta, &receipt.hash, receipt.mtime_ms)
        .map_err(|e| e.to_string())?;

    let revert_action = match orig_bytes {
        Some(bytes) => RevertAction::RestoreFile {
            rel_path: receipt.rel_path.clone(),
            bytes,
        },
        None => RevertAction::RemoveFile {
            rel_path: receipt.rel_path.clone(),
        },
    };
    let snapshot_id = snapshots.record(AiSnapshot {
        snapshot_id: String::new(),
        vault_key: canonical_vault_key(fs.root()),
        tool_name: tool_name.to_string(),
        summary: format!("{summary_prefix} '{}'", receipt.rel_path),
        created_at: 0,
        actions: vec![revert_action],
    });

    Ok(VaultToolResult {
        tool_name: tool_name.to_string(),
        mutating: true,
        preview_only: false,
        applied: true,
        summary: format!("{summary_prefix} '{}'", receipt.rel_path),
        data: json!({
            "rel_path": receipt.rel_path,
            "hash": receipt.hash,
            "mtime_ms": receipt.mtime_ms,
        }),
        diffs,
        snapshot_id: Some(snapshot_id),
        affected_paths: vec![receipt.rel_path],
    })
}

fn run_create_note(
    fs: &VaultFs,
    db: &VaultDb,
    self_writes: &SelfWriteTracker,
    snapshots: &SnapshotStore,
    obj: &Map<String, Value>,
    preview_only: bool,
    max_versions: usize,
) -> Result<VaultToolResult, String> {
    let overwrite = obj
        .get("overwrite")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let title_opt = get_opt_str(obj, "title")
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let (abs, norm) = if let Some(raw_rel) = get_opt_str(obj, "rel_path")
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        validate_note_rel_path(fs, raw_rel)?
    } else if let Some(title) = title_opt {
        let dir_rel = get_opt_str(obj, "dir_rel").unwrap_or("").trim();
        if !dir_rel.is_empty() {
            let (_, dir_norm) = fs.resolve_safe(dir_rel).map_err(|e| e.to_string())?;
            if dir_norm.split('/').any(|seg| seg.starts_with('.'))
                || dir_norm
                    .split('/')
                    .next()
                    .is_some_and(|first| first.eq_ignore_ascii_case("assets"))
            {
                return Err(format!("invalid target folder '{dir_norm}'"));
            }
        }
        let allocated = fs
            .allocate_unique_note_path(dir_rel, title)
            .map_err(|e| e.to_string())?;
        validate_note_rel_path(fs, &allocated)?
    } else {
        return Err("create_note requires 'rel_path' or 'title'".to_string());
    };

    let existed = std::fs::symlink_metadata(&abs).is_ok();
    if existed && !overwrite {
        return Err(format!(
            "note '{norm}' already exists; use edit_note to modify it or pass overwrite: true"
        ));
    }

    let orig_bytes = if existed {
        Some(std::fs::read(&abs).map_err(|e| e.to_string())?)
    } else {
        None
    };
    let existing_text = match &orig_bytes {
        Some(bytes) => String::from_utf8(bytes.clone())
            .map_err(|e| format!("existing note '{norm}' is not UTF-8: {e}"))?,
        None => String::new(),
    };

    let content = match obj.get("content").and_then(Value::as_str) {
        Some(raw) => raw.to_string(),
        None => {
            let derived = title_opt
                .map(ToString::to_string)
                .unwrap_or_else(|| note_stem_fallback(&norm));
            build_default_note_content(&derived)
        }
    };

    let unified_diff = build_unified_diff(&norm, &norm, &existing_text, &content);
    let diffs = if unified_diff.is_empty() {
        Vec::new()
    } else {
        vec![make_diff_preview(
            norm.clone(),
            None,
            if existed {
                DiffChangeKind::Edit
            } else {
                DiffChangeKind::Create
            },
            unified_diff,
        )]
    };

    if preview_only {
        return Ok(VaultToolResult {
            tool_name: "create_note".to_string(),
            mutating: true,
            preview_only: true,
            applied: false,
            summary: format!("Preview create '{norm}'"),
            data: json!({
                "rel_path": norm,
                "overwrite": existed,
                "bytes": content.len(),
            }),
            diffs,
            snapshot_id: None,
            affected_paths: vec![norm],
        });
    }

    write_index_and_snapshot(
        fs,
        db,
        self_writes,
        snapshots,
        "create_note",
        "Created",
        &norm,
        &content,
        orig_bytes,
        diffs,
        max_versions,
    )
}

#[derive(Debug, Deserialize)]
struct ContextualEditPatch {
    old_text: String,
    new_text: String,
    expected_occurrences: Option<usize>,
}

fn normalize_line_endings(text: &str, use_crlf: bool) -> String {
    let lf = text.replace("\r\n", "\n");
    if use_crlf {
        lf.replace('\n', "\r\n")
    } else {
        lf
    }
}

fn content_uses_crlf(content: &str) -> bool {
    let crlf_count = content.matches("\r\n").count();
    if crlf_count == 0 {
        return false;
    }
    let lf_only_count = content.matches('\n').count().saturating_sub(crlf_count);
    crlf_count >= lf_only_count
}

fn apply_single_contextual_patch(
    content: &str,
    old_text: &str,
    new_text: &str,
    expected_occurrences: Option<usize>,
    rel_path: &str,
) -> Result<String, String> {
    if old_text.is_empty() {
        return Err("edit_note 'old_text' must not be empty".to_string());
    }

    let expected = expected_occurrences.unwrap_or(1);
    if expected == 0 {
        return Err("expected_occurrences must be >= 1".to_string());
    }

    let use_crlf = content_uses_crlf(content);
    let normalized_new = normalize_line_endings(new_text, use_crlf);

    let exact_count = content.matches(old_text).count();
    if exact_count > 0 {
        if exact_count != expected {
            return Err(format!(
                "ambiguous or mismatched edit in '{rel_path}': expected {expected} occurrence(s) of old_text, found {exact_count}"
            ));
        }
        return Ok(content.replacen(old_text, &normalized_new, exact_count));
    }

    let normalized_old = normalize_line_endings(old_text, use_crlf);
    if normalized_old != old_text {
        let alt_count = content.matches(&normalized_old).count();
        if alt_count > 0 {
            if alt_count != expected {
                return Err(format!(
                    "ambiguous or mismatched edit in '{rel_path}': expected {expected} occurrence(s) of old_text, found {alt_count}"
                ));
            }
            return Ok(content.replacen(&normalized_old, &normalized_new, alt_count));
        }
    }

    Err(format!("old_text not found in '{rel_path}'"))
}

fn run_edit_note(
    fs: &VaultFs,
    db: &VaultDb,
    self_writes: &SelfWriteTracker,
    snapshots: &SnapshotStore,
    obj: &Map<String, Value>,
    preview_only: bool,
    max_versions: usize,
) -> Result<VaultToolResult, String> {
    let raw_path = get_req_str(obj, "rel_path")?;
    let (abs, norm) = validate_note_rel_path(fs, raw_path)?;
    let orig_note = fs.read_note(&norm).map_err(|e| e.to_string())?;
    let orig_bytes = std::fs::read(&abs).map_err(|e| e.to_string())?;

    let has_edits_array = obj.get("edits").is_some_and(|v| !v.is_null());
    let has_single_old = obj.get("old_text").is_some_and(|v| !v.is_null());
    let full_content_opt = obj
        .get("full_content")
        .or_else(|| obj.get("new_content"))
        .and_then(Value::as_str);

    if full_content_opt.is_some() && (has_edits_array || has_single_old) {
        return Err(
            "edit_note arguments 'full_content' and 'edits'/'old_text' are mutually exclusive"
                .to_string(),
        );
    }
    if has_edits_array && has_single_old {
        return Err(
            "edit_note arguments 'edits' and 'old_text' are mutually exclusive".to_string(),
        );
    }

    let updated = if let Some(full) = full_content_opt {
        full.to_string()
    } else if has_edits_array {
        let patches: Vec<ContextualEditPatch> =
            serde_json::from_value(obj.get("edits").cloned().unwrap_or(Value::Null))
                .map_err(|e| format!("invalid 'edits' array: {e}"))?;
        if patches.is_empty() {
            return Err("edit_note 'edits' array must not be empty".to_string());
        }
        let mut working = orig_note.content.clone();
        for patch in &patches {
            working = apply_single_contextual_patch(
                &working,
                &patch.old_text,
                &patch.new_text,
                patch.expected_occurrences,
                &norm,
            )?;
        }
        working
    } else if has_single_old {
        let old_text = obj
            .get("old_text")
            .and_then(Value::as_str)
            .ok_or_else(|| "edit_note 'old_text' must be a string".to_string())?;
        let new_text = obj
            .get("new_text")
            .and_then(Value::as_str)
            .ok_or_else(|| "edit_note missing string 'new_text'".to_string())?;
        let expected = get_opt_usize(obj, "expected_occurrences")?;
        apply_single_contextual_patch(&orig_note.content, old_text, new_text, expected, &norm)?
    } else {
        return Err(
            "edit_note requires either 'edits', 'old_text'+'new_text', or 'full_content'"
                .to_string(),
        );
    };

    if updated == orig_note.content {
        return Ok(VaultToolResult {
            tool_name: "edit_note".to_string(),
            mutating: true,
            preview_only,
            applied: false,
            summary: format!("No changes needed in '{norm}'"),
            data: json!({
                "rel_path": norm,
                "unchanged": true,
            }),
            diffs: Vec::new(),
            snapshot_id: None,
            affected_paths: vec![norm],
        });
    }

    let unified_diff = build_unified_diff(&norm, &norm, &orig_note.content, &updated);
    let diffs = vec![make_diff_preview(
        norm.clone(),
        None,
        DiffChangeKind::Edit,
        unified_diff,
    )];

    if preview_only {
        return Ok(VaultToolResult {
            tool_name: "edit_note".to_string(),
            mutating: true,
            preview_only: true,
            applied: false,
            summary: format!("Preview edit to '{norm}'"),
            data: json!({
                "rel_path": norm,
                "original_hash": orig_note.hash,
            }),
            diffs,
            snapshot_id: None,
            affected_paths: vec![norm],
        });
    }

    write_index_and_snapshot(
        fs,
        db,
        self_writes,
        snapshots,
        "edit_note",
        "Updated",
        &norm,
        &updated,
        Some(orig_bytes),
        diffs,
        max_versions,
    )
}

fn run_move_or_rename_note(
    fs: &VaultFs,
    db: &VaultDb,
    self_writes: &SelfWriteTracker,
    snapshots: &SnapshotStore,
    obj: &Map<String, Value>,
    preview_only: bool,
) -> Result<VaultToolResult, String> {
    let from_rel = get_req_str(obj, "from_rel")?;
    let to_rel = get_req_str(obj, "to_rel")?;

    let plan = plan_move_or_rename(fs, db, from_rel, to_rel).map_err(|e| e.to_string())?;
    let mut diffs = Vec::with_capacity(plan.affected_files.len());
    let mut affected_paths = Vec::with_capacity(plan.affected_files.len());

    for patch in &plan.affected_files {
        let kind = match patch.kind {
            MovePatchKind::Moved => DiffChangeKind::Move,
            MovePatchKind::LinkUpdated => DiffChangeKind::Edit,
        };
        affected_paths.push(patch.rel_path.clone());
        diffs.push(make_diff_preview(
            patch.rel_path.clone(),
            patch.previous_rel_path.clone(),
            kind,
            patch.unified_diff.clone(),
        ));
    }

    if preview_only {
        return Ok(VaultToolResult {
            tool_name: "move_or_rename_note".to_string(),
            mutating: true,
            preview_only: true,
            applied: false,
            summary: format!(
                "Preview move '{}' -> '{}' ({} file(s))",
                plan.from_rel,
                plan.to_rel,
                diffs.len()
            ),
            data: json!({
                "from_rel": plan.from_rel,
                "to_rel": plan.to_rel,
                "is_case_only_rename": plan.is_case_only_rename,
                "affected_file_count": diffs.len(),
            }),
            diffs,
            snapshot_id: None,
            affected_paths,
        });
    }

    // Capture exact pre-move disk bytes before applying move plan.
    let (from_abs, _) = fs.resolve_safe(&plan.from_rel).map_err(|e| e.to_string())?;
    let orig_from_bytes = std::fs::read(&from_abs).map_err(|e| e.to_string())?;

    let mut revert_actions = Vec::with_capacity(plan.affected_files.len() + 1);
    if plan.is_case_only_rename {
        revert_actions.push(RevertAction::RenameAndRestore {
            current_rel: plan.to_rel.clone(),
            original_rel: plan.from_rel.clone(),
            bytes: orig_from_bytes,
        });
    } else {
        revert_actions.push(RevertAction::RemoveFile {
            rel_path: plan.to_rel.clone(),
        });
        revert_actions.push(RevertAction::RestoreFile {
            rel_path: plan.from_rel.clone(),
            bytes: orig_from_bytes,
        });
    }

    for patch in plan
        .affected_files
        .iter()
        .filter(|p| p.kind == MovePatchKind::LinkUpdated)
    {
        let (link_abs, link_norm) = fs.resolve_safe(&patch.rel_path).map_err(|e| e.to_string())?;
        let orig_link_bytes = std::fs::read(&link_abs).map_err(|e| e.to_string())?;
        revert_actions.push(RevertAction::RestoreFile {
            rel_path: link_norm,
            bytes: orig_link_bytes,
        });
    }

    let receipt = apply_move_with_tracking_and_index(fs, db, self_writes, &plan)
        .map_err(|e| e.to_string())?;

    let snapshot_id = snapshots.record(AiSnapshot {
        snapshot_id: String::new(),
        vault_key: canonical_vault_key(fs.root()),
        tool_name: "move_or_rename_note".to_string(),
        summary: format!("Move '{}' -> '{}'", receipt.from_rel, receipt.to_rel),
        created_at: 0,
        actions: revert_actions,
    });

    Ok(VaultToolResult {
        tool_name: "move_or_rename_note".to_string(),
        mutating: true,
        preview_only: false,
        applied: true,
        summary: format!(
            "Moved '{}' -> '{}' ({} file(s) updated)",
            receipt.from_rel,
            receipt.to_rel,
            receipt.updated_files.len()
        ),
        data: json!({
            "from_rel": receipt.from_rel,
            "to_rel": receipt.to_rel,
            "updated_files": receipt.updated_files,
        }),
        diffs,
        snapshot_id: Some(snapshot_id),
        affected_paths,
    })
}

fn run_update_frontmatter(
    fs: &VaultFs,
    db: &VaultDb,
    self_writes: &SelfWriteTracker,
    snapshots: &SnapshotStore,
    obj: &Map<String, Value>,
    preview_only: bool,
    max_versions: usize,
) -> Result<VaultToolResult, String> {
    let raw_path = get_req_str(obj, "rel_path")?;
    let (abs, norm) = validate_note_rel_path(fs, raw_path)?;
    let updates = obj
        .get("updates")
        .and_then(Value::as_object)
        .ok_or_else(|| "missing required object argument 'updates'".to_string())?;

    let orig_note = fs.read_note(&norm).map_err(|e| e.to_string())?;
    let orig_bytes = std::fs::read(&abs).map_err(|e| e.to_string())?;
    let patched = patch_yaml_frontmatter(&orig_note.content, updates).map_err(|e| e.to_string())?;

    if patched == orig_note.content {
        return Ok(VaultToolResult {
            tool_name: "update_frontmatter".to_string(),
            mutating: true,
            preview_only,
            applied: false,
            summary: format!("Frontmatter unchanged in '{norm}'"),
            data: json!({
                "rel_path": norm,
                "unchanged": true,
            }),
            diffs: Vec::new(),
            snapshot_id: None,
            affected_paths: vec![norm],
        });
    }

    let unified_diff = build_unified_diff(&norm, &norm, &orig_note.content, &patched);
    let diffs = vec![make_diff_preview(
        norm.clone(),
        None,
        DiffChangeKind::Frontmatter,
        unified_diff,
    )];

    if preview_only {
        return Ok(VaultToolResult {
            tool_name: "update_frontmatter".to_string(),
            mutating: true,
            preview_only: true,
            applied: false,
            summary: format!("Preview frontmatter update on '{norm}'"),
            data: json!({
                "rel_path": norm,
                "updates": updates,
            }),
            diffs,
            snapshot_id: None,
            affected_paths: vec![norm],
        });
    }

    write_index_and_snapshot(
        fs,
        db,
        self_writes,
        snapshots,
        "update_frontmatter",
        "Updated frontmatter on",
        &norm,
        &patched,
        Some(orig_bytes),
        diffs,
        max_versions,
    )
}

fn run_delete_note(
    fs: &VaultFs,
    db: &VaultDb,
    snapshots: &SnapshotStore,
    obj: &Map<String, Value>,
    preview_only: bool,
) -> Result<VaultToolResult, String> {
    let raw_path = get_req_str(obj, "rel_path")?;
    let (abs, norm) = validate_note_rel_path(fs, raw_path)?;
    let orig_note = fs.read_note(&norm).map_err(|e| e.to_string())?;
    let orig_bytes = std::fs::read(&abs).map_err(|e| e.to_string())?;

    let unified_diff = build_unified_diff(&norm, &norm, &orig_note.content, "");
    let diffs = if unified_diff.is_empty() {
        Vec::new()
    } else {
        vec![make_diff_preview(
            norm.clone(),
            None,
            DiffChangeKind::Delete,
            unified_diff,
        )]
    };

    if preview_only {
        return Ok(VaultToolResult {
            tool_name: "delete_note".to_string(),
            mutating: true,
            preview_only: true,
            applied: false,
            summary: format!("Preview soft-delete '{norm}'"),
            data: json!({
                "rel_path": norm,
                "original_hash": orig_note.hash,
            }),
            diffs,
            snapshot_id: None,
            affected_paths: vec![norm],
        });
    }

    fs.delete_to_trash(&norm).map_err(|e| e.to_string())?;
    db.remove_note(&norm).map_err(|e| e.to_string())?;

    let snapshot_id = snapshots.record(AiSnapshot {
        snapshot_id: String::new(),
        vault_key: canonical_vault_key(fs.root()),
        tool_name: "delete_note".to_string(),
        summary: format!("Delete '{norm}'"),
        created_at: 0,
        actions: vec![RevertAction::RestoreFile {
            rel_path: norm.clone(),
            bytes: orig_bytes,
        }],
    });

    Ok(VaultToolResult {
        tool_name: "delete_note".to_string(),
        mutating: true,
        preview_only: false,
        applied: true,
        summary: format!("Moved '{norm}' to system Trash"),
        data: json!({
            "rel_path": norm,
            "trashed": true,
        }),
        diffs,
        snapshot_id: Some(snapshot_id),
        affected_paths: vec![norm],
    })
}

fn validate_folder_rel_path(fs: &VaultFs, folder_rel: &str) -> Result<(PathBuf, String), String> {
    let (abs, norm) = fs.resolve_safe(folder_rel).map_err(|e| e.to_string())?;
    if norm.is_empty() {
        return Err("folder_rel must not be empty".to_string());
    }
    if norm.split('/').any(|seg| seg.starts_with('.')) {
        return Err(format!("hidden path segment is not allowed: '{norm}'"));
    }
    if norm
        .split('/')
        .next()
        .is_some_and(|first| first.eq_ignore_ascii_case("assets"))
    {
        return Err("cannot create folders inside Vault-root assets directory".to_string());
    }
    for seg in norm.split('/') {
        if seg.ends_with('.')
            || seg.ends_with(' ')
            || seg.chars().any(|ch| {
                matches!(ch, ':' | '/' | '\\' | '?' | '*' | '<' | '>' | '|' | '"')
                    || ch.is_control()
            })
            || is_windows_reserved_stem(seg)
        {
            return Err(format!("invalid folder segment '{seg}' in '{norm}'"));
        }
    }
    Ok((abs, norm))
}

fn rollback_created_dirs(created: &[(PathBuf, String)]) {
    for (seg_abs, _) in created.iter().rev() {
        let _ = std::fs::remove_dir(seg_abs);
    }
}

fn create_folder_segments<F>(
    missing_segments: &[(PathBuf, String)],
    norm: &str,
    mut create_dir_fn: F,
) -> Result<Vec<String>, String>
where
    F: FnMut(&Path) -> std::io::Result<()>,
{
    let mut created: Vec<(PathBuf, String)> = Vec::with_capacity(missing_segments.len());
    for (seg_abs, seg_rel) in missing_segments {
        match create_dir_fn(seg_abs) {
            Ok(()) => created.push((seg_abs.clone(), seg_rel.clone())),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                match std::fs::symlink_metadata(seg_abs) {
                    Ok(sym_meta) if !sym_meta.file_type().is_symlink() && sym_meta.is_dir() => {}
                    Ok(_) => {
                        rollback_created_dirs(&created);
                        return Err(format!(
                            "cannot create folder '{norm}': '{seg_rel}' already exists and is not a directory"
                        ));
                    }
                    Err(meta_err) => {
                        rollback_created_dirs(&created);
                        return Err(meta_err.to_string());
                    }
                }
            }
            Err(err) => {
                rollback_created_dirs(&created);
                return Err(format!("creating folder '{seg_rel}': {err}"));
            }
        }
    }
    Ok(created.into_iter().map(|(_, rel)| rel).collect())
}

fn run_create_folder(
    fs: &VaultFs,
    snapshots: &SnapshotStore,
    obj: &Map<String, Value>,
    preview_only: bool,
) -> Result<VaultToolResult, String> {
    let raw_folder = get_req_str(obj, "folder_rel")?;
    let (_, norm) = validate_folder_rel_path(fs, raw_folder)?;

    let mut cur_abs = fs.root().to_path_buf();
    let mut cur_rel = String::new();
    let mut missing_segments: Vec<(PathBuf, String)> = Vec::new();

    for seg in norm.split('/') {
        cur_abs.push(seg);
        if cur_rel.is_empty() {
            cur_rel.push_str(seg);
        } else {
            cur_rel.push('/');
            cur_rel.push_str(seg);
        }
        if missing_segments.is_empty() {
            match std::fs::symlink_metadata(&cur_abs) {
                Ok(sym_meta) => {
                    if sym_meta.file_type().is_symlink() || !sym_meta.is_dir() {
                        return Err(format!(
                            "cannot create folder '{norm}': '{cur_rel}' already exists and is not a directory"
                        ));
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    missing_segments.push((cur_abs.clone(), cur_rel.clone()));
                }
                Err(err) => return Err(err.to_string()),
            }
        } else {
            missing_segments.push((cur_abs.clone(), cur_rel.clone()));
        }
    }

    if missing_segments.is_empty() {
        return Ok(VaultToolResult {
            tool_name: "create_folder".to_string(),
            mutating: true,
            preview_only,
            applied: false,
            summary: format!("Folder '{norm}' already exists"),
            data: json!({
                "folder_rel": norm,
                "already_exists": true,
                "unchanged": true,
            }),
            diffs: Vec::new(),
            snapshot_id: None,
            affected_paths: vec![norm],
        });
    }

    let planned_segments: Vec<String> = missing_segments.iter().map(|(_, rel)| rel.clone()).collect();
    if preview_only {
        return Ok(VaultToolResult {
            tool_name: "create_folder".to_string(),
            mutating: true,
            preview_only: true,
            applied: false,
            summary: format!("Preview create folder '{norm}'"),
            data: json!({
                "folder_rel": norm,
                "created_segments": planned_segments,
            }),
            diffs: Vec::new(),
            snapshot_id: None,
            affected_paths: vec![norm],
        });
    }

    let created_rels = create_folder_segments(&missing_segments, &norm, |seg_abs| {
        std::fs::create_dir(seg_abs)
    })?;

    if created_rels.is_empty() {
        return Ok(VaultToolResult {
            tool_name: "create_folder".to_string(),
            mutating: true,
            preview_only: false,
            applied: false,
            summary: format!("Folder '{norm}' already exists"),
            data: json!({
                "folder_rel": norm,
                "already_exists": true,
                "unchanged": true,
            }),
            diffs: Vec::new(),
            snapshot_id: None,
            affected_paths: vec![norm],
        });
    }

    // Record deepest-first so reverting removes child directories before newly created parents.
    let actions: Vec<RevertAction> = created_rels
        .iter()
        .rev()
        .cloned()
        .map(|rel_path| RevertAction::RemoveEmptyDir { rel_path })
        .collect();

    let snapshot_id = snapshots.record(AiSnapshot {
        snapshot_id: String::new(),
        vault_key: canonical_vault_key(fs.root()),
        tool_name: "create_folder".to_string(),
        summary: format!("Create folder '{norm}'"),
        created_at: 0,
        actions,
    });

    Ok(VaultToolResult {
        tool_name: "create_folder".to_string(),
        mutating: true,
        preview_only: false,
        applied: true,
        summary: format!("Created folder '{norm}'"),
        data: json!({
            "folder_rel": norm,
            "created_segments": created_rels,
        }),
        diffs: Vec::new(),
        snapshot_id: Some(snapshot_id),
        affected_paths: vec![norm],
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app_paths::AppPaths;
    use crate::index::ApprovalPolicy;
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn test_per_vault_approval_isolation_across_vault_switch() {
        let tmp = tempdir().unwrap();
        let app_paths = AppPaths::new(tmp.path().join("appdata"));
        let vault_a_dir = tmp.path().join("vault-a");
        let vault_b_dir = tmp.path().join("vault-b");
        std::fs::create_dir_all(&vault_a_dir).unwrap();
        std::fs::create_dir_all(&vault_b_dir).unwrap();

        let fs_a = VaultFs::open(vault_a_dir).unwrap();
        let fs_b = VaultFs::open(vault_b_dir).unwrap();

        let data_a = app_paths.ensure_vault_dir(fs_a.root()).unwrap();
        let data_b = app_paths.ensure_vault_dir(fs_b.root()).unwrap();

        let db_a = VaultDb::open(&data_a.join("index.sqlite")).unwrap();
        db_a.set_tool_approval_policy("mcp__github__create_issue", ApprovalPolicy::AlwaysAllow)
            .unwrap();
        db_a.set_tool_approval_policy("edit_note", ApprovalPolicy::AlwaysAllow)
            .unwrap();

        assert_eq!(
            db_a.get_tool_approval_policy("mcp__github__create_issue")
                .unwrap(),
            ApprovalPolicy::AlwaysAllow
        );
        assert_eq!(
            db_a.get_tool_approval_policy("edit_note").unwrap(),
            ApprovalPolicy::AlwaysAllow
        );

        // Switch to Vault B
        let db_b = VaultDb::open(&data_b.join("index.sqlite")).unwrap();
        assert_eq!(
            db_b.get_tool_approval_policy("mcp__github__create_issue")
                .unwrap(),
            ApprovalPolicy::Ask
        );
        assert_eq!(
            db_b.get_tool_approval_policy("edit_note").unwrap(),
            ApprovalPolicy::Ask
        );
        assert!(db_b.list_tool_approval_policies().unwrap().is_empty());

        // Switching back to Vault A preserves Vault A policies
        let db_a_reopened = VaultDb::open(&data_a.join("index.sqlite")).unwrap();
        assert_eq!(
            db_a_reopened
                .get_tool_approval_policy("mcp__github__create_issue")
                .unwrap(),
            ApprovalPolicy::AlwaysAllow
        );
        assert_eq!(
            db_a_reopened.list_tool_approval_policies().unwrap().len(),
            2
        );
    }

    #[test]
    fn test_read_and_write_vault_tools_end_to_end() {
        let tmp = tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        std::fs::create_dir_all(&vault_dir).unwrap();
        let fs = VaultFs::open(vault_dir).unwrap();
        let db = VaultDb::open_in_memory().unwrap();
        let tracker = SelfWriteTracker::default();
        let snapshots = SnapshotStore::default();

        fs.write_note_atomic(
            "docs/roadmap.md",
            "---\ntitle: Q4 Roadmap\nstatus: Todo\ntags:\n  - planning\n---\n\n# Q4 Roadmap\n\n- [ ] Ship Task 9\n- [x] Ship Task 8\n",
        )
        .unwrap();
        fs.write_note_atomic(
            "inbox.md",
            "# Inbox\n\nLink to [[docs/roadmap|Roadmap]].\n",
        )
        .unwrap();
        db.reindex_all(&fs).unwrap();

        let defs = list_vault_tool_definitions();
        assert_eq!(defs.len(), 11);

        let list_res = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "list_notes",
            json!({ "folder_rel": "docs" }),
            false,
        )
        .unwrap();
        assert!(!list_res.mutating);
        assert_eq!(list_res.data["notes"].as_array().unwrap().len(), 1);

        let search_res = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "search_notes",
            json!({ "query": "Roadmap" }),
            false,
        )
        .unwrap();
        assert!(search_res.data["hits"]
            .as_array()
            .unwrap()
            .iter()
            .any(|h| h["rel_path"] == "docs/roadmap.md"));

        let read_res = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "read_note",
            json!({ "rel_path": "docs/roadmap.md" }),
            false,
        )
        .unwrap();
        assert!(read_res.data["content"]
            .as_str()
            .unwrap()
            .contains("Ship Task 9"));

        let tasks_res = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "extract_tasks",
            json!({ "checked": false }),
            false,
        )
        .unwrap();
        let tasks = tasks_res.data["tasks"].as_array().unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0]["text"], "Ship Task 9");

        let backlinks_res = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "get_backlinks",
            json!({ "rel_path": "docs/roadmap.md" }),
            false,
        )
        .unwrap();
        assert_eq!(
            backlinks_res.data["backlinks"].as_array().unwrap().len(),
            1
        );

        let fm_preview = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "update_frontmatter",
            json!({
                "rel_path": "docs/roadmap.md",
                "updates": { "status": "Done" }
            }),
            true,
        )
        .unwrap();
        assert!(fm_preview.preview_only);
        assert!(fm_preview.diffs[0].unified_diff.contains("+status: Done"));

        let fm_apply = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "update_frontmatter",
            json!({
                "rel_path": "docs/roadmap.md",
                "updates": { "status": "Done" }
            }),
            false,
        )
        .unwrap();
        assert!(fm_apply.applied);
        assert!(fs
            .read_note("docs/roadmap.md")
            .unwrap()
            .content
            .contains("status: Done"));

        // Path traversal must always be rejected
        let escape = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "read_note",
            json!({ "rel_path": "../outside.md" }),
            false,
        );
        assert!(escape.is_err());

        // Disabled tool enforcement
        db.set_tool_approval_policy("delete_note", ApprovalPolicy::Disabled)
            .unwrap();
        let blocked = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "delete_note",
            json!({ "rel_path": "inbox.md" }),
            true,
        );
        assert!(blocked.is_err());

        // Ambiguous edit_note rejected without modifying disk; sequential edits array works
        fs.write_note_atomic("multi.md", "alpha\nbeta\nalpha\ngamma\n")
            .unwrap();
        let ambig = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "edit_note",
            json!({
                "rel_path": "multi.md",
                "old_text": "alpha",
                "new_text": "omega"
            }),
            false,
        );
        assert!(ambig.is_err());

        let seq = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "edit_note",
            json!({
                "rel_path": "multi.md",
                "edits": [
                    { "old_text": "alpha\nbeta", "new_text": "ALPHA\nbeta" },
                    { "old_text": "alpha\ngamma", "new_text": "OMEGA\ngamma" }
                ]
            }),
            false,
        )
        .unwrap();
        assert!(seq.applied);
        assert_eq!(
            fs.read_note("multi.md").unwrap().content,
            "ALPHA\nbeta\nOMEGA\ngamma\n"
        );

        // create_note preview_only with title allocation must NOT create folders or files on disk
        let create_preview = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "create_note",
            json!({
                "dir_rel": "newdir",
                "title": "Design Notes",
                "content": "# Design Notes\n"
            }),
            true,
        )
        .unwrap();
        assert!(create_preview.preview_only);
        assert!(!fs.root().join("newdir").exists());
    }

    #[test]
    fn test_read_only_tools_default_to_always_allow_and_honor_vault_overrides() {
        let db = VaultDb::open_in_memory().unwrap();
        for read_tool in [
            "list_notes",
            "search_notes",
            "read_note",
            "extract_tasks",
            "get_backlinks",
        ] {
            assert_eq!(
                default_policy_for_tool(read_tool),
                ApprovalPolicy::AlwaysAllow
            );
            assert_eq!(
                db.get_tool_approval_policy(read_tool).unwrap(),
                ApprovalPolicy::AlwaysAllow
            );
        }

        for ask_tool in [
            "create_note",
            "edit_note",
            "move_or_rename_note",
            "update_frontmatter",
            "delete_note",
            "create_folder",
            "mcp__github__create_issue",
            "unknown_tool",
        ] {
            assert_eq!(default_policy_for_tool(ask_tool), ApprovalPolicy::Ask);
            assert_eq!(
                db.get_tool_approval_policy(ask_tool).unwrap(),
                ApprovalPolicy::Ask
            );
        }

        // Explicit per-vault override takes precedence over default_policy
        db.set_tool_approval_policy("read_note", ApprovalPolicy::Ask)
            .unwrap();
        assert_eq!(
            db.get_tool_approval_policy("read_note").unwrap(),
            ApprovalPolicy::Ask
        );
        db.set_tool_approval_policy("read_note", ApprovalPolicy::Disabled)
            .unwrap();
        assert_eq!(
            db.get_tool_approval_policy("read_note").unwrap(),
            ApprovalPolicy::Disabled
        );
    }

    #[test]
    fn test_edit_note_normalizes_crlf_and_lf_line_endings_consistently() {
        let tmp = tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        std::fs::create_dir_all(&vault_dir).unwrap();
        let fs = VaultFs::open(vault_dir).unwrap();
        let db = VaultDb::open_in_memory().unwrap();
        let tracker = SelfWriteTracker::default();
        let snapshots = SnapshotStore::default();

        // 1. CRLF note + single-line old_text + multi-line LF new_text -> preserves CRLF only
        fs.write_note_atomic("crlf.md", "First line\r\nTARGET_LINE\r\nLast line\r\n")
            .unwrap();
        db.reindex_all(&fs).unwrap();

        execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "edit_note",
            json!({
                "rel_path": "crlf.md",
                "old_text": "TARGET_LINE",
                "new_text": "Line A\nLine B"
            }),
            false,
        )
        .unwrap();

        let crlf_disk = fs.read_note("crlf.md").unwrap().content;
        assert_eq!(crlf_disk, "First line\r\nLine A\r\nLine B\r\nLast line\r\n");

        // 2. LF-only note + CRLF old_text and CRLF new_text -> matches and stays pure LF
        fs.write_note_atomic("lf.md", "Alpha\nBeta\nGamma\n")
            .unwrap();
        execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "edit_note",
            json!({
                "rel_path": "lf.md",
                "old_text": "Alpha\r\nBeta",
                "new_text": "Alpha 2\r\nBeta 2"
            }),
            false,
        )
        .unwrap();

        let lf_disk = fs.read_note("lf.md").unwrap().content;
        assert_eq!(lf_disk, "Alpha 2\nBeta 2\nGamma\n");
        assert!(!lf_disk.contains("\r\n"));
    }

    #[test]
    fn test_delete_note_tool_removes_file_and_restores_via_snapshot() {
        let tmp = tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        std::fs::create_dir_all(&vault_dir).unwrap();
        let fs = VaultFs::open(vault_dir).unwrap();
        let db = VaultDb::open_in_memory().unwrap();
        let tracker = SelfWriteTracker::default();
        let snapshots = SnapshotStore::default();

        fs.write_note_atomic("notes/temp.md", "---\ntitle: Temp\n---\n\nEphemeral body\n")
            .unwrap();
        db.reindex_all(&fs).unwrap();

        let preview = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "delete_note",
            json!({ "rel_path": "notes/temp.md" }),
            true,
        )
        .unwrap();
        assert!(preview.preview_only);
        assert!(fs.read_note("notes/temp.md").is_ok());

        let applied = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "delete_note",
            json!({ "rel_path": "notes/temp.md" }),
            false,
        )
        .unwrap();
        assert!(applied.applied);
        assert!(fs.read_note("notes/temp.md").is_err());

        let snap_id = applied.snapshot_id.unwrap();
        let restored =
            crate::ai::revert_ai_snapshot_with_deps(&fs, &db, &tracker, &snapshots, &snap_id)
                .unwrap();
        assert_eq!(restored, vec!["notes/temp.md".to_string()]);
        assert!(fs
            .read_note("notes/temp.md")
            .unwrap()
            .content
            .contains("Ephemeral body"));
    }

    #[test]
    fn test_vault_tool_edit_captures_pre_ai_version() {
        let tmp = tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        std::fs::create_dir_all(&vault_dir).unwrap();
        let fs = VaultFs::open(vault_dir).unwrap();
        let db = VaultDb::open_in_memory().unwrap();
        let tracker = SelfWriteTracker::default();
        let snapshots = SnapshotStore::default();

        let orig_content = "---\ntitle: Spec\n---\n\nOriginal paragraph.\n";
        fs.write_note_atomic("notes/spec.md", orig_content).unwrap();
        db.reindex_all(&fs).unwrap();

        let applied = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "edit_note",
            json!({
                "rel_path": "notes/spec.md",
                "old_text": "Original paragraph.",
                "new_text": "AI updated paragraph."
            }),
            false,
        )
        .unwrap();
        assert!(applied.applied);

        let versions = db.list_note_versions("notes/spec.md").unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(versions[0].reason, "pre_ai");
        let detail = db.get_note_version(versions[0].id).unwrap().unwrap();
        assert_eq!(detail.content, orig_content);

        // New create_note has no prior bytes -> no pre_ai snapshot; overwrite=true captures pre_ai
        execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "create_note",
            json!({
                "rel_path": "notes/brand_new.md",
                "content": "Brand new v1\n"
            }),
            false,
        )
        .unwrap();
        assert!(db
            .list_note_versions("notes/brand_new.md")
            .unwrap()
            .is_empty());

        execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "create_note",
            json!({
                "rel_path": "notes/brand_new.md",
                "content": "Overwritten v2\n",
                "overwrite": true
            }),
            false,
        )
        .unwrap();
        let brand_new_versions = db.list_note_versions("notes/brand_new.md").unwrap();
        assert_eq!(brand_new_versions.len(), 1);
        assert_eq!(brand_new_versions[0].reason, "pre_ai");
        assert_eq!(
            db.get_note_version(brand_new_versions[0].id)
                .unwrap()
                .unwrap()
                .content,
            "Brand new v1\n"
        );
    }

    #[test]
    fn test_create_folder_tool_creates_and_reverts_empty_dir_and_blocks_assets_or_traversal() {
        let tmp = tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        std::fs::create_dir_all(&vault_dir).unwrap();
        let fs = VaultFs::open(vault_dir).unwrap();
        let db = VaultDb::open_in_memory().unwrap();
        let tracker = SelfWriteTracker::default();
        let snapshots = SnapshotStore::default();

        let defs = list_vault_tool_definitions();
        let create_folder_def = defs
            .iter()
            .find(|d| d.name == "create_folder")
            .expect("create_folder definition must be listed");
        assert!(create_folder_def.mutating);
        assert_eq!(create_folder_def.default_policy, ApprovalPolicy::Ask);

        // 1. Preview does not create directory on disk
        let preview = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "create_folder",
            json!({ "folder_rel": "Projects/Q3" }),
            true,
        )
        .unwrap();
        assert!(preview.preview_only);
        assert!(!preview.applied);
        assert!(preview.snapshot_id.is_none());
        assert_eq!(preview.affected_paths, vec!["Projects/Q3".to_string()]);
        assert!(!fs.root().join("Projects").exists());

        // 2. Apply creates nested directories and reverts both empty segments cleanly
        let applied = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "create_folder",
            json!({ "folder_rel": "Projects/Q3" }),
            false,
        )
        .unwrap();
        assert!(!applied.preview_only);
        assert!(applied.applied);
        assert_eq!(applied.affected_paths, vec!["Projects/Q3".to_string()]);
        let snap_id = applied.snapshot_id.expect("snapshot_id expected");
        assert!(fs.root().join("Projects").join("Q3").is_dir());

        let reverted =
            crate::ai::revert_ai_snapshot_with_deps(&fs, &db, &tracker, &snapshots, &snap_id)
                .unwrap();
        assert_eq!(
            reverted,
            vec!["Projects/Q3".to_string(), "Projects".to_string()]
        );
        assert!(!fs.root().join("Projects").join("Q3").exists());
        assert!(!fs.root().join("Projects").exists());

        // 3. Partial existing parent + non-empty revert safety:
        //    ExistingParent already exists with a file; creating ExistingParent/Sub/Leaf
        //    and later adding a note inside Leaf keeps all user files intact on revert.
        std::fs::create_dir_all(fs.root().join("ExistingParent")).unwrap();
        fs.write_note_atomic("ExistingParent/keep.md", "# Keep\n")
            .unwrap();

        let nested_applied = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "create_folder",
            json!({ "folder_rel": "ExistingParent/Sub/Leaf" }),
            false,
        )
        .unwrap();
        let nested_snap_id = nested_applied.snapshot_id.unwrap();
        assert!(fs
            .root()
            .join("ExistingParent")
            .join("Sub")
            .join("Leaf")
            .is_dir());

        // Add user note inside Leaf before reverting
        fs.write_note_atomic("ExistingParent/Sub/Leaf/note.md", "# User Note\n")
            .unwrap();
        let non_empty_revert = crate::ai::revert_ai_snapshot_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            &nested_snap_id,
        )
        .unwrap();
        assert!(non_empty_revert.is_empty());
        assert!(fs
            .root()
            .join("ExistingParent")
            .join("Sub")
            .join("Leaf")
            .join("note.md")
            .is_file());
        assert_eq!(
            fs.read_note("ExistingParent/keep.md").unwrap().content,
            "# Keep\n"
        );

        // Partial nested revert: create A/B when A does not exist, add file in A only,
        // revert removes empty A/B while leaving A and its user file intact.
        let partial_applied = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "create_folder",
            json!({ "folder_rel": "BranchA/EmptyLeaf" }),
            false,
        )
        .unwrap();
        let partial_snap_id = partial_applied.snapshot_id.unwrap();
        fs.write_note_atomic("BranchA/user.md", "# User File\n")
            .unwrap();
        let partial_reverted = crate::ai::revert_ai_snapshot_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            &partial_snap_id,
        )
        .unwrap();
        assert_eq!(partial_reverted, vec!["BranchA/EmptyLeaf".to_string()]);
        assert!(!fs.root().join("BranchA").join("EmptyLeaf").exists());
        assert!(fs.root().join("BranchA").join("user.md").is_file());

        // Creating an already-existing directory is an unchanged noop without snapshot
        let existing_noop = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "create_folder",
            json!({ "folder_rel": "ExistingParent/Sub/Leaf" }),
            false,
        )
        .unwrap();
        assert!(!existing_noop.applied);
        assert!(existing_noop.snapshot_id.is_none());
        assert_eq!(existing_noop.data["unchanged"], json!(true));

        // 4. Rejects reserved assets paths (case-insensitive), hidden segments, traversal, and colliding files
        for bad_path in [
            "assets",
            "assets/sub",
            "ASSETS/Sub",
            "../outside",
            ".hidden",
            "ExistingParent/.hidden",
            "",
            "ExistingParent/keep.md",
            "ExistingParent/keep.md/child",
        ] {
            let res = execute_vault_tool_with_deps(
                &fs,
                &db,
                &tracker,
                &snapshots,
                "create_folder",
                json!({ "folder_rel": bad_path }),
                false,
            );
            assert!(
                res.is_err(),
                "expected create_folder to reject invalid path '{bad_path}'"
            );
        }
    }

    #[test]
    fn test_create_folder_rejects_windows_reserved_stems_symlinks_and_rolls_back_mid_loop_failures() {
        let tmp = tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        std::fs::create_dir_all(&vault_dir).unwrap();
        let fs = VaultFs::open(vault_dir).unwrap();
        let db = VaultDb::open_in_memory().unwrap();
        let tracker = SelfWriteTracker::default();
        let snapshots = SnapshotStore::default();

        // 1. Windows reserved device stems (case-insensitive, with or without extension) are rejected
        for reserved in ["CON", "Projects/nul.txt", "com1", "LPT9", "aux.md"] {
            let res = execute_vault_tool_with_deps(
                &fs,
                &db,
                &tracker,
                &snapshots,
                "create_folder",
                json!({ "folder_rel": reserved }),
                false,
            );
            assert!(
                res.is_err(),
                "expected create_folder to reject reserved Windows stem '{reserved}'"
            );
        }
        assert!(!fs.root().join("Projects").exists());

        // Non-reserved prefixes like "console" remain allowed
        let ok_res = execute_vault_tool_with_deps(
            &fs,
            &db,
            &tracker,
            &snapshots,
            "create_folder",
            json!({ "folder_rel": "console" }),
            false,
        )
        .unwrap();
        assert!(ok_res.applied);
        assert!(fs.root().join("console").is_dir());

        // 2. Mid-loop create_dir failure rolls back all newly created parent directories cleanly
        let segs = vec![
            (fs.root().join("RollbackA"), "RollbackA".to_string()),
            (fs.root().join("RollbackA").join("Sub"), "RollbackA/Sub".to_string()),
            (
                fs.root().join("RollbackA").join("Sub").join("Leaf"),
                "RollbackA/Sub/Leaf".to_string(),
            ),
        ];
        let mut step = 0usize;
        let rollback_err = create_folder_segments(&segs, "RollbackA/Sub/Leaf", |seg_abs| {
            step += 1;
            if step < 3 {
                std::fs::create_dir(seg_abs)
            } else {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "simulated mid-loop failure",
                ))
            }
        })
        .unwrap_err();
        assert!(rollback_err.contains("RollbackA/Sub/Leaf"));
        assert!(!fs.root().join("RollbackA").join("Sub").exists());
        assert!(!fs.root().join("RollbackA").exists());

        // 3. AlreadyExists race against a non-directory rolls back earlier created parent directories
        let collision_file = fs.root().join("existing_file");
        std::fs::write(&collision_file, "not a dir").unwrap();
        let race_segs = vec![
            (fs.root().join("RaceParent"), "RaceParent".to_string()),
            (collision_file.clone(), "existing_file".to_string()),
        ];
        let race_err = create_folder_segments(&race_segs, "RaceParent/existing_file", |seg_abs| {
            std::fs::create_dir(seg_abs)
        })
        .unwrap_err();
        assert!(race_err.contains("already exists and is not a directory"));
        assert!(!fs.root().join("RaceParent").exists());

        // 4. Dangling symlink is rejected cleanly via symlink_metadata without following the target
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(
                fs.root().join("nonexistent_target"),
                fs.root().join("dangling_link"),
            )
            .unwrap();
            let sym_err = execute_vault_tool_with_deps(
                &fs,
                &db,
                &tracker,
                &snapshots,
                "create_folder",
                json!({ "folder_rel": "dangling_link/child" }),
                false,
            )
            .unwrap_err();
            assert!(sym_err.contains("already exists and is not a directory"));
        }
    }
}
