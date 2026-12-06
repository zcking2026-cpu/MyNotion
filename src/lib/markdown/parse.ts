import { isMap, parseDocument } from "yaml";
import { parseFrontmatter } from "./frontmatter";
import type {
  CalloutVariant,
  ColumnNode,
  HeadingLevel,
  JSONContent,
  ParsedDocument,
  TableTextAlign,
  TiptapMark,
} from "./types";

const CALLOUT_VARIANTS = new Set<CalloutVariant>([
  "info",
  "tip",
  "warning",
  "danger",
  "note",
]);

const INLINE_HTML_TAGS = new Set([
  "u",
  "mark",
  "strong",
  "b",
  "em",
  "i",
  "s",
  "del",
  "code",
  "a",
  "sup",
  "sub",
]);

const VOID_HTML_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const ALLOWED_IMG_ATTRS = new Set(["src", "alt", "title", "width"]);
const ALLOWED_VIDEO_ATTRS = new Set(["src", "width", "title", "controls"]);
const ASCII_PUNCT_RE = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/;

function isAlphaNum(ch: string | undefined): boolean {
  if (!ch) {
    return false;
  }
  return /^[\p{L}\p{N}]$/u.test(ch);
}

function isWhitespace(ch: string | undefined): boolean {
  if (!ch) {
    return false;
  }
  return /\s/.test(ch);
}

function detectOpeningFence(
  line: string,
): { char: "`" | "~"; length: number; info: string } | null {
  const match = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
  if (!match) {
    return null;
  }
  const fence = match[1];
  const char = fence[0] as "`" | "~";
  const info = match[2];
  if (char === "`" && info.includes("`")) {
    return null;
  }
  return { char, length: fence.length, info };
}

function isClosingFence(line: string, char: "`" | "~", minLength: number): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith(char.repeat(minLength))) {
    return false;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== char) {
      return false;
    }
  }
  return true;
}

function parseCodeFenceInfo(rawInfo: string): {
  language: string | null;
  title: string | null;
} {
  const trimmed = rawInfo.trim();
  if (!trimmed) {
    return { language: null, title: null };
  }

  let title: string | null = null;
  let remaining = trimmed;

  const titleMatch = trimmed.match(
    /(?:^|\s+)title\s*=\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s]+))(?:\s+|$)/,
  );
  if (titleMatch) {
    const rawTitle = titleMatch[1] ?? titleMatch[2] ?? titleMatch[3] ?? null;
    title =
      rawTitle !== null
        ? rawTitle.replace(/\\(["'\\])/g, "$1")
        : null;
    remaining = (
      trimmed.slice(0, titleMatch.index ?? 0) +
      " " +
      trimmed.slice((titleMatch.index ?? 0) + titleMatch[0].length)
    ).trim();
  }

  const firstToken = remaining.split(/\s+/)[0] ?? "";
  const language = firstToken.length > 0 ? firstToken : null;
  return { language, title };
}

function asNullableString(val: unknown): string | null {
  if (typeof val === "string") {
    return val;
  }
  if (typeof val === "number" || typeof val === "boolean") {
    return String(val);
  }
  return null;
}

function decodeBasicHtmlAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function tryParseStandaloneImgTag(line: string): JSONContent | null {
  const trimmed = line.trim();
  const match = trimmed.match(/^<img\b([\s\S]*?)\/?>$/i);
  if (!match) {
    return null;
  }
  const attrStr = match[1];
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:][\w:.-]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let consumedLength = 0;
  let m: RegExpExecArray | null;

  while ((m = attrRe.exec(attrStr)) !== null) {
    const gap = attrStr.slice(consumedLength, m.index);
    if (gap.trim() !== "") {
      return null;
    }
    consumedLength = m.index + m[0].length;
    const name = m[1].toLowerCase();
    if (!ALLOWED_IMG_ATTRS.has(name)) {
      return null;
    }
    const rawVal = m[2] ?? m[3] ?? m[4] ?? "";
    attrs[name] = decodeBasicHtmlAttr(rawVal);
  }

  if (attrStr.slice(consumedLength).trim() !== "") {
    return null;
  }
  if (!attrs.src) {
    return null;
  }

  let width: number | null = null;
  if (attrs.width !== undefined) {
    const widthMatch = attrs.width.trim().match(/^(\d+)(?:px)?$/i);
    if (!widthMatch) {
      return null;
    }
    width = Number.parseInt(widthMatch[1], 10);
  }

  return {
    type: "image",
    attrs: {
      src: attrs.src,
      alt: attrs.alt !== undefined && attrs.alt.length > 0 ? attrs.alt : null,
      title: attrs.title !== undefined && attrs.title.length > 0 ? attrs.title : null,
      width,
    },
  };
}

function tryParseStandaloneVideoTag(line: string): JSONContent | null {
  const trimmed = line.trim();
  const match = trimmed.match(/^<video\b([\s\S]*?)(?:\/>|>\s*<\/video>)$/i);
  if (!match) {
    return null;
  }
  const attrStr = match[1];
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:][\w:.-]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let consumedLength = 0;
  let m: RegExpExecArray | null;

  while ((m = attrRe.exec(attrStr)) !== null) {
    const gap = attrStr.slice(consumedLength, m.index);
    if (gap.trim() !== "") {
      return null;
    }
    consumedLength = m.index + m[0].length;
    const name = m[1].toLowerCase();
    if (!ALLOWED_VIDEO_ATTRS.has(name)) {
      return null;
    }
    const rawVal = m[2] ?? m[3] ?? m[4] ?? "";
    attrs[name] = decodeBasicHtmlAttr(rawVal);
  }

  if (attrStr.slice(consumedLength).trim() !== "") {
    return null;
  }
  if (!attrs.src) {
    return null;
  }

  let width: number | null = null;
  if (attrs.width !== undefined) {
    const widthMatch = attrs.width.trim().match(/^(\d+)(?:px)?$/i);
    if (!widthMatch) {
      return null;
    }
    const parsedWidth = Number.parseInt(widthMatch[1], 10);
    if (!Number.isFinite(parsedWidth) || parsedWidth <= 0) {
      return null;
    }
    width = parsedWidth;
  }

  return {
    type: "video",
    attrs: {
      src: attrs.src,
      width,
      title: attrs.title !== undefined && attrs.title.length > 0 ? attrs.title : null,
    },
  };
}

function parseStandaloneVideoBlock(
  lines: string[],
  startIdx: number,
): { node: JSONContent; nextIdx: number } | null {
  const single = tryParseStandaloneVideoTag(lines[startIdx]);
  if (single) {
    return { node: single, nextIdx: startIdx + 1 };
  }
  const firstTrimmed = lines[startIdx].trim();
  if (!/^<video\b[^>]*>$/i.test(firstTrimmed)) {
    return null;
  }
  for (let j = startIdx + 1; j < lines.length; j += 1) {
    const lineTrimmed = lines[j].trim();
    if (lineTrimmed === "") {
      continue;
    }
    if (/^<\/video>$/i.test(lineTrimmed)) {
      const node = tryParseStandaloneVideoTag(`${firstTrimmed}</video>`);
      if (node) {
        return { node, nextIdx: j + 1 };
      }
      return null;
    }
    return null;
  }
  return null;
}

function tryParseStandaloneMarkdownImage(line: string): JSONContent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("![")) {
    return null;
  }

  let i = 2;
  let bracketDepth = 1;
  while (i < trimmed.length && bracketDepth > 0) {
    if (trimmed[i] === "\\" && i + 1 < trimmed.length) {
      i += 2;
      continue;
    }
    if (trimmed[i] === "[") {
      bracketDepth += 1;
    } else if (trimmed[i] === "]") {
      bracketDepth -= 1;
      if (bracketDepth === 0) {
        break;
      }
    }
    i += 1;
  }

  if (bracketDepth !== 0 || trimmed[i + 1] !== "(") {
    return null;
  }

  const altRaw = trimmed.slice(2, i);
  const parenStart = i + 2;
  let p = parenStart;
  let parenDepth = 1;
  let inQuote: '"' | "'" | null = null;

  while (p < trimmed.length && parenDepth > 0) {
    const ch = trimmed[p];
    if (ch === "\\" && p + 1 < trimmed.length) {
      p += 2;
      continue;
    }
    if (inQuote) {
      if (ch === inQuote) {
        inQuote = null;
      }
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) {
        break;
      }
    }
    p += 1;
  }

  if (parenDepth !== 0 || p !== trimmed.length - 1) {
    return null;
  }

  const destAndTitle = trimmed.slice(parenStart, p).trim();
  if (!destAndTitle) {
    return null;
  }

  let src = destAndTitle;
  let title: string | null = null;
  const titleMatch = destAndTitle.match(
    /^([\s\S]+?)\s+(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')$/,
  );
  if (titleMatch) {
    src = titleMatch[1].trim();
    const rawTitle = titleMatch[2] ?? titleMatch[3] ?? null;
    title = rawTitle !== null ? rawTitle.replace(/\\(["'\\])/g, "$1") : null;
  }
  if (src.startsWith("<") && src.endsWith(">") && src.length >= 2) {
    src = src.slice(1, -1);
  }
  if (!src) {
    return null;
  }

  const alt = altRaw.replace(/\\([[\]\\])/g, "$1");
  return {
    type: "image",
    attrs: {
      src,
      alt: alt.length > 0 ? alt : null,
      title: title && title.length > 0 ? title : null,
      width: null,
    },
  };
}

function isHorizontalRule(line: string): boolean {
  return /^\s{0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);
}

function parseHeadingLine(
  line: string,
): { level: number; text: string } | null {
  const match = line.match(/^\s{0,3}(#{1,6})(?:[ \t]+(.*))?$/);
  if (!match) {
    return null;
  }
  const level = match[1].length;
  let text = (match[2] ?? "").trim();
  text = text.replace(/(?:^|[ \t])#+$/, (suffix) =>
    suffix.startsWith(" ") || suffix.startsWith("\t") ? "" : suffix,
  );
  return { level, text: text.trim() };
}

function isListLine(line: string): boolean {
  return (
    /^[ \t]*(?:[-*+])[ \t]+\[([ xX])\](?:[ \t]+.*|$)/.test(line) ||
    /^[ \t]*(?:[-*+])[ \t]+.*$/.test(line) ||
    /^[ \t]*\d+[.)][ \t]+.*$/.test(line)
  );
}

function measureIndent(line: string): number {
  let indent = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === " ") {
      indent += 1;
    } else if (line[i] === "\t") {
      indent += 4;
    } else {
      break;
    }
  }
  return indent;
}

function stripIndentColumns(line: string, columns: number): string {
  let removed = 0;
  let idx = 0;
  while (idx < line.length && removed < columns) {
    if (line[idx] === " ") {
      removed += 1;
      idx += 1;
    } else if (line[idx] === "\t") {
      removed += 4;
      idx += 1;
    } else {
      break;
    }
  }
  return line.slice(idx);
}

type ListKind = "task" | "bullet" | "ordered";

interface ParsedListMarker {
  kind: ListKind;
  indent: number;
  contentIndent: number;
  checked?: boolean;
  start?: number;
  rest: string;
}

function parseListMarker(line: string): ParsedListMarker | null {
  const indent = measureIndent(line);
  const afterIndent = line.replace(/^[ \t]*/, "");

  const taskMatch = afterIndent.match(/^([-*+])[ \t]+\[([ xX])\](?:[ \t]+(.*)|$)$/);
  if (taskMatch) {
    const markerFull = afterIndent.match(/^([-*+][ \t]+\[[ xX]\][ \t]*)/);
    return {
      kind: "task",
      indent,
      contentIndent: indent + (markerFull ? markerFull[1].length : 6),
      checked: taskMatch[2].toLowerCase() === "x",
      rest: taskMatch[3] ?? "",
    };
  }

  const bulletMatch = afterIndent.match(/^([-*+])([ \t]+)(.*)$/);
  if (bulletMatch) {
    return {
      kind: "bullet",
      indent,
      contentIndent: indent + bulletMatch[1].length + bulletMatch[2].length,
      rest: bulletMatch[3],
    };
  }

  const orderedMatch = afterIndent.match(/^(\d+)([.)])([ \t]+)(.*)$/);
  if (orderedMatch) {
    return {
      kind: "ordered",
      indent,
      contentIndent:
        indent +
        orderedMatch[1].length +
        orderedMatch[2].length +
        orderedMatch[3].length,
      start: Number.parseInt(orderedMatch[1], 10),
      rest: orderedMatch[4],
    };
  }

  return null;
}

export function splitTableRow(line: string): string[] | null {
  if (!line.includes("|")) {
    return null;
  }

  const cells: string[] = [];
  let current = "";
  let inCodeTicks = 0;
  let inWikilink = false;
  let sawUnescapedPipe = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];

    if (ch === "\\" && i + 1 < line.length) {
      if (line[i + 1] === "|" && inCodeTicks === 0 && !inWikilink) {
        current += "|";
        i += 1;
        continue;
      }
      current += ch + line[i + 1];
      i += 1;
      continue;
    }

    if (ch === "`") {
      let run = 1;
      while (i + run < line.length && line[i + run] === "`") {
        run += 1;
      }
      if (inCodeTicks === 0) {
        inCodeTicks = run;
      } else if (inCodeTicks === run) {
        inCodeTicks = 0;
      }
      current += "`".repeat(run);
      i += run - 1;
      continue;
    }

    if (inCodeTicks === 0) {
      if (!inWikilink && line.startsWith("[[", i)) {
        inWikilink = true;
        current += "[[";
        i += 1;
        continue;
      }
      if (inWikilink && line.startsWith("]]", i)) {
        inWikilink = false;
        current += "]]";
        i += 1;
        continue;
      }
      if (!inWikilink && ch === "$" && line[i + 1] !== "$" && !isWhitespace(line[i + 1])) {
        const closeMath = findClosingInlineMath(line, i + 1);
        if (closeMath !== -1) {
          current += line.slice(i, closeMath + 1);
          i = closeMath;
          continue;
        }
      }
      if (!inWikilink && ch === "|") {
        sawUnescapedPipe = true;
        cells.push(current.trim());
        current = "";
        continue;
      }
    }

    current += ch;
  }

  if (!sawUnescapedPipe) {
    return null;
  }

  cells.push(current.trim());

  if (cells.length > 0 && cells[0] === "" && line.trimStart().startsWith("|")) {
    cells.shift();
  }
  if (
    cells.length > 0 &&
    cells[cells.length - 1] === "" &&
    line.trimEnd().endsWith("|")
  ) {
    cells.pop();
  }

  return cells.length > 0 ? cells : null;
}

export function parseTableDelimiterRow(line: string): TableTextAlign[] | null {
  const cells = splitTableRow(line);
  if (!cells || cells.length === 0) {
    return null;
  }
  const alignments: TableTextAlign[] = [];
  for (const cell of cells) {
    const trimmed = cell.trim();
    if (!/^:?-{1,}:?$/.test(trimmed)) {
      return null;
    }
    const left = trimmed.startsWith(":");
    const right = trimmed.endsWith(":");
    if (left && right) {
      alignments.push("center");
    } else if (left) {
      alignments.push("left");
    } else if (right) {
      alignments.push("right");
    } else {
      alignments.push(null);
    }
  }
  return alignments;
}

function isHtmlCommentStart(line: string): boolean {
  return /^\s*<!--/.test(line);
}

function isRawHtmlBlockStart(line: string): string | null {
  const match = line.match(/^\s*<([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^>]*)?\/?>/);
  if (!match) {
    return null;
  }
  const tag = match[1].toLowerCase();
  if (INLINE_HTML_TAGS.has(tag)) {
    return null;
  }
  return tag;
}

function parseHtmlBlockEnd(lines: string[], startIdx: number, tag: string): number {
  const firstTrimmed = lines[startIdx].trim();
  const openRe = new RegExp(`<${tag}\\b[^>]*>`, "gi");
  const closeRe = new RegExp(`</${tag}\\s*>`, "gi");
  const selfClosingRe = new RegExp(`<${tag}\\b[^>]*/>`, "gi");

  if (VOID_HTML_TAGS.has(tag)) {
    return startIdx;
  }

  // Single line check
  const selfMatches = firstTrimmed.match(selfClosingRe)?.length ?? 0;
  const openMatches = firstTrimmed.match(openRe)?.length ?? 0;
  const closeMatches = firstTrimmed.match(closeRe)?.length ?? 0;
  if (openMatches > 0 && openMatches - selfMatches <= closeMatches) {
    return startIdx;
  }

  let depth = Math.max(1, openMatches - selfMatches - closeMatches);
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    const lineSelf = line.match(selfClosingRe)?.length ?? 0;
    const lineOpen = line.match(openRe)?.length ?? 0;
    const lineClose = line.match(closeRe)?.length ?? 0;
    depth += lineOpen - lineSelf - lineClose;
    if (depth <= 0) {
      return i;
    }
  }

  return startIdx;
}

function startsBlockConstruct(lines: string[], idx: number): boolean {
  const line = lines[idx];
  const trimmed = line.trim();
  if (trimmed === "") {
    return true;
  }
  if (detectOpeningFence(line)) {
    return true;
  }
  if (trimmed === ":::columns") {
    return true;
  }
  if (/^<details(?:\s|>|$)/i.test(trimmed)) {
    return true;
  }
  if (trimmed === "$$" || (trimmed.startsWith("$$") && trimmed.endsWith("$$") && trimmed.length > 4)) {
    return true;
  }
  if (/^\s{0,3}>/.test(line)) {
    return true;
  }
  if (isHorizontalRule(line)) {
    return true;
  }
  if (parseHeadingLine(line)) {
    return true;
  }
  if (/^\[\^([^\]]+)\]:/.test(line)) {
    return true;
  }
  if (/^\s{0,3}\[[^\]]+\]:[ \t]+\S/.test(line)) {
    return true;
  }
  if (
    tryParseStandaloneImgTag(line) ||
    tryParseStandaloneMarkdownImage(line) ||
    tryParseStandaloneVideoTag(line)
  ) {
    return true;
  }
  if (isHtmlCommentStart(line) || isRawHtmlBlockStart(line)) {
    return true;
  }
  if (idx + 1 < lines.length && splitTableRow(line) && parseTableDelimiterRow(lines[idx + 1])) {
    return true;
  }
  if (isListLine(line)) {
    return true;
  }
  return false;
}

function parseDetailsToggle(
  lines: string[],
  startIdx: number,
): { node: JSONContent; nextIdx: number } | null {
  const firstTrimmed = lines[startIdx].trim();
  if (!/^<details>/i.test(firstTrimmed)) {
    return null;
  }

  // Single-line <details><summary>...</summary>...</details>
  const inlineMatch = firstTrimmed.match(
    /^<details>\s*<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>\s*$/i,
  );
  if (inlineMatch) {
    const summary = decodeBasicHtmlAttr(inlineMatch[1].trim());
    const inner = inlineMatch[2].trim();
    const content = inner ? parseBlocks(inner.split("\n")) : [{ type: "paragraph" }];
    return {
      node: {
        type: "toggle",
        attrs: { summary },
        content,
      },
      nextIdx: startIdx + 1,
    };
  }

  let depth = 0;
  let fence: { char: "`" | "~"; length: number } | null = null;
  let endIdx = -1;

  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i];
    if (fence) {
      if (isClosingFence(line, fence.char, fence.length)) {
        fence = null;
      }
      continue;
    }
    const openFence = detectOpeningFence(line);
    if (openFence) {
      fence = { char: openFence.char, length: openFence.length };
      continue;
    }

    const opens = line.match(/<details(?:\s[^>]*)?>/gi)?.length ?? 0;
    const closes = line.match(/<\/details\s*>/gi)?.length ?? 0;
    depth += opens - closes;
    if (depth <= 0) {
      endIdx = i;
      break;
    }
  }

  if (endIdx === -1) {
    return null;
  }

  const innerLines: string[] = [];
  const firstAfterOpen = lines[startIdx].trim().replace(/^<details>\s*/i, "");
  if (firstAfterOpen.length > 0) {
    innerLines.push(firstAfterOpen);
  }
  for (let i = startIdx + 1; i < endIdx; i += 1) {
    innerLines.push(lines[i]);
  }
  const lastBeforeClose = lines[endIdx].trim().replace(/<\/details>\s*$/i, "");
  if (lastBeforeClose.length > 0) {
    innerLines.push(lastBeforeClose);
  }

  const joinedInner = innerLines.join("\n");
  const summaryMatch = joinedInner.match(/^\s*<summary>([\s\S]*?)<\/summary>([\s\S]*)$/i);
  if (!summaryMatch) {
    return null;
  }

  const summary = decodeBasicHtmlAttr(summaryMatch[1].trim());
  const bodyText = summaryMatch[2].replace(/^\n+/, "").replace(/\n+$/, "");
  const content =
    bodyText.trim().length > 0
      ? parseBlocks(bodyText.split("\n"))
      : [{ type: "paragraph" }];

  return {
    node: {
      type: "toggle",
      attrs: { summary },
      content,
    },
    nextIdx: endIdx + 1,
  };
}

function parseColumnsContainer(
  lines: string[],
  startIdx: number,
): { node: JSONContent; nextIdx: number } | null {
  if (lines[startIdx].trim() !== ":::columns") {
    return null;
  }

  let depth = 1;
  let fence: { char: "`" | "~"; length: number } | null = null;
  let endIdx = -1;

  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (fence) {
      if (isClosingFence(line, fence.char, fence.length)) {
        fence = null;
      }
      continue;
    }
    const openFence = detectOpeningFence(line);
    if (openFence) {
      fence = { char: openFence.char, length: openFence.length };
      continue;
    }

    if (/^:::[a-zA-Z]/.test(trimmed)) {
      depth += 1;
    } else if (trimmed === ":::") {
      depth -= 1;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }

  if (endIdx === -1) {
    return null;
  }

  const columns: ColumnNode[] = [];
  let cursor = startIdx + 1;
  while (cursor < endIdx) {
    const trimmed = lines[cursor].trim();
    if (trimmed === "") {
      cursor += 1;
      continue;
    }
    if (trimmed !== ":::column") {
      return null;
    }

    let colDepth = 1;
    let colEnd = -1;
    let colFence: { char: "`" | "~"; length: number } | null = null;
    for (let j = cursor + 1; j < endIdx; j += 1) {
      const colLine = lines[j];
      const colTrimmed = colLine.trim();
      if (colFence) {
        if (isClosingFence(colLine, colFence.char, colFence.length)) {
          colFence = null;
        }
        continue;
      }
      const openFence = detectOpeningFence(colLine);
      if (openFence) {
        colFence = { char: openFence.char, length: openFence.length };
        continue;
      }
      if (/^:::[a-zA-Z]/.test(colTrimmed)) {
        colDepth += 1;
      } else if (colTrimmed === ":::") {
        colDepth -= 1;
        if (colDepth === 0) {
          colEnd = j;
          break;
        }
      }
    }

    if (colEnd === -1) {
      return null;
    }

    const colInnerLines = lines.slice(cursor + 1, colEnd);
    const colContent = colInnerLines.some((l) => l.trim() !== "")
      ? parseBlocks(colInnerLines)
      : [{ type: "paragraph" }];
    columns.push({
      type: "column",
      content: colContent,
    });
    cursor = colEnd + 1;
  }

  if (columns.length === 0) {
    return null;
  }

  return {
    node: {
      type: "columns",
      content: columns,
    },
    nextIdx: endIdx + 1,
  };
}

function parseListBlock(
  lines: string[],
  startIdx: number,
): { node: JSONContent; nextIdx: number } {
  const firstMarker = parseListMarker(lines[startIdx]);
  if (!firstMarker) {
    throw new Error("parseListBlock called on non-list line");
  }

  const baseIndent = firstMarker.indent;
  const listKind = firstMarker.kind;
  const items: JSONContent[] = [];
  let i = startIdx;

  while (i < lines.length) {
    const marker = parseListMarker(lines[i]);
    if (!marker || marker.indent !== baseIndent || marker.kind !== listKind) {
      break;
    }

    const itemContinuationLines: string[] = [];
    const childLines: string[] = [];
    let collectingChildren = false;
    let j = i + 1;

    while (j < lines.length) {
      const nextLine = lines[j];
      const nextTrimmed = nextLine.trim();

      if (nextTrimmed === "") {
        // Look ahead past blank lines to see if they belong inside this item or separate items.
        let look = j + 1;
        while (look < lines.length && lines[look].trim() === "") {
          look += 1;
        }
        if (look >= lines.length) {
          break;
        }
        const aheadLine = lines[look];
        const aheadIndent = measureIndent(aheadLine);
        if (aheadIndent > baseIndent) {
          if (collectingChildren || childLines.length > 0) {
            childLines.push("");
          } else {
            collectingChildren = true;
          }
          j += 1;
          continue;
        }
        const aheadMarker = parseListMarker(aheadLine);
        if (
          aheadMarker &&
          aheadMarker.indent === baseIndent &&
          aheadMarker.kind === listKind &&
          look === j + 1
        ) {
          // Single blank line before sibling item of same list
          j = look;
          break;
        }
        break;
      }

      const nextIndent = measureIndent(nextLine);
      if (nextIndent > baseIndent) {
        const strippedNext = stripIndentColumns(nextLine, marker.contentIndent);
        const childProbe = [strippedNext];
        if (j + 1 < lines.length) {
          childProbe.push(stripIndentColumns(lines[j + 1], marker.contentIndent));
        }
        if (
          !collectingChildren &&
          childLines.length === 0 &&
          !isListLine(nextLine) &&
          !startsBlockConstruct(childProbe, 0)
        ) {
          // Indented paragraph continuation on immediately following line
          itemContinuationLines.push(nextLine.trim());
        } else {
          collectingChildren = true;
          childLines.push(strippedNext);
        }
        j += 1;
        continue;
      }

      break;
    }

    const paragraphLines = [marker.rest, ...itemContinuationLines].filter(
      (part, idx) => idx === 0 || part.length > 0,
    );
    const paragraphNode = parseParagraphLines(paragraphLines);
    const itemContent: JSONContent[] = [paragraphNode];

    if (childLines.some((l) => l.trim() !== "")) {
      itemContent.push(...parseBlocks(childLines));
    }

    if (listKind === "task") {
      items.push({
        type: "taskItem",
        attrs: { checked: Boolean(marker.checked) },
        content: itemContent,
      });
    } else {
      items.push({
        type: "listItem",
        content: itemContent,
      });
    }

    // Advance j past a single blank line between sibling items if we broke out for it
    if (j < lines.length && lines[j].trim() === "") {
      let look = j;
      while (look < lines.length && lines[look].trim() === "") {
        look += 1;
      }
      if (look < lines.length) {
        const ahead = parseListMarker(lines[look]);
        if (ahead && ahead.indent === baseIndent && ahead.kind === listKind && look === j + 1) {
          i = look;
          continue;
        }
      }
      i = j;
      break;
    }

    i = j;
  }

  if (listKind === "task") {
    return {
      node: { type: "taskList", content: items },
      nextIdx: i,
    };
  }
  if (listKind === "ordered") {
    const start = firstMarker.start ?? 1;
    const node: JSONContent = {
      type: "orderedList",
      ...(start !== 1 ? { attrs: { start } } : {}),
      content: items,
    };
    return { node, nextIdx: i };
  }
  return {
    node: { type: "bulletList", content: items },
    nextIdx: i,
  };
}

function parseParagraphLines(lines: string[]): JSONContent {
  const segments: string[][] = [[]];
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const isLast = idx === lines.length - 1;
    if (!isLast && /\\$/.test(line) && !/\\\\$/.test(line)) {
      segments[segments.length - 1].push(line.slice(0, -1).trimEnd());
      segments.push([]);
    } else if (!isLast && / {2,}$/.test(line)) {
      segments[segments.length - 1].push(line.replace(/ +$/, ""));
      segments.push([]);
    } else {
      segments[segments.length - 1].push(line.trim());
    }
  }

  const content: JSONContent[] = [];
  for (let s = 0; s < segments.length; s += 1) {
    if (s > 0) {
      content.push({ type: "hardBreak" });
    }
    const segmentText = segments[s].filter((part) => part.length > 0).join(" ");
    if (segmentText.length > 0) {
      content.push(...parseInline(segmentText));
    }
  }

  const coalesced = coalesceInlineNodes(content);
  return coalesced.length > 0 ? { type: "paragraph", content: coalesced } : { type: "paragraph" };
}

function marksEqual(a?: TiptapMark[], b?: TiptapMark[]): boolean {
  const arrA = a ?? [];
  const arrB = b ?? [];
  if (arrA.length !== arrB.length) {
    return false;
  }
  return arrA.every((mA, idx) => {
    const mB = arrB[idx];
    if (mA.type !== mB.type) {
      return false;
    }
    return JSON.stringify(mA.attrs ?? null) === JSON.stringify(mB.attrs ?? null);
  });
}

function coalesceInlineNodes(nodes: JSONContent[]): JSONContent[] {
  const result: JSONContent[] = [];
  for (const node of nodes) {
    if (node.type === "text" && (!node.text || node.text.length === 0)) {
      continue;
    }
    const prev = result[result.length - 1];
    if (
      prev &&
      prev.type === "text" &&
      node.type === "text" &&
      marksEqual(prev.marks, node.marks)
    ) {
      prev.text = `${prev.text ?? ""}${node.text ?? ""}`;
      continue;
    }
    result.push(node);
  }
  return result;
}

function appendPlainText(
  out: JSONContent[],
  text: string,
  activeMarks: TiptapMark[],
): void {
  if (!text) {
    return;
  }
  const node: JSONContent = {
    type: "text",
    text,
    ...(activeMarks.length > 0 ? { marks: activeMarks.map((m) => ({ ...m })) } : {}),
  };
  out.push(node);
}

function findClosingCodeTicks(text: string, from: number, tickLen: number): number {
  let pos = from;
  while (pos < text.length) {
    if (text[pos] === "`") {
      const start = pos;
      while (pos < text.length && text[pos] === "`") {
        pos += 1;
      }
      if (pos - start === tickLen) {
        return start;
      }
    } else {
      pos += 1;
    }
  }
  return -1;
}

function findClosingInlineMath(text: string, from: number): number {
  let pos = from;
  while (pos < text.length) {
    if (text[pos] === "\\" && pos + 1 < text.length) {
      pos += 2;
      continue;
    }
    if (text[pos] === "$") {
      if (text[pos + 1] === "$") {
        return -1;
      }
      const prevChar = text[pos - 1];
      const nextChar = text[pos + 1];
      if (!isWhitespace(prevChar) && !isAlphaNum(nextChar)) {
        return pos;
      }
      return -1;
    }
    pos += 1;
  }
  return -1;
}

function skipProtectedInlineSpan(text: string, pos: number): number | null {
  if (text[pos] === "\\" && pos + 1 < text.length) {
    return pos + 2;
  }
  if (text[pos] === "`") {
    let run = 1;
    while (pos + run < text.length && text[pos + run] === "`") {
      run += 1;
    }
    const close = findClosingCodeTicks(text, pos + run, run);
    if (close !== -1) {
      return close + run;
    }
    return pos + run;
  }
  if (text[pos] === "$" && text[pos + 1] !== "$" && !isWhitespace(text[pos + 1])) {
    const close = findClosingInlineMath(text, pos + 1);
    if (close !== -1) {
      return close + 1;
    }
  }
  if (text.startsWith("[[", pos)) {
    const close = text.indexOf("]]", pos + 2);
    if (close !== -1) {
      return close + 2;
    }
  }
  return null;
}

function findClosingStarOrUnderscore(
  text: string,
  from: number,
  markerChar: "*" | "_",
  targetLen: 1 | 2,
): number {
  let pos = from;
  let innerSingleOpen = false;
  let innerDoubleOpen = false;

  while (pos < text.length) {
    const skipped = skipProtectedInlineSpan(text, pos);
    if (skipped !== null) {
      pos = skipped;
      continue;
    }

    if (text[pos] === markerChar) {
      let runLen = 1;
      while (pos + runLen < text.length && text[pos + runLen] === markerChar) {
        runLen += 1;
      }
      const prevChar = text[pos - 1];
      const nextChar = text[pos + runLen];
      const canCloseFlank = !isWhitespace(prevChar);
      const canOpenFlank = !isWhitespace(nextChar);
      const underscoreCloseValid = markerChar !== "_" || !isAlphaNum(nextChar);
      const underscoreOpenValid = markerChar !== "_" || !isAlphaNum(prevChar);

      if (canCloseFlank && underscoreCloseValid) {
        if (targetLen === 2) {
          if (runLen === 2) {
            return pos;
          }
          if (runLen >= 3) {
            return innerSingleOpen ? pos + 1 : pos;
          }
        } else {
          if (runLen === 1) {
            return pos;
          }
          if (runLen >= 3) {
            return innerDoubleOpen ? pos + 2 : pos;
          }
        }
      }

      if (targetLen === 2 && runLen === 1) {
        if (innerSingleOpen && canCloseFlank && underscoreCloseValid) {
          innerSingleOpen = false;
        } else if (!innerSingleOpen && canOpenFlank && underscoreOpenValid) {
          innerSingleOpen = true;
        }
      } else if (targetLen === 1 && runLen === 2) {
        if (innerDoubleOpen && canCloseFlank && underscoreCloseValid) {
          innerDoubleOpen = false;
        } else if (!innerDoubleOpen && canOpenFlank && underscoreOpenValid) {
          innerDoubleOpen = true;
        }
      }

      pos += runLen;
      continue;
    }

    pos += 1;
  }
  return -1;
}

function findClosingDoubleDelimiter(
  text: string,
  from: number,
  delim: "~~" | "==",
): number {
  let pos = from;
  while (pos < text.length) {
    const skipped = skipProtectedInlineSpan(text, pos);
    if (skipped !== null) {
      pos = skipped;
      continue;
    }
    if (text.startsWith(delim, pos) && !isWhitespace(text[pos - 1])) {
      return pos;
    }
    pos += 1;
  }
  return -1;
}

function parseMarkdownLinkAt(
  text: string,
  start: number,
): { label: string; href: string; title: string | null; nextPos: number } | null {
  if (text[start] !== "[" || text.startsWith("[^", start)) {
    return null;
  }
  if (start > 0 && text[start - 1] === "!") {
    return null;
  }

  let pos = start + 1;
  let bracketDepth = 1;
  while (pos < text.length && bracketDepth > 0) {
    if (text[pos] === "\\" && pos + 1 < text.length) {
      pos += 2;
      continue;
    }
    if (text[pos] === "`") {
      let run = 1;
      while (pos + run < text.length && text[pos + run] === "`") {
        run += 1;
      }
      const closeCode = findClosingCodeTicks(text, pos + run, run);
      pos = closeCode !== -1 ? closeCode + run : pos + run;
      continue;
    }
    if (text[pos] === "[") {
      bracketDepth += 1;
    } else if (text[pos] === "]") {
      bracketDepth -= 1;
      if (bracketDepth === 0) {
        break;
      }
    }
    pos += 1;
  }

  if (bracketDepth !== 0 || text[pos + 1] !== "(") {
    return null;
  }

  const label = text.slice(start + 1, pos);
  const parenStart = pos + 2;
  let p = parenStart;
  let parenDepth = 1;
  let inQuote: '"' | "'" | null = null;

  while (p < text.length && parenDepth > 0) {
    const ch = text[p];
    if (ch === "\\" && p + 1 < text.length) {
      p += 2;
      continue;
    }
    if (inQuote) {
      if (ch === inQuote) {
        inQuote = null;
      }
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) {
        break;
      }
    }
    p += 1;
  }

  if (parenDepth !== 0) {
    return null;
  }

  const rawInside = text.slice(parenStart, p).trim();
  if (!rawInside) {
    return null;
  }

  let href = rawInside;
  let title: string | null = null;
  const titleMatch = rawInside.match(
    /^([\s\S]+?)\s+(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')$/,
  );
  if (titleMatch) {
    href = titleMatch[1].trim();
    const rawTitle = titleMatch[2] ?? titleMatch[3] ?? null;
    title = rawTitle !== null ? rawTitle.replace(/\\(["'\\])/g, "$1") : null;
  }
  if (href.startsWith("<") && href.endsWith(">") && href.length >= 2) {
    href = href.slice(1, -1);
  }
  if (!href) {
    return null;
  }

  return { label, href, title, nextPos: p + 1 };
}

export function parseInline(
  text: string,
  activeMarks: TiptapMark[] = [],
): JSONContent[] {
  const out: JSONContent[] = [];
  let plainBuf = "";
  let i = 0;

  const flushPlain = (): void => {
    if (plainBuf.length > 0) {
      appendPlainText(out, plainBuf, activeMarks);
      plainBuf = "";
    }
  };

  while (i < text.length) {
    const ch = text[i];

    // 1. Backslash escape
    if (ch === "\\" && i + 1 < text.length && ASCII_PUNCT_RE.test(text[i + 1])) {
      plainBuf += text[i + 1];
      i += 2;
      continue;
    }

    // 2. Inline code span
    if (ch === "`") {
      let tickLen = 1;
      while (i + tickLen < text.length && text[i + tickLen] === "`") {
        tickLen += 1;
      }
      const close = findClosingCodeTicks(text, i + tickLen, tickLen);
      if (close !== -1) {
        flushPlain();
        let codeText = text.slice(i + tickLen, close);
        if (
          codeText.length >= 2 &&
          codeText.startsWith(" ") &&
          codeText.endsWith(" ") &&
          codeText.trim().length > 0
        ) {
          codeText = codeText.slice(1, -1);
        }
        appendPlainText(out, codeText, [...activeMarks, { type: "code" }]);
        i = close + tickLen;
        continue;
      }
      plainBuf += "`".repeat(tickLen);
      i += tickLen;
      continue;
    }

    // 3. Inline math ($...$)
    if (ch === "$" && text[i + 1] !== "$" && !isWhitespace(text[i + 1])) {
      const close = findClosingInlineMath(text, i + 1);
      if (close !== -1 && close > i + 1) {
        flushPlain();
        out.push({
          type: "mathInline",
          attrs: { latex: text.slice(i + 1, close) },
        });
        i = close + 1;
        continue;
      }
    }

    // 4. Wikilink [[target]] or [[target|alias]]
    if (text.startsWith("[[", i) && (i === 0 || text[i - 1] !== "!")) {
      const close = text.indexOf("]]", i + 2);
      if (close !== -1) {
        const inner = text.slice(i + 2, close);
        if (inner.length > 0 && !inner.includes("[") && !inner.includes("]")) {
          const pipeIdx = inner.indexOf("|");
          let targetRaw: string;
          let alias: string | null = null;
          if (pipeIdx !== -1) {
            targetRaw = inner.slice(0, pipeIdx).replace(/\\$/, "").trim();
            const aliasTrimmed = inner.slice(pipeIdx + 1).trim();
            alias = aliasTrimmed.length > 0 ? aliasTrimmed : null;
          } else {
            targetRaw = inner.trim();
          }

          if (targetRaw.length > 0) {
            flushPlain();
            out.push({
              type: "wikilink",
              attrs: {
                target: targetRaw,
                alias,
              },
            });
            i = close + 2;
            continue;
          }
        }
      }
    }

    // 5. Inline HTML tags <u>...</u> and <mark>...</mark>
    if (text.slice(i, i + 3).toLowerCase() === "<u>") {
      const close = text.toLowerCase().indexOf("</u>", i + 3);
      if (close !== -1) {
        flushPlain();
        out.push(
          ...parseInline(text.slice(i + 3, close), [
            ...activeMarks,
            { type: "underline" },
          ]),
        );
        i = close + 4;
        continue;
      }
    }
    if (text.slice(i, i + 6).toLowerCase() === "<mark>") {
      const close = text.toLowerCase().indexOf("</mark>", i + 6);
      if (close !== -1) {
        flushPlain();
        out.push(
          ...parseInline(text.slice(i + 6, close), [
            ...activeMarks,
            { type: "highlight" },
          ]),
        );
        i = close + 7;
        continue;
      }
    }

    // 6. Markdown link [label](href)
    if (ch === "[") {
      const link = parseMarkdownLinkAt(text, i);
      if (link) {
        flushPlain();
        const linkAttrs = link.title
          ? { href: link.href, title: link.title }
          : { href: link.href };
        out.push(
          ...parseInline(link.label, [
            ...activeMarks,
            { type: "link", attrs: linkAttrs },
          ]),
        );
        i = link.nextPos;
        continue;
      }
    }

    // 7. Bold **...** / __...__
    if (text.startsWith("**", i) && !isWhitespace(text[i + 2])) {
      const close = findClosingStarOrUnderscore(text, i + 2, "*", 2);
      if (close !== -1) {
        flushPlain();
        out.push(
          ...parseInline(text.slice(i + 2, close), [
            ...activeMarks,
            { type: "bold" },
          ]),
        );
        i = close + 2;
        continue;
      }
    }
    if (
      text.startsWith("__", i) &&
      !isWhitespace(text[i + 2]) &&
      !isAlphaNum(text[i - 1])
    ) {
      const close = findClosingStarOrUnderscore(text, i + 2, "_", 2);
      if (close !== -1) {
        flushPlain();
        out.push(
          ...parseInline(text.slice(i + 2, close), [
            ...activeMarks,
            { type: "bold" },
          ]),
        );
        i = close + 2;
        continue;
      }
    }

    // 8. Strike ~~...~~ and Highlight ==...==
    if (text.startsWith("~~", i) && !isWhitespace(text[i + 2])) {
      const close = findClosingDoubleDelimiter(text, i + 2, "~~");
      if (close !== -1) {
        flushPlain();
        out.push(
          ...parseInline(text.slice(i + 2, close), [
            ...activeMarks,
            { type: "strike" },
          ]),
        );
        i = close + 2;
        continue;
      }
    }
    if (text.startsWith("==", i) && !isWhitespace(text[i + 2])) {
      const close = findClosingDoubleDelimiter(text, i + 2, "==");
      if (close !== -1) {
        flushPlain();
        out.push(
          ...parseInline(text.slice(i + 2, close), [
            ...activeMarks,
            { type: "highlight" },
          ]),
        );
        i = close + 2;
        continue;
      }
    }

    // 9. Italic *...* / _..._
    if (ch === "*" && !text.startsWith("**", i) && !isWhitespace(text[i + 1])) {
      const close = findClosingStarOrUnderscore(text, i + 1, "*", 1);
      if (close !== -1) {
        flushPlain();
        out.push(
          ...parseInline(text.slice(i + 1, close), [
            ...activeMarks,
            { type: "italic" },
          ]),
        );
        i = close + 1;
        continue;
      }
    }
    if (
      ch === "_" &&
      !text.startsWith("__", i) &&
      !isWhitespace(text[i + 1]) &&
      !isAlphaNum(text[i - 1])
    ) {
      const close = findClosingStarOrUnderscore(text, i + 1, "_", 1);
      if (close !== -1) {
        flushPlain();
        out.push(
          ...parseInline(text.slice(i + 1, close), [
            ...activeMarks,
            { type: "italic" },
          ]),
        );
        i = close + 1;
        continue;
      }
    }

    plainBuf += ch;
    i += 1;
  }

  flushPlain();
  return coalesceInlineNodes(out);
}

export function parseBlocks(lines: string[]): JSONContent[] {
  const blocks: JSONContent[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // Skip blank lines
    if (trimmed === "") {
      i += 1;
      continue;
    }

    // 1. Fenced code / mermaid / bookmark / database block
    const fence = detectOpeningFence(line);
    if (fence) {
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (isClosingFence(lines[j], fence.char, fence.length)) {
          closeIdx = j;
          break;
        }
      }
      const contentEnd = closeIdx === -1 ? lines.length : closeIdx;
      const nextIdx = closeIdx === -1 ? lines.length : closeIdx + 1;
      const innerText = lines.slice(i + 1, contentEnd).join("\n");
      const infoTrimmed = fence.info.trim();
      const infoLower = infoTrimmed.toLowerCase();

      if (infoLower === "mermaid") {
        blocks.push({
          type: "mermaidBlock",
          attrs: { code: innerText },
        });
        i = nextIdx;
        continue;
      }

      if (infoLower === "database") {
        blocks.push({
          type: "databaseEmbed",
          attrs: { configYaml: innerText },
        });
        i = nextIdx;
        continue;
      }

      if (infoLower === "bookmark") {
        const bmDoc = parseDocument(innerText);
        const bmJs = bmDoc.errors.length === 0 && isMap(bmDoc.contents) ? bmDoc.toJS() : null;
        if (
          bmJs &&
          typeof bmJs === "object" &&
          !Array.isArray(bmJs) &&
          typeof (bmJs as Record<string, unknown>).url === "string" &&
          String((bmJs as Record<string, unknown>).url).length > 0
        ) {
          const rec = bmJs as Record<string, unknown>;
          blocks.push({
            type: "bookmark",
            attrs: {
              url: String(rec.url),
              title: asNullableString(rec.title),
              description: asNullableString(rec.description),
              favicon: asNullableString(rec.favicon),
            },
          });
          i = nextIdx;
          continue;
        }
        blocks.push({
          type: "rawBlock",
          attrs: { raw: lines.slice(i, nextIdx).join("\n") },
        });
        i = nextIdx;
        continue;
      }

      const { language, title } = parseCodeFenceInfo(fence.info);
      blocks.push({
        type: "codeBlock",
        attrs: { language, title },
        ...(innerText.length > 0
          ? { content: [{ type: "text", text: innerText }] }
          : {}),
      });
      i = nextIdx;
      continue;
    }

    // 2. :::columns / :::column container
    if (trimmed === ":::columns") {
      const parsedCols = parseColumnsContainer(lines, i);
      if (parsedCols) {
        blocks.push(parsedCols.node);
        i = parsedCols.nextIdx;
        continue;
      }
    }

    // 3. <details><summary>Toggle</summary>...</details>
    if (/^<details>/i.test(trimmed)) {
      const parsedToggle = parseDetailsToggle(lines, i);
      if (parsedToggle) {
        blocks.push(parsedToggle.node);
        i = parsedToggle.nextIdx;
        continue;
      }
    }

    // 4. Block math ($$...$$ single-line or multi-line)
    if (trimmed.startsWith("$$") && trimmed.endsWith("$$") && trimmed.length > 4) {
      blocks.push({
        type: "mathBlock",
        attrs: { latex: trimmed.slice(2, -2).trim() },
      });
      i += 1;
      continue;
    }
    if (trimmed === "$$") {
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j].trim() === "$$") {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx !== -1) {
        blocks.push({
          type: "mathBlock",
          attrs: { latex: lines.slice(i + 1, closeIdx).join("\n") },
        });
        i = closeIdx + 1;
        continue;
      }
    }

    // 5. Callout (> [!variant] Title) or Blockquote (> ...)
    if (/^\s{0,3}>/.test(line)) {
      const strippedLines: string[] = [];
      let j = i;
      while (j < lines.length && /^\s{0,3}>/.test(lines[j])) {
        strippedLines.push(lines[j].replace(/^\s{0,3}> ?/, ""));
        j += 1;
      }

      const firstStripped = strippedLines[0] ?? "";
      const calloutMatch = firstStripped.match(
        /^\[!([a-zA-Z]+)\](?:[ \t]+(.*))?$/,
      );
      if (calloutMatch) {
        const candidate = calloutMatch[1].toLowerCase() as CalloutVariant;
        if (CALLOUT_VARIANTS.has(candidate)) {
          const titleRaw = (calloutMatch[2] ?? "").trim();
          const bodyLines = strippedLines.slice(1);
          const content = bodyLines.some((l) => l.trim() !== "")
            ? parseBlocks(bodyLines)
            : [{ type: "paragraph" }];
          blocks.push({
            type: "callout",
            attrs: {
              variant: candidate,
              title: titleRaw.length > 0 ? titleRaw : null,
            },
            content,
          });
          i = j;
          continue;
        }
      }

      const quoteContent = strippedLines.some((l) => l.trim() !== "")
        ? parseBlocks(strippedLines)
        : [{ type: "paragraph" }];
      blocks.push({
        type: "blockquote",
        content: quoteContent,
      });
      i = j;
      continue;
    }

    // 6. Horizontal rule
    if (isHorizontalRule(line)) {
      blocks.push({ type: "horizontalRule" });
      i += 1;
      continue;
    }

    // 7. ATX headings (H1-H6 -> heading)
    const heading = parseHeadingLine(line);
    if (heading) {
      const inline = heading.text.length > 0 ? parseInline(heading.text) : [];
      blocks.push({
        type: "heading",
        attrs: { level: heading.level as HeadingLevel },
        ...(inline.length > 0 ? { content: inline } : {}),
      });
      i += 1;
      continue;
    }

    // 8. Footnote definitions ([^id]: ...)
    if (/^\[\^([^\]]+)\]:/.test(line)) {
      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j];
        if (/^(?: {4}|\t)/.test(nextLine)) {
          j += 1;
          continue;
        }
        if (nextLine.trim() === "") {
          let look = j + 1;
          while (look < lines.length && lines[look].trim() === "") {
            look += 1;
          }
          if (look < lines.length && /^(?: {4}|\t)/.test(lines[look])) {
            j = look + 1;
            continue;
          }
        }
        break;
      }
      while (j > i + 1 && lines[j - 1].trim() === "") {
        j -= 1;
      }
      blocks.push({
        type: "rawBlock",
        attrs: { raw: lines.slice(i, j).join("\n") },
      });
      i = j;
      continue;
    }

    // 9. Reference link definitions ([id]: url)
    if (/^\s{0,3}\[[^\]]+\]:[ \t]+\S.*$/.test(line)) {
      blocks.push({
        type: "rawBlock",
        attrs: { raw: line },
      });
      i += 1;
      continue;
    }

    // 10. Standalone image (<img ...> or ![alt](src))
    const imgTagNode = tryParseStandaloneImgTag(line);
    if (imgTagNode) {
      blocks.push(imgTagNode);
      i += 1;
      continue;
    }
    const mdImgNode = tryParseStandaloneMarkdownImage(line);
    if (mdImgNode) {
      blocks.push(mdImgNode);
      i += 1;
      continue;
    }

    // 10b. Standalone video (<video src="..." controls></video>)
    const videoBlock = parseStandaloneVideoBlock(lines, i);
    if (videoBlock) {
      blocks.push(videoBlock.node);
      i = videoBlock.nextIdx;
      continue;
    }

    // 11. HTML comments & unrecognized HTML blocks -> rawBlock
    if (isHtmlCommentStart(line)) {
      let j = i;
      while (j < lines.length && !lines[j].includes("-->")) {
        j += 1;
      }
      const end = Math.min(j, lines.length - 1);
      blocks.push({
        type: "rawBlock",
        attrs: { raw: lines.slice(i, end + 1).join("\n") },
      });
      i = end + 1;
      continue;
    }

    const htmlTag = isRawHtmlBlockStart(line);
    if (htmlTag) {
      const endIdx = parseHtmlBlockEnd(lines, i, htmlTag);
      blocks.push({
        type: "rawBlock",
        attrs: { raw: lines.slice(i, endIdx + 1).join("\n") },
      });
      i = endIdx + 1;
      continue;
    }

    // 12. GFM Table
    if (i + 1 < lines.length) {
      const headerCells = splitTableRow(line);
      const alignments = headerCells ? parseTableDelimiterRow(lines[i + 1]) : null;
      if (headerCells && alignments) {
        const colCount = Math.max(headerCells.length, alignments.length);
        const rows: JSONContent[] = [];

        const headerRowCells: JSONContent[] = [];
        for (let c = 0; c < colCount; c += 1) {
          const cellText = headerCells[c] ?? "";
          const cellInline = cellText.length > 0 ? parseInline(cellText) : [];
          headerRowCells.push({
            type: "tableHeader",
            attrs: { textAlign: alignments[c] ?? null },
            content: [
              cellInline.length > 0
                ? { type: "paragraph", content: cellInline }
                : { type: "paragraph" },
            ],
          });
        }
        rows.push({ type: "tableRow", content: headerRowCells });

        let j = i + 2;
        while (j < lines.length && lines[j].trim() !== "") {
          const dataCells = splitTableRow(lines[j]);
          if (!dataCells) {
            break;
          }
          const rowCells: JSONContent[] = [];
          for (let c = 0; c < colCount; c += 1) {
            const cellText = dataCells[c] ?? "";
            const cellInline = cellText.length > 0 ? parseInline(cellText) : [];
            rowCells.push({
              type: "tableCell",
              attrs: { textAlign: alignments[c] ?? null },
              content: [
                cellInline.length > 0
                  ? { type: "paragraph", content: cellInline }
                  : { type: "paragraph" },
              ],
            });
          }
          rows.push({ type: "tableRow", content: rowCells });
          j += 1;
        }

        blocks.push({ type: "table", content: rows });
        i = j;
        continue;
      }
    }

    // 13. Lists (taskList / bulletList / orderedList)
    if (isListLine(line)) {
      const parsedList = parseListBlock(lines, i);
      blocks.push(parsedList.node);
      i = parsedList.nextIdx;
      continue;
    }

    // 14. Paragraph (accumulate until blank line or next block construct)
    const paraLines: string[] = [line];
    let j = i + 1;
    while (j < lines.length) {
      if (startsBlockConstruct(lines, j)) {
        break;
      }
      paraLines.push(lines[j]);
      j += 1;
    }
    blocks.push(parseParagraphLines(paraLines));
    i = j;
  }

  return blocks;
}

/**
 * Parses a raw Markdown body (without stripping YAML frontmatter) into a Tiptap `doc` node.
 */
export function parseMarkdownBodyToDoc(body: string): JSONContent {
  const normalizedBody = body.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const blocks =
    normalizedBody.trim().length > 0
      ? parseBlocks(normalizedBody.split("\n"))
      : [{ type: "paragraph" }];

  return {
    type: "doc",
    content: blocks.length > 0 ? blocks : [{ type: "paragraph" }],
  };
}

/**
 * Parses a full Markdown document (with optional YAML Frontmatter) into
 * `{ frontmatter, frontmatterRaw, doc }` using Tiptap v3 JSON schema nodes.
 */
export function parseMarkdownToTiptap(raw: string): ParsedDocument {
  const { frontmatter, frontmatterRaw, body } = parseFrontmatter(raw);
  return {
    frontmatter,
    frontmatterRaw,
    doc: parseMarkdownBodyToDoc(body),
  };
}
