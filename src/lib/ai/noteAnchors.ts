import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { IndexedNoteBlock } from "./types";

export type ParsedDiscussSegment =
  | { type: "text"; text: string }
  | { type: "anchor"; blockId: string; label: string; snippet?: string };

const DEFAULT_MAX_DISCUSS_CHARS = 12000;
const SNIPPET_MAX_LEN = 48;

function extractInlineLeafText(leaf: PMNode): string {
  switch (leaf.type.name) {
    case "wikilink":
      return String(leaf.attrs?.alias || leaf.attrs?.target || "");
    case "mathInline":
      return String(leaf.attrs?.latex || "");
    case "hardBreak":
      return " ";
    case "image":
      return String(leaf.attrs?.alt || leaf.attrs?.title || "");
    default:
      return "";
  }
}

function extractBlockPlainText(node: PMNode): string {
  if (node.content.size > 0) {
    const inner = node.textBetween(0, node.content.size, "\n", extractInlineLeafText);
    if (inner.trim().length > 0) {
      return inner;
    }
  }

  switch (node.type.name) {
    case "mathBlock":
      return String(node.attrs?.latex ?? "");
    case "mermaidBlock":
      return String(node.attrs?.code ?? "");
    case "bookmark":
      return String(node.attrs?.title || node.attrs?.url || "");
    case "image":
      return String(node.attrs?.alt || node.attrs?.title || node.attrs?.src || "");
    case "video":
      return String(node.attrs?.title || node.attrs?.src || "");
    case "rawBlock":
      return String(node.attrs?.raw ?? "");
    case "databaseEmbed":
      return "[Database]";
    case "horizontalRule":
      return "---";
    default:
      return node.textContent ?? "";
  }
}

function normalizeSnippet(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= SNIPPET_MAX_LEN) {
    return collapsed;
  }
  return collapsed.slice(0, SNIPPET_MAX_LEN).trimEnd();
}

export function indexEditorBlocks(editor: Editor): IndexedNoteBlock[] {
  const blocks: IndexedNoteBlock[] = [];
  editor.state.doc.forEach((node, offset, index) => {
    const oneBased = index + 1;
    const text = extractBlockPlainText(node);
    blocks.push({
      id: `P${oneBased}`,
      index: oneBased,
      from: offset,
      to: offset + node.nodeSize,
      nodeType: node.type.name,
      text,
      snippet: normalizeSnippet(text),
    });
  });
  return blocks;
}

function formatBlockEntry(block: IndexedNoteBlock, maxTextLen?: number): string {
  const singleLine = block.text.replace(/\s+/g, " ").trim();
  if (singleLine.length === 0) {
    return `[${block.id}] (${block.nodeType}) (empty)`;
  }
  if (maxTextLen !== undefined && singleLine.length > maxTextLen) {
    const cut = Math.max(8, maxTextLen - 3);
    return `[${block.id}] (${block.nodeType}) ${singleLine.slice(0, cut).trimEnd()}...`;
  }
  return `[${block.id}] (${block.nodeType}) ${singleLine}`;
}

function clampLinesToMaxChars(lines: string[], maxChars: number): string {
  const joined = lines.join("\n");
  if (joined.length <= maxChars) {
    return joined;
  }
  return joined.slice(0, Math.max(0, maxChars - 3)).trimEnd() + "...";
}

export function formatIndexedBlocksForDiscuss(
  blocks: IndexedNoteBlock[],
  options?: { focusBlockId?: string; maxChars?: number },
): string {
  if (blocks.length === 0) {
    return "";
  }

  const maxChars = Math.max(200, options?.maxChars ?? DEFAULT_MAX_DISCUSS_CHARS);
  const fullLines = blocks.map((b) => formatBlockEntry(b));
  const fullText = fullLines.join("\n");
  if (fullText.length <= maxChars) {
    return fullText;
  }

  const focusId = options?.focusBlockId?.trim().toUpperCase();
  let focusArrayIdx = focusId
    ? blocks.findIndex((b) => b.id === focusId)
    : -1;
  if (focusArrayIdx === -1) {
    focusArrayIdx = 0;
  }

  const isProtected = (idx: number): boolean => {
    const block = blocks[idx];
    if (block.nodeType === "heading") {
      return true;
    }
    if (Math.abs(idx - focusArrayIdx) <= 3) {
      return true;
    }
    return false;
  };

  // Pass 1: Keep headings + focus neighborhood in full; truncate distant blocks.
  for (const previewLen of [140, 80, 48]) {
    const lines = blocks.map((b, idx) =>
      isProtected(idx) ? formatBlockEntry(b) : formatBlockEntry(b, previewLen),
    );
    const candidate = lines.join("\n");
    if (candidate.length <= maxChars) {
      return candidate;
    }
  }

  // Pass 2: Collapse runs of distant non-heading blocks into compact range markers
  // while keeping all headings and the focus neighborhood intact.
  const compacted: string[] = [];
  let omittedStart: string | null = null;
  let omittedEnd: string | null = null;

  const flushOmitted = () => {
    if (omittedStart && omittedEnd) {
      const marker =
        omittedStart === omittedEnd
          ? `[... ${omittedStart} omitted ...]`
          : `[... ${omittedStart}..${omittedEnd} omitted ...]`;
      compacted.push(marker);
    }
    omittedStart = null;
    omittedEnd = null;
  };

  for (let idx = 0; idx < blocks.length; idx += 1) {
    const block = blocks[idx];
    if (isProtected(idx)) {
      flushOmitted();
      compacted.push(
        block.nodeType === "heading"
          ? formatBlockEntry(block, 160)
          : formatBlockEntry(block, 600),
      );
    } else {
      if (!omittedStart) {
        omittedStart = block.id;
      }
      omittedEnd = block.id;
    }
  }
  flushOmitted();

  const compactedStr = compacted.join("\n");
  if (compactedStr.length <= maxChars) {
    return compactedStr;
  }

  // Pass 3: Tight budget fallback preserving headings and focus block first.
  const priorityLines: string[] = [];
  let runningLen = 0;
  for (let idx = 0; idx < blocks.length; idx += 1) {
    const block = blocks[idx];
    if (block.nodeType !== "heading" && idx !== focusArrayIdx) {
      continue;
    }
    const entry = formatBlockEntry(
      block,
      idx === focusArrayIdx ? 400 : 100,
    );
    const needed = entry.length + (priorityLines.length > 0 ? 1 : 0);
    if (runningLen + needed <= maxChars) {
      priorityLines.push(entry);
      runningLen += needed;
    }
  }

  if (priorityLines.length > 0) {
    return priorityLines.join("\n");
  }
  return clampLinesToMaxChars(compacted, maxChars);
}

function pushTextSegment(
  segments: ParsedDiscussSegment[],
  text: string,
): void {
  if (!text) {
    return;
  }
  const last = segments[segments.length - 1];
  if (last && last.type === "text") {
    last.text += text;
  } else {
    segments.push({ type: "text", text });
  }
}

export function parseDiscussAnchors(
  text: string,
  knownBlockIds: ReadonlySet<string>,
): ParsedDiscussSegment[] {
  if (!text) {
    return [];
  }

  const segments: ParsedDiscussSegment[] = [];
  const tokenRegex = /\[\[#([Pp]\d+)(?:\|([^\]]*))?\]\]|\[(P\d+)\](?!\()/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(text)) !== null) {
    const matchStart = match.index;
    const matchEnd = matchStart + match[0].length;
    if (matchStart > lastIndex) {
      pushTextSegment(segments, text.slice(lastIndex, matchStart));
    }

    const rawId = (match[1] ?? match[3] ?? "").toUpperCase();
    if (!knownBlockIds.has(rawId)) {
      pushTextSegment(segments, match[0]);
      lastIndex = matchEnd;
      continue;
    }

    const rawLabel = match[2]?.trim();
    let label = rawId;
    if (rawLabel && rawLabel.length > 0) {
      const alreadyPrefixed = new RegExp(
        `^${rawId}(?:\\s*[·:：\\-—]|\\s|$)`,
        "i",
      ).test(rawLabel);
      label = alreadyPrefixed ? rawLabel : `${rawId} · ${rawLabel}`;
    }

    segments.push({
      type: "anchor",
      blockId: rawId,
      label,
    });
    lastIndex = matchEnd;
  }

  if (lastIndex < text.length) {
    pushTextSegment(segments, text.slice(lastIndex));
  }

  return segments;
}

function normalizeMatchText(value: string | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

function snippetMatchesBlock(
  block: IndexedNoteBlock,
  cleanNeedle: string,
): boolean {
  if (!cleanNeedle) {
    return false;
  }
  const blockText = normalizeMatchText(block.text);
  const blockSnippet = normalizeMatchText(block.snippet);
  if (!blockText && !blockSnippet) {
    return false;
  }
  if (blockText.includes(cleanNeedle)) {
    return true;
  }
  if (blockSnippet.length >= 6 && cleanNeedle.includes(blockSnippet)) {
    return true;
  }
  if (cleanNeedle.length >= 16) {
    const prefix = cleanNeedle.slice(0, 16);
    if (blockText.startsWith(prefix) || blockText.includes(prefix)) {
      return true;
    }
  }
  return false;
}

export function resolveAnchorBlockPos(
  editor: Editor,
  blockId: string,
  fallbackSnippet?: string,
): IndexedNoteBlock | null {
  const blocks = indexEditorBlocks(editor);
  if (blocks.length === 0) {
    return null;
  }

  const normalizedId = blockId.trim().toUpperCase();
  const parsedIndexMatch = normalizedId.match(/^P(\d+)$/);
  const targetIdx = parsedIndexMatch ? Number.parseInt(parsedIndexMatch[1], 10) : 1;

  const exact = blocks.find((b) => b.id === normalizedId) ?? null;
  const cleanNeedle = normalizeMatchText(fallbackSnippet);

  if (!cleanNeedle) {
    return exact;
  }

  if (exact && snippetMatchesBlock(exact, cleanNeedle)) {
    return exact;
  }

  // Fallback search by snippet across all current blocks, preferring closest index.
  let bestMatch: IndexedNoteBlock | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of blocks) {
    if (!snippetMatchesBlock(candidate, cleanNeedle)) {
      continue;
    }
    const distance = Math.abs(candidate.index - targetIdx);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestMatch = candidate;
    }
  }

  if (bestMatch) {
    return bestMatch;
  }

  return exact;
}
