import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentPanel } from "../../../components/ai/AgentPanel";
import { useAiStore } from "../../../stores/aiStore";
import { useEditorStore } from "../../../stores/editorStore";
import { useMcpStore } from "../../../stores/mcpStore";
import { useVaultStore } from "../../../stores/vaultStore";
import * as tauriApi from "../../tauri";

beforeAll(() => {
  if (typeof HTMLElement !== "undefined" && !HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = vi.fn();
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

function setupCommonAiMocks() {
  vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
  vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([TEST_PROVIDER]);
  vi.spyOn(tauriApi, "listVaultToolDefinitions").mockResolvedValue([]);
  vi.spyOn(tauriApi, "chatListSessions").mockResolvedValue([]);
  vi.spyOn(tauriApi, "chatCreateSession").mockResolvedValue({
    id: "sess-mcp-1",
    title: "MCP Test Session",
    provider_id: TEST_PROVIDER.id,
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
  vi.spyOn(tauriApi, "mcpGetConfigJson").mockResolvedValue('{"mcpServers":{}}');
  vi.spyOn(tauriApi, "mcpListServers").mockResolvedValue([]);
  vi.spyOn(tauriApi, "mcpGetVaultOverrides").mockResolvedValue([]);
  vi.spyOn(tauriApi, "listToolApprovalPolicies").mockResolvedValue([]);
}

describe("Unified MCP Agent Integration (Tools, Resources, Prompts)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useAiStore.getState().resetStore();
    useMcpStore.getState().resetStore();
    useVaultStore.getState().resetStore();
    useEditorStore.getState().setRightAiPanelOpen(false);
    useEditorStore.getState().clearToast();
  });

  it("test_agent_executes_namespaced_mcp_tool_after_approval", async () => {
    setupCommonAiMocks();

    const demoCaps: tauriApi.McpCapabilitiesSnapshot = {
      tools: [
        {
          server_id: "demo",
          server_name: "Demo Server",
          name: "ping",
          namespaced_name: "mcp__demo__ping",
          description: "Ping the demo MCP server",
          input_schema: {
            type: "object",
            properties: {
              msg: { type: "string" },
            },
            required: ["msg"],
          },
        },
      ],
      resources: [],
      resource_templates: [],
      prompts: [],
    };
    vi.spyOn(tauriApi, "mcpListCapabilities").mockResolvedValue(demoCaps);
    vi.spyOn(tauriApi, "getToolApprovalPolicy").mockResolvedValue("ask");

    const mcpCallSpy = vi
      .spyOn(tauriApi, "mcpCallTool")
      .mockResolvedValue({
        content: [{ type: "text", text: "pong: hello mcp" }],
        is_error: false,
        text: "pong: hello mcp",
      });

    let turn = 0;
    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (req, onEvent) => {
        turn += 1;
        if (turn === 1) {
          expect(req.tools?.some((t) => t.name === "mcp__demo__ping")).toBe(true);
          queueMicrotask(() => {
            onEvent({
              type: "tool_call_start",
              id: "call-mcp-ping",
              name: "mcp__demo__ping",
            });
            onEvent({
              type: "tool_call_args_delta",
              id: "call-mcp-ping",
              args_delta: JSON.stringify({ msg: "hello mcp" }),
            });
            onEvent({ type: "tool_call_end", id: "call-mcp-ping" });
            onEvent({ type: "done", stop_reason: "tool_calls" });
          });
          return "stream-mcp-1";
        }
        const toolMsg = req.messages.find(
          (m) => m.role === "tool" && m.tool_call_id === "call-mcp-ping",
        );
        expect(toolMsg?.is_error).toBe(false);
        expect(toolMsg?.content).toContain("pong: hello mcp");
        queueMicrotask(() => {
          onEvent({
            type: "text_delta",
            text: "MCP tool returned pong: hello mcp",
          });
          onEvent({ type: "done", stop_reason: "stop" });
        });
        return "stream-mcp-2";
      });

    useAiStore.setState({
      providers: [TEST_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
    });
    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
    });

    render(createElement(AgentPanel));

    await waitFor(() => {
      expect(useMcpStore.getState().activeCapabilities.tools).toHaveLength(1);
    });

    const input = screen.getByLabelText("Ask AI agent");
    fireEvent.change(input, { target: { value: "Ping demo server" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    });

    // Approval card pauses execution and displays JSON arguments
    const approveBtn = await screen.findByRole("button", { name: "Approve" });
    expect(approveBtn).toBeTruthy();
    expect(screen.getByText("mcp__demo__ping")).toBeTruthy();
    expect(screen.getByText(/"msg": "hello mcp"/)).toBeTruthy();
    expect(mcpCallSpy).not.toHaveBeenCalled();

    // Approve executes mcpCallTool("demo", "ping", { msg: "hello mcp" }) and feeds result back
    await act(async () => {
      fireEvent.click(approveBtn);
    });

    await waitFor(() => {
      expect(
        screen.getByText("MCP tool returned pong: hello mcp"),
      ).toBeTruthy();
    });
    expect(mcpCallSpy).toHaveBeenCalledTimes(1);
    expect(mcpCallSpy).toHaveBeenCalledWith("demo", "ping", {
      msg: "hello mcp",
    });
    expect(streamSpy).toHaveBeenCalledTimes(2);
  });

  it("test_prompt_picker_collects_arguments_and_hydrates_prompt_messages", async () => {
    setupCommonAiMocks();

    const promptCaps: tauriApi.McpCapabilitiesSnapshot = {
      tools: [],
      resources: [],
      resource_templates: [],
      prompts: [
        {
          server_id: "gh",
          server_name: "GitHub",
          name: "summarize-repo",
          description: "Summarize a GitHub repository",
          arguments: [
            {
              name: "repo",
              description: "Repository in owner/name format",
              required: true,
            },
            {
              name: "branch",
              description: "Optional branch name",
              required: false,
            },
          ],
        },
      ],
    };
    vi.spyOn(tauriApi, "mcpListCapabilities").mockResolvedValue(promptCaps);

    const getPromptSpy = vi
      .spyOn(tauriApi, "mcpGetPrompt")
      .mockResolvedValue({
        description: "Repository summary prompt",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: "Summarize repository owner/mynotion on branch main",
            },
            text: "Summarize repository owner/mynotion on branch main",
          },
        ],
      });

    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (_req, onEvent) => {
        queueMicrotask(() => {
          onEvent({ type: "text_delta", text: "Summary complete." });
          onEvent({ type: "done", stop_reason: "stop" });
        });
        return "stream-prompt-1";
      });

    useAiStore.setState({
      providers: [TEST_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
    });
    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
    });

    render(createElement(AgentPanel));

    await waitFor(() => {
      expect(useMcpStore.getState().activeCapabilities.prompts).toHaveLength(1);
    });

    // Type `/` to open PromptPicker
    const input = screen.getByLabelText("Ask AI agent") as HTMLTextAreaElement;
    fireEvent.change(input, {
      target: { value: "/sum", selectionStart: 4 },
    });

    const promptOption = await screen.findByRole("option", {
      name: /summarize-repo/i,
    });
    fireEvent.click(promptOption);

    // Selecting a prompt with arguments opens the dynamic argument form instead of calling mcpGetPrompt immediately
    expect(getPromptSpy).not.toHaveBeenCalled();
    const repoInput = await screen.findByLabelText(/repo/i);
    const branchInput = screen.getByLabelText(/branch/i);

    // Submitting with empty required `repo` triggers inline validation without calling mcpGetPrompt
    fireEvent.click(screen.getByRole("button", { name: /^Insert Prompt$/i }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(getPromptSpy).not.toHaveBeenCalled();

    fireEvent.change(repoInput, { target: { value: "owner/mynotion" } });
    fireEvent.change(branchInput, { target: { value: "main" } });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Insert Prompt$/i }));
    });

    expect(getPromptSpy).toHaveBeenCalledTimes(1);
    expect(getPromptSpy).toHaveBeenCalledWith("gh", "summarize-repo", {
      repo: "owner/mynotion",
      branch: "main",
    });

    await waitFor(() => {
      expect(input.value).toBe(
        "Summarize repository owner/mynotion on branch main",
      );
    });

    // Send hydrated prompt in turn
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    });

    await waitFor(() => {
      expect(streamSpy).toHaveBeenCalledTimes(1);
    });
    expect(streamSpy.mock.calls[0]?.[0].messages.at(-1)?.content).toBe(
      "Summarize repository owner/mynotion on branch main",
    );
  });

  it("attaches MCP resource via @ picker and reads resource content via mcpReadResource", async () => {
    setupCommonAiMocks();

    const resourceCaps: tauriApi.McpCapabilitiesSnapshot = {
      tools: [],
      resources: [
        {
          server_id: "gh",
          server_name: "GitHub",
          uri: "repo://owner/mynotion/README.md",
          name: "Project README",
          description: "Repository README",
          mime_type: "text/markdown",
        },
      ],
      resource_templates: [],
      prompts: [],
    };
    vi.spyOn(tauriApi, "mcpListCapabilities").mockResolvedValue(resourceCaps);

    const readResourceSpy = vi
      .spyOn(tauriApi, "mcpReadResource")
      .mockResolvedValue({
        contents: [
          {
            uri: "repo://owner/mynotion/README.md",
            mime_type: "text/markdown",
            text: "# MyNotion\nUnified MCP architecture",
            blob: null,
          },
        ],
      });

    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (_req, onEvent) => {
        queueMicrotask(() => {
          onEvent({ type: "text_delta", text: "Explained README." });
          onEvent({ type: "done", stop_reason: "stop" });
        });
        return "stream-res-1";
      });

    useAiStore.setState({
      providers: [TEST_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
    });
    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
    });

    render(createElement(AgentPanel));

    await waitFor(() => {
      expect(useMcpStore.getState().activeCapabilities.resources).toHaveLength(1);
    });

    const input = screen.getByLabelText("Ask AI agent");
    fireEvent.change(input, {
      target: { value: "@Project", selectionStart: 8 },
    });

    const resourceOption = await screen.findByRole("option", {
      name: /Project README/i,
    });
    fireEvent.click(resourceOption);

    fireEvent.change(input, {
      target: { value: "Explain the README", selectionStart: 18 },
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    });

    await waitFor(() => {
      expect(streamSpy).toHaveBeenCalledTimes(1);
    });
    expect(readResourceSpy).toHaveBeenCalledWith(
      "gh",
      "repo://owner/mynotion/README.md",
    );
    expect(streamSpy.mock.calls[0]?.[0].messages.at(-1)?.content).toContain(
      "Unified MCP architecture",
    );
  });

  it("supports Always Allow in This Vault for MCP tools and syncs policy to useMcpStore", async () => {
    setupCommonAiMocks();

    const demoCaps: tauriApi.McpCapabilitiesSnapshot = {
      tools: [
        {
          server_id: "demo",
          server_name: "Demo Server",
          name: "ping",
          namespaced_name: "mcp__demo__ping",
          description: "Ping demo server",
          input_schema: {
            type: "object",
            properties: { msg: { type: "string" } },
          },
        },
      ],
      resources: [],
      resource_templates: [],
      prompts: [],
    };
    vi.spyOn(tauriApi, "mcpListCapabilities").mockResolvedValue(demoCaps);

    let persistedPolicy: tauriApi.ApprovalPolicy = "ask";
    vi.spyOn(tauriApi, "getToolApprovalPolicy").mockImplementation(
      async () => persistedPolicy,
    );
    const setPolicySpy = vi
      .spyOn(tauriApi, "setToolApprovalPolicy")
      .mockImplementation(async (_id, policy) => {
        persistedPolicy = policy;
      });
    const mcpCallSpy = vi
      .spyOn(tauriApi, "mcpCallTool")
      .mockResolvedValue({
        content: [{ type: "text", text: "pong" }],
        is_error: false,
        text: "pong",
      });

    let callTurn = 0;
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (_req, onEvent) => {
      callTurn += 1;
      if (callTurn % 2 === 1) {
        const cid = `call-aa-${callTurn}`;
        queueMicrotask(() => {
          onEvent({ type: "tool_call_start", id: cid, name: "mcp__demo__ping" });
          onEvent({
            type: "tool_call_args_delta",
            id: cid,
            args_delta: '{"msg":"auto"}',
          });
          onEvent({ type: "tool_call_end", id: cid });
          onEvent({ type: "done", stop_reason: "tool_calls" });
        });
        return `stream-aa-${callTurn}`;
      }
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: `Done turn ${callTurn}` });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return `stream-aa-${callTurn}`;
    });

    useAiStore.setState({
      providers: [TEST_PROVIDER],
      activeProviderId: TEST_PROVIDER.id,
    });
    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
    });

    render(createElement(AgentPanel));

    await waitFor(() => {
      expect(useMcpStore.getState().activeCapabilities.tools).toHaveLength(1);
    });

    const input = screen.getByLabelText("Ask AI agent");
    fireEvent.change(input, { target: { value: "Run ping once" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    });

    const alwaysBtn = await screen.findByRole("button", {
      name: "Always Allow in This Vault",
    });
    await act(async () => {
      fireEvent.click(alwaysBtn);
    });

    await waitFor(() => {
      expect(screen.getByText("Done turn 2")).toBeTruthy();
    });
    expect(setPolicySpy).toHaveBeenCalledWith("mcp__demo__ping", "always_allow");
    expect(useMcpStore.getState().toolPolicies["mcp__demo__ping"]).toBe(
      "always_allow",
    );
    expect(mcpCallSpy).toHaveBeenCalledTimes(1);

    // Second invocation auto-executes without prompting for approval
    fireEvent.change(input, { target: { value: "Run ping again" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    });

    await waitFor(() => {
      expect(screen.getByText("Done turn 4")).toBeTruthy();
    });
    expect(mcpCallSpy).toHaveBeenCalledTimes(2);
    expect(
      screen.queryByRole("button", { name: "Approve" }),
    ).toBeNull();
  });
});
