import { Extension, type Editor, type Range } from "@tiptap/core";
import { PluginKey } from "@tiptap/pm/state";
import Suggestion, { type SuggestionProps } from "@tiptap/suggestion";
import {
  AlertCircle,
  Bookmark,
  ChevronRightSquare,
  Code2,
  Columns2,
  Columns3,
  Database,
  Heading1,
  Heading2,
  Heading3,
  Image as ImageIcon,
  List,
  ListChecks,
  ListOrdered,
  Minus,
  Pilcrow,
  Quote,
  Sigma,
  Table as TableIcon,
  Video,
  Workflow,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { SlashMenuCategory, SlashMenuItem } from "./types";

export const SLASH_MENU_PLUGIN_KEY = new PluginKey("mynotionSlashMenu");

export interface SlashMenuState {
  active: boolean;
  query: string;
  range: Range;
  items: SlashMenuItem[];
  clientRect: (() => DOMRect | null) | null;
  selectItem: (item: SlashMenuItem) => void;
}

export interface ExtendedSlashContext {
  editor: Editor;
  range: Range;
  onRequestImageInsert?: (range: Range) => void;
  onRequestVideoInsert?: (range: Range) => void;
}

export const SLASH_ITEMS: SlashMenuItem[] = [
  {
    id: "paragraph",
    label: "Text",
    description: "Plain paragraph block",
    category: "Basic",
    keywords: ["text", "paragraph", "p", "plain"],
    iconName: "pilcrow",
    execute: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setParagraph().run();
    },
  },
  {
    id: "heading1",
    label: "Heading 1",
    description: "Large section heading",
    category: "Basic",
    keywords: ["h1", "heading", "title", "#"],
    iconName: "h1",
    execute: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setHeading({ level: 1 }).run();
    },
  },
  {
    id: "heading2",
    label: "Heading 2",
    description: "Medium section heading",
    category: "Basic",
    keywords: ["h2", "heading", "subtitle", "##"],
    iconName: "h2",
    execute: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setHeading({ level: 2 }).run();
    },
  },
  {
    id: "heading3",
    label: "Heading 3",
    description: "Small subsection heading",
    category: "Basic",
    keywords: ["h3", "heading", "subheading", "###"],
    iconName: "h3",
    execute: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setHeading({ level: 3 }).run();
    },
  },
  {
    id: "bulletList",
    label: "Bullet List",
    description: "Create a simple bulleted list",
    category: "Basic",
    keywords: ["ul", "bullet", "list", "-"],
    iconName: "list",
    execute: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleBulletList().run();
    },
  },
  {
    id: "orderedList",
    label: "Numbered List",
    description: "Create a numbered list",
    category: "Basic",
    keywords: ["ol", "ordered", "numbered", "list", "1."],
    iconName: "ordered",
    execute: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleOrderedList().run();
    },
  },
  {
    id: "taskList",
    label: "To-do List",
    description: "Track tasks with checkboxes",
    category: "Basic",
    keywords: ["todo", "task", "checkbox", "check"],
    iconName: "tasks",
    execute: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleTaskList().run();
    },
  },
  {
    id: "callout",
    label: "Callout",
    description: "Highlight info, tips, or warnings",
    category: "Basic",
    keywords: ["callout", "info", "tip", "warning", "danger", "note", "alert"],
    iconName: "callout",
    execute: ({ editor, range }) => {
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertContent({
          type: "callout",
          attrs: { variant: "info", title: null },
          content: [{ type: "paragraph" }],
        })
        .run();
    },
  },
  {
    id: "toggle",
    label: "Toggle",
    description: "Collapsible section block",
    category: "Basic",
    keywords: ["toggle", "details", "collapse", "accordion", "dropdown"],
    iconName: "toggle",
    execute: ({ editor, range }) => {
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertContent({
          type: "toggle",
          attrs: { summary: "Toggle" },
          content: [{ type: "paragraph" }],
        })
        .run();
    },
  },
  {
    id: "blockquote",
    label: "Quote",
    description: "Capture a quotation",
    category: "Basic",
    keywords: ["quote", "blockquote", ">"],
    iconName: "quote",
    execute: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleBlockquote().run();
    },
  },
  {
    id: "divider",
    label: "Divider",
    description: "Horizontal divider line",
    category: "Basic",
    keywords: ["divider", "hr", "line", "separator", "---"],
    iconName: "divider",
    execute: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setHorizontalRule().run();
    },
  },
  {
    id: "image",
    label: "Image",
    description: "Upload or embed an image",
    category: "Media",
    keywords: ["image", "img", "picture", "photo", "asset"],
    iconName: "image",
    execute: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).run();
    },
  },
  {
    id: "video",
    label: "Video",
    description: "Embed a local video or media URL",
    category: "Media",
    keywords: ["video", "mp4", "webm", "mov", "movie", "media"],
    iconName: "video",
    execute: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).run();
    },
  },
  {
    id: "bookmark",
    label: "Bookmark",
    description: "Embed a web link card with preview metadata",
    category: "Media",
    keywords: ["bookmark", "url", "web", "link", "card"],
    iconName: "bookmark",
    execute: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertBookmark("").run();
    },
  },
  {
    id: "codeBlock",
    label: "Code Block",
    description: "Syntax-highlighted code block",
    category: "Code & Math",
    keywords: ["code", "codeblock", "snippet", "pre", "```"],
    iconName: "code",
    execute: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setCodeBlock().run();
    },
  },
  {
    id: "mathInline",
    label: "Inline Math",
    description: "Inline KaTeX formula",
    category: "Code & Math",
    keywords: ["math", "latex", "katex", "inline", "equation"],
    iconName: "math",
    execute: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertMathInline("E = mc^2").run();
    },
  },
  {
    id: "mathBlock",
    label: "Math Block",
    description: "Display KaTeX equation block",
    category: "Code & Math",
    keywords: ["math", "mathblock", "katex", "latex", "formula", "$$"],
    iconName: "math",
    execute: ({ editor, range }) => {
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertMathBlock("\\sum_{i=1}^{n} x_i")
        .run();
    },
  },
  {
    id: "mermaid",
    label: "Mermaid Diagram",
    description: "Flowchart, sequence, or architecture diagram",
    category: "Code & Math",
    keywords: ["mermaid", "diagram", "flowchart", "chart", "graph"],
    iconName: "mermaid",
    execute: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertMermaidBlock().run();
    },
  },
  {
    id: "table",
    label: "Table",
    description: "Insert a GFM table",
    category: "Layout",
    keywords: ["table", "grid", "spreadsheet"],
    iconName: "table",
    execute: ({ editor, range }) => {
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertTable({ rows: 3, cols: 3, withHeaderRow: true })
        .run();
    },
  },
  {
    id: "columns2",
    label: "2 Columns",
    description: "Two side-by-side columns",
    category: "Layout",
    keywords: ["columns", "2col", "layout", "split"],
    iconName: "columns2",
    execute: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertColumns(2).run();
    },
  },
  {
    id: "columns3",
    label: "3 Columns",
    description: "Three side-by-side columns",
    category: "Layout",
    keywords: ["columns", "3col", "layout"],
    iconName: "columns3",
    execute: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertColumns(3).run();
    },
  },
  {
    id: "database",
    label: "Database View",
    description: "Embed a Table or Kanban view over Vault notes",
    category: "Database",
    keywords: ["database", "db", "kanban", "board", "table"],
    iconName: "database",
    execute: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertDatabaseEmbed().run();
    },
  },
];

export function filterSlashItems(query: string): SlashMenuItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return SLASH_ITEMS;
  }
  return SLASH_ITEMS.filter((item) => {
    if (item.label.toLowerCase().includes(needle)) {
      return true;
    }
    if (item.description.toLowerCase().includes(needle)) {
      return true;
    }
    return item.keywords.some((kw) => kw.toLowerCase().includes(needle));
  });
}

function renderSlashIcon(iconName: string) {
  const cls = "h-3.5 w-3.5 shrink-0 text-[var(--mn-muted)]";
  switch (iconName) {
    case "pilcrow":
      return <Pilcrow className={cls} />;
    case "h1":
      return <Heading1 className={cls} />;
    case "h2":
      return <Heading2 className={cls} />;
    case "h3":
      return <Heading3 className={cls} />;
    case "list":
      return <List className={cls} />;
    case "ordered":
      return <ListOrdered className={cls} />;
    case "tasks":
      return <ListChecks className={cls} />;
    case "callout":
      return <AlertCircle className={cls} />;
    case "toggle":
      return <ChevronRightSquare className={cls} />;
    case "quote":
      return <Quote className={cls} />;
    case "divider":
      return <Minus className={cls} />;
    case "image":
      return <ImageIcon className={cls} />;
    case "video":
      return <Video className={cls} />;
    case "bookmark":
      return <Bookmark className={cls} />;
    case "code":
      return <Code2 className={cls} />;
    case "math":
      return <Sigma className={cls} />;
    case "mermaid":
      return <Workflow className={cls} />;
    case "table":
      return <TableIcon className={cls} />;
    case "columns2":
      return <Columns2 className={cls} />;
    case "columns3":
      return <Columns3 className={cls} />;
    case "database":
      return <Database className={cls} />;
    default:
      return <Pilcrow className={cls} />;
  }
}

export interface CreateSlashExtensionOptions {
  onStateChange: (state: SlashMenuState | null) => void;
  onKeyDown: (event: KeyboardEvent) => boolean;
  onRequestImageInsert?: () => void;
  onRequestVideoInsert?: () => void;
}

export function createSlashCommandExtension(
  opts: CreateSlashExtensionOptions,
): Extension {
  return Extension.create({
    name: "slashCommand",

    addProseMirrorPlugins() {
      const emit = (
        props: SuggestionProps<SlashMenuItem, SlashMenuItem>,
        active: boolean,
      ) => {
        if (!active) {
          opts.onStateChange(null);
          return;
        }
        const items =
          props.items.length > 0 ? props.items : filterSlashItems(props.query);
        opts.onStateChange({
          active: true,
          query: props.query,
          range: props.range,
          items,
          clientRect: props.clientRect ?? null,
          selectItem: (item) => props.command(item),
        });
      };

      return [
        Suggestion<SlashMenuItem, SlashMenuItem>({
          pluginKey: SLASH_MENU_PLUGIN_KEY,
          editor: this.editor,
          char: "/",
          allowedPrefixes: [" ", "\t"],
          allowSpaces: false,
          items: ({ query }) => filterSlashItems(query),
          command: ({ editor, range, props: item }) => {
            if (item.id === "image" && opts.onRequestImageInsert) {
              editor.chain().focus().deleteRange(range).run();
              opts.onRequestImageInsert();
              return;
            }
            if (item.id === "video" && opts.onRequestVideoInsert) {
              editor.chain().focus().deleteRange(range).run();
              opts.onRequestVideoInsert();
              return;
            }
            item.execute({
              editor,
              range,
            });
          },
          render: () => ({
            onStart: (props) => emit(props, true),
            onUpdate: (props) => emit(props, true),
            onExit: (props) => emit(props, false),
            onKeyDown: ({ event }) => opts.onKeyDown(event),
          }),
        }),
      ];
    },
  });
}

const CATEGORY_ORDER: SlashMenuCategory[] = [
  "Basic",
  "Media",
  "Code & Math",
  "Layout",
  "Database",
];

export interface SlashMenuProps {
  state: SlashMenuState | null;
  selectedIndex: number;
  onSelectIndex: (idx: number) => void;
}

export function SlashMenu({
  state,
  selectedIndex,
  onSelectIndex,
}: SlashMenuProps) {
  const [coords, setCoords] = useState<{ left: number; top: number }>({
    left: 24,
    top: 80,
  });
  const selectedBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!state?.active) {
      return;
    }
    selectedBtnRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [selectedIndex, state?.active, state?.items]);

  useEffect(() => {
    if (!state?.active || !state.clientRect) {
      return;
    }
    try {
      const rect = state.clientRect();
      if (rect) {
        const clampedTop = Math.min(
          Math.max(12, rect.bottom + 6),
          Math.max(12, window.innerHeight - 320),
        );
        const clampedLeft = Math.min(
          Math.max(12, rect.left),
          Math.max(12, window.innerWidth - 280),
        );
        setCoords({ left: clampedLeft, top: clampedTop });
      }
    } catch {
      // jsdom environments without layout boxes fall back cleanly.
    }
  }, [state]);

  if (!state?.active) {
    return null;
  }

  const grouped = CATEGORY_ORDER.map((category) => ({
    category,
    items: state.items.filter((item) => item.category === category),
  })).filter((g) => g.items.length > 0);

  let flatIdx = -1;

  return (
    <div
      role="listbox"
      aria-label="Slash command menu"
      style={{ position: "fixed", left: coords.left, top: coords.top }}
      className="mynotion-slash-menu mn-animate-pop z-50 max-h-80 w-72 overflow-y-auto rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-1.5 shadow-[var(--mn-shadow-lg)] backdrop-blur-md"
    >
      {state.items.length === 0 ? (
        <div className="px-3 py-2 text-xs text-[var(--mn-muted)]">
          No matching blocks for &ldquo;/{state.query}&rdquo;
        </div>
      ) : (
        grouped.map((group) => (
          <div key={group.category} className="mb-1.5 last:mb-0">
            <div className="px-2 py-1 text-[10px] font-semibold tracking-wider text-[var(--mn-muted)] uppercase">
              {group.category}
            </div>
            {group.items.map((item) => {
              flatIdx += 1;
              const currentIdx = flatIdx;
              const isSelected = currentIdx === selectedIndex;
              return (
                <button
                  key={item.id}
                  ref={isSelected ? selectedBtnRef : undefined}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onMouseEnter={() => onSelectIndex(currentIdx)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => state.selectItem(item)}
                  className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors ${
                    isSelected
                      ? "bg-[var(--mn-hover)] text-[var(--mn-text)]"
                      : "text-[var(--mn-text)] hover:bg-[var(--mn-hover)]"
                  }`}
                >
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                    {renderSlashIcon(item.iconName)}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[12.5px] font-medium text-[var(--mn-text)]">
                      {item.label}
                    </span>
                    <span className="block truncate text-[11px] text-[var(--mn-muted)]">
                      {item.description}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        ))
      )}
    </div>
  );
}
