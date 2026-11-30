export type ApprovalPolicy = "ask" | "always_allow" | "disabled";

export interface ToolApprovalRecord {
  tool_id: string;
  policy: ApprovalPolicy;
  updated_at: number;
}

export type DiffChangeKind = "create" | "edit" | "move" | "frontmatter" | "delete";

export interface FileDiffPreview {
  rel_path: string;
  previous_rel_path: string | null;
  kind: DiffChangeKind;
  unified_diff: string;
  additions: number;
  deletions: number;
}

export interface VaultToolResult {
  tool_name: string;
  mutating: boolean;
  preview_only: boolean;
  applied: boolean;
  summary: string;
  data: unknown;
  diffs: FileDiffPreview[];
  snapshot_id: string | null;
  affected_paths: string[];
}

export interface VaultToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  mutating: boolean;
  default_policy: ApprovalPolicy;
}

export type InlineAiAcceptMode = "replace" | "insert_below";

export type InlineAiPresetId =
  | "write_draft"
  | "continue"
  | "rewrite"
  | "summarize"
  | "translate"
  | "explain_or_code";

export interface InlineAiPreset {
  id: InlineAiPresetId;
  label: string;
  description: string;
  instruction: string;
}

export interface ParsedDiffLine {
  type: "context" | "add" | "del";
  text: string;
  oldLineNumber: number | null;
  newLineNumber: number | null;
}

export interface ParsedDiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: ParsedDiffLine[];
}

export interface ParsedUnifiedDiff {
  oldFileName: string;
  newFileName: string;
  hunks: ParsedDiffHunk[];
  additions: number;
  deletions: number;
}

export type ToolSource = "vault" | "app" | "web" | "mcp";

export interface ToolDefinition {
  name: string;
  originalName?: string;
  description: string;
  parameters: Record<string, unknown>;
  mutating?: boolean;
  default_policy?: ApprovalPolicy;
  source?: ToolSource;
  requireAlwaysConfirm?: boolean;
  mcpManaged?: boolean;
  serverId?: string;
  serverName?: string;
}

export interface McpResourceItem {
  serverId: string;
  serverName: string;
  uri: string;
  name: string;
  description?: string | null;
  mimeType?: string | null;
}

export interface McpPromptArgument {
  name: string;
  description?: string | null;
  required?: boolean;
}

export interface McpPromptItem {
  serverId: string;
  serverName: string;
  name: string;
  description?: string | null;
  arguments?: McpPromptArgument[];
}

export type ChatContextAttachment =
  | {
      kind: "note";
      id: string;
      relPath: string;
      title: string;
      icon?: string | null;
    }
  | {
      kind: "folder";
      id: string;
      relPath: string;
      name: string;
    }
  | {
      kind: "mcp_resource";
      id: string;
      serverId: string;
      serverName: string;
      uri: string;
      name: string;
      mimeType?: string | null;
    };

export type ToolInvocationStatus =
  | "running"
  | "awaiting_approval"
  | "applying"
  | "applied"
  | "rejected"
  | "reverted"
  | "disabled"
  | "error"
  | "aborted";

export interface ToolInvocationRecord {
  id: string;
  name: string;
  source: ToolSource;
  requireAlwaysConfirm?: boolean;
  args: Record<string, unknown>;
  rawArguments: string;
  mutating: boolean;
  status: ToolInvocationStatus;
  summary?: string;
  diffs?: FileDiffPreview[];
  affectedPaths?: string[];
  snapshotId?: string | null;
  reverted?: boolean;
  resultText?: string;
  isError?: boolean;
  alwaysAllowed?: boolean;
  errorMessage?: string;
}

export interface AgentChatMessage {
  id: string;
  sessionId: string;
  seq: number;
  role: "user" | "assistant" | "tool" | "system";
  text: string;
  llmContent?: string;
  reasoning?: string;
  toolCalls?: ToolInvocationRecord[];
  toolCallId?: string | null;
  toolName?: string | null;
  isError?: boolean;
  attachments?: ChatContextAttachment[];
  includeCurrentNote?: boolean;
  currentNotePath?: string | null;
  notice?: string | null;
  createdAt: number;
}

export type InNoteAiMode = "edit" | "discuss";

export type InNoteEditScope = "selection" | "paragraph" | "cursor" | "whole_note";

export type InNoteDiffHunkStatus = "pending" | "accepted" | "rejected";

export interface InNoteDiffHunk {
  id: string;
  kind: "inline" | "slice" | "block";
  pmFrom: number;
  pmTo: number;
  deletedText: string;
  insertedText: string;
  status: InNoteDiffHunkStatus;
}

export interface IndexedNoteBlock {
  id: string;
  index: number;
  from: number;
  to: number;
  nodeType: string;
  text: string;
  snippet: string;
}

export interface InNoteChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  reasoning?: string;
  isNotice?: boolean;
  createdAt: number;
}
