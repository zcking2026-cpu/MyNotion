import { describe, expect, it } from "vitest";
import {
  NODE_TYPES,
  parseFrontmatter,
  parseMarkdownToTiptap,
  serializeTiptapToMarkdown,
  type JSONContent,
} from "../index";

function collectNodes(node: JSONContent, predicate: (n: JSONContent) => boolean): JSONContent[] {
  const out: JSONContent[] = [];
  if (predicate(node)) {
    out.push(node);
  }
  if (Array.isArray(node.content)) {
    for (const child of node.content) {
      out.push(...collectNodes(child, predicate));
    }
  }
  return out;
}

describe("Bidirectional Markdown <-> Tiptap JSON engine", () => {
  it("test_roundtrip_preserves_unknown_frontmatter_special_title_and_raw_html", () => {
    const raw = [
      "---",
      "custom_key: keep-me",
      'title: "HTTP/2 vs gRPC: 性能对比?"',
      "tags:",
      "  - backend",
      "status: Todo",
      "---",
      "",
      "# HTTP/2 vs gRPC",
      "",
      "Refer to the benchmark notes[^1].",
      "",
      '<iframe src="https://example.com"></iframe>',
      "",
      "[^1]: Measured over 10k concurrent streams.",
      "",
    ].join("\n");

    const parsed = parseMarkdownToTiptap(raw);
    expect(parsed.frontmatter).toEqual({
      custom_key: "keep-me",
      title: "HTTP/2 vs gRPC: 性能对比?",
      tags: ["backend"],
      status: "Todo",
    });

    const rawBlocks = collectNodes(parsed.doc, (n) => n.type === NODE_TYPES.rawBlock);
    expect(rawBlocks.map((b) => b.attrs?.raw)).toEqual([
      '<iframe src="https://example.com"></iframe>',
      "[^1]: Measured over 10k concurrent streams.",
    ]);

    const serialized = serializeTiptapToMarkdown(parsed.doc, raw, {
      status: "Done",
    });

    // custom_key remains in its original position before title
    const customIdx = serialized.indexOf("custom_key: keep-me");
    const titleIdx = serialized.indexOf('title: "HTTP/2 vs gRPC: 性能对比?"');
    expect(customIdx).toBeGreaterThan(-1);
    expect(titleIdx).toBeGreaterThan(customIdx);

    // Frontmatter parses back identically with updated status
    const reparsedFm = parseFrontmatter(serialized);
    expect(reparsedFm.frontmatter).toEqual({
      custom_key: "keep-me",
      title: "HTTP/2 vs gRPC: 性能对比?",
      tags: ["backend"],
      status: "Done",
    });

    // Raw HTML & footnote survive verbatim
    expect(serialized).toContain('<iframe src="https://example.com"></iframe>');
    expect(serialized).toContain("[^1]: Measured over 10k concurrent streams.");
    expect(serialized).toContain("Refer to the benchmark notes[^1].");

    const reparsed = parseMarkdownToTiptap(serialized);
    expect(reparsed.doc).toEqual(parsed.doc);
  });

  it("test_roundtrip_all_notion_blocks", () => {
    const raw = [
      "---",
      "title: All Notion Blocks",
      "---",
      "",
      "# Heading One",
      "",
      "## Heading Two",
      "",
      "### Heading Three",
      "",
      "Paragraph with **bold**, *italic*, ~~strike~~, `inlineCode`, ==highlight==, <u>underline</u>, [Example](https://example.com), and $E=mc^2$.",
      "",
      "- Bullet one",
      "  - Nested bullet",
      "    1. Deep ordered one",
      "    2. Deep ordered two",
      "- Bullet two",
      "",
      "1. Ordered first",
      "2. Ordered second",
      "",
      "- [ ] Unchecked task",
      "  - [x] Nested checked subtask",
      "- [x] Done task",
      "",
      "> A standard blockquote line.",
      "",
      "---",
      "",
      "| Left | Center | Right | Default |",
      "| :--- | :---: | ---: | --- |",
      "| **A** | [[target|Alias]] | `x | y` | Plain |",
      "",
      '```rust title="main.rs"',
      'fn main() {',
      '    println!("hello");',
      "}",
      "```",
      "",
      "> [!warning] Watch Out",
      "> Careful with unsafe blocks.",
      ">",
      "> - Sub-bullet inside callout",
      "",
      "<details><summary>Toggle</summary>Hidden paragraph inside toggle.</details>",
      "",
      "<details>",
      "<summary>Multiline Toggle</summary>",
      "",
      "- Item inside toggle",
      "",
      "</details>",
      "",
      "$$\\sum x$$",
      "",
      "```mermaid",
      "flowchart LR",
      "  A --> B",
      "```",
      "",
      "Visit [[target|Alias]] or [[plain-page]].",
      "",
      "![cap](assets/a.png)",
      "",
      '<img src="assets/b.png" width="420" alt="b">',
      "",
      "```bookmark",
      "url: https://example.com/docs",
      'title: "Docs: Getting Started"',
      "description: Reference documentation",
      "favicon: https://example.com/favicon.ico",
      "```",
      "",
      ":::columns",
      ":::column",
      "### Column One",
      "",
      "Left column text.",
      ":::",
      ":::column",
      "### Column Two",
      "",
      "Right column text.",
      ":::",
      ":::",
      "",
      "```database",
      'source: "."',
      "view: kanban",
      "groupBy: status",
      "columns:",
      "  - title",
      "  - status",
      "```",
      "",
    ].join("\n");

    const parsed1 = parseMarkdownToTiptap(raw);

    // Verify all expected Tiptap node types & marks are present
    const allNodeTypes = new Set(collectNodes(parsed1.doc, () => true).map((n) => n.type));
    expect(allNodeTypes).toContain("doc");
    expect(allNodeTypes).toContain("heading");
    expect(allNodeTypes).toContain("paragraph");
    expect(allNodeTypes).toContain("bulletList");
    expect(allNodeTypes).toContain("orderedList");
    expect(allNodeTypes).toContain("listItem");
    expect(allNodeTypes).toContain("taskList");
    expect(allNodeTypes).toContain("taskItem");
    expect(allNodeTypes).toContain("blockquote");
    expect(allNodeTypes).toContain("horizontalRule");
    expect(allNodeTypes).toContain("table");
    expect(allNodeTypes).toContain("tableRow");
    expect(allNodeTypes).toContain("tableHeader");
    expect(allNodeTypes).toContain("tableCell");
    expect(allNodeTypes).toContain("codeBlock");
    expect(allNodeTypes).toContain("callout");
    expect(allNodeTypes).toContain("toggle");
    expect(allNodeTypes).toContain("mathInline");
    expect(allNodeTypes).toContain("mathBlock");
    expect(allNodeTypes).toContain("mermaidBlock");
    expect(allNodeTypes).toContain("wikilink");
    expect(allNodeTypes).toContain("image");
    expect(allNodeTypes).toContain("bookmark");
    expect(allNodeTypes).toContain("columns");
    expect(allNodeTypes).toContain("column");
    expect(allNodeTypes).toContain("databaseEmbed");

    const allMarks = new Set<string>();
    for (const node of collectNodes(parsed1.doc, (n) => Array.isArray(n.marks))) {
      for (const mark of node.marks ?? []) {
        allMarks.add(mark.type);
      }
    }
    expect(allMarks).toEqual(
      new Set(["bold", "italic", "strike", "code", "highlight", "underline", "link"]),
    );

    const images = collectNodes(parsed1.doc, (n) => n.type === "image");
    expect(images).toEqual([
      {
        type: "image",
        attrs: { src: "assets/a.png", alt: "cap", title: null, width: null },
      },
      {
        type: "image",
        attrs: { src: "assets/b.png", alt: "b", title: null, width: 420 },
      },
    ]);

    const serialized1 = serializeTiptapToMarkdown(parsed1.doc, raw);
    const parsed2 = parseMarkdownToTiptap(serialized1);
    expect(parsed2.doc).toEqual(parsed1.doc);

    const serialized2 = serializeTiptapToMarkdown(parsed2.doc, serialized1);
    expect(serialized2).toBe(serialized1);
  });

  it("handles inline edge cases cleanly (snake_case, currency, nested marks, inline code wikilinks)", () => {
    const raw = [
      "Variable `[[ignored]]` and snake_case_identifier stay plain.",
      "",
      "Prices $5 and $10 stay plain, and a == b stays plain, while **$E=mc^2$** and [**bold link**](https://example.com) and **bold *and italic* end** work.",
      "",
      "Line one\\",
      "Line two after hard break.",
      "",
    ].join("\n");

    const parsed1 = parseMarkdownToTiptap(raw);
    const wikilinks = collectNodes(parsed1.doc, (n) => n.type === "wikilink");
    expect(wikilinks).toHaveLength(0);

    const mathNodes = collectNodes(parsed1.doc, (n) => n.type === "mathInline");
    expect(mathNodes).toEqual([{ type: "mathInline", attrs: { latex: "E=mc^2" } }]);

    const hardBreaks = collectNodes(parsed1.doc, (n) => n.type === "hardBreak");
    expect(hardBreaks).toHaveLength(1);

    const serialized = serializeTiptapToMarkdown(parsed1.doc, raw);
    expect(serialized).toContain("snake_case_identifier");
    expect(serialized).toContain("$5 and $10");
    expect(serialized).toContain("a == b");

    const parsed2 = parseMarkdownToTiptap(serialized);
    expect(parsed2.doc).toEqual(parsed1.doc);
  });

  it("preserves raw HTML blocks and HTML comments via rawBlock while parsing H4 as heading", () => {
    const raw = [
      "#### Level Four Heading",
      "",
      "<!-- custom comment -->",
      "",
      '<div class="embed">',
      "  <span>Raw HTML</span>",
      "</div>",
      "",
    ].join("\n");

    const parsed = parseMarkdownToTiptap(raw);
    const headings = collectNodes(parsed.doc, (n) => n.type === "heading");
    expect(headings).toEqual([
      {
        type: "heading",
        attrs: { level: 4 },
        content: [{ type: "text", text: "Level Four Heading" }],
      },
    ]);

    const rawBlocks = collectNodes(parsed.doc, (n) => n.type === "rawBlock");
    expect(rawBlocks.map((b) => b.attrs?.raw)).toEqual([
      "<!-- custom comment -->",
      '<div class="embed">\n  <span>Raw HTML</span>\n</div>',
    ]);

    const serialized = serializeTiptapToMarkdown(parsed.doc, raw);
    expect(serialized).toBe(raw);
  });

  it("roundtrips starter vault notes cleanly and handles CRLF and empty documents", () => {
    const welcome = [
      "---",
      "title: Welcome to MyNotion",
      'icon: "📝"',
      "tags:",
      "  - guide",
      "  - getting-started",
      "status: In Progress",
      "priority: High",
      "---",
      "",
      "# Welcome to MyNotion",
      "",
      "> [!tip] Local-First Markdown Vault",
      "> Every note is a plain `.md` file stored directly inside your chosen folder. Images live in `assets/`, and all indexes stay cleanly in AppData.",
      "",
      ":::columns",
      ":::column",
      "### Tasks Checklist",
      "- [x] Create your local Markdown vault",
      "- [ ] Explore [[Architecture Notes]]",
      ":::",
      ":::column",
      "### Code & Math",
      '```ts title="hello.ts"',
      "export function greet(vault: string): string {",
      "  return `Hello, ${vault}!`;",
      "}",
      "```",
      "Inline math: $E = mc^2$.",
      ":::",
      ":::",
      "",
    ].join("\n");

    const parsedWelcome = parseMarkdownToTiptap(welcome);
    const serializedWelcome = serializeTiptapToMarkdown(parsedWelcome.doc, welcome);
    expect(parseMarkdownToTiptap(serializedWelcome).doc).toEqual(parsedWelcome.doc);

    const crlf = "---\r\ntitle: CRLF\r\n---\r\n\r\n# Title\r\n\r\nBody text.\r\n";
    const parsedCrlf = parseMarkdownToTiptap(crlf);
    const serializedCrlf = serializeTiptapToMarkdown(parsedCrlf.doc, crlf);
    expect(serializedCrlf).not.toMatch(/[^\r]\n/);
    expect(parseMarkdownToTiptap(serializedCrlf).doc).toEqual(parsedCrlf.doc);

    const empty = parseMarkdownToTiptap("");
    expect(serializeTiptapToMarkdown(empty.doc, "")).toBe("");
  });

  it("roundtrips adjacent marks, code fences containing backticks, and escaped literal triggers from Tiptap JSON", () => {
    const doc: JSONContent = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "a", marks: [{ type: "bold" }] },
            { type: "text", text: "b", marks: [{ type: "italic" }] },
            { type: "text", text: " " },
            { type: "text", text: "c", marks: [{ type: "bold" }, { type: "italic" }] },
            { type: "text", text: " and literal [[not-wikilink]] and _literal_." },
          ],
        },
        {
          type: "paragraph",
          content: [{ type: "text", text: "1. literal numbered line" }],
        },
        {
          type: "codeBlock",
          attrs: { language: "markdown", title: 'say "hi".md' },
          content: [
            {
              type: "text",
              text: "```ts\nconst x = 1;\n```",
            },
          ],
        },
      ],
    };

    const md = serializeTiptapToMarkdown(doc, "");
    expect(md).toContain("````markdown");
    const reparsed = parseMarkdownToTiptap(md);
    expect(reparsed.doc).toEqual(doc);
  });

  it("preserves literal **...** / __...__ plain text and bold+italic adjacent to italic (4-star runs)", () => {
    const doc: JSONContent = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "Literal **foo**, __bar__, *a **b** c*, _x __y__ z_, and \\**baz\\** stay plain.",
            },
          ],
        },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "a", marks: [{ type: "bold" }, { type: "italic" }] },
            { type: "text", text: "b", marks: [{ type: "italic" }] },
            { type: "text", text: " " },
            { type: "text", text: "c", marks: [{ type: "italic" }] },
            { type: "text", text: "d", marks: [{ type: "bold" }, { type: "italic" }] },
          ],
        },
      ],
    };

    const md = serializeTiptapToMarkdown(doc, "");
    expect(md).toContain("***a****b*");
    expect(md).toContain("*c****d***");

    const reparsed = parseMarkdownToTiptap(md);
    expect(reparsed.doc).toEqual(doc);
  });

  it("handles currency $ inside GFM tables and indented child blocks immediately inside list items", () => {
    const raw = [
      "| Item | Price | Note |",
      "| --- | --- | --- |",
      "| Widget | $5 | $10 |",
      "| Single | $5 | ok |",
      "| Formula | $a + b$ | ok |",
      "",
      "- Parent item",
      "  ```js",
      "  const x = 1;",
      "  ```",
      "- Quote parent",
      "  > Child quote immediately after marker",
      "",
    ].join("\n");

    const parsed = parseMarkdownToTiptap(raw);

    const table = parsed.doc.content?.[0];
    expect(table?.type).toBe("table");
    expect(table?.content).toHaveLength(4);
    const row1Cells = table?.content?.[1]?.content ?? [];
    expect(row1Cells.map((c) => c.content?.[0]?.content?.[0]?.text)).toEqual([
      "Widget",
      "$5",
      "$10",
    ]);
    const row2Cells = table?.content?.[2]?.content ?? [];
    expect(row2Cells.map((c) => c.content?.[0]?.content?.[0]?.text)).toEqual([
      "Single",
      "$5",
      "ok",
    ]);

    const bulletList = parsed.doc.content?.[1];
    expect(bulletList?.type).toBe("bulletList");
    expect(bulletList?.content?.[0]?.content?.map((n) => n.type)).toEqual([
      "paragraph",
      "codeBlock",
    ]);
    expect(bulletList?.content?.[1]?.content?.map((n) => n.type)).toEqual([
      "paragraph",
      "blockquote",
    ]);

    const serialized = serializeTiptapToMarkdown(parsed.doc, raw);
    expect(parseMarkdownToTiptap(serialized).doc).toEqual(parsed.doc);
  });

  it("escapes HTML in toggle <summary> and backslashes/quotes in code, image, and link titles", () => {
    const doc: JSONContent = {
      type: "doc",
      content: [
        {
          type: "toggle",
          attrs: { summary: "Check <a & b> </summary> </details> carefully" },
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "Inside toggle." }],
            },
          ],
        },
        {
          type: "codeBlock",
          attrs: { language: "powershell", title: 'C:\\tools\\"demo"\\' },
          content: [{ type: "text", text: "Write-Host 'ok'" }],
        },
        {
          type: "image",
          attrs: {
            src: "assets/shot.png",
            alt: "Screen",
            title: 'Path C:\\ and "quote"\\',
            width: null,
          },
        },
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "Link with escaped title",
              marks: [{ type: "link", attrs: { href: "https://example.com/docs" } }],
            },
          ],
        },
      ],
    };

    const md = serializeTiptapToMarkdown(doc, "");
    expect(md).toContain(
      "<summary>Check &lt;a &amp; b&gt; &lt;/summary&gt; &lt;/details&gt; carefully</summary>",
    );

    const reparsed = parseMarkdownToTiptap(md);
    expect(reparsed.doc).toEqual(doc);

    const linkMd =
      '[Link](https://example.com/a "Title with \\"quotes\\" and trailing \\\\")';
    const parsedLink = parseMarkdownToTiptap(linkMd);
    expect(parsedLink.doc.content?.[0]?.content?.[0]).toEqual({
      type: "text",
      text: "Link",
      marks: [
        {
          type: "link",
          attrs: {
            href: "https://example.com/a",
            title: 'Title with "quotes" and trailing \\',
          },
        },
      ],
    });
    expect(serializeTiptapToMarkdown(parsedLink.doc, "").trim()).toBe(linkMd);
  });

  it("roundtrips link titles including single quotes, escaped quotes/backslashes, and adjacent same-href links with distinct titles", () => {
    const raw = [
      'Read [Docs](https://example.com "Guide") and [Single](https://example.com \'Alt Title\').',
      "",
      '[First](https://example.com "One")[Second](https://example.com "Two")',
      "",
      '[SpaceDest](<https://example.com/my docs> "Quoted \\"title\\" \\\\")',
      "",
    ].join("\n");

    const parsed = parseMarkdownToTiptap(raw);
    const serialized = serializeTiptapToMarkdown(parsed.doc, raw);
    expect(serialized).toContain('[Docs](https://example.com "Guide")');
    expect(serialized).toContain('[Single](https://example.com "Alt Title")');
    expect(serialized).toContain(
      '[First](https://example.com "One")[Second](https://example.com "Two")',
    );
    expect(serialized).toContain(
      '[SpaceDest](<https://example.com/my docs> "Quoted \\"title\\" \\\\")',
    );

    const reparsed = parseMarkdownToTiptap(serialized);
    expect(reparsed.doc).toEqual(parsed.doc);
  });

  it("test_video_tag_roundtrip_preserves_src_width_and_title", () => {
    const raw = [
      "Intro paragraph.",
      "",
      '<video src="../assets/demo.mp4" controls width="640" title="Walkthrough"></video>',
      "",
      '<video src="assets/clip.webm" controls />',
      "",
      '<video controls><source src="assets/fallback.mp4" type="video/mp4"></video>',
      "",
    ].join("\n");

    const parsed = parseMarkdownToTiptap(raw);
    const videos = collectNodes(parsed.doc, (n) => n.type === NODE_TYPES.video);
    expect(videos).toEqual([
      {
        type: "video",
        attrs: {
          src: "../assets/demo.mp4",
          width: 640,
          title: "Walkthrough",
        },
      },
      {
        type: "video",
        attrs: {
          src: "assets/clip.webm",
          width: null,
          title: null,
        },
      },
    ]);

    const rawBlocks = collectNodes(parsed.doc, (n) => n.type === NODE_TYPES.rawBlock);
    expect(rawBlocks).toEqual([
      {
        type: "rawBlock",
        attrs: {
          raw: '<video controls><source src="assets/fallback.mp4" type="video/mp4"></video>',
        },
      },
    ]);

    const serialized = serializeTiptapToMarkdown(parsed.doc, raw);
    expect(serialized).toContain(
      '<video src="../assets/demo.mp4" controls width="640" title="Walkthrough"></video>',
    );
    expect(serialized).toContain('<video src="assets/clip.webm" controls></video>');

    const reparsed = parseMarkdownToTiptap(serialized);
    expect(reparsed.doc).toEqual(parsed.doc);
  });

  it("roundtrips all ATX heading levels H1-H6 with inline formatting and CJK text", () => {
    const raw = [
      "# 一级标题 H1",
      "",
      "## 二级标题 *H2*",
      "",
      "### 三级标题 `code`",
      "",
      "#### 四级标题 with **bold** and [link](https://example.com)",
      "",
      "##### 五级标题 ==highlight== 中文",
      "",
      "###### 六级标题 $x^2$ end",
      "",
    ].join("\n");

    const parsed = parseMarkdownToTiptap(raw);
    const headings = collectNodes(parsed.doc, (n) => n.type === NODE_TYPES.heading);
    expect(headings.map((h) => h.attrs?.level)).toEqual([1, 2, 3, 4, 5, 6]);

    const rawBlocks = collectNodes(parsed.doc, (n) => n.type === NODE_TYPES.rawBlock);
    expect(rawBlocks).toHaveLength(0);

    const serialized = serializeTiptapToMarkdown(parsed.doc, raw);
    expect(serialized).toBe(raw);

    const reparsed = parseMarkdownToTiptap(serialized);
    expect(reparsed.doc).toEqual(parsed.doc);
  });
});
