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

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n|\r/g, "\n");
}

function buildNormToRawOffsets(raw: string): number[] {
  const offsets: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    offsets.push(i);
    if (raw.charCodeAt(i) === 13 && raw.charCodeAt(i + 1) === 10) {
      i += 1;
    }
  }
  offsets.push(raw.length);
  return offsets;
}

interface RawLineSegment {
  text: string;
  eol: string;
  normStart: number;
  normEnd: number;
}

function splitPreservingEndings(raw: string): RawLineSegment[] {
  const segments: RawLineSegment[] = [];
  let rawStart = 0;
  let normPos = 0;
  let i = 0;

  while (i < raw.length) {
    const ch = raw.charCodeAt(i);
    if (ch === 13 || ch === 10) {
      const eolLen = ch === 13 && raw.charCodeAt(i + 1) === 10 ? 2 : 1;
      const text = raw.slice(rawStart, i);
      const eol = raw.slice(i, i + eolLen);
      segments.push({
        text,
        eol,
        normStart: normPos,
        normEnd: normPos + text.length,
      });
      normPos += text.length + 1;
      i += eolLen;
      rawStart = i;
    } else {
      i += 1;
    }
  }

  const tail = raw.slice(rawStart);
  segments.push({
    text: tail,
    eol: "",
    normStart: normPos,
    normEnd: normPos + tail.length,
  });

  return segments;
}

function detectDominantLineEnding(raw: string): "\r\n" | "\n" {
  let crlfCount = 0;
  let lfCount = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charCodeAt(i);
    if (ch === 13 && raw.charCodeAt(i + 1) === 10) {
      crlfCount += 1;
      i += 1;
    } else if (ch === 10) {
      lfCount += 1;
    }
  }
  return crlfCount > lfCount ? "\r\n" : "\n";
}

function findLastLineEnding(text: string): string | null {
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const ch = text.charCodeAt(i);
    if (ch === 10) {
      return i > 0 && text.charCodeAt(i - 1) === 13 ? "\r\n" : "\n";
    }
    if (ch === 13) {
      return "\r";
    }
  }
  return null;
}

function findFirstLineEnding(text: string): string | null {
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch === 13) {
      return text.charCodeAt(i + 1) === 10 ? "\r\n" : "\r";
    }
    if (ch === 10) {
      return "\n";
    }
  }
  return null;
}

function preserveLineEndings(next: string, prevRaw: string): string {
  const nextNorm = normalizeLineEndings(next);
  if (!prevRaw.includes("\r")) {
    return nextNorm;
  }
  const prevNorm = normalizeLineEndings(prevRaw);
  if (nextNorm === prevNorm) {
    return prevRaw;
  }

  let prefixLen = 0;
  const minLen = Math.min(prevNorm.length, nextNorm.length);
  while (
    prefixLen < minLen &&
    prevNorm.charCodeAt(prefixLen) === nextNorm.charCodeAt(prefixLen)
  ) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  const maxSuffix = minLen - prefixLen;
  while (
    suffixLen < maxSuffix &&
    prevNorm.charCodeAt(prevNorm.length - 1 - suffixLen) ===
      nextNorm.charCodeAt(nextNorm.length - 1 - suffixLen)
  ) {
    suffixLen += 1;
  }

  const normToRaw = buildNormToRawOffsets(prevRaw);
  const rawPrefix = prevRaw.slice(0, normToRaw[prefixLen]);
  const rawSuffix = prevRaw.slice(normToRaw[prevNorm.length - suffixLen]);
  const insertedNorm = nextNorm.slice(prefixLen, nextNorm.length - suffixLen);

  if (!insertedNorm.includes("\n")) {
    return `${rawPrefix}${insertedNorm}${rawSuffix}`;
  }

  const insertedEol =
    findLastLineEnding(rawPrefix) ??
    findFirstLineEnding(rawSuffix) ??
    detectDominantLineEnding(prevRaw);
  const insertedRaw = insertedNorm.replace(/\n/g, insertedEol);
  return `${rawPrefix}${insertedRaw}${rawSuffix}`;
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

  const normalizedValue = useMemo(() => normalizeLineEndings(value), [value]);

  const lineCount = useMemo(() => {
    if (!normalizedValue) {
      return 1;
    }
    return Math.max(1, normalizedValue.split("\n").length);
  }, [normalizedValue]);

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

  const emitRawChangeWithSelection = (
    nextRaw: string,
    nextStart: number,
    nextEnd: number,
  ) => {
    pendingSelectionRef.current = { start: nextStart, end: nextEnd };
    onChange(nextRaw);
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
    const elNorm = normalizeLineEndings(el.value);
    const baseRaw =
      elNorm === normalizedValue ? value : preserveLineEndings(el.value, value);
    const baseNorm = normalizeLineEndings(baseRaw);
    const start = Math.min(Math.max(0, el.selectionStart ?? 0), baseNorm.length);
    const end = Math.min(Math.max(start, el.selectionEnd ?? 0), baseNorm.length);

    if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();

      if (start === end && !e.shiftKey) {
        const offsets = buildNormToRawOffsets(baseRaw);
        const rawPos = offsets[start];
        const nextRaw = `${baseRaw.slice(0, rawPos)}  ${baseRaw.slice(rawPos)}`;
        emitRawChangeWithSelection(nextRaw, start + 2, start + 2);
        return;
      }

      const lineStart =
        start === 0 ? 0 : baseNorm.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
      const effectiveEnd =
        end > start && baseNorm[end - 1] === "\n" ? end - 1 : end;
      const segments = splitPreservingEndings(baseRaw);
      const firstLineIdx = segments.findIndex(
        (seg) => start >= seg.normStart && start <= seg.normEnd,
      );
      const lastLineIdx = segments.findIndex(
        (seg) => effectiveEnd >= seg.normStart && effectiveEnd <= seg.normEnd,
      );
      if (firstLineIdx === -1 || lastLineIdx === -1) {
        return;
      }

      if (!e.shiftKey) {
        for (let idx = firstLineIdx; idx <= lastLineIdx; idx += 1) {
          segments[idx].text = `  ${segments[idx].text}`;
        }
        const affectedCount = lastLineIdx - firstLineIdx + 1;
        const nextRaw = segments.map((seg) => `${seg.text}${seg.eol}`).join("");
        const nextStart = start === lineStart ? lineStart : start + 2;
        const nextEnd = end + 2 * affectedCount;
        emitRawChangeWithSelection(nextRaw, nextStart, nextEnd);
        return;
      }

      let firstRemoved = 0;
      let totalRemoved = 0;
      for (let idx = firstLineIdx; idx <= lastLineIdx; idx += 1) {
        const line = segments[idx].text;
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
        if (idx === firstLineIdx) {
          firstRemoved = removed;
        }
        totalRemoved += removed;
        segments[idx].text = updated;
      }

      if (totalRemoved === 0) {
        return;
      }

      const nextRaw = segments.map((seg) => `${seg.text}${seg.eol}`).join("");
      const nextStart = Math.max(lineStart, start - firstRemoved);
      const nextEnd = Math.max(nextStart, end - totalRemoved);
      emitRawChangeWithSelection(nextRaw, nextStart, nextEnd);
      return;
    }

    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const lowerKey = e.key.toLowerCase();
      const offsets = buildNormToRawOffsets(baseRaw);
      const rawStart = offsets[start];
      const rawEnd = offsets[end];
      const rawSelected = baseRaw.slice(rawStart, rawEnd);
      const selectedNormLen = end - start;

      if (lowerKey === "b" && !e.shiftKey) {
        e.preventDefault();
        const nextRaw = `${baseRaw.slice(0, rawStart)}**${rawSelected}**${baseRaw.slice(rawEnd)}`;
        emitRawChangeWithSelection(nextRaw, start + 2, end + 2);
        return;
      }

      if (lowerKey === "i" && !e.shiftKey) {
        e.preventDefault();
        const nextRaw = `${baseRaw.slice(0, rawStart)}*${rawSelected}*${baseRaw.slice(rawEnd)}`;
        emitRawChangeWithSelection(nextRaw, start + 1, end + 1);
        return;
      }

      if (lowerKey === "e" && !e.shiftKey) {
        e.preventDefault();
        const nextRaw = `${baseRaw.slice(0, rawStart)}\`${rawSelected}\`${baseRaw.slice(rawEnd)}`;
        emitRawChangeWithSelection(nextRaw, start + 1, end + 1);
        return;
      }

      if (lowerKey === "k" && e.shiftKey) {
        e.preventDefault();
        const nextRaw = `${baseRaw.slice(0, rawStart)}[${rawSelected}](url)${baseRaw.slice(rawEnd)}`;
        if (selectedNormLen > 0) {
          const urlStart = start + selectedNormLen + 3;
          emitRawChangeWithSelection(nextRaw, urlStart, urlStart + 3);
        } else {
          emitRawChangeWithSelection(nextRaw, start + 1, start + 1);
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
        value={normalizedValue}
        onChange={(e) => onChange(preserveLineEndings(e.target.value, value))}
        onKeyDown={handleKeyDown}
        onScroll={handleScroll}
        className="min-w-0 flex-1 resize-none overflow-auto whitespace-pre bg-[var(--mn-bg)] px-4 py-4 font-mono text-[13px] leading-[22px] text-[var(--mn-text)] placeholder:text-[var(--mn-muted)]/50 focus:outline-none"
      />
    </div>
  );
}

export default MarkdownSourceEditor;
