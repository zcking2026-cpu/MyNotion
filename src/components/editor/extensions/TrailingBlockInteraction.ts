import { Extension, type Editor } from "@tiptap/core";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";

export const BLOCK_ATOM_NODE_NAMES = new Set([
  "image",
  "video",
  "mermaidBlock",
  "mathBlock",
  "bookmark",
  "databaseEmbed",
  "horizontalRule",
  "rawBlock",
]);

export function insertOrFocusParagraphAfter(
  editor: Editor,
  nodePos: number,
  nodeSize: number,
  options?: { alwaysInsert?: boolean },
): boolean {
  if (!editor || editor.isDestroyed || !editor.isEditable) {
    return false;
  }

  const { state, view } = editor;
  const paragraphType = state.schema.nodes.paragraph;
  if (!paragraphType) {
    return false;
  }

  const insertPos = nodePos + nodeSize;
  if (nodePos < 0 || nodeSize <= 0 || insertPos > state.doc.content.size) {
    return false;
  }

  const resolved = state.doc.resolve(insertPos);
  const nextNode = resolved.nodeAfter;

  if (
    !options?.alwaysInsert &&
    nextNode &&
    (nextNode.type.name === "paragraph" || nextNode.isTextblock)
  ) {
    const tr = state.tr
      .setSelection(TextSelection.create(state.doc, insertPos + 1))
      .scrollIntoView();
    view.dispatch(tr);
    view.focus();
    return true;
  }

  let targetInsertPos = insertPos;
  const canInsertHere =
    resolved.parent.contentMatchAt(resolved.index()).matchType(paragraphType) !==
    null;

  if (!canInsertHere) {
    if (resolved.depth < 1) {
      return false;
    }
    const topLevelAfter = resolved.after(1);
    const topResolved = state.doc.resolve(topLevelAfter);
    const canInsertAtTop =
      state.doc
        .contentMatchAt(topResolved.index(0))
        .matchType(paragraphType) !== null;
    if (!canInsertAtTop) {
      return false;
    }
    targetInsertPos = topLevelAfter;
  }

  const tr = state.tr.insert(targetInsertPos, paragraphType.create());
  tr.setSelection(TextSelection.create(tr.doc, targetInsertPos + 1));
  tr.scrollIntoView();
  view.dispatch(tr);
  view.focus();
  return true;
}

export function ensureTrailingParagraphAndFocus(editor: Editor): boolean {
  if (!editor || editor.isDestroyed || !editor.isEditable) {
    return false;
  }

  const { state, view } = editor;
  const { doc } = state;
  const lastChild = doc.lastChild;

  if (
    lastChild &&
    lastChild.type.name === "paragraph" &&
    lastChild.content.size === 0
  ) {
    const targetPos = Math.max(1, doc.content.size - 1);
    const tr = state.tr
      .setSelection(TextSelection.create(doc, targetPos))
      .scrollIntoView();
    view.dispatch(tr);
    view.focus();
    return true;
  }

  const paragraphType = state.schema.nodes.paragraph;
  if (!paragraphType) {
    return false;
  }

  const oldEnd = doc.content.size;
  const tr = state.tr.insert(oldEnd, paragraphType.create());
  tr.setSelection(TextSelection.create(tr.doc, oldEnd + 1));
  tr.scrollIntoView();
  view.dispatch(tr);
  view.focus();
  return true;
}

export const TrailingBlockInteraction = Extension.create({
  name: "trailingBlockInteraction",
  priority: 200,

  addKeyboardShortcuts() {
    return {
      Enter: () => {
        const { selection } = this.editor.state;
        if (
          selection instanceof NodeSelection &&
          BLOCK_ATOM_NODE_NAMES.has(selection.node.type.name)
        ) {
          return insertOrFocusParagraphAfter(
            this.editor,
            selection.from,
            selection.node.nodeSize,
            { alwaysInsert: true },
          );
        }
        return false;
      },
      ArrowDown: () => {
        const { doc, selection } = this.editor.state;
        if (
          selection instanceof NodeSelection &&
          BLOCK_ATOM_NODE_NAMES.has(selection.node.type.name)
        ) {
          const afterPos = selection.from + selection.node.nodeSize;
          const isLastInParent = afterPos === selection.$from.end();
          const isAtDocEnd = afterPos === doc.content.size;
          if (isLastInParent || isAtDocEnd) {
            return insertOrFocusParagraphAfter(
              this.editor,
              selection.from,
              selection.node.nodeSize,
              { alwaysInsert: true },
            );
          }
        }
        return false;
      },
    };
  },
});
