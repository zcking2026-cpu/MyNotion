import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Download,
  FileArchive,
  Globe,
  Loader2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { sanitizePageSlug } from "../../lib/pageTree";
import {
  type ExportFormat,
  exportNoteBundle,
  type ExportReceipt,
  pickExportZipPath,
} from "../../lib/tauri";
import { useEditorStore } from "../../stores/editorStore";
import { noteStemFromPath, useVaultStore } from "../../stores/vaultStore";

export interface ExportModalProps {
  open: boolean;
  noteRelPath: string | null;
  noteTitle?: string | null;
  tabId?: string | null;
  onClose: () => void;
}

const EXPORT_FORMATS: {
  id: ExportFormat;
  title: string;
  subtitle: string;
  description: string;
}[] = [
  {
    id: "markdown_zip",
    title: "Markdown Archive (.zip)",
    subtitle: ".md + assets/",
    description:
      "Portable Markdown document with local images and videos bundled into assets/.",
  },
  {
    id: "html_zip",
    title: "Offline Web Archive (.zip)",
    subtitle: "index.html + assets/",
    description:
      "Self-contained Apple Editorial HTML5 document viewable offline with local media.",
  },
];

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return "0 B";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function ExportModal({
  open,
  noteRelPath,
  noteTitle = null,
  tabId = null,
  onClose,
}: ExportModalProps) {
  const [format, setFormat] = useState<ExportFormat>("markdown_zip");
  const [isExporting, setIsExporting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<ExportReceipt | null>(null);

  const isOpenRef = useRef(open);
  const activePathRef = useRef(noteRelPath);
  const exportSeqRef = useRef(0);
  const isExportingRef = useRef(false);

  isOpenRef.current = open;
  activePathRef.current = noteRelPath;
  isExportingRef.current = isExporting;

  useEffect(() => {
    exportSeqRef.current += 1;
    setFormat("markdown_zip");
    setIsExporting(false);
    setErrorMsg(null);
    setReceipt(null);
  }, [noteRelPath, open]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (!isExportingRef.current) {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, open]);

  if (!open || !noteRelPath) {
    return null;
  }

  const displayTitle = noteTitle?.trim() || noteStemFromPath(noteRelPath);

  const handleExport = async () => {
    if (!noteRelPath || isExporting) {
      return;
    }
    const reqId = ++exportSeqRef.current;
    const targetPath = noteRelPath;
    const isStale = () =>
      !isOpenRef.current ||
      activePathRef.current !== targetPath ||
      exportSeqRef.current !== reqId;

    setIsExporting(true);
    setErrorMsg(null);
    setReceipt(null);

    try {
      const vaultState = useVaultStore.getState();
      const matchingOpenTab = vaultState.openTabs.find(
        (t) =>
          !t.isVirtual &&
          t.relPath.toLowerCase() === targetPath.toLowerCase(),
      );
      const flushTargetId = tabId ?? matchingOpenTab?.id ?? null;

      if (flushTargetId) {
        const flushed = await vaultState.flushSave(flushTargetId);
        if (isStale()) {
          return;
        }
        if (!flushed) {
          setErrorMsg(
            "Unable to save pending edits before export. Resolve any conflicts or save errors first.",
          );
          setIsExporting(false);
          return;
        }
      }

      const defaultStem = sanitizePageSlug(displayTitle);
      const destPath = await pickExportZipPath(`${defaultStem}.zip`);
      if (isStale()) {
        return;
      }
      if (!destPath) {
        setIsExporting(false);
        return;
      }

      const exportReceipt = await exportNoteBundle(targetPath, format, destPath);
      if (isStale()) {
        return;
      }

      setReceipt(exportReceipt);
      const bundledCount = exportReceipt.included_assets.length;
      const missingCount = exportReceipt.missing_assets.length;
      const assetPhrase = `${bundledCount} bundled ${
        bundledCount === 1 ? "asset" : "assets"
      }`;
      const formatLabel =
        exportReceipt.format === "html_zip"
          ? "Offline Web Archive"
          : "Markdown Archive";

      if (missingCount > 0) {
        useEditorStore
          .getState()
          .showToast(
            `Exported ${formatLabel} with ${assetPhrase} (${missingCount} missing).`,
            "warning",
          );
      } else {
        useEditorStore
          .getState()
          .showToast(
            `Exported ${formatLabel} with ${assetPhrase}.`,
            "info",
          );
      }
    } catch (err) {
      if (!isStale()) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!isStale()) {
        setIsExporting(false);
      }
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Export Note"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isExporting) {
          onClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-xs"
    >
      <div className="mn-animate-pop flex w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-lg)]">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--mn-border)] px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <Download
              className="h-4 w-4 shrink-0 text-[var(--mn-muted)]"
              strokeWidth={1.6}
            />
            <div className="min-w-0">
              <h2 className="text-[14px] font-semibold tracking-[-0.01em]">
                Export Note
              </h2>
              <p className="truncate text-[11px] text-[var(--mn-muted)]">
                {displayTitle} · {noteRelPath}
              </p>
            </div>
          </div>

          <button
            type="button"
            aria-label="Close Export Note"
            disabled={isExporting}
            onClick={() => {
              if (!isExporting) {
                onClose();
              }
            }}
            className="rounded-lg p-1 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] disabled:pointer-events-none disabled:opacity-40"
          >
            <X className="h-4 w-4" strokeWidth={1.6} />
          </button>
        </div>

        {/* Body */}
        <div className="space-y-4 p-5">
          <div
            role="group"
            aria-label="Export format"
            className="grid grid-cols-1 gap-2.5 sm:grid-cols-2"
          >
            {EXPORT_FORMATS.map((opt) => {
              const selected = format === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={selected}
                  disabled={isExporting}
                  onClick={() => {
                    setFormat(opt.id);
                    setErrorMsg(null);
                    setReceipt(null);
                  }}
                  className={`flex flex-col items-start rounded-xl border p-3.5 text-left transition-all active:scale-[0.99] ${
                    selected
                      ? "border-[var(--mn-accent)] bg-[var(--mn-accent-soft)]/60 ring-1 ring-[var(--mn-accent)]/35"
                      : "border-[var(--mn-border)] bg-[var(--mn-elevated)]/45 hover:border-[var(--mn-border-strong)] hover:bg-[var(--mn-hover)]"
                  }`}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span
                      className={`inline-flex h-7 w-7 items-center justify-center rounded-lg ${
                        selected
                          ? "bg-[var(--mn-accent)] text-[var(--mn-accent-fg)]"
                          : "bg-[var(--mn-surface)] text-[var(--mn-muted)] ring-1 ring-[var(--mn-border)]"
                      }`}
                    >
                      {opt.id === "markdown_zip" ? (
                        <FileArchive className="h-4 w-4" strokeWidth={1.6} />
                      ) : (
                        <Globe className="h-4 w-4" strokeWidth={1.6} />
                      )}
                    </span>
                    <span className="font-mono text-[10px] text-[var(--mn-muted)]">
                      {opt.subtitle}
                    </span>
                  </div>
                  <div className="mt-2.5 text-[13px] font-semibold text-[var(--mn-text)]">
                    {opt.title}
                  </div>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--mn-muted)]">
                    {opt.description}
                  </p>
                </button>
              );
            })}
          </div>

          {errorMsg && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-red-500/25 bg-red-500/8 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300"
            >
              <AlertCircle
                className="mt-0.5 h-4 w-4 shrink-0"
                strokeWidth={1.6}
              />
              <span>{errorMsg}</span>
            </div>
          )}

          {receipt && (
            <div
              role="status"
              className="space-y-2.5 rounded-xl border border-[var(--mn-border)] bg-[var(--mn-elevated)]/55 p-3.5 text-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-medium text-[var(--mn-text)]">
                  <CheckCircle2
                    className="h-4 w-4 shrink-0 text-[#248a3d] dark:text-[#30d158]"
                    strokeWidth={1.7}
                  />
                  <span>
                    {receipt.included_assets.length} bundled{" "}
                    {receipt.included_assets.length === 1 ? "asset" : "assets"}
                  </span>
                </div>
                <span className="font-mono text-[11px] text-[var(--mn-muted)] tabular-nums">
                  {formatBytes(receipt.total_bytes)}
                </span>
              </div>

              <div className="truncate rounded-lg border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--mn-text-secondary)]">
                {receipt.dest_path}
              </div>

              {receipt.missing_assets.length > 0 && (
                <div className="rounded-lg border border-amber-500/25 bg-amber-500/10 p-2.5 text-[11px] text-amber-800 dark:text-amber-300">
                  <div className="flex items-center gap-1.5 font-medium">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      {receipt.missing_assets.length} referenced{" "}
                      {receipt.missing_assets.length === 1 ? "asset" : "assets"}{" "}
                      missing on disk:
                    </span>
                  </div>
                  <ul className="mt-1 list-disc space-y-0.5 pl-5 font-mono">
                    {receipt.missing_assets.map((asset) => (
                      <li key={asset} className="break-all">
                        {asset}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-[var(--mn-border)] px-5 py-3">
          {receipt ? (
            <>
              <button
                type="button"
                disabled={isExporting}
                onClick={() => void handleExport()}
                className="rounded-lg border border-[var(--mn-border)] px-3 py-1.5 text-xs font-medium text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
              >
                Export Again
              </button>
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg bg-[var(--mn-accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90 active:scale-[0.98]"
              >
                Done
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                disabled={isExporting}
                onClick={() => {
                  if (!isExporting) {
                    onClose();
                  }
                }}
                className="rounded-lg border border-[var(--mn-border)] px-3 py-1.5 text-xs font-medium text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] disabled:pointer-events-none disabled:opacity-45"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isExporting}
                onClick={() => void handleExport()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--mn-accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90 active:scale-[0.98] disabled:opacity-50"
              >
                {isExporting ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>Exporting...</span>
                  </>
                ) : (
                  <>
                    <Download className="h-3.5 w-3.5" strokeWidth={1.7} />
                    <span>Export</span>
                  </>
                )}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
