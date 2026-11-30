import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { createNotionExtensions } from "../../../components/editor/extensions";
import { parseMarkdownToTiptap } from "../../markdown";
import {
  formatIndexedBlocksForDiscuss,
  indexEditorBlocks,
  parseDiscussAnchors,
  resolveAnchorBlockPos,
} from "../noteAnchors";

function createTestEditor(markdown: string): Editor {
  return new Editor({
    extensions: createNotionExtensions({
      getNotePath: () => "notes/anchors.md",
      getNotesCatalog: () => [],
      onOpenWikilink: () => undefined,
      getRenderDatabaseBlock: () => undefined,
    }),
    content: parseMarkdownToTiptap(markdown).doc,
  });
}

describe("noteAnchors engine", () => {
  const editors: Editor[] = [];

  afterEach(() => {
    while (editors.length > 0) {
      editors.pop()?.destroy();
    }
  });

  it("indexes top-level blocks deterministically across headings, paragraphs, lists, callouts, and code blocks", () => {
    const md = [
      "# Main Heading",
      "",
      "Intro paragraph with [[design-doc|Design]] and $E=mc^2$.",
      "",
      "- Bullet one",
      "- Bullet two",
      "",
      "> [!tip] Note Tip",
      "> Callout body text",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
    ].join("\n");

    const editor = createTestEditor(md);
    editors.push(editor);

    const blocks = indexEditorBlocks(editor);
    expect(blocks.map((b) => b.id)).toEqual(["P1", "P2", "P3", "P4", "P5"]);
    expect(blocks.map((b) => b.index)).toEqual([1, 2, 3, 4, 5]);
    expect(blocks.map((b) => b.nodeType)).toEqual([
      "heading",
      "paragraph",
      "bulletList",
      "callout",
      "codeBlock",
    ]);
    expect(blocks[0].text).toBe("Main Heading");
    expect(blocks[1].text).toContain("Design");
    expect(blocks[1].text).toContain("E=mc^2");
    expect(blocks[2].text).toContain("Bullet one");
    expect(blocks[3].text).toContain("Callout body text");
    expect(blocks[4].text).toContain("const x = 1;");
    expect(blocks[0].from).toBe(0);
    expect(blocks[0].to).toBeGreaterThan(blocks[0].from);
  });

  it("parses [[#P3|label]], [[#P3]], and [P3] anchors while ignoring unknown IDs and markdown links", () => {
    const known = new Set(["P1", "P2", "P3", "P4"]);
    const input =
      "Check [[#P3|第3段：论述跳跃]], also see [[#P2]] and [P4]. Ignore [P99], [[#P42|missing]], [plain text], [[OtherNote]], and [P3](https://example.com).";

    const segments = parseDiscussAnchors(input, known);
    const anchors = segments.filter((s) => s.type === "anchor");

    expect(anchors).toEqual([
      { type: "anchor", blockId: "P3", label: "P3 · 第3段：论述跳跃" },
      { type: "anchor", blockId: "P2", label: "P2" },
      { type: "anchor", blockId: "P4", label: "P4" },
    ]);

    const combinedText = segments
      .filter((s) => s.type === "text")
      .map((s) => s.text)
      .join("");
    expect(combinedText).toContain("[P99]");
    expect(combinedText).toContain("[[#P42|missing]]");
    expect(combinedText).toContain("[plain text]");
    expect(combinedText).toContain("[[OtherNote]]");
    expect(combinedText).toContain("[P3](https://example.com)");
  });

  it("resolves exact block ID when intact and falls back to anchorSnippet when edits shift paragraphs", () => {
    const editor = createTestEditor(
      [
        "# Title",
        "",
        "First paragraph.",
        "",
        "Target claim lacking empirical data in section two.",
        "",
        "Closing paragraph.",
        "",
      ].join("\n"),
    );
    editors.push(editor);

    const blocksBefore = indexEditorBlocks(editor);
    const p3Before = blocksBefore[2];
    expect(p3Before.id).toBe("P3");

    const intact = resolveAnchorBlockPos(editor, "P3", p3Before.snippet);
    expect(intact?.id).toBe("P3");
    expect(intact?.from).toBe(p3Before.from);

    // Insert a new paragraph before P3 so original P3 shifts to P4
    editor
      .chain()
      .insertContentAt(p3Before.from, {
        type: "paragraph",
        content: [{ type: "text", text: "Newly inserted paragraph above target." }],
      })
      .run();

    const blocksAfter = indexEditorBlocks(editor);
    expect(blocksAfter[2].text).toContain("Newly inserted paragraph");
    expect(blocksAfter[3].id).toBe("P4");
    expect(blocksAfter[3].text).toContain("Target claim lacking empirical data");

    const resolved = resolveAnchorBlockPos(editor, "P3", p3Before.snippet);
    expect(resolved).not.toBeNull();
    expect(resolved?.id).toBe("P4");
    expect(resolved?.text).toContain("Target claim lacking empirical data");

    // Non-existent block with unmatched snippet returns null
    expect(resolveAnchorBlockPos(editor, "P99", "nonexistent text")).toBeNull();
  });

  it("formats long >12,000-char notes within bounds while preserving headings and focus neighborhood", () => {
    const lines: string[] = ["# Document Root", ""];
    for (let i = 1; i <= 40; i += 1) {
      if (i === 15) {
        lines.push("## Important Section Fifteen", "");
      }
      if (i === 30) {
        lines.push("## Target Section Thirty", "");
      }
      const filler = `Paragraph ${i} content `.repeat(24).trim();
      lines.push(filler, "");
    }

    const editor = createTestEditor(lines.join("\n"));
    editors.push(editor);

    const blocks = indexEditorBlocks(editor);
    const totalRawChars = blocks.reduce((acc, b) => acc + b.text.length, 0);
    expect(totalRawChars).toBeGreaterThan(12000);

    const targetHeading = blocks.find((b) =>
      b.text.includes("Target Section Thirty"),
    )!;
    const focusBlock = blocks[targetHeading.index]; // block right after Target Section Thirty

    const formatted = formatIndexedBlocksForDiscuss(blocks, {
      focusBlockId: focusBlock.id,
      maxChars: 12000,
    });

    expect(formatted.length).toBeLessThanOrEqual(12000);
    expect(formatted).toContain("[P1]");
    expect(formatted).toContain("Document Root");
    expect(formatted).toContain("Important Section Fifteen");
    expect(formatted).toContain("Target Section Thirty");
    expect(formatted).toContain(`[${focusBlock.id}]`);
    expect(formatted).toContain(`Paragraph ${focusBlock.index - 2}`);
  });

  it("skips inline code spans and fenced code blocks in parseDiscussAnchors while preserving real anchors", () => {
    const known = new Set(["P1", "P2", "P3"]);
    const reply = [
      "Check `items[P1]` and ``nested ` [[#P2|test]] `` before [[#P1|Real Link]].",
      "",
      "```ts",
      'const arr = items[P1];',
      "// [[#P2|test]]",
      "```",
      "",
      "~~~md",
      "[P3] inside tilde fence",
      "~~~",
      "",
      "Finally review [P3].",
    ].join("\n");

    const segments = parseDiscussAnchors(reply, known);
    const anchors = segments.filter((s) => s.type === "anchor");

    expect(anchors).toEqual([
      { type: "anchor", blockId: "P1", label: "P1 · Real Link" },
      { type: "anchor", blockId: "P3", label: "P3" },
    ]);

    const plainText = segments
      .filter((s) => s.type === "text")
      .map((s) => s.text)
      .join("");
    expect(plainText).toContain("`items[P1]`");
    expect(plainText).toContain("[[#P2|test]]");
    expect(plainText).toContain("[P3] inside tilde fence");
  });

  it("reserves Pass 3 budget for a late focusBlockId when a huge note has many headings", () => {
    const blocks = Array.from({ length: 60 }, (_, idx) => {
      const n = idx + 1;
      const isHeading = idx < 50;
      return {
        id: `P${n}`,
        index: n,
        from: idx * 10,
        to: idx * 10 + 9,
        nodeType: isHeading ? "heading" : "paragraph",
        text: isHeading
          ? `Heading number ${n} with a moderately long title for budget stress testing`
          : `Late focused paragraph ${n} containing critical analysis details`,
        snippet: `Block ${n}`,
      };
    });

    const lateFocus = blocks[57]; // P58
    const formatted = formatIndexedBlocksForDiscuss(blocks, {
      focusBlockId: lateFocus.id,
      maxChars: 500,
    });

    expect(formatted.length).toBeLessThanOrEqual(500);
    expect(formatted).toContain(`[${lateFocus.id}]`);
    expect(formatted).toContain("Late focused paragraph 58");
  });

  it("normalizes lowercase [p3] bracket anchors to P3 and stops unclosed inline backtick scans on CRLF blank lines", () => {
    const known = new Set(["P1", "P2", "P3"]);
    const input =
      "Review [p3] and skip [p3](https://example.com). Also `unclosed code\r\n\r\nNext paragraph [p2] and [[#p1]].";

    const segments = parseDiscussAnchors(input, known);
    const anchors = segments.filter((s) => s.type === "anchor");

    expect(anchors).toEqual([
      { type: "anchor", blockId: "P3", label: "P3" },
      { type: "anchor", blockId: "P2", label: "P2" },
      { type: "anchor", blockId: "P1", label: "P1" },
    ]);

    const plainText = segments
      .filter((s) => s.type === "text")
      .map((s) => s.text)
      .join("");
    expect(plainText).toContain("[p3](https://example.com)");
  });
});
