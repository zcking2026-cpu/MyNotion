import { useEffect, useLayoutEffect, useMemo, useRef } from "react";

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

export interface LineEndingEditHint {
  preStart?: number;
  preEnd?: number;
  inputType?: string | null;
  postSelectionStart?: number | null;
}

interface PreEditState {
  start: number | null;
  end: number | null;
  inputType: string | null;
}

function isForwardDeleteInputType(
  inputType: string | null | undefined,
): boolean {
  if (!inputType) {
    return false;
  }
  return (
    inputType.startsWith("deleteContentForward") ||
    inputType.startsWith("deleteWordForward") ||
    inputType.startsWith("deleteSoftLineForward") ||
    inputType.startsWith("deleteHardLineForward")
  );
}

function isBackwardDeleteInputType(
  inputType: string | null | undefined,
): boolean {
  if (!inputType) {
    return false;
  }
  return (
    inputType.startsWith("deleteContentBackward") ||
    inputType.startsWith("deleteWordBackward") ||
    inputType.startsWith("deleteSoftLineBackward") ||
    inputType.startsWith("deleteHardLineBackward")
  );
}

function isHistoryInputType(inputType: string | null | undefined): boolean {
  return inputType === "historyUndo" || inputType === "historyRedo";
}

function isValidOffset(
  value: number | null | undefined,
  max: number,
): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= max
  );
}

function readNativeInputType(event: Event): string | null {
  const rawType = (event as Partial<InputEvent>).inputType;
  return typeof rawType === "string" && rawType.length > 0 ? rawType : null;
}

function deriveKeyDownInputType(
  e: React.KeyboardEvent<HTMLTextAreaElement>,
): string | null {
  if (e.key === "Delete") {
    if (e.metaKey) {
      return "deleteHardLineForward";
    }
    if (e.ctrlKey || e.altKey) {
      return "deleteWordForward";
    }
    return "deleteContentForward";
  }
  if (e.key === "Backspace") {
    if (e.metaKey) {
      return "deleteHardLineBackward";
    }
    if (e.ctrlKey || e.altKey) {
      return "deleteWordBackward";
    }
    return "deleteContentBackward";
  }
  if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    return "insertLineBreak";
  }
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    const lowerKey = e.key.toLowerCase();
    if (lowerKey === "z") {
      return e.shiftKey ? "historyRedo" : "historyUndo";
    }
    if (lowerKey === "y" && !e.shiftKey) {
      return "historyRedo";
    }
    if (lowerKey === "x" && !e.shiftKey) {
      return "deleteByCut";
    }
    if (lowerKey === "v") {
      return "insertFromPaste";
    }
    return null;
  }
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
    return "insertText";
  }
  return null;
}

export function preserveLineEndings(
  next: string,
  prevRaw: string,
  hint?: LineEndingEditHint,
): string {
  const nextNorm = normalizeLineEndings(next);
  if (!prevRaw.includes("\r")) {
    return nextNorm;
  }
  const prevNorm = normalizeLineEndings(prevRaw);
  if (nextNorm === prevNorm) {
    return prevRaw;
  }

  const prevLen = prevNorm.length;
  const nextLen = nextNorm.length;
  const minLen = Math.min(prevLen, nextLen);

  let maxPrefix = 0;
  while (
    maxPrefix < minLen &&
    prevNorm.charCodeAt(maxPrefix) === nextNorm.charCodeAt(maxPrefix)
  ) {
    maxPrefix += 1;
  }

  let maxSuffix = 0;
  while (
    maxSuffix < minLen &&
    prevNorm.charCodeAt(prevLen - 1 - maxSuffix) ===
      nextNorm.charCodeAt(nextLen - 1 - maxSuffix)
  ) {
    maxSuffix += 1;
  }

  let prefixLen = maxPrefix;
  let suffixLen = Math.min(maxSuffix, minLen - maxPrefix);

  if (maxPrefix + maxSuffix > minLen && hint) {
    const minPrefix = minLen - maxSuffix;
    const preStart = isValidOffset(hint.preStart, prevLen)
      ? hint.preStart
      : null;
    const preEnd = isValidOffset(hint.preEnd, prevLen) ? hint.preEnd : null;
    const postStart = isValidOffset(hint.postSelectionStart, nextLen)
      ? hint.postSelectionStart
      : null;
    const inputType = hint.inputType ?? null;
    const usePreHint = !isHistoryInputType(inputType);

    let resolved = false;

    if (
      usePreHint &&
      preStart !== null &&
      preEnd !== null &&
      preEnd > preStart
    ) {
      const candPrefix = preStart;
      const candSuffix = prevLen - preEnd;
      if (
        candPrefix <= maxPrefix &&
        candSuffix <= maxSuffix &&
        candPrefix + candSuffix <= minLen
      ) {
        prefixLen = candPrefix;
        suffixLen = candSuffix;
        resolved = true;
      }
    }

    if (!resolved && nextLen < prevLen) {
      const deletedLen = prevLen - nextLen;
      let candPrefix: number | null = null;
      if (usePreHint && preStart !== null) {
        if (isForwardDeleteInputType(inputType)) {
          candPrefix = preStart;
        } else if (isBackwardDeleteInputType(inputType)) {
          candPrefix = preStart - deletedLen;
        }
      }
      if (
        candPrefix === null ||
        candPrefix < minPrefix ||
        candPrefix > maxPrefix
      ) {
        candPrefix =
          postStart !== null &&
          postStart >= minPrefix &&
          postStart <= maxPrefix
            ? postStart
            : null;
      }
      if (candPrefix !== null) {
        prefixLen = candPrefix;
        suffixLen = minLen - candPrefix;
        resolved = true;
      }
    }

    if (!resolved && nextLen > prevLen) {
      const insertedLen = nextLen - prevLen;
      let candPrefix: number | null = null;
      if (
        usePreHint &&
        preStart !== null &&
        preStart >= minPrefix &&
        preStart <= maxPrefix
      ) {
        candPrefix = preStart;
      } else if (postStart !== null) {
        const postCandidate = postStart - insertedLen;
        if (postCandidate >= minPrefix && postCandidate <= maxPrefix) {
          candPrefix = postCandidate;
        }
      }
      if (candPrefix !== null) {
        prefixLen = candPrefix;
        suffixLen = minLen - candPrefix;
      }
    }
  }

  const normToRaw = buildNormToRawOffsets(prevRaw);
  const rawPrefix = prevRaw.slice(0, normToRaw[prefixLen]);
  const rawSuffix = prevRaw.slice(normToRaw[prevLen - suffixLen]);
  const insertedNorm = nextNorm.slice(prefixLen, nextLen - suffixLen);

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
  const preEditRef = useRef<PreEditState>({
    start: null,
    end: null,
    inputType: null,
  });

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

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) {
      return;
    }
    const handleNativeBeforeInput = (event: Event) => {
      if (readOnly) {
        return;
      }
      const inputType = readNativeInputType(event);
      const start =
        typeof el.selectionStart === "number" ? el.selectionStart : null;
      const end = typeof el.selectionEnd === "number" ? el.selectionEnd : null;
      const prev = preEditRef.current;
      preEditRef.current = {
        start,
        end,
        inputType:
          inputType ??
          (prev.start === start && prev.end === end ? prev.inputType : null),
      };
    };
    el.addEventListener("beforeinput", handleNativeBeforeInput);
    return () => {
      el.removeEventListener("beforeinput", handleNativeBeforeInput);
    };
  }, [readOnly]);

  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current;
    const el = textareaRef.current;
    if (!pending || !el) {
      preEditRef.current.inputType = null;
      return;
    }
    pendingSelectionRef.current = null;
    try {
      el.setSelectionRange(pending.start, pending.end);
    } catch {
      // Ignore if element is detached or does not support selection range.
    }
  }, [value]);

  const syncSelection = (el: HTMLTextAreaElement) => {
    const start =
      typeof el.selectionStart === "number" ? el.selectionStart : null;
    const end = typeof el.selectionEnd === "number" ? el.selectionEnd : null;
    const prev = preEditRef.current;
    if (prev.start !== start || prev.end !== end) {
      preEditRef.current = { start, end, inputType: null };
    }
  };

  const capturePreEdit = (
    el: HTMLTextAreaElement,
    inputType: string | null,
  ) => {
    const start =
      typeof el.selectionStart === "number" ? el.selectionStart : null;
    const end = typeof el.selectionEnd === "number" ? el.selectionEnd : null;
    preEditRef.current = { start, end, inputType };
  };

  const emitRawChangeWithSelection = (
    nextRaw: string,
    nextStart: number,
    nextEnd: number,
  ) => {
    pendingSelectionRef.current = { start: nextStart, end: nextEnd };
    preEditRef.current = { start: nextStart, end: nextEnd, inputType: null };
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
      elNorm === normalizedValue
        ? value
        : preserveLineEndings(el.value, value, {
            postSelectionStart: el.selectionStart,
          });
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
        return;
      }
    }

    preEditRef.current = {
      start,
      end,
      inputType: deriveKeyDownInputType(e),
    };
  };

  const handleBeforeInput = (e: React.SyntheticEvent<HTMLTextAreaElement>) => {
    if (readOnly) {
      return;
    }
    const el = e.currentTarget;
    const inputType = readNativeInputType(e.nativeEvent);
    const start =
      typeof el.selectionStart === "number" ? el.selectionStart : null;
    const end = typeof el.selectionEnd === "number" ? el.selectionEnd : null;
    const prev = preEditRef.current;
    preEditRef.current = {
      start,
      end,
      inputType:
        inputType ??
        (prev.start === start && prev.end === end ? prev.inputType : null),
    };
  };

  const handleCut = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (readOnly) {
      return;
    }
    capturePreEdit(e.currentTarget, "deleteByCut");
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (readOnly) {
      return;
    }
    capturePreEdit(e.currentTarget, "insertFromPaste");
  };

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const el = e.target;
    const postSelectionStart =
      typeof el.selectionStart === "number" ? el.selectionStart : null;
    const postSelectionEnd =
      typeof el.selectionEnd === "number"
        ? el.selectionEnd
        : postSelectionStart;
    const pre = preEditRef.current;

    const nextRaw = preserveLineEndings(el.value, value, {
      preStart: pre.start ?? undefined,
      preEnd: pre.end ?? undefined,
      inputType: pre.inputType,
      postSelectionStart,
    });

    preEditRef.current = {
      start: postSelectionStart,
      end: postSelectionEnd,
      inputType: null,
    };

    onChange(nextRaw);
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
        onBeforeInput={handleBeforeInput}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onCut={handleCut}
        onPaste={handlePaste}
        onSelect={(e) => syncSelection(e.currentTarget)}
        onFocus={(e) => syncSelection(e.currentTarget)}
        onMouseUp={(e) => syncSelection(e.currentTarget)}
        onKeyUp={(e) => syncSelection(e.currentTarget)}
        onScroll={handleScroll}
        className="min-w-0 flex-1 resize-none overflow-auto whitespace-pre bg-[var(--mn-bg)] px-4 py-4 font-mono text-[13px] leading-[22px] text-[var(--mn-text)] placeholder:text-[var(--mn-muted)]/50 focus:outline-none"
      />
    </div>
  );
}

export default MarkdownSourceEditor;
