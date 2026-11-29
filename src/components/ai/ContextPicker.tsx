import { FileText, Folder, Plug } from "lucide-react";
import { useMemo } from "react";
import type {
  ChatContextAttachment,
  McpPromptItem,
  McpResourceItem,
} from "../../lib/ai/types";
import type { VaultTreeNode } from "../../lib/tauri";
import type { NoteSummary } from "../editor/types";

export type ContextPickerItem =
  | {
      kind: "note";
      id: string;
      relPath: string;
      title: string;
      icon?: string | null;
    }
  | {
      kind: "folder";
      id: string;
      relPath: string;
      name: string;
    }
  | {
      kind: "mcp_resource";
      id: string;
      serverId: string;
      serverName: string;
      uri: string;
      name: string;
      description?: string | null;
      mimeType?: string | null;
    };

function collectFoldersFromTree(
  nodes: VaultTreeNode[],
  out: { relPath: string; name: string }[] = [],
): { relPath: string; name: string }[] {
  for (const node of nodes) {
    if (node.is_dir) {
      out.push({ relPath: node.rel_path, name: node.name });
      collectFoldersFromTree(node.children, out);
    }
  }
  return out;
}

function collectNotesFromTree(
  nodes: VaultTreeNode[],
  out: NoteSummary[] = [],
): NoteSummary[] {
  for (const node of nodes) {
    if (node.is_dir) {
      collectNotesFromTree(node.children, out);
    } else if (node.name.toLowerCase().endsWith(".md")) {
      const stem = node.name.slice(0, -3);
      out.push({
        relPath: node.rel_path,
        title: stem,
        icon: null,
        fileStem: stem,
      });
    }
  }
  return out;
}

export function buildContextPickerItems(params: {
  query: string;
  notesCatalog: NoteSummary[];
  tree: VaultTreeNode[];
  mcpResources?: McpResourceItem[];
}): ContextPickerItem[] {
  const needle = params.query.trim().toLowerCase();

  const noteSource =
    params.notesCatalog.length > 0
      ? params.notesCatalog
      : collectNotesFromTree(params.tree);
  const folders = collectFoldersFromTree(params.tree);
  const resources = params.mcpResources ?? [];

  const noteItems: ContextPickerItem[] = noteSource
    .filter(
      (n) =>
        !needle ||
        n.title.toLowerCase().includes(needle) ||
        n.relPath.toLowerCase().includes(needle),
    )
    .slice(0, 10)
    .map((n) => ({
      kind: "note",
      id: `note:${n.relPath}`,
      relPath: n.relPath,
      title: n.title || n.relPath,
      icon: n.icon ?? null,
    }));

  const folderItems: ContextPickerItem[] = folders
    .filter(
      (f) =>
        !needle ||
        f.name.toLowerCase().includes(needle) ||
        f.relPath.toLowerCase().includes(needle),
    )
    .slice(0, 6)
    .map((f) => ({
      kind: "folder",
      id: `folder:${f.relPath}`,
      relPath: f.relPath,
      name: f.name,
    }));

  const resourceItems: ContextPickerItem[] = resources
    .filter(
      (r) =>
        !needle ||
        r.name.toLowerCase().includes(needle) ||
        r.uri.toLowerCase().includes(needle) ||
        r.serverName.toLowerCase().includes(needle),
    )
    .slice(0, 8)
    .map((r) => ({
      kind: "mcp_resource",
      id: `mcp:${r.serverId}:${r.uri}`,
      serverId: r.serverId,
      serverName: r.serverName,
      uri: r.uri,
      name: r.name,
      description: r.description,
      mimeType: r.mimeType,
    }));

  return [...noteItems, ...folderItems, ...resourceItems];
}

export function toContextAttachment(
  item: ContextPickerItem,
): ChatContextAttachment {
  if (item.kind === "note") {
    return {
      kind: "note",
      id: item.id,
      relPath: item.relPath,
      title: item.title,
      icon: item.icon ?? null,
    };
  }
  if (item.kind === "folder") {
    return {
      kind: "folder",
      id: item.id,
      relPath: item.relPath,
      name: item.name,
    };
  }
  return {
    kind: "mcp_resource",
    id: item.id,
    serverId: item.serverId,
    serverName: item.serverName,
    uri: item.uri,
    name: item.name,
    mimeType: item.mimeType ?? null,
  };
}

export interface ContextPickerProps {
  open: boolean;
  query: string;
  items: ContextPickerItem[];
  selectedIndex: number;
  onSelectedIndexChange: (idx: number) => void;
  onSelect: (attachment: ChatContextAttachment) => void;
  onClose: () => void;
}

export function ContextPicker({
  open,
  query,
  items,
  selectedIndex,
  onSelectedIndexChange,
  onSelect,
}: ContextPickerProps) {
  const safeIndex = useMemo(
    () => (items.length === 0 ? 0 : Math.min(selectedIndex, items.length - 1)),
    [items.length, selectedIndex],
  );

  if (!open) {
    return null;
  }

  return (
    <div
      role="listbox"
      aria-label="Context picker"
      className="absolute bottom-full left-0 right-0 z-30 mb-1.5 max-h-60 overflow-y-auto rounded-xl border border-[var(--mn-border)] bg-[var(--mn-surface)] p-1.5 text-xs shadow-xl"
    >
      <div className="flex items-center justify-between px-2 py-1 text-[10px] font-medium uppercase tracking-wide text-[var(--mn-muted)]">
        <span>Attach context (@)</span>
        {query && <span className="truncate font-normal">@{query}</span>}
      </div>

      {items.length === 0 ? (
        <div className="px-2.5 py-3 text-center text-[11px] text-[var(--mn-muted)]">
          No matching notes, folders, or MCP resources.
        </div>
      ) : (
        <div className="space-y-0.5">
          {items.map((item, idx) => {
            const selected = idx === safeIndex;
            return (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={selected}
                onMouseEnter={() => onSelectedIndexChange(idx)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onSelect(toContextAttachment(item))}
                className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                  selected
                    ? "bg-[var(--mn-hover)] text-[var(--mn-text)]"
                    : "text-[var(--mn-text)] hover:bg-[var(--mn-hover)]/60"
                }`}
              >
                {item.kind === "note" ? (
                  item.icon ? (
                    <span className="shrink-0 text-sm">{item.icon}</span>
                  ) : (
                    <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--mn-muted)]" />
                  )
                ) : item.kind === "folder" ? (
                  <Folder className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                ) : (
                  <Plug className="h-3.5 w-3.5 shrink-0 text-purple-600 dark:text-purple-400" />
                )}

                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">
                    {item.kind === "note" ? item.title : item.name}
                  </span>
                  <span className="block truncate text-[10px] text-[var(--mn-muted)]">
                    {item.kind === "mcp_resource"
                      ? `${item.serverName} · ${item.uri}`
                      : item.relPath}
                  </span>
                </span>

                <span className="shrink-0 rounded bg-[var(--mn-bg)] px-1.5 py-0.5 text-[10px] text-[var(--mn-muted)]">
                  {item.kind === "note"
                    ? "Note"
                    : item.kind === "folder"
                      ? "Folder"
                      : "MCP"}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function buildPromptPickerItems(
  prompts: McpPromptItem[],
  query: string,
): McpPromptItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return prompts.slice(0, 12);
  }
  return prompts
    .filter(
      (p) =>
        p.name.toLowerCase().includes(needle) ||
        p.serverName.toLowerCase().includes(needle) ||
        (p.description ?? "").toLowerCase().includes(needle),
    )
    .slice(0, 12);
}

export interface PromptPickerProps {
  open: boolean;
  query: string;
  items: McpPromptItem[];
  selectedIndex: number;
  onSelectedIndexChange: (idx: number) => void;
  onSelect: (prompt: McpPromptItem) => void;
}

export function PromptPicker({
  open,
  query,
  items,
  selectedIndex,
  onSelectedIndexChange,
  onSelect,
}: PromptPickerProps) {
  const safeIndex = useMemo(
    () => (items.length === 0 ? 0 : Math.min(selectedIndex, items.length - 1)),
    [items.length, selectedIndex],
  );

  if (!open) {
    return null;
  }

  return (
    <div
      role="listbox"
      aria-label="MCP prompt picker"
      className="absolute bottom-full left-0 right-0 z-30 mb-1.5 max-h-56 overflow-y-auto rounded-xl border border-[var(--mn-border)] bg-[var(--mn-surface)] p-1.5 text-xs shadow-xl"
    >
      <div className="flex items-center justify-between px-2 py-1 text-[10px] font-medium uppercase tracking-wide text-[var(--mn-muted)]">
        <span>MCP Prompts (/)</span>
        {query && <span className="truncate font-normal">/{query}</span>}
      </div>

      {items.length === 0 ? (
        <div className="px-2.5 py-3 text-center text-[11px] text-[var(--mn-muted)]">
          No MCP prompts available. Connect an MCP server in Settings to expose slash prompts.
        </div>
      ) : (
        <div className="space-y-0.5">
          {items.map((item, idx) => {
            const selected = idx === safeIndex;
            return (
              <button
                key={`${item.serverId}:${item.name}`}
                type="button"
                role="option"
                aria-selected={selected}
                onMouseEnter={() => onSelectedIndexChange(idx)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onSelect(item)}
                className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                  selected
                    ? "bg-[var(--mn-hover)] text-[var(--mn-text)]"
                    : "text-[var(--mn-text)] hover:bg-[var(--mn-hover)]/60"
                }`}
              >
                <Plug className="h-3.5 w-3.5 shrink-0 text-purple-600 dark:text-purple-400" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">/{item.name}</span>
                  <span className="block truncate text-[10px] text-[var(--mn-muted)]">
                    {item.serverName}
                    {item.description ? ` · ${item.description}` : ""}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
