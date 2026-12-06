import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as tauriApi from "../../../lib/tauri";
import {
  EDITOR_VIEW_MODE_SETTING_KEY,
  registerTabEditor,
  registerTabPreviewScrollHandler,
  scrollToEditorHeading,
  useEditorStore,
} from "../../../stores/editorStore";
import { type OpenNoteTab, useVaultStore } from "../../../stores/vaultStore";
import { EmbeddedDatabaseView } from "../../database/DatabaseView";
import { PageHeader } from "../../workspace/PageHeader";
import { PropertiesBar } from "../../workspace/PropertiesBar";
import { TabBar } from "../../workspace/TabBar";
import {
  MarkdownSourceEditor,
  preserveLineEndings,
} from "../MarkdownSourceEditor";
import { NotionEditor } from "../NotionEditor";
import { BookmarkNode } from "../extensions/BookmarkNode";
import type { TocHeading } from "../types";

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

function makeTab(overrides: Partial<OpenNoteTab> = {}): OpenNoteTab {
  return {
    id: "tab-1",
    sourceKind: "vault",
    externalId: null,
    externalPath: null,
    relPath: "notes/sample.md",
    title: "Sample",
    icon: null,
    cover: null,
    fullWidth: false,
    content: "---\ntitle: Sample\n---\n\nHello world\n",
    savedContent: "---\ntitle: Sample\n---\n\nHello world\n",
    diskHash: "hash-1",
    diskMtimeMs: 1000,
    isDirty: false,
    isSaving: false,
    lastSavedAt: null,
    saveError: null,
    conflict: null,
    deletedOnDisk: false,
    isVirtual: false,
    ...overrides,
  };
}

describe("Task 5: Visual/Split/Source editor modes, MarkdownSourceEditor & passive Split preview", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    registerTabEditor("tab-1", null, "primary");
    registerTabEditor("tab-1", null, "split");
    registerTabEditor("tab-prev", null, "primary");
    registerTabEditor("tab-prev", null, "split");
    registerTabPreviewScrollHandler("tab-1", null, "primary");
    registerTabPreviewScrollHandler("tab-1", null, "split");
    registerTabPreviewScrollHandler("tab-prev", null, "primary");
    registerTabPreviewScrollHandler("tab-prev", null, "split");
    useVaultStore.getState().resetStore?.();
    useEditorStore.setState({
      tabsEnabled: false,
      sidebarOpen: true,
      rightDrawerOpen: false,
      commandPaletteOpen: false,
      focusTitleTabId: null,
      editorViewMode: "visual",
      headingsByTab: {},
    });
    useEditorStore.getState().clearToast();
  });

  it("test_editor_store_view_mode_persistence_cycling_and_preview_scroll_registry", async () => {
    expect(useEditorStore.getState().editorViewMode).toBe("visual");

    vi.spyOn(tauriApi, "getGlobalSetting").mockImplementation(async (key) => {
      if (key === EDITOR_VIEW_MODE_SETTING_KEY) {
        return "split";
      }
      return null;
    });
    const setGlobalSpy = vi
      .spyOn(tauriApi, "setGlobalSetting")
      .mockResolvedValue(undefined);

    await act(async () => {
      await useEditorStore.getState().hydrateUiSettings();
    });
    expect(useEditorStore.getState().editorViewMode).toBe("split");

    await act(async () => {
      await useEditorStore.getState().cycleEditorViewMode();
    });
    expect(useEditorStore.getState().editorViewMode).toBe("source");
    expect(setGlobalSpy).toHaveBeenCalledWith(
      EDITOR_VIEW_MODE_SETTING_KEY,
      "source",
    );

    await act(async () => {
      await useEditorStore.getState().cycleEditorViewMode();
    });
    expect(useEditorStore.getState().editorViewMode).toBe("visual");

    await act(async () => {
      await useEditorStore.getState().cycleEditorViewMode();
    });
    expect(useEditorStore.getState().editorViewMode).toBe("split");

    await act(async () => {
      await useEditorStore.getState().setEditorViewMode("source");
    });
    expect(useEditorStore.getState().editorViewMode).toBe("source");

    const primaryHandler = vi.fn();
    const splitHandler = vi.fn();
    const heading: TocHeading = {
      id: "overview",
      level: 2,
      text: "Overview",
      pos: 12,
    };

    registerTabPreviewScrollHandler("tab-1", primaryHandler, "primary");
    registerTabPreviewScrollHandler("tab-1", splitHandler, "split");

    scrollToEditorHeading("tab-1", heading, "split");
    expect(splitHandler).toHaveBeenCalledTimes(1);
    expect(splitHandler).toHaveBeenCalledWith(heading);
    expect(primaryHandler).not.toHaveBeenCalled();

    registerTabPreviewScrollHandler("tab-1", null, "split");
    scrollToEditorHeading("tab-1", heading, "split");
    expect(primaryHandler).toHaveBeenCalledTimes(1);
    expect(primaryHandler).toHaveBeenCalledWith(heading);

    // Editable editor still wins when registered
    const runSpy = vi.fn();
    const chainObj = {
      focus: vi.fn().mockReturnThis(),
      setTextSelection: vi.fn().mockReturnThis(),
      scrollIntoView: vi.fn().mockReturnThis(),
      run: runSpy,
    };
    const mockEditor = {
      isDestroyed: false,
      state: { doc: { content: { size: 100 } } },
      chain: () => chainObj,
    } as unknown as Parameters<typeof registerTabEditor>[1];

    registerTabEditor("tab-1", mockEditor, "primary");
    scrollToEditorHeading("tab-1", heading, "primary");
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(primaryHandler).toHaveBeenCalledTimes(1);
  });

  it("test_markdown_source_editor_line_numbers_bom_crlf_and_keyboard_ergonomics", () => {
    const initial = "\uFEFF---\r\ntitle: Spec\r\n---\r\n\r\nhello\r\nworld";
    const onChangeSpy = vi.fn();
    const onScrollRatioSpy = vi.fn();

    function Harness() {
      const [value, setValue] = useState(initial);
      return (
        <MarkdownSourceEditor
          value={value}
          onChange={(next) => {
            onChangeSpy(next);
            setValue(next);
          }}
          onScrollRatioChange={onScrollRatioSpy}
        />
      );
    }

    render(<Harness />);

    const textarea = screen.getByRole("textbox", {
      name: /Markdown source editor/i,
    }) as HTMLTextAreaElement;
    expect(textarea.getAttribute("spellcheck")).toBe("false");
    expect(textarea.getAttribute("wrap")).toBe("off");
    expect(textarea.className).toContain("leading-[22px]");
    expect(textarea.className).toContain("py-4");
    expect(textarea.className).toContain("whitespace-pre");
    expect(textarea.className).toContain("overflow-auto");
    expect(textarea.value).toContain("\uFEFF");

    const gutter = screen.getByTestId("markdown-source-gutter");
    expect(gutter.className).toContain("leading-[22px]");
    expect(gutter.className).toContain("py-4");
    expect(gutter.textContent).toContain("1");
    expect(gutter.textContent).toContain("6");

    // Tab inserts 2 spaces at collapsed cursor
    const helloOffset = textarea.value.indexOf("hello");
    textarea.setSelectionRange(helloOffset, helloOffset);
    fireEvent.keyDown(textarea, { key: "Tab" });
    expect(onChangeSpy).toHaveBeenLastCalledWith(
      "\uFEFF---\r\ntitle: Spec\r\n---\r\n\r\n  hello\r\nworld",
    );

    // Multi-line Tab indents both lines, Shift+Tab unindents both lines
    const blockStart = textarea.value.indexOf("  hello");
    textarea.setSelectionRange(blockStart, textarea.value.length);
    fireEvent.keyDown(textarea, { key: "Tab" });
    expect(onChangeSpy).toHaveBeenLastCalledWith(
      "\uFEFF---\r\ntitle: Spec\r\n---\r\n\r\n    hello\r\n  world",
    );

    textarea.setSelectionRange(
      textarea.value.indexOf("    hello"),
      textarea.value.length,
    );
    fireEvent.keyDown(textarea, { key: "Tab", shiftKey: true });
    expect(onChangeSpy).toHaveBeenLastCalledWith(
      "\uFEFF---\r\ntitle: Spec\r\n---\r\n\r\n  hello\r\nworld",
    );

    // Ctrl+B / Ctrl+I / Ctrl+E / Ctrl+Shift+K wrap selection
    const wordStart = textarea.value.indexOf("world");
    textarea.setSelectionRange(wordStart, wordStart + 5);
    fireEvent.keyDown(textarea, { key: "b", ctrlKey: true });
    expect(textarea.value).toContain("**world**");

    const boldWordStart = textarea.value.indexOf("hello");
    textarea.setSelectionRange(boldWordStart, boldWordStart + 5);
    fireEvent.keyDown(textarea, { key: "i", ctrlKey: true });
    expect(textarea.value).toContain("*hello*");

    const codeStart = textarea.value.indexOf("Spec");
    textarea.setSelectionRange(codeStart, codeStart + 4);
    fireEvent.keyDown(textarea, { key: "e", ctrlKey: true });
    expect(textarea.value).toContain("`Spec`");

    const linkTargetStart = textarea.value.indexOf("world");
    textarea.setSelectionRange(linkTargetStart, linkTargetStart + 5);
    fireEvent.keyDown(textarea, { key: "K", ctrlKey: true, shiftKey: true });
    expect(textarea.value).toContain("[world](url)");

    // IME composing skips shortcut handling
    const callsBeforeComposing = onChangeSpy.mock.calls.length;
    fireEvent.keyDown(textarea, {
      key: "Tab",
      isComposing: true,
    });
    expect(onChangeSpy).toHaveBeenCalledTimes(callsBeforeComposing);

    // Scroll ratio calculation
    Object.defineProperty(textarea, "scrollHeight", {
      value: 1000,
      configurable: true,
    });
    Object.defineProperty(textarea, "clientHeight", {
      value: 200,
      configurable: true,
    });
    Object.defineProperty(textarea, "scrollTop", {
      value: 200,
      configurable: true,
    });
    fireEvent.scroll(textarea);
    expect(onScrollRatioSpy).toHaveBeenCalledWith(0.25);
  });

  it("test_lossless_mode_switching_preserves_bom_crlf_and_frontmatterless_external_buffer", async () => {
    const rawBuffer =
      "\uFEFF# Project README\r\n\r\n\r\nIntro   with  spacing\r\n\r\n- item 1\r\n- item 2\r\n";

    const externalTab = makeTab({
      id: "tab-ext-bom",
      sourceKind: "external",
      externalId: "ext-bom",
      externalPath: "C:\\Repo\\README.md",
      relPath: "external:ext-bom",
      title: "README.md",
      content: rawBuffer,
      savedContent: rawBuffer,
    });

    useVaultStore.setState({
      vaultPath: null,
      openTabs: [externalTab],
      activeTabId: externalTab.id,
    });

    const markDirtySpy = vi.fn(useVaultStore.getState().markTabDirty);
    useVaultStore.setState({ markTabDirty: markDirtySpy });

    function ModeSwitchHarness() {
      const mode = useEditorStore((s) => s.editorViewMode);
      const tab = useVaultStore((s) =>
        s.openTabs.find((t) => t.id === externalTab.id),
      )!;
      const markTabDirty = useVaultStore((s) => s.markTabDirty);

      return (
        <div>
          <TabBar />
          {mode === "visual" && (
            <>
              <PageHeader tab={tab} />
              <PropertiesBar tab={tab} />
              <NotionEditor
                tabId={tab.id}
                notePath={tab.relPath}
                externalId={tab.externalId}
                initialRaw={tab.content}
                onContentChange={(next) => markTabDirty(tab.id, next)}
              />
            </>
          )}
          {mode === "split" && (
            <div>
              <MarkdownSourceEditor
                value={tab.content}
                onChange={(next) => markTabDirty(tab.id, next)}
              />
              <PageHeader tab={tab} previewMode />
              <PropertiesBar tab={tab} previewMode />
              <NotionEditor
                tabId={tab.id}
                notePath={tab.relPath}
                externalId={tab.externalId}
                initialRaw={tab.content}
                previewMode
                onContentChange={() => {}}
              />
            </div>
          )}
          {mode === "source" && (
            <MarkdownSourceEditor
              value={tab.content}
              onChange={(next) => markTabDirty(tab.id, next)}
            />
          )}
        </div>
      );
    }

    render(<ModeSwitchHarness />);

    await waitFor(() => {
      expect(screen.getByText("Project README")).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Split" }));
    });
    await waitFor(() => {
      expect(
        screen.getByRole("textbox", { name: /Markdown source editor/i }),
      ).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Source" }));
    });
    const sourceBox = screen.getByRole("textbox", {
      name: /Markdown source editor/i,
    }) as HTMLTextAreaElement;
    expect(sourceBox.value.startsWith("\uFEFF# Project README")).toBe(true);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Visual" }));
    });
    await waitFor(() => {
      expect(screen.getByText("Intro with spacing")).toBeTruthy();
    });

    const finalTab = useVaultStore.getState().openTabs[0];
    expect(finalTab.content).toBe(rawBuffer);
    expect(finalTab.isDirty).toBe(false);
    expect(markDirtySpy).not.toHaveBeenCalled();
    expect(finalTab.content.startsWith("\uFEFF---")).toBe(false);
  });

  it("test_notion_editor_preview_mode_is_strictly_passive_and_registers_read_only_scroll_handler", async () => {
    const getFoldSpy = vi
      .spyOn(tauriApi, "getFoldState")
      .mockResolvedValue(["first-heading"]);
    const setFoldSpy = vi
      .spyOn(tauriApi, "setFoldState")
      .mockResolvedValue(undefined);
    const resolveExternalSpy = vi
      .spyOn(tauriApi, "resolveExternalMediaAsset")
      .mockResolvedValue("C:\\Docs\\photo.png");

    const onContentChange = vi.fn();
    const onEditorReady = vi.fn();
    const onHeadingsChange = vi.fn();
    let capturedScrollHandler: ((heading: TocHeading) => void) | null = null;
    const onPreviewScrollHandlerReady = vi.fn(
      (handler: ((heading: TocHeading) => void) | null) => {
        capturedScrollHandler = handler;
        registerTabPreviewScrollHandler("tab-prev", handler, "primary");
      },
    );

    const initialRaw = [
      "# First Heading",
      "",
      "Intro paragraph.",
      "",
      "## Second Heading",
      "",
      "![photo](./photo.png)",
      "",
      "```database",
      'source: "."',
      "view: table",
      "```",
      "",
    ].join("\n");

    const { container, rerender, unmount } = render(
      <NotionEditor
        tabId="tab-prev"
        notePath="external:ext-1"
        externalId="ext-1"
        initialRaw={initialRaw}
        previewMode
        onContentChange={onContentChange}
        onEditorReady={onEditorReady}
        onHeadingsChange={onHeadingsChange}
        onPreviewScrollHandlerReady={onPreviewScrollHandlerReady}
        renderDatabaseBlock={(yaml, onChangeYaml) => (
          <div>
            <span>{yaml}</span>
            <button
              type="button"
              onClick={() => onChangeYaml('source: "."\nview: kanban')}
            >
              Mutate DB
            </button>
          </div>
        )}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Second Heading")).toBeTruthy();
      expect(onHeadingsChange).toHaveBeenCalled();
    });

    const proseMirrorEl = container.querySelector(".ProseMirror") as HTMLElement;
    expect(proseMirrorEl.getAttribute("contenteditable")).toBe("false");

    // Never hijacks registerTabEditor or hydrates/persists folds
    expect(onEditorReady).not.toHaveBeenCalled();
    expect(useEditorStore.getState().headingsByTab["tab-prev"]).toBeUndefined();
    expect(getFoldSpy).not.toHaveBeenCalled();

    // No editing chrome / floating menus / trailing zone mounted
    expect(
      container.querySelector('[data-testid="editor-trailing-click-zone"]'),
    ).toBeNull();
    expect(
      container.querySelector(".mynotion-drag-handle-gutter"),
    ).toBeNull();

    // Clicking fold toggle in preview never persists fold state
    const foldToggle = screen.getByRole("button", {
      name: /Toggle fold First Heading/i,
    });
    fireEvent.click(foldToggle);
    expect(setFoldSpy).not.toHaveBeenCalled();

    // Database embed cannot write back from preview
    fireEvent.click(screen.getByRole("button", { name: "Mutate DB" }));
    expect(onContentChange).not.toHaveBeenCalled();
    expect(screen.getByText(/view: table/)).toBeTruthy();
    expect(screen.queryByText(/view: kanban/)).toBeNull();

    // Preview scroll handler works via scrollToEditorHeading without focusing
    expect(onPreviewScrollHandlerReady).toHaveBeenCalled();
    expect(capturedScrollHandler).toBeTypeOf("function");

    const secondHeadingEl = screen.getByText("Second Heading").closest("h2")!;
    const scrollIntoViewMock = vi.fn();
    secondHeadingEl.scrollIntoView = scrollIntoViewMock;

    const latestHeadings = onHeadingsChange.mock.calls.at(-1)?.[0] as TocHeading[];
    const secondHeading = latestHeadings.find((h) => h.text === "Second Heading")!;
    scrollToEditorHeading("tab-prev", secondHeading, "primary");
    expect(scrollIntoViewMock).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "start",
    });

    // Updating initialRaw and externalId updates preview cleanly without calling onContentChange
    // and fallback DatabaseEmbed textarea remains strictly read-only
    rerender(
      <NotionEditor
        tabId="tab-prev"
        notePath="external:ext-2"
        externalId="ext-2"
        initialRaw={
          "# Updated Heading\n\n![photo](./photo2.png)\n\n```database\nview: table\n```\n"
        }
        previewMode
        onContentChange={onContentChange}
        onEditorReady={onEditorReady}
        onHeadingsChange={onHeadingsChange}
        onPreviewScrollHandlerReady={onPreviewScrollHandlerReady}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Updated Heading")).toBeTruthy();
      expect(resolveExternalSpy).toHaveBeenCalledWith("ext-2", "./photo2.png");
    });
    const dbTextarea = screen.getByLabelText(
      "Database config YAML",
    ) as HTMLTextAreaElement;
    expect(dbTextarea.readOnly).toBe(true);
    fireEvent.change(dbTextarea, { target: { value: "view: kanban" } });
    expect(dbTextarea.value).toBe("view: table");
    expect(onContentChange).not.toHaveBeenCalled();

    unmount();
    expect(onPreviewScrollHandlerReady).toHaveBeenLastCalledWith(null);
  });

  it("test_split_preview_chrome_is_display_only_while_source_edits_lead", () => {
    const initialContent = [
      "---",
      "title: Quarterly Plan",
      "cover: gradient:mist",
      "status: In Progress",
      "count: 42",
      "done: true",
      "tags:",
      "  - alpha",
      "  - beta",
      "---",
      "",
      "Initial preview paragraph.",
      "",
    ].join("\n");

    const tab = makeTab({
      id: "tab-split-chrome",
      title: "Quarterly Plan",
      cover: "gradient:mist",
      content: initialContent,
      savedContent: initialContent,
    });

    useVaultStore.setState({
      vaultPath: "D:/vault",
      openTabs: [tab],
      activeTabId: tab.id,
    });

    const markTabDirtySpy = vi.fn(useVaultStore.getState().markTabDirty);
    useVaultStore.setState({ markTabDirty: markTabDirtySpy });

    function SplitHarness() {
      const liveTab = useVaultStore((s) =>
        s.openTabs.find((t) => t.id === tab.id),
      )!;
      const [debouncedPreviewRaw] = useState(initialContent);
      const previewTab: OpenNoteTab = {
        ...liveTab,
        content: debouncedPreviewRaw,
      };

      return (
        <div>
          <div data-testid="source-pane">
            <MarkdownSourceEditor
              value={liveTab.content}
              onChange={(next) => markTabDirtySpy(liveTab.id, next)}
            />
          </div>
          <div data-testid="preview-pane">
            <PageHeader tab={previewTab} previewMode />
            <PropertiesBar tab={previewTab} previewMode />
            <NotionEditor
              tabId={previewTab.id}
              notePath={previewTab.relPath}
              initialRaw={previewTab.content}
              previewMode
              onContentChange={() => markTabDirtySpy(previewTab.id, "forbidden")}
            />
          </div>
        </div>
      );
    }

    render(<SplitHarness />);

    const previewPane = screen.getByTestId("preview-pane");
    expect(previewPane.querySelectorAll("input")).toHaveLength(0);
    expect(previewPane.querySelectorAll("select")).toHaveLength(0);
    expect(previewPane.querySelectorAll("button")).toHaveLength(0);
    expect(previewPane.querySelector("h1")?.textContent).toBe("Quarterly Plan");
    expect(previewPane.textContent).toContain("In Progress");
    expect(previewPane.textContent).toContain("alpha");
    expect(previewPane.textContent).toContain("beta");
    expect(previewPane.textContent).toContain("True");
    expect(previewPane.textContent).toContain("42");

    // Source edits move ahead of debounced preview without triggering preview writes
    const sourceInput = screen.getByRole("textbox", {
      name: /Markdown source editor/i,
    });
    fireEvent.change(sourceInput, {
      target: { value: `${initialContent}\nAdded live line in source.\n` },
    });

    expect(markTabDirtySpy).toHaveBeenCalledTimes(1);
    expect(markTabDirtySpy).not.toHaveBeenCalledWith(tab.id, "forbidden");
    expect(previewPane.textContent).toContain("Initial preview paragraph.");
  });

  it("test_page_header_and_properties_bar_external_frontmatter_rules", () => {
    const plainExternal = makeTab({
      id: "tab-ext-plain",
      sourceKind: "external",
      externalId: "ext-plain",
      externalPath: "C:\\Repo\\README.md",
      relPath: "external:ext-plain",
      title: "README.md",
      content: "# README\n\nNo frontmatter here.\n",
      savedContent: "# README\n\nNo frontmatter here.\n",
    });

    const { container, rerender } = render(
      <div>
        <PageHeader tab={plainExternal} onRequestExport={vi.fn()} />
        <PropertiesBar tab={plainExternal} openAddSignal={1} />
      </div>,
    );

    expect(container.textContent).toBe("");
    expect(screen.queryByLabelText("Page title")).toBeNull();
    expect(screen.queryByTestId("properties-bar")).toBeNull();

    // External tab WITH frontmatter: editable frontmatter title without file rename, no Export, no Vault cover upload
    const fmExternal = makeTab({
      id: "tab-ext-fm",
      sourceKind: "external",
      externalId: "ext-fm",
      externalPath: "C:\\Docs\\Untitled.md",
      relPath: "external:ext-fm",
      title: "Untitled",
      content: "---\ntitle: Untitled\nstatus: Draft\n---\n\nBody\n",
      savedContent: "---\ntitle: Untitled\nstatus: Draft\n---\n\nBody\n",
    });

    const syncUntitledSpy = vi.fn().mockResolvedValue({
      moved: false,
      fromRel: "",
      toRel: "",
    });
    act(() => {
      useVaultStore.setState({
        vaultPath: "D:/vault",
        openTabs: [fmExternal],
        activeTabId: fmExternal.id,
        syncUntitledFilename: syncUntitledSpy,
      });
    });

    rerender(
      <div>
        <PageHeader tab={fmExternal} onRequestExport={vi.fn()} />
        <PropertiesBar tab={fmExternal} />
      </div>,
    );

    expect(screen.queryByRole("button", { name: "Export" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add cover" }));
    expect(screen.getByText("Page Cover")).toBeTruthy();
    expect(screen.queryByText(/Upload Local Image/i)).toBeNull();

    const titleInput = screen.getByLabelText("Page title");
    fireEvent.change(titleInput, { target: { value: "External Spec Title" } });
    fireEvent.blur(titleInput);
    fireEvent.keyDown(titleInput, { key: "Enter" });

    expect(syncUntitledSpy).not.toHaveBeenCalled();
    expect(useVaultStore.getState().openTabs[0].content).toContain(
      "title: External Spec Title",
    );
  });

  it("test_tabbar_view_mode_switcher_and_external_tab_chrome", async () => {
    const extTab = makeTab({
      id: "tab-ext-ui",
      sourceKind: "external",
      externalId: "ext-ui",
      externalPath: "C:\\Notes\\外置文档.md",
      relPath: "external:ext-ui",
      title: "外置文档.md",
      content: "# Hello\n",
      savedContent: "# Hello\n",
    });

    const closeTabSpy = vi.fn().mockResolvedValue(true);
    const openNoteSpy = vi.fn().mockResolvedValue(null);
    const importSpy = vi.fn();

    useVaultStore.setState({
      vaultPath: "D:/vault",
      openTabs: [extTab],
      activeTabId: extTab.id,
      closeTab: closeTabSpy,
      openNoteTab: openNoteSpy,
    });
    useEditorStore.setState({
      tabsEnabled: false,
      editorViewMode: "visual",
    });

    const { rerender } = render(
      <TabBar onOpenHistory={vi.fn()} onImportExternalTab={importSpy} />,
    );

    // Segmented mode switcher
    const modeGroup = screen.getByRole("group", { name: "Editor mode" });
    expect(modeGroup.getAttribute("title")).toBe("Switch mode (Ctrl+Shift+M)");

    const visualBtn = screen.getByRole("button", { name: "Visual" });
    const splitBtn = screen.getByRole("button", { name: "Split" });
    const sourceBtn = screen.getByRole("button", { name: "Source" });
    expect(visualBtn.getAttribute("aria-pressed")).toBe("true");
    expect(splitBtn.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      fireEvent.click(splitBtn);
    });
    expect(useEditorStore.getState().editorViewMode).toBe("split");
    expect(splitBtn.getAttribute("aria-pressed")).toBe("true");

    await act(async () => {
      fireEvent.click(sourceBtn);
    });
    expect(useEditorStore.getState().editorViewMode).toBe("source");

    // External badge + full path tooltip + Import to Vault + breadcrumb close button + hidden History
    const extBadge = screen.getByText("External");
    expect(extBadge.getAttribute("title")).toBe("C:\\Notes\\外置文档.md");

    const importBtn = screen.getByRole("button", { name: "Import to Vault" });
    fireEvent.click(importBtn);
    expect(importSpy).toHaveBeenCalledWith(extTab);

    expect(
      screen.queryByRole("button", { name: /Version History|History/i }),
    ).toBeNull();

    const closeExtBtn = screen.getByRole("button", {
      name: "Close external file",
    });
    fireEvent.click(closeExtBtn);
    expect(closeTabSpy).toHaveBeenCalledWith(extTab.id);

    // Breadcrumb text does not expose opaque external: prefix or call Vault openNoteTab
    const breadcrumbsNav = screen.getByRole("navigation", {
      name: "Page breadcrumbs",
    });
    expect(breadcrumbsNav.textContent).toContain("外置文档.md");
    expect(breadcrumbsNav.textContent).not.toContain("external:");
    expect(openNoteSpy).not.toHaveBeenCalled();

    // Zero-Vault hides Import to Vault
    act(() => {
      useVaultStore.setState({ vaultPath: null });
    });
    rerender(<TabBar onOpenHistory={vi.fn()} onImportExternalTab={importSpy} />);
    expect(
      screen.queryByRole("button", { name: "Import to Vault" }),
    ).toBeNull();

    // Multi-tab mode shows tablist with externalPath tooltip and omits duplicate breadcrumb close button
    act(() => {
      useVaultStore.setState({ vaultPath: "D:/vault" });
      useEditorStore.setState({ tabsEnabled: true });
    });
    rerender(<TabBar onOpenHistory={vi.fn()} onImportExternalTab={importSpy} />);
    expect(screen.getByRole("tablist", { name: "Open pages" })).toBeTruthy();
    expect(screen.getByText("External")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Close external file" }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "外置文档.md" }).getAttribute("title"),
    ).toBe("C:\\Notes\\外置文档.md");
  });

  it("test_embedded_database_view_in_preview_mode_is_strictly_read_only", async () => {
    const sampleRows = [
      {
        rel_path: "tasks/alpha.md",
        title: "Alpha Task",
        icon: null,
        folder_rel: "tasks",
        mtime_ms: 1700000000000,
        tags: ["frontend"],
        frontmatter: {
          title: "Alpha Task",
          status: "Todo",
          tags: ["frontend"],
          done: false,
        },
      },
      {
        rel_path: "tasks/beta.md",
        title: "Beta Task",
        icon: null,
        folder_rel: "tasks",
        mtime_ms: 1700000000001,
        tags: ["backend"],
        frontmatter: {
          title: "Beta Task",
          status: "In Progress",
          tags: ["backend"],
          done: true,
        },
      },
    ];

    vi.spyOn(tauriApi, "queryDatabaseNotes").mockResolvedValue(sampleRows);
    const patchSpy = vi
      .spyOn(tauriApi, "patchNoteFrontmatter")
      .mockResolvedValue({ rel_path: "tasks/alpha.md", hash: "h", mtime_ms: 1 });
    const createSpy = vi
      .spyOn(tauriApi, "createNoteFile")
      .mockResolvedValue({
        rel_path: "tasks/new.md",
        content: "",
        hash: "h",
        mtime_ms: 1,
      });

    const onChangeYamlSpy = vi.fn();
    const onContentChangeSpy = vi.fn();
    const onOpenNoteSpy = vi.fn();

    const tableMd = [
      "```database",
      'source: "tasks"',
      "view: table",
      "columns:",
      "  - title",
      "  - status",
      "  - tags",
      "  - done",
      "```",
      "",
    ].join("\n");

    const { rerender } = render(
      <NotionEditor
        tabId="tab-db-prev"
        notePath="notes/embed.md"
        initialRaw={tableMd}
        previewMode
        onContentChange={onContentChangeSpy}
        renderDatabaseBlock={(yaml, onChangeYaml, opts) => (
          <EmbeddedDatabaseView
            configYaml={yaml}
            onChangeYaml={(next) => {
              onChangeYamlSpy(next);
              onChangeYaml(next);
            }}
            onOpenNote={onOpenNoteSpy}
            readOnly={opts?.readOnly}
          />
        )}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Alpha Task")).toBeTruthy();
      expect(screen.getByText("Beta Task")).toBeTruthy();
    });

    // Write controls hidden/disabled in Table preview mode
    expect(screen.queryByRole("button", { name: "New row" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add column" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add filter" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Edit title for Alpha Task" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Status for Alpha Task" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Remove frontend from Alpha Task" }),
    ).toBeNull();
    expect(
      screen.queryByRole("combobox", { name: "Database source folder" }),
    ).toBeNull();

    const kanbanBtn = screen.getByRole("button", {
      name: "Kanban",
    }) as HTMLButtonElement;
    expect(kanbanBtn.disabled).toBe(true);
    fireEvent.click(kanbanBtn);

    const doneCheckbox = screen.getByRole("checkbox", {
      name: "Done for Alpha Task",
    }) as HTMLInputElement;
    expect(doneCheckbox.disabled).toBe(true);
    fireEvent.click(doneCheckbox);

    // Kanban preview mode hides New Card, Add Lane, Move select, Lane color, Remove lane
    const kanbanYaml = [
      'source: "tasks"',
      "view: kanban",
      "groupBy: status",
      "columns:",
      "  - title",
      "  - status",
    ].join("\n");

    rerender(
      <EmbeddedDatabaseView
        configYaml={kanbanYaml}
        onChangeYaml={onChangeYamlSpy}
        onOpenNote={onOpenNoteSpy}
        readOnly
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Alpha Task")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: /New card/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add lane" })).toBeNull();
    expect(
      screen.queryByRole("combobox", { name: "Move Alpha Task to lane" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: /Lane color/i })).toBeNull();

    // Invalid YAML parse error textarea is readOnly when readOnly={true}
    rerender(
      <EmbeddedDatabaseView
        configYaml="invalid: ["
        onChangeYaml={onChangeYamlSpy}
        onOpenNote={onOpenNoteSpy}
        readOnly
      />,
    );
    const errorTextarea = screen.getByLabelText(
      "Database config YAML",
    ) as HTMLTextAreaElement;
    expect(errorTextarea.readOnly).toBe(true);
    fireEvent.change(errorTextarea, { target: { value: "view: table" } });

    expect(onChangeYamlSpy).not.toHaveBeenCalled();
    expect(onContentChangeSpy).not.toHaveBeenCalled();
    expect(patchSpy).not.toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();
    expect(onOpenNoteSpy).not.toHaveBeenCalled();
  });

  it("test_callout_toggle_and_bookmark_controls_are_read_only_in_preview_mode", async () => {
    const fetchMetaSpy = vi.spyOn(tauriApi, "fetchBookmarkMetadata");
    const onContentChange = vi.fn();

    const md = [
      "> [!note] Callout Heading",
      "> Callout body text",
      "",
      "<details>",
      "<summary>FAQ Summary</summary>",
      "",
      "Toggle answer",
      "",
      "</details>",
      "",
      "```bookmark",
      "url: https://example.com/docs",
      "title: Example Docs",
      "```",
      "",
    ].join("\n");

    render(
      <NotionEditor
        tabId="tab-widgets-prev"
        notePath="notes/widgets.md"
        initialRaw={md}
        previewMode
        onContentChange={onContentChange}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Callout body text")).toBeTruthy();
      expect(screen.getByText("Toggle answer")).toBeTruthy();
      expect(screen.getByText("Example Docs")).toBeTruthy();
    });

    const calloutSelect = screen.getByLabelText(
      "Callout type",
    ) as HTMLSelectElement;
    const calloutTitleInput = screen.getByLabelText(
      "Callout title",
    ) as HTMLInputElement;
    const toggleSummaryInput = screen.getByLabelText(
      "Toggle summary",
    ) as HTMLInputElement;

    expect(calloutSelect.disabled).toBe(true);
    expect(calloutTitleInput.readOnly).toBe(true);
    expect(toggleSummaryInput.readOnly).toBe(true);
    expect(
      screen.queryByRole("button", { name: "Refresh bookmark metadata" }),
    ).toBeNull();

    // Empty-URL BookmarkNode form is also strictly read-only when !editor.isEditable
    function ReadOnlyBookmarkHarness() {
      const editor = useEditor({
        editable: false,
        immediatelyRender: true,
        extensions: [
          StarterKit,
          BookmarkNode.configure({ getNotePath: () => "notes/widgets.md" }),
        ],
        content: {
          type: "doc",
          content: [{ type: "bookmark", attrs: { url: "" } }],
        },
      });
      return <EditorContent editor={editor} />;
    }

    render(<ReadOnlyBookmarkHarness />);

    const bookmarkUrlInput = screen.getByLabelText(
      "Bookmark URL",
    ) as HTMLInputElement;
    const createBookmarkBtn = screen.getByRole("button", {
      name: "Create Bookmark",
    }) as HTMLButtonElement;

    expect(bookmarkUrlInput.readOnly).toBe(true);
    expect(bookmarkUrlInput.disabled).toBe(true);
    expect(createBookmarkBtn.disabled).toBe(true);

    fireEvent.change(bookmarkUrlInput, {
      target: { value: "https://example.com" },
    });
    fireEvent.submit(bookmarkUrlInput.closest("form")!);
    expect(fetchMetaSpy).not.toHaveBeenCalled();
    expect(onContentChange).not.toHaveBeenCalled();
  });

  it("test_markdown_source_editor_preserves_mixed_line_endings_across_typing_and_multiline_shortcuts", () => {
    const initial = "first\r\nsecond\nthird";
    const emitted: string[] = [];

    function Harness() {
      const [value, setValue] = useState(initial);
      return (
        <MarkdownSourceEditor
          value={value}
          onChange={(next) => {
            emitted.push(next);
            setValue(next);
          }}
        />
      );
    }

    render(<Harness />);

    const textarea = screen.getByRole("textbox", {
      name: /Markdown source editor/i,
    }) as HTMLTextAreaElement;

    // 1. Native typing on line 3 preserves CRLF on line 1 and LF on line 2
    fireEvent.change(textarea, {
      target: { value: "first\nsecond\nthird!" },
    });
    expect(emitted.at(-1)).toBe("first\r\nsecond\nthird!");

    // 2. Multiline Tab indents all 3 lines while preserving each line's original separator
    textarea.setSelectionRange(0, textarea.value.length);
    fireEvent.keyDown(textarea, { key: "Tab" });
    expect(emitted.at(-1)).toBe("  first\r\n  second\n  third!");

    // 3. Multiline Shift+Tab unindents all 3 lines while preserving each line's original separator
    textarea.setSelectionRange(0, textarea.value.length);
    fireEvent.keyDown(textarea, { key: "Tab", shiftKey: true });
    expect(emitted.at(-1)).toBe("first\r\nsecond\nthird!");

    // 4. Multiline Ctrl+B wraps selection spanning both CRLF and LF without altering inner separators
    textarea.setSelectionRange(0, textarea.value.length);
    fireEvent.keyDown(textarea, { key: "b", ctrlKey: true });
    expect(emitted.at(-1)).toBe("**first\r\nsecond\nthird!**");
  });

  it("test_markdown_source_editor_preserves_adjacent_mixed_line_endings_across_delete_backspace_beforeinput_cut_and_insert", () => {
    const runDomEdit = (
      initialRaw: string,
      setup: (textarea: HTMLTextAreaElement) => void,
      nextNormalized: string,
      postSelectionStart?: number,
    ): string => {
      const emitted: string[] = [];

      function SingleEditHarness() {
        const [value, setValue] = useState(initialRaw);
        return (
          <MarkdownSourceEditor
            value={value}
            onChange={(next) => {
              emitted.push(next);
              setValue(next);
            }}
          />
        );
      }

      const { unmount } = render(<SingleEditHarness />);
      const textarea = screen.getByRole("textbox", {
        name: /Markdown source editor/i,
      }) as HTMLTextAreaElement;

      setup(textarea);
      if (typeof postSelectionStart === "number") {
        fireEvent.change(textarea, {
          target: {
            value: nextNormalized,
            selectionStart: postSelectionStart,
            selectionEnd: postSelectionStart,
          },
        });
      } else {
        fireEvent.change(textarea, {
          target: { value: nextNormalized },
        });
      }

      unmount();
      expect(emitted).toHaveLength(1);
      return emitted[0];
    };

    // 1. All 4 adjacent mixed-separator deletion cases on "a\r\n\nb" via keyDown
    // Caret at 1 + Delete removes \r\n, leaving untouched \n intact
    expect(
      runDomEdit(
        "a\r\n\nb",
        (ta) => {
          ta.setSelectionRange(1, 1);
          fireEvent.keyDown(ta, { key: "Delete" });
        },
        "a\nb",
      ),
    ).toBe("a\nb");

    // Caret at 2 + Backspace removes \r\n, leaving untouched \n intact
    expect(
      runDomEdit(
        "a\r\n\nb",
        (ta) => {
          ta.setSelectionRange(2, 2);
          fireEvent.keyDown(ta, { key: "Backspace" });
        },
        "a\nb",
      ),
    ).toBe("a\nb");

    // Caret at 2 + Delete removes \n, leaving untouched \r\n intact
    expect(
      runDomEdit(
        "a\r\n\nb",
        (ta) => {
          ta.setSelectionRange(2, 2);
          fireEvent.keyDown(ta, { key: "Delete" });
        },
        "a\nb",
      ),
    ).toBe("a\r\nb");

    // Caret at 3 + Backspace removes \n, leaving untouched \r\n intact
    expect(
      runDomEdit(
        "a\r\n\nb",
        (ta) => {
          ta.setSelectionRange(3, 3);
          fireEvent.keyDown(ta, { key: "Backspace" });
        },
        "a\nb",
      ),
    ).toBe("a\r\nb");

    // 2. All 4 cases via native beforeinput InputEvent without keyDown
    expect(
      runDomEdit(
        "a\r\n\nb",
        (ta) => {
          ta.setSelectionRange(1, 1);
          ta.dispatchEvent(
            new InputEvent("beforeinput", {
              inputType: "deleteContentForward",
              bubbles: true,
            }),
          );
        },
        "a\nb",
      ),
    ).toBe("a\nb");

    expect(
      runDomEdit(
        "a\r\n\nb",
        (ta) => {
          ta.setSelectionRange(2, 2);
          ta.dispatchEvent(
            new InputEvent("beforeinput", {
              inputType: "deleteContentBackward",
              bubbles: true,
            }),
          );
        },
        "a\nb",
      ),
    ).toBe("a\nb");

    expect(
      runDomEdit(
        "a\r\n\nb",
        (ta) => {
          ta.setSelectionRange(2, 2);
          ta.dispatchEvent(
            new InputEvent("beforeinput", {
              inputType: "deleteContentForward",
              bubbles: true,
            }),
          );
        },
        "a\nb",
      ),
    ).toBe("a\r\nb");

    expect(
      runDomEdit(
        "a\r\n\nb",
        (ta) => {
          ta.setSelectionRange(3, 3);
          ta.dispatchEvent(
            new InputEvent("beforeinput", {
              inputType: "deleteContentBackward",
              bubbles: true,
            }),
          );
        },
        "a\nb",
      ),
    ).toBe("a\r\nb");

    // 3. Reversed order "a\n\r\nb": deleting first \n leaves \r\n; deleting second \r\n leaves \n
    expect(
      runDomEdit(
        "a\n\r\nb",
        (ta) => {
          ta.setSelectionRange(1, 1);
          fireEvent.keyDown(ta, { key: "Delete" });
        },
        "a\nb",
      ),
    ).toBe("a\r\nb");

    expect(
      runDomEdit(
        "a\n\r\nb",
        (ta) => {
          ta.setSelectionRange(2, 2);
          fireEvent.keyDown(ta, { key: "Backspace" });
        },
        "a\nb",
      ),
    ).toBe("a\r\nb");

    expect(
      runDomEdit(
        "a\n\r\nb",
        (ta) => {
          ta.setSelectionRange(2, 2);
          fireEvent.keyDown(ta, { key: "Delete" });
        },
        "a\nb",
      ),
    ).toBe("a\nb");

    expect(
      runDomEdit(
        "a\n\r\nb",
        (ta) => {
          ta.setSelectionRange(3, 3);
          fireEvent.keyDown(ta, { key: "Backspace" });
        },
        "a\nb",
      ),
    ).toBe("a\nb");

    // 4. Selection deletion & cut across both separator orderings
    expect(
      runDomEdit(
        "a\r\n\nb",
        (ta) => {
          ta.setSelectionRange(1, 2);
          fireEvent.cut(ta);
        },
        "a\nb",
      ),
    ).toBe("a\nb");

    expect(
      runDomEdit(
        "a\r\n\nb",
        (ta) => {
          ta.setSelectionRange(2, 3);
          fireEvent.select(ta);
        },
        "a\nb",
      ),
    ).toBe("a\r\nb");

    expect(
      runDomEdit(
        "a\n\r\nb",
        (ta) => {
          ta.setSelectionRange(1, 2);
          fireEvent.keyDown(ta, { key: "Backspace" });
        },
        "a\nb",
      ),
    ).toBe("a\r\nb");

    expect(
      runDomEdit(
        "a\n\r\nb",
        (ta) => {
          ta.setSelectionRange(2, 3);
          fireEvent.keyDown(ta, { key: "Delete" });
        },
        "a\nb",
      ),
    ).toBe("a\nb");

    // 5. Ambiguous Enter insertion preserves untouched neighboring separators
    expect(
      runDomEdit(
        "a\r\n\nb",
        (ta) => {
          ta.setSelectionRange(1, 1);
          fireEvent.keyDown(ta, { key: "Enter" });
        },
        "a\n\n\nb",
      ),
    ).toBe("a\r\n\r\n\nb");

    expect(
      runDomEdit(
        "a\r\n\nb",
        (ta) => {
          ta.setSelectionRange(3, 3);
          fireEvent.keyDown(ta, { key: "Enter" });
        },
        "a\n\n\nb",
      ),
    ).toBe("a\r\n\n\nb");

    // 6. Moving selection clears stale inputType, and Ctrl+Z / historyUndo uses postSelectionStart
    // Stale Delete at 1 would emit "a\nb", but moving selection to 2 clears inputType so postSelectionStart=2 emits "a\r\nb"
    expect(
      runDomEdit(
        "a\r\n\nb",
        (ta) => {
          ta.setSelectionRange(1, 1);
          fireEvent.keyDown(ta, { key: "Delete" });
          ta.setSelectionRange(2, 2);
          fireEvent.mouseUp(ta);
        },
        "a\nb",
        2,
      ),
    ).toBe("a\r\nb");

    // Ctrl+Z (historyUndo) ignores stale preStart in both directions and follows postSelectionStart
    expect(
      runDomEdit(
        "a\r\n\nb",
        (ta) => {
          ta.setSelectionRange(3, 3);
          fireEvent.keyDown(ta, { key: "z", ctrlKey: true });
        },
        "a\nb",
        1,
      ),
    ).toBe("a\nb");

    expect(
      runDomEdit(
        "a\r\n\nb",
        (ta) => {
          ta.setSelectionRange(1, 1);
          fireEvent.keyDown(ta, { key: "z", ctrlKey: true });
        },
        "a\nb",
        2,
      ),
    ).toBe("a\r\nb");

    // 7. Consecutive edits on a single mounted editor clear consumed inputType between changes
    const multiEmitted: string[] = [];
    function MultiEditHarness() {
      const [value, setValue] = useState("a\r\n\n\nb");
      return (
        <MarkdownSourceEditor
          value={value}
          onChange={(next) => {
            multiEmitted.push(next);
            setValue(next);
          }}
        />
      );
    }
    const { unmount: unmountMulti } = render(<MultiEditHarness />);
    const multiTa = screen.getByRole("textbox", {
      name: /Markdown source editor/i,
    }) as HTMLTextAreaElement;

    // Delete middle LF at index 2 -> "a\r\n\nb"
    multiTa.setSelectionRange(2, 2);
    fireEvent.keyDown(multiTa, { key: "Delete" });
    fireEvent.change(multiTa, {
      target: { value: "a\n\nb", selectionStart: 2, selectionEnd: 2 },
    });
    expect(multiEmitted.at(-1)).toBe("a\r\n\nb");

    // Backspace from index 2 removes the CRLF -> "a\nb"
    multiTa.setSelectionRange(2, 2);
    fireEvent.keyDown(multiTa, { key: "Backspace" });
    fireEvent.change(multiTa, {
      target: { value: "a\nb", selectionStart: 1, selectionEnd: 1 },
    });
    expect(multiEmitted.at(-1)).toBe("a\nb");
    unmountMulti();

    // 8. Direct helper verification for word/line delete variants and postSelectionStart fallback
    expect(
      preserveLineEndings("a\nb", "a\r\n\n\nb", {
        preStart: 1,
        preEnd: 1,
        inputType: "deleteWordForward",
      }),
    ).toBe("a\nb");
    expect(
      preserveLineEndings("a\nb", "a\r\n\n\nb", {
        preStart: 4,
        preEnd: 4,
        inputType: "deleteWordBackward",
      }),
    ).toBe("a\r\nb");
    expect(
      preserveLineEndings("a\nb", "a\r\n\nb", {
        postSelectionStart: 1,
      }),
    ).toBe("a\nb");
    expect(
      preserveLineEndings("a\nb", "a\r\n\nb", {
        postSelectionStart: 2,
      }),
    ).toBe("a\r\nb");
    expect(
      preserveLineEndings("a\nb", "a\r\n\nb", {
        preStart: 3,
        preEnd: 3,
        inputType: "historyUndo",
        postSelectionStart: 1,
      }),
    ).toBe("a\nb");
  });

  it("test_split_preview_renders_recursive_and_shared_yaml_frontmatter_without_crashing_or_mutating_buffer", () => {
    const rawBuffer = [
      "---",
      "title: Cycle",
      "meta: &self",
      "  loop: *self",
      "shared: &ok",
      "  k: 1",
      "copy: *ok",
      "items: &arr",
      "  - plain",
      "  - *arr",
      "---",
      "Body",
    ].join("\n");

    const tab = makeTab({
      id: "tab-yaml-cycle",
      title: "Cycle",
      content: rawBuffer,
      savedContent: rawBuffer,
    });

    useVaultStore.setState({
      vaultPath: "D:/vault",
      openTabs: [tab],
      activeTabId: tab.id,
    });

    const markTabDirtySpy = vi.fn(useVaultStore.getState().markTabDirty);
    useVaultStore.setState({ markTabDirty: markTabDirtySpy });

    render(
      <div data-testid="recursive-preview-pane">
        <PageHeader tab={tab} previewMode />
        <PropertiesBar tab={tab} previewMode />
        <NotionEditor
          tabId={tab.id}
          notePath={tab.relPath}
          initialRaw={tab.content}
          previewMode
          onContentChange={() => markTabDirtySpy(tab.id, "forbidden")}
        />
      </div>,
    );

    const previewPane = screen.getByTestId("recursive-preview-pane");
    expect(previewPane.textContent).toContain("Cycle");
    expect(previewPane.textContent).toContain('{"loop":"[Circular]"}');
    expect(previewPane.textContent).toContain('{"k":1}');
    expect(previewPane.textContent).toContain("plain");
    expect(previewPane.textContent).toContain("[Circular]");
    expect(previewPane.textContent).toContain("Body");

    // Non-preview editable PropertiesBar also renders circular YAML safely
    render(<PropertiesBar tab={tab} />);
    const metaInput = screen.getByLabelText("Property meta") as HTMLInputElement;
    expect(metaInput.value).toBe('{"loop":"[Circular]"}');
    const copyInput = screen.getByLabelText("Property copy") as HTMLInputElement;
    expect(copyInput.value).toBe('{"k":1}');

    // Raw buffer remains byte-identical
    expect(useVaultStore.getState().openTabs[0].content).toBe(rawBuffer);
    expect(markTabDirtySpy).not.toHaveBeenCalled();
  });

  it("test_split_preview_outline_navigation_reveals_covering_folds_locally_without_persisting", async () => {
    const setFoldSpy = vi
      .spyOn(tauriApi, "setFoldState")
      .mockResolvedValue(undefined);
    const onContentChange = vi.fn();
    const onHeadingsChange = vi.fn();

    const md = [
      "# Top Section",
      "",
      "## Nested Target",
      "",
      "Nested paragraph.",
      "",
    ].join("\n");

    render(
      <NotionEditor
        tabId="tab-prev"
        notePath="notes/folded.md"
        initialRaw={md}
        previewMode
        onContentChange={onContentChange}
        onHeadingsChange={onHeadingsChange}
        onPreviewScrollHandlerReady={(handler) =>
          registerTabPreviewScrollHandler("tab-prev", handler, "primary")
        }
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Nested Target")).toBeTruthy();
      expect(onHeadingsChange).toHaveBeenCalled();
    });

    // Fold H1 in Split preview
    const foldToggle = screen.getByRole("button", {
      name: /Toggle fold Top Section/i,
    });
    fireEvent.click(foldToggle);

    const h2Before = screen.getByText("Nested Target").closest("h2")!;
    expect(h2Before.classList.contains("hidden")).toBe(true);
    expect(h2Before.getAttribute("data-folded-hidden")).toBe("true");
    expect(setFoldSpy).not.toHaveBeenCalled();

    const scrollIntoViewMock = vi.fn();
    h2Before.scrollIntoView = scrollIntoViewMock;

    const latestHeadings = onHeadingsChange.mock.calls.at(-1)?.[0] as TocHeading[];
    const nestedHeading = latestHeadings.find((h) => h.text === "Nested Target")!;
    expect(nestedHeading).toBeTruthy();

    act(() => {
      scrollToEditorHeading("tab-prev", nestedHeading, "primary");
    });

    const h2After = screen.getByText("Nested Target").closest("h2")!;
    expect(h2After.classList.contains("hidden")).toBe(false);
    expect(h2After.getAttribute("data-folded-hidden")).toBeNull();
    expect(scrollIntoViewMock).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "start",
    });
    expect(setFoldSpy).not.toHaveBeenCalled();
    expect(onContentChange).not.toHaveBeenCalled();
  });
});
