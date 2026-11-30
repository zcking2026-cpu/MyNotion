import type { Editor } from "@tiptap/core";
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import {
  Copy,
  GripVertical,
  Link2,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatShortcutLabel } from "../../lib/shortcuts";
import { useEditorStore } from "../../stores/editorStore";
import { extractHeadingsWithFold, slugifyHeading } from "./extensions/HeadingFold";
import { getNoteStem } from "./extensions/WikilinkNode";
import type { InlineAiTrigger } from "./types";

export interface DragHandleMenuProps {
  editor: Editor | null;
  notePath: string;
  containerRef: React.RefObject<HTMLDivElement | null>;
  onTriggerInlineAi?: (ctx: InlineAiTrigger) => void;
}

interface HoveredBlock {
  pos: number;
  node: PMNode;
  element: HTMLElement;
  top: number;
  left: number;
}

interface DropSlot {
  targetPos: number;
  placement: "before" | "after";
  lineTop: number;
  lineLeft: number;
  lineWidth: number;
}

interface ActiveDragVisual extends DropSlot {
  pointerX: number;
  pointerY: number;
  label: string;
}

interface DragSession {
  sourcePos: number;
  sourceNode: PMNode;
  sourceElement: HTMLElement;
  startX: number;
  startY: number;
  moved: boolean;
  label: string;
  dropSlot: DropSlot | null;
}

type TurnIntoTarget =
  | "paragraph"
  | "heading1"
  | "heading2"
  | "heading3"
  | "bulletList"
  | "orderedList"
  | "taskList"
  | "blockquote"
  | "callout"
  | "toggle"
  | "codeBlock";

const TURN_INTO_OPTIONS: { id: TurnIntoTarget; label: string }[] = [
  { id: "paragraph", label: "Text" },
  { id: "heading1", label: "Heading 1" },
  { id: "heading2", label: "Heading 2" },
  { id: "heading3", label: "Heading 3" },
  { id: "bulletList", label: "Bullet List" },
  { id: "orderedList", label: "Numbered List" },
  { id: "taskList", label: "To-do List" },
  { id: "blockquote", label: "Quote" },
  { id: "callout", label: "Callout" },
  { id: "toggle", label: "Toggle" },
  { id: "codeBlock", label: "Code Block" },
];

const NON_CONVERTIBLE_BLOCK_TYPES = new Set([
  "image",
  "video",
  "mermaidBlock",
  "mathBlock",
  "bookmark",
  "databaseEmbed",
  "rawBlock",
  "horizontalRule",
  "columns",
  "table",
]);

const TEXT_FIRST_LINE_BLOCKS = new Set([
  "paragraph",
  "heading",
  "blockquote",
  "bulletList",
  "orderedList",
  "taskList",
  "toggle",
]);

function readLineHeight(el: HTMLElement | null, fallback = 27): number {
  if (!el) {
    return fallback;
  }
  const computed = window.getComputedStyle(el);
  const rawLineHeight = computed.lineHeight;
  const parsedFontSize = Number.parseFloat(computed.fontSize);
  const parsedLineHeight = Number.parseFloat(rawLineHeight);
  if (Number.isFinite(parsedLineHeight) && parsedLineHeight > 0) {
    if (
      rawLineHeight &&
      !rawLineHeight.endsWith("px") &&
      parsedLineHeight <= 4 &&
      Number.isFinite(parsedFontSize) &&
      parsedFontSize > 0
    ) {
      return parsedLineHeight * parsedFontSize;
    }
    return parsedLineHeight;
  }
  if (Number.isFinite(parsedFontSize) && parsedFontSize > 0) {
    return parsedFontSize * 1.5;
  }
  return fallback;
}

export function computeBlockGutterPosition(
  container: HTMLElement,
  blockElement: HTMLElement,
  node: PMNode,
  editorDom?: HTMLElement | null,
): { top: number; left: number } {
  const visualEl =
    blockElement.matches(".react-renderer") ||
    !blockElement.hasAttribute("data-node-view-wrapper")
      ? (blockElement.querySelector<HTMLElement>(
          ":scope > [data-node-view-wrapper]",
        ) ?? blockElement)
      : blockElement;

  const containerRect = container.getBoundingClientRect();
  const blockRect = visualEl.getBoundingClientRect();
  const minLeft = window.innerWidth < 640 ? -30 : -52;
  const left = Math.max(minLeft, blockRect.left - containerRect.left - 44);

  const nodeName = node.type.name;
  let firstLineOffset: number;

  if (nodeName === "horizontalRule") {
    firstLineOffset = Math.round((blockRect.height - 24) / 2);
  } else if (TEXT_FIRST_LINE_BLOCKS.has(nodeName)) {
    let targetEl = visualEl;
    let innerTopOffset = 0;
    if (
      nodeName === "bulletList" ||
      nodeName === "orderedList" ||
      nodeName === "taskList"
    ) {
      const firstItem = visualEl.querySelector<HTMLElement>(":scope > li");
      const firstLineEl =
        firstItem?.querySelector<HTMLElement>(
          ":scope > p, :scope > div > p, :scope > h1, :scope > h2, :scope > h3",
        ) ??
        firstItem ??
        visualEl;
      targetEl = firstLineEl;
      if (firstLineEl !== visualEl) {
        const firstLineRect = firstLineEl.getBoundingClientRect();
        if (firstLineRect.height > 0) {
          innerTopOffset = Math.max(0, firstLineRect.top - blockRect.top);
        }
      }
    } else if (nodeName === "blockquote") {
      const firstChild = visualEl.querySelector<HTMLElement>(
        ":scope > :first-child",
      );
      const firstLineEl =
        firstChild &&
        (firstChild.matches(".react-renderer") ||
          !firstChild.hasAttribute("data-node-view-wrapper"))
          ? (firstChild.querySelector<HTMLElement>(
              ":scope > [data-node-view-wrapper]",
            ) ?? firstChild)
          : (firstChild ?? visualEl);
      targetEl = firstLineEl;
      if (firstLineEl !== visualEl) {
        const firstLineRect = firstLineEl.getBoundingClientRect();
        if (firstLineRect.height > 0) {
          innerTopOffset = Math.max(0, firstLineRect.top - blockRect.top);
        }
      }
    }
    const lineHeight = readLineHeight(targetEl, 27);
    firstLineOffset =
      Math.max(0, Math.min(16, Math.round((lineHeight - 24) / 2))) +
      innerTopOffset;
  } else {
    const baseLineHeight = readLineHeight(editorDom ?? null, 27);
    firstLineOffset = Math.max(
      0,
      Math.min(10, Math.round((baseLineHeight - 24) / 2)),
    );
  }

  return {
    top: blockRect.top - containerRect.top + firstLineOffset,
    left,
  };
}

function resolveTopLevelBlockAtSelection(
  editor: Editor,
): { pos: number; node: PMNode; element: HTMLElement } | null {
  if (editor.isDestroyed) {
    return null;
  }
  const { doc, selection } = editor.state;
  let blockPos: number | null = null;
  if (selection instanceof NodeSelection && selection.$from.depth === 0) {
    blockPos = selection.from;
  } else if (selection.$from.depth >= 1) {
    blockPos = selection.$from.before(1);
  } else if (doc.childCount > 0) {
    const idx = Math.min(doc.childCount - 1, selection.$from.index(0));
    let offset = 0;
    for (let i = 0; i < idx; i += 1) {
      offset += doc.child(i).nodeSize;
    }
    blockPos = offset;
  }

  if (blockPos === null) {
    return null;
  }

  const node = doc.nodeAt(blockPos);
  if (!node) {
    return null;
  }

  let candidate: globalThis.Node | null = null;
  try {
    candidate = editor.view.nodeDOM(blockPos);
  } catch {
    candidate = null;
  }

  if (!(candidate instanceof HTMLElement)) {
    let childIdx = 0;
    let matchedIdx = -1;
    doc.forEach((_child, offset) => {
      if (offset === blockPos) {
        matchedIdx = childIdx;
      }
      childIdx += 1;
    });
    if (matchedIdx >= 0) {
      candidate = editor.view.dom.children.item(matchedIdx);
    }
  }

  if (!(candidate instanceof HTMLElement)) {
    return null;
  }

  const proseMirrorDom = editor.view.dom;
  let topEl: HTMLElement | null = candidate;
  while (topEl && topEl.parentElement !== proseMirrorDom) {
    topEl = topEl.parentElement;
  }
  const element = topEl ?? candidate;

  if (
    element.classList.contains("mynotion-folded-hidden") ||
    element.getAttribute("data-folded-hidden") === "true"
  ) {
    return null;
  }

  return { pos: blockPos, node, element };
}

function canTurnIntoBlock(node: PMNode): boolean {
  return !NON_CONVERTIBLE_BLOCK_TYPES.has(node.type.name);
}

function extractBlocksForTurnInto(node: PMNode, schema: Schema): PMNode[] {
  const paraType = schema.nodes.paragraph;
  const name = node.type.name;

  if (name === "callout" || name === "toggle" || name === "blockquote") {
    const children: PMNode[] = [];
    node.content.forEach((child) => {
      children.push(child);
    });
    return children.length > 0 ? children : paraType ? [paraType.create()] : [];
  }

  if (name === "bulletList" || name === "orderedList" || name === "taskList") {
    const blocks: PMNode[] = [];
    node.content.forEach((item) => {
      item.content.forEach((child) => {
        blocks.push(child);
      });
    });
    return blocks.length > 0 ? blocks : paraType ? [paraType.create()] : [];
  }

  if (name === "codeBlock") {
    if (!paraType) {
      return [];
    }
    const text = node.textContent;
    return [paraType.create(null, text ? schema.text(text) : undefined)];
  }

  if (name === "paragraph" || name === "heading") {
    if (!paraType) {
      return [node];
    }
    return [paraType.create(null, node.content)];
  }

  return [node];
}

function resolveTopLevelBlockFromTarget(
  editor: Editor,
  target: HTMLElement | null,
): { pos: number; node: PMNode; element: HTMLElement } | null {
  if (!target || editor.isDestroyed) {
    return null;
  }
  const proseMirrorDom = editor.view.dom;
  if (!proseMirrorDom.contains(target)) {
    return null;
  }
  let el: HTMLElement | null = target;
  while (el && el.parentElement !== proseMirrorDom) {
    el = el.parentElement;
  }
  if (!el || el === proseMirrorDom) {
    return null;
  }

  try {
    const pos = editor.view.posAtDOM(el, 0);
    const resolved = editor.state.doc.resolve(pos);
    const blockPos = resolved.depth >= 1 ? resolved.before(1) : pos;
    const node = editor.state.doc.nodeAt(blockPos);
    if (!node) {
      return null;
    }
    return { pos: blockPos, node, element: el };
  } catch {
    return null;
  }
}

function formatDragLabel(node: PMNode): string {
  const text = node.textContent.trim();
  if (text.length > 0) {
    return text.length > 28 ? `${text.slice(0, 28)}...` : text;
  }
  return node.type.name;
}

function computeDropSlot(
  editor: Editor,
  container: HTMLElement,
  clientY: number,
): DropSlot | null {
  const containerRect = container.getBoundingClientRect();
  const blocks: { pos: number; node: PMNode; rect: DOMRect }[] = [];
  let childIdx = 0;

  editor.state.doc.forEach((node, offset) => {
    const candidate =
      editor.view.nodeDOM(offset) ?? editor.view.dom.children.item(childIdx);
    childIdx += 1;
    if (!(candidate instanceof HTMLElement)) {
      return;
    }
    if (
      candidate.classList.contains("mynotion-folded-hidden") ||
      candidate.getAttribute("data-folded-hidden") === "true"
    ) {
      return;
    }
    blocks.push({
      pos: offset,
      node,
      rect: candidate.getBoundingClientRect(),
    });
  });

  if (blocks.length === 0) {
    return null;
  }

  for (const blk of blocks) {
    const mid = blk.rect.top + blk.rect.height / 2;
    if (clientY < mid) {
      return {
        targetPos: blk.pos,
        placement: "before",
        lineTop: blk.rect.top - containerRect.top,
        lineLeft: blk.rect.left - containerRect.left,
        lineWidth: blk.rect.width,
      };
    }
  }

  const last = blocks[blocks.length - 1];
  return {
    targetPos: last.pos + last.node.nodeSize,
    placement: "after",
    lineTop: last.rect.bottom - containerRect.top,
    lineLeft: last.rect.left - containerRect.left,
    lineWidth: last.rect.width,
  };
}

export function DragHandleMenu({
  editor,
  notePath,
  containerRef,
  onTriggerInlineAi,
}: DragHandleMenuProps) {
  const inNoteAiShortcut = useEditorStore((s) => s.inNoteAiShortcut);
  const [hovered, setHovered] = useState<HoveredBlock | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [showTurnInto, setShowTurnInto] = useState(false);
  const [dragVisual, setDragVisual] = useState<ActiveDragVisual | null>(null);
  const hoveredRef = useRef<HoveredBlock | null>(null);
  const menuOpenRef = useRef(menuOpen);
  const syncRafRef = useRef<number | null>(null);
  const dragSessionRef = useRef<DragSession | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const suppressNextClickRef = useRef(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  hoveredRef.current = hovered;
  menuOpenRef.current = menuOpen;

  const cancelPendingSyncRaf = useCallback(() => {
    if (syncRafRef.current !== null) {
      cancelAnimationFrame(syncRafRef.current);
      syncRafRef.current = null;
    }
  }, []);

  const setHoveredSynced = useCallback(
    (next: HoveredBlock | null) => {
      if (next === null) {
        cancelPendingSyncRaf();
      }
      const prev = hoveredRef.current;
      if (
        prev === next ||
        (prev &&
          next &&
          prev.pos === next.pos &&
          prev.node === next.node &&
          prev.element === next.element &&
          prev.top === next.top &&
          prev.left === next.left)
      ) {
        return;
      }
      hoveredRef.current = next;
      setHovered(next);
    },
    [cancelPendingSyncRaf],
  );

  const cancelDragSession = useCallback(() => {
    dragCleanupRef.current?.();
    dragCleanupRef.current = null;
    if (dragSessionRef.current) {
      dragSessionRef.current.sourceElement.classList.remove(
        "mynotion-block-dragging",
      );
      dragSessionRef.current = null;
    }
    setDragVisual(null);
  }, []);

  // Clear transient hover, drag, & menu state on note switches.
  useEffect(() => {
    cancelDragSession();
    cancelPendingSyncRaf();
    setHoveredSynced(null);
    menuOpenRef.current = false;
    setMenuOpen(false);
    setShowTurnInto(false);
    suppressNextClickRef.current = false;
  }, [cancelDragSession, cancelPendingSyncRaf, setHoveredSynced, notePath]);

  useEffect(() => {
    return () => {
      cancelDragSession();
      cancelPendingSyncRaf();
    };
  }, [cancelDragSession, cancelPendingSyncRaf]);

  const syncHoveredToSelection = useCallback(() => {
    if (
      !editor ||
      editor.isDestroyed ||
      !editor.isEditable ||
      menuOpenRef.current ||
      dragSessionRef.current
    ) {
      return;
    }

    const isProseMirrorFocused = () => {
      const activeEl =
        typeof document !== "undefined" ? document.activeElement : null;
      const isFormControlFocused =
        activeEl instanceof HTMLElement &&
        activeEl.matches("input, textarea, select");
      return (
        !isFormControlFocused && (editor.isFocused || editor.view.hasFocus())
      );
    };

    if (!isProseMirrorFocused() && hoveredRef.current === null) {
      return;
    }

    const applySelectionPosition = () => {
      if (
        !editor ||
        editor.isDestroyed ||
        !editor.isEditable ||
        menuOpenRef.current ||
        dragSessionRef.current
      ) {
        return;
      }
      const container = containerRef.current;
      if (!container) {
        return;
      }

      if (isProseMirrorFocused()) {
        const found = resolveTopLevelBlockAtSelection(editor);
        if (!found) {
          if (hoveredRef.current !== null) {
            setHoveredSynced(null);
          }
          return;
        }
        const { top, left } = computeBlockGutterPosition(
          container,
          found.element,
          found.node,
          editor.view.dom,
        );
        setHoveredSynced({
          pos: found.pos,
          node: found.node,
          element: found.element,
          top,
          left,
        });
        return;
      }

      const currentHovered = hoveredRef.current;
      if (!currentHovered) {
        return;
      }
      if (
        currentHovered.element.isConnected &&
        editor.view.dom.contains(currentHovered.element)
      ) {
        const refreshed = resolveTopLevelBlockFromTarget(
          editor,
          currentHovered.element,
        );
        if (
          !refreshed ||
          refreshed.element.classList.contains("mynotion-folded-hidden") ||
          refreshed.element.getAttribute("data-folded-hidden") === "true"
        ) {
          setHoveredSynced(null);
          return;
        }
        const { top, left } = computeBlockGutterPosition(
          container,
          refreshed.element,
          refreshed.node,
          editor.view.dom,
        );
        setHoveredSynced({
          pos: refreshed.pos,
          node: refreshed.node,
          element: refreshed.element,
          top,
          left,
        });
        return;
      }

      setHoveredSynced(null);
    };

    applySelectionPosition();

    cancelPendingSyncRaf();
    if (typeof requestAnimationFrame === "function") {
      syncRafRef.current = requestAnimationFrame(() => {
        syncRafRef.current = null;
        applySelectionPosition();
      });
    }
  }, [editor, containerRef, cancelPendingSyncRaf, setHoveredSynced]);

  const updateHoveredFromMouse = useCallback(
    (event: MouseEvent) => {
      if (
        !editor ||
        editor.isDestroyed ||
        !editor.isEditable ||
        menuOpenRef.current ||
        dragSessionRef.current
      ) {
        return;
      }
      cancelPendingSyncRaf();
      const container = containerRef.current;
      if (!container) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (menuRef.current?.contains(target)) {
        return;
      }
      const found = resolveTopLevelBlockFromTarget(editor, target);
      if (!found) {
        return;
      }
      const { top, left } = computeBlockGutterPosition(
        container,
        found.element,
        found.node,
        editor.view.dom,
      );
      setHoveredSynced({
        pos: found.pos,
        node: found.node,
        element: found.element,
        top,
        left,
      });
    },
    [editor, containerRef, cancelPendingSyncRaf, setHoveredSynced],
  );

  useEffect(() => {
    if (!editor || editor.isDestroyed) {
      return;
    }
    editor.on("selectionUpdate", syncHoveredToSelection);
    editor.on("update", syncHoveredToSelection);
    return () => {
      editor.off("selectionUpdate", syncHoveredToSelection);
      editor.off("update", syncHoveredToSelection);
      cancelPendingSyncRaf();
    };
  }, [editor, syncHoveredToSelection, cancelPendingSyncRaf]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !editor) {
      return;
    }

    const handleOutsideClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as globalThis.Node)) {
        menuOpenRef.current = false;
        setMenuOpen(false);
        setShowTurnInto(false);
      }
    };

    const handleMouseLeave = () => {
      if (!menuOpenRef.current && !dragSessionRef.current) {
        setHoveredSynced(null);
      }
    };

    container.addEventListener("mousemove", updateHoveredFromMouse);
    container.addEventListener("mouseleave", handleMouseLeave);
    document.addEventListener("mousedown", handleOutsideClick);
    return () => {
      container.removeEventListener("mousemove", updateHoveredFromMouse);
      container.removeEventListener("mouseleave", handleMouseLeave);
      document.removeEventListener("mousedown", handleOutsideClick);
    };
  }, [containerRef, editor, updateHoveredFromMouse, setHoveredSynced]);

  if (!editor || !editor.isEditable || !hovered) {
    return null;
  }

  const handleAddBlock = () => {
    const { doc, schema } = editor.state;
    const paragraphType = schema.nodes.paragraph;
    if (!paragraphType) {
      return;
    }
    if (
      hovered.pos < 0 ||
      hovered.pos >= doc.content.size ||
      doc.resolve(hovered.pos).depth !== 0
    ) {
      return;
    }
    const freshNode = doc.nodeAt(hovered.pos);
    if (!freshNode) {
      return;
    }
    const insertPos = hovered.pos + freshNode.nodeSize;
    menuOpenRef.current = false;
    setMenuOpen(false);
    setShowTurnInto(false);
    const tr = editor.state.tr.insert(insertPos, paragraphType.create());
    tr.setSelection(TextSelection.create(tr.doc, insertPos + 1));
    tr.scrollIntoView();
    editor.view.dispatch(tr);
    editor.view.focus();
  };

  const handleDuplicate = () => {
    const insertPos = hovered.pos + hovered.node.nodeSize;
    const tr = editor.state.tr.insert(insertPos, hovered.node.copy(hovered.node.content));
    editor.view.dispatch(tr);
    menuOpenRef.current = false;
    setMenuOpen(false);
  };

  const handleDelete = () => {
    const tr = editor.state.tr.delete(hovered.pos, hovered.pos + hovered.node.nodeSize);
    editor.view.dispatch(tr);
    menuOpenRef.current = false;
    setMenuOpen(false);
    setHoveredSynced(null);
  };

  const handleCopyBlockLink = async () => {
    const stem = getNoteStem(notePath);
    let linkText = `[[${stem}]]`;
    if (hovered.node.type.name === "heading") {
      const headings = extractHeadingsWithFold(editor.state.doc, new Set());
      const match = headings.find((h) => h.pos === hovered.pos);
      const slug = match?.id ?? slugifyHeading(hovered.node.textContent);
      linkText = `[[${stem}#${slug}]]`;
    }
    try {
      await navigator.clipboard?.writeText(linkText);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
    setMenuOpen(false);
  };

  const handleAskAi = () => {
    const from = hovered.pos;
    const to = hovered.pos + hovered.node.nodeSize;
    const selectionText = hovered.node.textContent;
    setMenuOpen(false);
    onTriggerInlineAi?.({
      selectionText,
      range: { from, to },
      mode: "selection",
    });
  };

  const handleTurnInto = (target: TurnIntoTarget) => {
    const { schema } = editor.state;
    const node = editor.state.doc.nodeAt(hovered.pos);
    if (!node || !canTurnIntoBlock(node)) {
      setMenuOpen(false);
      setShowTurnInto(false);
      return;
    }

    const from = hovered.pos;
    const to = hovered.pos + node.nodeSize;

    const replaceWithNodes = (replacement: PMNode | PMNode[]) => {
      const tr = editor.state.tr.replaceWith(from, to, replacement);
      editor.view.dispatch(tr);
    };

    switch (target) {
      case "paragraph":
      case "heading1":
      case "heading2":
      case "heading3": {
        const level =
          target === "heading1"
            ? 1
            : target === "heading2"
              ? 2
              : target === "heading3"
                ? 3
                : null;
        const targetType = level ? schema.nodes.heading : schema.nodes.paragraph;
        const attrs = level ? { level } : undefined;
        if (!targetType) {
          break;
        }
        if (node.type.name === "paragraph" || node.type.name === "heading") {
          const tr = editor.state.tr.setNodeMarkup(from, targetType, attrs);
          editor.view.dispatch(tr);
        } else {
          const extracted = extractBlocksForTurnInto(node, schema);
          const converted = extracted.map((blk) =>
            blk.type.name === "paragraph" || blk.type.name === "heading"
              ? targetType.create(attrs, blk.content)
              : blk.type.name === "codeBlock"
                ? targetType.create(
                    attrs,
                    blk.textContent ? schema.text(blk.textContent) : undefined,
                  )
                : blk,
          );
          if (converted.length > 0) {
            replaceWithNodes(converted);
          }
        }
        break;
      }
      case "codeBlock": {
        const codeType = schema.nodes.codeBlock;
        if (!codeType) {
          break;
        }
        const text = node.textContent;
        replaceWithNodes(
          codeType.create(
            { language: null, title: null },
            text ? schema.text(text) : undefined,
          ),
        );
        break;
      }
      case "bulletList":
      case "orderedList":
      case "taskList": {
        const listType = schema.nodes[target];
        const itemType =
          target === "taskList" ? schema.nodes.taskItem : schema.nodes.listItem;
        const paraType = schema.nodes.paragraph;
        if (!listType || !itemType || !paraType) {
          break;
        }

        const itemAttrs = target === "taskList" ? { checked: false } : undefined;
        const items: PMNode[] = [];
        if (
          node.type.name === "bulletList" ||
          node.type.name === "orderedList" ||
          node.type.name === "taskList"
        ) {
          node.content.forEach((existingItem) => {
            const innerChildren: PMNode[] = [];
            existingItem.content.forEach((child, idx) => {
              if (idx === 0 && child.type.name !== "paragraph") {
                innerChildren.push(paraType.create(null, child.content));
              } else {
                innerChildren.push(child);
              }
            });
            items.push(
              itemType.create(
                target === "taskList"
                  ? { checked: Boolean(existingItem.attrs?.checked) }
                  : undefined,
                innerChildren.length > 0 ? innerChildren : [paraType.create()],
              ),
            );
          });
        } else {
          const blocks = extractBlocksForTurnInto(node, schema);
          for (const blk of blocks) {
            const firstPara =
              blk.type.name === "paragraph"
                ? blk
                : blk.type.name === "heading"
                  ? paraType.create(null, blk.content)
                  : paraType.create(
                      null,
                      blk.textContent ? schema.text(blk.textContent) : undefined,
                    );
            items.push(itemType.create(itemAttrs, [firstPara]));
          }
        }
        if (items.length > 0) {
          replaceWithNodes(listType.create(null, items));
        }
        break;
      }
      case "blockquote": {
        const bqType = schema.nodes.blockquote;
        if (!bqType) {
          break;
        }
        const blocks = extractBlocksForTurnInto(node, schema);
        replaceWithNodes(bqType.create(null, blocks));
        break;
      }
      case "callout": {
        const calloutType = schema.nodes.callout;
        if (!calloutType) {
          break;
        }
        const blocks = extractBlocksForTurnInto(node, schema);
        replaceWithNodes(
          calloutType.create({ variant: "info", title: null }, blocks),
        );
        break;
      }
      case "toggle": {
        const toggleType = schema.nodes.toggle;
        if (!toggleType) {
          break;
        }
        const blocks = extractBlocksForTurnInto(node, schema);
        replaceWithNodes(toggleType.create({ summary: "Toggle" }, blocks));
        break;
      }
    }

    menuOpenRef.current = false;
    setMenuOpen(false);
    setShowTurnInto(false);
    setHoveredSynced(null);
  };

  const allowTurnInto = canTurnIntoBlock(hovered.node);

  const handleDragPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 || !editor || editor.isDestroyed || !editor.isEditable) {
      return;
    }
    const container = containerRef.current;
    if (!container) {
      return;
    }
    e.preventDefault();
    cancelDragSession();

    const handleEl = e.currentTarget;
    const pointerId = e.pointerId;
    try {
      handleEl.setPointerCapture?.(pointerId);
    } catch {
      // Ignore pointer capture failures in synthetic test environments.
    }

    const session: DragSession = {
      sourcePos: hovered.pos,
      sourceNode: hovered.node,
      sourceElement: hovered.element,
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
      label: formatDragLabel(hovered.node),
      dropSlot: null,
    };
    dragSessionRef.current = session;

    const handlePointerMove = (moveEvt: PointerEvent) => {
      const current = dragSessionRef.current;
      if (!current || editor.isDestroyed) {
        return;
      }
      if (!current.moved) {
        if (
          Math.hypot(moveEvt.clientX - current.startX, moveEvt.clientY - current.startY) <
          4
        ) {
          return;
        }
        current.moved = true;
        setMenuOpen(false);
        setShowTurnInto(false);
        current.sourceElement.classList.add("mynotion-block-dragging");
      }

      const slot = computeDropSlot(editor, container, moveEvt.clientY);
      current.dropSlot = slot;
      if (slot) {
        setDragVisual({
          ...slot,
          pointerX: moveEvt.clientX,
          pointerY: moveEvt.clientY,
          label: current.label,
        });
      }
    };

    const handlePointerUp = () => {
      const current = dragSessionRef.current;
      cancelDragSession();
      suppressNextClickRef.current = true;
      setTimeout(() => {
        suppressNextClickRef.current = false;
      }, 0);

      if (!current) {
        return;
      }
      if (!current.moved) {
        setMenuOpen((prev) => !prev);
        setShowTurnInto(false);
        return;
      }

      const slot = current.dropSlot;
      if (!slot || editor.isDestroyed) {
        return;
      }
      const { sourcePos, sourceNode } = current;
      if (
        slot.targetPos === sourcePos ||
        slot.targetPos === sourcePos + sourceNode.nodeSize
      ) {
        return;
      }

      if (
        sourcePos < 0 ||
        sourcePos >= editor.state.doc.content.size ||
        editor.state.doc.resolve(sourcePos).depth !== 0
      ) {
        return;
      }

      const freshNode = editor.state.doc.nodeAt(sourcePos);
      if (!freshNode || freshNode !== sourceNode) {
        return;
      }
      const tr = editor.state.tr;
      tr.delete(sourcePos, sourcePos + freshNode.nodeSize);
      const mappedPos = tr.mapping.map(slot.targetPos);
      tr.insert(mappedPos, freshNode);
      editor.view.dispatch(tr);
      setHoveredSynced(null);
    };

    const handleKeyDown = (keyEvt: KeyboardEvent) => {
      if (keyEvt.key === "Escape" && dragSessionRef.current) {
        keyEvt.preventDefault();
        keyEvt.stopPropagation();
        cancelDragSession();
      }
    };

    const handlePointerCancel = () => {
      cancelDragSession();
    };

    const handleWindowBlur = () => {
      cancelDragSession();
    };

    const cleanup = () => {
      try {
        handleEl.releasePointerCapture?.(pointerId);
      } catch {
        // Ignore release failures if capture was already released.
      }
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerCancel);
      window.removeEventListener("blur", handleWindowBlur);
      window.removeEventListener("keydown", handleKeyDown, { capture: true });
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerCancel);
    window.addEventListener("blur", handleWindowBlur);
    window.addEventListener("keydown", handleKeyDown, { capture: true });
  };

  return (
    <>
      {dragVisual && (
        <>
          <div
            data-testid="block-drop-indicator"
            aria-hidden="true"
            style={{
              top: dragVisual.lineTop - 1,
              left: dragVisual.lineLeft,
              width: dragVisual.lineWidth > 0 ? dragVisual.lineWidth : "100%",
            }}
            className="pointer-events-none absolute z-40 flex items-center"
          >
            <span className="-ml-1 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--mn-accent)]" />
            <span className="h-[2px] w-full rounded-full bg-[var(--mn-accent)]" />
          </div>
          <div
            aria-hidden="true"
            style={{
              position: "fixed",
              left: dragVisual.pointerX + 12,
              top: dragVisual.pointerY - 12,
            }}
            className="pointer-events-none z-50 rounded-lg border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] px-2 py-0.5 text-[11px] font-medium text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] backdrop-blur-md"
          >
            {dragVisual.label}
          </div>
        </>
      )}

      <div
        ref={menuRef}
        style={{
          top: Math.max(0, hovered.top),
          left: hovered.left,
          paddingRight: hovered.left < -38 ? 6 : 0,
        }}
        className="mynotion-drag-handle-gutter absolute z-30 flex items-center gap-0.5 select-none"
      >
        <button
          type="button"
          aria-label="Add block below"
          title="Add block below"
          onMouseDown={(e) => e.preventDefault()}
          onClick={handleAddBlock}
          className="flex h-6 w-5 items-center justify-center rounded-md text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          aria-label="Block actions and drag handle"
          title="Drag to move · Click for menu"
          onPointerDown={handleDragPointerDown}
          onClick={() => {
            if (suppressNextClickRef.current) {
              suppressNextClickRef.current = false;
              return;
            }
            setMenuOpen((prev) => !prev);
            setShowTurnInto(false);
          }}
          className="flex h-6 w-5 touch-none cursor-grab items-center justify-center rounded-md text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] active:cursor-grabbing"
        >
          <GripVertical className="h-3.5 w-3.5" />
        </button>

        {menuOpen && (
          <div
            role="menu"
            aria-label="Block actions menu"
            className="mn-animate-pop absolute top-7 left-0 z-40 w-48 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-1 text-xs shadow-[var(--mn-shadow-lg)] backdrop-blur-md"
          >
            {allowTurnInto && (
              <div className="relative">
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => setShowTurnInto((prev) => !prev)}
                  className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-[var(--mn-text)] transition-colors hover:bg-[var(--mn-hover)]"
                >
                  <span className="inline-flex items-center gap-2">
                    <RefreshCw className="h-3.5 w-3.5 text-[var(--mn-muted)]" />
                    Turn into
                  </span>
                  <span className="text-[10px] text-[var(--mn-muted)]">▸</span>
                </button>
                {showTurnInto && (
                  <div className="mn-animate-pop absolute top-0 left-full ml-1.5 w-40 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-1 shadow-[var(--mn-shadow-lg)] backdrop-blur-md">
                  {TURN_INTO_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      role="menuitem"
                      onClick={() => handleTurnInto(opt.id)}
                      className="flex w-full items-center rounded-lg px-2 py-1 text-left text-[var(--mn-text)] transition-colors hover:bg-[var(--mn-hover)]"
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            role="menuitem"
            onClick={handleDuplicate}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[var(--mn-text)] transition-colors hover:bg-[var(--mn-hover)]"
          >
            <Copy className="h-3.5 w-3.5 text-[var(--mn-muted)]" />
            Duplicate
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => void handleCopyBlockLink()}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[var(--mn-text)] transition-colors hover:bg-[var(--mn-hover)]"
          >
            <Link2 className="h-3.5 w-3.5 text-[var(--mn-muted)]" />
            Copy block link
          </button>

          <button
            type="button"
            role="menuitem"
            title={`Ask AI (${formatShortcutLabel(inNoteAiShortcut)})`}
            onClick={handleAskAi}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left font-medium text-[var(--mn-accent)] transition-colors hover:bg-[var(--mn-accent-soft)]"
          >
            <Sparkles className="h-3.5 w-3.5 text-[var(--mn-accent)]" />
            Ask AI
          </button>

          <div className="my-1 border-t border-[var(--mn-border)]" />

          <button
            type="button"
            role="menuitem"
            onClick={handleDelete}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[#d70015] transition-colors hover:bg-[#d70015]/10 dark:text-[#ff453a] dark:hover:bg-[#ff453a]/15"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Delete
          </button>
        </div>
      )}
      </div>
    </>
  );
}
