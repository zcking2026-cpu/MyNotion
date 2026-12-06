import { Extension, InputRule } from "@tiptap/core";
import { Fragment, type Node as PMNode, type Schema, Slice } from "@tiptap/pm/model";
import {
  type EditorState,
  NodeSelection,
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
} from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import {
  parseInline,
  parseMarkdownBodyToDoc,
  parseTableDelimiterRow,
  serializeBlocks,
  splitTableRow,
} from "../../../lib/markdown";
import type { JSONContent, TableTextAlign } from "../../../lib/markdown/types";
import { isSafeAssetReference } from "../../../lib/tauri";
import { SLASH_MENU_PLUGIN_KEY } from "../SlashMenu";
import { WIKILINK_SUGGESTION_KEY } from "./WikilinkNode";

const LITERAL_CODE_BLOCK_TYPES = new Set([
  "codeBlock",
  "rawBlock",
  "mermaidBlock",
  "mathBlock",
]);

const MARKDOWN_PREFILTER_RE = /[#*_~=`[\]()>\-+.|$<:]/;
const SEMANTIC_HTML_TAG_RE =
  /<(?:h[1-6]|ul|ol|table|strong|b|em|i|a|img|blockquote)\b/i;
const STANDALONE_URL_RE = /^https?:\/\/\S+$/i;

const IME_FALLBACK_PATTERNS: RegExp[] = [
  /^#{1,6}[ \t]+\S/,
  /^>[ \t]+\S/,
  /^[-*+][ \t]+\[[ xX]\][ \t]+/,
  /^[-*+][ \t]+\S/,
  /^\d+[.)][ \t]+\S/,
  /^(?:---|___|\*\*\*)$/,
];

const MARKDOWN_LIVE_PASTE_KEY = new PluginKey("markdownLiveRulesPasteAndKeys");

export interface MarkdownLiveRulesOptions {
  getNotePath: () => string;
  getExternalId?: () => string | null;
}

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function isWhitespace(ch: string | undefined): boolean {
  return Boolean(ch && /\s/.test(ch));
}

function isComposingKeyEvent(event: KeyboardEvent, view?: EditorView): boolean {
  return Boolean(
    view?.composing ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.key === "Process",
  );
}

function isSuggestionActive(state: EditorState): boolean {
  const slashState = SLASH_MENU_PLUGIN_KEY.getState(state) as
    | { active?: boolean }
    | undefined;
  if (slashState?.active) {
    return true;
  }
  const wikilinkState = WIKILINK_SUGGESTION_KEY.getState(state) as
    | { active?: boolean }
    | undefined;
  return Boolean(wikilinkState?.active);
}

/**
 * Returns true when selection or active stored marks sit inside a literal code context
 * (`codeBlock`, `rawBlock`, `mermaidBlock`, `mathBlock`, or inline `code` mark).
 */
export function isInsideLiteralCodeContext(state: EditorState): boolean {
  const { selection } = state;

  if (selection instanceof NodeSelection) {
    if (
      LITERAL_CODE_BLOCK_TYPES.has(selection.node.type.name) ||
      Boolean(selection.node.type.spec.code)
    ) {
      return true;
    }
  }

  for (const $pos of [selection.$from, selection.$to]) {
    for (let depth = $pos.depth; depth >= 0; depth -= 1) {
      const node = $pos.node(depth);
      if (
        LITERAL_CODE_BLOCK_TYPES.has(node.type.name) ||
        Boolean(node.type.spec.code)
      ) {
        return true;
      }
    }
  }

  const codeMark = state.schema.marks.code;
  if (codeMark) {
    if (selection.empty) {
      const activeMarks = state.storedMarks ?? selection.$from.marks();
      if (codeMark.isInSet(activeMarks)) {
        return true;
      }
    } else if (
      (state.storedMarks && codeMark.isInSet(state.storedMarks)) ||
      state.doc.rangeHasMark(selection.from, selection.to, codeMark)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Normalizes Typography em-dash (U+2014) and en-dash (U+2013) substitutions back to
 * ASCII hyphens when validating candidate GFM table delimiter rows.
 */
export function normalizeTypographyDashesForTable(line: string): string {
  return line.replace(/\u2014/g, "--").replace(/\u2013/g, "-");
}

function isSafeLinkHref(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (
    !trimmed ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("\\\\")
  ) {
    return false;
  }
  if (trimmed.startsWith("#")) {
    return true;
  }
  const compact = trimmed.replace(/\s+/g, "");
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(compact)) {
    try {
      const parsed = new URL(trimmed);
      return (
        parsed.protocol === "http:" ||
        parsed.protocol === "https:" ||
        parsed.protocol === "mailto:"
      );
    } catch {
      return false;
    }
  }
  return true;
}

function isSafeImageSource(
  src: string,
  notePath: string,
  externalId: string | null,
): boolean {
  if (externalId) {
    return isSafeAssetReference(src, "untitled.md");
  }
  return isSafeAssetReference(src, notePath);
}

function looksLikeCurrencyMath(latex: string): boolean {
  const trimmed = latex.trim();
  if (!/^\d+(?:[.,]\d+)?(?:\s+[A-Za-z0-9,.;:!?'"()-]+)+$/.test(trimmed)) {
    return false;
  }
  if (/[\\^_{}=<>+*/|]/.test(trimmed)) {
    return false;
  }
  return /\b[A-Za-z]{2,}\b/.test(trimmed);
}

function sanitizeParsedNode(node: JSONContent): JSONContent {
  if (node.type === "mathInline") {
    const latex = String(node.attrs?.latex ?? "");
    if (looksLikeCurrencyMath(latex)) {
      return { type: "text", text: `$${latex}$` };
    }
    return node;
  }

  if (node.type === "text" && node.marks && node.marks.length > 0) {
    const unsafeLink = node.marks.find(
      (m) => m.type === "link" && !isSafeLinkHref(String(m.attrs?.href ?? "")),
    );
    if (unsafeLink) {
      const safeMarks = node.marks.filter((m) => m.type !== "link");
      if (safeMarks.length === 0) {
        return {
          type: "text",
          text: `[${node.text ?? ""}](${String(unsafeLink.attrs?.href ?? "")})`,
        };
      }
      return {
        ...node,
        marks: safeMarks,
      };
    }
    return node;
  }

  if (Array.isArray(node.content)) {
    return {
      ...node,
      content: node.content.map(sanitizeParsedNode),
    };
  }

  return node;
}

function hasSemanticMarkdownNodes(nodes: JSONContent[]): boolean {
  for (const node of nodes) {
    if (node.type === "rawBlock") {
      continue;
    }
    if (node.type !== "paragraph") {
      return true;
    }
    const children = node.content ?? [];
    for (const child of children) {
      if (child.type !== "text" && child.type !== "hardBreak") {
        return true;
      }
      if (child.type === "text" && child.marks && child.marks.length > 0) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Determines whether pasted plain text should be converted via the Markdown parser.
 */
export function shouldConvertPastedMarkdown(plain: string): {
  convert: boolean;
  doc: JSONContent | null;
} {
  if (!plain || !MARKDOWN_PREFILTER_RE.test(plain)) {
    return { convert: false, doc: null };
  }

  const parsed = parseMarkdownBodyToDoc(plain);
  const sanitizedDoc = sanitizeParsedNode(parsed);

  if (!hasSemanticMarkdownNodes(sanitizedDoc.content ?? [])) {
    return { convert: false, doc: null };
  }

  return { convert: true, doc: sanitizedDoc };
}

const QUOTE_CLOSE_PAIRS: Record<string, string> = {
  '"': '"',
  "'": "'",
  "\u201C": "\u201D",
  "\u2018": "\u2019",
};

function parseLinkDestinationAndTitle(rawInside: string): {
  href: string;
  title: string | null;
} | null {
  const trimmed = rawInside.trim();
  if (!trimmed) {
    return null;
  }

  let href = trimmed;
  let title: string | null = null;
  const titleMatch = trimmed.match(
    /^([\s\S]+?)\s+(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|\u201C((?:\\.|[^\u201D\\])*)\u201D|\u2018((?:\\.|[^\u2019\\])*)\u2019)$/,
  );
  if (titleMatch) {
    href = titleMatch[1].trim();
    const rawTitle =
      titleMatch[2] ??
      titleMatch[3] ??
      titleMatch[4] ??
      titleMatch[5] ??
      null;
    title =
      rawTitle !== null
        ? rawTitle.replace(/\\(["'\u201C\u201D\u2018\u2019\\])/g, "$1")
        : null;
  }

  let isAngleBracketed = false;
  if (href.startsWith("<") && href.endsWith(">") && href.length >= 2) {
    href = href.slice(1, -1);
    isAngleBracketed = true;
  }
  if (!href) {
    return null;
  }
  if (!isAngleBracketed && /\s/.test(href)) {
    return null;
  }
  if (isAngleBracketed && /[\r\n<>]/.test(href)) {
    return null;
  }
  return { href, title: title && title.length > 0 ? title : null };
}

function scanBalancedDelimited(
  text: string,
  contentStart: number,
  openChar: string,
  closeChar: string,
  respectQuotes: boolean,
): number {
  let pos = contentStart;
  let depth = 1;
  let expectedCloseQuote: string | null = null;
  while (pos < text.length && depth > 0) {
    const ch = text[pos];
    if (ch === "\\" && pos + 1 < text.length) {
      pos += 2;
      continue;
    }
    if (respectQuotes && expectedCloseQuote !== null) {
      if (ch === expectedCloseQuote) {
        expectedCloseQuote = null;
      }
    } else if (
      respectQuotes &&
      pos > contentStart &&
      isWhitespace(text[pos - 1]) &&
      ch in QUOTE_CLOSE_PAIRS
    ) {
      expectedCloseQuote = QUOTE_CLOSE_PAIRS[ch];
    } else if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return pos;
      }
    }
    pos += 1;
  }
  return -1;
}

interface MatchedMarkdownLink {
  index: number;
  raw: string;
  label: string;
  href: string;
  title: string | null;
}

function matchTrailingMarkdownLink(text: string): MatchedMarkdownLink | null {
  if (!text.endsWith(")")) {
    return null;
  }

  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "[" || text.startsWith("[^", start)) {
      continue;
    }
    if (start > 0 && text[start - 1] === "!" && !isEscapedAt(text, start - 1)) {
      continue;
    }
    if (isEscapedAt(text, start)) {
      continue;
    }

    const closeBracket = scanBalancedDelimited(text, start + 1, "[", "]", false);
    if (closeBracket === -1 || text[closeBracket + 1] !== "(") {
      continue;
    }

    const label = text.slice(start + 1, closeBracket);
    if (label.trim().length === 0) {
      continue;
    }

    const closeParen = scanBalancedDelimited(
      text,
      closeBracket + 2,
      "(",
      ")",
      true,
    );
    if (closeParen !== text.length - 1) {
      continue;
    }

    const parsedDest = parseLinkDestinationAndTitle(
      text.slice(closeBracket + 2, closeParen),
    );
    if (!parsedDest || !isSafeLinkHref(parsedDest.href)) {
      continue;
    }

    return {
      index: start,
      raw: text.slice(start),
      label: label.replace(/\\([[\]\\])/g, "$1"),
      href: parsedDest.href,
      title: parsedDest.title,
    };
  }

  return null;
}

interface MatchedStandaloneImage {
  alt: string;
  src: string;
  title: string | null;
}

function matchStandaloneMarkdownImage(
  text: string,
): MatchedStandaloneImage | null {
  if (!text.startsWith("![") || !text.endsWith(")")) {
    return null;
  }

  const closeBracket = scanBalancedDelimited(text, 2, "[", "]", false);
  if (closeBracket === -1 || text[closeBracket + 1] !== "(") {
    return null;
  }

  const closeParen = scanBalancedDelimited(
    text,
    closeBracket + 2,
    "(",
    ")",
    true,
  );
  if (closeParen !== text.length - 1) {
    return null;
  }

  const parsedDest = parseLinkDestinationAndTitle(
    text.slice(closeBracket + 2, closeParen),
  );
  if (!parsedDest) {
    return null;
  }

  const alt = text.slice(2, closeBracket).replace(/\\([[\]\\])/g, "$1");
  return {
    alt,
    src: parsedDest.href,
    title: parsedDest.title,
  };
}

function matchTrailingHighlight(
  text: string,
): { index: number; raw: string; inner: string } | null {
  if (text.length < 5 || !text.endsWith("==")) {
    return null;
  }
  const closeIdx = text.length - 2;
  if (text[closeIdx - 1] === "=" || isWhitespace(text[closeIdx - 1])) {
    return null;
  }

  for (let idx = closeIdx - 3; idx >= 0; idx -= 1) {
    if (text[idx] !== "=" || text[idx + 1] !== "=") {
      continue;
    }
    if (idx > 0 && (text[idx - 1] === "=" || isEscapedAt(text, idx))) {
      continue;
    }
    if (text[idx + 2] === "=" || isWhitespace(text[idx + 2])) {
      continue;
    }
    const inner = text.slice(idx + 2, closeIdx);
    if (inner.length === 0) {
      continue;
    }
    return {
      index: idx,
      raw: text.slice(idx),
      inner,
    };
  }

  return null;
}

function replaceCurrentParagraphWithAtom(
  state: EditorState,
  atomNode: PMNode,
): boolean {
  const { $from } = state.selection;
  if ($from.parent.type.name !== "paragraph" || $from.depth < 1) {
    return false;
  }
  const parentContainer = $from.node($from.depth - 1);
  const idx = $from.index($from.depth - 1);
  if (!parentContainer.canReplaceWith(idx, idx + 1, atomNode.type)) {
    return false;
  }
  const paraFrom = $from.before($from.depth);
  const paraTo = $from.after($from.depth);
  state.tr.replaceWith(paraFrom, paraTo, atomNode);
  state.tr.setSelection(NodeSelection.create(state.tr.doc, paraFrom));
  state.tr.scrollIntoView();
  return true;
}

function extractParagraphMarkdownSource(node: PMNode): string | null {
  let hasHardBreak = false;
  let hasFormattingOrAtom = false;
  node.forEach((child) => {
    if (child.type.name === "hardBreak") {
      hasHardBreak = true;
    } else if (!child.isText || child.marks.length > 0) {
      hasFormattingOrAtom = true;
    }
  });
  if (hasHardBreak) {
    return null;
  }
  if (!hasFormattingOrAtom) {
    return node.textContent;
  }
  return serializeBlocks([node.toJSON() as JSONContent]);
}

function tryConvertGfmPipeTableOnEnter(view: EditorView): boolean {
  const { state } = view;
  const { selection } = state;
  if (!selection.empty) {
    return false;
  }

  const { $from } = selection;
  if (
    $from.parent.type.name !== "paragraph" ||
    $from.depth < 1 ||
    $from.parentOffset !== $from.parent.content.size
  ) {
    return false;
  }

  const curIdx = $from.index($from.depth - 1);
  if (curIdx < 1) {
    return false;
  }

  const parentContainer = $from.node($from.depth - 1);
  const prevNode = parentContainer.child(curIdx - 1);
  if (prevNode.type.name !== "paragraph") {
    return false;
  }

  const curLine = extractParagraphMarkdownSource($from.parent);
  if (curLine === null) {
    return false;
  }

  const alignments: TableTextAlign[] | null = parseTableDelimiterRow(
    normalizeTypographyDashesForTable(curLine),
  );
  if (!alignments || alignments.length === 0) {
    return false;
  }

  const prevLine = extractParagraphMarkdownSource(prevNode);
  if (prevLine === null) {
    return false;
  }

  const headerCells = splitTableRow(prevLine);
  if (!headerCells || headerCells.length !== alignments.length) {
    return false;
  }

  const { schema } = state;
  const tableType = schema.nodes.table;
  if (
    !tableType ||
    !parentContainer.canReplaceWith(curIdx - 1, curIdx + 1, tableType)
  ) {
    return false;
  }

  const headerRowJson: JSONContent = {
    type: "tableRow",
    content: headerCells.map((cellText, colIdx) => {
      const inline = cellText.length > 0 ? parseInline(cellText) : [];
      const sanitizedInline = inline.map(sanitizeParsedNode);
      return {
        type: "tableHeader",
        attrs: { textAlign: alignments[colIdx] ?? null },
        content: [
          sanitizedInline.length > 0
            ? { type: "paragraph", content: sanitizedInline }
            : { type: "paragraph" },
        ],
      };
    }),
  };

  const bodyRowJson: JSONContent = {
    type: "tableRow",
    content: alignments.map((align) => ({
      type: "tableCell",
      attrs: { textAlign: align ?? null },
      content: [{ type: "paragraph" }],
    })),
  };

  const tableNode = schema.nodeFromJSON({
    type: "table",
    content: [headerRowJson, bodyRowJson],
  });

  const curParaFrom = $from.before($from.depth);
  const replaceFrom = curParaFrom - prevNode.nodeSize;
  const replaceTo = $from.after($from.depth);

  const tr = state.tr.replaceWith(replaceFrom, replaceTo, tableNode);
  const firstBodyCellCaretPos =
    replaceFrom + 1 + tableNode.child(0).nodeSize + 3;
  tr.setSelection(TextSelection.create(tr.doc, firstBodyCellCaretPos));
  tr.scrollIntoView();
  view.dispatch(tr);
  return true;
}

function tryConvertImeBlockTriggerOnEnter(view: EditorView): boolean {
  const { state } = view;
  const { selection } = state;
  if (!selection.empty) {
    return false;
  }

  const { $from } = selection;
  if (
    $from.parent.type.name !== "paragraph" ||
    $from.depth < 1 ||
    $from.parentOffset !== $from.parent.content.size
  ) {
    return false;
  }

  const source = extractParagraphMarkdownSource($from.parent);
  if (!source) {
    return false;
  }

  if (!IME_FALLBACK_PATTERNS.some((re) => re.test(source))) {
    return false;
  }

  const parsedDoc = sanitizeParsedNode(parseMarkdownBodyToDoc(source));
  const rawBlocks = parsedDoc.content ?? [];
  if (rawBlocks.length === 0 || !hasSemanticMarkdownNodes(rawBlocks)) {
    return false;
  }

  const { schema } = state;
  const paragraphType = schema.nodes.paragraph;
  if (!paragraphType) {
    return false;
  }

  const convertedNodes = rawBlocks.map((block) => schema.nodeFromJSON(block));
  const parentContainer = $from.node($from.depth - 1);
  const curIdx = $from.index($from.depth - 1);

  for (const node of convertedNodes) {
    if (!parentContainer.canReplaceWith(curIdx, curIdx + 1, node.type)) {
      return false;
    }
  }
  if (!parentContainer.canReplaceWith(curIdx, curIdx + 1, paragraphType)) {
    return false;
  }

  const trailingPara = paragraphType.create();
  const convertedFragment = Fragment.fromArray(convertedNodes);
  const allNodes = [...convertedNodes, trailingPara];

  const paraFrom = $from.before($from.depth);
  const paraTo = $from.after($from.depth);
  const tr = state.tr.replaceWith(paraFrom, paraTo, allNodes);
  const trailingCaretPos = paraFrom + convertedFragment.size + 1;
  tr.setSelection(TextSelection.create(tr.doc, trailingCaretPos));
  tr.scrollIntoView();
  view.dispatch(tr);
  return true;
}

function tryConvertSpecialBlockOnEnter(view: EditorView): boolean {
  const { state } = view;
  const { selection } = state;
  if (!selection.empty) {
    return false;
  }

  const { $from } = selection;
  if ($from.parent.type.name !== "paragraph" || $from.depth < 1) {
    return false;
  }

  const rawText = $from.parent.textContent;
  const trimmed = rawText.trim();

  if (
    /^```mermaid$/i.test(trimmed) &&
    $from.parentOffset === $from.parent.content.size
  ) {
    const mermaidType = state.schema.nodes.mermaidBlock;
    if (!mermaidType) {
      return false;
    }
    const parentContainer = $from.node($from.depth - 1);
    const idx = $from.index($from.depth - 1);
    if (!parentContainer.canReplaceWith(idx, idx + 1, mermaidType)) {
      return false;
    }
    const paraFrom = $from.before($from.depth);
    const paraTo = $from.after($from.depth);
    const tr = state.tr.replaceWith(
      paraFrom,
      paraTo,
      mermaidType.create({ code: "" }),
    );
    tr.setSelection(NodeSelection.create(tr.doc, paraFrom));
    tr.scrollIntoView();
    view.dispatch(tr);
    return true;
  }

  if (trimmed === "$$" && $from.parent.content.childCount <= 1) {
    const mathBlockType = state.schema.nodes.mathBlock;
    if (!mathBlockType) {
      return false;
    }
    const parentContainer = $from.node($from.depth - 1);
    const idx = $from.index($from.depth - 1);
    if (!parentContainer.canReplaceWith(idx, idx + 1, mathBlockType)) {
      return false;
    }
    const paraFrom = $from.before($from.depth);
    const paraTo = $from.after($from.depth);
    const tr = state.tr.replaceWith(
      paraFrom,
      paraTo,
      mathBlockType.create({ latex: "" }),
    );
    tr.setSelection(NodeSelection.create(tr.doc, paraFrom));
    tr.scrollIntoView();
    view.dispatch(tr);
    return true;
  }

  return false;
}

function insertLiteralPlainText(
  view: EditorView,
  event: ClipboardEvent,
  plain: string,
): boolean {
  const normalized = plain.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const { state } = view;
  const { schema, selection } = state;

  let tr = state.tr;
  if (lines.length <= 1) {
    tr = tr.insertText(normalized, selection.from, selection.to);
  } else {
    const paragraphType = schema.nodes.paragraph;
    if (!paragraphType) {
      return false;
    }
    const paragraphs = lines.map((line) =>
      line.length > 0
        ? paragraphType.create(null, schema.text(line))
        : paragraphType.create(),
    );
    const slice = new Slice(Fragment.fromArray(paragraphs), 1, 1);
    tr = tr.replaceSelection(slice);
  }

  view.dispatch(tr.scrollIntoView());
  event.preventDefault();
  return true;
}

function canReplaceEmptyParagraphWithBlocks(
  state: EditorState,
  blocks: PMNode[],
): boolean {
  const { selection } = state;
  if (!selection.empty) {
    return false;
  }
  const { $from } = selection;
  if (
    $from.parent.type.name !== "paragraph" ||
    $from.parent.content.size !== 0 ||
    $from.depth < 1
  ) {
    return false;
  }
  const parentContainer = $from.node($from.depth - 1);
  const idx = $from.index($from.depth - 1);
  return blocks.every((block) =>
    parentContainer.canReplaceWith(idx, idx + 1, block.type),
  );
}

function jsonBlocksToProseMirrorNodes(
  schema: Schema,
  jsonBlocks: JSONContent[],
): PMNode[] | null {
  try {
    return jsonBlocks.map((block) => schema.nodeFromJSON(block));
  } catch {
    return null;
  }
}

export const MarkdownLiveRules = Extension.create<MarkdownLiveRulesOptions>({
  name: "markdownLiveRules",

  addOptions() {
    return {
      getNotePath: () => "untitled.md",
      getExternalId: () => null,
    };
  },

  addInputRules() {
    const getNotePath = () => this.options.getNotePath();
    const getExternalId = () => this.options.getExternalId?.() ?? null;

    return [
      // 1. Inline Markdown link [label](url)
      new InputRule({
        find: (text) => {
          const matched = matchTrailingMarkdownLink(text);
          if (!matched) {
            return null;
          }
          return {
            index: matched.index,
            text: matched.raw,
            data: matched,
          };
        },
        handler: ({ state, range, match }) => {
          if (isInsideLiteralCodeContext(state)) {
            return null;
          }
          const codeMark = state.schema.marks.code;
          if (codeMark && state.doc.rangeHasMark(range.from, range.to, codeMark)) {
            return null;
          }
          const linkType = state.schema.marks.link;
          if (!linkType) {
            return null;
          }
          const data = (
            match as RegExpMatchArray & { data?: MatchedMarkdownLink }
          ).data;
          if (!data || !isSafeLinkHref(data.href)) {
            return null;
          }

          const resolvedStart = state.doc.resolve(
            Math.min(range.from + 1, range.to),
          );
          const baseMarks = resolvedStart
            .marks()
            .filter((m) => m.type !== linkType && !m.type.spec.code);
          const linkMark = linkType.create({
            href: data.href,
            ...(data.title ? { title: data.title } : {}),
          });
          const textNode = state.schema.text(
            data.label,
            linkMark.addToSet(baseMarks),
          );

          state.tr.replaceWith(range.from, range.to, textNode);
          state.tr.removeStoredMark(linkType);
          state.tr.setMeta("preventAutolink", true);
        },
      }),

      // 2. Standalone block Markdown image ![alt](src)
      new InputRule({
        find: (text) => {
          if (!text.startsWith("![") || !text.endsWith(")")) {
            return null;
          }
          const matched = matchStandaloneMarkdownImage(text);
          if (!matched) {
            return null;
          }
          return {
            index: 0,
            text,
            data: matched,
          };
        },
        handler: ({ state, range, match }) => {
          if (isInsideLiteralCodeContext(state)) {
            return null;
          }
          const codeMark = state.schema.marks.code;
          if (codeMark && state.doc.rangeHasMark(range.from, range.to, codeMark)) {
            return null;
          }
          const { $from } = state.selection;
          if (
            $from.parent.type.name !== "paragraph" ||
            range.from !== $from.start() ||
            $from.parentOffset !== $from.parent.content.size
          ) {
            return null;
          }
          const data = (
            match as RegExpMatchArray & { data?: MatchedStandaloneImage }
          ).data;
          if (
            !data ||
            !isSafeImageSource(data.src, getNotePath(), getExternalId())
          ) {
            return null;
          }
          const imageType = state.schema.nodes.image;
          if (!imageType) {
            return null;
          }
          const imageNode = imageType.create({
            src: data.src,
            alt: data.alt || null,
            title: data.title || null,
            width: null,
          });
          if (!replaceCurrentParagraphWithAtom(state, imageNode)) {
            return null;
          }
        },
      }),

      // 3. Inline highlight ==text==
      new InputRule({
        find: (text) => {
          const matched = matchTrailingHighlight(text);
          if (!matched) {
            return null;
          }
          return {
            index: matched.index,
            text: matched.raw,
            data: matched,
          };
        },
        handler: ({ state, range, match }) => {
          if (isInsideLiteralCodeContext(state)) {
            return null;
          }
          const codeMark = state.schema.marks.code;
          if (codeMark && state.doc.rangeHasMark(range.from, range.to, codeMark)) {
            return null;
          }
          const highlightType = state.schema.marks.highlight;
          if (!highlightType) {
            return null;
          }
          const data = (
            match as RegExpMatchArray & {
              data?: { inner: string };
            }
          ).data;
          if (!data || !data.inner) {
            return null;
          }

          const resolvedInner = state.doc.resolve(
            Math.min(range.from + 2, range.to),
          );
          const baseMarks = resolvedInner
            .marks()
            .filter((m) => m.type !== highlightType && !m.type.spec.code);
          const highlightMark = highlightType.create();
          const textNode = state.schema.text(
            data.inner,
            highlightMark.addToSet(baseMarks),
          );

          state.tr.replaceWith(range.from, range.to, textNode);
          state.tr.removeStoredMark(highlightType);
        },
      }),

      // 4. Mermaid fence ```mermaid + Space or Enter
      new InputRule({
        find: /^```mermaid[ \t\n]$/i,
        handler: ({ state, range }) => {
          if (isInsideLiteralCodeContext(state)) {
            return null;
          }
          const { $from } = state.selection;
          if (
            $from.parent.type.name !== "paragraph" ||
            range.from !== $from.start() ||
            $from.parentOffset !== $from.parent.content.size
          ) {
            return null;
          }
          const mermaidType = state.schema.nodes.mermaidBlock;
          if (!mermaidType) {
            return null;
          }
          if (
            !replaceCurrentParagraphWithAtom(state, mermaidType.create({ code: "" }))
          ) {
            return null;
          }
        },
      }),
    ];
  },

  addProseMirrorPlugins() {
    let literalPasteArmed = false;
    let literalPasteTimer: ReturnType<typeof setTimeout> | null = null;

    const disarmLiteralPaste = (): void => {
      literalPasteArmed = false;
      if (literalPasteTimer !== null) {
        clearTimeout(literalPasteTimer);
        literalPasteTimer = null;
      }
    };

    const armLiteralPaste = (): void => {
      disarmLiteralPaste();
      literalPasteArmed = true;
      literalPasteTimer = setTimeout(() => {
        literalPasteArmed = false;
        literalPasteTimer = null;
      }, 500);
    };

    return [
      new Plugin({
        key: MARKDOWN_LIVE_PASTE_KEY,
        view: () => ({
          destroy: () => {
            disarmLiteralPaste();
          },
        }),
        props: {
          handleKeyDown: (view, event) => {
            if (
              (event.ctrlKey || event.metaKey) &&
              event.shiftKey &&
              event.key.toLowerCase() === "v"
            ) {
              armLiteralPaste();
              return false;
            }

            if (
              event.key !== "Enter" ||
              event.defaultPrevented ||
              event.shiftKey ||
              event.ctrlKey ||
              event.metaKey ||
              event.altKey
            ) {
              return false;
            }

            if (isComposingKeyEvent(event, view)) {
              return false;
            }

            if (isInsideLiteralCodeContext(view.state)) {
              return false;
            }

            if (isSuggestionActive(view.state)) {
              return false;
            }

            if (tryConvertSpecialBlockOnEnter(view)) {
              event.preventDefault();
              return true;
            }

            if (tryConvertGfmPipeTableOnEnter(view)) {
              event.preventDefault();
              return true;
            }

            if (tryConvertImeBlockTriggerOnEnter(view)) {
              event.preventDefault();
              return true;
            }

            return false;
          },

          handlePaste: (view, event) => {
            const clipboard = event.clipboardData;
            if (!clipboard) {
              return false;
            }

            const files = Array.from(clipboard.files ?? []);
            if (files.length > 0) {
              return false;
            }

            const wasLiteralBypass = literalPasteArmed;
            disarmLiteralPaste();

            if (isInsideLiteralCodeContext(view.state)) {
              return false;
            }

            const plain = clipboard.getData("text/plain") ?? "";

            if (wasLiteralBypass) {
              if (!plain) {
                return false;
              }
              return insertLiteralPlainText(view, event, plain);
            }

            if (!plain.trim() || STANDALONE_URL_RE.test(plain.trim())) {
              return false;
            }

            const html = clipboard.getData("text/html") ?? "";
            if (SEMANTIC_HTML_TAG_RE.test(html)) {
              return false;
            }

            const { convert, doc } = shouldConvertPastedMarkdown(plain);
            if (!convert || !doc?.content || doc.content.length === 0) {
              if (
                !html.trim() &&
                !clipboard.getData("vscode-editor-data") &&
                /[*_~=`]/.test(plain)
              ) {
                return insertLiteralPlainText(view, event, plain);
              }
              return false;
            }

            const { state } = view;
            const { schema } = state;

            // Single-line inline-only: insert inline nodes directly at caret
            if (
              !plain.includes("\n") &&
              doc.content.length === 1 &&
              doc.content[0].type === "paragraph"
            ) {
              let paraNode: PMNode;
              try {
                paraNode = schema.nodeFromJSON(doc.content[0]);
              } catch {
                return false;
              }
              if (paraNode.content.size === 0) {
                return false;
              }
              const tr = state.tr.replaceSelection(
                new Slice(paraNode.content, 0, 0),
              );
              if (paraNode.lastChild && paraNode.lastChild.marks.length > 0) {
                tr.setStoredMarks([]);
              }
              view.dispatch(tr.scrollIntoView());
              event.preventDefault();
              return true;
            }

            // Multi-line or block-level: build Fragment and apply in ONE undoable transaction
            const blocks = jsonBlocksToProseMirrorNodes(schema, doc.content);
            if (!blocks || blocks.length === 0) {
              return false;
            }

            const fragment = Fragment.fromArray(blocks);
            let tr = state.tr;

            if (canReplaceEmptyParagraphWithBlocks(state, blocks)) {
              const { $from } = state.selection;
              const from = $from.before($from.depth);
              const to = $from.after($from.depth);
              tr = tr.replaceWith(from, to, fragment);
              const endPos = Math.min(from + fragment.size, tr.doc.content.size);
              try {
                tr = tr.setSelection(
                  Selection.near(tr.doc.resolve(endPos), -1),
                );
              } catch {
                // Keep ProseMirror's post-replace selection if needed.
              }
            } else {
              tr = tr.replaceSelection(new Slice(fragment, 0, 0));
            }

            view.dispatch(tr.scrollIntoView());
            event.preventDefault();
            return true;
          },
        },
      }),
    ];
  },
});
