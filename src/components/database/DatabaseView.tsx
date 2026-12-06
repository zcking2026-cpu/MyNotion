import { AlertCircle, Database } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getFolderViewSchema,
  queryDatabaseNotes,
  saveFolderViewSchema,
  type VaultTreeNode,
} from "../../lib/tauri";
import { useEditorStore } from "../../stores/editorStore";
import { useVaultStore } from "../../stores/vaultStore";
import { FilterSortBar } from "./FilterSortBar";
import { KanbanView } from "./KanbanView";
import { TableView } from "./TableView";
import {
  applyClientFilterAndSort,
  buildNoteInitialContent,
  createDefaultFolderSchema,
  type DatabaseRow,
  type DatabaseSource,
  type DatabaseViewMode,
  type DatabaseViewProps,
  type DatabaseViewSchema,
  normalizeDatabaseViewSchema,
  normalizeSourceFolder,
  parseDatabaseConfigYaml,
  serializeDatabaseConfigYaml,
} from "./types";

function collectFolderPaths(nodes: VaultTreeNode[]): string[] {
  const out: string[] = [];
  for (const node of nodes) {
    if (node.is_dir) {
      out.push(node.rel_path);
      out.push(...collectFolderPaths(node.children));
    }
  }
  return out;
}

export function DatabaseView({
  source,
  mode,
  schema,
  readOnly = false,
  onSchemaChange,
  onOpenNote,
  onSourceChange,
  onBackToDocuments,
  onCreateNote,
  onPatchNote,
}: DatabaseViewProps) {
  const normalizedSchema = useMemo(
    () => normalizeDatabaseViewSchema(schema),
    [schema],
  );
  const normSourceFolder = normalizeSourceFolder(source.folderRel);
  const includeSubfolders = source.includeSubfolders !== false;

  const tree = useVaultStore((s) => s.tree);
  const lastFsSyncAt = useVaultStore((s) => s.lastFsSyncAt);
  const patchNoteProperties = useVaultStore((s) => s.patchNoteProperties);
  const createDatabaseNote = useVaultStore((s) => s.createDatabaseNote);

  const availableFolders = useMemo(() => collectFolderPaths(tree), [tree]);

  const [rawRows, setRawRows] = useState<DatabaseRow[]>([]);
  const [knownRowsMap, setKnownRowsMap] = useState<Record<string, DatabaseRow>>({});
  const [isLoading, setIsLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const filtersJson = JSON.stringify(normalizedSchema.filters ?? []);
  const sortJson = JSON.stringify(normalizedSchema.sort ?? null);

  useEffect(() => {
    setKnownRowsMap({});
  }, [normSourceFolder, includeSubfolders]);

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    setErrorMsg(null);

    const parsedFilters = JSON.parse(filtersJson) as NonNullable<
      DatabaseViewSchema["filters"]
    >;
    const parsedSort = JSON.parse(sortJson) as DatabaseViewSchema["sort"];

    void queryDatabaseNotes({
      source_folder: normSourceFolder,
      include_subfolders: includeSubfolders,
      filters: parsedFilters,
      sort: parsedSort ?? null,
    })
      .then((rows) => {
        if (cancelled) {
          return;
        }
        setRawRows(rows);
        setKnownRowsMap((prev) => {
          if (parsedFilters.length === 0) {
            const fresh: Record<string, DatabaseRow> = {};
            for (const r of rows) {
              fresh[r.rel_path] = r;
            }
            return fresh;
          }
          const merged = { ...prev };
          for (const r of rows) {
            merged[r.rel_path] = r;
          }
          return merged;
        });
        setIsLoading(false);
      })
      .catch((err) => {
        if (cancelled) {
          return;
        }
        setErrorMsg(err instanceof Error ? err.message : String(err));
        setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [normSourceFolder, includeSubfolders, filtersJson, sortJson, lastFsSyncAt, refreshTick]);

  const allRowsForDiscovery = useMemo(() => {
    const values = Object.values(knownRowsMap);
    return values.length > 0 ? values : rawRows;
  }, [knownRowsMap, rawRows]);

  const displayedRows = useMemo(
    () => applyClientFilterAndSort(rawRows, normalizedSchema),
    [rawRows, normalizedSchema],
  );

  const handlePatchNote = useCallback(
    async (relPath: string, updates: Record<string, unknown>) => {
      if (readOnly) {
        return;
      }
      setErrorMsg(null);
      const prevRows = rawRows;

      // Optimistic row update for snappy cell & drag interactions
      setRawRows((current) =>
        current.map((row) => {
          if (row.rel_path !== relPath) {
            return row;
          }
          const nextFm = { ...(row.frontmatter ?? {}) };
          for (const [k, v] of Object.entries(updates)) {
            if (v === null || v === undefined) {
              delete nextFm[k];
            } else {
              nextFm[k] = v;
            }
          }
          const nextTitle =
            typeof updates.title === "string" && updates.title.trim().length > 0
              ? updates.title.trim()
              : row.title;
          const nextTags = Array.isArray(updates.tags)
            ? updates.tags.map(String)
            : row.tags;
          return {
            ...row,
            title: nextTitle,
            tags: nextTags,
            frontmatter: nextFm,
          };
        }),
      );

      try {
        if (onPatchNote) {
          await onPatchNote(relPath, updates);
        } else {
          await patchNoteProperties(relPath, updates);
        }
        setRefreshTick((t) => t + 1);
      } catch (err) {
        setRawRows(prevRows);
        const msg = err instanceof Error ? err.message : String(err);
        setErrorMsg(msg);
        useEditorStore.getState().showToast(msg, "error");
      }
    },
    [onPatchNote, patchNoteProperties, rawRows, readOnly],
  );

  const handleCreateNote = useCallback(
    async (
      dirRel: string,
      title: string,
      prefillProps?: Record<string, unknown>,
    ) => {
      if (readOnly) {
        return;
      }
      setErrorMsg(null);
      try {
        if (onCreateNote) {
          await onCreateNote(dirRel, title, prefillProps);
        } else {
          const initialContent = buildNoteInitialContent(title, prefillProps);
          await createDatabaseNote(dirRel, title, initialContent);
        }
        setRefreshTick((t) => t + 1);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setErrorMsg(msg);
        useEditorStore.getState().showToast(msg, "error");
      }
    },
    [createDatabaseNote, onCreateNote, readOnly],
  );

  const safeOnSchemaChange = useCallback(
    (next: DatabaseViewSchema) => {
      if (!readOnly) {
        onSchemaChange(next);
      }
    },
    [onSchemaChange, readOnly],
  );

  const safeOnOpenNote = useCallback(
    (relPath: string) => {
      if (!readOnly) {
        onOpenNote(relPath);
      }
    },
    [onOpenNote, readOnly],
  );

  return (
    <div
      data-database-mode={mode}
      className="flex h-full min-h-[260px] flex-col overflow-hidden bg-[var(--mn-bg)] text-[var(--mn-text)]"
    >
      <FilterSortBar
        mode={mode}
        source={{ folderRel: normSourceFolder, includeSubfolders }}
        schema={normalizedSchema}
        readOnly={readOnly}
        availableFolders={availableFolders}
        onSchemaChange={safeOnSchemaChange}
        onSourceChange={readOnly ? undefined : onSourceChange}
        onBackToDocuments={readOnly ? undefined : onBackToDocuments}
      />

      {errorMsg && (
        <div
          role="alert"
          className="flex items-center gap-2 border-b border-red-500/20 bg-red-500/8 px-3.5 py-1.5 text-xs text-red-700 dark:text-red-300"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400" strokeWidth={1.6} />
          <span>{errorMsg}</span>
        </div>
      )}

      {isLoading && rawRows.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-8 text-xs text-[var(--mn-muted)]">
          Loading notes...
        </div>
      ) : normalizedSchema.view === "kanban" ? (
        <KanbanView
          rows={displayedRows}
          allRows={allRowsForDiscovery}
          schema={normalizedSchema}
          sourceFolder={normSourceFolder}
          readOnly={readOnly}
          onSchemaChange={safeOnSchemaChange}
          onPatchNote={handlePatchNote}
          onCreateNote={handleCreateNote}
          onOpenNote={safeOnOpenNote}
        />
      ) : (
        <TableView
          rows={displayedRows}
          allRows={allRowsForDiscovery}
          schema={normalizedSchema}
          sourceFolder={normSourceFolder}
          readOnly={readOnly}
          onSchemaChange={safeOnSchemaChange}
          onPatchNote={handlePatchNote}
          onCreateNote={handleCreateNote}
          onOpenNote={safeOnOpenNote}
        />
      )}
    </div>
  );
}

export interface FolderDatabaseViewProps {
  folderRel: string;
  requestedMode?: DatabaseViewMode;
  onOpenNote: (relPath: string) => void;
  onBackToDocuments?: () => void;
}

export function FolderDatabaseView({
  folderRel,
  requestedMode,
  onOpenNote,
  onBackToDocuments,
}: FolderDatabaseViewProps) {
  const normFolder = normalizeSourceFolder(folderRel);
  const syncFolderViewMode = useVaultStore((s) => s.syncFolderViewMode);

  const [schema, setSchema] = useState<DatabaseViewSchema>(() =>
    createDefaultFolderSchema(requestedMode ?? "table"),
  );
  const [loadedFolder, setLoadedFolder] = useState<string | null>(null);
  const requestedModeRef = useRef(requestedMode);
  requestedModeRef.current = requestedMode;

  useEffect(() => {
    let cancelled = false;
    setLoadedFolder(null);

    const hydrate = async () => {
      const hasDirty = useVaultStore
        .getState()
        .openTabs.some((t) => t.isDirty && t.conflict === null && !t.deletedOnDisk);
      if (hasDirty) {
        await useVaultStore.getState().flushSave();
      }
      const saved = await getFolderViewSchema(normFolder);
      if (cancelled) {
        return;
      }

      const desiredMode = requestedModeRef.current;
      if (saved) {
        const normalized = normalizeDatabaseViewSchema(
          saved,
          desiredMode ?? "table",
        );
        if (desiredMode && normalized.view !== desiredMode) {
          const updated: DatabaseViewSchema = {
            ...normalized,
            view: desiredMode,
          };
          setSchema(updated);
          void saveFolderViewSchema(normFolder, updated);
        } else {
          setSchema(normalized);
        }
      } else {
        const initial = createDefaultFolderSchema(desiredMode ?? "table");
        setSchema(initial);
        if (desiredMode) {
          void saveFolderViewSchema(normFolder, initial);
        }
      }
      setLoadedFolder(normFolder);
    };

    void hydrate();

    return () => {
      cancelled = true;
    };
  }, [normFolder]);

  // Keep local view mode synced when user switches Table/Kanban from Sidebar for the already-open folder
  useEffect(() => {
    if (loadedFolder !== normFolder || !requestedMode) {
      return;
    }
    setSchema((prev) => {
      if (prev.view === requestedMode) {
        return prev;
      }
      const updated = { ...prev, view: requestedMode };
      void saveFolderViewSchema(normFolder, updated);
      return updated;
    });
  }, [loadedFolder, normFolder, requestedMode]);

  const handleSchemaChange = useCallback(
    (nextSchema: DatabaseViewSchema) => {
      setSchema(nextSchema);
      void saveFolderViewSchema(normFolder, nextSchema);
      syncFolderViewMode(normFolder, nextSchema.view);
    },
    [normFolder, syncFolderViewMode],
  );

  return (
    <DatabaseView
      source={{ folderRel: normFolder, includeSubfolders: true }}
      mode="folder"
      schema={schema}
      onSchemaChange={handleSchemaChange}
      onOpenNote={onOpenNote}
      onBackToDocuments={onBackToDocuments}
    />
  );
}

export interface EmbeddedDatabaseViewProps {
  configYaml: string;
  onChangeYaml: (nextYaml: string) => void;
  onOpenNote: (relPath: string) => void;
  readOnly?: boolean;
}

export function EmbeddedDatabaseView({
  configYaml,
  onChangeYaml,
  onOpenNote,
  readOnly = false,
}: EmbeddedDatabaseViewProps) {
  const parsed = useMemo(() => parseDatabaseConfigYaml(configYaml), [configYaml]);

  if (parsed.parseError) {
    return (
      <div className="space-y-2 rounded-[10px] border border-amber-500/25 bg-amber-500/8 p-3 text-xs text-amber-800 dark:text-amber-300">
        <div className="flex items-center gap-2 font-medium">
          <Database className="h-3.5 w-3.5" strokeWidth={1.6} />
          <span>Invalid database YAML block: {parsed.parseError}</span>
        </div>
        <textarea
          aria-label="Database config YAML"
          value={configYaml}
          readOnly={readOnly}
          onChange={(e) => {
            if (!readOnly) {
              onChangeYaml(e.target.value);
            }
          }}
          className="min-h-[88px] w-full rounded-lg border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] p-2.5 font-mono text-xs text-[var(--mn-text)] focus:border-[var(--mn-accent)] focus:outline-none"
        />
      </div>
    );
  }

  const handleSchemaChange = (nextSchema: DatabaseViewSchema) => {
    if (readOnly) {
      return;
    }
    const nextSource: DatabaseSource = {
      folderRel:
        nextSchema.source !== undefined
          ? normalizeSourceFolder(nextSchema.source)
          : parsed.source.folderRel,
      includeSubfolders:
        nextSchema.includeSubfolders ?? parsed.source.includeSubfolders,
    };
    onChangeYaml(serializeDatabaseConfigYaml(nextSchema, nextSource));
  };

  const handleSourceChange = (nextSource: DatabaseSource) => {
    if (readOnly) {
      return;
    }
    const nextSchema: DatabaseViewSchema = {
      ...parsed.schema,
      source: nextSource.folderRel === "" ? "." : nextSource.folderRel,
      includeSubfolders: nextSource.includeSubfolders,
    };
    onChangeYaml(serializeDatabaseConfigYaml(nextSchema, nextSource));
  };

  return (
    <div className="max-h-[540px] overflow-hidden rounded-[10px] border border-[var(--mn-border)] bg-[var(--mn-bg)]">
      <DatabaseView
        source={parsed.source}
        mode="embed"
        schema={parsed.schema}
        readOnly={readOnly}
        onSchemaChange={handleSchemaChange}
        onSourceChange={readOnly ? undefined : handleSourceChange}
        onOpenNote={(relPath) => {
          if (!readOnly) {
            onOpenNote(relPath);
          }
        }}
      />
    </div>
  );
}
