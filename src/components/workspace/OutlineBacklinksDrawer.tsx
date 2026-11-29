import { Link2, ListTree, X } from "lucide-react";
import { useEffect, useState } from "react";
import { type BacklinkHit, getBacklinks } from "../../lib/tauri";
import {
  scrollToEditorHeading,
  useEditorStore,
} from "../../stores/editorStore";
import { useVaultStore } from "../../stores/vaultStore";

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
  const lastSavedAt = activeTab?.lastSavedAt ?? null;

  useEffect(() => {
    if (!rightDrawerOpen || !relPath) {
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
  }, [rightDrawerOpen, relPath, lastSavedAt, lastFsSyncAt]);

  if (!rightDrawerOpen) {
    return null;
  }

  const headings = activeTab ? (headingsByTab[activeTab.id] ?? []) : [];

  return (
    <aside
      aria-label="Outline and Backlinks"
      className="flex w-72 shrink-0 flex-col border-l border-[var(--mn-border)] bg-[var(--mn-surface)] text-xs text-[var(--mn-text)]"
    >
      <div className="flex h-10 items-center justify-between border-b border-[var(--mn-border)] px-2">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setRightDrawerTab("outline")}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium transition-colors ${
              rightDrawerTab === "outline"
                ? "bg-[var(--mn-hover)] text-[var(--mn-text)]"
                : "text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
            }`}
          >
            <ListTree className="h-3.5 w-3.5" />
            <span>Outline</span>
          </button>
          <button
            type="button"
            onClick={() => setRightDrawerTab("backlinks")}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium transition-colors ${
              rightDrawerTab === "backlinks"
                ? "bg-[var(--mn-hover)] text-[var(--mn-text)]"
                : "text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
            }`}
          >
            <Link2 className="h-3.5 w-3.5" />
            <span>Backlinks ({backlinks.length})</span>
          </button>
        </div>

        <button
          type="button"
          aria-label="Close drawer"
          onClick={() => setRightDrawerOpen(false)}
          className="rounded p-1 text-[var(--mn-muted)] hover:bg-[var(--mn-hover)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-3">
        {!activeTab ? (
          <p className="py-6 text-center text-[var(--mn-muted)]">
            Open a note to view its outline and backlinks.
          </p>
        ) : rightDrawerTab === "outline" ? (
          headings.length === 0 ? (
            <p className="py-6 text-center text-[var(--mn-muted)]">
              No headings yet. Add # H1–H3 headings to generate a table of contents.
            </p>
          ) : (
            <nav aria-label="Document Outline" className="space-y-0.5">
              {headings.map((h) => (
                <button
                  key={`${h.id}-${h.pos}`}
                  type="button"
                  onClick={() => scrollToEditorHeading(activeTab.id, h, focusedPane)}
                  style={{ paddingLeft: `${(h.level - 1) * 12 + 8}px` }}
                  className="flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-[var(--mn-text)] hover:bg-[var(--mn-hover)]"
                >
                  <span className="shrink-0 text-[10px] font-mono text-[var(--mn-muted)]">
                    H{h.level}
                  </span>
                  <span className="truncate">
                    {h.text || "Untitled heading"}
                  </span>
                  {h.collapsed && (
                    <span className="ml-auto text-[10px] text-[var(--mn-muted)]">
                      folded
                    </span>
                  )}
                </button>
              ))}
            </nav>
          )
        ) : loadingBacklinks ? (
          <p className="py-6 text-center text-[var(--mn-muted)]">
            Loading backlinks...
          </p>
        ) : backlinks.length === 0 ? (
          <p className="py-6 text-center text-[var(--mn-muted)]">
            No incoming [[wikilinks]] point to this page yet.
          </p>
        ) : (
          <ul className="space-y-2">
            {backlinks.map((hit, idx) => (
              <li key={`${hit.source_rel_path}-${hit.line}-${idx}`}>
                <button
                  type="button"
                  onClick={() => void openNoteTab(hit.source_rel_path)}
                  className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-bg)] p-2.5 text-left transition-colors hover:bg-[var(--mn-hover)]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium text-[var(--mn-text)]">
                      {hit.source_title}
                    </span>
                    <span className="shrink-0 text-[10px] text-[var(--mn-muted)]">
                      L{hit.line}
                    </span>
                  </div>
                  <div className="mt-0.5 truncate text-[10px] text-[var(--mn-muted)]">
                    {hit.source_rel_path}
                  </div>
                  {hit.snippet && (
                    <p className="mt-1.5 line-clamp-2 text-[11px] text-[var(--mn-muted)]">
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
