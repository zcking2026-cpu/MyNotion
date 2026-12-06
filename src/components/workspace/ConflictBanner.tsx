import {
  AlertTriangle,
  FileDiff,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import type { TabConflict } from "../../stores/vaultStore";

export interface DiffLine {
  kind: "context" | "removed" | "added";
  text: string;
  diskLineNo?: number;
  localLineNo?: number;
}

/**
 * Simple LCS line diff comparing disk version (-) vs local unsaved buffer (+).
 */
export function computeLineDiff(diskText: string, localText: string): DiffLine[] {
  const a = diskText.split(/\r?\n/);
  const b = localText.split(/\r?\n/);
  const m = a.length;
  const n = b.length;

  // Guard huge files from quadratic DP allocation
  if (m * n > 250_000) {
    return [
      ...a.map((text, idx) => ({
        kind: "removed" as const,
        text,
        diskLineNo: idx + 1,
      })),
      ...b.map((text, idx) => ({
        kind: "added" as const,
        text,
        localLineNo: idx + 1,
      })),
    ];
  }

  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }

  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      lines.push({
        kind: "context",
        text: a[i],
        diskLineNo: i + 1,
        localLineNo: j + 1,
      });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      lines.push({
        kind: "removed",
        text: a[i],
        diskLineNo: i + 1,
      });
      i += 1;
    } else {
      lines.push({
        kind: "added",
        text: b[j],
        localLineNo: j + 1,
      });
      j += 1;
    }
  }
  while (i < m) {
    lines.push({ kind: "removed", text: a[i], diskLineNo: i + 1 });
    i += 1;
  }
  while (j < n) {
    lines.push({ kind: "added", text: b[j], localLineNo: j + 1 });
    j += 1;
  }
  return lines;
}

export interface ConflictBannerProps {
  relPath: string;
  localContent: string;
  conflict: TabConflict;
  onReload: () => void;
  onKeepMine: () => void;
  onDiscardAndClose?: () => void;
}

export function ConflictBanner({
  relPath,
  localContent,
  conflict,
  onReload,
  onKeepMine,
  onDiscardAndClose,
}: ConflictBannerProps) {
  const [diffOpen, setDiffOpen] = useState(false);

  const diffLines = useMemo(
    () => (diffOpen ? computeLineDiff(conflict.diskContent, localContent) : []),
    [diffOpen, conflict.diskContent, localContent],
  );

  return (
    <>
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/20 bg-amber-500/8 px-4 py-2 text-xs text-[var(--mn-text)]"
      >
        <div className="flex items-center gap-2">
          <AlertTriangle
            className="h-4 w-4 shrink-0 text-[#b25000] dark:text-[#ff9f0a]"
            strokeWidth={1.7}
          />
          <span>
            <strong className="font-semibold">{relPath}</strong> changed on disk
            while you have unsaved edits. Auto-save is paused until you choose:
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onReload}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] transition-colors hover:bg-[var(--mn-hover)]"
          >
            <RefreshCw className="h-3 w-3" />
            <span>Reload</span>
          </button>
          <button
            type="button"
            onClick={onKeepMine}
            className="inline-flex items-center gap-1 rounded-lg bg-[#b25000] px-2.5 py-1 text-[11.5px] font-medium text-white transition-opacity hover:opacity-90 dark:bg-[#ff9f0a] dark:text-[#1c1c1e]"
          >
            <ShieldCheck className="h-3 w-3" />
            <span>Keep Mine</span>
          </button>
          <button
            type="button"
            onClick={() => setDiffOpen((prev) => !prev)}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border)] bg-transparent px-2.5 py-1 text-[11.5px] font-medium text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          >
            <FileDiff className="h-3 w-3" />
            <span>View Diff</span>
          </button>
          {onDiscardAndClose && (
            <button
              type="button"
              onClick={onDiscardAndClose}
              className="inline-flex items-center gap-1 rounded-lg border border-red-500/30 px-2.5 py-1 text-[11.5px] font-medium text-red-700 transition-colors hover:bg-red-500/10 dark:text-red-300"
            >
              <Trash2 className="h-3 w-3" />
              <span>Discard &amp; Close</span>
            </button>
          )}
        </div>
      </div>

      {diffOpen && (
        <div
          role="dialog"
          aria-label={`Diff for ${relPath}`}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-xs"
        >
          <div className="flex max-h-[82vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-lg)]">
            <div className="flex items-center justify-between border-b border-[var(--mn-border)] px-4 py-3">
              <div>
                <h3 className="text-sm font-semibold">
                  External Change Diff · {relPath}
                </h3>
                <p className="text-[11px] text-[var(--mn-muted)]">
                  Red (-) shows the file on disk; green (+) shows your unsaved local buffer.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close diff"
                onClick={() => setDiffOpen(false)}
                className="rounded-lg p-1 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 overflow-auto bg-[var(--mn-bg)] p-3 font-mono text-xs leading-relaxed">
              {diffLines.map((line, idx) => {
                const bg =
                  line.kind === "removed"
                    ? "bg-red-500/12 text-red-700 dark:text-red-300"
                    : line.kind === "added"
                      ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                      : "text-[var(--mn-muted)]";
                const prefix =
                  line.kind === "removed"
                    ? "-"
                    : line.kind === "added"
                      ? "+"
                      : " ";
                return (
                  <div key={idx} className={`flex whitespace-pre-wrap px-2 py-0.5 ${bg}`}>
                    <span className="w-8 shrink-0 select-none text-right opacity-50">
                      {line.diskLineNo ?? ""}
                    </span>
                    <span className="w-8 shrink-0 select-none text-right opacity-50">
                      {line.localLineNo ?? ""}
                    </span>
                    <span className="w-5 shrink-0 select-none text-center font-bold">
                      {prefix}
                    </span>
                    <span className="min-w-0 flex-1 break-all">
                      {line.text || " "}
                    </span>
                  </div>
                );
              })}
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-[var(--mn-border)] px-4 py-2.5">
              <button
                type="button"
                onClick={() => setDiffOpen(false)}
                className="rounded-lg border border-[var(--mn-border)] px-3 py-1.5 text-xs transition-colors hover:bg-[var(--mn-hover)]"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => {
                  setDiffOpen(false);
                  onReload();
                }}
                className="rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-1.5 text-xs font-medium text-red-700 transition-colors hover:bg-red-500/15 dark:text-red-300"
              >
                Reload Disk Version
              </button>
              <button
                type="button"
                onClick={() => {
                  setDiffOpen(false);
                  onKeepMine();
                }}
                className="rounded-lg bg-[var(--mn-accent)] px-3 py-1.5 text-xs font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90"
              >
                Keep My Version
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
