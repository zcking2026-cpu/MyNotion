import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  FileDiff,
  Globe,
  Loader2,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import { parseUnifiedDiff } from "../../lib/ai/diff";
import type { FileDiffPreview, ToolInvocationRecord } from "../../lib/ai/types";
import { normalizeVaultPath, useVaultStore } from "../../stores/vaultStore";

export interface ToolApprovalCardProps {
  toolCall: ToolInvocationRecord;
  isActiveApproval?: boolean;
  onApprove?: () => void;
  onReject?: (reason?: string) => void;
  onAlwaysAllow?: () => void;
  onUndo?: (snapshotId: string) => Promise<void> | void;
}

function renderUnifiedDiffPreview(diff: FileDiffPreview, idx: number) {
  const parsedFiles = parseUnifiedDiff(diff.unified_diff);
  const rawLines = diff.unified_diff ? diff.unified_diff.split(/\r?\n/) : [];

  return (
    <div
      key={`${diff.rel_path}-${idx}`}
      className="overflow-hidden rounded-[10px] border border-[var(--mn-border)] bg-[var(--mn-bg)]"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--mn-border)] bg-[var(--mn-elevated)]/75 px-3 py-1.5 text-[11px]">
        <span className="min-w-0 truncate font-mono font-medium text-[var(--mn-text)]">
          {diff.previous_rel_path
            ? `${diff.previous_rel_path} -> ${diff.rel_path}`
            : diff.rel_path}
        </span>
        <span className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] tabular-nums">
          <span className="text-[#248a3d] dark:text-[#30d158]">
            +{diff.additions}
          </span>
          <span className="text-[#d70015] dark:text-[#ff453a]">
            -{diff.deletions}
          </span>
        </span>
      </div>

      <div className="max-h-56 overflow-auto font-mono text-[11px] leading-relaxed">
        {parsedFiles.length > 0 && parsedFiles.some((f) => f.hunks.length > 0) ? (
          parsedFiles.map((file, fileIdx) =>
            file.hunks.map((hunk, hunkIdx) => (
              <div key={`${fileIdx}-${hunkIdx}`}>
                <div className="border-b border-[var(--mn-border)]/50 bg-[var(--mn-elevated)]/45 px-2.5 py-0.5 text-[10px] text-[var(--mn-muted)]">
                  {hunk.header}
                </div>
                {hunk.lines.map((line, lineIdx) => {
                  const rowCls =
                    line.type === "add"
                      ? "bg-[#248a3d]/10 text-[#1b692e] dark:bg-[#30d158]/14 dark:text-[#8ce99a]"
                      : line.type === "del"
                        ? "bg-[#d70015]/10 text-[#a50010] dark:bg-[#ff453a]/14 dark:text-[#ffa8a8]"
                        : "text-[var(--mn-text-secondary)]";
                  const marker =
                    line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
                  return (
                    <div
                      key={lineIdx}
                      data-diff-line={line.type}
                      className={`whitespace-pre-wrap break-all px-2.5 py-0.5 ${rowCls}`}
                    >
                      <span className="mr-1.5 inline-block select-none opacity-65">
                        {marker}
                      </span>
                      <span>{line.text}</span>
                    </div>
                  );
                })}
              </div>
            )),
          )
        ) : rawLines.length > 0 ? (
          rawLines.map((line, lineIdx) => {
            const isAdd = line.startsWith("+") && !line.startsWith("+++");
            const isDel = line.startsWith("-") && !line.startsWith("---");
            const rowCls = isAdd
              ? "bg-[#248a3d]/10 text-[#1b692e] dark:bg-[#30d158]/14 dark:text-[#8ce99a]"
              : isDel
                ? "bg-[#d70015]/10 text-[#a50010] dark:bg-[#ff453a]/14 dark:text-[#ffa8a8]"
                : "text-[var(--mn-muted)]";
            return (
              <div
                key={lineIdx}
                data-diff-line={isAdd ? "add" : isDel ? "del" : "context"}
                className={`whitespace-pre-wrap break-all px-2.5 py-0.5 ${rowCls}`}
              >
                {line}
              </div>
            );
          })
        ) : (
          <div className="px-2.5 py-2 text-[11px] text-[var(--mn-muted)]">
            No textual line diff available.
          </div>
        )}
      </div>
    </div>
  );
}

function statusBadge(toolCall: ToolInvocationRecord) {
  switch (toolCall.status) {
    case "running":
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-[var(--mn-accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--mn-accent)]">
          <Loader2 className="h-2.5 w-2.5 animate-spin" />
          Running
        </span>
      );
    case "awaiting_approval":
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-[#b25000]/10 px-1.5 py-0.5 text-[10px] font-medium text-[#b25000] dark:bg-[#ff9f0a]/15 dark:text-[#ffb340]">
          Awaiting Approval
        </span>
      );
    case "applying":
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-[var(--mn-accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--mn-accent)]">
          <Loader2 className="h-2.5 w-2.5 animate-spin" />
          Applying
        </span>
      );
    case "applied":
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-[#248a3d]/10 px-1.5 py-0.5 text-[10px] font-medium text-[#248a3d] dark:bg-[#30d158]/15 dark:text-[#63e685]">
          <Check className="h-2.5 w-2.5" />
          {toolCall.alwaysAllowed ? "Applied (Always Allow)" : "Applied"}
        </span>
      );
    case "rejected":
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-[var(--mn-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--mn-muted)]">
          Rejected
        </span>
      );
    case "reverted":
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-[var(--mn-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--mn-text-secondary)] ring-1 ring-inset ring-[var(--mn-border)]">
          Reverted
        </span>
      );
    case "disabled":
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-[#d70015]/10 px-1.5 py-0.5 text-[10px] font-medium text-[#d70015] dark:bg-[#ff453a]/15 dark:text-[#ff6961]">
          Disabled
        </span>
      );
    case "aborted":
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-[var(--mn-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--mn-muted)]">
          Stopped
        </span>
      );
    case "error":
      return (
        <span className="inline-flex items-center gap-1 rounded-md bg-[#d70015]/10 px-1.5 py-0.5 text-[10px] font-medium text-[#d70015] dark:bg-[#ff453a]/15 dark:text-[#ff6961]">
          Error
        </span>
      );
  }
}

export function ToolApprovalCard({
  toolCall,
  isActiveApproval = false,
  onApprove,
  onReject,
  onAlwaysAllow,
  onUndo,
}: ToolApprovalCardProps) {
  const openTabs = useVaultStore((s) => s.openTabs);
  const [undoing, setUndoing] = useState(false);
  const [undoError, setUndoError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(
    toolCall.status === "awaiting_approval" || (toolCall.diffs?.length ?? 0) > 0,
  );

  const affectedTabStatuses = useMemo(() => {
    const candidates = new Set<string>();
    for (const p of toolCall.affectedPaths ?? []) {
      const norm = normalizeVaultPath(p).toLowerCase();
      if (norm) candidates.add(norm);
    }
    for (const d of toolCall.diffs ?? []) {
      const p1 = normalizeVaultPath(d.rel_path).toLowerCase();
      if (p1) candidates.add(p1);
      if (d.previous_rel_path) {
        const p2 = normalizeVaultPath(d.previous_rel_path).toLowerCase();
        if (p2) candidates.add(p2);
      }
    }
    if (typeof toolCall.args.rel_path === "string") {
      candidates.add(normalizeVaultPath(toolCall.args.rel_path).toLowerCase());
    }
    if (typeof toolCall.args.from_rel === "string") {
      candidates.add(normalizeVaultPath(toolCall.args.from_rel).toLowerCase());
    }
    if (candidates.size === 0) {
      return [];
    }
    return openTabs.filter((t) => candidates.has(t.relPath.toLowerCase()));
  }, [openTabs, toolCall.affectedPaths, toolCall.args, toolCall.diffs]);

  const blockedTabs = affectedTabStatuses.filter(
    (t) => t.conflict !== null || t.deletedOnDisk,
  );
  const dirtyTabs = affectedTabStatuses.filter(
    (t) => t.isDirty && t.conflict === null && !t.deletedOnDisk,
  );

  const formattedArgs = useMemo(() => {
    try {
      return JSON.stringify(toolCall.args ?? {}, null, 2);
    } catch {
      return toolCall.rawArguments || "{}";
    }
  }, [toolCall.args, toolCall.rawArguments]);

  const isDeleteTool = toolCall.name === "delete_note";
  const hideAlwaysAllow = Boolean(toolCall.requireAlwaysConfirm || isDeleteTool);
  const hasDiffs = (toolCall.diffs?.length ?? 0) > 0;
  const showBody =
    expanded || toolCall.status === "awaiting_approval" || isActiveApproval;
  const canUndo =
    toolCall.status === "applied" &&
    !toolCall.reverted &&
    Boolean(toolCall.snapshotId) &&
    Boolean(onUndo);

  const handleUndoClick = async () => {
    if (!toolCall.snapshotId || !onUndo || undoing) {
      return;
    }
    setUndoing(true);
    setUndoError(null);
    try {
      await onUndo(toolCall.snapshotId);
    } catch (err) {
      setUndoError(err instanceof Error ? err.message : String(err));
    } finally {
      setUndoing(false);
    }
  };

  return (
    <div
      data-testid={`tool-card-${toolCall.id}`}
      className={`my-1.5 rounded-xl border text-xs transition-colors ${
        toolCall.status === "awaiting_approval"
          ? isDeleteTool
            ? "border-[#d70015]/35 bg-[#d70015]/[0.04] dark:border-[#ff453a]/40 dark:bg-[#ff453a]/[0.07]"
            : "border-[#b25000]/30 bg-[#b25000]/[0.04] dark:border-[#ff9f0a]/35 dark:bg-[#ff9f0a]/[0.07]"
          : "border-[var(--mn-border)] bg-[var(--mn-surface)]"
      }`}
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          {showBody ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--mn-muted)]" strokeWidth={1.6} />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--mn-muted)]" strokeWidth={1.6} />
          )}
          {isDeleteTool ? (
            <Trash2
              className="h-3.5 w-3.5 shrink-0 text-[#d70015] dark:text-[#ff453a]"
              strokeWidth={1.6}
            />
          ) : hasDiffs ? (
            <FileDiff className="h-3.5 w-3.5 shrink-0 text-[var(--mn-accent)]" strokeWidth={1.6} />
          ) : toolCall.source === "app" ? (
            <SlidersHorizontal
              className="h-3.5 w-3.5 shrink-0 text-[var(--mn-accent)]"
              strokeWidth={1.6}
            />
          ) : toolCall.source === "web" ? (
            <Globe
              className="h-3.5 w-3.5 shrink-0 text-[var(--mn-accent)]"
              strokeWidth={1.6}
            />
          ) : (
            <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--mn-muted)]" strokeWidth={1.6} />
          )}
          <span className="truncate font-mono text-[11px] font-semibold text-[var(--mn-text)]">
            {toolCall.name}
          </span>
          {toolCall.source === "mcp" && (
            <span className="shrink-0 rounded-md bg-[var(--mn-accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--mn-accent)]">
              MCP
            </span>
          )}
          {toolCall.source === "app" && (
            <span
              title="Workspace App Control"
              className="shrink-0 rounded-md bg-[var(--mn-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--mn-text-secondary)] ring-1 ring-inset ring-[var(--mn-border)]"
            >
              App
            </span>
          )}
          {toolCall.source === "web" && (
            <span
              title="Web Access"
              className="shrink-0 rounded-md bg-[var(--mn-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--mn-text-secondary)] ring-1 ring-inset ring-[var(--mn-border)]"
            >
              Web
            </span>
          )}
          {toolCall.summary && (
            <span className="truncate text-[11px] text-[var(--mn-muted)]">
              {toolCall.summary}
            </span>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {canUndo && (
            <button
              type="button"
              disabled={undoing}
              onClick={() => void handleUndoClick()}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2 py-0.5 text-[10px] font-medium text-[var(--mn-text)] transition-colors hover:bg-[var(--mn-hover)] disabled:opacity-50"
            >
              {undoing ? (
                <Loader2 className="h-2.5 w-2.5 animate-spin" />
              ) : (
                <RotateCcw className="h-2.5 w-2.5" strokeWidth={1.6} />
              )}
              <span>Undo Change</span>
            </button>
          )}
          {statusBadge(toolCall)}
        </div>
      </div>

      {showBody && (
        <div className="space-y-2 border-t border-[var(--mn-border)] px-3 py-2.5">
          {hasDiffs ? (
            <div className="space-y-2">
              {toolCall.diffs!.map((diff, idx) =>
                renderUnifiedDiffPreview(diff, idx),
              )}
            </div>
          ) : (
            <div className="overflow-hidden rounded-[10px] border border-[var(--mn-border)] bg-[var(--mn-bg)]">
              <div className="border-b border-[var(--mn-border)] bg-[var(--mn-elevated)]/65 px-2.5 py-1 text-[10px] font-medium uppercase tracking-wide text-[var(--mn-muted)]">
                Arguments
              </div>
              <pre className="max-h-40 overflow-auto p-2.5 font-mono text-[11px] text-[var(--mn-text)]">
                {formattedArgs}
              </pre>
            </div>
          )}

          {toolCall.status === "awaiting_approval" && blockedTabs.length > 0 && (
            <div
              role="alert"
              className="flex items-start gap-1.5 rounded-lg border border-red-500/20 bg-red-500/8 px-2.5 py-1.5 text-[11px] text-red-700 dark:text-red-300"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400" strokeWidth={1.6} />
              <span>
                Open tab{" "}
                <strong>{blockedTabs.map((t) => t.relPath).join(", ")}</strong>{" "}
                has an unresolved conflict or deletion. Resolve it in the editor
                before approving.
              </span>
            </div>
          )}

          {toolCall.status === "awaiting_approval" &&
            blockedTabs.length === 0 &&
            dirtyTabs.length > 0 && (
              <div className="flex items-start gap-1.5 rounded-lg border border-amber-500/25 bg-amber-500/8 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-300">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" strokeWidth={1.6} />
                <span>
                  Open tab{" "}
                  <strong>{dirtyTabs.map((t) => t.relPath).join(", ")}</strong>{" "}
                  has unsaved edits — approving will flush &amp; save it before
                  applying.
                </span>
              </div>
            )}

          {toolCall.errorMessage && (
            <div className="rounded-lg border border-red-500/20 bg-red-500/8 px-2.5 py-1.5 text-[11px] text-red-700 dark:text-red-300">
              {toolCall.errorMessage}
            </div>
          )}

          {undoError && (
            <div className="rounded-lg border border-red-500/20 bg-red-500/8 px-2.5 py-1.5 text-[11px] text-red-700 dark:text-red-300">
              Undo failed: {undoError}
            </div>
          )}

          {isDeleteTool &&
            (toolCall.status === "awaiting_approval" ||
              toolCall.status === "running" ||
              toolCall.status === "applying") && (
              <div
                data-testid="destructive-delete-warning"
                className="flex items-center gap-1.5 rounded-lg border border-[#d70015]/25 bg-[#d70015]/8 px-2.5 py-1.5 text-[11px] font-medium text-[#b00012] dark:border-[#ff453a]/30 dark:bg-[#ff453a]/12 dark:text-[#ff8a80]"
              >
                <Trash2
                  className="h-3.5 w-3.5 shrink-0 text-[#d70015] dark:text-[#ff453a]"
                  strokeWidth={1.6}
                />
                <span>Moves to OS Trash · Reversible via Undo</span>
              </div>
            )}

          {toolCall.status === "awaiting_approval" && isActiveApproval && (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              <button
                type="button"
                disabled={blockedTabs.length > 0}
                onClick={() => onApprove?.()}
                className={
                  isDeleteTool
                    ? "inline-flex items-center gap-1 rounded-lg bg-[#d70015] px-2.5 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45 dark:bg-[#ff453a]"
                    : "inline-flex items-center gap-1 rounded-lg bg-[#248a3d] px-2.5 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45 dark:bg-[#30d158] dark:text-[#161618]"
                }
              >
                {isDeleteTool ? (
                  <Trash2 className="h-3 w-3" strokeWidth={1.8} />
                ) : (
                  <Check className="h-3 w-3" strokeWidth={1.8} />
                )}
                <span>{isDeleteTool ? "Approve Delete" : "Approve"}</span>
              </button>
              <button
                type="button"
                onClick={() => onReject?.()}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--mn-text)] transition-colors hover:bg-[var(--mn-hover)]"
              >
                <X className="h-3 w-3" strokeWidth={1.6} />
                <span>Reject</span>
              </button>
              {!hideAlwaysAllow && (
                <button
                  type="button"
                  disabled={blockedTabs.length > 0}
                  onClick={() => onAlwaysAllow?.()}
                  className="inline-flex items-center gap-1 rounded-lg border border-[#248a3d]/30 bg-[#248a3d]/10 px-2.5 py-1 text-[11px] font-medium text-[#248a3d] transition-colors hover:bg-[#248a3d]/15 disabled:cursor-not-allowed disabled:opacity-45 dark:border-[#30d158]/35 dark:bg-[#30d158]/15 dark:text-[#63e685]"
                >
                  <ShieldCheck className="h-3 w-3" strokeWidth={1.6} />
                  <span>Always Allow in This Vault</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
