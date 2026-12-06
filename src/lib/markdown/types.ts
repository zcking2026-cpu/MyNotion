export const NODE_TYPES = {
  doc: "doc",
  paragraph: "paragraph",
  heading: "heading",
  bulletList: "bulletList",
  orderedList: "orderedList",
  listItem: "listItem",
  taskList: "taskList",
  taskItem: "taskItem",
  blockquote: "blockquote",
  horizontalRule: "horizontalRule",
  codeBlock: "codeBlock",
  table: "table",
  tableRow: "tableRow",
  tableHeader: "tableHeader",
  tableCell: "tableCell",
  image: "image",
  video: "video",
  hardBreak: "hardBreak",
  text: "text",
  callout: "callout",
  toggle: "toggle",
  columns: "columns",
  column: "column",
  mathInline: "mathInline",
  mathBlock: "mathBlock",
  mermaidBlock: "mermaidBlock",
  bookmark: "bookmark",
  wikilink: "wikilink",
  databaseEmbed: "databaseEmbed",
  rawBlock: "rawBlock",
} as const;

export const MARK_TYPES = {
  bold: "bold",
  italic: "italic",
  strike: "strike",
  code: "code",
  highlight: "highlight",
  underline: "underline",
  link: "link",
} as const;

export type StandardNodeType =
  | "doc"
  | "paragraph"
  | "heading"
  | "bulletList"
  | "orderedList"
  | "listItem"
  | "taskList"
  | "taskItem"
  | "blockquote"
  | "horizontalRule"
  | "codeBlock"
  | "table"
  | "tableRow"
  | "tableHeader"
  | "tableCell"
  | "image"
  | "hardBreak"
  | "text";

export type CustomNotionNodeType =
  | "callout"
  | "toggle"
  | "columns"
  | "column"
  | "mathInline"
  | "mathBlock"
  | "mermaidBlock"
  | "bookmark"
  | "wikilink"
  | "databaseEmbed"
  | "video"
  | "rawBlock";

export type NotionNodeType = StandardNodeType | CustomNotionNodeType;

export type MarkType =
  | "bold"
  | "italic"
  | "strike"
  | "code"
  | "highlight"
  | "underline"
  | "link";

export type CalloutVariant = "info" | "tip" | "warning" | "danger" | "note";

export type TableTextAlign = "left" | "center" | "right" | null;

export interface LinkMark {
  type: "link";
  attrs: {
    href: string;
  };
}

export interface SimpleMark {
  type: Exclude<MarkType, "link">;
  attrs?: Record<string, any>;
}

export type NotionMark = SimpleMark | LinkMark;

export interface TiptapMark {
  type: MarkType | (string & {});
  attrs?: Record<string, any>;
  [key: string]: any;
}

/** Structural equivalent of @tiptap/core's JSONContent with zero DOM/Tiptap runtime dependency. */
export interface JSONContent {
  type?: NotionNodeType | (string & {});
  attrs?: Record<string, any>;
  content?: JSONContent[];
  marks?: TiptapMark[];
  text?: string;
  [key: string]: any;
}

export interface TextNode extends JSONContent {
  type: "text";
  text: string;
  marks?: TiptapMark[];
}

export interface HardBreakNode extends JSONContent {
  type: "hardBreak";
}

export interface MathInlineNode extends JSONContent {
  type: "mathInline";
  attrs: {
    latex: string;
  };
}

export interface WikilinkNode extends JSONContent {
  type: "wikilink";
  attrs: {
    target: string;
    alias: string | null;
  };
}

export type InlineContent = TextNode | HardBreakNode | MathInlineNode | WikilinkNode;

export interface ParagraphNode extends JSONContent {
  type: "paragraph";
  content?: JSONContent[];
}

export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

export interface HeadingNode extends JSONContent {
  type: "heading";
  attrs: {
    level: HeadingLevel;
  };
  content?: JSONContent[];
}

export interface BulletListNode extends JSONContent {
  type: "bulletList";
  content: ListItemNode[];
}

export interface OrderedListNode extends JSONContent {
  type: "orderedList";
  attrs?: {
    start?: number;
  };
  content: ListItemNode[];
}

export interface ListItemNode extends JSONContent {
  type: "listItem";
  content: JSONContent[];
}

export interface TaskListNode extends JSONContent {
  type: "taskList";
  content: TaskItemNode[];
}

export interface TaskItemNode extends JSONContent {
  type: "taskItem";
  attrs: {
    checked: boolean;
  };
  content: JSONContent[];
}

export interface BlockquoteNode extends JSONContent {
  type: "blockquote";
  content: JSONContent[];
}

export interface HorizontalRuleNode extends JSONContent {
  type: "horizontalRule";
}

export interface CodeBlockNode extends JSONContent {
  type: "codeBlock";
  attrs: {
    language: string | null;
    title: string | null;
  };
  content?: TextNode[];
}

export interface TableHeaderNode extends JSONContent {
  type: "tableHeader";
  attrs: {
    textAlign?: TableTextAlign;
  };
  content: JSONContent[];
}

export interface TableCellNode extends JSONContent {
  type: "tableCell";
  attrs: {
    textAlign?: TableTextAlign;
  };
  content: JSONContent[];
}

export interface TableRowNode extends JSONContent {
  type: "tableRow";
  content: (TableHeaderNode | TableCellNode)[];
}

export interface TableNode extends JSONContent {
  type: "table";
  content: TableRowNode[];
}

export interface ImageNode extends JSONContent {
  type: "image";
  attrs: {
    src: string;
    alt: string | null;
    title: string | null;
    width: number | null;
  };
}

export interface VideoNode extends JSONContent {
  type: "video";
  attrs: {
    src: string;
    width: number | null;
    title: string | null;
  };
}

export interface CalloutNode extends JSONContent {
  type: "callout";
  attrs: {
    variant: CalloutVariant;
    title: string | null;
  };
  content: JSONContent[];
}

export interface ToggleNode extends JSONContent {
  type: "toggle";
  attrs: {
    summary: string;
  };
  content: JSONContent[];
}

export interface ColumnNode extends JSONContent {
  type: "column";
  content: JSONContent[];
}

export interface ColumnsNode extends JSONContent {
  type: "columns";
  content: ColumnNode[];
}

export interface MathBlockNode extends JSONContent {
  type: "mathBlock";
  attrs: {
    latex: string;
  };
}

export interface MermaidBlockNode extends JSONContent {
  type: "mermaidBlock";
  attrs: {
    code: string;
  };
}

export interface BookmarkNode extends JSONContent {
  type: "bookmark";
  attrs: {
    url: string;
    title: string | null;
    description: string | null;
    favicon: string | null;
  };
}

export interface DatabaseEmbedNode extends JSONContent {
  type: "databaseEmbed";
  attrs: {
    configYaml: string;
  };
}

export interface RawBlockNode extends JSONContent {
  type: "rawBlock";
  attrs: {
    raw: string;
  };
}

export interface DocNode extends JSONContent {
  type: "doc";
  content: JSONContent[];
}

export interface FrontmatterParseResult {
  frontmatter: Record<string, unknown>;
  frontmatterRaw: string | null;
  body: string;
}

export interface ParsedDocument {
  frontmatter: Record<string, unknown>;
  frontmatterRaw: string | null;
  doc: JSONContent;
}
