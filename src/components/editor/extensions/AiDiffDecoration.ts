import { Extension, type Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { InNoteDiffHunk } from "../../../lib/ai/types";

export interface AiDiffHandlers {
  onAcceptHunk?: (id: string) => void;
  onRejectHunk?: (id: string) => void;
}

export interface AiDiffDecorationState {
  hunks: InNoteDiffHunk[];
  handlers: AiDiffHandlers;
  decorations: DecorationSet;
  invalidatedNonce: number;
}

export interface AiDiffDecorationOptions {
  onAiDiffInvalidated?: () => void;
}

export type AiDiffDecorationMeta =
  | {
      type: "set";
      hunks: InNoteDiffHunk[];
      handlers?: AiDiffHandlers;
    }
  | {
      type: "clear";
      commit?: boolean;
    };

export const aiDiffDecorationPluginKey = new PluginKey<AiDiffDecorationState>(
  "aiDiffDecoration",
);

const widgetAbortControllers = new WeakMap<Node, AbortController>();
let widgetRenderGeneration = 0;

function isBlockPreviewText(text: string): boolean {
  if (text.includes("\n")) {
    return true;
  }
  const trimmed = text.trimStart();
  return /^(#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s|```|---$|\$\$|:::|\|)/.test(
    trimmed,
  );
}

function appendFormattedPreviewLines(
  container: HTMLElement,
  insertedText: string,
  inlineOnly: boolean,
  useBlockTags: boolean,
): void {
  if (inlineOnly) {
    const span = document.createElement("span");
    span.className = "mn-ai-diff-add-text";
    span.textContent = insertedText;
    container.appendChild(span);
    return;
  }

  const lines = insertedText.replace(/\r\n/g, "\n").split("\n");
  let inCodeFence = false;
  let codeBuffer: string[] = [];

  const flushCode = () => {
    if (codeBuffer.length === 0) {
      return;
    }
    const codeEl = document.createElement(useBlockTags ? "pre" : "code");
    codeEl.className = useBlockTags
      ? "mn-ai-diff-preview-code"
      : "mn-ai-diff-preview-code mn-ai-diff-preview-phrasing";
    codeEl.textContent = codeBuffer.join("\n");
    container.appendChild(codeEl);
    codeBuffer = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      if (inCodeFence) {
        flushCode();
        inCodeFence = false;
      } else {
        inCodeFence = true;
      }
      continue;
    }
    if (inCodeFence) {
      codeBuffer.push(line);
      continue;
    }

    if (trimmed.length === 0) {
      continue;
    }

    const headingMatch = line.match(/^\s*(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      const headingEl = document.createElement(useBlockTags ? "div" : "span");
      headingEl.className = useBlockTags
        ? "mn-ai-diff-preview-heading"
        : "mn-ai-diff-preview-heading mn-ai-diff-preview-phrasing";
      headingEl.textContent = headingMatch[2];
      container.appendChild(headingEl);
      continue;
    }

    const lineEl = document.createElement(useBlockTags ? "div" : "span");
    lineEl.className = useBlockTags
      ? "mn-ai-diff-preview-line"
      : "mn-ai-diff-preview-line mn-ai-diff-preview-phrasing";
    lineEl.textContent = line;
    container.appendChild(lineEl);
  }

  if (inCodeFence) {
    flushCode();
  }

  if (container.childElementCount === 0) {
    const fallback = document.createElement(useBlockTags ? "div" : "span");
    fallback.className = useBlockTags
      ? "mn-ai-diff-preview-line"
      : "mn-ai-diff-preview-line mn-ai-diff-preview-phrasing";
    fallback.textContent = insertedText;
    container.appendChild(fallback);
  }
}

function createHunkWidgetElement(
  hunk: InNoteDiffHunk,
  handlers: AiDiffHandlers,
  isBlockLevel: boolean,
  isDepthZero: boolean,
  showActions: boolean,
): HTMLElement {
  const controller = new AbortController();
  const hasInsertion = hunk.insertedText.length > 0;
  const useDiv = isDepthZero && (isBlockLevel || !hasInsertion);
  const root = document.createElement(useDiv ? "div" : "span");
  root.contentEditable = "false";
  root.setAttribute("data-hunk-id", hunk.id);
  root.setAttribute("data-hunk-status", hunk.status);

  if (!hasInsertion) {
    root.className = "mn-ai-diff-action-pill";
  } else if (hunk.kind === "inline") {
    root.className = "mn-ai-diff-add";
    appendFormattedPreviewLines(root, hunk.insertedText, true, useDiv);
  } else if (isBlockLevel) {
    root.className = isDepthZero
      ? "mn-ai-diff-add-block"
      : "mn-ai-diff-add mn-ai-diff-add-block";
    appendFormattedPreviewLines(root, hunk.insertedText, false, useDiv);
  } else {
    root.className = "mn-ai-diff-add";
    appendFormattedPreviewLines(root, hunk.insertedText, true, useDiv);
  }

  if (showActions) {
    const actions = document.createElement("span");
    actions.className = "mn-ai-diff-actions";

    const stopMouseDown = (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
    };

    if (handlers.onAcceptHunk) {
      const acceptBtn = document.createElement("button");
      acceptBtn.type = "button";
      acceptBtn.className = "mn-ai-diff-action-btn mn-ai-diff-action-accept";
      acceptBtn.textContent = hunk.status === "accepted" ? "已采纳" : "采纳";
      acceptBtn.setAttribute("aria-label", `采纳修改 ${hunk.id}`);
      if (hunk.status === "accepted") {
        acceptBtn.setAttribute("data-active", "true");
      }
      acceptBtn.addEventListener("mousedown", stopMouseDown, {
        signal: controller.signal,
      });
      acceptBtn.addEventListener(
        "click",
        (event) => {
          event.preventDefault();
          event.stopPropagation();
          handlers.onAcceptHunk?.(hunk.id);
        },
        { signal: controller.signal },
      );
      actions.appendChild(acceptBtn);
    }

    if (handlers.onRejectHunk) {
      const rejectBtn = document.createElement("button");
      rejectBtn.type = "button";
      rejectBtn.className = "mn-ai-diff-action-btn mn-ai-diff-action-reject";
      rejectBtn.textContent = "拒绝";
      rejectBtn.setAttribute("aria-label", `拒绝修改 ${hunk.id}`);
      rejectBtn.addEventListener("mousedown", stopMouseDown, {
        signal: controller.signal,
      });
      rejectBtn.addEventListener(
        "click",
        (event) => {
          event.preventDefault();
          event.stopPropagation();
          handlers.onRejectHunk?.(hunk.id);
        },
        { signal: controller.signal },
      );
      actions.appendChild(rejectBtn);
    }

    if (actions.childElementCount > 0) {
      root.appendChild(actions);
    }
  }

  widgetAbortControllers.set(root, controller);
  return root;
}

function addDeletionDecorations(
  doc: PMNode,
  hunk: InNoteDiffHunk,
  pmFrom: number,
  pmTo: number,
  decorations: Decoration[],
): void {
  if (pmFrom >= pmTo || hunk.deletedText.length === 0) {
    return;
  }

  if (hunk.kind === "inline") {
    decorations.push(
      Decoration.inline(pmFrom, pmTo, {
        class: "mn-ai-diff-del",
        "data-hunk-id": hunk.id,
        "data-hunk-status": hunk.status,
      }),
    );
    return;
  }

  let matchedBlockCount = 0;
  doc.forEach((node, offset) => {
    const end = offset + node.nodeSize;
    if (offset >= pmFrom && end <= pmTo) {
      matchedBlockCount += 1;
      decorations.push(
        Decoration.node(offset, end, {
          class: "mn-ai-diff-del-block",
          "data-hunk-id": hunk.id,
          "data-hunk-status": hunk.status,
        }),
      );
    }
  });

  if (matchedBlockCount > 0) {
    return;
  }

  const exactNode = doc.nodeAt(pmFrom);
  if (
    exactNode &&
    !exactNode.isInline &&
    pmFrom + exactNode.nodeSize === pmTo
  ) {
    decorations.push(
      Decoration.node(pmFrom, pmTo, {
        class: "mn-ai-diff-del-block",
        "data-hunk-id": hunk.id,
        "data-hunk-status": hunk.status,
      }),
    );
    return;
  }

  const $from = doc.resolve(pmFrom);
  const $to = doc.resolve(pmTo);
  if ($from.sameParent($to) && $from.parent.isTextblock) {
    decorations.push(
      Decoration.inline(pmFrom, pmTo, {
        class: "mn-ai-diff-del",
        "data-hunk-id": hunk.id,
        "data-hunk-status": hunk.status,
      }),
    );
  }

  doc.nodesBetween(pmFrom, pmTo, (node, pos) => {
    if (node.isInline && !node.isText) {
      const nodeEnd = pos + node.nodeSize;
      if (pos >= pmFrom && nodeEnd <= pmTo) {
        decorations.push(
          Decoration.node(pos, nodeEnd, {
            class: "mn-ai-diff-del",
            "data-hunk-id": hunk.id,
            "data-hunk-status": hunk.status,
          }),
        );
      }
    }
  });
}

function buildAiDiffDecorations(
  doc: PMNode,
  hunks: InNoteDiffHunk[],
  handlers: AiDiffHandlers,
): DecorationSet {
  const activeHunks = hunks.filter((h) => h.status !== "rejected");
  if (activeHunks.length === 0) {
    return DecorationSet.empty;
  }

  widgetRenderGeneration += 1;
  const renderGen = widgetRenderGeneration;
  const hasHandlers = Boolean(handlers.onAcceptHunk || handlers.onRejectHunk);
  const showActions = hasHandlers;
  const docSize = doc.content.size;
  const decorations: Decoration[] = [];

  for (const hunk of activeHunks) {
    const pmFrom = Math.max(0, Math.min(hunk.pmFrom, docSize));
    const pmTo = Math.max(pmFrom, Math.min(hunk.pmTo, docSize));

    addDeletionDecorations(doc, hunk, pmFrom, pmTo, decorations);

    const hasInsertion = hunk.insertedText.length > 0;
    if (!hasInsertion && !showActions) {
      continue;
    }

    const $to = doc.resolve(pmTo);
    const isDepthZero = $to.depth === 0;
    const isBlockLevel =
      hunk.kind === "block" ||
      (hunk.kind === "slice" &&
        (isDepthZero || isBlockPreviewText(hunk.insertedText)));

    decorations.push(
      Decoration.widget(
        pmTo,
        () =>
          createHunkWidgetElement(
            hunk,
            handlers,
            isBlockLevel,
            isDepthZero,
            showActions,
          ),
        {
          key: `ai-diff-${renderGen}-${hunk.id}-${hunk.status}`,
          side: pmTo === 0 && isDepthZero ? -1 : 1,
          ignoreSelection: true,
          stopEvent: () => true,
          destroy: (domNode) => {
            const controller = widgetAbortControllers.get(domNode);
            if (controller) {
              controller.abort();
              widgetAbortControllers.delete(domNode);
            }
          },
        },
      ),
    );
  }

  return DecorationSet.create(doc, decorations);
}

export function setAiDiffDecorations(
  editor: Editor,
  hunks: InNoteDiffHunk[],
  handlers?: AiDiffHandlers,
): void {
  if (editor.isDestroyed) {
    return;
  }
  const meta: AiDiffDecorationMeta = {
    type: "set",
    hunks,
    handlers,
  };
  editor.view.dispatch(
    editor.state.tr
      .setMeta(aiDiffDecorationPluginKey, meta)
      .setMeta("addToHistory", false),
  );
}

export function clearAiDiffDecorations(editor: Editor): void {
  if (editor.isDestroyed) {
    return;
  }
  const current = aiDiffDecorationPluginKey.getState(editor.state);
  if (!current || current.hunks.length === 0) {
    return;
  }
  const meta: AiDiffDecorationMeta = {
    type: "clear",
    commit: false,
  };
  editor.view.dispatch(
    editor.state.tr
      .setMeta(aiDiffDecorationPluginKey, meta)
      .setMeta("addToHistory", false),
  );
}

export const AiDiffDecoration = Extension.create<AiDiffDecorationOptions>({
  name: "aiDiffDecoration",

  addOptions() {
    return {
      onAiDiffInvalidated: undefined,
    };
  },

  addProseMirrorPlugins() {
    const options = this.options;

    return [
      new Plugin<AiDiffDecorationState>({
        key: aiDiffDecorationPluginKey,
        state: {
          init: () => ({
            hunks: [],
            handlers: {},
            decorations: DecorationSet.empty,
            invalidatedNonce: 0,
          }),
          apply: (tr, prev, _oldState, newState) => {
            const meta = tr.getMeta(aiDiffDecorationPluginKey) as
              | AiDiffDecorationMeta
              | undefined;

            if (meta?.type === "set") {
              const nextHandlers = meta.handlers ?? {};
              return {
                hunks: meta.hunks,
                handlers: nextHandlers,
                decorations: buildAiDiffDecorations(
                  newState.doc,
                  meta.hunks,
                  nextHandlers,
                ),
                invalidatedNonce: prev.invalidatedNonce,
              };
            }

            if (meta?.type === "clear") {
              return {
                hunks: [],
                handlers: {},
                decorations: DecorationSet.empty,
                invalidatedNonce: prev.invalidatedNonce,
              };
            }

            if (tr.docChanged && prev.hunks.length > 0) {
              return {
                hunks: [],
                handlers: {},
                decorations: DecorationSet.empty,
                invalidatedNonce: prev.invalidatedNonce + 1,
              };
            }

            return prev;
          },
        },
        props: {
          decorations(state) {
            return (
              aiDiffDecorationPluginKey.getState(state)?.decorations ??
              DecorationSet.empty
            );
          },
        },
        view() {
          return {
            update(view, prevState) {
              const prev = aiDiffDecorationPluginKey.getState(prevState);
              const next = aiDiffDecorationPluginKey.getState(view.state);
              if (
                prev &&
                next &&
                next.invalidatedNonce > prev.invalidatedNonce
              ) {
                options.onAiDiffInvalidated?.();
              }
            },
          };
        },
      }),
    ];
  },
});
