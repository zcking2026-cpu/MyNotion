import { Extension, type Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { IndexedNoteBlock } from "../../../lib/ai/types";

export interface AiAnchorHighlightState {
  from: number | null;
  to: number | null;
  decorations: DecorationSet;
}

export interface AiAnchorHighlightStorage {
  timerId: ReturnType<typeof setTimeout> | null;
}

type AiAnchorHighlightMeta =
  | { type: "flash"; from: number; to: number }
  | { type: "clear" };

export const aiAnchorHighlightPluginKey =
  new PluginKey<AiAnchorHighlightState>("aiAnchorHighlight");

const DEFAULT_ANCHOR_FLASH_DURATION_MS = 2600;

function resolveValidNodeRange(
  doc: PMNode,
  rawFrom: number,
  rawTo: number,
): { from: number; to: number } | null {
  const docSize = doc.content.size;
  if (docSize === 0) {
    return null;
  }
  const from = Math.max(0, Math.min(rawFrom, docSize));
  const exact = doc.nodeAt(from);
  if (exact && !exact.isInline && from + exact.nodeSize === rawTo) {
    return { from, to: rawTo };
  }
  const clamped = Math.max(0, Math.min(rawFrom, docSize));
  const $pos = doc.resolve(clamped);
  if ($pos.depth >= 1) {
    const start = $pos.before(1);
    const end = $pos.after(1);
    if (doc.nodeAt(start)) {
      return { from: start, to: end };
    }
  }
  if (exact && !exact.isInline) {
    return { from, to: from + exact.nodeSize };
  }
  return null;
}

function getHighlightStorage(
  editor: Editor,
): AiAnchorHighlightStorage | undefined {
  return (
    editor.storage as unknown as {
      aiAnchorHighlight?: AiAnchorHighlightStorage;
    }
  ).aiAnchorHighlight;
}

function cancelAnchorTimer(storage: AiAnchorHighlightStorage | undefined): void {
  if (storage && storage.timerId !== null) {
    clearTimeout(storage.timerId);
    storage.timerId = null;
  }
}

export function clearEditorBlockAnchor(editor: Editor): void {
  const storage = getHighlightStorage(editor);
  cancelAnchorTimer(storage);
  if (editor.isDestroyed) {
    return;
  }
  const current = aiAnchorHighlightPluginKey.getState(editor.state);
  if (!current || (current.from === null && current.to === null)) {
    return;
  }
  const meta: AiAnchorHighlightMeta = { type: "clear" };
  editor.view.dispatch(
    editor.state.tr
      .setMeta(aiAnchorHighlightPluginKey, meta)
      .setMeta("addToHistory", false),
  );
}

export function flashEditorBlockAnchor(
  editor: Editor,
  block: Pick<IndexedNoteBlock, "from" | "to">,
  durationMs = DEFAULT_ANCHOR_FLASH_DURATION_MS,
): void {
  if (editor.isDestroyed) {
    return;
  }

  const storage = getHighlightStorage(editor);
  cancelAnchorTimer(storage);

  const range = resolveValidNodeRange(editor.state.doc, block.from, block.to);
  if (!range) {
    return;
  }

  const meta: AiAnchorHighlightMeta = {
    type: "flash",
    from: range.from,
    to: range.to,
  };
  editor.view.dispatch(
    editor.state.tr
      .setMeta(aiAnchorHighlightPluginKey, meta)
      .setMeta("addToHistory", false),
  );

  try {
    const domAt =
      editor.view.nodeDOM(range.from) ??
      editor.view.domAtPos(Math.min(range.from + 1, editor.state.doc.content.size))
        .node;
    const targetEl =
      domAt instanceof HTMLElement ? domAt : domAt?.parentElement ?? null;
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    targetEl?.scrollIntoView?.({
      behavior: reducedMotion ? "instant" : "smooth",
      block: "center",
    });
  } catch {
    // Ignore layout/DOM positioning errors in headless or jsdom environments.
  }

  if (durationMs > 0 && storage) {
    storage.timerId = setTimeout(() => {
      storage.timerId = null;
      if (!editor.isDestroyed) {
        clearEditorBlockAnchor(editor);
      }
    }, durationMs);
  }
}

export const AiAnchorHighlight = Extension.create<
  Record<string, never>,
  AiAnchorHighlightStorage
>({
  name: "aiAnchorHighlight",

  addStorage() {
    return {
      timerId: null,
    };
  },

  addProseMirrorPlugins() {
    const storage = this.storage;

    return [
      new Plugin<AiAnchorHighlightState>({
        key: aiAnchorHighlightPluginKey,
        state: {
          init: () => ({
            from: null,
            to: null,
            decorations: DecorationSet.empty,
          }),
          apply: (tr, prev, _oldState, newState) => {
            const meta = tr.getMeta(aiAnchorHighlightPluginKey) as
              | AiAnchorHighlightMeta
              | undefined;

            if (meta?.type === "flash") {
              const range = resolveValidNodeRange(
                newState.doc,
                meta.from,
                meta.to,
              );
              if (!range) {
                return {
                  from: null,
                  to: null,
                  decorations: DecorationSet.empty,
                };
              }
              return {
                from: range.from,
                to: range.to,
                decorations: DecorationSet.create(newState.doc, [
                  Decoration.node(range.from, range.to, {
                    class: "mn-ai-anchor-highlight",
                    "data-ai-anchor-active": "true",
                  }),
                ]),
              };
            }

            if (meta?.type === "clear") {
              return {
                from: null,
                to: null,
                decorations: DecorationSet.empty,
              };
            }

            if (tr.docChanged && prev.from !== null && prev.to !== null) {
              const mappedFrom = tr.mapping.mapResult(prev.from, 1);
              const mappedTo = tr.mapping.mapResult(prev.to, -1);
              if (mappedFrom.deleted && mappedTo.deleted) {
                return {
                  from: null,
                  to: null,
                  decorations: DecorationSet.empty,
                };
              }
              return {
                from: mappedFrom.pos,
                to: mappedTo.pos,
                decorations: prev.decorations.map(tr.mapping, tr.doc),
              };
            }

            return prev;
          },
        },
        props: {
          decorations(state) {
            return (
              aiAnchorHighlightPluginKey.getState(state)?.decorations ??
              DecorationSet.empty
            );
          },
        },
        view() {
          return {
            destroy() {
              cancelAnchorTimer(storage);
            },
          };
        },
      }),
    ];
  },
});
