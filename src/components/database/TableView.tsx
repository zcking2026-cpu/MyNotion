import {
  ArrowDown,
  ArrowUp,
  Calendar,
  Check,
  CheckSquare,
  ChevronDown,
  EyeOff,
  FileText,
  Hash,
  ListChecks,
  Pencil,
  Plus,
  Tag,
  Trash2,
  Type,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  type ColumnType,
  type DatabaseColumnSchema,
  type DatabaseRow,
  type DatabaseViewSchema,
  discoverColumnOptions,
  extractRowFieldValue,
  normalizeStringArrayValue,
  OPTION_COLOR_CLASSES,
  OPTION_COLORS,
  type OptionColor,
} from "./types";

export interface TableViewProps {
  rows: DatabaseRow[];
  allRows: DatabaseRow[];
  schema: DatabaseViewSchema;
  sourceFolder: string;
  readOnly?: boolean;
  onSchemaChange: (next: DatabaseViewSchema) => void;
  onPatchNote: (relPath: string, updates: Record<string, unknown>) => Promise<void>;
  onCreateNote: (
    dirRel: string,
    title: string,
    prefillProps?: Record<string, unknown>,
  ) => Promise<void>;
  onOpenNote: (relPath: string) => void;
}

const COLUMN_TYPE_OPTIONS: { type: ColumnType; label: string }[] = [
  { type: "text", label: "Text" },
  { type: "select", label: "Select" },
  { type: "multi_select", label: "Multi-select" },
  { type: "number", label: "Number" },
  { type: "checkbox", label: "Checkbox" },
  { type: "date", label: "Date" },
];

function ColumnTypeIcon({ type }: { type: ColumnType }) {
  const cls = "h-3.5 w-3.5 shrink-0 text-[var(--mn-muted)]";
  switch (type) {
    case "title":
      return <FileText className={cls} />;
    case "select":
      return <ChevronDown className={cls} />;
    case "multi_select":
      return <Tag className={cls} />;
    case "date":
      return <Calendar className={cls} />;
    case "checkbox":
      return <CheckSquare className={cls} />;
    case "number":
      return <Hash className={cls} />;
    default:
      return <Type className={cls} />;
  }
}

function ColumnLabelInput({
  label,
  colKey,
  onCommit,
}: {
  label: string;
  colKey: string;
  onCommit: (nextLabel: string) => void;
}) {
  const [draft, setDraft] = useState(label);
  const cancelledRef = useRef(false);

  useEffect(() => {
    setDraft(label);
  }, [label]);

  const commit = () => {
    if (cancelledRef.current) {
      cancelledRef.current = false;
      setDraft(label);
      return;
    }
    const trimmed = draft.trim();
    if (!trimmed) {
      setDraft(label);
      return;
    }
    if (trimmed !== label) {
      onCommit(trimmed);
    } else if (draft !== label) {
      setDraft(label);
    }
  };

  return (
    <input
      type="text"
      aria-label={`Column label for ${colKey}`}
      value={draft}
      onFocus={() => {
        cancelledRef.current = false;
      }}
      onChange={(e) => {
        cancelledRef.current = false;
        setDraft(e.target.value);
      }}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          cancelledRef.current = false;
          e.currentTarget.blur();
        } else if (e.key === "Escape") {
          e.stopPropagation();
          cancelledRef.current = true;
          setDraft(label);
          e.currentTarget.blur();
        }
      }}
      className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1 text-xs text-[var(--mn-text)] focus:border-[var(--mn-accent)] focus:outline-none"
    />
  );
}

function TextOrNumberCell({
  value,
  ariaLabel,
  isNumber,
  onCommit,
}: {
  value: unknown;
  ariaLabel: string;
  isNumber: boolean;
  onCommit: (nextValue: unknown) => void;
}) {
  const initial =
    value === null || value === undefined
      ? ""
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
  const [draft, setDraft] = useState(initial);
  const cancelledRef = useRef(false);

  useEffect(() => {
    setDraft(initial);
  }, [initial]);

  const commit = () => {
    if (cancelledRef.current) {
      cancelledRef.current = false;
      setDraft(initial);
      return;
    }
    if (draft === initial) {
      return;
    }
    if (isNumber) {
      if (draft.trim() === "") {
        onCommit(null);
        return;
      }
      const parsed = Number(draft);
      if (Number.isFinite(parsed)) {
        onCommit(parsed);
      } else {
        setDraft(initial);
      }
      return;
    }
    onCommit(draft === "" ? null : draft);
  };

  return (
    <input
      type={isNumber ? "number" : "text"}
      aria-label={ariaLabel}
      value={draft}
      placeholder="—"
      onFocus={() => {
        cancelledRef.current = false;
      }}
      onChange={(e) => {
        cancelledRef.current = false;
        setDraft(e.target.value);
      }}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          cancelledRef.current = false;
          e.currentTarget.blur();
        } else if (e.key === "Escape") {
          cancelledRef.current = true;
          setDraft(initial);
          e.currentTarget.blur();
        }
      }}
      className="w-full rounded-md border border-transparent bg-transparent px-1.5 py-0.5 text-xs text-[var(--mn-text)] placeholder:text-[var(--mn-muted)]/55 focus:border-[var(--mn-accent)] focus:bg-[var(--mn-surface)] focus:outline-none"
    />
  );
}

function SelectCell({
  row,
  col,
  allRows,
  isOpen,
  onToggleOpen,
  onClose,
  onSelectValue,
}: {
  row: DatabaseRow;
  col: DatabaseColumnSchema;
  allRows: DatabaseRow[];
  isOpen: boolean;
  onToggleOpen: () => void;
  onClose: () => void;
  onSelectValue: (val: string | null) => void;
}) {
  const [newOptionDraft, setNewOptionDraft] = useState("");
  const raw = extractRowFieldValue(row, col.key);
  const current =
    typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
  const options = discoverColumnOptions(col, allRows);
  const matchedOption = current
    ? options.find((o) => o.value.toLowerCase() === current.toLowerCase())
    : null;
  const color = matchedOption?.color ?? "gray";
  const classes = OPTION_COLOR_CLASSES[color];

  return (
    <div className="relative">
      <button
        type="button"
        aria-label={`${col.label} for ${row.title}`}
        onClick={onToggleOpen}
        className="flex w-full items-center gap-1 rounded-md px-1 py-0.5 text-left transition-colors hover:bg-[var(--mn-hover)]"
      >
        {current ? (
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${classes.badge}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${classes.dot}`} />
            <span className="truncate">{current}</span>
          </span>
        ) : (
          <span className="text-[11px] text-[var(--mn-muted)]/60">Select...</span>
        )}
      </button>

      {isOpen && (
        <div
          role="listbox"
          aria-label={`${col.label} options for ${row.title}`}
          className="absolute top-full left-0 z-30 mt-1 w-52 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-1.5 shadow-[var(--mn-shadow-lg)] backdrop-blur-md"
        >
          <div className="max-h-44 space-y-0.5 overflow-y-auto">
            {options.map((opt) => {
              const optCls = OPTION_COLOR_CLASSES[opt.color];
              const isSelected =
                current?.toLowerCase() === opt.value.toLowerCase();
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onClick={() => {
                    onSelectValue(opt.value);
                    onClose();
                  }}
                  className={`flex w-full items-center justify-between rounded-lg px-2 py-1 text-left text-xs transition-colors hover:bg-[var(--mn-hover)] ${
                    isSelected ? "bg-[var(--mn-active)] font-semibold" : ""
                  }`}
                >
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${optCls.badge}`}
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${optCls.dot}`} />
                    <span>{opt.value}</span>
                  </span>
                </button>
              );
            })}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              const clean = newOptionDraft.trim();
              if (!clean) {
                return;
              }
              onSelectValue(clean);
              setNewOptionDraft("");
              onClose();
            }}
            className="mt-1.5 border-t border-[var(--mn-border)] pt-1.5"
          >
            <input
              type="text"
              placeholder="New option..."
              value={newOptionDraft}
              onChange={(e) => setNewOptionDraft(e.target.value)}
              className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-1 text-[11px] text-[var(--mn-text)] focus:border-[var(--mn-accent)] focus:outline-none"
              autoFocus
            />
          </form>

          {current && (
            <button
              type="button"
              onClick={() => {
                onSelectValue(null);
                onClose();
              }}
              className="mt-1 w-full rounded-lg px-2 py-1 text-left text-[11px] text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              Clear
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function MultiSelectCell({
  row,
  col,
  allRows,
  isOpen,
  onToggleOpen,
  onClose,
  onUpdateValues,
}: {
  row: DatabaseRow;
  col: DatabaseColumnSchema;
  allRows: DatabaseRow[];
  isOpen: boolean;
  onToggleOpen: () => void;
  onClose: () => void;
  onUpdateValues: (nextValues: string[]) => void;
}) {
  const [draft, setDraft] = useState("");
  const currentValues = normalizeStringArrayValue(
    extractRowFieldValue(row, col.key),
  );
  const options = discoverColumnOptions(col, allRows);

  const toggleVal = (val: string) => {
    const exists = currentValues.some(
      (item) => item.toLowerCase() === val.toLowerCase(),
    );
    const next = exists
      ? currentValues.filter((item) => item.toLowerCase() !== val.toLowerCase())
      : [...currentValues, val];
    onUpdateValues(next);
  };

  return (
    <div className="relative">
      <div className="flex flex-wrap items-center gap-1">
        {currentValues.map((val) => {
          const opt = options.find(
            (o) => o.value.toLowerCase() === val.toLowerCase(),
          );
          const cls = OPTION_COLOR_CLASSES[opt?.color ?? "gray"];
          return (
            <span
              key={val}
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${cls.badge}`}
            >
              <span>{val}</span>
              <button
                type="button"
                aria-label={`Remove ${val} from ${row.title}`}
                onClick={() => toggleVal(val)}
                className="rounded-full opacity-70 transition-opacity hover:text-[#d70015] hover:opacity-100 dark:hover:text-[#ff453a]"
              >
                <X className="h-2.5 w-2.5" />
              </button>
            </span>
          );
        })}
        <button
          type="button"
          aria-label={`${col.label} for ${row.title}`}
          onClick={onToggleOpen}
          className="inline-flex h-5 items-center rounded-md px-1 text-[11px] text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
        >
          <Plus className="h-3 w-3" />
        </button>
      </div>

      {isOpen && (
        <div className="absolute top-full left-0 z-30 mt-1 w-52 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-1.5 shadow-[var(--mn-shadow-lg)] backdrop-blur-md">
          <div className="max-h-40 space-y-0.5 overflow-y-auto">
            {options.map((opt) => {
              const selected = currentValues.some(
                (v) => v.toLowerCase() === opt.value.toLowerCase(),
              );
              const cls = OPTION_COLOR_CLASSES[opt.color];
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => toggleVal(opt.value)}
                  className={`flex w-full items-center justify-between rounded-lg px-2 py-1 text-left text-xs transition-colors hover:bg-[var(--mn-hover)] ${
                    selected ? "bg-[var(--mn-active)] font-semibold" : ""
                  }`}
                >
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${cls.badge}`}
                  >
                    {opt.value}
                  </span>
                  {selected && (
                    <Check className="h-3 w-3 text-[var(--mn-accent)]" />
                  )}
                </button>
              );
            })}
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const clean = draft.trim();
              if (!clean) {
                return;
              }
              if (
                !currentValues.some(
                  (v) => v.toLowerCase() === clean.toLowerCase(),
                )
              ) {
                onUpdateValues([...currentValues, clean]);
              }
              setDraft("");
            }}
            className="mt-1.5 flex items-center gap-1 border-t border-[var(--mn-border)] pt-1.5"
          >
            <input
              type="text"
              placeholder="Add tag..."
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              className="min-w-0 flex-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-0.5 text-[11px] text-[var(--mn-text)] focus:border-[var(--mn-accent)] focus:outline-none"
              autoFocus
            />
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg px-2 py-0.5 text-[11px] text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              Done
            </button>
          </form>
        </div>
      )}
    </div>
  );
}

export function TableView({
  rows,
  allRows,
  schema,
  sourceFolder,
  readOnly = false,
  onSchemaChange,
  onPatchNote,
  onCreateNote,
  onOpenNote,
}: TableViewProps) {
  const [openColMenuKey, setOpenColMenuKey] = useState<string | null>(null);
  const [openCellKey, setOpenCellKey] = useState<string | null>(null);
  const [editingTitleRel, setEditingTitleRel] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  const [newOptionName, setNewOptionName] = useState("");
  const [newOptionColor, setNewOptionColor] = useState<OptionColor>("blue");
  const [creatingRow, setCreatingRow] = useState(false);
  const [newRowTitle, setNewRowTitle] = useState("");

  useEffect(() => {
    if (!openColMenuKey && !openCellKey) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpenColMenuKey(null);
        setOpenCellKey(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openCellKey, openColMenuKey]);

  const visibleColumns = schema.columns.filter((c) => c.visible !== false);
  const hiddenColumns = schema.columns.filter((c) => c.visible === false);

  const updateColumn = (
    colKey: string,
    updater: (col: DatabaseColumnSchema) => DatabaseColumnSchema,
  ) => {
    if (readOnly) {
      return;
    }
    onSchemaChange({
      ...schema,
      columns: schema.columns.map((c) => (c.key === colKey ? updater(c) : c)),
    });
  };

  const deleteColumn = (colKey: string) => {
    if (readOnly || colKey === "title") {
      return;
    }
    onSchemaChange({
      ...schema,
      columns: schema.columns.filter((c) => c.key !== colKey),
    });
    setOpenColMenuKey(null);
  };

  const handleCreateRowSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) {
      return;
    }
    const cleanTitle = newRowTitle.trim() || "Untitled";
    const prefill: Record<string, unknown> = {};
    for (const f of schema.filters ?? []) {
      if (
        f.op === "eq" &&
        f.field !== "title" &&
        f.value !== undefined &&
        f.value !== null
      ) {
        prefill[f.field] = f.field === "tags" ? [String(f.value)] : f.value;
      }
    }
    setCreatingRow(false);
    setNewRowTitle("");
    await onCreateNote(sourceFolder, cleanTitle, prefill);
  };

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-[var(--mn-bg)]">
      {!readOnly && hiddenColumns.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--mn-border)] bg-[var(--mn-sidebar)]/50 px-3.5 py-1.5 text-[11px] text-[var(--mn-muted)]">
          <span>Hidden columns:</span>
          {hiddenColumns.map((col) => (
            <button
              key={col.key}
              type="button"
              onClick={() =>
                updateColumn(col.key, (c) => ({ ...c, visible: true }))
              }
              className="rounded-md border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-0.5 transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              + {col.label}
            </button>
          ))}
        </div>
      )}

      <div className="flex-1 overflow-auto">
        <table className="w-full border-collapse text-left text-xs">
          <thead className="sticky top-0 z-10 bg-[var(--mn-bg)]">
            <tr className="border-b border-[var(--mn-border-strong)]">
              {visibleColumns.map((col) => {
                const isSorted = schema.sort?.field === col.key;
                const menuOpen = openColMenuKey === col.key;
                const colOptions =
                  col.type === "select" || col.type === "multi_select"
                    ? discoverColumnOptions(col, allRows)
                    : [];

                return (
                  <th
                    key={col.key}
                    style={col.width ? { width: `${col.width}px` } : undefined}
                    className="relative px-3 py-2 text-[11px] font-semibold text-[var(--mn-muted)]"
                  >
                    {readOnly ? (
                      <div className="flex w-full items-center justify-between gap-1.5 px-1 py-0.5 text-left">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <ColumnTypeIcon type={col.type} />
                          <span className="truncate">{col.label}</span>
                        </span>
                        {isSorted &&
                          (schema.sort?.direction === "desc" ? (
                            <ArrowDown className="h-3 w-3 shrink-0" />
                          ) : (
                            <ArrowUp className="h-3 w-3 shrink-0" />
                          ))}
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() =>
                          setOpenColMenuKey(menuOpen ? null : col.key)
                        }
                        className="flex w-full items-center justify-between gap-1.5 rounded-md px-1 py-0.5 text-left transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <ColumnTypeIcon type={col.type} />
                          <span className="truncate">{col.label}</span>
                        </span>
                        {isSorted &&
                          (schema.sort?.direction === "desc" ? (
                            <ArrowDown className="h-3 w-3 shrink-0" />
                          ) : (
                            <ArrowUp className="h-3 w-3 shrink-0" />
                          ))}
                      </button>
                    )}

                    {!readOnly && menuOpen && (
                      <div className="absolute top-full left-1 z-30 mt-1 w-64 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-2.5 text-xs font-normal text-[var(--mn-text)] shadow-[var(--mn-shadow-lg)] backdrop-blur-md">
                        <div className="space-y-2">
                          <div>
                            <label className="mb-1 block text-[10px] font-semibold text-[var(--mn-muted)] uppercase">
                              Column Label
                            </label>
                            <ColumnLabelInput
                              label={col.label}
                              colKey={col.key}
                              onCommit={(nextLabel) =>
                                updateColumn(col.key, (c) => ({
                                  ...c,
                                  label: nextLabel,
                                }))
                              }
                            />
                          </div>

                          {col.key !== "title" && (
                            <div>
                              <label className="mb-1 block text-[10px] font-semibold text-[var(--mn-muted)] uppercase">
                                Property Type
                              </label>
                              <select
                                value={col.type}
                                onChange={(e) =>
                                  updateColumn(col.key, (c) => ({
                                    ...c,
                                    type: e.target.value as ColumnType,
                                  }))
                                }
                                className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-1 text-xs text-[var(--mn-text)] focus:border-[var(--mn-accent)] focus:outline-none"
                              >
                                {COLUMN_TYPE_OPTIONS.map((opt) => (
                                  <option key={opt.type} value={opt.type}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                            </div>
                          )}

                          <div className="flex gap-1 border-t border-[var(--mn-border)] pt-2">
                            <button
                              type="button"
                              onClick={() => {
                                onSchemaChange({
                                  ...schema,
                                  sort: { field: col.key, direction: "asc" },
                                });
                                setOpenColMenuKey(null);
                              }}
                              className="flex-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-1 text-[11px] transition-colors hover:bg-[var(--mn-hover)]"
                            >
                              Sort Asc
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                onSchemaChange({
                                  ...schema,
                                  sort: { field: col.key, direction: "desc" },
                                });
                                setOpenColMenuKey(null);
                              }}
                              className="flex-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-1 text-[11px] transition-colors hover:bg-[var(--mn-hover)]"
                            >
                              Sort Desc
                            </button>
                          </div>

                          {(col.type === "select" ||
                            col.type === "multi_select") && (
                            <div className="border-t border-[var(--mn-border)] pt-2">
                              <div className="mb-1 flex items-center gap-1 text-[10px] font-semibold text-[var(--mn-muted)] uppercase">
                                <ListChecks className="h-3 w-3" />
                                <span>Options &amp; Colors</span>
                              </div>
                              <div className="max-h-32 space-y-1 overflow-y-auto">
                                {colOptions.map((opt) => (
                                  <div
                                    key={opt.value}
                                    className="flex items-center justify-between gap-1"
                                  >
                                    <span
                                      className={`truncate rounded-full px-2 py-0.5 text-[11px] font-medium ${
                                        OPTION_COLOR_CLASSES[opt.color].badge
                                      }`}
                                    >
                                      {opt.value}
                                    </span>
                                    <div className="flex items-center gap-1">
                                      <select
                                        aria-label={`Color for ${opt.value}`}
                                        value={opt.color}
                                        onChange={(e) => {
                                          const nextColor = e.target
                                            .value as OptionColor;
                                          const base = discoverColumnOptions(
                                            col,
                                            allRows,
                                          );
                                          updateColumn(col.key, (c) => ({
                                            ...c,
                                            options: base.map((o) =>
                                              o.value === opt.value
                                                ? { ...o, color: nextColor }
                                                : o,
                                            ),
                                          }));
                                        }}
                                        className="rounded-md border border-[var(--mn-border)] bg-[var(--mn-surface)] px-1 py-0.5 text-[10px] text-[var(--mn-text)]"
                                      >
                                        {OPTION_COLORS.map((cName) => (
                                          <option key={cName} value={cName}>
                                            {OPTION_COLOR_CLASSES[cName].label}
                                          </option>
                                        ))}
                                      </select>
                                      <button
                                        type="button"
                                        aria-label={`Remove option ${opt.value}`}
                                        onClick={() => {
                                          updateColumn(col.key, (c) => ({
                                            ...c,
                                            options: (c.options ?? []).filter(
                                              (o) => o.value !== opt.value,
                                            ),
                                          }));
                                        }}
                                        className="rounded p-0.5 text-[var(--mn-muted)] transition-colors hover:text-[#d70015] dark:hover:text-[#ff453a]"
                                      >
                                        <X className="h-3 w-3" />
                                      </button>
                                    </div>
                                  </div>
                                ))}
                              </div>

                              <form
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  const clean = newOptionName.trim();
                                  if (!clean) {
                                    return;
                                  }
                                  const existing = discoverColumnOptions(
                                    col,
                                    allRows,
                                  );
                                  if (
                                    !existing.some(
                                      (o) =>
                                        o.value.toLowerCase() ===
                                        clean.toLowerCase(),
                                    )
                                  ) {
                                    updateColumn(col.key, (c) => ({
                                      ...c,
                                      options: [
                                        ...existing,
                                        { value: clean, color: newOptionColor },
                                      ],
                                    }));
                                  }
                                  setNewOptionName("");
                                }}
                                className="mt-1.5 flex items-center gap-1"
                              >
                                <input
                                  type="text"
                                  placeholder="Add option..."
                                  value={newOptionName}
                                  onChange={(e) =>
                                    setNewOptionName(e.target.value)
                                  }
                                  className="min-w-0 flex-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-0.5 text-[11px] text-[var(--mn-text)] focus:border-[var(--mn-accent)] focus:outline-none"
                                />
                                <select
                                  value={newOptionColor}
                                  onChange={(e) =>
                                    setNewOptionColor(
                                      e.target.value as OptionColor,
                                    )
                                  }
                                  className="rounded-md border border-[var(--mn-border)] bg-[var(--mn-surface)] px-1 py-0.5 text-[10px] text-[var(--mn-text)]"
                                >
                                  {OPTION_COLORS.map((cName) => (
                                    <option key={cName} value={cName}>
                                      {OPTION_COLOR_CLASSES[cName].label}
                                    </option>
                                  ))}
                                </select>
                                <button
                                  type="submit"
                                  className="rounded-md bg-[var(--mn-accent)] px-2 py-0.5 text-[10px] font-medium text-[var(--mn-accent-fg)]"
                                >
                                  Add
                                </button>
                              </form>
                            </div>
                          )}

                          {col.key !== "title" && (
                            <div className="flex items-center justify-between border-t border-[var(--mn-border)] pt-2">
                              <button
                                type="button"
                                onClick={() => {
                                  updateColumn(col.key, (c) => ({
                                    ...c,
                                    visible: false,
                                  }));
                                  setOpenColMenuKey(null);
                                }}
                                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                              >
                                <EyeOff className="h-3 w-3" />
                                <span>Hide</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => deleteColumn(col.key)}
                                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-[#d70015] transition-colors hover:bg-[#d70015]/10 dark:text-[#ff453a] dark:hover:bg-[#ff453a]/15"
                              >
                                <Trash2 className="h-3 w-3" />
                                <span>Delete</span>
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>

          <tbody>
            {rows.map((row) => (
              <tr
                key={row.rel_path}
                data-row-rel={row.rel_path}
                className="group border-b border-[var(--mn-border)] transition-colors hover:bg-[var(--mn-hover)]/50"
              >
                {visibleColumns.map((col) => {
                  const cellId = `${row.rel_path}::${col.key}`;
                  const cellVal = extractRowFieldValue(row, col.key);

                  if (col.type === "title") {
                    if (readOnly) {
                      return (
                        <td key={col.key} className="px-3 py-2">
                          <span className="block truncate text-[12.5px] font-medium text-[var(--mn-text)]">
                            {row.title}
                          </span>
                        </td>
                      );
                    }
                    const isEditingTitle = editingTitleRel === row.rel_path;
                    return (
                      <td
                        key={col.key}
                        className="px-3 py-2"
                      >
                        {isEditingTitle ? (
                          <input
                            type="text"
                            aria-label={`Title for ${row.title}`}
                            value={titleDraft}
                            onChange={(e) => setTitleDraft(e.target.value)}
                            onBlur={() => {
                              const clean = titleDraft.trim();
                              setEditingTitleRel(null);
                              if (clean && clean !== row.title) {
                                void onPatchNote(row.rel_path, { title: clean });
                              }
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.currentTarget.blur();
                              } else if (e.key === "Escape") {
                                setEditingTitleRel(null);
                              }
                            }}
                            className="w-full rounded-lg border border-[var(--mn-accent)] bg-[var(--mn-surface)] px-2 py-0.5 text-xs font-medium text-[var(--mn-text)] focus:outline-none"
                            autoFocus
                          />
                        ) : (
                          <div className="flex items-center justify-between gap-1.5">
                            <button
                              type="button"
                              onClick={() => onOpenNote(row.rel_path)}
                              className="flex min-w-0 flex-1 items-center text-left text-[12.5px] font-medium text-[var(--mn-text)] transition-colors hover:text-[var(--mn-accent)]"
                            >
                              <span className="truncate">{row.title}</span>
                            </button>
                            <button
                              type="button"
                              aria-label={`Edit title for ${row.title}`}
                              onClick={() => {
                                setEditingTitleRel(row.rel_path);
                                setTitleDraft(row.title);
                              }}
                              className="rounded-md p-0.5 text-[var(--mn-muted)] opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                          </div>
                        )}
                      </td>
                    );
                  }

                  if (col.type === "checkbox") {
                    const checked = Boolean(cellVal);
                    return (
                      <td
                        key={col.key}
                        className="px-3 py-2"
                      >
                        <input
                          type="checkbox"
                          aria-label={`${col.label} for ${row.title}`}
                          checked={checked}
                          disabled={readOnly}
                          onChange={(e) => {
                            if (!readOnly) {
                              void onPatchNote(row.rel_path, {
                                [col.key]: e.target.checked,
                              });
                            }
                          }}
                          className="h-3.5 w-3.5 rounded accent-[var(--mn-accent)]"
                        />
                      </td>
                    );
                  }

                  if (col.type === "date") {
                    const rawStr = typeof cellVal === "string" ? cellVal : "";
                    const dateStr = /^\d{4}-\d{2}-\d{2}/.test(rawStr)
                      ? rawStr.slice(0, 10)
                      : "";
                    if (readOnly) {
                      return (
                        <td key={col.key} className="px-2.5 py-1.5">
                          <span className="px-1 py-0.5 text-xs text-[var(--mn-text)]">
                            {dateStr || "—"}
                          </span>
                        </td>
                      );
                    }
                    return (
                      <td
                        key={col.key}
                        className="px-2.5 py-1.5"
                      >
                        <input
                          type="date"
                          aria-label={`${col.label} for ${row.title}`}
                          value={dateStr}
                          onChange={(e) =>
                            void onPatchNote(row.rel_path, {
                              [col.key]: e.target.value || null,
                            })
                          }
                          className="rounded-md border border-transparent bg-transparent px-1 py-0.5 text-xs text-[var(--mn-text)] focus:border-[var(--mn-accent)] focus:bg-[var(--mn-surface)] focus:outline-none"
                        />
                      </td>
                    );
                  }

                  if (col.type === "select") {
                    if (readOnly) {
                      const current =
                        typeof cellVal === "string" && cellVal.trim().length > 0
                          ? cellVal.trim()
                          : null;
                      const options = discoverColumnOptions(col, allRows);
                      const matched = current
                        ? options.find(
                            (o) => o.value.toLowerCase() === current.toLowerCase(),
                          )
                        : null;
                      const cls = OPTION_COLOR_CLASSES[matched?.color ?? "gray"];
                      return (
                        <td key={col.key} className="px-2.5 py-1.5">
                          {current ? (
                            <span
                              className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${cls.badge}`}
                            >
                              <span className={`h-1.5 w-1.5 rounded-full ${cls.dot}`} />
                              <span className="truncate">{current}</span>
                            </span>
                          ) : (
                            <span className="px-1 text-[11px] text-[var(--mn-muted)]/60">
                              —
                            </span>
                          )}
                        </td>
                      );
                    }
                    return (
                      <td
                        key={col.key}
                        className="px-2.5 py-1.5"
                      >
                        <SelectCell
                          row={row}
                          col={col}
                          allRows={allRows}
                          isOpen={openCellKey === cellId}
                          onToggleOpen={() =>
                            setOpenCellKey(openCellKey === cellId ? null : cellId)
                          }
                          onClose={() => setOpenCellKey(null)}
                          onSelectValue={(val) =>
                            void onPatchNote(row.rel_path, { [col.key]: val })
                          }
                        />
                      </td>
                    );
                  }

                  if (col.type === "multi_select") {
                    if (readOnly) {
                      const vals = normalizeStringArrayValue(cellVal);
                      const options = discoverColumnOptions(col, allRows);
                      return (
                        <td key={col.key} className="px-2.5 py-1.5">
                          <div className="flex flex-wrap items-center gap-1">
                            {vals.length > 0 ? (
                              vals.map((val) => {
                                const opt = options.find(
                                  (o) => o.value.toLowerCase() === val.toLowerCase(),
                                );
                                const cls = OPTION_COLOR_CLASSES[opt?.color ?? "gray"];
                                return (
                                  <span
                                    key={val}
                                    className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${cls.badge}`}
                                  >
                                    {val}
                                  </span>
                                );
                              })
                            ) : (
                              <span className="px-1 text-[11px] text-[var(--mn-muted)]/60">
                                —
                              </span>
                            )}
                          </div>
                        </td>
                      );
                    }
                    return (
                      <td
                        key={col.key}
                        className="px-2.5 py-1.5"
                      >
                        <MultiSelectCell
                          row={row}
                          col={col}
                          allRows={allRows}
                          isOpen={openCellKey === cellId}
                          onToggleOpen={() =>
                            setOpenCellKey(openCellKey === cellId ? null : cellId)
                          }
                          onClose={() => setOpenCellKey(null)}
                          onUpdateValues={(nextVals) =>
                            void onPatchNote(row.rel_path, {
                              [col.key]: nextVals,
                            })
                          }
                        />
                      </td>
                    );
                  }

                  if (readOnly) {
                    const displayStr =
                      cellVal === null || cellVal === undefined
                        ? ""
                        : typeof cellVal === "object"
                          ? JSON.stringify(cellVal)
                          : String(cellVal);
                    return (
                      <td key={col.key} className="px-2.5 py-1.5">
                        <span className="block px-1.5 py-0.5 text-xs text-[var(--mn-text)]">
                          {displayStr || "—"}
                        </span>
                      </td>
                    );
                  }

                  return (
                    <td
                      key={col.key}
                      className="px-2.5 py-1.5"
                    >
                      <TextOrNumberCell
                        value={cellVal}
                        ariaLabel={`${col.label} for ${row.title}`}
                        isNumber={col.type === "number"}
                        onCommit={(nextValue) =>
                          void onPatchNote(row.rel_path, {
                            [col.key]: nextValue,
                          })
                        }
                      />
                    </td>
                  );
                })}
              </tr>
            ))}

            {rows.length === 0 && (
              <tr>
                <td
                  colSpan={Math.max(1, visibleColumns.length)}
                  className="px-4 py-8 text-center text-xs text-[var(--mn-muted)]"
                >
                  No matching notes in this view.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Footer: + New Row & Count */}
      <div className="flex items-center justify-between border-t border-[var(--mn-border)] bg-[var(--mn-bg)] px-3.5 py-2 text-xs">
        {readOnly ? (
          <span />
        ) : creatingRow ? (
          <form
            onSubmit={(e) => void handleCreateRowSubmit(e)}
            className="flex items-center gap-1.5"
          >
            <input
              type="text"
              aria-label="New row title"
              placeholder="New note title..."
              value={newRowTitle}
              onChange={(e) => setNewRowTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setCreatingRow(false);
                }
              }}
              className="w-52 rounded-lg border border-[var(--mn-accent)] bg-[var(--mn-surface)] px-2.5 py-1 text-xs text-[var(--mn-text)] focus:outline-none"
              autoFocus
            />
            <button
              type="submit"
              className="rounded-lg bg-[var(--mn-accent)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90"
            >
              Create
            </button>
            <button
              type="button"
              onClick={() => setCreatingRow(false)}
              className="rounded-lg px-2 py-1 text-[11.5px] text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              Cancel
            </button>
          </form>
        ) : (
          <button
            type="button"
            aria-label="New row"
            onClick={() => setCreatingRow(true)}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] font-medium text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={1.6} />
            <span>New Row</span>
          </button>
        )}

        <span className="text-[11px] tabular-nums text-[var(--mn-muted)]">
          {rows.length} {rows.length === 1 ? "note" : "notes"}
        </span>
      </div>
    </div>
  );
}
