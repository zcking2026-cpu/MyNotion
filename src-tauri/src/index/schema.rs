use rusqlite::Connection;

pub const GLOBAL_SCHEMA_VERSION: i32 = 1;
pub const VAULT_SCHEMA_VERSION: i32 = 2;

fn configure_connection(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.execute_batch(
        "
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
        ",
    )
}

/// Initialize the global AppData SQLite schema (`global.sqlite`).
pub fn init_global_schema(conn: &Connection) -> Result<(), rusqlite::Error> {
    configure_connection(conn)?;
    conn.execute_batch(&format!(
        "
        CREATE TABLE IF NOT EXISTS global_settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS recent_vaults (
            vault_hash TEXT PRIMARY KEY,
            root_path TEXT NOT NULL,
            display_name TEXT NOT NULL,
            last_opened_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS llm_providers (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            kind TEXT NOT NULL,
            base_url TEXT NOT NULL,
            model_id TEXT NOT NULL,
            context_window INTEGER,
            temperature REAL,
            has_api_key INTEGER NOT NULL DEFAULT 0,
            is_default INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS mcp_servers (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            transport TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            command TEXT,
            args_json TEXT NOT NULL DEFAULT '[]',
            env_json TEXT NOT NULL DEFAULT '{{}}',
            url TEXT,
            headers_json TEXT NOT NULL DEFAULT '{{}}',
            auth_type TEXT NOT NULL DEFAULT 'none',
            oauth_client_id TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );

        PRAGMA user_version = {GLOBAL_SCHEMA_VERSION};
        "
    ))?;

    // Ensure args_json default is '[]' for freshly created rows if needed by patching via schema check.
    Ok(())
}

/// Rebuild FTS5 entries from already-indexed `notes` and `headings` rows when upgrading from v1.
fn rebuild_fts_from_existing_notes(conn: &Connection) -> Result<(), rusqlite::Error> {
    let mut notes_stmt = conn.prepare(
        "SELECT rel_path, title, tags_json, plain_text FROM notes",
    )?;
    let notes_rows: Vec<(String, String, String, String)> = notes_stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(notes_stmt);

    if notes_rows.is_empty() {
        return Ok(());
    }

    let mut heading_stmt = conn.prepare(
        "SELECT text FROM headings WHERE rel_path = ?1 ORDER BY line_no ASC, id ASC",
    )?;
    let mut insert_stmt = conn.prepare(
        "INSERT INTO notes_fts (rel_path, title, tags, headings, plain_text)
         VALUES (?1, ?2, ?3, ?4, ?5)",
    )?;

    for (rel_path, title, tags_json, plain_text) in notes_rows {
        let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
        let tags_fts = tags.join(" ");
        let headings: Vec<String> = heading_stmt
            .query_map([&rel_path], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let headings_fts = headings.join(" ");
        insert_stmt.execute(rusqlite::params![
            rel_path,
            title,
            tags_fts,
            headings_fts,
            plain_text,
        ])?;
    }

    Ok(())
}

/// Initialize the per-vault AppData SQLite + FTS5 schema (`index.sqlite`).
pub fn init_vault_schema(conn: &Connection) -> Result<(), rusqlite::Error> {
    configure_connection(conn)?;
    let existing_version: i32 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    let rebuild_fts = existing_version > 0 && existing_version < VAULT_SCHEMA_VERSION;
    if rebuild_fts {
        conn.execute_batch("DROP TABLE IF EXISTS notes_fts;")?;
    }

    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS notes (
            rel_path TEXT PRIMARY KEY,
            file_stem TEXT NOT NULL,
            folder_rel TEXT NOT NULL,
            title TEXT NOT NULL,
            icon TEXT,
            frontmatter_json TEXT NOT NULL DEFAULT '{}',
            tags_json TEXT NOT NULL DEFAULT '[]',
            plain_text TEXT NOT NULL DEFAULT '',
            content_hash TEXT NOT NULL,
            mtime_ms INTEGER NOT NULL,
            indexed_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_notes_folder ON notes(folder_rel);
        CREATE INDEX IF NOT EXISTS idx_notes_stem ON notes(file_stem);
        CREATE INDEX IF NOT EXISTS idx_notes_title ON notes(title);

        CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
            rel_path UNINDEXED,
            title,
            tags,
            headings,
            plain_text,
            tokenize='unicode61 tokenchars ''_'''
        );

        CREATE TABLE IF NOT EXISTS wikilinks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            source_rel_path TEXT NOT NULL REFERENCES notes(rel_path) ON DELETE CASCADE,
            target_raw TEXT NOT NULL,
            target_norm TEXT NOT NULL,
            alias TEXT,
            line_no INTEGER NOT NULL,
            context_line TEXT NOT NULL DEFAULT ''
        );

        CREATE INDEX IF NOT EXISTS idx_wikilinks_source ON wikilinks(source_rel_path);
        CREATE INDEX IF NOT EXISTS idx_wikilinks_target_norm ON wikilinks(target_norm);

        CREATE TABLE IF NOT EXISTS tasks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            rel_path TEXT NOT NULL REFERENCES notes(rel_path) ON DELETE CASCADE,
            line_no INTEGER NOT NULL,
            text TEXT NOT NULL,
            checked INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_tasks_rel_path ON tasks(rel_path);
        CREATE INDEX IF NOT EXISTS idx_tasks_checked ON tasks(checked);

        CREATE TABLE IF NOT EXISTS headings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            rel_path TEXT NOT NULL REFERENCES notes(rel_path) ON DELETE CASCADE,
            level INTEGER NOT NULL,
            text TEXT NOT NULL,
            slug TEXT NOT NULL,
            line_no INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_headings_rel_path ON headings(rel_path);

        CREATE TABLE IF NOT EXISTS folder_views (
            folder_rel TEXT PRIMARY KEY,
            schema_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ui_state (
            scope TEXT NOT NULL,
            key TEXT NOT NULL,
            value_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (scope, key)
        );

        CREATE TABLE IF NOT EXISTS chat_sessions (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            provider_id TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS chat_messages (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
            seq INTEGER NOT NULL,
            role TEXT NOT NULL,
            content_json TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, seq);

        CREATE TABLE IF NOT EXISTS tool_approvals (
            tool_id TEXT PRIMARY KEY,
            policy TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS mcp_vault_overrides (
            server_id TEXT PRIMARY KEY,
            enabled INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS note_versions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            rel_path TEXT NOT NULL,
            content TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            byte_len INTEGER NOT NULL,
            reason TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_note_versions_path_time
            ON note_versions(rel_path, created_at DESC, id DESC);
        ",
    )?;

    if rebuild_fts {
        rebuild_fts_from_existing_notes(conn)?;
    }

    conn.execute_batch(&format!("PRAGMA user_version = {VAULT_SCHEMA_VERSION};"))
}
