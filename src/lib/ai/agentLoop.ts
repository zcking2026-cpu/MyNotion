import * as tauriApi from "../tauri";
import type {
  LlmChatRequest,
  LlmMessage,
  LlmStreamEvent,
  LlmToolCall,
  LlmToolDefinition,
} from "../tauri";
import { ALWAYS_CONFIRM_TOOL_NAMES } from "./appTools";
import { formatCurrentDateContext } from "./webTools";
import type {
  AgentChatMessage,
  ApprovalPolicy,
  FileDiffPreview,
  ToolDefinition,
  ToolInvocationRecord,
  ToolSource,
  VaultToolDefinition,
  VaultToolResult,
} from "./types";

export const MAX_AGENT_TOOL_STEPS = 15;

export const DEFAULT_AGENT_SYSTEM_PROMPT = `You are MyNotion's AI Workspace Assistant.
You have unified access to the user's entire local Vault, application workspace, and the public web via:
- 11 Vault tools: read/search/extract notes and tasks (auto-executed), create/edit/move/rename/frontmatter-update/create folders (previewed with user approval), and delete_note (moves to OS Trash and always requires explicit per-call confirmation).
- 7 App Control tools: inspect live workspace state (app_get_workspace_state), open notes or Table/Kanban folder views (app_open_note, app_open_folder_view), star/unstar favorites (app_toggle_favorite), adjust UI preferences (app_set_ui_preferences), open modals (app_open_modal), and navigate history (app_navigate).
- 2 Web Access tools: search the public web (web_search) and fetch readable text from public http(s) URLs (web_fetch) — both read-only and auto-executed.
- Any connected MCP server tools.

Guidelines:
- Inspect workspace state and search or read relevant notes before proposing edits so changes are grounded in exact content.
- When asked for real-time news, live facts, current events, up-to-date documentation, or external web pages, use web_search (and web_fetch to read full page details when needed) and cite source URLs clearly.
- Cite referenced notes with clickable wikilinks such as [[folder/note.md]] or [[note.md]].
- When organizing notes, plan logically (for example, call create_folder before move_or_rename_note and update frontmatter consistently).
- Keep edits minimal, accurate, and faithful to the user's Markdown formatting and YAML frontmatter.
- Explain clearly why a note should be deleted before invoking delete_note; never assume deletion will be auto-approved.
- Note that navigation and modal actions (app_open_note, app_open_folder_view, app_open_modal, app_navigate) validate immediately and open once the turn completes so tool previews remain visible.
- If a tool call is rejected or disabled, acknowledge the constraint and continue helpfully without retrying the rejected action unless asked.`;

export function buildAgentSystemPrompt(
  basePrompt: string = DEFAULT_AGENT_SYSTEM_PROMPT,
  now: Date = new Date(),
): string {
  if (/Current local date:/i.test(basePrompt)) {
    return basePrompt;
  }
  return `Current local date: ${formatCurrentDateContext(now)}\n\n${basePrompt}`;
}

export type ApprovalDecision =
  | { action: "approve" }
  | { action: "always_allow" }
  | { action: "reject"; reason?: string }
  | { action: "abort" };

export interface PendingApprovalRequest {
  toolCallId: string;
  toolName: string;
  source: ToolSource;
  requireAlwaysConfirm?: boolean;
  args: Record<string, unknown>;
  rawArguments: string;
  summary: string;
  diffs: FileDiffPreview[];
  affectedPaths: string[];
}

export type ExternalToolExecutionOutput =
  | string
  | {
      content?: string;
      text?: string;
      isError?: boolean;
      is_error?: boolean;
      summary?: string;
      data?: unknown;
    };

export interface AgentLoopDeps {
  listVaultToolDefinitions?: () => Promise<VaultToolDefinition[]>;
  executeVaultTool?: (
    name: string,
    args: Record<string, unknown>,
    previewOnly?: boolean,
  ) => Promise<VaultToolResult>;
  getToolApprovalPolicy?: (toolId: string) => Promise<ApprovalPolicy>;
  setToolApprovalPolicy?: (toolId: string, policy: ApprovalPolicy) => Promise<void>;
  llmStreamChat?: (
    request: LlmChatRequest,
    onEvent: (event: LlmStreamEvent) => void,
  ) => Promise<string>;
  llmAbortStream?: (streamId: string) => Promise<boolean>;
  mcpCallTool?: (
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<tauriApi.McpToolCallResult>;
}

export interface AgentTurnParams {
  sessionId: string;
  providerId: string;
  systemPrompt?: string;
  history: LlmMessage[];
  signal?: AbortSignal;
  maxToolSteps?: number;
  externalTools?: ToolDefinition[];
  executeExternalTool?: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<ExternalToolExecutionOutput>;
  requestApproval: (req: PendingApprovalRequest) => Promise<ApprovalDecision>;
  onApprovalPolicyChanged?: (toolName: string, policy: ApprovalPolicy) => void;
  onAssistantMessageStart?: (msg: AgentChatMessage) => void | Promise<void>;
  onAssistantMessageUpdate?: (msg: AgentChatMessage) => void | Promise<void>;
  onAssistantMessageComplete?: (msg: AgentChatMessage) => void | Promise<void>;
  onToolResult?: (
    msg: AgentChatMessage,
    toolCall: ToolInvocationRecord,
  ) => void | Promise<void>;
  onStatusChange?: (
    status: "streaming" | "executing_tool" | "awaiting_approval" | "idle",
  ) => void;
  prepareAffectedPathsBeforeTool?: (
    paths: string[],
    isMutating: boolean,
  ) => Promise<{ ok: boolean; error?: string }>;
  syncAfterMutation?: (info: {
    toolName: string;
    args: Record<string, unknown>;
    result: VaultToolResult;
  }) => Promise<void>;
  deps?: AgentLoopDeps;
}

export interface AgentTurnResult {
  status: "completed" | "aborted" | "step_cap" | "error";
  toolTurns: number;
  notice?: string;
  error?: string;
  messages: LlmMessage[];
}

let agentSeq = 0;

function nextId(prefix: string): string {
  agentSeq += 1;
  return `${prefix}-${Date.now()}-${agentSeq}`;
}

function parseJsonArgs(raw: string): {
  ok: true;
  args: Record<string, unknown>;
} | {
  ok: false;
  error: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, args: {} };
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ok: true, args: parsed as Record<string, unknown> };
    }
    return {
      ok: false,
      error: "Tool arguments must decode to a JSON object.",
    };
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON arguments: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function extractCandidatePathsFromTool(
  toolName: string,
  args: Record<string, unknown>,
  result?: Pick<VaultToolResult, "affected_paths" | "diffs"> | null,
): string[] {
  const paths = new Set<string>();
  const add = (val: unknown) => {
    if (typeof val === "string") {
      const clean = val.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").trim();
      if (clean) {
        paths.add(clean);
      }
    }
  };

  add(args.rel_path);
  add(args.folder_rel);
  add(args.from_rel);
  add(args.to_rel);
  add(args.target_rel_path);

  if (result) {
    for (const p of result.affected_paths ?? []) {
      add(p);
    }
    for (const diff of result.diffs ?? []) {
      add(diff.rel_path);
      add(diff.previous_rel_path);
    }
  }

  if (toolName === "read_note") {
    add(args.rel_path);
  }

  return Array.from(paths);
}

function serializeVaultToolOutput(result: VaultToolResult): string {
  return JSON.stringify({
    tool: result.tool_name,
    applied: result.applied,
    summary: result.summary,
    affected_paths: result.affected_paths,
    data: result.data,
  });
}

function normalizeExternalOutput(output: ExternalToolExecutionOutput): {
  content: string;
  isError: boolean;
  summary: string;
} {
  if (typeof output === "string") {
    return {
      content: output,
      isError: false,
      summary: output.slice(0, 140) || "External tool completed",
    };
  }
  const isError = Boolean(output.isError ?? output.is_error);
  const content =
    typeof output.content === "string"
      ? output.content
      : typeof output.text === "string"
        ? output.text
        : JSON.stringify(output.data ?? output);
  const summary =
    typeof output.summary === "string" && output.summary.trim()
      ? output.summary
      : content.slice(0, 140) || "External tool completed";
  return { content, isError, summary };
}

function resolveToolMetadata(
  name: string,
  vaultToolMap: Map<string, VaultToolDefinition>,
  externalToolMap: Map<string, ToolDefinition>,
): {
  source: ToolSource;
  mutating: boolean;
  requireAlwaysConfirm: boolean;
} {
  const vaultDef = vaultToolMap.get(name);
  if (vaultDef) {
    return {
      source: "vault",
      mutating: Boolean(vaultDef.mutating),
      requireAlwaysConfirm: ALWAYS_CONFIRM_TOOL_NAMES.has(name),
    };
  }
  const extDef = externalToolMap.get(name);
  if (extDef) {
    return {
      source: extDef.source ?? "mcp",
      mutating: Boolean(extDef.mutating ?? true),
      requireAlwaysConfirm: Boolean(
        extDef.requireAlwaysConfirm || ALWAYS_CONFIRM_TOOL_NAMES.has(name),
      ),
    };
  }
  return {
    source: "mcp",
    mutating: true,
    requireAlwaysConfirm: ALWAYS_CONFIRM_TOOL_NAMES.has(name),
  };
}

/**
 * Reconstruct a valid OpenAI/Anthropic `LlmMessage[]` history from persisted `AgentChatMessage[]`.
 * Ensures every `assistant` tool call has matching `tool` result messages before subsequent turns.
 */
export function buildLlmHistoryFromMessages(
  messages: AgentChatMessage[],
): LlmMessage[] {
  const out: LlmMessage[] = [];
  const toolResultIds = new Set<string>();

  for (const m of messages) {
    if (m.role === "tool" && m.toolCallId) {
      toolResultIds.add(m.toolCallId);
    }
  }

  const emittedToolIds = new Set<string>();
  const allowedToolIds = new Set<string>();

  for (const m of messages) {
    if (m.role === "user") {
      out.push({
        role: "user",
        content: m.llmContent ?? m.text,
      });
      continue;
    }

    if (m.role === "system") {
      out.push({
        role: "system",
        content: m.text,
      });
      continue;
    }

    if (m.role === "assistant") {
      const completedCalls = (m.toolCalls ?? []).filter(
        (tc) =>
          tc.status !== "aborted" &&
          tc.status !== "running" &&
          tc.status !== "awaiting_approval" &&
          (toolResultIds.has(tc.id) || tc.resultText !== undefined),
      );

      if (completedCalls.length > 0) {
        const llmCalls: LlmToolCall[] = completedCalls.map((tc) => {
          allowedToolIds.add(tc.id);
          return {
            id: tc.id,
            name: tc.name,
            arguments: tc.rawArguments || JSON.stringify(tc.args ?? {}),
          };
        });
        out.push({
          role: "assistant",
          content: m.text,
          tool_calls: llmCalls,
        });

        // If `role: "tool"` rows were not separately stored, synthesize them directly from toolCalls
        for (const tc of completedCalls) {
          if (!toolResultIds.has(tc.id) && tc.resultText !== undefined) {
            emittedToolIds.add(tc.id);
            out.push({
              role: "tool",
              tool_call_id: tc.id,
              name: tc.name,
              content: tc.resultText,
              is_error: Boolean(tc.isError),
            });
          }
        }
      } else if (m.text.trim().length > 0) {
        out.push({
          role: "assistant",
          content: m.text,
        });
      }
      continue;
    }

    if (m.role === "tool" && m.toolCallId) {
      if (allowedToolIds.has(m.toolCallId) && !emittedToolIds.has(m.toolCallId)) {
        emittedToolIds.add(m.toolCallId);
        out.push({
          role: "tool",
          tool_call_id: m.toolCallId,
          name: m.toolName ?? null,
          content: m.text,
          is_error: Boolean(m.isError),
        });
      }
    }
  }

  return out;
}

interface StreamTurnOutcome {
  aborted: boolean;
  error?: string;
  text: string;
  reasoning: string;
  toolCalls: LlmToolCall[];
}

async function streamSingleLlmTurn(options: {
  request: LlmChatRequest;
  signal?: AbortSignal;
  llmStreamChat: (
    req: LlmChatRequest,
    onEvent: (event: LlmStreamEvent) => void,
  ) => Promise<string>;
  llmAbortStream: (streamId: string) => Promise<boolean>;
  onDelta: (snapshot: {
    text: string;
    reasoning: string;
    toolCalls: LlmToolCall[];
  }) => void;
}): Promise<StreamTurnOutcome> {
  const { request, signal, llmStreamChat, llmAbortStream, onDelta } = options;
  const streamId = request.stream_id ?? nextId("agent-stream");

  if (signal?.aborted) {
    return { aborted: true, text: "", reasoning: "", toolCalls: [] };
  }

  return new Promise<StreamTurnOutcome>((resolve) => {
    let settled = false;
    let resolvedStreamId = streamId;
    let text = "";
    let reasoning = "";
    const toolOrder: string[] = [];
    const toolMap = new Map<string, { id: string; name: string; arguments: string }>();

    const currentToolCalls = (): LlmToolCall[] =>
      toolOrder
        .map((id) => toolMap.get(id))
        .filter((item): item is LlmToolCall => Boolean(item));

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (outcome: StreamTurnOutcome) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const onAbort = () => {
      const sid = resolvedStreamId ?? streamId;
      if (sid) {
        void llmAbortStream(sid).catch(() => false);
      }
      finish({
        aborted: true,
        text,
        reasoning,
        toolCalls: currentToolCalls(),
      });
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const handleEvent = (event: LlmStreamEvent) => {
      if (settled || signal?.aborted) {
        return;
      }
      switch (event.type) {
        case "text_delta": {
          text += event.text;
          onDelta({ text, reasoning, toolCalls: currentToolCalls() });
          break;
        }
        case "reasoning_delta": {
          reasoning += event.text;
          onDelta({ text, reasoning, toolCalls: currentToolCalls() });
          break;
        }
        case "tool_call_start": {
          if (!toolMap.has(event.id)) {
            toolOrder.push(event.id);
          }
          toolMap.set(event.id, {
            id: event.id,
            name: event.name,
            arguments: "",
          });
          onDelta({ text, reasoning, toolCalls: currentToolCalls() });
          break;
        }
        case "tool_call_args_delta": {
          const entry = toolMap.get(event.id);
          if (entry) {
            entry.arguments += event.args_delta;
          } else {
            toolOrder.push(event.id);
            toolMap.set(event.id, {
              id: event.id,
              name: "",
              arguments: event.args_delta,
            });
          }
          onDelta({ text, reasoning, toolCalls: currentToolCalls() });
          break;
        }
        case "tool_call_end": {
          break;
        }
        case "done": {
          finish({
            aborted: event.stop_reason === "aborted",
            text,
            reasoning,
            toolCalls: currentToolCalls(),
          });
          break;
        }
        case "error": {
          finish({
            aborted: false,
            error: event.message,
            text,
            reasoning,
            toolCalls: currentToolCalls(),
          });
          break;
        }
        default:
          break;
      }
    };

    void llmStreamChat({ ...request, stream_id: streamId }, handleEvent)
      .then((returnedId) => {
        if (returnedId) {
          resolvedStreamId = returnedId;
        }
        if (signal?.aborted && !settled) {
          void llmAbortStream(resolvedStreamId).catch(() => false);
          finish({
            aborted: true,
            text,
            reasoning,
            toolCalls: currentToolCalls(),
          });
        }
      })
      .catch((err) => {
        finish({
          aborted: Boolean(signal?.aborted),
          error: err instanceof Error ? err.message : String(err),
          text,
          reasoning,
          toolCalls: currentToolCalls(),
        });
      });
  });
}

async function waitForApprovalWithAbort(
  requestApproval: (req: PendingApprovalRequest) => Promise<ApprovalDecision>,
  req: PendingApprovalRequest,
  signal?: AbortSignal,
): Promise<ApprovalDecision> {
  if (signal?.aborted) {
    return { action: "abort" };
  }
  return new Promise<ApprovalDecision>((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve({ action: "abort" });
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    void requestApproval(req)
      .then((decision) => {
        if (settled) {
          return;
        }
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve(decision);
      })
      .catch(() => {
        if (settled) {
          return;
        }
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve({ action: "reject", reason: "Approval prompt failed." });
      });
  });
}

async function executeToolInvocation(options: {
  rec: ToolInvocationRecord;
  args: Record<string, unknown>;
  vaultDef: VaultToolDefinition | undefined;
  extDef?: ToolDefinition;
  executeVaultToolFn: (
    name: string,
    args: Record<string, unknown>,
    previewOnly?: boolean,
  ) => Promise<VaultToolResult>;
  executeExternalTool?: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<ExternalToolExecutionOutput>;
  mcpCallToolFn?: (
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<tauriApi.McpToolCallResult>;
  prepareAffectedPathsBeforeTool?: (
    paths: string[],
    isMutating: boolean,
  ) => Promise<{ ok: boolean; error?: string }>;
  syncAfterMutation?: (info: {
    toolName: string;
    args: Record<string, unknown>;
    result: VaultToolResult;
  }) => Promise<void>;
  candidatePaths: string[];
  fallbackDiffs?: FileDiffPreview[];
  blockedMessage: string;
}): Promise<void> {
  const {
    rec,
    args,
    vaultDef,
    extDef,
    executeVaultToolFn,
    executeExternalTool,
    mcpCallToolFn,
    prepareAffectedPathsBeforeTool,
    syncAfterMutation,
    candidatePaths,
    fallbackDiffs,
    blockedMessage,
  } = options;

  try {
    if (vaultDef) {
      let effectivePaths = candidatePaths;
      let resolvedDiffs = fallbackDiffs;

      if (
        rec.name === "move_or_rename_note" &&
        (!fallbackDiffs || fallbackDiffs.length === 0)
      ) {
        if (prepareAffectedPathsBeforeTool && effectivePaths.length > 0) {
          const prePrep = await prepareAffectedPathsBeforeTool(
            effectivePaths,
            true,
          );
          if (!prePrep.ok) {
            throw new Error(prePrep.error ?? blockedMessage);
          }
        }
        const preview = await executeVaultToolFn(rec.name, args, true);
        effectivePaths = extractCandidatePathsFromTool(rec.name, args, preview);
        resolvedDiffs = preview.diffs;
      }

      if (prepareAffectedPathsBeforeTool && effectivePaths.length > 0) {
        const prep = await prepareAffectedPathsBeforeTool(
          effectivePaths,
          vaultDef.mutating,
        );
        if (!prep.ok) {
          throw new Error(prep.error ?? blockedMessage);
        }
      }
      const res = await executeVaultToolFn(rec.name, args, false);
      rec.status = "applied";
      rec.isError = false;
      rec.summary = res.summary;
      rec.diffs =
        res.diffs.length > 0 ? res.diffs : (resolvedDiffs ?? res.diffs);
      rec.affectedPaths = res.affected_paths;
      rec.snapshotId = res.snapshot_id;
      rec.resultText = serializeVaultToolOutput(res);
      if (res.mutating && res.applied && syncAfterMutation) {
        await syncAfterMutation({ toolName: rec.name, args, result: res });
      }
      return;
    }

    // Prefer direct MCP tool dispatch via the captured (serverId, originalName)
    // whenever the tool definition is MCP-backed (explicit serverId + originalName),
    // or when no custom external executor was provided.
    const parsedMcp = rec.name.match(/^mcp__(.+?)__(.+)$/);
    const hasExactMcpTarget = Boolean(extDef?.serverId && extDef?.originalName);
    const shouldUseDirectMcp =
      Boolean(mcpCallToolFn) &&
      (hasExactMcpTarget
        ? Boolean(extDef?.mcpManaged || !executeExternalTool)
        : Boolean(parsedMcp && !executeExternalTool));

    if (shouldUseDirectMcp && mcpCallToolFn) {
      const serverId = extDef?.serverId ?? parsedMcp![1];
      const toolName = extDef?.originalName ?? parsedMcp![2];
      const mcpRes = await mcpCallToolFn(serverId, toolName, args);
      const textContent =
        mcpRes.text ||
        (mcpRes.structured_content !== undefined
          ? JSON.stringify(mcpRes.structured_content)
          : JSON.stringify(mcpRes.content));
      rec.status = mcpRes.is_error ? "error" : "applied";
      rec.isError = mcpRes.is_error;
      rec.summary = mcpRes.is_error
        ? `MCP error: ${textContent.slice(0, 120) || toolName}`
        : textContent.slice(0, 140) || `Executed ${toolName}`;
      rec.resultText = textContent;
      if (mcpRes.is_error) {
        rec.errorMessage = textContent;
      }
      return;
    }

    if (executeExternalTool) {
      const extOut = normalizeExternalOutput(
        await executeExternalTool(rec.name, args),
      );
      rec.status = extOut.isError ? "error" : "applied";
      rec.isError = extOut.isError;
      rec.summary = extOut.summary;
      rec.resultText = extOut.content;
      if (extOut.isError) {
        rec.errorMessage = extOut.content;
      }
      return;
    }

    throw new Error(
      `No external tool executor configured for '${rec.name}'.`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    rec.status = "error";
    rec.isError = true;
    rec.errorMessage = msg;
    rec.resultText = JSON.stringify({ error: msg });
  }
}

/**
 * Execute a multi-step AI agent loop with read-only auto-execution, mutating/MCP approval pausing,
 * per-vault policy enforcement, a strict 15-step tool turn cap, and instant AbortController support.
 */
export async function runAgentTurn(params: AgentTurnParams): Promise<AgentTurnResult> {
  const {
    sessionId,
    providerId,
    systemPrompt,
    history,
    signal,
    maxToolSteps = MAX_AGENT_TOOL_STEPS,
    externalTools = [],
    executeExternalTool,
    requestApproval,
    onApprovalPolicyChanged,
    onAssistantMessageStart,
    onAssistantMessageUpdate,
    onAssistantMessageComplete,
    onToolResult,
    onStatusChange,
    prepareAffectedPathsBeforeTool,
    syncAfterMutation,
    deps,
  } = params;

  const effectiveSystemPrompt =
    systemPrompt !== undefined
      ? systemPrompt
      : buildAgentSystemPrompt(DEFAULT_AGENT_SYSTEM_PROMPT);

  const listVaultToolsFn =
    deps?.listVaultToolDefinitions ?? tauriApi.listVaultToolDefinitions;
  const executeVaultToolFn = deps?.executeVaultTool ?? tauriApi.executeVaultTool;
  const getPolicyFn =
    deps?.getToolApprovalPolicy ?? tauriApi.getToolApprovalPolicy;
  const setPolicyFn =
    deps?.setToolApprovalPolicy ?? tauriApi.setToolApprovalPolicy;
  const streamChatFn = deps?.llmStreamChat ?? tauriApi.llmStreamChat;
  const abortStreamFn = deps?.llmAbortStream ?? tauriApi.llmAbortStream;
  const mcpCallToolFn = deps?.mcpCallTool ?? tauriApi.mcpCallTool;

  const vaultTools = await listVaultToolsFn();
  const vaultToolMap = new Map<string, VaultToolDefinition>();
  for (const tool of vaultTools) {
    vaultToolMap.set(tool.name, tool);
  }

  const externalToolMap = new Map<string, ToolDefinition>();
  for (const tool of externalTools) {
    if (!vaultToolMap.has(tool.name)) {
      externalToolMap.set(tool.name, {
        ...tool,
        source: tool.source ?? "mcp",
      });
    }
  }

  const combinedLlmTools: LlmToolDefinition[] = [
    ...vaultTools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    })),
    ...Array.from(externalToolMap.values()).map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    })),
  ];

  const workingHistory: LlmMessage[] = [...history];
  let toolTurns = 0;

  try {
    while (true) {
      if (signal?.aborted) {
        onStatusChange?.("idle");
        return {
          status: "aborted",
          toolTurns,
          notice: "Stopped by user.",
          messages: workingHistory,
        };
      }

      onStatusChange?.("streaming");
      const assistantMsg: AgentChatMessage = {
        id: nextId("msg-ai"),
        sessionId,
        seq: 0,
        role: "assistant",
        text: "",
        reasoning: "",
        toolCalls: [],
        createdAt: Date.now(),
      };
      await onAssistantMessageStart?.({ ...assistantMsg });

      const streamOutcome = await streamSingleLlmTurn({
        request: {
          provider_id: providerId,
          stream_id: nextId("agent-stream"),
          system: effectiveSystemPrompt,
          messages: [...workingHistory],
          tools: combinedLlmTools,
        },
        signal,
        llmStreamChat: streamChatFn,
        llmAbortStream: abortStreamFn,
        onDelta: ({ text, reasoning, toolCalls }) => {
          assistantMsg.text = text;
          assistantMsg.reasoning = reasoning;
          assistantMsg.toolCalls = toolCalls.map((tc) => {
            const parsed = parseJsonArgs(tc.arguments);
            const meta = resolveToolMetadata(
              tc.name,
              vaultToolMap,
              externalToolMap,
            );
            return {
              id: tc.id,
              name: tc.name,
              source: meta.source,
              requireAlwaysConfirm: meta.requireAlwaysConfirm,
              args: parsed.ok ? parsed.args : {},
              rawArguments: tc.arguments,
              mutating: meta.mutating,
              status: "running",
            };
          });
          void onAssistantMessageUpdate?.({
            ...assistantMsg,
            toolCalls: assistantMsg.toolCalls?.map((t) => ({ ...t })),
          });
        },
      });

      assistantMsg.text = streamOutcome.text;
      assistantMsg.reasoning = streamOutcome.reasoning;

      if (streamOutcome.aborted) {
        assistantMsg.notice = "Stopped by user.";
        assistantMsg.toolCalls = (assistantMsg.toolCalls ?? []).map((tc) => ({
          ...tc,
          status: "aborted",
        }));
        await onAssistantMessageComplete?.({
          ...assistantMsg,
          toolCalls: assistantMsg.toolCalls.map((t) => ({ ...t })),
        });
        onStatusChange?.("idle");
        return {
          status: "aborted",
          toolTurns,
          notice: assistantMsg.notice,
          messages: workingHistory,
        };
      }

      if (streamOutcome.error) {
        assistantMsg.notice = streamOutcome.error;
        assistantMsg.isError = true;
        assistantMsg.toolCalls = [];
        await onAssistantMessageComplete?.({ ...assistantMsg });
        onStatusChange?.("idle");
        return {
          status: "error",
          toolTurns,
          error: streamOutcome.error,
          notice: streamOutcome.error,
          messages: workingHistory,
        };
      }

      const rawCalls = streamOutcome.toolCalls;
      if (rawCalls.length === 0) {
        assistantMsg.toolCalls = [];
        await onAssistantMessageComplete?.({ ...assistantMsg });
        workingHistory.push({
          role: "assistant",
          content: assistantMsg.text,
        });
        onStatusChange?.("idle");
        return {
          status: "completed",
          toolTurns,
          messages: workingHistory,
        };
      }

      if (toolTurns >= maxToolSteps) {
        const notice = `Stopped after reaching the ${maxToolSteps}-step tool turn limit for this prompt. Send a follow-up message if you want to continue.`;
        assistantMsg.notice = notice;
        assistantMsg.toolCalls = rawCalls.map((tc) => {
          const parsed = parseJsonArgs(tc.arguments);
          const meta = resolveToolMetadata(
            tc.name,
            vaultToolMap,
            externalToolMap,
          );
          return {
            id: tc.id,
            name: tc.name,
            source: meta.source,
            requireAlwaysConfirm: meta.requireAlwaysConfirm,
            args: parsed.ok ? parsed.args : {},
            rawArguments: tc.arguments,
            mutating: meta.mutating,
            status: "error",
            isError: true,
            errorMessage: `Skipped: ${maxToolSteps}-step limit reached.`,
          };
        });
        await onAssistantMessageComplete?.({
          ...assistantMsg,
          toolCalls: assistantMsg.toolCalls.map((t) => ({ ...t })),
        });
        onStatusChange?.("idle");
        return {
          status: "step_cap",
          toolTurns,
          notice,
          messages: workingHistory,
        };
      }

      toolTurns += 1;

      const records: ToolInvocationRecord[] = rawCalls.map((tc) => {
        const parsed = parseJsonArgs(tc.arguments);
        const meta = resolveToolMetadata(
          tc.name,
          vaultToolMap,
          externalToolMap,
        );
        return {
          id: tc.id,
          name: tc.name,
          source: meta.source,
          requireAlwaysConfirm: meta.requireAlwaysConfirm,
          args: parsed.ok ? parsed.args : {},
          rawArguments: tc.arguments,
          mutating: meta.mutating,
          status: "running",
        };
      });
      assistantMsg.toolCalls = records;
      await onAssistantMessageUpdate?.({
        ...assistantMsg,
        toolCalls: records.map((t) => ({ ...t })),
      });

      const toolMessagesForTurn: LlmMessage[] = [];
      let abortedDuringTools = false;

      for (let i = 0; i < rawCalls.length; i += 1) {
        const rawCall = rawCalls[i];
        const rec = records[i];

        if (signal?.aborted) {
          rec.status = "aborted";
          rec.isError = true;
          abortedDuringTools = true;
          break;
        }

        const parsedArgs = parseJsonArgs(rawCall.arguments);
        if (!parsedArgs.ok) {
          rec.status = "error";
          rec.isError = true;
          rec.errorMessage = parsedArgs.error;
          rec.resultText = JSON.stringify({ error: parsedArgs.error });
          toolMessagesForTurn.push({
            role: "tool",
            tool_call_id: rec.id,
            name: rec.name,
            content: rec.resultText,
            is_error: true,
          });
          await onAssistantMessageUpdate?.({
            ...assistantMsg,
            toolCalls: records.map((t) => ({ ...t })),
          });
          continue;
        }

        const vaultDef = vaultToolMap.get(rec.name);
        const extDef = externalToolMap.get(rec.name);
        if (!vaultDef && !extDef) {
          const errText = `Unknown tool '${rec.name}'.`;
          rec.status = "error";
          rec.isError = true;
          rec.errorMessage = errText;
          rec.resultText = JSON.stringify({ error: errText });
          toolMessagesForTurn.push({
            role: "tool",
            tool_call_id: rec.id,
            name: rec.name,
            content: rec.resultText,
            is_error: true,
          });
          await onAssistantMessageUpdate?.({
            ...assistantMsg,
            toolCalls: records.map((t) => ({ ...t })),
          });
          continue;
        }

        const fallbackPolicy: ApprovalPolicy =
          vaultDef?.default_policy ?? extDef?.default_policy ?? "ask";
        let policy: ApprovalPolicy = fallbackPolicy;
        if (
          (extDef?.source === "app" || extDef?.source === "web") &&
          extDef.default_policy === "always_allow"
        ) {
          try {
            const stored = await getPolicyFn(rec.name);
            policy = stored === "disabled" ? "disabled" : "always_allow";
          } catch {
            policy = "always_allow";
          }
        } else {
          try {
            policy = await getPolicyFn(rec.name);
          } catch {
            policy = fallbackPolicy;
          }
        }

        const requireAlwaysConfirm = Boolean(
          extDef?.requireAlwaysConfirm || ALWAYS_CONFIRM_TOOL_NAMES.has(rec.name),
        );
        rec.requireAlwaysConfirm = requireAlwaysConfirm;

        if (
          policy !== "disabled" &&
          requireAlwaysConfirm &&
          policy === "always_allow"
        ) {
          policy = "ask";
        }

        if (policy === "disabled") {
          const disabledMsg = `Tool '${rec.name}' is disabled in this Vault.`;
          rec.status = "disabled";
          rec.isError = true;
          rec.errorMessage = disabledMsg;
          rec.summary = disabledMsg;
          rec.resultText = JSON.stringify({ disabled: true, error: disabledMsg });
          toolMessagesForTurn.push({
            role: "tool",
            tool_call_id: rec.id,
            name: rec.name,
            content: rec.resultText,
            is_error: true,
          });
          await onAssistantMessageUpdate?.({
            ...assistantMsg,
            toolCalls: records.map((t) => ({ ...t })),
          });
          continue;
        }

        const args = parsedArgs.args;

        if (policy === "always_allow") {
          onStatusChange?.("executing_tool");
          await executeToolInvocation({
            rec,
            args,
            vaultDef,
            extDef,
            executeVaultToolFn,
            executeExternalTool,
            mcpCallToolFn,
            prepareAffectedPathsBeforeTool,
            syncAfterMutation,
            candidatePaths: extractCandidatePathsFromTool(rec.name, args),
            blockedMessage: "Open tab conflict blocked tool execution.",
          });

          toolMessagesForTurn.push({
            role: "tool",
            tool_call_id: rec.id,
            name: rec.name,
            content: rec.resultText ?? "",
            is_error: Boolean(rec.isError),
          });
          await onAssistantMessageUpdate?.({
            ...assistantMsg,
            toolCalls: records.map((t) => ({ ...t })),
          });
          continue;
        }

        // policy === "ask"
        let previewSummary = `Approve ${rec.name}`;
        let previewDiffs: FileDiffPreview[] = [];
        let previewAffectedPaths: string[] = extractCandidatePathsFromTool(
          rec.name,
          args,
        );

        if (vaultDef) {
          try {
            if (prepareAffectedPathsBeforeTool && previewAffectedPaths.length > 0) {
              const prep = await prepareAffectedPathsBeforeTool(
                previewAffectedPaths,
                vaultDef.mutating,
              );
              if (!prep.ok) {
                throw new Error(
                  prep.error ?? "Open tab conflict prevented tool preview.",
                );
              }
            }
            const preview = await executeVaultToolFn(rec.name, args, true);
            const dataObj =
              preview.data && typeof preview.data === "object"
                ? (preview.data as Record<string, unknown>)
                : null;
            if (
              preview.mutating &&
              !preview.applied &&
              preview.diffs.length === 0 &&
              dataObj?.unchanged === true
            ) {
              rec.status = "applied";
              rec.isError = false;
              rec.summary = preview.summary;
              rec.diffs = [];
              rec.affectedPaths = preview.affected_paths;
              rec.resultText = serializeVaultToolOutput(preview);
              toolMessagesForTurn.push({
                role: "tool",
                tool_call_id: rec.id,
                name: rec.name,
                content: rec.resultText,
                is_error: false,
              });
              await onAssistantMessageUpdate?.({
                ...assistantMsg,
                toolCalls: records.map((t) => ({ ...t })),
              });
              continue;
            }
            previewSummary = preview.summary;
            previewDiffs = preview.diffs;
            previewAffectedPaths = extractCandidatePathsFromTool(
              rec.name,
              args,
              preview,
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            rec.status = "error";
            rec.isError = true;
            rec.errorMessage = msg;
            rec.resultText = JSON.stringify({ error: msg });
            toolMessagesForTurn.push({
              role: "tool",
              tool_call_id: rec.id,
              name: rec.name,
              content: rec.resultText,
              is_error: true,
            });
            await onAssistantMessageUpdate?.({
              ...assistantMsg,
              toolCalls: records.map((t) => ({ ...t })),
            });
            continue;
          }
        } else {
          previewSummary = `Run ${rec.name}`;
        }

        rec.status = "awaiting_approval";
        rec.summary = previewSummary;
        rec.diffs = previewDiffs;
        rec.affectedPaths = previewAffectedPaths;
        await onAssistantMessageUpdate?.({
          ...assistantMsg,
          toolCalls: records.map((t) => ({ ...t })),
        });
        onStatusChange?.("awaiting_approval");

        const decision = await waitForApprovalWithAbort(
          requestApproval,
          {
            toolCallId: rec.id,
            toolName: rec.name,
            source: rec.source,
            requireAlwaysConfirm,
            args,
            rawArguments: rawCall.arguments,
            summary: previewSummary,
            diffs: previewDiffs,
            affectedPaths: previewAffectedPaths,
          },
          signal,
        );

        if (decision.action === "abort" || signal?.aborted) {
          rec.status = "aborted";
          rec.isError = true;
          abortedDuringTools = true;
          break;
        }

        if (decision.action === "reject") {
          const reason =
            decision.reason?.trim() || "User rejected this tool action.";
          rec.status = "rejected";
          rec.isError = true;
          rec.errorMessage = reason;
          rec.resultText = JSON.stringify({
            rejected: true,
            tool: rec.name,
            reason,
          });
          toolMessagesForTurn.push({
            role: "tool",
            tool_call_id: rec.id,
            name: rec.name,
            content: rec.resultText,
            is_error: true,
          });
          await onAssistantMessageUpdate?.({
            ...assistantMsg,
            toolCalls: records.map((t) => ({ ...t })),
          });
          continue;
        }

        // Approved ("approve" or "always_allow")
        if (decision.action === "always_allow" && !requireAlwaysConfirm) {
          await setPolicyFn(rec.name, "always_allow");
          rec.alwaysAllowed = true;
          onApprovalPolicyChanged?.(rec.name, "always_allow");
        }

        rec.status = "applying";
        onStatusChange?.("executing_tool");
        await onAssistantMessageUpdate?.({
          ...assistantMsg,
          toolCalls: records.map((t) => ({ ...t })),
        });

        await executeToolInvocation({
          rec,
          args,
          vaultDef,
          extDef,
          executeVaultToolFn,
          executeExternalTool,
          mcpCallToolFn,
          prepareAffectedPathsBeforeTool,
          syncAfterMutation,
          candidatePaths: previewAffectedPaths,
          fallbackDiffs: previewDiffs,
          blockedMessage: "Open tab conflict prevented applying changes.",
        });

        toolMessagesForTurn.push({
          role: "tool",
          tool_call_id: rec.id,
          name: rec.name,
          content: rec.resultText ?? "",
          is_error: Boolean(rec.isError),
        });
        await onAssistantMessageUpdate?.({
          ...assistantMsg,
          toolCalls: records.map((t) => ({ ...t })),
        });
      }

      if (abortedDuringTools) {
        for (const rec of records) {
          if (rec.status === "running" || rec.status === "awaiting_approval") {
            rec.status = "aborted";
            rec.isError = true;
          }
        }
        assistantMsg.notice = "Stopped by user.";
        await onAssistantMessageComplete?.({
          ...assistantMsg,
          toolCalls: records.map((t) => ({ ...t })),
        });
        for (const rec of records) {
          if (rec.resultText !== undefined) {
            await onToolResult?.(assistantMsg, { ...rec });
          }
        }
        onStatusChange?.("idle");
        return {
          status: "aborted",
          toolTurns,
          notice: assistantMsg.notice,
          messages: workingHistory,
        };
      }

      await onAssistantMessageComplete?.({
        ...assistantMsg,
        toolCalls: records.map((t) => ({ ...t })),
      });
      for (const rec of records) {
        await onToolResult?.(assistantMsg, { ...rec });
      }

      workingHistory.push({
        role: "assistant",
        content: assistantMsg.text,
        tool_calls: rawCalls,
      });
      workingHistory.push(...toolMessagesForTurn);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    onStatusChange?.("idle");
    return {
      status: "error",
      toolTurns,
      error: msg,
      notice: msg,
      messages: workingHistory,
    };
  }
}
