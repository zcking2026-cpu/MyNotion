import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { CommandPalette } from "./components/workspace/CommandPalette";
import { OutlineBacklinksDrawer } from "./components/workspace/OutlineBacklinksDrawer";
import { WorkspaceLayout } from "./components/workspace/WorkspaceLayout";
import * as tauriApi from "./lib/tauri";
import { useAiStore } from "./stores/aiStore";
import {
  getTabEditor,
  registerTabEditor,
  useEditorStore,
} from "./stores/editorStore";
import { useMcpStore } from "./stores/mcpStore";
import { useVaultStore } from "./stores/vaultStore";

describe("App shell", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useAiStore.getState().resetStore();
    useMcpStore.getState().resetStore();
    useVaultStore.getState().resetStore?.();
    useEditorStore.setState({
      theme: "light",
      tabsEnabled: false,
      sidebarOpen: true,
      rightDrawerOpen: false,
      rightDrawerTab: "outline",
      commandPaletteOpen: false,
      headingsByTab: {},
      aiWorkspaceShortcut: "Ctrl+Shift+I",
      inNoteAiShortcut: "Ctrl+J",
    });
    useEditorStore.getState().clearToast();
  });

  it("renders MyNotion onboarding title, airy WelcomeScreen actions, theme toggle, and Tauri window controls", async () => {
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "getRecentVaults").mockResolvedValue([]);
    vi.spyOn(tauriApi, "setGlobalSetting").mockResolvedValue();

    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<App />);
    });
    expect(screen.getByText("MyNotion")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /Open Existing Folder/i }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /Create New Vault/i }),
    ).toBeTruthy();
    // Window controls are hidden outside Tauri runtime
    expect(screen.queryByRole("button", { name: "Minimize window" })).toBeNull();

    // Theme toggle works cleanly on WelcomeScreen
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Toggle Light/Dark theme" }),
      );
    });
    expect(useEditorStore.getState().theme).toBe("dark");

    // In Tauri runtime, WelcomeScreen top bar exposes frameless WindowControls
    vi.spyOn(tauriApi, "isTauriRuntime").mockReturnValue(true);
    vi.spyOn(tauriApi, "isWindowMaximized").mockResolvedValue(false);
    vi.spyOn(tauriApi, "getAppHealth").mockResolvedValue({
      version: "0.1.0",
      platform: "windows",
    });

    await act(async () => {
      view.rerender(<App />);
    });
    expect(
      await screen.findByRole("button", { name: "Minimize window" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close window" })).toBeTruthy();
  });

  it("opens General settings from Sidebar footer and Ctrl+, while AI Panel opens AI Models", async () => {
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});
    useVaultStore.setState({ vaultPath: "D:/vault", vaultHash: "vh-app-test" });

    render(<WorkspaceLayout />);

    // 1. Sidebar footer Settings button opens General tab
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    await waitFor(() => {
      expect(
        screen.getByRole("tab", { name: "General" }).getAttribute("aria-selected"),
      ).toBe("true");
    });
    expect(
      screen.getByRole("switch", { name: "Navigation Tabs" }),
    ).toBeTruthy();

    // Switch manually to MCP tab then close, then verify Ctrl+, opens General again
    fireEvent.click(screen.getByRole("tab", { name: "MCP Servers" }));
    fireEvent.click(screen.getByRole("button", { name: "Close Settings" }));

    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    await waitFor(() => {
      expect(
        screen.getByRole("tab", { name: "General" }).getAttribute("aria-selected"),
      ).toBe("true");
    });
    fireEvent.click(screen.getByRole("button", { name: "Close Settings" }));

    // 2. Left Sidebar AI Workspace "Configure Model" pill opens AI Models ("llm") tab and "0 MCP" opens MCP Servers ("mcp") tab
    fireEvent.click(screen.getByRole("button", { name: /^AI$/i }));
    const configureModelBtn = await screen.findByRole("button", {
      name: "Configure Model",
    });
    expect(screen.queryByRole("button", { name: "Add Model" })).toBeNull();
    await act(async () => {
      fireEvent.click(configureModelBtn);
    });
    await waitFor(() => {
      expect(
        screen.getByRole("tab", { name: "AI Models" }).getAttribute("aria-selected"),
      ).toBe("true");
    });
    fireEvent.click(screen.getByRole("button", { name: "Close Settings" }));

    const mcpPillBtn = screen.getByRole("button", {
      name: "Active MCP servers: 0",
    });
    await act(async () => {
      fireEvent.click(mcpPillBtn);
    });
    await waitFor(() => {
      expect(
        screen.getByRole("tab", { name: "MCP Servers" }).getAttribute("aria-selected"),
      ).toBe("true");
    });
  });

  it("renders CommandPalette without decorative emojis and shows word/char stats in OutlineBacklinksDrawer", async () => {
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([
      {
        rel_path: "Architecture.md",
        title: "Architecture",
        icon: "🧱",
        snippet: "Local <mark>Markdown</mark> engine",
        score: 1,
        tags: ["design"],
        frontmatter: {},
      },
    ]);
    vi.spyOn(tauriApi, "getBacklinks").mockResolvedValue([]);

    useVaultStore.setState({
      vaultPath: "D:/vault",
      vaultHash: "vh-arch",
      openTabs: [
        {
          id: "tab-arch",
          relPath: "Architecture.md",
          title: "Architecture",
          icon: "🧱",
          cover: null,
          fullWidth: false,
          content: "---\ntitle: Architecture\n---\n\nHello Apple Editorial\n",
          savedContent: "---\ntitle: Architecture\n---\n\nHello Apple Editorial\n",
          diskHash: "h-arch",
          diskMtimeMs: 1000,
          isDirty: false,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
      activeTabId: "tab-arch",
    });
    useEditorStore.setState({
      commandPaletteOpen: true,
      rightDrawerOpen: true,
      rightDrawerTab: "outline",
      headingsByTab: {
        "tab-arch": [{ id: "h-1", text: "Overview", level: 1, pos: 1, collapsed: false }],
      },
    });

    render(
      <div>
        <CommandPalette />
        <OutlineBacklinksDrawer />
      </div>,
    );

    await waitFor(() => {
      expect(screen.getByText("Architecture.md")).toBeTruthy();
    });
    // Zero decorative emojis rendered even when hit.icon is present
    expect(screen.queryByText("🧱")).toBeNull();

    // Outline drawer header displays quiet word & char count for the active note body
    const statsEl = screen.getByTestId("outline-note-stats");
    expect(statsEl.textContent).toContain("3 words · 21 chars");
  });

  it("handles StrictMode double-mount with delayed mount #1 registration, renders Zero-Vault WorkspaceLayout, acks requests, shows drag overlay, and returns to WelcomeScreen on last close", async () => {
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "getRecentVaults").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listenExternalFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listenDropMediaFiles").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "closeExternalMarkdown").mockResolvedValue();

    let openEventHandler: ((env: tauriApi.PendingOpenEnvelope) => void) | null = null;
    vi.spyOn(tauriApi, "listenOpenMarkdownEvents").mockImplementation(async (cb) => {
      openEventHandler = cb;
      return () => {
        if (openEventHandler === cb) {
          openEventHandler = null;
        }
      };
    });

    let dragStateHandler: ((s: tauriApi.MdDragState) => void) | null = null;
    vi.spyOn(tauriApi, "listenMdDragState").mockImplementation(async (cb) => {
      dragStateHandler = cb;
      return () => {};
    });

    const pendingEnv: tauriApi.PendingOpenEnvelope = {
      request_id: 7,
      targets: [
        {
          kind: "external_file",
          external_id: "ext-cold",
          abs_path: "C:/Desktop/Cold.md",
          file_name: "Cold.md",
          content: "# Cold Start Doc\n\nLoaded directly.\n",
          hash: "h-cold",
          mtime_ms: 1000,
        },
      ],
    };

    const recordedGens: number[] = [];
    const regSpy = vi
      .spyOn(tauriApi, "registerOpenListener")
      .mockImplementation((gen) => {
        recordedGens.push(gen);
        return Promise.resolve({
          accepted: true,
          listener_id: gen,
          pending: recordedGens.length === 1 ? [pendingEnv] : [],
        });
      });

    const ackSpy = vi.spyOn(tauriApi, "ackOpenRequests").mockResolvedValue();
    const unregSpy = vi
      .spyOn(tauriApi, "unregisterOpenListener")
      .mockResolvedValue();

    // 1. StrictMode double-mount: mount #1 unregisters cleanly without leaking listener; mount #2 registers & acks cold start
    const strictView = render(
      <StrictMode>
        <App />
      </StrictMode>,
    );

    await waitFor(() => {
      expect(useVaultStore.getState().openTabs).toHaveLength(1);
    });
    expect(unregSpy).toHaveBeenCalledTimes(1);
    const strictMount1Gen = unregSpy.mock.calls[0][0];
    const strictMount2Gen = recordedGens[0];
    expect(strictMount2Gen).toBeGreaterThan(strictMount1Gen);
    expect(ackSpy).toHaveBeenCalledWith(strictMount2Gen, [7]);
    expect(useVaultStore.getState().vaultPath).toBeNull();
    expect(screen.getByText("Standalone Files")).toBeTruthy();

    // 2. Explicit remount race: mount A starts registerOpenListener(genA) in-flight, unmounts,
    //    mount B registers registerOpenListener(genB) first, and delayed genA resolves afterward!
    strictView.unmount();
    regSpy.mockReset();
    ackSpy.mockClear();

    let resolveDelayedMountA!: (res: tauriApi.RegisterOpenListenerResult) => void;
    let remountCallCount = 0;
    const remountGens: number[] = [];
    regSpy.mockImplementation((gen) => {
      remountCallCount += 1;
      remountGens.push(gen);
      if (remountCallCount === 1) {
        return new Promise<tauriApi.RegisterOpenListenerResult>((resolve) => {
          resolveDelayedMountA = resolve;
        });
      }
      return Promise.resolve({
        accepted: true,
        listener_id: gen,
        pending: [],
      });
    });

    const mountA = render(<App />);
    await waitFor(() => {
      expect(regSpy).toHaveBeenCalledTimes(1);
    });
    mountA.unmount();

    render(<App />);
    await waitFor(() => {
      expect(regSpy).toHaveBeenCalledTimes(2);
    });
    expect(remountGens[1]).toBeGreaterThan(remountGens[0]);

    // Delayed resolution of mount A arrives AFTER mount B -> rejected/ignored cleanly
    await act(async () => {
      resolveDelayedMountA({
        accepted: false,
        listener_id: remountGens[0],
        pending: [],
      });
      await Promise.resolve();
    });

    // Warm single-instance open arrives on active mount B listener
    await act(async () => {
      openEventHandler?.({
        request_id: 8,
        targets: [
          {
            kind: "external_file",
            external_id: "ext-warm",
            abs_path: "C:/Desktop/Warm.md",
            file_name: "Warm.md",
            content: "# Warm Doc\n",
            hash: "h-warm",
            mtime_ms: 1100,
          },
        ],
      });
    });
    await waitFor(() => {
      expect(useVaultStore.getState().openTabs).toHaveLength(2);
      expect(ackSpy).toHaveBeenCalledWith(remountGens[1], [8]);
    });

    // Drag-and-drop overlay renders cleanly on app:md-drag-state
    act(() => {
      dragStateHandler?.({ dragging: true, count: 1 });
    });
    expect(screen.getByTestId("md-drag-overlay")).toBeTruthy();
    expect(screen.getByText(/Drop \.md file to open in MyNotion/i)).toBeTruthy();
    act(() => {
      dragStateHandler?.({ dragging: false, count: 0 });
    });
    expect(screen.queryByTestId("md-drag-overlay")).toBeNull();

    // Closing all external tabs with vaultPath === null returns cleanly to WelcomeScreen
    const tabIds = useVaultStore.getState().openTabs.map((t) => t.id);
    for (const id of tabIds) {
      await act(async () => {
        await useVaultStore.getState().closeTab(id);
      });
    }
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Open Existing Folder/i }),
      ).toBeTruthy();
    });
  });

  it("WelcomeScreen offers Open .md File card and Ctrl+O invokes pickAndOpenMarkdownFiles", async () => {
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "getRecentVaults").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listenOpenMarkdownEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listenExternalFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listenMdDragState").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listenDropMediaFiles").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "registerOpenListener").mockResolvedValue({
      accepted: true,
      listener_id: 1,
      pending: [],
    });
    vi.spyOn(tauriApi, "unregisterOpenListener").mockResolvedValue();
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});

    const pickSpy = vi
      .spyOn(tauriApi, "pickAndOpenMarkdownFiles")
      .mockResolvedValueOnce([
        {
          kind: "external_file",
          external_id: "ext-pick",
          abs_path: "C:/Docs/Picked.md",
          file_name: "Picked.md",
          content: "# Picked\n",
          hash: "h-pick",
          mtime_ms: 1000,
        },
      ]);

    await act(async () => {
      render(<App />);
    });

    const openMdBtn = screen.getByRole("button", { name: /Open \.md File/i });
    expect(openMdBtn).toBeTruthy();
    await act(async () => {
      fireEvent.click(openMdBtn);
    });

    await waitFor(() => {
      expect(pickSpy).toHaveBeenCalledTimes(1);
      expect(useVaultStore.getState().openTabs).toHaveLength(1);
      expect(useVaultStore.getState().openTabs[0].title).toBe("Picked");
    });

    // Global Ctrl+O triggers pickAndOpenMarkdownFiles inside WorkspaceLayout too
    pickSpy.mockResolvedValueOnce([]);
    await act(async () => {
      fireEvent.keyDown(window, { key: "o", ctrlKey: true });
    });
    expect(pickSpy).toHaveBeenCalledTimes(2);
  });

  it("buffers and deduplicates early app:open-markdown envelopes before registerOpenListener resolves, ignores accepted=false with pending without acking, and renders statusToast on WelcomeScreen", async () => {
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "getRecentVaults").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listenExternalFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listenMdDragState").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listenDropMediaFiles").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "unregisterOpenListener").mockResolvedValue();

    let openHandler: ((env: tauriApi.PendingOpenEnvelope) => void) | null = null;
    const unlistenSpy = vi.fn();
    vi.spyOn(tauriApi, "listenOpenMarkdownEvents").mockImplementation(async (cb) => {
      openHandler = cb;
      return unlistenSpy;
    });

    const ackSpy = vi.spyOn(tauriApi, "ackOpenRequests").mockResolvedValue();

    // 1. accepted: false with non-empty pending -> must NOT ack, must NOT open, and must unlisten!
    vi.spyOn(tauriApi, "registerOpenListener").mockResolvedValueOnce({
      accepted: false,
      listener_id: 99,
      pending: [
        {
          request_id: 501,
          targets: [
            {
              kind: "external_file",
              external_id: "ext-rejected",
              abs_path: "C:/Docs/Rejected.md",
              file_name: "Rejected.md",
              content: "# Rejected\n",
              hash: "h-rej",
              mtime_ms: 1000,
            },
          ],
        },
      ],
    });

    const rejectedView = render(<App />);
    await waitFor(() => {
      expect(unlistenSpy).toHaveBeenCalledTimes(1);
    });
    expect(ackSpy).not.toHaveBeenCalled();
    expect(useVaultStore.getState().openTabs).toHaveLength(0);

    // WelcomeScreen visibly renders statusToast (e.g., when Open .md File fails)
    vi.spyOn(tauriApi, "pickAndOpenMarkdownFiles").mockRejectedValueOnce(
      new Error("File picker cancelled by OS policy"),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Open \.md File/i }));
    });
    expect(
      await screen.findByText("File picker cancelled by OS policy"),
    ).toBeTruthy();

    rejectedView.unmount();
    useEditorStore.getState().clearToast();
    unlistenSpy.mockClear();

    // 2. Early app:open-markdown arriving before registerOpenListener resolves -> buffered & deduplicated with pending
    let resolveReg!: (res: tauriApi.RegisterOpenListenerResult) => void;
    vi.spyOn(tauriApi, "registerOpenListener").mockImplementationOnce(
      () =>
        new Promise<tauriApi.RegisterOpenListenerResult>((resolve) => {
          resolveReg = resolve;
        }),
    );

    render(<App />);
    await waitFor(() => {
      expect(openHandler).not.toBeNull();
    });

    const sharedEnv: tauriApi.PendingOpenEnvelope = {
      request_id: 601,
      targets: [
        {
          kind: "external_file",
          external_id: "ext-early-1",
          abs_path: "C:/Docs/Early1.md",
          file_name: "Early1.md",
          content: "# Early 1\n",
          hash: "h-e1",
          mtime_ms: 1000,
        },
      ],
    };
    const uniqueEarlyEnv: tauriApi.PendingOpenEnvelope = {
      request_id: 602,
      targets: [
        {
          kind: "external_file",
          external_id: "ext-early-2",
          abs_path: "C:/Docs/Early2.md",
          file_name: "Early2.md",
          content: "# Early 2\n",
          hash: "h-e2",
          mtime_ms: 1000,
        },
      ],
    };

    // Emit both before registerOpenListener resolves
    act(() => {
      openHandler?.(sharedEnv);
      openHandler?.(uniqueEarlyEnv);
    });
    expect(ackSpy).not.toHaveBeenCalled();

    // Resolve registerOpenListener with sharedEnv also in pending -> dedupes 601 cleanly!
    await act(async () => {
      resolveReg({
        accepted: true,
        listener_id: 42,
        pending: [sharedEnv],
      });
    });

    await waitFor(() => {
      expect(useVaultStore.getState().openTabs).toHaveLength(2);
      expect(ackSpy).toHaveBeenCalledWith(42, [601, 602]);
    });
  });

  it("displays OS intake notices for notices-only and mixed-drop envelopes before ackOpenRequests and never acks concurrent duplicate failing envelopes", async () => {
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "getRecentVaults").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listenExternalFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listenMdDragState").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listenDropMediaFiles").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "unregisterOpenListener").mockResolvedValue();
    vi.spyOn(tauriApi, "closeExternalMarkdown").mockResolvedValue();

    let openHandler: ((env: tauriApi.PendingOpenEnvelope) => void) | null = null;
    vi.spyOn(tauriApi, "listenOpenMarkdownEvents").mockImplementation(async (cb) => {
      openHandler = cb;
      return () => {};
    });

    vi.spyOn(tauriApi, "registerOpenListener").mockResolvedValueOnce({
      accepted: true,
      listener_id: 77,
      pending: [],
    });

    const eventsOrder: string[] = [];
    const origShowToast = useEditorStore.getState().showToast;
    const showToastSpy = vi
      .spyOn(useEditorStore.getState(), "showToast")
      .mockImplementation((msg, kind) => {
        eventsOrder.push(`toast:${kind ?? "info"}:${msg}`);
        origShowToast(msg, kind);
      });
    const ackSpy = vi
      .spyOn(tauriApi, "ackOpenRequests")
      .mockImplementation(async (_listenerId, ids) => {
        eventsOrder.push(`ack:${ids.join(",")}`);
      });

    render(<App />);
    await waitFor(() => {
      expect(openHandler).not.toBeNull();
    });

    // 1. Notices-only envelope (targets: []) displays error notice BEFORE ackOpenRequests
    await act(async () => {
      openHandler?.({
        request_id: 801,
        targets: [],
        notices: ["Cannot open huge.md: file exceeds 10 MB limit"],
      });
    });

    await waitFor(() => {
      expect(ackSpy).toHaveBeenCalledWith(77, [801]);
    });
    expect(showToastSpy).toHaveBeenCalledWith(
      "Cannot open huge.md: file exceeds 10 MB limit",
      "error",
    );
    expect(eventsOrder).toEqual([
      "toast:error:Cannot open huge.md: file exceeds 10 MB limit",
      "ack:801",
    ]);

    // 2. Mixed-drop envelope displays skipped non-Markdown info notice BEFORE ackOpenRequests
    eventsOrder.length = 0;
    ackSpy.mockClear();
    await act(async () => {
      openHandler?.({
        request_id: 802,
        targets: [
          {
            kind: "external_file",
            external_id: "ext-mixed-1",
            abs_path: "C:/Desktop/Valid.md",
            file_name: "Valid.md",
            content: "# Valid Drop\n",
            hash: "h-valid",
            mtime_ms: 1000,
          },
        ],
        notices: ["Skipped 2 non-Markdown files."],
      });
    });

    await waitFor(() => {
      expect(ackSpy).toHaveBeenCalledWith(77, [802]);
    });
    expect(useVaultStore.getState().openTabs.some((t) => t.externalId === "ext-mixed-1")).toBe(
      true,
    );
    expect(eventsOrder).toEqual([
      "toast:info:Skipped 2 non-Markdown files.",
      "ack:802",
    ]);

    // 2b. Envelope with BOTH a Markdown rejection error AND a trailing skip notice combines them into ONE error toast before ackOpenRequests
    eventsOrder.length = 0;
    ackSpy.mockClear();
    showToastSpy.mockClear();
    await act(async () => {
      openHandler?.({
        request_id: 804,
        targets: [],
        notices: [
          "Cannot open corrupt.md: file exceeds 10 MB limit.",
          "Skipped 1 non-Markdown file.",
        ],
      });
    });

    await waitFor(() => {
      expect(ackSpy).toHaveBeenCalledWith(77, [804]);
    });
    expect(showToastSpy).toHaveBeenCalledTimes(1);
    expect(useEditorStore.getState().statusToast?.kind).toBe("error");
    expect(useEditorStore.getState().statusToast?.message).toContain(
      "Cannot open corrupt.md: file exceeds 10 MB limit.",
    );
    expect(useEditorStore.getState().statusToast?.message).toContain(
      "Skipped 1 non-Markdown file.",
    );
    expect(eventsOrder).toEqual([
      "toast:error:Cannot open corrupt.md: file exceeds 10 MB limit. Skipped 1 non-Markdown file.",
      "ack:804",
    ]);

    // 3. Concurrent duplicate delivery of an in-flight failing envelope MUST NOT call ackOpenRequests
    ackSpy.mockClear();
    act(() => {
      useVaultStore.setState({
        vaultPath: "D:/vault",
        vaultHash: "vh-app-fail",
      });
    });
    let rejectRead!: (err: Error) => void;
    vi.spyOn(tauriApi, "readNoteFile").mockImplementationOnce(
      () =>
        new Promise<tauriApi.NoteFileContent>((_, reject) => {
          rejectRead = reject;
        }),
    );

    const failingEnv: tauriApi.PendingOpenEnvelope = {
      request_id: 803,
      targets: [
        {
          kind: "vault_note",
          vault_hash: "vh-app-fail",
          rel_path: "Failing.md",
          fallback_external_id: "fb-app-fail",
        },
      ],
    };

    // Deliver the exact same envelope twice concurrently while readNoteFile is pending
    act(() => {
      openHandler?.(failingEnv);
      openHandler?.(failingEnv);
    });

    await act(async () => {
      rejectRead(new Error("Permission denied"));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ackSpy).not.toHaveBeenCalled();
    expect(useEditorStore.getState().statusToast?.kind).toBe("error");
    expect(useEditorStore.getState().statusToast?.message).toContain(
      "Permission denied",
    );
  });

  it("replays multi-file OS envelope requestId=77 without acking on partial read failure, preserves fallback across Vault switch, skips completed target #1, and acks once complete", async () => {
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "getRecentVaults").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listenExternalFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listenMdDragState").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listenDropMediaFiles").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "unregisterOpenListener").mockResolvedValue();
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);

    let openHandler: ((env: tauriApi.PendingOpenEnvelope) => void) | null = null;
    vi.spyOn(tauriApi, "listenOpenMarkdownEvents").mockImplementation(async (cb) => {
      openHandler = cb;
      return () => {};
    });
    vi.spyOn(tauriApi, "registerOpenListener").mockResolvedValueOnce({
      accepted: true,
      listener_id: 91,
      pending: [],
    });

    const ackSpy = vi.spyOn(tauriApi, "ackOpenRequests").mockResolvedValue();
    const closeExtSpy = vi
      .spyOn(tauriApi, "closeExternalMarkdown")
      .mockResolvedValue();
    const listPromoSpy = vi
      .spyOn(tauriApi, "listVaultPromotionCandidates")
      .mockResolvedValue({
        vault_hash: "vh-app-1",
        candidates: [],
      });

    useVaultStore.setState({
      vaultPath: "D:/vault-1",
      vaultHash: "vh-app-1",
      vaultGeneration: 1,
    });

    const readNoteSpy = vi
      .spyOn(tauriApi, "readNoteFile")
      .mockResolvedValueOnce({
        rel_path: "First.md",
        content: "# First\n",
        hash: "h-first",
        mtime_ms: 1000,
      })
      .mockRejectedValueOnce(new Error("EBUSY: transient read failure"));

    const readExtSpy = vi
      .spyOn(tauriApi, "readExternalMarkdown")
      .mockResolvedValueOnce({
        external_id: "fb-second-77",
        abs_path: "D:/vault-1/Second.md",
        file_name: "Second.md",
        content: "# Second via Preserved Fallback\n",
        hash: "h-second-fb",
        mtime_ms: 1200,
      });

    render(<App />);
    await waitFor(() => {
      expect(openHandler).not.toBeNull();
    });

    const multiEnv: tauriApi.PendingOpenEnvelope = {
      request_id: 77,
      targets: [
        {
          kind: "vault_note",
          vault_hash: "vh-app-1",
          rel_path: "First.md",
          fallback_external_id: "fb-first-77",
        },
        {
          kind: "vault_note",
          vault_hash: "vh-app-1",
          rel_path: "Second.md",
          fallback_external_id: "fb-second-77",
        },
      ],
    };

    // Attempt 1: Target #1 succeeds, Target #2 fails transiently -> MUST NOT ack and MUST NOT revoke fb-second-77
    await act(async () => {
      openHandler?.(multiEnv);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(useEditorStore.getState().statusToast?.kind).toBe("error");
    });
    expect(ackSpy).not.toHaveBeenCalled();
    expect(
      useVaultStore.getState().openTabs.some((t) => t.relPath === "First.md"),
    ).toBe(true);
    expect(closeExtSpy).toHaveBeenCalledWith("fb-first-77");
    expect(closeExtSpy).not.toHaveBeenCalledWith("fb-second-77");

    // Switch Vaults to Vault 2 before replaying requestId=77
    vi.spyOn(tauriApi, "openVault").mockResolvedValueOnce({
      root_path: "D:/vault-2",
      vault_hash: "vh-app-2",
      app_data_dir: "D:/appdata/vh-app-2",
    });
    listPromoSpy.mockResolvedValue({
      vault_hash: "vh-app-2",
      candidates: [],
    });
    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault-2");
    });

    readNoteSpy.mockClear();

    // Replay requestId=77 -> skips Target #1, opens Target #2 via preserved fallback, and acks [77]
    await act(async () => {
      openHandler?.(multiEnv);
    });

    await waitFor(() => {
      expect(ackSpy).toHaveBeenCalledWith(91, [77]);
    });
    expect(readNoteSpy).not.toHaveBeenCalled();
    expect(readExtSpy).toHaveBeenCalledTimes(1);
    expect(readExtSpy).toHaveBeenCalledWith("fb-second-77");
    expect(
      useVaultStore
        .getState()
        .openTabs.some(
          (t) =>
            t.sourceKind === "external" && t.externalId === "fb-second-77",
        ),
    ).toBe(true);
  });

  it("defers native media drops during vaultTransitioning, passes expectedVaultHash, and discards stale insertions when vaultGeneration changes mid-flight", async () => {
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "getRecentVaults").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listenExternalFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listenMdDragState").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listenOpenMarkdownEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "registerOpenListener").mockResolvedValue({
      accepted: true,
      listener_id: 12,
      pending: [],
    });
    vi.spyOn(tauriApi, "unregisterOpenListener").mockResolvedValue();
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});

    let dropMediaHandler: ((paths: string[]) => void) | null = null;
    vi.spyOn(tauriApi, "listenDropMediaFiles").mockImplementation(async (cb) => {
      dropMediaHandler = cb;
      return () => {};
    });

    const setImageSpy = vi.fn();
    const runSpy = vi.fn();
    const mockEditor = {
      isDestroyed: false,
      isEditable: true,
      chain: () => ({
        focus: () => ({
          setImage: (args: { src: string }) => {
            setImageSpy(args);
            return { run: runSpy };
          },
        }),
      }),
    } as unknown as Parameters<typeof registerTabEditor>[1];

    useVaultStore.setState({
      vaultPath: "D:/vault-drop-1",
      vaultHash: "vh-drop-1",
      vaultGeneration: 5,
      vaultTransitioning: true,
      openTabs: [
        {
          id: "tab-drop-1",
          sourceKind: "vault",
          relPath: "Notes/DropTarget.md",
          title: "DropTarget",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "# Drop Target\n",
          savedContent: "# Drop Target\n",
          diskHash: "h-drop",
          diskMtimeMs: 1000,
          isDirty: false,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
      activeTabId: "tab-drop-1",
    });

    try {
      const importAssetSpy = vi.spyOn(tauriApi, "importVaultAssetFromPath");

      render(<App />);
      await waitFor(() => {
        expect(dropMediaHandler).not.toBeNull();
        expect(getTabEditor("tab-drop-1", "primary")).not.toBeNull();
      });
      registerTabEditor("tab-drop-1", mockEditor, "primary");

      // 1. While vaultTransitioning === true -> shows toast and does NOT call importVaultAssetFromPath
      await act(async () => {
        dropMediaHandler?.(["C:/Images/blocked.png"]);
        await Promise.resolve();
      });
      expect(importAssetSpy).not.toHaveBeenCalled();
      expect(useEditorStore.getState().statusToast?.kind).toBe("info");
      expect(useEditorStore.getState().statusToast?.message).toContain(
        "Vault switch",
      );

      // 2. Deferred importVaultAssetFromPath where vaultGeneration changes mid-flight -> passes expectedVaultHash as 3rd arg and does NOT insert stale image
      let resolveImport!: (saved: tauriApi.SavedAsset) => void;
      importAssetSpy.mockImplementationOnce(
        () =>
          new Promise<tauriApi.SavedAsset>((resolve) => {
            resolveImport = resolve;
          }),
      );
      act(() => {
        useVaultStore.setState({ vaultTransitioning: false });
      });

      act(() => {
        dropMediaHandler?.(["C:/Images/raced.png"]);
      });

      await waitFor(() => {
        expect(importAssetSpy).toHaveBeenCalledTimes(1);
      });
      expect(importAssetSpy).toHaveBeenCalledWith(
        "Notes/DropTarget.md",
        "C:/Images/raced.png",
        "vh-drop-1",
      );

      // Simulate mid-flight Vault switch advancing vaultGeneration before import resolves
      act(() => {
        useVaultStore.setState({ vaultGeneration: 6 });
      });

      await act(async () => {
        resolveImport({
          asset_rel_path: "assets/raced.png",
          markdown_rel_path: "../assets/raced.png",
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(setImageSpy).not.toHaveBeenCalled();
      expect(runSpy).not.toHaveBeenCalled();
      expect(
        useVaultStore
          .getState()
          .openTabs.find((t) => t.id === "tab-drop-1")?.content,
      ).toBe("# Drop Target\n");

      // 3. When Vault identity & active tab remain unchanged and editor is editable -> inserts image cleanly
      importAssetSpy.mockResolvedValueOnce({
        asset_rel_path: "assets/fresh.png",
        markdown_rel_path: "../assets/fresh.png",
      });
      await act(async () => {
        dropMediaHandler?.(["C:/Images/fresh.png"]);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(importAssetSpy).toHaveBeenLastCalledWith(
        "Notes/DropTarget.md",
        "C:/Images/fresh.png",
        "vh-drop-1",
      );
      expect(setImageSpy).toHaveBeenCalledWith({ src: "../assets/fresh.png" });
      expect(runSpy).toHaveBeenCalledTimes(1);
    } finally {
      registerTabEditor("tab-drop-1", null, "primary");
    }
  });
});
