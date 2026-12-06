import { stringify as stringifyYaml } from "yaml";
import {
  detectLineEnding,
  patchFrontmatter,
  splitFrontmatterBlock,
} from "./frontmatter";
import type { JSONContent, TiptapMark } from "./types";

const MARK_ORDER: Record<string, number> = {
  link: 0,
  underline: 1,
  strike: 2,
  highlight: 3,
  bold: 4,
  italic: 5,
  code: 6,
};

function sortMarks(marks: TiptapMark[] | undefined): TiptapMark[] {
  if (!marks || marks.length === 0) {
    return [];
  }
  return [...marks].sort(
    (a, b) => (MARK_ORDER[a.type] ?? 99) - (MARK_ORDER[b.type] ?? 99),
  );
}

function markKey(mark: TiptapMark): string {
  if (mark.type === "link") {
    const href = String(mark.attrs?.href ?? "");
    const title =
      typeof mark.attrs?.title === "string" && mark.attrs.title.length > 0
        ? mark.attrs.title
        : "";
    return `link:${href}\0${title}`;
  }
  return mark.type;
}

function openMarkToken(mark: TiptapMark): string {
  switch (mark.type) {
    case "bold":
      return "**";
    case "italic":
      return "*";
    case "strike":
      return "~~";
    case "highlight":
      return "==";
    case "underline":
      return "<u>";
    case "link":
      return "[";
    default:
      return "";
  }
}

function closeMarkToken(mark: TiptapMark): string {
  switch (mark.type) {
    case "bold":
      return "**";
    case "italic":
      return "*";
    case "strike":
      return "~~";
    case "highlight":
      return "==";
    case "underline":
      return "</u>";
    case "link": {
      const dest = formatLinkDestination(String(mark.attrs?.href ?? ""));
      const title =
        typeof mark.attrs?.title === "string" && mark.attrs.title.length > 0
          ? ` "${escapeQuotedTitle(mark.attrs.title)}"`
          : "";
      return `](${dest}${title})`;
    }
    default:
      return "";
  }
}

function isWhitespaceSensitiveMark(mark: TiptapMark): boolean {
  return (
    mark.type === "bold" ||
    mark.type === "italic" ||
    mark.type === "strike" ||
    mark.type === "highlight"
  );
}

function formatLinkDestination(href: string): string {
  if (/[\s<>]/.test(href)) {
    return `<${href}>`;
  }
  return href;
}

function minBacktickFence(text: string, minimum = 3): string {
  let maxRun = 0;
  let current = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "`") {
      current += 1;
      if (current > maxRun) {
        maxRun = current;
      }
    } else {
      current = 0;
    }
  }
  return "`".repeat(Math.max(minimum, maxRun + 1));
}

function formatInlineCode(text: string): string {
  const fence = minBacktickFence(text, 1);
  const needsPadding =
    text.startsWith("`") ||
    text.endsWith("`") ||
    (text.length >= 2 && text.startsWith(" ") && text.endsWith(" ") && text.trim().length > 0);
  if (needsPadding) {
    return `${fence} ${text} ${fence}`;
  }
  return `${fence}${text}${fence}`;
}

function isAlphaNum(ch: string | undefined): boolean {
  if (!ch) {
    return false;
  }
  return /^[\p{L}\p{N}]$/u.test(ch);
}

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let k = index - 1; k >= 0 && text[k] === "\\"; k -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function escapeStarAndUnderscoreRuns(text: string): string {
  // 1. Escape multi-character ** / *** ... runs cleanly (every char in run)
  let out = text.replace(/\*{2,}/g, (match, offset: number, full: string) => {
    if (isEscapedAt(full, offset)) {
      return match;
    }
    return "\\*".repeat(match.length);
  });

  // 2. Escape multi-character __ / ___ ... runs unless strictly intraword (alnum__alnum)
  out = out.replace(/_{2,}/g, (match, offset: number, full: string) => {
    if (isEscapedAt(full, offset)) {
      return match;
    }
    if (isAlphaNum(full[offset - 1]) && isAlphaNum(full[offset + match.length])) {
      return match;
    }
    return "\\_".repeat(match.length);
  });

  // 3. Escape paired single *...* only when neither delimiter is already escaped
  out = out.replace(
    /\*(\S(?:\\.|[^*])*\S|\S)\*/g,
    (match, inner: string, offset: number, full: string) => {
      const closeIdx = offset + match.length - 1;
      if (isEscapedAt(full, offset) || isEscapedAt(full, closeIdx)) {
        return match;
      }
      return `\\*${inner}\\*`;
    },
  );

  // 4. Escape paired boundary _..._ only when neither delimiter is already escaped
  out = out.replace(
    /(?<![\p{L}\p{N}])_(\S(?:\\.|(?<=[\p{L}\p{N}])_(?=[\p{L}\p{N}])|[^_])*\S|\S)_(?![\p{L}\p{N}])/gu,
    (match, inner: string, offset: number, full: string) => {
      const closeIdx = offset + match.length - 1;
      if (isEscapedAt(full, offset) || isEscapedAt(full, closeIdx)) {
        return match;
      }
      return `\\_${inner}\\_`;
    },
  );

  return out;
}

function escapePlainText(
  text: string,
  options: { inTableCell?: boolean; atBlockStart?: boolean },
): string {
  let out = text;

  // Escape literal backslash before ASCII punctuation so it stays literal on re-parse
  out = out.replace(/\\(?=[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "\\\\");

  // Escape literal wikilink opener
  out = out.replace(/\[\[/g, "\\[[");

  // Escape literal markdown links [label](url) (not footnote refs [^1])
  out = out.replace(/(!?)\[(?!\^)([^\]]+)\]\(([^)]+)\)/g, "$1\\[$2]($3)");

  // Escape literal inline markers when they appear outside intentional marks
  out = out.replace(/~~/g, "\\~~");
  out = out.replace(/==(?=\S)/g, "\\==");
  out = out.replace(/<u>/gi, "\\<u>");
  out = out.replace(/<mark>/gi, "\\<mark>");

  // Escape matching $...$ that would parse as inline math
  out = out.replace(/\$(?=\S[^$]*\S\$(?![\p{L}\p{N}]))/gu, "\\$");

  // Escape literal * / ** and boundary _ / __ in token-aware passes
  out = escapeStarAndUnderscoreRuns(out);

  if (options.inTableCell) {
    out = out.replace(/\|/g, "\\|");
  }

  if (options.atBlockStart) {
    out = out.replace(/^(\d+)([.)][ \t])/, "$1\\$2");
    out = out.replace(/^(#{1,6}[ \t]|>[ \t]?|[-*+][ \t]|---|\$\$|:::columns|<details)/i, "\\$1");
  }

  return out;
}

function serializeInline(
  nodes: JSONContent[] | undefined,
  options: { inTableCell?: boolean; atBlockStart?: boolean } = {},
): string {
  if (!nodes || nodes.length === 0) {
    return "";
  }

  let out = "";
  let activeMarks: TiptapMark[] = [];

  const closeFromIndex = (fromIdx: number): void => {
    for (let i = activeMarks.length - 1; i >= fromIdx; i -= 1) {
      out += closeMarkToken(activeMarks[i]);
    }
    activeMarks = activeMarks.slice(0, fromIdx);
  };

  for (let idx = 0; idx < nodes.length; idx += 1) {
    const node = nodes[idx];
    const isStart = idx === 0 && Boolean(options.atBlockStart);

    if (node.type !== "text") {
      closeFromIndex(0);
      if (node.type === "hardBreak") {
        out += options.inTableCell ? "<br>" : "\\\n";
      } else if (node.type === "mathInline") {
        out += `$${String(node.attrs?.latex ?? "")}$`;
      } else if (node.type === "wikilink") {
        const target = String(node.attrs?.target ?? "");
        const alias = node.attrs?.alias;
        out +=
          alias !== null && alias !== undefined && String(alias).length > 0
            ? `[[${target}|${String(alias)}]]`
            : `[[${target}]]`;
      } else if (node.type === "image") {
        out += serializeImageNode(node);
      }
      continue;
    }

    const rawText = String(node.text ?? "");
    if (rawText.length === 0) {
      continue;
    }

    const sorted = sortMarks(node.marks);
    const hasCode = sorted.some((m) => m.type === "code");
    const nonCodeMarks = sorted.filter((m) => m.type !== "code");

    // Find shared prefix with currently active non-code marks
    let commonPrefix = 0;
    while (
      commonPrefix < activeMarks.length &&
      commonPrefix < nonCodeMarks.length &&
      markKey(activeMarks[commonPrefix]) === markKey(nonCodeMarks[commonPrefix])
    ) {
      commonPrefix += 1;
    }

    // Look ahead at next node's non-code marks to know which marks are closing right after this node
    const nextNode = nodes[idx + 1];
    const nextNonCode =
      nextNode && nextNode.type === "text"
        ? sortMarks(nextNode.marks).filter((m) => m.type !== "code")
        : [];

    // Pure whitespace with newly opened whitespace-sensitive marks should emit plain whitespace
    if (rawText.trim().length === 0 && commonPrefix === 0 && nonCodeMarks.length > 0) {
      closeFromIndex(0);
      out += rawText;
      continue;
    }

    closeFromIndex(commonPrefix);

    const marksToOpen = nonCodeMarks.slice(commonPrefix);
    let bodyText = rawText;
    let hoistedLeadingWs = "";
    let hoistedTrailingWs = "";

    if (!hasCode) {
      if (marksToOpen.some(isWhitespaceSensitiveMark) && activeMarks.length === 0) {
        const leadMatch = bodyText.match(/^(\s+)/);
        if (leadMatch) {
          hoistedLeadingWs = leadMatch[1];
          bodyText = bodyText.slice(hoistedLeadingWs.length);
        }
      }

      // Check if any whitespace-sensitive mark ends right after this node
      let nextShared = 0;
      while (
        nextShared < nonCodeMarks.length &&
        nextShared < nextNonCode.length &&
        markKey(nonCodeMarks[nextShared]) === markKey(nextNonCode[nextShared])
      ) {
        nextShared += 1;
      }
      const closingAfterNode = nonCodeMarks.slice(nextShared);
      if (closingAfterNode.some(isWhitespaceSensitiveMark) && nextShared === 0) {
        const trailMatch = bodyText.match(/(\s+)$/);
        if (trailMatch && bodyText.length > trailMatch[1].length) {
          hoistedTrailingWs = trailMatch[1];
          bodyText = bodyText.slice(0, bodyText.length - hoistedTrailingWs.length);
        }
      }
    }

    out += hoistedLeadingWs;
    for (const mark of marksToOpen) {
      out += openMarkToken(mark);
      activeMarks.push(mark);
    }

    if (hasCode) {
      out += formatInlineCode(bodyText);
    } else {
      out += escapePlainText(bodyText, {
        inTableCell: options.inTableCell,
        atBlockStart: isStart && activeMarks.length === 0 && hoistedLeadingWs.length === 0,
      });
    }

    if (hoistedTrailingWs.length > 0) {
      closeFromIndex(0);
      out += hoistedTrailingWs;
    }
  }

  closeFromIndex(0);
  return out;
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlAttr(value: string): string {
  return escapeHtmlText(value).replace(/"/g, "&quot;");
}

function escapeQuotedTitle(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function serializeImageNode(node: JSONContent): string {
  const src = String(node.attrs?.src ?? "");
  const alt = node.attrs?.alt !== undefined && node.attrs?.alt !== null ? String(node.attrs.alt) : null;
  const title =
    node.attrs?.title !== undefined && node.attrs?.title !== null
      ? String(node.attrs.title)
      : null;
  const width =
    typeof node.attrs?.width === "number" && Number.isFinite(node.attrs.width)
      ? node.attrs.width
      : null;

  if (width !== null) {
    let tag = `<img src="${escapeHtmlAttr(src)}" width="${width}"`;
    if (alt !== null) {
      tag += ` alt="${escapeHtmlAttr(alt)}"`;
    }
    if (title !== null) {
      tag += ` title="${escapeHtmlAttr(title)}"`;
    }
    tag += ">";
    return tag;
  }

  const formattedSrc = /[\s<>]/.test(src) ? `<${src}>` : src;
  const escapedAlt = (alt ?? "").replace(/([[\]])/g, "\\$1");
  const titlePart = title !== null ? ` "${escapeQuotedTitle(title)}"` : "";
  return `![${escapedAlt}](${formattedSrc}${titlePart})`;
}

function serializeVideoNode(node: JSONContent): string {
  const src = String(node.attrs?.src ?? "");
  const title =
    node.attrs?.title !== undefined && node.attrs?.title !== null
      ? String(node.attrs.title)
      : null;
  const width =
    typeof node.attrs?.width === "number" &&
    Number.isFinite(node.attrs.width) &&
    node.attrs.width > 0
      ? Math.round(node.attrs.width)
      : null;

  let tag = `<video src="${escapeHtmlAttr(src)}" controls`;
  if (width !== null) {
    tag += ` width="${width}"`;
  }
  if (title !== null && title.length > 0) {
    tag += ` title="${escapeHtmlAttr(title)}"`;
  }
  tag += "></video>";
  return tag;
}

function isEmptyParagraph(node: JSONContent): boolean {
  return (
    node.type === "paragraph" &&
    (!node.content || node.content.length === 0)
  );
}

function isEmptyBlocks(nodes: JSONContent[] | undefined): boolean {
  if (!nodes || nodes.length === 0) {
    return true;
  }
  return nodes.length === 1 && isEmptyParagraph(nodes[0]);
}

function indentAfterFirstLine(text: string, indent: string): string {
  const lines = text.split("\n");
  if (lines.length <= 1) {
    return text;
  }
  return [
    lines[0],
    ...lines.slice(1).map((line) => (line === "" ? "" : `${indent}${line}`)),
  ].join("\n");
}

function serializeList(
  node: JSONContent,
  kind: "bullet" | "ordered" | "task",
): string {
  const items = node.content ?? [];
  const start =
    kind === "ordered" && typeof node.attrs?.start === "number"
      ? node.attrs.start
      : 1;
  const renderedItems: string[] = [];

  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx];
    const children = item.content ?? [];

    let prefix = "- ";
    let childIndent = "  ";
    if (kind === "ordered") {
      prefix = `${start + idx}. `;
      childIndent = " ".repeat(prefix.length);
    } else if (kind === "task") {
      prefix = item.attrs?.checked ? "- [x] " : "- [ ] ";
      childIndent = "  ";
    }

    if (children.length === 0) {
      renderedItems.push(prefix.trimEnd());
      continue;
    }

    const first = children[0];
    const rest = children.slice(1);
    const firstStr =
      first.type === "paragraph"
        ? serializeInline(first.content, { atBlockStart: false })
        : serializeBlock(first);

    let itemStr =
      firstStr.length > 0 ? `${prefix}${indentAfterFirstLine(firstStr, childIndent)}` : prefix.trimEnd();

    if (rest.length > 0) {
      const restParts = rest.map((child) => serializeBlock(child));
      for (let r = 0; r < rest.length; r += 1) {
        const child = rest[r];
        const part = restParts[r];
        if (!part) {
          continue;
        }
        const isNestedList =
          child.type === "bulletList" ||
          child.type === "orderedList" ||
          child.type === "taskList";
        const indented = part
          .split("\n")
          .map((line) => (line === "" ? "" : `${childIndent}${line}`))
          .join("\n");
        itemStr += isNestedList ? `\n${indented}` : `\n\n${indented}`;
      }
    }

    renderedItems.push(itemStr);
  }

  return renderedItems.join("\n");
}

function serializeTableCell(cell: JSONContent): string {
  const blocks = cell.content ?? [];
  if (blocks.length === 0) {
    return "";
  }
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === "paragraph") {
      parts.push(serializeInline(block.content, { inTableCell: true }));
    } else {
      parts.push(serializeBlock(block).replace(/\n+/g, "<br>"));
    }
  }
  return parts.join("<br>");
}

function serializeTable(node: JSONContent): string {
  const rows = node.content ?? [];
  if (rows.length === 0) {
    return "";
  }

  const headerRow = rows[0];
  const headerCells = headerRow.content ?? [];
  const colCount = Math.max(
    1,
    ...rows.map((r) => (r.content ?? []).length),
  );

  const alignments: string[] = [];
  for (let c = 0; c < colCount; c += 1) {
    const cell = headerCells[c];
    const align = cell?.attrs?.textAlign ?? null;
    if (align === "center") {
      alignments.push(":---:");
    } else if (align === "left") {
      alignments.push(":---");
    } else if (align === "right") {
      alignments.push("---:");
    } else {
      alignments.push("---");
    }
  }

  const lines: string[] = [];
  for (let r = 0; r < rows.length; r += 1) {
    const rowCells = rows[r].content ?? [];
    const serializedCells: string[] = [];
    for (let c = 0; c < colCount; c += 1) {
      serializedCells.push(rowCells[c] ? serializeTableCell(rowCells[c]) : "");
    }
    lines.push(`| ${serializedCells.join(" | ")} |`);
    if (r === 0) {
      lines.push(`| ${alignments.join(" | ")} |`);
    }
  }

  return lines.join("\n");
}

function serializePrefixLines(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => (line === "" ? prefix.trimEnd() : `${prefix}${line}`))
    .join("\n");
}

function serializeBlock(node: JSONContent): string {
  switch (node.type) {
    case "paragraph":
      return serializeInline(node.content, { atBlockStart: true });

    case "heading": {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level ?? 1)));
      const text = serializeInline(node.content);
      return text.length > 0 ? `${"#".repeat(level)} ${text}` : "#".repeat(level);
    }

    case "bulletList":
      return serializeList(node, "bullet");

    case "orderedList":
      return serializeList(node, "ordered");

    case "taskList":
      return serializeList(node, "task");

    case "blockquote": {
      const inner = serializeBlocks(node.content);
      return inner.length > 0 ? serializePrefixLines(inner, "> ") : ">";
    }

    case "callout": {
      const variant = String(node.attrs?.variant ?? "note");
      const title =
        node.attrs?.title !== undefined && node.attrs?.title !== null
          ? String(node.attrs.title).trim()
          : "";
      const header = title.length > 0 ? `> [!${variant}] ${title}` : `> [!${variant}]`;
      if (isEmptyBlocks(node.content)) {
        return header;
      }
      const inner = serializeBlocks(node.content);
      return `${header}\n${serializePrefixLines(inner, "> ")}`;
    }

    case "toggle": {
      const summary = escapeHtmlText(String(node.attrs?.summary ?? ""));
      if (isEmptyBlocks(node.content)) {
        return `<details>\n<summary>${summary}</summary>\n</details>`;
      }
      const inner = serializeBlocks(node.content);
      return `<details>\n<summary>${summary}</summary>\n\n${inner}\n\n</details>`;
    }

    case "columns": {
      const cols = node.content ?? [];
      const colBlocks = cols.map((col) => {
        const inner = isEmptyBlocks(col.content) ? "" : serializeBlocks(col.content);
        return inner.length > 0 ? `:::column\n${inner}\n:::` : `:::column\n:::`;
      });
      return `:::columns\n${colBlocks.join("\n")}\n:::`;
    }

    case "column": {
      const inner = isEmptyBlocks(node.content) ? "" : serializeBlocks(node.content);
      return inner.length > 0 ? `:::column\n${inner}\n:::` : `:::column\n:::`;
    }

    case "horizontalRule":
      return "---";

    case "codeBlock": {
      const language =
        node.attrs?.language !== undefined && node.attrs?.language !== null
          ? String(node.attrs.language).trim()
          : "";
      const title =
        node.attrs?.title !== undefined && node.attrs?.title !== null
          ? String(node.attrs.title)
          : null;
      const code = (node.content ?? [])
        .map((c) => String(c.text ?? ""))
        .join("");
      const fence = minBacktickFence(code, 3);
      const infoParts: string[] = [];
      if (language.length > 0) {
        infoParts.push(language);
      }
      if (title !== null && title.length > 0) {
        infoParts.push(`title="${escapeQuotedTitle(title)}"`);
      }
      const info = infoParts.join(" ");
      return code.length > 0 ? `${fence}${info}\n${code}\n${fence}` : `${fence}${info}\n${fence}`;
    }

    case "mermaidBlock": {
      const code = String(node.attrs?.code ?? "");
      const fence = minBacktickFence(code, 3);
      return code.length > 0
        ? `${fence}mermaid\n${code}\n${fence}`
        : `${fence}mermaid\n${fence}`;
    }

    case "databaseEmbed": {
      const configYaml = String(node.attrs?.configYaml ?? "").replace(/\n+$/, "");
      const fence = minBacktickFence(configYaml, 3);
      return configYaml.length > 0
        ? `${fence}database\n${configYaml}\n${fence}`
        : `${fence}database\n${fence}`;
    }

    case "bookmark": {
      const payload: Record<string, string> = {
        url: String(node.attrs?.url ?? ""),
      };
      if (node.attrs?.title !== undefined && node.attrs?.title !== null) {
        payload.title = String(node.attrs.title);
      }
      if (node.attrs?.description !== undefined && node.attrs?.description !== null) {
        payload.description = String(node.attrs.description);
      }
      if (node.attrs?.favicon !== undefined && node.attrs?.favicon !== null) {
        payload.favicon = String(node.attrs.favicon);
      }
      const yamlOut = stringifyYaml(payload, { lineWidth: 0 }).trimEnd();
      const fence = minBacktickFence(yamlOut, 3);
      return `${fence}bookmark\n${yamlOut}\n${fence}`;
    }

    case "mathBlock": {
      const latex = String(node.attrs?.latex ?? "").replace(/^\n+|\n+$/g, "");
      return `$$\n${latex}\n$$`;
    }

    case "table":
      return serializeTable(node);

    case "image":
      return serializeImageNode(node);

    case "video":
      return serializeVideoNode(node);

    case "rawBlock":
      return String(node.attrs?.raw ?? "");

    default:
      if (Array.isArray(node.content)) {
        return serializeBlocks(node.content);
      }
      if (typeof node.text === "string") {
        return escapePlainText(node.text, {});
      }
      return "";
  }
}

export function serializeBlocks(nodes: JSONContent[] | undefined): string {
  if (!nodes || nodes.length === 0 || isEmptyBlocks(nodes)) {
    return "";
  }
  const parts: string[] = [];
  for (const node of nodes) {
    if (isEmptyParagraph(node)) {
      continue;
    }
    const serialized = serializeBlock(node);
    if (serialized.length > 0) {
      parts.push(serialized);
    }
  }
  return parts.join("\n\n");
}

/**
 * Serializes a Tiptap JSON `doc` back to canonical Markdown while non-destructively
 * patching YAML Frontmatter on `originalRaw` (preserving unknown fields, ordering,
 * comments, and line-ending style).
 */
export function serializeTiptapToMarkdown(
  doc: JSONContent,
  originalRaw: string,
  frontmatterUpdates?: Record<string, unknown | undefined>,
): string {
  const eol = detectLineEnding(originalRaw);
  const patchedSource =
    frontmatterUpdates && Object.keys(frontmatterUpdates).length > 0
      ? patchFrontmatter(originalRaw, frontmatterUpdates)
      : originalRaw;

  const fmBlock = splitFrontmatterBlock(patchedSource);
  const lfBody = serializeBlocks(doc.content);
  const formattedBody = eol === "\r\n" ? lfBody.replace(/\n/g, "\r\n") : lfBody;

  if (fmBlock) {
    const closeEol =
      fmBlock.closeEol !== ""
        ? fmBlock.closeEol
        : formattedBody.length > 0
          ? fmBlock.eol
          : "";
    const fmHeader =
      `${fmBlock.bom}${fmBlock.openDelimiter}${fmBlock.openEol}` +
      `${fmBlock.yamlText}${fmBlock.yamlText.length > 0 ? fmBlock.eol : ""}` +
      `${fmBlock.closeDelimiter}${closeEol}`;

    if (formattedBody.length === 0) {
      return fmHeader;
    }

    const hadLeadingBlankLine =
      fmBlock.body.length === 0 ||
      fmBlock.body.startsWith("\r\n") ||
      fmBlock.body.startsWith("\n");
    const separator = hadLeadingBlankLine ? fmBlock.eol : "";
    return `${fmHeader}${separator}${formattedBody}${fmBlock.eol}`;
  }

  const bom = patchedSource.startsWith("\uFEFF") ? "\uFEFF" : "";
  if (formattedBody.length === 0) {
    return bom;
  }
  return `${bom}${formattedBody}${eol}`;
}
