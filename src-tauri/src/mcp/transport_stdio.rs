use crate::mcp::types::{
    build_method_not_found_response, InitializeParams, InitializeResult, JsonRpcId,
    JsonRpcNotification, JsonRpcRequest, JsonRpcResponse, McpError,
};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot, Mutex as AsyncMutex};
use tokio::task::JoinHandle;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const SHUTDOWN_WAIT_TIMEOUT: Duration = Duration::from_millis(500);
const MAX_STDERR_LINES: usize = 20;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

enum WriterCommand {
    Line(String),
    CloseStdin,
}

type PendingMap = Arc<StdMutex<HashMap<String, oneshot::Sender<Result<Value, McpError>>>>>;

pub struct StdioTransport {
    next_id: AtomicI64,
    pending: PendingMap,
    writer_tx: mpsc::UnboundedSender<WriterCommand>,
    stderr_tail: Arc<StdMutex<VecDeque<String>>>,
    child: AsyncMutex<Option<Child>>,
    pid: Option<u32>,
    #[cfg(windows)]
    used_cmd_wrapper: bool,
    reader_handle: JoinHandle<()>,
    stderr_handle: JoinHandle<()>,
    writer_handle: JoinHandle<()>,
}

impl StdioTransport {
    /// Spawn a child process for `stdio` MCP communication and execute the
    /// `initialize` -> `notifications/initialized` handshake.
    pub async fn connect(
        command: &str,
        args: &[String],
        env: &BTreeMap<String, String>,
    ) -> Result<(Self, InitializeResult), McpError> {
        let trimmed_cmd = command.trim();
        if trimmed_cmd.is_empty() {
            return Err(McpError::InvalidConfig(
                "stdio command must not be empty".into(),
            ));
        }
        if trimmed_cmd.contains(['\0', '\r', '\n']) || args.iter().any(|a| a.contains('\0')) {
            return Err(McpError::InvalidConfig(
                "stdio command and args must not contain NUL (or newline in command)".into(),
            ));
        }
        let (mut cmd, used_cmd_wrapper) = build_command(trimmed_cmd, args, env)?;
        let _ = used_cmd_wrapper;
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd.spawn().map_err(|e| {
            McpError::Transport(format!("failed to spawn MCP stdio command '{trimmed_cmd}': {e}"))
        })?;

        let pid = child.id();
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| McpError::Transport("failed to capture child stdin".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| McpError::Transport("failed to capture child stdout".into()))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| McpError::Transport("failed to capture child stderr".into()))?;

        let pending: PendingMap = Arc::new(StdMutex::new(HashMap::new()));
        let stderr_tail: Arc<StdMutex<VecDeque<String>>> =
            Arc::new(StdMutex::new(VecDeque::with_capacity(MAX_STDERR_LINES)));
        let (writer_tx, mut writer_rx) = mpsc::unbounded_channel::<WriterCommand>();

        let writer_handle = tokio::spawn(async move {
            let mut stdin_opt = Some(stdin);
            while let Some(cmd) = writer_rx.recv().await {
                match cmd {
                    WriterCommand::Line(line) => {
                        if let Some(ref mut w) = stdin_opt {
                            if w.write_all(line.as_bytes()).await.is_err()
                                || w.write_all(b"\n").await.is_err()
                                || w.flush().await.is_err()
                            {
                                break;
                            }
                        } else {
                            break;
                        }
                    }
                    WriterCommand::CloseStdin => {
                        if let Some(mut w) = stdin_opt.take() {
                            let _ = w.flush().await;
                            let _ = w.shutdown().await;
                        }
                        break;
                    }
                }
            }
        });

        let stderr_tail_bg = stderr_tail.clone();
        let stderr_handle = tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let mut guard = stderr_tail_bg.lock().unwrap_or_else(|p| p.into_inner());
                if guard.len() >= MAX_STDERR_LINES {
                    guard.pop_front();
                }
                guard.push_back(line);
            }
        });

        let pending_reader = pending.clone();
        let writer_tx_reader = writer_tx.clone();
        let stderr_tail_reader = stderr_tail.clone();
        let reader_handle = tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                handle_incoming_jsonrpc(val, &pending_reader, &writer_tx_reader);
            }

            // Fail any remaining pending callers immediately on EOF.
            let stderr_note = format_stderr_note(&stderr_tail_reader);
            let mut guard = pending_reader.lock().unwrap_or_else(|p| p.into_inner());
            for (_, tx) in guard.drain() {
                let _ = tx.send(Err(McpError::Transport(format!(
                    "MCP stdio server closed stdout{stderr_note}"
                ))));
            }
        });

        let transport = Self {
            next_id: AtomicI64::new(1),
            pending,
            writer_tx,
            stderr_tail,
            child: AsyncMutex::new(Some(child)),
            pid,
            #[cfg(windows)]
            used_cmd_wrapper,
            reader_handle,
            stderr_handle,
            writer_handle,
        };

        let init_params = serde_json::to_value(InitializeParams::default())
            .map_err(|e| McpError::Transport(format!("failed to encode initialize params: {e}")))?;
        let init_val = transport.request("initialize", Some(init_params)).await?;
        let init_result: InitializeResult = serde_json::from_value(init_val).map_err(|e| {
            McpError::Transport(format!("invalid MCP initialize response: {e}"))
        })?;

        transport.notify("notifications/initialized", None).await?;
        Ok((transport, init_result))
    }

    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    pub async fn request(&self, method: &str, params: Option<Value>) -> Result<Value, McpError> {
        let id_num = self.next_id.fetch_add(1, Ordering::SeqCst);
        let id = JsonRpcId::Number(id_num);
        let key = id.canonical_key();
        let req = JsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id,
            method: method.to_string(),
            params,
        };
        let serialized = serde_json::to_string(&req)
            .map_err(|e| McpError::Transport(format!("failed to serialize request: {e}")))?;

        let (tx, rx) = oneshot::channel();
        {
            let mut guard = self.pending.lock().unwrap_or_else(|p| p.into_inner());
            guard.insert(key.clone(), tx);
        }

        if self.writer_tx.send(WriterCommand::Line(serialized)).is_err() {
            let mut guard = self.pending.lock().unwrap_or_else(|p| p.into_inner());
            guard.remove(&key);
            let note = format_stderr_note(&self.stderr_tail);
            return Err(McpError::Transport(format!(
                "MCP stdio process stdin is closed{note}"
            )));
        }

        match tokio::time::timeout(REQUEST_TIMEOUT, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => {
                let note = format_stderr_note(&self.stderr_tail);
                Err(McpError::Transport(format!(
                    "MCP stdio request '{method}' aborted before response{note}"
                )))
            }
            Err(_) => {
                let mut guard = self.pending.lock().unwrap_or_else(|p| p.into_inner());
                guard.remove(&key);
                Err(McpError::Timeout(format!(
                    "MCP stdio request '{method}' timed out"
                )))
            }
        }
    }

    pub async fn notify(&self, method: &str, params: Option<Value>) -> Result<(), McpError> {
        let notif = JsonRpcNotification {
            jsonrpc: "2.0".to_string(),
            method: method.to_string(),
            params,
        };
        let serialized = serde_json::to_string(&notif)
            .map_err(|e| McpError::Transport(format!("failed to serialize notification: {e}")))?;
        self.writer_tx
            .send(WriterCommand::Line(serialized))
            .map_err(|_| McpError::Transport("MCP stdio process stdin is closed".into()))
    }

    pub async fn close(&self) -> Result<(), McpError> {
        let _ = self.writer_tx.send(WriterCommand::CloseStdin);
        let mut child_guard = self.child.lock().await;
        if let Some(mut child) = child_guard.take() {
            let wait_res = tokio::time::timeout(SHUTDOWN_WAIT_TIMEOUT, child.wait()).await;
            if wait_res.is_err() {
                #[cfg(windows)]
                if self.used_cmd_wrapper {
                    if let Some(pid) = child.id() {
                        kill_windows_tree(pid);
                    }
                }
                let _ = child.kill().await;
            }
        }
        self.reader_handle.abort();
        self.stderr_handle.abort();
        self.writer_handle.abort();
        self.fail_all_pending("MCP stdio connection closed");
        Ok(())
    }

    fn fail_all_pending(&self, reason: &str) {
        let mut guard = self.pending.lock().unwrap_or_else(|p| p.into_inner());
        for (_, tx) in guard.drain() {
            let _ = tx.send(Err(McpError::Transport(reason.to_string())));
        }
    }
}

impl Drop for StdioTransport {
    fn drop(&mut self) {
        let _ = self.writer_tx.send(WriterCommand::CloseStdin);
        self.reader_handle.abort();
        self.stderr_handle.abort();
        self.writer_handle.abort();
        self.fail_all_pending("MCP stdio transport dropped");

        if let Ok(mut guard) = self.child.try_lock() {
            if let Some(mut child) = guard.take() {
                #[cfg(windows)]
                if self.used_cmd_wrapper {
                    if let Some(pid) = child.id() {
                        kill_windows_tree(pid);
                    }
                }
                let _ = child.start_kill();
                drop(child);
            }
        }
    }
}

fn handle_incoming_jsonrpc(
    val: Value,
    pending: &PendingMap,
    writer_tx: &mpsc::UnboundedSender<WriterCommand>,
) {
    let method_opt = val.get("method").and_then(Value::as_str);
    let id_opt = val
        .get("id")
        .filter(|v| !v.is_null())
        .and_then(|v| serde_json::from_value::<JsonRpcId>(v.clone()).ok());

    match (id_opt, method_opt) {
        // Server-initiated request
        (Some(id), Some(method)) => {
            let reply = if method == "ping" {
                serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {},
                })
            } else {
                build_method_not_found_response(id, method)
            };
            if let Ok(line) = serde_json::to_string(&reply) {
                let _ = writer_tx.send(WriterCommand::Line(line));
            }
        }
        // JSON-RPC response to our outbound request
        (Some(id), None) => {
            let key = id.canonical_key();
            let tx_opt = {
                let mut guard = pending.lock().unwrap_or_else(|p| p.into_inner());
                guard.remove(&key)
            };
            if let Some(tx) = tx_opt {
                if let Ok(resp) = serde_json::from_value::<JsonRpcResponse>(val) {
                    if let Some(err) = resp.error {
                        let _ = tx.send(Err(McpError::JsonRpc {
                            code: err.code,
                            message: err.message,
                            data: err.data,
                        }));
                    } else {
                        let _ = tx.send(Ok(resp.result.unwrap_or(Value::Null)));
                    }
                } else {
                    let _ = tx.send(Err(McpError::Transport(
                        "malformed JSON-RPC response from stdio server".into(),
                    )));
                }
            }
        }
        // Server notification or message without id — safely ignored
        _ => {}
    }
}

fn format_stderr_note(stderr_tail: &Arc<StdMutex<VecDeque<String>>>) -> String {
    let guard = stderr_tail.lock().unwrap_or_else(|p| p.into_inner());
    if guard.is_empty() {
        return String::new();
    }
    let joined = guard.iter().cloned().collect::<Vec<_>>().join(" | ");
    let preview: String = joined.chars().take(400).collect();
    format!(" (stderr: {preview})")
}

fn build_command(
    command: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
) -> Result<(Command, bool), McpError> {
    #[cfg(windows)]
    {
        if let Some(cmd_batch) = resolve_windows_batch_in_path(command) {
            if args.iter().any(|a| a.contains(['\0', '\r', '\n'])) {
                return Err(McpError::InvalidConfig(
                    "Windows batch (.cmd/.bat) arguments must not contain newline or NUL characters"
                        .into(),
                ));
            }
            let mut cmd = Command::new("cmd.exe");
            cmd.arg("/D")
                .arg("/S")
                .arg("/C")
                .raw_arg(build_windows_cmd_shell_line(&cmd_batch, args));
            cmd.envs(env);
            cmd.creation_flags(CREATE_NO_WINDOW);
            return Ok((cmd, true));
        }
        let mut cmd = Command::new(command);
        cmd.args(args);
        cmd.envs(env);
        cmd.creation_flags(CREATE_NO_WINDOW);
        Ok((cmd, false))
    }
    #[cfg(not(windows))]
    {
        let mut cmd = Command::new(command);
        cmd.args(args);
        cmd.envs(env);
        Ok((cmd, false))
    }
}

#[cfg(windows)]
fn quote_windows_cmd_token(token: &str, force_quote: bool) -> String {
    let needs_quotes = force_quote
        || token.is_empty()
        || token.chars().any(|c| {
            c.is_whitespace()
                || matches!(
                    c,
                    '"' | '&' | '|' | '<' | '>' | '^' | '%' | '!' | '(' | ')' | ';' | ',' | '='
                )
        });
    if !needs_quotes {
        return token.to_string();
    }
    let mut out = String::with_capacity(token.len() + 4);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in token.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

#[cfg(windows)]
fn build_windows_cmd_shell_line(cmd_batch: &std::path::Path, args: &[String]) -> String {
    let mut tokens = Vec::with_capacity(1 + args.len());
    tokens.push(quote_windows_cmd_token(&cmd_batch.to_string_lossy(), true));
    for arg in args {
        tokens.push(quote_windows_cmd_token(arg, false));
    }
    format!("\"{}\"", tokens.join(" "))
}

#[cfg(windows)]
fn resolve_windows_batch_in_path(command: &str) -> Option<PathBuf> {
    let path = std::path::Path::new(command);
    if path.components().count() > 1 || path.extension().is_some() {
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(str::to_ascii_lowercase);
        if matches!(ext.as_deref(), Some("cmd" | "bat")) {
            return Some(path.to_path_buf());
        }
        return None;
    }

    let path_env = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_env) {
        if dir.join(format!("{command}.exe")).is_file()
            || dir.join(format!("{command}.com")).is_file()
        {
            return None;
        }
        let cmd_candidate = dir.join(format!("{command}.cmd"));
        if cmd_candidate.is_file() {
            return Some(cmd_candidate);
        }
        let bat_candidate = dir.join(format!("{command}.bat"));
        if bat_candidate.is_file() {
            return Some(bat_candidate);
        }
    }
    None
}

#[cfg(windows)]
fn kill_windows_tree(pid: u32) {
    use std::os::windows::process::CommandExt;
    let _ = std::process::Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn test_stdio_transport_handshake_tools_resources_prompts() {
        let server_script = r#"
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let initializedNotified = false;
let samplingErrorCode = null;
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === 999 && msg.error) {
    samplingErrorCode = msg.error.code;
    return;
  }
  if (msg.method === 'initialize') {
    if (msg.params && msg.params.capabilities && msg.params.capabilities.sampling !== undefined) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'sampling must be omitted' } });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: 'mock-stdio', version: '1.0.0' }
      }
    });
  } else if (msg.method === 'notifications/initialized') {
    initializedNotified = true;
    send({ jsonrpc: '2.0', id: 999, method: 'sampling/createMessage', params: { messages: [] } });
  } else if (msg.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{ name: 'echo', description: 'Echo text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }]
      }
    });
  } else if (msg.method === 'tools/call') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: `${msg.params.arguments.text}|init=${initializedNotified}|sampling=${samplingErrorCode}` }],
        isError: false
      }
    });
  } else if (msg.method === 'resources/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        resources: [{ uri: 'memo://readme', name: 'Readme', mimeType: 'text/markdown' }]
      }
    });
  } else if (msg.method === 'resources/templates/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { resourceTemplates: [] } });
  } else if (msg.method === 'resources/read') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        contents: [{ uri: msg.params.uri, mimeType: 'text/markdown', text: '# Hello Stdio' }]
      }
    });
  } else if (msg.method === 'prompts/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        prompts: [{ name: 'greet', description: 'Greet user', arguments: [{ name: 'user', required: true }] }]
      }
    });
  } else if (msg.method === 'prompts/get') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        description: 'Greeting prompt',
        messages: [{ role: 'user', content: { type: 'text', text: `Hello ${msg.params.arguments.user}` } }]
      }
    });
  }
});
"#;

        let args = vec!["-e".to_string(), server_script.to_string()];
        let env = BTreeMap::new();
        let (transport, init) = StdioTransport::connect("node", &args, &env).await.unwrap();
        assert_eq!(init.protocol_version, "2025-03-26");
        let child_pid = transport.pid().expect("child PID should exist");

        let tools_val = transport.request("tools/list", None).await.unwrap();
        assert_eq!(tools_val["tools"][0]["name"], "echo");

        // Give node event loop a brief tick to finish processing sampling rejection before tools/call reads samplingErrorCode
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let call_val = transport
            .request(
                "tools/call",
                Some(json!({ "name": "echo", "arguments": { "text": "ping" } })),
            )
            .await
            .unwrap();
        assert_eq!(
            call_val["content"][0]["text"],
            "ping|init=true|sampling=-32601"
        );

        let res_list = transport.request("resources/list", None).await.unwrap();
        assert_eq!(res_list["resources"][0]["uri"], "memo://readme");

        let res_read = transport
            .request("resources/read", Some(json!({ "uri": "memo://readme" })))
            .await
            .unwrap();
        assert_eq!(res_read["contents"][0]["text"], "# Hello Stdio");

        let prompt_list = transport.request("prompts/list", None).await.unwrap();
        assert_eq!(prompt_list["prompts"][0]["name"], "greet");

        let prompt_get = transport
            .request(
                "prompts/get",
                Some(json!({ "name": "greet", "arguments": { "user": "Ada" } })),
            )
            .await
            .unwrap();
        assert_eq!(prompt_get["messages"][0]["content"]["text"], "Hello Ada");

        drop(transport);

        // Verify child process is cleanly terminated after drop
        let mut exited = false;
        for _ in 0..30 {
            if !is_pid_running(child_pid) {
                exited = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(exited, "child process {child_pid} still running after drop");
    }

    fn is_pid_running(pid: u32) -> bool {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let out = std::process::Command::new("tasklist")
                .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
                .creation_flags(CREATE_NO_WINDOW)
                .output();
            match out {
                Ok(o) => {
                    let stdout = String::from_utf8_lossy(&o.stdout);
                    stdout.contains(&format!("\"{pid}\""))
                }
                Err(_) => false,
            }
        }
        #[cfg(not(windows))]
        {
            std::path::Path::new(&format!("/proc/{pid}")).exists()
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn test_windows_cmd_batch_with_spaces_in_path_and_args() {
        let tmp = tempfile::tempdir().unwrap();
        let spaced_dir = tmp.path().join("dir with spaces");
        std::fs::create_dir_all(&spaced_dir).unwrap();

        let js_path = spaced_dir.join("echo server.js");
        let js_code = r#"
const readline = require('readline');
const argVal = process.argv[2] || '';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } });
  } else if (msg.method === 'tools/call') {
    send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: argVal }], isError: false } });
  }
});
"#;
        std::fs::write(&js_path, js_code).unwrap();

        let cmd_path = spaced_dir.join("launch server.cmd");
        let cmd_contents = format!("@echo off\r\nnode \"{}\" %*\r\n", js_path.display());
        std::fs::write(&cmd_path, cmd_contents).unwrap();

        let args = vec!["hello world with spaces".to_string()];
        let (transport, init) = StdioTransport::connect(
            &cmd_path.to_string_lossy(),
            &args,
            &BTreeMap::new(),
        )
        .await
        .unwrap();
        assert_eq!(init.protocol_version, "2025-03-26");

        let res = transport
            .request(
                "tools/call",
                Some(json!({ "name": "echo", "arguments": {} })),
            )
            .await
            .unwrap();
        assert_eq!(res["content"][0]["text"], "hello world with spaces");
        transport.close().await.unwrap();
    }
}
