import { posToDOMRect, type Editor } from "@tiptap/core";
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
