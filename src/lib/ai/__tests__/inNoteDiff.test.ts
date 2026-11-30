import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { createNotionExtensions } from "../../../components/editor/extensions";
import { parseMarkdownToTiptap } from "../../markdown";
import {
  applyInNoteDiffHunksToEditor,
  computeInNoteDiffHunks,
  isPlainSingleParagraphSlice,
  resolveEditTargetRange,
} from "../inNoteDiff";

function createTestEditor(markdown: string): Editor {
  return new Editor({
    extensions: createNotionExtensions({
      getNotePath: () => "notes/test.md",
      getNotesCatalog: () => [],
      onOpenWikilink: () => undefined,
      getRenderDatabaseBlock: () => undefined,
    }),
    content: parseMarkdownToTiptap(markdown).doc,
  });
}

describe("inNoteDiff engine", () => {
  const editors: Editor[] = [];

  afterEach(() => {
    while (editors.length > 0) {
      editors.pop()?.destroy();
    }
  });

  it("computes 1:1 word-level inline hunks for plain single-paragraph edits and leaves unchanged text undecorated", () => {
    const editor = createTestEditor("The quick brown fox jumps over the lazy dog.\n");
    editors.push(editor);

    // Paragraph content starts at pos 1
    expect(isPlainSingleParagraphSlice(editor.state.doc, 1, 45)).toBe(true);

    const target = resolveEditTargetRange(
      editor,
      {
        selectionText: "The quick brown fox jumps over the lazy dog.",
        range: { from: 1, to: 45 },
        mode: "selection",
      },
      "selection",
    );

    expect(target.isPlainInline).toBe(true);
    expect(target.from).toBe(1);
    expect(target.to).toBe(45);

    const result = computeInNoteDiffHunks(
      editor,
      target,
      "The fast red fox jumps over the sleepy dog.",
    );

    expect(result.unchanged).toBe(false);
    expect(result.hunks.length).toBeGreaterThanOrEqual(2);
    expect(result.hunks.every((h) => h.kind === "inline")).toBe(true);
    expect(result.additions).toBeGreaterThan(0);
    expect(result.deletions).toBeGreaterThan(0);

    const firstHunk = result.hunks[0];
    expect(editor.state.doc.textBetween(firstHunk.pmFrom, firstHunk.pmTo)).toBe(
      firstHunk.deletedText,
    );
    expect(firstHunk.pmFrom).toBe(5); // after "The "

    // Unchanged prefix "The " (1..5) and middle " fox jumps over the " stay outside hunks
    for (const h of result.hunks) {
      expect(h.pmFrom >= 5).toBe(true);
      expect(h.deletedText).not.toContain("jumps over");
      expect(h.insertedText).not.toContain("jumps over");
    }

    const applied = applyInNoteDiffHunksToEditor(editor, result.hunks, {
      applyPendingAsAccepted: true,
    });
    expect(applied).toBe(true);
    expect(editor.getText()).toBe("The fast red fox jumps over the sleepy dog.");

    // Single undo restores exact original text
    expect(editor.commands.undo()).toBe(true);
    expect(editor.getText()).toBe("The quick brown fox jumps over the lazy dog.");
  });

  it("escalates formatted selections, wikilink/math atoms, and multi-block output to atomic slice hunks without splitting atoms", () => {
    // 1. Formatted bold mark in target slice
    const boldEditor = createTestEditor("Keep **important** words intact.\n");
    editors.push(boldEditor);
    const boldTarget = resolveEditTargetRange(
      boldEditor,
      {
        selectionText: "Keep important words intact.",
        range: { from: 1, to: 29 },
        mode: "selection",
      },
      "selection",
    );
    expect(boldTarget.isPlainInline).toBe(false);
    expect(isPlainSingleParagraphSlice(boldEditor.state.doc, 1, 29)).toBe(false);

    const boldDiff = computeInNoteDiffHunks(
      boldEditor,
      boldTarget,
      "Keep **critical** terms intact.",
    );
    expect(boldDiff.unchanged).toBe(false);
    expect(boldDiff.hunks).toHaveLength(1);
    expect(boldDiff.hunks[0].kind).toBe("slice");
    expect(boldDiff.hunks[0].pmFrom).toBe(1);
    expect(boldDiff.hunks[0].pmTo).toBe(29);

    // 2. Wikilink and mathInline atoms in target slice
    const atomEditor = createTestEditor("See [[arch|Architecture]] and $E=mc^2$ here.\n");
    editors.push(atomEditor);
    const paraNode = atomEditor.state.doc.firstChild!;
    const atomEnd = 1 + paraNode.content.size;
    expect(isPlainSingleParagraphSlice(atomEditor.state.doc, 1, atomEnd)).toBe(false);

    const atomTarget = resolveEditTargetRange(
      atomEditor,
      {
        selectionText: "",
        range: { from: 2, to: 2 },
        mode: "slash",
      },
      "paragraph",
    );
    expect(atomTarget.isPlainInline).toBe(false);
    const atomDiff = computeInNoteDiffHunks(
      atomEditor,
      atomTarget,
      "Review [[arch|Architecture]] with $E=mc^2$ carefully.",
    );
    expect(atomDiff.hunks).toHaveLength(1);
    expect(atomDiff.hunks[0].kind).toBe("slice");
    expect(
      applyInNoteDiffHunksToEditor(atomEditor, atomDiff.hunks, {
        applyPendingAsAccepted: true,
      }),
    ).toBe(true);
    const jsonAfterAtom = atomEditor.getJSON();
    const paraChildren = jsonAfterAtom.content?.[0]?.content ?? [];
    expect(paraChildren.some((n) => n.type === "wikilink")).toBe(true);
    expect(paraChildren.some((n) => n.type === "mathInline")).toBe(true);

    // 3. Plain paragraph target escalated when AI returns multi-block Markdown (重构排版)
    const plainEditor = createTestEditor("Plain sentence to restructure into a list.\n");
    editors.push(plainEditor);
    const plainTarget = resolveEditTargetRange(
      plainEditor,
      { selectionText: "", range: { from: 3, to: 3 }, mode: "slash" },
      "paragraph",
    );
    expect(plainTarget.isPlainInline).toBe(true);

    const structuredDiff = computeInNoteDiffHunks(
      plainEditor,
      plainTarget,
      "## Structured Plan\n\n- First step\n- Second step",
    );
    expect(structuredDiff.hunks).toHaveLength(1);
    expect(structuredDiff.hunks[0].kind).toBe("slice");

    expect(
      applyInNoteDiffHunksToEditor(plainEditor, structuredDiff.hunks, {
        applyPendingAsAccepted: true,
      }),
    ).toBe(true);

    const structuredTypes = (plainEditor.getJSON().content ?? []).map((n) => n.type);
    expect(structuredTypes).toEqual(["heading", "bulletList"]);

    expect(plainEditor.commands.undo()).toBe(true);
    expect(plainEditor.getText()).toBe("Plain sentence to restructure into a list.");
  });

  it("computes whole-note block hunks only for changed blocks, supports partial hunk acceptance, and undoes in one step", () => {
    const initial = [
      "# Project Overview",
      "",
      "Unchanged intro paragraph.",
      "",
      "First editable paragraph.",
      "",
      "Unchanged middle paragraph.",
      "",
      "Second editable paragraph.",
      "",
    ].join("\n");

    const editor = createTestEditor(initial);
    editors.push(editor);

    const target = resolveEditTargetRange(
      editor,
      { selectionText: "", range: { from: 1, to: 1 }, mode: "slash" },
      "whole_note",
    );
    expect(target.scope).toBe("whole_note");
    expect(target.blockCount).toBe(5);

    const proposed = [
      "# Project Overview",
      "",
      "Unchanged intro paragraph.",
      "",
      "First paragraph refined with clarity.",
      "",
      "Unchanged middle paragraph.",
      "",
      "Second paragraph expanded with details.",
    ].join("\n");

    const diff = computeInNoteDiffHunks(editor, target, proposed);
    expect(diff.unchanged).toBe(false);
    expect(diff.hunks).toHaveLength(2);
    expect(diff.hunks.every((h) => h.kind === "block")).toBe(true);
    expect(diff.hunks[0].deletedText).toBe("First editable paragraph.");
    expect(diff.hunks[0].insertedText).toBe("First paragraph refined with clarity.");
    expect(diff.hunks[1].deletedText).toBe("Second editable paragraph.");
    expect(diff.hunks[1].insertedText).toBe("Second paragraph expanded with details.");

    // Accept hunk 0, reject hunk 1
    const partialHunks = diff.hunks.map((h, idx) => ({
      ...h,
      status: idx === 0 ? ("accepted" as const) : ("rejected" as const),
    }));

    expect(applyInNoteDiffHunksToEditor(editor, partialHunks)).toBe(true);
    const textAfterPartial = editor.getText();
    expect(textAfterPartial).toContain("First paragraph refined with clarity.");
    expect(textAfterPartial).toContain("Second editable paragraph.");
    expect(textAfterPartial).not.toContain("Second paragraph expanded with details.");

    // Apply both in one transaction & verify single undo
    const editor2 = createTestEditor(initial);
    editors.push(editor2);
    const target2 = resolveEditTargetRange(
      editor2,
      { selectionText: "", range: { from: 1, to: 1 }, mode: "slash" },
      "whole_note",
    );
    const diff2 = computeInNoteDiffHunks(editor2, target2, proposed);
    expect(
      applyInNoteDiffHunksToEditor(editor2, diff2.hunks, {
        applyPendingAsAccepted: true,
      }),
    ).toBe(true);
    expect(editor2.getText()).toContain("First paragraph refined with clarity.");
    expect(editor2.getText()).toContain("Second paragraph expanded with details.");

    expect(editor2.commands.undo()).toBe(true);
    expect(editor2.getText()).toContain("First editable paragraph.");
    expect(editor2.getText()).toContain("Second editable paragraph.");
    expect(editor2.getText()).not.toContain("First paragraph refined with clarity.");
  });

  it("returns unchanged when proposed Markdown matches original and handles empty-doc / cursor / listItem container safely", () => {
    const editor = createTestEditor("# Title\n\nSame body text.\n");
    editors.push(editor);

    const wholeTarget = resolveEditTargetRange(
      editor,
      { selectionText: "", range: { from: 1, to: 1 }, mode: "slash" },
      "whole_note",
    );
    const noChange = computeInNoteDiffHunks(editor, wholeTarget, "# Title\n\nSame body text.");
    expect(noChange.unchanged).toBe(true);
    expect(noChange.hunks).toHaveLength(0);
    expect(noChange.additions).toBe(0);
    expect(noChange.deletions).toBe(0);

    // Cursor continuation preserving leading space
    const cursorEditor = createTestEditor("Hello\n");
    editors.push(cursorEditor);
    const cursorTarget = resolveEditTargetRange(
      cursorEditor,
      { selectionText: "", range: { from: 6, to: 6 }, mode: "slash" },
      "cursor",
    );
    const cursorDiff = computeInNoteDiffHunks(cursorEditor, cursorTarget, " world!");
    expect(cursorDiff.hunks).toHaveLength(1);
    expect(
      applyInNoteDiffHunksToEditor(cursorEditor, cursorDiff.hunks, {
        applyPendingAsAccepted: true,
      }),
    ).toBe(true);
    expect(cursorEditor.getText()).toBe("Hello world!");

    // Empty doc whole-note insertion
    const emptyEditor = createTestEditor("");
    editors.push(emptyEditor);
    const emptyTarget = resolveEditTargetRange(
      emptyEditor,
      { selectionText: "", range: { from: 1, to: 1 }, mode: "slash" },
      "whole_note",
    );
    const emptyDiff = computeInNoteDiffHunks(emptyEditor, emptyTarget, "# Generated\n\nBody text.");
    expect(emptyDiff.unchanged).toBe(false);
    expect(
      applyInNoteDiffHunksToEditor(emptyEditor, emptyDiff.hunks, {
        applyPendingAsAccepted: true,
      }),
    ).toBe(true);
    expect((emptyEditor.getJSON().content ?? []).map((n) => n.type)).toEqual([
      "heading",
      "paragraph",
    ]);

    // Nested empty paragraph inside bulletList cannot contain heading directly -> falls back cleanly
    const listEditor = createTestEditor("- First item\n- \n");
    editors.push(listEditor);
    const secondItemParaPos = listEditor.state.doc.content.size - 3;
    const listTarget = resolveEditTargetRange(
      listEditor,
      {
        selectionText: "",
        range: { from: secondItemParaPos, to: secondItemParaPos },
        mode: "slash",
      },
      "cursor",
    );
    const listDiff = computeInNoteDiffHunks(listEditor, listTarget, "## Subheading\n\nFollow up");
    expect(
      applyInNoteDiffHunksToEditor(listEditor, listDiff.hunks, {
        applyPendingAsAccepted: true,
      }),
    ).toBe(true);
    expect((listEditor.getJSON().content ?? []).map((n) => n.type)).toEqual([
      "bulletList",
      "heading",
      "paragraph",
    ]);

    // Multi-block selection snaps cleanly to top-level block boundaries
    const multiEditor = createTestEditor(
      "# Heading One\n\nKeep me.\n\nEdit me.\n\nTail block.\n",
    );
    editors.push(multiEditor);
    // Selection spanning from "Keep me." into "Edit me."
    const doc = multiEditor.state.doc;
    const p2Start = doc.child(0).nodeSize + 1;
    const p3End = doc.child(0).nodeSize + doc.child(1).nodeSize + doc.child(2).nodeSize - 1;
    const multiTarget = resolveEditTargetRange(
      multiEditor,
      { selectionText: "", range: { from: p2Start, to: p3End }, mode: "selection" },
      "selection",
    );
    expect(multiTarget.blockCount).toBe(2);
    const multiDiff = computeInNoteDiffHunks(
      multiEditor,
      multiTarget,
      "Keep me.\n\nEdited cleanly.",
    );
    expect(multiDiff.hunks).toHaveLength(1);
    expect(multiDiff.hunks[0].kind).toBe("block");
    expect(multiDiff.hunks[0].deletedText).toBe("Edit me.");
    expect(
      applyInNoteDiffHunksToEditor(multiEditor, multiDiff.hunks, {
        applyPendingAsAccepted: true,
      }),
    ).toBe(true);
    expect(multiEditor.getText()).toContain("Heading One");
    expect(multiEditor.getText()).toContain("Edited cleanly.");
    expect(multiEditor.getText()).toContain("Tail block.");
  });

  it("preserves leading and trailing horizontal spaces on Path B single-line formatted slice edits and reverts in one undo", () => {
    // 1. Cursor insertion at word boundary with leading space + bold mark
    const cursorEditor = createTestEditor("hello\n");
    editors.push(cursorEditor);

    const cursorTarget = resolveEditTargetRange(
      cursorEditor,
      { selectionText: "", range: { from: 6, to: 6 }, mode: "slash" },
      "cursor",
    );
    const cursorDiff = computeInNoteDiffHunks(
      cursorEditor,
      cursorTarget,
      " **important**",
    );
    expect(cursorDiff.unchanged).toBe(false);
    expect(cursorDiff.hunks).toHaveLength(1);
    expect(cursorDiff.hunks[0].kind).toBe("slice");
    expect(cursorDiff.hunks[0].insertedText).toBe(" **important**");

    expect(
      applyInNoteDiffHunksToEditor(cursorEditor, cursorDiff.hunks, {
        applyPendingAsAccepted: true,
      }),
    ).toBe(true);
    expect(cursorEditor.getText()).toBe("hello important");
    const cursorParaChildren = cursorEditor.getJSON().content?.[0]?.content ?? [];
    expect(cursorParaChildren).toEqual([
      { type: "text", text: "hello " },
      { type: "text", text: "important", marks: [{ type: "bold" }] },
    ]);

    expect(cursorEditor.commands.undo()).toBe(true);
    expect(cursorEditor.getText()).toBe("hello");

    // 2. Selection replacement preserving both leading and trailing spaces around formatted text
    const selEditor = createTestEditor("hello world!\n");
    editors.push(selEditor);

    const selTarget = resolveEditTargetRange(
      selEditor,
      { selectionText: " world", range: { from: 6, to: 12 }, mode: "selection" },
      "selection",
    );
    const selDiff = computeInNoteDiffHunks(
      selEditor,
      selTarget,
      " **critical** ",
    );
    expect(selDiff.hunks).toHaveLength(1);
    expect(selDiff.hunks[0].kind).toBe("slice");

    expect(
      applyInNoteDiffHunksToEditor(selEditor, selDiff.hunks, {
        applyPendingAsAccepted: true,
      }),
    ).toBe(true);
    expect(selEditor.getText()).toBe("hello critical !");
    expect(selEditor.commands.undo()).toBe(true);
    expect(selEditor.getText()).toBe("hello world!");
  });
});
