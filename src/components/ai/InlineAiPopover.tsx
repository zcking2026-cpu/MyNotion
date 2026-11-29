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
  const cls = "h-3.5 w-3.5 text-purple-600 dark:text-purple-400";
  switch (id) {
    case "write_draft":
      return <PenLine className={cls} />;
    case "continue":
      return <Wand2 className={cls} />;
    case "rewrite":
      return <RefreshCw className={cls} />;
    case "summarize":
      return <FileText className={cls} />;
    case "translate":
      return <Languages className={cls} />;
    case "explain_or_code":
      return <Code2 className={cls} />;
  }
}

export interface InlineAiPopoverProps {
  trigger: InlineAiTrigger;
  onAccept: (text: string, mode: InlineAiAcceptMode) => void;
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
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isFollowUpMode, setIsFollowUpMode] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const conversationRef = useRef<LlmMessage[]>([]);
  const previewTextRef = useRef("");
  const activeStreamIdRef = useRef<string | null>(null);
  const runIdRef = useRef(0);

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
    setPromptInput("");
    setPreviewText("");
    setReasoningText("");
    setIsStreaming(false);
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
    return () => {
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
    setIsFollowUpMode(true);
    setPromptInput("");
    setTimeout(() => {
      inputRef.current?.focus();
    }, 0);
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
      className="mynotion-inline-ai-popover z-50 rounded-xl border border-stone-200 bg-white shadow-2xl dark:border-stone-700 dark:bg-stone-900"
    >
      <div className="flex items-center justify-between border-b border-stone-100 px-3 py-2 dark:border-stone-800">
        <div className="flex items-center gap-1.5 text-xs font-medium text-purple-700 dark:text-purple-300">
          <Sparkles className="h-3.5 w-3.5" />
          <span>Ask AI</span>
          {activeProvider && (
            <span className="ml-1 rounded bg-stone-100 px-1.5 py-0.5 text-[10px] font-normal text-stone-600 dark:bg-stone-800 dark:text-stone-300">
              {activeProvider.model_id}
            </span>
          )}
        </div>
        <button
          type="button"
          aria-label="Close Inline AI"
          onClick={handleDiscard}
          className="rounded p-1 text-stone-400 hover:bg-stone-100 hover:text-stone-700 dark:hover:bg-stone-800 dark:hover:text-stone-200"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {trigger.selectionText.trim() && (
        <div className="border-b border-stone-100 bg-stone-50/70 px-3 py-1.5 text-[11px] text-stone-500 dark:border-stone-800 dark:bg-stone-950/40 dark:text-stone-400">
          <span className="font-medium text-stone-600 dark:text-stone-300">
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
          className="max-h-56 overflow-y-auto border-b border-stone-100 bg-purple-50/30 px-3 py-2.5 text-xs leading-relaxed text-stone-800 dark:border-stone-800 dark:bg-purple-950/20 dark:text-stone-100"
        >
          {isStreaming && (
            <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-purple-700 dark:text-purple-300">
              <Loader2 className="h-3 w-3 animate-spin" />
              <span>Generating...</span>
            </div>
          )}
          {reasoningText && !hasPreview && (
            <div className="mb-1 text-[11px] italic text-stone-400">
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
          className="flex items-center justify-between gap-2 border-b border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-200"
        >
          <div className="flex items-center gap-1.5">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>{errorMsg}</span>
          </div>
          {onOpenSettings && !effectiveProviderId && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="shrink-0 rounded bg-red-700 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-red-800"
            >
              AI Settings
            </button>
          )}
        </div>
      )}

      <form
        onSubmit={handleSubmit}
        className="flex items-center gap-1.5 border-b border-stone-100 px-2.5 py-2 dark:border-stone-800"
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
          className="min-w-0 flex-1 bg-transparent px-1 py-1 text-xs text-stone-900 placeholder:text-stone-400 focus:outline-none disabled:opacity-60 dark:text-stone-100"
        />
        {isStreaming ? (
          <button
            type="button"
            aria-label="Stop generating"
            onClick={handleStop}
            className="inline-flex items-center gap-1 rounded-md bg-stone-900 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-stone-800 dark:bg-stone-100 dark:text-stone-900"
          >
            <Square className="h-3 w-3 fill-current" />
            <span>Stop</span>
          </button>
        ) : (
          <button
            type="submit"
            disabled={!promptInput.trim()}
            aria-label="Send instruction"
            className="inline-flex items-center gap-1 rounded-md bg-purple-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-purple-700 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <CornerDownLeft className="h-3 w-3" />
            <span>Run</span>
          </button>
        )}
      </form>

      {!isStreaming && hasPreview ? (
        <div className="flex flex-wrap items-center justify-between gap-1.5 px-2.5 py-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => onAccept(previewText, "replace")}
              className="inline-flex items-center gap-1 rounded-md bg-purple-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-purple-700"
            >
              <Check className="h-3.5 w-3.5" />
              <span>{primaryAcceptLabel}</span>
            </button>
            <button
              type="button"
              onClick={() => onAccept(previewText, "insert_below")}
              className="inline-flex items-center gap-1 rounded-md border border-stone-200 px-2.5 py-1 text-xs font-medium text-stone-700 hover:bg-stone-50 dark:border-stone-700 dark:text-stone-200 dark:hover:bg-stone-800"
            >
              <span>Insert Below</span>
            </button>
            <button
              type="button"
              onClick={handleStartFollowUp}
              className="inline-flex items-center gap-1 rounded-md border border-stone-200 px-2.5 py-1 text-xs text-stone-700 hover:bg-stone-50 dark:border-stone-700 dark:text-stone-200 dark:hover:bg-stone-800"
            >
              <MessageSquarePlus className="h-3.5 w-3.5" />
              <span>Follow Up</span>
            </button>
          </div>
          <button
            type="button"
            onClick={handleDiscard}
            className="rounded-md px-2 py-1 text-xs text-stone-500 hover:bg-stone-100 hover:text-stone-800 dark:text-stone-400 dark:hover:bg-stone-800"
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
              className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-stone-700 transition-colors hover:bg-stone-100 disabled:opacity-50 dark:text-stone-200 dark:hover:bg-stone-800"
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
