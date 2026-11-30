import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { createNotionExtensions } from "../../../components/editor/extensions";
import { parseMarkdownToTiptap } from "../../markdown";
import { computeInNoteDiffHunks, applyInNoteDiffHunksToEditor } from "../inNoteDiff";
import {
  IN_NOTE_AI_TOOLS,
  MAX_IN_NOTE_WEB_STEPS,
  PROPOSE_NOTE_EDIT_TOOL,
  PROPOSE_NOTE_EDIT_TOOL_NAME,
  buildInNoteSystemPrompt,
  parseFallbackEditDirective,
  parseProposedEditFromToolCall,
  resolveProposedEditTarget,
} from "../inNoteRouter";
import { formatIndexedBlocksForDiscuss, indexEditorBlocks } from "../noteAnchors";

function createTestEditor(markdown: string): Editor {
  return new Editor({
    extensions: createNotionExtensions({
      getNotePath: () => "notes/router-test.md",
      getNotesCatalog: () => [],
      onOpenWikilink: () => undefined,
      getRenderDatabaseBlock: () => undefined,
    }),
    content: parseMarkdownToTiptap(markdown).doc,
  });
}

describe("inNoteRouter", () => {
  const editors: Editor[] = [];

  afterEach(() => {
    while (editors.length > 0) {
      editors.pop()?.destroy();
    }
  });

  it("defines PROPOSE_NOTE_EDIT_TOOL schema with required scope and replacement_markdown", () => {
    expect(PROPOSE_NOTE_EDIT_TOOL_NAME).toBe("propose_note_edit");
    expect(PROPOSE_NOTE_EDIT_TOOL.name).toBe("propose_note_edit");
    const params = PROPOSE_NOTE_EDIT_TOOL.parameters as {
      properties: Record<string, { enum?: string[]; type?: string }>;
      required: string[];
    };
    expect(params.required).toEqual(["scope", "replacement_markdown"]);
    expect(params.properties.scope.enum).toEqual([
      "selection",
      "paragraph",
      "cursor",
      "block",
      "whole_note",
    ]);
    expect(params.properties.block_id.type).toBe("string");
    expect(params.properties.replacement_markdown.type).toBe("string");
    expect(params.properties.summary.type).toBe("string");

    expect(MAX_IN_NOTE_WEB_STEPS).toBe(5);
    expect(IN_NOTE_AI_TOOLS.map((t) => t.name)).toEqual([
      "propose_note_edit",
      "web_search",
      "web_fetch",
    ]);
  });

  it("buildInNoteSystemPrompt injects local date, web access guidance, indexed blocks, selection/cursor context, and autonomous routing rules", () => {
    const editor = createTestEditor("# Title\n\nSecond paragraph body.\n");
    editors.push(editor);
    const blocksText = formatIndexedBlocksForDiscuss(indexEditorBlocks(editor));

    const selPrompt = buildInNoteSystemPrompt({
      notePath: "work/spec.md",
      indexedBlocksText: blocksText,
      hasSelection: true,
      selectionText: "Second paragraph",
      selectionBlockId: "P2",
      currentDate: new Date(2026, 10, 30, 10, 0, 0),
    });
    expect(selPrompt).toContain("当前本地日期：2026-11-30 (Monday / 星期一)");
    expect(selPrompt).toContain("【网络访问能力】");
    expect(selPrompt).toContain("web_search");
    expect(selPrompt).toContain("web_fetch");
    expect(selPrompt).toContain("work/spec.md");
    expect(selPrompt).toContain("[P1]");
    expect(selPrompt).toContain("[P2]");
    expect(selPrompt).toContain("Second paragraph");
    expect(selPrompt).toContain("propose_note_edit");
    expect(selPrompt).toContain("[[#P<n>|");

    const cursorPrompt = buildInNoteSystemPrompt({
      notePath: "work/spec.md",
      indexedBlocksText: blocksText,
      hasSelection: false,
      cursorBlockId: "P2",
      cursorLineEmpty: true,
    });
    expect(cursorPrompt).toMatch(/当前本地日期：\d{4}-\d{2}-\d{2}/);
    expect(cursorPrompt).toContain("[P2]");
    expect(cursorPrompt).toContain("空行");
    expect(cursorPrompt).toContain("propose_note_edit");
  });

  it("parseProposedEditFromToolCall handles valid payloads and degrades cleanly to null on malformed/wrong-tool payloads", () => {
    expect(
      parseProposedEditFromToolCall({
        name: "propose_note_edit",
        arguments: JSON.stringify({
          scope: "block",
          block_id: "[[#p3]]",
          replacement_markdown: "Updated P3 content",
          summary: "优化第3段表达",
        }),
      }),
    ).toEqual({
      scope: "block",
      blockId: "P3",
      replacementMarkdown: "Updated P3 content",
      summary: "优化第3段表达",
    });

    // Empty string replacement_markdown is valid (e.g. deleting a block or selection)
    expect(
      parseProposedEditFromToolCall({
        name: "propose_note_edit",
        arguments: JSON.stringify({
          scope: "selection",
          replacement_markdown: "",
        }),
      }),
    ).toEqual({
      scope: "selection",
      replacementMarkdown: "",
    });

    // Wrong tool name
    expect(
      parseProposedEditFromToolCall({
        name: "search_notes",
        arguments: JSON.stringify({ scope: "whole_note", replacement_markdown: "hi" }),
      }),
    ).toBeNull();

    // Missing or malformed JSON
    expect(parseProposedEditFromToolCall({ name: "propose_note_edit", arguments: "" })).toBeNull();
    expect(
      parseProposedEditFromToolCall({ name: "propose_note_edit", arguments: "{broken json" }),
    ).toBeNull();
    expect(
      parseProposedEditFromToolCall({ name: "propose_note_edit", arguments: "[]" }),
    ).toBeNull();

    // Invalid scope or missing replacement_markdown
    expect(
      parseProposedEditFromToolCall({
        name: "propose_note_edit",
        arguments: JSON.stringify({ scope: "unknown", replacement_markdown: "hi" }),
      }),
    ).toBeNull();
    expect(
      parseProposedEditFromToolCall({
        name: "propose_note_edit",
        arguments: JSON.stringify({ scope: "whole_note" }),
      }),
    ).toBeNull();
  });

  it("parseFallbackEditDirective extracts directive outside code blocks and preserves prose/code safely", () => {
    const raw = [
      "好的，我已为你重写第2段：",
      "",
      '<mynotion_edit scope="block" block_id="P2" summary="补充过渡">',
      "新的第2段正文。",
      "",
      "```ts",
      "const code = 1;",
      "```",
      "</mynotion_edit>",
    ].join("\n");

    const parsed = parseFallbackEditDirective(raw);
    expect(parsed.proposal).toEqual({
      scope: "block",
      blockId: "P2",
      replacementMarkdown: "新的第2段正文。\n\n```ts\nconst code = 1;\n```",
      summary: "补充过渡",
    });
    expect(parsed.cleanText).toBe("好的，我已为你重写第2段：");

    // Preserves inline spacing for cursor insertions
    const cursorParsed = parseFallbackEditDirective(
      '<mynotion_edit scope="cursor"> continued clause</mynotion_edit>',
    );
    expect(cursorParsed.proposal).toEqual({
      scope: "cursor",
      replacementMarkdown: " continued clause",
    });
    expect(cursorParsed.cleanText).toBe("");

    // Ignores directives inside fenced code blocks or inline code spans
    const fencedExample = [
      "用法示例 ` <mynotion_edit scope=\"whole_note\">inline</mynotion_edit> `：",
      "",
      "```xml",
      '<mynotion_edit scope="whole_note">should be ignored</mynotion_edit>',
      "```",
    ].join("\n");
    const ignored = parseFallbackEditDirective(fencedExample);
    expect(ignored.proposal).toBeNull();
    expect(ignored.cleanText).toBe(fencedExample);

    // Unclosed or invalid scope tags degrade safely
    const unclosed = '<mynotion_edit scope="whole_note">unfinished';
    expect(parseFallbackEditDirective(unclosed)).toEqual({
      proposal: null,
      cleanText: unclosed,
    });
    const invalidScope = '<mynotion_edit scope="bogus">text</mynotion_edit>';
    expect(parseFallbackEditDirective(invalidScope)).toEqual({
      proposal: null,
      cleanText: invalidScope,
    });
  });

  it("resolveProposedEditTarget resolves all 5 scopes accurately including block P3 and invalid block_id fallback", () => {
    const editor = createTestEditor(
      [
        "# Main Heading",
        "",
        "Second paragraph text.",
        "",
        "Third plain paragraph here.",
        "",
        "- Bullet A",
        "- Bullet B",
        "",
      ].join("\n"),
    );
    editors.push(editor);

    const blocks = indexEditorBlocks(editor);
    expect(blocks.map((b) => b.id)).toEqual(["P1", "P2", "P3", "P4"]);
    const p2 = blocks[1];
    const p3 = blocks[2];
    const p4 = blocks[3];

    // 1. whole_note
    const whole = resolveProposedEditTarget(
      editor,
      { selectionText: "", range: { from: p2.from + 1, to: p2.from + 1 }, mode: "slash" },
      { scope: "whole_note", replacementMarkdown: "# Main Heading\n\nUpdated." },
    );
    expect(whole.scopeLabel).toBe("整篇笔记");
    expect(whole.target.scope).toBe("whole_note");
    expect(whole.target.from).toBe(0);
    expect(whole.target.to).toBe(editor.state.doc.content.size);

    // 2. selection with non-empty range
    const selFrom = p2.from + 1;
    const selTo = selFrom + "Second".length;
    const sel = resolveProposedEditTarget(
      editor,
      { selectionText: "Second", range: { from: selFrom, to: selTo }, mode: "selection" },
      { scope: "selection", replacementMarkdown: "Updated second" },
    );
    expect(sel.scopeLabel).toBe("选中文本");
    expect(sel.target.scope).toBe("selection");
    expect(sel.target.from).toBe(selFrom);
    expect(sel.target.to).toBe(selTo);

    // 3. selection with collapsed range falls back cleanly to paragraph
    const collapsedSel = resolveProposedEditTarget(
      editor,
      { selectionText: "", range: { from: p2.from + 2, to: p2.from + 2 }, mode: "slash" },
      { scope: "selection", replacementMarkdown: "Fallback para" },
    );
    expect(collapsedSel.scopeLabel).toBe("当前段落");
    expect(collapsedSel.target.scope).toBe("paragraph");

    // 4. cursor inserts at trigger.range.to even if text was selected
    const cursorRes = resolveProposedEditTarget(
      editor,
      { selectionText: "Second", range: { from: selFrom, to: selTo }, mode: "selection" },
      { scope: "cursor", replacementMarkdown: " inserted" },
    );
    expect(cursorRes.scopeLabel).toBe("光标处");
    expect(cursorRes.target.scope).toBe("cursor");
    expect(cursorRes.target.from).toBe(selTo);
    expect(cursorRes.target.to).toBe(selTo);

    // 5. block P3 (plain paragraph -> word-level inline diff works, and applying stays bounded to P3)
    const blockP3 = resolveProposedEditTarget(
      editor,
      { selectionText: "", range: { from: 1, to: 1 }, mode: "slash" },
      { scope: "block", blockId: "P3", replacementMarkdown: "Third refined paragraph here." },
    );
    expect(blockP3.scopeLabel).toBe("第 3 段");
    expect(blockP3.target.from).toBeGreaterThanOrEqual(p3.from);
    expect(blockP3.target.to).toBeLessThanOrEqual(p3.to);
    expect(blockP3.target.isPlainInline).toBe(true);

    const p3Diff = computeInNoteDiffHunks(editor, blockP3.target, "Third refined paragraph here.");
    expect(p3Diff.hunks.every((h) => h.kind === "inline")).toBe(true);

    // 6. block P4 (non-paragraph bulletList -> slice covers full bulletList)
    const blockP4 = resolveProposedEditTarget(
      editor,
      { selectionText: "", range: { from: 1, to: 1 }, mode: "slash" },
      { scope: "block", blockId: "P4", replacementMarkdown: "- Bullet X\n- Bullet Y" },
    );
    expect(blockP4.scopeLabel).toBe("第 4 段");
    expect(blockP4.target.from).toBe(p4.from);
    expect(blockP4.target.to).toBe(p4.to);

    // 7. paragraph with explicit blockId P2 targets P2; without blockId targets cursor paragraph
    const paraById = resolveProposedEditTarget(
      editor,
      { selectionText: "", range: { from: 1, to: 1 }, mode: "slash" },
      { scope: "paragraph", blockId: "P2", replacementMarkdown: "Refined second." },
    );
    expect(paraById.scopeLabel).toBe("第 2 段");
    expect(paraById.target.originalMarkdown).toContain("Second paragraph text.");

    const paraCursor = resolveProposedEditTarget(
      editor,
      { selectionText: "", range: { from: p3.from + 2, to: p3.from + 2 }, mode: "slash" },
      { scope: "paragraph", replacementMarkdown: "Local para update." },
    );
    expect(paraCursor.scopeLabel).toBe("当前段落");
    expect(paraCursor.target.originalMarkdown).toContain("Third plain paragraph here.");

    // 8. invalid block_id falls back safely to selection (if selected) or paragraph/cursor
    const invalidWithSel = resolveProposedEditTarget(
      editor,
      { selectionText: "Second", range: { from: selFrom, to: selTo }, mode: "selection" },
      { scope: "block", blockId: "P99", replacementMarkdown: "Fallback sel" },
    );
    expect(invalidWithSel.scopeLabel).toBe("选中文本");
    expect(invalidWithSel.target.from).toBe(selFrom);
    expect(invalidWithSel.target.to).toBe(selTo);

    const invalidNoSel = resolveProposedEditTarget(
      editor,
      { selectionText: "", range: { from: p2.from + 2, to: p2.from + 2 }, mode: "slash" },
      { scope: "block", blockId: "P99", replacementMarkdown: "Fallback para" },
    );
    expect(invalidNoSel.scopeLabel).toBe("当前段落");

    // Verify applying P3 diff preserves P1, P2, P4 intact
    expect(
      applyInNoteDiffHunksToEditor(editor, p3Diff.hunks, { applyPendingAsAccepted: true }),
    ).toBe(true);
    expect(editor.getText()).toContain("Main Heading");
    expect(editor.getText()).toContain("Second paragraph text.");
    expect(editor.getText()).toContain("Third refined paragraph here.");
    expect(editor.getText()).toContain("Bullet A");
  });

  it("resolves scope: 'block' targeting an empty paragraph P<n> and computes clean insertion diff without corrupting neighbors", () => {
    const editor = new Editor({
      extensions: createNotionExtensions({
        getNotePath: () => "notes/empty-para.md",
        getNotesCatalog: () => [],
        onOpenWikilink: () => undefined,
        getRenderDatabaseBlock: () => undefined,
      }),
      content: {
        type: "doc",
        content: [
          {
            type: "heading",
            attrs: { level: 1 },
            content: [{ type: "text", text: "Intro" }],
          },
          { type: "paragraph" },
          {
            type: "paragraph",
            content: [{ type: "text", text: "Closing paragraph." }],
          },
        ],
      },
    });
    editors.push(editor);

    const blocks = indexEditorBlocks(editor);
    expect(blocks.map((b) => [b.id, b.nodeType, b.text])).toEqual([
      ["P1", "heading", "Intro"],
      ["P2", "paragraph", ""],
      ["P3", "paragraph", "Closing paragraph."],
    ]);

    const resolved = resolveProposedEditTarget(
      editor,
      { selectionText: "", range: { from: 1, to: 1 }, mode: "slash" },
      {
        scope: "block",
        blockId: "P2",
        replacementMarkdown: "Newly filled second paragraph.",
      },
    );
    expect(resolved.scopeLabel).toBe("第 2 段");
    expect(resolved.target.scope).toBe("paragraph");
    expect(resolved.target.from).toBe(resolved.target.to);
    expect(resolved.target.isPlainInline).toBe(true);

    const noopDiff = computeInNoteDiffHunks(editor, resolved.target, "");
    expect(noopDiff.unchanged).toBe(true);
    expect(noopDiff.hunks).toHaveLength(0);

    const diff = computeInNoteDiffHunks(
      editor,
      resolved.target,
      "Newly filled second paragraph.",
    );
    expect(diff.unchanged).toBe(false);
    expect(diff.additions).toBe("Newly filled second paragraph.".length);
    expect(diff.deletions).toBe(0);
    expect(diff.hunks).toHaveLength(1);
    expect(diff.hunks[0]).toMatchObject({
      kind: "inline",
      deletedText: "",
      insertedText: "Newly filled second paragraph.",
    });

    expect(
      applyInNoteDiffHunksToEditor(editor, diff.hunks, {
        applyPendingAsAccepted: true,
      }),
    ).toBe(true);
    expect(editor.getText()).toContain("Intro");
    expect(editor.getText()).toContain("Newly filled second paragraph.");
    expect(editor.getText()).toContain("Closing paragraph.");
  });
});
