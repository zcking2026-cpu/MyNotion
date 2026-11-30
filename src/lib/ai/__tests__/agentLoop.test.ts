import { afterEach, describe, expect, it, vi } from "vitest";
import * as tauriApi from "../../tauri";
import {
  buildAgentSystemPrompt,
  DEFAULT_AGENT_SYSTEM_PROMPT,
  extractCandidatePathsFromTool,
  runAgentTurn,
} from "../agentLoop";
import { WEB_TOOL_DEFINITIONS } from "../webTools";
import type { ToolDefinition, VaultToolDefinition, VaultToolResult } from "../types";

const SEARCH_TOOL_DEF: VaultToolDefinition = {
  name: "search_notes",
  description: "Search notes in the vault",
  parameters: {
    type: "object",
    properties: { query: { type: "string" } },
  },
  mutating: false,
  default_policy: "always_allow",
};

const EDIT_TOOL_DEF: VaultToolDefinition = {
  name: "edit_note",
  description: "Edit a note in the vault",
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

describe("agentLoop state machine", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("test_readonly_tool_auto_executes_and_loops_to_final_answer", async () => {
    vi.spyOn(tauriApi, "listVaultToolDefinitions").mockResolvedValue([SEARCH_TOOL_DEF]);
    vi.spyOn(tauriApi, "getToolApprovalPolicy").mockResolvedValue("always_allow");

    const execSpy = vi
      .spyOn(tauriApi, "executeVaultTool")
      .mockResolvedValue({
        tool_name: "search_notes",
        mutating: false,
        preview_only: false,
        applied: false,
        summary: "Found 1 matching note(s)",
        data: { hits: [{ rel_path: "rust.md", title: "Rust Guide" }], count: 1 },
        diffs: [],
        snapshot_id: null,
        affected_paths: [],
      });

    let turnCount = 0;
    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (req, onEvent) => {
        turnCount += 1;
        if (turnCount === 1) {
          queueMicrotask(() => {
            onEvent({ type: "tool_call_start", id: "call-1", name: "search_notes" });
            onEvent({
              type: "tool_call_args_delta",
              id: "call-1",
              args_delta: '{"query":"rust"}',
            });
            onEvent({ type: "tool_call_end", id: "call-1" });
            onEvent({ type: "done", stop_reason: "tool_calls" });
          });
          return "stream-turn-1";
        }
        expect(req.messages.some((m) => m.role === "tool" && m.tool_call_id === "call-1")).toBe(
          true,
        );
        queueMicrotask(() => {
          onEvent({
            type: "text_delta",
            text: "Found your note at [[rust.md]].",
          });
          onEvent({ type: "done", stop_reason: "stop" });
        });
        return "stream-turn-2";
      });

    const requestApproval = vi.fn();
    const completedMessages: string[] = [];
    const persistedToolResults: string[] = [];

    const outcome = await runAgentTurn({
      sessionId: "sess-1",
      providerId: "prov-1",
      history: [{ role: "user", content: "Find my rust notes" }],
      requestApproval,
      onAssistantMessageComplete: (msg) => {
        if (msg.text) {
          completedMessages.push(msg.text);
        }
      },
      onToolResult: (_msg, tc) => {
        persistedToolResults.push(`${tc.name}:${tc.status}`);
      },
    });

    expect(outcome.status).toBe("completed");
    expect(outcome.toolTurns).toBe(1);
    expect(requestApproval).not.toHaveBeenCalled();
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(execSpy).toHaveBeenCalledWith("search_notes", { query: "rust" }, false);
    expect(streamSpy).toHaveBeenCalledTimes(2);
    expect(persistedToolResults).toEqual(["search_notes:applied"]);
    expect(completedMessages.at(-1)).toBe("Found your note at [[rust.md]].");
  });

  it("test_mutating_tool_pauses_for_approval_and_handles_reject_and_approve", async () => {
    vi.spyOn(tauriApi, "listVaultToolDefinitions").mockResolvedValue([EDIT_TOOL_DEF]);
    vi.spyOn(tauriApi, "getToolApprovalPolicy").mockResolvedValue("ask");
    const setPolicySpy = vi.spyOn(tauriApi, "setToolApprovalPolicy").mockResolvedValue();

    const previewResult: VaultToolResult = {
      tool_name: "edit_note",
      mutating: true,
      preview_only: true,
      applied: false,
      summary: "Preview edit to 'notes/target.md'",
      data: { rel_path: "notes/target.md" },
      diffs: [
        {
          rel_path: "notes/target.md",
          previous_rel_path: null,
          kind: "edit",
          unified_diff:
            "--- a/notes/target.md\n+++ b/notes/target.md\n@@ -1,1 +1,1 @@\n-old line\n+new line\n",
          additions: 1,
          deletions: 1,
        },
      ],
      snapshot_id: null,
      affected_paths: ["notes/target.md"],
    };

    const appliedResult: VaultToolResult = {
      ...previewResult,
      preview_only: false,
      applied: true,
      summary: "Updated 'notes/target.md'",
      snapshot_id: "snap-edit-42",
    };

    const execSpy = vi
      .spyOn(tauriApi, "executeVaultTool")
      .mockImplementation(async (_name, _args, previewOnly) =>
        previewOnly ? previewResult : appliedResult,
      );

    // Part 1: Rejection path — feeds rejection back to LLM without writing disk
    let rejectTurn = 0;
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (req, onEvent) => {
      rejectTurn += 1;
      if (rejectTurn === 1) {
        queueMicrotask(() => {
          onEvent({ type: "tool_call_start", id: "call-edit-1", name: "edit_note" });
          onEvent({
            type: "tool_call_args_delta",
            id: "call-edit-1",
            args_delta: JSON.stringify({
              rel_path: "notes/target.md",
              old_text: "old line",
              new_text: "new line",
            }),
          });
          onEvent({ type: "tool_call_end", id: "call-edit-1" });
          onEvent({ type: "done", stop_reason: "tool_calls" });
        });
        return "s-rej-1";
      }
      const toolMsg = req.messages.find(
        (m) => m.role === "tool" && m.tool_call_id === "call-edit-1",
      );
      expect(toolMsg?.is_error).toBe(true);
      expect(toolMsg?.content).toContain("Do not modify this note");
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: "Okay, I cancelled the edit." });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return "s-rej-2";
    });

    const statusesOnReject: string[] = [];
    let releaseApproval: ((d: { action: "reject"; reason: string }) => void) | null = null;
    const rejectResult = await (async () => {
      const turnPromise = runAgentTurn({
        sessionId: "sess-rej",
        providerId: "prov-1",
        history: [{ role: "user", content: "Update target.md" }],
        onStatusChange: (s) => statusesOnReject.push(s),
        requestApproval: (req) => {
          expect(req.diffs).toHaveLength(1);
          expect(req.diffs[0].unified_diff).toContain("-old line");
          expect(req.diffs[0].unified_diff).toContain("+new line");
          return new Promise((resolve) => {
            releaseApproval = resolve;
          });
        },
      });

      await vi.waitFor(() => {
        expect(statusesOnReject).toContain("awaiting_approval");
        expect(releaseApproval).not.toBeNull();
      });
      releaseApproval!({ action: "reject", reason: "Do not modify this note" });
      return turnPromise;
    })();

    expect(rejectResult.status).toBe("completed");
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(execSpy).toHaveBeenCalledWith("edit_note", expect.any(Object), true);

    // Part 2: Approval path (Always Allow) — writes disk, sets policy, attaches snapshotId
    execSpy.mockClear();
    let approveTurn = 0;
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (req, onEvent) => {
      approveTurn += 1;
      if (approveTurn === 1) {
        queueMicrotask(() => {
          onEvent({ type: "tool_call_start", id: "call-edit-2", name: "edit_note" });
          onEvent({
            type: "tool_call_args_delta",
            id: "call-edit-2",
            args_delta: JSON.stringify({
              rel_path: "notes/target.md",
              old_text: "old line",
              new_text: "new line",
            }),
          });
          onEvent({ type: "tool_call_end", id: "call-edit-2" });
          onEvent({ type: "done", stop_reason: "tool_calls" });
        });
        return "s-app-1";
      }
      const toolMsg = req.messages.find(
        (m) => m.role === "tool" && m.tool_call_id === "call-edit-2",
      );
      expect(toolMsg?.is_error).toBe(false);
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: "Updated [[notes/target.md]]." });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return "s-app-2";
    });

    const recordedSnapshots: Array<string | null | undefined> = [];
    const syncSpy = vi.fn().mockResolvedValue(undefined);
    const approveResult = await runAgentTurn({
      sessionId: "sess-app",
      providerId: "prov-1",
      history: [{ role: "user", content: "Update target.md" }],
      requestApproval: async () => ({ action: "always_allow" }),
      syncAfterMutation: syncSpy,
      onToolResult: (_msg, tc) => {
        recordedSnapshots.push(tc.snapshotId);
      },
    });

    expect(approveResult.status).toBe("completed");
    expect(setPolicySpy).toHaveBeenCalledWith("edit_note", "always_allow");
    expect(execSpy).toHaveBeenCalledTimes(2);
    expect(execSpy.mock.calls[0]?.[2]).toBe(true);
    expect(execSpy.mock.calls[1]?.[2]).toBe(false);
    expect(recordedSnapshots).toEqual(["snap-edit-42"]);
    expect(syncSpy).toHaveBeenCalledTimes(1);
  });

  it("test_agent_enforces_15_step_cap_and_supports_abort", async () => {
    vi.spyOn(tauriApi, "listVaultToolDefinitions").mockResolvedValue([SEARCH_TOOL_DEF]);
    vi.spyOn(tauriApi, "getToolApprovalPolicy").mockResolvedValue("always_allow");

    const execSpy = vi
      .spyOn(tauriApi, "executeVaultTool")
      .mockResolvedValue({
        tool_name: "search_notes",
        mutating: false,
        preview_only: false,
        applied: false,
        summary: "Found 0 matching note(s)",
        data: { hits: [], count: 0 },
        diffs: [],
        snapshot_id: null,
        affected_paths: [],
      });

    let endlessCount = 0;
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (_req, onEvent) => {
      endlessCount += 1;
      const callId = `loop-${endlessCount}`;
      queueMicrotask(() => {
        onEvent({ type: "tool_call_start", id: callId, name: "search_notes" });
        onEvent({
          type: "tool_call_args_delta",
          id: callId,
          args_delta: '{"query":"loop"}',
        });
        onEvent({ type: "tool_call_end", id: callId });
        onEvent({ type: "done", stop_reason: "tool_calls" });
      });
      return `stream-loop-${endlessCount}`;
    });

    const notices: string[] = [];
    const capOutcome = await runAgentTurn({
      sessionId: "sess-cap",
      providerId: "prov-1",
      history: [{ role: "user", content: "Search endlessly" }],
      requestApproval: vi.fn(),
      onAssistantMessageComplete: (msg) => {
        if (msg.notice) {
          notices.push(msg.notice);
        }
      },
    });

    expect(capOutcome.status).toBe("step_cap");
    expect(capOutcome.toolTurns).toBe(15);
    expect(execSpy).toHaveBeenCalledTimes(15);
    expect(capOutcome.notice).toMatch(/15/);
    expect(notices.some((n) => /15/.test(n))).toBe(true);

    // Part 2: abort() halts an active hung stream immediately
    const abortSpy = vi.spyOn(tauriApi, "llmAbortStream").mockResolvedValue(true);
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (_req, onEvent) => {
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: "Partial streaming output..." });
        // Intentionally never emits "done" to verify abort() halts immediately
      });
      return "hung-stream-1";
    });

    const controller = new AbortController();
    const partials: string[] = [];
    const turnPromise = runAgentTurn({
      sessionId: "sess-abort",
      providerId: "prov-1",
      history: [{ role: "user", content: "Stream forever" }],
      signal: controller.signal,
      requestApproval: vi.fn(),
      onAssistantMessageUpdate: (msg) => {
        partials.push(msg.text);
      },
    });

    await vi.waitFor(() => {
      expect(partials).toContain("Partial streaming output...");
    });

    controller.abort();
    const abortOutcome = await turnPromise;

    expect(abortOutcome.status).toBe("aborted");
    expect(abortSpy).toHaveBeenCalledWith("hung-stream-1");
  });

  it("supports pluggable externalTools and executeExternalTool with ask/disabled policies", async () => {
    vi.spyOn(tauriApi, "listVaultToolDefinitions").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getToolApprovalPolicy").mockImplementation(async (toolId) => {
      if (toolId === "mcp__gh__blocked") {
        return "disabled";
      }
      return "ask";
    });

    const mcpTools: ToolDefinition[] = [
      {
        name: "mcp__gh__create_issue",
        description: "Create a GitHub issue",
        parameters: {
          type: "object",
          properties: { title: { type: "string" } },
          required: ["title"],
        },
        mutating: true,
        default_policy: "ask",
        source: "mcp",
        serverId: "gh",
        serverName: "GitHub",
      },
      {
        name: "mcp__gh__blocked",
        description: "Blocked MCP tool",
        parameters: { type: "object", properties: {} },
        source: "mcp",
      },
    ];

    let step = 0;
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (req, onEvent) => {
      step += 1;
      if (step === 1) {
        queueMicrotask(() => {
          onEvent({ type: "tool_call_start", id: "mcp-1", name: "mcp__gh__blocked" });
          onEvent({ type: "tool_call_args_delta", id: "mcp-1", args_delta: "{}" });
          onEvent({ type: "tool_call_end", id: "mcp-1" });
          onEvent({ type: "tool_call_start", id: "mcp-2", name: "mcp__gh__create_issue" });
          onEvent({
            type: "tool_call_args_delta",
            id: "mcp-2",
            args_delta: '{"title":"Bug"}',
          });
          onEvent({ type: "tool_call_end", id: "mcp-2" });
          onEvent({ type: "done", stop_reason: "tool_calls" });
        });
        return "mcp-s1";
      }
      const blockedToolMsg = req.messages.find((m) => m.tool_call_id === "mcp-1");
      const okToolMsg = req.messages.find((m) => m.tool_call_id === "mcp-2");
      expect(blockedToolMsg?.is_error).toBe(true);
      expect(blockedToolMsg?.content.toLowerCase()).toContain("disabled");
      expect(okToolMsg?.is_error).toBe(false);
      expect(okToolMsg?.content).toContain("issue #99");
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: "Created issue #99." });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return "mcp-s2";
    });

    const executeExternalTool = vi.fn().mockResolvedValue({
      content: "Created issue #99",
      isError: false,
    });
    const requestApproval = vi.fn().mockResolvedValue({ action: "approve" });

    const res = await runAgentTurn({
      sessionId: "sess-mcp",
      providerId: "prov-1",
      history: [{ role: "user", content: "File bug" }],
      externalTools: mcpTools,
      executeExternalTool,
      requestApproval,
    });

    expect(res.status).toBe("completed");
    expect(requestApproval).toHaveBeenCalledTimes(1);
    expect(requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "mcp__gh__create_issue",
        source: "mcp",
        args: { title: "Bug" },
      }),
    );
    expect(executeExternalTool).toHaveBeenCalledWith("mcp__gh__create_issue", {
      title: "Bug",
    });
  });

  it("checks backlink-updated open tabs via preview_only before always_allow move_or_rename_note", async () => {
    const moveToolDef: VaultToolDefinition = {
      name: "move_or_rename_note",
      description: "Move or rename a note",
      parameters: {
        type: "object",
        properties: { from_rel: { type: "string" }, to_rel: { type: "string" } },
        required: ["from_rel", "to_rel"],
      },
      mutating: true,
      default_policy: "ask",
    };

    vi.spyOn(tauriApi, "listVaultToolDefinitions").mockResolvedValue([moveToolDef]);
    vi.spyOn(tauriApi, "getToolApprovalPolicy").mockResolvedValue("always_allow");

    const previewResult: VaultToolResult = {
      tool_name: "move_or_rename_note",
      mutating: true,
      preview_only: true,
      applied: false,
      summary: "Preview move 'old.md' -> 'new.md' (2 file(s))",
      data: { from_rel: "old.md", to_rel: "new.md" },
      diffs: [
        {
          rel_path: "new.md",
          previous_rel_path: "old.md",
          kind: "move",
          unified_diff: "",
          additions: 0,
          deletions: 0,
        },
        {
          rel_path: "ref-conflict.md",
          previous_rel_path: null,
          kind: "edit",
          unified_diff: "--- a/ref-conflict.md\n+++ b/ref-conflict.md\n@@ -1 +1 @@\n-[[old]]\n+[[new]]\n",
          additions: 1,
          deletions: 1,
        },
      ],
      snapshot_id: null,
      affected_paths: ["new.md", "ref-conflict.md"],
    };

    const execSpy = vi
      .spyOn(tauriApi, "executeVaultTool")
      .mockResolvedValue(previewResult);

    let turn = 0;
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (req, onEvent) => {
      turn += 1;
      if (turn === 1) {
        queueMicrotask(() => {
          onEvent({
            type: "tool_call_start",
            id: "call-move-1",
            name: "move_or_rename_note",
          });
          onEvent({
            type: "tool_call_args_delta",
            id: "call-move-1",
            args_delta: JSON.stringify({ from_rel: "old.md", to_rel: "new.md" }),
          });
          onEvent({ type: "tool_call_end", id: "call-move-1" });
          onEvent({ type: "done", stop_reason: "tool_calls" });
        });
        return "move-s1";
      }
      const toolMsg = req.messages.find((m) => m.tool_call_id === "call-move-1");
      expect(toolMsg?.is_error).toBe(true);
      expect(toolMsg?.content).toContain("ref-conflict.md");
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: "Blocked due to conflicted ref-conflict.md." });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return "move-s2";
    });

    const seenPreparePaths: string[][] = [];
    const prepareAffectedPathsBeforeTool = vi.fn(async (paths: string[]) => {
      seenPreparePaths.push(paths);
      if (paths.includes("ref-conflict.md")) {
        return {
          ok: false,
          error: "Open tab(s) [ref-conflict.md] have unresolved disk conflicts.",
        };
      }
      return { ok: true };
    });

    const res = await runAgentTurn({
      sessionId: "sess-move-allow",
      providerId: "prov-1",
      history: [{ role: "user", content: "Rename old.md to new.md" }],
      requestApproval: vi.fn(),
      prepareAffectedPathsBeforeTool,
    });

    expect(res.status).toBe("completed");
    // Only preview_only=true ran; preview_only=false was blocked by ref-conflict.md check!
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(execSpy).toHaveBeenCalledWith(
      "move_or_rename_note",
      { from_rel: "old.md", to_rel: "new.md" },
      true,
    );
    expect(seenPreparePaths.some((p) => p.includes("ref-conflict.md"))).toBe(true);
  });

  it("persists onToolResult for earlier applied tools when a subsequent tool in the same turn is aborted", async () => {
    vi.spyOn(tauriApi, "listVaultToolDefinitions").mockResolvedValue([
      SEARCH_TOOL_DEF,
      EDIT_TOOL_DEF,
    ]);
    vi.spyOn(tauriApi, "getToolApprovalPolicy").mockImplementation(async (id) =>
      id === "search_notes" ? "always_allow" : "ask",
    );

    vi.spyOn(tauriApi, "executeVaultTool").mockImplementation(
      async (name, _args, previewOnly) => {
        if (name === "search_notes") {
          return {
            tool_name: "search_notes",
            mutating: false,
            preview_only: false,
            applied: false,
            summary: "Found 1 hit",
            data: { hits: [{ rel_path: "a.md" }], count: 1 },
            diffs: [],
            snapshot_id: null,
            affected_paths: [],
          };
        }
        return {
          tool_name: "edit_note",
          mutating: true,
          preview_only: Boolean(previewOnly),
          applied: false,
          summary: "Preview edit to 'a.md'",
          data: { rel_path: "a.md" },
          diffs: [],
          snapshot_id: null,
          affected_paths: ["a.md"],
        };
      },
    );

    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (_req, onEvent) => {
      queueMicrotask(() => {
        onEvent({ type: "tool_call_start", id: "tc-search-1", name: "search_notes" });
        onEvent({
          type: "tool_call_args_delta",
          id: "tc-search-1",
          args_delta: '{"query":"a"}',
        });
        onEvent({ type: "tool_call_end", id: "tc-search-1" });

        onEvent({ type: "tool_call_start", id: "tc-edit-2", name: "edit_note" });
        onEvent({
          type: "tool_call_args_delta",
          id: "tc-edit-2",
          args_delta: '{"rel_path":"a.md","old_text":"x","new_text":"y"}',
        });
        onEvent({ type: "tool_call_end", id: "tc-edit-2" });
        onEvent({ type: "done", stop_reason: "tool_calls" });
      });
      return "partial-abort-stream";
    });

    const persistedToolIds: string[] = [];
    const controller = new AbortController();

    const turnPromise = runAgentTurn({
      sessionId: "sess-partial",
      providerId: "prov-1",
      history: [{ role: "user", content: "Search and edit" }],
      signal: controller.signal,
      requestApproval: () =>
        new Promise((_resolve) => {
          // Abort while waiting on tc-edit-2 after tc-search-1 already applied
          queueMicrotask(() => controller.abort());
        }),
      onToolResult: (_msg, tc) => {
        persistedToolIds.push(`${tc.id}:${tc.status}`);
      },
    });

    const outcome = await turnPromise;
    expect(outcome.status).toBe("aborted");
    expect(persistedToolIds).toEqual(["tc-search-1:applied"]);
  });

  it("test_app_tools_auto_execute_without_approval_unless_disabled", async () => {
    vi.spyOn(tauriApi, "listVaultToolDefinitions").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getToolApprovalPolicy").mockImplementation(async (toolId) => {
      if (toolId === "app_set_ui_preferences") {
        return "disabled";
      }
      // Rust DB fallback returns "ask" for unknown client-side tool IDs
      return "ask";
    });

    const appTools: ToolDefinition[] = [
      {
        name: "app_get_workspace_state",
        description: "Get workspace state",
        parameters: { type: "object", properties: {} },
        mutating: false,
        default_policy: "always_allow",
        source: "app",
      },
      {
        name: "app_set_ui_preferences",
        description: "Set UI prefs",
        parameters: { type: "object", properties: {} },
        mutating: false,
        default_policy: "always_allow",
        source: "app",
      },
    ];

    let step = 0;
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (req, onEvent) => {
      step += 1;
      if (step === 1) {
        queueMicrotask(() => {
          onEvent({ type: "tool_call_start", id: "app-1", name: "app_get_workspace_state" });
          onEvent({ type: "tool_call_args_delta", id: "app-1", args_delta: "{}" });
          onEvent({ type: "tool_call_end", id: "app-1" });

          onEvent({ type: "tool_call_start", id: "app-2", name: "app_set_ui_preferences" });
          onEvent({ type: "tool_call_args_delta", id: "app-2", args_delta: '{"theme":"dark"}' });
          onEvent({ type: "tool_call_end", id: "app-2" });

          onEvent({ type: "done", stop_reason: "tool_calls" });
        });
        return "app-s1";
      }
      const okMsg = req.messages.find((m) => m.tool_call_id === "app-1");
      const disabledMsg = req.messages.find((m) => m.tool_call_id === "app-2");
      expect(okMsg?.is_error).toBe(false);
      expect(okMsg?.content).toContain("MyVault");
      expect(disabledMsg?.is_error).toBe(true);
      expect(disabledMsg?.content.toLowerCase()).toContain("disabled");

      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: "Inspected MyVault state." });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return "app-s2";
    });

    const executeExternalTool = vi.fn().mockResolvedValue({
      content: JSON.stringify({ vault_name: "MyVault" }),
      summary: "Inspected workspace state",
      isError: false,
    });
    const requestApproval = vi.fn();
    const recordedSources: Array<{ name: string; source: string; mutating: boolean; status: string }> = [];

    const outcome = await runAgentTurn({
      sessionId: "sess-app-tools",
      providerId: "prov-1",
      history: [{ role: "user", content: "Inspect workspace" }],
      externalTools: appTools,
      executeExternalTool,
      requestApproval,
      onToolResult: (_msg, tc) => {
        recordedSources.push({
          name: tc.name,
          source: tc.source,
          mutating: tc.mutating,
          status: tc.status,
        });
      },
    });

    expect(outcome.status).toBe("completed");
    expect(requestApproval).not.toHaveBeenCalled();
    expect(executeExternalTool).toHaveBeenCalledTimes(1);
    expect(executeExternalTool).toHaveBeenCalledWith("app_get_workspace_state", {});
    expect(recordedSources).toEqual([
      {
        name: "app_get_workspace_state",
        source: "app",
        mutating: false,
        status: "applied",
      },
      {
        name: "app_set_ui_preferences",
        source: "app",
        mutating: false,
        status: "disabled",
      },
    ]);
  });

  it("test_delete_note_enforces_always_ask_even_when_stored_policy_is_always_allow", async () => {
    const deleteToolDef: VaultToolDefinition = {
      name: "delete_note",
      description: "Soft-delete a note",
      parameters: {
        type: "object",
        properties: { rel_path: { type: "string" } },
        required: ["rel_path"],
      },
      mutating: true,
      default_policy: "ask",
    };

    vi.spyOn(tauriApi, "listVaultToolDefinitions").mockResolvedValue([deleteToolDef]);
    vi.spyOn(tauriApi, "getToolApprovalPolicy").mockResolvedValue("always_allow");
    const setPolicySpy = vi.spyOn(tauriApi, "setToolApprovalPolicy").mockResolvedValue();

    const previewRes: VaultToolResult = {
      tool_name: "delete_note",
      mutating: true,
      preview_only: true,
      applied: false,
      summary: "Preview soft-delete 'notes/old.md'",
      data: { rel_path: "notes/old.md" },
      diffs: [],
      snapshot_id: null,
      affected_paths: ["notes/old.md"],
    };
    const appliedRes: VaultToolResult = {
      ...previewRes,
      preview_only: false,
      applied: true,
      summary: "Moved 'notes/old.md' to system Trash",
      snapshot_id: "snap-del-1",
    };
    const execSpy = vi
      .spyOn(tauriApi, "executeVaultTool")
      .mockImplementation(async (_name, _args, previewOnly) =>
        previewOnly ? previewRes : appliedRes,
      );

    let turn = 0;
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (_req, onEvent) => {
      turn += 1;
      if (turn === 1) {
        queueMicrotask(() => {
          onEvent({ type: "tool_call_start", id: "del-1", name: "delete_note" });
          onEvent({
            type: "tool_call_args_delta",
            id: "del-1",
            args_delta: '{"rel_path":"notes/old.md"}',
          });
          onEvent({ type: "tool_call_end", id: "del-1" });
          onEvent({ type: "done", stop_reason: "tool_calls" });
        });
        return "del-s1";
      }
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: "Deleted old.md." });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return "del-s2";
    });

    const requestApproval = vi.fn().mockResolvedValue({ action: "always_allow" });
    const policyChangedSpy = vi.fn();
    const persistedRecords: Array<{ alwaysAllowed?: boolean; requireAlwaysConfirm?: boolean }> = [];

    const outcome = await runAgentTurn({
      sessionId: "sess-del",
      providerId: "prov-1",
      history: [{ role: "user", content: "Delete old.md" }],
      requestApproval,
      onApprovalPolicyChanged: policyChangedSpy,
      onToolResult: (_msg, tc) => {
        persistedRecords.push({
          alwaysAllowed: tc.alwaysAllowed,
          requireAlwaysConfirm: tc.requireAlwaysConfirm,
        });
      },
    });

    expect(outcome.status).toBe("completed");
    expect(requestApproval).toHaveBeenCalledTimes(1);
    expect(requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "delete_note",
        source: "vault",
        requireAlwaysConfirm: true,
      }),
    );
    expect(setPolicySpy).not.toHaveBeenCalled();
    expect(policyChangedSpy).not.toHaveBeenCalled();
    expect(execSpy).toHaveBeenCalledTimes(2);
    expect(execSpy.mock.calls[0]?.[2]).toBe(true);
    expect(execSpy.mock.calls[1]?.[2]).toBe(false);
    expect(persistedRecords).toEqual([
      { alwaysAllowed: undefined, requireAlwaysConfirm: true },
    ]);
  });

  it("extracts folder_rel candidate paths for create_folder prior to preview results", () => {
    expect(
      extractCandidatePathsFromTool("create_folder", {
        folder_rel: "/Projects/Q3/",
      }),
    ).toEqual(["Projects/Q3"]);
  });

  it("buildAgentSystemPrompt injects current local date without duplicating and web tools auto-execute unless disabled", async () => {
    const built = buildAgentSystemPrompt(
      DEFAULT_AGENT_SYSTEM_PROMPT,
      new Date(2026, 10, 30, 8, 0, 0),
    );
    expect(built).toContain("Current local date: 2026-11-30 (Monday / 星期一)");
    expect(built).toContain("web_search");
    expect(built).toContain("web_fetch");
    // Calling again on an already-dated prompt does not duplicate the date header
    expect(buildAgentSystemPrompt(built, new Date(2026, 11, 1))).toBe(built);

    vi.spyOn(tauriApi, "listVaultToolDefinitions").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getToolApprovalPolicy").mockImplementation(
      async (toolId) => (toolId === "web_fetch" ? "disabled" : "ask"),
    );

    let step = 0;
    const seenSystems: Array<string | null | undefined> = [];
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(
      async (req, onEvent) => {
        step += 1;
        seenSystems.push(req.system);
        if (step === 1) {
          queueMicrotask(() => {
            onEvent({
              type: "tool_call_start",
              id: "web-1",
              name: "web_search",
            });
            onEvent({
              type: "tool_call_args_delta",
              id: "web-1",
              args_delta: '{"query":"today tech news"}',
            });
            onEvent({ type: "tool_call_end", id: "web-1" });

            onEvent({
              type: "tool_call_start",
              id: "web-2",
              name: "web_fetch",
            });
            onEvent({
              type: "tool_call_args_delta",
              id: "web-2",
              args_delta: '{"url":"https://example.com"}',
            });
            onEvent({ type: "tool_call_end", id: "web-2" });

            onEvent({ type: "done", stop_reason: "tool_calls" });
          });
          return "web-s1";
        }
        queueMicrotask(() => {
          onEvent({ type: "text_delta", text: "Here is today's news." });
          onEvent({ type: "done", stop_reason: "stop" });
        });
        return "web-s2";
      },
    );

    const executeExternalTool = vi.fn().mockResolvedValue({
      isError: false,
      summary: 'Found 1 web result(s) for "today tech news"',
      content: JSON.stringify({ query: "today tech news", results: [] }),
    });
    const requestApproval = vi.fn();
    const recorded: Array<{ name: string; source: string; status: string }> = [];

    const outcome = await runAgentTurn({
      sessionId: "sess-web",
      providerId: "prov-1",
      history: [{ role: "user", content: "What's the news today?" }],
      externalTools: WEB_TOOL_DEFINITIONS,
      executeExternalTool,
      requestApproval,
      onToolResult: (_msg, tc) => {
        recorded.push({ name: tc.name, source: tc.source, status: tc.status });
      },
    });

    expect(outcome.status).toBe("completed");
    expect(seenSystems[0]).toMatch(/Current local date: \d{4}-\d{2}-\d{2}/);
    expect(requestApproval).not.toHaveBeenCalled();
    expect(executeExternalTool).toHaveBeenCalledTimes(1);
    expect(executeExternalTool).toHaveBeenCalledWith("web_search", {
      query: "today tech news",
    });
    expect(recorded).toEqual([
      { name: "web_search", source: "web", status: "applied" },
      { name: "web_fetch", source: "web", status: "disabled" },
    ]);
  });
});
