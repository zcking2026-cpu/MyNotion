import {
  FileText,
  FolderOpen,
  FolderPlus,
  Moon,
  Sun,
} from "lucide-react";
import { useEffect, useState } from "react";
import {
  type AppHealthInfo,
  getAppHealth,
  isTauriRuntime,
  pickAndOpenMarkdownFiles,
  pickVaultFolder,
  toggleMaximizeWindow,
} from "../../lib/tauri";
import { useEditorStore } from "../../stores/editorStore";
import { useVaultStore } from "../../stores/vaultStore";
import { WindowControls } from "./WindowControls";

export function WelcomeScreen() {
  const recentVaults = useVaultStore((s) => s.recentVaults);
  const isLoadingVault = useVaultStore((s) => s.isLoadingVault);
  const vaultError = useVaultStore((s) => s.vaultError);
  const loadRecentVaults = useVaultStore((s) => s.loadRecentVaults);
  const openVault = useVaultStore((s) => s.openVault);
  const createStarterVault = useVaultStore((s) => s.createStarterVault);
  const openMarkdownTargets = useVaultStore((s) => s.openMarkdownTargets);

  const theme = useEditorStore((s) => s.theme);
  const toggleTheme = useEditorStore((s) => s.toggleTheme);
  const showToast = useEditorStore((s) => s.showToast);
  const statusToast = useEditorStore((s) => s.statusToast);
  const clearToast = useEditorStore((s) => s.clearToast);

  const [health, setHealth] = useState<AppHealthInfo | null>(null);
  const [manualMode, setManualMode] = useState<"open" | "create" | null>(null);
  const [manualPath, setManualPath] = useState("");

  useEffect(() => {
    void loadRecentVaults();
    if (!isTauriRuntime()) {
      return;
    }
    let cancelled = false;
    getAppHealth()
      .then((info) => {
        if (!cancelled) {
          setHealth(info);
        }
      })
      .catch(() => {
        // Ignore IPC errors outside Tauri runtime.
      });
    return () => {
      cancelled = true;
    };
  }, [loadRecentVaults]);

  const handleOpenFolder = async () => {
    const selected = await pickVaultFolder({
      title: "Open Existing Vault Folder",
      canCreateDirectories: false,
    });
    if (selected) {
      await openVault(selected).catch(() => {});
    } else if (!isTauriRuntime()) {
      setManualMode("open");
    }
  };

  const handleCreateVault = async () => {
    const selected = await pickVaultFolder({
      title: "Select Folder for New Starter Vault",
      canCreateDirectories: true,
    });
    if (selected) {
      await createStarterVault(selected).catch(() => {});
    } else if (!isTauriRuntime()) {
      setManualMode("create");
    }
  };

  const handleOpenMarkdownFile = async () => {
    try {
      const targets = await pickAndOpenMarkdownFiles();
      if (targets.length > 0) {
        await openMarkdownTargets(targets);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = manualPath.trim();
    if (!trimmed) {
      return;
    }
    if (manualMode === "create") {
      await createStarterVault(trimmed).catch(() => {});
    } else {
      await openVault(trimmed).catch(() => {});
    }
  };

  const handleTopBarDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, a, input")) {
      return;
    }
    void toggleMaximizeWindow().catch(() => {});
  };

  return (
    <main className="flex min-h-screen flex-col bg-[var(--mn-bg)] text-[var(--mn-text)]">
      {/* Ultra-minimal transparent draggable top strip */}
      <div
        data-tauri-drag-region
        onDoubleClick={handleTopBarDoubleClick}
        className="flex h-9 w-full shrink-0 items-center justify-end gap-1 px-3 select-none"
      >
        <button
          type="button"
          onClick={() => void toggleTheme()}
          aria-label="Toggle Light/Dark theme"
          className="inline-flex h-[26px] items-center gap-1.5 rounded-[7px] px-2.5 text-[12px] text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
        >
          {theme === "dark" ? (
            <>
              <Sun className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span>Light</span>
            </>
          ) : (
            <>
              <Moon className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span>Dark</span>
            </>
          )}
        </button>
        <WindowControls showDivider />
      </div>

      {statusToast && (
        <div
          role="status"
          className={`mn-animate-toast flex items-center justify-between border-y px-4 py-1.5 text-xs ${
            statusToast.kind === "error"
              ? "border-red-500/20 bg-red-500/8 text-red-700 dark:text-red-300"
              : statusToast.kind === "warning"
                ? "border-amber-500/20 bg-amber-500/10 text-amber-800 dark:text-amber-300"
                : "border-[var(--mn-border)] bg-[var(--mn-elevated)] text-[var(--mn-text-secondary)]"
          }`}
        >
          <span>{statusToast.message}</span>
          <button
            type="button"
            onClick={clearToast}
            className="ml-3 text-[11px] font-medium text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Airy centered editorial onboarding */}
      <div className="flex flex-1 flex-col items-center justify-center px-6 py-12">
        <div className="w-full max-w-2xl">
          <div className="mb-8 text-center">
            <h1 className="text-[32px] leading-[1.15] font-bold tracking-[-0.035em] text-[var(--mn-text)]">
              MyNotion
            </h1>
            <p className="mt-2 text-[14px] text-[var(--mn-muted)]">
              Local-First Markdown Workspace · Nested Pages · Databases · AI
            </p>
            <p className="mt-2.5 text-[13px] leading-relaxed text-[var(--mn-muted)]">
              Choose any local folder as your Vault. Notes stay clean{" "}
              <code className="rounded bg-[var(--mn-elevated)] px-1.5 py-0.5 text-[12px] text-[var(--mn-text-secondary)]">
                .md
              </code>{" "}
              files on disk while indexes live quietly in AppData.
            </p>
          </div>

          {vaultError && (
            <div
              role="alert"
              className="mb-4 rounded-xl border border-red-500/20 bg-red-500/8 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300"
            >
              {vaultError}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <button
              type="button"
              disabled={isLoadingVault}
              onClick={() => void handleOpenFolder()}
              className="flex items-center gap-3 rounded-xl border border-[var(--mn-border)] bg-[var(--mn-surface)] px-4 py-3.5 text-left transition-colors duration-150 hover:border-[var(--mn-border-strong)] hover:bg-[var(--mn-elevated)]/65 disabled:opacity-50"
            >
              <FolderOpen
                className="h-5 w-5 shrink-0 text-[var(--mn-accent)]"
                strokeWidth={1.6}
              />
              <span>
                <span className="block text-[13px] font-medium text-[var(--mn-text)]">
                  Open Existing Folder
                </span>
                <span className="mt-0.5 block text-[11.5px] text-[var(--mn-muted)]">
                  Index &amp; edit existing .md pages
                </span>
              </span>
            </button>

            <button
              type="button"
              disabled={isLoadingVault}
              onClick={() => void handleCreateVault()}
              className="flex items-center gap-3 rounded-xl border border-[var(--mn-border)] bg-[var(--mn-surface)] px-4 py-3.5 text-left transition-colors duration-150 hover:border-[var(--mn-border-strong)] hover:bg-[var(--mn-elevated)]/65 disabled:opacity-50"
            >
              <FolderPlus
                className="h-5 w-5 shrink-0 text-[var(--mn-muted)]"
                strokeWidth={1.6}
              />
              <span>
                <span className="block text-[13px] font-medium text-[var(--mn-text)]">
                  Create New Vault
                </span>
                <span className="mt-0.5 block text-[11.5px] text-[var(--mn-muted)]">
                  Start with sample nested pages
                </span>
              </span>
            </button>

            <button
              type="button"
              disabled={isLoadingVault}
              onClick={() => void handleOpenMarkdownFile()}
              className="flex items-center gap-3 rounded-xl border border-[var(--mn-border)] bg-[var(--mn-surface)] px-4 py-3.5 text-left transition-colors duration-150 hover:border-[var(--mn-border-strong)] hover:bg-[var(--mn-elevated)]/65 disabled:opacity-50"
            >
              <FileText
                className="h-5 w-5 shrink-0 text-[var(--mn-muted)]"
                strokeWidth={1.6}
              />
              <span>
                <span className="block text-[13px] font-medium text-[var(--mn-text)]">
                  Open .md File
                </span>
                <span className="mt-0.5 block text-[11.5px] text-[var(--mn-muted)]">
                  Edit a standalone Markdown file
                </span>
              </span>
            </button>
          </div>

          <div className="mt-3 flex items-center justify-end">
            <button
              type="button"
              onClick={() => setManualMode((m) => (m ? null : "open"))}
              className="text-[11.5px] text-[var(--mn-muted)] underline-offset-3 transition-colors hover:text-[var(--mn-text)] hover:underline"
            >
              {manualMode ? "Hide path input" : "Enter folder path manually..."}
            </button>
          </div>

          {manualMode && (
            <form
              onSubmit={(e) => void handleManualSubmit(e)}
              className="mt-3 flex gap-2"
            >
              <input
                type="text"
                value={manualPath}
                onChange={(e) => setManualPath(e.target.value)}
                placeholder="C:\\Users\\you\\Documents\\MyVault"
                aria-label="Vault folder path"
                className="min-w-0 flex-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-3 py-1.5 text-xs text-[var(--mn-text)] transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
              />
              <button
                type="submit"
                disabled={isLoadingVault}
                className="rounded-lg bg-[var(--mn-accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {manualMode === "create" ? "Create" : "Open"}
              </button>
            </form>
          )}

          {recentVaults.length > 0 && (
            <div className="mt-8">
              <div className="mb-2 px-1 text-[10.5px] font-semibold tracking-[0.06em] text-[var(--mn-muted)] uppercase">
                Recent Vaults
              </div>
              <ul className="divide-y divide-[var(--mn-border)] overflow-hidden rounded-xl border border-[var(--mn-border)] bg-[var(--mn-surface)]/50">
                {recentVaults.map((vault) => (
                  <li key={vault.vault_hash}>
                    <button
                      type="button"
                      disabled={isLoadingVault}
                      onClick={() => void openVault(vault.root_path).catch(() => {})}
                      className="flex w-full items-center justify-between px-3.5 py-2.5 text-left transition-colors hover:bg-[var(--mn-hover)] disabled:opacity-50"
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-[12.5px] font-medium text-[var(--mn-text)]">
                          {vault.display_name}
                        </span>
                        <span className="block truncate text-[11px] text-[var(--mn-muted)]">
                          {vault.root_path}
                        </span>
                      </span>
                      <span className="ml-3 shrink-0 text-[11.5px] text-[var(--mn-muted)]">
                        Open
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {health && (
            <p className="mt-8 text-center text-[11px] text-[var(--mn-muted)]/75">
              v{health.version} · {health.platform}
            </p>
          )}
        </div>
      </div>
    </main>
  );
}
