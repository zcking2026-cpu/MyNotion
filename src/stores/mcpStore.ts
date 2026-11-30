import { create } from "zustand";
import type { ExternalToolExecutionOutput } from "../lib/ai/agentLoop";
import { ALWAYS_CONFIRM_TOOL_NAMES } from "../lib/ai/appTools";
import type {
  ApprovalPolicy,
  McpPromptItem,
  McpResourceItem,
  ToolDefinition,
} from "../lib/ai/types";
import {
  isTauriRuntime,
  listToolApprovalPolicies,
  mcpCallTool,
  type McpCapabilitiesSnapshot,
  mcpConnect,
  mcpDisconnect,
  mcpGetConfigJson,
  mcpGetPrompt,
  type McpGetPromptResult,
  mcpGetVaultOverrides,
  mcpListCapabilities,
  mcpListServers,
  mcpOauthLogin,
  mcpOauthLogout,
  type McpPrompt,
  mcpReadResource,
  type McpReadResourceResult,
  type McpResource,
  mcpSaveConfigJson,
  type McpServerStatusInfo,
  mcpSetVaultOverride,
  type McpTool,
  setToolApprovalPolicy,
} from "../lib/tauri";

export const EMPTY_MCP_CAPABILITIES: McpCapabilitiesSnapshot = {
  tools: [],
  resources: [],
  resource_templates: [],
  prompts: [],
};

export type McpServerBusyAction =
  | "connecting"
  | "disconnecting"
  | "oauth_login"
  | "oauth_logout"
  | "vault_override";

export function buildConfigJsonFromServers(
  servers: McpServerStatusInfo[],
): string {
  const mcpServers: Record<string, Record<string, unknown>> = {};
  const sorted = [...servers].sort((a, b) => a.id.localeCompare(b.id));

  for (const srv of sorted) {
    const entry: Record<string, unknown> = {};
    if (srv.name !== srv.id && srv.name.trim()) {
      entry.name = srv.name;
    }
    if (!srv.enabled) {
      entry.enabled = false;
    }
    if (srv.command) {
      entry.command = srv.command;
    }
    if (srv.args.length > 0) {
      entry.args = srv.args;
    }
    if (srv.url) {
      entry.url = srv.url;
    }
    if (Object.keys(srv.headers).length > 0) {
      entry.headers = srv.headers;
    }
    if (Object.keys(srv.env).length > 0) {
      entry.env = srv.env;
    }
    if (srv.auth_type === "oauth") {
      entry.authType = "oauth";
    } else if (srv.auth_type === "headers") {
      entry.authType = "headers";
    }
    if (srv.oauth_client_id && srv.oauth_client_id.trim()) {
      entry.oauthClientId = srv.oauth_client_id;
    }
    mcpServers[srv.id] = entry;
  }

  return JSON.stringify({ mcpServers }, null, 2);
}

function ensureToolSchemaObject(
  schema: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object", properties: {} };
  }
  if (!schema.type) {
    return { type: "object", ...schema };
  }
  return schema;
}

export function mapMcpToolsToToolDefinitions(tools: McpTool[]): ToolDefinition[] {
  return tools.map((tool) => ({
    name: tool.namespaced_name,
    originalName: tool.name,
    description:
      tool.description?.trim() ||
      `MCP tool '${tool.name}' from server '${tool.server_name}'`,
    parameters: ensureToolSchemaObject(tool.input_schema),
    mutating: true,
    default_policy: "ask",
    source: "mcp",
    mcpManaged: true,
    serverId: tool.server_id,
    serverName: tool.server_name,
  }));
}

export function mapMcpResourcesToItems(
  resources: McpResource[],
): McpResourceItem[] {
  return resources.map((res) => ({
    serverId: res.server_id,
    serverName: res.server_name,
    uri: res.uri,
    name: res.name,
    description: res.description,
    mimeType: res.mime_type,
  }));
}

export function mapMcpPromptsToItems(prompts: McpPrompt[]): McpPromptItem[] {
  return prompts.map((p) => ({
    serverId: p.server_id,
    serverName: p.server_name,
    name: p.name,
    description: p.description,
    arguments: p.arguments.map((arg) => ({
      name: arg.name,
      description: arg.description,
      required: arg.required,
    })),
  }));
}

export function formatMcpResourceContents(
  result: McpReadResourceResult,
): string {
  const parts = result.contents
    .map((item) => {
      if (typeof item.text === "string" && item.text.length > 0) {
        return item.text;
      }
      if (typeof item.blob === "string" && item.blob.length > 0) {
        const mime = item.mime_type ?? "application/octet-stream";
        return `[Binary MCP resource ${item.uri} (${mime}, ${item.blob.length} base64 chars)]`;
      }
      return "";
    })
    .filter(Boolean);
  return parts.join("\n\n");
}

export function formatMcpPromptMessages(result: McpGetPromptResult): string {
  if (!result.messages || result.messages.length === 0) {
    return result.description ?? "";
  }
  const hasMixedRoles = result.messages.some((m) => m.role !== "user");
  const lines = result.messages
    .map((m) => {
      const body =
        m.text && m.text.length > 0
          ? m.text
          : typeof m.content === "string"
            ? m.content
            : "";
      if (!body) {
        return "";
      }
      return hasMixedRoles ? `[${m.role}]: ${body}` : body;
    })
    .filter(Boolean);
  return lines.join("\n\n");
}

export function parseNamespacedMcpToolName(
  namespacedName: string,
): { serverId: string; toolName: string } | null {
  const match = namespacedName.match(/^mcp__(.+?)__(.+)$/);
  if (!match) {
    return null;
  }
  return { serverId: match[1], toolName: match[2] };
}

function mergeServersWithVaultOverrides(
  servers: McpServerStatusInfo[],
  overrides: { server_id: string; enabled: boolean }[],
): McpServerStatusInfo[] {
  if (overrides.length === 0) {
    return servers;
  }
  const overrideMap = new Map(overrides.map((o) => [o.server_id, o.enabled]));
  return servers.map((srv) => {
    if (!overrideMap.has(srv.id)) {
      return srv;
    }
    const vaultEnabled = overrideMap.get(srv.id)!;
    return {
      ...srv,
      vault_enabled: vaultEnabled,
      effective_enabled: vaultEnabled,
    };
  });
}

function sanitizeToolPolicy(
  toolId: string,
  policy: ApprovalPolicy,
): ApprovalPolicy {
  if (policy === "always_allow" && ALWAYS_CONFIRM_TOOL_NAMES.has(toolId)) {
    return "ask";
  }
  return policy;
}

function policyListToMap(
  records: { tool_id: string; policy: ApprovalPolicy }[],
): Record<string, ApprovalPolicy> {
  const map: Record<string, ApprovalPolicy> = {};
  for (const rec of records) {
    map[rec.tool_id] = sanitizeToolPolicy(rec.tool_id, rec.policy);
  }
  return map;
}

export interface McpState {
  servers: McpServerStatusInfo[];
  configJson: string;
  allCapabilities: McpCapabilitiesSnapshot;
  activeCapabilities: McpCapabilitiesSnapshot;
  toolPolicies: Record<string, ApprovalPolicy>;
  activeVaultKey: string | null;
  isLoading: boolean;
  isSavingConfig: boolean;
  busyServerIds: Record<string, McpServerBusyAction>;
  error: string | null;

  clearError: () => void;
  loadAll: () => Promise<void>;
  refreshCapabilities: () => Promise<void>;
  refreshToolPolicies: () => Promise<void>;
  syncVaultContext: (vaultKey: string | null) => Promise<void>;
  saveConfigJson: (rawJson: string) => Promise<McpServerStatusInfo[]>;
  connectServer: (serverId: string) => Promise<McpServerStatusInfo>;
  disconnectServer: (serverId: string) => Promise<McpServerStatusInfo>;
  oauthLogin: (serverId: string) => Promise<McpServerStatusInfo>;
  oauthLogout: (serverId: string) => Promise<McpServerStatusInfo>;
  setVaultOverride: (serverId: string, enabled: boolean | null) => Promise<void>;
  setToolPolicy: (toolId: string, policy: ApprovalPolicy) => Promise<void>;
  syncToolPolicyLocal: (toolId: string, policy: ApprovalPolicy) => void;
  executeMcpTool: (
    namespacedName: string,
    args: Record<string, unknown>,
  ) => Promise<ExternalToolExecutionOutput>;
  readMcpResourceItem: (resource: McpResourceItem) => Promise<string>;
  hydrateMcpPrompt: (
    prompt: McpPromptItem,
    args?: Record<string, string>,
  ) => Promise<string>;
  resetStore: () => void;
}

const DEFAULT_CONFIG_JSON = '{\n  "mcpServers": {}\n}';

let vaultSyncGeneration = 0;
let loadGeneration = 0;
let saveGeneration = 0;
let storeResetGeneration = 0;

export const useMcpStore = create<McpState>((set, get) => {
  const refreshAfterServerConnectionChange = async (
    serverId: string,
    updatedFallback: McpServerStatusInfo,
    includeConfigJson = false,
  ) => {
    const myResetGen = storeResetGeneration;
    const refreshVaultGen = vaultSyncGeneration;
    const hasVaultNow = Boolean(get().activeVaultKey);

    const [servers, latestJson, allCaps, activeCaps] = await Promise.all([
      mcpListServers().catch(() =>
        get().servers.map((s) => (s.id === serverId ? updatedFallback : s)),
      ),
      includeConfigJson
        ? mcpGetConfigJson().catch(() => get().configJson)
        : Promise.resolve(get().configJson),
      mcpListCapabilities(false).catch(() => get().allCapabilities),
      hasVaultNow
        ? mcpListCapabilities(true).catch(() => EMPTY_MCP_CAPABILITIES)
        : Promise.resolve(EMPTY_MCP_CAPABILITIES),
    ]);

    if (
      storeResetGeneration !== myResetGen ||
      vaultSyncGeneration !== refreshVaultGen
    ) {
      return;
    }

    set({
      servers: servers.length > 0 ? servers : [updatedFallback],
      ...(includeConfigJson ? { configJson: latestJson || get().configJson } : {}),
      allCapabilities: allCaps,
      activeCapabilities: hasVaultNow ? activeCaps : EMPTY_MCP_CAPABILITIES,
    });
  };

  return {
  servers: [],
  configJson: DEFAULT_CONFIG_JSON,
  allCapabilities: EMPTY_MCP_CAPABILITIES,
  activeCapabilities: EMPTY_MCP_CAPABILITIES,
  toolPolicies: {},
  activeVaultKey: null,
  isLoading: false,
  isSavingConfig: false,
  busyServerIds: {},
  error: null,

  clearError: () => set({ error: null }),

  loadAll: async () => {
    const myLoadGen = ++loadGeneration;
    const myVaultGen = vaultSyncGeneration;
    const myResetGen = storeResetGeneration;
    const hasVault = Boolean(get().activeVaultKey);
    set({ isLoading: true, error: null });

    try {
      const [rawConfig, rawServers, allCaps, activeCaps, overrides, policies] =
        await Promise.all([
          mcpGetConfigJson(),
          mcpListServers(),
          mcpListCapabilities(false),
          hasVault
            ? mcpListCapabilities(true)
            : Promise.resolve(EMPTY_MCP_CAPABILITIES),
          hasVault
            ? mcpGetVaultOverrides().catch(() => [])
            : Promise.resolve([]),
          hasVault
            ? listToolApprovalPolicies().catch(() => [])
            : Promise.resolve([]),
        ]);

      if (storeResetGeneration !== myResetGen || loadGeneration !== myLoadGen) {
        return;
      }
      if (vaultSyncGeneration !== myVaultGen) {
        set({ isLoading: false });
        return;
      }

      const mergedServers = hasVault
        ? mergeServersWithVaultOverrides(rawServers, overrides)
        : rawServers;

      const resolvedConfig =
        rawConfig.trim().length > 0
          ? rawConfig
          : mergedServers.length > 0
            ? buildConfigJsonFromServers(mergedServers)
            : DEFAULT_CONFIG_JSON;

      set({
        servers: mergedServers,
        configJson: resolvedConfig,
        allCapabilities: allCaps,
        activeCapabilities: hasVault ? activeCaps : EMPTY_MCP_CAPABILITIES,
        toolPolicies: hasVault ? policyListToMap(policies) : {},
        isLoading: false,
      });
    } catch (err) {
      if (storeResetGeneration !== myResetGen || loadGeneration !== myLoadGen) {
        return;
      }
      if (vaultSyncGeneration !== myVaultGen) {
        set({ isLoading: false });
        return;
      }
      set({
        isLoading: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },

  refreshCapabilities: async () => {
    const myVaultGen = vaultSyncGeneration;
    const myResetGen = storeResetGeneration;
    const hasVault = Boolean(get().activeVaultKey);
    try {
      const [allCaps, activeCaps] = await Promise.all([
        mcpListCapabilities(false),
        hasVault
          ? mcpListCapabilities(true)
          : Promise.resolve(EMPTY_MCP_CAPABILITIES),
      ]);
      if (
        storeResetGeneration !== myResetGen ||
        vaultSyncGeneration !== myVaultGen
      ) {
        return;
      }
      set({
        allCapabilities: allCaps,
        activeCapabilities: hasVault ? activeCaps : EMPTY_MCP_CAPABILITIES,
      });
    } catch {
      // Ignore transient capability refresh failures
    }
  },

  refreshToolPolicies: async () => {
    const myVaultGen = vaultSyncGeneration;
    const myResetGen = storeResetGeneration;
    if (!get().activeVaultKey) {
      set({ toolPolicies: {} });
      return;
    }
    try {
      const records = await listToolApprovalPolicies();
      if (
        storeResetGeneration !== myResetGen ||
        vaultSyncGeneration !== myVaultGen
      ) {
        return;
      }
      set({ toolPolicies: policyListToMap(records) });
    } catch {
      // Ignore if no active vault in Rust yet
    }
  },

  syncVaultContext: async (vaultKey: string | null) => {
    vaultSyncGeneration += 1;
    const myVaultGen = vaultSyncGeneration;
    const myResetGen = storeResetGeneration;

    if (!vaultKey) {
      set({
        activeVaultKey: null,
        toolPolicies: {},
        activeCapabilities: EMPTY_MCP_CAPABILITIES,
        isLoading: false,
      });
      // Keep global server connections intact; refresh sanitized global statuses safely.
      try {
        const [servers, allCaps] = await Promise.all([
          mcpListServers(),
          mcpListCapabilities(false),
        ]);
        if (
          storeResetGeneration === myResetGen &&
          vaultSyncGeneration === myVaultGen
        ) {
          set({ servers, allCapabilities: allCaps });
        }
      } catch {
        // Non-fatal
      }
      return;
    }

    set({
      activeVaultKey: vaultKey,
      toolPolicies: {},
      activeCapabilities: EMPTY_MCP_CAPABILITIES,
      isLoading: false,
      error: null,
    });

    try {
      const [rawConfig, rawServers, overrides, activeCaps, allCaps, policies] =
        await Promise.all([
          mcpGetConfigJson().catch(() => ""),
          mcpListServers(),
          mcpGetVaultOverrides().catch(() => []),
          mcpListCapabilities(true),
          mcpListCapabilities(false),
          listToolApprovalPolicies().catch(() => []),
        ]);

      if (
        storeResetGeneration !== myResetGen ||
        vaultSyncGeneration !== myVaultGen
      ) {
        return;
      }

      const mergedServers = isTauriRuntime()
        ? rawServers
        : mergeServersWithVaultOverrides(rawServers, overrides);

      const shouldUpdateConfig =
        rawConfig.trim().length > 0 &&
        !(rawConfig.includes('"mcpServers": {}') && mergedServers.length > 0);

      set({
        servers: mergedServers,
        ...(shouldUpdateConfig ? { configJson: rawConfig } : {}),
        activeCapabilities: activeCaps,
        allCapabilities: allCaps,
        toolPolicies: policyListToMap(policies),
      });
    } catch (err) {
      if (
        storeResetGeneration !== myResetGen ||
        vaultSyncGeneration !== myVaultGen
      ) {
        return;
      }
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  saveConfigJson: async (rawJson: string) => {
    const mySaveGen = ++saveGeneration;
    const myVaultGen = vaultSyncGeneration;
    const myResetGen = storeResetGeneration;
    set({ isSavingConfig: true, error: null });
    try {
      const updatedServers = await mcpSaveConfigJson(rawJson);
      const refreshVaultGen = vaultSyncGeneration;
      const hasVaultNow = Boolean(get().activeVaultKey);
      const [latestJson, allCaps, activeCaps] = await Promise.all([
        mcpGetConfigJson().catch(() => ""),
        mcpListCapabilities(false).catch(() => EMPTY_MCP_CAPABILITIES),
        hasVaultNow
          ? mcpListCapabilities(true).catch(() => EMPTY_MCP_CAPABILITIES)
          : Promise.resolve(EMPTY_MCP_CAPABILITIES),
      ]);

      if (storeResetGeneration !== myResetGen) {
        return updatedServers;
      }
      if (saveGeneration !== mySaveGen) {
        return updatedServers;
      }
      if (
        vaultSyncGeneration !== myVaultGen ||
        vaultSyncGeneration !== refreshVaultGen
      ) {
        set({ isSavingConfig: false });
        return updatedServers;
      }

      const parsedFallback =
        !latestJson.trim() ||
        (latestJson.includes('"mcpServers": {}') && updatedServers.length > 0)
          ? buildConfigJsonFromServers(updatedServers)
          : latestJson;

      set({
        servers: updatedServers,
        configJson: parsedFallback,
        allCapabilities: allCaps,
        activeCapabilities: hasVaultNow ? activeCaps : EMPTY_MCP_CAPABILITIES,
        isSavingConfig: false,
      });
      return updatedServers;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (storeResetGeneration === myResetGen && saveGeneration === mySaveGen) {
        set({ isSavingConfig: false, error: message });
      }
      throw err;
    }
  },

  connectServer: async (serverId: string) => {
    const myResetGen = storeResetGeneration;
    set((state) => ({
      error: null,
      busyServerIds: { ...state.busyServerIds, [serverId]: "connecting" },
    }));
    try {
      const updated = await mcpConnect(serverId);
      await refreshAfterServerConnectionChange(serverId, updated, false);
      return updated;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const refreshVaultGen = vaultSyncGeneration;
      const hasVaultNow = Boolean(get().activeVaultKey);
      // Refresh server status so `auth_required` / `error` state from Rust renders immediately.
      const [servers, allCaps, activeCaps] = await Promise.all([
        mcpListServers().catch(() => get().servers),
        mcpListCapabilities(false).catch(() => get().allCapabilities),
        hasVaultNow
          ? mcpListCapabilities(true).catch(() => EMPTY_MCP_CAPABILITIES)
          : Promise.resolve(EMPTY_MCP_CAPABILITIES),
      ]);
      if (storeResetGeneration === myResetGen) {
        if (vaultSyncGeneration === refreshVaultGen) {
          set({
            servers,
            allCapabilities: allCaps,
            activeCapabilities: hasVaultNow
              ? activeCaps
              : EMPTY_MCP_CAPABILITIES,
            error: message,
          });
        } else {
          set({ error: message });
        }
      }
      throw err;
    } finally {
      if (storeResetGeneration === myResetGen) {
        set((state) => {
          const nextBusy = { ...state.busyServerIds };
          delete nextBusy[serverId];
          return { busyServerIds: nextBusy };
        });
      }
    }
  },

  disconnectServer: async (serverId: string) => {
    const myResetGen = storeResetGeneration;
    set((state) => ({
      error: null,
      busyServerIds: { ...state.busyServerIds, [serverId]: "disconnecting" },
    }));
    try {
      const updated = await mcpDisconnect(serverId);
      await refreshAfterServerConnectionChange(serverId, updated, false);
      return updated;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (storeResetGeneration === myResetGen) {
        set({ error: message });
      }
      throw err;
    } finally {
      if (storeResetGeneration === myResetGen) {
        set((state) => {
          const nextBusy = { ...state.busyServerIds };
          delete nextBusy[serverId];
          return { busyServerIds: nextBusy };
        });
      }
    }
  },

  oauthLogin: async (serverId: string) => {
    const myResetGen = storeResetGeneration;
    set((state) => ({
      error: null,
      busyServerIds: { ...state.busyServerIds, [serverId]: "oauth_login" },
    }));
    try {
      const updated = await mcpOauthLogin(serverId);
      await refreshAfterServerConnectionChange(serverId, updated, true);
      return updated;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const refreshVaultGen = vaultSyncGeneration;
      const servers = await mcpListServers().catch(() => get().servers);
      if (storeResetGeneration === myResetGen) {
        if (vaultSyncGeneration === refreshVaultGen) {
          set({ servers, error: message });
        } else {
          set({ error: message });
        }
      }
      throw err;
    } finally {
      if (storeResetGeneration === myResetGen) {
        set((state) => {
          const nextBusy = { ...state.busyServerIds };
          delete nextBusy[serverId];
          return { busyServerIds: nextBusy };
        });
      }
    }
  },

  oauthLogout: async (serverId: string) => {
    const myResetGen = storeResetGeneration;
    set((state) => ({
      error: null,
      busyServerIds: { ...state.busyServerIds, [serverId]: "oauth_logout" },
    }));
    try {
      const updated = await mcpOauthLogout(serverId);
      await refreshAfterServerConnectionChange(serverId, updated, false);
      return updated;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (storeResetGeneration === myResetGen) {
        set({ error: message });
      }
      throw err;
    } finally {
      if (storeResetGeneration === myResetGen) {
        set((state) => {
          const nextBusy = { ...state.busyServerIds };
          delete nextBusy[serverId];
          return { busyServerIds: nextBusy };
        });
      }
    }
  },

  setVaultOverride: async (serverId: string, enabled: boolean | null) => {
    const myVaultGen = vaultSyncGeneration;
    const myResetGen = storeResetGeneration;
    set((state) => ({
      error: null,
      busyServerIds: { ...state.busyServerIds, [serverId]: "vault_override" },
    }));
    try {
      await mcpSetVaultOverride(serverId, enabled);
      if (
        storeResetGeneration !== myResetGen ||
        vaultSyncGeneration !== myVaultGen
      ) {
        return;
      }
      const [rawServers, overrides, activeCaps, allCaps] = await Promise.all([
        mcpListServers(),
        mcpGetVaultOverrides().catch(() => []),
        mcpListCapabilities(true),
        mcpListCapabilities(false),
      ]);
      if (
        storeResetGeneration !== myResetGen ||
        vaultSyncGeneration !== myVaultGen
      ) {
        return;
      }
      const mergedServers =
        enabled === null
          ? rawServers.map((s) =>
              s.id === serverId
                ? { ...s, vault_enabled: null, effective_enabled: s.enabled }
                : s,
            )
          : isTauriRuntime()
            ? rawServers
            : mergeServersWithVaultOverrides(rawServers, overrides);

      set({
        servers: mergedServers,
        activeCapabilities: activeCaps,
        allCapabilities: allCaps,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (storeResetGeneration === myResetGen) {
        set({ error: message });
      }
      throw err;
    } finally {
      if (storeResetGeneration === myResetGen) {
        set((state) => {
          const nextBusy = { ...state.busyServerIds };
          delete nextBusy[serverId];
          return { busyServerIds: nextBusy };
        });
      }
    }
  },

  setToolPolicy: async (toolId: string, policy: ApprovalPolicy) => {
    const myVaultGen = vaultSyncGeneration;
    const myResetGen = storeResetGeneration;
    const effectivePolicy = sanitizeToolPolicy(toolId, policy);
    set({ error: null });
    try {
      await setToolApprovalPolicy(toolId, effectivePolicy);
      if (
        storeResetGeneration !== myResetGen ||
        vaultSyncGeneration !== myVaultGen
      ) {
        return;
      }
      set((state) => ({
        toolPolicies: {
          ...state.toolPolicies,
          [toolId]: effectivePolicy,
        },
      }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (storeResetGeneration === myResetGen) {
        set({ error: message });
      }
      throw err;
    }
  },

  syncToolPolicyLocal: (toolId: string, policy: ApprovalPolicy) => {
    const effectivePolicy = sanitizeToolPolicy(toolId, policy);
    set((state) => ({
      toolPolicies: {
        ...state.toolPolicies,
        [toolId]: effectivePolicy,
      },
    }));
  },

  executeMcpTool: async (
    namespacedName: string,
    args: Record<string, unknown>,
  ): Promise<ExternalToolExecutionOutput> => {
    const matched = get().activeCapabilities.tools.find(
      (t) => t.namespaced_name === namespacedName,
    );
    const parsed = matched
      ? { serverId: matched.server_id, toolName: matched.name }
      : parseNamespacedMcpToolName(namespacedName);
    if (!parsed) {
      return {
        content: JSON.stringify({
          error: `Unknown MCP tool '${namespacedName}'.`,
        }),
        isError: true,
        summary: `Unknown MCP tool '${namespacedName}'`,
      };
    }

    const res = await mcpCallTool(parsed.serverId, parsed.toolName, args);
    const textContent =
      res.text ||
      (res.structured_content !== undefined
        ? JSON.stringify(res.structured_content)
        : JSON.stringify(res.content));
    return {
      content: textContent,
      isError: res.is_error,
      summary: res.is_error
        ? `MCP error: ${textContent.slice(0, 120) || parsed.toolName}`
        : textContent.slice(0, 140) || `Executed ${parsed.toolName}`,
      data: res,
    };
  },

  readMcpResourceItem: async (resource: McpResourceItem): Promise<string> => {
    const res = await mcpReadResource(resource.serverId, resource.uri);
    return formatMcpResourceContents(res);
  },

  hydrateMcpPrompt: async (
    prompt: McpPromptItem,
    args?: Record<string, string>,
  ): Promise<string> => {
    const cleanedArgs: Record<string, string> = {};
    if (args) {
      for (const [k, v] of Object.entries(args)) {
        if (v !== "") {
          cleanedArgs[k] = v;
        }
      }
    }
    const res = await mcpGetPrompt(
      prompt.serverId,
      prompt.name,
      Object.keys(cleanedArgs).length > 0 ? cleanedArgs : null,
    );
    return formatMcpPromptMessages(res);
  },

  resetStore: () => {
    storeResetGeneration += 1;
    vaultSyncGeneration += 1;
    loadGeneration += 1;
    saveGeneration += 1;
    set({
      servers: [],
      configJson: DEFAULT_CONFIG_JSON,
      allCapabilities: EMPTY_MCP_CAPABILITIES,
      activeCapabilities: EMPTY_MCP_CAPABILITIES,
      toolPolicies: {},
      activeVaultKey: null,
      isLoading: false,
      isSavingConfig: false,
      busyServerIds: {},
      error: null,
    });
  },
  };
});
