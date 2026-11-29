import { posToDOMRect, type Editor } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { TextSelection } from "@tiptap/pm/state";
import type { InlineAiAcceptMode } from "../../lib/ai/types";
import { parseMarkdownBodyToDoc } from "../../lib/markdown";
import type { InlineAiTrigger } from "./types";

export interface InlineAiAnchorContext {
  anchorRect: { left: number; top: number; bottom: number } | null;
  noteContext: string;
}

/**
 * Compute viewport anchor coordinates and surrounding text context for an Inline AI trigger.
 */
export function extractInlineAiContext(
  editor: Editor | null,
  trigger: InlineAiTrigger,
  fallbackContent = "",
): InlineAiAnchorContext {
  let anchorRect: { left: number; top: number; bottom: number } | null = null;
  let noteContext = fallbackContent.slice(0, 2000);

  if (editor && !editor.isDestroyed) {
    try {
      const rect = posToDOMRect(
        editor.view,
        trigger.range.from,
        trigger.range.to,
      );
      anchorRect = { left: rect.left, top: rect.top, bottom: rect.bottom };
    } catch {
      anchorRect = null;
    }
    const docSize = editor.state.doc.content.size;
    const start = Math.max(0, trigger.range.from - 1500);
    const end = Math.min(docSize, trigger.range.to + 800);
    noteContext = editor.state.doc.textBetween(start, end, "\n");
  }

  return { anchorRect, noteContext };
}

/**
 * Apply accepted Inline AI Markdown text into a Tiptap/ProseMirror editor
 * as a single isolated history transaction so one Ctrl+Z reverts the full edit.
 */
export function applyInlineAiToEditor(
  editor: Editor,
  trigger: InlineAiTrigger,
  text: string,
  mode: InlineAiAcceptMode,
): boolean {
  if (editor.isDestroyed) {
    return false;
  }
  const normalized = text.trim();
  if (!normalized) {
    return false;
  }

  // Parse body blocks directly without frontmatter stripping so `---`-delimited
  // AI responses (horizontal rules or YAML snippets) are preserved verbatim.
  const docJson = parseMarkdownBodyToDoc(text);
  const parsedDoc = editor.schema.nodeFromJSON(docJson);
  if (parsedDoc.childCount === 0) {
    return false;
  }

  const docSize = editor.state.doc.content.size;
  const from = Math.max(0, Math.min(trigger.range.from, docSize));
  const to = Math.max(from, Math.min(trigger.range.to, docSize));

  let tr = closeHistory(editor.state.tr);

  if (mode === "insert_below") {
    const $to = tr.doc.resolve(to);
    const insertPos = $to.depth >= 1 ? $to.after(1) : tr.doc.content.size;
    tr = tr.insert(insertPos, parsedDoc.content);
    const targetPos = Math.min(
      insertPos + parsedDoc.content.size,
      tr.doc.content.size,
    );
    tr = tr.setSelection(TextSelection.near(tr.doc.resolve(targetPos), -1));
  } else {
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
      const inlineFrag = parsedDoc.firstChild.content;
      if (inlineFrag.size > 0) {
        tr = tr.replaceWith(from, to, inlineFrag);
        const caretPos = Math.min(from + inlineFrag.size, tr.doc.content.size);
        tr = tr.setSelection(TextSelection.near(tr.doc.resolve(caretPos), -1));
      } else {
        tr = tr.delete(from, to);
      }
    } else if (
      from === to &&
      $from.depth === 1 &&
      $from.parent.type.name === "paragraph" &&
      $from.parent.content.size === 0
    ) {
      const blockStart = $from.before(1);
      const blockEnd = $from.after(1);
      tr = tr.replaceWith(blockStart, blockEnd, parsedDoc.content);
      const caretPos = Math.min(
        blockStart + parsedDoc.content.size,
        tr.doc.content.size,
      );
      tr = tr.setSelection(TextSelection.near(tr.doc.resolve(caretPos), -1));
    } else if (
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
      tr = tr.replaceWith(blockStart, blockEnd, parsedDoc.content);
      const caretPos = Math.min(
        blockStart + parsedDoc.content.size,
        tr.doc.content.size,
      );
      tr = tr.setSelection(TextSelection.near(tr.doc.resolve(caretPos), -1));
    } else if (
      from === to &&
      $from.depth > 1 &&
      $from.parent.type.name === "paragraph" &&
      $from.parent.content.size === 0
    ) {
      // Nested empty paragraph whose immediate container (e.g. listItem/taskItem)
      // rejects the leading block type directly: insert below the outer block
      // without deleting existing sibling items/containers.
      const insertPos = $from.after(1);
      tr = tr.insert(insertPos, parsedDoc.content);
      const caretPos = Math.min(
        insertPos + parsedDoc.content.size,
        tr.doc.content.size,
      );
      tr = tr.setSelection(TextSelection.near(tr.doc.resolve(caretPos), -1));
    } else {
      tr = tr.replaceWith(from, to, parsedDoc.content);
      const caretPos = Math.min(
        from + parsedDoc.content.size,
        tr.doc.content.size,
      );
      tr = tr.setSelection(TextSelection.near(tr.doc.resolve(caretPos), -1));
    }
  }

  editor.view.dispatch(tr);
  // Prevent subsequent manual keystrokes from merging into this AI undo group.
  editor.view.dispatch(closeHistory(editor.state.tr));
  editor.view.focus();
  return true;
}
