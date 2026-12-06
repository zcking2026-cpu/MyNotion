import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { NodeSelection } from "@tiptap/pm/state";
import { EditorContent, useEditor } from "@tiptap/react";
import { useEffect } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { serializeTiptapToMarkdown } from "../../../lib/markdown";
import type { JSONContent } from "../../../lib/markdown/types";
import * as tauriApi from "../../../lib/tauri";
import { useEditorStore } from "../../../stores/editorStore";
import {
  clearExternalMediaCache,
  createNotionExtensions,
  isInsideLiteralCodeContext,
  normalizeTypographyDashesForTable,
  shouldConvertPastedMarkdown,
} from "../extensions";

beforeAll(() => {
  if (typeof Range !== "undefined") {
    if (!Range.prototype.getClientRects) {
      Range.prototype.getClientRects = () =>
        ({
          length: 0,
          item: () => null,
          [Symbol.iterator]: function* () {},
        }) as unknown as DOMRectList;
    }
    if (!Range.prototype.getBoundingClientRect) {
      Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
    }
  }
  if (typeof document !== "undefined" && !document.elementFromPoint) {
    document.elementFromPoint = () => null;
  }
});

interface HarnessProps {
  initialContent?: JSONContent | string;
  notePath?: string;
  vaultPath?: string | null;
  externalId?: string | null;
  onEditorReady: (editor: Editor) => void;
}

function EditorHarness({
  initialContent = { type: "doc", content: [{ type: "paragraph" }] },
  notePath = "notes/test.md",
  vaultPath = null,
  externalId = null,
  onEditorReady,
}: HarnessProps) {
  const editor = useEditor({
    extensions: createNotionExtensions({
      getNotePath: () => notePath,
      getVaultPath: () => vaultPath,
      getExternalId: () => externalId,
      getNotesCatalog: () => [],
      onOpenWikilink: () => undefined,
      getRenderDatabaseBlock: () => undefined,
    }),
    content: initialContent,
    immediatelyRender: true,
  });

  useEffect(() => {
    if (editor && !editor.isDestroyed) {
      onEditorReady(editor);
    }
  }, [editor, onEditorReady]);

  return <EditorContent editor={editor} />;
}

function typeText(editor: Editor, text: string): void {
  for (const ch of text) {
    const { from, to } = editor.state.selection;
    const handled = editor.view.someProp("handleTextInput", (fn) =>
      fn(editor.view, from, to, ch, () => editor.state.tr.insertText(ch, from, to)),
    );
    if (!handled) {
      editor.view.dispatch(editor.state.tr.insertText(ch, from, to));
    }
  }
}

function pressEnter(
  editor: Editor,
  opts: Partial<KeyboardEventInit> = {},
): void {
  fireEvent.keyDown(editor.view.dom, {
    key: "Enter",
    code: "Enter",
    ...opts,
  });
}

function createClipboardData(opts: {
  plain?: string;
  html?: string;
  files?: File[];
  vscodeMode?: string;
}) {
  return {
    files: opts.files ?? [],
    getData: (type: string) => {
      if (type === "text/plain" || type === "Text") {
        return opts.plain ?? "";
      }
      if (type === "text/html") {
        return opts.html ?? "";
      }
      if (type === "vscode-editor-data" && opts.vscodeMode) {
        return JSON.stringify({ mode: opts.vscodeMode });
      }
      return "";
    },
  };
}

describe("MarkdownLiveRules & External Media", () => {
  const mountedCleanups: Array<() => void> = [];

  afterEach(() => {
    while (mountedCleanups.length > 0) {
      mountedCleanups.pop()?.();
    }
    clearExternalMediaCache();
    useEditorStore.getState().clearToast();
    vi.restoreAllMocks();
  });

  async function mountEditor(
    props: Omit<HarnessProps, "onEditorReady"> = {},
  ): Promise<{
    editor: Editor;
    container: HTMLElement;
    rerender: (next: Omit<HarnessProps, "onEditorReady">) => void;
    unmount: () => void;
  }> {
    let editorInstance: Editor | null = null;
    const rendered = render(
      <EditorHarness
        {...props}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );
    mountedCleanups.push(() => rendered.unmount());
    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });
    return {
      editor: editorInstance!,
      container: rendered.container,
      rerender: (next) =>
        rendered.rerender(
          <EditorHarness
            {...next}
            onEditorReady={(ed) => {
              editorInstance = ed;
            }}
          />,
        ),
      unmount: rendered.unmount,
    };
  }

  describe("pure helpers", () => {
    it("normalizes Typography em-dash and en-dash characters for GFM delimiter rows", () => {
      expect(normalizeTypographyDashesForTable("| —- | —- |")).toBe("| --- | --- |");
      expect(normalizeTypographyDashesForTable("| — | :—: | —: |")).toBe("| -- | :--: | --: |");
      expect(normalizeTypographyDashesForTable("| – | – |")).toBe("| - | - |");
    });

    it("detects literal code contexts across codeBlock, atom blocks, and inline code mark", async () => {
      const { editor } = await mountEditor({
        initialContent: {
          type: "doc",
          content: [
            { type: "paragraph", content: [{ type: "text", text: "plain" }] },
            { type: "codeBlock", attrs: { language: "ts" }, content: [{ type: "text", text: "x" }] },
            { type: "mermaidBlock", attrs: { code: "graph TD\nA-->B" } },
            { type: "mathBlock", attrs: { latex: "x^2" } },
            { type: "rawBlock", attrs: { raw: "<div>raw</div>" } },
            {
              type: "paragraph",
              content: [
                { type: "text", text: "code", marks: [{ type: "code" }] },
                { type: "text", text: " after" },
              ],
            },
          ],
        },
      });

      act(() => {
        editor.commands.setTextSelection(3);
      });
      expect(isInsideLiteralCodeContext(editor.state)).toBe(false);

      let codeBlockPos = -1;
      let mermaidPos = -1;
      let mathPos = -1;
      let rawPos = -1;
      let inlineCodePos = -1;
      let afterCodePos = -1;
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === "codeBlock") codeBlockPos = pos + 1;
        if (node.type.name === "mermaidBlock") mermaidPos = pos;
        if (node.type.name === "mathBlock") mathPos = pos;
        if (node.type.name === "rawBlock") rawPos = pos;
        if (node.isText && node.text === "code") inlineCodePos = pos + 2;
        if (node.isText && node.text === " after") afterCodePos = pos + 3;
        return true;
      });

      act(() => {
        editor.commands.setTextSelection(codeBlockPos);
      });
      expect(isInsideLiteralCodeContext(editor.state)).toBe(true);

      for (const atomPos of [mermaidPos, mathPos, rawPos]) {
        act(() => {
          editor.view.dispatch(
            editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, atomPos)),
          );
        });
        expect(isInsideLiteralCodeContext(editor.state)).toBe(true);
      }

      act(() => {
        editor.commands.setTextSelection(inlineCodePos);
      });
      expect(isInsideLiteralCodeContext(editor.state)).toBe(true);

      act(() => {
        editor.commands.setTextSelection(afterCodePos);
      });
      expect(isInsideLiteralCodeContext(editor.state)).toBe(false);

      act(() => {
        editor.commands.toggleCode();
      });
      expect(isInsideLiteralCodeContext(editor.state)).toBe(true);
    });

    it("shouldConvertPastedMarkdown rejects non-markdown prose, currency amounts, and pure rawBlocks while accepting real Markdown", () => {
      expect(shouldConvertPastedMarkdown("plain prose")).toEqual({ convert: false, doc: null });
      expect(shouldConvertPastedMarkdown("snake_case_var")).toEqual({ convert: false, doc: null });
      expect(shouldConvertPastedMarkdown("2 * 3 * 4")).toEqual({ convert: false, doc: null });
      expect(shouldConvertPastedMarkdown("Cost is $10 and $20")).toEqual({ convert: false, doc: null });
      expect(shouldConvertPastedMarkdown("Cost is $10 and 20$")).toEqual({ convert: false, doc: null });
      expect(shouldConvertPastedMarkdown("<div>just raw</div>")).toEqual({ convert: false, doc: null });
      expect(shouldConvertPastedMarkdown("<!-- comment -->")).toEqual({ convert: false, doc: null });
      expect(shouldConvertPastedMarkdown("[xss](javascript:alert(1))")).toEqual({ convert: false, doc: null });
      expect(shouldConvertPastedMarkdown("Hello (world)")).toEqual({ convert: false, doc: null });

      for (const md of [
        "*italic*",
        "_italic_",
        "__bold__",
        "==highlight==",
        "`inline`",
        '[Docs](https://example.com "Guide")',
        "- single bullet",
        "1. single ordered",
        "1) paren ordered",
        "- [x] single task",
        "![Diagram](assets/chart.png)",
        "#### Heading 4",
        "> [!tip] Note\n> Body",
        "```mermaid\nflowchart LR\n  A --> B\n```",
        "| A | B |\n| --- | --- |\n| 1 | 2 |",
        "Inline math $E=mc^2$",
        "$2x + 1$",
      ]) {
        const res = shouldConvertPastedMarkdown(md);
        expect(res.convert, `Expected convert=true for ${md}`).toBe(true);
        expect(res.doc).not.toBeNull();
      }
    });
  });

  describe("live input rules & Enter triggers", () => {
    it("converts inline [label](url) to link mark, unsets stored link mark, supports safe schemes, and rejects unsafe schemes or image prefix", async () => {
      const { editor } = await mountEditor();

      act(() => {
        editor.commands.focus();
        typeText(editor, "Visit [OpenAI](https://openai.com)");
      });

      const firstPara = (editor.getJSON() as JSONContent).content?.[0];
      const linkText = (firstPara?.content ?? []).find((n) => n.text === "OpenAI");
      expect(linkText?.marks?.[0]).toMatchObject({
        type: "link",
        attrs: { href: "https://openai.com" },
      });

      // Subsequent typing must NOT inherit the link mark
      act(() => {
        typeText(editor, " next");
      });
      const afterPara = (editor.getJSON() as JSONContent).content?.[0];
      const nextText = (afterPara?.content ?? []).find((n) =>
        n.text?.includes("next"),
      );
      expect(nextText?.marks ?? []).toHaveLength(0);

      // Safe mailto, anchor, relative path, balanced parens, and Typography curly-quoted titles
      act(() => {
        editor.commands.setContent({ type: "doc", content: [{ type: "paragraph" }] });
        editor.commands.focus();
        typeText(
          editor,
          "[Mail](mailto:hi@a.com) [Sec](#top) [Doc](./guide.md) [Wiki](https://en.wikipedia.org/wiki/Foo_(bar))",
        );
      });
      const safeNodes = (editor.getJSON() as JSONContent).content?.[0]?.content ?? [];
      expect(
        safeNodes.filter((n) => n.marks?.some((m) => m.type === "link")).map((n) => n.text),
      ).toEqual(["Mail", "Sec", "Doc", "Wiki"]);

      act(() => {
        editor.commands.setContent({ type: "doc", content: [{ type: "paragraph" }] });
        editor.commands.focus();
        typeText(editor, '[Docs](https://example.com "Guide")');
      });
      const titledLink = ((editor.getJSON() as JSONContent).content?.[0]?.content ?? []).find(
        (n) => n.text === "Docs",
      );
      expect(titledLink?.marks?.[0]).toMatchObject({
        type: "link",
        attrs: { href: "https://example.com", title: "Guide" },
      });
      expect(
        serializeTiptapToMarkdown(editor.getJSON() as JSONContent, "").trim(),
      ).toBe('[Docs](https://example.com "Guide")');
      expect(editor.view.dom.querySelector("a")?.getAttribute("title")).toBe(
        "Guide",
      );

      act(() => {
        editor.commands.setContent({ type: "doc", content: [{ type: "paragraph" }] });
        editor.commands.focus();
        typeText(editor, "[Paren](https://example.com 'Guide (v2)')");
      });
      const singleQuotedLink = ((editor.getJSON() as JSONContent).content?.[0]?.content ?? []).find(
        (n) => n.text === "Paren",
      );
      expect(singleQuotedLink?.marks?.[0]).toMatchObject({
        type: "link",
        attrs: { href: "https://example.com", title: "Guide (v2)" },
      });

      // Unquoted whitespace in un-angle-bracketed destination stays literal
      act(() => {
        editor.commands.setContent({ type: "doc", content: [{ type: "paragraph" }] });
        editor.commands.focus();
        typeText(editor, "[not a link](hello world)");
      });
      expect(
        ((editor.getJSON() as JSONContent).content?.[0]?.content ?? []).every(
          (n) => !n.marks?.some((m) => m.type === "link"),
        ),
      ).toBe(true);

      // Unsafe schemes & mid-sentence image stay literal
      act(() => {
        editor.commands.setContent({ type: "doc", content: [{ type: "paragraph" }] });
        editor.commands.focus();
        typeText(
          editor,
          "Bad [xss](javascript:alert(1)) and [vbs](vbscript:1) and [d](data:text/html,x) and Text ![img](https://a.com/x.png)",
        );
      });
      const unsafeJson = editor.getJSON() as JSONContent;
      const paraNodes = unsafeJson.content?.[0]?.content ?? [];
      expect(paraNodes.every((n) => !n.marks?.some((m) => m.type === "link"))).toBe(true);
      expect(unsafeJson.content?.some((n) => n.type === "image")).toBe(false);
    });

    it("converts standalone ![alt](src) to block image node, supports Typography-quoted titles and angle-bracketed paths, and blocks unsafe/external-escaping srcs", async () => {
      const { editor } = await mountEditor({
        notePath: "notes/sub/doc.md",
        externalId: "ext-1",
      });

      // Angle-bracketed external relative path with spaces & Unicode
      act(() => {
        editor.commands.focus();
        typeText(editor, "![Diagram](<./图 片.png>)");
      });

      let json = editor.getJSON() as JSONContent;
      expect(json.content).toHaveLength(1);
      expect(json.content?.[0]).toMatchObject({
        type: "image",
        attrs: {
          src: "./图 片.png",
          alt: "Diagram",
        },
      });

      // Live-typed titled image where Typography converts straight quotes to curly quotes
      act(() => {
        editor.commands.setContent({ type: "doc", content: [{ type: "paragraph" }] });
        editor.commands.focus();
        typeText(editor, '![Alt](./img.png "Title")');
      });
      json = editor.getJSON() as JSONContent;
      expect(json.content).toHaveLength(1);
      expect(json.content?.[0]).toMatchObject({
        type: "image",
        attrs: {
          src: "./img.png",
          alt: "Alt",
          title: "Title",
        },
      });

      // Parent escape ../secret.png, unquoted whitespace, and javascript: on external file must NOT convert
      for (const badMd of [
        "![Escape](../secret.png)",
        "![Space](./my img.png)",
        "![XSS](javascript:alert(1))",
      ]) {
        act(() => {
          editor.commands.setContent({ type: "doc", content: [{ type: "paragraph" }] });
          editor.commands.focus();
          typeText(editor, badMd);
        });
        json = editor.getJSON() as JSONContent;
        expect(json.content?.[0]?.type).toBe("paragraph");
      }
    });

    it("converts ==highlight== and unsets stored highlight mark, skipping empty/escaped markers", async () => {
      const { editor } = await mountEditor();

      act(() => {
        editor.commands.focus();
        typeText(editor, "Some ==key phrase== after");
      });

      const content = (editor.getJSON() as JSONContent).content?.[0]?.content ?? [];
      const highlighted = content.find((n) => n.text === "key phrase");
      const trailing = content.find((n) => n.text === " after");
      expect(highlighted?.marks?.some((m) => m.type === "highlight")).toBe(true);
      expect(trailing?.marks ?? []).toHaveLength(0);

      for (const sample of ["==  ==", "\\==escaped==", "==  == and \\==escaped=="]) {
        act(() => {
          editor.commands.setContent({ type: "doc", content: [{ type: "paragraph" }] });
          editor.commands.focus();
          typeText(editor, sample);
        });
        const nonHighlighted = (editor.getJSON() as JSONContent).content?.[0]?.content ?? [];
        expect(
          nonHighlighted.some((n) => n.marks?.some((m) => m.type === "highlight")),
          `Expected no highlight for ${sample}`,
        ).toBe(false);
      }
    });

    it("converts ```mermaid + Space or Enter directly to mermaidBlock while keeping ```ts as codeBlock", async () => {
      const { editor } = await mountEditor();

      act(() => {
        editor.commands.focus();
        typeText(editor, "```mermaid ");
      });
      expect((editor.getJSON() as JSONContent).content?.[0]).toMatchObject({
        type: "mermaidBlock",
        attrs: { code: "" },
      });

      act(() => {
        editor.commands.setContent({ type: "doc", content: [{ type: "paragraph" }] });
        editor.commands.focus();
        typeText(editor, "```mermaid");
        pressEnter(editor);
      });
      expect((editor.getJSON() as JSONContent).content?.[0]).toMatchObject({
        type: "mermaidBlock",
        attrs: { code: "" },
      });

      act(() => {
        editor.commands.setContent({ type: "doc", content: [{ type: "paragraph" }] });
        editor.commands.focus();
        typeText(editor, "```ts ");
      });
      expect((editor.getJSON() as JSONContent).content?.[0]).toMatchObject({
        type: "codeBlock",
        attrs: { language: "ts" },
      });
    });

    it("converts $$ + Enter to mathBlock", async () => {
      const { editor } = await mountEditor();

      act(() => {
        editor.commands.focus();
        typeText(editor, "$$");
        pressEnter(editor);
      });

      expect((editor.getJSON() as JSONContent).content?.[0]).toMatchObject({
        type: "mathBlock",
        attrs: { latex: "" },
      });
    });

    it("converts GFM pipe table with Typography em-dash normalization on Enter, moves cursor to first body cell, undoes in one step, and rejects mismatched column count", async () => {
      const { editor } = await mountEditor();

      act(() => {
        editor.commands.focus();
        typeText(editor, "| Name | Score |");
        pressEnter(editor);
        typeText(editor, "| :--- | ---: |");
      });

      expect(editor.state.doc.child(1).textContent).toContain("—");

      act(() => {
        pressEnter(editor);
      });

      const json = editor.getJSON() as JSONContent;
      expect(json.content).toHaveLength(1);
      const table = json.content?.[0];
      expect(table?.type).toBe("table");
      expect(table?.content).toHaveLength(2);
      expect(table?.content?.[0]?.content?.[0]?.attrs?.textAlign).toBe("left");
      expect(table?.content?.[0]?.content?.[1]?.attrs?.textAlign).toBe("right");

      const { $from } = editor.state.selection;
      expect($from.node(-1).type.name).toBe("tableCell");
      const firstBodyCellStart =
        1 + editor.state.doc.child(0).child(0).nodeSize + 2;
      expect($from.pos).toBeGreaterThanOrEqual(firstBodyCellStart);

      // Single undo restores both original paragraphs
      act(() => {
        editor.commands.undo();
      });
      const undone = editor.getJSON() as JSONContent;
      expect(undone.content).toHaveLength(2);
      expect(undone.content?.[0]?.type).toBe("paragraph");
      expect(undone.content?.[1]?.type).toBe("paragraph");

      // Also converts | — | — | (two dashes collapsed by Typography)
      act(() => {
        editor.commands.setContent({ type: "doc", content: [{ type: "paragraph" }] });
        editor.commands.focus();
        typeText(editor, "| Col1 | Col2 |");
        pressEnter(editor);
        typeText(editor, "| -- | -- |");
        pressEnter(editor);
      });
      expect((editor.getJSON() as JSONContent).content?.[0]?.type).toBe("table");

      // Mismatched column count must NOT convert
      act(() => {
        editor.commands.setContent({ type: "doc", content: [{ type: "paragraph" }] });
        editor.commands.focus();
        typeText(editor, "| Col1 | Col2 |");
        pressEnter(editor);
        typeText(editor, "| --- |");
        pressEnter(editor);
      });
      expect((editor.getJSON() as JSONContent).content?.every((n) => n.type === "paragraph")).toBe(true);
    });

    it("triggers IME-safe Enter block conversion across triggers only when !isComposing", async () => {
      const { editor } = await mountEditor();

      // Simulate active IME composition inserting "# 标题"
      act(() => {
        editor.commands.focus();
        fireEvent.compositionStart(editor.view.dom);
        editor.view.dispatch(editor.state.tr.insertText("# 标题", 1));
        pressEnter(editor, { isComposing: true });
      });
      expect((editor.getJSON() as JSONContent).content?.[0]?.type).toBe("paragraph");

      // End composition, then press normal Enter -> converts to heading + trailing empty paragraph
      act(() => {
        fireEvent.compositionEnd(editor.view.dom);
        pressEnter(editor, { isComposing: false });
      });
      let json = editor.getJSON() as JSONContent;
      expect(json.content?.[0]).toMatchObject({
        type: "heading",
        attrs: { level: 1 },
      });
      expect(json.content?.[1]?.type).toBe("paragraph");

      // Other IME triggers (H4, blockquote, task list, bullet, ordered, hr)
      const cases: Array<{ raw: string; expectedType: string }> = [
        { raw: "#### Deep Heading", expectedType: "heading" },
        { raw: "> Quoted text", expectedType: "blockquote" },
        { raw: "- [x] Done task", expectedType: "taskList" },
        { raw: "- Bullet item", expectedType: "bulletList" },
        { raw: "1. First item", expectedType: "orderedList" },
        { raw: "---", expectedType: "horizontalRule" },
      ];
      for (const item of cases) {
        act(() => {
          editor.commands.setContent({ type: "doc", content: [{ type: "paragraph" }] });
          editor.commands.focus();
          editor.view.dispatch(editor.state.tr.insertText(item.raw, 1));
          pressEnter(editor, { isComposing: false });
        });
        json = editor.getJSON() as JSONContent;
        expect(json.content?.[0]?.type, `Expected ${item.raw} -> ${item.expectedType}`).toBe(
          item.expectedType,
        );
        expect(json.content?.[1]?.type).toBe("paragraph");
      }
    });

    it("blocks all live rules inside codeBlock and inline code mark", async () => {
      const { editor } = await mountEditor({
        initialContent: {
          type: "doc",
          content: [{ type: "codeBlock", attrs: { language: "md" } }],
        },
      });

      act(() => {
        editor.commands.setTextSelection(1);
        typeText(editor, "[Link](https://a.com) ==hi== ```mermaid ");
        pressEnter(editor);
        typeText(editor, "$$");
        pressEnter(editor);
        typeText(editor, "| A | B |");
        pressEnter(editor);
        typeText(editor, "| --- | --- |");
        pressEnter(editor);
      });

      const json = editor.getJSON() as JSONContent;
      expect(json.content).toHaveLength(1);
      expect(json.content?.[0]?.type).toBe("codeBlock");
      expect(editor.state.doc.textContent).toContain("[Link](https://a.com)");
      expect(editor.state.doc.textContent).toContain("```mermaid");

      // Also blocked inside inline code mark in a paragraph
      act(() => {
        editor.commands.setContent({
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "code ", marks: [{ type: "code" }] }],
            },
          ],
        });
        editor.commands.setTextSelection(6);
        typeText(editor, "[Link](https://a.com) ==hi==");
      });
      const paraContent = (editor.getJSON() as JSONContent).content?.[0]?.content ?? [];
      expect(
        paraContent.every(
          (n) => !n.marks?.some((m) => m.type === "link" || m.type === "highlight"),
        ),
      ).toBe(true);
    });
  });

  describe("smart Markdown paste & clipboard precedence", () => {
    it("converts multi-line Markdown cleanly in one undoable transaction", async () => {
      const { editor } = await mountEditor();

      const md = "# Title\n\n- Item A\n- Item B\n\nParagraph with **bold**.";
      act(() => {
        editor.commands.focus();
        fireEvent.paste(editor.view.dom, {
          clipboardData: createClipboardData({ plain: md }),
        });
      });

      const json = editor.getJSON() as JSONContent;
      expect(json.content?.map((n) => n.type)).toEqual([
        "heading",
        "bulletList",
        "paragraph",
      ]);

      act(() => {
        editor.commands.undo();
      });
      expect((editor.getJSON() as JSONContent).content).toHaveLength(1);
      expect(editor.getText()).toBe("");
    });

    it("inserts single-line inline Markdown at caret without splitting the paragraph", async () => {
      const { editor } = await mountEditor({
        initialContent: {
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: "Prefix " }] }],
        },
      });

      act(() => {
        editor.commands.setTextSelection(8);
        fireEvent.paste(editor.view.dom, {
          clipboardData: createClipboardData({
            plain: '*italic* and __bold__ and [Docs](https://example.com "Guide")',
          }),
        });
      });

      const json = editor.getJSON() as JSONContent;
      expect(json.content).toHaveLength(1);
      const children = json.content?.[0]?.content ?? [];
      expect(
        children.some(
          (n) => n.text === "italic" && n.marks?.some((m) => m.type === "italic"),
        ),
      ).toBe(true);
      expect(
        children.some(
          (n) => n.text === "bold" && n.marks?.some((m) => m.type === "bold"),
        ),
      ).toBe(true);
      expect(
        children.some(
          (n) =>
            n.text === "Docs" &&
            n.marks?.some(
              (m) =>
                m.type === "link" &&
                m.attrs?.href === "https://example.com" &&
                m.attrs?.title === "Guide",
            ),
        ),
      ).toBe(true);
      expect(serializeTiptapToMarkdown(json, "").trim()).toBe(
        'Prefix *italic* and **bold** and [Docs](https://example.com "Guide")',
      );
    });

    it("leaves 2 * 3 * 4, snake_case_var, and currency text as literal unmarked text", async () => {
      for (const sample of ["2 * 3 * 4", "snake_case_var", "Cost is $10 and $20"]) {
        const { editor } = await mountEditor();
        act(() => {
          editor.commands.focus();
          fireEvent.paste(editor.view.dom, {
            clipboardData: createClipboardData({ plain: sample }),
          });
        });
        const para = (editor.getJSON() as JSONContent).content?.[0];
        expect(para?.type).toBe("paragraph");
        expect(editor.getText()).toBe(sample);
        expect((para?.content ?? []).every((n) => (n.marks ?? []).length === 0)).toBe(true);
      }
    });

    it("preserves image file paste, bookmark URL paste, linkOnPaste, rich HTML paste, codeBlock literal paste, and one-shot Ctrl+Shift+V", async () => {
      // 1. Image file paste -> ImageEnhanced
      const saveAssetSpy = vi
        .spyOn(tauriApi, "saveVaultAsset")
        .mockResolvedValue({
          asset_rel_path: "assets/shot.png",
          markdown_rel_path: "assets/shot.png",
        });
      const file = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
        type: "image/png",
      });
      Object.defineProperty(file, "arrayBuffer", {
        value: async () => new Uint8Array([137, 80, 78, 71]).buffer,
      });

      const { editor: imgEd } = await mountEditor();
      act(() => {
        imgEd.commands.focus();
        fireEvent.paste(imgEd.view.dom, {
          clipboardData: createClipboardData({ files: [file] }),
        });
      });
      await waitFor(() => {
        expect(saveAssetSpy).toHaveBeenCalledTimes(1);
      });

      // 2. Standalone URL in empty paragraph -> BookmarkNode
      vi.spyOn(tauriApi, "fetchBookmarkMetadata").mockResolvedValue({
        url: "https://example.com/docs",
        title: "Example",
        description: null,
        favicon: null,
        fetched_offline_fallback: false,
      });
      const { editor: bmEd } = await mountEditor();
      act(() => {
        bmEd.commands.focus();
        fireEvent.paste(bmEd.view.dom, {
          clipboardData: createClipboardData({ plain: "https://example.com/docs" }),
        });
      });
      expect((bmEd.getJSON() as JSONContent).content?.[0]?.type).toBe("bookmark");

      // 3. Bare URL over selected text -> StarterKit linkOnPaste
      const { editor: linkEd } = await mountEditor({
        initialContent: {
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: "Click here" }] }],
        },
      });
      act(() => {
        linkEd.commands.setTextSelection({ from: 1, to: 11 });
        fireEvent.paste(linkEd.view.dom, {
          clipboardData: createClipboardData({ plain: "https://example.com" }),
        });
      });
      expect((linkEd.getJSON() as JSONContent).content?.[0]?.content?.[0]?.marks?.[0]).toMatchObject({
        type: "link",
        attrs: { href: "https://example.com" },
      });

      // 4. Semantic rich HTML preserved; VS Code plain span wrapper converts Markdown
      const { editor: htmlEd } = await mountEditor();
      act(() => {
        htmlEd.commands.focus();
        fireEvent.paste(htmlEd.view.dom, {
          clipboardData: createClipboardData({
            plain: "**ignored**",
            html: "<p><strong>Rich</strong> HTML</p>",
          }),
        });
      });
      expect(htmlEd.getText()).toContain("Rich HTML");

      const { editor: vscodeEd } = await mountEditor();
      act(() => {
        vscodeEd.commands.focus();
        fireEvent.paste(vscodeEd.view.dom, {
          clipboardData: createClipboardData({
            plain: "# VS Code Markdown",
            html: "<div><span># VS Code Markdown</span></div>",
          }),
        });
      });
      expect((vscodeEd.getJSON() as JSONContent).content?.[0]).toMatchObject({
        type: "heading",
        attrs: { level: 1 },
      });

      // 5. Inside codeBlock stays literal
      const { editor: codeEd } = await mountEditor({
        initialContent: {
          type: "doc",
          content: [{ type: "codeBlock", attrs: { language: "md" } }],
        },
      });
      act(() => {
        codeEd.commands.setTextSelection(1);
        fireEvent.paste(codeEd.view.dom, {
          clipboardData: createClipboardData({ plain: "# Heading\n**bold**" }),
        });
      });
      expect((codeEd.getJSON() as JSONContent).content).toHaveLength(1);
      expect((codeEd.getJSON() as JSONContent).content?.[0]?.type).toBe("codeBlock");

      // 6. Ctrl+Shift+V one-shot literal bypass (and next paste converts normally)
      const { editor: rawEd } = await mountEditor();
      act(() => {
        rawEd.commands.focus();
        fireEvent.keyDown(rawEd.view.dom, {
          key: "V",
          ctrlKey: true,
          shiftKey: true,
        });
        fireEvent.paste(rawEd.view.dom, {
          clipboardData: createClipboardData({ plain: "# Heading\n\n**bold**" }),
        });
      });
      expect((rawEd.getJSON() as JSONContent).content?.every((n) => n.type === "paragraph")).toBe(true);
      expect(rawEd.getText()).toContain("# Heading");
      expect(rawEd.getText()).toContain("**bold**");

      // Next normal paste converts again
      act(() => {
        rawEd.commands.setContent({ type: "doc", content: [{ type: "paragraph" }] });
        rawEd.commands.focus();
        fireEvent.paste(rawEd.view.dom, {
          clipboardData: createClipboardData({ plain: "## Converted After" }),
        });
      });
      expect((rawEd.getJSON() as JSONContent).content?.[0]).toMatchObject({
        type: "heading",
        attrs: { level: 2 },
      });
    });
  });

  describe("external media rendering, caching & upload guard", () => {
    it("resolves external relative image and video via resolveExternalMediaAsset, caches per (externalId, src), converts via convertFileSrc in Tauri, blocks traversal, and clears cache", async () => {
      const resolveSpy = vi
        .spyOn(tauriApi, "resolveExternalMediaAsset")
        .mockImplementation(async (extId, relSrc) => {
          return `C:\\External\\${extId}\\${relSrc}`;
        });

      const { container, rerender } = await mountEditor({
        externalId: "ext-1",
        initialContent: {
          type: "doc",
          content: [
            { type: "image", attrs: { src: "./图 片.png", alt: "Unicode Image" } },
            { type: "image", attrs: { src: "../secret.png", alt: "Blocked Escape" } },
            { type: "video", attrs: { src: "./clip.mp4", title: "Demo Video" } },
          ],
        },
      });

      await waitFor(() => {
        const img = container.querySelector("img");
        const video = container.querySelector("video");
        expect(img?.getAttribute("src")).toBe("C:\\External\\ext-1\\./图 片.png");
        expect(video?.getAttribute("src")).toBe("C:\\External\\ext-1\\./clip.mp4");
      });
      expect(screen.getByText("Blocked unsafe image source")).toBeTruthy();
      expect(resolveSpy).toHaveBeenCalledTimes(2);

      // Re-mount with same externalId -> uses cache without calling IPC again
      rerender({
        externalId: "ext-1",
        initialContent: {
          type: "doc",
          content: [
            { type: "image", attrs: { src: "./图 片.png", alt: "Unicode Image" } },
          ],
        },
      });
      await waitFor(() => {
        expect(container.querySelector("img")?.getAttribute("src")).toBe(
          "C:\\External\\ext-1\\./图 片.png",
        );
      });
      expect(resolveSpy).toHaveBeenCalledTimes(2);

      // Verify ext-1 vs ext-2 cache isolation and convertFileSrc in Tauri runtime after clearing ext-1 cache
      const { container: ext2Container } = await mountEditor({
        externalId: "ext-2",
        initialContent: {
          type: "doc",
          content: [{ type: "image", attrs: { src: "./图 片.png", alt: "Ext2" } }],
        },
      });
      await waitFor(() => {
        expect(ext2Container.querySelector("img")?.getAttribute("src")).toBe(
          "C:\\External\\ext-2\\./图 片.png",
        );
      });
      expect(resolveSpy).toHaveBeenCalledTimes(3);

      clearExternalMediaCache("ext-1");

      // ext-2 remains cached
      const { container: ext2Again } = await mountEditor({
        externalId: "ext-2",
        initialContent: {
          type: "doc",
          content: [{ type: "image", attrs: { src: "./图 片.png", alt: "Ext2 Cached" } }],
        },
      });
      await waitFor(() => {
        expect(ext2Again.querySelector("img")?.getAttribute("src")).toBe(
          "C:\\External\\ext-2\\./图 片.png",
        );
      });
      expect(resolveSpy).toHaveBeenCalledTimes(3);

      const originalInternals = (window as unknown as Record<string, unknown>)
        .__TAURI_INTERNALS__;
      (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
        convertFileSrc: (filePath: string) =>
          `http://asset.localhost/${encodeURIComponent(filePath)}`,
      };
      try {
        const { container: tauriContainer } = await mountEditor({
          externalId: "ext-1",
          initialContent: {
            type: "doc",
            content: [{ type: "image", attrs: { src: "./图 片.png", alt: "Tauri" } }],
          },
        });
        await waitFor(() => {
          expect(tauriContainer.querySelector("img")?.getAttribute("src")).toBe(
            `http://asset.localhost/${encodeURIComponent("C:\\External\\ext-1\\./图 片.png")}`,
          );
        });
        expect(resolveSpy).toHaveBeenCalledTimes(4);
      } finally {
        if (originalInternals === undefined) {
          delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
        } else {
          (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ =
            originalInternals;
        }
      }
    });

    it("guards against stale/unmounted external media resolution and prevents repopulating evicted cache", async () => {
      const pendingResolvers: Array<(path: string) => void> = [];
      const resolveSpy = vi
        .spyOn(tauriApi, "resolveExternalMediaAsset")
        .mockImplementation(
          () =>
            new Promise<string>((resolve) => {
              pendingResolvers.push(resolve);
            }),
        );

      const { unmount } = await mountEditor({
        externalId: "ext-unmount",
        initialContent: {
          type: "doc",
          content: [{ type: "image", attrs: { src: "./pending.png" } }],
        },
      });

      expect(screen.queryByText("Blocked unsafe image source")).toBeNull();
      expect(resolveSpy).toHaveBeenCalledTimes(1);

      // Evict cache while the first IPC is still in flight, then unmount and resolve late
      clearExternalMediaCache("ext-unmount");
      unmount();

      await act(async () => {
        pendingResolvers[0]("resolved://ext-unmount/./stale-pending.png");
        await Promise.resolve();
        await Promise.resolve();
      });

      // Subsequent mount MUST NOT see the evicted stale result and MUST trigger a fresh IPC
      const { container: freshContainer } = await mountEditor({
        externalId: "ext-unmount",
        initialContent: {
          type: "doc",
          content: [{ type: "image", attrs: { src: "./pending.png" } }],
        },
      });

      expect(resolveSpy).toHaveBeenCalledTimes(2);
      await act(async () => {
        pendingResolvers[1]("resolved://ext-unmount/./fresh-pending.png");
        await Promise.resolve();
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(freshContainer.querySelector("img")?.getAttribute("src")).toBe(
          "resolved://ext-unmount/./fresh-pending.png",
        );
      });

      // Global cache clear while in flight also prevents late repopulation
      const { unmount: unmountGlobal } = await mountEditor({
        externalId: "ext-global-clear",
        initialContent: {
          type: "doc",
          content: [{ type: "image", attrs: { src: "./global.png" } }],
        },
      });
      expect(resolveSpy).toHaveBeenCalledTimes(3);
      clearExternalMediaCache();
      unmountGlobal();

      await act(async () => {
        pendingResolvers[2]("resolved://ext-global-clear/./stale.png");
        await Promise.resolve();
        await Promise.resolve();
      });

      await mountEditor({
        externalId: "ext-global-clear",
        initialContent: {
          type: "doc",
          content: [{ type: "image", attrs: { src: "./global.png" } }],
        },
      });
      expect(resolveSpy).toHaveBeenCalledTimes(4);
    });

    it("blocks saveVaultAsset on clipboard paste & DOM drop for external files and shows warning toast", async () => {
      const saveAssetSpy = vi.spyOn(tauriApi, "saveVaultAsset");
      const file = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
        type: "image/png",
      });

      const { editor } = await mountEditor({
        externalId: "ext-readonly-assets",
      });

      act(() => {
        editor.commands.focus();
        fireEvent.paste(editor.view.dom, {
          clipboardData: createClipboardData({ files: [file] }),
        });
      });

      expect(saveAssetSpy).not.toHaveBeenCalled();
      expect(useEditorStore.getState().statusToast).toEqual({
        message: "Import file to a Vault to store local image assets, or insert an image URL.",
        kind: "warning",
      });

      useEditorStore.getState().clearToast();
      vi.spyOn(editor.view, "posAtCoords").mockReturnValue({
        pos: 1,
        inside: -1,
        affinity: 1,
      });

      act(() => {
        fireEvent.drop(editor.view.dom, {
          dataTransfer: createClipboardData({ files: [file] }),
          clientX: 10,
          clientY: 10,
        });
      });

      expect(saveAssetSpy).not.toHaveBeenCalled();
      expect(useEditorStore.getState().statusToast).toEqual({
        message: "Import file to a Vault to store local image assets, or insert an image URL.",
        kind: "warning",
      });
    });
  });
});
