import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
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
import { getNoteStem } from "./extensions/WikilinkNode";
import { slugifyHeading } from "./extensions/HeadingFold";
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

    const handleDragOver = (e: DragEvent) => {
      if (draggedPosRef.current === null) {
        return;
      }
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = "move";
      }
    };

    const handleDrop = (e: DragEvent) => {
      const sourcePos = draggedPosRef.current;
      draggedPosRef.current = null;
      if (sourcePos === null || !editor || editor.isDestroyed) {
        return;
      }
      const targetFound = resolveTopLevelBlockFromTarget(
        editor,
        e.target as HTMLElement | null,
      );
      if (!targetFound || targetFound.pos === sourcePos) {
        return;
      }
      e.preventDefault();
      const sourceNode = editor.state.doc.nodeAt(sourcePos);
      if (!sourceNode) {
        return;
      }

      const targetRect = targetFound.element.getBoundingClientRect();
      const insertAfter = e.clientY > targetRect.top + targetRect.height / 2;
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
    container.addEventListener("dragover", handleDragOver);
    container.addEventListener("drop", handleDrop);
    document.addEventListener("mousedown", handleOutsideClick);
    return () => {
      container.removeEventListener("mousemove", updateHoveredFromMouse);
      container.removeEventListener("mouseleave", handleMouseLeave);
      container.removeEventListener("dragover", handleDragOver);
      container.removeEventListener("drop", handleDrop);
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
    const linkText =
      hovered.node.type.name === "heading"
        ? `[[${stem}#${slugifyHeading(hovered.node.textContent)}]]`
        : `[[${stem}]]`;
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
    const chain = editor.chain().focus().setTextSelection(hovered.pos + 1);
    switch (target) {
      case "paragraph":
        chain.setParagraph().run();
        break;
      case "heading1":
        chain.setHeading({ level: 1 }).run();
        break;
      case "heading2":
        chain.setHeading({ level: 2 }).run();
        break;
      case "heading3":
        chain.setHeading({ level: 3 }).run();
        break;
      case "bulletList":
        chain.toggleBulletList().run();
        break;
      case "orderedList":
        chain.toggleOrderedList().run();
        break;
      case "taskList":
        chain.toggleTaskList().run();
        break;
      case "blockquote":
        chain.toggleBlockquote().run();
        break;
      case "codeBlock":
        chain.setCodeBlock().run();
        break;
      case "callout":
        editor
          .chain()
          .focus()
          .command(({ tr }) => {
            const calloutType = editor.state.schema.nodes.callout;
            const paraType = editor.state.schema.nodes.paragraph;
            if (!calloutType || !paraType) {
              return false;
            }
            const text = hovered.node.textContent;
            const inner = text
              ? paraType.create(null, editor.state.schema.text(text))
              : paraType.create();
            tr.replaceWith(
              hovered.pos,
              hovered.pos + hovered.node.nodeSize,
              calloutType.create({ variant: "info", title: null }, inner),
            );
            return true;
          })
          .run();
        break;
      case "toggle":
        editor
          .chain()
          .focus()
          .command(({ tr }) => {
            const toggleType = editor.state.schema.nodes.toggle;
            const paraType = editor.state.schema.nodes.paragraph;
            if (!toggleType || !paraType) {
              return false;
            }
            const text = hovered.node.textContent;
            const inner = text
              ? paraType.create(null, editor.state.schema.text(text))
              : paraType.create();
            tr.replaceWith(
              hovered.pos,
              hovered.pos + hovered.node.nodeSize,
              toggleType.create({ summary: "Toggle" }, inner),
            );
            return true;
          })
          .run();
        break;
    }
    setMenuOpen(false);
    setShowTurnInto(false);
  };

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
        className="flex h-6 w-5 items-center justify-center rounded text-stone-400 hover:bg-stone-100 hover:text-stone-700"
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
          e.dataTransfer.setData("text/plain", String(hovered.pos));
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
        className="flex h-6 w-5 cursor-grab items-center justify-center rounded text-stone-400 hover:bg-stone-100 hover:text-stone-700 active:cursor-grabbing"
      >
        <GripVertical className="h-3.5 w-3.5" />
      </button>

      {menuOpen && (
        <div
          role="menu"
          aria-label="Block actions menu"
          className="absolute top-7 left-0 z-40 w-48 rounded-lg border border-stone-200 bg-white p-1 text-xs shadow-xl"
        >
          <div className="relative">
            <button
              type="button"
              role="menuitem"
              onClick={() => setShowTurnInto((prev) => !prev)}
              className="flex w-full items-center justify-between rounded px-2 py-1.5 text-left text-stone-700 hover:bg-stone-100"
            >
              <span className="inline-flex items-center gap-2">
                <RefreshCw className="h-3.5 w-3.5 text-stone-400" />
                Turn into
              </span>
              <span className="text-[10px] text-stone-400">▸</span>
            </button>
            {showTurnInto && (
              <div className="absolute top-0 left-full ml-1 w-40 rounded-lg border border-stone-200 bg-white p-1 shadow-xl">
                {TURN_INTO_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    role="menuitem"
                    onClick={() => handleTurnInto(opt.id)}
                    className="flex w-full items-center rounded px-2 py-1 text-left text-stone-700 hover:bg-stone-100"
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <button
            type="button"
            role="menuitem"
            onClick={handleDuplicate}
            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-stone-700 hover:bg-stone-100"
          >
            <Copy className="h-3.5 w-3.5 text-stone-400" />
            Duplicate
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => void handleCopyBlockLink()}
            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-stone-700 hover:bg-stone-100"
          >
            <Link2 className="h-3.5 w-3.5 text-stone-400" />
            Copy block link
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={handleAskAi}
            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-purple-700 hover:bg-purple-50"
          >
            <Sparkles className="h-3.5 w-3.5 text-purple-600" />
            Ask AI
          </button>

          <div className="my-1 border-t border-stone-100" />

          <button
            type="button"
            role="menuitem"
            onClick={handleDelete}
            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-red-600 hover:bg-red-50"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Delete
          </button>
        </div>
      )}
    </div>
  );
}
