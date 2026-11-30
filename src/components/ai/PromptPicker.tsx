import { AlertCircle, Loader2, Plug, Send, Sparkles, X } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import type { McpPromptItem } from "../../lib/ai/types";
import type { McpGetPromptResult } from "../../lib/tauri";
import { formatMcpPromptMessages } from "../../stores/mcpStore";

export function formatMcpPromptResult(result: McpGetPromptResult): string {
  return formatMcpPromptMessages(result);
}

export function buildPromptPickerItems(
  prompts: McpPromptItem[],
  query: string,
): McpPromptItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return prompts.slice(0, 12);
  }
  return prompts
    .filter(
      (p) =>
        p.name.toLowerCase().includes(needle) ||
        p.serverName.toLowerCase().includes(needle) ||
        (p.description ?? "").toLowerCase().includes(needle),
    )
    .slice(0, 12);
}

export interface PromptPickerProps {
  open: boolean;
  query: string;
  items: McpPromptItem[];
  selectedIndex: number;
  onSelectedIndexChange: (idx: number) => void;
  onSelect: (prompt: McpPromptItem) => void;
  placement?: "above" | "below";
}

export function PromptPicker({
  open,
  query,
  items,
  selectedIndex,
  onSelectedIndexChange,
  onSelect,
  placement = "above",
}: PromptPickerProps) {
  const safeIndex = useMemo(
    () => (items.length === 0 ? 0 : Math.min(selectedIndex, items.length - 1)),
    [items.length, selectedIndex],
  );

  if (!open) {
    return null;
  }

  return (
    <div
      role="listbox"
      aria-label="MCP prompt picker"
      className={`absolute left-0 right-0 z-30 max-h-56 overflow-y-auto rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-1.5 text-xs shadow-[var(--mn-shadow-lg)] backdrop-blur-md ${
        placement === "below" ? "top-full mt-2" : "bottom-full mb-2"
      }`}
    >
      <div className="flex items-center justify-between px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--mn-muted)]">
        <span>MCP Prompts (/)</span>
        {query && <span className="truncate font-normal">/{query}</span>}
      </div>

      {items.length === 0 ? (
        <div className="px-2.5 py-3 text-center text-[11px] text-[var(--mn-muted)]">
          No MCP prompts available. Connect an MCP server in Settings to expose
          slash prompts.
        </div>
      ) : (
        <div className="space-y-0.5">
          {items.map((item, idx) => {
            const selected = idx === safeIndex;
            const argCount = item.arguments?.length ?? 0;
            return (
              <button
                key={`${item.serverId}:${item.name}`}
                type="button"
                role="option"
                aria-selected={selected}
                onMouseEnter={() => onSelectedIndexChange(idx)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onSelect(item)}
                className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                  selected
                    ? "bg-[var(--mn-active)] text-[var(--mn-text)]"
                    : "text-[var(--mn-text)] hover:bg-[var(--mn-hover)]"
                }`}
              >
                <Plug
                  className="h-3.5 w-3.5 shrink-0 text-[var(--mn-accent)]"
                  strokeWidth={1.6}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">
                    /{item.name}
                  </span>
                  <span className="block truncate text-[10px] text-[var(--mn-muted)]">
                    {item.serverName}
                    {item.description ? ` · ${item.description}` : ""}
                  </span>
                </span>
                {argCount > 0 && (
                  <span className="shrink-0 rounded-md bg-[var(--mn-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--mn-muted)]">
                    {argCount} {argCount === 1 ? "arg" : "args"}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export interface PromptArgumentModalProps {
  prompt: McpPromptItem | null;
  isSubmitting?: boolean;
  error?: string | null;
  onCancel: () => void;
  onSubmit: (
    args: Record<string, string>,
    sendImmediately: boolean,
  ) => void | Promise<void>;
  placement?: "above" | "below";
}

export function PromptArgumentModal({
  prompt,
  isSubmitting = false,
  error = null,
  onCancel,
  onSubmit,
  placement = "above",
}: PromptArgumentModalProps) {
  const baseId = useId();
  const [values, setValues] = useState<Record<string, string>>({});
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (!prompt) {
      setValues({});
      setValidationError(null);
      return;
    }
    const init: Record<string, string> = {};
    for (const arg of prompt.arguments ?? []) {
      init[arg.name] = "";
    }
    setValues(init);
    setValidationError(null);
  }, [prompt]);

  useEffect(() => {
    if (!prompt) {
      return;
    }
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [onCancel, prompt]);

  if (!prompt) {
    return null;
  }

  const args = prompt.arguments ?? [];

  const submitValues = async (sendImmediately: boolean) => {
    for (const arg of args) {
      if (arg.required && !(values[arg.name] ?? "").trim()) {
        setValidationError(`Argument '${arg.name}' is required.`);
        return;
      }
    }
    setValidationError(null);
    await onSubmit(values, sendImmediately);
  };

  const displayError = validationError ?? error;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="MCP prompt arguments"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onCancel();
        }
      }}
      className={`absolute left-0 right-0 z-40 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-3 text-xs shadow-[var(--mn-shadow-lg)] backdrop-blur-md ${
        placement === "below" ? "top-full mt-2" : "bottom-full mb-2"
      }`}
    >
      <div className="mb-2 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 font-semibold text-[var(--mn-text)]">
            <Sparkles
              className="h-3.5 w-3.5 shrink-0 text-[var(--mn-accent)]"
              strokeWidth={1.6}
            />
            <span className="truncate font-mono">/{prompt.name}</span>
            <span className="rounded-md bg-[var(--mn-elevated)] px-1.5 py-0.5 text-[10px] font-normal text-[var(--mn-muted)]">
              {prompt.serverName}
            </span>
          </div>
          {prompt.description && (
            <p className="mt-0.5 text-[11px] text-[var(--mn-muted)]">
              {prompt.description}
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={onCancel}
          aria-label="Cancel prompt arguments"
          className="rounded-md p-0.5 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
        >
          <X className="h-3.5 w-3.5" strokeWidth={1.6} />
        </button>
      </div>

      {displayError && (
        <div
          role="alert"
          className="mb-2 flex items-center gap-1.5 rounded-lg border border-red-500/20 bg-red-500/8 px-2.5 py-1.5 text-[11px] text-red-700 dark:text-red-300"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400" strokeWidth={1.6} />
          <span>{displayError}</span>
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submitValues(false);
        }}
        className="space-y-2"
      >
        <div className="max-h-48 space-y-2 overflow-y-auto pr-0.5">
          {args.map((arg, idx) => {
            const inputId = `${baseId}-arg-${idx}`;
            return (
              <div key={arg.name} className="space-y-0.5">
                <label
                  htmlFor={inputId}
                  className="flex items-center gap-1 text-[11px] font-medium text-[var(--mn-text)]"
                >
                  <span>{arg.name}</span>
                  {arg.required && (
                    <span className="text-[#d70015] dark:text-[#ff453a]">*</span>
                  )}
                </label>
                {arg.description && (
                  <p className="text-[10px] text-[var(--mn-muted)]">
                    {arg.description}
                  </p>
                )}
                <input
                  id={inputId}
                  type="text"
                  autoFocus={idx === 0}
                  value={values[arg.name] ?? ""}
                  onChange={(e) => {
                    setValues((prev) => ({
                      ...prev,
                      [arg.name]: e.target.value,
                    }));
                    setValidationError(null);
                  }}
                  placeholder={arg.description ?? `Enter ${arg.name}`}
                  className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1 text-xs text-[var(--mn-text)] placeholder:text-[var(--mn-muted)] focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
                />
              </div>
            );
          })}
        </div>

        <div className="flex items-center justify-end gap-1.5 pt-1">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1 text-[11px] text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={isSubmitting}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--mn-text)] transition-colors hover:bg-[var(--mn-hover)] disabled:opacity-50"
          >
            {isSubmitting && <Loader2 className="h-3 w-3 animate-spin" />}
            <span>Insert Prompt</span>
          </button>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={() => void submitValues(true)}
            className="inline-flex items-center gap-1 rounded-lg bg-[var(--mn-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            <Send className="h-3 w-3" strokeWidth={1.6} />
            <span>Insert &amp; Send</span>
          </button>
        </div>
      </form>
    </div>
  );
}
