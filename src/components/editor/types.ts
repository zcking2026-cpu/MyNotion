import type { Editor, Range } from "@tiptap/core";
import type { ReactNode } from "react";

export interface NoteSummary {
  relPath: string;
  title: string;
  icon?: string | null;
  fileStem?: string;
}

export interface TocHeading {
  id: string;
  level: 1 | 2 | 3;
  text: string;
  pos: number;
  collapsed?: boolean;
}

export interface InlineAiTrigger {
  selectionText: string;
  range: { from: number; to: number };
  mode: "slash" | "selection";
}

export interface NotionEditorProps {
  notePath: string;
  vaultPath?: string | null;
  initialRaw: string;
  notesCatalog?: NoteSummary[];
  onContentChange: (nextRaw: string) => void;
  onOpenWikilink?: (target: string) => void;
  onTriggerInlineAi?: (ctx: InlineAiTrigger) => void;
  onHeadingsChange?: (headings: TocHeading[]) => void;
  renderDatabaseBlock?: (
    configYaml: string,
    onChangeYaml: (nextYaml: string) => void,
  ) => ReactNode;
  onEditorReady?: (editor: Editor | null) => void;
  readOnly?: boolean;
  className?: string;
}

export type SlashMenuCategory =
  | "AI"
  | "Basic"
  | "Media"
  | "Code & Math"
  | "Layout"
  | "Database";

export interface SlashCommandContext {
  editor: Editor;
  range: Range;
  onTriggerInlineAi?: (ctx: InlineAiTrigger) => void;
}

export interface SlashMenuItem {
  id: string;
  label: string;
  description: string;
  category: SlashMenuCategory;
  keywords: string[];
  iconName: string;
  execute: (ctx: SlashCommandContext) => void;
}
