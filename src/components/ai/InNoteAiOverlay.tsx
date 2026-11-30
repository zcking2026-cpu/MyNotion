import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import {
  AlertCircle,
  Check,
  Code2,
  CornerDownLeft,
  Expand,
  FileText,
  HelpCircle,
  Languages,
  LayoutList,
  ListChecks,
  ListTree,
  Loader2,
  MapPin,
  MessageSquare,
  MessageSquarePlus,
  PenLine,
  RefreshCw,
  Scissors,
  SearchCheck,
  Send,
  Sparkles,
  SpellCheck2,
  Square,
  Wand2,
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
  resolveEditTargetRange,
  type ResolvedEditTarget,
} from "../../lib/ai/inNoteDiff";
import {
  formatIndexedBlocksForDiscuss,
  indexEditorBlocks,
  parseDiscussAnchors,
  resolveAnchorBlockPos,
} from "../../lib/ai/noteAnchors";
import type {
  IndexedNoteBlock,
  InNoteAiMode,
  InNoteChatMessage,
  InNoteDiffHunk,
  InNoteEditScope,
} from "../../lib/ai/types";
import {
  llmAbortStream,
  llmStreamChat,
  type LlmMessage,
} from "../../lib/tauri";
import { useAiStore } from "../../stores/aiStore";
import {
  clearAiDiffDecorations,
  setAiDiffDecorations,
} from "../editor/extensions/AiDiffDecoration";
import type { InlineAiTrigger } from "../editor/types";

export interface InNoteEditPreset {
  id: string;
  label: string;
  description: string;
  instruction: string;
  isPureInsertion?: boolean;
}

export interface InNoteDiscussPreset {
  id: string;
  label: string;
  description: string;
  prompt: string;
}

export const IN_NOTE_EDIT_PRESETS: InNoteEditPreset[] = [
  {
    id: "expand",
    label: "扩写内容",
    description: "补充清晰的论证细节、具体例子与上下文，保持原有语气",
    instruction:
      "在保留核心意思和原有风格的前提下，扩写当前内容，补充具体细节、论据支撑或清晰示例。",
  },
  {
    id: "polish",
    label: "润色改写",
    description: "提升表达流畅度、准确度与文风质感",
    instruction:
      "润色改写当前文本，消除冗余或生硬表达，使行文更流畅自然、精准有力，同时忠于原意。",
  },
  {
    id: "condense",
    label: "精简提炼",
    description: "去掉啰嗦重复，提炼更紧凑干练的表述",
    instruction:
      "精简提炼当前内容，去掉重复与修饰性废话，用更简洁紧凑的表达保留关键信息。",
  },
  {
    id: "restructure",
    label: "重构排版",
    description: "整理成清晰的小标题、要点列表或提示块结构",
    instruction:
      "重新组织并排版当前内容，合理使用 Markdown 标题、项目列表或重点结构提升可读性。",
  },
  {
    id: "continue",
    label: "续写下文",
    description: "顺着当前上下文自然往下接写",
    instruction:
      "顺着现有上下文自然续写下文，保持语气、格式与逻辑衔接连贯。只输出续写新增部分，不要重复已有文本。",
    isPureInsertion: true,
  },
  {
    id: "translate",
    label: "中英互译",
    description: "在简体中文与自然英文之间互译并保留格式",
    instruction:
      "进行中英互译：如果原文主要为中文则译为自然地道的英文，否则译为流畅自然的简体中文，完整保留 Markdown 格式与链接。",
  },
  {
    id: "code_or_table",
    label: "代码 / 表格",
    description: "生成代码块、解释代码或整理为 Markdown 表格",
    instruction:
      "如果内容涉及代码或技术概念，提供清晰规范的代码示例或精炼说明；如果是结构化对比信息，整理为规范的 Markdown 表格。",
  },
];

export const IN_NOTE_WHOLE_NOTE_PRESETS: InNoteEditPreset[] = [
  {
    id: "whole_polish",
    label: "润色全文",
    description: "全面优化整篇笔记的文风、连贯性与表达精度",
    instruction:
      "通读并润色整篇笔记的正文，提升语言清晰度、连贯性与可读性，完整保留核心信息与原有结构。",
  },
  {
    id: "whole_expand",
    label: "补全大纲与扩写",
    description: "完善空缺章节并丰富各部分展开内容",
    instruction:
      "在原有结构基础上补全薄弱或留白章节，为关键观点补充具体阐述与支撑细节。",
  },
  {
    id: "whole_condense",
    label: "精简压缩全文",
    description: "压缩篇幅、删繁就简，保留高密度核心内容",
    instruction:
      "精简压缩整篇笔记，删除重复与冗余段落，保留核心论点、事实与行动要点。",
  },
  {
    id: "whole_restructure",
    label: "重构文档结构",
    description: "优化标题层级、段落顺序与逻辑脉络",
    instruction:
      "梳理并重构整篇笔记的文档结构，调整清晰的标题层级、列表归类与段落过渡，使全篇脉络一目了然。",
  },
  {
    id: "whole_translate",
    label: "全文翻译",
    description: "将整篇笔记在中文与英文之间准确互译",
    instruction:
      "对整篇笔记进行高质量中英互译（中文译为自然英文，其它译为自然简体中文），保留原有标题层级、列表、代码块与 wikilink 语法。",
  },
];

export const IN_NOTE_DISCUSS_PRESETS: InNoteDiscussPreset[] = [
  {
    id: "find_issues",
    label: "找出段落问题",
    description: "排查逻辑跳跃、前后矛盾、表达模糊或缺少过渡的段落",
    prompt:
      "请逐段检查当前笔记，指出存在逻辑跳跃、前后矛盾、表达不清或缺少过渡与上下文的段落，并逐条标注段落锚点。",
  },
  {
    id: "proofread",
    label: "错别字与语病",
    description: "检查错别字、标点误用、病句和拗口表达",
    prompt:
      "请仔仔细细校对当前笔记中的错别字、标点误用、语法病句或不通顺表达，引用对应段落锚点并给出修改建议。",
  },
  {
    id: "structure_review",
    label: "结构与大纲评审",
    description: "评估标题层级、章节节奏和内容均衡性",
    prompt:
      "请评审整篇笔记的标题层级、章节安排、叙事节奏与结构均衡性，结合段落锚点提出结构改进建议。",
  },
  {
    id: "critique",
    label: "论据与盲点质疑",
    description: "挑战薄弱论断、隐含假设或缺失的关键视角",
    prompt:
      "请以严谨审稿人的视角质疑文中的薄弱论据、未经验证的隐含前提或遗漏视角，并引用对应段落锚点。",
  },
  {
    id: "extract_takeaways",
    label: "提炼要点与待办",
    description: "总结核心结论并提取可执行的下一步待办",
    prompt:
      "请提炼当前笔记的核心结论，并整理出可执行的下一步待办事项列表，每条均关联出处段落锚点。",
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

function renderEditPresetIcon(id: string) {
  const cls = "h-3.5 w-3.5 shrink-0 text-[var(--mn-accent)]";
  const sw = 1.6;
  switch (id) {
    case "expand":
    case "whole_expand":
      return <Expand className={cls} strokeWidth={sw} />;
    case "polish":
    case "whole_polish":
      return <RefreshCw className={cls} strokeWidth={sw} />;
    case "condense":
    case "whole_condense":
      return <Scissors className={cls} strokeWidth={sw} />;
    case "restructure":
    case "whole_restructure":
      return <LayoutList className={cls} strokeWidth={sw} />;
    case "continue":
      return <Wand2 className={cls} strokeWidth={sw} />;
    case "translate":
    case "whole_translate":
      return <Languages className={cls} strokeWidth={sw} />;
    case "code_or_table":
      return <Code2 className={cls} strokeWidth={sw} />;
    default:
      return <FileText className={cls} strokeWidth={sw} />;
  }
}

function renderDiscussPresetIcon(id: string) {
  const cls = "h-3.5 w-3.5 shrink-0 text-[var(--mn-accent)]";
  const sw = 1.6;
  switch (id) {
    case "find_issues":
      return <SearchCheck className={cls} strokeWidth={sw} />;
    case "proofread":
      return <SpellCheck2 className={cls} strokeWidth={sw} />;
    case "structure_review":
      return <ListTree className={cls} strokeWidth={sw} />;
    case "critique":
      return <HelpCircle className={cls} strokeWidth={sw} />;
    case "extract_takeaways":
      return <ListChecks className={cls} strokeWidth={sw} />;
    default:
      return <MessageSquare className={cls} strokeWidth={sw} />;
  }
}

function hasNonEmptyBlockAtPos(editor: Editor | null, pos: number): boolean {
  if (!editor || editor.isDestroyed) {
    return false;
  }
  try {
    const doc = editor.state.doc;
    const clamped = Math.max(0, Math.min(pos, doc.content.size));
    const $pos = doc.resolve(clamped);
    if ($pos.depth >= 1) {
      return $pos.parent.textContent.trim().length > 0;
    }
    const nodeAt = doc.nodeAt(clamped);
    return Boolean(nodeAt && nodeAt.textContent.trim().length > 0);
  } catch {
    return false;
  }
}

function getInitialEditScope(
  editor: Editor | null,
  trigger: InlineAiTrigger,
): InNoteEditScope {
  const hasSelection =
    trigger.mode === "selection" &&
    trigger.selectionText.trim().length > 0 &&
    trigger.range.from < trigger.range.to;
  if (hasSelection) {
    return "selection";
  }
  if (hasNonEmptyBlockAtPos(editor, trigger.range.from)) {
    return "paragraph";
  }
  return "cursor";
}

function unwrapOuterMarkdownFence(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n");
  const match = normalized.match(
    /^[ \t]*```(?:markdown|md)[ \t]*\n([\s\S]*?)\n```[ \t]*$/i,
  );
  if (!match) {
    return normalized;
  }
  const inner = match[1];
  // Avoid stripping if inner contains another top-level closing fence followed by a fence.
  if (/\n```[ \t]*(?:\n|$)/.test(inner)) {
    return normalized;
  }
  return inner;
}

function resolveFocusBlockId(
  editor: Editor | null,
  blocks: IndexedNoteBlock[],
): string | undefined {
  if (!editor || editor.isDestroyed || blocks.length === 0) {
    return undefined;
  }
  try {
    const pos = editor.state.selection.from;
    const hit = blocks.find((b) => b.from <= pos && pos <= b.to);
    if (hit) {
      return hit.id;
    }
    const $pos = editor.state.doc.resolve(
      Math.max(0, Math.min(pos, editor.state.doc.content.size)),
    );
    if ($pos.depth >= 1) {
      return `P${$pos.index(0) + 1}`;
    }
  } catch {
    // Ignore selection resolution edge cases
  }
  return blocks[0]?.id;
}

function extractHandoffInstruction(
  blockId: string,
  label: string,
  messageText: string,
): string {
  const cleanDetail = label
    .replace(new RegExp(`^${blockId}\\s*(?:·|:|：|-|—)?\\s*`, "i"), "")
    .trim();
  if (cleanDetail.length > 0) {
    return `请针对以下问题修改此段：${cleanDetail}`;
  }
  const lines = messageText.split(/\r?\n/);
  const matchingLine = lines.find((line) =>
    new RegExp(`(?:\\[\\[#${blockId}(?:\\||\\]\\])|\\[${blockId}\\])`, "i").test(
      line,
    ),
  );
  if (matchingLine) {
    const cleanedLine = matchingLine
      .replace(/\[\[#P\d+(?:\|([^\]]*))?\]\]/gi, (_m, inner) =>
        typeof inner === "string" ? inner : "",
      )
      .replace(/\[P\d+\]/gi, "")
      .replace(/^[\s\-*>•\d.)]+/, "")
      .trim();
    if (cleanedLine.length > 0) {
      return `请修改此段以解决：${cleanedLine}`;
    }
  }
  return `请优化并改进 ${blockId} 段落内容`;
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
  noteContext?: string;
  anchorRect?: { left: number; top: number; bottom: number } | null;
  initialMode?: InNoteAiMode;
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
  noteContext,
  anchorRect,
  initialMode = "edit",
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

  const [mode, setMode] = useState<InNoteAiMode>(initialMode);
  const [activeTrigger, setActiveTrigger] = useState<InlineAiTrigger>(trigger);
  const [editScope, setEditScope] = useState<InNoteEditScope>(() =>
    getInitialEditScope(editor, trigger),
  );
  const [handoffBlockId, setHandoffBlockId] = useState<string | null>(null);

  // Edit mode state
  const [editPromptInput, setEditPromptInput] = useState("");
  const [streamingText, setStreamingText] = useState("");
  const [reasoningText, setReasoningText] = useState("");
  const [diffHunks, setDiffHunks] = useState<InNoteDiffHunk[]>([]);
  const [diffStats, setDiffStats] = useState<{
    additions: number;
    deletions: number;
  } | null>(null);
  const [isFollowUpMode, setIsFollowUpMode] = useState(false);
  const [editNotice, setEditNotice] = useState<string | null>(null);

  // Discuss mode state
  const [discussInput, setDiscussInput] = useState("");
  const [discussMessages, setDiscussMessages] = useState<InNoteChatMessage[]>(
    () => (restoredMessages ? restoredMessages.map((m) => ({ ...m })) : []),
  );
  const [streamingDiscussText, setStreamingDiscussText] = useState("");
  const [streamingDiscussReasoning, setStreamingDiscussReasoning] =
    useState("");
  const [indexedBlocks, setIndexedBlocks] = useState<IndexedNoteBlock[]>(() =>
    editor && !editor.isDestroyed ? indexEditorBlocks(editor) : [],
  );

  // Shared execution & lifecycle state
  const [isStreaming, setIsStreaming] = useState(false);
  const [isAccepting, setIsAccepting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const editInputRef = useRef<HTMLInputElement | null>(null);
  const discussTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const discussEndRef = useRef<HTMLDivElement | null>(null);

  const editorRef = useRef<Editor | null>(editor);
  editorRef.current = editor;
  const isComposingRef = useRef(false);
  const isMountedRef = useRef(true);
  const isStreamingRef = useRef(false);
  const isAcceptingRef = useRef(false);
  const activeStreamIdRef = useRef<string | null>(null);
  const runIdRef = useRef(0);
  const chatIdRef = useRef<string>(restoredChatId || createChatId());

  const editConversationRef = useRef<LlmMessage[]>([]);
  const activeTargetRef = useRef<ResolvedEditTarget | null>(null);
  const streamStartDocRef = useRef<Editor["state"]["doc"] | null>(null);
  const lastEditTurnRef = useRef<{
    instruction: string;
    followUp: boolean;
    priorMessages: LlmMessage[];
    isPureInsertion: boolean;
  } | null>(null);
  const [hasRegenerableTurn, setHasRegenerableTurn] = useState(false);
  const diffHunksRef = useRef<InNoteDiffHunk[]>(diffHunks);
  diffHunksRef.current = diffHunks;
  const discussMessagesRef = useRef<InNoteChatMessage[]>(discussMessages);
  discussMessagesRef.current = discussMessages;

  const prevNotePathRef = useRef(notePath);
  const prevInvalidatedNonceRef = useRef(diffInvalidatedNonce);

  const effectiveProviderId = useMemo(() => {
    if (activeProviderId) {
      return activeProviderId;
    }
    const def = providers.find((p) => p.is_default);
    return def?.id ?? providers[0]?.id ?? null;
  }, [activeProviderId, providers]);

  const activeProvider = useMemo(
    () => providers.find((p) => p.id === effectiveProviderId) ?? null,
    [effectiveProviderId, providers],
  );

  useEffect(() => {
    if (!activeProviderId && providers.length === 0) {
      void loadProviders();
    }
  }, [activeProviderId, loadProviders, providers.length]);

  const abortActiveStream = useCallback(() => {
    runIdRef.current += 1;
    const sid = activeStreamIdRef.current;
    activeStreamIdRef.current = null;
    isStreamingRef.current = false;
    setIsStreaming(false);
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
    activeTargetRef.current = null;
  }, []);

  // Keep live block index synchronized with editor updates for Discuss mode anchors.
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

  // Focus appropriate input on initial mount and mode switches.
  useEffect(() => {
    if (mode === "edit") {
      if (diffHunksRef.current.length === 0 || isFollowUpMode) {
        editInputRef.current?.focus();
      }
    } else {
      discussTextareaRef.current?.focus();
    }
  }, [isFollowUpMode, mode]);

  // Auto-scroll Discuss thread on new messages or streaming text.
  useEffect(() => {
    if (mode === "discuss") {
      discussEndRef.current?.scrollIntoView?.({ behavior: "smooth" });
    }
  }, [discussMessages.length, mode, streamingDiscussText]);

  // Reset transient state if notePath prop changes while mounted without key change.
  useEffect(() => {
    if (prevNotePathRef.current === notePath) {
      return;
    }
    prevNotePathRef.current = notePath;
    abortActiveStream();
    clearEditorDiff();
    isAcceptingRef.current = false;
    setIsAccepting(false);
    editConversationRef.current = [];
    lastEditTurnRef.current = null;
    streamStartDocRef.current = null;
    setHasRegenerableTurn(false);
    chatIdRef.current = restoredChatId || createChatId();
    setActiveTrigger(trigger);
    setEditScope(getInitialEditScope(editorRef.current, trigger));
    setHandoffBlockId(null);
    setEditPromptInput("");
    setStreamingText("");
    setReasoningText("");
    setIsFollowUpMode(false);
    setEditNotice(null);
    setDiscussInput("");
    setDiscussMessages(
      restoredMessages ? restoredMessages.map((m) => ({ ...m })) : [],
    );
    setStreamingDiscussText("");
    setStreamingDiscussReasoning("");
    setErrorMsg(null);
    setMode(initialMode);
  }, [
    abortActiveStream,
    clearEditorDiff,
    initialMode,
    notePath,
    restoredChatId,
    restoredMessages,
    trigger,
  ]);

  // React to manual document edits invalidating active ProseMirror diff decorations.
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
      activeTargetRef.current = null;
      editConversationRef.current = [];
      lastEditTurnRef.current = null;
      streamStartDocRef.current = null;
      setHasRegenerableTurn(false);
      setStreamingText("");
      setIsFollowUpMode(false);
      setEditNotice("文档已手动修改，AI 建议已重置");
    }
  }, [diffInvalidatedNonce]);

  // Abort active stream and clear decorations on unmount.
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      runIdRef.current += 1;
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
      activeTrigger.mode === "selection" &&
      activeTrigger.selectionText.trim().length > 0 &&
      activeTrigger.range.from < activeTrigger.range.to,
    [activeTrigger],
  );

  const canUseParagraphScope = useMemo(() => {
    if (hasSelection) {
      return false;
    }
    return hasNonEmptyBlockAtPos(editor, activeTrigger.range.from);
  }, [activeTrigger.range.from, editor, hasSelection]);

  const selectionCharCount = useMemo(
    () => activeTrigger.selectionText.replace(/\s+/g, "").length,
    [activeTrigger.selectionText],
  );

  const hasDiffReview = diffHunks.length > 0 && diffStats !== null;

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
    const panelWidth =
      mode === "discuss"
        ? Math.min(540, Math.max(320, winW - 24))
        : Math.min(500, Math.max(300, winW - 24));
    const estHeight =
      mode === "discuss"
        ? 440
        : hasDiffReview && !isFollowUpMode
          ? 148
          : 340;
    if (!anchorRect) {
      return {
        left: Math.max(12, Math.round((winW - panelWidth) / 2)),
        top:
          hasDiffReview && !isFollowUpMode
            ? Math.max(12, winH - estHeight - 24)
            : 104,
        width: panelWidth,
      };
    }
    const left = Math.min(
      Math.max(12, anchorRect.left),
      Math.max(12, winW - panelWidth - 12),
    );
    const preferredTop =
      hasDiffReview && !isFollowUpMode
        ? Math.max(12, winH - estHeight - 24)
        : anchorRect.bottom + 10;
    const top = Math.min(
      Math.max(12, preferredTop),
      Math.max(12, winH - estHeight - 12),
    );
    return { left, top, width: panelWidth };
  }, [anchorRect, hasDiffReview, isFollowUpMode, mode]);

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

  const applyDiffPreviewToEditor = useCallback(
    (
      ed: Editor,
      target: ResolvedEditTarget,
      rawProposed: string,
    ): "applied" | "unchanged" => {
      const cleaned = unwrapOuterMarkdownFence(rawProposed);
      const result = computeInNoteDiffHunks(ed, target, cleaned);
      if (result.unchanged || result.hunks.length === 0) {
        clearEditorDiff();
        setEditNotice("AI 未提出实质改动");
        return "unchanged";
      }
      diffHunksRef.current = result.hunks;
      setDiffHunks(result.hunks);
      setDiffStats({
        additions: result.additions,
        deletions: result.deletions,
      });
      setEditNotice(null);
      setAiDiffDecorations(ed, result.hunks, diffHandlersRef.current);
      return "applied";
    },
    [clearEditorDiff],
  );

  const handleClose = useCallback(() => {
    abortActiveStream();
    clearEditorDiff();
    onClose();
  }, [abortActiveStream, clearEditorDiff, onClose]);

  // Allow Escape to close the overlay even when focus moved to ProseMirror while inspecting diffs.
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

  const handleModeSwitch = useCallback(
    (nextMode: InNoteAiMode) => {
      if (isAcceptingRef.current || nextMode === mode) {
        return;
      }
      abortActiveStream();
      if (mode === "edit" && nextMode === "discuss") {
        clearEditorDiff();
        setStreamingText("");
        setReasoningText("");
        setIsFollowUpMode(false);
        setEditNotice(null);
      } else {
        setStreamingDiscussText("");
        setStreamingDiscussReasoning("");
      }
      setErrorMsg(null);
      setMode(nextMode);
    },
    [abortActiveStream, clearEditorDiff, mode],
  );

  const handleScopeChange = useCallback(
    (nextScope: InNoteEditScope) => {
      if (isStreamingRef.current || isAcceptingRef.current || nextScope === editScope) {
        return;
      }
      clearEditorDiff();
      editConversationRef.current = [];
      lastEditTurnRef.current = null;
      streamStartDocRef.current = null;
      setHasRegenerableTurn(false);
      setStreamingText("");
      setReasoningText("");
      setIsFollowUpMode(false);
      setEditNotice(null);
      setErrorMsg(null);
      setEditScope(nextScope);
    },
    [clearEditorDiff, editScope],
  );

  const runEditGeneration = async (
    instruction: string,
    options?: {
      followUp?: boolean;
      isPureInsertion?: boolean;
      overridePriorMessages?: LlmMessage[];
    },
  ) => {
    const cleanInstruction = instruction.trim();
    if (!cleanInstruction || isAcceptingRef.current) {
      return;
    }
    if (!effectiveProviderId) {
      setErrorMsg("尚未配置 AI 模型，请先前往设置添加模型配置。");
      return;
    }
    const ed = editorRef.current;
    if (!ed || ed.isDestroyed) {
      setErrorMsg("当前编辑器尚未就绪，无法应用修改预览。");
      return;
    }

    const followUp = Boolean(options?.followUp);
    const isPureInsertion = Boolean(options?.isPureInsertion);

    if (activeStreamIdRef.current) {
      void llmAbortStream(activeStreamIdRef.current);
      activeStreamIdRef.current = null;
    }

    let effectiveTrigger = activeTrigger;
    let effectiveScope = editScope;
    if (!followUp && isPureInsertion && effectiveScope !== "whole_note") {
      const insertPos = activeTrigger.range.to;
      effectiveTrigger = {
        selectionText: "",
        range: { from: insertPos, to: insertPos },
        mode: "slash",
      };
      effectiveScope = "cursor";
      setActiveTrigger(effectiveTrigger);
      setEditScope("cursor");
    }

    const target =
      followUp && activeTargetRef.current
        ? activeTargetRef.current
        : resolveEditTargetRange(ed, effectiveTrigger, effectiveScope);
    activeTargetRef.current = target;

    const streamStartDoc = ed.state.doc;
    streamStartDocRef.current = streamStartDoc;
    const currentRunId = ++runIdRef.current;
    const streamId = `in-note-edit-${Date.now()}-${++overlayStreamSeq}`;
    activeStreamIdRef.current = streamId;

    const hasConversation =
      options?.overridePriorMessages !== undefined
        ? options.overridePriorMessages.length > 0
        : followUp && editConversationRef.current.length > 0;
    const contextParts: string[] = [];
    if (notePath) {
      contextParts.push(`笔记路径：${notePath}`);
    }
    if (target.originalMarkdown.trim().length > 0) {
      const label =
        target.scope === "whole_note"
          ? "整篇笔记正文"
          : target.scope === "paragraph"
            ? "当前段落"
            : "选中内容";
      contextParts.push(`${label}：\n"""\n${target.originalMarkdown}\n"""`);
    } else if (noteContext?.trim()) {
      contextParts.push(`光标附近上下文：\n"""\n${noteContext.trim()}\n"""`);
    }

    const userContent = hasConversation
      ? cleanInstruction
      : contextParts.length > 0
        ? `${cleanInstruction}\n\n${contextParts.join("\n\n")}`
        : cleanInstruction;

    const priorMessages =
      options?.overridePriorMessages !== undefined
        ? [...options.overridePriorMessages]
        : hasConversation
          ? [...editConversationRef.current]
          : [];
    lastEditTurnRef.current = {
      instruction: cleanInstruction,
      followUp,
      priorMessages,
      isPureInsertion,
    };
    setHasRegenerableTurn(true);
    const nextMessages: LlmMessage[] = [
      ...priorMessages,
      { role: "user", content: userContent },
    ];
    editConversationRef.current = nextMessages;

    clearEditorDiff();
    activeTargetRef.current = target;
    setErrorMsg(null);
    setEditNotice(null);
    setStreamingText("");
    setReasoningText("");
    setIsFollowUpMode(false);
    isStreamingRef.current = true;
    setIsStreaming(true);

    const systemPrompt =
      target.originalMarkdown.trim().length === 0
        ? "你是 MyNotion 的笔记写作助手。请严格输出可直接插入笔记光标位置的 Markdown 正文，不要包含寒暄、解释或外层多余的代码块包裹。不要重复已有前缀文本。"
        : "你是 MyNotion 的笔记编辑助手。请直接输出修改后的完整目标 Markdown 正文（不含 YAML frontmatter，不含寒暄说明，也不要用外层 ```markdown 包裹全文），保留原有的 [[wikilink]] 与公式语法，以便系统精准生成文档内红绿 Diff 预览。";

    let accumulated = "";

    try {
      await llmStreamChat(
        {
          provider_id: effectiveProviderId,
          stream_id: streamId,
          system: systemPrompt,
          messages: nextMessages,
        },
        (event) => {
          if (runIdRef.current !== currentRunId) {
            return;
          }
          switch (event.type) {
            case "text_delta": {
              accumulated += event.text;
              setStreamingText(accumulated);
              break;
            }
            case "reasoning_delta": {
              setReasoningText((prev) => prev + event.text);
              break;
            }
            case "done": {
              activeStreamIdRef.current = null;
              isStreamingRef.current = false;
              setIsStreaming(false);

              const liveEd = editorRef.current;
              if (!liveEd || liveEd.isDestroyed) {
                return;
              }
              if (liveEd.state.doc !== streamStartDoc) {
                clearEditorDiff();
                setEditNotice("文档在生成期间发生修改，请重新生成");
                return;
              }
              if (accumulated.trim().length > 0) {
                editConversationRef.current = [
                  ...nextMessages,
                  { role: "assistant", content: accumulated },
                ];
                applyDiffPreviewToEditor(liveEd, target, accumulated);
              } else {
                editConversationRef.current = priorMessages;
                setEditNotice("AI 未返回有效修改内容");
              }
              break;
            }
            case "error": {
              activeStreamIdRef.current = null;
              isStreamingRef.current = false;
              setIsStreaming(false);
              if (accumulated.trim().length > 0) {
                editConversationRef.current = [
                  ...nextMessages,
                  { role: "assistant", content: accumulated },
                ];
              } else {
                editConversationRef.current = priorMessages;
              }
              setErrorMsg(event.message);
              break;
            }
            default:
              break;
          }
        },
      );
    } catch (err) {
      if (runIdRef.current === currentRunId) {
        activeStreamIdRef.current = null;
        isStreamingRef.current = false;
        setIsStreaming(false);
        editConversationRef.current = priorMessages;
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const runDiscussTurn = async (promptText: string) => {
    const cleanPrompt = promptText.trim();
    if (!cleanPrompt || isAcceptingRef.current) {
      return;
    }
    if (!effectiveProviderId) {
      setErrorMsg("尚未配置 AI 模型，请先前往设置添加模型配置。");
      return;
    }

    if (activeStreamIdRef.current) {
      void llmAbortStream(activeStreamIdRef.current);
      activeStreamIdRef.current = null;
    }

    const ed = editorRef.current;
    const liveBlocks =
      ed && !ed.isDestroyed ? indexEditorBlocks(ed) : indexedBlocks;
    setIndexedBlocks(liveBlocks);

    const focusBlockId = resolveFocusBlockId(ed, liveBlocks);
    const formattedOutline = formatIndexedBlocksForDiscuss(liveBlocks, {
      focusBlockId,
    });

    const userMsg: InNoteChatMessage = {
      id: createMessageId(),
      role: "user",
      text: cleanPrompt,
      createdAt: Date.now(),
    };
    const nextHistory = [...discussMessagesRef.current, userMsg];
    discussMessagesRef.current = nextHistory;
    setDiscussMessages(nextHistory);
    setDiscussInput("");
    setStreamingDiscussText("");
    setStreamingDiscussReasoning("");
    setErrorMsg(null);

    const llmHistory: LlmMessage[] = nextHistory.slice(0, -1).map((m) => ({
      role: m.role,
      content: m.text,
    }));
    const contextHeader = [
      notePath ? `笔记路径：${notePath}` : null,
      focusBlockId ? `当前光标所在段落：[${focusBlockId}]` : null,
      formattedOutline
        ? `当前笔记段落索引：\n${formattedOutline}`
        : noteContext?.trim()
          ? `笔记内容：\n${noteContext.trim()}`
          : "当前笔记暂无正文内容。",
    ]
      .filter(Boolean)
      .join("\n");

    llmHistory.push({
      role: "user",
      content: `${cleanPrompt}\n\n---\n${contextHeader}`,
    });

    const currentRunId = ++runIdRef.current;
    const streamId = `in-note-discuss-${Date.now()}-${++overlayStreamSeq}`;
    activeStreamIdRef.current = streamId;
    isStreamingRef.current = true;
    setIsStreaming(true);

    let accumulated = "";
    let accumulatedReasoning = "";

    const systemPrompt = [
      "你是 MyNotion 的笔记审阅与对话助手，当前处于【只读对话模式】。",
      "规则：",
      "1. 严格保持只读分析、诊断、问答与评审角色，不要输出整篇笔记的重写全文。",
      "2. 每次引用或指出笔记中的具体段落、问题、论点或待办出处时，必须使用精确锚点语法 [[#P<n>|简短定位说明]]（例如：[[#P2|第2段：缺少过渡]]），其中的 P<n> 必须严格对应上方提供的 [P1], [P2]... 编号。",
      "3. 回答精炼结构化，优先使用清晰的条目列举具体建议。",
    ].join("\n");

    try {
      await llmStreamChat(
        {
          provider_id: effectiveProviderId,
          stream_id: streamId,
          system: systemPrompt,
          messages: llmHistory,
        },
        (event) => {
          if (runIdRef.current !== currentRunId) {
            return;
          }
          switch (event.type) {
            case "text_delta": {
              accumulated += event.text;
              setStreamingDiscussText(accumulated);
              break;
            }
            case "reasoning_delta": {
              accumulatedReasoning += event.text;
              setStreamingDiscussReasoning(accumulatedReasoning);
              break;
            }
            case "done": {
              activeStreamIdRef.current = null;
              isStreamingRef.current = false;
              setIsStreaming(false);
              if (accumulated.trim().length > 0) {
                const assistantMsg: InNoteChatMessage = {
                  id: createMessageId(),
                  role: "assistant",
                  text: accumulated,
                  reasoning: accumulatedReasoning || undefined,
                  createdAt: Date.now(),
                };
                const updated = [...discussMessagesRef.current, assistantMsg];
                discussMessagesRef.current = updated;
                setDiscussMessages(updated);
                onSaveDiscussSession?.({
                  chatId: chatIdRef.current,
                  messages: updated,
                });
              }
              setStreamingDiscussText("");
              setStreamingDiscussReasoning("");
              break;
            }
            case "error": {
              activeStreamIdRef.current = null;
              isStreamingRef.current = false;
              setIsStreaming(false);
              if (accumulated.trim().length > 0) {
                const partialMsg: InNoteChatMessage = {
                  id: createMessageId(),
                  role: "assistant",
                  text: accumulated,
                  reasoning: accumulatedReasoning || undefined,
                  createdAt: Date.now(),
                };
                const updated = [...discussMessagesRef.current, partialMsg];
                discussMessagesRef.current = updated;
                setDiscussMessages(updated);
                onSaveDiscussSession?.({
                  chatId: chatIdRef.current,
                  messages: updated,
                });
              }
              setStreamingDiscussText("");
              setStreamingDiscussReasoning("");
              setErrorMsg(event.message);
              break;
            }
            default:
              break;
          }
        },
      );
    } catch (err) {
      if (runIdRef.current === currentRunId) {
        activeStreamIdRef.current = null;
        isStreamingRef.current = false;
        setIsStreaming(false);
        setStreamingDiscussText("");
        setStreamingDiscussReasoning("");
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleStopStream = () => {
    const sid = activeStreamIdRef.current;
    runIdRef.current += 1;
    activeStreamIdRef.current = null;
    isStreamingRef.current = false;
    setIsStreaming(false);
    if (sid) {
      void llmAbortStream(sid);
    }

    if (mode === "edit") {
      if (streamingText.trim().length > 0 && activeTargetRef.current) {
        const ed = editorRef.current;
        if (ed && !ed.isDestroyed) {
          if (streamStartDocRef.current && ed.state.doc !== streamStartDocRef.current) {
            clearEditorDiff();
            setEditNotice("文档在生成期间发生修改，请重新生成");
          } else {
            editConversationRef.current = [
              ...editConversationRef.current,
              { role: "assistant", content: streamingText },
            ];
            applyDiffPreviewToEditor(ed, activeTargetRef.current, streamingText);
          }
        }
      } else if (editConversationRef.current.at(-1)?.role === "user") {
        editConversationRef.current = editConversationRef.current.slice(0, -1);
      }
      return;
    }

    if (streamingDiscussText.trim().length > 0) {
      const partialMsg: InNoteChatMessage = {
        id: createMessageId(),
        role: "assistant",
        text: streamingDiscussText,
        reasoning: streamingDiscussReasoning || undefined,
        createdAt: Date.now(),
      };
      const updated = [...discussMessagesRef.current, partialMsg];
      discussMessagesRef.current = updated;
      setDiscussMessages(updated);
      onSaveDiscussSession?.({
        chatId: chatIdRef.current,
        messages: updated,
      });
    }
    setStreamingDiscussText("");
    setStreamingDiscussReasoning("");
  };

  const handleEditSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (isStreamingRef.current || isAcceptingRef.current) {
      return;
    }
    const text = editPromptInput.trim();
    if (!text) {
      return;
    }
    setEditPromptInput("");
    void runEditGeneration(text, {
      followUp: isFollowUpMode || editConversationRef.current.length > 0,
    });
  };

  const handleEditPresetClick = (preset: InNoteEditPreset) => {
    if (isStreamingRef.current || isAcceptingRef.current) {
      return;
    }
    setEditPromptInput("");
    editConversationRef.current = [];
    void runEditGeneration(preset.instruction, {
      followUp: false,
      isPureInsertion: preset.isPureInsertion,
    });
  };

  const handleRegenerate = () => {
    if (isStreamingRef.current || isAcceptingRef.current) {
      return;
    }
    const last = lastEditTurnRef.current;
    if (!last) {
      return;
    }
    void runEditGeneration(last.instruction, {
      followUp: last.followUp,
      isPureInsertion: last.isPureInsertion,
      overridePriorMessages: last.priorMessages,
    });
  };

  const handleStartFollowUp = () => {
    if (isStreamingRef.current || isAcceptingRef.current) {
      return;
    }
    setIsFollowUpMode(true);
    setEditPromptInput("");
    setTimeout(() => {
      editInputRef.current?.focus();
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

  const handleDiscussSubmit = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (isStreamingRef.current || isAcceptingRef.current) {
      return;
    }
    const text = discussInput.trim();
    if (!text) {
      return;
    }
    void runDiscussTurn(text);
  };

  const handleDiscussPresetClick = (preset: InNoteDiscussPreset) => {
    if (isStreamingRef.current || isAcceptingRef.current) {
      return;
    }
    void runDiscussTurn(preset.prompt);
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
      if (isAcceptingRef.current) {
        return;
      }
      abortActiveStream();
      const matched = blocksById.get(blockId);
      const snippet = matched?.snippet || label;
      const latestMessages = discussMessagesRef.current;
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
    [abortActiveStream, blocksById, onJumpToAnchor, onSaveDiscussSession],
  );

  const handleHandoffAnchorToEdit = useCallback(
    (blockId: string, label: string, messageText: string) => {
      if (isAcceptingRef.current) {
        return;
      }
      abortActiveStream();
      clearEditorDiff();

      const ed = editorRef.current;
      const matched = blocksById.get(blockId);
      const resolved =
        ed && !ed.isDestroyed
          ? resolveAnchorBlockPos(ed, blockId, matched?.snippet ?? label)
          : matched ?? null;

      if (ed && !ed.isDestroyed && resolved) {
        const doc = ed.state.doc;
        const docSize = doc.content.size;
        const node = doc.nodeAt(resolved.from);
        let selFrom = resolved.from;
        let selTo = resolved.to;
        let nextScope: InNoteEditScope = "selection";

        if (node && node.isTextblock) {
          selFrom = Math.min(resolved.from + 1, docSize);
          selTo = Math.max(selFrom, Math.min(resolved.to - 1, docSize));
          nextScope = node.type.name === "paragraph" ? "paragraph" : "selection";
        } else {
          try {
            const between = TextSelection.between(
              doc.resolve(Math.min(resolved.from + 1, docSize)),
              doc.resolve(Math.max(resolved.from + 1, Math.min(resolved.to - 1, docSize))),
            );
            selFrom = between.from;
            selTo = between.to;
          } catch {
            selFrom = resolved.from;
            selTo = resolved.to;
          }
          nextScope = "selection";
        }

        try {
          ed.chain()
            .setTextSelection({ from: selFrom, to: selTo })
            .scrollIntoView()
            .run();
        } catch {
          // Ignore selection errors in headless environments
        }

        const isParagraphNode = Boolean(node && node.type.name === "paragraph");
        if (isParagraphNode) {
          setActiveTrigger({
            selectionText: "",
            range: { from: selFrom, to: selFrom },
            mode: "slash",
          });
          setEditScope(
            hasNonEmptyBlockAtPos(ed, selFrom) ? "paragraph" : "cursor",
          );
        } else {
          const targetRange = node?.isTextblock
            ? { from: selFrom, to: selTo }
            : { from: resolved.from, to: resolved.to };
          const hasNonEmptyTarget =
            resolved.text.trim().length > 0 &&
            targetRange.from < targetRange.to;
          setActiveTrigger({
            selectionText: hasNonEmptyTarget ? resolved.text : "",
            range: targetRange,
            mode: hasNonEmptyTarget ? "selection" : "slash",
          });
          setEditScope(
            hasNonEmptyTarget
              ? nextScope
              : hasNonEmptyBlockAtPos(ed, targetRange.from)
                ? "paragraph"
                : "cursor",
          );
        }
        setHandoffBlockId(resolved.id);
      }

      editConversationRef.current = [];
      lastEditTurnRef.current = null;
      streamStartDocRef.current = null;
      setHasRegenerableTurn(false);
      setStreamingText("");
      setReasoningText("");
      setIsFollowUpMode(false);
      setEditNotice(null);
      setErrorMsg(null);
      setEditPromptInput(extractHandoffInstruction(blockId, label, messageText));
      setMode("edit");
      setTimeout(() => {
        editInputRef.current?.focus();
      }, 0);
    },
    [abortActiveStream, blocksById, clearEditorDiff],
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
                  disabled={isAccepting}
                  onClick={() => handleJumpAnchorClick(seg.blockId, seg.label)}
                  title={`跳转到 ${seg.blockId}`}
                  className="inline-flex items-center gap-1 px-2 py-0.5 transition-colors hover:bg-[var(--mn-accent)]/15 disabled:opacity-50"
                >
                  <MapPin className="h-3 w-3 shrink-0" strokeWidth={1.7} />
                  <span>{seg.label}</span>
                </button>
                <button
                  type="button"
                  disabled={isAccepting}
                  aria-label="在笔记模式中修改此段"
                  title="在笔记模式中修改此段"
                  data-anchor-block-id={seg.blockId}
                  onClick={() =>
                    handleHandoffAnchorToEdit(seg.blockId, seg.label, msgText)
                  }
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
      handleHandoffAnchorToEdit,
      handleJumpAnchorClick,
      isAccepting,
      knownBlockIds,
    ],
  );

  const editPresets =
    editScope === "whole_note"
      ? IN_NOTE_WHOLE_NOTE_PRESETS
      : IN_NOTE_EDIT_PRESETS;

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
      className="mynotion-in-note-ai-overlay mn-animate-pop z-50 overflow-hidden rounded-2xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] text-[var(--mn-text)] shadow-[var(--mn-shadow-lg)] backdrop-blur-md"
    >
      {/* Shared Header: Segmented Switcher + Provider Indicator + Close */}
      <div className="flex items-center justify-between gap-2 border-b border-[var(--mn-border)] px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles
            className="h-3.5 w-3.5 shrink-0 text-[var(--mn-accent)]"
            strokeWidth={1.7}
          />
          <div
            role="group"
            aria-label="AI 模式切换"
            className="inline-flex items-center rounded-lg border border-[var(--mn-border)] bg-[var(--mn-elevated)] p-0.5"
          >
            <button
              type="button"
              aria-pressed={mode === "edit"}
              disabled={isAccepting}
              onClick={() => handleModeSwitch("edit")}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                mode === "edit"
                  ? "bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)]"
                  : "text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
              }`}
            >
              <PenLine className="h-3 w-3" strokeWidth={1.7} />
              <span>笔记模式</span>
            </button>
            <button
              type="button"
              aria-pressed={mode === "discuss"}
              disabled={isAccepting}
              onClick={() => handleModeSwitch("discuss")}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                mode === "discuss"
                  ? "bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)]"
                  : "text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
              }`}
            >
              <MessageSquare className="h-3 w-3" strokeWidth={1.7} />
              <span>对话模式</span>
            </button>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={isAccepting}
            onClick={() => onOpenSettings?.()}
            title="打开模型设置"
            aria-label={
              activeProvider
                ? `当前模型：${activeProvider.model_id}`
                : "配置 AI 模型"
            }
            className="max-w-[140px] truncate rounded-md border border-[var(--mn-border)] bg-[var(--mn-surface)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {activeProvider ? activeProvider.model_id : "配置模型"}
          </button>
          <button
            type="button"
            aria-label="关闭笔记 AI"
            onClick={handleClose}
            className="rounded-lg p-1 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          >
            <X className="h-3.5 w-3.5" strokeWidth={1.6} />
          </button>
        </div>
      </div>

      {/* Error & Calm Status Banners */}
      {errorMsg && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 border-b border-red-500/20 bg-red-500/8 px-3.5 py-2 text-xs text-red-700 dark:text-red-300"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <AlertCircle
              className="h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400"
              strokeWidth={1.6}
            />
            <span className="truncate">{errorMsg}</span>
          </div>
          {onOpenSettings && !effectiveProviderId && (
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

      {mode === "edit" && editNotice && !errorMsg && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 border-b border-[var(--mn-border)] bg-[var(--mn-elevated)]/80 px-3.5 py-1.5 text-[11.5px] text-[var(--mn-text-secondary)]"
        >
          <span>{editNotice}</span>
          <button
            type="button"
            onClick={() => setEditNotice(null)}
            className="text-[11px] text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
          >
            知道了
          </button>
        </div>
      )}

      {/* Mode 1: 笔记模式 */}
      {mode === "edit" && (
        <>
          {/* Scope Selector Pills */}
          <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-[var(--mn-border)] bg-[var(--mn-elevated)]/55 px-3 py-1.5">
            <div className="flex flex-wrap items-center gap-1">
              {hasSelection ? (
                <button
                  type="button"
                  disabled={isStreaming || isAccepting}
                  aria-pressed={editScope === "selection"}
                  onClick={() => handleScopeChange("selection")}
                  className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                    editScope === "selection"
                      ? "bg-[var(--mn-accent-soft)] text-[var(--mn-accent)]"
                      : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                  }`}
                >
                  选中文本 ({selectionCharCount} 字)
                </button>
              ) : (
                <>
                  {canUseParagraphScope && (
                    <button
                      type="button"
                      disabled={isStreaming || isAccepting}
                      aria-pressed={editScope === "paragraph"}
                      onClick={() => handleScopeChange("paragraph")}
                      className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                        editScope === "paragraph"
                          ? "bg-[var(--mn-accent-soft)] text-[var(--mn-accent)]"
                          : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                      }`}
                    >
                      当前段落
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={isStreaming || isAccepting}
                    aria-pressed={editScope === "cursor"}
                    onClick={() => handleScopeChange("cursor")}
                    className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                      editScope === "cursor"
                        ? "bg-[var(--mn-accent-soft)] text-[var(--mn-accent)]"
                        : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                    }`}
                  >
                    光标处
                  </button>
                </>
              )}
              <button
                type="button"
                disabled={isStreaming || isAccepting}
                aria-pressed={editScope === "whole_note"}
                onClick={() => handleScopeChange("whole_note")}
                className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                  editScope === "whole_note"
                    ? "bg-[var(--mn-accent-soft)] text-[var(--mn-accent)]"
                    : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                }`}
              >
                整篇笔记
              </button>
            </div>
            {handoffBlockId && (
              <span className="rounded bg-[var(--mn-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--mn-muted)]">
                锚点 {handoffBlockId}
              </span>
            )}
          </div>

          {/* Streaming Live Indicator */}
          {isStreaming && (
            <div
              aria-label="AI 生成中"
              className="max-h-36 overflow-y-auto border-b border-[var(--mn-border)] bg-[var(--mn-accent-soft)] px-3.5 py-2 text-xs leading-relaxed text-[var(--mn-text)]"
            >
              <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-[var(--mn-accent)]">
                <Loader2 className="h-3 w-3 animate-spin" />
                <span>正在生成修改建议...</span>
              </div>
              {reasoningText && !streamingText && (
                <div className="mb-1 text-[11px] italic text-[var(--mn-muted)]">
                  正在构思...
                </div>
              )}
              {streamingText && (
                <div className="whitespace-pre-wrap break-words font-sans text-[11.5px] text-[var(--mn-text-secondary)]">
                  {streamingText}
                </div>
              )}
            </div>
          )}

          {/* Instruction Form (Hidden during diff review unless Follow-Up is requested) */}
          {(!hasDiffReview || isStreaming || isFollowUpMode) && (
            <form
              onSubmit={handleEditSubmit}
              className="flex items-center gap-1.5 border-b border-[var(--mn-border)] px-3 py-2"
            >
              <input
                ref={editInputRef}
                type="text"
                aria-label="笔记修改指令"
                placeholder={
                  isFollowUpMode
                    ? "继续向 AI 提出调整要求..."
                    : "告诉 AI 如何修改或写作..."
                }
                value={editPromptInput}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  isComposingRef.current = false;
                }}
                onChange={(e) => setEditPromptInput(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    isComposingRef.current ||
                    e.nativeEvent.isComposing ||
                    e.keyCode === 229
                  ) {
                    return;
                  }
                }}
                disabled={isStreaming || isAccepting}
                className="min-w-0 flex-1 bg-transparent px-1 py-1 text-xs text-[var(--mn-text)] placeholder:text-[var(--mn-muted)] focus:outline-none disabled:opacity-60"
              />
              {isStreaming ? (
                <button
                  type="button"
                  aria-label="停止生成"
                  onClick={handleStopStream}
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--mn-text)] px-2.5 py-1 text-[11px] font-medium text-[var(--mn-bg)] transition-opacity hover:opacity-85"
                >
                  <Square className="h-3 w-3 fill-current" />
                  <span>停止</span>
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={!editPromptInput.trim() || isAccepting}
                  aria-label="发送修改指令"
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--mn-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <CornerDownLeft className="h-3 w-3" strokeWidth={1.6} />
                  <span>生成</span>
                </button>
              )}
            </form>
          )}

          {/* Diff Review Bar OR Edit Presets Grid */}
          {!isStreaming && hasDiffReview ? (
            <div className="space-y-2 px-3 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <div className="flex items-center gap-2">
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
                <span className="text-[10.5px] text-[var(--mn-muted)]">
                  文中红绿高亮可逐段采纳或拒绝
                </span>
              </div>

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
          ) : (
            <div className="grid grid-cols-2 gap-1 p-2">
              {editPresets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  disabled={isStreaming || isAccepting}
                  title={preset.description}
                  onClick={() => handleEditPresetClick(preset)}
                  className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {renderEditPresetIcon(preset.id)}
                  <span className="truncate font-medium">{preset.label}</span>
                </button>
              ))}
            </div>
          )}
        </>
      )}

      {/* Mode 2: 对话模式 */}
      {mode === "discuss" && (
        <>
          {/* Read-Only Diagnostic Presets Strip */}
          <div className="flex flex-wrap gap-1 border-b border-[var(--mn-border)] bg-[var(--mn-elevated)]/55 px-3 py-2">
            {IN_NOTE_DISCUSS_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                disabled={isStreaming || isAccepting}
                title={preset.description}
                onClick={() => handleDiscussPresetClick(preset)}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-1 text-[11px] font-medium text-[var(--mn-text-secondary)] transition-colors hover:border-[var(--mn-border-strong)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {renderDiscussPresetIcon(preset.id)}
                <span>{preset.label}</span>
              </button>
            ))}
          </div>

          {/* Multi-turn Discuss Thread */}
          <div
            aria-label="笔记对话记录"
            className="max-h-64 space-y-2.5 overflow-y-auto px-3.5 py-3"
          >
            {discussMessages.length === 0 && !isStreaming ? (
              <div className="py-4 text-center text-[11.5px] leading-relaxed text-[var(--mn-muted)]">
                选择上方诊断视角或直接提问。AI 将基于实时段落索引进行只读分析，点击引用锚点即可跳转定位，也可一键转入笔记模式修改对应段落。
              </div>
            ) : (
              discussMessages.map((msg) => {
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
              })
            )}

            {isStreaming && (
              <div className="rounded-xl border border-[var(--mn-border)] bg-[var(--mn-surface)] px-3 py-2 shadow-[var(--mn-shadow-sm)]">
                <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-[var(--mn-accent)]">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  <span>正在分析笔记...</span>
                </div>
                {streamingDiscussReasoning && !streamingDiscussText && (
                  <div className="mb-1 text-[11px] italic text-[var(--mn-muted)]">
                    正在梳理段落...
                  </div>
                )}
                {streamingDiscussText &&
                  renderDiscussMessageContent(
                    streamingDiscussText,
                    "streaming-discuss",
                  )}
              </div>
            )}
            <div ref={discussEndRef} />
          </div>

          {/* Discuss Composer */}
          <form
            onSubmit={handleDiscussSubmit}
            className="flex items-end gap-1.5 border-t border-[var(--mn-border)] px-3 py-2"
          >
            <textarea
              ref={discussTextareaRef}
              rows={1}
              aria-label="向 AI 提问关于此笔记"
              placeholder="针对当前笔记提问（只读分析，不修改正文）..."
              value={discussInput}
              disabled={isStreaming || isAccepting}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                isComposingRef.current = false;
              }}
              onChange={(e) => setDiscussInput(e.target.value)}
              onKeyDown={(e) => {
                if (
                  isComposingRef.current ||
                  e.nativeEvent.isComposing ||
                  e.keyCode === 229
                ) {
                  return;
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  handleDiscussSubmit();
                }
              }}
              className="max-h-24 min-w-0 flex-1 resize-none bg-transparent px-1 py-1 text-xs leading-relaxed text-[var(--mn-text)] placeholder:text-[var(--mn-muted)] focus:outline-none disabled:opacity-60"
            />
            {isStreaming ? (
              <button
                type="button"
                aria-label="停止生成"
                onClick={handleStopStream}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--mn-text)] px-2.5 py-1 text-[11px] font-medium text-[var(--mn-bg)] transition-opacity hover:opacity-85"
              >
                <Square className="h-3 w-3 fill-current" />
                <span>停止</span>
              </button>
            ) : (
              <button
                type="submit"
                disabled={!discussInput.trim() || isAccepting}
                aria-label="发送对话"
                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--mn-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Send className="h-3 w-3" strokeWidth={1.6} />
                <span>发送</span>
              </button>
            )}
          </form>
        </>
      )}
    </div>
  );
}
