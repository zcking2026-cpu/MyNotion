import { Moon, Sun } from "lucide-react";
import { useRef } from "react";
import { useEditorStore } from "../../stores/editorStore";
import { useVaultStore } from "../../stores/vaultStore";

const VERSION_RETENTION_OPTIONS = [10, 30, 50, 100] as const;

export function GeneralSettings() {
  const theme = useEditorStore((s) => s.theme);
  const setTheme = useEditorStore((s) => s.setTheme);
  const tabsEnabled = useEditorStore((s) => s.tabsEnabled);
  const setTabsEnabled = useEditorStore((s) => s.setTabsEnabled);
  const versionRetentionLimit = useEditorStore((s) => s.versionRetentionLimit);
  const setVersionRetentionLimit = useEditorStore(
    (s) => s.setVersionRetentionLimit,
  );

  const togglingTabsRef = useRef(false);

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
      </div>
    </div>
  );
}
