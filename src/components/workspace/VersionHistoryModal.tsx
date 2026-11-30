import {
  AlertCircle,
  AlertTriangle,
  BookmarkPlus,
  Clock,
  FileDiff,
  FileText,
  History,
  Loader2,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  computeDiffStats,
  createUnifiedDiff,
  parseUnifiedDiff,
} from "../../lib/ai/diff";
import {
  deleteNoteVersion,
  getNoteVersion,
  listNoteVersions,
  type NoteVersionDetail,
  type NoteVersionSummary,
  readNoteFile,
  restoreNoteVersion,
  saveNoteVersion,
} from "../../lib/tauri";
import { useEditorStore } from "../../stores/editorStore";
import {
  normalizeVaultPath,
  type OpenNoteTab,
  useVaultStore,
} from "../../stores/vaultStore";

function findTabForNote(
  tabs: OpenNoteTab[],
  preferredTabId: string | null,
  targetPathLower: string,
): OpenNoteTab | undefined {
  if (preferredTabId) {
    const byId = tabs.find(
      (t) =>
        t.id === preferredTabId &&
        !t.isVirtual &&
        normalizeVaultPath(t.relPath).toLowerCase() === targetPathLower,
    );
    if (byId) {
      return byId;
    }
  }
  return tabs.find(
    (t) =>
      !t.isVirtual &&
      normalizeVaultPath(t.relPath).toLowerCase() === targetPathLower,
  );
}

export interface VersionHistoryModalProps {
  open: boolean;
  noteRelPath: string | null;
  tabId?: string | null;
  currentContent?: string | null;
  onClose: () => void;
}

type PreviewMode = "diff" | "content";

function formatVersionTimestamp(createdAt: number): string {
  if (!Number.isFinite(createdAt)) {
    return "Unknown time";
  }
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(createdAt));
  } catch {
    return new Date(createdAt).toLocaleString();
  }
}

function formatFullTimestamp(createdAt: number): string {
  if (!Number.isFinite(createdAt)) {
    return "Unknown time";
  }
  try {
    return new Date(createdAt).toLocaleString();
  } catch {
    return String(createdAt);
  }
}

function formatByteSize(byteLen: number): string {
  if (!Number.isFinite(byteLen) || byteLen < 0) {
    return "0 B";
  }
  if (byteLen < 1024) {
    return `${byteLen} B`;
  }
  if (byteLen < 1024 * 1024) {
    return `${(byteLen / 1024).toFixed(1)} KB`;
  }
  return `${(byteLen / (1024 * 1024)).toFixed(1)} MB`;
}

function getReasonBadgeMeta(reason: string): {
  label: string;
  badgeClass: string;
} {
  switch (reason) {
    case "manual":
      return {
        label: "Manual",
        badgeClass: "bg-[var(--mn-accent-soft)] text-[var(--mn-accent)]",
      };
    case "checkpoint":
      return {
        label: "Auto",
        badgeClass:
          "bg-[var(--mn-elevated)] text-[var(--mn-text-secondary)] ring-1 ring-inset ring-[var(--mn-border)]",
      };
    case "pre_restore":
      return {
        label: "Before Restore",
        badgeClass:
          "bg-[#b25000]/10 text-[#b25000] dark:bg-[#ff9f0a]/15 dark:text-[#ffb340]",
      };
    case "pre_reload":
      return {
        label: "Before Reload",
        badgeClass:
          "bg-[#b25000]/10 text-[#b25000] dark:bg-[#ff9f0a]/15 dark:text-[#ffb340]",
      };
    case "pre_ai":
      return {
        label: "Before AI",
        badgeClass:
          "bg-[#248a3d]/10 text-[#248a3d] dark:bg-[#30d158]/15 dark:text-[#63e685]",
      };
    default: {
      const formatted = reason.replace(/_/g, " ").trim();
      return {
        label: formatted ? formatted.replace(/\b\w/g, (c) => c.toUpperCase()) : "Snapshot",
        badgeClass: "bg-[var(--mn-elevated)] text-[var(--mn-muted)]",
      };
    }
  }
}

export function VersionHistoryModal({
  open,
  noteRelPath,
  tabId = null,
  currentContent = null,
  onClose,
}: VersionHistoryModalProps) {
  const versionRetentionLimit = useEditorStore((s) => s.versionRetentionLimit);

  const [versions, setVersions] = useState<NoteVersionSummary[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<NoteVersionDetail | null>(null);
  const [loadedDiskContent, setLoadedDiskContent] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<PreviewMode>("diff");
  const [loadingList, setLoadingList] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [mutatingAction, setMutatingAction] = useState<
    "snapshot" | "restore" | "delete" | null
  >(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [warningMsg, setWarningMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  const isOpenRef = useRef(open);
  const activePathRef = useRef(noteRelPath);
  const tabIdRef = useRef<string | null>(tabId);
  const listSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const mutationSeqRef = useRef(0);
  const selectedIdRef = useRef<number | null>(null);
  const versionsRef = useRef<NoteVersionSummary[]>([]);
  const currentContentRef = useRef<string | null>(currentContent);
  const isBusyRef = useRef(false);

  isOpenRef.current = open;
  activePathRef.current = noteRelPath;
  tabIdRef.current = tabId;
  versionsRef.current = versions;
  currentContentRef.current = currentContent;
  isBusyRef.current = mutatingAction !== null;

  const isStaleSession = useCallback(
    (targetPath: string, seqRef: { current: number }, expectedSeq: number) =>
      !isOpenRef.current ||
      activePathRef.current !== targetPath ||
      seqRef.current !== expectedSeq,
    [],
  );

  const isStaleMutation = useCallback(
    (targetPath: string, expectedMutationSeq: number) =>
      !isOpenRef.current ||
      activePathRef.current !== targetPath ||
      mutationSeqRef.current !== expectedMutationSeq,
    [],
  );

  const loadVersionDetail = useCallback(
    async (versionId: number, targetPath: string) => {
      const reqId = ++detailSeqRef.current;
      selectedIdRef.current = versionId;
      setSelectedId(versionId);
      setDetail(null);
      setErrorMsg(null);
      setLoadingDetail(true);
      try {
        const fetched = await getNoteVersion(versionId);
        if (
          isStaleSession(targetPath, detailSeqRef, reqId) ||
          selectedIdRef.current !== versionId
        ) {
          return;
        }
        if (!fetched) {
          setErrorMsg("Selected snapshot is no longer available.");
          setDetail(null);
        } else {
          setDetail(fetched);
        }
      } catch (err) {
        if (
          isStaleSession(targetPath, detailSeqRef, reqId) ||
          selectedIdRef.current !== versionId
        ) {
          return;
        }
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        if (
          !isStaleSession(targetPath, detailSeqRef, reqId) &&
          selectedIdRef.current === versionId
        ) {
          setLoadingDetail(false);
        }
      }
    },
    [isStaleSession],
  );

  const loadVersionsList = useCallback(
    async (
      targetPath: string,
      options?: { flushBeforeList?: boolean; preferredId?: number | null },
    ) => {
      const reqId = ++listSeqRef.current;
      setLoadingList(true);
      setErrorMsg(null);
      if (options?.flushBeforeList) {
        setWarningMsg(null);
      }

      let nextIdToLoad: number | null = null;
      try {
        if (options?.flushBeforeList) {
          const state = useVaultStore.getState();
          const currentTabId = tabIdRef.current;
          const matchingTab =
            (currentTabId
              ? state.openTabs.find((t) => t.id === currentTabId)
              : undefined) ??
            state.openTabs.find(
              (t) =>
                !t.isVirtual &&
                t.relPath.toLowerCase() === targetPath.toLowerCase(),
            );
          if (
            matchingTab &&
            matchingTab.isDirty &&
            matchingTab.conflict === null &&
            !matchingTab.deletedOnDisk
          ) {
            const flushed = await state.flushSave(matchingTab.id);
            if (isStaleSession(targetPath, listSeqRef, reqId)) {
              return;
            }
            if (!flushed) {
              setWarningMsg(
                "Pending edits could not be flushed; snapshots reflect the last saved version.",
              );
            }
          }
        }

        const shouldReadDisk = currentContentRef.current === null;
        const [items, diskNote] = await Promise.all([
          listNoteVersions(targetPath),
          shouldReadDisk
            ? readNoteFile(targetPath).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (isStaleSession(targetPath, listSeqRef, reqId)) {
          return;
        }

        if (diskNote !== null) {
          setLoadedDiskContent(diskNote.content);
        }
        versionsRef.current = items;
        setVersions(items);

        const preferred = options?.preferredId;
        nextIdToLoad =
          preferred && items.some((v) => v.id === preferred)
            ? preferred
            : selectedIdRef.current !== null &&
                items.some((v) => v.id === selectedIdRef.current)
              ? selectedIdRef.current
              : (items[0]?.id ?? null);

        if (nextIdToLoad === null) {
          selectedIdRef.current = null;
          setSelectedId(null);
          setDetail(null);
        }
      } catch (err) {
        if (isStaleSession(targetPath, listSeqRef, reqId)) {
          return;
        }
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        if (!isStaleSession(targetPath, listSeqRef, reqId)) {
          setLoadingList(false);
        }
      }

      if (
        nextIdToLoad !== null &&
        !isStaleSession(targetPath, listSeqRef, reqId)
      ) {
        await loadVersionDetail(nextIdToLoad, targetPath);
      }
    },
    [isStaleSession, loadVersionDetail],
  );

  useEffect(() => {
    listSeqRef.current += 1;
    detailSeqRef.current += 1;
    mutationSeqRef.current += 1;
    selectedIdRef.current = null;
    versionsRef.current = [];
    setVersions([]);
    setSelectedId(null);
    setDetail(null);
    setLoadedDiskContent(null);
    setViewMode("diff");
    setLoadingList(false);
    setLoadingDetail(false);
    setMutatingAction(null);
    setErrorMsg(null);
    setWarningMsg(null);
    setNoticeMsg(null);

    if (!open || !noteRelPath) {
      return;
    }
    void loadVersionsList(noteRelPath, { flushBeforeList: true });

    return () => {
      listSeqRef.current += 1;
      detailSeqRef.current += 1;
      mutationSeqRef.current += 1;
    };
  }, [loadVersionsList, noteRelPath, open]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (!isBusyRef.current) {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, open]);

  const effectiveCurrentContent = currentContent ?? loadedDiskContent ?? "";

  const diffComputation = useMemo(() => {
    if (!detail || !noteRelPath) {
      return {
        unifiedDiff: "",
        parsedFiles: [],
        stats: { additions: 0, deletions: 0 },
      };
    }
    const unifiedDiff = createUnifiedDiff(
      noteRelPath,
      detail.content,
      effectiveCurrentContent,
    );
    return {
      unifiedDiff,
      parsedFiles: parseUnifiedDiff(unifiedDiff),
      stats: computeDiffStats(unifiedDiff),
    };
  }, [detail, effectiveCurrentContent, noteRelPath]);

  const handleSaveSnapshot = async () => {
    if (!noteRelPath || mutatingAction !== null) {
      return;
    }
    const targetPath = noteRelPath;
    const mySeq = ++mutationSeqRef.current;
    setMutatingAction("snapshot");
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const storeState = useVaultStore.getState();
      const liveTabId = tabIdRef.current;
      const matchingTab =
        (liveTabId
          ? storeState.openTabs.find((t) => t.id === liveTabId)
          : undefined) ??
        storeState.openTabs.find(
          (t) =>
            !t.isVirtual &&
            t.relPath.toLowerCase() === targetPath.toLowerCase(),
        );
      if (
        matchingTab &&
        matchingTab.isDirty &&
        matchingTab.conflict === null &&
        !matchingTab.deletedOnDisk
      ) {
        await storeState.flushSave(matchingTab.id);
      }
      if (isStaleMutation(targetPath, mySeq)) {
        return;
      }

      const latestTabId = tabIdRef.current;
      const freshTab = useVaultStore
        .getState()
        .openTabs.find(
          (t) =>
            (latestTabId && t.id === latestTabId) ||
            (!t.isVirtual && t.relPath.toLowerCase() === targetPath.toLowerCase()),
        );
      const snapshotContent =
        freshTab?.content ?? currentContentRef.current ?? loadedDiskContent ?? null;

      const created = await saveNoteVersion(targetPath, "manual", snapshotContent);
      if (isStaleMutation(targetPath, mySeq)) {
        return;
      }
      if (created === null) {
        setNoticeMsg("Current content already matches the latest snapshot.");
      } else {
        useEditorStore.getState().showToast("Saved manual snapshot.", "info");
      }
      await loadVersionsList(targetPath, {
        flushBeforeList: false,
        preferredId: created?.id ?? null,
      });
    } catch (err) {
      if (!isStaleMutation(targetPath, mySeq)) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!isStaleMutation(targetPath, mySeq)) {
        setMutatingAction(null);
      }
    }
  };

  const handleDeleteVersion = async (summary: NoteVersionSummary) => {
    if (!noteRelPath || mutatingAction !== null) {
      return;
    }
    const targetPath = noteRelPath;
    const mySeq = ++mutationSeqRef.current;
    setMutatingAction("delete");
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      await deleteNoteVersion(summary.id);
      if (isStaleMutation(targetPath, mySeq)) {
        return;
      }
      const remaining = versionsRef.current.filter(
        (item) => item.id !== summary.id,
      );
      versionsRef.current = remaining;
      setVersions(remaining);
      if (selectedIdRef.current === summary.id) {
        const nextSelection = remaining[0]?.id ?? null;
        if (nextSelection !== null) {
          void loadVersionDetail(nextSelection, targetPath);
        } else {
          detailSeqRef.current += 1;
          selectedIdRef.current = null;
          setSelectedId(null);
          setDetail(null);
        }
      }
    } catch (err) {
      if (!isStaleMutation(targetPath, mySeq)) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!isStaleMutation(targetPath, mySeq)) {
        setMutatingAction(null);
      }
    }
  };

  const handleRestoreVersion = async () => {
    if (!noteRelPath || selectedId === null || mutatingAction !== null) {
      return;
    }
    const targetPath = noteRelPath;
    const targetPathLower = normalizeVaultPath(targetPath).toLowerCase();
    const targetId = selectedId;
    const mySeq = ++mutationSeqRef.current;
    setMutatingAction("restore");
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const vaultState = useVaultStore.getState();
      const capturedVaultHash = vaultState.vaultHash;
      const capturedTabId = tabIdRef.current;
      const targetTab = findTabForNote(
        vaultState.openTabs,
        capturedTabId,
        targetPathLower,
      );

      if (targetTab) {
        if (targetTab.conflict !== null || targetTab.deletedOnDisk) {
          await saveNoteVersion(targetPath, "pre_restore", targetTab.content);
          if (isStaleMutation(targetPath, mySeq)) {
            return;
          }
        } else if (targetTab.isDirty) {
          const flushed = await vaultState.flushSave(targetTab.id);
          if (isStaleMutation(targetPath, mySeq)) {
            return;
          }
          if (!flushed) {
            setErrorMsg(
              "Unable to save pending edits before restoring. Resolve any save errors first.",
            );
            return;
          }
        }
      }

      if (useVaultStore.getState().vaultHash !== capturedVaultHash) {
        return;
      }

      const restored = await restoreNoteVersion(targetPath, targetId);
      const postRestoreState = useVaultStore.getState();
      if (postRestoreState.vaultHash !== capturedVaultHash) {
        return;
      }

      const postTab = findTabForNote(
        postRestoreState.openTabs,
        capturedTabId,
        targetPathLower,
      );
      if (postTab) {
        postRestoreState.applyRestoredNote(postTab.id, restored);
      } else {
        postRestoreState.applyRestoredNote(targetPath, restored);
        if (postRestoreState.vaultPath) {
          void postRestoreState.refreshNotesCatalog().catch(() => {});
        }
      }

      if (isStaleMutation(targetPath, mySeq)) {
        return;
      }
      useEditorStore.getState().showToast("Restored version snapshot.", "info");
      onClose();
    } catch (err) {
      if (!isStaleMutation(targetPath, mySeq)) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!isStaleMutation(targetPath, mySeq)) {
        setMutatingAction(null);
      }
    }
  };

  if (!open || !noteRelPath) {
    return null;
  }

  const selectedSummary =
    versions.find((v) => v.id === selectedId) ?? detail?.summary ?? null;
  const selectedMeta = selectedSummary
    ? getReasonBadgeMeta(selectedSummary.reason)
    : null;
  const isBusy = mutatingAction !== null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Version History"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isBusy) {
          onClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-xs"
    >
      <div className="mn-animate-pop flex h-[78vh] max-h-[680px] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-lg)]">
        {/* Top Modal Header */}
        <div className="flex items-center justify-between border-b border-[var(--mn-border)] px-5 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <History
              className="h-4 w-4 shrink-0 text-[var(--mn-muted)]"
              strokeWidth={1.6}
            />
            <div className="min-w-0">
              <h2 className="text-[14px] font-semibold tracking-[-0.01em]">
                Version History
              </h2>
              <p className="truncate text-[11px] text-[var(--mn-muted)]">
                {noteRelPath}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleSaveSnapshot()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--mn-border-strong)] bg-[var(--mn-bg)] px-2.5 py-1.5 text-xs font-medium text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] transition-colors hover:bg-[var(--mn-hover)] active:scale-[0.98] disabled:opacity-50"
            >
              {mutatingAction === "snapshot" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <BookmarkPlus className="h-3.5 w-3.5" strokeWidth={1.6} />
              )}
              <span>Save Snapshot</span>
            </button>

            <button
              type="button"
              aria-label="Close Version History"
              disabled={isBusy}
              onClick={() => {
                if (!isBusy) {
                  onClose();
                }
              }}
              className="rounded-lg p-1 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] disabled:pointer-events-none disabled:opacity-40"
            >
              <X className="h-4 w-4" strokeWidth={1.6} />
            </button>
          </div>
        </div>

        {/* Error / Warning / Notice Strip */}
        {errorMsg && (
          <div
            role="alert"
            className="flex items-center gap-2 border-b border-red-500/20 bg-red-500/8 px-5 py-2 text-xs text-red-700 dark:text-red-300"
          >
            <AlertCircle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.7} />
            <span className="min-w-0 flex-1">{errorMsg}</span>
          </div>
        )}
        {warningMsg && !errorMsg && (
          <div
            role="status"
            className="flex items-center gap-2 border-b border-amber-500/25 bg-amber-500/10 px-5 py-2 text-xs text-amber-800 dark:text-amber-300"
          >
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.7} />
            <span className="min-w-0 flex-1">{warningMsg}</span>
          </div>
        )}
        {noticeMsg && !errorMsg && !warningMsg && (
          <div
            role="status"
            className="border-b border-[var(--mn-border)] bg-[var(--mn-elevated)] px-5 py-2 text-xs text-[var(--mn-text-secondary)]"
          >
            {noticeMsg}
          </div>
        )}

        {/* Two-Pane Body */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Left 220px Timeline */}
          <aside
            aria-label="Saved versions"
            className="flex w-[220px] shrink-0 flex-col border-r border-[var(--mn-border)] bg-[var(--mn-sidebar)]"
          >
            <div className="flex-1 overflow-y-auto p-2">
              {loadingList ? (
                <div className="flex items-center justify-center gap-2 py-8 text-xs text-[var(--mn-muted)]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>Loading snapshots...</span>
                </div>
              ) : versions.length === 0 ? (
                <div className="px-2 py-8 text-center text-xs leading-relaxed text-[var(--mn-muted)]">
                  No saved snapshots yet. Click Save Snapshot or keep editing to
                  record checkpoints.
                </div>
              ) : (
                <div className="space-y-1">
                  {versions.map((item) => {
                    const isSelected = item.id === selectedId;
                    const meta = getReasonBadgeMeta(item.reason);
                    const timeStr = formatVersionTimestamp(item.created_at);
                    const deleteLabel = item.preview
                      ? `Delete version ${timeStr} ${item.preview}`
                      : `Delete version ${timeStr}`;

                    return (
                      <div
                        key={item.id}
                        className={`group relative flex items-start rounded-xl transition-colors ${
                          isSelected
                            ? "bg-[var(--mn-surface)] shadow-[var(--mn-shadow-sm)] ring-1 ring-[var(--mn-border-strong)]"
                            : "hover:bg-[var(--mn-hover)]"
                        }`}
                      >
                        <button
                          type="button"
                          aria-pressed={isSelected}
                          disabled={isBusy}
                          onClick={() =>
                            void loadVersionDetail(item.id, noteRelPath)
                          }
                          className="min-w-0 flex-1 px-2.5 py-2 pr-7 text-left disabled:pointer-events-none disabled:opacity-60"
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span
                              className={`inline-flex items-center rounded-md px-1.5 py-0.5 text-[10px] font-medium ${meta.badgeClass}`}
                            >
                              {meta.label}
                            </span>
                            <span className="text-[10px] text-[var(--mn-muted)] tabular-nums">
                              {formatByteSize(item.byte_len)}
                            </span>
                          </div>

                          <div
                            title={formatFullTimestamp(item.created_at)}
                            className="mt-1 flex items-center gap-1 text-[11px] font-medium text-[var(--mn-text)]"
                          >
                            <Clock
                              className="h-3 w-3 shrink-0 text-[var(--mn-muted)]"
                              strokeWidth={1.6}
                            />
                            <span className="truncate">{timeStr}</span>
                          </div>

                          {item.preview && (
                            <p className="mt-0.5 truncate text-[10.5px] text-[var(--mn-muted)]">
                              {item.preview}
                            </p>
                          )}
                        </button>

                        <button
                          type="button"
                          aria-label={deleteLabel}
                          title="Delete snapshot"
                          disabled={isBusy}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDeleteVersion(item);
                          }}
                          className="absolute top-2 right-1.5 inline-flex h-5 w-5 items-center justify-center rounded-md text-[var(--mn-muted)] opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:bg-red-500/12 hover:text-red-600 disabled:opacity-30 dark:hover:text-red-400"
                        >
                          <Trash2 className="h-3 w-3" strokeWidth={1.6} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="border-t border-[var(--mn-border)] px-3 py-2 text-[11px] text-[var(--mn-muted)]">
              Keeping up to {versionRetentionLimit} snapshots per note
            </div>
          </aside>

          {/* Right Preview & Restore Pane */}
          <div className="flex min-w-0 flex-1 flex-col bg-[var(--mn-bg)]">
            {selectedSummary ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--mn-border)] px-5 py-2.5">
                  <div className="flex min-w-0 items-center gap-2">
                    {selectedMeta && (
                      <span
                        className={`inline-flex items-center rounded-md px-1.5 py-0.5 text-[10.5px] font-medium ${selectedMeta.badgeClass}`}
                      >
                        {selectedMeta.label}
                      </span>
                    )}
                    <span className="truncate text-xs font-medium text-[var(--mn-text)]">
                      {formatFullTimestamp(selectedSummary.created_at)}
                    </span>
                    {viewMode === "diff" && detail && (
                      <span className="flex items-center gap-1.5 font-mono text-[11px] tabular-nums">
                        <span className="text-[#248a3d] dark:text-[#30d158]">
                          +{diffComputation.stats.additions}
                        </span>
                        <span className="text-[#d70015] dark:text-[#ff453a]">
                          -{diffComputation.stats.deletions}
                        </span>
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    <div
                      role="group"
                      aria-label="Preview mode"
                      className="inline-flex items-center rounded-lg border border-[var(--mn-border)] bg-[var(--mn-sidebar)] p-0.5"
                    >
                      <button
                        type="button"
                        aria-pressed={viewMode === "diff"}
                        onClick={() => setViewMode("diff")}
                        className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                          viewMode === "diff"
                            ? "bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] ring-1 ring-[var(--mn-border)]"
                            : "text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
                        }`}
                      >
                        <FileDiff className="h-3 w-3" strokeWidth={1.6} />
                        <span>Diff</span>
                      </button>
                      <button
                        type="button"
                        aria-pressed={viewMode === "content"}
                        onClick={() => setViewMode("content")}
                        className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                          viewMode === "content"
                            ? "bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] ring-1 ring-[var(--mn-border)]"
                            : "text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
                        }`}
                      >
                        <FileText className="h-3 w-3" strokeWidth={1.6} />
                        <span>Content</span>
                      </button>
                    </div>

                    <button
                      type="button"
                      disabled={isBusy || loadingDetail || !detail}
                      onClick={() => void handleRestoreVersion()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--mn-accent)] px-3 py-1.5 text-xs font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90 active:scale-[0.98] disabled:opacity-45"
                    >
                      {mutatingAction === "restore" ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.7} />
                      )}
                      <span>Restore Version</span>
                    </button>
                  </div>
                </div>

                {viewMode === "diff" && (
                  <div className="border-b border-[var(--mn-border)] bg-[var(--mn-elevated)]/50 px-5 py-1.5 text-[11px] text-[var(--mn-muted)]">
                    Comparing snapshot (-) against current note (+)
                  </div>
                )}

                <div className="flex-1 overflow-auto p-4">
                  {loadingDetail ? (
                    <div className="flex h-full items-center justify-center gap-2 text-xs text-[var(--mn-muted)]">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>Loading snapshot content...</span>
                    </div>
                  ) : !detail ? (
                    <div className="flex h-full items-center justify-center text-xs text-[var(--mn-muted)]">
                      Select a snapshot from the timeline to preview.
                    </div>
                  ) : viewMode === "content" ? (
                    <pre className="whitespace-pre-wrap break-words rounded-xl border border-[var(--mn-border)] bg-[var(--mn-elevated)]/40 p-4 font-mono text-xs leading-relaxed text-[var(--mn-text)]">
                      {detail.content}
                    </pre>
                  ) : diffComputation.unifiedDiff === "" ? (
                    <div className="flex h-full flex-col items-center justify-center gap-1.5 text-center text-xs text-[var(--mn-muted)]">
                      <FileDiff className="h-5 w-5 opacity-60" strokeWidth={1.5} />
                      <p className="font-medium text-[var(--mn-text-secondary)]">
                        Identical to current note
                      </p>
                      <p>No lines differ between this snapshot and your active buffer.</p>
                    </div>
                  ) : (
                    <div className="overflow-hidden rounded-xl border border-[var(--mn-border)] bg-[var(--mn-surface)] font-mono text-xs leading-relaxed">
                      {diffComputation.parsedFiles.map((file, fileIdx) =>
                        file.hunks.map((hunk, hunkIdx) => (
                          <div key={`${fileIdx}-${hunkIdx}`}>
                            <div className="border-b border-[var(--mn-border)]/60 bg-[var(--mn-elevated)]/65 px-3 py-1 text-[10.5px] text-[var(--mn-muted)]">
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
                                line.type === "add"
                                  ? "+"
                                  : line.type === "del"
                                    ? "-"
                                    : " ";
                              return (
                                <div
                                  key={lineIdx}
                                  data-diff-line={line.type}
                                  className={`flex whitespace-pre-wrap px-2.5 py-0.5 ${rowCls}`}
                                >
                                  <span className="w-8 shrink-0 select-none text-right opacity-50 tabular-nums">
                                    {line.oldLineNumber ?? ""}
                                  </span>
                                  <span className="w-8 shrink-0 select-none text-right opacity-50 tabular-nums">
                                    {line.newLineNumber ?? ""}
                                  </span>
                                  <span className="w-5 shrink-0 select-none text-center font-bold">
                                    {marker}
                                  </span>
                                  <span className="min-w-0 flex-1 break-all">
                                    {line.text || " "}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        )),
                      )}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-xs text-[var(--mn-muted)]">
                <History className="h-6 w-6 opacity-50" strokeWidth={1.5} />
                <p className="font-medium text-[var(--mn-text-secondary)]">
                  No version selected
                </p>
                <p className="max-w-xs leading-relaxed">
                  Save a manual snapshot at any time, or keep writing to capture
                  automatic checkpoints safely outside your Vault folder.
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
