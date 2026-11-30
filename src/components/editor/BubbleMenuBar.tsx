import { isTextSelection, posToDOMRect, type Editor } from "@tiptap/core";
import { cellAround, CellSelection, TableMap } from "@tiptap/pm/tables";
import { BubbleMenu } from "@tiptap/react/menus";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Bold,
  ChevronDown,
  Code,
  Highlighter,
  Italic,
  Link as LinkIcon,
  Palette,
  Sparkles,
  Strikethrough,
  Trash2,
  Underline,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { TableTextAlign } from "../../lib/markdown/types";
import { formatShortcutLabel } from "../../lib/shortcuts";
import { useEditorStore } from "../../stores/editorStore";
import type { InlineAiTrigger } from "./types";

export interface BubbleMenuBarProps {
  editor: Editor | null;
  notePath: string;
  onTriggerInlineAi?: (ctx: InlineAiTrigger) => void;
}

const TEXT_COLORS = [
  { label: "Default", value: null },
  { label: "Gray", value: "#6b7280" },
  { label: "Brown", value: "#92400e" },
  { label: "Orange", value: "#ea580c" },
  { label: "Green", value: "#15803d" },
  { label: "Blue", value: "#1d4ed8" },
  { label: "Purple", value: "#7e22ce" },
  { label: "Red", value: "#dc2626" },
];

const HIGHLIGHT_COLORS = [
  { label: "None", value: null },
  { label: "Yellow", value: "#fef08a" },
  { label: "Green", value: "#bbf7d0" },
  { label: "Blue", value: "#bfdbfe" },
  { label: "Pink", value: "#fbcfe8" },
  { label: "Purple", value: "#e9d5ff" },
];

function applyTableColumnTextAlign(editor: Editor, align: TableTextAlign): boolean {
  const { state, view } = editor;
  const { selection } = state;
  const $from = selection.$from;

  let tableDepth = -1;
  for (let d = $from.depth; d > 0; d -= 1) {
    if ($from.node(d).type.name === "table") {
      tableDepth = d;
      break;
    }
  }
  if (tableDepth === -1) {
    return false;
  }

  const table = $from.node(tableDepth);
  const tableStart = $from.start(tableDepth);
  const map = TableMap.get(table);

  let left = 0;
  let right = 0;
  if (selection instanceof CellSelection) {
    const rect = map.rectBetween(
      selection.$anchorCell.pos - tableStart,
      selection.$headCell.pos - tableStart,
    );
    left = rect.left;
    right = rect.right;
  } else {
    const $cell = cellAround($from);
    if (!$cell) {
      return false;
    }
    const rect = map.findCell($cell.pos - tableStart);
    left = rect.left;
    right = rect.right;
  }

  const updatedCellPositions = new Set<number>();
  const { tr } = state;
  for (let row = 0; row < map.height; row += 1) {
    for (let col = left; col < right; col += 1) {
      const relCellPos = map.map[row * map.width + col];
      if (updatedCellPositions.has(relCellPos)) {
        continue;
      }
      updatedCellPositions.add(relCellPos);
      const absPos = tableStart + relCellPos;
      const cellNode = tr.doc.nodeAt(absPos);
      if (cellNode) {
        tr.setNodeMarkup(absPos, undefined, {
          ...cellNode.attrs,
          textAlign: align,
        });
      }
    }
  }

  if (updatedCellPositions.size === 0) {
    return false;
  }
  view.dispatch(tr);
  return true;
}

export function BubbleMenuBar({
  editor,
  notePath,
  onTriggerInlineAi,
}: BubbleMenuBarProps) {
  const inNoteAiShortcut = useEditorStore((s) => s.inNoteAiShortcut);
  const [openMenu, setOpenMenu] = useState<
    "turnInto" | "color" | "highlight" | "link" | null
  >(null);
  const [linkDraft, setLinkDraft] = useState("");

  useEffect(() => {
    setOpenMenu(null);
    setLinkDraft("");
  }, [notePath]);

  useEffect(() => {
    if (!editor) {
      return;
    }
    const handleSelectionUpdate = () => {
      if (editor.state.selection.empty) {
        setOpenMenu(null);
      }
    };
    editor.on("selectionUpdate", handleSelectionUpdate);
    return () => {
      editor.off("selectionUpdate", handleSelectionUpdate);
    };
  }, [editor]);

  if (!editor) {
    return null;
  }

  const toggleSubmenu = (
    name: "turnInto" | "color" | "highlight" | "link",
  ) => {
    if (name === "link") {
      const currentHref = editor.getAttributes("link").href;
      setLinkDraft(typeof currentHref === "string" ? currentHref : "");
    }
    setOpenMenu((prev) => (prev === name ? null : name));
  };

  const applyLink = () => {
    const trimmed = linkDraft.trim();
    if (!trimmed) {
      editor.chain().focus().extendMarkRange("link").unsetLink().run();
    } else {
      editor.chain().focus().extendMarkRange("link").setLink({ href: trimmed }).run();
    }
    setOpenMenu(null);
  };

  const handleAskAi = () => {
    const { from, to } = editor.state.selection;
    const selectionText = editor.state.doc.textBetween(from, to, "\n");
    setOpenMenu(null);
    onTriggerInlineAi?.({
      selectionText,
      range: { from, to },
      mode: "selection",
    });
  };

  const setTableTextAlign = (align: TableTextAlign) => {
    applyTableColumnTextAlign(editor, align);
    editor.commands.focus();
  };

  const activeTurnIntoLabel = editor.isActive("heading", { level: 1 })
    ? "Heading 1"
    : editor.isActive("heading", { level: 2 })
      ? "Heading 2"
      : editor.isActive("heading", { level: 3 })
        ? "Heading 3"
        : editor.isActive("bulletList")
          ? "Bullet List"
          : editor.isActive("orderedList")
            ? "Numbered"
            : editor.isActive("taskList")
              ? "To-do"
              : editor.isActive("blockquote")
                ? "Quote"
                : "Text";

  const isInTable = editor.isActive("table");

  return (
    <BubbleMenu
      editor={editor}
      options={{
        onHide: () => setOpenMenu(null),
      }}
      getReferencedVirtualElement={() => {
        try {
          const { from, to } = editor.state.selection;
          const rect = posToDOMRect(editor.view, from, to);
          return {
            getBoundingClientRect: () => rect,
            getClientRects: () => [rect],
          };
        } catch {
          const fallback =
            typeof DOMRect !== "undefined"
              ? new DOMRect(0, 0, 0, 0)
              : ({
                  x: 0,
                  y: 0,
                  top: 0,
                  left: 0,
                  right: 0,
                  bottom: 0,
                  width: 0,
                  height: 0,
                  toJSON: () => ({}),
                } as DOMRect);
          return {
            getBoundingClientRect: () => fallback,
            getClientRects: () => [fallback],
          };
        }
      }}
      shouldShow={({ state, from, to }) => {
        if (!editor.isEditable) {
          return false;
        }
        const { selection } = state;
        if (selection.empty || !isTextSelection(selection)) {
          return false;
        }
        if (
          editor.isActive("codeBlock") ||
          editor.isActive("mathBlock") ||
          editor.isActive("mermaidBlock") ||
          editor.isActive("video") ||
          editor.isActive("rawBlock")
        ) {
          return false;
        }
        return state.doc.textBetween(from, to).trim().length > 0;
      }}
    >
      <div className="mynotion-bubble-menu mn-animate-pop relative flex flex-wrap items-center gap-0.5 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] px-1.5 py-1 text-xs shadow-[var(--mn-shadow-lg)] backdrop-blur-md">
        <button
          type="button"
          title={`Ask AI (${formatShortcutLabel(inNoteAiShortcut)})`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={handleAskAi}
          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 font-medium text-[var(--mn-accent)] transition-colors hover:bg-[var(--mn-accent-soft)]"
        >
          <Sparkles className="h-3.5 w-3.5" />
          Ask AI
        </button>

        <div className="mx-0.5 h-4 w-px bg-[var(--mn-border)]" />

        <div className="relative">
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => toggleSubmenu("turnInto")}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[var(--mn-text)] transition-colors hover:bg-[var(--mn-hover)]"
          >
            <span>{activeTurnIntoLabel}</span>
            <ChevronDown className="h-3 w-3 text-[var(--mn-muted)]" />
          </button>
          {openMenu === "turnInto" && (
            <div className="mn-animate-pop absolute top-full left-0 z-50 mt-1.5 w-36 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-1 shadow-[var(--mn-shadow-lg)] backdrop-blur-md">
              {[
                { label: "Text", run: () => editor.chain().focus().setParagraph().run() },
                { label: "Heading 1", run: () => editor.chain().focus().setHeading({ level: 1 }).run() },
                { label: "Heading 2", run: () => editor.chain().focus().setHeading({ level: 2 }).run() },
                { label: "Heading 3", run: () => editor.chain().focus().setHeading({ level: 3 }).run() },
                { label: "Bullet List", run: () => editor.chain().focus().toggleBulletList().run() },
                { label: "Numbered List", run: () => editor.chain().focus().toggleOrderedList().run() },
                { label: "To-do List", run: () => editor.chain().focus().toggleTaskList().run() },
                { label: "Quote", run: () => editor.chain().focus().toggleBlockquote().run() },
                { label: "Code Block", run: () => editor.chain().focus().setCodeBlock().run() },
              ].map((opt) => (
                <button
                  key={opt.label}
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    opt.run();
                    setOpenMenu(null);
                  }}
                  className="flex w-full rounded-lg px-2 py-1 text-left text-[var(--mn-text)] transition-colors hover:bg-[var(--mn-hover)]"
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="mx-0.5 h-4 w-px bg-[var(--mn-border)]" />

        <button
          type="button"
          aria-label="Bold"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleBold().run()}
          className={`rounded-lg p-1.5 transition-colors ${
            editor.isActive("bold")
              ? "bg-[var(--mn-active)] text-[var(--mn-text)]"
              : "text-[var(--mn-text-secondary)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          }`}
        >
          <Bold className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          aria-label="Italic"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleItalic().run()}
          className={`rounded-lg p-1.5 transition-colors ${
            editor.isActive("italic")
              ? "bg-[var(--mn-active)] text-[var(--mn-text)]"
              : "text-[var(--mn-text-secondary)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          }`}
        >
          <Italic className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          aria-label="Underline"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleUnderline().run()}
          className={`rounded-lg p-1.5 transition-colors ${
            editor.isActive("underline")
              ? "bg-[var(--mn-active)] text-[var(--mn-text)]"
              : "text-[var(--mn-text-secondary)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          }`}
        >
          <Underline className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          aria-label="Strikethrough"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleStrike().run()}
          className={`rounded-lg p-1.5 transition-colors ${
            editor.isActive("strike")
              ? "bg-[var(--mn-active)] text-[var(--mn-text)]"
              : "text-[var(--mn-text-secondary)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          }`}
        >
          <Strikethrough className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          aria-label="Inline code"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleCode().run()}
          className={`rounded-lg p-1.5 transition-colors ${
            editor.isActive("code")
              ? "bg-[var(--mn-active)] text-[var(--mn-text)]"
              : "text-[var(--mn-text-secondary)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          }`}
        >
          <Code className="h-3.5 w-3.5" />
        </button>

        <div className="relative">
          <button
            type="button"
            aria-label="Text color"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => toggleSubmenu("color")}
            className="rounded-lg p-1.5 text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          >
            <Palette className="h-3.5 w-3.5" />
          </button>
          {openMenu === "color" && (
            <div className="mn-animate-pop absolute top-full left-0 z-50 mt-1.5 flex gap-1 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-1.5 shadow-[var(--mn-shadow-lg)] backdrop-blur-md">
              {TEXT_COLORS.map((c) => (
                <button
                  key={c.label}
                  type="button"
                  aria-label={`Text color ${c.label}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    if (c.value) {
                      editor.chain().focus().setColor(c.value).run();
                    } else {
                      editor.chain().focus().unsetColor().run();
                    }
                    setOpenMenu(null);
                  }}
                  className="flex h-6 w-6 items-center justify-center rounded-md border border-[var(--mn-border)] text-[11px] font-semibold transition-colors hover:bg-[var(--mn-hover)]"
                  style={{ color: c.value ?? "var(--mn-text)" }}
                >
                  A
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="relative">
          <button
            type="button"
            aria-label="Highlight color"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => toggleSubmenu("highlight")}
            className={`rounded-lg p-1.5 transition-colors ${
              editor.isActive("highlight")
                ? "bg-[var(--mn-active)] text-[var(--mn-text)]"
                : "text-[var(--mn-text-secondary)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            }`}
          >
            <Highlighter className="h-3.5 w-3.5" />
          </button>
          {openMenu === "highlight" && (
            <div className="mn-animate-pop absolute top-full left-0 z-50 mt-1.5 flex gap-1 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-1.5 shadow-[var(--mn-shadow-lg)] backdrop-blur-md">
              {HIGHLIGHT_COLORS.map((c) => (
                <button
                  key={c.label}
                  type="button"
                  aria-label={`Highlight ${c.label}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    if (c.value) {
                      editor.chain().focus().setHighlight({ color: c.value }).run();
                    } else {
                      editor.chain().focus().unsetHighlight().run();
                    }
                    setOpenMenu(null);
                  }}
                  className="h-5 w-5 rounded-md border border-[var(--mn-border-strong)]"
                  style={{ backgroundColor: c.value ?? "var(--mn-surface)" }}
                />
              ))}
            </div>
          )}
        </div>

        <div className="relative">
          <button
            type="button"
            aria-label="Insert or edit link"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => toggleSubmenu("link")}
            className={`rounded-lg p-1.5 transition-colors ${
              editor.isActive("link")
                ? "bg-[var(--mn-active)] text-[var(--mn-text)]"
                : "text-[var(--mn-text-secondary)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            }`}
          >
            <LinkIcon className="h-3.5 w-3.5" />
          </button>
          {openMenu === "link" && (
            <div className="mn-animate-pop absolute top-full right-0 z-50 mt-1.5 flex items-center gap-1 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-1.5 shadow-[var(--mn-shadow-lg)] backdrop-blur-md">
              <input
                type="url"
                aria-label="Link URL"
                placeholder="https://..."
                value={linkDraft}
                onChange={(e) => setLinkDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    applyLink();
                  } else if (e.key === "Escape") {
                    setOpenMenu(null);
                  }
                }}
                className="w-48 rounded-lg border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] px-2 py-1 text-xs text-[var(--mn-text)] placeholder:text-[var(--mn-muted)] focus:border-[var(--mn-accent)] focus:outline-none"
              />
              <button
                type="button"
                onClick={applyLink}
                className="rounded-lg bg-[var(--mn-accent)] px-2.5 py-1 text-xs font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90"
              >
                Save
              </button>
            </div>
          )}
        </div>

        {isInTable && (
          <>
            <div className="mx-0.5 h-4 w-px bg-[var(--mn-border)]" />
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => editor.chain().focus().addRowAfter().run()}
              className="rounded-lg px-1.5 py-1 text-[11px] text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              +Row
            </button>
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => editor.chain().focus().addColumnAfter().run()}
              className="rounded-lg px-1.5 py-1 text-[11px] text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              +Col
            </button>
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => editor.chain().focus().deleteRow().run()}
              className="rounded-lg px-1.5 py-1 text-[11px] text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              -Row
            </button>
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => editor.chain().focus().deleteColumn().run()}
              className="rounded-lg px-1.5 py-1 text-[11px] text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              -Col
            </button>
            <button
              type="button"
              aria-label="Align left"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setTableTextAlign("left")}
              className="rounded-lg p-1 text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              <AlignLeft className="h-3 w-3" />
            </button>
            <button
              type="button"
              aria-label="Align center"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setTableTextAlign("center")}
              className="rounded-lg p-1 text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              <AlignCenter className="h-3 w-3" />
            </button>
            <button
              type="button"
              aria-label="Align right"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setTableTextAlign("right")}
              className="rounded-lg p-1 text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              <AlignRight className="h-3 w-3" />
            </button>
            <button
              type="button"
              aria-label="Delete table"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => editor.chain().focus().deleteTable().run()}
              className="rounded-lg p-1 text-[#d70015] transition-colors hover:bg-[#d70015]/10 dark:text-[#ff453a] dark:hover:bg-[#ff453a]/15"
            >
              <Trash2 className="h-3 w-3" />
            </button>
          </>
        )}
      </div>
    </BubbleMenu>
  );
}
