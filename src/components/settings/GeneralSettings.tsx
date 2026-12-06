import { AlertCircle, ExternalLink, Keyboard, Moon, RotateCcw, Sun } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  DEFAULT_AI_WORKSPACE_SHORTCUT,
  DEFAULT_IN_NOTE_AI_SHORTCUT,
  formatShortcutLabel,
  shortcutFromKeyboardEvent,
  validateAiShortcut,
} from "../../lib/shortcuts";
import {
  getMarkdownAssociationStatus,
  openWindowsDefaultAppsSettings,
  registerMarkdownAssociation,
  unregisterMarkdownAssociation,
  type MarkdownAssociationStatus,
} from "../../lib/tauri";
import { useEditorStore } from "../../stores/editorStore";
import { useVaultStore } from "../../stores/vaultStore";

const VERSION_RETENTION_OPTIONS = [10, 30, 50, 100] as const;

type ShortcutTarget = "ai_workspace" | "in_note_ai";

function formatErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) {
    return err.message;
  }
  if (typeof err === "string" && err.trim()) {
    return err;
  }
  return fallback;
}

export function GeneralSettings() {
  const theme = useEditorStore((s) => s.theme);
  const setTheme = useEditorStore((s) => s.setTheme);
  const tabsEnabled = useEditorStore((s) => s.tabsEnabled);
  const setTabsEnabled = useEditorStore((s) => s.setTabsEnabled);
  const versionRetentionLimit = useEditorStore((s) => s.versionRetentionLimit);
  const setVersionRetentionLimit = useEditorStore(
    (s) => s.setVersionRetentionLimit,
  );
  const aiWorkspaceShortcut = useEditorStore((s) => s.aiWorkspaceShortcut);
  const inNoteAiShortcut = useEditorStore((s) => s.inNoteAiShortcut);
  const setAiWorkspaceShortcut = useEditorStore(
    (s) => s.setAiWorkspaceShortcut,
  );
  const setInNoteAiShortcut = useEditorStore((s) => s.setInNoteAiShortcut);
  const resetAiShortcuts = useEditorStore((s) => s.resetAiShortcuts);

  const togglingTabsRef = useRef(false);
  const assocBusyRef = useRef(false);
  const mountedRef = useRef(true);
  const [assocStatus, setAssocStatus] =
    useState<MarkdownAssociationStatus | null>(null);
  const [assocBusy, setAssocBusy] = useState(false);
  const [assocError, setAssocError] = useState<string | null>(null);
  const [recordingTarget, setRecordingTarget] = useState<ShortcutTarget | null>(
    null,
  );
  const [shortcutError, setShortcutError] = useState<{
    target: ShortcutTarget;
    message: string;
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    void getMarkdownAssociationStatus()
      .then((status) => {
        if (!active) {
          return;
        }
        setAssocStatus((prev) =>
          prev === null && !status.supported ? prev : status,
        );
      })
      .catch((err: unknown) => {
        if (active) {
          setAssocError(
            formatErrorMessage(
              err,
              "Failed to check Windows Markdown file association status.",
            ),
          );
        }
      });
    return () => {
      active = false;
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!recordingTarget) {
      return;
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.key === "Process") {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation?.();

      if (e.key === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        setRecordingTarget(null);
        setShortcutError(null);
        return;
      }

      const candidate = shortcutFromKeyboardEvent(e);
      if (!candidate) {
        return;
      }

      const otherShortcut =
        recordingTarget === "ai_workspace"
          ? inNoteAiShortcut
          : aiWorkspaceShortcut;
      const validation = validateAiShortcut(candidate, otherShortcut);
      if (!validation.valid || !validation.normalized) {
        setShortcutError({
          target: recordingTarget,
          message: validation.error ?? "Invalid keyboard shortcut.",
        });
        return;
      }

      setShortcutError(null);
      const target = recordingTarget;
      setRecordingTarget(null);
      if (target === "ai_workspace") {
        void setAiWorkspaceShortcut(validation.normalized);
      } else {
        void setInNoteAiShortcut(validation.normalized);
      }
    };

    const onWindowBlur = () => {
      setRecordingTarget(null);
      setShortcutError(null);
    };

    window.addEventListener("keydown", onKeyDown, { capture: true });
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown, { capture: true });
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [
    aiWorkspaceShortcut,
    inNoteAiShortcut,
    recordingTarget,
    setAiWorkspaceShortcut,
    setInNoteAiShortcut,
  ]);

  const shortcutRows = [
    {
      target: "ai_workspace" as const,
      title: "Open AI Workspace",
      description: "Toggle the full-canvas AI Workspace from anywhere.",
      value: aiWorkspaceShortcut,
      otherValue: inNoteAiShortcut,
      defaultValue: DEFAULT_AI_WORKSPACE_SHORTCUT,
      setValue: setAiWorkspaceShortcut,
      buttonLabel: "Open AI Workspace shortcut",
      resetLabel: "Reset Open AI Workspace shortcut",
    },
    {
      target: "in_note_ai" as const,
      title: "In-Note AI",
      description: "Summon the inline AI assistant inside any open note.",
      value: inNoteAiShortcut,
      otherValue: aiWorkspaceShortcut,
      defaultValue: DEFAULT_IN_NOTE_AI_SHORTCUT,
      setValue: setInNoteAiShortcut,
      buttonLabel: "In-Note AI shortcut",
      resetLabel: "Reset In-Note AI shortcut",
    },
  ];

  const handleToggleRecording = (target: ShortcutTarget) => {
    setShortcutError(null);
    setRecordingTarget((prev) => (prev === target ? null : target));
  };

  const handleResetRow = (
    row: (typeof shortcutRows)[number],
  ) => {
    setRecordingTarget(null);
    const validation = validateAiShortcut(row.defaultValue, row.otherValue);
    if (!validation.valid) {
      setShortcutError({
        target: row.target,
        message:
          validation.error ??
          "Default shortcut conflicts with the other AI shortcut.",
      });
      return;
    }
    setShortcutError(null);
    void row.setValue(row.defaultValue);
  };

  const hasCustomShortcuts =
    aiWorkspaceShortcut !== DEFAULT_AI_WORKSPACE_SHORTCUT ||
    inNoteAiShortcut !== DEFAULT_IN_NOTE_AI_SHORTCUT;

  const handleToggleTabs = async () => {
    if (togglingTabsRef.current) {
      return;
    }
    togglingTabsRef.current = true;
    try {
      const nextEnabled = !tabsEnabled;
      await setTabsEnabled(nextEnabled);
      if (!nextEnabled) {
        await useVaultStore.getState().collapseTabsToActive();
      }
    } finally {
      togglingTabsRef.current = false;
    }
  };

  const handleRegisterAssociation = async () => {
    if (assocBusyRef.current) {
      return;
    }
    assocBusyRef.current = true;
    setAssocBusy(true);
    setAssocError(null);
    try {
      const next = await registerMarkdownAssociation();
      if (mountedRef.current) {
        setAssocStatus(next);
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        setAssocError(
          formatErrorMessage(
            err,
            "Failed to register MyNotion for .md and .markdown files.",
          ),
        );
      }
    } finally {
      assocBusyRef.current = false;
      if (mountedRef.current) {
        setAssocBusy(false);
      }
    }
  };

  const handleUnregisterAssociation = async () => {
    if (assocBusyRef.current) {
      return;
    }
    assocBusyRef.current = true;
    setAssocBusy(true);
    setAssocError(null);
    try {
      const next = await unregisterMarkdownAssociation();
      if (mountedRef.current) {
        setAssocStatus(next);
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        setAssocError(
          formatErrorMessage(
            err,
            "Failed to unregister MyNotion file associations.",
          ),
        );
      }
    } finally {
      assocBusyRef.current = false;
      if (mountedRef.current) {
        setAssocBusy(false);
      }
    }
  };

  const handleOpenDefaultApps = async () => {
    if (assocBusyRef.current) {
      return;
    }
    assocBusyRef.current = true;
    setAssocBusy(true);
    setAssocError(null);
    try {
      await openWindowsDefaultAppsSettings();
    } catch (err: unknown) {
      if (mountedRef.current) {
        setAssocError(
          formatErrorMessage(err, "Failed to open Windows Default Apps settings."),
        );
      }
    } finally {
      assocBusyRef.current = false;
      if (mountedRef.current) {
        setAssocBusy(false);
      }
    }
  };

  const showAssociationRow = Boolean(assocStatus?.supported) || assocError !== null;
  const assocPathChanged = Boolean(
    assocStatus?.registered && !assocStatus.path_matches_current,
  );
  const assocBadgeLabel = assocStatus?.registered
    ? assocStatus.path_matches_current
      ? "Registered"
      : "Path changed — update needed"
    : "Not registered";
  const assocBadgeClass = assocStatus?.registered
    ? assocStatus.path_matches_current
      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
      : "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400"
    : "border-[var(--mn-border)] bg-[var(--mn-sidebar)] text-[var(--mn-muted)]";

  return (
    <div className="space-y-5">
      <div>
        <h3 className="text-sm font-semibold tracking-[-0.01em] text-[var(--mn-text)]">
          General
        </h3>
        <p className="mt-0.5 text-xs text-[var(--mn-muted)]">
          Appearance and workspace navigation preferences across all Vaults.
        </p>
      </div>

      <div className="divide-y divide-[var(--mn-border)] rounded-xl border border-[var(--mn-border)] bg-[var(--mn-elevated)]/50">
        {/* Appearance Row */}
        <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="text-[13px] font-medium text-[var(--mn-text)]">
              Appearance
            </div>
            <p className="text-xs text-[var(--mn-muted)]">
              Switch between Light and Dark editorial surfaces.
            </p>
          </div>

          <div
            role="group"
            aria-label="Appearance"
            className="inline-flex shrink-0 items-center rounded-lg border border-[var(--mn-border)] bg-[var(--mn-sidebar)] p-0.5"
          >
            <button
              type="button"
              aria-pressed={theme === "light"}
              onClick={() => void setTheme("light")}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition-colors duration-150 ${
                theme === "light"
                  ? "bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] ring-1 ring-[var(--mn-border)]"
                  : "text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
              }`}
            >
              <Sun className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span>Light</span>
            </button>
            <button
              type="button"
              aria-pressed={theme === "dark"}
              onClick={() => void setTheme("dark")}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition-colors duration-150 ${
                theme === "dark"
                  ? "bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] ring-1 ring-[var(--mn-border)]"
                  : "text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
              }`}
            >
              <Moon className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span>Dark</span>
            </button>
          </div>
        </div>

        {/* Navigation Tabs Row */}
        <div className="flex items-center justify-between gap-4 px-4 py-3.5">
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="text-[13px] font-medium text-[var(--mn-text)]">
              Navigation Tabs
            </div>
            <p className="text-xs leading-relaxed text-[var(--mn-muted)]">
              Show open pages as tabs in the top bar. When off, clicking a page
              replaces the current view with Notion-style breadcrumbs.
            </p>
          </div>

          <button
            type="button"
            role="switch"
            aria-label="Navigation Tabs"
            aria-checked={tabsEnabled}
            onClick={() => void handleToggleTabs()}
            className={`relative inline-flex h-[22px] w-10 shrink-0 cursor-pointer items-center rounded-full p-0.5 transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-[var(--mn-accent)]/40 focus-visible:outline-none ${
              tabsEnabled
                ? "bg-[var(--mn-accent)]"
                : "bg-[var(--mn-border-strong)]"
            }`}
          >
            <span
              aria-hidden="true"
              className={`inline-block h-[18px] w-[18px] rounded-full bg-[var(--mn-accent-fg)] shadow-[var(--mn-shadow-sm)] transition-transform duration-150 ${
                tabsEnabled ? "translate-x-[18px]" : "translate-x-0"
              }`}
            />
          </button>
        </div>

        {/* Version History Limit Row */}
        <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="text-[13px] font-medium text-[var(--mn-text)]">
              Version History Limit
            </div>
            <p className="text-xs leading-relaxed text-[var(--mn-muted)]">
              Maximum deduplicated snapshots retained per note in local AppData
              (default 30).
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {!VERSION_RETENTION_OPTIONS.includes(
              versionRetentionLimit as (typeof VERSION_RETENTION_OPTIONS)[number],
            ) && (
              <span
                aria-label={`Active custom limit ${versionRetentionLimit}`}
                className="inline-flex items-center rounded-md border border-[var(--mn-accent)]/30 bg-[var(--mn-accent-soft)] px-2 py-1 text-xs font-medium text-[var(--mn-accent)] tabular-nums"
              >
                Custom ({versionRetentionLimit})
              </span>
            )}
            <div
              role="group"
              aria-label="Version History Limit"
              className="inline-flex shrink-0 items-center rounded-lg border border-[var(--mn-border)] bg-[var(--mn-sidebar)] p-0.5"
            >
              {VERSION_RETENTION_OPTIONS.map((limit) => {
                const selected = versionRetentionLimit === limit;
                return (
                  <button
                    key={limit}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => void setVersionRetentionLimit(limit)}
                    className={`min-w-[40px] rounded-md px-2.5 py-1 text-xs font-medium tabular-nums transition-colors duration-150 active:scale-[0.98] ${
                      selected
                        ? "bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] ring-1 ring-[var(--mn-border)]"
                        : "text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
                    }`}
                  >
                    {limit}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Windows Markdown File Association Row */}
        {showAssociationRow && (
          <div className="space-y-3 px-4 py-3.5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[13px] font-medium text-[var(--mn-text)]">
                    Markdown File Association (Windows)
                  </span>
                  {assocStatus?.supported && (
                    <span
                      className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium ${assocBadgeClass}`}
                    >
                      {assocBadgeLabel}
                    </span>
                  )}
                </div>
                <p className="text-xs leading-relaxed text-[var(--mn-muted)]">
                  Right-click &ldquo;Open with → MyNotion&rdquo; works immediately
                  after registering (per-user, no admin required). Use Windows
                  Default Apps to set MyNotion as your double-click default for{" "}
                  <code className="font-mono text-[11px]">.md</code> and{" "}
                  <code className="font-mono text-[11px]">.markdown</code> files.
                </p>
                {assocPathChanged && assocStatus?.registered_exe_path && (
                  <p className="truncate font-mono text-[11px] text-[var(--mn-muted)]">
                    Registered: {assocStatus.registered_exe_path}
                  </p>
                )}
              </div>
            </div>

            {assocStatus?.supported && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={assocBusy}
                  onClick={() => void handleRegisterAssociation()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--mn-accent)] px-3 py-1.5 text-xs font-medium text-[var(--mn-accent-fg)] shadow-[var(--mn-shadow-sm)] transition-opacity duration-150 hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <span>
                    {assocPathChanged
                      ? "Update registration"
                      : "Register for .md & .markdown"}
                  </span>
                </button>
                {assocStatus.registered && (
                  <button
                    type="button"
                    disabled={assocBusy}
                    onClick={() => void handleUnregisterAssociation()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] px-3 py-1.5 text-xs font-medium text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] transition-colors duration-150 hover:bg-[var(--mn-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span>Unregister</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={assocBusy}
                  onClick={() => void handleOpenDefaultApps()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] px-3 py-1.5 text-xs font-medium text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] transition-colors duration-150 hover:bg-[var(--mn-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.6} />
                  <span>Open Default Apps</span>
                </button>
              </div>
            )}

            {assocError && (
              <div
                role="alert"
                className="flex items-center gap-1.5 text-xs text-[#d70015] dark:text-[#ff453a]"
              >
                <AlertCircle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
                <span>{assocError}</span>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Keyboard Shortcuts Section */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Keyboard
              className="h-3.5 w-3.5 text-[var(--mn-muted)]"
              strokeWidth={1.6}
            />
            <h4 className="text-xs font-semibold tracking-[-0.01em] text-[var(--mn-text)]">
              Keyboard Shortcuts
            </h4>
          </div>
          {hasCustomShortcuts && (
            <button
              type="button"
              onClick={() => {
                setRecordingTarget(null);
                setShortcutError(null);
                void resetAiShortcuts();
              }}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              <RotateCcw className="h-3 w-3" strokeWidth={1.6} />
              <span>Reset defaults</span>
            </button>
          )}
        </div>

        <div className="divide-y divide-[var(--mn-border)] rounded-xl border border-[var(--mn-border)] bg-[var(--mn-elevated)]/50">
          {shortcutRows.map((row) => {
            const isRecording = recordingTarget === row.target;
            return (
              <div
                key={row.target}
                className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="text-[13px] font-medium text-[var(--mn-text)]">
                    {row.title}
                  </div>
                  <p className="text-xs leading-relaxed text-[var(--mn-muted)]">
                    {row.description}
                  </p>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    aria-label={row.buttonLabel}
                    data-shortcut-recording={isRecording ? "true" : "false"}
                    onClick={() => handleToggleRecording(row.target)}
                    className={`inline-flex min-w-[110px] items-center justify-center rounded-lg border px-2.5 py-1 font-mono text-xs font-medium transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-[var(--mn-accent)]/40 focus-visible:outline-none ${
                      isRecording
                        ? "border-[var(--mn-accent)] bg-[var(--mn-accent-soft)] text-[var(--mn-accent)] ring-2 ring-[var(--mn-accent)]/20"
                        : "border-[var(--mn-border-strong)] bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] hover:border-[var(--mn-accent)]/50"
                    }`}
                  >
                    {isRecording
                      ? "Press shortcut... (Esc to cancel)"
                      : formatShortcutLabel(row.value)}
                  </button>
                  {row.value !== row.defaultValue && (
                    <button
                      type="button"
                      aria-label={row.resetLabel}
                      onClick={() => handleResetRow(row)}
                      className="rounded-md px-2 py-1 text-[11px] font-medium text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                    >
                      Reset
                    </button>
                  )}
                </div>
              </div>
            );
          })}

          {shortcutError && (
            <div
              role="alert"
              className="flex items-center gap-1.5 px-4 py-2.5 text-xs text-[#d70015] dark:text-[#ff453a]"
            >
              <AlertCircle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
              <span>{shortcutError.message}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
