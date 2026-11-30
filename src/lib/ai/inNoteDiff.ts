import type { Editor } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { Fragment, Slice, type Node as PMNode } from "@tiptap/pm/model";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import { diffArrays, diffWordsWithSpace } from "diff";
import {
  aiDiffDecorationPluginKey,
  type AiDiffDecorationMeta,
} from "../../components/editor/extensions/AiDiffDecoration";
import type { InlineAiTrigger } from "../../components/editor/types";
import { parseMarkdownBodyToDoc, serializeBlocks } from "../markdown";
import type { JSONContent } from "../markdown/types";
import type { InNoteDiffHunk, InNoteEditScope } from "./types";

export interface ResolvedEditTarget {
  scope: InNoteEditScope;
  from: number;
  to: number;
  originalMarkdown: string;
  isPlainInline: boolean;
  blockCount: number;
}

interface TopLevelBlockSlice {
  from: number;
  to: number;
  markdown: string;
  isEmptyParagraph: boolean;
}

/**
 * Return true strictly when `[from, to]` stays inside a single `paragraph` textblock
 * with zero inline marks and zero inline non-text atom nodes.
 */
export function isPlainSingleParagraphSlice(
  doc: PMNode,
  from: number,
  to: number,
): boolean {
  if (from < 0 || to > doc.content.size || from > to) {
    return false;
  }
  const $from = doc.resolve(from);
  const $to = doc.resolve(to);
  if (
    !$from.sameParent($to) ||
    $from.parent.type.name !== "paragraph" ||
    !$from.parent.isTextblock
  ) {
    return false;
  }

  if (from === to) {
    return $from.marks().length === 0;
  }

  const parentStart = $from.start($from.depth);
  const relFrom = from - parentStart;
  const relTo = to - parentStart;

  let offset = 0;
  let plain = true;
  $from.parent.forEach((child) => {
    if (!plain) {
      return;
    }
    const childStart = offset;
    const childEnd = offset + child.nodeSize;
    offset = childEnd;
    if (childEnd <= relFrom || childStart >= relTo) {
      return;
    }
    if (!child.isText || child.marks.length > 0) {
      plain = false;
    }
  });

  return plain;
}

function isPlainSingleParagraphDoc(pmDoc: PMNode): boolean {
  if (pmDoc.childCount !== 1) {
    return false;
  }
  const first = pmDoc.firstChild;
  if (!first || first.type.name !== "paragraph" || !first.isTextblock) {
    return false;
  }
  let plain = true;
  first.forEach((child) => {
    if (!child.isText || child.marks.length > 0) {
      plain = false;
    }
  });
  return plain;
}

function collectTopLevelBlocksInRange(
  doc: PMNode,
  from: number,
  to: number,
): TopLevelBlockSlice[] {
  const blocks: TopLevelBlockSlice[] = [];
  doc.forEach((node, offset) => {
    const end = offset + node.nodeSize;
    const overlaps =
      from === to ? offset <= from && from <= end : offset < to && end > from;
    if (!overlaps) {
      return;
    }
    const markdown = serializeBlocks([node.toJSON() as JSONContent]);
    const isEmptyParagraph =
      node.type.name === "paragraph" && node.content.size === 0;
    blocks.push({
      from: offset,
      to: end,
      markdown,
      isEmptyParagraph,
    });
  });
  return blocks;
}

function serializeIntraParagraphRange(
  doc: PMNode,
  from: number,
  to: number,
): string {
  if (from >= to) {
    return "";
  }
  const $from = doc.resolve(from);
  const parentStart = $from.start($from.depth);
  const frag = $from.parent.content.cut(from - parentStart, to - parentStart);
  const paraJson: JSONContent = {
    type: "paragraph",
    content: (frag.toJSON() as JSONContent[] | null) ?? [],
  };
  return serializeBlocks([paraJson]);
}

function snapRangeToTopLevelBlocks(
  doc: PMNode,
  rawFrom: number,
  rawTo: number,
): {
  from: number;
  to: number;
  blocks: TopLevelBlockSlice[];
} {
  const docSize = doc.content.size;
  const from = Math.max(0, Math.min(rawFrom, docSize));
  const to = Math.max(from, Math.min(rawTo, docSize));

  if (from === to) {
    const $pos = doc.resolve(from);
    if ($pos.depth >= 1) {
      const bFrom = $pos.before(1);
      const bTo = $pos.after(1);
      return {
        from: bFrom,
        to: bTo,
        blocks: collectTopLevelBlocksInRange(doc, bFrom, bTo),
      };
    }
    const nodeAt = doc.nodeAt(from);
    if (nodeAt) {
      return {
        from,
        to: from + nodeAt.nodeSize,
        blocks: collectTopLevelBlocksInRange(doc, from, from + nodeAt.nodeSize),
      };
    }
    return {
      from: 0,
      to: docSize,
      blocks: collectTopLevelBlocksInRange(doc, 0, docSize),
    };
  }

  const blocks = collectTopLevelBlocksInRange(doc, from, to);
  if (blocks.length === 0) {
    return { from: 0, to: docSize, blocks: collectTopLevelBlocksInRange(doc, 0, docSize) };
  }
  return {
    from: blocks[0].from,
    to: blocks[blocks.length - 1].to,
    blocks,
  };
}

export function resolveEditTargetRange(
  editor: Editor,
  trigger: InlineAiTrigger,
  scope: InNoteEditScope,
): ResolvedEditTarget {
  const doc = editor.state.doc;
  const docSize = doc.content.size;
  const rawFrom = Math.max(0, Math.min(trigger.range.from, docSize));
  const rawTo = Math.max(rawFrom, Math.min(trigger.range.to, docSize));

  if (scope === "whole_note") {
    const originalMarkdown = serializeBlocks(
      (editor.getJSON().content as JSONContent[] | undefined) ?? [],
    );
    return {
      scope,
      from: 0,
      to: docSize,
      originalMarkdown,
      isPlainInline: false,
      blockCount: doc.childCount,
    };
  }

  if (scope === "cursor") {
    const plain = isPlainSingleParagraphSlice(doc, rawFrom, rawFrom);
    return {
      scope,
      from: rawFrom,
      to: rawFrom,
      originalMarkdown: "",
      isPlainInline: plain,
      blockCount: 0,
    };
  }

  if (scope === "paragraph") {
    const $pos = doc.resolve(rawFrom);
    if (
      $pos.depth >= 1 &&
      $pos.parent.type.name === "paragraph" &&
      $pos.parent.isTextblock
    ) {
      const from = $pos.start($pos.depth);
      const to = $pos.end($pos.depth);
      const originalMarkdown = serializeBlocks([
        $pos.parent.toJSON() as JSONContent,
      ]);
      return {
        scope,
        from,
        to,
        originalMarkdown,
        isPlainInline: isPlainSingleParagraphSlice(doc, from, to),
        blockCount: 1,
      };
    }

    if ($pos.depth >= 1) {
      const from = $pos.before($pos.depth);
      const to = $pos.after($pos.depth);
      const blockNode = doc.nodeAt(from);
      const originalMarkdown = blockNode
        ? serializeBlocks([blockNode.toJSON() as JSONContent])
        : "";
      return {
        scope,
        from,
        to,
        originalMarkdown,
        isPlainInline: false,
        blockCount: 1,
      };
    }

    const snapped = snapRangeToTopLevelBlocks(doc, rawFrom, rawFrom);
    return {
      scope,
      from: snapped.from,
      to: snapped.to,
      originalMarkdown: snapped.blocks
        .map((b) => b.markdown)
        .filter((s) => s.length > 0)
        .join("\n\n"),
      isPlainInline: false,
      blockCount: snapped.blocks.length,
    };
  }

  // scope === "selection"
  const $from = doc.resolve(rawFrom);
  const $to = doc.resolve(rawTo);
  if (
    $from.sameParent($to) &&
    $from.parent.type.name === "paragraph" &&
    $from.parent.isTextblock
  ) {
    const originalMarkdown = serializeIntraParagraphRange(doc, rawFrom, rawTo);
    return {
      scope,
      from: rawFrom,
      to: rawTo,
      originalMarkdown,
      isPlainInline: isPlainSingleParagraphSlice(doc, rawFrom, rawTo),
      blockCount: rawFrom === rawTo ? 0 : 1,
    };
  }

  const snapped = snapRangeToTopLevelBlocks(doc, rawFrom, rawTo);
  const originalMarkdown = snapped.blocks
    .map((b) => b.markdown)
    .filter((s) => s.length > 0)
    .join("\n\n");
  return {
    scope,
    from: snapped.from,
    to: snapped.to,
    originalMarkdown,
    isPlainInline: false,
    blockCount: snapped.blocks.length,
  };
}

function summarizeDiffCounts(hunks: InNoteDiffHunk[]): {
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    additions += hunk.insertedText.length;
    deletions += hunk.deletedText.length;
  }
  return { additions, deletions };
}

function preserveSingleLineInlinePadding(
  normalizedProposed: string,
  parsedText: string,
  scope: InNoteEditScope,
): string {
  if (
    (scope === "cursor" || scope === "selection") &&
    !normalizedProposed.includes("\n")
  ) {
    if (normalizedProposed.trim().length === 0) {
      return normalizedProposed;
    }
    const leading = normalizedProposed.match(/^[ \t]*/)?.[0] ?? "";
    const trailing = normalizedProposed.match(/[ \t]*$/)?.[0] ?? "";
    return `${leading}${parsedText}${trailing}`;
  }
  return parsedText;
}

function computePlainInlineHunks(
  baseFrom: number,
  originalText: string,
  proposedText: string,
): InNoteDiffHunk[] {
  const changes = diffWordsWithSpace(originalText, proposedText);
  const hunks: InNoteDiffHunk[] = [];
  let cursorOffset = 0;
  let pending: {
    pmFrom: number;
    pmTo: number;
    deletedText: string;
    insertedText: string;
  } | null = null;

  const flush = () => {
    if (
      pending &&
      (pending.deletedText.length > 0 || pending.insertedText.length > 0)
    ) {
      hunks.push({
        id: `hunk-${hunks.length}`,
        kind: "inline",
        pmFrom: pending.pmFrom,
        pmTo: pending.pmTo,
        deletedText: pending.deletedText,
        insertedText: pending.insertedText,
        status: "pending",
      });
    }
    pending = null;
  };

  for (const part of changes) {
    if (!part.added && !part.removed) {
      flush();
      cursorOffset += part.value.length;
      continue;
    }

    if (!pending) {
      const pos = baseFrom + cursorOffset;
      pending = {
        pmFrom: pos,
        pmTo: pos,
        deletedText: "",
        insertedText: "",
      };
    }

    if (part.removed) {
      pending.deletedText += part.value;
      cursorOffset += part.value.length;
      pending.pmTo = baseFrom + cursorOffset;
    } else if (part.added) {
      pending.insertedText += part.value;
    }
  }

  flush();
  return hunks;
}

function computeBlockDiffHunks(
  doc: PMNode,
  target: ResolvedEditTarget,
  proposedPmDoc: PMNode,
  normalizedProposed: string,
): InNoteDiffHunk[] {
  const origAll = collectTopLevelBlocksInRange(doc, target.from, target.to);
  const origNonEmpty = origAll.filter((b) => !b.isEmptyParagraph);

  const propBlocks: string[] = [];
  if (normalizedProposed.trim().length > 0) {
    proposedPmDoc.forEach((node) => {
      const md = serializeBlocks([node.toJSON() as JSONContent]);
      if (md.length > 0) {
        propBlocks.push(md);
      }
    });
  }

  if (origNonEmpty.length === 0 && propBlocks.length === 0) {
    return [];
  }

  if (origNonEmpty.length === 0 && propBlocks.length > 0) {
    return [
      {
        id: "hunk-0",
        kind: "block",
        pmFrom: target.from,
        pmTo: target.to,
        deletedText: "",
        insertedText: propBlocks.join("\n\n"),
        status: "pending",
      },
    ];
  }

  const origStrings = origNonEmpty.map((b) => b.markdown);
  const parts = diffArrays(origStrings, propBlocks);
  const hunks: InNoteDiffHunk[] = [];

  let origCursor = 0;
  let pending: {
    origStartIdx: number;
    origEndIdx: number;
    deletedBlocks: string[];
    insertedBlocks: string[];
  } | null = null;

  const flush = () => {
    if (!pending) {
      return;
    }
    const { origStartIdx, origEndIdx, deletedBlocks, insertedBlocks } = pending;
    if (deletedBlocks.length === 0 && insertedBlocks.length === 0) {
      pending = null;
      return;
    }

    let pmFrom: number;
    let pmTo: number;
    if (origStartIdx < origEndIdx) {
      pmFrom = origNonEmpty[origStartIdx].from;
      pmTo = origNonEmpty[origEndIdx - 1].to;
    } else if (origStartIdx === 0) {
      pmFrom = origNonEmpty[0].from;
      pmTo = origNonEmpty[0].from;
    } else {
      const anchorPos = origNonEmpty[origStartIdx - 1].to;
      pmFrom = anchorPos;
      pmTo = anchorPos;
    }

    hunks.push({
      id: `hunk-${hunks.length}`,
      kind: "block",
      pmFrom,
      pmTo,
      deletedText: deletedBlocks.join("\n\n"),
      insertedText: insertedBlocks.join("\n\n"),
      status: "pending",
    });
    pending = null;
  };

  for (const part of parts) {
    if (!part.added && !part.removed) {
      flush();
      origCursor += part.value.length;
      continue;
    }

    if (!pending) {
      pending = {
        origStartIdx: origCursor,
        origEndIdx: origCursor,
        deletedBlocks: [],
        insertedBlocks: [],
      };
    }

    if (part.removed) {
      pending.deletedBlocks.push(...part.value);
      origCursor += part.value.length;
      pending.origEndIdx = origCursor;
    } else if (part.added) {
      pending.insertedBlocks.push(...part.value);
    }
  }

  flush();
  return hunks;
}

export function computeInNoteDiffHunks(
  editor: Editor,
  target: ResolvedEditTarget,
  proposedMarkdown: string,
): {
  hunks: InNoteDiffHunk[];
  additions: number;
  deletions: number;
  unchanged: boolean;
} {
  const doc = editor.state.doc;
  const docSize = doc.content.size;
  const from = Math.max(0, Math.min(target.from, docSize));
  const to = Math.max(from, Math.min(target.to, docSize));
  const clampedTarget: ResolvedEditTarget = { ...target, from, to };

  const normalizedProposed = proposedMarkdown
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const proposedDocJson = parseMarkdownBodyToDoc(normalizedProposed);
  const proposedPmDoc = editor.schema.nodeFromJSON(proposedDocJson);

  // Path C: Multi-block / whole-note diff
  if (clampedTarget.scope === "whole_note" || clampedTarget.blockCount >= 2) {
    const hunks = computeBlockDiffHunks(
      doc,
      clampedTarget,
      proposedPmDoc,
      normalizedProposed,
    );
    if (hunks.length === 0) {
      return { hunks: [], additions: 0, deletions: 0, unchanged: true };
    }
    const { additions, deletions } = summarizeDiffCounts(hunks);
    return { hunks, additions, deletions, unchanged: false };
  }

  // Path A: Plain-text inline fast-path
  const canUsePlainInline =
    clampedTarget.isPlainInline &&
    isPlainSingleParagraphSlice(doc, from, to) &&
    isPlainSingleParagraphDoc(proposedPmDoc);

  if (canUsePlainInline) {
    const originalText = doc.textBetween(from, to);
    const parsedInner = proposedPmDoc.firstChild?.textContent ?? "";
    const proposedText =
      normalizedProposed.trim().length === 0
        ? ""
        : preserveSingleLineInlinePadding(
            normalizedProposed,
            parsedInner,
            clampedTarget.scope,
          );

    if (originalText === proposedText) {
      return { hunks: [], additions: 0, deletions: 0, unchanged: true };
    }

    const hunks = computePlainInlineHunks(from, originalText, proposedText);
    if (hunks.length === 0) {
      return { hunks: [], additions: 0, deletions: 0, unchanged: true };
    }
    const { additions, deletions } = summarizeDiffCounts(hunks);
    return { hunks, additions, deletions, unchanged: false };
  }

  // Path B: Atomic slice escalation (marks, inline atoms, multi-block output, or non-paragraph block)
  const canonicalProposed =
    normalizedProposed.trim().length === 0
      ? ""
      : serializeBlocks(
          (proposedPmDoc.toJSON().content as JSONContent[] | undefined) ?? [],
        );

  if (clampedTarget.originalMarkdown === canonicalProposed) {
    return { hunks: [], additions: 0, deletions: 0, unchanged: true };
  }

  if (
    from === to &&
    normalizedProposed.trim().length === 0
  ) {
    return { hunks: [], additions: 0, deletions: 0, unchanged: true };
  }

  let pmFrom = from;
  let pmTo = to;

  // If the full content of a paragraph is targeted and the proposed output contains
  // block-level structures (e.g. headings or lists), promote to the enclosing block
  // boundaries when the parent container accepts those blocks.
  const proposedIsSingleParagraph =
    proposedPmDoc.childCount === 1 &&
    proposedPmDoc.firstChild?.type.name === "paragraph";

  if (!proposedIsSingleParagraph && from < to) {
    const $from = doc.resolve(from);
    const $to = doc.resolve(to);
    if (
      $from.sameParent($to) &&
      $from.parent.type.name === "paragraph" &&
      from === $from.start($from.depth) &&
      to === $from.end($from.depth)
    ) {
      if ($from.depth === 1) {
        pmFrom = $from.before(1);
        pmTo = $from.after(1);
      } else if (
        $from.depth > 1 &&
        $from
          .node($from.depth - 1)
          .canReplace(
            $from.index($from.depth - 1),
            $from.index($from.depth - 1) + 1,
            proposedPmDoc.content,
          )
      ) {
        pmFrom = $from.before($from.depth);
        pmTo = $from.after($from.depth);
      }
    }
  }

  const insertedText =
    clampedTarget.scope === "cursor" || clampedTarget.scope === "selection"
      ? normalizedProposed.trim().length === 0
        ? ""
        : normalizedProposed.replace(/^\n+|\n+$/g, "")
      : normalizedProposed.trim();

  const hunk: InNoteDiffHunk = {
    id: "hunk-0",
    kind: "slice",
    pmFrom,
    pmTo,
    deletedText: clampedTarget.originalMarkdown,
    insertedText,
    status: "pending",
  };
  const { additions, deletions } = summarizeDiffCounts([hunk]);
  return {
    hunks: [hunk],
    additions,
    deletions,
    unchanged: false,
  };
}

function applyParsedSliceHunk(
  tr: Transaction,
  editor: Editor,
  from: number,
  to: number,
  insertedText: string,
): { tr: Transaction; caretAnchor: number } {
  const trimmed = insertedText.trim();
  if (trimmed.length === 0) {
    if (from === 0 && to === tr.doc.content.size) {
      const emptyPara = editor.schema.nodes.paragraph?.create();
      if (emptyPara) {
        const nextTr = tr.replaceWith(from, to, emptyPara);
        return { tr: nextTr, caretAnchor: 1 };
      }
    }
    if (from < to) {
      const nextTr = tr.delete(from, to);
      return { tr: nextTr, caretAnchor: from };
    }
    return { tr, caretAnchor: from };
  }

  const docJson = parseMarkdownBodyToDoc(insertedText);
  const parsedDoc = editor.schema.nodeFromJSON(docJson);
  if (parsedDoc.childCount === 0) {
    return { tr, caretAnchor: from };
  }

  const isSingleParagraph =
    parsedDoc.childCount === 1 &&
    parsedDoc.firstChild?.type.name === "paragraph";
  const $from = tr.doc.resolve(from);
  const $to = tr.doc.resolve(to);

  if (
    isSingleParagraph &&
    parsedDoc.firstChild &&
    $from.sameParent($to) &&
    $from.parent.isTextblock
  ) {
    let inlineFrag = parsedDoc.firstChild.content;
    if (!insertedText.includes("\n") && inlineFrag.size > 0) {
      const leadingWs = insertedText.match(/^[ \t]+/)?.[0] ?? "";
      const trailingWs = insertedText.match(/[ \t]+$/)?.[0] ?? "";
      const fragFirst = inlineFrag.firstChild;
      const fragLast = inlineFrag.lastChild;
      if (
        leadingWs &&
        !(
          fragFirst?.isText &&
          fragFirst.marks.length === 0 &&
          fragFirst.text?.startsWith(leadingWs)
        )
      ) {
        inlineFrag = Fragment.from(editor.schema.text(leadingWs)).append(
          inlineFrag,
        );
      }
      if (
        trailingWs &&
        !(
          fragLast?.isText &&
          fragLast.marks.length === 0 &&
          fragLast.text?.endsWith(trailingWs)
        )
      ) {
        inlineFrag = inlineFrag.append(
          Fragment.from(editor.schema.text(trailingWs)),
        );
      }
    }
    if (inlineFrag.size > 0) {
      const nextTr = tr.replaceWith(from, to, inlineFrag);
      return { tr: nextTr, caretAnchor: from + inlineFrag.size };
    }
    if (from < to) {
      const nextTr = tr.delete(from, to);
      return { tr: nextTr, caretAnchor: from };
    }
    return { tr, caretAnchor: from };
  }

  if (
    from === to &&
    $from.depth === 1 &&
    $from.parent.type.name === "paragraph" &&
    $from.parent.content.size === 0
  ) {
    const blockStart = $from.before(1);
    const blockEnd = $from.after(1);
    const nextTr = tr.replaceWith(blockStart, blockEnd, parsedDoc.content);
    return { tr: nextTr, caretAnchor: blockStart + parsedDoc.content.size };
  }

  if (
    from === to &&
    $from.depth > 1 &&
    $from.parent.type.name === "paragraph" &&
    $from.parent.content.size === 0 &&
    $from
      .node($from.depth - 1)
      .canReplace(
        $from.index($from.depth - 1),
        $from.index($from.depth - 1) + 1,
        parsedDoc.content,
      )
  ) {
    const blockStart = $from.before($from.depth);
    const blockEnd = $from.after($from.depth);
    const nextTr = tr.replaceWith(blockStart, blockEnd, parsedDoc.content);
    return { tr: nextTr, caretAnchor: blockStart + parsedDoc.content.size };
  }

  if (
    from === to &&
    $from.depth > 1 &&
    $from.parent.type.name === "paragraph" &&
    $from.parent.content.size === 0
  ) {
    // Nested empty paragraph whose immediate container (e.g. listItem/taskItem)
    // rejects block types such as headings directly: insert below the outer block.
    const insertPos = $from.after(1);
    const nextTr = tr.insert(insertPos, parsedDoc.content);
    return { tr: nextTr, caretAnchor: insertPos + parsedDoc.content.size };
  }

  if ($from.depth === 0 && $to.depth === 0) {
    const nextTr = tr.replaceWith(from, to, parsedDoc.content);
    return { tr: nextTr, caretAnchor: from + parsedDoc.content.size };
  }

  if ($from.sameParent($to) && $from.parent.isTextblock) {
    const fullParagraphContent =
      from === $from.start($from.depth) && to === $from.end($from.depth);
    if (fullParagraphContent) {
      if ($from.depth === 1) {
        const blockStart = $from.before(1);
        const blockEnd = $from.after(1);
        const nextTr = tr.replaceWith(blockStart, blockEnd, parsedDoc.content);
        return { tr: nextTr, caretAnchor: blockStart + parsedDoc.content.size };
      }
      if (
        $from
          .node($from.depth - 1)
          .canReplace(
            $from.index($from.depth - 1),
            $from.index($from.depth - 1) + 1,
            parsedDoc.content,
          )
      ) {
        const blockStart = $from.before($from.depth);
        const blockEnd = $from.after($from.depth);
        const nextTr = tr.replaceWith(blockStart, blockEnd, parsedDoc.content);
        return { tr: nextTr, caretAnchor: blockStart + parsedDoc.content.size };
      }
    }

    // Partial selection or incompatible nested container (e.g. listItem)
    if ($from.depth > 1) {
      let nextTr = tr;
      if (from < to) {
        nextTr = nextTr.delete(from, to);
      }
      const mappedAfterOuter = nextTr.mapping.map($from.after(1));
      nextTr = nextTr.insert(mappedAfterOuter, parsedDoc.content);
      return {
        tr: nextTr,
        caretAnchor: mappedAfterOuter + parsedDoc.content.size,
      };
    }

    // Top-level paragraph partial selection replaced with multi-block markdown
    if (to === $to.end($to.depth)) {
      let nextTr = tr;
      if (from < to) {
        nextTr = nextTr.delete(from, to);
      }
      const insertPos = nextTr.mapping.map($to.after(1));
      nextTr = nextTr.insert(insertPos, parsedDoc.content);
      return { tr: nextTr, caretAnchor: insertPos + parsedDoc.content.size };
    }

    const nextTr = tr.replaceRange(from, to, new Slice(parsedDoc.content, 0, 0));
    return { tr: nextTr, caretAnchor: from + parsedDoc.content.size };
  }

  const nextTr = tr.replaceRange(from, to, new Slice(parsedDoc.content, 0, 0));
  return { tr: nextTr, caretAnchor: from + parsedDoc.content.size };
}

export function applyInNoteDiffHunksToEditor(
  editor: Editor,
  hunks: InNoteDiffHunk[],
  options?: { applyPendingAsAccepted?: boolean },
): boolean {
  if (editor.isDestroyed) {
    return false;
  }

  const applyPending = options?.applyPendingAsAccepted ?? false;
  const accepted = hunks.filter(
    (h) =>
      h.status === "accepted" || (applyPending && h.status === "pending"),
  );
  if (accepted.length === 0) {
    return false;
  }

  // Sort descending by pmFrom (tie-break descending by pmTo) so earlier positions remain valid.
  const sorted = [...accepted].sort((a, b) => {
    if (b.pmFrom !== a.pmFrom) {
      return b.pmFrom - a.pmFrom;
    }
    return b.pmTo - a.pmTo;
  });

  const commitMeta: AiDiffDecorationMeta = { type: "clear", commit: true };
  let tr = closeHistory(editor.state.tr).setMeta(
    aiDiffDecorationPluginKey,
    commitMeta,
  );
  let lastCaretAnchor = sorted[0].pmFrom;

  for (const hunk of sorted) {
    const docSize = tr.doc.content.size;
    const from = Math.max(0, Math.min(hunk.pmFrom, docSize));
    const to = Math.max(from, Math.min(hunk.pmTo, docSize));

    if (hunk.kind === "inline") {
      if (hunk.insertedText.length > 0) {
        tr = tr.replaceWith(from, to, editor.schema.text(hunk.insertedText));
        lastCaretAnchor = from + hunk.insertedText.length;
      } else if (from < to) {
        tr = tr.delete(from, to);
        lastCaretAnchor = from;
      }
      continue;
    }

    const res = applyParsedSliceHunk(tr, editor, from, to, hunk.insertedText);
    tr = res.tr;
    lastCaretAnchor = res.caretAnchor;
  }

  if (!tr.docChanged) {
    return false;
  }

  const clampedAnchor = Math.max(
    0,
    Math.min(lastCaretAnchor, tr.doc.content.size),
  );
  try {
    tr = tr.setSelection(TextSelection.near(tr.doc.resolve(clampedAnchor), -1));
  } catch {
    // Keep ProseMirror's default selection if no text selection is valid at anchor.
  }

  editor.view.dispatch(tr);
  // Isolate this commit from subsequent typing so one Ctrl+Z reverts the full AI edit.
  editor.view.dispatch(closeHistory(editor.state.tr));
  editor.view.focus();
  return true;
}
