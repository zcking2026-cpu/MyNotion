import type { Editor } from "@tiptap/core";
import type { InlineAiTrigger } from "../../components/editor/types";
import type { LlmToolDefinition } from "../tauri";
import { resolveEditTargetRange, type ResolvedEditTarget } from "./inNoteDiff";
import { resolveAnchorBlockPos } from "./noteAnchors";
import type { IndexedNoteBlock } from "./types";
import { formatCurrentDateContext, WEB_LLM_TOOLS } from "./webTools";

export const PROPOSE_NOTE_EDIT_TOOL_NAME = "propose_note_edit";
export const MAX_IN_NOTE_WEB_STEPS = 5;

export type ProposedNoteEditScope =
  | "selection"
  | "paragraph"
  | "cursor"
  | "block"
  | "whole_note";

export interface ProposedNoteEdit {
  scope: ProposedNoteEditScope;
  blockId?: string;
  replacementMarkdown: string;
  summary?: string;
}

const VALID_PROPOSED_SCOPES: ReadonlySet<string> = new Set([
  "selection",
  "paragraph",
  "cursor",
  "block",
  "whole_note",
]);

export const PROPOSE_NOTE_EDIT_TOOL: LlmToolDefinition = {
  name: PROPOSE_NOTE_EDIT_TOOL_NAME,
  description:
    "Propose a direct Markdown edit or insertion to the current note so the user can inspect it as an in-document red/green diff. Call this ONLY when editing intent and target scope are clear; otherwise reply conversationally without calling this tool.",
  parameters: {
    type: "object",
    properties: {
      scope: {
        type: "string",
        enum: ["selection", "paragraph", "cursor", "block", "whole_note"],
        description:
          "Target scope: 'selection' for currently selected text, 'paragraph' for current paragraph, 'cursor' to insert/continue at cursor without replacing existing text, 'block' for a specific indexed block (requires block_id like 'P3'), or 'whole_note' for editing/restructuring the whole note.",
      },
      block_id: {
        type: "string",
        description:
          "Optional indexed block ID (e.g. 'P3'), used when scope is 'block' or 'paragraph'.",
      },
      replacement_markdown: {
        type: "string",
        description:
          "Clean Markdown replacement or insertion content. Never wrap the whole output in outer ```markdown fences or include conversational commentary.",
      },
      summary: {
        type: "string",
        description: "Optional concise one-line description of the proposed edit.",
      },
    },
    required: ["scope", "replacement_markdown"],
    additionalProperties: false,
  },
};

export const IN_NOTE_AI_TOOLS: LlmToolDefinition[] = [
  PROPOSE_NOTE_EDIT_TOOL,
  ...WEB_LLM_TOOLS,
];

export interface BuildInNoteSystemPromptParams {
  notePath?: string;
  indexedBlocksText: string;
  hasSelection: boolean;
  selectionText?: string;
  selectionBlockId?: string;
  cursorBlockId?: string;
  cursorLineEmpty?: boolean;
  currentDate?: Date;
}

export function buildInNoteSystemPrompt(
  params: BuildInNoteSystemPromptParams,
): string {
  const contextLines: string[] = [
    `当前本地日期：${formatCurrentDateContext(params.currentDate)}`,
  ];
  if (params.notePath) {
    contextLines.push(`笔记路径：${params.notePath}`);
  }
  if (params.hasSelection) {
    const loc = params.selectionBlockId ? `（位于 [${params.selectionBlockId}]）` : "";
    contextLines.push(`当前选中状态：已选中文本${loc}`);
    if (params.selectionText !== undefined) {
      contextLines.push(`选中内容：\n"""\n${params.selectionText}\n"""`);
    }
  } else {
    const cursorLoc = params.cursorBlockId ? `[${params.cursorBlockId}]` : "未知位置";
    const lineState = params.cursorLineEmpty ? "当前行为空行" : "当前行包含已有内容";
    contextLines.push(`当前选中状态：未选中文本（光标位于 ${cursorLoc}，${lineState}）`);
  }

  const indexed = params.indexedBlocksText.trim();
  contextLines.push(
    indexed
      ? `当前笔记段落索引：\n${indexed}`
      : "当前笔记段落索引：（当前笔记暂无正文内容）",
  );

  return [
    "你是 MyNotion 的笔记内 AI 助手，统一负责对话分析与文档修改提案，无需用户手动切换模式或范围。",
    "",
    "【当前笔记上下文】",
    contextLines.join("\n\n"),
    "",
    "【自主路由规则】",
    "1. **保持只读对话 / 诊断 / 澄清（不要调用 propose_note_edit）**：",
    "   - 当用户在提问、讨论思路、要求诊断段落问题/校对语病/总结要点，或者修改意图/目标范围尚不明确（例如仅说“改一下这里”而未选中且目标模糊）时，直接用简练清晰的文字回复或提出 1 个澄清问题，**不要调用 propose_note_edit**。",
    "   - 每次引用笔记中的具体段落、问题或建议位置时，必须使用精确锚点语法 `[[#P<n>|简短说明]]`（例如 `[[#P2|第2段：缺少过渡]]`），其中 `P<n>` 必须严格对应上方段落索引中的 `[P1]`, `[P2]`... 编号。",
    "2. **直接发起修改提案（调用 propose_note_edit）**：",
    "   - 一旦用户的写作、改写、扩写、精简、润色、翻译、整理排版或修复意图明确（包括在多轮对话澄清或确认之后，例如“好，按你的建议改第2段”），立即调用 `propose_note_edit` 工具。",
    "   - 系统会在文档内自动生成红绿 Diff 预览，用户确认前不会改动正文。",
    "   - 精准选择 `scope` 与 `block_id`：",
    "     - 修改用户当前选中的文本 -> `scope: \"selection\"`",
    "     - 在光标处续写、补充或插入新内容 -> `scope: \"cursor\"`（`replacement_markdown` 只写新增部分，不要重复已有文本）",
    "     - 修改特定编号的段落或区块（如第 2 段） -> `scope: \"block\"` 并传入 `block_id: \"P2\"`",
    "     - 修改当前光标所在段落 -> `scope: \"paragraph\"`（可选传 `block_id`）",
    "     - 润色、精简、翻译或重构整篇笔记 -> `scope: \"whole_note\"`",
    "   - `replacement_markdown` 必须仅输出干净的目标 Markdown 正文：不要包含寒暄解释或注释，不要包含 YAML frontmatter，也不要在最外层包裹多余的 ```markdown 代码块；保留原有 `[[wikilink]]` 与 `$math$` 语法。",
    "   - `summary` 用简短的一句话概括本次修改意图。",
    "",
    "【网络访问能力】",
    "- 当用户询问今日新闻、最新事件、实时事实、外部资料或需要核验公开网页链接时，请先调用 `web_search` 检索公开网页信息，必要时再调用 `web_fetch` 读取指定网页正文（均为只读工具，自动执行）。",
    "- 收集到可靠事实后，根据用户意图直接回复总结与来源链接，或调用 `propose_note_edit` 将结构化整理结果（附清晰来源链接）写入当前笔记并生成红绿 Diff 预览。",
  ].join("\n");
}

function normalizeScope(raw: unknown): ProposedNoteEditScope | null {
  if (typeof raw !== "string") {
    return null;
  }
  const clean = raw.trim().toLowerCase();
  return VALID_PROPOSED_SCOPES.has(clean) ? (clean as ProposedNoteEditScope) : null;
}

function normalizeBlockId(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const cleaned = raw
    .trim()
    .replace(/^\[\[#?/, "")
    .replace(/\]\]$/, "")
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .replace(/^#/, "")
    .trim();
  if (!cleaned) {
    return undefined;
  }
  if (/^p\d+$/i.test(cleaned)) {
    return cleaned.toUpperCase();
  }
  return cleaned;
}

export function parseProposedEditFromToolCall(toolCall: {
  name?: string;
  arguments?: string;
}): ProposedNoteEdit | null {
  if (toolCall.name?.trim() !== PROPOSE_NOTE_EDIT_TOOL_NAME) {
    return null;
  }
  const rawArgs = typeof toolCall.arguments === "string" ? toolCall.arguments.trim() : "";
  if (!rawArgs) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArgs);
  } catch {
    return null;
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  const scope = normalizeScope(record.scope);
  if (!scope) {
    return null;
  }

  const replacementRaw =
    typeof record.replacement_markdown === "string"
      ? record.replacement_markdown
      : typeof record.replacementMarkdown === "string"
        ? record.replacementMarkdown
        : null;
  if (replacementRaw === null) {
    return null;
  }

  const blockId = normalizeBlockId(record.block_id ?? record.blockId);
  const summary =
    typeof record.summary === "string" && record.summary.trim().length > 0
      ? record.summary.trim()
      : undefined;

  return {
    scope,
    ...(blockId ? { blockId } : {}),
    replacementMarkdown: replacementRaw,
    ...(summary ? { summary } : {}),
  };
}

function isEscapedIndex(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function findMatchingInlineCodeEnd(
  text: string,
  openEnd: number,
  tickCount: number,
): number {
  let pos = openEnd;
  while (pos < text.length) {
    if (text.startsWith("\n\n", pos) || text.startsWith("\r\n\r\n", pos)) {
      return -1;
    }
    if (text[pos] === "`") {
      let runEnd = pos + 1;
      while (runEnd < text.length && text[runEnd] === "`") {
        runEnd += 1;
      }
      if (runEnd - pos === tickCount) {
        return runEnd;
      }
      pos = runEnd;
      continue;
    }
    pos += 1;
  }
  return -1;
}

function matchFenceLineOpen(
  text: string,
  lineStart: number,
): { char: "`" | "~"; len: number } | null {
  let lineEnd = text.indexOf("\n", lineStart);
  if (lineEnd === -1) {
    lineEnd = text.length;
  }
  const line = text.slice(lineStart, lineEnd).replace(/\r$/, "");
  const m = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!m) {
    return null;
  }
  const fence = m[1];
  const char = fence[0] as "`" | "~";
  if (char === "`" && m[2].includes("`")) {
    return null;
  }
  return { char, len: fence.length };
}

function findFenceCloseEnd(
  text: string,
  afterOpenLineStart: number,
  char: "`" | "~",
  minLen: number,
): number {
  let pos = afterOpenLineStart;
  while (pos < text.length) {
    let lineEnd = text.indexOf("\n", pos);
    const hasNewline = lineEnd !== -1;
    if (!hasNewline) {
      lineEnd = text.length;
    }
    const line = text.slice(pos, lineEnd).replace(/\r$/, "");
    const closeMatch = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
    if (
      closeMatch &&
      closeMatch[1][0] === char &&
      closeMatch[1].length >= minLen
    ) {
      return hasNewline ? lineEnd + 1 : lineEnd;
    }
    pos = hasNewline ? lineEnd + 1 : text.length;
  }
  return text.length;
}

function findOpeningTagEnd(text: string, attrStart: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = attrStart; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i + 1;
    }
  }
  return -1;
}

function parseTagAttributes(attrSlice: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z_][a-zA-Z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(attrSlice)) !== null) {
    const key = match[1].toLowerCase();
    const val = match[2] ?? match[3] ?? "";
    attrs[key] = val;
  }
  return attrs;
}

function findClosingDirectiveTag(
  text: string,
  bodyStart: number,
): { closeStart: number; closeEnd: number } | null {
  const closeTag = "</mynotion_edit>";
  let pos = bodyStart;

  while (pos < text.length) {
    const atLineStart = pos === bodyStart || text[pos - 1] === "\n";
    if (atLineStart) {
      const fence = matchFenceLineOpen(text, pos);
      if (fence) {
        const firstNewline = text.indexOf("\n", pos);
        pos =
          firstNewline === -1
            ? text.length
            : findFenceCloseEnd(text, firstNewline + 1, fence.char, fence.len);
        continue;
      }
    }

    if (
      text.slice(pos, pos + closeTag.length).toLowerCase() === closeTag
    ) {
      return { closeStart: pos, closeEnd: pos + closeTag.length };
    }
    pos += 1;
  }

  // Fallback if an unclosed markdown fence appeared inside the body.
  const fallbackIdx = text.toLowerCase().indexOf(closeTag, bodyStart);
  if (fallbackIdx !== -1) {
    return {
      closeStart: fallbackIdx,
      closeEnd: fallbackIdx + closeTag.length,
    };
  }
  return null;
}

export function parseFallbackEditDirective(text: string): {
  proposal: ProposedNoteEdit | null;
  cleanText: string;
} {
  if (!text) {
    return { proposal: null, cleanText: text };
  }

  const openPrefix = "<mynotion_edit";
  let pos = 0;

  while (pos < text.length) {
    const atLineStart = pos === 0 || text[pos - 1] === "\n";
    if (atLineStart) {
      const fence = matchFenceLineOpen(text, pos);
      if (fence) {
        const firstNewline = text.indexOf("\n", pos);
        pos =
          firstNewline === -1
            ? text.length
            : findFenceCloseEnd(text, firstNewline + 1, fence.char, fence.len);
        continue;
      }
    }

    if (text[pos] === "`" && !isEscapedIndex(text, pos)) {
      let runEnd = pos + 1;
      while (runEnd < text.length && text[runEnd] === "`") {
        runEnd += 1;
      }
      const codeCloseEnd = findMatchingInlineCodeEnd(text, runEnd, runEnd - pos);
      if (codeCloseEnd !== -1) {
        pos = codeCloseEnd;
        continue;
      }
      pos = runEnd;
      continue;
    }

    if (text.slice(pos, pos + openPrefix.length).toLowerCase() === openPrefix) {
      const nextChar = text[pos + openPrefix.length];
      if (nextChar === ">" || (nextChar !== undefined && /\s/.test(nextChar))) {
        const openEnd = findOpeningTagEnd(text, pos + openPrefix.length);
        if (openEnd !== -1) {
          const attrs = parseTagAttributes(
            text.slice(pos + openPrefix.length, openEnd - 1),
          );
          const scope = normalizeScope(attrs.scope);
          if (scope) {
            const closing = findClosingDirectiveTag(text, openEnd);
            if (closing) {
              const rawBody = text.slice(openEnd, closing.closeStart);
              const replacementMarkdown = rawBody
                .replace(/^\r?\n/, "")
                .replace(/\r?\n$/, "");
              const blockId = normalizeBlockId(attrs.block_id ?? attrs.blockid);
              const summary = attrs.summary?.trim() || undefined;

              const beforeTrimmed = text
                .slice(0, pos)
                .replace(/[ \t]*\r?\n[ \t]*$/, "")
                .trimEnd();
              const afterTrimmed = text
                .slice(closing.closeEnd)
                .replace(/^[ \t]*\r?\n[ \t]*/, "")
                .trimStart();
              const cleanText =
                beforeTrimmed && afterTrimmed
                  ? `${beforeTrimmed}\n\n${afterTrimmed}`
                  : beforeTrimmed || afterTrimmed;

              return {
                proposal: {
                  scope,
                  ...(blockId ? { blockId } : {}),
                  replacementMarkdown,
                  ...(summary ? { summary } : {}),
                },
                cleanText,
              };
            }
          }
        }
      }
    }

    pos += 1;
  }

  return { proposal: null, cleanText: text };
}

export function unwrapOuterMarkdownFence(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n");
  const match = normalized.match(
    /^[ \t]*```(?:markdown|md)[ \t]*\n([\s\S]*?)\n```[ \t]*$/i,
  );
  if (!match) {
    return normalized;
  }
  const inner = match[1];
  if (/\n```[ \t]*(?:\n|$)/.test(inner)) {
    return normalized;
  }
  return inner;
}

export function hasNonEmptyBlockAtPos(
  editor: Editor | null,
  pos: number,
): boolean {
  if (!editor || editor.isDestroyed) {
    return false;
  }
  try {
    const doc = editor.state.doc;
    const clamped = Math.max(0, Math.min(pos, doc.content.size));
    const $pos = doc.resolve(clamped);
    if ($pos.depth >= 1) {
      return $pos.parent.textContent.trim().length > 0;
    }
    const nodeAt = doc.nodeAt(clamped);
    return Boolean(nodeAt && nodeAt.textContent.trim().length > 0);
  } catch {
    return false;
  }
}

function resolveTargetForIndexedBlock(
  editor: Editor,
  block: IndexedNoteBlock,
): { target: ResolvedEditTarget; scopeLabel: string } {
  const doc = editor.state.doc;
  const docSize = doc.content.size;
  const node = doc.nodeAt(block.from);
  const scopeLabel = `第 ${block.index} 段`;

  if (node && node.type.name === "paragraph" && node.isTextblock) {
    const innerFrom = Math.min(block.from + 1, docSize);
    const innerTo = Math.max(innerFrom, Math.min(block.to - 1, docSize));
    const target = resolveEditTargetRange(
      editor,
      {
        selectionText: block.text,
        range: { from: innerFrom, to: innerTo },
        mode: innerFrom < innerTo ? "selection" : "slash",
      },
      "paragraph",
    );
    return { target, scopeLabel };
  }

  const target = resolveEditTargetRange(
    editor,
    {
      selectionText: block.text,
      range: { from: block.from, to: block.to },
      mode: "selection",
    },
    "selection",
  );
  return { target, scopeLabel };
}

function resolveSelectionOrParagraphFallback(
  editor: Editor,
  trigger: InlineAiTrigger,
  clampedFrom: number,
  clampedTo: number,
): { target: ResolvedEditTarget; scopeLabel: string } {
  if (clampedFrom < clampedTo) {
    return {
      target: resolveEditTargetRange(editor, trigger, "selection"),
      scopeLabel: "选中文本",
    };
  }
  if (hasNonEmptyBlockAtPos(editor, clampedFrom)) {
    return {
      target: resolveEditTargetRange(editor, trigger, "paragraph"),
      scopeLabel: "当前段落",
    };
  }
  return {
    target: resolveEditTargetRange(
      editor,
      {
        ...trigger,
        mode: "slash",
        range: { from: clampedFrom, to: clampedFrom },
        selectionText: "",
      },
      "cursor",
    ),
    scopeLabel: "光标处",
  };
}

export function resolveProposedEditTarget(
  editor: Editor,
  trigger: InlineAiTrigger,
  proposal: ProposedNoteEdit,
): { target: ResolvedEditTarget; scopeLabel: string } {
  const docSize = editor.state.doc.content.size;
  const clampedFrom = Math.max(0, Math.min(trigger.range.from, docSize));
  const clampedTo = Math.max(clampedFrom, Math.min(trigger.range.to, docSize));
  const clampedTrigger: InlineAiTrigger = {
    ...trigger,
    range: { from: clampedFrom, to: clampedTo },
  };

  switch (proposal.scope) {
    case "whole_note":
      return {
        target: resolveEditTargetRange(editor, clampedTrigger, "whole_note"),
        scopeLabel: "整篇笔记",
      };

    case "selection":
      return resolveSelectionOrParagraphFallback(
        editor,
        clampedTrigger,
        clampedFrom,
        clampedTo,
      );

    case "cursor":
      return {
        target: resolveEditTargetRange(
          editor,
          {
            ...clampedTrigger,
            mode: "slash",
            range: { from: clampedTo, to: clampedTo },
            selectionText: "",
          },
          "cursor",
        ),
        scopeLabel: "光标处",
      };

    case "block": {
      if (proposal.blockId) {
        const block = resolveAnchorBlockPos(editor, proposal.blockId);
        if (block) {
          return resolveTargetForIndexedBlock(editor, block);
        }
      }
      return resolveSelectionOrParagraphFallback(
        editor,
        clampedTrigger,
        clampedFrom,
        clampedTo,
      );
    }

    case "paragraph": {
      if (proposal.blockId) {
        const block = resolveAnchorBlockPos(editor, proposal.blockId);
        if (block) {
          return resolveTargetForIndexedBlock(editor, block);
        }
      }
      return {
        target: resolveEditTargetRange(editor, clampedTrigger, "paragraph"),
        scopeLabel: "当前段落",
      };
    }
  }
}
