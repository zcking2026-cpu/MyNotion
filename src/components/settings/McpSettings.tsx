import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Eye,
  FileCode,
  KeyRound,
  Loader2,
  Lock,
  MessageSquareCode,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Save,
  Shield,
  SlidersHorizontal,
  Trash2,
  Unplug,
  Wrench,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ApprovalPolicy } from "../../lib/ai/types";
import type { McpConnectionState, McpServerStatusInfo } from "../../lib/tauri";
import { buildConfigJsonFromServers, useMcpStore } from "../../stores/mcpStore";
import { useVaultStore } from "../../stores/vaultStore";

type McpEditorMode = "form" | "json";

interface KeyValueDraft {
  id: string;
  key: string;
  plainValue: string;
  secretPlaceholder: string | null;
}

interface ServerDraft {
  id: string;
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  command: string;
  argsText: string;
  env: KeyValueDraft[];
  url: string;
  headers: KeyValueDraft[];
  authType: "none" | "headers" | "oauth";
  oauthClientId: string;
}

let draftRowCounter = 0;
function nextDraftRowId(prefix: string): string {
  draftRowCounter += 1;
  return `${prefix}-${draftRowCounter}`;
}

function hasSecretPlaceholder(value: string): boolean {
  return /\$\{secret:[^}]+\}/.test(value);
}

function isSensitiveKeyName(key: string): boolean {
  const upper = key.trim().toUpperCase();
  return (
    upper === "AUTHORIZATION" ||
    upper.includes("TOKEN") ||
    upper.includes("KEY") ||
    upper.includes("SECRET") ||
    upper.includes("PASSWORD")
  );
}

function recordToKeyValueDrafts(
  map: Record<string, string> | undefined,
  prefix: string,
): KeyValueDraft[] {
  if (!map) {
    return [];
  }
  return Object.entries(map).map(([key, value]) => {
    const strVal = String(value ?? "");
    const isPlaceholder = hasSecretPlaceholder(strVal);
    return {
      id: nextDraftRowId(prefix),
      key,
      plainValue: isPlaceholder ? "" : strVal,
      secretPlaceholder: isPlaceholder ? strVal : null,
    };
  });
}

function keyValueDraftsToRecord(rows: KeyValueDraft[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const cleanKey = row.key.trim();
    if (!cleanKey) {
      continue;
    }
    if (row.secretPlaceholder && row.plainValue.trim() === "") {
      out[cleanKey] = row.secretPlaceholder;
    } else {
      out[cleanKey] = row.plainValue;
    }
  }
  return out;
}

function emptyServerDraft(): ServerDraft {
  return {
    id: "",
    name: "",
    transport: "stdio",
    enabled: true,
    command: "",
    argsText: "",
    env: [],
    url: "",
    headers: [],
    authType: "none",
    oauthClientId: "",
  };
}

function parseArgsArray(rawArgs: unknown): string[] {
  if (!Array.isArray(rawArgs)) {
    return [];
  }
  return rawArgs
    .filter((item) => item !== null && item !== undefined)
    .map((item) => String(item));
}

function parseRawConfigJson(rawJson: string):
  | { ok: true; drafts: ServerDraft[] }
  | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "MCP config root must be a JSON object." };
  }

  const root = parsed as Record<string, unknown>;
  const mcpServers = root.mcpServers;
  if (
    !mcpServers ||
    typeof mcpServers !== "object" ||
    Array.isArray(mcpServers)
  ) {
    return {
      ok: false,
      error: 'JSON must contain a top-level "mcpServers" object.',
    };
  }

  const drafts: ServerDraft[] = [];
  for (const [rawId, rawEntry] of Object.entries(
    mcpServers as Record<string, unknown>,
  )) {
    const id = rawId.trim();
    if (!id) {
      return {
        ok: false,
        error: 'Server ID inside "mcpServers" cannot be empty.',
      };
    }
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      return {
        ok: false,
        error: `Entry for server '${id}' must be a JSON object.`,
      };
    }
    const entry = rawEntry as Record<string, unknown>;
    const command =
      typeof entry.command === "string" ? entry.command.trim() : "";
    const url = typeof entry.url === "string" ? entry.url.trim() : "";
    const rawTransport =
      typeof entry.transport === "string"
        ? entry.transport
        : typeof entry.type === "string"
          ? entry.type
          : "";
    const transport: "stdio" | "http" =
      rawTransport.toLowerCase() === "http" ||
      rawTransport.toLowerCase() === "streamable_http" ||
      rawTransport.toLowerCase() === "streamable-http" ||
      rawTransport.toLowerCase() === "sse" ||
      (!rawTransport && Boolean(url) && !command)
        ? "http"
        : "stdio";

    const name =
      typeof entry.name === "string" && entry.name.trim()
        ? entry.name.trim()
        : id;
    const enabled =
      typeof entry.enabled === "boolean"
        ? entry.enabled
        : typeof entry.disabled === "boolean"
          ? !entry.disabled
          : true;

    const args = parseArgsArray(entry.args);
    const rawEnv =
      entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)
        ? Object.fromEntries(
            Object.entries(entry.env as Record<string, unknown>).map(
              ([k, v]) => [k, v == null ? "" : String(v)],
            ),
          )
        : undefined;
    const rawHeaders =
      entry.headers &&
      typeof entry.headers === "object" &&
      !Array.isArray(entry.headers)
        ? Object.fromEntries(
            Object.entries(entry.headers as Record<string, unknown>).map(
              ([k, v]) => [k, v == null ? "" : String(v)],
            ),
          )
        : undefined;

    const oauthClientId =
      typeof entry.oauthClientId === "string"
        ? entry.oauthClientId.trim()
        : typeof entry.oauth_client_id === "string"
          ? entry.oauth_client_id.trim()
          : "";

    const rawAuthType =
      typeof entry.authType === "string"
        ? entry.authType.toLowerCase()
        : typeof entry.auth_type === "string"
          ? entry.auth_type.toLowerCase()
          : "";

    let authType: "none" | "headers" | "oauth" = "none";
    if (
      rawAuthType === "oauth" ||
      rawAuthType === "oauth2" ||
      rawAuthType === "oauth2.1"
    ) {
      authType = "oauth";
    } else if (
      rawAuthType === "headers" ||
      rawAuthType === "header" ||
      rawAuthType === "api_key" ||
      rawAuthType === "bearer"
    ) {
      authType = "headers";
    } else if (!rawAuthType) {
      if (oauthClientId) {
        authType = "oauth";
      } else if (rawHeaders && Object.keys(rawHeaders).length > 0) {
        authType = "headers";
      }
    }

    drafts.push({
      id,
      name,
      transport,
      enabled,
      command,
      argsText: args.join("\n"),
      env: recordToKeyValueDrafts(rawEnv, "env"),
      url,
      headers: recordToKeyValueDrafts(rawHeaders, "hdr"),
      authType,
      oauthClientId,
    });
  }

  return { ok: true, drafts };
}

function serverStatusToDraft(srv: McpServerStatusInfo): ServerDraft {
  return {
    id: srv.id,
    name: srv.name,
    transport: srv.transport,
    enabled: srv.enabled,
    command: srv.command ?? "",
    argsText: (srv.args ?? []).join("\n"),
    env: recordToKeyValueDrafts(srv.env, "env"),
    url: srv.url ?? "",
    headers: recordToKeyValueDrafts(srv.headers, "hdr"),
    authType: srv.auth_type,
    oauthClientId: srv.oauth_client_id ?? "",
  };
}

function serializeServerDraftsToJson(drafts: ServerDraft[]): string {
  const mcpServers: Record<string, Record<string, unknown>> = {};
  const sorted = [...drafts].sort((a, b) => a.id.localeCompare(b.id));

  for (const draft of sorted) {
    const id = draft.id.trim();
    if (!id) {
      continue;
    }
    const entry: Record<string, unknown> = {};
    const cleanName = draft.name.trim();
    if (cleanName && cleanName !== id) {
      entry.name = cleanName;
    }
    if (!draft.enabled) {
      entry.enabled = false;
    }

    if (draft.transport === "stdio") {
      entry.command = draft.command.trim();
      const args = draft.argsText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (args.length > 0) {
        entry.args = args;
      }
    } else {
      entry.url = draft.url.trim();
      const headers = keyValueDraftsToRecord(draft.headers);
      if (Object.keys(headers).length > 0) {
        entry.headers = headers;
      }
      if (draft.authType === "oauth") {
        entry.authType = "oauth";
      } else if (draft.authType === "headers") {
        entry.authType = "headers";
      }
      if (draft.oauthClientId.trim()) {
        entry.oauthClientId = draft.oauthClientId.trim();
      }
    }

    const env = keyValueDraftsToRecord(draft.env);
    if (Object.keys(env).length > 0) {
      entry.env = env;
    }

    mcpServers[id] = entry;
  }

  return JSON.stringify({ mcpServers }, null, 2);
}

function validateServerDraft(
  draft: ServerDraft,
  existingIds: Set<string>,
  originalId: string | null,
): string | null {
  const cleanId = draft.id.trim();
  if (!cleanId) {
    return "Server ID is required.";
  }
  if (cleanId !== originalId && existingIds.has(cleanId)) {
    return `A server with ID '${cleanId}' already exists.`;
  }
  if (draft.transport === "stdio") {
    if (!draft.command.trim()) {
      return `Stdio server '${cleanId}' requires a command.`;
    }
  } else {
    const cleanUrl = draft.url.trim();
    if (!cleanUrl) {
      return `HTTP server '${cleanId}' requires a URL.`;
    }
    try {
      const parsed = new URL(cleanUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return `Server '${cleanId}' URL must use http or https.`;
      }
    } catch {
      return `Server '${cleanId}' has an invalid URL.`;
    }
  }
  return null;
}

function renderStatusBadge(status: McpConnectionState) {
  switch (status) {
    case "connected":
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="h-2.5 w-2.5" />
          <span>Connected</span>
        </span>
      );
    case "connecting":
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-[var(--mn-accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--mn-accent)]">
          <Loader2 className="h-2.5 w-2.5 animate-spin" />
          <span>Connecting</span>
        </span>
      );
    case "auth_required":
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300">
          <KeyRound className="h-2.5 w-2.5" />
          <span>Auth Required</span>
        </span>
      );
    case "error":
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-red-500/12 px-1.5 py-0.5 text-[10px] font-medium text-red-700 dark:text-red-300">
          <AlertCircle className="h-2.5 w-2.5" />
          <span>Error</span>
        </span>
      );
    case "disconnected":
    default:
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-[var(--mn-hover)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--mn-muted)]">
          <span>Disconnected</span>
        </span>
      );
  }
}

export function McpSettings() {
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const vaultHash = useVaultStore((s) => s.vaultHash);
  const vaultKey = vaultHash ?? vaultPath ?? null;

  const servers = useMcpStore((s) => s.servers);
  const configJson = useMcpStore((s) => s.configJson);
  const allCapabilities = useMcpStore((s) => s.allCapabilities);
  const toolPolicies = useMcpStore((s) => s.toolPolicies);
  const activeVaultKey = useMcpStore((s) => s.activeVaultKey);
  const isLoading = useMcpStore((s) => s.isLoading);
  const isSavingConfig = useMcpStore((s) => s.isSavingConfig);
  const busyServerIds = useMcpStore((s) => s.busyServerIds);
  const storeError = useMcpStore((s) => s.error);

  const clearError = useMcpStore((s) => s.clearError);
  const loadAll = useMcpStore((s) => s.loadAll);
  const syncVaultContext = useMcpStore((s) => s.syncVaultContext);
  const saveConfigJson = useMcpStore((s) => s.saveConfigJson);
  const connectServer = useMcpStore((s) => s.connectServer);
  const disconnectServer = useMcpStore((s) => s.disconnectServer);
  const oauthLogin = useMcpStore((s) => s.oauthLogin);
  const oauthLogout = useMcpStore((s) => s.oauthLogout);
  const setVaultOverride = useMcpStore((s) => s.setVaultOverride);
  const setToolPolicy = useMcpStore((s) => s.setToolPolicy);

  const [mode, setMode] = useState<McpEditorMode>("form");
  const modeRef = useRef<McpEditorMode>(mode);
  modeRef.current = mode;
  const [formDrafts, setFormDrafts] = useState<ServerDraft[]>([]);
  const [hasUnsavedFormEdits, setHasUnsavedFormEdits] = useState(false);
  const hasUnsavedFormEditsRef = useRef(false);
  hasUnsavedFormEditsRef.current = hasUnsavedFormEdits;
  const lastHydratedConfigRef = useRef<string | null>(null);
  const [rawJsonDraft, setRawJsonDraft] = useState(configJson);
  const [editingServerId, setEditingServerId] = useState<string | null>(null);
  const [editorDraft, setEditorDraft] = useState<ServerDraft | null>(null);
  const [addingNew, setAddingNew] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [expandedInspectors, setExpandedInspectors] = useState<
    Record<string, boolean>
  >({});

  useEffect(() => {
    if (useMcpStore.getState().activeVaultKey !== vaultKey) {
      void syncVaultContext(vaultKey);
    }
  }, [syncVaultContext, vaultKey]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    const configChanged = lastHydratedConfigRef.current !== configJson;
    if (configChanged) {
      lastHydratedConfigRef.current = configJson;
      const parsed = parseRawConfigJson(configJson);
      if (parsed.ok && parsed.drafts.length > 0) {
        setFormDrafts(parsed.drafts);
        setRawJsonDraft(configJson);
      } else if (servers.length > 0) {
        setFormDrafts(servers.map(serverStatusToDraft));
        setRawJsonDraft(buildConfigJsonFromServers(servers));
      } else {
        setFormDrafts([]);
        setRawJsonDraft(configJson);
      }
      setHasUnsavedFormEdits(false);
      return;
    }

    // `servers` changed without `configJson` changing (e.g., connect/disconnect/vault override).
    // Only backfill empty initial drafts if user does NOT have unsaved form edits.
    if (
      !hasUnsavedFormEditsRef.current &&
      formDrafts.length === 0 &&
      servers.length > 0
    ) {
      setFormDrafts(servers.map(serverStatusToDraft));
      if (modeRef.current !== "json") {
        setRawJsonDraft(buildConfigJsonFromServers(servers));
      }
    }
  }, [configJson, formDrafts.length, servers]);

  const statusById = useMemo(() => {
    const map = new Map<string, McpServerStatusInfo>();
    for (const s of servers) {
      map.set(s.id, s);
    }
    return map;
  }, [servers]);

  const handleSwitchMode = (nextMode: McpEditorMode) => {
    if (nextMode === mode) {
      return;
    }
    setLocalError(null);
    clearError();

    if (nextMode === "json") {
      // If an inline server form is currently open, include its unsaved edits in serialized JSON
      let effectiveDrafts = formDrafts;
      if (editorDraft) {
        if (addingNew && editorDraft.id.trim()) {
          effectiveDrafts = [...formDrafts, editorDraft];
        } else if (editingServerId) {
          effectiveDrafts = formDrafts.map((d) =>
            d.id === editingServerId ? editorDraft : d,
          );
        }
      }
      setRawJsonDraft(serializeServerDraftsToJson(effectiveDrafts));
      setMode("json");
      return;
    }

    const parsed = parseRawConfigJson(rawJsonDraft);
    if (!parsed.ok) {
      setLocalError(parsed.error);
      return;
    }
    setFormDrafts(parsed.drafts);
    setHasUnsavedFormEdits(rawJsonDraft !== configJson);
    setEditingServerId(null);
    setAddingNew(false);
    setEditorDraft(null);
    setMode("form");
  };

  const handleSaveRawJson = async () => {
    setLocalError(null);
    clearError();
    const parsed = parseRawConfigJson(rawJsonDraft);
    if (!parsed.ok) {
      setLocalError(parsed.error);
      return;
    }
    try {
      await saveConfigJson(rawJsonDraft);
      setHasUnsavedFormEdits(false);
      setEditingServerId(null);
      setAddingNew(false);
      setEditorDraft(null);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveFormDrafts = async () => {
    setLocalError(null);
    clearError();
    const serialized = serializeServerDraftsToJson(formDrafts);
    try {
      await saveConfigJson(serialized);
      setHasUnsavedFormEdits(false);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const runStoreAction = (promise: Promise<unknown>) => {
    void promise.catch(() => {
      // Errors are surfaced via useMcpStore `error` state.
    });
  };

  const openAddServerForm = () => {
    setLocalError(null);
    clearError();
    setAddingNew(true);
    setEditingServerId(null);
    setEditorDraft(emptyServerDraft());
  };

  const openEditServerForm = (draft: ServerDraft) => {
    setLocalError(null);
    clearError();
    setAddingNew(false);
    setEditingServerId(draft.id);
    setEditorDraft({
      ...draft,
      env: draft.env.map((r) => ({ ...r })),
      headers: draft.headers.map((r) => ({ ...r })),
    });
  };

  const closeInlineEditor = () => {
    setAddingNew(false);
    setEditingServerId(null);
    setEditorDraft(null);
    setLocalError(null);
  };

  const handleSaveInlineServer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editorDraft) {
      return;
    }
    setLocalError(null);
    clearError();

    const existingIds = new Set(formDrafts.map((d) => d.id));
    const validationErr = validateServerDraft(
      editorDraft,
      existingIds,
      addingNew ? null : editingServerId,
    );
    if (validationErr) {
      setLocalError(validationErr);
      return;
    }

    const normalized: ServerDraft = {
      ...editorDraft,
      id: editorDraft.id.trim(),
      name: editorDraft.name.trim() || editorDraft.id.trim(),
    };

    const nextDrafts = addingNew
      ? [...formDrafts, normalized]
      : formDrafts.map((d) => (d.id === editingServerId ? normalized : d));

    const serialized = serializeServerDraftsToJson(nextDrafts);
    try {
      await saveConfigJson(serialized);
      setHasUnsavedFormEdits(false);
      closeInlineEditor();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteServer = async (serverId: string) => {
    setLocalError(null);
    clearError();
    const nextDrafts = formDrafts.filter((d) => d.id !== serverId);
    const serialized = serializeServerDraftsToJson(nextDrafts);
    try {
      await saveConfigJson(serialized);
      setHasUnsavedFormEdits(false);
      if (editingServerId === serverId) {
        closeInlineEditor();
      }
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const updateKeyValueRow = (
    field: "env" | "headers",
    rowId: string,
    patch: Partial<KeyValueDraft>,
  ) => {
    if (!editorDraft) {
      return;
    }
    setEditorDraft({
      ...editorDraft,
      [field]: editorDraft[field].map((row) =>
        row.id === rowId ? { ...row, ...patch } : row,
      ),
    });
  };

  const addKeyValueRow = (field: "env" | "headers") => {
    if (!editorDraft) {
      return;
    }
    setEditorDraft({
      ...editorDraft,
      [field]: [
        ...editorDraft[field],
        {
          id: nextDraftRowId(field),
          key: "",
          plainValue: "",
          secretPlaceholder: null,
        },
      ],
    });
  };

  const removeKeyValueRow = (field: "env" | "headers", rowId: string) => {
    if (!editorDraft) {
      return;
    }
    setEditorDraft({
      ...editorDraft,
      [field]: editorDraft[field].filter((row) => row.id !== rowId),
    });
  };

  const displayError = localError ?? storeError;

  const renderKeyValueEditor = (
    title: string,
    field: "env" | "headers",
    rows: KeyValueDraft[],
  ) => (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-medium text-[var(--mn-muted)]">
          {title}
        </span>
        <button
          type="button"
          onClick={() => addKeyValueRow(field)}
          className="inline-flex items-center gap-1 rounded-md border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-0.5 text-[11px] transition-colors hover:bg-[var(--mn-hover)]"
        >
          <Plus className="h-3 w-3" />
          <span>Add {field === "env" ? "Env Var" : "Header"}</span>
        </button>
      </div>

      {rows.length === 0 ? (
        <p className="text-[11px] text-[var(--mn-muted)]">
          No {field === "env" ? "environment variables" : "headers"} configured.
        </p>
      ) : (
        <div className="space-y-1.5">
          {rows.map((row) => {
            const isMaskedSecret = Boolean(row.secretPlaceholder);
            const isSensitive = isMaskedSecret || isSensitiveKeyName(row.key);
            return (
              <div
                key={row.id}
                className="flex flex-wrap items-center gap-1.5 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] p-1.5"
              >
                <input
                  type="text"
                  value={row.key}
                  onChange={(e) =>
                    updateKeyValueRow(field, row.id, { key: e.target.value })
                  }
                  placeholder={
                    field === "env" ? "ENV_VAR_NAME" : "Authorization"
                  }
                  aria-label={`${field} key`}
                  className="min-w-[130px] flex-1 rounded-md border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2 py-1 font-mono text-[11px] transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
                />

                <div className="flex min-w-[180px] flex-[2] items-center gap-1.5">
                  <input
                    type={isSensitive ? "password" : "text"}
                    autoComplete="off"
                    value={row.plainValue}
                    onChange={(e) =>
                      updateKeyValueRow(field, row.id, {
                        plainValue: e.target.value,
                      })
                    }
                    placeholder={
                      isMaskedSecret
                        ? "•••••••• (leave blank to keep stored secret)"
                        : isSensitive
                          ? "Enter secret (extracted to Keyring on save)"
                          : "Value"
                    }
                    aria-label={
                      row.key.trim()
                        ? `${field} value for ${row.key.trim()}`
                        : `${field} value`
                    }
                    className="min-w-0 flex-1 rounded-md border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2 py-1 font-mono text-[11px] transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
                  />
                  {isMaskedSecret && (
                    <span
                      data-testid="secret-masked-badge"
                      className="inline-flex shrink-0 items-center gap-1 rounded-md bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300"
                    >
                      <Lock className="h-2.5 w-2.5" />
                      <span>Secret Masked</span>
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  aria-label={`Remove ${row.key || field} row`}
                  onClick={() => removeKeyValueRow(field, row.id)}
                  className="rounded p-1 text-[var(--mn-muted)] hover:bg-red-500/10 hover:text-red-600"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  const renderInlineServerForm = (draft: ServerDraft) => (
    <form
      onSubmit={(e) => void handleSaveInlineServer(e)}
      className="space-y-4 rounded-xl border border-[var(--mn-border)] bg-[var(--mn-elevated)]/50 p-4"
    >
      <div className="flex items-center justify-between">
        <h4 className="text-xs font-semibold">
          {addingNew ? "Add MCP Server" : `Edit MCP Server (${editingServerId})`}
        </h4>
        <button
          type="button"
          onClick={closeInlineEditor}
          className="text-xs text-[var(--mn-muted)] transition-colors hover:text-[var(--mn-text)]"
        >
          Cancel
        </button>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="block space-y-1 text-xs">
          <span className="font-medium">Server ID</span>
          <input
            type="text"
            value={draft.id}
            disabled={!addingNew}
            onChange={(e) =>
              setEditorDraft((prev) =>
                prev ? { ...prev, id: e.target.value } : prev,
              )
            }
            placeholder="e.g. github"
            required
            className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1.5 font-mono text-xs transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none disabled:opacity-60"
          />
        </label>

        <label className="block space-y-1 text-xs">
          <span className="font-medium">Display Name</span>
          <input
            type="text"
            value={draft.name}
            onChange={(e) =>
              setEditorDraft((prev) =>
                prev ? { ...prev, name: e.target.value } : prev,
              )
            }
            placeholder="e.g. GitHub"
            className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1.5 text-xs transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
          />
        </label>

        <label className="block space-y-1 text-xs">
          <span className="font-medium">Transport</span>
          <select
            value={draft.transport}
            onChange={(e) =>
              setEditorDraft((prev) =>
                prev
                  ? {
                      ...prev,
                      transport: e.target.value as "stdio" | "http",
                      authType:
                        e.target.value === "stdio" ? "none" : prev.authType,
                    }
                  : prev,
              )
            }
            className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1.5 text-xs transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
          >
            <option value="stdio">Local Process (stdio)</option>
            <option value="http">Remote (Streamable HTTP / SSE)</option>
          </select>
        </label>

        <div className="flex items-end pb-1.5">
          <label className="inline-flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(e) =>
                setEditorDraft((prev) =>
                  prev ? { ...prev, enabled: e.target.checked } : prev,
                )
              }
              className="accent-[var(--mn-accent)]"
            />
            <span>Enabled Globally</span>
          </label>
        </div>

        {draft.transport === "stdio" ? (
          <>
            <label className="block space-y-1 text-xs sm:col-span-2">
              <span className="font-medium">Command</span>
              <input
                type="text"
                value={draft.command}
                onChange={(e) =>
                  setEditorDraft((prev) =>
                    prev ? { ...prev, command: e.target.value } : prev,
                  )
                }
                placeholder="e.g. npx"
                required
                className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1.5 font-mono text-xs transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
              />
            </label>

            <label className="block space-y-1 text-xs sm:col-span-2">
              <span className="font-medium">Arguments (one per line)</span>
              <textarea
                rows={2}
                value={draft.argsText}
                onChange={(e) =>
                  setEditorDraft((prev) =>
                    prev ? { ...prev, argsText: e.target.value } : prev,
                  )
                }
                placeholder={"-y\n@modelcontextprotocol/server-filesystem\nD:\\Notes"}
                className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1.5 font-mono text-xs transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
              />
            </label>
          </>
        ) : (
          <>
            <label className="block space-y-1 text-xs sm:col-span-2">
              <span className="font-medium">Server URL</span>
              <input
                type="url"
                value={draft.url}
                onChange={(e) =>
                  setEditorDraft((prev) =>
                    prev ? { ...prev, url: e.target.value } : prev,
                  )
                }
                placeholder="https://mcp.example.com/mcp"
                required
                className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1.5 font-mono text-xs transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
              />
            </label>

            <label className="block space-y-1 text-xs">
              <span className="font-medium">Authentication</span>
              <select
                value={draft.authType}
                onChange={(e) =>
                  setEditorDraft((prev) =>
                    prev
                      ? {
                          ...prev,
                          authType: e.target.value as
                            | "none"
                            | "headers"
                            | "oauth",
                        }
                      : prev,
                  )
                }
                className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1.5 text-xs transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
              >
                <option value="none">None</option>
                <option value="headers">Headers / Bearer Token</option>
                <option value="oauth">OAuth 2.1 (PKCE)</option>
              </select>
            </label>

            {draft.authType === "oauth" && (
              <label className="block space-y-1 text-xs">
                <span className="font-medium">
                  OAuth Client ID (optional)
                </span>
                <input
                  type="text"
                  value={draft.oauthClientId}
                  onChange={(e) =>
                    setEditorDraft((prev) =>
                      prev ? { ...prev, oauthClientId: e.target.value } : prev,
                    )
                  }
                  placeholder="Dynamic Client Registration if blank"
                  className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1.5 font-mono text-xs transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
                />
              </label>
            )}

            <div className="sm:col-span-2">
              {renderKeyValueEditor("HTTP Headers", "headers", draft.headers)}
            </div>
          </>
        )}

        <div className="sm:col-span-2">
          {renderKeyValueEditor("Environment Variables", "env", draft.env)}
        </div>
      </div>

      <div className="flex items-center justify-end gap-2 pt-1">
        <button
          type="button"
          onClick={closeInlineEditor}
          className="rounded-lg border border-[var(--mn-border)] px-3 py-1.5 text-xs transition-colors hover:bg-[var(--mn-hover)]"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={isSavingConfig}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--mn-accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {isSavingConfig ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          <span>{addingNew ? "Save Server" : "Update Server"}</span>
        </button>
      </div>
    </form>
  );

  return (
    <div className="space-y-5">
      {/* Header & Mode Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold">MCP Servers</h3>
          <p className="text-xs text-[var(--mn-muted)]">
            Global MCP Server configuration (stdio, Streamable HTTP, and OAuth
            2.1). Sensitive secrets are extracted to the OS Keyring; per-vault
            toggles and tool policies follow the active Vault.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-[var(--mn-border)] bg-[var(--mn-sidebar)] p-0.5">
            <button
              type="button"
              aria-pressed={mode === "form"}
              onClick={() => handleSwitchMode("form")}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                mode === "form"
                  ? "bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] ring-1 ring-[var(--mn-border)]"
                  : "text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
              }`}
            >
              <SlidersHorizontal className="h-3 w-3" />
              <span>Visual Form</span>
            </button>
            <button
              type="button"
              aria-pressed={mode === "json"}
              onClick={() => handleSwitchMode("json")}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                mode === "json"
                  ? "bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] ring-1 ring-[var(--mn-border)]"
                  : "text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
              }`}
            >
              <Code2 className="h-3 w-3" />
              <span>Raw JSON</span>
            </button>
          </div>

          <button
            type="button"
            disabled={isLoading}
            onClick={() => void loadAll()}
            aria-label="Refresh MCP servers"
            title="Refresh servers & capabilities"
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1.5 text-xs transition-colors hover:bg-[var(--mn-hover)] disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isLoading ? "animate-spin" : ""}`}
            />
          </button>

          {mode === "form" && !addingNew && (
            <button
              type="button"
              onClick={openAddServerForm}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--mn-accent)] px-3 py-1.5 text-xs font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Add Server</span>
            </button>
          )}
        </div>
      </div>

      {displayError && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-xl border border-red-500/20 bg-red-500/8 px-3 py-2 text-xs text-red-700 dark:text-red-300"
        >
          <AlertCircle className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
          <span className="min-w-0 flex-1 break-words">{displayError}</span>
        </div>
      )}

      {mode === "json" ? (
        <div className="space-y-3 rounded-xl border border-[var(--mn-border)] bg-[var(--mn-elevated)]/50 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="text-xs font-semibold">
                Raw <code>{`{ "mcpServers": { ... } }`}</code> Configuration
              </h4>
              <p className="text-[11px] text-[var(--mn-muted)]">
                Sensitive <code>headers</code> and <code>env</code> keys
                (Authorization, *TOKEN*, *KEY*, *SECRET*, *PASSWORD*) are
                automatically extracted to <code>${`{secret:...}`}</code>{" "}
                placeholders on save.
              </p>
            </div>
          </div>

          <textarea
            aria-label="Raw MCP configuration JSON"
            rows={14}
            spellCheck={false}
            value={rawJsonDraft}
            onChange={(e) => {
              setRawJsonDraft(e.target.value);
              setLocalError(null);
            }}
            className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] p-3 font-mono text-xs leading-relaxed text-[var(--mn-text)] transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
          />

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={isSavingConfig}
              onClick={() => void handleSaveRawJson()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--mn-accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {isSavingConfig ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              <span>Save JSON</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          {hasUnsavedFormEdits && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/25 bg-amber-500/8 px-3 py-2 text-xs text-[var(--mn-text)]">
              <span>
                You have unsaved MCP configuration changes from the JSON editor.
              </span>
              <button
                type="button"
                disabled={isSavingConfig}
                onClick={() => void handleSaveFormDrafts()}
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--mn-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                <Save className="h-3 w-3" />
                <span>Save Configuration</span>
              </button>
            </div>
          )}
          {addingNew && editorDraft && renderInlineServerForm(editorDraft)}

          {isLoading && formDrafts.length === 0 ? (
            <div className="flex items-center gap-2 py-6 text-xs text-[var(--mn-muted)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Loading MCP servers...</span>
            </div>
          ) : formDrafts.length === 0 && !addingNew ? (
            <div className="rounded-xl border border-dashed border-[var(--mn-border)] px-6 py-10 text-center">
              <Plug className="mx-auto mb-2 h-6 w-6 text-[var(--mn-muted)]" />
              <h4 className="text-xs font-semibold">
                No MCP Servers Configured
              </h4>
              <p className="mt-1 text-xs text-[var(--mn-muted)]">
                Add a local stdio command or remote Streamable HTTP / OAuth
                server to expose external tools, resources, and slash prompts to
                your Agent.
              </p>
              <button
                type="button"
                onClick={openAddServerForm}
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-[var(--mn-accent)] px-3 py-1.5 text-xs font-medium text-[var(--mn-accent-fg)] hover:opacity-90"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Add First Server</span>
              </button>
            </div>
          ) : (
            formDrafts.map((draft) => {
              const info = statusById.get(draft.id);
              const displayName = info?.name ?? draft.name;
              const status: McpConnectionState = info?.status ?? "disconnected";
              const busyAction = busyServerIds[draft.id];
              const isBusy = Boolean(busyAction);
              const isEditingThis =
                !addingNew && editingServerId === draft.id && editorDraft;

              const serverTools = allCapabilities.tools.filter(
                (t) => t.server_id === draft.id,
              );
              const serverResources = allCapabilities.resources.filter(
                (r) => r.server_id === draft.id,
              );
              const serverTemplates = allCapabilities.resource_templates.filter(
                (t) => t.server_id === draft.id,
              );
              const serverPrompts = allCapabilities.prompts.filter(
                (p) => p.server_id === draft.id,
              );
              const hasCapabilities =
                serverTools.length > 0 ||
                serverResources.length > 0 ||
                serverTemplates.length > 0 ||
                serverPrompts.length > 0;
              const inspectorOpen =
                expandedInspectors[draft.id] ??
                (status === "connected" && hasCapabilities);

              const showOAuthControls =
                draft.transport === "http" &&
                (draft.authType === "oauth" ||
                  status === "auth_required" ||
                  Boolean(info?.oauth_authenticated));

              const effectiveEnabled = info
                ? info.effective_enabled
                : draft.enabled;

              const maskedSecretRows = [...draft.headers, ...draft.env].filter(
                (row) =>
                  Boolean(row.secretPlaceholder) || isSensitiveKeyName(row.key),
              );

              return (
                <div
                  key={draft.id}
                  data-mcp-server-id={draft.id}
                  className="space-y-3 rounded-xl border border-[var(--mn-border)] bg-[var(--mn-elevated)]/40 p-3.5"
                >
                  {isEditingThis ? (
                    renderInlineServerForm(editorDraft)
                  ) : (
                    <>
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <Plug className="h-3.5 w-3.5 text-[var(--mn-muted)]" />
                            <span className="text-xs font-semibold">
                              {displayName}
                            </span>
                            {displayName !== draft.id && (
                              <span className="font-mono text-[10px] text-[var(--mn-muted)]">
                                ({draft.id})
                              </span>
                            )}
                            <span className="rounded-md bg-[var(--mn-hover)] px-1.5 py-0.5 text-[10px] font-medium uppercase text-[var(--mn-muted)]">
                              {draft.transport}
                            </span>
                            {renderStatusBadge(status)}
                            {!draft.enabled && (
                              <span className="rounded-md bg-[var(--mn-hover)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--mn-muted)]">
                                Disabled Globally
                              </span>
                            )}
                            {info?.oauth_authenticated && (
                              <span className="inline-flex items-center gap-0.5 rounded-md bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                                <Shield className="h-2.5 w-2.5" />
                                <span>OAuth Authorized</span>
                              </span>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-[var(--mn-muted)]">
                            {draft.transport === "stdio" ? (
                              <span className="truncate font-mono">
                                {draft.command}{" "}
                                {draft.argsText
                                  .split(/\r?\n/)
                                  .filter(Boolean)
                                  .join(" ")}
                              </span>
                            ) : (
                              <span className="truncate font-mono">
                                {draft.url}
                              </span>
                            )}
                            {info?.protocol_version && (
                              <span>MCP {info.protocol_version}</span>
                            )}
                          </div>

                          {/* Masked Secret Badges */}
                          {maskedSecretRows.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                              {maskedSecretRows.map((row) => (
                                <span
                                  key={row.id}
                                  data-testid="secret-masked-indicator"
                                  className="inline-flex items-center gap-1 rounded-md border border-[var(--mn-border)] bg-[var(--mn-surface)] px-1.5 py-0.5 text-[10px]"
                                >
                                  <Lock className="h-2.5 w-2.5 text-emerald-600 dark:text-emerald-400" />
                                  <span className="font-mono font-medium">
                                    {row.key}
                                  </span>
                                  <span className="text-[var(--mn-muted)]">
                                    ••••••••
                                  </span>
                                  <span className="rounded bg-emerald-500/10 px-1 text-[9px] font-medium text-emerald-700 dark:text-emerald-300">
                                    Secret Masked
                                  </span>
                                </span>
                              ))}
                            </div>
                          )}
                        </div>

                        {/* Connection & OAuth Actions */}
                        <div className="flex flex-wrap items-center gap-1.5">
                          {status === "connected" ? (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() =>
                                runStoreAction(disconnectServer(draft.id))
                              }
                              className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--mn-hover)] disabled:opacity-50"
                            >
                              {busyAction === "disconnecting" ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Unplug className="h-3 w-3" />
                              )}
                              <span>Disconnect</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={!draft.enabled || isBusy}
                              onClick={() =>
                                runStoreAction(connectServer(draft.id))
                              }
                              className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--mn-hover)] disabled:opacity-50"
                            >
                              {busyAction === "connecting" ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Plug className="h-3 w-3" />
                              )}
                              <span>Connect</span>
                            </button>
                          )}

                          {showOAuthControls &&
                            (!info?.oauth_authenticated ? (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() =>
                                  runStoreAction(oauthLogin(draft.id))
                                }
                                className="inline-flex items-center gap-1 rounded-lg bg-[var(--mn-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90 disabled:opacity-50"
                              >
                                {busyAction === "oauth_login" ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <KeyRound className="h-3 w-3" />
                                )}
                                <span>Connect &amp; Authorize</span>
                              </button>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() =>
                                    runStoreAction(oauthLogin(draft.id))
                                  }
                                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--mn-hover)] disabled:opacity-50"
                                >
                                  <span>Re-authorize</span>
                                </button>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() =>
                                    runStoreAction(oauthLogout(draft.id))
                                  }
                                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-1 text-[11px] text-red-600 transition-colors hover:border-red-500/30 hover:bg-red-500/10 dark:text-red-400 disabled:opacity-50"
                                >
                                  <span>Sign Out</span>
                                </button>
                              </>
                            ))}

                          <button
                            type="button"
                            aria-label={`Edit ${displayName}`}
                            onClick={() => openEditServerForm(draft)}
                            className="rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] p-1.5 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                          >
                            <Pencil className="h-3 w-3" />
                          </button>

                          <button
                            type="button"
                            aria-label={`Delete ${displayName}`}
                            onClick={() => void handleDeleteServer(draft.id)}
                            className="rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] p-1.5 text-[var(--mn-muted)] transition-colors hover:border-red-500/30 hover:bg-red-500/10 hover:text-red-600 dark:hover:text-red-400"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      </div>

                      {info?.error && (
                        <div className="rounded-lg border border-amber-500/25 bg-amber-500/8 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-300">
                          {info.error}
                        </div>
                      )}

                      {/* Per-Vault Enable Override Bar */}
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--mn-border)]/70 pt-2 text-[11px]">
                        <div className="flex flex-wrap items-center gap-2">
                          {activeVaultKey ? (
                            <>
                              <label className="inline-flex items-center gap-1.5">
                                <input
                                  type="checkbox"
                                  aria-label={`Enable ${displayName} in active Vault`}
                                  checked={effectiveEnabled}
                                  disabled={isBusy}
                                  onChange={(e) =>
                                    runStoreAction(
                                      setVaultOverride(
                                        draft.id,
                                        e.target.checked,
                                      ),
                                    )
                                  }
                                  className="accent-[var(--mn-accent)]"
                                />
                                <span>Enabled in active Vault</span>
                              </label>
                              {info?.vault_enabled !== null &&
                                info?.vault_enabled !== undefined && (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() =>
                                      runStoreAction(
                                        setVaultOverride(draft.id, null),
                                      )
                                    }
                                    className="rounded-md border border-[var(--mn-border)] px-1.5 py-0.5 text-[10px] text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                                  >
                                    Reset to Global
                                  </button>
                                )}
                            </>
                          ) : (
                            <span className="text-[var(--mn-muted)]">
                              Open a Vault to configure per-vault enablement and
                              tool policies.
                            </span>
                          )}
                        </div>

                        <button
                          type="button"
                          onClick={() =>
                            setExpandedInspectors((prev) => ({
                              ...prev,
                              [draft.id]: !inspectorOpen,
                            }))
                          }
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
                        >
                          {inspectorOpen ? (
                            <ChevronDown className="h-3 w-3" />
                          ) : (
                            <ChevronRight className="h-3 w-3" />
                          )}
                          <Eye className="h-3 w-3" />
                          <span>
                            Capabilities ({serverTools.length} tools ·{" "}
                            {serverResources.length + serverTemplates.length}{" "}
                            resources · {serverPrompts.length} prompts)
                          </span>
                        </button>
                      </div>

                      {/* Capability Inspector */}
                      {inspectorOpen && (
                        <div className="space-y-3 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] p-3 text-[11px]">
                          {!hasCapabilities ? (
                            <p className="text-[var(--mn-muted)]">
                              {status === "connected"
                                ? "This server reported no tools, resources, or prompts."
                                : "Connect this server to inspect discovered tools, resources, and prompts."}
                            </p>
                          ) : (
                            <>
                              {serverTools.length > 0 && (
                                <div className="space-y-1.5">
                                  <div className="flex items-center gap-1 font-semibold text-[var(--mn-text)]">
                                    <Wrench className="h-3 w-3 text-[var(--mn-muted)]" />
                                    <span>Tools ({serverTools.length})</span>
                                  </div>
                                  <div className="space-y-1.5">
                                    {serverTools.map((tool) => {
                                      const policy: ApprovalPolicy =
                                        toolPolicies[tool.namespaced_name] ??
                                        "ask";
                                      return (
                                        <div
                                          key={tool.namespaced_name}
                                          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2.5 py-1.5"
                                        >
                                          <div className="min-w-0 flex-1">
                                            <div className="truncate font-mono font-medium text-[var(--mn-text)]">
                                              {tool.namespaced_name}
                                            </div>
                                            {tool.description && (
                                              <div className="truncate text-[10px] text-[var(--mn-muted)]">
                                                {tool.description}
                                              </div>
                                            )}
                                          </div>
                                          <select
                                            aria-label={`Approval policy for ${tool.namespaced_name}`}
                                            value={policy}
                                            disabled={!activeVaultKey}
                                            onChange={(e) =>
                                              runStoreAction(
                                                setToolPolicy(
                                                  tool.namespaced_name,
                                                  e.target
                                                    .value as ApprovalPolicy,
                                                ),
                                              )
                                            }
                                            className="rounded-md border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-0.5 text-[11px] transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none disabled:opacity-50"
                                          >
                                            <option value="ask">Ask</option>
                                            <option value="always_allow">
                                              Always Allow
                                            </option>
                                            <option value="disabled">
                                              Disabled
                                            </option>
                                          </select>
                                        </div>
                                      );
                                    })}
                                  </div>
                                </div>
                              )}

                              {(serverResources.length > 0 ||
                                serverTemplates.length > 0) && (
                                <div className="space-y-1.5">
                                  <div className="flex items-center gap-1 font-semibold text-[var(--mn-text)]">
                                    <FileCode className="h-3 w-3 text-[var(--mn-muted)]" />
                                    <span>
                                      Resources (
                                      {serverResources.length +
                                        serverTemplates.length}
                                      )
                                    </span>
                                  </div>
                                  <div className="space-y-1">
                                    {serverResources.map((res) => (
                                      <div
                                        key={res.uri}
                                        className="rounded-md border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2.5 py-1.5"
                                      >
                                        <div className="flex items-center justify-between gap-2">
                                          <span className="font-medium text-[var(--mn-text)]">
                                            {res.name}
                                          </span>
                                          {res.mime_type && (
                                            <span className="font-mono text-[10px] text-[var(--mn-muted)]">
                                              {res.mime_type}
                                            </span>
                                          )}
                                        </div>
                                        <div className="truncate font-mono text-[10px] text-[var(--mn-muted)]">
                                          {res.uri}
                                        </div>
                                      </div>
                                    ))}
                                    {serverTemplates.map((tpl) => (
                                      <div
                                        key={tpl.uri_template}
                                        className="rounded-md border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2.5 py-1.5"
                                      >
                                        <div className="font-medium text-[var(--mn-text)]">
                                          {tpl.name} (Template)
                                        </div>
                                        <div className="truncate font-mono text-[10px] text-[var(--mn-muted)]">
                                          {tpl.uri_template}
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}

                              {serverPrompts.length > 0 && (
                                <div className="space-y-1.5">
                                  <div className="flex items-center gap-1 font-semibold text-[var(--mn-text)]">
                                    <MessageSquareCode className="h-3 w-3 text-[var(--mn-muted)]" />
                                    <span>
                                      Prompts ({serverPrompts.length})
                                    </span>
                                  </div>
                                  <div className="space-y-1">
                                    {serverPrompts.map((prompt) => (
                                      <div
                                        key={prompt.name}
                                        className="rounded-md border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2.5 py-1.5"
                                      >
                                        <div className="flex items-center justify-between gap-2">
                                          <span className="font-mono font-medium text-[var(--mn-text)]">
                                            /{prompt.name}
                                          </span>
                                          {prompt.arguments.length > 0 && (
                                            <span className="text-[10px] text-[var(--mn-muted)]">
                                              args:{" "}
                                              {prompt.arguments
                                                .map(
                                                  (a) =>
                                                    `${a.name}${a.required ? "*" : ""}`,
                                                )
                                                .join(", ")}
                                            </span>
                                          )}
                                        </div>
                                        {prompt.description && (
                                          <div className="text-[10px] text-[var(--mn-muted)]">
                                            {prompt.description}
                                          </div>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
