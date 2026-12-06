import { useLayoutEffect, useMemo, useRef } from "react";

export interface MarkdownSourceEditorProps {
  value: string;
  onChange: (nextRaw: string) => void;
  readOnly?: boolean;
  onScrollRatioChange?: (ratio: number) => void;
  placeholder?: string;
  className?: string;
  ariaLabel?: string;
}

function preserveLineEndings(next: string, current: string): string {
  if (current.includes("\r\n") && !/(?:^|[^\r])\n/.test(current)) {
    return next.replace(/\r?\n/g, "\r\n");
  }
  return next;
}

/**
 * Editorial monospace raw Markdown source editor with synchronized line-number
 * gutter, CRLF/BOM preservation, and IDE-style Tab / formatting shortcuts.
 */
export function MarkdownSourceEditor({
  value,
  onChange,
  readOnly = false,
  onScrollRatioChange,
  placeholder = "Write Markdown...",
  className = "",
  ariaLabel = "Markdown source editor",
}: MarkdownSourceEditorProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const pendingSelectionRef = useRef<{ start: number; end: number } | null>(null);

  const lineCount = useMemo(() => {
    if (!value) {
      return 1;
    }
    return Math.max(1, value.split(/\r\n|\r|\n/).length);
  }, [value]);

  const lineNumbers = useMemo(
    () => Array.from({ length: lineCount }, (_, idx) => idx + 1),
    [lineCount],
  );

  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current;
    const el = textareaRef.current;
    if (!pending || !el) {
      return;
    }
    pendingSelectionRef.current = null;
    try {
      el.setSelectionRange(pending.start, pending.end);
    } catch {
      // Ignore if element is detached or does not support selection range.
    }
  }, [value]);

  const emitChangeWithSelection = (
    rawNext: string,
    nextStart: number,
    nextEnd: number,
  ) => {
    pendingSelectionRef.current = { start: nextStart, end: nextEnd };
    onChange(preserveLineEndings(rawNext, value));
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      readOnly ||
      e.nativeEvent.isComposing ||
      e.keyCode === 229 ||
      e.key === "Process"
    ) {
      return;
    }

    const el = e.currentTarget;
    const raw = el.value;
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;

    if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();

      if (start === end && !e.shiftKey) {
        const next = `${raw.slice(0, start)}  ${raw.slice(end)}`;
        emitChangeWithSelection(next, start + 2, start + 2);
        return;
      }

      const lineStart =
        start === 0 ? 0 : raw.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
      const effectiveEnd = end > start && raw[end - 1] === "\n" ? end - 1 : end;
      const rawLineEnd = raw.indexOf("\n", effectiveEnd);
      const blockEnd = rawLineEnd === -1 ? raw.length : rawLineEnd;
      const block = raw.slice(lineStart, blockEnd);
      const lines = block.split("\n");

      if (!e.shiftKey) {
        const indented = lines.map((line) => `  ${line}`).join("\n");
        const next = `${raw.slice(0, lineStart)}${indented}${raw.slice(blockEnd)}`;
        const nextStart = start === lineStart ? lineStart : start + 2;
        const nextEnd = end + 2 * lines.length;
        emitChangeWithSelection(next, nextStart, nextEnd);
        return;
      }

      let firstRemoved = 0;
      let totalRemoved = 0;
      const unindented = lines
        .map((line, idx) => {
          let removed = 0;
          let updated = line;
          if (line.startsWith("\t")) {
            removed = 1;
            updated = line.slice(1);
          } else if (line.startsWith("  ")) {
            removed = 2;
            updated = line.slice(2);
          } else if (line.startsWith(" ")) {
            removed = 1;
            updated = line.slice(1);
          }
          if (idx === 0) {
            firstRemoved = removed;
          }
          totalRemoved += removed;
          return updated;
        })
        .join("\n");

      if (totalRemoved === 0) {
        return;
      }

      const next = `${raw.slice(0, lineStart)}${unindented}${raw.slice(blockEnd)}`;
      const nextStart = Math.max(lineStart, start - firstRemoved);
      const nextEnd = Math.max(nextStart, end - totalRemoved);
      emitChangeWithSelection(next, nextStart, nextEnd);
      return;
    }

    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const lowerKey = e.key.toLowerCase();
      const selected = raw.slice(start, end);

      if (lowerKey === "b" && !e.shiftKey) {
        e.preventDefault();
        const next = `${raw.slice(0, start)}**${selected}**${raw.slice(end)}`;
        emitChangeWithSelection(next, start + 2, end + 2);
        return;
      }

      if (lowerKey === "i" && !e.shiftKey) {
        e.preventDefault();
        const next = `${raw.slice(0, start)}*${selected}*${raw.slice(end)}`;
        emitChangeWithSelection(next, start + 1, end + 1);
        return;
      }

      if (lowerKey === "e" && !e.shiftKey) {
        e.preventDefault();
        const next = `${raw.slice(0, start)}\`${selected}\`${raw.slice(end)}`;
        emitChangeWithSelection(next, start + 1, end + 1);
        return;
      }

      if (lowerKey === "k" && e.shiftKey) {
        e.preventDefault();
        const next = `${raw.slice(0, start)}[${selected}](url)${raw.slice(end)}`;
        if (selected.length > 0) {
          const urlStart = start + selected.length + 3;
          emitChangeWithSelection(next, urlStart, urlStart + 3);
        } else {
          emitChangeWithSelection(next, start + 1, start + 1);
        }
      }
    }
  };

  const handleScroll = (e: React.UIEvent<HTMLTextAreaElement>) => {
    const target = e.currentTarget;
    if (gutterRef.current) {
      gutterRef.current.scrollTop = target.scrollTop;
    }
    const maxScroll = Math.max(1, target.scrollHeight - target.clientHeight);
    const ratio = Math.min(1, Math.max(0, target.scrollTop / maxScroll));
    onScrollRatioChange?.(ratio);
  };

  return (
    <div
      className={`flex h-full min-h-[360px] w-full overflow-hidden rounded-xl border border-[var(--mn-border)] bg-[var(--mn-bg)] text-[var(--mn-text)] ${className}`}
    >
      <div
        ref={gutterRef}
        data-testid="markdown-source-gutter"
        aria-hidden="true"
        className="w-12 shrink-0 overflow-hidden border-r border-[var(--mn-border)] bg-[var(--mn-bg)] py-4 pr-2.5 pl-2 text-right font-mono text-[12px] leading-[22px] text-[var(--mn-muted)] select-none"
      >
        {lineNumbers.map((lineNum) => (
          <div key={lineNum} className="leading-[22px] tabular-nums">
            {lineNum}
          </div>
        ))}
      </div>

      <textarea
        ref={textareaRef}
        aria-label={ariaLabel}
        spellCheck={false}
        wrap="off"
        readOnly={readOnly}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(preserveLineEndings(e.target.value, value))}
        onKeyDown={handleKeyDown}
        onScroll={handleScroll}
        className="min-w-0 flex-1 resize-none overflow-auto whitespace-pre bg-[var(--mn-bg)] px-4 py-4 font-mono text-[13px] leading-[22px] text-[var(--mn-text)] placeholder:text-[var(--mn-muted)]/50 focus:outline-none"
      />
    </div>
  );
}

export default MarkdownSourceEditor;
