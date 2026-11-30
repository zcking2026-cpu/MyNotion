import {
  AlertCircle,
  AtSign,
  Check,
  Files,
  FileText,
  Folder,
  FolderTree,
  ListTodo,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plug,
  Plus,
  Search,
  Send,
  Settings,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ExternalToolExecutionOutput } from "../../lib/ai/agentLoop";
import type { AppToolHost } from "../../lib/ai/appTools";
import type {
  AgentChatMessage,
  ChatContextAttachment,
  McpPromptItem,
  McpResourceItem,
  ToolDefinition,
} from "../../lib/ai/types";
import { useAiStore } from "../../stores/aiStore";
import { useEditorStore } from "../../stores/editorStore";
import {
  mapMcpPromptsToItems,
  mapMcpResourcesToItems,
  mapMcpToolsToToolDefinitions,
  useMcpStore,
} from "../../stores/mcpStore";
import { useVaultStore } from "../../stores/vaultStore";
import {
  resolveWikilinkNote,
  splitWikilinkTarget,
} from "../editor/extensions/WikilinkNode";
import type { NoteSummary } from "../editor/types";
import {
  buildContextPickerItems,
  ContextPicker,
  toContextAttachment,
} from "./ContextPicker";
import {
  buildPromptPickerItems,
  PromptArgumentModal,
  PromptPicker,
} from "./PromptPicker";
import { ToolApprovalCard } from "./ToolApprovalCard";

export interface AiWorkspaceViewProps {
  onOpenNoteCitation?: (relPath: string) => void;
  onOpenSettings?: () => void;
  appToolHost?: AppToolHost;
  externalTools?: ToolDefinition[];
  executeExternalTool?: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<ExternalToolExecutionOutput>;
  mcpResources?: McpResourceItem[];
  mcpPrompts?: McpPromptItem[];
  onReadMcpResource?: (resource: McpResourceItem) => Promise<string>;
  onRunMcpPrompt?: (
    prompt: McpPromptItem,
    args?: Record<string, string>,
  ) => Promise<string | void> | string | void;
}

interface StarterCard {
  id: string;
  title: string;
  description: string;
  prompt: string;
  icon: "search" | "organize" | "tasks" | "cleanup";
}

const STARTER_CARDS: StarterCard[] = [
  {
    id: "search-summarize",
    title: "Search & Summarize",
    description:
      "Search across your Vault notes and synthesize a structured summary with clickable citations.",
    prompt: "Search and summarize all notes in this Vault about ",
    icon: "search",
  },
  {
    id: "organize-tag",
    title: "Organize & Tag",
    description:
      "Group loose root notes into topic folders and keep frontmatter tags consistent.",
    prompt:
      "Inspect loose notes in the Vault root, suggest topic folders, and organize them with clean tags.",
    icon: "organize",
  },
  {
    id: "extract-tasks",
    title: "Extract Open Tasks",
    description:
      "Collect unfinished tasks across your Vault and prioritize next steps by note.",
    prompt:
      "Extract all open tasks across the Vault and organize them by priority and note.",
    icon: "tasks",
  },
  {
    id: "cleanup-dedupe",
    title: "Clean Up & Deduplicate",
    description:
      "Identify duplicate, outdated, or blank notes and review every deletion before applying.",
    prompt:
      "Scan the Vault for duplicate or empty notes and list cleanup suggestions before proposing any deletes.",
    icon: "cleanup",
  },
];

function renderStarterIcon(kind: StarterCard["icon"]) {
  const cls = "h-4 w-4 text-[var(--mn-accent)]";
  switch (kind) {
    case "search":
      return <Search className={cls} strokeWidth={1.6} />;
    case "organize":
      return <FolderTree className={cls} strokeWidth={1.6} />;
    case "tasks":
      return <ListTodo className={cls} strokeWidth={1.6} />;
    case "cleanup":
      return <Files className={cls} strokeWidth={1.6} />;
  }
}

export function resolveNoteCitationPath(
  rawTarget: string,
  notesCatalog: NoteSummary[],
): string {
  let normalizedInput = rawTarget.trim();
  if (
    normalizedInput.startsWith("[[") &&
    normalizedInput.endsWith("]]") &&
    normalizedInput.length >= 4
  ) {
    normalizedInput = normalizedInput.slice(2, -2).trim();
  }
  const pipeIdx = normalizedInput.indexOf("|");
  if (pipeIdx !== -1) {
    normalizedInput = normalizedInput.slice(0, pipeIdx).trim();
  }
  const { notePart } = splitWikilinkTarget(normalizedInput);
  const matched = resolveWikilinkNote(notePart, notesCatalog);
  if (matched) {
    return matched.relPath;
  }
  const clean = notePart.replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (!clean) {
    return "";
  }
  return clean.toLowerCase().endsWith(".md") ? clean : `${clean}.md`;
}

function renderInlineWithCitations(
  line: string,
  notesCatalog: NoteSummary[],
  onOpenCitation: (relPath: string) => void,
  keyPrefix: string,
): ReactNode[] {
  const tokenRegex =
    /(\[\[[^[\]\n]+?\]\]|\[[^\]\n]+\]\([^)\s]+\.md(?:#[^)\s]*)?\)|`[^`\n]+`|\*\*[^*\n]+?\*\*|(?<![\w:/-])(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.md(?=$|[\s).,;:!?]))/g;

  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let partIdx = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${partIdx++}`;

    if (token.startsWith("[[") && token.endsWith("]]")) {
      const inner = token.slice(2, -2);
      const pipeIdx = inner.indexOf("|");
      const rawTarget = (pipeIdx === -1 ? inner : inner.slice(0, pipeIdx)).trim();
      const alias = pipeIdx === -1 ? null : inner.slice(pipeIdx + 1).trim();
      const resolvedPath = resolveNoteCitationPath(rawTarget, notesCatalog);
      const label = alias || rawTarget;
      nodes.push(
        <button
          key={key}
          type="button"
          onClick={() => resolvedPath && onOpenCitation(resolvedPath)}
          title={`Open note: ${resolvedPath || rawTarget}`}
          className="mynotion-wikilink mx-0.5 inline-flex items-center px-0.5 py-0 text-[13.5px] font-medium"
        >
          {label}
        </button>,
      );
    } else if (token.startsWith("[") && token.includes("](")) {
      const linkMatch = token.match(/^\[([^\]\n]+)\]\(([^)\s]+\.md(?:#[^)\s]*)?)\)$/);
      if (linkMatch && !/^https?:|^mailto:/i.test(linkMatch[2])) {
        const label = linkMatch[1];
        const resolvedPath = resolveNoteCitationPath(linkMatch[2], notesCatalog);
        nodes.push(
          <button
            key={key}
            type="button"
            onClick={() => resolvedPath && onOpenCitation(resolvedPath)}
            title={`Open note: ${resolvedPath}`}
            className="mynotion-wikilink mx-0.5 inline-flex items-center px-0.5 py-0 text-[13.5px] font-medium"
          >
            {label}
          </button>,
        );
      } else {
        nodes.push(token);
      }
    } else if (token.startsWith("`") && token.endsWith("`")) {
      const inner = token.slice(1, -1);
      if (
        /^(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.md$/i.test(inner.trim()) &&
        !/^https?:/i.test(inner.trim())
      ) {
        const resolvedPath = resolveNoteCitationPath(inner.trim(), notesCatalog);
        nodes.push(
          <button
            key={key}
            type="button"
            onClick={() => resolvedPath && onOpenCitation(resolvedPath)}
            title={`Open note: ${resolvedPath}`}
            className="mynotion-wikilink mx-0.5 inline-flex items-center px-0.5 py-0 font-mono text-[12.5px] font-medium"
          >
            {inner.trim()}
          </button>,
        );
      } else {
        nodes.push(
          <code
            key={key}
            className="rounded-[5px] bg-[var(--mn-elevated)] px-1.5 py-0.5 font-mono text-[12.5px] text-[var(--mn-text)]"
          >
            {inner}
          </code>,
        );
      }
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={key} className="font-semibold">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.toLowerCase().endsWith(".md")) {
      const resolvedPath = resolveNoteCitationPath(token, notesCatalog);
      nodes.push(
        <button
          key={key}
          type="button"
          onClick={() => resolvedPath && onOpenCitation(resolvedPath)}
          title={`Open note: ${resolvedPath}`}
          className="mynotion-wikilink mx-0.5 inline-flex items-center px-0.5 py-0 font-mono text-[12.5px] font-medium"
        >
          {token}
        </button>,
      );
    } else {
      nodes.push(token);
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }
  return nodes;
}

function renderSafeAssistantContent(
  text: string,
  notesCatalog: NoteSummary[],
  onOpenCitation: (relPath: string) => void,
): ReactNode {
  if (!text) {
    return null;
  }
  const segments = text.split(/(```[\s\S]*?```)/g);
  return segments.map((seg, segIdx) => {
    if (seg.startsWith("```") && seg.endsWith("```") && seg.length >= 6) {
      const inner = seg.slice(3, -3);
      const newlineIdx = inner.indexOf("\n");
      const codeBody = newlineIdx !== -1 ? inner.slice(newlineIdx + 1) : inner;
      return (
        <pre
          key={`code-${segIdx}`}
          className="my-2 overflow-x-auto rounded-xl border border-[var(--mn-border)] bg-[var(--mn-elevated)] p-3 font-mono text-[12px] leading-relaxed text-[var(--mn-text)]"
        >
          <code>{codeBody}</code>
        </pre>
      );
    }

    const lines = seg.split(/\r?\n/);
    return (
      <div key={`prose-${segIdx}`} className="space-y-2">
        {lines.map((line, lineIdx) => {
          const trimmed = line.trim();
          if (!trimmed) {
            return <div key={lineIdx} className="h-1" />;
          }
          const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
          if (headingMatch) {
            const level = headingMatch[1].length;
            const cls =
              level === 1
                ? "pt-1 text-[17px] font-semibold tracking-[-0.02em] text-[var(--mn-text)]"
                : level === 2
                  ? "pt-1 text-[15px] font-semibold tracking-[-0.015em] text-[var(--mn-text)]"
                  : "pt-0.5 text-[14px] font-semibold text-[var(--mn-text)]";
            return (
              <div key={lineIdx} className={cls}>
                {renderInlineWithCitations(
                  headingMatch[2],
                  notesCatalog,
                  onOpenCitation,
                  `${segIdx}-${lineIdx}`,
                )}
              </div>
            );
          }
          const bulletMatch = trimmed.match(/^[-*]\s+(.+)$/);
          if (bulletMatch) {
            return (
              <div
                key={lineIdx}
                className="flex items-start gap-2 pl-1 text-[14px] leading-relaxed"
              >
                <span
                  aria-hidden="true"
                  className="mt-2.5 h-1 w-1 shrink-0 rounded-full bg-[var(--mn-muted)]"
                />
                <span className="min-w-0 flex-1 break-words">
                  {renderInlineWithCitations(
                    bulletMatch[1],
                    notesCatalog,
                    onOpenCitation,
                    `${segIdx}-${lineIdx}`,
                  )}
                </span>
              </div>
            );
          }
          const orderedMatch = trimmed.match(/^(\d+\.)\s+(.+)$/);
          if (orderedMatch) {
            return (
              <div
                key={lineIdx}
                className="flex items-start gap-2 pl-1 text-[14px] leading-relaxed"
              >
                <span className="shrink-0 font-mono text-[12px] leading-relaxed text-[var(--mn-muted)]">
                  {orderedMatch[1]}
                </span>
                <span className="min-w-0 flex-1 break-words">
                  {renderInlineWithCitations(
                    orderedMatch[2],
                    notesCatalog,
                    onOpenCitation,
                    `${segIdx}-${lineIdx}`,
                  )}
                </span>
              </div>
            );
          }
          const quoteMatch = trimmed.match(/^>\s+(.+)$/);
          if (quoteMatch) {
            return (
              <blockquote
                key={lineIdx}
                className="border-l-2 border-[var(--mn-border-strong)] pl-3 text-[14px] leading-relaxed text-[var(--mn-text-secondary)]"
              >
                {renderInlineWithCitations(
                  quoteMatch[1],
                  notesCatalog,
                  onOpenCitation,
                  `${segIdx}-${lineIdx}`,
                )}
              </blockquote>
            );
          }
          return (
            <p
              key={lineIdx}
              className="break-words text-[14px] leading-relaxed"
            >
              {renderInlineWithCitations(
                line,
                notesCatalog,
                onOpenCitation,
                `${segIdx}-${lineIdx}`,
              )}
            </p>
          );
        })}
      </div>
    );
  });
}

function detectTriggerQuery(
  value: string,
  cursorPos: number,
  triggerChar: "@" | "/",
): { start: number; end: number; query: string } | null {
  const before = value.slice(0, cursorPos);
  const regex =
    triggerChar === "@"
      ? /(?:^|\s)@([^\s@]*)$/
      : /(?:^|\s)\/([^\s/]*)$/;
  const match = before.match(regex);
  if (!match || match.index === undefined) {
    return null;
  }
  const tokenStart = match[0].startsWith(triggerChar)
    ? match.index
    : match.index + 1;
  return {
    start: tokenStart,
    end: cursorPos,
    query: match[1] ?? "",
  };
}

export function AiWorkspaceView({
  onOpenNoteCitation,
  onOpenSettings,
  appToolHost,
  externalTools = [],
  executeExternalTool,
  mcpResources = [],
  mcpPrompts = [],
  onReadMcpResource,
  onRunMcpPrompt,
}: AiWorkspaceViewProps) {
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const vaultHash = useVaultStore((s) => s.vaultHash);
  const tree = useVaultStore((s) => s.tree);
  const notesCatalog = useVaultStore((s) => s.notesCatalog);
  const openTabs = useVaultStore((s) => s.openTabs);
  const activeTabId = useVaultStore((s) => s.activeTabId);
  const splitTabId = useVaultStore((s) => s.splitTabId);
  const focusedPane = useVaultStore((s) => s.focusedPane);
  const openNoteTab = useVaultStore((s) => s.openNoteTab);
  const pendingAiHubSessionId = useVaultStore((s) => s.pendingAiHubSessionId);
  const clearPendingAiHubSessionId = useVaultStore(
    (s) => s.clearPendingAiHubSessionId,
  );

  const providers = useAiStore((s) => s.providers);
  const activeProviderId = useAiStore((s) => s.activeProviderId);
  const sessions = useAiStore((s) => s.sessions);
  const activeSessionId = useAiStore((s) => s.activeSessionId);
  const isLoadingSessions = useAiStore((s) => s.isLoadingSessions);
  const aiActiveVaultKey = useAiStore((s) => s.activeVaultKey);
  const messagesBySession = useAiStore((s) => s.messagesBySession);
  const agentStatus = useAiStore((s) => s.agentStatus);
  const pendingApproval = useAiStore((s) => s.pendingApproval);
  const activeTurnNotice = useAiStore((s) => s.activeTurnNotice);
  const chatError = useAiStore((s) => s.chatError);

  const loadProviders = useAiStore((s) => s.loadProviders);
  const setActiveProviderId = useAiStore((s) => s.setActiveProviderId);
  const syncVaultContext = useAiStore((s) => s.syncVaultContext);
  const selectSession = useAiStore((s) => s.selectSession);
  const createSession = useAiStore((s) => s.createSession);
  const renameSession = useAiStore((s) => s.renameSession);
  const deleteSession = useAiStore((s) => s.deleteSession);
  const sendPrompt = useAiStore((s) => s.sendPrompt);
  const stopAgentTurn = useAiStore((s) => s.stopAgentTurn);
  const resolvePendingApproval = useAiStore((s) => s.resolvePendingApproval);
  const undoToolSnapshot = useAiStore((s) => s.undoToolSnapshot);
  const clearChatError = useAiStore((s) => s.clearChatError);

  const activeMcpCapabilities = useMcpStore((s) => s.activeCapabilities);
  const mcpServers = useMcpStore((s) => s.servers);
  const syncMcpVaultContext = useMcpStore((s) => s.syncVaultContext);
  const hydrateMcpPrompt = useMcpStore((s) => s.hydrateMcpPrompt);

  const [railOpen, setRailOpen] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth >= 900 : true,
  );
  const [sessionSearch, setSessionSearch] = useState("");
  const [draft, setDraft] = useState("");
  const [includeCurrentNote, setIncludeCurrentNote] = useState(true);
  const [attachments, setAttachments] = useState<ChatContextAttachment[]>([]);
  const [manualContextOpen, setManualContextOpen] = useState(false);
  const [pickerIndex, setPickerIndex] = useState(0);
  const [cursorPos, setCursorPos] = useState(0);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(
    null,
  );
  const [renameDraft, setRenameDraft] = useState("");
  const [pendingPromptState, setPendingPromptState] = useState<{
    prompt: McpPromptItem;
    trigger: { start: number; end: number } | null;
  } | null>(null);
  const [isHydratingPrompt, setIsHydratingPrompt] = useState(false);
  const [promptModalError, setPromptModalError] = useState<string | null>(null);
  const [dismissedSlashKey, setDismissedSlashKey] = useState<string | null>(
    null,
  );

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const promptHydrationGenRef = useRef(0);
  const isComposingRef = useRef(false);

  const vaultKey = vaultHash ?? vaultPath ?? null;

  const reportWorkspaceError = useCallback((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    useEditorStore.getState().showToast(message, "error");
  }, []);

  const syncNavHubSession = useCallback((sessionId: string | null) => {
    const vs = useVaultStore.getState();
    if (
      vs.aiHubOpen &&
      vs.navCurrent?.kind === "ai_hub" &&
      (vs.navCurrent.sessionId ?? null) !== (sessionId ?? null)
    ) {
      vs.openAiHub(sessionId, { syncActivator: false });
    }
    if (useVaultStore.getState().pendingAiHubSessionId !== null) {
      vs.clearPendingAiHubSessionId();
    }
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const onResize = () => {
      if (window.innerWidth < 900) {
        setRailOpen(false);
      }
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    if (providers.length === 0) {
      void loadProviders();
    }
  }, [loadProviders, providers.length]);

  useEffect(() => {
    promptHydrationGenRef.current += 1;
    setIsHydratingPrompt(false);
    setPendingPromptState(null);
    setPromptModalError(null);
    if (vaultKey && useAiStore.getState().activeVaultKey !== vaultKey) {
      void syncVaultContext(vaultKey);
    }
    if (vaultKey && useMcpStore.getState().activeVaultKey !== vaultKey) {
      void syncMcpVaultContext(vaultKey);
    }
  }, [syncMcpVaultContext, syncVaultContext, vaultKey]);

  useEffect(() => {
    if (!pendingAiHubSessionId) {
      return;
    }
    const vaultSynced =
      !vaultKey || (aiActiveVaultKey === vaultKey && !isLoadingSessions);
    if (!vaultSynced) {
      return;
    }
    if (sessions.some((s) => s.id === pendingAiHubSessionId)) {
      if (agentStatus === "idle" && activeSessionId !== pendingAiHubSessionId) {
        void selectSession(pendingAiHubSessionId).catch(reportWorkspaceError);
      }
    }
    clearPendingAiHubSessionId();
  }, [
    activeSessionId,
    agentStatus,
    aiActiveVaultKey,
    clearPendingAiHubSessionId,
    isLoadingSessions,
    pendingAiHubSessionId,
    reportWorkspaceError,
    selectSession,
    sessions,
    vaultKey,
  ]);

  useEffect(() => {
    return () => {
      promptHydrationGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) {
      return;
    }
    el.style.height = "auto";
    if (el.scrollHeight > 0) {
      el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
    }
  }, [draft]);

  const mergedExternalTools = useMemo(() => {
    const storeTools = mapMcpToolsToToolDefinitions(
      activeMcpCapabilities.tools,
    );
    if (externalTools.length === 0) {
      return storeTools;
    }
    const seen = new Set(externalTools.map((t) => t.name));
    return [...externalTools, ...storeTools.filter((t) => !seen.has(t.name))];
  }, [activeMcpCapabilities.tools, externalTools]);

  const mergedMcpResources = useMemo(() => {
    const storeRes = mapMcpResourcesToItems(activeMcpCapabilities.resources);
    if (mcpResources.length === 0) {
      return storeRes;
    }
    const seen = new Set(mcpResources.map((r) => `${r.serverId}:${r.uri}`));
    return [
      ...mcpResources,
      ...storeRes.filter((r) => !seen.has(`${r.serverId}:${r.uri}`)),
    ];
  }, [activeMcpCapabilities.resources, mcpResources]);

  const mergedMcpPrompts = useMemo(() => {
    const storePrompts = mapMcpPromptsToItems(activeMcpCapabilities.prompts);
    if (mcpPrompts.length === 0) {
      return storePrompts;
    }
    const seen = new Set(mcpPrompts.map((p) => `${p.serverId}:${p.name}`));
    return [
      ...mcpPrompts,
      ...storePrompts.filter((p) => !seen.has(`${p.serverId}:${p.name}`)),
    ];
  }, [activeMcpCapabilities.prompts, mcpPrompts]);

  const connectedMcpCount = useMemo(
    () =>
      mcpServers.filter((s) => s.effective_enabled && s.status === "connected")
        .length,
    [mcpServers],
  );

  const filteredSessions = useMemo(() => {
    const needle = sessionSearch.trim().toLowerCase();
    if (!needle) {
      return sessions;
    }
    return sessions.filter((s) => s.title.toLowerCase().includes(needle));
  }, [sessionSearch, sessions]);

  const activeNoteTab = useMemo(() => {
    const targetId =
      focusedPane === "split" && splitTabId ? splitTabId : activeTabId;
    const targetTab = openTabs.find((t) => t.id === targetId) ?? null;
    return targetTab && !targetTab.isVirtual ? targetTab : null;
  }, [activeTabId, focusedPane, openTabs, splitTabId]);

  const currentMessages = useMemo<AgentChatMessage[]>(() => {
    if (!activeSessionId) {
      return [];
    }
    return (messagesBySession[activeSessionId] ?? []).filter(
      (m) => m.role === "user" || m.role === "assistant",
    );
  }, [activeSessionId, messagesBySession]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView?.({ behavior: "smooth" });
  }, [currentMessages.length, agentStatus]);

  const atTrigger = useMemo(
    () => detectTriggerQuery(draft, cursorPos, "@"),
    [cursorPos, draft],
  );
  const slashTrigger = useMemo(
    () => (atTrigger ? null : detectTriggerQuery(draft, cursorPos, "/")),
    [atTrigger, cursorPos, draft],
  );
  const slashKey = slashTrigger
    ? `${slashTrigger.start}:${slashTrigger.query}`
    : null;

  const contextPickerOpen = manualContextOpen || atTrigger !== null;
  const contextQuery = atTrigger?.query ?? "";
  const contextItems = useMemo(
    () =>
      buildContextPickerItems({
        query: contextQuery,
        notesCatalog,
        tree,
        mcpResources: mergedMcpResources,
      }),
    [contextQuery, mergedMcpResources, notesCatalog, tree],
  );

  const promptPickerOpen =
    !contextPickerOpen &&
    !pendingPromptState &&
    slashTrigger !== null &&
    dismissedSlashKey !== slashKey;
  const promptQuery = slashTrigger?.query ?? "";
  const promptItems = useMemo(
    () => buildPromptPickerItems(mergedMcpPrompts, promptQuery),
    [mergedMcpPrompts, promptQuery],
  );

  const handleCreateSession = async () => {
    if (agentStatus !== "idle") {
      return;
    }
    try {
      const created = await createSession();
      syncNavHubSession(created.id);
    } catch (err) {
      reportWorkspaceError(err);
    }
  };

  const handleSelectSession = async (sessionId: string) => {
    if (agentStatus !== "idle") {
      return;
    }
    try {
      await selectSession(sessionId);
      const aiState = useAiStore.getState();
      if (aiState.chatError || aiState.activeSessionId !== sessionId) {
        return;
      }
      syncNavHubSession(sessionId);
    } catch (err) {
      reportWorkspaceError(err);
    }
  };

  const handleRenameSession = async (sessionId: string, nextTitle: string) => {
    try {
      await renameSession(sessionId, nextTitle);
    } catch (err) {
      reportWorkspaceError(err);
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    if (agentStatus !== "idle") {
      return;
    }
    try {
      await deleteSession(sessionId);
      syncNavHubSession(useAiStore.getState().activeSessionId);
    } catch (err) {
      reportWorkspaceError(err);
    }
  };

  const handleOpenCitation = (relPath: string) => {
    syncNavHubSession(useAiStore.getState().activeSessionId);
    if (onOpenNoteCitation) {
      onOpenNoteCitation(relPath);
      return;
    }
    void openNoteTab(relPath).catch(reportWorkspaceError);
  };

  const dispatchPrompt = async (cleanText: string) => {
    const chosenAttachments = attachments;
    const useCurrent = includeCurrentNote && Boolean(activeNoteTab);
    setDraft("");
    setAttachments([]);
    setManualContextOpen(false);
    setCursorPos(0);
    try {
      await sendPrompt({
        text: cleanText,
        attachments: chosenAttachments,
        includeCurrentNote: useCurrent,
        appToolHost,
        externalTools: mergedExternalTools,
        executeExternalTool,
        onReadMcpResource,
      });
      const nextActiveId = useAiStore.getState().activeSessionId;
      if (nextActiveId) {
        syncNavHubSession(nextActiveId);
      }
    } catch (err) {
      reportWorkspaceError(err);
    }
  };

  const handleSelectAttachment = (att: ChatContextAttachment) => {
    setAttachments((prev) =>
      prev.some((p) => p.id === att.id) ? prev : [...prev, att],
    );
    if (atTrigger) {
      const before = draft.slice(0, atTrigger.start);
      const after = draft.slice(atTrigger.end);
      const nextText = `${before}${after}`.replace(/\s{2,}/g, " ");
      setDraft(nextText);
      setCursorPos(before.length);
    }
    setManualContextOpen(false);
    setPickerIndex(0);
    setTimeout(() => textareaRef.current?.focus(), 0);
  };

  const applyHydratedPromptText = async (
    inserted: string,
    trigger: { start: number; end: number } | null,
    sendImmediately: boolean,
  ) => {
    const nextText = trigger
      ? `${draft.slice(0, trigger.start)}${inserted}${draft.slice(trigger.end)}`
      : inserted;
    const nextCursor = (trigger?.start ?? 0) + inserted.length;

    if (sendImmediately && nextText.trim() && agentStatus === "idle") {
      await dispatchPrompt(nextText.trim());
      return;
    }

    setDraft(nextText);
    setCursorPos(nextCursor);
    setTimeout(() => textareaRef.current?.focus(), 0);
  };

  const handleSelectPrompt = async (prompt: McpPromptItem) => {
    const cleanTrigger = slashTrigger;
    setPickerIndex(0);
    setDismissedSlashKey(null);

    if (prompt.arguments && prompt.arguments.length > 0) {
      promptHydrationGenRef.current += 1;
      setIsHydratingPrompt(false);
      setPromptModalError(null);
      setPendingPromptState({ prompt, trigger: cleanTrigger });
      return;
    }

    const myGen = ++promptHydrationGenRef.current;
    let inserted = "";
    try {
      if (onRunMcpPrompt) {
        const result = await onRunMcpPrompt(prompt);
        if (typeof result === "string") {
          inserted = result;
        }
      } else {
        inserted = await hydrateMcpPrompt(prompt);
      }
      if (promptHydrationGenRef.current !== myGen) {
        return;
      }
      await applyHydratedPromptText(inserted, cleanTrigger, false);
    } catch (err) {
      if (promptHydrationGenRef.current !== myGen) {
        return;
      }
      useAiStore.setState({
        chatError: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleCancelPromptModal = () => {
    promptHydrationGenRef.current += 1;
    setIsHydratingPrompt(false);
    setPendingPromptState(null);
    setPromptModalError(null);
    setTimeout(() => textareaRef.current?.focus(), 0);
  };

  const handleSubmitPromptArguments = async (
    args: Record<string, string>,
    sendImmediately: boolean,
  ) => {
    if (!pendingPromptState) {
      return;
    }
    const { prompt, trigger } = pendingPromptState;
    const myGen = ++promptHydrationGenRef.current;
    setIsHydratingPrompt(true);
    setPromptModalError(null);
    try {
      let inserted = "";
      if (onRunMcpPrompt) {
        const result = await onRunMcpPrompt(prompt, args);
        if (typeof result === "string") {
          inserted = result;
        }
      } else {
        inserted = await hydrateMcpPrompt(prompt, args);
      }
      if (promptHydrationGenRef.current !== myGen) {
        return;
      }
      setPendingPromptState(null);
      setIsHydratingPrompt(false);
      await applyHydratedPromptText(inserted, trigger, sendImmediately);
    } catch (err) {
      if (promptHydrationGenRef.current !== myGen) {
        return;
      }
      setIsHydratingPrompt(false);
      setPromptModalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSend = async () => {
    const clean = draft.trim();
    if (!clean || agentStatus !== "idle") {
      return;
    }
    await dispatchPrompt(clean);
  };

  const isBusy = agentStatus !== "idle";
  const effectiveProviderId =
    activeProviderId ??
    providers.find((p) => p.is_default)?.id ??
    providers[0]?.id ??
    "";

  return (
    <div
      data-testid="ai-workspace-view"
      className="flex h-full min-h-0 w-full bg-[var(--mn-bg)] text-[var(--mn-text)]"
    >
      {/* Left Inner Session Rail (220px, collapsible) */}
      {railOpen && (
        <aside
          aria-label="AI Sessions"
          className="flex w-[220px] shrink-0 flex-col border-r border-[var(--mn-border)] bg-[var(--mn-sidebar)] text-xs"
        >
          {/* Rail Header */}
          <div className="flex items-center justify-between gap-1.5 border-b border-[var(--mn-border)] px-3 py-2.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <Sparkles
                className="h-3.5 w-3.5 shrink-0 text-[var(--mn-accent)]"
                strokeWidth={1.6}
              />
              <span className="truncate text-[12.5px] font-semibold tracking-[-0.015em]">
                AI Workspace
              </span>
            </div>
            <button
              type="button"
              onClick={() => setRailOpen(false)}
              aria-label="Collapse session rail"
              title="Collapse sessions"
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              <PanelLeftClose className="h-3.5 w-3.5" strokeWidth={1.6} />
            </button>
          </div>

          {/* New Chat & Search */}
          <div className="space-y-1.5 border-b border-[var(--mn-border)] p-2.5">
            <button
              type="button"
              onClick={() => void handleCreateSession()}
              disabled={!vaultKey || isBusy}
              aria-label="New Chat"
              className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] transition-colors hover:bg-[var(--mn-hover)] disabled:opacity-45"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span>New Chat</span>
            </button>

            <div className="relative flex items-center">
              <Search
                className="pointer-events-none absolute left-2 h-3 w-3 text-[var(--mn-muted)]"
                strokeWidth={1.6}
              />
              <input
                type="text"
                value={sessionSearch}
                onChange={(e) => setSessionSearch(e.target.value)}
                aria-label="Search chat sessions"
                placeholder="Search chats..."
                className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] py-1 pr-6 pl-6 text-[11px] text-[var(--mn-text)] placeholder:text-[var(--mn-muted)] focus:border-[var(--mn-accent)] focus:outline-none"
              />
              {sessionSearch && (
                <button
                  type="button"
                  onClick={() => setSessionSearch("")}
                  aria-label="Clear session search"
                  className="absolute right-1.5 rounded p-0.5 text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
                >
                  <X className="h-2.5 w-2.5" strokeWidth={1.6} />
                </button>
              )}
            </div>
          </div>

          {/* Persisted Sessions List */}
          <div
            aria-label="Session history"
            className="min-h-0 flex-1 overflow-y-auto p-2"
          >
            {sessions.length === 0 ? (
              <p className="px-2 py-4 text-center text-[11px] text-[var(--mn-muted)]">
                No saved chats in this Vault yet.
              </p>
            ) : filteredSessions.length === 0 ? (
              <p className="px-2 py-4 text-center text-[11px] text-[var(--mn-muted)]">
                No matching chats.
              </p>
            ) : (
              <ul className="space-y-0.5">
                {filteredSessions.map((sess) => {
                  const isActive = sess.id === activeSessionId;
                  const isRenaming = renamingSessionId === sess.id;
                  return (
                    <li
                      key={sess.id}
                      className={`group flex items-center gap-1 rounded-lg px-2 py-1.5 transition-colors ${
                        isActive
                          ? "bg-[var(--mn-active)] font-medium text-[var(--mn-text)]"
                          : "text-[var(--mn-text-secondary)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                      }`}
                    >
                      {isRenaming ? (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            if (isBusy) {
                              return;
                            }
                            const nextTitle = renameDraft.trim();
                            setRenamingSessionId(null);
                            if (nextTitle) {
                              void handleRenameSession(sess.id, nextTitle);
                            }
                          }}
                          className="flex min-w-0 flex-1 items-center gap-1"
                        >
                          <input
                            type="text"
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Escape") {
                                e.preventDefault();
                                setRenamingSessionId(null);
                              }
                            }}
                            aria-label="Rename chat session"
                            className="min-w-0 flex-1 rounded-md border border-[var(--mn-accent)] bg-[var(--mn-surface)] px-1.5 py-0.5 text-[11px] text-[var(--mn-text)] focus:outline-none"
                            autoFocus
                          />
                          <button
                            type="submit"
                            disabled={isBusy}
                            aria-label="Save session title"
                            className="rounded p-0.5 text-[var(--mn-accent)] hover:bg-[var(--mn-accent-soft)] disabled:opacity-45"
                          >
                            <Check className="h-3 w-3" strokeWidth={1.8} />
                          </button>
                        </form>
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleSelectSession(sess.id)}
                            className="min-w-0 flex-1 truncate text-left text-[11.5px] disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {sess.title}
                          </button>
                          <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => {
                                setRenamingSessionId(sess.id);
                                setRenameDraft(sess.title);
                              }}
                              aria-label={`Rename ${sess.title}`}
                              className="rounded p-0.5 text-[var(--mn-muted)] hover:bg-[var(--mn-surface)] hover:text-[var(--mn-text)] disabled:cursor-not-allowed disabled:opacity-45"
                            >
                              <Pencil className="h-3 w-3" strokeWidth={1.6} />
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleDeleteSession(sess.id)}
                              aria-label={`Delete ${sess.title}`}
                              className="rounded p-0.5 text-[var(--mn-muted)] hover:bg-[#d70015]/10 hover:text-[#d70015] disabled:cursor-not-allowed disabled:opacity-45 dark:hover:bg-[#ff453a]/15 dark:hover:text-[#ff453a]"
                            >
                              <Trash2 className="h-3 w-3" strokeWidth={1.6} />
                            </button>
                          </div>
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Rail Footer: Model Switcher, MCP Count & Settings */}
          <div className="space-y-2 border-t border-[var(--mn-border)] p-2.5">
            {providers.length > 0 ? (
              <select
                aria-label="AI model profile"
                value={effectiveProviderId}
                disabled={isBusy}
                onChange={(e) => void setActiveProviderId(e.target.value)}
                className="w-full truncate rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-1 text-[11px] text-[var(--mn-text)] transition-colors focus:border-[var(--mn-accent)] focus:outline-none disabled:opacity-60"
              >
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} · {p.model_id}
                  </option>
                ))}
              </select>
            ) : (
              <button
                type="button"
                onClick={() => onOpenSettings?.()}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-1 text-[11px] font-medium text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
              >
                <Settings className="h-3 w-3" strokeWidth={1.6} />
                <span>Add Model</span>
              </button>
            )}

            <div className="flex items-center justify-between gap-2 px-0.5 text-[11px] text-[var(--mn-muted)]">
              <span
                aria-label={`Active MCP servers: ${connectedMcpCount}`}
                className="inline-flex items-center gap-1"
              >
                <Plug
                  className={`h-3 w-3 ${
                    connectedMcpCount > 0
                      ? "text-[var(--mn-accent)]"
                      : "text-[var(--mn-muted)]"
                  }`}
                  strokeWidth={1.6}
                />
                <span>{connectedMcpCount} MCP</span>
              </span>
              <button
                type="button"
                onClick={() => onOpenSettings?.()}
                aria-label="Open AI Settings"
                title="AI & MCP Settings"
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
              >
                <Settings className="h-3 w-3" strokeWidth={1.6} />
                <span>Settings</span>
              </button>
            </div>
          </div>
        </aside>
      )}

      {/* Center Editorial Conversation Stage */}
      <div className="flex min-w-0 flex-1 flex-col bg-[var(--mn-bg)]">
        {/* Compact Expand Rail Bar when rail is collapsed */}
        {!railOpen && (
          <div className="flex shrink-0 items-center justify-between border-b border-[var(--mn-border)] px-4 py-1.5">
            <button
              type="button"
              onClick={() => setRailOpen(true)}
              aria-label="Expand session rail"
              className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              <PanelLeftOpen className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span>Sessions</span>
            </button>
            <button
              type="button"
              onClick={() => void handleCreateSession()}
              disabled={!vaultKey || isBusy}
              aria-label="New Chat"
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--mn-text)] transition-colors hover:bg-[var(--mn-hover)] disabled:opacity-45"
            >
              <Plus className="h-3 w-3" strokeWidth={1.6} />
              <span>New Chat</span>
            </button>
          </div>
        )}

        {/* Message Feed */}
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6">
          <div className="mx-auto flex w-full max-w-[820px] flex-col space-y-5">
            {currentMessages.length === 0 ? (
              <div className="flex flex-col items-center py-10 text-center">
                <div className="mb-3 inline-flex h-10 w-10 items-center justify-center rounded-2xl border border-[var(--mn-border)] bg-[var(--mn-elevated)] text-[var(--mn-accent)]">
                  <Sparkles className="h-5 w-5" strokeWidth={1.6} />
                </div>
                <h1 className="text-[20px] font-semibold tracking-[-0.025em] text-[var(--mn-text)]">
                  AI Workspace
                </h1>
                <p className="mt-1.5 max-w-md text-[13px] leading-relaxed text-[var(--mn-muted)]">
                  Search, organize, edit, and control your Vault in one spacious
                  workspace. Review diffs and deletions before anything is applied.
                </p>

                {providers.length === 0 && (
                  <div className="mt-5 flex items-center gap-3 rounded-xl border border-[var(--mn-border)] bg-[var(--mn-elevated)]/70 px-4 py-2.5 text-xs">
                    <span className="text-[var(--mn-text-secondary)]">
                      Connect an LLM provider to start prompting your Vault.
                    </span>
                    <button
                      type="button"
                      onClick={() => onOpenSettings?.()}
                      className="rounded-lg bg-[var(--mn-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90"
                    >
                      Configure Model
                    </button>
                  </div>
                )}

                <div className="mt-7 grid w-full grid-cols-1 gap-3 text-left sm:grid-cols-2">
                  {STARTER_CARDS.map((card) => (
                    <button
                      key={card.id}
                      type="button"
                      onClick={() => {
                        setDraft(card.prompt);
                        setCursorPos(card.prompt.length);
                        setTimeout(() => textareaRef.current?.focus(), 0);
                      }}
                      className="group flex flex-col gap-1.5 rounded-xl border border-[var(--mn-border)] bg-[var(--mn-surface)] p-4 text-left shadow-[var(--mn-shadow-sm)] transition-all hover:border-[var(--mn-border-strong)] hover:bg-[var(--mn-elevated)]/55"
                    >
                      <div className="flex items-center gap-2">
                        {renderStarterIcon(card.icon)}
                        <span className="text-[13px] font-semibold tracking-[-0.01em] text-[var(--mn-text)]">
                          {card.title}
                        </span>
                      </div>
                      <p className="text-[12px] leading-relaxed text-[var(--mn-muted)]">
                        {card.description}
                      </p>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              currentMessages.map((msg) => {
                if (msg.role === "user") {
                  return (
                    <div key={msg.id} className="flex justify-end">
                      <div className="max-w-[80%] rounded-2xl bg-[var(--mn-accent)] px-4 py-2.5 text-[14px] text-[var(--mn-accent-fg)] shadow-[var(--mn-shadow-sm)]">
                        {(msg.currentNotePath ||
                          (msg.attachments && msg.attachments.length > 0)) && (
                          <div className="mb-1.5 flex flex-wrap gap-1 opacity-90">
                            {msg.currentNotePath && (
                              <span className="inline-flex items-center gap-1 rounded-md bg-black/15 px-1.5 py-0.5 text-[10.5px]">
                                <FileText className="h-2.5 w-2.5" strokeWidth={1.6} />
                                <span>{msg.currentNotePath}</span>
                              </span>
                            )}
                            {(msg.attachments ?? []).map((att) => (
                              <span
                                key={att.id}
                                className="inline-flex items-center gap-1 rounded-md bg-black/15 px-1.5 py-0.5 text-[10.5px]"
                              >
                                {att.kind === "folder" ? (
                                  <Folder className="h-2.5 w-2.5" strokeWidth={1.6} />
                                ) : att.kind === "mcp_resource" ? (
                                  <Plug className="h-2.5 w-2.5" strokeWidth={1.6} />
                                ) : (
                                  <FileText className="h-2.5 w-2.5" strokeWidth={1.6} />
                                )}
                                <span>
                                  @{att.kind === "note" ? att.title : att.name}
                                </span>
                              </span>
                            ))}
                          </div>
                        )}
                        <div className="whitespace-pre-wrap break-words leading-relaxed">
                          {msg.text}
                        </div>
                      </div>
                    </div>
                  );
                }

                return (
                  <div key={msg.id} className="space-y-2.5">
                    {msg.reasoning && (
                      <details className="rounded-xl border border-[var(--mn-border)] bg-[var(--mn-surface)]/80 px-3.5 py-2 text-[12px] text-[var(--mn-muted)]">
                        <summary className="cursor-pointer font-medium">
                          Reasoning
                        </summary>
                        <div className="mt-1.5 whitespace-pre-wrap break-words leading-relaxed">
                          {msg.reasoning}
                        </div>
                      </details>
                    )}

                    {msg.text && (
                      <div className="rounded-2xl border border-[var(--mn-border)] bg-[var(--mn-surface)] px-4 py-3 text-[14px] text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)]">
                        {renderSafeAssistantContent(
                          msg.text,
                          notesCatalog,
                          handleOpenCitation,
                        )}
                      </div>
                    )}

                    {(msg.toolCalls ?? []).map((tc) => (
                      <ToolApprovalCard
                        key={tc.id}
                        toolCall={tc}
                        isActiveApproval={pendingApproval?.toolCallId === tc.id}
                        onApprove={() =>
                          resolvePendingApproval({ action: "approve" })
                        }
                        onReject={(reason) =>
                          resolvePendingApproval({ action: "reject", reason })
                        }
                        onAlwaysAllow={() =>
                          resolvePendingApproval({ action: "always_allow" })
                        }
                        onUndo={
                          tc.snapshotId
                            ? (snapshotId) =>
                                undoToolSnapshot(
                                  msg.sessionId,
                                  msg.id,
                                  tc.id,
                                  snapshotId,
                                )
                            : undefined
                        }
                      />
                    ))}

                    {msg.notice && (
                      <div
                        role="status"
                        className={`rounded-xl border px-3.5 py-2 text-xs ${
                          msg.isError
                            ? "border-red-500/20 bg-red-500/8 text-red-700 dark:text-red-300"
                            : "border-amber-500/25 bg-amber-500/8 text-amber-800 dark:text-amber-300"
                        }`}
                      >
                        {msg.notice}
                      </div>
                    )}
                  </div>
                );
              })
            )}

            {isBusy && (
              <div className="flex items-center gap-2 text-xs text-[var(--mn-muted)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--mn-accent)]" />
                <span>
                  {agentStatus === "awaiting_approval"
                    ? "Waiting for your approval..."
                    : agentStatus === "executing_tool"
                      ? "Running tool..."
                      : "Thinking..."}
                </span>
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>
        </div>

        {/* Error & Notice Banner */}
        {chatError && (
          <div className="border-t border-red-500/20 bg-red-500/8 px-6 py-2">
            <div
              role="alert"
              className="mx-auto flex w-full max-w-[820px] items-center justify-between gap-2 text-xs text-red-700 dark:text-red-300"
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <AlertCircle
                  className="h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400"
                  strokeWidth={1.6}
                />
                <span className="truncate">{chatError}</span>
              </div>
              <button
                type="button"
                onClick={clearChatError}
                className="shrink-0 font-medium underline"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {activeTurnNotice &&
          !chatError &&
          !currentMessages.some((m) => m.notice === activeTurnNotice) && (
            <div className="border-t border-amber-500/25 bg-amber-500/8 px-6 py-2">
              <div
                role="status"
                className="mx-auto w-full max-w-[820px] text-xs text-amber-800 dark:text-amber-300"
              >
                {activeTurnNotice}
              </div>
            </div>
          )}

        {/* Full-Width Composer */}
        <div className="shrink-0 border-t border-[var(--mn-border)] bg-[var(--mn-bg)] px-6 py-3.5">
          <div className="relative mx-auto w-full max-w-[820px]">
            <ContextPicker
              open={contextPickerOpen}
              query={contextQuery}
              items={contextItems}
              selectedIndex={pickerIndex}
              onSelectedIndexChange={setPickerIndex}
              onSelect={handleSelectAttachment}
              onClose={() => setManualContextOpen(false)}
            />

            <PromptPicker
              open={promptPickerOpen}
              query={promptQuery}
              items={promptItems}
              selectedIndex={pickerIndex}
              onSelectedIndexChange={setPickerIndex}
              onSelect={(prompt) => void handleSelectPrompt(prompt)}
            />

            <PromptArgumentModal
              prompt={pendingPromptState?.prompt ?? null}
              isSubmitting={isHydratingPrompt}
              error={promptModalError}
              onCancel={handleCancelPromptModal}
              onSubmit={(args, sendImmediately) =>
                handleSubmitPromptArguments(args, sendImmediately)
              }
            />

            {/* Context Pills Row */}
            <div className="mb-2 flex flex-wrap items-center gap-1.5">
              <div
                className={`inline-flex max-w-[260px] items-center gap-1 rounded-full border text-[11px] font-medium transition-colors ${
                  includeCurrentNote && activeNoteTab
                    ? "border-[var(--mn-accent)]/35 bg-[var(--mn-accent-soft)] text-[var(--mn-accent)]"
                    : "border-[var(--mn-border)] bg-[var(--mn-surface)] text-[var(--mn-muted)]"
                } ${!activeNoteTab ? "opacity-50" : ""}`}
              >
                <button
                  type="button"
                  aria-pressed={includeCurrentNote && Boolean(activeNoteTab)}
                  aria-label="Include Last Active Note"
                  disabled={!activeNoteTab}
                  onClick={() => setIncludeCurrentNote((prev) => !prev)}
                  className="inline-flex min-w-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-left hover:text-[var(--mn-text)] disabled:cursor-not-allowed"
                >
                  <FileText className="h-3 w-3 shrink-0" strokeWidth={1.6} />
                  <span className="truncate">
                    {activeNoteTab
                      ? `Last Active Note: ${activeNoteTab.title}`
                      : "No Active Note"}
                  </span>
                </button>
                {includeCurrentNote && activeNoteTab && (
                  <button
                    type="button"
                    aria-label={`Detach ${activeNoteTab.title}`}
                    title="Detach note context"
                    onClick={() => setIncludeCurrentNote(false)}
                    className="mr-1 rounded-full p-0.5 hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                  >
                    <X className="h-2.5 w-2.5" strokeWidth={1.6} />
                  </button>
                )}
              </div>

              {attachments.map((att) => (
                <span
                  key={att.id}
                  className="inline-flex max-w-[200px] items-center gap-1 rounded-full border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-0.5 text-[11px] text-[var(--mn-text-secondary)]"
                >
                  {att.kind === "folder" ? (
                    <Folder
                      className="h-3 w-3 shrink-0 text-[var(--mn-muted)]"
                      strokeWidth={1.6}
                    />
                  ) : att.kind === "mcp_resource" ? (
                    <Plug
                      className="h-3 w-3 shrink-0 text-[var(--mn-accent)]"
                      strokeWidth={1.6}
                    />
                  ) : (
                    <FileText
                      className="h-3 w-3 shrink-0 text-[var(--mn-muted)]"
                      strokeWidth={1.6}
                    />
                  )}
                  <span className="truncate">
                    @{att.kind === "note" ? att.title : att.name}
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove ${att.kind === "note" ? att.title : att.name}`}
                    onClick={() =>
                      setAttachments((prev) => prev.filter((p) => p.id !== att.id))
                    }
                    className="rounded-full p-0.5 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                  >
                    <X className="h-2.5 w-2.5" strokeWidth={1.6} />
                  </button>
                </span>
              ))}
            </div>

            <div className="rounded-2xl border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] p-3 shadow-[var(--mn-shadow-sm)] transition-shadow focus-within:border-[var(--mn-accent)] focus-within:ring-2 focus-within:ring-[var(--mn-accent)]/15">
              <textarea
                ref={textareaRef}
                rows={2}
                value={draft}
                disabled={isBusy}
                aria-label="Ask AI agent"
                placeholder="Ask AI to search, organize, edit notes, or control workspace... (@ context, / prompts)"
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={(e) => {
                  isComposingRef.current = false;
                  setCursorPos(
                    e.currentTarget.selectionStart ?? e.currentTarget.value.length,
                  );
                }}
                onChange={(e) => {
                  setDraft(e.target.value);
                  setCursorPos(e.target.selectionStart ?? e.target.value.length);
                  setPickerIndex(0);
                  setDismissedSlashKey(null);
                }}
                onClick={(e) => {
                  setCursorPos(e.currentTarget.selectionStart ?? draft.length);
                }}
                onKeyUp={(e) => {
                  setCursorPos(e.currentTarget.selectionStart ?? draft.length);
                }}
                onKeyDown={(e) => {
                  if (
                    isComposingRef.current ||
                    e.nativeEvent.isComposing ||
                    e.keyCode === 229
                  ) {
                    return;
                  }

                  if (contextPickerOpen && contextItems.length > 0) {
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      setPickerIndex((prev) => (prev + 1) % contextItems.length);
                      return;
                    }
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      setPickerIndex(
                        (prev) =>
                          (prev - 1 + contextItems.length) % contextItems.length,
                      );
                      return;
                    }
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      const chosen =
                        contextItems[
                          Math.min(pickerIndex, contextItems.length - 1)
                        ];
                      if (chosen) {
                        handleSelectAttachment(toContextAttachment(chosen));
                      }
                      return;
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setManualContextOpen(false);
                      return;
                    }
                  }

                  if (promptPickerOpen && promptItems.length > 0) {
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      setPickerIndex((prev) => (prev + 1) % promptItems.length);
                      return;
                    }
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      setPickerIndex(
                        (prev) =>
                          (prev - 1 + promptItems.length) % promptItems.length,
                      );
                      return;
                    }
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      const chosen =
                        promptItems[Math.min(pickerIndex, promptItems.length - 1)];
                      if (chosen) {
                        void handleSelectPrompt(chosen);
                      }
                      return;
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setDismissedSlashKey(slashKey);
                      return;
                    }
                  }

                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
                className="max-h-[180px] w-full resize-none bg-transparent text-[13.5px] leading-relaxed text-[var(--mn-text)] placeholder:text-[var(--mn-muted)] focus:outline-none disabled:opacity-60"
              />

              <div className="mt-2 flex items-center justify-between gap-2">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => {
                    setManualContextOpen((prev) => !prev);
                    setPickerIndex(0);
                  }}
                  aria-label="Add context with @"
                  title="Attach note, folder, or resource (@)"
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] disabled:opacity-45"
                >
                  <AtSign className="h-3.5 w-3.5" strokeWidth={1.6} />
                  <span>Context</span>
                </button>

                {isBusy ? (
                  <button
                    type="button"
                    onClick={stopAgentTurn}
                    aria-label="Stop AI response"
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--mn-text)] px-3 py-1 text-[11.5px] font-medium text-[var(--mn-bg)] transition-opacity hover:opacity-85"
                  >
                    <Square className="h-3 w-3 fill-current" />
                    <span>Stop</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={!draft.trim()}
                    onClick={() => void handleSend()}
                    aria-label="Send message"
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--mn-accent)] px-3 py-1 text-[11.5px] font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Send className="h-3 w-3" strokeWidth={1.6} />
                    <span>Send</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
