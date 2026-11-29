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
