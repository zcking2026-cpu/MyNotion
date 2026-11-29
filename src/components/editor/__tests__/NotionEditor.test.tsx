import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as tauriApi from "../../../lib/tauri";
import { NotionEditor } from "../NotionEditor";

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
});

describe("NotionEditor", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("test_renders_callout_toggle_codeblock_and_emits_no_change_on_initial_mount", async () => {
    const onContentChange = vi.fn();
    const initialRaw = [
      "---",
      "title: Sample Note",
      "---",
      "",
      "> [!tip] Local Tip",
      "> Helpful callout body",
      "",
      "<details>",
      "<summary>FAQ Toggle</summary>",
      "",
      "Hidden toggle answer",
      "",
      "</details>",
      "",
      '```ts title="demo.ts"',
      "const answer = 42;",
      "```",
      "",
    ].join("\n");

    const { container } = render(
      <NotionEditor
        notePath="notes/sample.md"
        initialRaw={initialRaw}
        notesCatalog={[]}
        onContentChange={onContentChange}
        onOpenWikilink={vi.fn()}
        onTriggerInlineAi={vi.fn()}
        onHeadingsChange={vi.fn()}
        renderDatabaseBlock={(yaml) => <pre>{yaml}</pre>}
      />,
    );

    await waitFor(() => {
      expect(screen.getByDisplayValue("Local Tip")).toBeTruthy();
      expect(screen.getByText("Helpful callout body")).toBeTruthy();
      expect(screen.getByDisplayValue("FAQ Toggle")).toBeTruthy();
      expect(screen.getByText("Hidden toggle answer")).toBeTruthy();
      expect(screen.getByDisplayValue("demo.ts")).toBeTruthy();
      const codeEl = container.querySelector("code.language-ts");
      expect(codeEl?.textContent).toContain("const answer = 42;");
      expect(codeEl?.querySelector(".hljs-keyword")).not.toBeNull();
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    expect(onContentChange).not.toHaveBeenCalled();
  });

  it("test_slash_menu_filters_and_inserts_callout_block", async () => {
    const onContentChange = vi.fn();
    let editorInstance: Editor | null = null;

    render(
      <NotionEditor
        notePath="notes/slash.md"
        initialRaw=""
        notesCatalog={[]}
        onContentChange={onContentChange}
        onOpenWikilink={vi.fn()}
        onTriggerInlineAi={vi.fn()}
        onHeadingsChange={vi.fn()}
        renderDatabaseBlock={(yaml) => <pre>{yaml}</pre>}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    await act(async () => {
      editorInstance!.chain().focus().insertContent("/call").run();
    });

    const calloutOption = await screen.findByRole("button", { name: /Callout/i });
    expect(calloutOption).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Mermaid Diagram/i })).toBeNull();

    await act(async () => {
      fireEvent.click(calloutOption);
    });

    const json = editorInstance!.getJSON();
    const hasCallout = (json.content ?? []).some((n) => n.type === "callout");
    expect(hasCallout).toBe(true);
    expect(onContentChange).toHaveBeenCalled();
    const lastRaw = onContentChange.mock.calls.at(-1)?.[0] as string;
    expect(lastRaw).toMatch(/^> \[!(info|note|tip|warning|danger)\]/m);
  });

  it("test_outline_heading_fold_hides_blocks_until_next_same_level_heading", async () => {
    const onContentChange = vi.fn();
    const setFoldSpy = vi.spyOn(tauriApi, "setFoldState").mockResolvedValue(undefined);
    vi.spyOn(tauriApi, "getFoldState").mockResolvedValue([]);

    const initialRaw = [
      "## Section A",
      "",
      "Body inside A",
      "",
      "### Sub",
      "",
      "Sub body",
      "",
      "## Section B",
      "",
      "Body inside B",
      "",
    ].join("\n");

    const { container } = render(
      <NotionEditor
        notePath="notes/fold.md"
        initialRaw={initialRaw}
        notesCatalog={[]}
        onContentChange={onContentChange}
        onOpenWikilink={vi.fn()}
        onTriggerInlineAi={vi.fn()}
        onHeadingsChange={vi.fn()}
        renderDatabaseBlock={(yaml) => <pre>{yaml}</pre>}
      />,
    );

    const foldButton = await screen.findByRole("button", {
      name: /Toggle fold Section A/i,
    });

    await act(async () => {
      fireEvent.click(foldButton);
    });

    await waitFor(() => {
      expect(setFoldSpy).toHaveBeenCalledWith("notes/fold.md", ["section-a"]);
    });

    const bodyABlock = screen.getByText("Body inside A").closest("p");
    const subHeadingBlock = screen.getByText("Sub").closest("h3");
    const subBodyBlock = screen.getByText("Sub body").closest("p");
    const sectionBBlock = screen.getByText("Section B").closest("h2");
    const bodyBBlock = screen.getByText("Body inside B").closest("p");

    expect(bodyABlock?.classList.contains("hidden")).toBe(true);
    expect(subHeadingBlock?.classList.contains("hidden")).toBe(true);
    expect(subBodyBlock?.classList.contains("hidden")).toBe(true);
    expect(sectionBBlock?.classList.contains("hidden")).toBe(false);
    expect(bodyBBlock?.classList.contains("hidden")).toBe(false);

    expect(container.querySelector('[data-folded-hidden="true"]')).not.toBeNull();
    expect(onContentChange).not.toHaveBeenCalled();
  });

  it("test_wikilink_click_invokes_onOpenWikilink", async () => {
    const onOpenWikilink = vi.fn();
    const onContentChange = vi.fn();

    render(
      <NotionEditor
        notePath="notes/links.md"
        initialRaw={"Reference [[rust-notes|Rust 笔记]] here.\n"}
        notesCatalog={[
          {
            relPath: "notes/rust-notes.md",
            title: "Rust Async Notes",
          },
        ]}
        onContentChange={onContentChange}
        onOpenWikilink={onOpenWikilink}
        onTriggerInlineAi={vi.fn()}
        onHeadingsChange={vi.fn()}
        renderDatabaseBlock={(yaml) => <pre>{yaml}</pre>}
      />,
    );

    const wikilinkEl = await screen.findByText("Rust 笔记");
    fireEvent.click(wikilinkEl);

    expect(onOpenWikilink).toHaveBeenCalledTimes(1);
    expect(onOpenWikilink).toHaveBeenCalledWith("rust-notes");
    expect(onContentChange).not.toHaveBeenCalled();
  });

  it("test_wikilink_autocomplete_inserts_stable_target_and_displays_live_title", async () => {
    const onContentChange = vi.fn();
    let editorInstance: Editor | null = null;

    render(
      <NotionEditor
        notePath="home.md"
        initialRaw=""
        notesCatalog={[
          {
            relPath: "docs/arch.md",
            title: "Architecture Overview",
            icon: "🧱",
          },
          {
            relPath: "notes/tasks.md",
            title: "Sprint Tasks",
          },
        ]}
        onContentChange={onContentChange}
        onOpenWikilink={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    await act(async () => {
      editorInstance!.chain().focus().insertContent("[[Arch").run();
    });

    const archItem = await screen.findByRole("button", {
      name: /Architecture Overview/i,
    });
    expect(screen.queryByRole("button", { name: /Sprint Tasks/i })).toBeNull();

    await act(async () => {
      fireEvent.click(archItem);
    });

    const json = editorInstance!.getJSON();
    const para = (json.content ?? []).find((n) => n.type === "paragraph");
    const wikilink = (para?.content ?? []).find((n) => n.type === "wikilink");
    expect(wikilink && "attrs" in wikilink ? wikilink.attrs?.target : null).toBe("arch");
    expect(screen.getByText("Architecture Overview")).toBeTruthy();
  });

  it("test_renders_columns_math_rawblock_bookmark_and_database_embed", async () => {
    const onContentChange = vi.fn();
    const initialRaw = [
      ":::columns",
      ":::column",
      "Left col text",
      ":::",
      ":::column",
      "Right col text",
      ":::",
      ":::",
      "",
      "Inline math $E=mc^2$ end.",
      "",
      "$$",
      "\\sum_{i=1}^{n} x_i",
      "$$",
      "",
      "```bookmark",
      "url: https://example.com/docs",
      "title: Example Docs",
      "description: Great reference",
      "```",
      "",
      "```database",
      'source: "."',
      "view: table",
      "```",
      "",
      '<iframe src="https://example.com"></iframe>',
      "",
    ].join("\n");

    render(
      <NotionEditor
        notePath="rich.md"
        initialRaw={initialRaw}
        onContentChange={onContentChange}
        renderDatabaseBlock={(yaml, onChangeYaml) => (
          <div>
            <span>DB:{yaml.trim()}</span>
            <button
              type="button"
              onClick={() => onChangeYaml('source: "."\nview: kanban')}
            >
              Switch Kanban
            </button>
          </div>
        )}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Left col text")).toBeTruthy();
      expect(screen.getByText("Right col text")).toBeTruthy();
      expect(screen.getByText("Example Docs")).toBeTruthy();
      expect(screen.getByText("Great reference")).toBeTruthy();
      expect(screen.getByText(/<iframe src=/)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Switch Kanban" })).toBeTruthy();
    });

    expect(onContentChange).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Switch Kanban" }));
    });

    expect(onContentChange).toHaveBeenCalled();
    const updated = onContentChange.mock.calls.at(-1)?.[0] as string;
    expect(updated).toContain("view: kanban");
  });

  it("test_note_switch_and_external_reload_never_emit_onContentChange", async () => {
    const onContentChange = vi.fn();
    const { rerender } = render(
      <NotionEditor
        notePath="a.md"
        initialRaw={"# Note A\n\nAlpha body\n"}
        onContentChange={onContentChange}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Alpha body")).toBeTruthy();
    });

    rerender(
      <NotionEditor
        notePath="b.md"
        initialRaw={"# Note B\n\nBeta body\n"}
        onContentChange={onContentChange}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Beta body")).toBeTruthy();
    });

    expect(onContentChange).not.toHaveBeenCalled();
  });

  it("test_table_alignment_and_slash_ask_ai_trigger", async () => {
    const onContentChange = vi.fn();
    const onTriggerInlineAi = vi.fn();
    let editorInstance: Editor | null = null;

    const initialRaw = [
      "| Name | Score |",
      "| :--- | ---: |",
      "| Alice | 100 |",
      "",
    ].join("\n");

    render(
      <NotionEditor
        notePath="table.md"
        initialRaw={initialRaw}
        onContentChange={onContentChange}
        onTriggerInlineAi={onTriggerInlineAi}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Alice")).toBeTruthy();
      expect(editorInstance).not.toBeNull();
    });

    expect(onContentChange).not.toHaveBeenCalled();

    await act(async () => {
      const endPos = editorInstance!.state.doc.content.size;
      editorInstance!
        .chain()
        .focus(endPos)
        .insertContent({ type: "paragraph", content: [{ type: "text", text: "/ai" }] })
        .run();
    });

    const aiOption = await screen.findByRole("button", { name: /Ask AI/i });
    await act(async () => {
      fireEvent.click(aiOption);
    });

    expect(onTriggerInlineAi).toHaveBeenCalledTimes(1);
    expect(onTriggerInlineAi.mock.calls[0]?.[0]).toMatchObject({
      mode: "slash",
      selectionText: "",
    });
    const serialized = onContentChange.mock.calls.at(-1)?.[0] as string;
    expect(serialized).toContain("| :--- | ---: |");
  });

  it("test_mermaid_and_image_paste_and_drag_handle_actions", async () => {
    const onContentChange = vi.fn();
    const onTriggerInlineAi = vi.fn();
    const saveAssetSpy = vi
      .spyOn(tauriApi, "saveVaultAsset")
      .mockResolvedValue({
        asset_rel_path: "assets/pasted.png",
        markdown_rel_path: "../assets/pasted.png",
      });

    let editorInstance: Editor | null = null;
    const initialRaw = [
      "First block text",
      "",
      "```mermaid",
      "flowchart LR",
      "  A --> B",
      "```",
      "",
    ].join("\n");

    const { container } = render(
      <NotionEditor
        notePath="folder/demo.md"
        initialRaw={initialRaw}
        onContentChange={onContentChange}
        onTriggerInlineAi={onTriggerInlineAi}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("First block text")).toBeTruthy();
      expect(screen.getByText("Mermaid Diagram")).toBeTruthy();
    });

    // Allow debounced mermaid render attempt to settle cleanly in jsdom
    await act(async () => {
      await new Promise((r) => setTimeout(r, 260));
    });

    // Test DragHandleMenu hover -> Duplicate
    const firstPara = screen.getByText("First block text").closest("p")!;
    await act(async () => {
      fireEvent.mouseMove(firstPara);
    });

    const dragBtn = await screen.findByRole("button", {
      name: /Block actions and drag handle/i,
    });
    await act(async () => {
      fireEvent.click(dragBtn);
    });

    const duplicateBtn = await screen.findByRole("menuitem", { name: /Duplicate/i });
    await act(async () => {
      fireEvent.click(duplicateBtn);
    });

    expect(screen.getAllByText("First block text")).toHaveLength(2);
    expect(onContentChange).toHaveBeenCalled();

    // Test Image paste calls saveVaultAsset and inserts relative image
    const file = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
      type: "image/png",
    });
    Object.defineProperty(file, "arrayBuffer", {
      value: async () => new Uint8Array([137, 80, 78, 71]).buffer,
    });

    const proseMirrorEl = container.querySelector(".ProseMirror")!;
    await act(async () => {
      fireEvent.paste(proseMirrorEl, {
        clipboardData: {
          files: [file],
          getData: () => "",
        },
      });
    });

    await waitFor(() => {
      expect(saveAssetSpy).toHaveBeenCalledWith(
        "folder/demo.md",
        expect.any(Uint8Array),
        "png",
      );
    });

    await waitFor(() => {
      const json = editorInstance!.getJSON();
      const hasImage = (json.content ?? []).some(
        (n) => n.type === "image" && n.attrs?.src === "../assets/pasted.png",
      );
      expect(hasImage).toBe(true);
    });
  });

  it("test_bubble_menu_renders_on_selection_and_applies_bold_and_ask_ai", async () => {
    const onContentChange = vi.fn();
    const onTriggerInlineAi = vi.fn();
    let editorInstance: Editor | null = null;

    render(
      <NotionEditor
        notePath="bubble.md"
        initialRaw={"Select this phrase please\n"}
        onContentChange={onContentChange}
        onTriggerInlineAi={onTriggerInlineAi}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    await act(async () => {
      editorInstance!.chain().focus().setTextSelection({ from: 1, to: 7 }).run();
    });

    // Wait past BubbleMenu default updateDelay (250ms)
    const boldBtn = await screen.findByRole(
      "button",
      { name: "Bold" },
      { timeout: 1500 },
    );
    await act(async () => {
      fireEvent.click(boldBtn);
    });

    const lastRaw = onContentChange.mock.calls.at(-1)?.[0] as string;
    expect(lastRaw).toContain("**Select**");

    const askAiBtn = screen.getByRole("button", { name: /Ask AI/i });
    await act(async () => {
      fireEvent.click(askAiBtn);
    });

    expect(onTriggerInlineAi).toHaveBeenCalledWith({
      selectionText: "Select",
      range: { from: 1, to: 7 },
      mode: "selection",
    });
  });
});
