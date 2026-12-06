import { Table, TableCell, TableHeader, TableRow } from "@tiptap/extension-table";
import Color from "@tiptap/extension-color";
import Highlight from "@tiptap/extension-highlight";
import Placeholder from "@tiptap/extension-placeholder";
import TaskItem from "@tiptap/extension-task-item";
import TaskList from "@tiptap/extension-task-list";
import { TextStyle } from "@tiptap/extension-text-style";
import Typography from "@tiptap/extension-typography";
import StarterKit from "@tiptap/starter-kit";
import { Extension, Mark, mergeAttributes, type AnyExtension, type Editor } from "@tiptap/core";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import type { ReactNode } from "react";
import type { TableTextAlign } from "../../../lib/markdown/types";
import type { NoteSummary, TocHeading } from "../types";
import {
  AiAnchorHighlight,
  aiAnchorHighlightPluginKey,
  clearEditorBlockAnchor,
  flashEditorBlockAnchor,
} from "./AiAnchorHighlight";
import {
  AiDiffDecoration,
  aiDiffDecorationPluginKey,
  clearAiDiffDecorations,
  setAiDiffDecorations,
} from "./AiDiffDecoration";
import { BookmarkNode } from "./BookmarkNode";
import { CalloutNode } from "./CalloutNode";
import { CodeBlockEnhanced } from "./CodeBlockEnhanced";
import { ColumnNode, ColumnsNode } from "./ColumnsNode";
import { DatabaseEmbedNode } from "./DatabaseEmbedNode";
import { HeadingFold, HEADING_FOLD_PLUGIN_KEY } from "./HeadingFold";
import { clearExternalMediaCache, ImageEnhanced } from "./ImageEnhanced";
import {
  isInsideLiteralCodeContext,
  MarkdownLiveRules,
  normalizeTypographyDashesForTable,
  shouldConvertPastedMarkdown,
} from "./MarkdownLiveRules";
import { MathBlockNode, MathInlineNode } from "./MathNodes";
import { MermaidNode } from "./MermaidNode";
import { RawBlockNode } from "./RawBlockNode";
import { ToggleNode } from "./ToggleNode";
import {
  BLOCK_ATOM_NODE_NAMES,
  ensureTrailingParagraphAndFocus,
  insertOrFocusParagraphAfter,
  TrailingBlockInteraction,
} from "./TrailingBlockInteraction";
import { VideoNode } from "./VideoNode";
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

function swapTopLevelBlock(editor: Editor, direction: -1 | 1): boolean {
  if (!editor.isEditable || editor.isDestroyed) {
    return false;
  }
  const { state, view } = editor;
  const { doc, selection } = state;
  if (doc.childCount < 2) {
    return false;
  }

  let blockIndex = -1;
  let blockPos = 0;

  if (selection instanceof NodeSelection && selection.$from.depth === 0) {
    blockPos = selection.from;
    blockIndex = doc.resolve(blockPos).index(0);
  } else if (selection.$from.depth >= 1) {
    blockIndex = selection.$from.index(0);
    blockPos = selection.$from.before(1);
  } else {
    return false;
  }

  const targetIndex = blockIndex + direction;
  if (targetIndex < 0 || targetIndex >= doc.childCount) {
    return false;
  }

  const currentNode = doc.child(blockIndex);
  const siblingNode = doc.child(targetIndex);
  const relFrom = Math.max(0, Math.min(currentNode.nodeSize, selection.from - blockPos));
  const relTo = Math.max(0, Math.min(currentNode.nodeSize, selection.to - blockPos));

  const tr = state.tr;
  let newBlockPos: number;

  if (direction === -1) {
    const siblingPos = blockPos - siblingNode.nodeSize;
    tr.replaceWith(siblingPos, blockPos + currentNode.nodeSize, [
      currentNode,
      siblingNode,
    ]);
    newBlockPos = siblingPos;
  } else {
    const siblingEnd = blockPos + currentNode.nodeSize + siblingNode.nodeSize;
    tr.replaceWith(blockPos, siblingEnd, [siblingNode, currentNode]);
    newBlockPos = blockPos + siblingNode.nodeSize;
  }

  if (selection instanceof NodeSelection) {
    tr.setSelection(NodeSelection.create(tr.doc, newBlockPos));
  } else {
    const maxPos = newBlockPos + currentNode.nodeSize;
    const clampedFrom = Math.max(
      newBlockPos,
      Math.min(maxPos, newBlockPos + relFrom),
    );
    const clampedTo = Math.max(
      newBlockPos,
      Math.min(maxPos, newBlockPos + relTo),
    );
    const nearFrom = TextSelection.near(
      tr.doc.resolve(clampedFrom),
      clampedFrom >= maxPos ? -1 : 1,
    );
    const nearTo = TextSelection.near(
      tr.doc.resolve(clampedTo),
      clampedTo >= maxPos ? -1 : 1,
    );
    if (nearFrom instanceof TextSelection && nearTo instanceof TextSelection) {
      tr.setSelection(TextSelection.between(nearFrom.$from, nearTo.$to));
    } else {
      tr.setSelection(nearFrom);
    }
  }
  tr.scrollIntoView();
  view.dispatch(tr);
  return true;
}

const StarterKitEnhanced = StarterKit.extend({
  addExtensions() {
    const parentExtensions = (this.parent?.() ?? []) as AnyExtension[];
    return parentExtensions.map((ext) => {
      if (ext.name !== "link") {
        return ext;
      }
      return (ext as Mark).extend({
        addAttributes() {
          return {
            ...this.parent?.(),
            title: {
              default: null,
              parseHTML: (element: HTMLElement) => element.getAttribute("title"),
              renderHTML: (attributes: Record<string, unknown>) =>
                typeof attributes.title === "string" && attributes.title.length > 0
                  ? { title: attributes.title }
                  : {},
            },
          };
        },
      });
    });
  },
});

const BlockMoveShortcuts = Extension.create({
  name: "blockMoveShortcuts",

  addKeyboardShortcuts() {
    return {
      "Alt-ArrowUp": () => swapTopLevelBlock(this.editor, -1),
      "Alt-ArrowDown": () => swapTopLevelBlock(this.editor, 1),
    };
  },
});

export interface CreateNotionExtensionsOptions {
  getNotePath: () => string;
  getVaultPath?: () => string | null;
  getExternalId?: () => string | null;
  getNotesCatalog: () => NoteSummary[];
  onOpenWikilink: (target: string) => void;
  onWikilinkSuggestionChange?: (state: WikilinkSuggestionState | null) => void;
  onWikilinkSuggestionKeyDown?: (event: KeyboardEvent) => boolean;
  getRenderDatabaseBlock: () =>
    | ((
        configYaml: string,
        onChangeYaml: (y: string) => void,
        options?: { readOnly?: boolean },
      ) => ReactNode)
    | undefined;
  onFoldChange?: (collapsedIds: string[]) => void;
  onHeadingsChange?: (headings: TocHeading[]) => void;
  onAiDiffInvalidated?: () => void;
  slashExtension?: AnyExtension;
}

export function createNotionExtensions(
  opts: CreateNotionExtensionsOptions,
): AnyExtension[] {
  const extensions: AnyExtension[] = [
    StarterKitEnhanced.configure({
      heading: { levels: [1, 2, 3, 4, 5, 6] },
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
      getExternalId: opts.getExternalId ?? (() => null),
    }),
    VideoNode.configure({
      getNotePath: opts.getNotePath,
      getVaultPath: opts.getVaultPath ?? (() => null),
      getExternalId: opts.getExternalId ?? (() => null),
    }),
    BlockMoveShortcuts,
    TrailingBlockInteraction,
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
    Highlight.extend({
      addInputRules() {
        return [];
      },
    }).configure({ multicolor: true }),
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
    AiDiffDecoration.configure({
      onAiDiffInvalidated: opts.onAiDiffInvalidated,
    }),
    AiAnchorHighlight,
    MarkdownLiveRules.configure({
      getNotePath: opts.getNotePath,
      getExternalId: opts.getExternalId ?? (() => null),
    }),
  ];

  if (opts.slashExtension) {
    extensions.push(opts.slashExtension);
  }

  return extensions;
}

export {
  AiAnchorHighlight,
  aiAnchorHighlightPluginKey,
  AiDiffDecoration,
  aiDiffDecorationPluginKey,
  BLOCK_ATOM_NODE_NAMES,
  BlockMoveShortcuts,
  BookmarkNode,
  CalloutNode,
  clearAiDiffDecorations,
  clearEditorBlockAnchor,
  clearExternalMediaCache,
  CodeBlockEnhanced,
  ColumnNode,
  ColumnsNode,
  DatabaseEmbedNode,
  ensureTrailingParagraphAndFocus,
  flashEditorBlockAnchor,
  HeadingFold,
  HEADING_FOLD_PLUGIN_KEY,
  ImageEnhanced,
  insertOrFocusParagraphAfter,
  isInsideLiteralCodeContext,
  MarkdownLiveRules,
  MathBlockNode,
  MathInlineNode,
  MermaidNode,
  normalizeTypographyDashesForTable,
  RawBlockNode,
  setAiDiffDecorations,
  shouldConvertPastedMarkdown,
  ToggleNode,
  TrailingBlockInteraction,
  VideoNode,
  WikilinkNode,
};
