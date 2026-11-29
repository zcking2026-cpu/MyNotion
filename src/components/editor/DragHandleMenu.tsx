import type { Editor } from "@tiptap/core";
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import { NodeSelection } from "@tiptap/pm/state";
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
  top: number;
  left: number;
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
  "mermaidBlock",
  "mathBlock",
  "bookmark",
  "databaseEmbed",
  "rawBlock",
  "horizontalRule",
  "columns",
  "table",
]);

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

export function DragHandleMenu({
  editor,
  notePath,
  containerRef,
  onTriggerInlineAi,
}: DragHandleMenuProps) {
  const [hovered, setHovered] = useState<HoveredBlock | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [showTurnInto, setShowTurnInto] = useState(false);
  const draggedPosRef = useRef<number | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  // Clear transient hover & menu state on note switches.
  useEffect(() => {
    setHovered(null);
    setMenuOpen(false);
    setShowTurnInto(false);
    draggedPosRef.current = null;
  }, [notePath]);

  const updateHoveredFromMouse = useCallback(
    (event: MouseEvent) => {
      if (!editor || editor.isDestroyed || !editor.isEditable || menuOpen) {
        return;
      }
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
      const containerRect = container.getBoundingClientRect();
      const blockRect = found.element.getBoundingClientRect();
      setHovered({
        pos: found.pos,
        node: found.node,
        top: blockRect.top - containerRect.top,
        left: Math.max(0, blockRect.left - containerRect.left - 44),
      });
    },
    [editor, containerRef, menuOpen],
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !editor) {
      return;
    }

    const handleDragOverCapture = (e: DragEvent) => {
      if (draggedPosRef.current === null) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = "move";
      }
    };

    const handleDropCapture = (e: DragEvent) => {
      const sourcePos = draggedPosRef.current;
      if (sourcePos === null) {
        return;
      }
      draggedPosRef.current = null;
      e.preventDefault();
      e.stopPropagation();

      if (editor.isDestroyed) {
        return;
      }
      const targetFound = resolveTopLevelBlockFromTarget(
        editor,
        e.target as HTMLElement | null,
      );
      if (!targetFound || targetFound.pos === sourcePos) {
        return;
      }
      const sourceNode = editor.state.doc.nodeAt(sourcePos);
      if (!sourceNode) {
        return;
      }

      const targetRect = targetFound.element.getBoundingClientRect();
      const hasCoords =
        typeof e.clientY === "number" &&
        Number.isFinite(e.clientY) &&
        targetRect.height > 0;
      const insertAfter = hasCoords
        ? e.clientY > targetRect.top + targetRect.height / 2
        : sourcePos < targetFound.pos;
      const rawInsertPos = insertAfter
        ? targetFound.pos + targetFound.node.nodeSize
        : targetFound.pos;

      const tr = editor.state.tr;
      tr.delete(sourcePos, sourcePos + sourceNode.nodeSize);
      const mappedPos = tr.mapping.map(rawInsertPos);
      tr.insert(mappedPos, sourceNode);
      editor.view.dispatch(tr);
      setHovered(null);
    };

    const handleOutsideClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as globalThis.Node)) {
        setMenuOpen(false);
        setShowTurnInto(false);
      }
    };

    const handleMouseLeave = () => {
      if (!menuOpen) {
        setHovered(null);
      }
    };

    container.addEventListener("mousemove", updateHoveredFromMouse);
    container.addEventListener("mouseleave", handleMouseLeave);
    container.addEventListener("dragenter", handleDragOverCapture, { capture: true });
    container.addEventListener("dragover", handleDragOverCapture, { capture: true });
    container.addEventListener("drop", handleDropCapture, { capture: true });
    document.addEventListener("mousedown", handleOutsideClick);
    return () => {
      container.removeEventListener("mousemove", updateHoveredFromMouse);
      container.removeEventListener("mouseleave", handleMouseLeave);
      container.removeEventListener("dragenter", handleDragOverCapture, { capture: true });
      container.removeEventListener("dragover", handleDragOverCapture, { capture: true });
      container.removeEventListener("drop", handleDropCapture, { capture: true });
      document.removeEventListener("mousedown", handleOutsideClick);
    };
  }, [containerRef, editor, updateHoveredFromMouse]);

  if (!editor || !editor.isEditable || !hovered) {
    return null;
  }

  const handleAddBlock = () => {
    const insertPos = hovered.pos + hovered.node.nodeSize;
    const paragraphType = editor.state.schema.nodes.paragraph;
    if (!paragraphType) {
      return;
    }
    const tr = editor.state.tr.insert(insertPos, paragraphType.create());
    editor.view.dispatch(tr);
    editor.chain().focus(insertPos + 1).run();
    setMenuOpen(false);
  };

  const handleDuplicate = () => {
    const insertPos = hovered.pos + hovered.node.nodeSize;
    const tr = editor.state.tr.insert(insertPos, hovered.node.copy(hovered.node.content));
    editor.view.dispatch(tr);
    setMenuOpen(false);
  };

  const handleDelete = () => {
    const tr = editor.state.tr.delete(hovered.pos, hovered.pos + hovered.node.nodeSize);
    editor.view.dispatch(tr);
    setMenuOpen(false);
    setHovered(null);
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

    setMenuOpen(false);
    setShowTurnInto(false);
    setHovered(null);
  };

  const allowTurnInto = canTurnIntoBlock(hovered.node);

  return (
    <div
      ref={menuRef}
      style={{ top: Math.max(0, hovered.top), left: Math.max(0, hovered.left) }}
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
        draggable
        aria-label="Block actions and drag handle"
        title="Drag to move · Click for menu"
        onDragStart={(e) => {
          draggedPosRef.current = hovered.pos;
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData(
            "application/x-mynotion-block",
            String(hovered.pos),
          );
          try {
            const tr = editor.state.tr.setSelection(
              NodeSelection.create(editor.state.doc, hovered.pos),
            );
            editor.view.dispatch(tr);
          } catch {
            // Non-selectable nodes still reorder cleanly via draggedPosRef.
          }
        }}
        onDragEnd={() => {
          draggedPosRef.current = null;
        }}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          setMenuOpen((prev) => !prev);
          setShowTurnInto(false);
        }}
        className="flex h-6 w-5 cursor-grab items-center justify-center rounded-md text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] active:cursor-grabbing"
      >
        <GripVertical className="h-3.5 w-3.5" />
      </button>

      {menuOpen && (
        <div
          role="menu"
          aria-label="Block actions menu"
          className="absolute top-7 left-0 z-40 w-48 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-1 text-xs shadow-[var(--mn-shadow-lg)] backdrop-blur-md"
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
                <div className="absolute top-0 left-full ml-1.5 w-40 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-1 shadow-[var(--mn-shadow-lg)] backdrop-blur-md">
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
  );
}
