import {
  AlertCircle,
  AtSign,
  Check,
  FileText,
  Folder,
  History,
  Loader2,
  Pencil,
  Plug,
  Plus,
  Send,
  Settings,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { ExternalToolExecutionOutput } from "../../lib/ai/agentLoop";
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
import type { NoteSummary } from "../editor/types";
import {
  resolveWikilinkNote,
  splitWikilinkTarget,
} from "../editor/extensions/WikilinkNode";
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

export interface AgentPanelProps {
  onOpenNoteCitation?: (relPath: string) => void;
  onOpenSettings?: () => void;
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

export function resolveNoteCitationPath(
  rawTarget: string,
  notesCatalog: NoteSummary[],
): string {
  const { notePart } = splitWikilinkTarget(rawTarget);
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
          className="mynotion-wikilink mx-0.5 inline-flex items-center px-0.5 py-0 text-[12px] font-medium"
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
            className="mynotion-wikilink mx-0.5 inline-flex items-center px-0.5 py-0 text-[12px] font-medium"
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
            className="mynotion-wikilink mx-0.5 inline-flex items-center px-0.5 py-0 font-mono text-[11.5px] font-medium"
          >
            {inner.trim()}
          </button>,
        );
      } else {
        nodes.push(
          <code
            key={key}
            className="rounded-[5px] bg-[var(--mn-elevated)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--mn-text)]"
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
          className="mynotion-wikilink mx-0.5 inline-flex items-center px-0.5 py-0 font-mono text-[11.5px] font-medium"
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
          className="my-1.5 overflow-x-auto rounded-lg border border-[var(--mn-border)] bg-[var(--mn-elevated)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--mn-text)]"
        >
          <code>{codeBody}</code>
        </pre>
      );
    }

    const lines = seg.split(/\r?\n/);
    return (
      <div key={`prose-${segIdx}`} className="space-y-1.5">
        {lines.map((line, lineIdx) => {
          if (!line.trim()) {
            return <div key={lineIdx} className="h-1" />;
          }
          return (
            <p key={lineIdx} className="break-words leading-[1.65]">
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

export function AgentPanel({
  onOpenNoteCitation,
  onOpenSettings,
  externalTools = [],
  executeExternalTool,
  mcpResources = [],
  mcpPrompts = [],
  onReadMcpResource,
  onRunMcpPrompt,
}: AgentPanelProps) {
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const vaultHash = useVaultStore((s) => s.vaultHash);
  const tree = useVaultStore((s) => s.tree);
  const notesCatalog = useVaultStore((s) => s.notesCatalog);
  const openTabs = useVaultStore((s) => s.openTabs);
  const activeTabId = useVaultStore((s) => s.activeTabId);
  const splitTabId = useVaultStore((s) => s.splitTabId);
  const focusedPane = useVaultStore((s) => s.focusedPane);
  const openNoteTab = useVaultStore((s) => s.openNoteTab);

  const setRightAiPanelOpen = useEditorStore((s) => s.setRightAiPanelOpen);

  const providers = useAiStore((s) => s.providers);
  const activeProviderId = useAiStore((s) => s.activeProviderId);
  const sessions = useAiStore((s) => s.sessions);
  const activeSessionId = useAiStore((s) => s.activeSessionId);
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
  const syncMcpVaultContext = useMcpStore((s) => s.syncVaultContext);
  const hydrateMcpPrompt = useMcpStore((s) => s.hydrateMcpPrompt);

  const [draft, setDraft] = useState("");
  const [includeCurrentNote, setIncludeCurrentNote] = useState(true);
  const [attachments, setAttachments] = useState<ChatContextAttachment[]>([]);
  const [manualContextOpen, setManualContextOpen] = useState(false);
  const [pickerIndex, setPickerIndex] = useState(0);
  const [cursorPos, setCursorPos] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);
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

  const vaultKey = vaultHash ?? vaultPath ?? null;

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
    return () => {
      promptHydrationGenRef.current += 1;
    };
  }, []);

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

  const activeNoteTab = useMemo(() => {
    const targetId =
      focusedPane === "split" && splitTabId ? splitTabId : activeTabId;
    return openTabs.find((t) => t.id === targetId) ?? null;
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

  const handleOpenCitation = (relPath: string) => {
    if (onOpenNoteCitation) {
      onOpenNoteCitation(relPath);
      return;
    }
    void openNoteTab(relPath);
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
      const chosenAttachments = attachments;
      const useCurrent = includeCurrentNote && Boolean(activeNoteTab);
      setDraft("");
      setAttachments([]);
      setManualContextOpen(false);
      setCursorPos(0);
      await sendPrompt({
        text: nextText.trim(),
        attachments: chosenAttachments,
        includeCurrentNote: useCurrent,
        externalTools: mergedExternalTools,
        executeExternalTool,
        onReadMcpResource,
      });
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
    const chosenAttachments = attachments;
    const useCurrent = includeCurrentNote && Boolean(activeNoteTab);
    setDraft("");
    setAttachments([]);
    setManualContextOpen(false);
    setCursorPos(0);

    await sendPrompt({
      text: clean,
      attachments: chosenAttachments,
      includeCurrentNote: useCurrent,
      externalTools: mergedExternalTools,
      executeExternalTool,
      onReadMcpResource,
    });
  };

  const isBusy = agentStatus !== "idle";
  const effectiveProviderId =
    activeProviderId ??
    providers.find((p) => p.is_default)?.id ??
    providers[0]?.id ??
    "";

  return (
    <div
      data-testid="agent-panel"
      className="flex h-full min-h-0 w-full flex-col bg-[var(--mn-sidebar)] text-xs text-[var(--mn-text)]"
    >
      {/* Panel Header (clean borderless h-[38px] aligned with top bar) */}
      <div className="flex h-[38px] shrink-0 items-center justify-between gap-2 px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <Sparkles
            className="h-3.5 w-3.5 shrink-0 text-[var(--mn-accent)]"
            strokeWidth={1.6}
          />
          <span className="truncate text-[13px] font-semibold tracking-[-0.015em]">
            AI Agent
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => void createSession()}
            disabled={!vaultKey || isBusy}
            title="New Chat"
            aria-label="New Chat"
            className="inline-flex h-[26px] items-center gap-1 rounded-[7px] border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 text-[11px] font-medium text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] transition-colors hover:bg-[var(--mn-hover)] disabled:opacity-45"
          >
            <Plus className="h-3 w-3" strokeWidth={1.6} />
            <span>New</span>
          </button>
          <button
            type="button"
            onClick={() => setHistoryOpen((prev) => !prev)}
            aria-label="Toggle chat history"
            title="Chat History"
            className={`inline-flex h-[26px] w-[26px] items-center justify-center rounded-[7px] transition-colors ${
              historyOpen
                ? "bg-[var(--mn-active)] text-[var(--mn-text)]"
                : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            }`}
          >
            <History className="h-3.5 w-3.5" strokeWidth={1.6} />
          </button>
          <button
            type="button"
            onClick={() => setRightAiPanelOpen(false)}
            aria-label="Close AI panel"
            title="Close AI panel"
            className="inline-flex h-[26px] w-[26px] items-center justify-center rounded-[7px] text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          >
            <X className="h-3.5 w-3.5" strokeWidth={1.6} />
          </button>
        </div>
      </div>

      {/* Session & Model Switcher Bar */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--mn-border)] px-3 pb-2 pt-0.5">
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <select
            aria-label="Chat session"
            value={activeSessionId ?? ""}
            disabled={isBusy || sessions.length === 0}
            onChange={(e) => {
              if (e.target.value) {
                void selectSession(e.target.value);
              }
            }}
            className="min-w-0 flex-1 truncate rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-1 text-[11px] text-[var(--mn-text)] transition-colors focus:border-[var(--mn-accent)] focus:outline-none disabled:opacity-60"
          >
            {sessions.length === 0 ? (
              <option value="">New Chat</option>
            ) : (
              sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title}
                </option>
              ))
            )}
          </select>
          {activeSessionId && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void deleteSession(activeSessionId)}
              aria-label="Delete current chat session"
              title="Delete current chat"
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-[var(--mn-muted)] transition-colors hover:bg-[#d70015]/10 hover:text-[#d70015] disabled:opacity-40 dark:hover:bg-[#ff453a]/15 dark:hover:text-[#ff453a]"
            >
              <Trash2 className="h-3 w-3" strokeWidth={1.6} />
            </button>
          )}
        </div>

        {providers.length > 0 ? (
          <select
            aria-label="AI model profile"
            value={effectiveProviderId}
            disabled={isBusy}
            onChange={(e) => void setActiveProviderId(e.target.value)}
            className="max-w-[155px] truncate rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-1 text-[11px] text-[var(--mn-text)] transition-colors focus:border-[var(--mn-accent)] focus:outline-none disabled:opacity-60"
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
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-1 text-[11px] text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          >
            <Settings className="h-3 w-3" strokeWidth={1.6} />
            <span>Add Model</span>
          </button>
        )}
      </div>

      {/* Expandable Session History Drawer */}
      {historyOpen && (
        <div
          aria-label="Session history"
          className="max-h-48 shrink-0 overflow-y-auto border-b border-[var(--mn-border)] bg-[var(--mn-elevated)]/65 p-2"
        >
          {sessions.length === 0 ? (
            <p className="py-2 text-center text-[11px] text-[var(--mn-muted)]">
              No saved chats in this Vault yet.
            </p>
          ) : (
            <ul className="space-y-0.5">
              {sessions.map((sess) => {
                const isActive = sess.id === activeSessionId;
                const isRenaming = renamingSessionId === sess.id;
                return (
                  <li
                    key={sess.id}
                    className={`flex items-center gap-1 rounded-lg px-2 py-1 transition-colors ${
                      isActive
                        ? "bg-[var(--mn-active)] font-medium text-[var(--mn-text)]"
                        : "hover:bg-[var(--mn-hover)]"
                    }`}
                  >
                    {isRenaming ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (renameDraft.trim()) {
                            void renameSession(sess.id, renameDraft.trim());
                          }
                          setRenamingSessionId(null);
                        }}
                        className="flex min-w-0 flex-1 items-center gap-1"
                      >
                        <input
                          type="text"
                          value={renameDraft}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          aria-label="Rename chat session"
                          className="min-w-0 flex-1 rounded-md border border-[var(--mn-accent)] bg-[var(--mn-surface)] px-2 py-0.5 text-[11px] text-[var(--mn-text)] focus:outline-none"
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
                          onClick={() => {
                            void selectSession(sess.id);
                            setHistoryOpen(false);
                          }}
                          className="min-w-0 flex-1 truncate text-left text-[11px] disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {sess.title}
                        </button>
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
                          onClick={() => void deleteSession(sess.id)}
                          aria-label={`Delete ${sess.title}`}
                          className="rounded p-0.5 text-[var(--mn-muted)] hover:bg-[#d70015]/10 hover:text-[#d70015] disabled:cursor-not-allowed disabled:opacity-45 dark:hover:bg-[#ff453a]/15 dark:hover:text-[#ff453a]"
                        >
                          <Trash2 className="h-3 w-3" strokeWidth={1.6} />
                        </button>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {/* Message Feed */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3.5 py-3">
        {currentMessages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center px-4 text-center">
            <Sparkles
              className="mb-2.5 h-5 w-5 text-[var(--mn-accent)]/75"
              strokeWidth={1.6}
            />
            <p className="text-[13px] font-medium tracking-[-0.01em] text-[var(--mn-text)]">
              Ask about your Vault notes
            </p>
            <p className="mt-1.5 text-[11.5px] leading-relaxed text-[var(--mn-muted)]">
              Toggle Current Note, type{" "}
              <kbd className="rounded-md border border-[var(--mn-border)] bg-[var(--mn-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--mn-text-secondary)]">
                @
              </kbd>{" "}
              to attach notes or folders, and review diffs before any edit is
              written.
            </p>
          </div>
        ) : (
          currentMessages.map((msg) => {
            if (msg.role === "user") {
              return (
                <div key={msg.id} className="flex justify-end">
                  <div className="max-w-[90%] rounded-2xl bg-[var(--mn-accent)] px-3.5 py-2 text-[12.5px] text-[var(--mn-accent-fg)] shadow-[var(--mn-shadow-sm)]">
                    {(msg.currentNotePath ||
                      (msg.attachments && msg.attachments.length > 0)) && (
                      <div className="mb-1.5 flex flex-wrap gap-1 opacity-90">
                        {msg.currentNotePath && (
                          <span className="inline-flex items-center gap-1 rounded-md bg-black/15 px-1.5 py-0.5 text-[10px]">
                            <FileText className="h-2.5 w-2.5" strokeWidth={1.6} />
                            <span>{msg.currentNotePath}</span>
                          </span>
                        )}
                        {(msg.attachments ?? []).map((att) => (
                          <span
                            key={att.id}
                            className="inline-flex items-center gap-1 rounded-md bg-black/15 px-1.5 py-0.5 text-[10px]"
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
              <div key={msg.id} className="space-y-2">
                {msg.reasoning && (
                  <details className="rounded-xl border border-[var(--mn-border)] bg-[var(--mn-surface)]/75 px-3 py-1.5 text-[11px] text-[var(--mn-muted)]">
                    <summary className="cursor-pointer font-medium">
                      Reasoning
                    </summary>
                    <div className="mt-1 whitespace-pre-wrap break-words leading-relaxed">
                      {msg.reasoning}
                    </div>
                  </details>
                )}

                {msg.text && (
                  <div className="rounded-xl border border-[var(--mn-border)] bg-[var(--mn-surface)] px-3.5 py-2.5 text-[12.5px] text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)]">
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
                    className={`rounded-xl border px-3 py-2 text-[11px] ${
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
          <div className="flex items-center gap-1.5 text-[11px] text-[var(--mn-muted)]">
            <Loader2 className="h-3 w-3 animate-spin text-[var(--mn-accent)]" />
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

      {/* Error & Notice Banner */}
      {chatError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 border-t border-red-500/20 bg-red-500/8 px-3.5 py-1.5 text-[11px] text-red-700 dark:text-red-300"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400" strokeWidth={1.6} />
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
      )}

      {activeTurnNotice &&
        !chatError &&
        !currentMessages.some((m) => m.notice === activeTurnNotice) && (
          <div
            role="status"
            className="border-t border-amber-500/25 bg-amber-500/8 px-3.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-300"
          >
            {activeTurnNotice}
          </div>
        )}

      {/* Composer */}
      <div className="relative shrink-0 border-t border-[var(--mn-border)] bg-[var(--mn-sidebar)] p-2.5">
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
        <div className="mb-1.5 flex flex-wrap items-center gap-1">
          <button
            type="button"
            aria-pressed={includeCurrentNote && Boolean(activeNoteTab)}
            aria-label="Toggle current note context"
            disabled={!activeNoteTab}
            onClick={() => setIncludeCurrentNote((prev) => !prev)}
            className={`inline-flex max-w-[185px] items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium transition-colors disabled:opacity-45 ${
              includeCurrentNote && activeNoteTab
                ? "border-[var(--mn-accent)]/35 bg-[var(--mn-accent-soft)] text-[var(--mn-accent)]"
                : "border-[var(--mn-border)] bg-[var(--mn-surface)] text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
            }`}
          >
            <FileText className="h-2.5 w-2.5 shrink-0" strokeWidth={1.6} />
            <span className="truncate">
              {activeNoteTab
                ? `Current Note: ${activeNoteTab.title}`
                : "No Current Note"}
            </span>
          </button>

          {attachments.map((att) => (
            <span
              key={att.id}
              className="inline-flex max-w-[160px] items-center gap-1 rounded-full border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-0.5 text-[10.5px] text-[var(--mn-text-secondary)]"
            >
              {att.kind === "folder" ? (
                <Folder
                  className="h-2.5 w-2.5 shrink-0 text-[var(--mn-muted)]"
                  strokeWidth={1.6}
                />
              ) : att.kind === "mcp_resource" ? (
                <Plug
                  className="h-2.5 w-2.5 shrink-0 text-[var(--mn-accent)]"
                  strokeWidth={1.6}
                />
              ) : (
                <FileText
                  className="h-2.5 w-2.5 shrink-0 text-[var(--mn-muted)]"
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

        <div className="rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] p-2.5 shadow-[var(--mn-shadow-sm)] transition-shadow focus-within:border-[var(--mn-accent)] focus-within:ring-2 focus-within:ring-[var(--mn-accent)]/15">
          <textarea
            ref={textareaRef}
            rows={2}
            value={draft}
            disabled={isBusy}
            aria-label="Ask AI agent"
            placeholder="Ask AI to search, summarize, or edit notes... (@ context, / prompts)"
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
                    contextItems[Math.min(pickerIndex, contextItems.length - 1)];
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
            className="w-full resize-none bg-transparent text-xs text-[var(--mn-text)] placeholder:text-[var(--mn-muted)] focus:outline-none disabled:opacity-60"
          />

          <div className="mt-1.5 flex items-center justify-between gap-2">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => {
                setManualContextOpen((prev) => !prev);
                setPickerIndex(0);
              }}
              aria-label="Add context with @"
              title="Attach note, folder, or resource (@)"
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] disabled:opacity-45"
            >
              <AtSign className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span>Context</span>
            </button>

            {isBusy ? (
              <button
                type="button"
                onClick={stopAgentTurn}
                aria-label="Stop AI response"
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--mn-text)] px-2.5 py-1 text-[11px] font-medium text-[var(--mn-bg)] transition-opacity hover:opacity-85"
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
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--mn-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Send className="h-3 w-3" strokeWidth={1.6} />
                <span>Send</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
