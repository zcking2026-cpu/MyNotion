import {
  AlertCircle,
  Check,
  Code2,
  CornerDownLeft,
  FileText,
  Languages,
  Loader2,
  MessageSquarePlus,
  PenLine,
  RefreshCw,
  Sparkles,
  Square,
  Wand2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  InlineAiAcceptMode,
  InlineAiPreset,
  InlineAiPresetId,
} from "../../lib/ai/types";
import {
  llmAbortStream,
  llmStreamChat,
  type LlmMessage,
} from "../../lib/tauri";
import { useAiStore } from "../../stores/aiStore";
import type { InlineAiTrigger } from "../editor/types";

export const INLINE_AI_PRESETS: InlineAiPreset[] = [
  {
    id: "write_draft",
    label: "Write draft",
    description: "Draft a clear new section or passage",
    instruction:
      "Write a well-structured Markdown draft matching the context and topic of this note.",
  },
  {
    id: "continue",
    label: "Continue",
    description: "Continue writing naturally from the cursor",
    instruction:
      "Continue writing seamlessly from the existing text, matching its tone and formatting.",
  },
  {
    id: "rewrite",
    label: "Rewrite",
    description: "Improve clarity, flow, and phrasing",
    instruction:
      "Rewrite the selected text to improve clarity, flow, and conciseness while preserving meaning.",
  },
  {
    id: "summarize",
    label: "Summarize",
    description: "Distill key points concisely",
    instruction:
      "Summarize the provided text into clear, concise key takeaways in Markdown.",
  },
  {
    id: "translate",
    label: "Translate",
    description: "Translate between English and Chinese (or target language)",
    instruction:
      "Translate the provided text cleanly (if Chinese translate to natural English; otherwise translate to natural Simplified Chinese) preserving Markdown formatting.",
  },
  {
    id: "explain_or_code",
    label: "Explain/Generate Code",
    description: "Explain code or generate a clean code snippet",
    instruction:
      "If code or a technical concept is selected, explain it clearly with examples; otherwise generate clean, idiomatic fenced Markdown code.",
  },
];

let inlineStreamSequence = 0;

function renderPresetIcon(id: InlineAiPresetId) {
  const cls = "h-3.5 w-3.5 text-[var(--mn-accent)]";
  const sw = 1.6;
  switch (id) {
    case "write_draft":
      return <PenLine className={cls} strokeWidth={sw} />;
    case "continue":
      return <Wand2 className={cls} strokeWidth={sw} />;
    case "rewrite":
      return <RefreshCw className={cls} strokeWidth={sw} />;
    case "summarize":
      return <FileText className={cls} strokeWidth={sw} />;
    case "translate":
      return <Languages className={cls} strokeWidth={sw} />;
    case "explain_or_code":
      return <Code2 className={cls} strokeWidth={sw} />;
  }
}

export interface InlineAiPopoverProps {
  trigger: InlineAiTrigger;
  onAccept: (text: string, mode: InlineAiAcceptMode) => Promise<void> | void;
  onClose: () => void;
  notePath?: string;
  noteContext?: string;
  anchorRect?: { left: number; top: number; bottom: number } | null;
  onOpenSettings?: () => void;
}

export function InlineAiPopover({
  trigger,
  onAccept,
  onClose,
  notePath,
  noteContext,
  anchorRect,
  onOpenSettings,
}: InlineAiPopoverProps) {
  const providers = useAiStore((s) => s.providers);
  const activeProviderId = useAiStore((s) => s.activeProviderId);
  const loadProviders = useAiStore((s) => s.loadProviders);

  const [promptInput, setPromptInput] = useState("");
  const [previewText, setPreviewText] = useState("");
  const [reasoningText, setReasoningText] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);
  const [isAccepting, setIsAccepting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isFollowUpMode, setIsFollowUpMode] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const conversationRef = useRef<LlmMessage[]>([]);
  const previewTextRef = useRef("");
  const activeStreamIdRef = useRef<string | null>(null);
  const runIdRef = useRef(0);
  const isAcceptingRef = useRef(false);
  const isMountedRef = useRef(true);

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

  // Hydrate LLM providers on mount only if none are loaded or selected yet.
  useEffect(() => {
    if (!activeProviderId && providers.length === 0) {
      void loadProviders();
    }
  }, [activeProviderId, loadProviders, providers.length]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Reset transient state if the trigger target changes.
  useEffect(() => {
    runIdRef.current += 1;
    if (activeStreamIdRef.current) {
      void llmAbortStream(activeStreamIdRef.current);
      activeStreamIdRef.current = null;
    }
    conversationRef.current = [];
    previewTextRef.current = "";
    isAcceptingRef.current = false;
    setPromptInput("");
    setPreviewText("");
    setReasoningText("");
    setIsStreaming(false);
    setIsAccepting(false);
    setErrorMsg(null);
    setIsFollowUpMode(false);
  }, [
    notePath,
    trigger.mode,
    trigger.range.from,
    trigger.range.to,
    trigger.selectionText,
  ]);

  // Abort any in-flight SSE stream if the popover unmounts.
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      runIdRef.current += 1;
      if (activeStreamIdRef.current) {
        void llmAbortStream(activeStreamIdRef.current);
        activeStreamIdRef.current = null;
      }
    };
  }, []);

  const coords = useMemo(() => {
    const winW = typeof window !== "undefined" ? window.innerWidth : 1024;
    const winH = typeof window !== "undefined" ? window.innerHeight : 768;
    const popoverWidth = Math.min(480, Math.max(300, winW - 24));
    if (!anchorRect) {
      return {
        left: Math.max(12, Math.round((winW - popoverWidth) / 2)),
        top: 112,
        width: popoverWidth,
      };
    }
    const left = Math.min(
      Math.max(12, anchorRect.left),
      Math.max(12, winW - popoverWidth - 12),
    );
    const top = Math.min(
      Math.max(12, anchorRect.bottom + 8),
      Math.max(12, winH - 360),
    );
    return { left, top, width: popoverWidth };
  }, [anchorRect]);

  const handleStop = () => {
    runIdRef.current += 1;
    const sid = activeStreamIdRef.current;
    activeStreamIdRef.current = null;
    if (sid) {
      void llmAbortStream(sid);
    }
    const currentPreview = previewTextRef.current;
    if (currentPreview.trim() && conversationRef.current.at(-1)?.role === "user") {
      conversationRef.current = [
        ...conversationRef.current,
        { role: "assistant", content: currentPreview },
      ];
    } else if (conversationRef.current.at(-1)?.role === "user") {
      conversationRef.current = conversationRef.current.slice(0, -1);
    }
    setIsStreaming(false);
  };

  const handleDiscard = () => {
    handleStop();
    onClose();
  };

  const runGeneration = async (instruction: string, followUp: boolean) => {
    const cleanInstruction = instruction.trim();
    if (!cleanInstruction) {
      return;
    }
    if (!effectiveProviderId) {
      setErrorMsg("No AI provider is configured. Open Settings → AI Models to add one.");
      return;
    }

    if (activeStreamIdRef.current) {
      void llmAbortStream(activeStreamIdRef.current);
      activeStreamIdRef.current = null;
    }

    const currentRunId = ++runIdRef.current;
    const streamId = `inline-ai-${Date.now()}-${++inlineStreamSequence}`;
    activeStreamIdRef.current = streamId;

    const contextPieces: string[] = [];
    if (notePath) {
      contextPieces.push(`Note path: ${notePath}`);
    }
    if (trigger.selectionText.trim()) {
      contextPieces.push(`Selected text:\n"""\n${trigger.selectionText}\n"""`);
    } else if (noteContext?.trim()) {
      contextPieces.push(`Surrounding note context:\n"""\n${noteContext.trim()}\n"""`);
    }

    const hasConversation = followUp && conversationRef.current.length > 0;
    const userContent = hasConversation
      ? cleanInstruction
      : contextPieces.length > 0
        ? `${cleanInstruction}\n\n${contextPieces.join("\n\n")}`
        : cleanInstruction;

    const priorMessages = hasConversation ? [...conversationRef.current] : [];
    if (
      hasConversation &&
      previewText.trim() &&
      priorMessages.at(-1)?.role !== "assistant"
    ) {
      priorMessages.push({
        role: "assistant",
        content: previewText,
      });
    }

    const nextMessages: LlmMessage[] = [
      ...priorMessages,
      { role: "user", content: userContent },
    ];
    conversationRef.current = nextMessages;

    setErrorMsg(null);
    previewTextRef.current = "";
    setPreviewText("");
    setReasoningText("");
    setIsStreaming(true);
    setIsFollowUpMode(false);

    let accumulated = "";

    try {
      await llmStreamChat(
        {
          provider_id: effectiveProviderId,
          stream_id: streamId,
          system:
            "You are MyNotion's inline Markdown writing assistant. Output only the Markdown text ready to insert or replace in the user's note without conversational filler or outer markdown code fences unless the user asked for code.",
          messages: nextMessages,
        },
        (event) => {
          if (runIdRef.current !== currentRunId) {
            return;
          }
          switch (event.type) {
            case "text_delta": {
              accumulated += event.text;
              previewTextRef.current = accumulated;
              setPreviewText(accumulated);
              break;
            }
            case "reasoning_delta": {
              setReasoningText((prev) => prev + event.text);
              break;
            }
            case "done": {
              activeStreamIdRef.current = null;
              setIsStreaming(false);
              if (accumulated) {
                conversationRef.current = [
                  ...nextMessages,
                  { role: "assistant", content: accumulated },
                ];
              } else {
                conversationRef.current = priorMessages;
              }
              break;
            }
            case "error": {
              activeStreamIdRef.current = null;
              setIsStreaming(false);
              if (accumulated) {
                conversationRef.current = [
                  ...nextMessages,
                  { role: "assistant", content: accumulated },
                ];
              } else {
                conversationRef.current = priorMessages;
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
        setIsStreaming(false);
        conversationRef.current = priorMessages;
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (isStreaming) {
      return;
    }
    const text = promptInput.trim();
    if (!text) {
      return;
    }
    setPromptInput("");
    void runGeneration(text, isFollowUpMode || conversationRef.current.length > 0);
  };

  const handlePresetClick = (preset: InlineAiPreset) => {
    if (isStreaming) {
      return;
    }
    setPromptInput("");
    conversationRef.current = [];
    void runGeneration(preset.instruction, false);
  };

  const handleStartFollowUp = () => {
    if (isAcceptingRef.current) {
      return;
    }
    setIsFollowUpMode(true);
    setPromptInput("");
    setTimeout(() => {
      inputRef.current?.focus();
    }, 0);
  };

  const handleAccept = async (mode: InlineAiAcceptMode) => {
    if (isAcceptingRef.current || isStreaming) {
      return;
    }
    const capturedRunId = runIdRef.current;
    isAcceptingRef.current = true;
    setIsAccepting(true);
    try {
      await onAccept(previewText, mode);
    } finally {
      if (isMountedRef.current && runIdRef.current === capturedRunId) {
        isAcceptingRef.current = false;
        setIsAccepting(false);
      }
    }
  };

  const hasPreview = previewText.trim().length > 0;
  const primaryAcceptLabel =
    trigger.mode === "selection" || trigger.range.from < trigger.range.to
      ? "Replace"
      : "Insert";

  return (
    <div
      role="dialog"
      aria-label="Inline AI assistant"
      style={{
        position: "fixed",
        left: coords.left,
        top: coords.top,
        width: coords.width,
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          handleDiscard();
        }
      }}
      className="mynotion-inline-ai-popover mn-animate-pop z-50 overflow-hidden rounded-2xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] text-[var(--mn-text)] shadow-[var(--mn-shadow-lg)] backdrop-blur-md"
    >
      <div className="flex items-center justify-between border-b border-[var(--mn-border)] px-3.5 py-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--mn-accent)]">
          <Sparkles className="h-3.5 w-3.5" strokeWidth={1.6} />
          <span>Ask AI</span>
          {activeProvider && (
            <span className="ml-1 rounded-md bg-[var(--mn-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--mn-muted)]">
              {activeProvider.model_id}
            </span>
          )}
        </div>
        <button
          type="button"
          aria-label="Close Inline AI"
          onClick={handleDiscard}
          className="rounded-lg p-1 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
        >
          <X className="h-3.5 w-3.5" strokeWidth={1.6} />
        </button>
      </div>

      {trigger.selectionText.trim() && (
        <div className="border-b border-[var(--mn-border)] bg-[var(--mn-elevated)]/65 px-3.5 py-1.5 text-[11px] text-[var(--mn-muted)]">
          <span className="font-medium text-[var(--mn-text-secondary)]">
            Selection:
          </span>{" "}
          <span className="line-clamp-1">
            {trigger.selectionText.replace(/\s+/g, " ").trim()}
          </span>
        </div>
      )}

      {(isStreaming || hasPreview || reasoningText) && (
        <div
          aria-label="AI preview"
          className="max-h-56 overflow-y-auto border-b border-[var(--mn-border)] bg-[var(--mn-accent-soft)] px-3.5 py-2.5 text-xs leading-relaxed text-[var(--mn-text)]"
        >
          {isStreaming && (
            <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-[var(--mn-accent)]">
              <Loader2 className="h-3 w-3 animate-spin" />
              <span>Generating...</span>
            </div>
          )}
          {reasoningText && !hasPreview && (
            <div className="mb-1 text-[11px] italic text-[var(--mn-muted)]">
              Thinking...
            </div>
          )}
          <div className="whitespace-pre-wrap break-words font-sans">
            {previewText}
          </div>
        </div>
      )}

      {errorMsg && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 border-b border-red-500/20 bg-red-500/8 px-3.5 py-2 text-xs text-red-700 dark:text-red-300"
        >
          <div className="flex items-center gap-1.5">
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400" strokeWidth={1.6} />
            <span>{errorMsg}</span>
          </div>
          {onOpenSettings && !effectiveProviderId && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="shrink-0 rounded-lg bg-[#d70015] px-2.5 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-90 dark:bg-[#ff453a]"
            >
              AI Settings
            </button>
          )}
        </div>
      )}

      <form
        onSubmit={handleSubmit}
        className="flex items-center gap-1.5 border-b border-[var(--mn-border)] px-3 py-2"
      >
        <input
          ref={inputRef}
          type="text"
          aria-label="AI instruction"
          placeholder={
            isFollowUpMode
              ? "Ask a follow-up refinement..."
              : "Tell AI what to write or edit..."
          }
          value={promptInput}
          onChange={(e) => setPromptInput(e.target.value)}
          disabled={isStreaming}
          className="min-w-0 flex-1 bg-transparent px-1 py-1 text-xs text-[var(--mn-text)] placeholder:text-[var(--mn-muted)] focus:outline-none disabled:opacity-60"
        />
        {isStreaming ? (
          <button
            type="button"
            aria-label="Stop generating"
            onClick={handleStop}
            className="inline-flex items-center gap-1 rounded-lg bg-[var(--mn-text)] px-2.5 py-1 text-[11px] font-medium text-[var(--mn-bg)] transition-opacity hover:opacity-85"
          >
            <Square className="h-3 w-3 fill-current" />
            <span>Stop</span>
          </button>
        ) : (
          <button
            type="submit"
            disabled={!promptInput.trim()}
            aria-label="Send instruction"
            className="inline-flex items-center gap-1 rounded-lg bg-[var(--mn-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <CornerDownLeft className="h-3 w-3" strokeWidth={1.6} />
            <span>Run</span>
          </button>
        )}
      </form>

      {!isStreaming && hasPreview ? (
        <div className="flex flex-wrap items-center justify-between gap-1.5 px-3 py-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={isAccepting}
              onClick={() => void handleAccept("replace")}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--mn-accent)] px-2.5 py-1 text-xs font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isAccepting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="h-3.5 w-3.5" strokeWidth={1.8} />
              )}
              <span>{primaryAcceptLabel}</span>
            </button>
            <button
              type="button"
              disabled={isAccepting}
              onClick={() => void handleAccept("insert_below")}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1 text-xs font-medium text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span>Insert Below</span>
            </button>
            <button
              type="button"
              disabled={isAccepting}
              onClick={handleStartFollowUp}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1 text-xs text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <MessageSquarePlus className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span>Follow Up</span>
            </button>
          </div>
          <button
            type="button"
            onClick={handleDiscard}
            className="rounded-lg px-2 py-1 text-xs text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          >
            Discard
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-1 p-2">
          {INLINE_AI_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              disabled={isStreaming}
              title={preset.description}
              onClick={() => handlePresetClick(preset)}
              className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] disabled:opacity-50"
            >
              {renderPresetIcon(preset.id)}
              <span className="truncate font-medium">{preset.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
