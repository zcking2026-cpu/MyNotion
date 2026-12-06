import {
  closestCorners,
  type CollisionDetection,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  type DragStartEvent,
  KeyboardSensor,
  PointerSensor,
  pointerWithin,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { GripVertical, Palette, Plus, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import {
  coerceLaneValueForColumn,
  type DatabaseColumnSchema,
  type DatabaseRow,
  type DatabaseViewSchema,
  discoverColumnOptions,
  extractRowFieldValue,
  formatColumnLabel,
  formatScalarLaneValue,
  normalizeStringArrayValue,
  OPTION_COLOR_CLASSES,
  OPTION_COLORS,
  type OptionColor,
  type SelectOption,
  UNCATEGORIZED_LANE_KEY,
} from "./types";

export interface KanbanViewProps {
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

interface LaneDescriptor {
  key: string;
  label: string;
  color: OptionColor;
  isUncategorized: boolean;
}

const LANE_DROPPABLE_PREFIX = "lane:";

function toLaneDroppableId(laneKey: string): string {
  return `${LANE_DROPPABLE_PREFIX}${laneKey}`;
}

const kanbanCollisionDetection: CollisionDetection = (args) => {
  const pointerCollisions = pointerWithin(args);
  if (pointerCollisions.length > 0) {
    return pointerCollisions;
  }
  return closestCorners(args);
};

function CardContent({
  row,
  visibleMetaCols,
  allRows,
  readOnly = false,
  onOpenNote,
}: {
  row: DatabaseRow;
  visibleMetaCols: DatabaseColumnSchema[];
  allRows: DatabaseRow[];
  readOnly?: boolean;
  onOpenNote: (relPath: string) => void;
}) {
  return (
    <div className="space-y-2">
      <div className="flex items-start gap-1.5">
        {!readOnly && (
          <GripVertical className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--mn-muted)]/45 transition-colors group-hover:text-[var(--mn-muted)]" />
        )}
        {readOnly ? (
          <span className="flex min-w-0 flex-1 text-left text-[12.5px] font-medium leading-snug text-[var(--mn-text)]">
            <span className="line-clamp-2">{row.title}</span>
          </span>
        ) : (
          <button
            type="button"
            onClick={() => onOpenNote(row.rel_path)}
            className="flex min-w-0 flex-1 text-left text-[12.5px] font-medium leading-snug text-[var(--mn-text)] transition-colors hover:text-[var(--mn-accent)]"
          >
            <span className="line-clamp-2">{row.title}</span>
          </button>
        )}
      </div>

      {visibleMetaCols.length > 0 && (
        <div className={`flex flex-wrap gap-1 ${readOnly ? "" : "pl-5"}`}>
          {visibleMetaCols.map((col) => {
            const raw = extractRowFieldValue(row, col.key);
            if (raw === undefined || raw === null || raw === "") {
              return null;
            }
            if (col.type === "checkbox") {
              return (
                <span
                  key={col.key}
                  className="rounded-md bg-[var(--mn-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--mn-muted)]"
                >
                  {col.label}: {raw ? "Yes" : "No"}
                </span>
              );
            }
            if (col.type === "multi_select") {
              const vals = normalizeStringArrayValue(raw);
              if (vals.length === 0) {
                return null;
              }
              const opts = discoverColumnOptions(col, allRows);
              return vals.map((v) => {
                const opt = opts.find(
                  (o) => o.value.toLowerCase() === v.toLowerCase(),
                );
                const cls = OPTION_COLOR_CLASSES[opt?.color ?? "gray"];
                return (
                  <span
                    key={`${col.key}-${v}`}
                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${cls.badge}`}
                  >
                    {v}
                  </span>
                );
              });
            }
            if (col.type === "select") {
              const valStr = String(raw).trim();
              if (!valStr) {
                return null;
              }
              const opts = discoverColumnOptions(col, allRows);
              const opt = opts.find(
                (o) => o.value.toLowerCase() === valStr.toLowerCase(),
              );
              const cls = OPTION_COLOR_CLASSES[opt?.color ?? "gray"];
              return (
                <span
                  key={col.key}
                  className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${cls.badge}`}
                >
                  {valStr}
                </span>
              );
            }
            return (
              <span
                key={col.key}
                className="rounded-md bg-[var(--mn-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--mn-muted)]"
              >
                {col.label}: {String(raw)}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

function SortableKanbanCard({
  row,
  laneKey,
  lanes,
  visibleMetaCols,
  allRows,
  readOnly = false,
  onOpenNote,
  onMoveToLane,
}: {
  row: DatabaseRow;
  laneKey: string;
  lanes: LaneDescriptor[];
  visibleMetaCols: DatabaseColumnSchema[];
  allRows: DatabaseRow[];
  readOnly?: boolean;
  onOpenNote: (relPath: string) => void;
  onMoveToLane: (relPath: string, targetLaneKey: string) => void;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: row.rel_path,
    disabled: readOnly,
    data: { type: "card", laneKey, row },
  });

  const style: React.CSSProperties = {
    transform: transform
      ? `translate3d(${Math.round(transform.x)}px, ${Math.round(transform.y)}px, 0)`
      : undefined,
    transition,
    opacity: isDragging ? 0.45 : 1,
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      data-card-rel={row.rel_path}
      {...(readOnly ? {} : attributes)}
      {...(readOnly ? {} : listeners)}
      className={`group rounded-[10px] border border-[var(--mn-border)] bg-[var(--mn-surface)] p-2.5 shadow-[var(--mn-shadow-sm)] transition-colors ${
        readOnly
          ? ""
          : "cursor-grab hover:border-[var(--mn-border-strong)] active:cursor-grabbing"
      }`}
    >
      <CardContent
        row={row}
        visibleMetaCols={visibleMetaCols}
        allRows={allRows}
        readOnly={readOnly}
        onOpenNote={onOpenNote}
      />
      {!readOnly && (
        <div className="mt-1.5 flex justify-end pl-5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
          <select
            aria-label={`Move ${row.title} to lane`}
            value={laneKey}
            onPointerDown={(e) => e.stopPropagation()}
            onChange={(e) => {
              if (e.target.value !== laneKey) {
                onMoveToLane(row.rel_path, e.target.value);
              }
            }}
            className="rounded-md border border-[var(--mn-border)] bg-[var(--mn-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--mn-muted)] focus:border-[var(--mn-accent)] focus:outline-none"
          >
            {lanes.map((lane) => (
              <option key={lane.key} value={lane.key}>
                Move: {lane.label}
              </option>
            ))}
          </select>
        </div>
      )}
    </div>
  );
}

function KanbanLaneColumn({
  lane,
  laneRows,
  allLanes,
  visibleMetaCols,
  allRows,
  readOnly = false,
  onOpenNote,
  onMoveToLane,
  onChangeLaneColor,
  onDeleteEmptyLane,
  onCreateCardInLane,
}: {
  lane: LaneDescriptor;
  laneRows: DatabaseRow[];
  allLanes: LaneDescriptor[];
  visibleMetaCols: DatabaseColumnSchema[];
  allRows: DatabaseRow[];
  readOnly?: boolean;
  onOpenNote: (relPath: string) => void;
  onMoveToLane: (relPath: string, targetLaneKey: string) => void;
  onChangeLaneColor: (laneKey: string, color: OptionColor) => void;
  onDeleteEmptyLane: (laneKey: string) => void;
  onCreateCardInLane: (laneKey: string, title: string) => Promise<void>;
}) {
  const { setNodeRef, isOver } = useDroppable({
    id: toLaneDroppableId(lane.key),
    disabled: readOnly,
    data: { type: "lane", laneKey: lane.key },
  });

  const [colorMenuOpen, setColorMenuOpen] = useState(false);
  const [creatingCard, setCreatingCard] = useState(false);
  const [newCardTitle, setNewCardTitle] = useState("");

  const colorClasses = OPTION_COLOR_CLASSES[lane.color];

  const handleSubmitNewCard = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newCardTitle.trim() || "Untitled";
    setCreatingCard(false);
    setNewCardTitle("");
    await onCreateCardInLane(lane.key, clean);
  };

  return (
    <div
      ref={setNodeRef}
      data-lane-key={lane.key}
      className={`flex max-h-full w-72 shrink-0 flex-col rounded-xl bg-[var(--mn-sidebar)] p-2.5 transition-colors ${
        isOver ? "ring-1 ring-[var(--mn-accent)]" : ""
      }`}
    >
      {/* Lane Header */}
      <div className="relative mb-2 flex items-center justify-between gap-2 px-0.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold ${colorClasses.badge}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${colorClasses.dot}`} />
            <span className="truncate">{lane.label}</span>
          </span>
          <span className="text-[11px] font-medium tabular-nums text-[var(--mn-muted)]">
            {laneRows.length}
          </span>
        </div>

        {!readOnly && !lane.isUncategorized && (
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              aria-label={`Lane color for ${lane.label}`}
              title="Change lane color"
              onClick={() => setColorMenuOpen((v) => !v)}
              className="rounded-md p-1 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              <Palette className="h-3.5 w-3.5" strokeWidth={1.6} />
            </button>
            {laneRows.length === 0 && (
              <button
                type="button"
                aria-label={`Remove lane ${lane.label}`}
                title="Remove empty lane"
                onClick={() => onDeleteEmptyLane(lane.key)}
                className="rounded-md p-1 text-[var(--mn-muted)] transition-colors hover:bg-[#d70015]/10 hover:text-[#d70015] dark:hover:bg-[#ff453a]/15 dark:hover:text-[#ff453a]"
              >
                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.6} />
              </button>
            )}
          </div>
        )}

        {!readOnly && colorMenuOpen && (
          <div className="absolute top-full right-0 z-20 mt-1 flex items-center gap-1.5 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-2 shadow-[var(--mn-shadow-lg)] backdrop-blur-md">
            {OPTION_COLORS.map((cName) => (
              <button
                key={cName}
                type="button"
                aria-label={`Set ${lane.label} color ${cName}`}
                onClick={() => {
                  onChangeLaneColor(lane.key, cName);
                  setColorMenuOpen(false);
                }}
                className={`h-4 w-4 rounded-full ${OPTION_COLOR_CLASSES[cName].dot} ${
                  lane.color === cName
                    ? "ring-2 ring-[var(--mn-accent)] ring-offset-1 ring-offset-[var(--mn-surface)]"
                    : ""
                }`}
              />
            ))}
          </div>
        )}
      </div>

      {/* Cards List */}
      <div className="flex-1 space-y-2 overflow-y-auto pr-0.5">
        <SortableContext
          items={laneRows.map((r) => r.rel_path)}
          strategy={verticalListSortingStrategy}
        >
          {laneRows.map((row) => (
            <SortableKanbanCard
              key={row.rel_path}
              row={row}
              laneKey={lane.key}
              lanes={allLanes}
              visibleMetaCols={visibleMetaCols}
              allRows={allRows}
              readOnly={readOnly}
              onOpenNote={onOpenNote}
              onMoveToLane={onMoveToLane}
            />
          ))}
        </SortableContext>

        {laneRows.length === 0 && (
          <div className="rounded-[10px] border border-dashed border-[var(--mn-border-strong)] px-3 py-5 text-center text-[11px] text-[var(--mn-muted)]">
            {readOnly ? "No cards" : "Drop card here"}
          </div>
        )}
      </div>

      {/* + New Card in Lane */}
      {!readOnly && (
        <div className="mt-2 pt-1">
          {creatingCard ? (
            <form
              onSubmit={(e) => void handleSubmitNewCard(e)}
              className="space-y-2 rounded-[10px] border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] p-2.5 shadow-[var(--mn-shadow-sm)]"
            >
              <input
                type="text"
                aria-label={`New card title in ${lane.label}`}
                placeholder="Card title..."
                value={newCardTitle}
                onChange={(e) => setNewCardTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setCreatingCard(false);
                  }
                }}
                className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2.5 py-1 text-xs text-[var(--mn-text)] focus:border-[var(--mn-accent)] focus:outline-none"
                autoFocus
              />
              <div className="flex items-center gap-1.5">
                <button
                  type="submit"
                  className="rounded-lg bg-[var(--mn-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90"
                >
                  Create
                </button>
                <button
                  type="button"
                  onClick={() => setCreatingCard(false)}
                  className="rounded-lg px-2 py-1 text-[11px] text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            <button
              type="button"
              aria-label={`New card in ${lane.label}`}
              onClick={() => setCreatingCard(true)}
              className="flex w-full items-center gap-1 rounded-lg px-2 py-1.5 text-[11.5px] font-medium text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span>New Card</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function KanbanView({
  rows,
  allRows,
  schema,
  sourceFolder,
  readOnly = false,
  onSchemaChange,
  onPatchNote,
  onCreateNote,
  onOpenNote,
}: KanbanViewProps) {
  const [activeCardRel, setActiveCardRel] = useState<string | null>(null);
  const [addingLane, setAddingLane] = useState(false);
  const [newLaneName, setNewLaneName] = useState("");
  const [newLaneColor, setNewLaneColor] = useState<OptionColor>("amber");

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const groupByKey =
    schema.groupBy ??
    schema.columns.find((c) => c.type === "select")?.key ??
    "status";

  const groupCol: DatabaseColumnSchema = useMemo(
    () =>
      schema.columns.find((c) => c.key === groupByKey) ?? {
        key: groupByKey,
        label: formatColumnLabel(groupByKey),
        type: "select",
        visible: true,
      },
    [groupByKey, schema.columns],
  );

  const visibleMetaCols = useMemo(
    () =>
      schema.columns.filter(
        (c) =>
          c.visible !== false &&
          c.key !== "title" &&
          c.key !== groupByKey,
      ),
    [groupByKey, schema.columns],
  );

  const discoveredOptions: SelectOption[] = useMemo(
    () => discoverColumnOptions(groupCol, allRows),
    [allRows, groupCol],
  );

  const { lanes, rowsByLane } = useMemo(() => {
    const laneList: LaneDescriptor[] = discoveredOptions.map((opt) => ({
      key: opt.value,
      label: opt.value,
      color: opt.color,
      isUncategorized: false,
    }));

    const grouped = new Map<string, DatabaseRow[]>();
    for (const lane of laneList) {
      grouped.set(lane.key, []);
    }

    const uncategorized: DatabaseRow[] = [];
    for (const row of rows) {
      const rawVal = extractRowFieldValue(row, groupByKey);
      const valStr = formatScalarLaneValue(rawVal);
      if (!valStr) {
        uncategorized.push(row);
        continue;
      }
      const matched = laneList.find(
        (l) => l.key.toLowerCase() === valStr.toLowerCase(),
      );
      if (matched) {
        grouped.get(matched.key)?.push(row);
      } else {
        // Row matches a value discovered only in filtered subset
        const extraKey = valStr;
        laneList.push({
          key: extraKey,
          label: extraKey,
          color: "gray",
          isUncategorized: false,
        });
        grouped.set(extraKey, [row]);
      }
    }

    if (uncategorized.length > 0 || laneList.length === 0) {
      laneList.push({
        key: UNCATEGORIZED_LANE_KEY,
        label: `No ${groupCol.label}`,
        color: "gray",
        isUncategorized: true,
      });
      grouped.set(UNCATEGORIZED_LANE_KEY, uncategorized);
    }

    return { lanes: laneList, rowsByLane: grouped };
  }, [discoveredOptions, groupByKey, groupCol.label, rows]);

  const updateGroupColumnOptions = (nextOptions: SelectOption[]) => {
    if (readOnly) {
      return;
    }
    const exists = schema.columns.some((c) => c.key === groupByKey);
    const nextColumns = exists
      ? schema.columns.map((c) =>
          c.key === groupByKey ? { ...c, options: nextOptions } : c,
        )
      : [...schema.columns, { ...groupCol, options: nextOptions }];

    onSchemaChange({
      ...schema,
      groupBy: groupByKey,
      columns: nextColumns,
    });
  };

  const handleAddLaneSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) {
      return;
    }
    const clean = newLaneName.trim();
    if (!clean) {
      return;
    }
    if (
      discoveredOptions.some(
        (o) => o.value.toLowerCase() === clean.toLowerCase(),
      )
    ) {
      setAddingLane(false);
      setNewLaneName("");
      return;
    }
    updateGroupColumnOptions([
      ...discoveredOptions,
      { value: clean, color: newLaneColor },
    ]);
    setNewLaneName("");
    setAddingLane(false);
  };

  const handleChangeLaneColor = (laneKey: string, color: OptionColor) => {
    const next = discoveredOptions.map((o) =>
      o.value === laneKey ? { ...o, color } : o,
    );
    updateGroupColumnOptions(next);
  };

  const handleDeleteEmptyLane = (laneKey: string) => {
    const next = discoveredOptions.filter((o) => o.value !== laneKey);
    updateGroupColumnOptions(next);
  };

  const handleMoveToLane = (relPath: string, targetLaneKey: string) => {
    if (readOnly) {
      return;
    }
    const nextVal = coerceLaneValueForColumn(targetLaneKey, groupCol.type);
    void onPatchNote(relPath, { [groupByKey]: nextVal });
  };

  const handleCreateCardInLane = async (laneKey: string, title: string) => {
    if (readOnly) {
      return;
    }
    const prefillVal = coerceLaneValueForColumn(laneKey, groupCol.type);
    const prefill =
      prefillVal === null ? undefined : { [groupByKey]: prefillVal };
    await onCreateNote(sourceFolder, title, prefill);
  };

  const handleDragStart = (event: DragStartEvent) => {
    if (readOnly) {
      return;
    }
    setActiveCardRel(String(event.active.id));
  };

  const handleDragEnd = (event: DragEndEvent) => {
    setActiveCardRel(null);
    if (readOnly) {
      return;
    }
    const { active, over } = event;
    if (!over) {
      return;
    }

    const cardRel = String(active.id);
    const sourceLaneKey =
      (active.data.current as { laneKey?: string } | undefined)?.laneKey ??
      lanes.find((l) =>
        (rowsByLane.get(l.key) ?? []).some((r) => r.rel_path === cardRel),
      )?.key;

    const overData = over.data.current as
      | { type?: string; laneKey?: string }
      | undefined;
    let targetLaneKey: string | undefined;
    if (overData?.type === "lane" || overData?.type === "card") {
      targetLaneKey = overData.laneKey;
    } else if (String(over.id).startsWith(LANE_DROPPABLE_PREFIX)) {
      targetLaneKey = String(over.id).slice(LANE_DROPPABLE_PREFIX.length);
    } else {
      targetLaneKey = lanes.find((l) =>
        (rowsByLane.get(l.key) ?? []).some((r) => r.rel_path === String(over.id)),
      )?.key;
    }

    if (!targetLaneKey || targetLaneKey === sourceLaneKey) {
      return;
    }
    handleMoveToLane(cardRel, targetLaneKey);
  };

  const activeCardRow = activeCardRel
    ? rows.find((r) => r.rel_path === activeCardRel) ?? null
    : null;

  return (
    <div className="flex flex-1 overflow-x-auto overflow-y-hidden bg-[var(--mn-bg)] p-3">
      <DndContext
        sensors={sensors}
        collisionDetection={kanbanCollisionDetection}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
      >
        <div className="flex h-full items-start gap-3">
          {lanes.map((lane) => (
            <KanbanLaneColumn
              key={lane.key}
              lane={lane}
              laneRows={rowsByLane.get(lane.key) ?? []}
              allLanes={lanes}
              visibleMetaCols={visibleMetaCols}
              allRows={allRows}
              readOnly={readOnly}
              onOpenNote={onOpenNote}
              onMoveToLane={handleMoveToLane}
              onChangeLaneColor={handleChangeLaneColor}
              onDeleteEmptyLane={handleDeleteEmptyLane}
              onCreateCardInLane={handleCreateCardInLane}
            />
          ))}

          {/* + Add Empty Kanban Lane */}
          {!readOnly && (
            <div className="w-64 shrink-0">
            {addingLane ? (
              <form
                onSubmit={handleAddLaneSubmit}
                className="space-y-2 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-sidebar)] p-2.5 text-xs shadow-[var(--mn-shadow-sm)]"
              >
                <input
                  type="text"
                  aria-label="Lane name"
                  placeholder="Lane name (e.g. Blocked)"
                  value={newLaneName}
                  onChange={(e) => setNewLaneName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      setAddingLane(false);
                    }
                  }}
                  className="w-full rounded-lg border border-[var(--mn-accent)] bg-[var(--mn-surface)] px-2.5 py-1 text-xs text-[var(--mn-text)] focus:outline-none"
                  autoFocus
                />
                <div className="flex items-center justify-between gap-2">
                  <select
                    aria-label="Lane color"
                    value={newLaneColor}
                    onChange={(e) =>
                      setNewLaneColor(e.target.value as OptionColor)
                    }
                    className="rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-1 text-xs text-[var(--mn-text)] focus:border-[var(--mn-accent)] focus:outline-none"
                  >
                    {OPTION_COLORS.map((cName) => (
                      <option key={cName} value={cName}>
                        {OPTION_COLOR_CLASSES[cName].label}
                      </option>
                    ))}
                  </select>
                  <div className="flex items-center gap-1">
                    <button
                      type="submit"
                      className="rounded-lg bg-[var(--mn-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90"
                    >
                      Create
                    </button>
                    <button
                      type="button"
                      onClick={() => setAddingLane(false)}
                      className="rounded-lg px-2 py-1 text-[11px] text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              </form>
            ) : (
              <button
                type="button"
                aria-label="Add lane"
                onClick={() => setAddingLane(true)}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-[var(--mn-border-strong)] px-3 py-2.5 text-xs font-medium text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={1.6} />
                <span>Add Lane</span>
              </button>
            )}
            </div>
          )}
        </div>

        <DragOverlay>
          {activeCardRow ? (
            <div className="w-64 rounded-[10px] border border-[var(--mn-accent)] bg-[var(--mn-surface)] p-2.5 shadow-[var(--mn-shadow-lg)]">
              <CardContent
                row={activeCardRow}
                visibleMetaCols={visibleMetaCols}
                allRows={allRows}
                onOpenNote={onOpenNote}
              />
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>
    </div>
  );
}
