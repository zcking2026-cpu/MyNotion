import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Filter,
  FolderOpen,
  Kanban,
  Plus,
  Table2,
  X,
} from "lucide-react";
import { useState } from "react";
import {
  type ColumnType,
  type DatabaseColumnSchema,
  type DatabaseFilter,
  type DatabaseFilterOp,
  type DatabaseSource,
  type DatabaseViewMode,
  type DatabaseViewSchema,
  formatColumnLabel,
  normalizeSourceFolder,
} from "./types";

export interface FilterSortBarProps {
  mode: "folder" | "embed";
  source: DatabaseSource;
  schema: DatabaseViewSchema;
  readOnly?: boolean;
  availableFolders?: string[];
  onSchemaChange: (next: DatabaseViewSchema) => void;
  onSourceChange?: (next: DatabaseSource) => void;
  onBackToDocuments?: () => void;
}

const FILTER_OPERATORS: { op: DatabaseFilterOp; label: string }[] = [
  { op: "eq", label: "is" },
  { op: "neq", label: "is not" },
  { op: "contains", label: "contains" },
  { op: "is_empty", label: "is empty" },
  { op: "is_not_empty", label: "is not empty" },
];

const ADDABLE_COLUMN_TYPES: { type: ColumnType; label: string }[] = [
  { type: "text", label: "Text" },
  { type: "select", label: "Select" },
  { type: "multi_select", label: "Multi-select" },
  { type: "number", label: "Number" },
  { type: "checkbox", label: "Checkbox" },
  { type: "date", label: "Date" },
];

export function FilterSortBar({
  mode,
  source,
  schema,
  readOnly = false,
  availableFolders = [],
  onSchemaChange,
  onSourceChange,
  onBackToDocuments,
}: FilterSortBarProps) {
  const [addColOpen, setAddColOpen] = useState(false);
  const [newColName, setNewColName] = useState("");
  const [newColType, setNewColType] = useState<ColumnType>("text");

  const [addFilterOpen, setAddFilterOpen] = useState(false);
  const [filterField, setFilterField] = useState(
    schema.columns[0]?.key ?? "tags",
  );
  const [filterOp, setFilterOp] = useState<DatabaseFilterOp>("eq");
  const [filterValue, setFilterValue] = useState("");

  const activeFilters = schema.filters ?? [];
  const groupableColumns = schema.columns.filter(
    (c) => c.key !== "title" && c.type !== "multi_select",
  );

  const handleViewChange = (nextView: DatabaseViewMode) => {
    if (readOnly || nextView === schema.view) {
      return;
    }
    onSchemaChange({
      ...schema,
      view: nextView,
      groupBy:
        schema.groupBy ??
        schema.columns.find((c) => c.type === "select")?.key ??
        "status",
    });
  };

  const handleAddColumnSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) {
      return;
    }
    const rawName = newColName.trim();
    if (!rawName) {
      return;
    }
    const key = rawName
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "");
    if (!key) {
      return;
    }
    if (schema.columns.some((c) => c.key.toLowerCase() === key)) {
      setAddColOpen(false);
      setNewColName("");
      return;
    }
    const nextCol: DatabaseColumnSchema = {
      key,
      label: formatColumnLabel(rawName),
      type: newColType,
      visible: true,
      ...(newColType === "select" || newColType === "multi_select"
        ? { options: [] }
        : {}),
    };
    onSchemaChange({
      ...schema,
      columns: [...schema.columns, nextCol],
    });
    setNewColName("");
    setNewColType("text");
    setAddColOpen(false);
  };

  const handleApplyFilter = (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) {
      return;
    }
    const needsValue = filterOp !== "is_empty" && filterOp !== "is_not_empty";
    const trimmedVal = filterValue.trim();
    if (needsValue && !trimmedVal) {
      return;
    }

    const col = schema.columns.find((c) => c.key === filterField);
    let parsedValue: unknown = trimmedVal;
    if (!needsValue) {
      parsedValue = undefined;
    } else if (col?.type === "checkbox") {
      parsedValue =
        trimmedVal.toLowerCase() === "true" ||
        trimmedVal === "1" ||
        trimmedVal.toLowerCase() === "yes";
    } else if (col?.type === "number") {
      const n = Number(trimmedVal);
      parsedValue = Number.isFinite(n) ? n : trimmedVal;
    }

    const nextFilter: DatabaseFilter = {
      field: filterField,
      op: filterOp,
      ...(needsValue ? { value: parsedValue } : {}),
    };
    onSchemaChange({
      ...schema,
      filters: [...activeFilters, nextFilter],
    });
    setFilterValue("");
    setAddFilterOpen(false);
  };

  const handleRemoveFilter = (idx: number) => {
    if (readOnly) {
      return;
    }
    onSchemaChange({
      ...schema,
      filters: activeFilters.filter((_, i) => i !== idx),
    });
  };

  const handleSortFieldChange = (field: string) => {
    if (readOnly) {
      return;
    }
    if (!field) {
      onSchemaChange({ ...schema, sort: null });
      return;
    }
    onSchemaChange({
      ...schema,
      sort: {
        field,
        direction: schema.sort?.direction ?? "asc",
      },
    });
  };

  const handleToggleSortDirection = () => {
    if (readOnly) {
      return;
    }
    const currentField = schema.sort?.field || "title";
    const nextDir = schema.sort?.direction === "desc" ? "asc" : "desc";
    onSchemaChange({
      ...schema,
      sort: {
        field: currentField,
        direction: nextDir,
      },
    });
  };

  const normSource = normalizeSourceFolder(source.folderRel);

  return (
    <div className="space-y-2 border-b border-[var(--mn-border)] bg-[var(--mn-bg)] px-3.5 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {/* View Mode Switcher */}
          <div
            role="group"
            aria-label="Database view mode"
            className="inline-flex items-center rounded-lg border border-[var(--mn-border)] bg-[var(--mn-elevated)]/80 p-0.5"
          >
            <button
              type="button"
              aria-label="Table"
              aria-pressed={schema.view === "table"}
              disabled={readOnly}
              onClick={() => handleViewChange("table")}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium transition-colors duration-150 disabled:cursor-default ${
                schema.view === "table"
                  ? "bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)]"
                  : "text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
              }`}
            >
              <Table2 className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span>Table</span>
            </button>
            <button
              type="button"
              aria-label="Kanban"
              aria-pressed={schema.view === "kanban"}
              disabled={readOnly}
              onClick={() => handleViewChange("kanban")}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium transition-colors duration-150 disabled:cursor-default ${
                schema.view === "kanban"
                  ? "bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)]"
                  : "text-[var(--mn-muted)] hover:text-[var(--mn-text)]"
              }`}
            >
              <Kanban className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span>Kanban</span>
            </button>
          </div>

          {/* Source Folder display / selector */}
          {mode === "embed" && onSourceChange && !readOnly ? (
            <div className="flex items-center gap-1.5 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-elevated)]/55 px-2.5 py-1">
              <FolderOpen className="h-3.5 w-3.5 text-[var(--mn-muted)]" strokeWidth={1.6} />
              <select
                aria-label="Database source folder"
                value={normSource}
                onChange={(e) =>
                  onSourceChange({
                    ...source,
                    folderRel: e.target.value,
                  })
                }
                className="bg-transparent text-xs text-[var(--mn-text)] focus:outline-none"
              >
                <option value="">Vault Root (.)</option>
                {availableFolders.map((folder) => (
                  <option key={folder} value={folder}>
                    {folder}
                  </option>
                ))}
                {normSource && !availableFolders.includes(normSource) && (
                  <option value={normSource}>{normSource}</option>
                )}
              </select>
              <label className="ml-1 inline-flex cursor-pointer items-center gap-1 text-[11px] text-[var(--mn-muted)]">
                <input
                  type="checkbox"
                  checked={source.includeSubfolders !== false}
                  onChange={(e) =>
                    onSourceChange({
                      ...source,
                      includeSubfolders: e.target.checked,
                    })
                  }
                  className="h-3 w-3 rounded accent-[var(--mn-accent)]"
                />
                <span>Subfolders</span>
              </label>
            </div>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--mn-elevated)]/70 px-2.5 py-1 text-[11.5px] font-medium text-[var(--mn-text-secondary)]">
              <FolderOpen className="h-3.5 w-3.5 text-[var(--mn-muted)]" strokeWidth={1.6} />
              <span>{normSource || "Vault Root"}</span>
            </span>
          )}

          {/* Kanban Group-By Selector */}
          {schema.view === "kanban" && (
            <label className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--mn-muted)]">
              <span>Group by</span>
              <select
                aria-label="Group by"
                value={schema.groupBy ?? "status"}
                disabled={readOnly}
                onChange={(e) => {
                  if (!readOnly) {
                    onSchemaChange({ ...schema, groupBy: e.target.value });
                  }
                }}
                className="rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-1 text-xs text-[var(--mn-text)] transition-colors focus:border-[var(--mn-accent)] focus:outline-none disabled:opacity-70"
              >
                {groupableColumns.map((col) => (
                  <option key={col.key} value={col.key}>
                    {col.label}
                  </option>
                ))}
                {schema.groupBy &&
                  !groupableColumns.some((c) => c.key === schema.groupBy) && (
                    <option value={schema.groupBy}>
                      {formatColumnLabel(schema.groupBy)}
                    </option>
                  )}
              </select>
            </label>
          )}
        </div>

        {/* Right Controls: Add Column, Filter, Sort, Back */}
        <div className="flex flex-wrap items-center gap-1.5">
          {!readOnly && (
            <button
              type="button"
              aria-label="Add column"
              onClick={() => {
                setAddColOpen((v) => !v);
                setAddFilterOpen(false);
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span>Add Column</span>
            </button>
          )}

          {!readOnly && (
            <button
              type="button"
              aria-label="Add filter"
              onClick={() => {
                setAddFilterOpen((v) => !v);
                setAddColOpen(false);
              }}
              className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                activeFilters.length > 0
                  ? "border-[var(--mn-accent)]/35 bg-[var(--mn-accent-soft)] text-[var(--mn-accent)]"
                  : "border-[var(--mn-border)] bg-[var(--mn-surface)] text-[var(--mn-text-secondary)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
              }`}
            >
              <Filter className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span>
                Filter{activeFilters.length > 0 ? ` (${activeFilters.length})` : ""}
              </span>
            </button>
          )}

          <div className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-0.5">
            <ArrowUpDown className="h-3 w-3 text-[var(--mn-muted)]" strokeWidth={1.6} />
            <select
              aria-label="Sort field"
              value={schema.sort?.field ?? ""}
              disabled={readOnly}
              onChange={(e) => handleSortFieldChange(e.target.value)}
              className="bg-transparent py-0.5 text-[11.5px] text-[var(--mn-text)] focus:outline-none disabled:opacity-70"
            >
              <option value="">No sort</option>
              {schema.columns.map((col) => (
                <option key={col.key} value={col.key}>
                  {col.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              aria-label="Sort direction"
              title={`Sort ${schema.sort?.direction === "desc" ? "descending" : "ascending"}`}
              disabled={readOnly}
              onClick={handleToggleSortDirection}
              className="inline-flex items-center rounded-md px-1 py-0.5 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] disabled:pointer-events-none disabled:opacity-60"
            >
              {schema.sort?.direction === "desc" ? (
                <ArrowDown className="h-3 w-3" strokeWidth={1.6} />
              ) : (
                <ArrowUp className="h-3 w-3" strokeWidth={1.6} />
              )}
            </button>
          </div>

          {mode === "folder" && onBackToDocuments && (
            <button
              type="button"
              onClick={onBackToDocuments}
              className="rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--mn-text-secondary)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              Documents
            </button>
          )}
        </div>
      </div>

      {/* Add Column Inline Form */}
      {!readOnly && addColOpen && (
        <form
          onSubmit={handleAddColumnSubmit}
          className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-2.5 shadow-[var(--mn-shadow-sm)] backdrop-blur-md"
        >
          <input
            type="text"
            aria-label="Column name"
            placeholder="Column name (e.g. priority)"
            value={newColName}
            onChange={(e) => setNewColName(e.target.value)}
            className="w-44 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1 text-xs text-[var(--mn-text)] placeholder:text-[var(--mn-muted)] focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
            autoFocus
          />
          <select
            aria-label="Column type"
            value={newColType}
            onChange={(e) => setNewColType(e.target.value as ColumnType)}
            className="rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-1 text-xs text-[var(--mn-text)] focus:border-[var(--mn-accent)] focus:outline-none"
          >
            {ADDABLE_COLUMN_TYPES.map((item) => (
              <option key={item.type} value={item.type}>
                {item.label}
              </option>
            ))}
          </select>
          <button
            type="submit"
            className="rounded-lg bg-[var(--mn-accent)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90"
          >
            Create
          </button>
          <button
            type="button"
            onClick={() => setAddColOpen(false)}
            className="rounded-lg px-2 py-1 text-[11.5px] text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          >
            Cancel
          </button>
        </form>
      )}

      {/* Add Filter Inline Form */}
      {!readOnly && addFilterOpen && (
        <form
          onSubmit={handleApplyFilter}
          className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-2.5 shadow-[var(--mn-shadow-sm)] backdrop-blur-md"
        >
          <select
            aria-label="Filter field"
            value={filterField}
            onChange={(e) => setFilterField(e.target.value)}
            className="rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-1 text-xs text-[var(--mn-text)] focus:border-[var(--mn-accent)] focus:outline-none"
          >
            {schema.columns.map((col) => (
              <option key={col.key} value={col.key}>
                {col.label}
              </option>
            ))}
            {!schema.columns.some((c) => c.key === "tags") && (
              <option value="tags">Tags</option>
            )}
          </select>
          <select
            aria-label="Filter operator"
            value={filterOp}
            onChange={(e) => setFilterOp(e.target.value as DatabaseFilterOp)}
            className="rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-1 text-xs text-[var(--mn-text)] focus:border-[var(--mn-accent)] focus:outline-none"
          >
            {FILTER_OPERATORS.map((item) => (
              <option key={item.op} value={item.op}>
                {item.label}
              </option>
            ))}
          </select>
          {filterOp !== "is_empty" && filterOp !== "is_not_empty" && (
            <input
              type="text"
              aria-label="Filter value"
              placeholder="Value..."
              value={filterValue}
              onChange={(e) => setFilterValue(e.target.value)}
              className="w-40 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1 text-xs text-[var(--mn-text)] placeholder:text-[var(--mn-muted)] focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
            />
          )}
          <button
            type="submit"
            aria-label="Apply filter"
            className="rounded-lg bg-[var(--mn-accent)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90"
          >
            Apply filter
          </button>
          <button
            type="button"
            onClick={() => setAddFilterOpen(false)}
            className="rounded-lg px-2 py-1 text-[11.5px] text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          >
            Cancel
          </button>
        </form>
      )}

      {/* Active Filter Pills */}
      {activeFilters.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {activeFilters.map((f, idx) => {
            const colLabel =
              schema.columns.find((c) => c.key === f.field)?.label ??
              formatColumnLabel(f.field);
            const opLabel =
              FILTER_OPERATORS.find((o) => o.op === f.op)?.label ?? f.op;
            const valLabel =
              f.op === "is_empty" || f.op === "is_not_empty"
                ? ""
                : ` ${String(f.value ?? "")}`;
            return (
              <span
                key={`${f.field}-${f.op}-${idx}`}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--mn-accent)]/25 bg-[var(--mn-accent-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--mn-accent)]"
              >
                <span>
                  {colLabel} {opLabel}
                  {valLabel}
                </span>
                {!readOnly && (
                  <button
                    type="button"
                    aria-label={`Remove filter ${idx}`}
                    onClick={() => handleRemoveFilter(idx)}
                    className="rounded-full p-0.5 transition-colors hover:bg-[var(--mn-accent)]/15"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </span>
            );
          })}
          {!readOnly && (
            <button
              type="button"
              onClick={() => onSchemaChange({ ...schema, filters: [] })}
              className="text-[11px] text-[var(--mn-muted)] transition-colors hover:text-[var(--mn-text)] hover:underline"
            >
              Clear filters
            </button>
          )}
        </div>
      )}
    </div>
  );
}
