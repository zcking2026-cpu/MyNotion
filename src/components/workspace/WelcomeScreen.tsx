import {
  BookOpen,
  Clock,
  FolderOpen,
  FolderPlus,
  Moon,
  Sun,
} from "lucide-react";
import { useEffect, useState } from "react";
import { getAppHealth, isTauriRuntime, pickVaultFolder, type AppHealthInfo } from "../../lib/tauri";
import { useEditorStore } from "../../stores/editorStore";
import { useVaultStore } from "../../stores/vaultStore";

export function WelcomeScreen() {
  const recentVaults = useVaultStore((s) => s.recentVaults);
  const isLoadingVault = useVaultStore((s) => s.isLoadingVault);
  const vaultError = useVaultStore((s) => s.vaultError);
  const loadRecentVaults = useVaultStore((s) => s.loadRecentVaults);
  const openVault = useVaultStore((s) => s.openVault);
  const createStarterVault = useVaultStore((s) => s.createStarterVault);

  const theme = useEditorStore((s) => s.theme);
  const toggleTheme = useEditorStore((s) => s.toggleTheme);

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

  return (
    <main className="relative flex min-h-screen flex-col items-center justify-center bg-[var(--mn-bg)] px-6 py-10 text-[var(--mn-text)]">
      <button
        type="button"
        onClick={() => void toggleTheme()}
        aria-label="Toggle Light/Dark theme"
        className="absolute top-5 right-5 inline-flex items-center gap-1.5 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-3 py-1.5 text-xs text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
      >
        {theme === "dark" ? (
          <>
            <Sun className="h-3.5 w-3.5" />
            <span>Light</span>
          </>
        ) : (
          <>
            <Moon className="h-3.5 w-3.5" />
            <span>Dark</span>
          </>
        )}
      </button>

      <div className="w-full max-w-lg rounded-2xl border border-[var(--mn-border)] bg-[var(--mn-surface)] p-8 shadow-sm">
        <div className="mb-5 flex items-center gap-3.5">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-[var(--mn-accent)] text-[var(--mn-accent-fg)] shadow-xs">
            <BookOpen className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-xl font-semibold tracking-tight">MyNotion</h1>
            <p className="text-xs text-[var(--mn-muted)]">
              Local-First Markdown Workspace · Notion Blocks · Databases · AI &amp; MCP
            </p>
          </div>
        </div>

        <p className="mb-6 text-sm leading-relaxed text-[var(--mn-muted)]">
          Choose any local folder as your Markdown Vault. Notes stay clean{" "}
          <code className="rounded bg-[var(--mn-hover)] px-1 py-0.5 text-xs">.md</code>{" "}
          files on disk while indexes live cleanly in AppData.
        </p>

        {vaultError && (
          <div
            role="alert"
            className="mb-4 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-800 dark:bg-red-950/60 dark:text-red-200"
          >
            {vaultError}
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <button
            type="button"
            disabled={isLoadingVault}
            onClick={() => void handleOpenFolder()}
            className="flex items-center gap-3 rounded-xl border border-[var(--mn-border)] bg-[var(--mn-bg)] px-4 py-3 text-left transition-colors hover:bg-[var(--mn-hover)] disabled:opacity-50"
          >
            <FolderOpen className="h-5 w-5 shrink-0 text-blue-600 dark:text-blue-400" />
            <span>
              <span className="block text-sm font-medium">Open Existing Folder</span>
              <span className="block text-[11px] text-[var(--mn-muted)]">
                Index &amp; edit existing .md notes
              </span>
            </span>
          </button>

          <button
            type="button"
            disabled={isLoadingVault}
            onClick={() => void handleCreateVault()}
            className="flex items-center gap-3 rounded-xl border border-[var(--mn-border)] bg-[var(--mn-bg)] px-4 py-3 text-left transition-colors hover:bg-[var(--mn-hover)] disabled:opacity-50"
          >
            <FolderPlus className="h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <span>
              <span className="block text-sm font-medium">Create New Vault</span>
              <span className="block text-[11px] text-[var(--mn-muted)]">
                Start with 3 sample Notion notes
              </span>
            </span>
          </button>
        </div>

        <div className="mt-3 flex items-center justify-end">
          <button
            type="button"
            onClick={() => setManualMode((m) => (m ? null : "open"))}
            className="text-[11px] text-[var(--mn-muted)] underline-offset-2 hover:underline"
          >
            {manualMode ? "Hide path input" : "Enter folder path manually..."}
          </button>
        </div>

        {manualMode && (
          <form onSubmit={(e) => void handleManualSubmit(e)} className="mt-3 flex gap-2">
            <input
              type="text"
              value={manualPath}
              onChange={(e) => setManualPath(e.target.value)}
              placeholder="C:\\Users\\you\\Documents\\MyVault"
              aria-label="Vault folder path"
              className="min-w-0 flex-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-bg)] px-3 py-1.5 text-xs focus:border-blue-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={isLoadingVault}
              className="rounded-lg bg-[var(--mn-accent)] px-3 py-1.5 text-xs font-medium text-[var(--mn-accent-fg)] hover:opacity-90"
            >
              {manualMode === "create" ? "Create" : "Open"}
            </button>
          </form>
        )}

        {recentVaults.length > 0 && (
          <div className="mt-6 border-t border-[var(--mn-border)] pt-4">
            <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-[var(--mn-muted)]">
              <Clock className="h-3.5 w-3.5" />
              <span>Recent Vaults</span>
            </div>
            <ul className="space-y-1">
              {recentVaults.map((vault) => (
                <li key={vault.vault_hash}>
                  <button
                    type="button"
                    disabled={isLoadingVault}
                    onClick={() => void openVault(vault.root_path).catch(() => {})}
                    className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--mn-hover)]"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-xs font-medium">
                        {vault.display_name}
                      </span>
                      <span className="block truncate text-[11px] text-[var(--mn-muted)]">
                        {vault.root_path}
                      </span>
                    </span>
                    <span className="ml-3 shrink-0 text-[11px] text-[var(--mn-muted)]">
                      Open
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {health && (
          <p className="mt-5 text-[11px] text-[var(--mn-muted)]">
            v{health.version} · {health.platform}
          </p>
        )}
      </div>
    </main>
  );
}
