import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as tauriApi from "../../../lib/tauri";
import { useEditorStore } from "../../../stores/editorStore";
import { type OpenNoteTab, useVaultStore } from "../../../stores/vaultStore";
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

describe("PageHeader, PropertiesBar, TabBar, WindowControls & Notion Sidebar", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useVaultStore.getState().resetStore?.();
    useEditorStore.setState({
      tabsEnabled: false,
      sidebarOpen: true,
      rightDrawerOpen: false,
      rightAiPanelOpen: false,
      commandPaletteOpen: false,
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

    // Hover + creates a sub-page directly inside Architecture
    fireEvent.click(
      screen.getByRole("button", { name: "Add sub-page to Architecture" }),
    );
    const subInput = screen.getByLabelText("New sub-page in Architecture");
    fireEvent.change(subInput, { target: { value: "Data Flow" } });
    await act(async () => {
      fireEvent.submit(subInput.closest("form")!);
    });
    expect(createSpy).toHaveBeenCalledWith("Architecture", "Data Flow", null);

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

    // 1. Default tabsEnabled: false -> pure clickable breadcrumbs, no role="tab", no Search button
    useEditorStore.setState({ tabsEnabled: false });
    const { rerender } = render(<TabBar hasAiPanel />);

    expect(screen.queryAllByRole("tab")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /Open Command Palette/i })).toBeNull();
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
    rerender(<TabBar hasAiPanel />);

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
});
