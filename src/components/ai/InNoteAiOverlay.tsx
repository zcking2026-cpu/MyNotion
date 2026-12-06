import type { Editor } from "@tiptap/core";
import {
  AlertCircle,
  ArrowUp,
  Check,
  Expand,
  Globe,
  Loader2,
  MapPin,
  MessageSquarePlus,
  PenLine,
  RefreshCw,
  Scissors,
  SearchCheck,
  Sparkles,
  SpellCheck2,
  Square,
  Table2,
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
import {
  computeInNoteDiffHunks,
  type ResolvedEditTarget,
} from "../../lib/ai/inNoteDiff";
import {
  buildInNoteSystemPrompt,
  hasNonEmptyBlockAtPos,
  IN_NOTE_AI_TOOLS,
  MAX_IN_NOTE_WEB_STEPS,
  parseFallbackEditDirective,
  parseProposedEditFromToolCall,
  PROPOSE_NOTE_EDIT_TOOL,
  PROPOSE_NOTE_EDIT_TOOL_NAME,
  type ProposedNoteEdit,
  resolveProposedEditTarget,
  unwrapOuterMarkdownFence,
} from "../../lib/ai/inNoteRouter";
import {
  formatIndexedBlocksForDiscuss,
  indexEditorBlocks,
  parseDiscussAnchors,
} from "../../lib/ai/noteAnchors";
import type {
  IndexedNoteBlock,
  InNoteChatMessage,
  InNoteDiffHunk,
} from "../../lib/ai/types";
import {
  executeWebTool,
  extractDisplayHost,
  isWebToolName,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
} from "../../lib/ai/webTools";
import {
  getToolApprovalPolicy,
  llmAbortStream,
  llmStreamChat,
  type LlmMessage,
  type LlmToolCall,
} from "../../lib/tauri";
import { useAiStore } from "../../stores/aiStore";
import {
  clearAiDiffDecorations,
  setAiDiffDecorations,
} from "../editor/extensions/AiDiffDecoration";
import type { InlineAiTrigger } from "../editor/types";

export interface InNoteQuickAction {
  id: string;
  label: string;
  description: string;
  prompt: string;
}

export const IN_NOTE_QUICK_ACTIONS: InNoteQuickAction[] = [
  {
    id: "expand_polish",
    label: "扩写润色",
    description: "丰富细节并优化文风流畅度，直接给出修改建议",
    prompt:
      "请对当前目标内容进行扩写与润色，补充清晰细节并提升表达流畅度，直接给出修改建议。",
  },
  {
    id: "condense",
    label: "精简提炼",
    description: "去掉冗余表述，保留核心信息",
    prompt:
      "请精简提炼当前目标内容，去掉重复与冗余表述，保留核心信息并直接给出修改建议。",
  },
  {
    id: "find_issues",
    label: "找出段落问题",
    description: "排查逻辑跳跃、前后矛盾或缺少过渡的段落",
    prompt:
      "请逐段检查当前笔记，指出存在逻辑跳跃、前后矛盾、表达模糊或缺少过渡的段落，使用 [[#P<n>|简短说明]] 标注段落锚点（先只读分析定位问题，暂不直接改写全文）。",
  },
  {
    id: "proofread",
    label: "校对语病",
    description: "检查错别字、标点误用与不通顺表达",
    prompt:
      "请仔细校对当前笔记中的错别字、标点误用、语法病句或不通顺表达，标注对应段落锚点 [[#P<n>|简短说明]] 并给出修改建议。",
  },
  {
    id: "to_table",
    label: "整理成表格",
    description: "将目标信息整理为结构清晰的 Markdown 表格",
    prompt:
      "请将当前目标内容整理为结构清晰的 Markdown 表格，直接给出修改建议。",
  },
];

let overlayStreamSeq = 0;
let overlayChatSeq = 0;
let overlayMsgSeq = 0;

function createChatId(): string {
  overlayChatSeq += 1;
  return `in-note-chat-${Date.now()}-${overlayChatSeq}`;
}

function createMessageId(): string {
  overlayMsgSeq += 1;
  return `in-note-msg-${Date.now()}-${overlayMsgSeq}`;
}

function renderQuickActionIcon(id: string) {
  const cls = "h-3.5 w-3.5 shrink-0 text-[var(--mn-accent)]";
  const sw = 1.6;
  switch (id) {
    case "expand_polish":
      return <Expand className={cls} strokeWidth={sw} />;
    case "condense":
      return <Scissors className={cls} strokeWidth={sw} />;
    case "find_issues":
      return <SearchCheck className={cls} strokeWidth={sw} />;
    case "proofread":
      return <SpellCheck2 className={cls} strokeWidth={sw} />;
    case "to_table":
      return <Table2 className={cls} strokeWidth={sw} />;
    default:
      return <Sparkles className={cls} strokeWidth={sw} />;
  }
}

function resolveBlockIdAtPos(
  editor: Editor | null,
  blocks: IndexedNoteBlock[],
  pos?: number,
): string | undefined {
  if (!editor || editor.isDestroyed || blocks.length === 0) {
    return undefined;
  }
  try {
    const targetPos = pos ?? editor.state.selection.from;
    const hit = blocks.find((b) => b.from <= targetPos && targetPos <= b.to);
    if (hit) {
      return hit.id;
    }
    const clamped = Math.max(0, Math.min(targetPos, editor.state.doc.content.size));
    const $pos = editor.state.doc.resolve(clamped);
    if ($pos.depth >= 1) {
      return `P${$pos.index(0) + 1}`;
    }
  } catch {
    // Ignore selection resolution edge cases
  }
  return blocks[0]?.id;
}

function stripStreamingEditDirective(text: string): {
  displayText: string;
  hasEditTag: boolean;
} {
  const lower = text.toLowerCase();
  const idx = lower.indexOf("<mynotion_edit");
  if (idx === -1) {
    return { displayText: text, hasEditTag: false };
  }
  return {
    displayText: text.slice(0, idx).trimEnd(),
    hasEditTag: true,
  };
}

function buildRestoredLlmMessages(
  restoredMessages: InNoteChatMessage[] | null | undefined,
): LlmMessage[] {
  if (!restoredMessages || restoredMessages.length === 0) {
    return [];
  }
  return restoredMessages
    .filter((m) => !m.isNotice && m.text.trim().length > 0)
    .map((m) => ({
      role: m.role,
      content: m.text,
    }));
}

function parseToolArgsObject(
  raw: string,
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, args: {} };
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ok: true, args: parsed as Record<string, unknown> };
    }
    return { ok: false, error: "Tool arguments must be a JSON object." };
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON arguments: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function renderFormattedInlineText(text: string, keyPrefix: string): ReactNode[] {
  const tokenRegex = /(`[^`\n]+`|\*\*[^*\n]+?\*\*)/g;
  const out: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      out.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${idx++}`;
    if (token.startsWith("`") && token.endsWith("`")) {
      out.push(
        <code
          key={key}
          className="rounded bg-[var(--mn-elevated)] px-1 py-0.5 font-mono text-[11px] text-[var(--mn-text)]"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      out.push(
        <strong key={key} className="font-semibold text-[var(--mn-text)]">
          {token.slice(2, -2)}
        </strong>,
      );
    } else {
      out.push(token);
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) {
    out.push(text.slice(lastIndex));
  }
  return out;
}

export interface InNoteAiJumpAnchorPayload {
  chatId: string;
  blockId: string;
  label: string;
  snippet: string;
  messages: InNoteChatMessage[];
}

export interface InNoteAiOverlayProps {
  editor: Editor | null;
  trigger: InlineAiTrigger;
  notePath: string;
  isExternalNote?: boolean;
  noteContext?: string;
  anchorRect?: { left: number; top: number; bottom: number } | null;
  restoredChatId?: string | null;
  restoredMessages?: InNoteChatMessage[] | null;
  diffInvalidatedNonce?: number;
  onCommitDiff: (
    hunks: InNoteDiffHunk[],
    applyPendingAsAccepted: boolean,
  ) => Promise<boolean | void> | boolean | void;
  onJumpToAnchor?: (payload: InNoteAiJumpAnchorPayload) => void;
  onSaveDiscussSession?: (session: {
    chatId: string;
    messages: InNoteChatMessage[];
    lastAnchorBlockId?: string;
  }) => void;
  onClose: () => void;
  onOpenSettings?: () => void;
}

export function InNoteAiOverlay({
  editor,
  trigger,
  notePath,
  isExternalNote = false,
  noteContext,
  anchorRect,
  restoredChatId = null,
  restoredMessages = null,
  diffInvalidatedNonce = 0,
  onCommitDiff,
  onJumpToAnchor,
  onSaveDiscussSession,
  onClose,
  onOpenSettings,
}: InNoteAiOverlayProps) {
  const providers = useAiStore((s) => s.providers);
  const activeProviderId = useAiStore((s) => s.activeProviderId);
  const loadProviders = useAiStore((s) => s.loadProviders);

  const [promptInput, setPromptInput] = useState("");
  const [messages, setMessages] = useState<InNoteChatMessage[]>(() =>
    restoredMessages ? restoredMessages.map((m) => ({ ...m })) : [],
  );
  const [streamingText, setStreamingText] = useState("");
  const [streamingReasoning, setStreamingReasoning] = useState("");
  const [streamingHasToolCall, setStreamingHasToolCall] = useState(false);

  const [diffHunks, setDiffHunks] = useState<InNoteDiffHunk[]>([]);
  const [diffStats, setDiffStats] = useState<{
    additions: number;
    deletions: number;
  } | null>(null);
  const [diffScopeLabel, setDiffScopeLabel] = useState<string | null>(null);
  const [diffSummary, setDiffSummary] = useState<string | null>(null);
  const [isFollowUpMode, setIsFollowUpMode] = useState(false);

  const [indexedBlocks, setIndexedBlocks] = useState<IndexedNoteBlock[]>(() =>
    editor && !editor.isDestroyed ? indexEditorBlocks(editor) : [],
  );

  const [isStreaming, setIsStreaming] = useState(false);
  const [isAccepting, setIsAccepting] = useState(false);
  const [activeToolStatus, setActiveToolStatus] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [hasRegenerableTurn, setHasRegenerableTurn] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const threadEndRef = useRef<HTMLDivElement | null>(null);

  const editorRef = useRef<Editor | null>(editor);
  editorRef.current = editor;
  const isComposingRef = useRef(false);
  const isMountedRef = useRef(true);
  const isStreamingRef = useRef(false);
  const isAcceptingRef = useRef(false);
  const activeStreamIdRef = useRef<string | null>(null);
  const cancelActiveStepRef = useRef<(() => void) | null>(null);
  const activeTurnRollbackRef = useRef<(() => void) | null>(null);
  const runIdRef = useRef(0);
  const chatIdRef = useRef<string>(restoredChatId || createChatId());
  const accumulatedTextRef = useRef("");
  const accumulatedReasoningRef = useRef("");

  const llmConversationRef = useRef<LlmMessage[]>(
    buildRestoredLlmMessages(restoredMessages),
  );
  const activeTargetRef = useRef<ResolvedEditTarget | null>(null);
  const streamStartDocRef = useRef<Editor["state"]["doc"] | null>(null);
  const lastTurnRef = useRef<{
    prompt: string;
    priorMessages: InNoteChatMessage[];
    priorLlmMessages: LlmMessage[];
  } | null>(null);

  const diffHunksRef = useRef<InNoteDiffHunk[]>(diffHunks);
  diffHunksRef.current = diffHunks;
  const messagesRef = useRef<InNoteChatMessage[]>(messages);
  messagesRef.current = messages;

  const prevNotePathRef = useRef(notePath);
  const prevInvalidatedNonceRef = useRef(diffInvalidatedNonce);

  const activeProvider = useMemo(() => {
    if (activeProviderId) {
      const matched = providers.find((p) => p.id === activeProviderId);
      if (matched) {
        return matched;
      }
    }
    return providers.find((p) => p.is_default) ?? providers[0] ?? null;
  }, [activeProviderId, providers]);

  useEffect(() => {
    if (!activeProvider && providers.length === 0) {
      void loadProviders();
    }
  }, [activeProvider, loadProviders, providers.length]);

  const abortActiveStream = useCallback(() => {
    runIdRef.current += 1;
    const sid = activeStreamIdRef.current;
    activeStreamIdRef.current = null;
    isStreamingRef.current = false;
    const cancelStep = cancelActiveStepRef.current;
    cancelActiveStepRef.current = null;
    cancelStep?.();
    activeTurnRollbackRef.current = null;
    accumulatedTextRef.current = "";
    accumulatedReasoningRef.current = "";
    setIsStreaming(false);
    setStreamingHasToolCall(false);
    setActiveToolStatus(null);
    if (sid) {
      void llmAbortStream(sid);
    }
  }, []);

  const clearEditorDiff = useCallback(() => {
    const ed = editorRef.current;
    if (ed && !ed.isDestroyed) {
      clearAiDiffDecorations(ed);
    }
    diffHunksRef.current = [];
    setDiffHunks([]);
    setDiffStats(null);
    setDiffScopeLabel(null);
    setDiffSummary(null);
    activeTargetRef.current = null;
  }, []);

  const refreshIndexedBlocks = useCallback(() => {
    const ed = editorRef.current;
    if (!ed || ed.isDestroyed) {
      setIndexedBlocks([]);
      return;
    }
    setIndexedBlocks(indexEditorBlocks(ed));
  }, []);

  useEffect(() => {
    refreshIndexedBlocks();
    if (!editor || editor.isDestroyed) {
      return;
    }
    const onUpdate = () => {
      refreshIndexedBlocks();
    };
    editor.on("update", onUpdate);
    return () => {
      editor.off("update", onUpdate);
    };
  }, [editor, refreshIndexedBlocks]);

  const hasDiffReview = diffHunks.length > 0 && diffStats !== null;

  useEffect(() => {
    if (!hasDiffReview || isFollowUpMode) {
      inputRef.current?.focus();
    }
  }, [hasDiffReview, isFollowUpMode]);

  const prevIsStreamingRef = useRef(false);
  useEffect(() => {
    const wasStreaming = prevIsStreamingRef.current;
    prevIsStreamingRef.current = isStreaming;
    if (!wasStreaming || isStreaming) {
      return;
    }
    if (hasDiffReview && !isFollowUpMode) {
      return;
    }
    const restoreFocus = () => {
      if (!isMountedRef.current) {
        return;
      }
      if (
        typeof document !== "undefined" &&
        document.querySelector(
          '[role="dialog"][aria-modal="true"], [role="dialog"]:not([data-in-note-ai="true"])',
        ) !== null
      ) {
        return;
      }
      const el = inputRef.current;
      if (!el) {
        return;
      }
      const active =
        typeof document !== "undefined" ? document.activeElement : null;
      if (active === null || active === document.body || active === el) {
        el.focus();
      }
    };
    restoreFocus();
    const rafId =
      typeof window !== "undefined" &&
      typeof window.requestAnimationFrame === "function"
        ? window.requestAnimationFrame(restoreFocus)
        : null;
    return () => {
      if (
        rafId !== null &&
        typeof window !== "undefined" &&
        typeof window.cancelAnimationFrame === "function"
      ) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [hasDiffReview, isFollowUpMode, isStreaming]);

  useEffect(() => {
    if (messages.length > 0 || isStreaming) {
      threadEndRef.current?.scrollIntoView?.({ behavior: "smooth" });
    }
  }, [messages.length, isStreaming, streamingText]);

  // Reset transient state if notePath changes while mounted without key change.
  useEffect(() => {
    if (prevNotePathRef.current === notePath) {
      return;
    }
    prevNotePathRef.current = notePath;
    abortActiveStream();
    clearEditorDiff();
    isAcceptingRef.current = false;
    setIsAccepting(false);
    const restoredUi = restoredMessages
      ? restoredMessages.map((m) => ({ ...m }))
      : [];
    messagesRef.current = restoredUi;
    setMessages(restoredUi);
    llmConversationRef.current = buildRestoredLlmMessages(restoredMessages);
    lastTurnRef.current = null;
    streamStartDocRef.current = null;
    setHasRegenerableTurn(false);
    chatIdRef.current = restoredChatId || createChatId();
    setPromptInput("");
    setStreamingText("");
    setStreamingReasoning("");
    setStreamingHasToolCall(false);
    setActiveToolStatus(null);
    setIsFollowUpMode(false);
    setStatusNotice(null);
    setErrorMsg(null);
  }, [
    abortActiveStream,
    clearEditorDiff,
    notePath,
    restoredChatId,
    restoredMessages,
  ]);

  // React to manual document edits invalidating active ProseMirror diff decorations.
  // Keep isAccepting untouched so an in-flight slow saveNoteVersion remains locked until settled.
  useEffect(() => {
    if (diffInvalidatedNonce === prevInvalidatedNonceRef.current) {
      return;
    }
    prevInvalidatedNonceRef.current = diffInvalidatedNonce;
    if (
      diffHunksRef.current.length > 0 ||
      activeTargetRef.current !== null ||
      isAcceptingRef.current
    ) {
      diffHunksRef.current = [];
      setDiffHunks([]);
      setDiffStats(null);
      setDiffScopeLabel(null);
      setDiffSummary(null);
      activeTargetRef.current = null;
      llmConversationRef.current = [];
      messagesRef.current = [];
      setMessages([]);
      lastTurnRef.current = null;
      streamStartDocRef.current = null;
      setHasRegenerableTurn(false);
      accumulatedTextRef.current = "";
      accumulatedReasoningRef.current = "";
      setStreamingText("");
      setStreamingReasoning("");
      setStreamingHasToolCall(false);
      setActiveToolStatus(null);
      setIsFollowUpMode(false);
      setStatusNotice("文档已手动修改，AI 建议已重置");
    }
  }, [diffInvalidatedNonce]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      runIdRef.current += 1;
      const cancelStep = cancelActiveStepRef.current;
      cancelActiveStepRef.current = null;
      cancelStep?.();
      activeTurnRollbackRef.current = null;
      if (activeStreamIdRef.current) {
        void llmAbortStream(activeStreamIdRef.current);
        activeStreamIdRef.current = null;
      }
      const ed = editorRef.current;
      if (ed && !ed.isDestroyed) {
        clearAiDiffDecorations(ed);
      }
    };
  }, []);

  const hasSelection = useMemo(
    () =>
      trigger.mode === "selection" &&
      trigger.selectionText.trim().length > 0 &&
      trigger.range.from < trigger.range.to,
    [trigger],
  );

  const selectionCharCount = useMemo(
    () => trigger.selectionText.replace(/\s+/g, "").length,
    [trigger.selectionText],
  );

  const {
    acceptedCount,
    rejectedCount,
    pendingCount,
    hasIndividualDecision,
    applyPendingAsAccepted,
    commitCount,
  } = useMemo(() => {
    const accepted = diffHunks.filter((h) => h.status === "accepted").length;
    const rejected = diffHunks.filter((h) => h.status === "rejected").length;
    const pending = diffHunks.filter((h) => h.status === "pending").length;
    const decided = accepted > 0 || rejected > 0;
    const usePending = accepted === 0;
    return {
      acceptedCount: accepted,
      rejectedCount: rejected,
      pendingCount: pending,
      hasIndividualDecision: decided,
      applyPendingAsAccepted: usePending,
      commitCount: usePending ? pending : accepted,
    };
  }, [diffHunks]);

  const coords = useMemo(() => {
    const winW = typeof window !== "undefined" ? window.innerWidth : 1024;
    const winH = typeof window !== "undefined" ? window.innerHeight : 768;
    const panelWidth = Math.min(560, Math.max(320, winW - 24));
    const inReviewDock = !isStreaming && hasDiffReview && !isFollowUpMode;
    const estHeight = inReviewDock
      ? 148
      : messages.length > 0 || isStreaming
        ? 400
        : 168;

    if (!anchorRect) {
      return {
        left: Math.max(12, Math.round((winW - panelWidth) / 2)),
        top: inReviewDock ? Math.max(12, winH - estHeight - 24) : 104,
        width: panelWidth,
      };
    }

    const left = Math.min(
      Math.max(12, anchorRect.left),
      Math.max(12, winW - panelWidth - 12),
    );
    const preferredTop = inReviewDock
      ? Math.max(12, winH - estHeight - 24)
      : anchorRect.bottom + 10;
    const top = Math.min(
      Math.max(12, preferredTop),
      Math.max(12, winH - estHeight - 12),
    );
    return { left, top, width: panelWidth };
  }, [anchorRect, hasDiffReview, isFollowUpMode, isStreaming, messages.length]);

  const diffHandlersRef = useRef<{
    onAcceptHunk: (id: string) => void;
    onRejectHunk: (id: string) => void;
  }>({
    onAcceptHunk: () => {},
    onRejectHunk: () => {},
  });

  const handleAcceptHunk = useCallback((hunkId: string) => {
    if (isAcceptingRef.current || isStreamingRef.current) {
      return;
    }
    const ed = editorRef.current;
    if (!ed || ed.isDestroyed) {
      return;
    }
    const nextHunks: InNoteDiffHunk[] = diffHunksRef.current.map((h) => {
      if (h.id !== hunkId) {
        return h;
      }
      return {
        ...h,
        status: h.status === "accepted" ? "pending" : "accepted",
      };
    });
    diffHunksRef.current = nextHunks;
    setDiffHunks(nextHunks);
    setAiDiffDecorations(ed, nextHunks, diffHandlersRef.current);
  }, []);

  const handleRejectHunk = useCallback((hunkId: string) => {
    if (isAcceptingRef.current || isStreamingRef.current) {
      return;
    }
    const ed = editorRef.current;
    if (!ed || ed.isDestroyed) {
      return;
    }
    const nextHunks: InNoteDiffHunk[] = diffHunksRef.current.map((h) =>
      h.id === hunkId ? { ...h, status: "rejected" } : h,
    );
    diffHunksRef.current = nextHunks;
    setDiffHunks(nextHunks);
    setAiDiffDecorations(ed, nextHunks, diffHandlersRef.current);
  }, []);

  diffHandlersRef.current = {
    onAcceptHunk: handleAcceptHunk,
    onRejectHunk: handleRejectHunk,
  };

  const handleClose = useCallback(() => {
    abortActiveStream();
    clearEditorDiff();
    onClose();
  }, [abortActiveStream, clearEditorDiff, onClose]);

  useEffect(() => {
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (
        e.key !== "Escape" ||
        e.defaultPrevented ||
        isAcceptingRef.current ||
        isComposingRef.current ||
        e.isComposing
      ) {
        return;
      }
      if (typeof document !== "undefined") {
        const hasModalOrOtherDialog = Array.from(
          document.querySelectorAll('[role="dialog"]'),
        ).some(
          (el) =>
            el.getAttribute("aria-modal") === "true" ||
            el.getAttribute("data-in-note-ai") !== "true",
        );
        if (hasModalOrOtherDialog) {
          return;
        }
      }
      e.preventDefault();
      handleClose();
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [handleClose]);

  const runUnifiedTurn = async (
    promptText: string,
    options?: {
      overridePriorMessages?: InNoteChatMessage[];
      overridePriorLlmMessages?: LlmMessage[];
    },
  ) => {
    const cleanPrompt = promptText.trim();
    if (!cleanPrompt || isAcceptingRef.current) {
      return;
    }
    if (!activeProvider) {
      setErrorMsg("尚未配置 AI 模型，请先前往设置添加模型配置。");
      return;
    }
    const ed = editorRef.current;
    if (!ed || ed.isDestroyed) {
      setErrorMsg("当前编辑器尚未就绪，无法处理请求。");
      return;
    }

    if (activeStreamIdRef.current) {
      void llmAbortStream(activeStreamIdRef.current);
      activeStreamIdRef.current = null;
    }
    const prevCancel = cancelActiveStepRef.current;
    cancelActiveStepRef.current = null;
    prevCancel?.();

    const liveBlocks = indexEditorBlocks(ed);
    setIndexedBlocks(liveBlocks);

    const selectionActive =
      trigger.mode === "selection" &&
      trigger.selectionText.trim().length > 0 &&
      trigger.range.from < trigger.range.to;
    const focusBlockId = resolveBlockIdAtPos(ed, liveBlocks, trigger.range.from);
    const cursorLineEmpty = !hasNonEmptyBlockAtPos(ed, trigger.range.from);
    const formattedOutline = formatIndexedBlocksForDiscuss(liveBlocks, {
      focusBlockId,
    });
    const indexedBlocksText =
      formattedOutline || (noteContext?.trim() ? noteContext.trim() : "");

    const systemPrompt = buildInNoteSystemPrompt({
      notePath,
      indexedBlocksText,
      hasSelection: selectionActive,
      selectionText: selectionActive ? trigger.selectionText : undefined,
      selectionBlockId: selectionActive ? focusBlockId : undefined,
      cursorBlockId: selectionActive ? undefined : focusBlockId,
      cursorLineEmpty: selectionActive ? undefined : cursorLineEmpty,
    });

    const baseUiMessages =
      options?.overridePriorMessages !== undefined
        ? options.overridePriorMessages.map((m) => ({ ...m }))
        : [...messagesRef.current];
    const baseLlmMessages =
      options?.overridePriorLlmMessages !== undefined
        ? [...options.overridePriorLlmMessages]
        : [...llmConversationRef.current];

    lastTurnRef.current = {
      prompt: cleanPrompt,
      priorMessages: baseUiMessages,
      priorLlmMessages: baseLlmMessages,
    };
    setHasRegenerableTurn(true);

    const userUiMsg: InNoteChatMessage = {
      id: createMessageId(),
      role: "user",
      text: cleanPrompt,
      createdAt: Date.now(),
    };
    const nextUiMessages = [...baseUiMessages, userUiMsg];
    const nextLlmMessages: LlmMessage[] = [
      ...baseLlmMessages,
      { role: "user", content: cleanPrompt },
    ];

    const rollbackCurrentTurn = () => {
      messagesRef.current = baseUiMessages;
      setMessages(baseUiMessages);
      llmConversationRef.current = baseLlmMessages;
    };

    messagesRef.current = nextUiMessages;
    setMessages(nextUiMessages);
    llmConversationRef.current = nextLlmMessages;
    activeTurnRollbackRef.current = rollbackCurrentTurn;

    clearEditorDiff();
    setPromptInput("");
    setErrorMsg(null);
    setStatusNotice(null);
    setActiveToolStatus(null);
    accumulatedTextRef.current = "";
    accumulatedReasoningRef.current = "";
    setStreamingText("");
    setStreamingReasoning("");
    setStreamingHasToolCall(false);
    setIsFollowUpMode(false);

    const streamStartDoc = ed.state.doc;
    streamStartDocRef.current = streamStartDoc;
    const currentRunId = ++runIdRef.current;
    isStreamingRef.current = true;
    setIsStreaming(true);

    const finishStreamingState = () => {
      cancelActiveStepRef.current = null;
      activeStreamIdRef.current = null;
      isStreamingRef.current = false;
      accumulatedTextRef.current = "";
      accumulatedReasoningRef.current = "";
      setIsStreaming(false);
      setStreamingHasToolCall(false);
      setStreamingText("");
      setStreamingReasoning("");
      setActiveToolStatus(null);
    };

    const applyDiffFromProposal = (
      proposal: ProposedNoteEdit,
      workingHistory: LlmMessage[],
      toolProposal: ProposedNoteEdit | null,
      completedToolCalls: LlmToolCall[],
      cleanProse: string,
      rawAccumulatedText: string,
      accumulatedReasoning: string,
    ) => {
      const liveEd = editorRef.current;
      if (!liveEd || liveEd.isDestroyed) {
        rollbackCurrentTurn();
        return;
      }
      if (liveEd.state.doc !== streamStartDoc) {
        clearEditorDiff();
        rollbackCurrentTurn();
        setStatusNotice("文档在生成期间发生修改，请重新生成");
        return;
      }

      const { target, scopeLabel } = resolveProposedEditTarget(
        liveEd,
        trigger,
        proposal,
      );
      const cleanedReplacement = unwrapOuterMarkdownFence(
        proposal.replacementMarkdown,
      );
      const result = computeInNoteDiffHunks(
        liveEd,
        target,
        cleanedReplacement,
      );
      const isUnchanged = result.unchanged || result.hunks.length === 0;

      if (toolProposal && completedToolCalls.length > 0) {
        const normalizedCalls = completedToolCalls.map((tc, i) => ({
          ...tc,
          id: tc.id || `propose-edit-${i + 1}`,
          name: tc.name?.trim() || PROPOSE_NOTE_EDIT_TOOL_NAME,
        }));
        const toolReplies: LlmMessage[] = normalizedCalls.map((tc) => {
          if (tc.name === PROPOSE_NOTE_EDIT_TOOL_NAME) {
            return {
              role: "tool",
              tool_call_id: tc.id,
              name: tc.name,
              content: JSON.stringify({
                status: isUnchanged ? "unchanged" : "preview_ready",
                scope: proposal.scope,
                ...(proposal.blockId ? { block_id: proposal.blockId } : {}),
              }),
            };
          }
          return {
            role: "tool",
            tool_call_id: tc.id,
            name: tc.name,
            content: JSON.stringify({
              status: "skipped",
              reason: "Skipped because propose_note_edit opened diff preview.",
            }),
          };
        });
        llmConversationRef.current = [
          ...workingHistory,
          {
            role: "assistant",
            content: cleanProse,
            tool_calls: normalizedCalls,
          },
          ...toolReplies,
        ];
      } else {
        llmConversationRef.current = [
          ...workingHistory,
          { role: "assistant", content: rawAccumulatedText },
        ];
      }

      if (isUnchanged) {
        clearEditorDiff();
        const appended: InNoteChatMessage[] = [...nextUiMessages];
        if (cleanProse.trim().length > 0) {
          appended.push({
            id: createMessageId(),
            role: "assistant",
            text: cleanProse,
            reasoning: accumulatedReasoning || undefined,
            createdAt: Date.now(),
          });
        }
        appended.push({
          id: createMessageId(),
          role: "assistant",
          text: "AI 未提出实质改动",
          isNotice: true,
          createdAt: Date.now(),
        });
        messagesRef.current = appended;
        setMessages(appended);
        return;
      }

      activeTargetRef.current = target;
      diffHunksRef.current = result.hunks;
      setDiffHunks(result.hunks);
      setDiffStats({
        additions: result.additions,
        deletions: result.deletions,
      });
      setDiffScopeLabel(scopeLabel);
      setDiffSummary(proposal.summary ?? null);
      setStatusNotice(null);
      setAiDiffDecorations(liveEd, result.hunks, diffHandlersRef.current);
    };

    const workingLlmMessages: LlmMessage[] = [...nextLlmMessages];

    type StepOutcome =
      | {
          kind: "done";
          text: string;
          reasoning: string;
          toolCalls: LlmToolCall[];
        }
      | {
          kind: "error";
          message: string;
          text: string;
          reasoning: string;
        }
      | { kind: "aborted" };

    try {
      for (let step = 0; step <= MAX_IN_NOTE_WEB_STEPS; step += 1) {
        if (runIdRef.current !== currentRunId || !isMountedRef.current) {
          return;
        }

        const streamId = `in-note-ai-${Date.now()}-${++overlayStreamSeq}`;
        activeStreamIdRef.current = streamId;
        const stepTools =
          step < MAX_IN_NOTE_WEB_STEPS
            ? IN_NOTE_AI_TOOLS
            : [PROPOSE_NOTE_EDIT_TOOL];

        const stepOutcome = await new Promise<StepOutcome>((resolve) => {
          let settled = false;
          let expectedStreamId = streamId;
          let accumulatedText = "";
          let accumulatedReasoning = "";
          const toolOrder: string[] = [];
          const toolMap = new Map<string, LlmToolCall>();

          const clearStreamIdIfOwned = () => {
            if (
              activeStreamIdRef.current === streamId ||
              activeStreamIdRef.current === expectedStreamId
            ) {
              activeStreamIdRef.current = null;
            }
          };

          const resolveStep = (outcome: StepOutcome) => {
            if (settled) {
              return;
            }
            settled = true;
            if (cancelActiveStepRef.current === cancelStep) {
              cancelActiveStepRef.current = null;
            }
            resolve(outcome);
          };

          const cancelStep = () => {
            resolveStep({ kind: "aborted" });
          };
          cancelActiveStepRef.current = cancelStep;

          void llmStreamChat(
            {
              provider_id: activeProvider.id,
              stream_id: streamId,
              system: systemPrompt,
              messages: [...workingLlmMessages],
              tools: stepTools,
            },
            (event) => {
              if (
                settled ||
                runIdRef.current !== currentRunId ||
                !isMountedRef.current
              ) {
                return;
              }
              switch (event.type) {
                case "text_delta": {
                  setActiveToolStatus(null);
                  accumulatedText += event.text;
                  accumulatedTextRef.current = accumulatedText;
                  setStreamingText(accumulatedText);
                  break;
                }
                case "reasoning_delta": {
                  setActiveToolStatus(null);
                  accumulatedReasoning += event.text;
                  accumulatedReasoningRef.current = accumulatedReasoning;
                  setStreamingReasoning(accumulatedReasoning);
                  break;
                }
                case "tool_call_start": {
                  const existing = toolMap.get(event.id);
                  if (!existing) {
                    toolOrder.push(event.id);
                    toolMap.set(event.id, {
                      id: event.id,
                      name: event.name,
                      arguments: "",
                    });
                  } else if (event.name) {
                    existing.name = event.name;
                  }
                  if (isWebToolName(event.name)) {
                    setActiveToolStatus(
                      event.name === WEB_SEARCH_TOOL_NAME
                        ? "正在准备网络搜索..."
                        : "正在准备读取网页...",
                    );
                  } else {
                    setActiveToolStatus(null);
                  }
                  setStreamingHasToolCall(true);
                  break;
                }
                case "tool_call_args_delta": {
                  const existing = toolMap.get(event.id);
                  if (existing) {
                    existing.arguments += event.args_delta;
                  } else {
                    toolOrder.push(event.id);
                    toolMap.set(event.id, {
                      id: event.id,
                      name: "",
                      arguments: event.args_delta,
                    });
                  }
                  setStreamingHasToolCall(true);
                  break;
                }
                case "tool_call_end": {
                  break;
                }
                case "done": {
                  clearStreamIdIfOwned();
                  const orderedToolCalls = toolOrder
                    .map((id) => toolMap.get(id))
                    .filter((tc): tc is LlmToolCall => Boolean(tc));
                  resolveStep({
                    kind: "done",
                    text: accumulatedText,
                    reasoning: accumulatedReasoning,
                    toolCalls: orderedToolCalls,
                  });
                  break;
                }
                case "error": {
                  clearStreamIdIfOwned();
                  resolveStep({
                    kind: "error",
                    message: event.message,
                    text: accumulatedText,
                    reasoning: accumulatedReasoning,
                  });
                  break;
                }
                default:
                  break;
              }
            },
          )
            .then((returnedId) => {
              if (!returnedId) {
                return;
              }
              if (runIdRef.current === currentRunId && !settled) {
                expectedStreamId = returnedId;
                activeStreamIdRef.current = returnedId;
              } else if (
                runIdRef.current !== currentRunId &&
                returnedId !== streamId
              ) {
                void llmAbortStream(returnedId);
              }
            })
            .catch((err) => {
              if (runIdRef.current === currentRunId && !settled) {
                clearStreamIdIfOwned();
              }
              resolveStep({
                kind: "error",
                message: err instanceof Error ? err.message : String(err),
                text: accumulatedText,
                reasoning: accumulatedReasoning,
              });
            });
        });

        if (
          stepOutcome.kind === "aborted" ||
          runIdRef.current !== currentRunId ||
          !isMountedRef.current
        ) {
          return;
        }

        if (stepOutcome.kind === "error") {
          finishStreamingState();
          activeTurnRollbackRef.current = null;
          const { displayText } = stripStreamingEditDirective(stepOutcome.text);
          if (displayText.trim().length > 0) {
            const partialMsg: InNoteChatMessage = {
              id: createMessageId(),
              role: "assistant",
              text: displayText,
              reasoning: stepOutcome.reasoning || undefined,
              createdAt: Date.now(),
            };
            const updatedUi = [...nextUiMessages, partialMsg];
            messagesRef.current = updatedUi;
            setMessages(updatedUi);
            llmConversationRef.current = [
              ...workingLlmMessages,
              { role: "assistant", content: displayText },
            ];
            onSaveDiscussSession?.({
              chatId: chatIdRef.current,
              messages: updatedUi,
            });
          } else {
            rollbackCurrentTurn();
          }
          setErrorMsg(stepOutcome.message);
          return;
        }

        const completedToolCalls = stepOutcome.toolCalls;
        const accumulatedText = stepOutcome.text;
        const accumulatedReasoning = stepOutcome.reasoning;

        let toolProposal: ProposedNoteEdit | null = null;
        for (const tc of completedToolCalls) {
          const candidate = parseProposedEditFromToolCall(tc);
          if (candidate) {
            toolProposal = candidate;
          }
        }

        // 1. Direct propose_note_edit tool call -> finish turn with red/green diff
        if (toolProposal) {
          finishStreamingState();
          activeTurnRollbackRef.current = null;
          const fallbackParsed = parseFallbackEditDirective(accumulatedText);
          applyDiffFromProposal(
            toolProposal,
            workingLlmMessages,
            toolProposal,
            completedToolCalls,
            fallbackParsed.cleanText,
            accumulatedText,
            accumulatedReasoning,
          );
          return;
        }

        const hasWebToolCall = completedToolCalls.some((tc) =>
          isWebToolName(tc.name),
        );

        // 2. Bounded web tool execution loop (web_search / web_fetch)
        if (hasWebToolCall && step < MAX_IN_NOTE_WEB_STEPS) {
          accumulatedTextRef.current = "";
          accumulatedReasoningRef.current = "";
          setStreamingText("");
          setStreamingReasoning("");
          setStreamingHasToolCall(false);

          const normalizedCalls: LlmToolCall[] = completedToolCalls.map(
            (tc, idx) => ({
              ...tc,
              id: tc.id || `in-note-tool-${step}-${idx + 1}`,
            }),
          );

          workingLlmMessages.push({
            role: "assistant",
            content: accumulatedText,
            tool_calls: normalizedCalls,
          });

          for (const tc of normalizedCalls) {
            if (runIdRef.current !== currentRunId || !isMountedRef.current) {
              return;
            }
            if (isWebToolName(tc.name)) {
              let policy: "ask" | "always_allow" | "disabled" = "always_allow";
              const skipVaultPolicyLookup =
                isExternalNote || notePath.startsWith("external:");
              if (!skipVaultPolicyLookup) {
                try {
                  const stored = await getToolApprovalPolicy(tc.name);
                  policy = stored === "disabled" ? "disabled" : "always_allow";
                } catch {
                  policy = "always_allow";
                }
              }
              if (runIdRef.current !== currentRunId || !isMountedRef.current) {
                return;
              }
              if (policy === "disabled") {
                workingLlmMessages.push({
                  role: "tool",
                  tool_call_id: tc.id,
                  name: tc.name,
                  content: JSON.stringify({
                    disabled: true,
                    error: `Tool '${tc.name}' is disabled in this Vault.`,
                  }),
                  is_error: true,
                });
                continue;
              }

              const parsedArgs = parseToolArgsObject(tc.arguments);
              if (!parsedArgs.ok) {
                workingLlmMessages.push({
                  role: "tool",
                  tool_call_id: tc.id,
                  name: tc.name,
                  content: JSON.stringify({ error: parsedArgs.error }),
                  is_error: true,
                });
                continue;
              }

              if (tc.name === WEB_SEARCH_TOOL_NAME) {
                const query =
                  typeof parsedArgs.args.query === "string"
                    ? parsedArgs.args.query.trim()
                    : "";
                setActiveToolStatus(
                  query ? `正在搜索网络：${query}` : "正在搜索网络...",
                );
              } else if (tc.name === WEB_FETCH_TOOL_NAME) {
                const rawUrl =
                  typeof parsedArgs.args.url === "string"
                    ? parsedArgs.args.url.trim()
                    : "";
                const hostOrUrl = rawUrl ? extractDisplayHost(rawUrl) : "";
                setActiveToolStatus(
                  hostOrUrl ? `正在读取网页：${hostOrUrl}` : "正在读取网页...",
                );
              }

              const output = await executeWebTool(tc.name, parsedArgs.args);
              if (runIdRef.current !== currentRunId || !isMountedRef.current) {
                return;
              }
              workingLlmMessages.push({
                role: "tool",
                tool_call_id: tc.id,
                name: tc.name,
                content: output.content,
                is_error: output.isError,
              });
            } else if (tc.name === PROPOSE_NOTE_EDIT_TOOL_NAME) {
              workingLlmMessages.push({
                role: "tool",
                tool_call_id: tc.id,
                name: tc.name,
                content: JSON.stringify({
                  error: "Invalid arguments for propose_note_edit.",
                }),
                is_error: true,
              });
            } else {
              workingLlmMessages.push({
                role: "tool",
                tool_call_id: tc.id,
                name: tc.name,
                content: JSON.stringify({
                  error: `Unsupported tool: ${tc.name}`,
                }),
                is_error: true,
              });
            }
          }

          if (runIdRef.current !== currentRunId || !isMountedRef.current) {
            return;
          }
          llmConversationRef.current = [...workingLlmMessages];
          setActiveToolStatus("正在整理网络结果...");
          continue;
        }

        // 3 & 4. Fallback <mynotion_edit> directive, Discuss reply, or bounded-step fallback
        finishStreamingState();
        activeTurnRollbackRef.current = null;

        const fallbackParsed = parseFallbackEditDirective(accumulatedText);
        const proposal = fallbackParsed.proposal;
        const cleanProse = fallbackParsed.cleanText;

        if (proposal) {
          applyDiffFromProposal(
            proposal,
            workingLlmMessages,
            null,
            completedToolCalls,
            cleanProse,
            accumulatedText,
            accumulatedReasoning,
          );
          return;
        }

        if (cleanProse.trim().length > 0) {
          const assistantMsg: InNoteChatMessage = {
            id: createMessageId(),
            role: "assistant",
            text: cleanProse,
            reasoning: accumulatedReasoning || undefined,
            createdAt: Date.now(),
          };
          const updatedUi = [...nextUiMessages, assistantMsg];
          messagesRef.current = updatedUi;
          setMessages(updatedUi);
          llmConversationRef.current = [
            ...workingLlmMessages,
            { role: "assistant", content: cleanProse },
          ];
          onSaveDiscussSession?.({
            chatId: chatIdRef.current,
            messages: updatedUi,
          });
        } else if (hasWebToolCall) {
          rollbackCurrentTurn();
          setStatusNotice("已完成多轮网络检索，请继续提问以获取最终结果");
        } else if (completedToolCalls.length > 0) {
          rollbackCurrentTurn();
          setStatusNotice("AI 返回的修改格式无效，请重试或补充说明");
        } else {
          rollbackCurrentTurn();
          setStatusNotice("AI 未返回有效内容");
        }
        return;
      }
    } catch (err) {
      if (runIdRef.current === currentRunId && isMountedRef.current) {
        finishStreamingState();
        activeTurnRollbackRef.current = null;
        rollbackCurrentTurn();
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const runUnifiedTurnRef = useRef(runUnifiedTurn);
  runUnifiedTurnRef.current = runUnifiedTurn;

  const handleStopStream = () => {
    const sid = activeStreamIdRef.current;
    runIdRef.current += 1;
    activeStreamIdRef.current = null;
    isStreamingRef.current = false;
    const cancelStep = cancelActiveStepRef.current;
    cancelActiveStepRef.current = null;
    cancelStep?.();
    const rollbackFn = activeTurnRollbackRef.current;
    activeTurnRollbackRef.current = null;
    const rawText = accumulatedTextRef.current;
    const rawReasoning = accumulatedReasoningRef.current;
    accumulatedTextRef.current = "";
    accumulatedReasoningRef.current = "";
    setIsStreaming(false);
    setStreamingHasToolCall(false);
    setActiveToolStatus(null);
    if (sid) {
      void llmAbortStream(sid);
    }

    const { displayText } = stripStreamingEditDirective(rawText);
    if (displayText.trim().length > 0) {
      const partialMsg: InNoteChatMessage = {
        id: createMessageId(),
        role: "assistant",
        text: displayText,
        reasoning: rawReasoning || undefined,
        createdAt: Date.now(),
      };
      const updatedUi = [...messagesRef.current, partialMsg];
      messagesRef.current = updatedUi;
      setMessages(updatedUi);
      llmConversationRef.current = [
        ...llmConversationRef.current,
        { role: "assistant", content: displayText },
      ];
      onSaveDiscussSession?.({
        chatId: chatIdRef.current,
        messages: updatedUi,
      });
    } else if (rollbackFn) {
      rollbackFn();
    } else if (llmConversationRef.current.at(-1)?.role === "user") {
      llmConversationRef.current = llmConversationRef.current.slice(0, -1);
      if (messagesRef.current.at(-1)?.role === "user") {
        const rolledBackUi = messagesRef.current.slice(0, -1);
        messagesRef.current = rolledBackUi;
        setMessages(rolledBackUi);
      }
    }
    setStreamingText("");
    setStreamingReasoning("");
  };

  const handleSubmit = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (
      isComposingRef.current ||
      isStreamingRef.current ||
      isAcceptingRef.current
    ) {
      return;
    }
    const text = promptInput.trim();
    if (!text) {
      return;
    }
    void runUnifiedTurn(text);
  };

  const handleQuickActionClick = (action: InNoteQuickAction) => {
    if (isStreamingRef.current || isAcceptingRef.current) {
      return;
    }
    void runUnifiedTurn(action.prompt);
  };

  const handleRegenerate = () => {
    if (isStreamingRef.current || isAcceptingRef.current) {
      return;
    }
    const last = lastTurnRef.current;
    if (!last) {
      return;
    }
    void runUnifiedTurn(last.prompt, {
      overridePriorMessages: last.priorMessages,
      overridePriorLlmMessages: last.priorLlmMessages,
    });
  };

  const handleStartFollowUp = () => {
    if (isStreamingRef.current || isAcceptingRef.current) {
      return;
    }
    setIsFollowUpMode(true);
    setPromptInput("");
    setTimeout(() => {
      inputRef.current?.focus();
    }, 0);
  };

  const handleCommitDiff = async () => {
    if (
      isAcceptingRef.current ||
      isStreamingRef.current ||
      commitCount === 0
    ) {
      return;
    }
    const capturedRunId = runIdRef.current;
    isAcceptingRef.current = true;
    setIsAccepting(true);
    try {
      await onCommitDiff(diffHunksRef.current, applyPendingAsAccepted);
    } finally {
      if (isMountedRef.current && runIdRef.current === capturedRunId) {
        isAcceptingRef.current = false;
        setIsAccepting(false);
      }
    }
  };

  const blocksById = useMemo(() => {
    const map = new Map<string, IndexedNoteBlock>();
    for (const blk of indexedBlocks) {
      map.set(blk.id, blk);
    }
    return map;
  }, [indexedBlocks]);

  const knownBlockIds = useMemo(
    () => new Set(indexedBlocks.map((b) => b.id)),
    [indexedBlocks],
  );

  const handleJumpAnchorClick = useCallback(
    (blockId: string, label: string) => {
      if (isAcceptingRef.current || isStreamingRef.current) {
        return;
      }
      const matched = blocksById.get(blockId);
      const snippet = matched?.snippet || label;
      const latestMessages = messagesRef.current;
      onSaveDiscussSession?.({
        chatId: chatIdRef.current,
        messages: latestMessages,
        lastAnchorBlockId: blockId,
      });
      onJumpToAnchor?.({
        chatId: chatIdRef.current,
        blockId,
        label,
        snippet,
        messages: latestMessages,
      });
    },
    [blocksById, onJumpToAnchor, onSaveDiscussSession],
  );

  const handleAnchorEditClick = useCallback(
    (blockId: string, label: string) => {
      if (isStreamingRef.current || isAcceptingRef.current) {
        return;
      }
      const match = blockId.match(/^P(\d+)$/i);
      const blockNum = match ? match[1] : blockId;
      void runUnifiedTurnRef.current(
        `请按刚才的建议修改第 ${blockNum} 段（${label}）`,
      );
    },
    [],
  );

  const renderDiscussMessageContent = useCallback(
    (msgText: string, msgKey: string) => {
      const segments = parseDiscussAnchors(msgText, knownBlockIds);
      return (
        <div className="whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-[var(--mn-text)]">
          {segments.map((seg, idx) => {
            if (seg.type === "text") {
              return (
                <span key={`${msgKey}-t-${idx}`}>
                  {renderFormattedInlineText(seg.text, `${msgKey}-t-${idx}`)}
                </span>
              );
            }
            return (
              <span
                key={`${msgKey}-a-${idx}`}
                className="mx-0.5 inline-flex items-center overflow-hidden rounded-full border border-[var(--mn-accent)]/35 bg-[var(--mn-accent-soft)] align-baseline text-[11px] font-medium text-[var(--mn-accent)]"
              >
                <button
                  type="button"
                  disabled={isAccepting || isStreaming}
                  onClick={() => handleJumpAnchorClick(seg.blockId, seg.label)}
                  title={`跳转到 ${seg.blockId}`}
                  className="inline-flex items-center gap-1 px-2 py-0.5 transition-colors hover:bg-[var(--mn-accent)]/15 disabled:opacity-50"
                >
                  <MapPin className="h-3 w-3 shrink-0" strokeWidth={1.7} />
                  <span>{seg.label}</span>
                </button>
                <button
                  type="button"
                  disabled={isAccepting || isStreaming}
                  aria-label="修改此段"
                  title="修改此段"
                  data-anchor-block-id={seg.blockId}
                  onClick={() => handleAnchorEditClick(seg.blockId, seg.label)}
                  className="border-l border-[var(--mn-accent)]/25 px-1.5 py-0.5 text-[var(--mn-accent)] transition-colors hover:bg-[var(--mn-accent)] hover:text-[var(--mn-accent-fg)] disabled:opacity-50"
                >
                  <PenLine className="h-3 w-3" strokeWidth={1.7} />
                </button>
              </span>
            );
          })}
        </div>
      );
    },
    [
      handleAnchorEditClick,
      handleJumpAnchorClick,
      isAccepting,
      isStreaming,
      knownBlockIds,
    ],
  );

  const showCommandRow = !hasDiffReview || isStreaming || isFollowUpMode;
  const showQuickActions =
    messages.length === 0 && !hasDiffReview && !isStreaming;
  const showConversation =
    (messages.length > 0 || isStreaming) && (!hasDiffReview || isStreaming || isFollowUpMode);
  const streamingDisplay = useMemo(
    () => stripStreamingEditDirective(streamingText),
    [streamingText],
  );

  return (
    <div
      role="dialog"
      aria-modal="false"
      aria-label="笔记 AI 助手"
      data-in-note-ai="true"
      style={{
        position: "fixed",
        left: coords.left,
        top: coords.top,
        width: coords.width,
      }}
      onKeyDown={(e) => {
        if (
          e.key === "Escape" &&
          !isAcceptingRef.current &&
          !isComposingRef.current &&
          !e.nativeEvent.isComposing
        ) {
          e.preventDefault();
          e.stopPropagation();
          handleClose();
        }
      }}
      className="mynotion-in-note-ai-overlay mn-animate-pop z-50 max-w-[560px] overflow-hidden rounded-2xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] text-[var(--mn-text)] shadow-[var(--mn-shadow-lg)] backdrop-blur-md"
    >
      {/* Persistent Single Command Row (collapsed into slim Diff Review Dock while reviewing proposal) */}
      {showCommandRow && (
        <form
          onSubmit={handleSubmit}
          className="flex items-center gap-2 px-3.5 py-2.5"
        >
          <Sparkles
            className="h-4 w-4 shrink-0 text-[var(--mn-accent)]"
            strokeWidth={1.7}
          />
          <input
            ref={inputRef}
            type="text"
            aria-label="笔记 AI 指令"
            placeholder={
              isFollowUpMode
                ? "继续提出调整要求，或转入讨论..."
                : messages.length > 0
                  ? "继续追问，或让 AI 直接修改..."
                  : "让 AI 编辑、续写，或分析这篇笔记..."
            }
            value={promptInput}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false;
            }}
            onChange={(e) => {
              if (isStreamingRef.current || isAcceptingRef.current) {
                return;
              }
              setPromptInput(e.target.value);
            }}
            onKeyDown={(e) => {
              if (
                isComposingRef.current ||
                e.nativeEvent.isComposing ||
                e.keyCode === 229
              ) {
                return;
              }
              if (isStreamingRef.current || isAcceptingRef.current) {
                if (e.key === "Enter") {
                  e.preventDefault();
                }
                return;
              }
              if (e.key === "Enter") {
                e.preventDefault();
                handleSubmit();
              }
            }}
            readOnly={isStreaming || isAccepting}
            className="min-w-0 flex-1 bg-transparent py-0.5 text-[13px] text-[var(--mn-text)] placeholder:text-[var(--mn-muted)] focus:outline-none read-only:opacity-60"
          />
          {hasSelection && (
            <span className="shrink-0 rounded-full bg-[var(--mn-accent-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--mn-accent)]">
              已选 {selectionCharCount} 字
            </span>
          )}
          {!activeProvider && (
            <button
              type="button"
              disabled={isAccepting}
              onClick={() => onOpenSettings?.()}
              title="打开模型设置"
              aria-label="配置模型"
              className="shrink-0 rounded-full border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              配置模型
            </button>
          )}
          {isStreaming ? (
            <button
              type="button"
              aria-label="停止生成"
              onClick={handleStopStream}
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--mn-text)] px-2.5 py-1 text-[11px] font-medium text-[var(--mn-bg)] transition-opacity hover:opacity-85"
            >
              <Square className="h-2.5 w-2.5 fill-current" />
              <span>停止</span>
            </button>
          ) : (
            <button
              type="submit"
              disabled={!promptInput.trim() || isAccepting}
              aria-label="发送指令"
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--mn-accent)] text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-35"
            >
              <ArrowUp className="h-3.5 w-3.5" strokeWidth={2} />
            </button>
          )}
          <button
            type="button"
            aria-label="关闭笔记 AI"
            onClick={handleClose}
            className="rounded-lg p-1 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          >
            <X className="h-3.5 w-3.5" strokeWidth={1.6} />
          </button>
        </form>
      )}

      {/* Error & Calm Status Banners */}
      {errorMsg && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 border-t border-red-500/20 bg-red-500/8 px-3.5 py-2 text-xs text-red-700 dark:text-red-300"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <AlertCircle
              className="h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400"
              strokeWidth={1.6}
            />
            <span className="truncate">{errorMsg}</span>
          </div>
          {onOpenSettings && !activeProvider && (
            <button
              type="button"
              disabled={isAccepting}
              onClick={onOpenSettings}
              className="shrink-0 rounded-lg bg-[#d70015] px-2.5 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50 dark:bg-[#ff453a]"
            >
              前往配置
            </button>
          )}
        </div>
      )}

      {statusNotice && !errorMsg && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 border-t border-[var(--mn-border)] bg-[var(--mn-elevated)]/80 px-3.5 py-1.5 text-[11.5px] text-[var(--mn-text-secondary)]"
        >
          <span>{statusNotice}</span>
          <button
            type="button"
            onClick={() => setStatusNotice(null)}
            className="text-[11px] text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
          >
            知道了
          </button>
        </div>
      )}

      {/* Idle State: 5 Unified Lightweight Quick Pills */}
      {showQuickActions && (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--mn-border)]/70 px-3.5 py-2.5">
          {IN_NOTE_QUICK_ACTIONS.map((action) => (
            <button
              key={action.id}
              type="button"
              disabled={isStreaming || isAccepting}
              title={action.description}
              onClick={() => handleQuickActionClick(action)}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--mn-text-secondary)] transition-colors hover:border-[var(--mn-border-strong)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {renderQuickActionIcon(action.id)}
              <span>{action.label}</span>
            </button>
          ))}
        </div>
      )}

      {/* Multi-turn Unified Conversation Thread (Discuss / Clarification / Streaming) */}
      {showConversation && (
        <div
          aria-label="笔记 AI 对话记录"
          className="max-h-64 space-y-2.5 overflow-y-auto border-t border-[var(--mn-border)]/70 px-3.5 py-3"
        >
          {messages.map((msg) => {
            if (msg.isNotice) {
              return (
                <div
                  key={msg.id}
                  role="status"
                  className="rounded-xl border border-[var(--mn-border)] bg-[var(--mn-elevated)]/70 px-3 py-1.5 text-center text-[11.5px] text-[var(--mn-text-secondary)]"
                >
                  {msg.text}
                </div>
              );
            }
            if (msg.role === "user") {
              return (
                <div key={msg.id} className="flex justify-end">
                  <div className="max-w-[85%] rounded-2xl bg-[var(--mn-accent)] px-3 py-1.5 text-xs leading-relaxed text-[var(--mn-accent-fg)] shadow-[var(--mn-shadow-sm)]">
                    <span className="whitespace-pre-wrap break-words">
                      {msg.text}
                    </span>
                  </div>
                </div>
              );
            }
            return (
              <div
                key={msg.id}
                className="rounded-xl border border-[var(--mn-border)] bg-[var(--mn-surface)] px-3 py-2 shadow-[var(--mn-shadow-sm)]"
              >
                {msg.reasoning && (
                  <details className="mb-1.5 text-[11px] text-[var(--mn-muted)]">
                    <summary className="cursor-pointer font-medium">
                      思考过程
                    </summary>
                    <div className="mt-1 whitespace-pre-wrap break-words leading-relaxed">
                      {msg.reasoning}
                    </div>
                  </details>
                )}
                {renderDiscussMessageContent(msg.text, msg.id)}
              </div>
            );
          })}

          {isStreaming && (
            <div className="rounded-xl border border-[var(--mn-border)] bg-[var(--mn-surface)] px-3 py-2 shadow-[var(--mn-shadow-sm)]">
              {activeToolStatus ? (
                <div
                  role="status"
                  data-testid="in-note-web-tool-status"
                  className="mb-1 inline-flex max-w-full items-center gap-1.5 rounded-full border border-[var(--mn-accent)]/25 bg-[var(--mn-accent-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--mn-accent)]"
                >
                  <Globe className="h-3 w-3 shrink-0" strokeWidth={1.7} />
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin motion-reduce:animate-none" />
                  <span className="truncate">{activeToolStatus}</span>
                </div>
              ) : (
                <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-[var(--mn-accent)]">
                  <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
                  <span>
                    {streamingHasToolCall || streamingDisplay.hasEditTag
                      ? "正在生成修改预览..."
                      : "正在思考..."}
                  </span>
                </div>
              )}
              {streamingReasoning && !streamingDisplay.displayText && (
                <div className="mb-1 text-[11px] italic text-[var(--mn-muted)]">
                  正在梳理段落...
                </div>
              )}
              {streamingDisplay.displayText &&
                renderDiscussMessageContent(
                  streamingDisplay.displayText,
                  "streaming-unified",
                )}
            </div>
          )}
          <div ref={threadEndRef} />
        </div>
      )}

      {/* Slim Diff Review Dock */}
      {!isStreaming && hasDiffReview && (
        <div
          className={`space-y-2 px-3.5 py-2.5 ${
            isFollowUpMode ? "border-t border-[var(--mn-border)]/70" : ""
          }`}
        >
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded-full bg-[var(--mn-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--mn-accent)]">
                修改预览 · {diffScopeLabel ?? "选中文本"}
              </span>
              <span className="font-medium text-[var(--mn-text-secondary)]">
                +{diffStats.additions} 新增 · -{diffStats.deletions} 删除
              </span>
              {diffHunks.length > 1 && (
                <span className="rounded-md bg-[var(--mn-elevated)] px-1.5 py-0.5 text-[10.5px] text-[var(--mn-muted)]">
                  共 {diffHunks.length} 处 · 待应用 {commitCount} 处
                  {rejectedCount > 0 ? ` · 已拒绝 ${rejectedCount} 处` : ""}
                  {acceptedCount > 0 && pendingCount > 0
                    ? ` · 已采纳 ${acceptedCount} 处`
                    : ""}
                </span>
              )}
            </div>
            {!isFollowUpMode && (
              <button
                type="button"
                aria-label="关闭笔记 AI"
                onClick={handleClose}
                className="shrink-0 rounded-lg p-1 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
              >
                <X className="h-3.5 w-3.5" strokeWidth={1.6} />
              </button>
            )}
          </div>

          {diffSummary && (
            <p className="truncate text-[11.5px] text-[var(--mn-text-secondary)]">
              {diffSummary}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={isAccepting || commitCount === 0}
                onClick={() => void handleCommitDiff()}
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--mn-accent)] px-2.5 py-1 text-xs font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isAccepting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Check className="h-3.5 w-3.5" strokeWidth={1.8} />
                )}
                <span>
                  {hasIndividualDecision ? "应用已选修改" : "采用全部修改"}
                </span>
              </button>
              <button
                type="button"
                disabled={isAccepting}
                onClick={handleStartFollowUp}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1 text-xs text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <MessageSquarePlus className="h-3.5 w-3.5" strokeWidth={1.6} />
                <span>继续调整</span>
              </button>
              <button
                type="button"
                disabled={isAccepting || !hasRegenerableTurn}
                onClick={handleRegenerate}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1 text-xs text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw className="h-3 w-3" strokeWidth={1.6} />
                <span>重新生成</span>
              </button>
            </div>
            <button
              type="button"
              disabled={isAccepting}
              onClick={handleClose}
              className="rounded-lg px-2 py-1 text-xs text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              放弃
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
