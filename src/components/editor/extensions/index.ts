import { Table, TableCell, TableHeader, TableRow } from "@tiptap/extension-table";
import Color from "@tiptap/extension-color";
import Highlight from "@tiptap/extension-highlight";
import Placeholder from "@tiptap/extension-placeholder";
import TaskItem from "@tiptap/extension-task-item";
import TaskList from "@tiptap/extension-task-list";
import { TextStyle } from "@tiptap/extension-text-style";
import Typography from "@tiptap/extension-typography";
import StarterKit from "@tiptap/starter-kit";
import { mergeAttributes, type AnyExtension } from "@tiptap/core";
import type { ReactNode } from "react";
import type { TableTextAlign } from "../../../lib/markdown/types";
import type { NoteSummary, TocHeading } from "../types";
import { BookmarkNode } from "./BookmarkNode";
import { CalloutNode } from "./CalloutNode";
import { CodeBlockEnhanced } from "./CodeBlockEnhanced";
import { ColumnNode, ColumnsNode } from "./ColumnsNode";
import { DatabaseEmbedNode } from "./DatabaseEmbedNode";
import { HeadingFold, HEADING_FOLD_PLUGIN_KEY } from "./HeadingFold";
import { ImageEnhanced } from "./ImageEnhanced";
import { MathBlockNode, MathInlineNode } from "./MathNodes";
import { MermaidNode } from "./MermaidNode";
import { RawBlockNode } from "./RawBlockNode";
import { ToggleNode } from "./ToggleNode";
import { WikilinkNode, type WikilinkSuggestionState } from "./WikilinkNode";

function normalizeTextAlign(value: unknown): TableTextAlign {
  if (value === "left" || value === "center" || value === "right") {
    return value;
  }
  return null;
}

const TableHeaderEnhanced = TableHeader.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      textAlign: {
        default: null as TableTextAlign,
        parseHTML: (element) =>
          normalizeTextAlign(
            element.style.textAlign || element.getAttribute("align"),
          ),
        renderHTML: (attributes) => {
          const align = normalizeTextAlign(attributes.textAlign);
          return align ? { style: `text-align: ${align}` } : {};
        },
      },
    };
  },
  renderHTML({ HTMLAttributes }) {
    return ["th", mergeAttributes(this.options.HTMLAttributes, HTMLAttributes), 0];
  },
});

const TableCellEnhanced = TableCell.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      textAlign: {
        default: null as TableTextAlign,
        parseHTML: (element) =>
          normalizeTextAlign(
            element.style.textAlign || element.getAttribute("align"),
          ),
        renderHTML: (attributes) => {
          const align = normalizeTextAlign(attributes.textAlign);
          return align ? { style: `text-align: ${align}` } : {};
        },
      },
    };
  },
  renderHTML({ HTMLAttributes }) {
    return ["td", mergeAttributes(this.options.HTMLAttributes, HTMLAttributes), 0];
  },
});

export interface CreateNotionExtensionsOptions {
  getNotePath: () => string;
  getVaultPath?: () => string | null;
  getNotesCatalog: () => NoteSummary[];
  onOpenWikilink: (target: string) => void;
  onWikilinkSuggestionChange?: (state: WikilinkSuggestionState | null) => void;
  onWikilinkSuggestionKeyDown?: (event: KeyboardEvent) => boolean;
  getRenderDatabaseBlock: () =>
    | ((configYaml: string, onChangeYaml: (y: string) => void) => ReactNode)
    | undefined;
  onFoldChange?: (collapsedIds: string[]) => void;
  onHeadingsChange?: (headings: TocHeading[]) => void;
  slashExtension?: AnyExtension;
}

export function createNotionExtensions(
  opts: CreateNotionExtensionsOptions,
): AnyExtension[] {
  const extensions: AnyExtension[] = [
    StarterKit.configure({
      heading: { levels: [1, 2, 3] },
      codeBlock: false,
      trailingNode: false,
      link: {
        openOnClick: false,
        autolink: true,
        linkOnPaste: true,
      },
    }),
    CodeBlockEnhanced,
    Table.configure({ resizable: true }),
    TableRow,
    TableHeaderEnhanced,
    TableCellEnhanced,
    TaskList,
    TaskItem.configure({ nested: true }),
    ImageEnhanced.configure({
      getNotePath: opts.getNotePath,
      getVaultPath: opts.getVaultPath ?? (() => null),
    }),
    Placeholder.configure({
      placeholder: ({ node }) => {
        if (node.type.name === "heading") {
          return `Heading ${String(node.attrs.level ?? 1)}`;
        }
        return "Type '/' for commands, '[[' to link notes...";
      },
    }),
    TextStyle,
    Color,
    Highlight.configure({ multicolor: true }),
    Typography,
    CalloutNode,
    ToggleNode,
    ColumnNode,
    ColumnsNode,
    MathInlineNode,
    MathBlockNode,
    MermaidNode,
    BookmarkNode.configure({
      getNotePath: opts.getNotePath,
    }),
    WikilinkNode.configure({
      getNotesCatalog: opts.getNotesCatalog,
      onOpenWikilink: opts.onOpenWikilink,
      onSuggestionStateChange: opts.onWikilinkSuggestionChange,
      onSuggestionKeyDown: opts.onWikilinkSuggestionKeyDown,
    }),
    DatabaseEmbedNode.configure({
      getRenderDatabaseBlock: opts.getRenderDatabaseBlock,
    }),
    RawBlockNode,
    HeadingFold.configure({
      onFoldChange: opts.onFoldChange,
      onHeadingsChange: opts.onHeadingsChange,
    }),
  ];

  if (opts.slashExtension) {
    extensions.push(opts.slashExtension);
  }

  return extensions;
}

export {
  BookmarkNode,
  CalloutNode,
  CodeBlockEnhanced,
  ColumnNode,
  ColumnsNode,
  DatabaseEmbedNode,
  HeadingFold,
  HEADING_FOLD_PLUGIN_KEY,
  ImageEnhanced,
  MathBlockNode,
  MathInlineNode,
  MermaidNode,
  RawBlockNode,
  ToggleNode,
  WikilinkNode,
};
