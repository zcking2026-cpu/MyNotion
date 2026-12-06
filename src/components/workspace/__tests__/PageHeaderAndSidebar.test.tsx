import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as tauriApi from "../../../lib/tauri";
import { useAiStore } from "../../../stores/aiStore";
import {
  getTabEditor,
  registerTabEditor,
  useEditorStore,
} from "../../../stores/editorStore";
import { useMcpStore } from "../../../stores/mcpStore";
import { type OpenNoteTab, useVaultStore } from "../../../stores/vaultStore";
import { CommandPalette } from "../CommandPalette";
import { OutlineBacklinksDrawer } from "../OutlineBacklinksDrawer";
import {
  PageHeader,
  resolveCoverStyle,
  sanitizeCoverGradient,
  validateCoverInput,
} from "../PageHeader";
import { PropertiesBar } from "../PropertiesBar";
import { Sidebar } from "../Sidebar";
import { TabBar } from "../TabBar";
import { WindowControls } from "../WindowControls";
import { WorkspaceLayout } from "../WorkspaceLayout";

describe("PageHeader, PropertiesBar, TabBar, WindowControls & Notion Sidebar", () => {
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.restoreAllMocks();
    useAiStore.getState().resetStore();
    useMcpStore.getState().resetStore();
    useVaultStore.getState().resetStore?.();
    useEditorStore.setState({
      tabsEnabled: false,
      editorViewMode: "visual",
      sidebarOpen: true,
      rightDrawerOpen: false,
      commandPaletteOpen: false,
      headingsByTab: {},
      focusTitleTabId: null,
      versionRetentionLimit: 30,
      aiWorkspaceShortcut: "Ctrl+Shift+I",
      inNoteAiShortcut: "Ctrl+J",
    });
    useEditorStore.getState().clearToast();
  });

  it("test_cover_sanitization_blocks_css_url_injection_and_unsafe_schemes", () => {
    expect(
      sanitizeCoverGradient(
        "linear-gradient(red, red), url(https://attacker.example/leak)",
      ),
    ).toBeNull();
    expect(
      sanitizeCoverGradient("linear-gradient(red, expression(alert(1)))"),
    ).toBeNull();
    expect(
      sanitizeCoverGradient("linear-gradient(135deg, #2563eb 0%, #06b6d4 100%)"),
    ).toBe("linear-gradient(135deg, #2563eb 0%, #06b6d4 100%)");
    // Legacy and Apple Editorial presets both resolve cleanly
    expect(sanitizeCoverGradient("gradient:sunset")).toContain("linear-gradient(");
    expect(sanitizeCoverGradient("gradient:mist")).toContain("linear-gradient(");

    expect(
      resolveCoverStyle(
        "linear-gradient(red, red), url(https://attacker.example/leak)",
        "D:/vault",
        "note.md",
      ),
    ).toEqual({ kind: "invalid" });

    expect(
      tauriApi.resolveVaultAssetSrc("D:/vault", "note.md", "javascript:alert(1)"),
    ).toBe("");
    expect(
      tauriApi.resolveVaultAssetSrc("D:/vault", "note.md", "data:text/html,<script>"),
    ).toBe("");
    expect(
      tauriApi.resolveVaultAssetSrc(
        "D:/vault",
        "note.md",
        "data:image/svg+xml,<svg/>",
      ),
    ).toBe("");
    expect(
      tauriApi.resolveVaultAssetSrc("D:/vault", "note.md", "file:///etc/passwd"),
    ).toBe("");
    expect(
      tauriApi.resolveVaultAssetSrc("D:/vault", "note.md", "asset://evil"),
    ).toBe("");
    expect(
      tauriApi.resolveVaultAssetSrc("D:/vault", "notes/a.md", "../../escape.png"),
    ).toBe("");

    expect(
      tauriApi.resolveVaultAssetSrc("D:/vault", "notes/a.md", "../assets/pic.png"),
    ).toBe("assets/pic.png");
    expect(
      tauriApi.resolveVaultAssetSrc(
        "D:/vault",
        "notes/a.md",
        "https://example.com/banner.png",
      ),
    ).toBe("https://example.com/banner.png");

    // PageHeader blocks injected gradient cover in Frontmatter & invalid URL input
    const injectedTab: OpenNoteTab = {
      id: "tab-sec",
      relPath: "notes/sec.md",
      title: "Security",
      icon: null,
      cover: "linear-gradient(red, red), url(https://attacker.example/leak)",
      fullWidth: false,
      content:
        '---\ntitle: Security\ncover: "linear-gradient(red, red), url(https://attacker.example/leak)"\n---\n\nBody\n',
      savedContent: "",
      diskHash: "h-1",
      diskMtimeMs: 1000,
      isDirty: false,
      isSaving: false,
      lastSavedAt: null,
      saveError: null,
      conflict: null,
      deletedOnDisk: false,
    };

    render(<PageHeader tab={injectedTab} />);
    expect(screen.getByText("Blocked unsafe cover source")).toBeTruthy();

    // Cover URL input rejects javascript: scheme without mutating Frontmatter
    const coverValidation = validateCoverInput("javascript:alert(1)", "notes/sec.md");
    expect(coverValidation.valid).toBe(false);

    fireEvent.click(screen.getAllByText("Change cover")[0]);
    const urlInput = screen.getByLabelText("Cover image URL");
    fireEvent.change(urlInput, { target: { value: "data:image/svg+xml,<svg/>" } });
    fireEvent.submit(urlInput.closest("form")!);
    expect(screen.getByRole("alert").textContent).toContain("Only https://");
  });

  it("test_page_header_has_no_emoji_icon_picker_and_hides_empty_properties", () => {
    const initialTab: OpenNoteTab = {
      id: "tab-clean",
      relPath: "Architecture.md",
      title: "Architecture",
      icon: "🧱",
      cover: null,
      fullWidth: false,
      content: "---\ntitle: Architecture\nicon: 🧱\n---\n\nBody text\n",
      savedContent: "---\ntitle: Architecture\nicon: 🧱\n---\n\nBody text\n",
      diskHash: "h-clean",
      diskMtimeMs: 1000,
      isDirty: false,
      isSaving: false,
      lastSavedAt: null,
      saveError: null,
      conflict: null,
      deletedOnDisk: false,
    };

    useVaultStore.setState({
      vaultPath: "D:/vault",
      openTabs: [initialTab],
      activeTabId: initialTab.id,
    });

    function Harness() {
      const tab = useVaultStore(
        (s) => s.openTabs.find((t) => t.id === initialTab.id)!,
      );
      const [addSignal, setAddSignal] = useState(0);
      return (
        <div>
          <PageHeader
            tab={tab}
            onRequestAddProperty={() => setAddSignal((n) => n + 1)}
          />
          <PropertiesBar tab={tab} openAddSignal={addSignal} />
        </div>
      );
    }

    const { container } = render(<Harness />);

    // Zero emoji picker / zero emoji rendering / zero Properties (0) clutter
    expect(screen.queryByText(/Add icon/i)).toBeNull();
    expect(screen.queryByText(/Change icon/i)).toBeNull();
    expect(screen.queryByText("🧱")).toBeNull();
    expect(screen.queryByText(/Properties \(0\)/i)).toBeNull();
    expect(container.querySelector('[data-testid="properties-bar"]')).toBeNull();

    // Hover-reveal Add property button opens inline add-property form
    fireEvent.click(screen.getByRole("button", { name: "Add property" }));
    const keyInput = screen.getByPlaceholderText("Property key (e.g. status)");
    expect(keyInput).toBeTruthy();

    fireEvent.change(keyInput, { target: { value: "status" } });
    fireEvent.change(screen.getByPlaceholderText("Value..."), {
      target: { value: "Active" },
    });
    fireEvent.submit(keyInput.closest("form")!);

    expect(screen.getByText("status")).toBeTruthy();
    expect((screen.getByLabelText("Property status") as HTMLInputElement).value).toBe(
      "Active",
    );

    // Editing page title preserves pre-existing YAML icon: non-destructively
    const titleInput = screen.getByLabelText("Page title");
    fireEvent.change(titleInput, { target: { value: "System Architecture" } });
    const updatedContent = useVaultStore.getState().openTabs[0].content;
    expect(updatedContent).toContain("title: System Architecture");
    expect(updatedContent).toContain("icon: 🧱");

    // Clicking Add cover with mouseDown + click opens, and second mouseDown + click toggles closed
    const addCoverBtn = screen.getByRole("button", { name: "Add cover" });
    fireEvent.mouseDown(addCoverBtn);
    fireEvent.click(addCoverBtn);
    expect(screen.getByText("Page Cover")).toBeTruthy();

    fireEvent.mouseDown(addCoverBtn);
    fireEvent.click(addCoverBtn);
    expect(screen.queryByText("Page Cover")).toBeNull();

    // Reopen, pick a cover gradient, then verify Change cover trigger also toggles closed cleanly
    fireEvent.mouseDown(addCoverBtn);
    fireEvent.click(addCoverBtn);
    fireEvent.click(screen.getByRole("button", { name: "Mist cover" }));
    expect(screen.queryByText("Page Cover")).toBeNull();

    const changeCoverBtns = screen.getAllByRole("button", { name: "Change cover" });
    fireEvent.mouseDown(changeCoverBtns[0]);
    fireEvent.click(changeCoverBtns[0]);
    expect(screen.getByText("Page Cover")).toBeTruthy();

    fireEvent.mouseDown(changeCoverBtns[0]);
    fireEvent.click(changeCoverBtns[0]);
    expect(screen.queryByText("Page Cover")).toBeNull();
  });

  it("test_sidebar_renders_unified_notion_nested_pages_without_new_folder_button", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-notion",
      app_data_dir: "D:/appdata/vh-notion",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([
      {
        rel_path: "Architecture",
        name: "Architecture",
        is_dir: true,
        mtime_ms: 1000,
        children: [
          {
            rel_path: "Architecture/Storage & Sync.md",
            name: "Storage & Sync.md",
            is_dir: false,
            mtime_ms: 1000,
            children: [],
          },
        ],
      },
      {
        rel_path: "Architecture.md",
        name: "Architecture.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
      {
        rel_path: "Alpha.md",
        name: "Alpha.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
      {
        rel_path: "assets",
        name: "assets",
        is_dir: true,
        mtime_ms: 1000,
        children: [],
      },
    ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([
      {
        rel_path: "Architecture.md",
        title: "Architecture",
        icon: "🧱",
        snippet: "",
        score: 1,
        tags: [],
        frontmatter: {},
      },
      {
        rel_path: "Architecture/Storage & Sync.md",
        title: "Storage & Sync",
        icon: null,
        snippet: "",
        score: 1,
        tags: [],
        frontmatter: {},
      },
      {
        rel_path: "Alpha.md",
        title: "Alpha",
        icon: null,
        snippet: "",
        score: 1,
        tags: [],
        frontmatter: {},
      },
    ]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile").mockImplementation(async (relPath) => ({
      rel_path: relPath,
      content: `---\ntitle: ${relPath.replace(/\.md$/, "").split("/").pop()}\n---\n\nBody\n`,
      hash: "h-1",
      mtime_ms: 1000,
    }));
    const createSpy = vi
      .spyOn(tauriApi, "createNoteFile")
      .mockResolvedValue({
        rel_path: "Architecture/Data Flow.md",
        content: "---\ntitle: Data Flow\n---\n\n",
        hash: "h-df",
        mtime_ms: 2000,
      });
    const moveSubtreeSpy = vi
      .spyOn(tauriApi, "movePageSubtree")
      .mockResolvedValue({
        moved_notes: [
          {
            from_rel: "Alpha.md",
            to_rel: "Architecture/Alpha.md",
            receipt: { rel_path: "Architecture/Alpha.md", hash: "h-a2", mtime_ms: 3000 },
          },
        ],
        updated_link_files: [],
        from_dir_rel: null,
        to_dir_rel: null,
      });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
    });

    const { container } = render(<Sidebar />);

    // No "New Folder" button, no duplicate folder + file rows for Architecture, zero emojis
    expect(screen.queryByRole("button", { name: /New Folder/i })).toBeNull();
    expect(screen.getAllByText("Architecture")).toHaveLength(1);
    expect(screen.queryByText("🧱")).toBeNull();

    // Left Sidebar quick rows place AI (Ctrl+Shift+I) right between Search and New Page, with pulsing dot when busy
    const sidebarAiBtn = screen.getByRole("button", { name: /^AI$/i });
    expect(sidebarAiBtn.textContent).toContain("Ctrl+Shift+I");
    expect(sidebarAiBtn.getAttribute("title")).toBe(
      "Open AI Workspace (Ctrl+Shift+I)",
    );
    const searchBtn = screen.getByRole("button", { name: /Search/i });
    const newPageBtn = screen.getByRole("button", { name: /New Page/i });
    expect(
      Boolean(
        searchBtn.compareDocumentPosition(sidebarAiBtn) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);
    expect(
      Boolean(
        sidebarAiBtn.compareDocumentPosition(newPageBtn) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);
    expect(screen.queryByTestId("sidebar-ai-busy-dot")).toBeNull();
    act(() => {
      useAiStore.setState({ agentStatus: "streaming" });
    });
    expect(screen.getByTestId("sidebar-ai-busy-dot")).toBeTruthy();
    act(() => {
      useAiStore.setState({ agentStatus: "idle" });
    });

    // Child page is visible (root with children defaults expanded) and toggles via disclosure
    expect(screen.getByText("Storage & Sync")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Collapse Architecture" }),
    );
    expect(screen.queryByText("Storage & Sync")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Expand Architecture" }),
    );
    expect(screen.getByText("Storage & Sync")).toBeTruthy();

    // Hover ··· menu toggles open, calls scrollIntoView({ block: "nearest" }), AND closes on second click
    const scrollIntoViewMock = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoViewMock;
    try {
      const archActionsBtn = screen.getByRole("button", {
        name: "Page actions for Architecture",
      });
      fireEvent.mouseDown(archActionsBtn);
      fireEvent.click(archActionsBtn);
      expect(
        screen.getByRole("menu", { name: "Actions for Architecture" }),
      ).toBeTruthy();
      expect(scrollIntoViewMock).toHaveBeenCalledWith({ block: "nearest" });

      fireEvent.mouseDown(archActionsBtn);
      fireEvent.click(archActionsBtn);
      expect(
        screen.queryByRole("menu", { name: "Actions for Architecture" }),
      ).toBeNull();
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }

    // Leaf nodes render non-focusable <span aria-hidden="true"> instead of a chevron <button>
    const alphaRowForLeafCheck = container.querySelector(
      '[data-page-dir="Alpha"]',
    ) as HTMLElement;
    expect(
      alphaRowForLeafCheck.querySelector('span[aria-hidden="true"]'),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /(Expand|Collapse) Alpha/i }),
    ).toBeNull();

    // Hover + creates an Untitled sub-page immediately inside Architecture without a sidebar input popup
    createSpy.mockResolvedValueOnce({
      rel_path: "Architecture/Untitled.md",
      content: "---\ntitle: \"Untitled\"\n---\n\n",
      hash: "h-untitled-sub",
      mtime_ms: 2000,
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Add sub-page to Architecture" }),
      );
    });
    expect(screen.queryByLabelText("New sub-page in Architecture")).toBeNull();
    expect(createSpy).toHaveBeenCalledWith("Architecture", "Untitled", null);

    // Clicking + on root assets directory blocks creation with toast
    fireEvent.click(
      screen.getByRole("button", { name: "Add sub-page to assets" }),
    );
    expect(useEditorStore.getState().statusToast?.kind).toBe("error");

    // Drag-and-drop Alpha onto Architecture calls movePageSubtree into Architecture
    const alphaRow = container.querySelector('[data-page-dir="Alpha"]') as HTMLElement;
    const archRow = container.querySelector(
      '[data-page-dir="Architecture"]',
    ) as HTMLElement;
    expect(alphaRow).toBeTruthy();
    expect(archRow).toBeTruthy();

    const transferData: Record<string, string> = {};
    const mockDt = {
      types: ["text/mynotion-pagedir", "text/mynotion-relpath"],
      effectAllowed: "move",
      setData(k: string, v: string) {
        transferData[k] = v;
      },
      getData(k: string) {
        return transferData[k] ?? "";
      },
    };

    fireEvent.dragStart(alphaRow, { dataTransfer: mockDt });
    fireEvent.dragOver(archRow, { dataTransfer: mockDt });
    expect(archRow.getAttribute("data-drag-over")).toBe("true");
    await act(async () => {
      fireEvent.drop(archRow, { dataTransfer: mockDt });
    });

    expect(moveSubtreeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        from_note_rel: "Alpha.md",
        to_note_rel: "Architecture/Alpha.md",
      }),
    );
  });

  it("test_sidebar_folder_dragover_preserves_highlight_and_rename_error_shows_toast", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-sb",
      app_data_dir: "D:/appdata/vh-sb",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([
      {
        rel_path: "docs",
        name: "docs",
        is_dir: true,
        mtime_ms: 1000,
        children: [],
      },
      {
        rel_path: "alpha.md",
        name: "alpha.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
    ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile").mockResolvedValue({
      rel_path: "alpha.md",
      content: "---\ntitle: Alpha\n---\n\nHi\n",
      hash: "h-1",
      mtime_ms: 1000,
    });
    vi.spyOn(tauriApi, "movePageSubtree").mockRejectedValue(
      new Error("AlreadyExists: beta.md"),
    );

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
    });

    const { container } = render(<Sidebar />);
    const docsRow = container.querySelector('[data-page-dir="docs"]') as HTMLElement;
    expect(docsRow).toBeTruthy();

    fireEvent.dragOver(docsRow, {
      dataTransfer: { types: ["text/mynotion-relpath"] },
    });
    expect(docsRow.getAttribute("data-drag-over")).toBe("true");

    // Rename Alpha -> beta via ··· menu, causing movePageSubtree to fail cleanly with toast
    fireEvent.click(screen.getByRole("button", { name: "Page actions for Alpha" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const renameInput = screen.getByLabelText("Rename Alpha");
    fireEvent.change(renameInput, { target: { value: "beta" } });
    await act(async () => {
      fireEvent.submit(renameInput.closest("form")!);
    });

    await waitFor(() => {
      expect(useEditorStore.getState().statusToast?.kind).toBe("error");
      expect(useEditorStore.getState().statusToast?.message).toContain(
        "AlreadyExists: beta.md",
      );
    });
  });

  it("test_sidebar_drag_to_root_unnests_and_blocks_self_descendant_cycle", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-dnd",
      app_data_dir: "D:/appdata/vh-dnd",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([
      {
        rel_path: "Architecture",
        name: "Architecture",
        is_dir: true,
        mtime_ms: 1000,
        children: [
          {
            rel_path: "Architecture/Storage & Sync.md",
            name: "Storage & Sync.md",
            is_dir: false,
            mtime_ms: 1000,
            children: [],
          },
        ],
      },
      {
        rel_path: "Architecture.md",
        name: "Architecture.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
    ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile").mockResolvedValue({
      rel_path: "Architecture.md",
      content: "---\ntitle: Architecture\n---\n\nBody\n",
      hash: "h-arch",
      mtime_ms: 1000,
    });
    const moveSubtreeSpy = vi
      .spyOn(tauriApi, "movePageSubtree")
      .mockResolvedValue({
        moved_notes: [
          {
            from_rel: "Architecture/Storage & Sync.md",
            to_rel: "Storage & Sync.md",
            receipt: {
              rel_path: "Storage & Sync.md",
              hash: "h-ss2",
              mtime_ms: 2000,
            },
          },
        ],
        updated_link_files: [],
        from_dir_rel: null,
        to_dir_rel: null,
      });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
    });

    const { container } = render(<Sidebar />);

    const makeMockDt = () => {
      const store: Record<string, string> = {};
      return {
        types: ["text/mynotion-pagedir", "text/mynotion-relpath"],
        effectAllowed: "move",
        setData(k: string, v: string) {
          store[k] = v;
        },
        getData(k: string) {
          return store[k] ?? "";
        },
      };
    };

    // 1. Self & descendant cycle drag guard blocks drag-over highlight and drop without IPC
    const archRow = container.querySelector(
      '[data-page-dir="Architecture"]',
    ) as HTMLElement;
    const childRow = container.querySelector(
      '[data-page-dir="Architecture/Storage & Sync"]',
    ) as HTMLElement;
    expect(archRow).toBeTruthy();
    expect(childRow).toBeTruthy();

    const cycleDt = makeMockDt();
    fireEvent.dragStart(archRow, { dataTransfer: cycleDt });
    fireEvent.dragOver(archRow, { dataTransfer: cycleDt });
    expect(archRow.getAttribute("data-drag-over")).toBe("false");
    fireEvent.dragOver(childRow, { dataTransfer: cycleDt });
    expect(childRow.getAttribute("data-drag-over")).toBe("false");

    await act(async () => {
      fireEvent.drop(childRow, { dataTransfer: cycleDt });
    });
    expect(moveSubtreeSpy).not.toHaveBeenCalled();
    expect(useEditorStore.getState().statusToast?.kind).toBe("error");
    fireEvent.dragEnd(archRow);
    useEditorStore.getState().clearToast();

    // 2. Dragging nested child onto root dropzone (data-page-root="true") highlights & un-nests to vault root
    const rootHeader = container.querySelector(
      '[data-page-root="true"]',
    ) as HTMLElement;
    expect(rootHeader).toBeTruthy();

    const unnestDt = makeMockDt();
    fireEvent.dragStart(childRow, { dataTransfer: unnestDt });
    fireEvent.dragOver(rootHeader, { dataTransfer: unnestDt });
    expect(rootHeader.getAttribute("data-drag-over")).toBe("true");

    await act(async () => {
      fireEvent.drop(rootHeader, { dataTransfer: unnestDt });
    });

    expect(moveSubtreeSpy).toHaveBeenCalledWith({
      from_note_rel: "Architecture/Storage & Sync.md",
      from_dir_rel: null,
      to_note_rel: "Storage & Sync.md",
      to_dir_rel: null,
      new_title: null,
    });
  });

  it("test_page_header_full_width_toggle_and_outline_drawer_clears_stale_backlinks", async () => {
    const initialTab: OpenNoteTab = {
      id: "tab-fw",
      relPath: "Note.md",
      title: "Note",
      icon: null,
      cover: null,
      fullWidth: false,
      content: "---\ntitle: Note\n---\n\nBody\n",
      savedContent: "---\ntitle: Note\n---\n\nBody\n",
      diskHash: "h-fw",
      diskMtimeMs: 1000,
      isDirty: false,
      isSaving: false,
      lastSavedAt: null,
      saveError: null,
      conflict: null,
      deletedOnDisk: false,
    };

    vi.spyOn(tauriApi, "getBacklinks").mockResolvedValue([
      {
        source_rel_path: "Index.md",
        source_title: "Index",
        target_raw: "Note",
        alias: null,
        line: 3,
        snippet: "See [[Note]]",
      },
    ]);

    useVaultStore.setState({
      vaultPath: "D:/vault",
      openTabs: [initialTab],
      activeTabId: initialTab.id,
    });
    useEditorStore.setState({
      rightDrawerOpen: true,
      rightDrawerTab: "backlinks",
    });

    function Harness() {
      const tab = useVaultStore((s) =>
        s.openTabs.find((t) => t.id === initialTab.id),
      );
      return (
        <div>
          {tab && <PageHeader tab={tab} />}
          <OutlineBacklinksDrawer />
        </div>
      );
    }

    const { container } = render(<Harness />);

    // 1. PageHeader Full width toggle flips max-w-[680px] <-> w-full and updates frontmatter
    const titleContainer = screen
      .getByLabelText("Page title")
      .closest("div.pt-10") as HTMLElement;
    expect(titleContainer.className).toContain("max-w-[680px]");

    fireEvent.click(screen.getByRole("button", { name: "Full width" }));
    expect(useVaultStore.getState().openTabs[0].fullWidth).toBe(true);
    expect(useVaultStore.getState().openTabs[0].content).toContain(
      "fullWidth: true",
    );
    expect(titleContainer.className).not.toContain("max-w-[680px]");

    fireEvent.click(screen.getByRole("button", { name: "Standard width" }));
    expect(useVaultStore.getState().openTabs[0].fullWidth).toBe(false);
    expect(useVaultStore.getState().openTabs[0].content).not.toContain(
      "fullWidth:",
    );
    expect(titleContainer.className).toContain("max-w-[680px]");

    // 2. OutlineBacklinksDrawer aligns header to h-[38px] and clears stale backlinks when relPath becomes null
    const drawer = container.querySelector(
      'aside[aria-label="Outline and Backlinks"]',
    ) as HTMLElement;
    expect(drawer.firstElementChild?.className).toContain("h-[38px]");

    await waitFor(() => {
      expect(screen.getByText("Backlinks (1)")).toBeTruthy();
      expect(screen.getByText("Index")).toBeTruthy();
    });

    act(() => {
      useVaultStore.setState({ openTabs: [], activeTabId: null });
    });

    await waitFor(() => {
      expect(screen.getByText("Backlinks (0)")).toBeTruthy();
    });
    expect(screen.queryByText("Index")).toBeNull();
  });

  it("test_sidebar_surfaces_errors_for_open_vault_create_starter_and_delete_entry", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-err",
      app_data_dir: "D:/appdata/vh-err",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([
      {
        rel_path: "docs",
        name: "docs",
        is_dir: true,
        mtime_ms: 1000,
        children: [
          {
            rel_path: "docs/guide.md",
            name: "guide.md",
            is_dir: false,
            mtime_ms: 1000,
            children: [],
          },
        ],
      },
      {
        rel_path: "alpha.md",
        name: "alpha.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
    ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
    });
    useVaultStore.setState({
      recentVaults: [
        {
          vault_hash: "vh-bad",
          root_path: "D:/missing-vault",
          display_name: "missing-vault",
          last_opened_at: 999,
        },
      ],
    });

    const openSpy = vi
      .spyOn(tauriApi, "openVault")
      .mockRejectedValue(new Error("Vault root missing"));
    const starterSpy = vi
      .spyOn(tauriApi, "createStarterVault")
      .mockRejectedValue(new Error("Permission denied creating vault"));
    const pickSpy = vi
      .spyOn(tauriApi, "pickVaultFolder")
      .mockResolvedValue("D:/picked-folder");
    vi.spyOn(tauriApi, "deleteVaultEntry").mockRejectedValue(
      new Error("Trash daemon unavailable"),
    );

    render(<Sidebar />);

    // 1. Delete note failure surfaces error toast
    fireEvent.click(screen.getByRole("button", { name: "Page actions for alpha" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to Trash" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Trash" }));
    });
    await waitFor(() => {
      expect(useEditorStore.getState().statusToast).toEqual({
        message: "Trash daemon unavailable",
        kind: "error",
      });
    });

    // 2. Delete parent page with sub-pages shows sub-page count & surfaces error toast
    useEditorStore.getState().clearToast();
    fireEvent.click(screen.getByRole("button", { name: "Page actions for docs" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to Trash" }));
    expect(screen.getByText(/1 sub-page/i)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Trash" }));
    });
    await waitFor(() => {
      expect(useEditorStore.getState().statusToast).toEqual({
        message: "Trash daemon unavailable",
        kind: "error",
      });
    });

    // 3. Recent vault switch failure surfaces error toast
    useEditorStore.getState().clearToast();
    const openSwitcher = () =>
      fireEvent.click(screen.getByText("vault").closest("button")!);
    openSwitcher();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "missing-vault" }));
    });
    expect(openSpy).toHaveBeenCalledWith("D:/missing-vault");
    await waitFor(() => {
      expect(useEditorStore.getState().statusToast).toEqual({
        message: "Vault root missing",
        kind: "error",
      });
    });

    // 4. Open Another Folder failure surfaces error toast
    useEditorStore.getState().clearToast();
    openSwitcher();
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Open Another Folder..." }),
      );
    });
    expect(pickSpy).toHaveBeenCalled();
    await waitFor(() => {
      expect(useEditorStore.getState().statusToast).toEqual({
        message: "Vault root missing",
        kind: "error",
      });
    });

    // 5. Create New Vault failure surfaces error toast
    useEditorStore.getState().clearToast();
    openSwitcher();
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Create New Vault..." }),
      );
    });
    expect(starterSpy).toHaveBeenCalledWith("D:/picked-folder");
    await waitFor(() => {
      expect(useEditorStore.getState().statusToast).toEqual({
        message: "Permission denied creating vault",
        kind: "error",
      });
    });
  });

  it("test_tabbar_switches_between_pure_breadcrumbs_and_multitab_mode", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-tb",
      app_data_dir: "D:/appdata/vh-tb",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([
      {
        rel_path: "Architecture.md",
        name: "Architecture.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
      {
        rel_path: "Architecture",
        name: "Architecture",
        is_dir: true,
        mtime_ms: 1000,
        children: [
          {
            rel_path: "Architecture/Storage & Sync.md",
            name: "Storage & Sync.md",
            is_dir: false,
            mtime_ms: 1000,
            children: [],
          },
        ],
      },
    ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([
      {
        rel_path: "Architecture.md",
        title: "Architecture",
        icon: null,
        snippet: "",
        score: 1,
        tags: [],
        frontmatter: {},
      },
      {
        rel_path: "Architecture/Storage & Sync.md",
        title: "Storage & Sync",
        icon: null,
        snippet: "",
        score: 1,
        tags: [],
        frontmatter: {},
      },
    ]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    const readSpy = vi
      .spyOn(tauriApi, "readNoteFile")
      .mockImplementation(async (relPath) => ({
        rel_path: relPath,
        content: `---\ntitle: ${relPath.replace(/\.md$/, "").split("/").pop()}\n---\n\nBody\n`,
        hash: "h-1",
        mtime_ms: 1000,
      }));

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
      await useVaultStore.getState().openNoteTab("Architecture/Storage & Sync.md");
    });

    // 1. Default tabsEnabled: false -> pure clickable breadcrumbs, no role="tab", no Search button, no Assistant button
    useEditorStore.setState({ tabsEnabled: false });
    const { rerender } = render(<TabBar />);

    expect(screen.queryAllByRole("tab")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /Open Command Palette/i })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Toggle AI Assistant Panel" }),
    ).toBeNull();
    const breadcrumbsNav = screen.getByRole("navigation", {
      name: "Page breadcrumbs",
    });
    expect(breadcrumbsNav.textContent).toContain("Architecture");
    expect(breadcrumbsNav.textContent).toContain("Storage & Sync");
    expect(breadcrumbsNav.textContent).not.toContain(".md");

    // 2. Enable tabsEnabled: true -> scrollable tablist + non-overlapping compact breadcrumbs
    await act(async () => {
      useEditorStore.setState({ tabsEnabled: true });
      await useVaultStore.getState().openNoteTab("Architecture.md");
      await useVaultStore.getState().openNoteTab("Architecture/Storage & Sync.md");
    });
    rerender(<TabBar />);

    const tablist = screen.getByRole("tablist", { name: "Open pages" });
    expect(tablist.className).toContain("overflow-x-auto");
    expect(tablist.className).toContain("min-w-0");
    const tabs = screen.getAllByRole("tab");
    expect(tabs.length).toBeGreaterThanOrEqual(2);
    const compactNav = screen.getByRole("navigation", {
      name: "Page breadcrumbs",
    });
    expect(compactNav.className).toContain("shrink-0");
    expect(tablist.contains(compactNav)).toBe(false);
    expect(compactNav.textContent).toContain("Architecture");
    expect(compactNav.textContent).toContain("Storage & Sync");

    // 3. When aiHubOpen is true, TabBar displays quiet "AI" breadcrumb and hides Split / Outline buttons
    expect(
      screen.getByRole("button", { name: "Toggle Split View" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Toggle Outline and Backlinks" }),
    ).toBeTruthy();
    act(() => {
      useVaultStore.getState().openAiHub();
    });
    rerender(<TabBar />);
    const aiBreadcrumbs = screen.getByRole("navigation", {
      name: "Page breadcrumbs",
    });
    expect(aiBreadcrumbs.textContent?.trim()).toBe("AI");
    expect(
      screen.queryByRole("button", { name: "Toggle Split View" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Toggle Outline and Backlinks" }),
    ).toBeNull();
    act(() => {
      useVaultStore.getState().closeAiHub();
    });
    rerender(<TabBar />);
    expect(
      screen.getByRole("button", { name: "Toggle Split View" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Toggle Outline and Backlinks" }),
    ).toBeTruthy();

    // Clicking parent ancestor breadcrumb opens Architecture.md
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Open page Architecture" }),
      );
    });
    expect(readSpy).toHaveBeenCalledWith("Architecture.md");
  });

  it("test_window_controls_hidden_outside_tauri_and_invokes_window_actions_in_tauri", async () => {
    const { container, rerender } = render(<WindowControls />);
    expect(container.firstChild).toBeNull();

    vi.spyOn(tauriApi, "isTauriRuntime").mockReturnValue(true);
    const minSpy = vi.spyOn(tauriApi, "minimizeWindow").mockResolvedValue();
    const maxSpy = vi
      .spyOn(tauriApi, "toggleMaximizeWindow")
      .mockResolvedValue();
    const closeSpy = vi.spyOn(tauriApi, "closeWindow").mockResolvedValue();
    vi.spyOn(tauriApi, "isWindowMaximized")
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    rerender(<WindowControls />);

    const minBtn = await screen.findByRole("button", { name: "Minimize window" });
    const maxBtn = screen.getByRole("button", { name: "Maximize window" });
    const closeBtn = screen.getByRole("button", { name: "Close window" });

    fireEvent.click(minBtn);
    expect(minSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(maxBtn);
    });
    expect(maxSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Restore window" }),
      ).toBeTruthy();
    });

    fireEvent.click(closeBtn);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("test_new_page_and_hover_plus_create_untitled_immediately_and_focus_title", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-instant",
      app_data_dir: "D:/appdata/vh-instant",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([
      {
        rel_path: "Architecture.md",
        name: "Architecture.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
      {
        rel_path: "assets",
        name: "assets",
        is_dir: true,
        mtime_ms: 1000,
        children: [],
      },
    ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile").mockResolvedValue({
      rel_path: "Architecture.md",
      content: "---\ntitle: Architecture\n---\n\nBody\n",
      hash: "h-arch",
      mtime_ms: 1000,
    });
    const createSpy = vi
      .spyOn(tauriApi, "createNoteFile")
      .mockResolvedValueOnce({
        rel_path: "Untitled.md",
        content: "---\ntitle: \"Untitled\"\n---\n\n",
        hash: "h-u1",
        mtime_ms: 2000,
      })
      .mockResolvedValueOnce({
        rel_path: "Architecture/Untitled.md",
        content: "---\ntitle: \"Untitled\"\n---\n\n",
        hash: "h-u2",
        mtime_ms: 3000,
      });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
    });

    render(<Sidebar />);

    // 1. Clicking New Page creates Untitled immediately with no sidebar input popup & sets focusTitleTabId
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /New Page/i }));
    });
    expect(screen.queryByLabelText("New page title")).toBeNull();
    expect(createSpy).toHaveBeenNthCalledWith(1, "", "Untitled", null);
    const rootCreatedId = useVaultStore.getState().activeTabId;
    expect(rootCreatedId).toBeTruthy();
    expect(useEditorStore.getState().focusTitleTabId).toBe(rootCreatedId);

    // 2. Clicking hover + on Architecture creates sub-page Untitled immediately & sets focusTitleTabId
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Add sub-page to Architecture" }),
      );
    });
    expect(screen.queryByLabelText("New sub-page in Architecture")).toBeNull();
    expect(createSpy).toHaveBeenNthCalledWith(
      2,
      "Architecture",
      "Untitled",
      null,
    );
    const subCreatedId = useVaultStore.getState().activeTabId;
    expect(subCreatedId).toBeTruthy();
    expect(subCreatedId).not.toBe(rootCreatedId);
    expect(useEditorStore.getState().focusTitleTabId).toBe(subCreatedId);
  });

  it("test_page_header_enter_and_blur_auto_rename_untitled_and_tabbar_back_forward", async () => {
    const untitledTab: OpenNoteTab = {
      id: "tab-u1",
      relPath: "Untitled.md",
      title: "Untitled",
      icon: null,
      cover: null,
      fullWidth: false,
      content: "---\ntitle: \"Untitled\"\n---\n\n",
      savedContent: "---\ntitle: \"Untitled\"\n---\n\n",
      diskHash: "h-u1",
      diskMtimeMs: 1000,
      isDirty: false,
      isSaving: false,
      lastSavedAt: null,
      saveError: null,
      conflict: null,
      deletedOnDisk: false,
    };

    const syncSpy = vi.fn().mockResolvedValue({
      moved: true,
      fromRel: "Untitled.md",
      toRel: "Q1 Plan.md",
    });
    const navBackSpy = vi.fn().mockResolvedValue(true);
    const navForwardSpy = vi.fn().mockResolvedValue(true);
    const onOpenHistorySpy = vi.fn();
    const onRequestExportSpy = vi.fn();

    useVaultStore.setState({
      vaultPath: "D:/vault",
      openTabs: [untitledTab],
      activeTabId: untitledTab.id,
      navBackStack: [{ kind: "note", relPath: "Prev.md" }],
      navForwardStack: [],
      navCurrent: { kind: "note", relPath: "Untitled.md" },
      syncUntitledFilename: syncSpy,
      navigateBack: navBackSpy,
      navigateForward: navForwardSpy,
    });
    useEditorStore.setState({ focusTitleTabId: untitledTab.id });

    const focusCommandSpy = vi.fn();
    const mockEditor = {
      isDestroyed: false,
      commands: { focus: focusCommandSpy },
    } as unknown as Parameters<typeof registerTabEditor>[1];
    registerTabEditor(untitledTab.id, mockEditor, "primary");

    function Harness() {
      const tab = useVaultStore((s) =>
        s.openTabs.find((t) => t.id === untitledTab.id),
      );
      return (
        <div>
          <TabBar onOpenHistory={onOpenHistorySpy} />
          {tab && (
            <PageHeader tab={tab} onRequestExport={onRequestExportSpy} />
          )}
        </div>
      );
    }

    try {
      render(<Harness />);

      // Title auto-focused and cleared focusTitleTabId
      const titleInput = screen.getByLabelText("Page title") as HTMLInputElement;
      expect(document.activeElement).toBe(titleInput);
      expect(useEditorStore.getState().focusTitleTabId).toBeNull();

      // Typing updates live title, blur triggers syncUntitledFilename
      fireEvent.change(titleInput, { target: { value: "Q1 Plan" } });
      expect(useVaultStore.getState().openTabs[0].title).toBe("Q1 Plan");

      await act(async () => {
        fireEvent.blur(titleInput);
      });
      expect(syncSpy).toHaveBeenCalledWith(untitledTab.id, "Q1 Plan");

      // Enter triggers syncUntitledFilename AND focuses start of NotionEditor
      syncSpy.mockClear();
      await act(async () => {
        fireEvent.keyDown(titleInput, { key: "Enter" });
      });
      expect(syncSpy).toHaveBeenCalledWith(untitledTab.id, "Q1 Plan");
      expect(focusCommandSpy).toHaveBeenCalledWith("start");

      // Hover strip Export button calls onRequestExport
      fireEvent.click(screen.getByRole("button", { name: "Export" }));
      expect(onRequestExportSpy).toHaveBeenCalledTimes(1);

      // TabBar Back / Forward & History buttons
      const backBtn = screen.getByRole("button", {
        name: "Go Back",
      }) as HTMLButtonElement;
      const forwardBtn = screen.getByRole("button", {
        name: "Go Forward",
      }) as HTMLButtonElement;
      expect(backBtn.disabled).toBe(false);
      expect(forwardBtn.disabled).toBe(true);

      await act(async () => {
        fireEvent.click(backBtn);
      });
      expect(navBackSpy).toHaveBeenCalledTimes(1);

      act(() => {
        useVaultStore.setState({
          navBackStack: [],
          navForwardStack: [{ kind: "note", relPath: "Next.md" }],
        });
      });
      expect(backBtn.disabled).toBe(true);
      expect(forwardBtn.disabled).toBe(false);

      await act(async () => {
        fireEvent.click(forwardBtn);
      });
      expect(navForwardSpy).toHaveBeenCalledTimes(1);

      const historyBtn = screen.getByRole("button", { name: /History/i });
      fireEvent.click(historyBtn);
      expect(onOpenHistorySpy).toHaveBeenCalledTimes(1);
    } finally {
      registerTabEditor(untitledTab.id, null, "primary");
    }
  });

  it("test_command_palette_scrolls_active_item_and_runs_history_export_and_nav_actions", async () => {
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    const scrollMock = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollMock;

    const onOpenHistory = vi.fn();
    const onOpenExport = vi.fn();
    const navBackSpy = vi.fn().mockResolvedValue(true);
    const navForwardSpy = vi.fn().mockResolvedValue(true);

    useVaultStore.setState({
      vaultPath: "D:/vault",
      notesCatalog: Array.from({ length: 12 }, (_, idx) => ({
        relPath: `Note-${idx + 1}.md`,
        title: `Note ${idx + 1}`,
        icon: null,
        fileStem: `Note-${idx + 1}`,
      })),
      navBackStack: [{ kind: "note", relPath: "Note-1.md" }],
      navForwardStack: [{ kind: "note", relPath: "Note-2.md" }],
      navigateBack: navBackSpy,
      navigateForward: navForwardSpy,
    });
    useEditorStore.setState({ commandPaletteOpen: true });

    try {
      render(
        <CommandPalette
          onOpenHistory={onOpenHistory}
          onOpenExport={onOpenExport}
        />,
      );

      const searchInput = screen.getByLabelText("Search notes and commands");
      scrollMock.mockClear();

      fireEvent.keyDown(searchInput, { key: "ArrowDown" });
      await waitFor(() => {
        expect(scrollMock).toHaveBeenCalledWith({ block: "nearest" });
      });

      // Trigger Version History, Export Current Note..., Go Back, Go Forward
      fireEvent.change(searchInput, { target: { value: "> Version History" } });
      fireEvent.click(screen.getByRole("button", { name: /Version History/i }));
      expect(onOpenHistory).toHaveBeenCalledTimes(1);

      act(() => {
        useEditorStore.getState().setCommandPaletteOpen(true);
      });
      const input2 = screen.getByLabelText("Search notes and commands");
      fireEvent.change(input2, { target: { value: "> Export" } });
      fireEvent.click(
        screen.getByRole("button", { name: /Export Current Note/i }),
      );
      expect(onOpenExport).toHaveBeenCalledTimes(1);

      act(() => {
        useEditorStore.getState().setCommandPaletteOpen(true);
      });
      const input3 = screen.getByLabelText("Search notes and commands");
      fireEvent.change(input3, { target: { value: "> Go Back" } });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /Go Back/i }));
      });
      expect(navBackSpy).toHaveBeenCalledTimes(1);

      act(() => {
        useEditorStore.getState().setCommandPaletteOpen(true);
      });
      const input4 = screen.getByLabelText("Search notes and commands");
      fireEvent.change(input4, { target: { value: "> Go Forward" } });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /Go Forward/i }));
      });
      expect(navForwardSpy).toHaveBeenCalledTimes(1);

      // CommandPalette replaces "Toggle AI Assistant" with "Open AI Workspace"
      act(() => {
        useEditorStore.getState().setCommandPaletteOpen(true);
      });
      const input5 = screen.getByLabelText("Search notes and commands");
      fireEvent.change(input5, { target: { value: ">" } });
      expect(screen.queryByRole("button", { name: /Toggle AI Assistant/i })).toBeNull();
      fireEvent.click(
        screen.getByRole("button", { name: /Open AI Workspace/i }),
      );
      expect(useVaultStore.getState().aiHubOpen).toBe(true);
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("test_workspace_layout_multi_trigger_autosave_ctrl_s_manual_version_nav_keys_and_pre_ai", async () => {
    vi.useFakeTimers();
    vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "getFoldState").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    const writeSpy = vi
      .spyOn(tauriApi, "writeNoteFile")
      .mockImplementation(async (relPath) => ({
        rel_path: relPath,
        hash: `h-${Date.now()}`,
        mtime_ms: 2000,
      }));
    const saveVersionSpy = vi
      .spyOn(tauriApi, "saveNoteVersion")
      .mockResolvedValue(null);
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (_req, onEvent) => {
      queueMicrotask(() => {
        onEvent({ type: "tool_call_start", id: "tc-ws-1", name: "propose_note_edit" });
        onEvent({
          type: "tool_call_args_delta",
          id: "tc-ws-1",
          args_delta: JSON.stringify({ scope: "cursor", replacement_markdown: "AI output" }),
        });
        onEvent({ type: "tool_call_end", id: "tc-ws-1" });
        onEvent({ type: "done", stop_reason: "tool_calls" });
      });
      return "ws-preai-stream";
    });

    useAiStore.setState({
      providers: [
        {
          id: "prov-4",
          name: "OpenAI",
          kind: "openai_compatible",
          base_url: "https://api.openai.com/v1",
          model_id: "gpt-4o",
          context_window: 128000,
          temperature: 0.3,
          has_api_key: true,
          is_default: true,
          created_at: 1000,
          updated_at: 1000,
        },
      ],
      activeProviderId: "prov-4",
    });

    const navBackSpy = vi.fn().mockResolvedValue(true);
    const navForwardSpy = vi.fn().mockResolvedValue(true);

    const demoTab: OpenNoteTab = {
      id: "tab-ws",
      relPath: "notes/demo.md",
      title: "Demo",
      icon: null,
      cover: null,
      fullWidth: false,
      content: "---\ntitle: Demo\n---\n\nInitial text\n",
      savedContent: "---\ntitle: Demo\n---\n\nInitial text\n",
      diskHash: "h-1",
      diskMtimeMs: 1000,
      isDirty: false,
      isSaving: false,
      lastSavedAt: null,
      saveError: null,
      conflict: null,
      deletedOnDisk: false,
    };

    useVaultStore.setState({
      vaultPath: "D:/vault",
      vaultHash: "vh-ws4",
      openTabs: [demoTab],
      activeTabId: demoTab.id,
      focusedPane: "primary",
      navigateBack: navBackSpy,
      navigateForward: navForwardSpy,
    });

    render(<WorkspaceLayout />);

    // 1. Window blur flushes dirty note immediately
    act(() => {
      useVaultStore
        .getState()
        .markTabDirty(demoTab.id, "---\ntitle: Demo\n---\n\nBlur edit\n");
    });
    await act(async () => {
      fireEvent.blur(window);
    });
    expect(writeSpy).toHaveBeenCalledWith(
      "notes/demo.md",
      "---\ntitle: Demo\n---\n\nBlur edit\n",
    );

    // 2. Document visibilitychange: hidden flushes dirty note
    act(() => {
      useVaultStore
        .getState()
        .markTabDirty(demoTab.id, "---\ntitle: Demo\n---\n\nHidden edit\n");
    });
    const origVisibilityDescriptor = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState",
    );
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    try {
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    } finally {
      if (origVisibilityDescriptor) {
        Object.defineProperty(document, "visibilityState", origVisibilityDescriptor);
      } else {
        delete (document as unknown as Record<string, unknown>).visibilityState;
      }
    }
    expect(writeSpy).toHaveBeenCalledWith(
      "notes/demo.md",
      "---\ntitle: Demo\n---\n\nHidden edit\n",
    );

    // 3. 30-second periodic dirty safety flush
    act(() => {
      useVaultStore.setState((s) => ({
        openTabs: s.openTabs.map((t) =>
          t.id === demoTab.id
            ? {
                ...t,
                content: "---\ntitle: Demo\n---\n\nInterval edit\n",
                isDirty: true,
              }
            : t,
        ),
      }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(writeSpy).toHaveBeenCalledWith(
      "notes/demo.md",
      "---\ntitle: Demo\n---\n\nInterval edit\n",
    );

    // 4. Ctrl+S flushes dirty tab AND saves "manual" version snapshot
    act(() => {
      useVaultStore
        .getState()
        .markTabDirty(demoTab.id, "---\ntitle: Demo\n---\n\nManual save\n");
    });
    await act(async () => {
      fireEvent.keyDown(window, { key: "s", ctrlKey: true });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(writeSpy).toHaveBeenCalledWith(
      "notes/demo.md",
      "---\ntitle: Demo\n---\n\nManual save\n",
    );
    expect(saveVersionSpy).toHaveBeenCalledWith("notes/demo.md", "manual", null);

    // 5. Alt+ArrowLeft/Right and mouse button 3/4 navigate Back/Forward
    fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });
    fireEvent.keyDown(window, { key: "ArrowRight", altKey: true });
    fireEvent.mouseUp(window, { button: 3 });
    fireEvent.mouseUp(window, { button: 4 });
    expect(navBackSpy).toHaveBeenCalledTimes(2);
    expect(navForwardSpy).toHaveBeenCalledTimes(2);

    // 6. Ctrl+J fallback opens InNoteAiOverlay outside ProseMirror & Accept saves pre_ai snapshot
    vi.useRealTimers();
    const titleInput = screen.getByLabelText("Page title");
    titleInput.focus();
    await act(async () => {
      fireEvent.keyDown(titleInput, { key: "j", ctrlKey: true });
    });
    expect(
      await screen.findByRole("dialog", { name: "笔记 AI 助手" }),
    ).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^扩写润色$/i }));
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^采用全部修改$/i })).toBeTruthy();
    });
    const contentBeforeAccept = useVaultStore.getState().openTabs[0].content;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^采用全部修改$/i }));
    });
    expect(saveVersionSpy).toHaveBeenCalledWith(
      "notes/demo.md",
      "pre_ai",
      contentBeforeAccept,
    );

    // 7. Ctrl+J does not reopen InNoteAiOverlay when CommandPalette modal is open
    act(() => {
      useEditorStore.getState().setCommandPaletteOpen(true);
    });
    await act(async () => {
      fireEvent.keyDown(window, { key: "j", ctrlKey: true });
    });
    expect(
      screen.queryByRole("dialog", { name: "笔记 AI 助手" }),
    ).toBeNull();
  });

  it("test_tabbar_history_pageheader_export_modal_nav_guards_and_pre_ai_await_order", async () => {
    const tab: OpenNoteTab = {
      id: "tab-guards",
      relPath: "notes/demo.md",
      title: "Demo",
      icon: null,
      cover: null,
      fullWidth: false,
      content: "---\ntitle: Demo\n---\n\nInitial body\n",
      savedContent: "---\ntitle: Demo\n---\n\nInitial body\n",
      diskHash: "h-guard",
      diskMtimeMs: 1000,
      isDirty: false,
      isSaving: false,
      lastSavedAt: null,
      saveError: null,
      conflict: null,
      deletedOnDisk: false,
    };

    useVaultStore.setState({
      vaultPath: "D:/vault",
      vaultHash: "vh-guards",
      openTabs: [tab],
      activeTabId: tab.id,
      focusedPane: "primary",
      navBackStack: [{ kind: "note", relPath: "Prev.md" }],
      navForwardStack: [{ kind: "note", relPath: "Next.md" }],
      navCurrent: { kind: "note", relPath: "notes/demo.md" },
    });

    // 1. Optional callback guards: History (TabBar) & Export (PageHeader) hidden when omitted
    const { unmount } = render(
      <div>
        <TabBar />
        <PageHeader tab={tab} />
      </div>,
    );
    expect(
      screen.queryByRole("button", { name: /Version History|History/i }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Export" })).toBeNull();
    unmount();

    // 2. Modal guards block Alt+ArrowLeft/Right and mouse buttons 3/4, plus pre_ai uses live relPath before editor apply
    vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "getFoldState").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);

    let resolvePreAiSave!: () => void;
    const saveVersionSpy = vi
      .spyOn(tauriApi, "saveNoteVersion")
      .mockImplementation(
        () =>
          new Promise<null>((resolve) => {
            resolvePreAiSave = () => resolve(null);
          }),
      );

    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (_req, onEvent) => {
      queueMicrotask(() => {
        onEvent({ type: "tool_call_start", id: "tc-ws-2", name: "propose_note_edit" });
        onEvent({
          type: "tool_call_args_delta",
          id: "tc-ws-2",
          args_delta: JSON.stringify({ scope: "paragraph", replacement_markdown: "Updated AI text" }),
        });
        onEvent({ type: "tool_call_end", id: "tc-ws-2" });
        onEvent({ type: "done", stop_reason: "tool_calls" });
      });
      return "ws-preai-order";
    });

    useAiStore.setState({
      providers: [
        {
          id: "prov-guard",
          name: "OpenAI",
          kind: "openai_compatible",
          base_url: "https://api.openai.com/v1",
          model_id: "gpt-4o",
          context_window: 128000,
          temperature: 0.3,
          has_api_key: true,
          is_default: true,
          created_at: 1000,
          updated_at: 1000,
        },
      ],
      activeProviderId: "prov-guard",
    });

    const navBackSpy = vi.fn().mockResolvedValue(true);
    const navForwardSpy = vi.fn().mockResolvedValue(true);
    useVaultStore.setState({
      navigateBack: navBackSpy,
      navigateForward: navForwardSpy,
    });

    render(<WorkspaceLayout />);

    // Guard A: CommandPalette open blocks Alt+Left/Right and mouse 3/4
    act(() => {
      useEditorStore.getState().setCommandPaletteOpen(true);
    });
    fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });
    fireEvent.keyDown(window, { key: "ArrowRight", altKey: true });
    fireEvent.mouseUp(window, { button: 3 });
    fireEvent.mouseUp(window, { button: 4 });
    expect(navBackSpy).not.toHaveBeenCalled();
    expect(navForwardSpy).not.toHaveBeenCalled();

    act(() => {
      useEditorStore.getState().setCommandPaletteOpen(false);
    });

    // Guard B: Settings modal (Ctrl+,) blocks Alt+Left/Right, mouse 3/4, and Ctrl+J even when focus is outside dialog
    await act(async () => {
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    });
    fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });
    fireEvent.keyDown(window, { key: "ArrowRight", altKey: true });
    fireEvent.mouseUp(window, { button: 3 });
    fireEvent.mouseUp(window, { button: 4 });
    fireEvent.keyDown(window, { key: "j", ctrlKey: true });
    expect(navBackSpy).not.toHaveBeenCalled();
    expect(navForwardSpy).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("dialog", { name: "笔记 AI 助手" }),
    ).toBeNull();

    // Close Settings modal via Escape
    await act(async () => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // Guard C: Open InNoteAiOverlay ([role="dialog"]) blocks nav keys & mouse 3/4
    const titleInput = screen.getByLabelText("Page title");
    titleInput.focus();
    await act(async () => {
      fireEvent.keyDown(titleInput, { key: "j", ctrlKey: true });
    });
    expect(
      await screen.findByRole("dialog", { name: "笔记 AI 助手" }),
    ).toBeTruthy();

    fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });
    fireEvent.keyDown(window, { key: "ArrowRight", altKey: true });
    fireEvent.mouseUp(window, { button: 3 });
    fireEvent.mouseUp(window, { button: 4 });
    expect(navBackSpy).not.toHaveBeenCalled();
    expect(navForwardSpy).not.toHaveBeenCalled();

    // Rename currentTab.relPath while InNoteAiOverlay is open to prove live currentTab.relPath is used
    act(() => {
      useVaultStore.setState((s) => ({
        openTabs: s.openTabs.map((t) =>
          t.id === tab.id ? { ...t, relPath: "notes/renamed-live.md" } : t,
        ),
      }));
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^扩写润色$/i }));
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^采用全部修改$/i })).toBeTruthy();
    });

    await waitFor(() => {
      expect(getTabEditor(tab.id, "primary")).not.toBeNull();
    });
    const editor = getTabEditor(tab.id, "primary")!;
    const dispatchSpy = vi.spyOn(editor.view, "dispatch");
    const contentBeforeAccept = useVaultStore.getState().openTabs[0].content;

    // Click 采用全部修改 while saveNoteVersion is deferred
    fireEvent.click(screen.getByRole("button", { name: /^采用全部修改$/i }));

    expect(saveVersionSpy).toHaveBeenCalledTimes(1);
    expect(saveVersionSpy).toHaveBeenCalledWith(
      "notes/renamed-live.md",
      "pre_ai",
      contentBeforeAccept,
    );
    // Editor dispatch & overlay close must wait for saveNoteVersion to resolve first
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(
      screen.getByRole("dialog", { name: "笔记 AI 助手" }),
    ).toBeTruthy();

    await act(async () => {
      resolvePreAiSave();
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(dispatchSpy).toHaveBeenCalled();
      expect(editor.getText()).toContain("Updated AI text");
      expect(
        screen.queryByRole("dialog", { name: "笔记 AI 助手" }),
      ).toBeNull();
    });
  });

  it("test_sidebar_first_click_resists_micro_drift_row_padding_and_tree_shift_while_pointer_drag_reparents", async () => {
    const origOpenNoteTab = useVaultStore.getState().openNoteTab;
    const origMoveOrRenamePageNode = useVaultStore.getState().moveOrRenamePageNode;
    const origToggleFavorite = useVaultStore.getState().toggleFavorite;

    const openNoteSpy = vi.fn().mockResolvedValue(null);
    const moveSpy = vi.fn().mockResolvedValue({
      moved: true,
      fromRel: "Alpha.md",
      toRel: "Architecture/Alpha.md",
    });
    const toggleFavSpy = vi.fn().mockResolvedValue(undefined);

    const initialTree: tauriApi.VaultTreeNode[] = [
      {
        name: "Alpha.md",
        rel_path: "Alpha.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
      {
        name: "Architecture.md",
        rel_path: "Architecture.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
      {
        name: "Architecture",
        rel_path: "Architecture",
        is_dir: true,
        mtime_ms: 1000,
        children: [
          {
            name: "Storage.md",
            rel_path: "Architecture/Storage.md",
            is_dir: false,
            mtime_ms: 1000,
            children: [],
          },
        ],
      },
    ];

    useVaultStore.setState({
      vaultPath: "D:/vault",
      vaultHash: "vh-sidebar-click",
      tree: initialTree,
      favorites: ["Alpha.md"],
      notesCatalog: [
        { relPath: "Alpha.md", title: "Alpha" },
        { relPath: "Architecture.md", title: "Architecture" },
        { relPath: "Architecture/Storage.md", title: "Storage" },
      ],
      openTabs: [],
      activeTabId: null,
      openNoteTab: openNoteSpy,
      moveOrRenamePageNode: moveSpy,
      toggleFavorite: toggleFavSpy,
    });

    try {
      const { container } = render(<Sidebar />);
      const alphaRow = container.querySelector(
        '[data-page-dir="Alpha"]',
      ) as HTMLElement;
      const archRow = container.querySelector(
        '[data-page-dir="Architecture"]',
      ) as HTMLElement;
      expect(alphaRow).toBeTruthy();
      expect(archRow).toBeTruthy();

      // 1. Native HTML5 draggable attribute is removed so micro-drift cannot hijack clicks
      expect(alphaRow.getAttribute("draggable")).toBeNull();

      // 2. Micro-drift (< 8px) during pointer press on outer row padding opens on 1st click,
      //    and immediate trailing native click is deduplicated (called once, not twice)
      fireEvent.pointerDown(alphaRow, {
        button: 0,
        pointerId: 1,
        clientX: 40,
        clientY: 120,
      });
      fireEvent.pointerMove(window, {
        pointerId: 1,
        clientX: 44,
        clientY: 123,
      });
      fireEvent.pointerUp(window, {
        button: 0,
        pointerId: 1,
        clientX: 44,
        clientY: 123,
      });
      fireEvent.click(alphaRow);

      expect(openNoteSpy).toHaveBeenCalledTimes(1);
      expect(openNoteSpy).toHaveBeenCalledWith("Alpha.md");
      expect(moveSpy).not.toHaveBeenCalled();

      // 3. Even if Sidebar tree re-orders mid-click (e.g. from PageHeader onBlur rename),
      //    releasing pointer still opens the originally pressed page on 1st click
      openNoteSpy.mockClear();
      fireEvent.pointerDown(archRow, {
        button: 0,
        pointerId: 2,
        clientX: 40,
        clientY: 150,
      });
      act(() => {
        useVaultStore.setState({
          tree: [
            {
              name: "AAA-Renamed.md",
              rel_path: "AAA-Renamed.md",
              is_dir: false,
              mtime_ms: 1000,
              children: [],
            },
            ...initialTree,
          ],
        });
      });
      fireEvent.pointerUp(window, {
        button: 0,
        pointerId: 2,
        clientX: 41,
        clientY: 151,
      });
      expect(openNoteSpy).toHaveBeenCalledTimes(1);
      expect(openNoteSpy).toHaveBeenCalledWith("Architecture.md");

      // 4. Clicking chevron & Favorites Remove X action buttons do NOT open the page
      openNoteSpy.mockClear();
      const chevronBtn = screen.getByRole("button", {
        name: /Collapse Architecture|Expand Architecture/i,
      });
      fireEvent.pointerDown(chevronBtn, { button: 0, pointerId: 3 });
      fireEvent.pointerUp(window, { button: 0, pointerId: 3 });
      fireEvent.click(chevronBtn);
      expect(openNoteSpy).not.toHaveBeenCalled();

      const removeFavBtn = screen.getByRole("button", {
        name: "Remove Alpha from favorites",
      });
      fireEvent.click(removeFavBtn);
      expect(toggleFavSpy).toHaveBeenCalledWith("Alpha.md");
      expect(openNoteSpy).not.toHaveBeenCalled();

      // 5. Intentional pointer drag (>= 8px) reparents page onto target without opening either page
      const origElementsFromPoint = document.elementsFromPoint;
      const latestAlphaRow = container.querySelector(
        '[data-page-dir="Alpha"]',
      ) as HTMLElement;
      const latestArchRow = container.querySelector(
        '[data-page-dir="Architecture"]',
      ) as HTMLElement;
      document.elementsFromPoint = vi.fn().mockReturnValue([latestArchRow]);
      try {
        fireEvent.pointerDown(latestAlphaRow, {
          button: 0,
          pointerId: 4,
          clientX: 40,
          clientY: 120,
        });
        fireEvent.pointerMove(window, {
          pointerId: 4,
          clientX: 40,
          clientY: 165,
        });
        expect(screen.getByTestId("sidebar-drag-ghost").textContent).toBe("Alpha");
        expect(latestArchRow.getAttribute("data-drag-over")).toBe("true");

        await act(async () => {
          fireEvent.pointerUp(window, {
            button: 0,
            pointerId: 4,
            clientX: 40,
            clientY: 165,
          });
        });

        expect(moveSpy).toHaveBeenCalledTimes(1);
        expect(moveSpy).toHaveBeenCalledWith(
          expect.objectContaining({ childDirRel: "Alpha" }),
          { targetParentDirRel: "Architecture" },
        );
        expect(openNoteSpy).not.toHaveBeenCalled();

        // 6. Escape cancels active drag cleanly AND releasing on source row does not open page
        moveSpy.mockClear();
        fireEvent.pointerDown(latestAlphaRow, {
          button: 0,
          pointerId: 5,
          clientX: 40,
          clientY: 120,
        });
        fireEvent.pointerMove(window, {
          pointerId: 5,
          clientX: 60,
          clientY: 120,
        });
        expect(screen.getByTestId("sidebar-drag-ghost")).toBeTruthy();
        fireEvent.keyDown(window, { key: "Escape" });
        expect(screen.queryByTestId("sidebar-drag-ghost")).toBeNull();
        expect(latestArchRow.getAttribute("data-drag-over")).toBe("false");
        fireEvent.pointerUp(window, {
          button: 0,
          pointerId: 5,
          clientX: 40,
          clientY: 120,
        });
        fireEvent.click(latestAlphaRow);
        expect(moveSpy).not.toHaveBeenCalled();
        expect(openNoteSpy).not.toHaveBeenCalled();

        // 7. Window blur during drag cleans up ghost pill & drop highlight cleanly
        fireEvent.pointerDown(latestAlphaRow, {
          button: 0,
          pointerId: 6,
          clientX: 40,
          clientY: 120,
        });
        fireEvent.pointerMove(window, {
          pointerId: 6,
          clientX: 40,
          clientY: 165,
        });
        expect(screen.getByTestId("sidebar-drag-ghost")).toBeTruthy();
        fireEvent.blur(window);
        expect(screen.queryByTestId("sidebar-drag-ghost")).toBeNull();
        expect(latestArchRow.getAttribute("data-drag-over")).toBe("false");
      } finally {
        document.elementsFromPoint = origElementsFromPoint;
      }

      // 8. openNoteTab rejection surfaces an error toast instead of failing silently
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      openNoteSpy.mockRejectedValueOnce(new Error("Disk read failed"));
      const latestAlphaRow2 = container.querySelector(
        '[data-page-dir="Alpha"]',
      ) as HTMLElement;
      await act(async () => {
        fireEvent.click(latestAlphaRow2);
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(useEditorStore.getState().statusToast?.message).toContain(
          "Disk read failed",
        );
      });
    } finally {
      useVaultStore.setState({
        openNoteTab: origOpenNoteTab,
        moveOrRenamePageNode: origMoveOrRenamePageNode,
        toggleFavorite: origToggleFavorite,
      });
    }
  });

  it("Sidebar renders Open Files in Vault and Zero-Vault modes, adapts header/menu, and hides Vault-only actions when vaultPath is null", async () => {
    const extTab: OpenNoteTab = {
      id: "tab-ext-sb",
      sourceKind: "external",
      externalId: "ext-sb-1",
      externalPath: "C:/Desktop/Notes.md",
      relPath: "external:ext-sb-1",
      title: "Notes",
      icon: null,
      cover: null,
      fullWidth: false,
      content: "# Notes\n",
      savedContent: "# Notes\n",
      diskHash: "h-sb-1",
      diskMtimeMs: 1000,
      isDirty: true,
      isSaving: false,
      lastSavedAt: null,
      saveError: null,
      conflict: null,
      deletedOnDisk: false,
      contentRevision: 1,
    };

    // 1. Zero-Vault mode (vaultPath === null)
    useVaultStore.setState({
      vaultPath: null,
      vaultHash: null,
      openTabs: [extTab],
      activeTabId: extTab.id,
      recentVaults: [
        {
          vault_hash: "rv-1",
          root_path: "D:/MyVault",
          display_name: "MyVault",
          last_opened_at: 1000,
        },
      ],
    });

    const { rerender } = render(<Sidebar />);
    expect(screen.getByText("Standalone Files")).toBeTruthy();
    expect(screen.getByText("Open Files")).toBeTruthy();
    expect(screen.getByText("Notes")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^New Page$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^AI$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Vault Table view" })).toBeNull();

    // Switcher dropdown offers Open Vault Folder..., Create New Vault..., Recent Vaults
    fireEvent.click(screen.getByRole("button", { name: /Standalone Files/i }));
    expect(screen.getByText("Open Vault Folder...")).toBeTruthy();
    expect(screen.getByText("Create New Vault...")).toBeTruthy();
    expect(screen.getByText("MyVault")).toBeTruthy();
    // Close dropdown before switching state
    fireEvent.click(screen.getByRole("button", { name: /Standalone Files/i }));

    // 2. Vault open alongside external tab -> shows Open Files AND labels vault close as "Close Vault"
    act(() => {
      useVaultStore.setState({
        vaultPath: "D:/MyVault",
        vaultHash: "rv-1",
        openTabs: [extTab],
        activeTabId: extTab.id,
      });
    });
    rerender(<Sidebar />);
    expect(screen.getByText("Open Files")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^MyVault$/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^New Page$/i })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^MyVault$/i }));
    expect(screen.getByText("Close Vault")).toBeTruthy();
    expect(screen.queryByText("Return to Welcome Screen")).toBeNull();
  });

  it("WorkspaceLayout wires Split 150ms debounced passive preview, scroll sync, Ctrl+Shift+M, external isolation, and window-close guard banner", async () => {
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
    const saveVersionSpy = vi
      .spyOn(tauriApi, "saveNoteVersion")
      .mockResolvedValue(null);
    const getBacklinksSpy = vi
      .spyOn(tauriApi, "getBacklinks")
      .mockResolvedValue([]);
    const forceCloseSpy = vi
      .spyOn(tauriApi, "forceCloseWindow")
      .mockResolvedValue();

    let registeredCloseFlush: (() => Promise<boolean>) | null = null;
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockImplementation(async (cb) => {
      registeredCloseFlush = cb;
      return () => {};
    });

    const extTab: OpenNoteTab = {
      id: "tab-ext-split",
      sourceKind: "external",
      externalId: "ext-split-1",
      externalPath: "C:/Desktop/Spec.md",
      relPath: "external:ext-split-1",
      title: "Spec",
      icon: null,
      cover: null,
      fullWidth: false,
      content: "# Spec Heading\n\n```database\nview: table\n```\n\nSee [[OtherNote]].\n",
      savedContent:
        "# Spec Heading\n\n```database\nview: table\n```\n\nSee [[OtherNote]].\n",
      diskHash: "h-sp-1",
      diskMtimeMs: 1000,
      isDirty: false,
      isSaving: false,
      lastSavedAt: null,
      saveError: null,
      conflict: null,
      deletedOnDisk: false,
      contentRevision: 0,
    };

    useVaultStore.setState({
      vaultPath: null,
      vaultHash: null,
      openTabs: [extTab],
      activeTabId: extTab.id,
    });
    useEditorStore.setState({
      editorViewMode: "visual",
      rightDrawerOpen: true,
      rightDrawerTab: "backlinks",
    });

    render(<WorkspaceLayout />);

    // External database embed renders read-only notice and Backlinks drawer skips getBacklinks
    const dbNotice = await screen.findByTestId("external-database-notice");
    expect(dbNotice.textContent).toContain("Database embeds require a Vault");
    expect(
      screen.getByText("Backlinks are available for notes inside a Vault."),
    ).toBeTruthy();
    expect(getBacklinksSpy).not.toHaveBeenCalled();

    // Clicking a wikilink in an external tab shows non-destructive info toast
    const wikiNode = await screen.findByText("OtherNote");
    fireEvent.click(wikiNode);
    expect(useEditorStore.getState().statusToast?.message).toContain(
      "Import this file into a Vault to use wikilinks.",
    );

    // In-Note AI (Ctrl+J) opens cleanly in Zero-Vault mode on an external tab
    fireEvent.keyDown(window, { key: "j", ctrlKey: true });
    expect(
      await screen.findByRole("dialog", { name: /AI/i }),
    ).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });

    // Ctrl+S on external tab skips saveNoteVersion
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    await act(async () => {
      await Promise.resolve();
    });
    expect(saveVersionSpy).not.toHaveBeenCalled();

    // Ctrl+Shift+M cycles Visual -> Split -> Source -> Visual
    fireEvent.keyDown(window, { key: "M", ctrlKey: true, shiftKey: true });
    expect(useEditorStore.getState().editorViewMode).toBe("split");

    // In Split mode: MarkdownSourceEditor and passive preview pane are both visible
    const sourceArea = screen.getByLabelText(
      "Markdown source editor",
    ) as HTMLTextAreaElement;
    const previewPane = screen.getByTestId("split-preview-pane");
    expect(sourceArea).toBeTruthy();
    expect(previewPane).toBeTruthy();

    // Scroll ratio sync from source editor drives preview pane scrollTop
    Object.defineProperty(sourceArea, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(sourceArea, "clientHeight", { value: 200, configurable: true });
    Object.defineProperty(sourceArea, "scrollTop", { value: 400, writable: true, configurable: true });
    Object.defineProperty(previewPane, "scrollHeight", { value: 1200, configurable: true });
    Object.defineProperty(previewPane, "clientHeight", { value: 200, configurable: true });
    Object.defineProperty(previewPane, "scrollTop", { value: 0, writable: true, configurable: true });
    fireEvent.scroll(sourceArea);
    expect(previewPane.scrollTop).toBe(500);

    // 150ms debounced preview update reflects Source edits without mutating buffer back
    vi.useFakeTimers();
    fireEvent.change(sourceArea, {
      target: { value: "# Updated Split Title\n\nLive body text\n" },
    });
    expect(useVaultStore.getState().openTabs[0].content).toBe(
      "# Updated Split Title\n\nLive body text\n",
    );
    await act(async () => {
      vi.advanceTimersByTime(160);
    });
    expect(previewPane.textContent).toContain("Updated Split Title");
    vi.useRealTimers();

    // Ctrl+Shift+M again -> Source mode (preview pane unmounts)
    fireEvent.keyDown(window, { key: "M", ctrlKey: true, shiftKey: true });
    expect(useEditorStore.getState().editorViewMode).toBe("source");
    expect(screen.queryByTestId("split-preview-pane")).toBeNull();

    // CommandPalette exposes Open .md File & Switch Editor Mode, and hides Export on external tab
    useEditorStore.setState({ commandPaletteOpen: true });
    expect(await screen.findByText(/Open \.md File/i)).toBeTruthy();
    expect(screen.getByText(/Switch Editor Mode/i)).toBeTruthy();
    expect(screen.queryByText(/Export Current Note/i)).toBeNull();
    useEditorStore.setState({ commandPaletteOpen: false });

    // Window-Close Guard banner appears when flushSaveForWindowClose returns false
    act(() => {
      useVaultStore.setState((s) => ({
        openTabs: s.openTabs.map((t) =>
          t.id === extTab.id
            ? {
                ...t,
                conflict: {
                  diskContent: "disk",
                  diskHash: "h-conflict",
                  diskMtimeMs: 2000,
                  detectedAt: Date.now(),
                },
              }
            : t,
        ),
      }));
    });

    await act(async () => {
      const canClose = await registeredCloseFlush?.();
      expect(canClose).toBe(false);
    });

    expect(screen.getByTestId("window-close-guard-banner")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /Stay & Resolve/i }),
    ).toBeTruthy();
    const discardBtn = screen.getByRole("button", {
      name: /Discard Unsaved & Close Window/i,
    });
    fireEvent.click(discardBtn);
    expect(forceCloseSpy).toHaveBeenCalledTimes(1);
  });

  it("scrolls Split preview on Outline heading click, guards Ctrl+J in Split/Source mode, and skips Vault fold IPC on external Visual tab", async () => {
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});
    const getFoldSpy = vi.spyOn(tauriApi, "getFoldState").mockResolvedValue([]);
    const setFoldSpy = vi.spyOn(tauriApi, "setFoldState").mockResolvedValue();

    const scrollIntoViewSpy = vi.fn();

    const extTab: OpenNoteTab = {
      id: "tab-ext-outline-split",
      sourceKind: "external",
      externalId: "ext-outline-1",
      externalPath: "C:/Desktop/OutlineDoc.md",
      relPath: "external:ext-outline-1",
      title: "OutlineDoc",
      icon: null,
      cover: null,
      fullWidth: false,
      content: "# First Heading\n\nIntro\n\n## Second Section\n\nDetails\n",
      savedContent:
        "# First Heading\n\nIntro\n\n## Second Section\n\nDetails\n",
      diskHash: "h-out-1",
      diskMtimeMs: 1000,
      isDirty: false,
      isSaving: false,
      lastSavedAt: null,
      saveError: null,
      conflict: null,
      deletedOnDisk: false,
      contentRevision: 0,
    };

    useVaultStore.setState({
      vaultPath: null,
      vaultHash: null,
      openTabs: [extTab],
      activeTabId: extTab.id,
    });
    useEditorStore.setState({
      editorViewMode: "visual",
      rightDrawerOpen: true,
      rightDrawerTab: "outline",
    });

    render(<WorkspaceLayout />);

    // External Visual tab skips Vault getFoldState/setFoldState
    await waitFor(() => {
      expect(screen.getByText("Second Section")).toBeTruthy();
    });
    expect(getFoldSpy).not.toHaveBeenCalled();
    expect(setFoldSpy).not.toHaveBeenCalled();

    // Switch to Split mode -> Ctrl+J shows toast instead of mounting InNoteAiOverlay
    act(() => {
      void useEditorStore.getState().setEditorViewMode("split");
    });
    await waitFor(() => {
      expect(screen.getByTestId("split-preview-pane")).toBeTruthy();
    });

    fireEvent.keyDown(window, { key: "j", ctrlKey: true });
    expect(useEditorStore.getState().statusToast?.message).toBe(
      "Switch to Visual mode to use In-Note AI",
    );
    expect(screen.queryByRole("dialog", { name: /AI/i })).toBeNull();

    // Clicking heading in OutlineBacklinksDrawer invokes Split preview scroll handler
    expect(getTabEditor(extTab.id, "primary")).toBeNull();
    const previewHeadingEl = screen
      .getByTestId("split-preview-pane")
      .querySelector("h2") as HTMLElement | null;
    expect(previewHeadingEl).toBeTruthy();
    previewHeadingEl!.scrollIntoView = scrollIntoViewSpy;
    const outlineBtn = await screen.findByRole("button", {
      name: /^Second Section$/i,
    });
    fireEvent.click(outlineBtn);
    expect(scrollIntoViewSpy).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "start",
    });
  });

  it("F-006 & F-007 & F-005 UI: Split preview chrome stays on debounced previewRaw snapshot, Split grid uses @container + @[760px]:grid-cols-2, and vaultTransitioning sets Vault editors readOnly while keeping external editable", async () => {
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});

    const vaultTab: OpenNoteTab = {
      id: "tab-split-chrome",
      sourceKind: "vault",
      relPath: "Specs/Design.md",
      title: "Original Snapshot Title",
      icon: null,
      cover: "gradient:mist",
      fullWidth: false,
      content:
        "---\ntitle: Original Snapshot Title\ncover: gradient:mist\n---\n\nOld body\n",
      savedContent:
        "---\ntitle: Original Snapshot Title\ncover: gradient:mist\n---\n\nOld body\n",
      diskHash: "h-sc-1",
      diskMtimeMs: 1000,
      isDirty: false,
      isSaving: false,
      lastSavedAt: null,
      saveError: null,
      conflict: null,
      deletedOnDisk: false,
      contentRevision: 0,
    };

    const extTab: OpenNoteTab = {
      id: "tab-ext-frozen-check",
      sourceKind: "external",
      externalId: "ext-fc-1",
      externalPath: "C:/Desktop/Free.md",
      relPath: "external:ext-fc-1",
      title: "Free",
      icon: null,
      cover: null,
      fullWidth: false,
      content: "# Free External\n",
      savedContent: "# Free External\n",
      diskHash: "h-fc-1",
      diskMtimeMs: 1000,
      isDirty: false,
      isSaving: false,
      lastSavedAt: null,
      saveError: null,
      conflict: null,
      deletedOnDisk: false,
      contentRevision: 0,
    };

    useVaultStore.setState({
      vaultPath: "D:/vault",
      vaultHash: "vh-split-chrome",
      openTabs: [vaultTab, extTab],
      activeTabId: vaultTab.id,
      splitTabId: extTab.id,
      focusedPane: "primary",
      vaultTransitioning: false,
    });
    useEditorStore.setState({
      editorViewMode: "split",
      sidebarOpen: true,
      rightDrawerOpen: false,
    });

    const { container } = render(<WorkspaceLayout />);

    // 1. F-007: Individual note pane wrapper uses @container and Split grid uses @[760px]:grid-cols-2 (not lg:grid-cols-2)
    const splitGrids = screen.getAllByTestId("markdown-split-grid");
    expect(splitGrids.length).toBe(2);
    const primarySplitGrid = splitGrids[0];
    expect(primarySplitGrid.className).toContain("@[760px]:grid-cols-2");
    expect(primarySplitGrid.className).toContain("@[760px]:divide-x");
    expect(primarySplitGrid.className).toContain("@[760px]:divide-y-0");
    expect(primarySplitGrid.className).not.toContain("lg:grid-cols-2");
    const primaryPaneSection = primarySplitGrid.closest("section");
    expect(primaryPaneSection?.className).toContain("@container");

    // 2. F-006: Live tab metadata updates ahead of 150ms debounce MUST NOT leak into preview chrome
    const sourceEditors = screen.getAllByLabelText(
      "Markdown source editor",
    ) as HTMLTextAreaElement[];
    const primarySource = sourceEditors[0];
    const primaryPreviewPane = screen.getAllByTestId("split-preview-pane")[0];

    expect(primaryPreviewPane.querySelector("h1")?.textContent).toBe(
      "Original Snapshot Title",
    );
    expect(primaryPreviewPane.innerHTML).toContain("linear-gradient(135deg, rgb(242, 243, 245)");

    vi.useFakeTimers();
    // Change frontmatter to remove cover, switch to fullWidth, and replace title via H1 only (no fm title)
    const nextRaw = "---\nstatus: updated\nfullWidth: true\n---\n\n# Live H1 Title\n\nUpdated body\n";
    fireEvent.change(primarySource, { target: { value: nextRaw } });

    // Live tab updated immediately, but before 150ms debounce preview chrome MUST remain on snapshot!
    expect(useVaultStore.getState().openTabs[0].title).toBe("Live H1 Title");
    expect(useVaultStore.getState().openTabs[0].cover).toBeNull();
    expect(useVaultStore.getState().openTabs[0].fullWidth).toBe(true);

    expect(primaryPreviewPane.querySelector("h1")?.textContent).toBe(
      "Original Snapshot Title",
    );
    expect(primaryPreviewPane.innerHTML).toContain("linear-gradient(135deg, rgb(242, 243, 245)");
    expect(primaryPreviewPane.innerHTML).toContain("max-w-[680px]");

    // After 150ms debounce, preview chrome updates atomically with previewRaw!
    await act(async () => {
      vi.advanceTimersByTime(160);
    });
    expect(primaryPreviewPane.querySelector("h1")?.textContent).toBe(
      "Live H1 Title",
    );
    expect(primaryPreviewPane.innerHTML).not.toContain("linear-gradient(135deg, rgb(242, 243, 245)");
    expect(primaryPreviewPane.innerHTML).not.toContain("max-w-[680px]");
    vi.useRealTimers();

    // 3. F-005 UI: When vaultTransitioning=true, Vault pane editor becomes readOnly while external pane stays editable
    const externalSource = sourceEditors[1];
    expect(primarySource.readOnly).toBe(false);
    expect(externalSource.readOnly).toBe(false);

    act(() => {
      useVaultStore.setState({ vaultTransitioning: true });
    });
    expect(primarySource.readOnly).toBe(true);
    expect(externalSource.readOnly).toBe(false);
    expect(container.querySelectorAll("section").length).toBe(2);

    act(() => {
      useVaultStore.setState({ vaultTransitioning: false });
    });
    expect(primarySource.readOnly).toBe(false);
  });
});
