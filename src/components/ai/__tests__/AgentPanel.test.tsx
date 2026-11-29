import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  McpPromptItem,
  McpResourceItem,
  VaultToolDefinition,
  VaultToolResult,
} from "../../../lib/ai/types";
import * as tauriApi from "../../../lib/tauri";
import { useAiStore } from "../../../stores/aiStore";
import { useEditorStore } from "../../../stores/editorStore";
import { useVaultStore } from "../../../stores/vaultStore";
import { WorkspaceLayout } from "../../workspace/WorkspaceLayout";
import { AgentPanel } from "../AgentPanel";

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

describe("AgentPanel, ContextPicker, ToolApprovalCard & Chat Persistence", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useAiStore.getState().resetStore();
    useVaultStore.getState().resetStore();
    useEditorStore.getState().setRightAiPanelOpen(false);
    useEditorStore.getState().clearToast();
  });

  it("toggles right AI panel in WorkspaceLayout, attaches Current Note + @ context + / MCP prompt, and opens clickable note citations", async () => {
    vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "getFoldState").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([TEST_PROVIDER]);
    vi.spyOn(tauriApi, "listVaultToolDefinitions").mockResolvedValue([]);
    vi.spyOn(tauriApi, "chatListSessions").mockResolvedValue([]);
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
    });

    render(
      <WorkspaceLayout
        mcpResources={mcpResources}
        mcpPrompts={mcpPrompts}
        onReadMcpResource={onReadMcpResource}
        onRunMcpPrompt={onRunMcpPrompt}
      />,
    );

    // Open right AI panel via TabBar toggle button
    const toggleBtn = screen.getByRole("button", {
      name: "Toggle AI Assistant Panel",
    });
    fireEvent.click(toggleBtn);

    const panel = await screen.findByTestId("agent-panel");
    expect(panel).toBeTruthy();

    // Verify Current Note pill is active
    const currentNotePill = screen.getByRole("button", {
      name: "Toggle current note context",
    });
    expect(currentNotePill.getAttribute("aria-pressed")).toBe("true");
    expect(currentNotePill.textContent).toContain("Alpha Note");

    // Type `/` to test MCP PromptPicker integration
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

    // Type `@` to test ContextPicker for folders & MCP resources
    const afterPrompt = `${input.value}@doc`;
    fireEvent.change(input, {
      target: { value: afterPrompt, selectionStart: afterPrompt.length },
    });
    const folderOption = await screen.findByRole("option", {
      name: /docs.*Folder/i,
    });
    fireEvent.click(folderOption);

    // Attach MCP resource via `@` button
    fireEvent.click(screen.getByRole("button", { name: "Add context with @" }));
    const mcpOption = await screen.findByRole("option", {
      name: /Repository README/i,
    });
    fireEvent.click(mcpOption);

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

    // Wait for assistant reply with clickable citations
    const citeBtn = await screen.findByRole("button", {
      name: "docs/guide.md",
    });
    await act(async () => {
      fireEvent.click(citeBtn);
    });

    expect(readNoteSpy).toHaveBeenCalledWith("docs/guide.md");
    expect(
      useVaultStore.getState().openTabs.some((t) => t.relPath === "docs/guide.md"),
    ).toBe(true);
  });

  it("displays Diff Approval Card, flushes dirty open tab before apply, syncs open tab, and supports Undo Change", async () => {
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([TEST_PROVIDER]);
    vi.spyOn(tauriApi, "listVaultToolDefinitions").mockResolvedValue([EDIT_TOOL_DEF]);
    vi.spyOn(tauriApi, "getToolApprovalPolicy").mockResolvedValue("ask");
    vi.spyOn(tauriApi, "chatListSessions").mockResolvedValue([]);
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

    // Dirty tab write flush spy
    const writeNoteSpy = vi
      .spyOn(tauriApi, "writeNoteFile")
      .mockResolvedValue({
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

    render(<AgentPanel />);

    const input = screen.getByLabelText("Ask AI agent");
    fireEvent.change(input, { target: { value: "Improve wording in alpha.md" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    });

    // Approval card renders unified diff green/red lines
    const approveBtn = await screen.findByRole("button", { name: "Approve" });
    expect(approveBtn).toBeTruthy();
    expect(screen.getByText("Dirty user line")).toBeTruthy();
    expect(screen.getByText("Updated line")).toBeTruthy();
    expect(writeNoteSpy).toHaveBeenCalledWith(
      "notes/alpha.md",
      "# Alpha\n\nDirty user line\n",
    );

    // Click Approve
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

    // Post-apply [Undo Change] reverts snapshot and reloads open tab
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

  it("handles session switching, Vault switching isolation, model quick switch, and live Stop abort", async () => {
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([
      TEST_PROVIDER,
      SECOND_PROVIDER,
    ]);
    vi.spyOn(tauriApi, "setGlobalSetting").mockResolvedValue();

    const sessionsVaultA: tauriApi.ChatSessionRecord[] = [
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

    render(<AgentPanel />);

    await waitFor(() => {
      expect(screen.getByText("Hello from Vault A session 1")).toBeTruthy();
    });

    // Switch to session a-2
    const sessionSelect = screen.getByLabelText("Chat session") as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(sessionSelect, { target: { value: "a-2" } });
    });
    await waitFor(() => {
      expect(screen.getByText("Hello from Vault A session 2")).toBeTruthy();
    });

    // Switch model profile
    const modelSelect = screen.getByLabelText(
      "AI model profile",
    ) as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(modelSelect, { target: { value: "prov-claude" } });
    });
    expect(useAiStore.getState().activeProviderId).toBe("prov-claude");

    // Test live Stop button during hung stream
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

    const input = screen.getByLabelText("Ask AI agent");
    fireEvent.change(input, { target: { value: "Tell me more" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    });

    const stopBtn = await screen.findByRole("button", {
      name: "Stop AI response",
    });
    await act(async () => {
      fireEvent.click(stopBtn);
    });
    expect(abortSpy).toHaveBeenCalledWith("live-hung-stream");
    expect(useAiStore.getState().agentStatus).toBe("idle");

    // Switch Vault from Vault A -> Vault B: clears Vault A messages and loads Vault B's sessions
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

    // Delete session in Vault B
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Delete current chat session" }),
      );
    });
    expect(deleteSessionSpy).toHaveBeenCalledWith("b-1");
  });

  it("blocks approval when an affected open tab has a conflict and handles Reject cleanly", async () => {
    const { ToolApprovalCard } = await import("../ToolApprovalCard");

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

    const prepBlocked = await useVaultStore
      .getState()
      .prepareTabsForAiMutation(["notes/conflict.md"]);
    expect(prepBlocked.ok).toBe(false);
    expect(prepBlocked.error).toContain("notes/conflict.md");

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
              unified_diff: "--- a/notes/conflict.md\n+++ b/notes/conflict.md\n@@ -1 +1 @@\n-a\n+b\n",
              additions: 1,
              deletions: 1,
            },
          ],
        }}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("notes/conflict.md");
    expect(alert.textContent).toContain("conflict");

    const approveBtn = screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement;
    const alwaysBtn = screen.getByRole("button", {
      name: "Always Allow in This Vault",
    }) as HTMLButtonElement;
    expect(approveBtn.disabled).toBe(true);
    expect(alwaysBtn.disabled).toBe(true);

    const rejectBtn = screen.getByRole("button", { name: "Reject" });
    fireEvent.click(rejectBtn);
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onApprove).not.toHaveBeenCalled();
  });

  it("protects dirty/conflicted tabs on undoToolSnapshot, reloads create_note overwrite reverts, and never clobbers buffers in syncAfterAiMutation", async () => {
    vi.spyOn(tauriApi, "chatUpdateMessage").mockImplementation(async (id, json) => ({
      id,
      session_id: "sess-undo",
      seq: 1,
      role: "assistant",
      content_json: json,
      created_at: Date.now(),
    }));

    // 1. Conflicted tab blocks undoToolSnapshot BEFORE calling revertAiSnapshot
    const revertSpy = vi.spyOn(tauriApi, "revertAiSnapshot").mockResolvedValue(["notes/a.md"]);
    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
      openTabs: [
        {
          id: "tab-a",
          relPath: "notes/a.md",
          title: "A",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "local edit",
          savedContent: "saved",
          diskHash: "h-saved",
          diskMtimeMs: 1000,
          isDirty: true,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: {
            diskContent: "disk newer",
            diskHash: "h-disk",
            diskMtimeMs: 2000,
            detectedAt: 2000,
          },
          deletedOnDisk: false,
        },
      ],
    });

    useAiStore.setState({
      activeVaultKey: "hash-a",
      activeSessionId: "sess-undo",
      messagesBySession: {
        "sess-undo": [
          {
            id: "msg-undo-1",
            sessionId: "sess-undo",
            seq: 1,
            role: "assistant",
            text: "",
            createdAt: 1000,
            toolCalls: [
              {
                id: "tc-undo-1",
                name: "edit_note",
                source: "vault",
                args: { rel_path: "notes/a.md" },
                rawArguments: '{"rel_path":"notes/a.md"}',
                mutating: true,
                status: "applied",
                snapshotId: "snap-1",
                affectedPaths: ["notes/a.md"],
                diffs: [
                  {
                    rel_path: "notes/a.md",
                    previous_rel_path: null,
                    kind: "edit",
                    unified_diff: "--- a/notes/a.md\n+++ b/notes/a.md\n@@ -1 +1 @@\n-old\n+new\n",
                    additions: 1,
                    deletions: 1,
                  },
                ],
              },
            ],
          },
        ],
      },
    });

    await expect(
      useAiStore
        .getState()
        .undoToolSnapshot("sess-undo", "msg-undo-1", "tc-undo-1", "snap-1"),
    ).rejects.toThrow(/conflict/i);
    expect(revertSpy).not.toHaveBeenCalled();

    // 2. Dirty (non-conflicted) tab flushes cleanly before revertAiSnapshot and reloads reverted content (no stale autosave overwrite)
    vi.useFakeTimers();
    const writeSpy = vi.spyOn(tauriApi, "writeNoteFile").mockResolvedValue({
      rel_path: "notes/a.md",
      hash: "h-flushed",
      mtime_ms: 2500,
    });
    vi.spyOn(tauriApi, "readNoteFile").mockResolvedValue({
      rel_path: "notes/a.md",
      content: "reverted original content",
      hash: "h-orig",
      mtime_ms: 3000,
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);

    useVaultStore.setState({
      openTabs: [
        {
          id: "tab-a",
          relPath: "notes/a.md",
          title: "A",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "saved",
          savedContent: "saved",
          diskHash: "h-saved",
          diskMtimeMs: 1000,
          isDirty: false,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
    });

    // Trigger markTabDirty so an 800ms autosave timer is scheduled
    useVaultStore.getState().markTabDirty("tab-a", "user typed after ai");
    expect(useVaultStore.getState().openTabs[0]?.isDirty).toBe(true);

    await useAiStore
      .getState()
      .undoToolSnapshot("sess-undo", "msg-undo-1", "tc-undo-1", "snap-1");

    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(revertSpy).toHaveBeenCalledWith("snap-1");
    expect(useVaultStore.getState().openTabs[0]?.isDirty).toBe(false);
    expect(useVaultStore.getState().openTabs[0]?.content).toBe(
      "reverted original content",
    );

    // Advance past 800ms autosave window — autosave MUST NOT fire and overwrite reverted disk
    await act(async () => {
      vi.advanceTimersByTime(1200);
    });
    expect(writeSpy).toHaveBeenCalledTimes(1);
    vi.useRealTimers();

    // 3. Reverting create_note with overwrite: true (diff kind: "edit") reloads open tab instead of closing it
    revertSpy.mockResolvedValueOnce(["notes/overwritten.md"]);
    vi.spyOn(tauriApi, "readNoteFile").mockResolvedValueOnce({
      rel_path: "notes/overwritten.md",
      content: "original pre-overwrite content",
      hash: "h-pre-ow",
      mtime_ms: 4000,
    });

    useVaultStore.setState({
      openTabs: [
        {
          id: "tab-ow",
          relPath: "notes/overwritten.md",
          title: "Overwritten",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "new overwritten content",
          savedContent: "new overwritten content",
          diskHash: "h-ow",
          diskMtimeMs: 3500,
          isDirty: false,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
      activeTabId: "tab-ow",
    });

    useAiStore.setState({
      messagesBySession: {
        "sess-undo": [
          {
            id: "msg-ow",
            sessionId: "sess-undo",
            seq: 2,
            role: "assistant",
            text: "",
            createdAt: 2000,
            toolCalls: [
              {
                id: "tc-ow",
                name: "create_note",
                source: "vault",
                args: { rel_path: "notes/overwritten.md", overwrite: true },
                rawArguments: '{"rel_path":"notes/overwritten.md","overwrite":true}',
                mutating: true,
                status: "applied",
                snapshotId: "snap-ow",
                affectedPaths: ["notes/overwritten.md"],
                diffs: [
                  {
                    rel_path: "notes/overwritten.md",
                    previous_rel_path: null,
                    kind: "edit",
                    unified_diff: "--- a/notes/overwritten.md\n+++ b/notes/overwritten.md\n",
                    additions: 1,
                    deletions: 1,
                  },
                ],
              },
            ],
          },
        ],
      },
    });

    await useAiStore
      .getState()
      .undoToolSnapshot("sess-undo", "msg-ow", "tc-ow", "snap-ow");

    expect(useVaultStore.getState().openTabs).toHaveLength(1);
    expect(useVaultStore.getState().openTabs[0]?.content).toBe(
      "original pre-overwrite content",
    );

    // 4. syncAfterAiMutation movedFromTo never clobbers dirty user buffer or existing conflict
    vi.spyOn(tauriApi, "readNoteFile").mockResolvedValueOnce({
      rel_path: "old-place.md",
      content: "disk content at old-place",
      hash: "h-old-place",
      mtime_ms: 5000,
    });
    useVaultStore.setState({
      openTabs: [
        {
          id: "tab-dirty-move",
          relPath: "new-place.md",
          title: "Moved",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "unsaved user edits",
          savedContent: "disk content",
          diskHash: "h-new-place",
          diskMtimeMs: 4500,
          isDirty: true,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
    });

    await useVaultStore.getState().syncAfterAiMutation({
      affectedPaths: ["old-place.md"],
      movedFromTo: { fromRel: "new-place.md", toRel: "old-place.md" },
    });

    const preservedTab = useVaultStore.getState().openTabs[0]!;
    expect(preservedTab.relPath).toBe("old-place.md");
    expect(preservedTab.content).toBe("unsaved user edits");
    expect(preservedTab.isDirty).toBe(true);
    expect(preservedTab.conflict?.diskContent).toBe("disk content at old-place");
  });

  it("guards concurrent sendPrompt, Stop-then-resend, mid-run Vault switch, History disabled while busy, and closeVault abort", async () => {
    vi.spyOn(tauriApi, "listVaultToolDefinitions").mockResolvedValue([]);
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([TEST_PROVIDER]);
    vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "getFoldState").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "chatListSessions").mockResolvedValue([]);
    vi.spyOn(tauriApi, "chatListMessages").mockResolvedValue([]);

    let releaseCreateSession: ((s: tauriApi.ChatSessionRecord) => void) | null = null;
    const createSessionSpy = vi
      .spyOn(tauriApi, "chatCreateSession")
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            releaseCreateSession = resolve;
          }),
      );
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

    const streamCalls: string[] = [];
    const abortSpy = vi.spyOn(tauriApi, "llmAbortStream").mockResolvedValue(true);
    let streamCounter = 0;
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (req, onEvent) => {
      streamCounter += 1;
      const myStream = `stream-race-${streamCounter}`;
      streamCalls.push(String(req.messages.at(-1)?.content ?? ""));
      if (streamCounter === 2) {
        queueMicrotask(() => {
          onEvent({ type: "text_delta", text: "Second run completed" });
          onEvent({ type: "done", stop_reason: "stop" });
        });
      }
      // Stream 1 & Stream 3 stay open until aborted
      return myStream;
    });

    useAiStore.setState({
      providers: [TEST_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
      activeVaultKey: "hash-a",
    });

    // 1. Overlapping concurrent sendPrompt calls before createSession resolves: only 1 runs!
    const p1 = useAiStore.getState().sendPrompt({ text: "First prompt" });
    const p2 = useAiStore.getState().sendPrompt({ text: "Duplicate prompt" });
    expect(useAiStore.getState().agentStatus).toBe("streaming");
    expect(createSessionSpy).toHaveBeenCalledTimes(1);

    releaseCreateSession!({
      id: "sess-race-1",
      title: "First prompt",
      provider_id: "prov-openai",
      created_at: 1000,
      updated_at: 1000,
    });
    await p2;

    await vi.waitFor(() => {
      expect(streamCalls).toHaveLength(1);
    });

    // 2. Stop-then-immediate-resend: Run 1 abort must not clobber Run 2
    useAiStore.getState().stopAgentTurn();
    const pResend = useAiStore.getState().sendPrompt({ text: "Second prompt" });
    await Promise.all([p1, pResend]);

    expect(abortSpy).toHaveBeenCalledWith("stream-race-1");
    expect(streamCalls).toEqual(["First prompt", "Second prompt"]);
    const raceMsgs = useAiStore.getState().messagesBySession["sess-race-1"] ?? [];
    expect(raceMsgs.some((m) => m.text === "Second run completed")).toBe(true);
    expect(useAiStore.getState().agentStatus).toBe("idle");

    // 3. History drawer disables switch/rename/delete while busy
    useAiStore.setState({
      sessions: [
        {
          id: "sess-race-1",
          title: "Chat One",
          provider_id: "prov-openai",
          created_at: 1000,
          updated_at: 2000,
        },
        {
          id: "sess-race-2",
          title: "Chat Two",
          provider_id: "prov-openai",
          created_at: 900,
          updated_at: 1000,
        },
      ],
      activeSessionId: "sess-race-1",
      agentStatus: "streaming",
    });

    render(<AgentPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Toggle chat history" }));
    const histSwitchBtn = screen.getByRole("button", {
      name: "Chat Two",
    }) as HTMLButtonElement;
    const histRenameBtn = screen.getByRole("button", {
      name: "Rename Chat Two",
    }) as HTMLButtonElement;
    const histDeleteBtn = screen.getByRole("button", {
      name: "Delete Chat Two",
    }) as HTMLButtonElement;
    expect(histSwitchBtn.disabled).toBe(true);
    expect(histRenameBtn.disabled).toBe(true);
    expect(histDeleteBtn.disabled).toBe(true);
    cleanup();

    // 4. Mid-run Vault switch (Vault A -> Vault B) aborts Vault A run & isolates Vault B state
    createSessionSpy.mockResolvedValue({
      id: "sess-race-a",
      title: "Vault A Run",
      provider_id: "prov-openai",
      created_at: 1000,
      updated_at: 1000,
    });
    const vaultBSessions: tauriApi.ChatSessionRecord[] = [
      {
        id: "sess-b-only",
        title: "Vault B Fresh",
        provider_id: "prov-openai",
        created_at: 5000,
        updated_at: 5000,
      },
    ];
    vi.spyOn(tauriApi, "chatListSessions").mockResolvedValue(vaultBSessions);
    vi.spyOn(tauriApi, "chatListMessages").mockResolvedValue([
      {
        id: "msg-b-1",
        session_id: "sess-b-only",
        seq: 1,
        role: "assistant",
        content_json: JSON.stringify({ text: "Vault B intact" }),
        created_at: 5000,
      },
    ]);

    useAiStore.setState({
      providers: [TEST_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
      activeVaultKey: "hash-a",
      agentStatus: "idle",
      activeSessionId: "sess-race-1",
    });

    const vaultAPromise = useAiStore.getState().sendPrompt({ text: "Hung on Vault A" });
    await vi.waitFor(() => {
      expect(streamCalls).toHaveLength(3);
    });
    expect(useAiStore.getState().agentStatus).toBe("streaming");

    await useAiStore.getState().syncVaultContext("hash-b");
    await vaultAPromise;
    expect(abortSpy).toHaveBeenCalledWith("stream-race-3");
    expect(useAiStore.getState().activeVaultKey).toBe("hash-b");
    expect(useAiStore.getState().activeSessionId).toBe("sess-b-only");
    expect(useAiStore.getState().messagesBySession["sess-race-1"]).toBeUndefined();
    expect(useAiStore.getState().messagesBySession["sess-b-only"]?.[0]?.text).toBe(
      "Vault B intact",
    );
    expect(useAiStore.getState().agentStatus).toBe("idle");

    // 5. closeVault via WorkspaceLayout unmount aborts active run & clears state
    useVaultStore.setState({
      vaultPath: "D:/VaultB",
      vaultHash: "hash-b",
    });
    const { unmount } = render(<WorkspaceLayout />);
    const vaultBHungPromise = useAiStore
      .getState()
      .sendPrompt({ text: "Hung before closeVault" });
    await vi.waitFor(() => {
      expect(streamCalls).toHaveLength(4);
    });
    expect(useAiStore.getState().agentStatus).toBe("streaming");

    unmount();
    await vaultBHungPromise;
    expect(abortSpy).toHaveBeenCalledWith("stream-race-4");
    expect(useAiStore.getState().agentStatus).toBe("idle");
    expect(useAiStore.getState().activeVaultKey).toBeNull();
  });

  it("renders zero decorative emojis in ContextPicker even when notes carry icon metadata", async () => {
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([TEST_PROVIDER]);
    vi.spyOn(tauriApi, "chatListSessions").mockResolvedValue([]);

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

    render(<AgentPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Add context with @" }));
    const noteOption = await screen.findByRole("option", {
      name: /Rocket Plan/i,
    });
    expect(noteOption).toBeTruthy();
    expect(screen.queryByText("🚀")).toBeNull();
  });
});
