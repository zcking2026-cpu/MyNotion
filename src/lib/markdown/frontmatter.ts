import { Document, isMap, parseDocument, Scalar } from "yaml";
import type { FrontmatterParseResult } from "./types";

export interface SplitFrontmatterBlock {
  bom: string;
  eol: "\r\n" | "\n";
  openDelimiter: string;
  openEol: string;
  yamlText: string;
  closeDelimiter: string;
  closeEol: string;
  body: string;
  headerEndOffset: number;
}

export function detectLineEnding(raw: string): "\r\n" | "\n" {
  const lfIdx = raw.indexOf("\n");
  if (lfIdx > 0 && raw[lfIdx - 1] === "\r") {
    return "\r\n";
  }
  return "\n";
}

function readNextLine(input: string, start: number): {
  line: string;
  eol: string;
  nextStart: number;
} {
  const lfIdx = input.indexOf("\n", start);
  if (lfIdx === -1) {
    const rawLine = input.slice(start);
    const hasCr = rawLine.endsWith("\r");
    return {
      line: hasCr ? rawLine.slice(0, -1) : rawLine,
      eol: hasCr ? "\r" : "",
      nextStart: input.length,
    };
  }
  const hasCr = lfIdx > start && input[lfIdx - 1] === "\r";
  return {
    line: input.slice(start, hasCr ? lfIdx - 1 : lfIdx),
    eol: hasCr ? "\r\n" : "\n",
    nextStart: lfIdx + 1,
  };
}

/**
 * Splits leading YAML frontmatter (`---` ... `---` or `...`) without altering
 * line endings or modifying surrounding text.
 */
export function splitFrontmatterBlock(raw: string): SplitFrontmatterBlock | null {
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const input = bom ? raw.slice(1) : raw;
  if (input.length === 0) {
    return null;
  }

  const first = readNextLine(input, 0);
  if (first.eol === "" || first.line.trimEnd() !== "---") {
    return null;
  }

  const eol = first.eol === "\r\n" ? "\r\n" : detectLineEnding(input);
  const fmStart = first.nextStart;
  let cursor = fmStart;
  let prevEolLen = 0;

  while (cursor < input.length) {
    const lineStart = cursor;
    const { line, eol: lineEol, nextStart } = readNextLine(input, cursor);
    const trimmed = line.trimEnd();
    if (trimmed === "---" || trimmed === "...") {
      const yamlEnd = lineStart === fmStart ? fmStart : lineStart - prevEolLen;
      const yamlText = input.slice(fmStart, Math.max(fmStart, yamlEnd));
      return {
        bom,
        eol,
        openDelimiter: first.line,
        openEol: first.eol,
        yamlText,
        closeDelimiter: line,
        closeEol: lineEol,
        body: input.slice(nextStart),
        headerEndOffset: bom.length + nextStart,
      };
    }
    if (nextStart === cursor) {
      break;
    }
    prevEolLen = lineEol.length;
    cursor = nextStart;
  }

  return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (typeof a !== typeof b || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    return a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (isPlainRecord(a) && isPlainRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) {
      return false;
    }
    return keysA.every(
      (key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key]),
    );
  }
  return false;
}

function needsDoubleQuotesForFrontmatter(value: string): boolean {
  if (value.includes("\n") || value.includes("\r")) {
    return false;
  }
  return (
    value.includes(": ") ||
    value.endsWith(":") ||
    value.includes('"') ||
    value.includes("?") ||
    value.includes(" #") ||
    value.startsWith("#") ||
    /^(?:true|false|null|~|yes|no|on|off)$/i.test(value) ||
    /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(value)
  );
}

function setDocumentKey(doc: Document, key: string, value: unknown): void {
  if (typeof value === "string" && needsDoubleQuotesForFrontmatter(value)) {
    const scalar = new Scalar(value);
    scalar.type = Scalar.QUOTE_DOUBLE;
    doc.set(key, scalar);
    return;
  }
  doc.set(key, value);
}

function serializeYamlDocument(doc: Document, eol: "\r\n" | "\n"): string {
  const lf = doc
    .toString({
      directives: false,
      lineWidth: 0,
    })
    .replace(/\n+$/, "");
  return eol === "\r\n" ? lf.replace(/\n/g, "\r\n") : lf;
}

function hasDocumentComments(doc: Document): boolean {
  return Boolean(
    doc.commentBefore ||
      doc.comment ||
      doc.contents?.commentBefore ||
      doc.contents?.comment,
  );
}

/**
 * Parses leading YAML Frontmatter using `yaml`'s Document AST.
 */
export function parseFrontmatter(raw: string): FrontmatterParseResult {
  const block = splitFrontmatterBlock(raw);
  if (!block) {
    const body = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
    return {
      frontmatter: {},
      frontmatterRaw: null,
      body,
    };
  }

  if (block.yamlText.trim() === "") {
    return {
      frontmatter: {},
      frontmatterRaw: block.yamlText,
      body: block.body,
    };
  }

  const doc = parseDocument(block.yamlText.replace(/\r\n/g, "\n"));
  if (doc.errors.length === 0 && isMap(doc.contents)) {
    const js = doc.toJS();
    if (isPlainRecord(js)) {
      return {
        frontmatter: js,
        frontmatterRaw: block.yamlText,
        body: block.body,
      };
    }
  }

  return {
    frontmatter: {},
    frontmatterRaw: block.yamlText,
    body: block.body,
  };
}

/**
 * Non-destructively patches YAML Frontmatter via `yaml`'s `parseDocument()` AST,
 * keeping existing key order, unknown fields, comments, and line endings intact.
 */
export function patchFrontmatter(
  raw: string,
  updates: Record<string, unknown | undefined>,
): string {
  const entries = Object.entries(updates);
  if (entries.length === 0) {
    return raw;
  }

  const block = splitFrontmatterBlock(raw);
  const eol = block ? block.eol : detectLineEnding(raw);

  if (!block) {
    const nonDeleted = entries.filter(([, value]) => value !== undefined);
    if (nonDeleted.length === 0) {
      return raw;
    }

    const doc = new Document({});
    for (const [key, value] of nonDeleted) {
      setDocumentKey(doc, key, value);
    }

    const yamlOut = serializeYamlDocument(doc, eol);
    const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
    const body = bom ? raw.slice(1) : raw;
    const header = `${bom}---${eol}${yamlOut}${eol}---${eol}`;

    if (body.length === 0) {
      return header;
    }
    if (body.startsWith("\r\n") || body.startsWith("\n")) {
      return `${header}${body}`;
    }
    return `${header}${eol}${body}`;
  }

  const lfYaml = block.yamlText.replace(/\r\n/g, "\n");
  const doc = parseDocument(lfYaml);
  if (doc.errors.length > 0) {
    return raw;
  }

  const hasAdditions = entries.some(([, value]) => value !== undefined);

  if (doc.contents === null) {
    if (!hasAdditions) {
      return raw;
    }
    const emptyDoc = parseDocument("{}");
    if (isMap(emptyDoc.contents)) {
      emptyDoc.contents.flow = false;
      doc.contents = emptyDoc.contents;
    }
  } else if (!isMap(doc.contents)) {
    return raw;
  }

  const existingJs = isMap(doc.contents) ? doc.toJS() : {};
  const existingRecord = isPlainRecord(existingJs) ? existingJs : {};

  let changed = false;
  for (const [key, value] of entries) {
    if (value === undefined) {
      if (doc.has(key)) {
        doc.delete(key);
        changed = true;
      }
      continue;
    }

    if (
      doc.has(key) &&
      Object.prototype.hasOwnProperty.call(existingRecord, key) &&
      deepEqual(existingRecord[key], value)
    ) {
      continue;
    }
    setDocumentKey(doc, key, value);
    changed = true;
  }

  if (!changed) {
    return raw;
  }

  if (isMap(doc.contents) && doc.contents.items.length === 0 && !hasDocumentComments(doc)) {
    const strippedBody = block.body.replace(/^\r?\n/, "");
    return `${block.bom}${strippedBody}`;
  }

  const yamlOut = serializeYamlDocument(doc, block.eol);
  const closeEol =
    block.closeEol !== "" ? block.closeEol : block.body.length > 0 ? block.eol : "";

  return (
    `${block.bom}${block.openDelimiter}${block.openEol}` +
    `${yamlOut}${block.eol}` +
    `${block.closeDelimiter}${closeEol}${block.body}`
  );
}
