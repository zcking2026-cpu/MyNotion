import { Link2, ListTree, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { parseFrontmatter } from "../../lib/markdown";
import { type BacklinkHit, getBacklinks } from "../../lib/tauri";
import {
  scrollToEditorHeading,
  useEditorStore,
} from "../../stores/editorStore";
import { useVaultStore } from "../../stores/vaultStore";

function computeBodyStats(rawContent: string): { words: number; chars: number } {
  const { body } = parseFrontmatter(rawContent);
  const trimmed = body.trim();
  if (!trimmed) {
    return { words: 0, chars: 0 };
  }
  const words = trimmed.split(/\s+/).filter(Boolean).length;
  return { words, chars: trimmed.length };
}

export function OutlineBacklinksDrawer() {
  const openTabs = useVaultStore((s) => s.openTabs);
  const activeTabId = useVaultStore((s) => s.activeTabId);
  const splitTabId = useVaultStore((s) => s.splitTabId);
  const focusedPane = useVaultStore((s) => s.focusedPane);
  const openNoteTab = useVaultStore((s) => s.openNoteTab);
  const lastFsSyncAt = useVaultStore((s) => s.lastFsSyncAt);

  const rightDrawerOpen = useEditorStore((s) => s.rightDrawerOpen);
  const rightDrawerTab = useEditorStore((s) => s.rightDrawerTab);
  const setRightDrawerTab = useEditorStore((s) => s.setRightDrawerTab);
  const setRightDrawerOpen = useEditorStore((s) => s.setRightDrawerOpen);
  const headingsByTab = useEditorStore((s) => s.headingsByTab);

  const targetTabId =
    focusedPane === "split" && splitTabId ? splitTabId : activeTabId;
  const activeTab = openTabs.find((t) => t.id === targetTabId) ?? null;

  const [backlinks, setBacklinks] = useState<BacklinkHit[]>([]);
  const [loadingBacklinks, setLoadingBacklinks] = useState(false);

  const relPath = activeTab?.relPath ?? null;
  const isExternalActive = activeTab?.sourceKind === "external";
  const lastSavedAt = activeTab?.lastSavedAt ?? null;
  const activeContent = activeTab?.content ?? "";

  const stats = useMemo(
    () => computeBodyStats(activeContent),
    [activeContent],
  );

  useEffect(() => {
    if (!relPath || isExternalActive) {
      setBacklinks([]);
      setLoadingBacklinks(false);
      return;
    }
    if (!rightDrawerOpen) {
      return;
    }
    let cancelled = false;
    setLoadingBacklinks(true);
    getBacklinks(relPath)
      .then((hits) => {
        if (!cancelled) {
          setBacklinks(hits);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setBacklinks([]);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingBacklinks(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [rightDrawerOpen, relPath, isExternalActive, lastSavedAt, lastFsSyncAt]);

  if (!rightDrawerOpen) {
    return null;
  }

  const headings = activeTab ? (headingsByTab[activeTab.id] ?? []) : [];

  return (
    <aside
      aria-label="Outline and Backlinks"
      className="mn-animate-slide-right flex w-72 shrink-0 flex-col border-l border-[var(--mn-border)] bg-[var(--mn-sidebar)] text-xs text-[var(--mn-text)]"
    >
      {/* Segmented Switcher & Close */}
      <div className="flex h-[38px] items-center justify-between border-b border-[var(--mn-border)] px-2.5">
        <div className="inline-flex items-center rounded-lg border border-[var(--mn-border)] bg-[var(--mn-elevated)]/70 p-0.5">
          <button
            type="button"
            aria-pressed={rightDrawerTab === "outline"}
            onClick={() => setRightDrawerTab("outline")}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium transition-colors duration-150 ${
              rightDrawerTab === "outline"
                ? "bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)]"
                : "text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
            }`}
          >
            <ListTree className="h-3 w-3" strokeWidth={1.6} />
            <span>Outline</span>
          </button>
          <button
            type="button"
            aria-pressed={rightDrawerTab === "backlinks"}
            onClick={() => setRightDrawerTab("backlinks")}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium transition-colors duration-150 ${
              rightDrawerTab === "backlinks"
                ? "bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)]"
                : "text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
            }`}
          >
            <Link2 className="h-3 w-3" strokeWidth={1.6} />
            <span>Backlinks ({backlinks.length})</span>
          </button>
        </div>

        <button
          type="button"
          aria-label="Close drawer"
          onClick={() => setRightDrawerOpen(false)}
          className="rounded-md p-1 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
        >
          <X className="h-3.5 w-3.5" strokeWidth={1.6} />
        </button>
      </div>

      {/* Quiet Note Header & Word/Char Stats */}
      {activeTab && (
        <div
          data-testid="outline-note-stats"
          className="flex items-center justify-between border-b border-[var(--mn-border)] px-3 py-1.5 text-[11px] text-[var(--mn-muted)]"
        >
          <span className="truncate font-medium text-[var(--mn-text-secondary)]">
            {activeTab.title || "Untitled"}
          </span>
          <span className="ml-2 shrink-0 tabular-nums">
            {stats.words} {stats.words === 1 ? "word" : "words"} · {stats.chars}{" "}
            chars
          </span>
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-3">
        {!activeTab ? (
          <p className="py-6 text-center text-[var(--mn-muted)]">
            Open a note to view its outline and backlinks.
          </p>
        ) : rightDrawerTab === "outline" ? (
          headings.length === 0 ? (
            <p className="py-6 text-center leading-relaxed text-[var(--mn-muted)]">
              No headings yet. Add # H1–H6 headings to generate a table of
              contents.
            </p>
          ) : (
            <nav aria-label="Document Outline" className="space-y-0.5">
              {headings.map((h) => {
                const levelTone =
                  h.level === 1
                    ? "text-[12.5px] font-medium text-[var(--mn-text)]"
                    : h.level === 2
                      ? "text-[12.5px] text-[var(--mn-text-secondary)]"
                      : h.level === 3
                        ? "text-[12px] text-[var(--mn-muted)]"
                        : h.level === 4
                          ? "text-[11.5px] text-[var(--mn-muted)]"
                          : h.level === 5
                            ? "text-[11px] text-[var(--mn-muted)] opacity-90"
                            : "text-[11px] text-[var(--mn-muted)] opacity-80";
                return (
                  <button
                    key={`${h.id}-${h.pos}`}
                    type="button"
                    onClick={() =>
                      scrollToEditorHeading(activeTab.id, h, focusedPane)
                    }
                    style={{ paddingLeft: `${(h.level - 1) * 12 + 8}px` }}
                    className={`flex w-full items-center gap-1.5 rounded-[7px] py-1.5 pr-2 text-left transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] ${levelTone}`}
                  >
                    <span className="truncate">
                      {h.text || "Untitled heading"}
                    </span>
                    {h.collapsed && (
                      <span className="ml-auto shrink-0 text-[10px] text-[var(--mn-muted)]">
                        folded
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>
          )
        ) : isExternalActive ? (
          <p className="py-6 text-center leading-relaxed text-[var(--mn-muted)]">
            Backlinks are available for notes inside a Vault.
          </p>
        ) : loadingBacklinks ? (
          <p className="py-6 text-center text-[var(--mn-muted)]">
            Loading backlinks...
          </p>
        ) : backlinks.length === 0 ? (
          <p className="py-6 text-center leading-relaxed text-[var(--mn-muted)]">
            No incoming [[wikilinks]] point to this page yet.
          </p>
        ) : (
          <ul className="space-y-2">
            {backlinks.map((hit, idx) => (
              <li key={`${hit.source_rel_path}-${hit.line}-${idx}`}>
                <button
                  type="button"
                  onClick={() => void openNoteTab(hit.source_rel_path)}
                  className="w-full rounded-xl border border-[var(--mn-border)] bg-[var(--mn-surface)] p-2.5 text-left transition-colors hover:border-[var(--mn-border-strong)] hover:bg-[var(--mn-hover)]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium text-[var(--mn-text)]">
                      {hit.source_title}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-[var(--mn-muted)]">
                      L{hit.line}
                    </span>
                  </div>
                  <div className="mt-0.5 truncate text-[10.5px] text-[var(--mn-muted)]">
                    {hit.source_rel_path}
                  </div>
                  {hit.snippet && (
                    <p className="mt-1.5 line-clamp-2 text-[11px] leading-relaxed text-[var(--mn-text-secondary)]">
                      {hit.snippet}
                    </p>
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}
