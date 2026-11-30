import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  McpPromptItem,
  McpResourceItem,
  VaultToolDefinition,
  VaultToolResult,
} from "../../../lib/ai/types";
import { executeAppTool } from "../../../lib/ai/appTools";
import * as tauriApi from "../../../lib/tauri";
import {
  buildLiveAppWorkspaceSnapshot,
  useAiStore,
} from "../../../stores/aiStore";
import { getTabEditor, useEditorStore } from "../../../stores/editorStore";
import { useMcpStore } from "../../../stores/mcpStore";
import { useVaultStore } from "../../../stores/vaultStore";
import { WorkspaceLayout } from "../../workspace/WorkspaceLayout";
import { AiWorkspaceView, resolveNoteCitationPath } from "../AiWorkspaceView";
import { ToolApprovalCard } from "../ToolApprovalCard";

beforeAll(() => {
  if (typeof HTMLElement !== "undefined" && !HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = vi.fn();
  }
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

const TEST_PROVIDER: tauriApi.LlmProviderConfig = {
  id: "prov-openai",
  name: "OpenAI",
  kind: "openai_compatible",
  base_url: "https://api.openai.com/v1",
  model_id: "gpt-4o",
  context_window: 128000,
  temperature: 0.2,
  has_api_key: true,
  is_default: true,
  created_at: 1000,
  updated_at: 1000,
};

const SECOND_PROVIDER: tauriApi.LlmProviderConfig = {
  id: "prov-claude",
  name: "Claude",
  kind: "anthropic",
  base_url: "https://api.anthropic.com",
  model_id: "claude-sonnet-4-20250514",
  context_window: 200000,
  temperature: 0.2,
  has_api_key: true,
  is_default: false,
  created_at: 2000,
  updated_at: 2000,
};

const EDIT_TOOL_DEF: VaultToolDefinition = {
  name: "edit_note",
  description: "Edit a note",
  parameters: {
    type: "object",
    properties: {
      rel_path: { type: "string" },
      old_text: { type: "string" },
      new_text: { type: "string" },
    },
    required: ["rel_path"],
  },
  mutating: true,
  default_policy: "ask",
};

const DELETE_TOOL_DEF: VaultToolDefinition = {
  name: "delete_note",
  description: "Move a note to OS Trash",
  parameters: {
    type: "object",
    properties: {
      rel_path: { type: "string" },
    },
    required: ["rel_path"],
  },
  mutating: true,
  default_policy: "ask",
};

function setupCommonWorkspaceMocks() {
  vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
  vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});
  vi.spyOn(tauriApi, "getFoldState").mockResolvedValue([]);
  vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
  vi.spyOn(tauriApi, "setGlobalSetting").mockResolvedValue();
  vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([TEST_PROVIDER]);
  vi.spyOn(tauriApi, "listVaultToolDefinitions").mockResolvedValue([]);
  vi.spyOn(tauriApi, "chatListSessions").mockResolvedValue([]);
  vi.spyOn(tauriApi, "chatListMessages").mockResolvedValue([]);
  vi.spyOn(tauriApi, "mcpGetConfigJson").mockResolvedValue('{"mcpServers":{}}');
  vi.spyOn(tauriApi, "mcpListServers").mockResolvedValue([]);
  vi.spyOn(tauriApi, "mcpGetVaultOverrides").mockResolvedValue([]);
  vi.spyOn(tauriApi, "mcpListCapabilities").mockResolvedValue({
    tools: [],
    resources: [],
    resource_templates: [],
    prompts: [],
  });
  vi.spyOn(tauriApi, "listToolApprovalPolicies").mockResolvedValue([]);
}

describe("AiWorkspaceView, Destructive Delete Card & Full-Canvas AI Hub", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useAiStore.getState().resetStore();
    useMcpStore.getState().resetStore();
    useVaultStore.getState().resetStore();
    useEditorStore.setState({
      theme: "light",
      tabsEnabled: false,
      sidebarOpen: true,
      rightDrawerOpen: false,
      rightDrawerTab: "outline",
      commandPaletteOpen: false,
      headingsByTab: {},
      focusTitleTabId: null,
      aiWorkspaceShortcut: "Ctrl+Shift+I",
      inNoteAiShortcut: "Ctrl+J",
    });
    useEditorStore.getState().clearToast();
  });

  it("removes right AI sidebar & Assistant button, opens full-canvas AiWorkspaceView via Sidebar AI / Ctrl+I, supports @ context, / prompts, citations & Back/Forward", async () => {
    setupCommonWorkspaceMocks();
    vi.spyOn(tauriApi, "chatCreateSession").mockResolvedValue({
      id: "sess-ws-1",
      title: "Summarize docs",
      provider_id: "prov-openai",
      created_at: 1000,
      updated_at: 1000,
    });
    vi.spyOn(tauriApi, "chatAppendMessage").mockImplementation(
      async (sessionId, role, contentJson, id) => ({
        id: id ?? `msg-${Date.now()}`,
        session_id: sessionId,
        seq: 1,
        role,
        content_json: contentJson,
        created_at: Date.now(),
      }),
    );
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([
      {
        rel_path: "docs/guide.md",
        title: "Docs Guide",
        icon: null,
        snippet: "Guide text",
        score: 1,
        tags: [],
        frontmatter: {},
      },
    ]);

    const mcpResources: McpResourceItem[] = [
      {
        serverId: "gh",
        serverName: "GitHub",
        uri: "repo://mynotion/README.md",
        name: "Repository README",
      },
    ];
    const mcpPrompts: McpPromptItem[] = [
      {
        serverId: "gh",
        serverName: "GitHub",
        name: "review-notes",
        description: "Review architecture notes",
      },
    ];
    const onReadMcpResource = vi
      .fn()
      .mockResolvedValue("# README\nMyNotion project summary");
    const onRunMcpPrompt = vi
      .fn()
      .mockResolvedValue("Summarize the attached context ");

    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (_req, onEvent) => {
        queueMicrotask(() => {
          onEvent({
            type: "text_delta",
            text: "Reviewed! See [[docs/guide.md]] and `notes/alpha.md`.",
          });
          onEvent({ type: "done", stop_reason: "stop" });
        });
        return "stream-cite-1";
      });

    useAiStore.setState({
      providers: [TEST_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
    });

    const readNoteSpy = vi.spyOn(tauriApi, "readNoteFile").mockResolvedValue({
      rel_path: "docs/guide.md",
      content: "---\ntitle: Docs Guide\n---\n\nGuide body\n",
      hash: "h-guide",
      mtime_ms: 1000,
    });

    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
      tree: [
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
      ],
      notesCatalog: [
        {
          relPath: "notes/alpha.md",
          title: "Alpha Note",
          icon: null,
          fileStem: "alpha",
        },
        {
          relPath: "docs/guide.md",
          title: "Docs Guide",
          icon: null,
          fileStem: "guide",
        },
      ],
      openTabs: [
        {
          id: "tab-alpha",
          relPath: "notes/alpha.md",
          title: "Alpha Note",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "# Alpha Note\n\nActive note body\n",
          savedContent: "# Alpha Note\n\nActive note body\n",
          diskHash: "h-alpha",
          diskMtimeMs: 1000,
          isDirty: false,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
      activeTabId: "tab-alpha",
      navCurrent: { kind: "note", relPath: "notes/alpha.md" },
    });

    render(
      <WorkspaceLayout
        mcpResources={mcpResources}
        mcpPrompts={mcpPrompts}
        onReadMcpResource={onReadMcpResource}
        onRunMcpPrompt={onRunMcpPrompt}
      />,
    );

    // 1. Right <aside aria-label="AI Assistant Panel"> and top-bar Assistant button are completely gone
    expect(screen.queryByLabelText("AI Assistant Panel")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Toggle AI Assistant Panel" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Assistant" })).toBeNull();

    // 2. Open full-canvas AI Hub via Left Sidebar AI button
    const sidebar = screen.getByRole("complementary", { name: "Vault Sidebar" });
    const aiBtn = within(sidebar).getByRole("button", { name: /^AI$/i });
    fireEvent.click(aiBtn);

    const workspace = await screen.findByTestId("ai-workspace-view");
    expect(workspace).toBeTruthy();
    const mainCanvas = screen.getByRole("main");
    expect(mainCanvas.contains(workspace)).toBe(true);
    expect(useVaultStore.getState().aiHubOpen).toBe(true);

    // No permanent 220px left session rail (<aside>) and no duplicate AI Workspace / Settings headers
    expect(screen.queryByLabelText("AI Sessions")).toBeNull();
    expect(within(mainCanvas).queryByRole("complementary")).toBeNull();
    expect(within(workspace).queryByText("AI Workspace")).toBeNull();
    expect(
      within(workspace).queryByRole("button", { name: /Settings/i }),
    ).toBeNull();

    // Centered Spotlight hero heading
    expect(
      screen.getByRole("heading", { name: "What can I help you with?" }),
    ).toBeTruthy();

    // TabBar shows quiet "AI" breadcrumb and hides irrelevant Split & Outline buttons
    expect(
      screen.getByRole("navigation", { name: "Page breadcrumbs" }).textContent?.trim(),
    ).toBe("AI");
    expect(
      screen.queryByRole("button", { name: "Toggle Split View" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Toggle Outline and Backlinks" }),
    ).toBeNull();

    // 3. Empty state renders 4 lightweight single-line prompt pills (zero emojis)
    expect(screen.getByRole("button", { name: "Search & Summarize" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Organize & Tag" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Extract Open Tasks" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Clean Up & Deduplicate" })).toBeTruthy();

    // 4. Verify "Include Last Active Note" pill is active and can be detached/toggled
    const currentNoteToggle = screen.getByRole("button", {
      name: "Include Last Active Note",
    });
    expect(currentNoteToggle.getAttribute("aria-pressed")).toBe("true");
    expect(currentNoteToggle.textContent).toContain("Alpha Note");
    fireEvent.click(
      screen.getByRole("button", { name: "Detach Alpha Note" }),
    );
    expect(currentNoteToggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(currentNoteToggle);
    expect(currentNoteToggle.getAttribute("aria-pressed")).toBe("true");

    // 5. Type `/` to test MCP PromptPicker integration
    const input = screen.getByLabelText("Ask AI agent") as HTMLTextAreaElement;
    fireEvent.change(input, {
      target: { value: "/rev", selectionStart: 4 },
    });
    const promptOption = await screen.findByRole("option", {
      name: /review-notes/i,
    });
    await act(async () => {
      fireEvent.click(promptOption);
    });
    expect(onRunMcpPrompt).toHaveBeenCalledTimes(1);
    expect(input.value).toContain("Summarize the attached context");

    // 6. Type `@` to test ContextPicker for folders & MCP resources
    const afterPrompt = `${input.value}@doc`;
    fireEvent.change(input, {
      target: { value: afterPrompt, selectionStart: afterPrompt.length },
    });
    const folderOption = await screen.findByRole("option", {
      name: /docs.*Folder/i,
    });
    fireEvent.click(folderOption);

    fireEvent.click(screen.getByRole("button", { name: "Add context with @" }));
    const mcpOption = await screen.findByRole("option", {
      name: /Repository README/i,
    });
    fireEvent.click(mcpOption);

    // IME composition Enter must NOT submit early
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(streamSpy).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    });

    await waitFor(() => {
      expect(streamSpy).toHaveBeenCalledTimes(1);
    });

    const sentUserMessage = streamSpy.mock.calls[0]?.[0].messages.at(-1);
    expect(sentUserMessage?.content).toContain("Active note body");
    expect(sentUserMessage?.content).toContain("[Attached Folder: docs]");
    expect(sentUserMessage?.content).toContain("MyNotion project summary");

    // 7. Click note citation -> opens note, pushes ai_hub to navBackStack, and Back (< / Alt+Left) returns to AiWorkspaceView
    const citeBtn = await screen.findByRole("button", {
      name: "docs/guide.md",
    });
    await act(async () => {
      fireEvent.click(citeBtn);
    });

    expect(readNoteSpy).toHaveBeenCalledWith("docs/guide.md");
    expect(useVaultStore.getState().aiHubOpen).toBe(false);
    expect(
      useVaultStore.getState().openTabs.some((t) => t.relPath === "docs/guide.md"),
    ).toBe(true);

    // Back via TabBar button returns to AiWorkspaceView
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Go Back" }));
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(true);
    expect(await screen.findByTestId("ai-workspace-view")).toBeTruthy();

    // Ctrl+I toggles AI Hub closed -> Alt+Left / Ctrl+I reopens
    await act(async () => {
      fireEvent.keyDown(window, { key: "i", ctrlKey: true });
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);
    expect(screen.queryByTestId("ai-workspace-view")).toBeNull();

    // Ctrl+I blocked when CommandPalette modal is open
    act(() => {
      useEditorStore.getState().setCommandPaletteOpen(true);
    });
    fireEvent.keyDown(window, { key: "i", ctrlKey: true });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);
    act(() => {
      useEditorStore.getState().setCommandPaletteOpen(false);
    });

    // Ctrl+I opens AI Hub cleanly once modal closes
    await act(async () => {
      fireEvent.keyDown(window, { key: "i", ctrlKey: true });
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(true);
  });

  it("creates, switches, searches, renames, and deletes persisted sessions in on-demand History popover, switches model via top-bar pill, renders MCP pill, and handles Stop/Vault switch", async () => {
    setupCommonWorkspaceMocks();
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([
      TEST_PROVIDER,
      SECOND_PROVIDER,
    ]);
    vi.spyOn(tauriApi, "mcpListServers").mockResolvedValue([
      {
        id: "gh",
        name: "GitHub",
        transport: "stdio",
        enabled: true,
        vault_enabled: null,
        effective_enabled: true,
        command: "npx",
        args: [],
        env: {},
        url: null,
        headers: {},
        auth_type: "none",
        oauth_client_id: null,
        oauth_authenticated: false,
        status: "connected",
        error: null,
        protocol_version: "2024-11-05",
        server_info: null,
        tool_count: 2,
        resource_count: 1,
        prompt_count: 1,
      },
    ]);

    let sessionsVaultA: tauriApi.ChatSessionRecord[] = [
      {
        id: "a-1",
        title: "Vault A First Chat",
        provider_id: "prov-openai",
        created_at: 1000,
        updated_at: 2000,
      },
      {
        id: "a-2",
        title: "Vault A Second Chat",
        provider_id: "prov-claude",
        created_at: 900,
        updated_at: 1500,
      },
    ];
    const sessionsVaultB: tauriApi.ChatSessionRecord[] = [
      {
        id: "b-1",
        title: "Vault B Research",
        provider_id: "prov-openai",
        created_at: 3000,
        updated_at: 3000,
      },
    ];

    let activeVault = "A";
    vi.spyOn(tauriApi, "chatListSessions").mockImplementation(async () =>
      activeVault === "A" ? sessionsVaultA : sessionsVaultB,
    );
    vi.spyOn(tauriApi, "chatCreateSession").mockImplementation(async (title) => {
      const created: tauriApi.ChatSessionRecord = {
        id: "a-new",
        title: title || "New Chat",
        provider_id: "prov-openai",
        created_at: 2500,
        updated_at: 2500,
      };
      sessionsVaultA = [created, ...sessionsVaultA];
      return created;
    });
    vi.spyOn(tauriApi, "chatRenameSession").mockImplementation(
      async (sid, title) => {
        const updated: tauriApi.ChatSessionRecord = {
          ...(sessionsVaultA.find((s) => s.id === sid) ?? sessionsVaultA[0]),
          title,
          updated_at: 2600,
        };
        sessionsVaultA = sessionsVaultA.map((s) => (s.id === sid ? updated : s));
        return updated;
      },
    );
    vi.spyOn(tauriApi, "chatListMessages").mockImplementation(async (sid) => {
      if (sid === "a-1") {
        return [
          {
            id: "m-a1",
            session_id: "a-1",
            seq: 1,
            role: "assistant",
            content_json: JSON.stringify({ text: "Hello from Vault A session 1" }),
            created_at: 1000,
          },
        ];
      }
      if (sid === "a-2") {
        return [
          {
            id: "m-a2",
            session_id: "a-2",
            seq: 1,
            role: "assistant",
            content_json: JSON.stringify({ text: "Hello from Vault A session 2" }),
            created_at: 1000,
          },
        ];
      }
      if (sid === "b-1") {
        return [
          {
            id: "m-b1",
            session_id: "b-1",
            seq: 1,
            role: "assistant",
            content_json: JSON.stringify({ text: "Isolated Vault B history" }),
            created_at: 3000,
          },
        ];
      }
      return [];
    });
    vi.spyOn(tauriApi, "chatUpdateSessionProvider").mockImplementation(
      async (sid, pid) => ({
        ...(sessionsVaultA.find((s) => s.id === sid) ?? sessionsVaultA[0]),
        provider_id: pid ?? null,
      }),
    );
    const deleteSessionSpy = vi
      .spyOn(tauriApi, "chatDeleteSession")
      .mockResolvedValue();

    useAiStore.setState({
      providers: [TEST_PROVIDER, SECOND_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
    });
    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
    });

    render(<AiWorkspaceView />);

    await waitFor(() => {
      expect(screen.getByText("Hello from Vault A session 1")).toBeTruthy();
      expect(screen.getByLabelText("Active MCP servers: 1")).toBeTruthy();
    });

    // No permanent session rail and History popover starts closed
    expect(screen.queryByLabelText("AI Sessions")).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Chat History" })).toBeNull();
    const historyToggle = screen.getByRole("button", { name: /^History/i });
    expect(historyToggle.getAttribute("aria-expanded")).toBe("false");
    expect(historyToggle.getAttribute("aria-haspopup")).toBe("dialog");

    const input = screen.getByLabelText("Ask AI agent") as HTMLTextAreaElement;
    // Empty state is hidden while a-1 has messages; create new chat to verify empty state Spotlight pills
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "New Chat" }));
    });
    expect(
      screen.getByRole("heading", { name: "What can I help you with?" }),
    ).toBeTruthy();
    expect(screen.getByText("Search & Summarize")).toBeTruthy();
    fireEvent.click(screen.getByText("Organize & Tag"));
    expect(input.value.length).toBeGreaterThan(10);

    // Open on-demand History popover, search, and select a session (auto-closes popover!)
    fireEvent.click(historyToggle);
    expect(historyToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("dialog", { name: "Chat History" })).toBeTruthy();

    const searchInput = screen.getByLabelText("Search chat sessions");
    fireEvent.change(searchInput, { target: { value: "Second" } });
    expect(screen.queryByRole("button", { name: "Vault A First Chat" })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Vault A Second Chat" }));
    });
    await waitFor(() => {
      expect(screen.getByText("Hello from Vault A session 2")).toBeTruthy();
    });
    expect(screen.queryByRole("dialog", { name: "Chat History" })).toBeNull();
    expect(historyToggle.getAttribute("aria-expanded")).toBe("false");

    // Re-open History popover: search was cleared on close, inline rename + Escape on rename keeps popover open, then Escape, toggle-click, & outside click close popover
    fireEvent.click(historyToggle);
    expect(
      (screen.getByLabelText("Search chat sessions") as HTMLInputElement).value,
    ).toBe("");
    fireEvent.click(
      screen.getByRole("button", { name: "Rename Vault A Second Chat" }),
    );
    const renameInputEsc = screen.getByLabelText("Rename chat session");
    fireEvent.keyDown(renameInputEsc, { key: "Escape" });
    expect(screen.queryByLabelText("Rename chat session")).toBeNull();
    expect(screen.getByRole("dialog", { name: "Chat History" })).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Rename Vault A Second Chat" }),
    );
    const renameInput = screen.getByLabelText("Rename chat session");
    fireEvent.change(renameInput, { target: { value: "Renamed Strategy Chat" } });
    await act(async () => {
      fireEvent.submit(renameInput.closest("form")!);
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Renamed Strategy Chat" }),
      ).toBeTruthy();
    });

    // Escape closes History popover
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Chat History" })).toBeNull();

    // Clicking History button a second time (mouseDown + click) toggles it closed cleanly
    fireEvent.mouseDown(historyToggle);
    fireEvent.click(historyToggle);
    expect(screen.getByRole("dialog", { name: "Chat History" })).toBeTruthy();
    fireEvent.mouseDown(historyToggle);
    fireEvent.click(historyToggle);
    expect(screen.queryByRole("dialog", { name: "Chat History" })).toBeNull();

    // Outside mousedown closes History popover (and clears search)
    fireEvent.click(historyToggle);
    fireEvent.change(screen.getByLabelText("Search chat sessions"), {
      target: { value: "First" },
    });
    expect(screen.getByRole("dialog", { name: "Chat History" })).toBeTruthy();
    fireEvent.mouseDown(input);
    expect(screen.queryByRole("dialog", { name: "Chat History" })).toBeNull();
    fireEvent.click(historyToggle);
    expect(
      (screen.getByLabelText("Search chat sessions") as HTMLInputElement).value,
    ).toBe("");
    fireEvent.mouseDown(input);

    // Switch model profile via top-bar borderless pill dropdown (and verify second click toggles closed)
    const modelPill = screen.getByRole("button", { name: "AI model profile" });
    fireEvent.mouseDown(modelPill);
    fireEvent.click(modelPill);
    expect(screen.getByRole("menu", { name: "AI models" })).toBeTruthy();
    fireEvent.mouseDown(modelPill);
    fireEvent.click(modelPill);
    expect(screen.queryByRole("menu", { name: "AI models" })).toBeNull();
    fireEvent.click(modelPill);
    expect(
      screen.getByRole("menuitem", { name: "Manage Models..." }),
    ).toBeTruthy();
    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitemradio", {
          name: /Claude · claude-sonnet-4-20250514/i,
        }),
      );
    });
    expect(useAiStore.getState().activeProviderId).toBe("prov-claude");
    expect(screen.queryByRole("menu", { name: "AI models" })).toBeNull();

    // Live Stop button during hung stream
    const abortSpy = vi.spyOn(tauriApi, "llmAbortStream").mockResolvedValue(true);
    vi.spyOn(tauriApi, "chatAppendMessage").mockImplementation(
      async (sid, role, json, id) => ({
        id: id ?? "u-1",
        session_id: sid,
        seq: 2,
        role,
        content_json: json,
        created_at: Date.now(),
      }),
    );
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (_req, onEvent) => {
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: "Streaming half response..." });
      });
      return "live-hung-stream";
    });

    fireEvent.change(input, { target: { value: "Tell me more" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    });

    const stopBtn = await screen.findByRole("button", {
      name: "Stop AI response",
    });
    // While busy, opening History shows session switch/rename/delete buttons disabled
    fireEvent.click(historyToggle);
    const switchOtherBtn = screen.getByRole("button", {
      name: "Vault A First Chat",
    }) as HTMLButtonElement;
    expect(switchOtherBtn.disabled).toBe(true);

    await act(async () => {
      fireEvent.click(stopBtn);
    });
    expect(abortSpy).toHaveBeenCalledWith("live-hung-stream");
    expect(useAiStore.getState().agentStatus).toBe("idle");

    // Switch Vault from Vault A -> Vault B: closes popover, clears Vault A messages and loads Vault B's sessions
    activeVault = "B";
    await act(async () => {
      useVaultStore.setState({
        vaultPath: "D:/VaultB",
        vaultHash: "hash-b",
      });
    });

    await waitFor(() => {
      expect(screen.getByText("Isolated Vault B history")).toBeTruthy();
    });
    expect(screen.queryByText("Hello from Vault A session 2")).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Chat History" })).toBeNull();

    // Delete session in Vault B via History popover
    fireEvent.click(historyToggle);
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Delete Vault B Research" }),
      );
    });
    expect(deleteSessionSpy).toHaveBeenCalledWith("b-1");
  });

  it("enforces destructive delete_note guard (never Always Allow, red Trash warning + Approve Delete) while edit_note retains Always Allow and Revert, plus app badge", async () => {
    const onApprove = vi.fn();
    const onReject = vi.fn();
    const onAlwaysAllow = vi.fn();

    // 1. delete_note card: red destructive warning, Approve Delete + Reject, NEVER Always Allow
    const { rerender } = render(
      <ToolApprovalCard
        isActiveApproval={true}
        onApprove={onApprove}
        onReject={onReject}
        onAlwaysAllow={onAlwaysAllow}
        toolCall={{
          id: "tc-del-1",
          name: "delete_note",
          source: "vault",
          requireAlwaysConfirm: true,
          args: { rel_path: "notes/obsolete.md" },
          rawArguments: '{"rel_path":"notes/obsolete.md"}',
          mutating: true,
          status: "awaiting_approval",
          summary: "Move 'notes/obsolete.md' to OS Trash",
          affectedPaths: ["notes/obsolete.md"],
        }}
      />,
    );

    expect(screen.getByText("Moves to OS Trash · Reversible via Undo")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve Delete" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reject" })).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Always Allow in This Vault" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();

    // Even if requireAlwaysConfirm was omitted on delete_note, toolName === "delete_note" still hides Always Allow
    rerender(
      <ToolApprovalCard
        isActiveApproval={true}
        onApprove={onApprove}
        onReject={onReject}
        onAlwaysAllow={onAlwaysAllow}
        toolCall={{
          id: "tc-del-2",
          name: "delete_note",
          source: "vault",
          args: { rel_path: "notes/obsolete.md" },
          rawArguments: '{"rel_path":"notes/obsolete.md"}',
          mutating: true,
          status: "awaiting_approval",
          summary: "Move 'notes/obsolete.md' to OS Trash",
        }}
      />,
    );
    expect(
      screen.queryByRole("button", { name: "Always Allow in This Vault" }),
    ).toBeNull();

    // 2. Non-delete tool with requireAlwaysConfirm: true also hides Always Allow
    rerender(
      <ToolApprovalCard
        isActiveApproval={true}
        onApprove={onApprove}
        onReject={onReject}
        onAlwaysAllow={onAlwaysAllow}
        toolCall={{
          id: "tc-confirm-custom",
          name: "custom_dangerous_op",
          source: "mcp",
          requireAlwaysConfirm: true,
          args: { target: "all" },
          rawArguments: '{"target":"all"}',
          mutating: true,
          status: "awaiting_approval",
          summary: "Confirm dangerous op",
        }}
      />,
    );
    expect(screen.getByText("MCP")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Always Allow in This Vault" }),
    ).toBeNull();

    // 3. App source tool renders clean App badge
    rerender(
      <ToolApprovalCard
        toolCall={{
          id: "tc-app-1",
          name: "app_set_ui_preferences",
          source: "app",
          args: { theme: "dark" },
          rawArguments: '{"theme":"dark"}',
          mutating: false,
          status: "applied",
          summary: "Updated UI preferences",
        }}
      />,
    );
    expect(screen.getByText("App")).toBeTruthy();
    expect(screen.getByText("Updated UI preferences")).toBeTruthy();

    // 4. Full edit_note flow with Always Allow in This Vault, diff preview, and one-click Undo Change (Revert)
    cleanup();
    setupCommonWorkspaceMocks();
    vi.spyOn(tauriApi, "listVaultToolDefinitions").mockResolvedValue([
      EDIT_TOOL_DEF,
      DELETE_TOOL_DEF,
    ]);
    vi.spyOn(tauriApi, "getToolApprovalPolicy").mockResolvedValue("ask");
    vi.spyOn(tauriApi, "chatCreateSession").mockResolvedValue({
      id: "sess-diff",
      title: "Edit alpha",
      provider_id: "prov-openai",
      created_at: 1000,
      updated_at: 1000,
    });
    vi.spyOn(tauriApi, "chatAppendMessage").mockImplementation(
      async (sessionId, role, contentJson, id) => ({
        id: id ?? `m-${Date.now()}`,
        session_id: sessionId,
        seq: 1,
        role,
        content_json: contentJson,
        created_at: Date.now(),
      }),
    );
    const updateMsgSpy = vi
      .spyOn(tauriApi, "chatUpdateMessage")
      .mockImplementation(async (id, contentJson) => ({
        id,
        session_id: "sess-diff",
        seq: 1,
        role: "assistant",
        content_json: contentJson,
        created_at: Date.now(),
      }));
    const writeNoteSpy = vi.spyOn(tauriApi, "writeNoteFile").mockResolvedValue({
      rel_path: "notes/alpha.md",
      hash: "h-flushed",
      mtime_ms: 2000,
    });
    const readNoteSpy = vi
      .spyOn(tauriApi, "readNoteFile")
      .mockResolvedValueOnce({
        rel_path: "notes/alpha.md",
        content: "# Alpha\n\nUpdated line\n",
        hash: "h-applied",
        mtime_ms: 3000,
      })
      .mockResolvedValueOnce({
        rel_path: "notes/alpha.md",
        content: "# Alpha\n\nDirty user line\n",
        hash: "h-reverted",
        mtime_ms: 4000,
      });

    const previewRes: VaultToolResult = {
      tool_name: "edit_note",
      mutating: true,
      preview_only: true,
      applied: false,
      summary: "Preview edit to 'notes/alpha.md'",
      data: { rel_path: "notes/alpha.md" },
      diffs: [
        {
          rel_path: "notes/alpha.md",
          previous_rel_path: null,
          kind: "edit",
          unified_diff:
            "--- a/notes/alpha.md\n+++ b/notes/alpha.md\n@@ -1,3 +1,3 @@\n # Alpha\n \n-Dirty user line\n+Updated line\n",
          additions: 1,
          deletions: 1,
        },
      ],
      snapshot_id: null,
      affected_paths: ["notes/alpha.md"],
    };
    const appliedRes: VaultToolResult = {
      ...previewRes,
      preview_only: false,
      applied: true,
      summary: "Updated 'notes/alpha.md'",
      snapshot_id: "snap-alpha-1",
    };

    const execVaultSpy = vi
      .spyOn(tauriApi, "executeVaultTool")
      .mockImplementation(async (_name, _args, previewOnly) =>
        previewOnly ? previewRes : appliedRes,
      );
    const revertSpy = vi
      .spyOn(tauriApi, "revertAiSnapshot")
      .mockResolvedValue(["notes/alpha.md"]);

    let turn = 0;
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (_req, onEvent) => {
      turn += 1;
      if (turn === 1) {
        queueMicrotask(() => {
          onEvent({ type: "tool_call_start", id: "call-alpha-edit", name: "edit_note" });
          onEvent({
            type: "tool_call_args_delta",
            id: "call-alpha-edit",
            args_delta: JSON.stringify({
              rel_path: "notes/alpha.md",
              old_text: "Dirty user line",
              new_text: "Updated line",
            }),
          });
          onEvent({ type: "tool_call_end", id: "call-alpha-edit" });
          onEvent({ type: "done", stop_reason: "tool_calls" });
        });
        return "stream-edit-1";
      }
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: "Applied edit to [[notes/alpha.md]]." });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return "stream-edit-2";
    });

    useAiStore.setState({
      providers: [TEST_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
    });
    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
      openTabs: [
        {
          id: "tab-alpha",
          relPath: "notes/alpha.md",
          title: "Alpha",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "# Alpha\n\nDirty user line\n",
          savedContent: "# Alpha\n\nOriginal\n",
          diskHash: "h-orig",
          diskMtimeMs: 1000,
          isDirty: true,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
      activeTabId: "tab-alpha",
    });

    render(<AiWorkspaceView />);

    const input = screen.getByLabelText("Ask AI agent");
    fireEvent.change(input, { target: { value: "Improve wording in alpha.md" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    });

    const approveBtn = await screen.findByRole("button", { name: "Approve" });
    expect(
      screen.getByRole("button", { name: "Always Allow in This Vault" }),
    ).toBeTruthy();
    expect(screen.getByText("Dirty user line")).toBeTruthy();
    expect(screen.getByText("Updated line")).toBeTruthy();
    expect(writeNoteSpy).toHaveBeenCalledWith(
      "notes/alpha.md",
      "# Alpha\n\nDirty user line\n",
    );

    await act(async () => {
      fireEvent.click(approveBtn);
    });

    await waitFor(() => {
      expect(screen.getByText(/Applied edit to/i)).toBeTruthy();
    });
    expect(execVaultSpy).toHaveBeenCalledTimes(2);
    expect(useVaultStore.getState().openTabs[0]?.content).toBe(
      "# Alpha\n\nUpdated line\n",
    );

    const undoBtn = screen.getByRole("button", { name: "Undo Change" });
    await act(async () => {
      fireEvent.click(undoBtn);
    });

    expect(revertSpy).toHaveBeenCalledWith("snap-alpha-1");
    expect(readNoteSpy).toHaveBeenCalledTimes(2);
    expect(useVaultStore.getState().openTabs[0]?.content).toBe(
      "# Alpha\n\nDirty user line\n",
    );
    expect(updateMsgSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Reverted")).toBeTruthy();
  });

  it("executes app_set_ui_preferences without approval, defers app_open_note behind edit_note approval, shows recovery banner when leaving AI Hub while awaiting approval, and surfaces single-page conflict cleanly", async () => {
    setupCommonWorkspaceMocks();
    vi.spyOn(tauriApi, "listVaultToolDefinitions").mockResolvedValue([EDIT_TOOL_DEF]);
    vi.spyOn(tauriApi, "getToolApprovalPolicy").mockResolvedValue("ask");
    vi.spyOn(tauriApi, "chatCreateSession").mockResolvedValue({
      id: "sess-app-1",
      title: "App Control",
      provider_id: "prov-openai",
      created_at: 1000,
      updated_at: 1000,
    });
    vi.spyOn(tauriApi, "chatAppendMessage").mockImplementation(
      async (sessionId, role, contentJson, id) => ({
        id: id ?? `msg-${Date.now()}-${Math.random()}`,
        session_id: sessionId,
        seq: 1,
        role,
        content_json: contentJson,
        created_at: Date.now(),
      }),
    );
    vi.spyOn(tauriApi, "readNoteFile").mockImplementation(async (relPath) => ({
      rel_path: relPath,
      content: `---\ntitle: ${relPath.replace(/\.md$/, "")}\n---\n\nBody\n`,
      hash: `h-${relPath}`,
      mtime_ms: 1000,
    }));
    vi.spyOn(tauriApi, "executeVaultTool").mockImplementation(
      async (_name, _args, previewOnly) => ({
        tool_name: "edit_note",
        mutating: true,
        preview_only: Boolean(previewOnly),
        applied: !previewOnly,
        summary: previewOnly ? "Preview edit Target.md" : "Edited Target.md",
        data: { rel_path: "Target.md" },
        diffs: [
          {
            rel_path: "Target.md",
            previous_rel_path: null,
            kind: "edit",
            unified_diff: "--- a/Target.md\n+++ b/Target.md\n@@ -1 +1 @@\n-old\n+new\n",
            additions: 1,
            deletions: 1,
          },
        ],
        snapshot_id: previewOnly ? null : "snap-target-1",
        affected_paths: ["Target.md"],
      }),
    );

    let turn = 0;
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (_req, onEvent) => {
      turn += 1;
      if (turn === 1) {
        // First turn: app_set_ui_preferences auto-executes without approval
        queueMicrotask(() => {
          onEvent({
            type: "tool_call_start",
            id: "tc-theme",
            name: "app_set_ui_preferences",
          });
          onEvent({
            type: "tool_call_args_delta",
            id: "tc-theme",
            args_delta: '{"theme":"dark"}',
          });
          onEvent({ type: "tool_call_end", id: "tc-theme" });
          onEvent({ type: "done", stop_reason: "tool_calls" });
        });
        return "s-app-1";
      }
      if (turn === 2) {
        queueMicrotask(() => {
          onEvent({ type: "text_delta", text: "Switched to dark theme." });
          onEvent({ type: "done", stop_reason: "stop" });
        });
        return "s-app-2";
      }
      if (turn === 3) {
        // Second user prompt: app_open_note + edit_note in same turn
        queueMicrotask(() => {
          onEvent({
            type: "tool_call_start",
            id: "tc-open",
            name: "app_open_note",
          });
          onEvent({
            type: "tool_call_args_delta",
            id: "tc-open",
            args_delta: '{"rel_path":"Target.md"}',
          });
          onEvent({ type: "tool_call_end", id: "tc-open" });

          onEvent({
            type: "tool_call_start",
            id: "tc-edit",
            name: "edit_note",
          });
          onEvent({
            type: "tool_call_args_delta",
            id: "tc-edit",
            args_delta: '{"rel_path":"Target.md","old_text":"old","new_text":"new"}',
          });
          onEvent({ type: "tool_call_end", id: "tc-edit" });
          onEvent({ type: "done", stop_reason: "tool_calls" });
        });
        return "s-app-3";
      }
      if (turn === 4) {
        queueMicrotask(() => {
          onEvent({ type: "text_delta", text: "Edited and opened Target." });
          onEvent({ type: "done", stop_reason: "stop" });
        });
        return "s-app-4";
      }
      // Conflict turn
      if (turn === 5) {
        queueMicrotask(() => {
          onEvent({
            type: "tool_call_start",
            id: "tc-open-conflict",
            name: "app_open_note",
          });
          onEvent({
            type: "tool_call_args_delta",
            id: "tc-open-conflict",
            args_delta: '{"rel_path":"Other.md"}',
          });
          onEvent({ type: "tool_call_end", id: "tc-open-conflict" });
          onEvent({ type: "done", stop_reason: "tool_calls" });
        });
        return "s-app-5";
      }
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: "Attempting to open Other." });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return "s-app-6";
    });

    useAiStore.setState({
      providers: [TEST_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
    });
    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
      notesCatalog: [
        { relPath: "Home.md", title: "Home", icon: null, fileStem: "Home" },
        { relPath: "Target.md", title: "Target", icon: null, fileStem: "Target" },
        { relPath: "Other.md", title: "Other", icon: null, fileStem: "Other" },
      ],
      openTabs: [
        {
          id: "tab-home",
          relPath: "Home.md",
          title: "Home",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "# Home\n",
          savedContent: "# Home\n",
          diskHash: "h-home",
          diskMtimeMs: 1000,
          isDirty: false,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
      activeTabId: "tab-home",
      navCurrent: { kind: "note", relPath: "Home.md" },
    });

    render(<WorkspaceLayout />);

    // Open AI Hub
    fireEvent.click(screen.getByRole("button", { name: /^AI$/i }));
    expect(await screen.findByTestId("ai-workspace-view")).toBeTruthy();

    // 1. app_set_ui_preferences toggles dark theme automatically without approval
    const input = screen.getByLabelText("Ask AI agent");
    fireEvent.change(input, { target: { value: "Switch to dark theme" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    });
    await waitFor(() => {
      expect(screen.getByText("Switched to dark theme.")).toBeTruthy();
    });
    expect(useEditorStore.getState().theme).toBe("dark");
    expect(screen.getByText("App")).toBeTruthy();

    // 2. app_open_note + edit_note pauses at awaiting_approval BEFORE navigating away
    fireEvent.change(input, { target: { value: "Edit and open Target" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    });

    await waitFor(() => {
      expect(useAiStore.getState().agentStatus).toBe("awaiting_approval");
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(true);
    expect(screen.getByTestId("sidebar-ai-busy-dot")).toBeTruthy();

    // Manually leave AI Hub (e.g., click Home in Sidebar) while awaiting_approval -> recovery banner appears!
    await act(async () => {
      await useVaultStore.getState().openNoteTab("Home.md");
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);
    const recoveryBanner = await screen.findByTestId("ai-approval-recovery-banner");
    expect(recoveryBanner.textContent).toContain("AI is waiting for your approval");

    // Click "Open AI Workspace" in the recovery banner -> returns directly to AI Workspace
    fireEvent.click(
      within(recoveryBanner).getByRole("button", { name: "Open AI Workspace" }),
    );
    expect(useVaultStore.getState().aiHubOpen).toBe(true);
    expect(screen.queryByTestId("ai-approval-recovery-banner")).toBeNull();

    // Approve edit_note -> completes turn -> executes queued app_open_note -> opens Target.md + shows toast!
    const approveBtn = await screen.findByRole("button", { name: "Approve" });
    await act(async () => {
      fireEvent.click(approveBtn);
    });

    await waitFor(() => {
      expect(useVaultStore.getState().aiHubOpen).toBe(false);
      expect(
        useVaultStore.getState().openTabs.some((t) => t.relPath === "Target.md"),
      ).toBe(true);
    });
    expect(useEditorStore.getState().statusToast?.message).toContain(
      "AI opened Target · Press ‹ to return to AI",
    );

    // 3. Single-page conflict blocks post-turn app_open_note -> keeps AI Hub open & surfaces warning/error toast cleanly
    const targetTabId = useVaultStore
      .getState()
      .openTabs.find((t) => t.relPath === "Target.md")!.id;
    act(() => {
      useVaultStore.setState((s) => ({
        openTabs: s.openTabs.map((t) =>
          t.id === targetTabId
            ? {
                ...t,
                isDirty: true,
                conflict: {
                  diskContent: "disk",
                  diskHash: "h-disk",
                  diskMtimeMs: 2000,
                  detectedAt: 2000,
                },
              }
            : t,
        ),
      }));
      useVaultStore.getState().openAiHub();
    });

    const input2 = await screen.findByLabelText("Ask AI agent");
    fireEvent.change(input2, { target: { value: "Open Other.md" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    });

    await waitFor(() => {
      expect(screen.getByText("Attempting to open Other.")).toBeTruthy();
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(true);
    expect(useEditorStore.getState().statusToast).not.toBeNull();
  });

  it("renders zero decorative emojis in Starter cards & ContextPicker, and preserves resolveNoteCitationPath behavior", async () => {
    expect(resolveNoteCitationPath("docs/guide#Heading", [])).toBe(
      "docs/guide.md",
    );
    expect(resolveNoteCitationPath("[[docs/guide#Heading|Guide]]", [])).toBe(
      "docs/guide.md",
    );

    setupCommonWorkspaceMocks();
    useAiStore.setState({
      providers: [TEST_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
    });
    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
      notesCatalog: [
        {
          relPath: "notes/rocket.md",
          title: "Rocket Plan",
          icon: "🚀",
          fileStem: "rocket",
        },
      ],
    });

    render(<AiWorkspaceView />);
    fireEvent.click(screen.getByRole("button", { name: "Add context with @" }));
    const noteOption = await screen.findByRole("option", {
      name: /Rocket Plan/i,
    });
    expect(noteOption).toBeTruthy();
    expect(screen.queryByText("🚀")).toBeNull();
  });

  it("blocks approval on conflicted open tabs, executes post-turn app_open_modal & app_open_folder_view, and aborts active AI runs on WorkspaceLayout unmount", async () => {
    // 1. Conflicted open tab blocks Approve & Always Allow on ToolApprovalCard
    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
      openTabs: [
        {
          id: "tab-conflicted",
          relPath: "notes/conflict.md",
          title: "Conflict Note",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "local unsaved",
          savedContent: "orig",
          diskHash: "h1",
          diskMtimeMs: 1000,
          isDirty: true,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: {
            diskContent: "disk modified",
            diskHash: "h2",
            diskMtimeMs: 2000,
            detectedAt: 2000,
          },
          deletedOnDisk: false,
        },
      ],
    });

    const onApprove = vi.fn();
    const onReject = vi.fn();
    const onAlwaysAllow = vi.fn();

    render(
      <ToolApprovalCard
        isActiveApproval={true}
        onApprove={onApprove}
        onReject={onReject}
        onAlwaysAllow={onAlwaysAllow}
        toolCall={{
          id: "tc-conf-1",
          name: "edit_note",
          source: "vault",
          args: { rel_path: "notes/conflict.md" },
          rawArguments: '{"rel_path":"notes/conflict.md"}',
          mutating: true,
          status: "awaiting_approval",
          summary: "Preview edit to 'notes/conflict.md'",
          affectedPaths: ["notes/conflict.md"],
          diffs: [
            {
              rel_path: "notes/conflict.md",
              previous_rel_path: null,
              kind: "edit",
              unified_diff:
                "--- a/notes/conflict.md\n+++ b/notes/conflict.md\n@@ -1 +1 @@\n-a\n+b\n",
              additions: 1,
              deletions: 1,
            },
          ],
        }}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("notes/conflict.md");
    expect(
      (screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (
        screen.getByRole("button", {
          name: "Always Allow in This Vault",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onApprove).not.toHaveBeenCalled();
    cleanup();

    // 2. Post-turn app_open_folder_view, app_open_modal(settings), and unmount abort
    setupCommonWorkspaceMocks();
    vi.spyOn(tauriApi, "chatCreateSession").mockResolvedValue({
      id: "sess-post-modal",
      title: "Post Turn",
      provider_id: TEST_PROVIDER.id,
      created_at: 1000,
      updated_at: 1000,
    });
    vi.spyOn(tauriApi, "chatAppendMessage").mockImplementation(
      async (sid, role, json, id) => ({
        id: id ?? `msg-${Date.now()}-${Math.random()}`,
        session_id: sid,
        seq: 1,
        role,
        content_json: json,
        created_at: Date.now(),
      }),
    );
    const abortSpy = vi.spyOn(tauriApi, "llmAbortStream").mockResolvedValue(true);
    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async () => "hung-unmount");

    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
      tree: [
        {
          rel_path: "Docs",
          name: "Docs",
          is_dir: true,
          mtime_ms: 1000,
          children: [],
        },
      ],
    });
    useAiStore.setState({
      providers: [TEST_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
    });

    const { unmount } = render(<WorkspaceLayout />);

    // Open folder view via pendingPostTurnAction
    act(() => {
      useVaultStore.getState().openAiHub();
      useAiStore.setState({
        pendingPostTurnAction: {
          kind: "open_folder_view",
          folderRel: "Docs",
          mode: "kanban",
        },
      });
    });
    await waitFor(() => {
      expect(useVaultStore.getState().aiHubOpen).toBe(false);
      expect(useVaultStore.getState().activeFolderView).toEqual({
        folderRel: "Docs",
        mode: "kanban",
      });
    });

    // Open Settings modal (mcp tab) via pendingPostTurnAction
    act(() => {
      useAiStore.setState({
        pendingPostTurnAction: {
          kind: "open_modal",
          modal: "settings",
          settingsTab: "mcp",
        },
      });
    });
    await waitFor(() => {
      expect(
        screen.getByRole("tab", { name: "MCP Servers" }).getAttribute("aria-selected"),
      ).toBe("true");
    });

    // Unmount aborts active AI stream cleanly
    let hungPromise!: Promise<void>;
    await act(async () => {
      hungPromise = useAiStore
        .getState()
        .sendPrompt({ text: "Hung on unmount" });
      await vi.waitFor(() => {
        expect(streamSpy).toHaveBeenCalledTimes(1);
      });
    });
    expect(useAiStore.getState().agentStatus).toBe("streaming");
    act(() => {
      unmount();
    });
    await hungPromise;
    expect(abortSpy).toHaveBeenCalledWith("hung-unmount");
    expect(useAiStore.getState().agentStatus).toBe("idle");
    expect(useAiStore.getState().activeVaultKey).toBeNull();
  });

  it("preserves Ctrl+I Italic inside ProseMirror & editable inputs while supporting Ctrl+I outside and Ctrl+Shift+I everywhere (and ignores Ctrl+\\ in AI Hub)", async () => {
    setupCommonWorkspaceMocks();
    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
      notesCatalog: [
        {
          relPath: "notes/alpha.md",
          title: "Alpha Note",
          icon: null,
          fileStem: "alpha",
        },
        {
          relPath: "notes/beta.md",
          title: "Beta Note",
          icon: null,
          fileStem: "beta",
        },
      ],
      openTabs: [
        {
          id: "tab-alpha",
          relPath: "notes/alpha.md",
          title: "Alpha Note",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "# Alpha Note\n\nhello world\n",
          savedContent: "# Alpha Note\n\nhello world\n",
          diskHash: "h-alpha",
          diskMtimeMs: 1000,
          isDirty: false,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
      activeTabId: "tab-alpha",
      navCurrent: { kind: "note", relPath: "notes/alpha.md" },
    });

    const { container } = render(<WorkspaceLayout />);

    const proseMirror = await waitFor(() => {
      const el = container.querySelector(".ProseMirror") as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });

    // Wait for Tiptap editor registration and select "hello" to test real Mod-i Italic formatting
    const editor = await waitFor(() => {
      const ed = getTabEditor("tab-alpha", "primary");
      expect(ed).toBeTruthy();
      return ed!;
    });
    const docSize = editor.state.doc.content.size;
    act(() => {
      editor.commands.setTextSelection({
        from: Math.max(1, docSize - 6),
        to: Math.max(1, docSize - 1),
      });
    });

    // 1. Bare Ctrl+I inside .ProseMirror must NOT open AI Workspace and lets ProseMirror handle Italic
    fireEvent.keyDown(proseMirror, {
      key: "i",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);
    expect(editor.isActive("italic")).toBe(true);

    // 2. Bare Ctrl+I inside <input> (e.g., Page title) must also stay untouched
    const titleInput = screen.getByLabelText("Page title");
    fireEvent.keyDown(titleInput, {
      key: "i",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);

    // 3. Ctrl+Shift+I from inside .ProseMirror DOES open AI Workspace (and does not undo Italic)
    await act(async () => {
      fireEvent.keyDown(proseMirror, {
        key: "I",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(true);
    expect(editor.isActive("italic")).toBe(true);
    expect(await screen.findByTestId("ai-workspace-view")).toBeTruthy();

    // 4. Ctrl+\ Split View shortcut is ignored while AI Hub is active
    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    expect(useVaultStore.getState().splitTabId).toBeNull();

    // 5. Bare Ctrl+I inside composer <textarea> does NOT leave AI Workspace, but Ctrl+Shift+I toggles it closed
    const composer = screen.getByLabelText("Ask AI agent");
    fireEvent.keyDown(composer, {
      key: "i",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(true);

    await act(async () => {
      fireEvent.keyDown(composer, {
        key: "I",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);

    // 6. Bare Ctrl+I outside editable fields opens AI Workspace
    await act(async () => {
      fireEvent.keyDown(window, { key: "i", ctrlKey: true });
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(true);
  });

  it("excludes virtual parent tabs from getWorkspaceState / Include Last Active Note and guards missing/deleted post-turn modals and stale vault errors", async () => {
    setupCommonWorkspaceMocks();
    useAiStore.setState({
      providers: [TEST_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
    });
    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
      notesCatalog: [
        {
          relPath: "notes/real.md",
          title: "Real Note",
          icon: null,
          fileStem: "real",
        },
      ],
      openTabs: [
        {
          id: "tab-virtual-projects",
          relPath: "Projects.md",
          title: "Projects",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "",
          savedContent: "",
          diskHash: "",
          diskMtimeMs: 0,
          isDirty: false,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
          isVirtual: true,
        },
      ],
      activeTabId: "tab-virtual-projects",
      aiHubOpen: true,
      navCurrent: { kind: "ai_hub", sessionId: null },
    });

    // 1. Live snapshot & app_get_workspace_state filter out virtual parent tabs
    const snapshot = buildLiveAppWorkspaceSnapshot();
    expect(snapshot.openTabs).toEqual([]);
    expect(snapshot.activeTabId).toBeNull();

    const testHost = {
      getWorkspaceState: buildLiveAppWorkspaceSnapshot,
      toggleFavorite: async () => {},
      setTheme: async () => {},
      setTabsEnabled: async () => {},
      setSidebarOpen: () => {},
      setRightDrawerOpen: () => {},
      setRightDrawerTab: () => {},
      setVersionRetentionLimit: async () => {},
      queuePostTurnAction: () => {},
    };

    const stateRes = await executeAppTool(
      "app_get_workspace_state",
      {},
      testHost,
    );
    if (typeof stateRes === "string") {
      throw new Error("Expected structured tool result");
    }
    expect(stateRes.isError).toBe(false);
    const statePayload = JSON.parse(stateRes.content ?? "{}");
    expect(statePayload.open_tabs).toEqual([]);
    expect(statePayload.active_note).toBeNull();

    // app_open_modal without rel_path rejects when active tab is virtual
    const modalErrRes = await executeAppTool(
      "app_open_modal",
      { modal: "export" },
      testHost,
    );
    if (typeof modalErrRes === "string") {
      throw new Error("Expected structured tool result");
    }
    expect(modalErrRes.isError).toBe(true);
    expect(modalErrRes.summary).toContain("open a note");

    render(<WorkspaceLayout />);

    // 2. Include Last Active Note pill ignores virtual tab -> disabled "No Active Note"
    const currentNoteToggle = await screen.findByRole("button", {
      name: "Include Last Active Note",
    });
    expect(currentNoteToggle.textContent).toContain("No Active Note");
    expect((currentNoteToggle as HTMLButtonElement).disabled).toBe(true);
    expect(currentNoteToggle.getAttribute("aria-pressed")).toBe("false");

    // 3. Post-turn open_modal for deleted/missing path shows warning toast and does NOT open modal
    act(() => {
      useAiStore.setState({
        pendingPostTurnAction: {
          kind: "open_modal",
          modal: "export",
          relPath: "deleted/missing.md",
        },
      });
    });
    await waitFor(() => {
      expect(useEditorStore.getState().statusToast?.kind).toBe("warning");
      expect(useEditorStore.getState().statusToast?.message).toContain(
        "deleted/missing.md",
      );
    });
    expect(screen.queryByRole("dialog")).toBeNull();

    // 4. Post-turn open_modal without relPath when only a virtual tab is open shows warning toast instead of no-oping
    act(() => {
      useEditorStore.getState().clearToast();
      useAiStore.setState({
        pendingPostTurnAction: {
          kind: "open_modal",
          modal: "version_history",
        },
      });
    });
    await waitFor(() => {
      expect(useEditorStore.getState().statusToast?.kind).toBe("warning");
      expect(useEditorStore.getState().statusToast?.message).toContain(
        "Open a saved note",
      );
    });
    expect(screen.queryByRole("dialog")).toBeNull();

    // 5. Vault switch during async open_note rejection prevents stale Vault error toast
    let rejectRead!: (err: Error) => void;
    vi.spyOn(tauriApi, "readNoteFile").mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRead = reject;
        }),
    );
    act(() => {
      useEditorStore.getState().clearToast();
      useAiStore.setState({
        pendingPostTurnAction: {
          kind: "open_note",
          relPath: "deleted/slow.md",
          title: "Slow",
        },
      });
    });
    act(() => {
      useVaultStore.setState({
        vaultPath: "D:/VaultB",
        vaultHash: "hash-b",
      });
      rejectRead(new Error("VaultA ENOENT"));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useEditorStore.getState().statusToast).toBeNull();
  });

  it("clears stale missing pendingAiHubSessionId, syncs navCurrent.sessionId on switch/create for Back navigation, surfaces session errors, and blocks rename submit while busy", async () => {
    setupCommonWorkspaceMocks();
    const sess1: tauriApi.ChatSessionRecord = {
      id: "sess-1",
      title: "First Chat",
      provider_id: TEST_PROVIDER.id,
      created_at: 1000,
      updated_at: 1000,
    };
    const sess2: tauriApi.ChatSessionRecord = {
      id: "sess-2",
      title: "Second Chat",
      provider_id: TEST_PROVIDER.id,
      created_at: 2000,
      updated_at: 2000,
    };
    vi.spyOn(tauriApi, "chatListSessions").mockResolvedValue([sess1, sess2]);
    vi.spyOn(tauriApi, "chatListMessages").mockImplementation(async (sid) => {
      if (sid === "sess-2") {
        return [
          {
            id: "m-2",
            session_id: "sess-2",
            seq: 1,
            role: "assistant",
            content_json: JSON.stringify({
              text: "Check [[docs/guide.md]] for details.",
            }),
            created_at: 2000,
          },
        ];
      }
      return [];
    });
    vi.spyOn(tauriApi, "readNoteFile").mockResolvedValue({
      rel_path: "docs/guide.md",
      content: "# Docs Guide\n",
      hash: "h-guide",
      mtime_ms: 1000,
    });

    useAiStore.setState({
      providers: [TEST_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
    });
    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
      notesCatalog: [
        {
          relPath: "docs/guide.md",
          title: "Docs Guide",
          icon: null,
          fileStem: "guide",
        },
      ],
      aiHubOpen: true,
      navCurrent: { kind: "ai_hub", sessionId: "sess-deleted" },
      pendingAiHubSessionId: "sess-deleted",
    });

    render(<WorkspaceLayout />);

    // 1. Missing pendingAiHubSessionId is still cleared once sessions finish loading
    await waitFor(() => {
      expect(useVaultStore.getState().pendingAiHubSessionId).toBeNull();
    });

    // Open on-demand History popover to interact with sessions
    const historyBtn = screen.getByRole("button", { name: /^History/i });
    fireEvent.click(historyBtn);
    expect(screen.getByRole("button", { name: "Second Chat" })).toBeTruthy();

    // 2. Switching to Second Chat syncs navCurrent.sessionId to "sess-2" and auto-closes History popover
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Second Chat" }));
    });
    expect(useAiStore.getState().activeSessionId).toBe("sess-2");
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "ai_hub",
      sessionId: "sess-2",
    });
    expect(screen.queryByRole("dialog", { name: "Chat History" })).toBeNull();

    // Creating a new session also syncs navCurrent.sessionId
    vi.spyOn(tauriApi, "chatCreateSession").mockResolvedValueOnce({
      id: "sess-3",
      title: "New Chat 3",
      provider_id: TEST_PROVIDER.id,
      created_at: 3000,
      updated_at: 3000,
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "New Chat" }));
    });
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "ai_hub",
      sessionId: "sess-3",
    });

    // Switch back to Second Chat via History popover, click citation -> press Back -> restores Second Chat!
    fireEvent.click(historyBtn);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Second Chat" }));
    });
    expect(screen.queryByRole("dialog", { name: "Chat History" })).toBeNull();
    const citeBtn = await screen.findByRole("button", {
      name: "docs/guide.md",
    });
    await act(async () => {
      fireEvent.click(citeBtn);
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);

    // Temporarily change activeSessionId while away so Back restore proves navCurrent.sessionId drove it
    act(() => {
      useAiStore.setState({ activeSessionId: "sess-1" });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Go Back" }));
    });
    await waitFor(() => {
      expect(useVaultStore.getState().aiHubOpen).toBe(true);
      expect(useAiStore.getState().activeSessionId).toBe("sess-2");
    });

    // 3. Inline rename <form onSubmit> is guarded when isBusy (inside History popover)
    fireEvent.click(screen.getByRole("button", { name: /^History/i }));
    fireEvent.click(screen.getByRole("button", { name: "Rename Second Chat" }));
    const renameInput = screen.getByLabelText("Rename chat session");
    fireEvent.change(renameInput, { target: { value: "Should Not Submit" } });
    const renameSpy = vi
      .spyOn(tauriApi, "chatRenameSession")
      .mockRejectedValue(new Error("Rename failed"));
    act(() => {
      useAiStore.setState({ agentStatus: "streaming" });
    });
    fireEvent.submit(renameInput.closest("form")!);
    expect(renameSpy).not.toHaveBeenCalled();

    // When idle again, failed rename / create / delete surface error toasts instead of unhandled rejections
    act(() => {
      useAiStore.setState({ agentStatus: "idle" });
    });
    await act(async () => {
      fireEvent.submit(renameInput.closest("form")!);
    });
    await waitFor(() => {
      expect(useEditorStore.getState().statusToast?.kind).toBe("error");
      expect(useEditorStore.getState().statusToast?.message).toContain(
        "Rename failed",
      );
    });

    vi.spyOn(tauriApi, "chatCreateSession").mockRejectedValueOnce(
      new Error("Create failed"),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "New Chat" }));
    });
    await waitFor(() => {
      expect(useEditorStore.getState().statusToast?.message).toContain(
        "Create failed",
      );
    });

    fireEvent.click(screen.getByRole("button", { name: /^History/i }));
    vi.spyOn(tauriApi, "chatDeleteSession").mockRejectedValueOnce(
      new Error("Delete failed"),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Delete Second Chat" }));
    });
    await waitFor(() => {
      expect(useEditorStore.getState().statusToast?.message).toContain(
        "Delete failed",
      );
    });
  });

  it("invokes chatListMessages once per session click and updates navCurrent.sessionId only after selectSession succeeds", async () => {
    setupCommonWorkspaceMocks();
    const sess1: tauriApi.ChatSessionRecord = {
      id: "sess-once-1",
      title: "Session One",
      provider_id: TEST_PROVIDER.id,
      created_at: 1000,
      updated_at: 1000,
    };
    const sess2: tauriApi.ChatSessionRecord = {
      id: "sess-once-2",
      title: "Session Two",
      provider_id: TEST_PROVIDER.id,
      created_at: 2000,
      updated_at: 2000,
    };
    const sess3: tauriApi.ChatSessionRecord = {
      id: "sess-once-3",
      title: "Session Broken",
      provider_id: TEST_PROVIDER.id,
      created_at: 3000,
      updated_at: 3000,
    };
    vi.spyOn(tauriApi, "chatListSessions").mockResolvedValue([sess1, sess2, sess3]);

    let resolveSess2!: (msgs: tauriApi.ChatMessageRecord[]) => void;
    const listMsgsSpy = vi
      .spyOn(tauriApi, "chatListMessages")
      .mockImplementation((sid) => {
        if (sid === "sess-once-2") {
          return new Promise<tauriApi.ChatMessageRecord[]>((resolve) => {
            resolveSess2 = resolve;
          });
        }
        if (sid === "sess-once-3") {
          return Promise.reject(new Error("Failed loading sess-once-3"));
        }
        return Promise.resolve([]);
      });

    useAiStore.setState({
      providers: [TEST_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
    });
    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
      aiHubOpen: true,
      navCurrent: { kind: "ai_hub", sessionId: "sess-once-1" },
      pendingAiHubSessionId: "sess-once-1",
    });

    render(<AiWorkspaceView />);

    await waitFor(() => {
      expect(useAiStore.getState().activeSessionId).toBe("sess-once-1");
    });

    const historyBtn = screen.getByRole("button", { name: /^History/i });
    fireEvent.click(historyBtn);
    expect(screen.getByRole("button", { name: "Session Two" })).toBeTruthy();

    listMsgsSpy.mockClear();

    // Click Session Two while chatListMessages("sess-once-2") is still pending
    fireEvent.click(screen.getByRole("button", { name: "Session Two" }));

    expect(listMsgsSpy).toHaveBeenCalledTimes(1);
    expect(listMsgsSpy).toHaveBeenCalledWith("sess-once-2");
    // History popover auto-closes on click, while navCurrent.sessionId stays at sess-once-1 until selectSession resolves
    expect(screen.queryByRole("dialog", { name: "Chat History" })).toBeNull();
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "ai_hub",
      sessionId: "sess-once-1",
    });

    await act(async () => {
      resolveSess2([
        {
          id: "m-once-2",
          session_id: "sess-once-2",
          seq: 1,
          role: "assistant",
          content_json: JSON.stringify({ text: "Loaded Session Two body" }),
          created_at: 2000,
        },
      ]);
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByText("Loaded Session Two body")).toBeTruthy();
      expect(useVaultStore.getState().navCurrent).toEqual({
        kind: "ai_hub",
        sessionId: "sess-once-2",
      });
    });
    // Total IPC calls for clicking Session Two must stay strictly 1
    expect(listMsgsSpy).toHaveBeenCalledTimes(1);

    // Re-open History popover and click Session Broken -> chatListMessages rejects -> navCurrent.sessionId remains "sess-once-2"
    fireEvent.click(historyBtn);
    listMsgsSpy.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Session Broken" }));
    });
    await waitFor(() => {
      expect(screen.getByText("Failed loading sess-once-3")).toBeTruthy();
    });
    expect(listMsgsSpy).toHaveBeenCalledTimes(1);
    expect(useVaultStore.getState().navCurrent).toEqual({
      kind: "ai_hub",
      sessionId: "sess-once-2",
    });
  });

  it("routes top-bar Model pill (Manage Models / Configure Model) and MCP pill to onOpenSettings / onOpenMcpSettings with fallback", async () => {
    setupCommonWorkspaceMocks();
    const onOpenSettings = vi.fn();
    const onOpenMcpSettings = vi.fn();

    useAiStore.setState({
      providers: [TEST_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
    });
    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
    });

    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(
        <AiWorkspaceView
          onOpenSettings={onOpenSettings}
          onOpenMcpSettings={onOpenMcpSettings}
        />,
      );
    });
    await waitFor(() => {
      expect(useAiStore.getState().isLoadingSessions).toBe(false);
    });

    // 1. Model pill dropdown -> Manage Models... calls onOpenSettings
    fireEvent.click(screen.getByRole("button", { name: "AI model profile" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Manage Models..." }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    // 2. MCP pill calls onOpenMcpSettings when provided
    fireEvent.click(
      screen.getByRole("button", { name: "Active MCP servers: 0" }),
    );
    expect(onOpenMcpSettings).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    // 3. When onOpenMcpSettings is omitted, MCP pill falls back to onOpenSettings; when 0 providers exist, Configure Model appears
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    await act(async () => {
      useAiStore.setState({ providers: [], activeProviderId: null });
      view.rerender(<AiWorkspaceView onOpenSettings={onOpenSettings} />);
    });

    fireEvent.click(await screen.findByRole("button", { name: "Configure Model" }));
    expect(onOpenSettings).toHaveBeenCalledTimes(2);
    fireEvent.click(
      screen.getByRole("button", { name: "Active MCP servers: 0" }),
    );
    expect(onOpenSettings).toHaveBeenCalledTimes(3);
  });

  it("does not block Alt+Left/Ctrl+Shift+I when History popover is open and lets SettingsModal handle Escape cleanly", async () => {
    setupCommonWorkspaceMocks();
    vi.spyOn(tauriApi, "readNoteFile").mockResolvedValue({
      rel_path: "notes/alpha.md",
      content: "# Alpha\n",
      hash: "h-alpha",
      mtime_ms: 1000,
    });

    useAiStore.setState({
      providers: [TEST_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
    });
    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
      openTabs: [
        {
          id: "tab-alpha",
          relPath: "notes/alpha.md",
          title: "Alpha",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "# Alpha\n",
          savedContent: "# Alpha\n",
          diskHash: "h-alpha",
          diskMtimeMs: 1000,
          isDirty: false,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
      activeTabId: "tab-alpha",
      navBackStack: [{ kind: "note", relPath: "notes/alpha.md" }],
      navCurrent: { kind: "ai_hub", sessionId: null },
      aiHubOpen: true,
    });

    render(<WorkspaceLayout />);

    const historyToggle = await screen.findByRole("button", { name: /^History/i });
    fireEvent.click(historyToggle);
    const historyDialog = screen.getByRole("dialog", { name: "Chat History" });
    expect(historyDialog.getAttribute("data-ai-popover")).toBe("true");

    // (a1) Ctrl+, opens SettingsModal while History popover is open; Escape closes SettingsModal first (not eaten by AiWorkspaceView)
    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();
    // Second Escape closes the History popover
    expect(screen.getByRole("dialog", { name: "Chat History" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Chat History" })).toBeNull();

    // (a2) Re-open History popover and confirm Alt+ArrowLeft navigates back cleanly
    fireEvent.click(historyToggle);
    expect(screen.getByRole("dialog", { name: "Chat History" })).toBeTruthy();
    await act(async () => {
      fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);

    // (b) Re-open AI Hub via Ctrl+Shift+I, open History popover, and confirm Ctrl+Shift+I still toggles AI Hub closed
    await act(async () => {
      fireEvent.keyDown(window, { key: "I", ctrlKey: true, shiftKey: true });
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(true);
    fireEvent.click(await screen.findByRole("button", { name: /^History/i }));
    expect(screen.getByRole("dialog", { name: "Chat History" })).toBeTruthy();
    await act(async () => {
      fireEvent.keyDown(window, { key: "I", ctrlKey: true, shiftKey: true });
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);
  });

  it("opens ContextPicker, PromptPicker, and PromptArgumentModal downward (top-full) in empty state and upward (bottom-full) in active chat", async () => {
    setupCommonWorkspaceMocks();
    vi.spyOn(tauriApi, "chatCreateSession").mockResolvedValue({
      id: "sess-place-1",
      title: "Placement Test",
      provider_id: TEST_PROVIDER.id,
      created_at: 1000,
      updated_at: 1000,
    });
    vi.spyOn(tauriApi, "chatAppendMessage").mockImplementation(
      async (sid, role, json, id) => ({
        id: id ?? `m-${Date.now()}`,
        session_id: sid,
        seq: 1,
        role,
        content_json: json,
        created_at: Date.now(),
      }),
    );
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (_req, onEvent) => {
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: "Hello reply." });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return "stream-place-1";
    });

    const mcpPrompts: McpPromptItem[] = [
      {
        serverId: "gh",
        serverName: "GitHub",
        name: "audit",
        description: "Audit repo",
        arguments: [{ name: "repo", description: "owner/name", required: true }],
      },
    ];

    useAiStore.setState({
      providers: [TEST_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
    });
    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
      notesCatalog: [
        {
          relPath: "notes/alpha.md",
          title: "Alpha Note",
          icon: null,
          fileStem: "alpha",
        },
      ],
    });

    await act(async () => {
      render(<AiWorkspaceView mcpPrompts={mcpPrompts} />);
    });
    await waitFor(() => {
      expect(useAiStore.getState().isLoadingSessions).toBe(false);
    });

    // 1. Empty state -> ContextPicker, PromptPicker, and PromptArgumentModal open below (top-full)
    fireEvent.click(screen.getByRole("button", { name: "Add context with @" }));
    const ctxEmpty = screen.getByRole("listbox", { name: "Context picker" });
    expect(ctxEmpty.className).toContain("top-full");
    expect(ctxEmpty.className).not.toContain("bottom-full");
    fireEvent.click(screen.getByRole("button", { name: "Add context with @" }));

    const input = screen.getByLabelText("Ask AI agent") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "/aud", selectionStart: 4 } });
    const promptEmpty = screen.getByRole("listbox", { name: "MCP prompt picker" });
    expect(promptEmpty.className).toContain("top-full");
    expect(promptEmpty.className).not.toContain("bottom-full");

    fireEvent.click(screen.getByRole("option", { name: /audit/i }));
    const argModalEmpty = screen.getByRole("dialog", {
      name: "MCP prompt arguments",
    });
    expect(argModalEmpty.className).toContain("top-full");
    expect(argModalEmpty.className).not.toContain("bottom-full");
    fireEvent.click(
      screen.getByRole("button", { name: "Cancel prompt arguments" }),
    );

    // 2. Send a message so conversation becomes active -> pickers open above (bottom-full)
    fireEvent.change(input, { target: { value: "Hi there", selectionStart: 8 } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    });
    await waitFor(() => {
      expect(screen.getByText("Hello reply.")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Add context with @" }));
    const ctxActive = screen.getByRole("listbox", { name: "Context picker" });
    expect(ctxActive.className).toContain("bottom-full");
    expect(ctxActive.className).not.toContain("top-full");
    fireEvent.click(screen.getByRole("button", { name: "Add context with @" }));

    fireEvent.change(input, { target: { value: "/aud", selectionStart: 4 } });
    const promptActive = screen.getByRole("listbox", {
      name: "MCP prompt picker",
    });
    expect(promptActive.className).toContain("bottom-full");
    expect(promptActive.className).not.toContain("top-full");
  });

  it("wires custom aiWorkspaceShortcut & inNoteAiShortcut dynamically across WorkspaceLayout, Sidebar, CommandPalette & mounted ProseMirror", async () => {
    setupCommonWorkspaceMocks();
    const setGlobalSpy = vi
      .spyOn(tauriApi, "setGlobalSetting")
      .mockResolvedValue();

    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
      notesCatalog: [
        {
          relPath: "notes/alpha.md",
          title: "Alpha Note",
          icon: null,
          fileStem: "alpha",
        },
      ],
      openTabs: [
        {
          id: "tab-alpha",
          relPath: "notes/alpha.md",
          title: "Alpha Note",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "# Alpha Note\n\nhello world\n",
          savedContent: "# Alpha Note\n\nhello world\n",
          diskHash: "h-alpha",
          diskMtimeMs: 1000,
          isDirty: false,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
      activeTabId: "tab-alpha",
      navCurrent: { kind: "note", relPath: "notes/alpha.md" },
    });

    const { container } = render(<WorkspaceLayout />);

    const proseMirror = await waitFor(() => {
      const el = container.querySelector(".ProseMirror") as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });

    // 1. Customize AI Workspace -> Alt+A and In-Note AI -> Alt+J
    await act(async () => {
      await useEditorStore.getState().setAiWorkspaceShortcut("Alt+A");
      await useEditorStore.getState().setInNoteAiShortcut("Alt+J");
    });
    expect(setGlobalSpy).toHaveBeenCalledWith("shortcuts.ai_workspace", "Alt+A");
    expect(setGlobalSpy).toHaveBeenCalledWith("shortcuts.in_note_ai", "Alt+J");

    // Sidebar and CommandPalette show Alt+A dynamically
    const sidebar = screen.getByRole("complementary", { name: "Vault Sidebar" });
    const sidebarAiBtn = within(sidebar).getByRole("button", { name: /^AI$/i });
    expect(sidebarAiBtn.textContent).toContain("Alt+A");
    expect(sidebarAiBtn.getAttribute("title")).toBe("Open AI Workspace (Alt+A)");

    act(() => {
      useEditorStore.getState().setCommandPaletteOpen(true);
    });
    const paletteItem = await screen.findByRole("button", {
      name: /Open AI Workspace/i,
    });
    expect(paletteItem.textContent).toContain("Alt+A");
    act(() => {
      useEditorStore.getState().setCommandPaletteOpen(false);
    });

    // 2. Old Ctrl+Shift+I / bare Ctrl+I no longer open AI Hub; new Alt+A toggles AI Hub even inside ProseMirror
    await act(async () => {
      fireEvent.keyDown(window, { key: "I", ctrlKey: true, shiftKey: true });
      fireEvent.keyDown(window, { key: "i", ctrlKey: true });
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);

    await act(async () => {
      fireEvent.keyDown(proseMirror, {
        key: "a",
        code: "KeyA",
        altKey: true,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(true);
    await act(async () => {
      fireEvent.keyDown(window, { key: "a", code: "KeyA", altKey: true });
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);

    // 3. Alt+J triggers In-Note AI from outside ProseMirror (window fallback); old Ctrl+J does not
    await act(async () => {
      fireEvent.keyDown(window, { key: "j", ctrlKey: true });
    });
    expect(screen.queryByRole("dialog", { name: "笔记 AI 助手" })).toBeNull();

    await act(async () => {
      fireEvent.keyDown(window, { key: "j", code: "KeyJ", altKey: true });
    });
    expect(
      await screen.findByRole("dialog", { name: "笔记 AI 助手" }),
    ).toBeTruthy();

    await act(async () => {
      fireEvent.keyDown(screen.getByRole("dialog", { name: "笔记 AI 助手" }), {
        key: "Escape",
      });
    });
    expect(screen.queryByRole("dialog", { name: "笔记 AI 助手" })).toBeNull();

    // 4. Setting aiWorkspaceShortcut explicitly to Ctrl+I honors Ctrl+I everywhere (even inside ProseMirror)
    const activeProseMirror = container.querySelector(
      ".ProseMirror",
    ) as HTMLElement;
    expect(activeProseMirror).toBeTruthy();
    await act(async () => {
      await useEditorStore.getState().setAiWorkspaceShortcut("Ctrl+I");
    });
    await act(async () => {
      fireEvent.keyDown(activeProseMirror, {
        key: "i",
        code: "KeyI",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(true);
    await act(async () => {
      fireEvent.keyDown(window, { key: "i", code: "KeyI", ctrlKey: true });
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);

    // 5. Resetting AI Workspace to default Ctrl+Shift+I while In-Note AI is Ctrl+I lets Ctrl+I trigger In-Note AI cleanly
    await act(async () => {
      await useEditorStore.getState().resetAiShortcuts();
      await useEditorStore.getState().setInNoteAiShortcut("Ctrl+I");
    });
    await act(async () => {
      fireEvent.keyDown(window, { key: "i", code: "KeyI", ctrlKey: true });
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);
    expect(
      await screen.findByRole("dialog", { name: "笔记 AI 助手" }),
    ).toBeTruthy();

    // Close In-Note AI overlay, open Settings -> General, and confirm recording never fires global AI shortcuts or closes Settings on Escape
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("dialog", { name: "笔记 AI 助手" }), {
        key: "Escape",
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    const recordWsBtn = await screen.findByRole("button", {
      name: "Open AI Workspace shortcut",
    });
    fireEvent.click(recordWsBtn);
    await act(async () => {
      fireEvent.keyDown(recordWsBtn, {
        key: "I",
        code: "KeyI",
        ctrlKey: true,
        shiftKey: true,
      });
    });
    expect(useVaultStore.getState().aiHubOpen).toBe(false);
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeTruthy();

    fireEvent.click(recordWsBtn);
    await act(async () => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeTruthy();

    // Close Settings, set inNoteAiShortcut to Ctrl+Shift+K, and verify pressing Ctrl+Shift+K inside .ProseMirror
    // opens In-Note AI WITHOUT opening CommandPalette (guarded by e.defaultPrevented and !e.shiftKey)
    fireEvent.click(screen.getByRole("button", { name: "Close Settings" }));
    await act(async () => {
      await useEditorStore.getState().setInNoteAiShortcut("Ctrl+Shift+K");
    });
    const pmAfterSettings = container.querySelector(".ProseMirror") as HTMLElement;
    await act(async () => {
      fireEvent.keyDown(pmAfterSettings, {
        key: "K",
        code: "KeyK",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(
      await screen.findByRole("dialog", { name: "笔记 AI 助手" }),
    ).toBeTruthy();
    expect(useEditorStore.getState().commandPaletteOpen).toBe(false);
    expect(screen.queryByRole("dialog", { name: "Command Palette" })).toBeNull();
  });

  it("keeps Ask AI agent textarea focused (readOnly, not disabled) when submitting via Enter during and after streaming", async () => {
    setupCommonWorkspaceMocks();
    vi.spyOn(tauriApi, "chatCreateSession").mockResolvedValue({
      id: "sess-focus-1",
      title: "Focus test",
      provider_id: TEST_PROVIDER.id,
      created_at: 1000,
      updated_at: 1000,
    });
    vi.spyOn(tauriApi, "chatAppendMessage").mockImplementation(
      async (sid, role, json, id) => ({
        id: id ?? `msg-${Date.now()}-${Math.random()}`,
        session_id: sid,
        seq: 1,
        role,
        content_json: json,
        created_at: Date.now(),
      }),
    );

    let finishStream!: () => void;
    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (req, onEvent) => {
        finishStream = () => {
          onEvent({ type: "text_delta", text: "Done answering." });
          onEvent({ type: "done", stop_reason: "stop" });
        };
        return req.stream_id ?? "stream-ws-focus-1";
      });

    useAiStore.setState({
      providers: [TEST_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
    });
    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
    });

    render(<AiWorkspaceView />);
    await waitFor(() => {
      expect(useAiStore.getState().isLoadingSessions).toBe(false);
    });

    const textarea = screen.getByLabelText("Ask AI agent") as HTMLTextAreaElement;
    textarea.focus();
    expect(document.activeElement).toBe(textarea);

    fireEvent.change(textarea, {
      target: { value: "Hello agent", selectionStart: 11 },
    });
    await act(async () => {
      fireEvent.keyDown(textarea, { key: "Enter" });
    });

    await waitFor(() => {
      expect(streamSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: "Stop AI response" })).toBeTruthy();
    });

    // While busy: textarea is readOnly (NOT disabled) and stays focused!
    expect(textarea.readOnly).toBe(true);
    expect(textarea.disabled).toBe(false);
    expect(document.activeElement).toBe(textarea);

    // Pressing Enter while busy does not re-submit or lose focus
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(textarea);

    // Finish streaming -> textarea returns to editable and remains focused!
    await act(async () => {
      finishStream();
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByText("Done answering.")).toBeTruthy();
      expect(textarea.readOnly).toBe(false);
    });
    expect(document.activeElement).toBe(textarea);
  });

  it("exposes web_search and web_fetch as Tier-1 auto-executed tools with live local date in system prompt and renders Web badge in ToolApprovalCard", async () => {
    // 1. ToolApprovalCard renders Web badge + Globe icon cleanly
    const { unmount: unmountCard } = render(
      <ToolApprovalCard
        toolCall={{
          id: "tc-web-card-1",
          name: "web_search",
          source: "web",
          args: { query: "today ai news" },
          rawArguments: '{"query":"today ai news"}',
          mutating: false,
          status: "applied",
          summary: 'Found 2 web result(s) for "today ai news"',
        }}
      />,
    );
    const webBadge = screen.getByText("Web");
    expect(webBadge).toBeTruthy();
    expect(webBadge.getAttribute("title")).toBe("Web Access");
    expect(
      screen.getByText('Found 2 web result(s) for "today ai news"'),
    ).toBeTruthy();
    unmountCard();

    // 2. End-to-end AI Workspace turn auto-executes web_search + web_fetch without approval and injects local date
    setupCommonWorkspaceMocks();
    vi.spyOn(tauriApi, "getToolApprovalPolicy").mockResolvedValue("ask");
    vi.spyOn(tauriApi, "chatCreateSession").mockResolvedValue({
      id: "sess-web-ws",
      title: "Today news",
      provider_id: TEST_PROVIDER.id,
      created_at: 1000,
      updated_at: 1000,
    });
    vi.spyOn(tauriApi, "chatAppendMessage").mockImplementation(
      async (sid, role, json, id) => ({
        id: id ?? `msg-${Date.now()}-${Math.random()}`,
        session_id: sid,
        seq: 1,
        role,
        content_json: json,
        created_at: Date.now(),
      }),
    );

    const webSearchSpy = vi.spyOn(tauriApi, "webSearch").mockResolvedValue({
      query: "today global news",
      source: "bing_rss",
      results: [
        {
          title: "Global Headline",
          url: "https://example.org/headline",
          snippet: "Key event summary",
          published_at: "2026-11-30",
        },
      ],
    });
    const webFetchSpy = vi.spyOn(tauriApi, "webFetch").mockResolvedValue({
      url: "https://example.org/headline",
      final_url: "https://example.org/headline",
      status: 200,
      content_type: "text/html",
      title: "Global Headline",
      content: "Full article details from example.org.",
      truncated: false,
    });

    let turn = 0;
    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (req, onEvent) => {
        turn += 1;
        expect(req.system).toMatch(/Current local date: \d{4}-\d{2}-\d{2}/);
        expect(req.tools?.map((t) => t.name)).toEqual(
          expect.arrayContaining(["web_search", "web_fetch"]),
        );
        queueMicrotask(() => {
          if (turn === 1) {
            onEvent({
              type: "tool_call_start",
              id: "ws-call-1",
              name: "web_search",
            });
            onEvent({
              type: "tool_call_args_delta",
              id: "ws-call-1",
              args_delta: JSON.stringify({ query: "today global news", limit: 5 }),
            });
            onEvent({ type: "tool_call_end", id: "ws-call-1" });

            onEvent({
              type: "tool_call_start",
              id: "wf-call-2",
              name: "web_fetch",
            });
            onEvent({
              type: "tool_call_args_delta",
              id: "wf-call-2",
              args_delta: JSON.stringify({
                url: "https://example.org/headline",
                max_chars: 4000,
              }),
            });
            onEvent({ type: "tool_call_end", id: "wf-call-2" });
            onEvent({ type: "done", stop_reason: "tool_calls" });
          } else {
            onEvent({
              type: "text_delta",
              text: "Summary: Full article details (https://example.org/headline).",
            });
            onEvent({ type: "done", stop_reason: "stop" });
          }
        });
        return req.stream_id ?? `ws-web-turn-${turn}`;
      });

    useAiStore.setState({
      providers: [TEST_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
    });
    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
    });

    render(<AiWorkspaceView />);
    await waitFor(() => {
      expect(useAiStore.getState().isLoadingSessions).toBe(false);
    });

    const textarea = screen.getByLabelText("Ask AI agent");
    fireEvent.change(textarea, {
      target: { value: "Search today's news", selectionStart: 19 },
    });
    await act(async () => {
      fireEvent.keyDown(textarea, { key: "Enter" });
    });

    await waitFor(() => {
      expect(
        screen.getByText(
          "Summary: Full article details (https://example.org/headline).",
        ),
      ).toBeTruthy();
    });

    expect(streamSpy).toHaveBeenCalledTimes(2);
    expect(webSearchSpy).toHaveBeenCalledWith("today global news", 5);
    expect(webFetchSpy).toHaveBeenCalledWith(
      "https://example.org/headline",
      4000,
    );
    expect(useAiStore.getState().pendingApproval).toBeNull();
    expect(screen.getAllByText("Web")).toHaveLength(2);
  });

  it("does not steal focus after streaming finishes when an external modal dialog is open", async () => {
    setupCommonWorkspaceMocks();
    vi.spyOn(tauriApi, "chatCreateSession").mockResolvedValue({
      id: "sess-modal-focus",
      title: "Modal focus test",
      provider_id: TEST_PROVIDER.id,
      created_at: 1000,
      updated_at: 1000,
    });
    vi.spyOn(tauriApi, "chatAppendMessage").mockImplementation(
      async (sid, role, json, id) => ({
        id: id ?? `msg-${Date.now()}-${Math.random()}`,
        session_id: sid,
        seq: 1,
        role,
        content_json: json,
        created_at: Date.now(),
      }),
    );

    let finishStream!: () => void;
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(
      async (req, onEvent) => {
        finishStream = () => {
          onEvent({ type: "text_delta", text: "Completed while modal open." });
          onEvent({ type: "done", stop_reason: "stop" });
        };
        return req.stream_id ?? "ws-modal-focus-1";
      },
    );

    useAiStore.setState({
      providers: [TEST_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
    });
    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
    });

    render(<AiWorkspaceView />);
    await waitFor(() => {
      expect(useAiStore.getState().isLoadingSessions).toBe(false);
    });

    const textarea = screen.getByLabelText("Ask AI agent") as HTMLTextAreaElement;
    fireEvent.change(textarea, {
      target: { value: "Run while modal opens", selectionStart: 21 },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Stop AI response" })).toBeTruthy();
    });

    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    textarea.blur();
    expect(document.activeElement).not.toBe(textarea);

    try {
      await act(async () => {
        finishStream();
        await Promise.resolve();
        await new Promise((r) => setTimeout(r, 20));
      });
      await waitFor(() => {
        expect(screen.getByText("Completed while modal open.")).toBeTruthy();
      });
      expect(document.activeElement).not.toBe(textarea);
    } finally {
      modal.remove();
    }
  });
});
