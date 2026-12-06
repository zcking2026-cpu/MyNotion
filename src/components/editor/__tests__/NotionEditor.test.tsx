import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { Editor, JSONContent } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import mermaid from "mermaid";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as tauriApi from "../../../lib/tauri";
import { useEditorStore } from "../../../stores/editorStore";
import { useVaultStore } from "../../../stores/vaultStore";
import { OutlineBacklinksDrawer } from "../../workspace/OutlineBacklinksDrawer";
import { computeBlockGutterPosition } from "../DragHandleMenu";
import { NotionEditor } from "../NotionEditor";
import {
  clearAiDiffDecorations,
  setAiDiffDecorations,
} from "../extensions/AiDiffDecoration";
import {
  clearEditorBlockAnchor,
  flashEditorBlockAnchor,
} from "../extensions/AiAnchorHighlight";
import {
  applyInNoteDiffHunksToEditor,
  computeInNoteDiffHunks,
  resolveEditTargetRange,
} from "../../../lib/ai/inNoteDiff";
import { indexEditorBlocks } from "../../../lib/ai/noteAnchors";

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
    useEditorStore.setState({
      aiWorkspaceShortcut: "Ctrl+Shift+I",
      inNoteAiShortcut: "Ctrl+J",
    });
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

    const calloutOption = await screen.findByRole("option", { name: /Callout/i });
    expect(calloutOption).toBeTruthy();
    expect(screen.queryByRole("option", { name: /Mermaid Diagram/i })).toBeNull();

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

  it("test_table_alignment_and_ctrl_j_ask_ai_trigger", async () => {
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
        .insertContent({ type: "paragraph" })
        .run();
    });

    await act(async () => {
      fireEvent.keyDown(editorInstance!.view.dom, { key: "j", ctrlKey: true });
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

  it("test_drag_and_drop_reorders_blocks_without_inserting_position_text", async () => {
    const onContentChange = vi.fn();
    let editorInstance: Editor | null = null;

    render(
      <NotionEditor
        notePath="dnd.md"
        initialRaw={"First block\n\nSecond block\n"}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    const firstPara = await screen.findByText("First block");
    const firstEl = firstPara.closest("p")!;
    const secondEl = screen.getByText("Second block").closest("p")!;

    vi.spyOn(firstEl, "getBoundingClientRect").mockReturnValue({
      top: 40,
      bottom: 80,
      left: 0,
      right: 300,
      width: 300,
      height: 40,
      x: 0,
      y: 40,
      toJSON: () => ({}),
    });
    vi.spyOn(secondEl, "getBoundingClientRect").mockReturnValue({
      top: 100,
      bottom: 140,
      left: 0,
      right: 300,
      width: 300,
      height: 40,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    });

    await act(async () => {
      fireEvent.mouseMove(firstEl);
    });

    const dragHandle = await screen.findByRole("button", {
      name: /Block actions and drag handle/i,
    });
    expect(dragHandle.getAttribute("draggable")).toBeNull();

    await act(async () => {
      fireEvent.pointerDown(dragHandle, { button: 0, clientX: 20, clientY: 50 });
      fireEvent.pointerMove(window, { clientX: 20, clientY: 135 });
      fireEvent.pointerUp(window, { clientX: 20, clientY: 135 });
    });

    const json = editorInstance!.getJSON() as JSONContent;
    const texts = (json.content ?? []).map((n) =>
      (n.content ?? []).map((c) => c.text ?? "").join(""),
    );
    expect(texts).toEqual(["Second block", "First block"]);

    const serialized = onContentChange.mock.calls.at(-1)?.[0] as string;
    expect(serialized).toBe("Second block\n\nFirst block\n");
  });

  it("test_undo_isolated_across_note_switches_and_external_reloads", async () => {
    const onContentChange = vi.fn();
    let editorInstance: Editor | null = null;

    const { rerender } = render(
      <NotionEditor
        notePath="note-a.md"
        initialRaw={"Note A initial\n"}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    await act(async () => {
      editorInstance!.chain().focus("end").insertContent(" edited").run();
    });
    expect(onContentChange).toHaveBeenCalledWith("Note A initial edited\n");

    onContentChange.mockClear();

    rerender(
      <NotionEditor
        notePath="note-b.md"
        initialRaw={"Note B clean\n"}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Note B clean")).toBeTruthy();
    });

    await act(async () => {
      editorInstance!.commands.undo();
    });

    expect(screen.getByText("Note B clean")).toBeTruthy();
    expect(screen.queryByText(/Note A/)).toBeNull();
    expect(onContentChange).not.toHaveBeenCalled();

    // External reload on Note B must also skip Undo history
    rerender(
      <NotionEditor
        notePath="note-b.md"
        initialRaw={"Note B disk update\n"}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Note B disk update")).toBeTruthy();
    });

    await act(async () => {
      editorInstance!.commands.undo();
    });

    expect(screen.getByText("Note B disk update")).toBeTruthy();
    expect(onContentChange).not.toHaveBeenCalled();
  });

  it("test_inflight_bookmark_fetch_aborted_on_note_switch", async () => {
    let resolveMeta!: (meta: tauriApi.BookmarkMetadata) => void;
    const pendingPromise = new Promise<tauriApi.BookmarkMetadata>((resolve) => {
      resolveMeta = resolve;
    });
    vi.spyOn(tauriApi, "fetchBookmarkMetadata").mockReturnValue(pendingPromise);

    const onContentChange = vi.fn();
    let editorInstance: Editor | null = null;

    const { rerender } = render(
      <NotionEditor
        notePath="bm-a.md"
        initialRaw=""
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    await act(async () => {
      editorInstance!.commands.insertBookmark("https://example.com/shared");
    });

    onContentChange.mockClear();

    const noteBRaw = [
      "```bookmark",
      "url: https://example.com/shared",
      "title: Note B Original Title",
      "```",
      "",
    ].join("\n");

    rerender(
      <NotionEditor
        notePath="bm-b.md"
        initialRaw={noteBRaw}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Note B Original Title")).toBeTruthy();
    });

    await act(async () => {
      resolveMeta({
        url: "https://example.com/shared",
        title: "Stale Title From Note A",
        description: "Should not leak",
        favicon: null,
        fetched_offline_fallback: false,
      });
      await Promise.resolve();
    });

    expect(screen.getByText("Note B Original Title")).toBeTruthy();
    expect(screen.queryByText("Stale Title From Note A")).toBeNull();
    expect(onContentChange).not.toHaveBeenCalled();
  });

  it("test_insert_image_modal_accepts_relative_vault_path", async () => {
    const onContentChange = vi.fn();
    let editorInstance: Editor | null = null;

    render(
      <NotionEditor
        notePath="notes/img.md"
        initialRaw=""
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    await act(async () => {
      editorInstance!.chain().focus().insertContent("/image").run();
    });

    const imgItem = await screen.findByRole("option", { name: /^Image/i });
    await act(async () => {
      fireEvent.click(imgItem);
    });

    const input = await screen.findByLabelText("Image URL or relative path");
    expect(input.getAttribute("type")).toBe("text");

    await act(async () => {
      fireEvent.change(input, { target: { value: "assets/diagram.png" } });
      fireEvent.submit(input.closest("form")!);
    });

    const json = editorInstance!.getJSON();
    const imgNode = (json.content ?? []).find((n) => n.type === "image");
    expect(imgNode?.attrs?.src).toBe("assets/diagram.png");
    const serialized = onContentChange.mock.calls.at(-1)?.[0] as string;
    expect(serialized).toContain("![](assets/diagram.png)");
  });

  it("test_table_alignment_from_body_cell_persists_in_header_and_markdown", async () => {
    const onContentChange = vi.fn();
    let editorInstance: Editor | null = null;

    const initialRaw = [
      "| Col A | Col B |",
      "| --- | --- |",
      "| body 1 | body 2 |",
      "",
    ].join("\n");

    render(
      <NotionEditor
        notePath="table-align.md"
        initialRaw={initialRaw}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("body 2")).toBeTruthy();
      expect(editorInstance).not.toBeNull();
    });

    // Find position inside "body 2" (row 1, col 1)
    let body2From = 0;
    editorInstance!.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === "body 2") {
        body2From = pos;
        return false;
      }
      return true;
    });

    await act(async () => {
      editorInstance!
        .chain()
        .focus()
        .setTextSelection({ from: body2From, to: body2From + 6 })
        .run();
    });

    const alignRightBtn = await screen.findByRole(
      "button",
      { name: "Align right" },
      { timeout: 1500 },
    );

    await act(async () => {
      fireEvent.click(alignRightBtn);
    });

    const serialized = onContentChange.mock.calls.at(-1)?.[0] as string;
    expect(serialized).toContain("| --- | ---: |");

    const json = editorInstance!.getJSON() as JSONContent;
    const table = (json.content ?? []).find((n) => n.type === "table");
    const headerCell = table?.content?.[0]?.content?.[1];
    const bodyCell = table?.content?.[1]?.content?.[1];
    expect(headerCell?.attrs?.textAlign).toBe("right");
    expect(bodyCell?.attrs?.textAlign).toBe("right");
  });

  it("test_drag_handle_turn_into_preserves_marks_lifts_containers_and_hides_for_atoms", async () => {
    const onContentChange = vi.fn();
    let editorInstance: Editor | null = null;

    const initialRaw = [
      "Hello **bold** [[arch]]",
      "",
      "> [!tip]",
      "> Line 1",
      ">",
      "> Line 2",
      "",
      "```mermaid",
      "flowchart LR",
      "  A --> B",
      "```",
      "",
    ].join("\n");

    const { container } = render(
      <NotionEditor
        notePath="turninto.md"
        initialRaw={initialRaw}
        notesCatalog={[{ relPath: "docs/arch.md", title: "Architecture" }]}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("bold")).toBeTruthy();
      expect(screen.getByText("Line 1")).toBeTruthy();
    });

    // 1. Paragraph -> Callout preserves bold mark & wikilink
    const firstPara = screen.getByText("bold").closest("p")!;
    await act(async () => {
      fireEvent.mouseMove(firstPara);
    });
    await act(async () => {
      fireEvent.click(
        await screen.findByRole("button", { name: /Block actions and drag handle/i }),
      );
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: /Turn into/i }));
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Callout" }));
    });

    const afterCallout = editorInstance!.getJSON() as JSONContent;
    const firstCallout = afterCallout.content?.[0];
    expect(firstCallout?.type).toBe("callout");
    const firstCalloutInline = firstCallout?.content?.[0]?.content ?? [];
    expect(
      firstCalloutInline.some(
        (n) => n.type === "text" && n.marks?.some((m) => m.type === "bold"),
      ),
    ).toBe(true);
    expect(firstCalloutInline.some((n) => n.type === "wikilink")).toBe(true);

    // 2. Multi-para Callout -> Heading 2 lifts children out of container
    const line1El = screen.getByText("Line 1");
    await act(async () => {
      fireEvent.mouseMove(line1El);
    });
    await act(async () => {
      fireEvent.click(
        await screen.findByRole("button", { name: /Block actions and drag handle/i }),
      );
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: /Turn into/i }));
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Heading 2" }));
    });

    const afterLift = editorInstance!.getJSON();
    const topTypes = (afterLift.content ?? []).map((n) => n.type);
    expect(topTypes).toEqual(["callout", "heading", "heading", "mermaidBlock"]);

    // 3. Atom block (Mermaid) hides "Turn into"
    const mermaidWrapper = container.querySelector('[data-type="mermaid-block"]')!;
    await act(async () => {
      fireEvent.mouseMove(mermaidWrapper);
    });
    await act(async () => {
      fireEvent.click(
        await screen.findByRole("button", { name: /Block actions and drag handle/i }),
      );
    });
    expect(screen.queryByRole("menuitem", { name: /Turn into/i })).toBeNull();
  });

  it("test_wikilink_section_resolution_dedup_copy_block_link_and_catalog_refresh", async () => {
    const onOpenWikilink = vi.fn();
    const onContentChange = vi.fn();
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    const initialRaw = [
      "See [[rust-notes#async-io]] here.",
      "",
      "## Notes",
      "",
      "## Notes",
      "",
    ].join("\n");

    const { container, rerender } = render(
      <NotionEditor
        notePath="folder/main-note.md"
        initialRaw={initialRaw}
        notesCatalog={[{ relPath: "notes/rust-notes.md", title: "Rust Guide" }]}
        onContentChange={onContentChange}
        onOpenWikilink={onOpenWikilink}
      />,
    );

    const linkSpan = await screen.findByText("Rust Guide#async-io");
    expect(linkSpan.getAttribute("data-resolved")).toBe("true");
    fireEvent.click(linkSpan);
    expect(onOpenWikilink).toHaveBeenCalledWith("rust-notes#async-io");

    // Dynamic catalog update refreshes existing WikilinkNodeView without mutating doc
    rerender(
      <NotionEditor
        notePath="folder/main-note.md"
        initialRaw={initialRaw}
        notesCatalog={[
          { relPath: "notes/rust-notes.md", title: "Rust Async Handbook" },
        ]}
        onContentChange={onContentChange}
        onOpenWikilink={onOpenWikilink}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Rust Async Handbook#async-io")).toBeTruthy();
    });
    expect(onContentChange).not.toHaveBeenCalled();

    // Duplicate headings Copy block link emits deduplicated slug `notes-1`
    const h2Els = container.querySelectorAll("h2");
    expect(h2Els).toHaveLength(2);
    await act(async () => {
      fireEvent.mouseMove(h2Els[1]);
    });
    await act(async () => {
      fireEvent.click(
        await screen.findByRole("button", { name: /Block actions and drag handle/i }),
      );
    });
    await act(async () => {
      fireEvent.click(
        await screen.findByRole("menuitem", { name: /Copy block link/i }),
      );
    });
    expect(writeTextMock).toHaveBeenCalledWith("[[main-note#notes-1]]");
  });

  it("test_late_fold_hydration_does_not_clobber_user_toggle_and_menus_reset_on_switch", async () => {
    let resolveFold!: (ids: string[]) => void;
    vi.spyOn(tauriApi, "getFoldState").mockImplementation(
      () =>
        new Promise<string[]>((resolve) => {
          resolveFold = resolve;
        }),
    );
    vi.spyOn(tauriApi, "setFoldState").mockResolvedValue(undefined);

    const onContentChange = vi.fn();
    let editorInstance: Editor | null = null;

    const { rerender } = render(
      <NotionEditor
        notePath="race-a.md"
        initialRaw={"## Section A\n\nBody A\n\n## Section B\n\nVisible tail\n"}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    const foldBtn = await screen.findByRole("button", {
      name: /Toggle fold Section A/i,
    });

    // User folds before getFoldState resolves
    await act(async () => {
      fireEvent.click(foldBtn);
    });
    expect(screen.getByText("Body A").closest("p")?.classList.contains("hidden")).toBe(
      true,
    );

    // Stale getFoldState resolves with [] -> must NOT unfold user's section
    await act(async () => {
      resolveFold([]);
      await Promise.resolve();
    });
    expect(screen.getByText("Body A").closest("p")?.classList.contains("hidden")).toBe(
      true,
    );

    // Open slash menu on Note A, then switch to Note B -> slash menu resets
    await act(async () => {
      editorInstance!.chain().focus("end").insertContent(" /call").run();
    });
    expect(await screen.findByRole("listbox", { name: "Slash command menu" })).toBeTruthy();

    onContentChange.mockClear();
    rerender(
      <NotionEditor
        notePath="race-b.md"
        initialRaw={"Note B\n"}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.queryByRole("listbox", { name: "Slash command menu" })).toBeNull();
    });
    expect(onContentChange).not.toHaveBeenCalled();
  });

  it("test_image_enhanced_resolves_vault_asset_url_resets_load_error_and_cleans_up_resize", async () => {
    const originalInternals = (window as unknown as Record<string, unknown>)
      .__TAURI_INTERNALS__;
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      convertFileSrc: (filePath: string) =>
        `http://asset.localhost/${encodeURIComponent(filePath)}`,
    };

    const removeListenerSpy = vi.spyOn(window, "removeEventListener");
    const onContentChange = vi.fn();
    let editorInstance: Editor | null = null;

    try {
      const { container, rerender, unmount } = render(
        <NotionEditor
          notePath="notes/sub/doc.md"
          vaultPath={"D:\\MyVault"}
          initialRaw={"![Diagram](../../assets/chart.png)\n"}
          onContentChange={onContentChange}
          onEditorReady={(ed) => {
            editorInstance = ed;
          }}
        />,
      );

      await waitFor(() => {
        const img = container.querySelector("img");
        expect(img).not.toBeNull();
        expect(img?.getAttribute("src")).toBe(
          `http://asset.localhost/${encodeURIComponent("D:\\MyVault\\assets\\chart.png")}`,
        );
      });

      // Markdown raw attr & round-trip serialization stay relative!
      const json = editorInstance!.getJSON();
      const imgNode = (json.content ?? []).find((n) => n.type === "image");
      expect(imgNode?.attrs?.src).toBe("../../assets/chart.png");
      expect(onContentChange).not.toHaveBeenCalled();

      // Simulate image load error, then change resolvedSrc via vaultPath change -> loadFailed resets!
      const firstImg = container.querySelector("img")!;
      await act(async () => {
        fireEvent.error(firstImg);
      });
      expect(container.querySelector("img")).toBeNull();
      expect(screen.getByText("../../assets/chart.png")).toBeTruthy();

      rerender(
        <NotionEditor
          notePath="notes/sub/doc.md"
          vaultPath={"D:\\OtherVault"}
          initialRaw={"![Diagram](../../assets/chart.png)\n"}
          onContentChange={onContentChange}
          onEditorReady={(ed) => {
            editorInstance = ed;
          }}
        />,
      );

      await waitFor(() => {
        const recoveredImg = container.querySelector("img");
        expect(recoveredImg).not.toBeNull();
        expect(recoveredImg?.getAttribute("src")).toBe(
          `http://asset.localhost/${encodeURIComponent("D:\\OtherVault\\assets\\chart.png")}`,
        );
      });

      // Start resize drag and unmount mid-drag -> window listeners must be cleaned up
      const rightHandle = screen.getByRole("separator", {
        name: "Resize image right",
      });
      await act(async () => {
        fireEvent.mouseDown(rightHandle, { clientX: 200 });
      });

      unmount();

      expect(removeListenerSpy).toHaveBeenCalledWith(
        "mousemove",
        expect.any(Function),
      );
      expect(removeListenerSpy).toHaveBeenCalledWith(
        "mouseup",
        expect.any(Function),
      );
    } finally {
      if (originalInternals === undefined) {
        delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      } else {
        (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ =
          originalInternals;
      }
    }
  });

  it("test_image_modal_validates_urls_and_rejects_svg_uploads_and_unsafe_srcs", async () => {
    const saveAssetSpy = vi.spyOn(tauriApi, "saveVaultAsset");
    const onContentChange = vi.fn();
    let editorInstance: Editor | null = null;

    const { container } = render(
      <NotionEditor
        notePath="notes/security.md"
        initialRaw={"![Unsafe](javascript:alert(1))\n"}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    // Unsafe markdown image source must not render <img>
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("Blocked unsafe image source")).toBeTruthy();

    // Open /image modal and reject unsafe schemes
    await act(async () => {
      editorInstance!.chain().focus("end").insertContent("/image").run();
    });
    const imgItem = await screen.findByRole("option", { name: /^Image/i });
    await act(async () => {
      fireEvent.click(imgItem);
    });

    const input = await screen.findByLabelText("Image URL or relative path");
    for (const badUrl of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:image/svg+xml,<svg/>",
    ]) {
      await act(async () => {
        fireEvent.change(input, { target: { value: badUrl } });
        fireEvent.submit(input.closest("form")!);
      });
      expect(screen.getByRole("alert").textContent).toContain("Only https://");
    }

    // SVG file upload via modal must be rejected cleanly
    const svgFile = new File(["<svg></svg>"], "vector.svg", {
      type: "image/svg+xml",
    });
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [svgFile] } });
    });
    expect(screen.getByRole("alert").textContent).toContain("Unsupported image type");

    // SVG paste onto editor must be ignored without calling saveVaultAsset
    const proseMirrorEl = container.querySelector(".ProseMirror")!;
    await act(async () => {
      fireEvent.paste(proseMirrorEl, {
        clipboardData: {
          files: [svgFile],
          getData: () => "",
        },
      });
    });

    expect(saveAssetSpy).not.toHaveBeenCalled();
  });

  it("test_heading_fold_defers_initial_headings_without_react_render_warning", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    useVaultStore.setState({
      openTabs: [
        {
          id: "tab-outline",
          relPath: "outline.md",
          title: "Outline",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "# Heading One\n\nBody\n\n## Heading Two\n",
          savedContent: "# Heading One\n\nBody\n\n## Heading Two\n",
          diskHash: "h-o1",
          diskMtimeMs: 1000,
          isDirty: false,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
      activeTabId: "tab-outline",
    });
    useEditorStore.setState({
      rightDrawerOpen: true,
      rightDrawerTab: "outline",
      headingsByTab: {},
    });

    render(
      <div>
        <NotionEditor
          notePath="outline.md"
          initialRaw={"# Heading One\n\nBody\n\n## Heading Two\n"}
          onContentChange={vi.fn()}
          onHeadingsChange={(headings) =>
            useEditorStore.getState().setHeadingsForTab("tab-outline", headings)
          }
        />
        <OutlineBacklinksDrawer />
      </div>,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Heading One/ })).toBeTruthy();
      expect(screen.getByRole("button", { name: /Heading Two/ })).toBeTruthy();
    });

    const renderWarnings = errorSpy.mock.calls.filter((args) =>
      args.some(
        (arg) =>
          typeof arg === "string" &&
          arg.includes("Cannot update a component"),
      ),
    );
    expect(renderWarnings).toHaveLength(0);
    useVaultStore.getState().resetStore?.();
  });

  it("test_bookmark_sanitizes_favicon_schemes_and_resets_loading_after_note_switch", async () => {
    let resolveMeta!: (meta: tauriApi.BookmarkMetadata) => void;
    vi.spyOn(tauriApi, "fetchBookmarkMetadata").mockImplementation(
      () =>
        new Promise<tauriApi.BookmarkMetadata>((resolve) => {
          resolveMeta = resolve;
        }),
    );

    // 1. Persisted unsafe favicons must not render <img>, safe raster/https favicons do
    const rawBookmarks = [
      "```bookmark",
      "url: https://evil.example",
      "title: Evil JS Favicon",
      "favicon: javascript:alert(1)",
      "```",
      "",
      "```bookmark",
      "url: https://svg.example",
      "title: SVG Data Favicon",
      "favicon: data:image/svg+xml;base64,PHN2Zy8+",
      "```",
      "",
      "```bookmark",
      "url: https://safe.example",
      "title: Safe PNG Favicon",
      "favicon: data:image/png;base64,iVBORw0KGgo=",
      "```",
      "",
    ].join("\n");

    let editorInstance: Editor | null = null;
    const { container, rerender } = render(
      <NotionEditor
        notePath="bm-1.md"
        initialRaw={rawBookmarks}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
      expect(screen.getByText("Evil JS Favicon")).toBeTruthy();
      expect(screen.getByText("SVG Data Favicon")).toBeTruthy();
      expect(screen.getByText("Safe PNG Favicon")).toBeTruthy();
    });

    const renderedFavicons = Array.from(container.querySelectorAll("img")).map(
      (img) => img.getAttribute("src"),
    );
    expect(renderedFavicons).toEqual(["data:image/png;base64,iVBORw0KGgo="]);

    // 2. Pending hydrateUrl resets loading=false unconditionally after notePath changes while mounted
    const refreshButtons = screen.getAllByRole("button", {
      name: "Refresh bookmark metadata",
    });
    await act(async () => {
      fireEvent.click(refreshButtons[2]);
    });
    expect(refreshButtons[2]).toHaveProperty("disabled", true);

    // Update notePath prop with matching initialRaw so the BookmarkNodeView stays mounted across notePath change
    rerender(
      <NotionEditor
        notePath="bm-2.md"
        initialRaw={rawBookmarks}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await act(async () => {
      resolveMeta({
        url: "https://safe.example",
        title: "Stale Hydrate",
        description: null,
        favicon: "https://safe.example/favicon.ico",
        fetched_offline_fallback: false,
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      const updatedRefreshButtons = screen.getAllByRole("button", {
        name: "Refresh bookmark metadata",
      });
      expect(updatedRefreshButtons[2]).toHaveProperty("disabled", false);
    });
    expect(screen.queryByText("Stale Hydrate")).toBeNull();
  });

  it("test_callout_is_emoji_free_and_editor_chrome_uses_semantic_tokens", async () => {
    const onContentChange = vi.fn();
    const initialRaw = [
      "> [!tip] Editorial Tip",
      "> Keep the writing canvas quiet.",
      "",
      "<details>",
      "<summary>Details</summary>",
      "",
      "Toggle content",
      "",
      "</details>",
      "",
      "```ts",
      "const greeting = 'hello';",
      "```",
      "",
    ].join("\n");

    const { container } = render(
      <NotionEditor
        notePath="notes/editorial.md"
        initialRaw={initialRaw}
        notesCatalog={[]}
        onContentChange={onContentChange}
      />,
    );

    const calloutEl = await waitFor(() => {
      const el = container.querySelector('[data-type="callout"]');
      expect(el).not.toBeNull();
      return el!;
    });

    expect(calloutEl.textContent ?? "").not.toMatch(/[ℹ️💡⚠️🚨📝]/u);
    expect(calloutEl.querySelector(".mynotion-callout-icon")).toBeNull();

    const variantSelect = screen.getByLabelText("Callout type") as HTMLSelectElement;
    expect(Array.from(variantSelect.options).map((o) => o.textContent)).toEqual([
      "Info",
      "Tip",
      "Warning",
      "Danger",
      "Note",
    ]);
    expect(variantSelect.value).toBe("tip");

    await act(async () => {
      fireEvent.change(variantSelect, { target: { value: "warning" } });
    });

    expect(onContentChange).toHaveBeenCalled();
    const emitted = onContentChange.mock.calls.at(-1)?.[0] as string;
    expect(emitted).toContain("> [!warning]");

    const toggleBtn = screen.getByRole("button", { name: "Toggle details" });
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    await act(async () => {
      fireEvent.click(toggleBtn);
    });
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");

    const codeBlockWrapper = container.querySelector('[data-type="code-block"]');
    expect(codeBlockWrapper).not.toBeNull();
    expect(codeBlockWrapper?.className ?? "").not.toContain("bg-stone-900");
    expect(codeBlockWrapper?.className ?? "").not.toMatch(/\b(bg-white|stone-)\b/);
    expect(codeBlockWrapper?.className ?? "").toContain("bg-[var(--mn-elevated)]");
  });

  it("test_mermaid_syncs_theme_with_data_theme_and_blocks_avoid_hardcoded_stone_classes", async () => {
    const initSpy = vi.spyOn(mermaid, "initialize");
    const prevTheme = document.documentElement.getAttribute("data-theme");
    document.documentElement.setAttribute("data-theme", "dark");

    const initialRaw = [
      "```mermaid",
      "flowchart LR",
      "  A --> B",
      "```",
      "",
      "```bookmark",
      "url: https://apple.com",
      "title: Apple",
      "```",
      "",
      '<div data-custom="raw">hello</div>',
      "",
    ].join("\n");

    try {
      const { container } = render(
        <NotionEditor
          notePath="notes/theme-sync.md"
          initialRaw={initialRaw}
          onContentChange={vi.fn()}
        />,
      );

      await waitFor(
        () => {
          expect(initSpy).toHaveBeenCalledWith(
            expect.objectContaining({ theme: "dark" }),
          );
        },
        { timeout: 1500 },
      );

      await act(async () => {
        document.documentElement.setAttribute("data-theme", "light");
      });

      await waitFor(
        () => {
          expect(initSpy).toHaveBeenCalledWith(
            expect.objectContaining({ theme: "default" }),
          );
        },
        { timeout: 1500 },
      );

      const html = container.innerHTML;
      expect(html).not.toMatch(/\bbg-white\b/);
      expect(html).not.toMatch(/\b(?:bg|border|text)-stone-/);
    } finally {
      if (prevTheme === null) {
        document.documentElement.removeAttribute("data-theme");
      } else {
        document.documentElement.setAttribute("data-theme", prevTheme);
      }
    }
  });

  it("test_editor_aligns_flush_with_title_and_frontmatter_only_update_preserves_doc", async () => {
    const onContentChange = vi.fn();
    let editorInstance: Editor | null = null;
    const initialRaw = [
      "---",
      'title: "Original Title"',
      "---",
      "",
      "Body paragraph stays intact.",
      "",
    ].join("\n");

    const { container, rerender } = render(
      <NotionEditor
        notePath="notes/align.md"
        initialRaw={initialRaw}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    const prose = container.querySelector(".mynotion-prose");
    expect(prose).not.toBeNull();
    expect(prose?.className ?? "").not.toContain("pl-12");

    await act(async () => {
      editorInstance!.chain().focus().setTextSelection({ from: 2, to: 6 }).run();
    });
    const docBefore = editorInstance!.state.doc;

    const strippedFmRaw = "Body paragraph stays intact.\n";
    rerender(
      <NotionEditor
        notePath="notes/align.md"
        initialRaw={strippedFmRaw}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    expect(editorInstance!.state.doc).toBe(docBefore);
    expect(editorInstance!.state.selection.from).toBe(2);
    expect(editorInstance!.state.selection.to).toBe(6);
    expect(onContentChange).not.toHaveBeenCalled();

    const updatedFmRaw = [
      "---",
      'title: "Updated Title"',
      "---",
      "",
      "Body paragraph stays intact.",
      "",
    ].join("\n");

    rerender(
      <NotionEditor
        notePath="notes/align.md"
        initialRaw={updatedFmRaw}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    expect(editorInstance!.state.doc).toBe(docBefore);
    expect(editorInstance!.state.selection.from).toBe(2);
    expect(editorInstance!.state.selection.to).toBe(6);
    expect(onContentChange).not.toHaveBeenCalled();

    await act(async () => {
      editorInstance!.chain().focus("end").insertContent(" More").run();
    });
    const emitted = onContentChange.mock.calls.at(-1)?.[0] as string;
    expect(emitted).toContain('title: "Updated Title"');
    expect(emitted).toContain("Body paragraph stays intact. More");
  });

  it("test_slash_menu_excludes_ask_ai_includes_video_scrolls_selection_and_ctrl_j_triggers_ai", async () => {
    const onTriggerInlineAi = vi.fn();
    let editorInstance: Editor | null = null;

    render(
      <NotionEditor
        notePath="notes/slash-ctrl-j.md"
        initialRaw={"Hello world\n"}
        onContentChange={vi.fn()}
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
      editorInstance!
        .chain()
        .focus("end")
        .insertContent({ type: "paragraph", content: [{ type: "text", text: "/" }] })
        .run();
    });

    const listbox = await screen.findByRole("listbox", { name: "Slash command menu" });
    expect(listbox).toBeTruthy();
    expect(screen.queryByText("Ask AI")).toBeNull();
    expect(screen.getByRole("option", { name: /Video/i })).toBeTruthy();

    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    const scrollSpy = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollSpy;
    try {
      await act(async () => {
        fireEvent.keyDown(editorInstance!.view.dom, { key: "ArrowDown" });
      });
      expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" });
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }

    await act(async () => {
      fireEvent.keyDown(editorInstance!.view.dom, { key: "Escape" });
    });

    // Collapsed cursor Ctrl+J triggers slash mode Inline AI
    await act(async () => {
      editorInstance!.chain().focus(1).run();
      fireEvent.keyDown(editorInstance!.view.dom, { key: "j", ctrlKey: true });
    });
    expect(onTriggerInlineAi).toHaveBeenCalledWith({
      selectionText: "",
      range: { from: 1, to: 1 },
      mode: "slash",
    });

    // Non-empty selection Ctrl+J triggers selection mode Inline AI
    await act(async () => {
      editorInstance!.chain().focus().setTextSelection({ from: 1, to: 6 }).run();
      fireEvent.keyDown(editorInstance!.view.dom, { key: "j", ctrlKey: true });
    });
    expect(onTriggerInlineAi).toHaveBeenLastCalledWith({
      selectionText: "Hello",
      range: { from: 1, to: 6 },
      mode: "selection",
    });
  });

  it("test_pointer_drag_handle_moves_block_with_indicator_and_short_click_opens_menu", async () => {
    const onContentChange = vi.fn();
    let editorInstance: Editor | null = null;

    render(
      <NotionEditor
        notePath="notes/pointer-dnd.md"
        initialRaw={"First block\n\nSecond block\n"}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    const firstEl = (await screen.findByText("First block")).closest("p")!;
    const secondEl = screen.getByText("Second block").closest("p")!;

    vi.spyOn(firstEl, "getBoundingClientRect").mockReturnValue({
      top: 20,
      bottom: 60,
      left: 56,
      right: 600,
      width: 544,
      height: 40,
      x: 56,
      y: 20,
      toJSON: () => ({}),
    });
    vi.spyOn(secondEl, "getBoundingClientRect").mockReturnValue({
      top: 72,
      bottom: 112,
      left: 56,
      right: 600,
      width: 544,
      height: 40,
      x: 56,
      y: 72,
      toJSON: () => ({}),
    });

    await act(async () => {
      fireEvent.mouseMove(firstEl);
    });

    const dragHandle = await screen.findByRole("button", {
      name: /Block actions and drag handle/i,
    });

    // Short click (< 4px) opens Block actions menu without reordering
    await act(async () => {
      fireEvent.pointerDown(dragHandle, { button: 0, clientX: 20, clientY: 30 });
      fireEvent.pointerUp(window, { clientX: 21, clientY: 31 });
    });
    expect(await screen.findByRole("menu", { name: "Block actions menu" })).toBeTruthy();

    // Close menu via outside mousedown
    await act(async () => {
      fireEvent.mouseDown(document.body);
    });
    expect(screen.queryByRole("menu", { name: "Block actions menu" })).toBeNull();

    // Drag >= 4px past second block shows drop indicator; Escape cancels cleanly
    await act(async () => {
      fireEvent.pointerDown(dragHandle, { button: 0, clientX: 20, clientY: 30 });
      fireEvent.pointerMove(window, { clientX: 20, clientY: 105 });
    });
    expect(screen.getByTestId("block-drop-indicator")).toBeTruthy();
    expect(firstEl.classList.contains("mynotion-block-dragging")).toBe(true);

    await act(async () => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(screen.queryByTestId("block-drop-indicator")).toBeNull();
    expect(firstEl.classList.contains("mynotion-block-dragging")).toBe(false);
    expect(onContentChange).not.toHaveBeenCalled();

    // Second drag + pointerUp reorders blocks in a single undo step
    await act(async () => {
      fireEvent.pointerDown(dragHandle, { button: 0, clientX: 20, clientY: 30 });
      fireEvent.pointerMove(window, { clientX: 20, clientY: 105 });
      fireEvent.pointerUp(window, { clientX: 20, clientY: 105 });
    });

    const textsAfterDrop = ((editorInstance!.getJSON() as JSONContent).content ?? []).map((n) =>
      (n.content ?? []).map((c) => c.text ?? "").join(""),
    );
    expect(textsAfterDrop).toEqual(["Second block", "First block"]);

    await act(async () => {
      editorInstance!.commands.undo();
    });
    const textsAfterUndo = ((editorInstance!.getJSON() as JSONContent).content ?? []).map((n) =>
      (n.content ?? []).map((c) => c.text ?? "").join(""),
    );
    expect(textsAfterUndo).toEqual(["First block", "Second block"]);
  });

  it("test_alt_arrow_moves_block_and_video_node_renders_safely", async () => {
    let editorInstance: Editor | null = null;
    const initialRaw = [
      "Alpha block",
      "",
      "Beta block",
      "",
      '<video src="assets/demo.mp4" controls></video>',
      "",
      '<video src="javascript:alert(1)" controls></video>',
      "",
    ].join("\n");

    const { container } = render(
      <NotionEditor
        notePath="notes/video-move.md"
        initialRaw={initialRaw}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    const videos = container.querySelectorAll("video");
    expect(videos).toHaveLength(1);
    expect(videos[0].getAttribute("src")).toBe("notes/assets/demo.mp4");
    expect(screen.getByText("Blocked unsafe video source")).toBeTruthy();

    // Place caret inside first paragraph ("Alpha block") after "Al"
    await act(async () => {
      editorInstance!.chain().focus(3).run();
      fireEvent.keyDown(editorInstance!.view.dom, {
        key: "ArrowDown",
        altKey: true,
      });
    });

    const textsAfterDown = ((editorInstance!.getJSON() as JSONContent).content ?? [])
      .slice(0, 2)
      .map((n) => (n.content ?? []).map((c) => c.text ?? "").join(""));
    expect(textsAfterDown).toEqual(["Beta block", "Alpha block"]);

    // Caret remains inside moved "Alpha block" so Alt+ArrowUp swaps it right back
    await act(async () => {
      fireEvent.keyDown(editorInstance!.view.dom, {
        key: "ArrowUp",
        altKey: true,
      });
    });

    const textsAfterUp = ((editorInstance!.getJSON() as JSONContent).content ?? [])
      .slice(0, 2)
      .map((n) => (n.content ?? []).map((c) => c.text ?? "").join(""));
    expect(textsAfterUp).toEqual(["Alpha block", "Beta block"]);
  });

  it("test_insert_video_modal_validates_urls_and_imports_local_videos", async () => {
    const onContentChange = vi.fn();
    let editorInstance: Editor | null = null;

    const { container } = render(
      <NotionEditor
        notePath="notes/media.md"
        initialRaw=""
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    // Open /video modal and reject unsafe schemes
    await act(async () => {
      editorInstance!.chain().focus().insertContent("/video").run();
    });
    const videoOption = await screen.findByRole("option", { name: /^Video/i });
    await act(async () => {
      fireEvent.click(videoOption);
    });

    const urlInput = await screen.findByLabelText("Video URL or relative path");
    for (const badUrl of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:video/mp4;base64,AAAA",
    ]) {
      await act(async () => {
        fireEvent.change(urlInput, { target: { value: badUrl } });
        fireEvent.submit(urlInput.closest("form")!);
      });
      expect(screen.getByRole("alert").textContent).toContain("Only https://");
    }

    // Disallowed upload file extension in fallback mode
    const badFile = new File(["MZ"], "payload.exe", {
      type: "application/x-msdownload",
    });
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [badFile] } });
    });
    expect(screen.getByRole("alert").textContent).toContain("Unsupported video type");

    // Valid relative video URL inserts <video> and serializes cleanly
    await act(async () => {
      fireEvent.change(urlInput, { target: { value: "../assets/demo.mp4" } });
      fireEvent.submit(urlInput.closest("form")!);
    });
    const serialized = onContentChange.mock.calls.at(-1)?.[0] as string;
    expect(serialized).toContain('<video src="../assets/demo.mp4" controls></video>');

    // In Tauri runtime, Choose Local Video... calls pickMediaFile + importVaultAssetFromPath
    const originalInternals = (window as unknown as Record<string, unknown>)
      .__TAURI_INTERNALS__;
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const pickSpy = vi
      .spyOn(tauriApi, "pickMediaFile")
      .mockResolvedValue("C:\\Videos\\capture.mp4");
    const importSpy = vi
      .spyOn(tauriApi, "importVaultAssetFromPath")
      .mockResolvedValue({
        asset_rel_path: "assets/capture-123.mp4",
        markdown_rel_path: "../assets/capture-123.mp4",
      });

    try {
      await act(async () => {
        editorInstance!
          .chain()
          .focus("end")
          .insertContent({ type: "paragraph", content: [{ type: "text", text: "/video" }] })
          .run();
      });
      const videoOpt2 = await screen.findByRole("option", { name: /^Video/i });
      await act(async () => {
        fireEvent.click(videoOpt2);
      });
      await act(async () => {
        fireEvent.click(
          await screen.findByRole("button", { name: /Choose Local Video/i }),
        );
      });
      expect(pickSpy).toHaveBeenCalledWith("video");
      expect(importSpy).toHaveBeenCalledWith(
        "notes/media.md",
        "C:\\Videos\\capture.mp4",
      );
      const latestRaw = onContentChange.mock.calls.at(-1)?.[0] as string;
      expect(latestRaw).toContain(
        '<video src="../assets/capture-123.mp4" controls></video>',
      );
    } finally {
      if (originalInternals === undefined) {
        delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      } else {
        (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ =
          originalInternals;
      }
    }
  });

  it("test_wikilink_suggest_scrolls_selected_option_on_arrow_navigation", async () => {
    let editorInstance: Editor | null = null;
    render(
      <NotionEditor
        notePath="home.md"
        initialRaw=""
        notesCatalog={[
          { relPath: "a.md", title: "Alpha Page" },
          { relPath: "b.md", title: "Beta Page" },
          { relPath: "c.md", title: "Gamma Page" },
        ]}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    await act(async () => {
      editorInstance!.chain().focus().insertContent("[[").run();
    });
    expect(
      await screen.findByRole("listbox", { name: "Wikilink suggestions" }),
    ).toBeTruthy();

    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    const scrollSpy = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollSpy;
    try {
      await act(async () => {
        fireEvent.keyDown(editorInstance!.view.dom, { key: "ArrowDown" });
      });
      expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" });
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("test_pointer_drag_blur_and_stale_doc_abort_cleanly", async () => {
    const onContentChange = vi.fn();
    let editorInstance: Editor | null = null;

    const { rerender } = render(
      <NotionEditor
        notePath="notes/blur-dnd.md"
        initialRaw={"First block\n\nSecond block\n"}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    const firstEl = (await screen.findByText("First block")).closest("p")!;
    const secondEl = screen.getByText("Second block").closest("p")!;

    vi.spyOn(firstEl, "getBoundingClientRect").mockReturnValue({
      top: 20,
      bottom: 60,
      left: 56,
      right: 600,
      width: 544,
      height: 40,
      x: 56,
      y: 20,
      toJSON: () => ({}),
    });
    vi.spyOn(secondEl, "getBoundingClientRect").mockReturnValue({
      top: 72,
      bottom: 112,
      left: 56,
      right: 600,
      width: 544,
      height: 40,
      x: 56,
      y: 72,
      toJSON: () => ({}),
    });

    await act(async () => {
      fireEvent.mouseMove(firstEl);
    });
    const dragHandle = await screen.findByRole("button", {
      name: /Block actions and drag handle/i,
    });

    // Window blur mid-drag cancels cleanly and clears indicator + opacity class
    await act(async () => {
      fireEvent.pointerDown(dragHandle, { button: 0, clientX: 20, clientY: 30 });
      fireEvent.pointerMove(window, { clientX: 20, clientY: 105 });
    });
    expect(screen.getByTestId("block-drop-indicator")).toBeTruthy();
    expect(firstEl.classList.contains("mynotion-block-dragging")).toBe(true);

    await act(async () => {
      fireEvent.blur(window);
    });
    expect(screen.queryByTestId("block-drop-indicator")).toBeNull();
    expect(firstEl.classList.contains("mynotion-block-dragging")).toBe(false);
    expect(onContentChange).not.toHaveBeenCalled();

    // External document replacement mid-drag prevents stale pointerUp move
    await act(async () => {
      fireEvent.pointerDown(dragHandle, { button: 0, clientX: 20, clientY: 30 });
      fireEvent.pointerMove(window, { clientX: 20, clientY: 105 });
    });

    rerender(
      <NotionEditor
        notePath="notes/blur-dnd.md"
        initialRaw={"Replaced First\n\nReplaced Second\n"}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await act(async () => {
      fireEvent.pointerUp(window, { clientX: 20, clientY: 105 });
    });

    const texts = ((editorInstance!.getJSON() as JSONContent).content ?? []).map((n) =>
      (n.content ?? []).map((c) => c.text ?? "").join(""),
    );
    expect(texts).toEqual(["Replaced First", "Replaced Second"]);
    expect(onContentChange).not.toHaveBeenCalled();
  });

  it("test_alt_arrow_handles_multi_block_selection_and_container_blocks", async () => {
    let editorInstance: Editor | null = null;
    const initialRaw = [
      "- Bullet one",
      "- Bullet two",
      "",
      "Tail paragraph",
      "",
    ].join("\n");

    render(
      <NotionEditor
        notePath="notes/multi-move.md"
        initialRaw={initialRaw}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    // Multi-block selection spanning from inside the bulletList into the trailing paragraph
    const docSize = editorInstance!.state.doc.content.size;
    await act(async () => {
      editorInstance!
        .chain()
        .focus()
        .setTextSelection({ from: 3, to: docSize - 2 })
        .run();
      fireEvent.keyDown(editorInstance!.view.dom, {
        key: "ArrowDown",
        altKey: true,
      });
    });

    const topTypesAfterDown = (
      (editorInstance!.getJSON() as JSONContent).content ?? []
    ).map((n) => n.type);
    expect(topTypesAfterDown).toEqual(["paragraph", "bulletList"]);

    await act(async () => {
      fireEvent.keyDown(editorInstance!.view.dom, {
        key: "ArrowUp",
        altKey: true,
      });
    });

    const topTypesAfterUp = (
      (editorInstance!.getJSON() as JSONContent).content ?? []
    ).map((n) => n.type);
    expect(topTypesAfterUp).toEqual(["bulletList", "paragraph"]);
  });

  it("test_ctrl_j_on_node_selection_uses_slash_mode_and_ignores_dialog_inputs", async () => {
    const onTriggerInlineAi = vi.fn();
    let editorInstance: Editor | null = null;

    render(
      <NotionEditor
        notePath="notes/ctrl-j-node.md"
        initialRaw={'<video src="assets/demo.mp4" controls></video>\n'}
        onContentChange={vi.fn()}
        onTriggerInlineAi={onTriggerInlineAi}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    // NodeSelection on VideoNode must trigger slash (insert) mode, not selection replacement
    await act(async () => {
      editorInstance!.commands.setNodeSelection(0);
      fireEvent.keyDown(editorInstance!.view.dom, { key: "j", ctrlKey: true });
    });

    expect(onTriggerInlineAi).toHaveBeenCalledTimes(1);
    expect(onTriggerInlineAi).toHaveBeenLastCalledWith({
      selectionText: "",
      range: { from: 0, to: 0 },
      mode: "slash",
    });

    onTriggerInlineAi.mockClear();

    // Open Insert Video modal, verify URL input is focused and Escape clears draft & ignores Ctrl+J
    await act(async () => {
      editorInstance!
        .chain()
        .focus("end")
        .insertContent({ type: "paragraph", content: [{ type: "text", text: "/video" }] })
        .run();
    });
    const videoOpt = await screen.findByRole("option", { name: /^Video/i });
    await act(async () => {
      fireEvent.click(videoOpt);
    });

    const urlInput = (await screen.findByLabelText(
      "Video URL or relative path",
    )) as HTMLInputElement;
    await waitFor(() => {
      expect(document.activeElement).toBe(urlInput);
    });

    await act(async () => {
      fireEvent.change(urlInput, { target: { value: "https://example.com/a.mp4" } });
      fireEvent.keyDown(urlInput, { key: "j", ctrlKey: true });
    });
    expect(onTriggerInlineAi).not.toHaveBeenCalled();

    // Escape closes modal and clears draft when reopened
    await act(async () => {
      fireEvent.keyDown(urlInput, { key: "Escape" });
    });
    expect(screen.queryByRole("dialog", { name: "Insert Video" })).toBeNull();

    await act(async () => {
      editorInstance!
        .chain()
        .focus("end")
        .insertContent({ type: "paragraph", content: [{ type: "text", text: "/video" }] })
        .run();
    });
    const videoOptAgain = await screen.findByRole("option", { name: /^Video/i });
    await act(async () => {
      fireEvent.click(videoOptAgain);
    });
    expect(
      ((await screen.findByLabelText("Video URL or relative path")) as HTMLInputElement)
        .value,
    ).toBe("");
  });

  it("test_inplace_tab_rename_preserves_cursor_selection_and_undo_history", async () => {
    const onContentChange = vi.fn();
    let editorInstance: Editor | null = null;

    const { rerender } = render(
      <NotionEditor
        tabId="tab-untitled"
        notePath="Untitled.md"
        initialRaw={"---\ntitle: Untitled\n---\n\nInitial line\n"}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    await act(async () => {
      editorInstance!.chain().focus("end").insertContent(" typed").run();
      editorInstance!.chain().focus().setTextSelection({ from: 4, to: 9 }).run();
    });

    expect(onContentChange).toHaveBeenCalledWith(
      "---\ntitle: Untitled\n---\n\nInitial line typed\n",
    );
    onContentChange.mockClear();

    const docBefore = editorInstance!.state.doc;
    expect(editorInstance!.state.selection.from).toBe(4);
    expect(editorInstance!.state.selection.to).toBe(9);

    // Same tabId resolves Untitled.md -> Renamed.md with matching body: preserve doc, cursor/selection, and undo stack
    rerender(
      <NotionEditor
        tabId="tab-untitled"
        notePath="Renamed.md"
        initialRaw={"---\ntitle: Renamed\n---\n\nInitial line typed\n"}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    expect(editorInstance!.state.doc).toBe(docBefore);
    expect(editorInstance!.state.selection.from).toBe(4);
    expect(editorInstance!.state.selection.to).toBe(9);
    expect(onContentChange).not.toHaveBeenCalled();

    // Undo history must still work and revert " typed" while serializing with updated frontmatter
    await act(async () => {
      editorInstance!.commands.undo();
    });
    expect(editorInstance!.state.doc.textContent).toBe("Initial line");
    expect(onContentChange).toHaveBeenLastCalledWith(
      "---\ntitle: Renamed\n---\n\nInitial line\n",
    );

    // Same tabId moving into a folder with rewritten body preserves prior undo history and clamps selection
    onContentChange.mockClear();
    await act(async () => {
      editorInstance!.chain().focus("end").insertContent(" extra").run();
      editorInstance!.chain().focus().setTextSelection({ from: 3, to: 8 }).run();
    });
    rerender(
      <NotionEditor
        tabId="tab-untitled"
        notePath="Folder/Renamed.md"
        initialRaw={"---\ntitle: Renamed\n---\n\nInitial line extra\n\n![Img](../assets/pic.png)\n"}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );
    expect(editorInstance!.state.selection.from).toBe(3);
    expect(editorInstance!.state.selection.to).toBe(8);

    // Switching to a different tabId must reset EditorState & undo history
    onContentChange.mockClear();
    rerender(
      <NotionEditor
        tabId="tab-other"
        notePath="Other.md"
        initialRaw={"---\ntitle: Other\n---\n\nOther body\n"}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );
    await waitFor(() => {
      expect(editorInstance!.state.doc.textContent).toBe("Other body");
    });
    await act(async () => {
      editorInstance!.commands.undo();
    });
    expect(editorInstance!.state.doc.textContent).toBe("Other body");
    expect(onContentChange).not.toHaveBeenCalled();
  });

  it("test_ai_diff_decoration_renders_red_del_green_add_without_mutating_doc_and_auto_clears_on_manual_edit", async () => {
    const onContentChange = vi.fn();
    const onAiDiffInvalidated = vi.fn();
    let editorInstance: Editor | null = null;

    const { container } = render(
      <NotionEditor
        notePath="notes/diff-preview.md"
        initialRaw={"The quick brown fox jumps over the lazy dog.\n"}
        onContentChange={onContentChange}
        onAiDiffInvalidated={onAiDiffInvalidated}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    const originalText = editorInstance!.getText();
    const target = resolveEditTargetRange(
      editorInstance!,
      {
        selectionText: originalText,
        range: { from: 1, to: 1 + originalText.length },
        mode: "selection",
      },
      "selection",
    );
    const diff = computeInNoteDiffHunks(
      editorInstance!,
      target,
      "The fast red fox jumps over the sleepy <img src=x onerror=alert(1)> dog.",
    );
    expect(diff.hunks.length).toBeGreaterThanOrEqual(2);

    const onAcceptHunk = vi.fn();
    const onRejectHunk = vi.fn();

    await act(async () => {
      setAiDiffDecorations(editorInstance!, diff.hunks, {
        onAcceptHunk,
        onRejectHunk,
      });
    });

    // Zero doc mutation during preview
    expect(editorInstance!.getText()).toBe(originalText);
    expect(onContentChange).not.toHaveBeenCalled();
    expect(onAiDiffInvalidated).not.toHaveBeenCalled();

    // Red deletions and green additions render in DOM safely without XSS HTML parsing
    const delEls = container.querySelectorAll(".mn-ai-diff-del");
    const addEls = container.querySelectorAll(".mn-ai-diff-add");
    expect(delEls.length).toBeGreaterThan(0);
    expect(addEls.length).toBeGreaterThan(0);
    expect(container.querySelector("img[src='x']")).toBeNull();

    // Per-hunk accept/reject buttons exist, prevent mousedown hijack, and trigger callbacks
    const acceptBtns = screen.getAllByRole("button", { name: /采纳/i });
    const rejectBtns = screen.getAllByRole("button", { name: /拒绝/i });
    expect(acceptBtns.length).toBe(diff.hunks.length);
    expect(rejectBtns.length).toBe(diff.hunks.length);

    await act(async () => {
      fireEvent.mouseDown(acceptBtns[0]);
      fireEvent.click(acceptBtns[0]);
      fireEvent.click(rejectBtns[1]);
    });
    expect(onAcceptHunk).toHaveBeenCalledWith(diff.hunks[0].id);
    expect(onRejectHunk).toHaveBeenCalledWith(diff.hunks[1].id);

    // Committing via applyInNoteDiffHunksToEditor clears decorations WITHOUT firing onAiDiffInvalidated
    await act(async () => {
      applyInNoteDiffHunksToEditor(editorInstance!, diff.hunks, {
        applyPendingAsAccepted: true,
      });
    });
    expect(container.querySelectorAll(".mn-ai-diff-del").length).toBe(0);
    expect(container.querySelectorAll(".mn-ai-diff-add").length).toBe(0);
    expect(onAiDiffInvalidated).not.toHaveBeenCalled();

    // Single undo reverts cleanly
    await act(async () => {
      editorInstance!.commands.undo();
    });
    expect(editorInstance!.getText()).toBe(originalText);

    // Re-apply diff decorations and simulate manual typing -> auto-clears & invokes onAiDiffInvalidated
    const target2 = resolveEditTargetRange(
      editorInstance!,
      {
        selectionText: originalText,
        range: { from: 1, to: 1 + originalText.length },
        mode: "selection",
      },
      "selection",
    );
    const diff2 = computeInNoteDiffHunks(
      editorInstance!,
      target2,
      "The agile brown fox jumps over the lazy dog.",
    );
    await act(async () => {
      setAiDiffDecorations(editorInstance!, diff2.hunks);
    });
    expect(container.querySelectorAll(".mn-ai-diff-del").length).toBeGreaterThan(0);

    await act(async () => {
      editorInstance!.chain().focus("end").insertContent(" Edited").run();
    });

    expect(onAiDiffInvalidated).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll(".mn-ai-diff-del").length).toBe(0);
    expect(container.querySelectorAll(".mn-ai-diff-add").length).toBe(0);

    // Clearing when empty is safe no-op
    await act(async () => {
      clearAiDiffDecorations(editorInstance!);
    });

    // Block-level diff renders .mn-ai-diff-del-block & .mn-ai-diff-add-block and hides rejected hunks
    const wholeTarget = resolveEditTargetRange(
      editorInstance!,
      { selectionText: "", range: { from: 1, to: 1 }, mode: "slash" },
      "whole_note",
    );
    const blockDiff = computeInNoteDiffHunks(
      editorInstance!,
      wholeTarget,
      "## Rewritten Heading\n\n- Bullet preview item",
    );
    await act(async () => {
      setAiDiffDecorations(editorInstance!, blockDiff.hunks, {
        onAcceptHunk,
        onRejectHunk,
      });
    });
    expect(container.querySelectorAll(".mn-ai-diff-del-block").length).toBe(1);
    expect(container.querySelectorAll(".mn-ai-diff-add-block").length).toBe(1);
    expect(container.querySelector(".mn-ai-diff-preview-heading")?.textContent).toBe(
      "Rewritten Heading",
    );

    await act(async () => {
      setAiDiffDecorations(
        editorInstance!,
        blockDiff.hunks.map((h) => ({ ...h, status: "rejected" as const })),
      );
    });
    expect(container.querySelectorAll(".mn-ai-diff-del-block").length).toBe(0);
    expect(container.querySelectorAll(".mn-ai-diff-add-block").length).toBe(0);
  });

  it("test_ai_anchor_highlight_applies_and_clears_node_decoration", async () => {
    let editorInstance: Editor | null = null;

    const { container, unmount } = render(
      <NotionEditor
        notePath="notes/anchor-flash.md"
        initialRaw={"# Heading One\n\nParagraph two target.\n\nParagraph three.\n"}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    const blocks = indexEditorBlocks(editorInstance!);
    const targetBlock = blocks[1];
    expect(targetBlock.id).toBe("P2");

    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    const originalMatchMedia = window.matchMedia;
    const scrollSpy = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollSpy;
    vi.useFakeTimers();

    try {
      await act(async () => {
        flashEditorBlockAnchor(editorInstance!, targetBlock, 1200);
      });

      const highlighted = container.querySelectorAll(".mn-ai-anchor-highlight");
      expect(highlighted.length).toBe(1);
      expect(highlighted[0].textContent).toContain("Paragraph two target.");
      expect(scrollSpy).toHaveBeenCalledWith({
        behavior: "smooth",
        block: "center",
      });

      // Auto-clear after durationMs
      await act(async () => {
        vi.advanceTimersByTime(1250);
      });
      expect(container.querySelectorAll(".mn-ai-anchor-highlight").length).toBe(0);

      // Reduced motion switches scrollIntoView to instant and manual clear cancels timer
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("prefers-reduced-motion"),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })) as unknown as typeof window.matchMedia;

      scrollSpy.mockClear();
      await act(async () => {
        flashEditorBlockAnchor(editorInstance!, targetBlock, 2600);
      });
      expect(scrollSpy).toHaveBeenCalledWith({
        behavior: "instant",
        block: "center",
      });
      expect(container.querySelectorAll(".mn-ai-anchor-highlight").length).toBe(1);

      await act(async () => {
        clearEditorBlockAnchor(editorInstance!);
      });
      expect(container.querySelectorAll(".mn-ai-anchor-highlight").length).toBe(0);

      // Re-flash and unmount before timeout to verify zero post-destroy errors
      await act(async () => {
        flashEditorBlockAnchor(editorInstance!, targetBlock, 2600);
      });
      unmount();
      await act(async () => {
        vi.advanceTimersByTime(3000);
      });
    } finally {
      vi.useRealTimers();
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
      window.matchMedia = originalMatchMedia;
    }
  });

  it("test_ai_diff_note_switch_invalidated_nonce_and_phrasing_dom", async () => {
    const onAiDiffInvalidated = vi.fn();
    let editorInstance: Editor | null = null;

    const { container, rerender } = render(
      <NotionEditor
        tabId="tab-a"
        notePath="notes/a.md"
        initialRaw={"Keep **formatted** phrase here.\n"}
        onContentChange={vi.fn()}
        onAiDiffInvalidated={onAiDiffInvalidated}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    // Multi-line slice diff anchored inside paragraph must only nest phrasing tags inside <span>
    const sliceTarget = resolveEditTargetRange(
      editorInstance!,
      { selectionText: "", range: { from: 6, to: 15 }, mode: "selection" },
      "selection",
    );
    const sliceDiff = computeInNoteDiffHunks(
      editorInstance!,
      sliceTarget,
      "## Nested Preview\nLine one\n```\ncode()\n```",
    );

    await act(async () => {
      setAiDiffDecorations(editorInstance!, sliceDiff.hunks);
    });
    expect(container.querySelector(".mn-ai-diff-add-block")).not.toBeNull();
    expect(container.querySelector("span div, span pre")).toBeNull();

    // (a) Manual edit invalidates diff -> invalidatedNonce becomes 1 and fires callback once
    await act(async () => {
      editorInstance!.chain().focus("end").insertContent(" manual").run();
    });
    expect(onAiDiffInvalidated).toHaveBeenCalledTimes(1);
    onAiDiffInvalidated.mockClear();

    // Switching to Note B when NO diff is active must NOT fire onAiDiffInvalidated on nonce reset (1 -> 0)
    rerender(
      <NotionEditor
        tabId="tab-b"
        notePath="notes/b.md"
        initialRaw={"Second note body text.\n"}
        onContentChange={vi.fn()}
        onAiDiffInvalidated={onAiDiffInvalidated}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );
    await waitFor(() => {
      expect(editorInstance!.getText()).toContain("Second note body text.");
    });
    expect(onAiDiffInvalidated).not.toHaveBeenCalled();

    // (b) Switching to Note C while a diff IS active clears decorations and notifies once
    const targetB = resolveEditTargetRange(
      editorInstance!,
      { selectionText: "Second note body text.", range: { from: 1, to: 23 }, mode: "selection" },
      "selection",
    );
    const diffB = computeInNoteDiffHunks(
      editorInstance!,
      targetB,
      "Updated second note body text.",
    );
    await act(async () => {
      setAiDiffDecorations(editorInstance!, diffB.hunks);
    });
    expect(container.querySelectorAll(".mn-ai-diff-add").length).toBeGreaterThan(0);

    rerender(
      <NotionEditor
        tabId="tab-c"
        notePath="notes/c.md"
        initialRaw={"Third note body.\n"}
        onContentChange={vi.fn()}
        onAiDiffInvalidated={onAiDiffInvalidated}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );
    await waitFor(() => {
      expect(editorInstance!.getText()).toContain("Third note body.");
    });
    expect(onAiDiffInvalidated).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll(".mn-ai-diff-del").length).toBe(0);
    expect(container.querySelectorAll(".mn-ai-diff-add").length).toBe(0);
  });

  it("test_custom_in_note_ai_shortcut_updates_mounted_editor_and_bubble_menu_immediately", async () => {
    const onTriggerInlineAi = vi.fn();
    let editorInstance: Editor | null = null;

    render(
      <NotionEditor
        notePath="notes/custom-shortcut.md"
        initialRaw={"Dynamic shortcut text\n"}
        onContentChange={vi.fn()}
        onTriggerInlineAi={onTriggerInlineAi}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    // Update shortcut in store while editor is already mounted (no remount)
    await act(async () => {
      await useEditorStore.getState().setInNoteAiShortcut("Alt+J");
    });

    // Old Ctrl+J must no longer trigger In-Note AI
    await act(async () => {
      editorInstance!.chain().focus().setTextSelection({ from: 1, to: 8 }).run();
      fireEvent.keyDown(editorInstance!.view.dom, {
        key: "j",
        code: "KeyJ",
        ctrlKey: true,
      });
    });
    expect(onTriggerInlineAi).not.toHaveBeenCalled();

    // New Alt+J (even with macOS Option+J glyph) triggers In-Note AI immediately
    await act(async () => {
      fireEvent.keyDown(editorInstance!.view.dom, {
        key: "∆",
        code: "KeyJ",
        altKey: true,
      });
    });
    expect(onTriggerInlineAi).toHaveBeenCalledTimes(1);
    expect(onTriggerInlineAi).toHaveBeenCalledWith({
      selectionText: "Dynamic",
      range: { from: 1, to: 8 },
      mode: "selection",
    });

    // BubbleMenuBar displays dynamic Ask AI (Alt+J) tooltip
    const askAiBtn = await screen.findByRole(
      "button",
      { name: /Ask AI/i },
      { timeout: 1500 },
    );
    expect(askAiBtn.getAttribute("title")).toBe("Ask AI (Alt+J)");
  });

  it("test_media_node_margins_and_gutter_vertical_alignment_parity", async () => {
    let editorInstance: Editor | null = null;
    const initialRaw = [
      "Body paragraph",
      "",
      "![Hero](assets/hero.png)",
      "",
      '<video src="assets/clip.mp4" controls></video>',
      "",
    ].join("\n");

    const { container } = render(
      <NotionEditor
        notePath="notes/gutter-align.md"
        initialRaw={initialRaw}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
      expect(container.querySelector('[data-type="image"]')).not.toBeNull();
      expect(container.querySelector('[data-type="video"]')).not.toBeNull();
    });

    const imageWrapper = container.querySelector(
      '[data-type="image"]',
    ) as HTMLElement;
    const videoWrapper = container.querySelector(
      '[data-type="video"]',
    ) as HTMLElement;

    // Media NodeViewWrapper must not add extra my-3 top margin skew
    expect(imageWrapper.className).not.toMatch(/\bmy-3\b/);
    expect(videoWrapper.className).not.toMatch(/\bmy-3\b/);

    const editorRoot = container.querySelector(
      ".mynotion-editor-root",
    ) as HTMLElement;
    const proseMirrorDom = editorInstance!.view.dom;
    const paraEl = screen.getByText("Body paragraph").closest("p") as HTMLElement;
    const imageRendererEl = imageWrapper.parentElement as HTMLElement;
    const videoRendererEl = videoWrapper.parentElement as HTMLElement;

    // Match production editorial prose metrics (.mynotion-prose .ProseMirror -> ~27px line-height)
    proseMirrorDom.style.fontSize = "15.2px";
    proseMirrorDom.style.lineHeight = "27px";
    paraEl.style.fontSize = "15.2px";
    paraEl.style.lineHeight = "27px";

    // Simulate identical visual top (100px) even if outer .react-renderer differs
    vi.spyOn(editorRoot, "getBoundingClientRect").mockReturnValue(
      new DOMRect(60, 0, 720, 600),
    );
    vi.spyOn(paraEl, "getBoundingClientRect").mockReturnValue(
      new DOMRect(60, 100, 640, 27),
    );
    vi.spyOn(imageRendererEl, "getBoundingClientRect").mockReturnValue(
      new DOMRect(60, 88, 640, 224),
    );
    vi.spyOn(imageWrapper, "getBoundingClientRect").mockReturnValue(
      new DOMRect(60, 100, 640, 200),
    );
    vi.spyOn(videoRendererEl, "getBoundingClientRect").mockReturnValue(
      new DOMRect(60, 88, 640, 324),
    );
    vi.spyOn(videoWrapper, "getBoundingClientRect").mockReturnValue(
      new DOMRect(60, 100, 640, 300),
    );

    const paraNode = editorInstance!.state.doc.child(0);
    const imageNode = editorInstance!.state.doc.child(1);
    const videoNode = editorInstance!.state.doc.child(2);

    const paraPos = computeBlockGutterPosition(
      editorRoot,
      paraEl,
      paraNode,
      proseMirrorDom,
    );
    const imagePos = computeBlockGutterPosition(
      editorRoot,
      imageRendererEl,
      imageNode,
      proseMirrorDom,
    );
    const videoPos = computeBlockGutterPosition(
      editorRoot,
      videoRendererEl,
      videoNode,
      proseMirrorDom,
    );

    expect(paraPos.top).toBe(102);
    expect(Math.abs(imagePos.top - paraPos.top)).toBeLessThanOrEqual(1);
    expect(Math.abs(videoPos.top - paraPos.top)).toBeLessThanOrEqual(1);
    expect(imagePos.top).toBe(102);
    expect(videoPos.top).toBe(102);
    expect(imagePos.left).toBe(paraPos.left);
    expect(videoPos.left).toBe(paraPos.left);
  });

  it("test_drag_handle_tracks_enter_and_block_delete_immediately_without_mousemove", async () => {
    let editorInstance: Editor | null = null;
    const { container } = render(
      <NotionEditor
        notePath="notes/zero-lag-gutter.md"
        initialRaw={"First line\n"}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    // Unfocused initial render keeps gutter hidden
    expect(screen.queryByRole("button", { name: "Add block below" })).toBeNull();

    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.classList.contains("mynotion-editor-root")) {
          return new DOMRect(60, 0, 720, 600);
        }
        if (
          this.tagName === "P" &&
          this.parentElement?.classList.contains("ProseMirror")
        ) {
          const text = this.textContent ?? "";
          if (text === "Surviving block") {
            return new DOMRect(60, 140, 640, 27);
          }
          const idx = Array.from(this.parentElement.children).indexOf(this);
          return new DOMRect(60, 20 + idx * 44, 640, 27);
        }
        return new DOMRect(0, 0, 0, 0);
      },
    );

    // Focus editor & press Enter at end of first paragraph WITHOUT any mousemove
    await act(async () => {
      editorInstance!.view.focus();
      fireEvent.focus(editorInstance!.view.dom);
      const endOfFirst = editorInstance!.state.doc.content.size - 1;
      editorInstance!.view.dispatch(
        editorInstance!.state.tr.setSelection(
          TextSelection.create(editorInstance!.state.doc, endOfFirst),
        ),
      );
      fireEvent.keyDown(editorInstance!.view.dom, { key: "Enter" });
    });

    // Synchronously updated to 2nd paragraph (top: 20 + 1 * 44 = 64px in jsdom 16px default font)
    const addBtn = screen.getByRole("button", { name: "Add block below" });
    const gutterEl = container.querySelector(
      ".mynotion-drag-handle-gutter",
    ) as HTMLElement;
    const editorRoot = container.querySelector(
      ".mynotion-editor-root",
    ) as HTMLElement;
    const secondParaEl = editorInstance!.view.dom.children.item(1) as HTMLElement;
    const expectedSecondPos = computeBlockGutterPosition(
      editorRoot,
      secondParaEl,
      editorInstance!.state.doc.child(1),
      editorInstance!.view.dom,
    );
    expect(addBtn).toBeTruthy();
    expect(gutterEl.style.top).toBe(`${expectedSecondPos.top}px`);
    expect(expectedSecondPos.top).toBeGreaterThanOrEqual(64);

    // Populate 2nd paragraph, hover 1st paragraph, then delete 1st paragraph -> gutter re-syncs immediately
    await act(async () => {
      editorInstance!.commands.insertContent("Surviving block");
    });

    const firstParaEl = editorInstance!.view.dom.children.item(0) as HTMLElement;
    const expectedFirstPos = computeBlockGutterPosition(
      editorRoot,
      firstParaEl,
      editorInstance!.state.doc.child(0),
      editorInstance!.view.dom,
    );
    await act(async () => {
      fireEvent.mouseMove(firstParaEl);
    });
    expect(gutterEl.style.top).toBe(`${expectedFirstPos.top}px`);

    await act(async () => {
      const firstNodeSize = editorInstance!.state.doc.child(0).nodeSize;
      editorInstance!.view.dispatch(
        editorInstance!.state.tr.delete(0, firstNodeSize),
      );
    });

    // Synchronously re-synced to surviving block (top: 140px), not stale at 1st block's rect
    const survivingEl = editorInstance!.view.dom.children.item(0) as HTMLElement;
    const expectedSurvivingPos = computeBlockGutterPosition(
      editorRoot,
      survivingEl,
      editorInstance!.state.doc.child(0),
      editorInstance!.view.dom,
    );
    expect(expectedSurvivingPos.top).toBeGreaterThanOrEqual(140);
    expect(gutterEl.style.top).toBe(`${expectedSurvivingPos.top}px`);
  });

  it("test_trailing_atom_nodes_support_enter_and_arrowdown_without_duplicating_mid_doc", async () => {
    const onContentChange = vi.fn();
    let editorInstance: Editor | null = null;

    // 1. Trailing image + Enter -> inserts paragraph AFTER image with TextSelection inside it
    const { unmount } = render(
      <NotionEditor
        notePath="notes/trailing-img.md"
        initialRaw={"![Tail Image](assets/tail.png)\n"}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    await act(async () => {
      editorInstance!.commands.setNodeSelection(0);
      fireEvent.keyDown(editorInstance!.view.dom, { key: "Enter" });
    });

    const afterImgEnter = (editorInstance!.getJSON().content ?? []).map(
      (n) => n.type,
    );
    expect(afterImgEnter).toEqual(["image", "paragraph"]);
    expect(editorInstance!.state.selection).toBeInstanceOf(TextSelection);
    expect(editorInstance!.state.selection.$from.index(0)).toBe(1);
    unmount();

    // 2. Trailing video + ArrowDown -> appends paragraph and moves cursor inside it
    editorInstance = null;
    const videoRender = render(
      <NotionEditor
        notePath="notes/trailing-video.md"
        initialRaw={'<video src="assets/clip.mp4" controls></video>\n'}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    await act(async () => {
      editorInstance!.commands.setNodeSelection(0);
      fireEvent.keyDown(editorInstance!.view.dom, { key: "ArrowDown" });
    });

    const afterVideoDown = (editorInstance!.getJSON().content ?? []).map(
      (n) => n.type,
    );
    expect(afterVideoDown).toEqual(["video", "paragraph"]);
    expect(editorInstance!.state.selection).toBeInstanceOf(TextSelection);
    expect(editorInstance!.state.selection.$from.index(0)).toBe(1);
    videoRender.unmount();

    // 3. Trailing horizontalRule + ArrowDown -> appends paragraph
    editorInstance = null;
    const hrRender = render(
      <NotionEditor
        notePath="notes/trailing-hr.md"
        initialRaw={"Intro\n\n---\n"}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    const hrPos = editorInstance!.state.doc.child(0).nodeSize;
    await act(async () => {
      editorInstance!.commands.setNodeSelection(hrPos);
      fireEvent.keyDown(editorInstance!.view.dom, { key: "ArrowDown" });
    });

    const afterHrDown = (editorInstance!.getJSON().content ?? []).map(
      (n) => n.type,
    );
    expect(afterHrDown).toEqual(["paragraph", "horizontalRule", "paragraph"]);
    expect(editorInstance!.state.selection).toBeInstanceOf(TextSelection);
    expect(editorInstance!.state.selection.$from.index(0)).toBe(2);
    hrRender.unmount();

    // 4. Non-trailing image + ArrowDown -> does NOT insert duplicate paragraph
    editorInstance = null;
    render(
      <NotionEditor
        notePath="notes/mid-img.md"
        initialRaw={"![Lead](assets/lead.png)\n\nFollowing text\n"}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    await act(async () => {
      editorInstance!.commands.setNodeSelection(0);
      fireEvent.keyDown(editorInstance!.view.dom, { key: "ArrowDown" });
    });

    const afterMidDown = (editorInstance!.getJSON().content ?? []).map(
      (n) => n.type,
    );
    expect(afterMidDown).toEqual(["image", "paragraph"]);
    expect(editorInstance!.state.doc.child(1).textContent).toBe("Following text");
  });

  it("test_media_caption_enter_inserts_or_focuses_paragraph_and_ignores_ime", async () => {
    const onContentChange = vi.fn();
    let editorInstance: Editor | null = null;

    // 1. Trailing image caption: IME Enter ignored, normal Enter inserts & focuses paragraph
    const imgRender = render(
      <NotionEditor
        notePath="notes/caption-img.md"
        initialRaw={"![Initial cap](assets/shot.png)\n"}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    const imgCaption = (await screen.findByLabelText(
      "Image caption",
    )) as HTMLInputElement;
    expect(editorInstance).not.toBeNull();

    await act(async () => {
      imgCaption.focus();
      fireEvent.keyDown(imgCaption, { key: "Enter", keyCode: 229 });
      fireEvent.keyDown(imgCaption, { key: "Enter", isComposing: true });
    });

    expect((editorInstance!.getJSON().content ?? []).map((n) => n.type)).toEqual([
      "image",
    ]);
    expect(onContentChange).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.keyDown(imgCaption, { key: "Enter" });
    });

    expect((editorInstance!.getJSON().content ?? []).map((n) => n.type)).toEqual([
      "image",
      "paragraph",
    ]);
    expect(editorInstance!.state.selection).toBeInstanceOf(TextSelection);
    expect(editorInstance!.state.selection.$from.index(0)).toBe(1);
    expect(document.activeElement).toBe(editorInstance!.view.dom);

    // Pressing Enter again when next paragraph already exists moves focus without duplicating
    onContentChange.mockClear();
    await act(async () => {
      imgCaption.focus();
      fireEvent.keyDown(imgCaption, { key: "Enter" });
    });
    expect((editorInstance!.getJSON().content ?? []).map((n) => n.type)).toEqual([
      "image",
      "paragraph",
    ]);
    expect(onContentChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(editorInstance!.view.dom);
    imgRender.unmount();

    // 2. Trailing video caption: IME Enter ignored, normal Enter inserts & focuses paragraph
    editorInstance = null;
    const videoOnChange = vi.fn();
    render(
      <NotionEditor
        notePath="notes/caption-video.md"
        initialRaw={'<video src="assets/clip.mp4" title="Demo" controls></video>\n'}
        onContentChange={videoOnChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    const videoCaption = (await screen.findByLabelText(
      "Video caption",
    )) as HTMLInputElement;
    expect(editorInstance).not.toBeNull();

    await act(async () => {
      videoCaption.focus();
      fireEvent.keyDown(videoCaption, { key: "Enter", keyCode: 229 });
      fireEvent.keyDown(videoCaption, { key: "Enter", isComposing: true });
    });
    expect((editorInstance!.getJSON().content ?? []).map((n) => n.type)).toEqual([
      "video",
    ]);
    expect(videoOnChange).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.keyDown(videoCaption, { key: "Enter" });
    });
    expect((editorInstance!.getJSON().content ?? []).map((n) => n.type)).toEqual([
      "video",
      "paragraph",
    ]);
    expect(editorInstance!.state.selection).toBeInstanceOf(TextSelection);
    expect(editorInstance!.state.selection.$from.index(0)).toBe(1);
    expect(document.activeElement).toBe(editorInstance!.view.dom);
  });

  it("test_trailing_click_zone_appends_after_image_without_auto_dirtying_or_duplicating", async () => {
    const onContentChange = vi.fn();
    let editorInstance: Editor | null = null;

    const { container } = render(
      <NotionEditor
        notePath="notes/trailing-click.md"
        initialRaw={"![Bottom Image](assets/bottom.png)\n"}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    // Opening a note ending with an image must NEVER auto-dirty or auto-append a paragraph
    expect(onContentChange).not.toHaveBeenCalled();
    expect((editorInstance!.getJSON().content ?? []).map((n) => n.type)).toEqual([
      "image",
    ]);

    // Clicking the dedicated trailing click zone appends a new empty paragraph and focuses it
    const trailingZone = screen.getByTestId("editor-trailing-click-zone");
    await act(async () => {
      fireEvent.mouseDown(trailingZone, { button: 0 });
      fireEvent.click(trailingZone);
    });

    expect((editorInstance!.getJSON().content ?? []).map((n) => n.type)).toEqual([
      "image",
      "paragraph",
    ]);
    expect(editorInstance!.state.selection).toBeInstanceOf(TextSelection);
    expect(editorInstance!.state.selection.$from.index(0)).toBe(1);
    expect(document.activeElement).toBe(editorInstance!.view.dom);
    expect(onContentChange).toHaveBeenCalledTimes(1);

    // Clicking again when the note ALREADY ends with an empty paragraph must NOT duplicate or emit onContentChange
    onContentChange.mockClear();
    await act(async () => {
      editorInstance!.commands.setNodeSelection(0);
      fireEvent.mouseDown(trailingZone, { button: 0 });
      fireEvent.click(trailingZone);
    });

    expect((editorInstance!.getJSON().content ?? []).map((n) => n.type)).toEqual([
      "image",
      "paragraph",
    ]);
    expect(editorInstance!.state.selection).toBeInstanceOf(TextSelection);
    expect(editorInstance!.state.selection.$from.index(0)).toBe(1);
    expect(onContentChange).not.toHaveBeenCalled();

    // Clicking empty dead space inside .mynotion-prose below a trailing non-empty block also creates a new line
    await act(async () => {
      editorInstance!.commands.insertContent("Last line");
    });
    onContentChange.mockClear();

    const proseEl = container.querySelector(".mynotion-prose") as HTMLElement;
    const lastBlockEl = editorInstance!.view.dom.lastElementChild as HTMLElement;
    vi.spyOn(lastBlockEl, "getBoundingClientRect").mockReturnValue(
      new DOMRect(60, 120, 640, 28),
    );

    await act(async () => {
      fireEvent.mouseDown(proseEl, { button: 0, clientY: 220 });
    });

    expect((editorInstance!.getJSON().content ?? []).map((n) => n.type)).toEqual([
      "image",
      "paragraph",
      "paragraph",
    ]);
    expect(editorInstance!.state.selection).toBeInstanceOf(TextSelection);
    expect(editorInstance!.state.selection.$from.index(0)).toBe(2);
    expect(onContentChange).toHaveBeenCalledTimes(1);
  });

  it("test_nested_atom_arrowdown_does_not_mutate_callout_when_following_block_exists", async () => {
    const onContentChange = vi.fn();
    let editorInstance: Editor | null = null;

    const initialRaw = [
      "> [!tip] Media Callout",
      "> ![Nested](assets/nested.png)",
      "",
      "Paragraph after callout",
      "",
    ].join("\n");

    render(
      <NotionEditor
        notePath="notes/nested-callout-arrowdown.md"
        initialRaw={initialRaw}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
      expect(screen.getByText("Paragraph after callout")).toBeTruthy();
    });

    // Find the nested image position inside the callout
    let nestedImagePos = -1;
    editorInstance!.state.doc.descendants((node, pos) => {
      if (node.type.name === "image") {
        nestedImagePos = pos;
        return false;
      }
      return true;
    });
    expect(nestedImagePos).toBeGreaterThan(0);

    await act(async () => {
      editorInstance!.commands.setNodeSelection(nestedImagePos);
      fireEvent.keyDown(editorInstance!.view.dom, { key: "ArrowDown" });
    });

    // Callout must NOT gain an extra trailing paragraph because "Paragraph after callout" follows
    const json = editorInstance!.getJSON() as JSONContent;
    expect((json.content ?? []).map((n) => n.type)).toEqual([
      "callout",
      "paragraph",
    ]);
    const calloutChildren = (json.content?.[0]?.content ?? []).map((n) => n.type);
    expect(calloutChildren).toEqual(["image"]);
    expect(onContentChange).not.toHaveBeenCalled();
  });

  it("test_typing_in_unfocused_image_caption_does_not_yank_drag_handle_to_block_zero", async () => {
    let editorInstance: Editor | null = null;
    const initialRaw = [
      "Intro block zero",
      "",
      "![Initial](assets/pic.png)",
      "",
    ].join("\n");

    const { container } = render(
      <NotionEditor
        notePath="notes/unfocused-caption-gutter.md"
        initialRaw={initialRaw}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    const imgCaption = (await screen.findByLabelText(
      "Image caption",
    )) as HTMLInputElement;
    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    const editorRoot = container.querySelector(
      ".mynotion-editor-root",
    ) as HTMLElement;
    const introParaEl = screen.getByText("Intro block zero").closest("p") as HTMLElement;
    const imageWrapper = container.querySelector('[data-type="image"]') as HTMLElement;
    const imageRendererEl = imageWrapper.parentElement as HTMLElement;

    vi.spyOn(editorRoot, "getBoundingClientRect").mockReturnValue(
      new DOMRect(60, 0, 720, 600),
    );
    vi.spyOn(introParaEl, "getBoundingClientRect").mockReturnValue(
      new DOMRect(60, 20, 640, 27),
    );
    vi.spyOn(imageRendererEl, "getBoundingClientRect").mockReturnValue(
      new DOMRect(60, 140, 640, 200),
    );
    vi.spyOn(imageWrapper, "getBoundingClientRect").mockReturnValue(
      new DOMRect(60, 140, 640, 200),
    );

    // Put ProseMirror selection on Block 0, then hover Image (Block 1) and focus Image caption input
    await act(async () => {
      editorInstance!.view.dispatch(
        editorInstance!.state.tr.setSelection(
          TextSelection.create(editorInstance!.state.doc, 2),
        ),
      );
      fireEvent.mouseMove(imageWrapper);
    });

    const gutterEl = container.querySelector(
      ".mynotion-drag-handle-gutter",
    ) as HTMLElement;
    expect(gutterEl).not.toBeNull();
    const initialImageGutterTop = Number.parseFloat(gutterEl.style.top);
    expect(initialImageGutterTop).toBeGreaterThanOrEqual(140);

    // Focus caption input (so .ProseMirror is unfocused) and type -> updates doc attrs via transaction
    await act(async () => {
      imgCaption.focus();
      fireEvent.blur(editorInstance!.view.dom);
      fireEvent.change(imgCaption, { target: { value: "Updated caption" } });
    });

    // Gutter must stay pinned on Image block (~140px), NOT yanked up to Block 0 (~20px)
    const afterCaptionGutterEl = container.querySelector(
      ".mynotion-drag-handle-gutter",
    ) as HTMLElement;
    expect(afterCaptionGutterEl).not.toBeNull();
    expect(Number.parseFloat(afterCaptionGutterEl.style.top)).toBe(
      initialImageGutterTop,
    );
  });

  it("test_trailing_click_zone_unfolds_trailing_folded_heading_and_focuses_visible_paragraph", async () => {
    const setFoldSpy = vi
      .spyOn(tauriApi, "setFoldState")
      .mockResolvedValue(undefined);
    vi.spyOn(tauriApi, "getFoldState").mockResolvedValue([]);

    let editorInstance: Editor | null = null;
    const initialRaw = [
      "## Section A",
      "",
      "Body inside A",
      "",
      "## Section B",
      "",
      "Hidden tail body",
      "",
    ].join("\n");

    render(
      <NotionEditor
        notePath="notes/folded-tail.md"
        initialRaw={initialRaw}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    const foldABtn = await screen.findByRole("button", {
      name: /Toggle fold Section A/i,
    });
    const foldBBtn = await screen.findByRole("button", {
      name: /Toggle fold Section B/i,
    });

    await act(async () => {
      fireEvent.click(foldABtn);
    });
    await act(async () => {
      fireEvent.click(foldBBtn);
    });

    expect(
      screen.getByText("Body inside A").closest("p")?.classList.contains("hidden"),
    ).toBe(true);
    expect(
      screen.getByText("Hidden tail body").closest("p")?.classList.contains("hidden"),
    ).toBe(true);

    setFoldSpy.mockClear();

    const trailingZone = screen.getByTestId("editor-trailing-click-zone");
    await act(async () => {
      fireEvent.mouseDown(trailingZone, { button: 0 });
      fireEvent.click(trailingZone);
    });

    // Trailing Section B unfolded cleanly while earlier Section A stays folded
    expect(
      screen.getByText("Hidden tail body").closest("p")?.classList.contains("hidden"),
    ).toBe(false);
    expect(
      screen.getByText("Body inside A").closest("p")?.classList.contains("hidden"),
    ).toBe(true);
    expect(setFoldSpy).toHaveBeenCalledWith("notes/folded-tail.md", ["section-a"]);

    // New trailing paragraph is visible and focused
    const lastDomEl = editorInstance!.view.dom.lastElementChild as HTMLElement;
    expect(lastDomEl.tagName).toBe("P");
    expect(lastDomEl.classList.contains("hidden")).toBe(false);
    expect(lastDomEl.getAttribute("data-folded-hidden")).toBeNull();
    expect(editorInstance!.state.selection).toBeInstanceOf(TextSelection);
    expect(editorInstance!.state.selection.$from.index(0)).toBe(
      editorInstance!.state.doc.childCount - 1,
    );
    expect(document.activeElement).toBe(editorInstance!.view.dom);
  });

  it("test_blockquote_gutter_aligns_to_first_child_heading_and_readonly_trailing_zone_uses_default_cursor", async () => {
    let editorInstance: Editor | null = null;
    const initialRaw = [
      "> # Quoted Heading",
      ">",
      "> Later quoted paragraph",
      "",
    ].join("\n");

    const { container, rerender } = render(
      <NotionEditor
        notePath="notes/bq-align.md"
        initialRaw={initialRaw}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
      expect(screen.getByText("Quoted Heading")).toBeTruthy();
      expect(screen.getByText("Later quoted paragraph")).toBeTruthy();
    });

    const editorRoot = container.querySelector(
      ".mynotion-editor-root",
    ) as HTMLElement;
    const blockquoteEl = container.querySelector("blockquote") as HTMLElement;
    const h1El = blockquoteEl.querySelector("h1") as HTMLElement;
    const pEl = blockquoteEl.querySelector("p") as HTMLElement;
    expect(h1El).not.toBeNull();
    expect(pEl).not.toBeNull();

    h1El.style.fontSize = "26.4px";
    h1El.style.lineHeight = "33px";
    pEl.style.fontSize = "15.2px";
    pEl.style.lineHeight = "27px";

    vi.spyOn(editorRoot, "getBoundingClientRect").mockReturnValue(
      new DOMRect(60, 0, 720, 600),
    );
    vi.spyOn(blockquoteEl, "getBoundingClientRect").mockReturnValue(
      new DOMRect(60, 100, 640, 90),
    );
    vi.spyOn(h1El, "getBoundingClientRect").mockReturnValue(
      new DOMRect(76, 100, 624, 33),
    );
    vi.spyOn(pEl, "getBoundingClientRect").mockReturnValue(
      new DOMRect(76, 150, 624, 27),
    );

    const bqNode = editorInstance!.state.doc.child(0);
    const bqPos = computeBlockGutterPosition(
      editorRoot,
      blockquoteEl,
      bqNode,
      editorInstance!.view.dom,
    );

    // Aligned to <h1> (:first-child, top=100 + round((33-24)/2)=5 => 105), NOT later <p> (150 + 2 = 152)
    expect(bqPos.top).toBe(105);

    const trailingZone = screen.getByTestId("editor-trailing-click-zone");
    expect(trailingZone.className).toContain("cursor-text");

    rerender(
      <NotionEditor
        notePath="notes/bq-align.md"
        initialRaw={initialRaw}
        readOnly
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );
    expect(screen.getByTestId("editor-trailing-click-zone").className).toContain(
      "cursor-default",
    );
    expect(screen.getByTestId("editor-trailing-click-zone").className).not.toContain(
      "cursor-text",
    );
  });

  it("test_h1_through_h6_render_outline_and_hierarchical_folding", async () => {
    const onContentChange = vi.fn();
    const onHeadingsChange = vi.fn();
    const setFoldSpy = vi.spyOn(tauriApi, "setFoldState").mockResolvedValue(undefined);
    vi.spyOn(tauriApi, "getFoldState").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getBacklinks").mockResolvedValue([]);

    useVaultStore.setState({
      openTabs: [
        {
          id: "tab-h6",
          relPath: "notes/headings-h6.md",
          title: "H1-H6 Parity",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "",
          savedContent: "",
          diskHash: "h6-1",
          diskMtimeMs: 1000,
          isDirty: false,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
      activeTabId: "tab-h6",
    });
    useEditorStore.setState({
      rightDrawerOpen: true,
      rightDrawerTab: "outline",
      headingsByTab: {},
    });

    const initialRaw = [
      "# H1 Title",
      "",
      "## H2 Section",
      "",
      "### H3 Group",
      "",
      "#### H4 Primary",
      "",
      "##### H5 Child",
      "",
      "Paragraph under H5",
      "",
      "###### H6 Grandchild",
      "",
      "#### H4 Sibling",
      "",
      "### H3 Next",
      "",
    ].join("\n");

    let container!: HTMLElement;
    await act(async () => {
      const rendered = render(
        <div>
          <NotionEditor
            notePath="notes/headings-h6.md"
            initialRaw={initialRaw}
            onContentChange={onContentChange}
            onHeadingsChange={(headings) => {
              onHeadingsChange(headings);
              useEditorStore.getState().setHeadingsForTab("tab-h6", headings);
            }}
          />
          <OutlineBacklinksDrawer />
        </div>,
      );
      container = rendered.container;
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      for (const tag of ["h1", "h2", "h3", "h4", "h5", "h6"]) {
        expect(container.querySelector(`.ProseMirror ${tag}`)).not.toBeNull();
      }
      expect(screen.getByText("Backlinks (0)")).toBeTruthy();
      expect(onHeadingsChange).toHaveBeenCalled();
      const latestHeadings = onHeadingsChange.mock.calls.at(-1)?.[0] as Array<{
        level: number;
        text: string;
      }>;
      expect(latestHeadings.map((h) => h.level)).toEqual([1, 2, 3, 4, 5, 6, 4, 3]);
    });

    const outlineNav = screen.getByRole("navigation", { name: "Document Outline" });
    const outlineButtons = Array.from(outlineNav.querySelectorAll("button"));
    const paddings = outlineButtons.slice(0, 6).map((btn) =>
      Number.parseFloat((btn as HTMLElement).style.paddingLeft || "0"),
    );
    for (let idx = 1; idx < paddings.length; idx += 1) {
      expect(paddings[idx]).toBeGreaterThan(paddings[idx - 1]);
    }

    const foldH4Button = await screen.findByRole("button", {
      name: /Toggle fold H4 Primary/i,
    });
    await act(async () => {
      fireEvent.click(foldH4Button);
    });

    await waitFor(() => {
      expect(setFoldSpy).toHaveBeenCalledWith("notes/headings-h6.md", ["h4-primary"]);
    });

    const h5ChildEl = container.querySelector(".ProseMirror h5");
    const h5ParaEl = screen.getByText("Paragraph under H5").closest("p");
    const h6GrandchildEl = container.querySelector(".ProseMirror h6");
    const h4SiblingEl = screen.getByText("H4 Sibling", { selector: "h4" });
    const h3NextEl = screen.getByText("H3 Next", { selector: "h3" });

    expect(h5ChildEl?.classList.contains("hidden")).toBe(true);
    expect(h5ParaEl?.classList.contains("hidden")).toBe(true);
    expect(h6GrandchildEl?.classList.contains("hidden")).toBe(true);
    expect(h4SiblingEl.classList.contains("hidden")).toBe(false);
    expect(h3NextEl.classList.contains("hidden")).toBe(false);
    expect(onContentChange).not.toHaveBeenCalled();

    useVaultStore.getState().resetStore?.();
  });
});
