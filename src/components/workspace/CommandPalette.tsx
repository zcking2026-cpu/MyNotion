import {
  ChevronLeft,
  ChevronRight,
  Columns2,
  Download,
  FilePlus,
  FileText,
  FolderOpen,
  History,
  ListTree,
  Moon,
  PanelLeft,
  Save,
  Search,
  Settings,
  Sparkles,
  Sun,
  Terminal,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  pickAndOpenMarkdownFiles,
  type SearchHit,
  searchNotes,
} from "../../lib/tauri";
import { formatShortcutLabel } from "../../lib/shortcuts";
import { useAiStore } from "../../stores/aiStore";
import { useEditorStore } from "../../stores/editorStore";
import { useVaultStore } from "../../stores/vaultStore";

export interface CommandPaletteProps {
  onOpenSettings?: () => void;
  onOpenHistory?: () => void;
  onOpenExport?: () => void;
}

interface PaletteCommand {
  id: string;
  label: string;
  shortcut?: string;
  icon: ReactNode;
  run: () => void | Promise<void>;
}

function renderHighlightedSnippet(rawSnippet: string): ReactNode {
  const parts = rawSnippet.split(/(<mark>.*?<\/mark>)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("<mark>") && part.endsWith("</mark>")) {
      return (
        <mark
          key={idx}
          className="rounded bg-[var(--mn-accent-soft)] px-0.5 font-medium text-[var(--mn-accent)]"
        >
          {part.slice(6, -7)}
        </mark>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

export function CommandPalette({
  onOpenSettings,
  onOpenHistory,
  onOpenExport,
}: CommandPaletteProps) {
  const commandPaletteOpen = useEditorStore((s) => s.commandPaletteOpen);
  const setCommandPaletteOpen = useEditorStore((s) => s.setCommandPaletteOpen);
  const theme = useEditorStore((s) => s.theme);
  const toggleTheme = useEditorStore((s) => s.toggleTheme);
  const toggleSidebar = useEditorStore((s) => s.toggleSidebar);
  const toggleRightDrawer = useEditorStore((s) => s.toggleRightDrawer);
  const cycleEditorViewMode = useEditorStore((s) => s.cycleEditorViewMode);
  const setFocusTitleTabId = useEditorStore((s) => s.setFocusTitleTabId);
  const showToast = useEditorStore((s) => s.showToast);
  const aiWorkspaceShortcut = useEditorStore((s) => s.aiWorkspaceShortcut);

  const vaultPath = useVaultStore((s) => s.vaultPath);
  const openTabs = useVaultStore((s) => s.openTabs);
  const activeTabId = useVaultStore((s) => s.activeTabId);
  const splitTabId = useVaultStore((s) => s.splitTabId);
  const focusedPane = useVaultStore((s) => s.focusedPane);
  const notesCatalog = useVaultStore((s) => s.notesCatalog);
  const openNoteTab = useVaultStore((s) => s.openNoteTab);
  const openMarkdownTargets = useVaultStore((s) => s.openMarkdownTargets);
  const createNote = useVaultStore((s) => s.createNote);
  const toggleSplitPane = useVaultStore((s) => s.toggleSplitPane);
  const flushSave = useVaultStore((s) => s.flushSave);
  const closeVault = useVaultStore((s) => s.closeVault);
  const navigateBack = useVaultStore((s) => s.navigateBack);
  const navigateForward = useVaultStore((s) => s.navigateForward);
  const openAiHub = useVaultStore((s) => s.openAiHub);

  const targetTabId =
    focusedPane === "split" && splitTabId ? splitTabId : activeTabId;
  const activeTab = openTabs.find((t) => t.id === targetTabId) ?? null;
  const isExternalActive = activeTab?.sourceKind === "external";

  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const selectedBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!commandPaletteOpen) {
      setQuery("");
      setSelectedIndex(0);
      return;
    }
    if (!vaultPath) {
      setHits([]);
      return;
    }

    const cleanQuery = query.trim().replace(/^>\s*/, "");
    const timer = setTimeout(() => {
      searchNotes({ text: cleanQuery || null, limit: 20 })
        .then((res) => setHits(res))
        .catch(() => setHits([]));
    }, 100);

    return () => clearTimeout(timer);
  }, [commandPaletteOpen, query, vaultPath]);

  const commands = useMemo<PaletteCommand[]>(() => {
    const list: PaletteCommand[] = [
      {
        id: "cmd:open-md-file",
        label: "Open .md File...",
        shortcut: "Ctrl+O",
        icon: <FileText className="h-4 w-4" strokeWidth={1.6} />,
        run: async () => {
          try {
            const targets = await pickAndOpenMarkdownFiles();
            if (targets.length > 0) {
              await openMarkdownTargets(targets);
            }
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err), "error");
          }
        },
      },
      {
        id: "cmd:editor-view-mode",
        label: "Switch Editor Mode (Visual / Split / Source)",
        shortcut: "Ctrl+Shift+M",
        icon: <Columns2 className="h-4 w-4" strokeWidth={1.6} />,
        run: async () => {
          await cycleEditorViewMode();
        },
      },
    ];

    if (vaultPath !== null) {
      list.push(
        {
          id: "cmd:ai-workspace",
          label: "Open AI Workspace",
          shortcut: formatShortcutLabel(aiWorkspaceShortcut),
          icon: <Sparkles className="h-4 w-4" strokeWidth={1.6} />,
          run: () => {
            openAiHub(useAiStore.getState().activeSessionId);
          },
        },
        {
          id: "cmd:new-note",
          label: "Create New Note",
          icon: <FilePlus className="h-4 w-4" strokeWidth={1.6} />,
          run: async () => {
            const created = await createNote("", "Untitled");
            if (created) {
              setFocusTitleTabId(created.id);
            }
          },
        },
      );
    }

    list.push(
      {
        id: "cmd:save",
        label: "Save All Open Notes",
        shortcut: "Ctrl+S",
        icon: <Save className="h-4 w-4" strokeWidth={1.6} />,
        run: async () => {
          await flushSave();
        },
      },
      {
        id: "cmd:nav-back",
        label: "Go Back",
        shortcut: "Alt+Left",
        icon: <ChevronLeft className="h-4 w-4" strokeWidth={1.6} />,
        run: async () => {
          await navigateBack();
        },
      },
      {
        id: "cmd:nav-forward",
        label: "Go Forward",
        shortcut: "Alt+Right",
        icon: <ChevronRight className="h-4 w-4" strokeWidth={1.6} />,
        run: async () => {
          await navigateForward();
        },
      },
      {
        id: "cmd:split",
        label: "Toggle Split Pane",
        shortcut: "Ctrl+\\",
        icon: <Columns2 className="h-4 w-4" strokeWidth={1.6} />,
        run: () => {
          toggleSplitPane();
        },
      },
      {
        id: "cmd:theme",
        label:
          theme === "dark" ? "Switch to Light Theme" : "Switch to Dark Theme",
        icon:
          theme === "dark" ? (
            <Sun className="h-4 w-4" strokeWidth={1.6} />
          ) : (
            <Moon className="h-4 w-4" strokeWidth={1.6} />
          ),
        run: async () => {
          await toggleTheme();
        },
      },
      {
        id: "cmd:sidebar",
        label: "Toggle Sidebar",
        icon: <PanelLeft className="h-4 w-4" strokeWidth={1.6} />,
        run: () => {
          toggleSidebar();
        },
      },
      {
        id: "cmd:outline",
        label: "Toggle Outline & Backlinks Drawer",
        icon: <ListTree className="h-4 w-4" strokeWidth={1.6} />,
        run: () => {
          toggleRightDrawer();
        },
      },
    );

    if (vaultPath !== null) {
      list.push({
        id: "cmd:switch-vault",
        label: "Switch Vault / Return to Welcome",
        icon: <FolderOpen className="h-4 w-4" strokeWidth={1.6} />,
        run: async () => {
          await closeVault();
        },
      });
    }

    if (onOpenHistory && !isExternalActive && vaultPath !== null) {
      list.push({
        id: "cmd:history",
        label: "Version History",
        icon: <History className="h-4 w-4" strokeWidth={1.6} />,
        run: () => {
          onOpenHistory();
        },
      });
    }

    if (onOpenExport && !isExternalActive && vaultPath !== null) {
      list.push({
        id: "cmd:export",
        label: "Export Current Note...",
        icon: <Download className="h-4 w-4" strokeWidth={1.6} />,
        run: () => {
          onOpenExport();
        },
      });
    }

    if (onOpenSettings) {
      list.push({
        id: "cmd:settings",
        label: "Open Settings",
        icon: <Settings className="h-4 w-4" strokeWidth={1.6} />,
        run: () => {
          onOpenSettings();
        },
      });
    }

    return list;
  }, [
    aiWorkspaceShortcut,
    closeVault,
    createNote,
    cycleEditorViewMode,
    flushSave,
    isExternalActive,
    navigateBack,
    navigateForward,
    onOpenExport,
    onOpenHistory,
    onOpenSettings,
    openAiHub,
    openMarkdownTargets,
    setFocusTitleTabId,
    showToast,
    theme,
    toggleRightDrawer,
    toggleSidebar,
    toggleSplitPane,
    toggleTheme,
    vaultPath,
  ]);

  const mergedNotes = useMemo(() => {
    const trimmed = query.trim();
    if (trimmed.startsWith(">")) {
      return [];
    }
    if (hits.length > 0) {
      return hits;
    }
    const needle = trimmed.toLowerCase();
    return notesCatalog
      .filter(
        (n) =>
          !needle ||
          n.title.toLowerCase().includes(needle) ||
          n.relPath.toLowerCase().includes(needle),
      )
      .slice(0, 20)
      .map(
        (n): SearchHit => ({
          rel_path: n.relPath,
          title: n.title,
          icon: null,
          snippet: n.relPath,
          score: 0,
          tags: [],
          frontmatter: {},
        }),
      );
  }, [hits, notesCatalog, query]);

  const filteredCommands = useMemo(() => {
    const trimmed = query.trim().replace(/^>\s*/, "").toLowerCase();
    if (!trimmed) {
      return commands;
    }
    return commands.filter((c) => c.label.toLowerCase().includes(trimmed));
  }, [commands, query]);

  type PaletteEntry =
    | { type: "note"; hit: SearchHit }
    | { type: "command"; cmd: PaletteCommand };

  const entries = useMemo<PaletteEntry[]>(() => {
    const noteEntries: PaletteEntry[] = mergedNotes.map((hit) => ({
      type: "note",
      hit,
    }));
    const cmdEntries: PaletteEntry[] = filteredCommands.map((cmd) => ({
      type: "command",
      cmd,
    }));
    if (query.trim().startsWith(">")) {
      return cmdEntries;
    }
    return [...noteEntries, ...cmdEntries];
  }, [mergedNotes, filteredCommands, query]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [entries.length, query]);

  useEffect(() => {
    if (!commandPaletteOpen) {
      return;
    }
    selectedBtnRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [commandPaletteOpen, selectedIndex, entries.length]);

  if (!commandPaletteOpen) {
    return null;
  }

  const executeEntry = (entry: PaletteEntry | undefined) => {
    if (!entry) {
      return;
    }
    setCommandPaletteOpen(false);
    if (entry.type === "note") {
      void openNoteTab(entry.hit.rel_path);
    } else {
      void entry.cmd.run();
    }
  };

  return (
    <div
      role="dialog"
      aria-label="Command Palette"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          setCommandPaletteOpen(false);
        }
      }}
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/25 px-4 pt-20 backdrop-blur-xs"
    >
      <div className="mn-animate-pop w-full max-w-xl overflow-hidden rounded-2xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] text-[var(--mn-text)] shadow-[var(--mn-shadow-lg)] backdrop-blur-md">
        <div className="flex items-center gap-2.5 border-b border-[var(--mn-border)] px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-[var(--mn-muted)]" strokeWidth={1.6} />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setCommandPaletteOpen(false);
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                setSelectedIndex((prev) =>
                  entries.length === 0 ? 0 : (prev + 1) % entries.length,
                );
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelectedIndex((prev) =>
                  entries.length === 0
                    ? 0
                    : (prev - 1 + entries.length) % entries.length,
                );
              } else if (e.key === "Enter") {
                e.preventDefault();
                executeEntry(entries[selectedIndex] ?? entries[0]);
              }
            }}
            placeholder="Search notes, tags, headings, or type > for commands..."
            aria-label="Search notes and commands"
            className="min-w-0 flex-1 bg-transparent text-[13.5px] placeholder:text-[var(--mn-muted)] focus:outline-none"
            autoFocus
          />
          <kbd className="rounded-md border border-[var(--mn-border)] bg-[var(--mn-elevated)]/80 px-1.5 py-0.5 font-mono text-[10px] text-[var(--mn-muted)]">
            ESC
          </kbd>
        </div>

        <div className="max-h-96 overflow-y-auto p-1.5">
          {entries.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-[var(--mn-muted)]">
              No matching notes or commands.
            </div>
          ) : (
            entries.map((entry, idx) => {
              const isSelected = idx === selectedIndex;
              if (entry.type === "note") {
                const { hit } = entry;
                return (
                  <button
                    key={`note:${hit.rel_path}`}
                    ref={isSelected ? selectedBtnRef : undefined}
                    type="button"
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => executeEntry(entry)}
                    className={`flex w-full items-start gap-2.5 rounded-[10px] px-3 py-2 text-left text-xs transition-colors ${
                      isSelected
                        ? "bg-[var(--mn-active)] text-[var(--mn-text)]"
                        : "hover:bg-[var(--mn-hover)]"
                    }`}
                  >
                    <span className="mt-0.5 shrink-0">
                      <FileText
                        className="h-4 w-4 text-[var(--mn-muted)]"
                        strokeWidth={1.6}
                      />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center justify-between gap-2">
                        <span className="truncate font-medium text-[var(--mn-text)]">
                          {hit.title}
                        </span>
                        <span className="shrink-0 text-[10.5px] text-[var(--mn-muted)]">
                          {hit.rel_path}
                        </span>
                      </span>
                      {hit.snippet && hit.snippet !== hit.rel_path && (
                        <span className="mt-0.5 block truncate text-[11px] text-[var(--mn-muted)]">
                          {renderHighlightedSnippet(hit.snippet)}
                        </span>
                      )}
                      {hit.tags.length > 0 && (
                        <span className="mt-1 flex flex-wrap gap-1">
                          {hit.tags.slice(0, 4).map((tag) => (
                            <span
                              key={tag}
                              className="rounded-md bg-[var(--mn-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--mn-muted)]"
                            >
                              #{tag}
                            </span>
                          ))}
                        </span>
                      )}
                    </span>
                  </button>
                );
              }

              const { cmd } = entry;
              return (
                <button
                  key={cmd.id}
                  ref={isSelected ? selectedBtnRef : undefined}
                  type="button"
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => executeEntry(entry)}
                  className={`flex w-full items-center justify-between rounded-[10px] px-3 py-2 text-left text-xs transition-colors ${
                    isSelected
                      ? "bg-[var(--mn-active)] text-[var(--mn-text)]"
                      : "hover:bg-[var(--mn-hover)]"
                  }`}
                >
                  <span className="flex items-center gap-2.5">
                    <span className="text-[var(--mn-muted)]">{cmd.icon}</span>
                    <span className="font-medium text-[var(--mn-text)]">
                      {cmd.label}
                    </span>
                  </span>
                  <span className="flex items-center gap-1.5 text-[10px] text-[var(--mn-muted)]">
                    {cmd.shortcut && (
                      <kbd className="rounded-md border border-[var(--mn-border)] bg-[var(--mn-elevated)]/80 px-1.5 py-0.5 font-mono">
                        {cmd.shortcut}
                      </kbd>
                    )}
                    <Terminal className="h-3 w-3 opacity-45" />
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
