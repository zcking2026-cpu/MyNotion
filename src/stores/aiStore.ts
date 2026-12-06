import { create } from "zustand";
import {
  type ApprovalDecision,
  buildLlmHistoryFromMessages,
  type ExternalToolExecutionOutput,
  extractCandidatePathsFromTool,
  type PendingApprovalRequest,
  runAgentTurn,
} from "../lib/ai/agentLoop";
import {
  ALWAYS_CONFIRM_TOOL_NAMES,
  APP_TOOL_DEFINITIONS,
  type AppToolHost,
  type AppWorkspaceStateSnapshot,
  executeAppTool,
  isAppToolName,
  type PendingPostTurnAction,
} from "../lib/ai/appTools";
import {
  executeWebTool,
  isWebToolName,
  WEB_TOOL_DEFINITIONS,
} from "../lib/ai/webTools";
import type {
  AgentChatMessage,
  ChatContextAttachment,
  McpResourceItem,
  ToolDefinition,
  ToolInvocationRecord,
  VaultToolResult,
} from "../lib/ai/types";
import {
  chatAppendMessage,
  chatCreateSession,
  chatDeleteSession,
  chatListMessages,
  chatListSessions,
  type ChatMessageRecord,
  chatRenameSession,
  type ChatSessionRecord,
  chatUpdateMessage,
  chatUpdateSessionProvider,
  deleteLlmProvider,
  getGlobalSetting,
  listLlmProviders,
  type LlmConnectionTestResult,
  type LlmProviderConfig,
  llmTestConnection,
  readNoteFile,
  revertAiSnapshot,
  type SaveLlmProviderInput,
  saveLlmProvider,
  searchNotes,
  setGlobalSetting,
} from "../lib/tauri";
import { useEditorStore } from "./editorStore";
import { mapMcpToolsToToolDefinitions, useMcpStore } from "./mcpStore";
import {
  normalizeVaultPath,
  registerAiHubSessionActivator,
  useVaultStore,
} from "./vaultStore";

const ACTIVE_PROVIDER_SETTING_KEY = "ai.active_provider_id";

export type AgentExecutionStatus =
  | "idle"
  | "streaming"
  | "executing_tool"
  | "awaiting_approval";

export interface PendingToolApprovalState extends PendingApprovalRequest {
  sessionId: string;
  messageId: string;
}

export interface SendAgentPromptOptions {
  text: string;
  attachments?: ChatContextAttachment[];
  includeCurrentNote?: boolean;
  appToolHost?: AppToolHost;
  externalTools?: ToolDefinition[];
  executeExternalTool?: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<ExternalToolExecutionOutput>;
  onReadMcpResource?: (resource: McpResourceItem) => Promise<string>;
}

export function buildLiveAppWorkspaceSnapshot(): AppWorkspaceStateSnapshot {
  const vs = useVaultStore.getState();
  const es = useEditorStore.getState();
  const realTabs = vs.openTabs.filter(
    (t) => !t.isVirtual && t.sourceKind !== "external",
  );
  const activeTabId =
    vs.activeTabId && realTabs.some((t) => t.id === vs.activeTabId)
      ? vs.activeTabId
      : null;
  const splitTabId =
    vs.splitTabId && realTabs.some((t) => t.id === vs.splitTabId)
      ? vs.splitTabId
      : null;
  return {
    vaultPath: vs.vaultPath,
    openTabs: realTabs.map((t) => ({
      id: t.id,
      relPath: t.relPath,
      title: t.title,
      isDirty: t.isDirty,
    })),
    activeTabId,
    splitTabId,
    favorites: vs.favorites,
    notesCatalog: vs.notesCatalog,
    tree: vs.tree,
    activeFolderView: vs.activeFolderView,
    aiHubOpen: vs.aiHubOpen,
    canNavigateBack: vs.navBackStack.length > 0,
    canNavigateForward: vs.navForwardStack.length > 0,
    ui: {
      theme: es.theme,
      tabsEnabled: es.tabsEnabled,
      sidebarOpen: es.sidebarOpen,
      rightDrawerOpen: es.rightDrawerOpen,
      rightDrawerTab: es.rightDrawerTab,
      versionRetentionLimit: es.versionRetentionLimit,
    },
  };
}

function createDefaultAppToolHost(
  onQueue: (action: PendingPostTurnAction) => void,
): AppToolHost {
  return {
    getWorkspaceState: buildLiveAppWorkspaceSnapshot,
    toggleFavorite: (relPath) => useVaultStore.getState().toggleFavorite(relPath),
    setTheme: (theme) => useEditorStore.getState().setTheme(theme),
    setTabsEnabled: (enabled) => useEditorStore.getState().setTabsEnabled(enabled),
    setSidebarOpen: (open) => useEditorStore.getState().setSidebarOpen(open),
    setRightDrawerOpen: (open) =>
      useEditorStore.getState().setRightDrawerOpen(open),
    setRightDrawerTab: (tab) => useEditorStore.getState().setRightDrawerTab(tab),
    setVersionRetentionLimit: (limit) =>
      useEditorStore.getState().setVersionRetentionLimit(limit),
    queuePostTurnAction: onQueue,
  };
}

let activeAbortController: AbortController | null = null;
let pendingApprovalResolver: ((decision: ApprovalDecision) => void) | null = null;
let vaultSyncGeneration = 0;
let activeRunGeneration = 0;
let localMsgSeq = 0;

function nextLocalId(prefix: string): string {
  localMsgSeq += 1;
  return `${prefix}-${Date.now()}-${localMsgSeq}`;
}

function pickActiveProviderId(
  providers: LlmProviderConfig[],
  preferredId: string | null,
): string | null {
  if (providers.length === 0) {
    return null;
  }
  if (preferredId && providers.some((p) => p.id === preferredId)) {
    return preferredId;
  }
  const def = providers.find((p) => p.is_default);
  return def ? def.id : providers[0].id;
}

function deriveSessionTitleFromPrompt(text: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (!singleLine) {
    return "New Chat";
  }
  if (singleLine.length <= 48) {
    return singleLine;
  }
  return `${singleLine.slice(0, 45).trimEnd()}...`;
}

export function serializeAgentMessageContent(msg: AgentChatMessage): string {
  return JSON.stringify({
    text: msg.text,
    ...(msg.llmContent ? { llmContent: msg.llmContent } : {}),
    ...(msg.reasoning ? { reasoning: msg.reasoning } : {}),
    ...(msg.toolCalls && msg.toolCalls.length > 0 ? { toolCalls: msg.toolCalls } : {}),
    ...(msg.toolCallId ? { toolCallId: msg.toolCallId } : {}),
    ...(msg.toolName ? { toolName: msg.toolName } : {}),
    ...(msg.isError ? { isError: msg.isError } : {}),
    ...(msg.attachments && msg.attachments.length > 0
      ? { attachments: msg.attachments }
      : {}),
    ...(msg.includeCurrentNote !== undefined
      ? { includeCurrentNote: msg.includeCurrentNote }
      : {}),
    ...(msg.currentNotePath ? { currentNotePath: msg.currentNotePath } : {}),
    ...(msg.notice ? { notice: msg.notice } : {}),
  });
}

export function deserializeAgentMessageRecord(
  record: ChatMessageRecord,
): AgentChatMessage {
  let parsed: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(record.content_json) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    }
  } catch {
    parsed = { text: record.content_json };
  }

  const role =
    record.role === "user" ||
    record.role === "assistant" ||
    record.role === "tool" ||
    record.role === "system"
      ? record.role
      : "assistant";

  return {
    id: record.id,
    sessionId: record.session_id,
    seq: record.seq,
    role,
    text: typeof parsed.text === "string" ? parsed.text : "",
    llmContent:
      typeof parsed.llmContent === "string" ? parsed.llmContent : undefined,
    reasoning:
      typeof parsed.reasoning === "string" ? parsed.reasoning : undefined,
    toolCalls: Array.isArray(parsed.toolCalls)
      ? (parsed.toolCalls as ToolInvocationRecord[])
      : undefined,
    toolCallId:
      typeof parsed.toolCallId === "string" ? parsed.toolCallId : undefined,
    toolName: typeof parsed.toolName === "string" ? parsed.toolName : undefined,
    isError: typeof parsed.isError === "boolean" ? parsed.isError : undefined,
    attachments: Array.isArray(parsed.attachments)
      ? (parsed.attachments as ChatContextAttachment[])
      : undefined,
    includeCurrentNote:
      typeof parsed.includeCurrentNote === "boolean"
        ? parsed.includeCurrentNote
        : undefined,
    currentNotePath:
      typeof parsed.currentNotePath === "string" ? parsed.currentNotePath : null,
    notice: typeof parsed.notice === "string" ? parsed.notice : null,
    createdAt: record.created_at,
  };
}

async function resolveContextTextBlocks(
  options: SendAgentPromptOptions,
): Promise<{ llmContent: string; currentNotePath: string | null }> {
  const vaultState = useVaultStore.getState();
  const activeTabId =
    vaultState.focusedPane === "split" && vaultState.splitTabId
      ? vaultState.splitTabId
      : vaultState.activeTabId;
  const activeTab =
    vaultState.openTabs.find(
      (t) => t.id === activeTabId && !t.isVirtual && t.sourceKind !== "external",
    ) ?? null;

  const contextSections: string[] = [];
  const attachedPathsSeen = new Set<string>();

  if (options.includeCurrentNote && activeTab) {
    const cleanRel = normalizeVaultPath(activeTab.relPath);
    attachedPathsSeen.add(cleanRel.toLowerCase());
    contextSections.push(
      `[Current Open Note: ${cleanRel}]\n\`\`\`markdown\n${activeTab.content}\n\`\`\``,
    );
  }

  for (const att of options.attachments ?? []) {
    if (att.kind === "note") {
      const cleanRel = normalizeVaultPath(att.relPath);
      if (attachedPathsSeen.has(cleanRel.toLowerCase())) {
        continue;
      }
      attachedPathsSeen.add(cleanRel.toLowerCase());
      const openTab = vaultState.openTabs.find(
        (t) =>
          t.relPath.toLowerCase() === cleanRel.toLowerCase() &&
          !t.isVirtual &&
          t.sourceKind !== "external",
      );
      if (openTab) {
        contextSections.push(
          `[Attached Note: ${cleanRel}]\n\`\`\`markdown\n${openTab.content}\n\`\`\``,
        );
      } else {
        try {
          const note = await readNoteFile(cleanRel);
          contextSections.push(
            `[Attached Note: ${cleanRel}]\n\`\`\`markdown\n${note.content}\n\`\`\``,
          );
        } catch (err) {
          contextSections.push(
            `[Attached Note: ${cleanRel}] (failed to read: ${err instanceof Error ? err.message : String(err)})`,
          );
        }
      }
    } else if (att.kind === "folder") {
      const folderRel = normalizeVaultPath(att.relPath);
      try {
        const hits = await searchNotes({
          folder_rel: folderRel || null,
          limit: 50,
        });
        const listLines =
          hits.length > 0
            ? hits.map((h) => `- ${h.rel_path} (${h.title})`).join("\n")
            : "(no indexed notes found in folder)";
        contextSections.push(
          `[Attached Folder: ${folderRel || "/"}]\n${listLines}`,
        );
      } catch {
        contextSections.push(`[Attached Folder: ${folderRel || "/"}]`);
      }
    } else if (att.kind === "mcp_resource") {
      const readResourceFn =
        options.onReadMcpResource ??
        ((resource: McpResourceItem) =>
          useMcpStore.getState().readMcpResourceItem(resource));
      try {
        const resourceText = await readResourceFn({
          serverId: att.serverId,
          serverName: att.serverName,
          uri: att.uri,
          name: att.name,
          mimeType: att.mimeType,
        });
        contextSections.push(
          `[Attached MCP Resource (${att.serverName}): ${att.name} (${att.uri})]\n${resourceText}`,
        );
      } catch (err) {
        contextSections.push(
          `[Attached MCP Resource (${att.serverName}): ${att.uri}] (error reading resource: ${err instanceof Error ? err.message : String(err)})`,
        );
      }
    }
  }

  const trimmedText = options.text.trim();
  const llmContent =
    contextSections.length > 0
      ? `${trimmedText}\n\n---\nContext:\n${contextSections.join("\n\n")}`
      : trimmedText;

  return {
    llmContent,
    currentNotePath:
      options.includeCurrentNote && activeTab ? activeTab.relPath : null,
  };
}

function buildSyncOptionsAfterTool(
  toolName: string,
  args: Record<string, unknown>,
  result: VaultToolResult,
) {
  if (toolName === "move_or_rename_note") {
    const firstDiff = result.diffs[0];
    const dataObj =
      result.data && typeof result.data === "object"
        ? (result.data as Record<string, unknown>)
        : {};
    const fromRel =
      firstDiff?.previous_rel_path ??
      (typeof dataObj.from_rel === "string"
        ? dataObj.from_rel
        : typeof args.from_rel === "string"
          ? args.from_rel
          : "");
    const toRel =
      firstDiff?.rel_path ??
      (typeof dataObj.to_rel === "string"
        ? dataObj.to_rel
        : typeof args.to_rel === "string"
          ? args.to_rel
          : "");
    return {
      affectedPaths: result.affected_paths,
      movedFromTo: fromRel && toRel ? { fromRel, toRel } : null,
      deletedPaths: [] as string[],
    };
  }

  if (toolName === "delete_note") {
    return {
      affectedPaths: result.affected_paths,
      movedFromTo: null,
      deletedPaths: result.affected_paths,
    };
  }

  return {
    affectedPaths: result.affected_paths,
    movedFromTo: null,
    deletedPaths: [] as string[],
  };
}

export interface AiState {
  providers: LlmProviderConfig[];
  activeProviderId: string | null;
  isLoadingProviders: boolean;
  isSavingProvider: boolean;
  testingProviderId: string | null;
  providerError: string | null;
  testResultsByProvider: Record<string, LlmConnectionTestResult>;

  activeVaultKey: string | null;
  sessions: ChatSessionRecord[];
  activeSessionId: string | null;
  messagesBySession: Record<string, AgentChatMessage[]>;
  isLoadingSessions: boolean;
  isLoadingMessages: boolean;
  chatError: string | null;
  agentStatus: AgentExecutionStatus;
  activeRunSessionId: string | null;
  pendingApproval: PendingToolApprovalState | null;
  activeTurnNotice: string | null;
  pendingPostTurnAction: PendingPostTurnAction | null;

  loadProviders: () => Promise<void>;
  saveProvider: (input: SaveLlmProviderInput) => Promise<LlmProviderConfig>;
  deleteProvider: (id: string) => Promise<void>;
  setActiveProviderId: (id: string) => Promise<void>;
  setDefaultProvider: (id: string) => Promise<void>;
  testProviderConnection: (id: string) => Promise<LlmConnectionTestResult>;
  clearProviderError: () => void;

  syncVaultContext: (vaultKey: string | null) => Promise<void>;
  loadSessions: () => Promise<void>;
  selectSession: (sessionId: string) => Promise<void>;
  createSession: (title?: string) => Promise<ChatSessionRecord>;
  renameSession: (sessionId: string, title: string) => Promise<void>;
  deleteSession: (sessionId: string) => Promise<void>;
  sendPrompt: (options: SendAgentPromptOptions) => Promise<void>;
  stopAgentTurn: () => void;
  resolvePendingApproval: (
    decision: Exclude<ApprovalDecision, { action: "abort" }>,
  ) => void;
  undoToolSnapshot: (
    sessionId: string,
    messageId: string,
    toolCallId: string,
    snapshotId: string,
  ) => Promise<void>;
  clearPendingPostTurnAction: () => void;
  clearChatError: () => void;

  resetStore: () => void;
}

const initialChatState = {
  activeVaultKey: null as string | null,
  sessions: [] as ChatSessionRecord[],
  activeSessionId: null as string | null,
  messagesBySession: {} as Record<string, AgentChatMessage[]>,
  isLoadingSessions: false,
  isLoadingMessages: false,
  chatError: null as string | null,
  agentStatus: "idle" as AgentExecutionStatus,
  activeRunSessionId: null as string | null,
  pendingApproval: null as PendingToolApprovalState | null,
  activeTurnNotice: null as string | null,
  pendingPostTurnAction: null as PendingPostTurnAction | null,
};

export const useAiStore = create<AiState>((set, get) => ({
  providers: [],
  activeProviderId: null,
  isLoadingProviders: false,
  isSavingProvider: false,
  testingProviderId: null,
  providerError: null,
  testResultsByProvider: {},
  ...initialChatState,

  loadProviders: async () => {
    set({ isLoadingProviders: true, providerError: null });
    try {
      const [providers, savedActiveId] = await Promise.all([
        listLlmProviders(),
        getGlobalSetting(ACTIVE_PROVIDER_SETTING_KEY).catch(() => null),
      ]);
      const nextActive = pickActiveProviderId(
        providers,
        get().activeProviderId ?? savedActiveId,
      );
      set({
        providers,
        activeProviderId: nextActive,
        isLoadingProviders: false,
      });
    } catch (err) {
      set({
        isLoadingProviders: false,
        providerError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  saveProvider: async (input: SaveLlmProviderInput) => {
    set({ isSavingProvider: true, providerError: null });
    try {
      const saved = await saveLlmProvider(input);
      const providers = await listLlmProviders();
      const currentList = providers.length > 0 ? providers : [saved];
      const nextActive = saved.is_default
        ? saved.id
        : pickActiveProviderId(currentList, get().activeProviderId ?? saved.id);

      set((state) => {
        const nextResults = { ...state.testResultsByProvider };
        delete nextResults[saved.id];
        return {
          providers: currentList,
          activeProviderId: nextActive,
          isSavingProvider: false,
          testResultsByProvider: nextResults,
        };
      });
      return saved;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ isSavingProvider: false, providerError: message });
      throw err;
    }
  },

  deleteProvider: async (id: string) => {
    set({ providerError: null });
    try {
      await deleteLlmProvider(id);
      const remaining = await listLlmProviders();
      set((state) => {
        const nextResults = { ...state.testResultsByProvider };
        delete nextResults[id];
        const nextActive = pickActiveProviderId(
          remaining,
          state.activeProviderId === id ? null : state.activeProviderId,
        );
        return {
          providers: remaining,
          activeProviderId: nextActive,
          testResultsByProvider: nextResults,
        };
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ providerError: message });
      throw err;
    }
  },

  setActiveProviderId: async (id: string) => {
    const exists = get().providers.some((p) => p.id === id);
    if (!exists) {
      return;
    }
    set({ activeProviderId: id });
    try {
      await setGlobalSetting(ACTIVE_PROVIDER_SETTING_KEY, id);
    } catch {
      // Ignore persistence error outside Tauri
    }
    const activeSessionId = get().activeSessionId;
    if (activeSessionId && get().activeVaultKey) {
      try {
        const updated = await chatUpdateSessionProvider(activeSessionId, id);
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === updated.id ? updated : s,
          ),
        }));
      } catch {
        // Non-fatal if session isn't persisted yet
      }
    }
  },

  setDefaultProvider: async (id: string) => {
    const target = get().providers.find((p) => p.id === id);
    if (!target) {
      return;
    }
    await get().saveProvider({
      id: target.id,
      name: target.name,
      kind: target.kind,
      base_url: target.base_url,
      model_id: target.model_id,
      context_window: target.context_window,
      temperature: target.temperature,
      api_key: null,
      clear_api_key: false,
      is_default: true,
    });
    await get().setActiveProviderId(id);
  },

  testProviderConnection: async (id: string) => {
    set({ testingProviderId: id, providerError: null });
    try {
      const res = await llmTestConnection(id);
      set((state) => ({
        testingProviderId: null,
        testResultsByProvider: {
          ...state.testResultsByProvider,
          [id]: res,
        },
      }));
      return res;
    } catch (err) {
      const res: LlmConnectionTestResult = {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
        latency_ms: 0,
      };
      set((state) => ({
        testingProviderId: null,
        testResultsByProvider: {
          ...state.testResultsByProvider,
          [id]: res,
        },
      }));
      return res;
    }
  },

  clearProviderError: () => set({ providerError: null }),

  syncVaultContext: async (vaultKey: string | null) => {
    vaultSyncGeneration += 1;
    activeRunGeneration += 1;
    const myGen = vaultSyncGeneration;
    get().stopAgentTurn();

    if (!vaultKey) {
      set({ ...initialChatState });
      return;
    }

    set({
      ...initialChatState,
      activeVaultKey: vaultKey,
      isLoadingSessions: true,
    });

    try {
      const sessions = await chatListSessions();
      if (vaultSyncGeneration !== myGen) {
        return;
      }
      const firstSession = sessions[0] ?? null;
      set({
        sessions,
        activeSessionId: firstSession ? firstSession.id : null,
        isLoadingSessions: false,
      });
      if (firstSession) {
        await get().selectSession(firstSession.id);
      }
    } catch (err) {
      if (vaultSyncGeneration !== myGen) {
        return;
      }
      set({
        isLoadingSessions: false,
        chatError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  loadSessions: async () => {
    if (!get().activeVaultKey) {
      return;
    }
    const myGen = vaultSyncGeneration;
    set({ isLoadingSessions: true, chatError: null });
    try {
      const sessions = await chatListSessions();
      if (vaultSyncGeneration !== myGen) {
        return;
      }
      set({ sessions, isLoadingSessions: false });
    } catch (err) {
      if (vaultSyncGeneration !== myGen) {
        return;
      }
      set({
        isLoadingSessions: false,
        chatError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  selectSession: async (sessionId: string) => {
    const myGen = vaultSyncGeneration;
    const targetSession = get().sessions.find((s) => s.id === sessionId);
    set({
      activeSessionId: sessionId,
      isLoadingMessages: true,
      chatError: null,
      activeTurnNotice: null,
    });
    if (
      targetSession?.provider_id &&
      get().providers.some((p) => p.id === targetSession.provider_id)
    ) {
      set({ activeProviderId: targetSession.provider_id });
    }

    try {
      const records = await chatListMessages(sessionId);
      if (vaultSyncGeneration !== myGen) {
        return;
      }
      const messages = records.map(deserializeAgentMessageRecord);
      set((state) => ({
        isLoadingMessages: false,
        messagesBySession: {
          ...state.messagesBySession,
          [sessionId]: messages,
        },
      }));
    } catch (err) {
      if (vaultSyncGeneration !== myGen) {
        return;
      }
      set({
        isLoadingMessages: false,
        chatError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  createSession: async (title?: string) => {
    const activeProviderId = get().activeProviderId;
    const created = await chatCreateSession(title ?? null, activeProviderId);
    set((state) => ({
      sessions: [created, ...state.sessions],
      activeSessionId: created.id,
      messagesBySession: {
        ...state.messagesBySession,
        [created.id]: [],
      },
      chatError: null,
      activeTurnNotice: null,
    }));
    return created;
  },

  renameSession: async (sessionId: string, title: string) => {
    const updated = await chatRenameSession(sessionId, title);
    set((state) => ({
      sessions: state.sessions
        .map((s) => (s.id === sessionId ? updated : s))
        .sort((a, b) => b.updated_at - a.updated_at),
    }));
  },

  deleteSession: async (sessionId: string) => {
    if (get().activeRunSessionId === sessionId) {
      get().stopAgentTurn();
    }
    await chatDeleteSession(sessionId);

    let nextActiveId: string | null = get().activeSessionId;
    set((state) => {
      const remaining = state.sessions.filter((s) => s.id !== sessionId);
      const nextMsgs = { ...state.messagesBySession };
      delete nextMsgs[sessionId];
      if (state.activeSessionId === sessionId) {
        nextActiveId = remaining[0]?.id ?? null;
      }
      return {
        sessions: remaining,
        activeSessionId: nextActiveId,
        messagesBySession: nextMsgs,
        activeTurnNotice: null,
      };
    });

    if (nextActiveId && !get().messagesBySession[nextActiveId]) {
      await get().selectSession(nextActiveId);
    }
  },

  sendPrompt: async (options: SendAgentPromptOptions) => {
    const cleanText = options.text.trim();
    if (!cleanText) {
      return;
    }
    if (get().agentStatus !== "idle") {
      return;
    }

    const providerId =
      get().activeProviderId ??
      get().providers.find((p) => p.is_default)?.id ??
      get().providers[0]?.id ??
      null;
    if (!providerId) {
      set({
        chatError:
          "No AI model configured. Open Settings -> AI Models to add a provider.",
      });
      return;
    }

    // Claim the run lock & AbortController synchronously BEFORE any await
    // so concurrent sendPrompt calls cannot overlap and stopAgentTurn/syncVaultContext can abort immediately.
    const myVaultGen = vaultSyncGeneration;
    const myRunGen = ++activeRunGeneration;
    const controller = new AbortController();
    activeAbortController = controller;
    let myApprovalResolver: ((decision: ApprovalDecision) => void) | null = null;

    const isRunCurrent = () =>
      activeRunGeneration === myRunGen &&
      vaultSyncGeneration === myVaultGen &&
      !controller.signal.aborted;

    let sessionId = get().activeSessionId;
    let queuedPostTurnAction: PendingPostTurnAction | null = null;
    let completedPostTurnAction: PendingPostTurnAction | null = null;

    const effectiveAppToolHost: AppToolHost = options.appToolHost
      ? {
          ...options.appToolHost,
          queuePostTurnAction: (action) => {
            if (!isRunCurrent()) {
              return;
            }
            queuedPostTurnAction = action;
            options.appToolHost?.queuePostTurnAction?.(action);
          },
        }
      : createDefaultAppToolHost((action) => {
          if (!isRunCurrent()) {
            return;
          }
          queuedPostTurnAction = action;
        });

    set({
      chatError: null,
      activeTurnNotice: null,
      agentStatus: "streaming",
      activeRunSessionId: sessionId,
      pendingApproval: null,
      pendingPostTurnAction: null,
    });

    try {
      if (!sessionId) {
        const created = await get().createSession(
          deriveSessionTitleFromPrompt(cleanText),
        );
        if (!isRunCurrent()) {
          return;
        }
        sessionId = created.id;
        set({ activeRunSessionId: sessionId });
      } else {
        const currentSession = get().sessions.find((s) => s.id === sessionId);
        const existingMsgs = get().messagesBySession[sessionId] ?? [];
        if (
          currentSession &&
          currentSession.title === "New Chat" &&
          existingMsgs.length === 0
        ) {
          void get()
            .renameSession(sessionId, deriveSessionTitleFromPrompt(cleanText))
            .catch(() => {});
        }
      }

      const { llmContent, currentNotePath } =
        await resolveContextTextBlocks(options);
      if (!isRunCurrent()) {
        return;
      }

      const priorMessages = get().messagesBySession[sessionId] ?? [];

      const userMsg: AgentChatMessage = {
        id: nextLocalId("msg-user"),
        sessionId,
        seq: priorMessages.length + 1,
        role: "user",
        text: cleanText,
        llmContent,
        attachments: options.attachments ?? [],
        includeCurrentNote: Boolean(options.includeCurrentNote),
        currentNotePath,
        createdAt: Date.now(),
      };

      const persisted = await chatAppendMessage(
        sessionId,
        "user",
        serializeAgentMessageContent(userMsg),
        userMsg.id,
      );
      if (!isRunCurrent()) {
        return;
      }
      userMsg.id = persisted.id;
      userMsg.seq = persisted.seq;
      userMsg.createdAt = persisted.created_at;

      const nextMessagesWithUser = [...priorMessages, userMsg];
      set((state) => ({
        messagesBySession: {
          ...state.messagesBySession,
          [sessionId!]: nextMessagesWithUser,
        },
        sessions: state.sessions
          .map((s) =>
            s.id === sessionId ? { ...s, updated_at: userMsg.createdAt } : s,
          )
          .sort((a, b) => b.updated_at - a.updated_at),
      }));

      const llmHistory = buildLlmHistoryFromMessages(nextMessagesWithUser);

      const upsertAssistantInStore = (msg: AgentChatMessage) => {
        if (
          activeRunGeneration !== myRunGen ||
          vaultSyncGeneration !== myVaultGen
        ) {
          return;
        }
        set((state) => {
          const list = state.messagesBySession[sessionId!] ?? [];
          const exists = list.some((m) => m.id === msg.id);
          const updatedList = exists
            ? list.map((m) => (m.id === msg.id ? msg : m))
            : [...list, msg];
          return {
            messagesBySession: {
              ...state.messagesBySession,
              [sessionId!]: updatedList,
            },
          };
        });
      };

      const storeMcpTools = mapMcpToolsToToolDefinitions(
        useMcpStore.getState().activeCapabilities.tools,
      );
      const effectiveExternalTools = (() => {
        const merged: ToolDefinition[] = [];
        const seen = new Set<string>();
        for (const tool of APP_TOOL_DEFINITIONS) {
          if (!seen.has(tool.name)) {
            seen.add(tool.name);
            merged.push(tool);
          }
        }
        for (const tool of WEB_TOOL_DEFINITIONS) {
          if (!seen.has(tool.name)) {
            seen.add(tool.name);
            merged.push(tool);
          }
        }
        for (const tool of options.externalTools ?? []) {
          if (!seen.has(tool.name)) {
            seen.add(tool.name);
            merged.push(tool);
          }
        }
        for (const tool of storeMcpTools) {
          if (!seen.has(tool.name)) {
            seen.add(tool.name);
            merged.push(tool);
          }
        }
        return merged;
      })();

      const effectiveExecuteExternalTool = async (
        name: string,
        args: Record<string, unknown>,
      ): Promise<ExternalToolExecutionOutput> => {
        if (isAppToolName(name)) {
          if (!isRunCurrent()) {
            return {
              isError: true,
              summary: "Cancelled because AI turn is no longer active.",
              content: JSON.stringify({
                error: "Cancelled because AI turn is no longer active.",
              }),
            };
          }
          return executeAppTool(name, args, effectiveAppToolHost);
        }
        if (isWebToolName(name)) {
          if (!isRunCurrent()) {
            return {
              isError: true,
              summary: "Cancelled because AI turn is no longer active.",
              content: JSON.stringify({
                error: "Cancelled because AI turn is no longer active.",
              }),
            };
          }
          return executeWebTool(name, args);
        }
        if (options.executeExternalTool) {
          return options.executeExternalTool(name, args);
        }
        return useMcpStore.getState().executeMcpTool(name, args);
      };

      const outcome = await runAgentTurn({
        sessionId,
        providerId,
        history: llmHistory,
        signal: controller.signal,
        externalTools: effectiveExternalTools,
        executeExternalTool: effectiveExecuteExternalTool,
        onApprovalPolicyChanged: (toolName, policy) => {
          if (
            policy === "always_allow" &&
            ALWAYS_CONFIRM_TOOL_NAMES.has(toolName)
          ) {
            return;
          }
          useMcpStore.getState().syncToolPolicyLocal(toolName, policy);
        },
        onStatusChange: (status) => {
          if (
            activeRunGeneration !== myRunGen ||
            vaultSyncGeneration !== myVaultGen
          ) {
            return;
          }
          if (controller.signal.aborted && status !== "idle") {
            return;
          }
          set({
            agentStatus: status,
            pendingApproval:
              status === "awaiting_approval" ? get().pendingApproval : null,
          });
        },
        onAssistantMessageStart: (msg) => {
          if (
            activeRunGeneration !== myRunGen ||
            vaultSyncGeneration !== myVaultGen
          ) {
            return;
          }
          upsertAssistantInStore(msg);
        },
        onAssistantMessageUpdate: (msg) => {
          if (
            activeRunGeneration !== myRunGen ||
            vaultSyncGeneration !== myVaultGen ||
            controller.signal.aborted
          ) {
            return;
          }
          upsertAssistantInStore(msg);
        },
        onAssistantMessageComplete: async (msg) => {
          if (
            activeRunGeneration !== myRunGen ||
            vaultSyncGeneration !== myVaultGen
          ) {
            return;
          }
          upsertAssistantInStore(msg);
          const hasPersistable =
            msg.text.trim().length > 0 ||
            (msg.toolCalls && msg.toolCalls.length > 0) ||
            Boolean(msg.notice);
          if (!hasPersistable) {
            return;
          }
          try {
            const saved = await chatAppendMessage(
              sessionId!,
              "assistant",
              serializeAgentMessageContent(msg),
              msg.id,
            );
            if (
              activeRunGeneration !== myRunGen ||
              vaultSyncGeneration !== myVaultGen
            ) {
              return;
            }
            upsertAssistantInStore({
              ...msg,
              id: saved.id,
              seq: saved.seq,
              createdAt: saved.created_at,
            });
          } catch {
            // Keep in-memory message if persistence fails
          }
        },
        onToolResult: async (_assistantMsg, toolCall) => {
          if (
            activeRunGeneration !== myRunGen ||
            vaultSyncGeneration !== myVaultGen ||
            toolCall.resultText === undefined
          ) {
            return;
          }
          const toolMsg: AgentChatMessage = {
            id: nextLocalId("msg-tool"),
            sessionId: sessionId!,
            seq: 0,
            role: "tool",
            text: toolCall.resultText,
            toolCallId: toolCall.id,
            toolName: toolCall.name,
            isError: Boolean(toolCall.isError),
            createdAt: Date.now(),
          };
          try {
            const saved = await chatAppendMessage(
              sessionId!,
              "tool",
              serializeAgentMessageContent(toolMsg),
              toolMsg.id,
            );
            if (
              activeRunGeneration !== myRunGen ||
              vaultSyncGeneration !== myVaultGen
            ) {
              return;
            }
            set((state) => ({
              messagesBySession: {
                ...state.messagesBySession,
                [sessionId!]: [
                  ...(state.messagesBySession[sessionId!] ?? []),
                  {
                    ...toolMsg,
                    id: saved.id,
                    seq: saved.seq,
                    createdAt: saved.created_at,
                  },
                ],
              },
            }));
          } catch {
            // Non-fatal
          }
        },
        prepareAffectedPathsBeforeTool: async (paths, isMutating) => {
          if (vaultSyncGeneration !== myVaultGen) {
            return { ok: false, error: "Vault switched during AI turn." };
          }
          if (!isMutating && paths.length === 0) {
            return { ok: true };
          }
          const flushAllDirty = paths.length >= 2;
          return useVaultStore
            .getState()
            .prepareTabsForAiMutation(paths, { flushAllDirty });
        },
        syncAfterMutation: async ({ toolName, args, result }) => {
          if (vaultSyncGeneration !== myVaultGen) {
            return;
          }
          const syncOpts = buildSyncOptionsAfterTool(toolName, args, result);
          await useVaultStore.getState().syncAfterAiMutation(syncOpts);
        },
        requestApproval: (req) => {
          if (
            controller.signal.aborted ||
            activeRunGeneration !== myRunGen ||
            vaultSyncGeneration !== myVaultGen
          ) {
            return Promise.resolve({ action: "abort" });
          }
          const currentMsgs = get().messagesBySession[sessionId!] ?? [];
          const owningAssistant = [...currentMsgs]
            .reverse()
            .find(
              (m) =>
                m.role === "assistant" &&
                m.toolCalls?.some((t) => t.id === req.toolCallId),
            );
          set({
            agentStatus: "awaiting_approval",
            pendingApproval: {
              ...req,
              sessionId: sessionId!,
              messageId: owningAssistant?.id ?? "",
            },
          });
          return new Promise<ApprovalDecision>((resolve) => {
            myApprovalResolver = resolve;
            pendingApprovalResolver = resolve;
          });
        },
      });

      if (
        activeRunGeneration === myRunGen &&
        vaultSyncGeneration === myVaultGen
      ) {
        if (outcome.notice) {
          set({ activeTurnNotice: outcome.notice });
        }
        if (outcome.status === "error" && outcome.error) {
          set({ chatError: outcome.error });
        }
        if (
          outcome.status === "completed" &&
          !controller.signal.aborted &&
          queuedPostTurnAction !== null
        ) {
          completedPostTurnAction = queuedPostTurnAction;
        }
      }
    } catch (err) {
      if (
        activeRunGeneration === myRunGen &&
        vaultSyncGeneration === myVaultGen &&
        !controller.signal.aborted
      ) {
        set({
          chatError: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      if (activeAbortController === controller) {
        activeAbortController = null;
      }
      if (myApprovalResolver && pendingApprovalResolver === myApprovalResolver) {
        pendingApprovalResolver = null;
      }
      if (
        activeRunGeneration === myRunGen &&
        vaultSyncGeneration === myVaultGen
      ) {
        set({
          agentStatus: "idle",
          activeRunSessionId: null,
          pendingApproval: null,
          ...(completedPostTurnAction
            ? { pendingPostTurnAction: completedPostTurnAction }
            : {}),
        });
      }
    }
  },

  stopAgentTurn: () => {
    if (pendingApprovalResolver) {
      const resolve = pendingApprovalResolver;
      pendingApprovalResolver = null;
      resolve({ action: "abort" });
    }
    if (activeAbortController) {
      activeAbortController.abort();
      activeAbortController = null;
    }
    set({
      agentStatus: "idle",
      activeRunSessionId: null,
      pendingApproval: null,
    });
  },

  resolvePendingApproval: (
    decision: Exclude<ApprovalDecision, { action: "abort" }>,
  ) => {
    const pending = get().pendingApproval;
    const requiresAlwaysConfirm = Boolean(
      pending &&
        (pending.requireAlwaysConfirm ||
          ALWAYS_CONFIRM_TOOL_NAMES.has(pending.toolName)),
    );
    const effectiveDecision: Exclude<ApprovalDecision, { action: "abort" }> =
      decision.action === "always_allow" && requiresAlwaysConfirm
        ? { action: "approve" }
        : decision;
    const resolver = pendingApprovalResolver;
    pendingApprovalResolver = null;
    set({ pendingApproval: null });
    resolver?.(effectiveDecision);
  },

  undoToolSnapshot: async (
    sessionId: string,
    messageId: string,
    toolCallId: string,
    snapshotId: string,
  ) => {
    const myVaultGen = vaultSyncGeneration;
    const list = get().messagesBySession[sessionId] ?? [];
    const targetMsg = list.find((m) => m.id === messageId);
    const targetTool = targetMsg?.toolCalls?.find((t) => t.id === toolCallId);

    const candidatePaths = targetTool
      ? extractCandidatePathsFromTool(targetTool.name, targetTool.args, {
          affected_paths: targetTool.affectedPaths ?? [],
          diffs: targetTool.diffs ?? [],
        })
      : [];

    if (candidatePaths.length > 0) {
      const prep = await useVaultStore
        .getState()
        .prepareTabsForAiMutation(candidatePaths);
      if (!prep.ok) {
        throw new Error(
          prep.error ??
            "Resolve open tab conflicts or unsaved changes before undoing.",
        );
      }
    }

    if (vaultSyncGeneration !== myVaultGen) {
      return;
    }

    const revertedPaths = await revertAiSnapshot(snapshotId);

    let movedFromTo: { fromRel: string; toRel: string } | null = null;
    let deletedPaths: string[] = [];
    if (targetTool?.name === "move_or_rename_note") {
      const diff = targetTool.diffs?.[0];
      const currentDest =
        diff?.rel_path ??
        (typeof targetTool.args.to_rel === "string"
          ? targetTool.args.to_rel
          : "");
      const originalSrc =
        diff?.previous_rel_path ??
        (typeof targetTool.args.from_rel === "string"
          ? targetTool.args.from_rel
          : "");
      if (currentDest && originalSrc) {
        movedFromTo = { fromRel: currentDest, toRel: originalSrc };
      }
    } else if (targetTool?.name === "create_note") {
      const diffKind = targetTool.diffs?.[0]?.kind;
      const isPureCreate =
        diffKind === "create" ||
        (diffKind === undefined && targetTool.args?.overwrite !== true);
      if (isPureCreate) {
        deletedPaths = revertedPaths;
      }
    }

    if (vaultSyncGeneration !== myVaultGen) {
      return;
    }

    await useVaultStore.getState().syncAfterAiMutation({
      affectedPaths: revertedPaths,
      movedFromTo,
      deletedPaths,
    });

    if (vaultSyncGeneration !== myVaultGen) {
      return;
    }

    if (targetMsg) {
      const updatedMsg: AgentChatMessage = {
        ...targetMsg,
        toolCalls: (targetMsg.toolCalls ?? []).map((tc) =>
          tc.id === toolCallId
            ? { ...tc, status: "reverted", reverted: true }
            : tc,
        ),
      };
      set((state) => ({
        messagesBySession: {
          ...state.messagesBySession,
          [sessionId]: (state.messagesBySession[sessionId] ?? []).map((m) =>
            m.id === messageId ? updatedMsg : m,
          ),
        },
      }));
      try {
        await chatUpdateMessage(
          messageId,
          serializeAgentMessageContent(updatedMsg),
        );
      } catch {
        // Non-fatal if message wasn't persisted
      }
    }
  },

  clearPendingPostTurnAction: () => set({ pendingPostTurnAction: null }),

  clearChatError: () => set({ chatError: null }),

  resetStore: () => {
    vaultSyncGeneration += 1;
    activeRunGeneration += 1;
    if (pendingApprovalResolver) {
      const resolve = pendingApprovalResolver;
      pendingApprovalResolver = null;
      resolve({ action: "abort" });
    }
    if (activeAbortController) {
      activeAbortController.abort();
      activeAbortController = null;
    }
    set({
      providers: [],
      activeProviderId: null,
      isLoadingProviders: false,
      isSavingProvider: false,
      testingProviderId: null,
      providerError: null,
      testResultsByProvider: {},
      ...initialChatState,
    });
  },
}));

registerAiHubSessionActivator((sessionId) => {
  const state = useAiStore.getState();
  if (
    state.agentStatus === "idle" &&
    state.activeSessionId !== sessionId &&
    state.sessions.some((s) => s.id === sessionId)
  ) {
    void state.selectSession(sessionId);
  }
});
