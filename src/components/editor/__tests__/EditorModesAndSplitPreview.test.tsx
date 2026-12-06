import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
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
import { PageHeader } from "../../workspace/PageHeader";
import { PropertiesBar } from "../../workspace/PropertiesBar";
import { TabBar } from "../../workspace/TabBar";
import { MarkdownSourceEditor } from "../MarkdownSourceEditor";
import { NotionEditor } from "../NotionEditor";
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
    expect(textarea.value).toContain("\uFEFF");

    const gutter = screen.getByTestId("markdown-source-gutter");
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
});
