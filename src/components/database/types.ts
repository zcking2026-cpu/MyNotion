import { Document, isMap, parseDocument, Scalar } from "yaml";
import { patchFrontmatter } from "../../lib/markdown";
import type {
  DatabaseColumnSchema,
  DatabaseColumnType,
  DatabaseFilter,
  DatabaseFilterOp,
  DatabaseOptionColor,
  DatabaseRow,
  DatabaseSelectOption,
  DatabaseSort,
  DatabaseViewSchema,
} from "../../lib/tauri";

export type {
  DatabaseColumnSchema,
  DatabaseColumnType,
  DatabaseFilter,
  DatabaseFilterOp,
  DatabaseOptionColor,
  DatabaseRow,
  DatabaseSelectOption,
  DatabaseSort,
  DatabaseViewSchema,
};

export type ColumnType = DatabaseColumnType;
export type OptionColor = DatabaseOptionColor;
export type SelectOption = DatabaseSelectOption;
export type DatabaseViewMode = "table" | "kanban";

export interface DatabaseSource {
  folderRel: string;
  includeSubfolders?: boolean;
}

export interface DatabaseViewProps {
  source: DatabaseSource;
  mode: "folder" | "embed";
  schema: DatabaseViewSchema;
  readOnly?: boolean;
  onSchemaChange: (schema: DatabaseViewSchema) => void;
  onOpenNote: (relPath: string) => void;
  onSourceChange?: (source: DatabaseSource) => void;
  onBackToDocuments?: () => void;
  onCreateNote?: (
    dirRel: string,
    title: string,
    prefillProps?: Record<string, unknown>,
  ) => Promise<void>;
  onPatchNote?: (
    relPath: string,
    updates: Record<string, unknown>,
  ) => Promise<void>;
}

export const UNCATEGORIZED_LANE_KEY = "__uncategorized__";

export const OPTION_COLORS: OptionColor[] = [
  "gray",
  "blue",
  "green",
  "amber",
  "red",
  "purple",
  "pink",
];

export const OPTION_COLOR_CLASSES: Record<
  OptionColor,
  { badge: string; dot: string; border: string; label: string }
> = {
  gray: {
    badge:
      "bg-[var(--mn-elevated)] text-[var(--mn-text-secondary)] ring-1 ring-inset ring-[var(--mn-border)]",
    dot: "bg-[#86868b] dark:bg-[#98989d]",
    border: "border-[var(--mn-border)]",
    label: "Gray",
  },
  blue: {
    badge:
      "bg-[#0071e3]/10 text-[#0071e3] dark:bg-[#0a84ff]/16 dark:text-[#64b5ff]",
    dot: "bg-[#0071e3] dark:bg-[#0a84ff]",
    border: "border-[#0071e3]/20 dark:border-[#0a84ff]/25",
    label: "Blue",
  },
  green: {
    badge:
      "bg-[#248a3d]/10 text-[#248a3d] dark:bg-[#30d158]/15 dark:text-[#63e685]",
    dot: "bg-[#248a3d] dark:bg-[#30d158]",
    border: "border-[#248a3d]/20 dark:border-[#30d158]/25",
    label: "Green",
  },
  amber: {
    badge:
      "bg-[#b25000]/10 text-[#b25000] dark:bg-[#ff9f0a]/15 dark:text-[#ffb340]",
    dot: "bg-[#b25000] dark:bg-[#ff9f0a]",
    border: "border-[#b25000]/20 dark:border-[#ff9f0a]/25",
    label: "Amber",
  },
  red: {
    badge:
      "bg-[#d70015]/10 text-[#d70015] dark:bg-[#ff453a]/15 dark:text-[#ff6961]",
    dot: "bg-[#d70015] dark:bg-[#ff453a]",
    border: "border-[#d70015]/20 dark:border-[#ff453a]/25",
    label: "Red",
  },
  purple: {
    badge:
      "bg-[#8944ab]/10 text-[#8944ab] dark:bg-[#bf5af2]/15 dark:text-[#da8fff]",
    dot: "bg-[#8944ab] dark:bg-[#bf5af2]",
    border: "border-[#8944ab]/20 dark:border-[#bf5af2]/25",
    label: "Purple",
  },
  pink: {
    badge:
      "bg-[#d30f45]/10 text-[#c2185b] dark:bg-[#ff375f]/15 dark:text-[#ff6482]",
    dot: "bg-[#d30f45] dark:bg-[#ff375f]",
    border: "border-[#d30f45]/20 dark:border-[#ff375f]/25",
    label: "Pink",
  },
};

export function normalizeOptionColor(raw: unknown): OptionColor {
  if (typeof raw === "string" && (OPTION_COLORS as string[]).includes(raw)) {
    return raw as OptionColor;
  }
  return "gray";
}

export function defaultOptionColorForValue(val: string): OptionColor {
  const lower = val.trim().toLowerCase();
  if (!lower) {
    return "gray";
  }
  if (
    lower === "done" ||
    lower === "complete" ||
    lower === "completed" ||
    lower === "shipped" ||
    lower === "low"
  ) {
    return lower === "low" ? "gray" : "green";
  }
  if (lower === "in progress" || lower === "doing" || lower === "active") {
    return "blue";
  }
  if (lower === "blocked" || lower === "high" || lower === "urgent") {
    return "red";
  }
  if (lower === "medium" || lower === "review" || lower === "waiting") {
    return "amber";
  }
  if (lower === "todo" || lower === "backlog" || lower === "draft") {
    return "gray";
  }

  let hash = 0;
  for (let i = 0; i < lower.length; i += 1) {
    hash = (hash * 31 + lower.charCodeAt(i)) | 0;
  }
  return OPTION_COLORS[Math.abs(hash) % OPTION_COLORS.length];
}

export function normalizeSourceFolder(folder: string | undefined | null): string {
  if (!folder) {
    return "";
  }
  const clean = folder.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return clean === "." ? "" : clean;
}

export function formatColumnLabel(key: string): string {
  if (!key) {
    return "Column";
  }
  return key
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function inferColumnType(key: string): ColumnType {
  const lower = key.trim().toLowerCase();
  if (lower === "title") {
    return "title";
  }
  if (lower === "tags" || lower === "labels") {
    return "multi_select";
  }
  if (lower === "status" || lower === "priority" || lower === "stage") {
    return "select";
  }
  if (
    lower === "date" ||
    lower === "due" ||
    lower === "due_date" ||
    lower === "deadline" ||
    lower.endsWith("_date")
  ) {
    return "date";
  }
  if (
    lower === "done" ||
    lower === "completed" ||
    lower === "checked" ||
    lower === "archived" ||
    lower.startsWith("is_")
  ) {
    return "checkbox";
  }
  if (
    lower === "count" ||
    lower === "score" ||
    lower === "points" ||
    lower === "estimate" ||
    lower === "order"
  ) {
    return "number";
  }
  return "text";
}

export function normalizeColumnSchema(raw: unknown): DatabaseColumnSchema | null {
  if (typeof raw === "string") {
    const key = raw.trim();
    if (!key) {
      return null;
    }
    return {
      key,
      label: formatColumnLabel(key),
      type: inferColumnType(key),
      visible: true,
    };
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }

  const obj = raw as Record<string, unknown>;
  const key = typeof obj.key === "string" ? obj.key.trim() : "";
  if (!key) {
    return null;
  }

  const allowedTypes: ColumnType[] = [
    "title",
    "text",
    "select",
    "multi_select",
    "date",
    "checkbox",
    "number",
  ];
  const rawType = typeof obj.type === "string" ? obj.type.trim() : "";
  const type: ColumnType = (allowedTypes as string[]).includes(rawType)
    ? (rawType as ColumnType)
    : inferColumnType(key);

  const label =
    typeof obj.label === "string" && obj.label.trim().length > 0
      ? obj.label.trim()
      : formatColumnLabel(key);

  const width =
    typeof obj.width === "number" && Number.isFinite(obj.width) && obj.width > 40
      ? Math.round(obj.width)
      : undefined;

  const visible = typeof obj.visible === "boolean" ? obj.visible : true;

  let options: SelectOption[] | undefined;
  if (Array.isArray(obj.options)) {
    const parsedOpts: SelectOption[] = [];
    const seen = new Set<string>();
    for (const item of obj.options) {
      if (typeof item === "string" && item.trim()) {
        const val = item.trim();
        if (!seen.has(val.toLowerCase())) {
          seen.add(val.toLowerCase());
          parsedOpts.push({
            value: val,
            color: defaultOptionColorForValue(val),
          });
        }
      } else if (item && typeof item === "object" && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        const val = typeof rec.value === "string" ? rec.value.trim() : "";
        if (val && !seen.has(val.toLowerCase())) {
          seen.add(val.toLowerCase());
          parsedOpts.push({
            value: val,
            color: normalizeOptionColor(rec.color),
          });
        }
      }
    }
    options = parsedOpts;
  }

  return {
    key,
    label,
    type,
    ...(width !== undefined ? { width } : {}),
    visible,
    ...(options !== undefined ? { options } : {}),
  };
}

export function createDefaultColumns(): DatabaseColumnSchema[] {
  return [
    { key: "title", label: "Title", type: "title", visible: true },
    { key: "status", label: "Status", type: "select", visible: true },
    { key: "priority", label: "Priority", type: "select", visible: true },
    { key: "tags", label: "Tags", type: "multi_select", visible: true },
  ];
}

export function createDefaultFolderSchema(
  view: DatabaseViewMode = "table",
): DatabaseViewSchema {
  return {
    view,
    groupBy: "status",
    columns: createDefaultColumns(),
    filters: [],
    sort: null,
  };
}

export function normalizeDatabaseViewSchema(
  raw: Partial<DatabaseViewSchema> | null | undefined,
  fallbackView: DatabaseViewMode = "table",
): DatabaseViewSchema {
  const view: DatabaseViewMode =
    raw?.view === "kanban" || raw?.view === "table" ? raw.view : fallbackView;

  const rawCols = Array.isArray(raw?.columns) ? raw.columns : [];
  const columns: DatabaseColumnSchema[] = [];
  const seenKeys = new Set<string>();

  for (const colRaw of rawCols) {
    const col = normalizeColumnSchema(colRaw);
    if (col && !seenKeys.has(col.key)) {
      seenKeys.add(col.key);
      columns.push(col);
    }
  }

  if (columns.length === 0) {
    columns.push(...createDefaultColumns());
  } else if (!seenKeys.has("title")) {
    columns.unshift({ key: "title", label: "Title", type: "title", visible: true });
  }

  const rawGroupBy =
    typeof raw?.groupBy === "string" && raw.groupBy.trim().length > 0
      ? raw.groupBy.trim()
      : undefined;
  const rawGroupCol = rawGroupBy
    ? columns.find((c) => c.key === rawGroupBy)
    : undefined;
  const groupByCandidate =
    rawGroupCol && rawGroupCol.type === "multi_select" ? undefined : rawGroupBy;
  const firstGroupable =
    columns.find((c) => c.type === "select")?.key ??
    columns.find((c) => c.key !== "title" && c.type !== "multi_select")?.key;
  const groupBy = groupByCandidate ?? firstGroupable ?? "status";

  const filters: DatabaseFilter[] = Array.isArray(raw?.filters)
    ? raw.filters
        .filter(
          (f): f is DatabaseFilter =>
            Boolean(f) &&
            typeof f.field === "string" &&
            f.field.trim().length > 0 &&
            typeof f.op === "string",
        )
        .map((f) => ({
          field: f.field.trim(),
          op: (f.op || "eq") as DatabaseFilterOp,
          ...(f.value !== undefined ? { value: f.value } : {}),
        }))
    : [];

  const sort: DatabaseSort | null =
    raw?.sort &&
    typeof raw.sort.field === "string" &&
    raw.sort.field.trim().length > 0
      ? {
          field: raw.sort.field.trim(),
          direction: raw.sort.direction === "desc" ? "desc" : "asc",
        }
      : null;

  return {
    view,
    ...(typeof raw?.source === "string" ? { source: raw.source } : {}),
    ...(typeof raw?.includeSubfolders === "boolean"
      ? { includeSubfolders: raw.includeSubfolders }
      : {}),
    groupBy,
    columns,
    filters,
    sort,
  };
}

export function parseDatabaseConfigYaml(configYaml: string): {
  schema: DatabaseViewSchema;
  source: DatabaseSource;
  parseError: string | null;
} {
  const trimmed = configYaml.trim();
  if (!trimmed) {
    const fallbackSchema = createDefaultFolderSchema("table");
    return {
      schema: fallbackSchema,
      source: { folderRel: "", includeSubfolders: true },
      parseError: null,
    };
  }

  const doc = parseDocument(configYaml);
  if (doc.errors.length > 0) {
    return {
      schema: createDefaultFolderSchema("table"),
      source: { folderRel: "", includeSubfolders: true },
      parseError: doc.errors[0]?.message ?? "Invalid YAML in database block",
    };
  }

  const js = doc.toJS();
  if (js !== null && (!isMap(doc.contents) || typeof js !== "object" || Array.isArray(js))) {
    return {
      schema: createDefaultFolderSchema("table"),
      source: { folderRel: "", includeSubfolders: true },
      parseError: "Database config must be a YAML mapping.",
    };
  }

  const rec = (js ?? {}) as Record<string, unknown>;
  const rawSource = typeof rec.source === "string" ? rec.source : ".";
  const includeSubfolders =
    typeof rec.includeSubfolders === "boolean" ? rec.includeSubfolders : true;

  const schema = normalizeDatabaseViewSchema(
    {
      view: rec.view === "kanban" ? "kanban" : "table",
      source: rawSource,
      includeSubfolders,
      groupBy: typeof rec.groupBy === "string" ? rec.groupBy : undefined,
      columns: Array.isArray(rec.columns)
        ? (rec.columns as DatabaseColumnSchema[])
        : [],
      filters: Array.isArray(rec.filters) ? (rec.filters as DatabaseFilter[]) : [],
      sort:
        rec.sort && typeof rec.sort === "object"
          ? (rec.sort as DatabaseSort)
          : null,
    },
    "table",
  );

  return {
    schema,
    source: {
      folderRel: normalizeSourceFolder(rawSource),
      includeSubfolders,
    },
    parseError: null,
  };
}

function isDefaultCompactColumn(col: DatabaseColumnSchema): boolean {
  return (
    col.label === formatColumnLabel(col.key) &&
    col.type === inferColumnType(col.key) &&
    col.width === undefined &&
    col.visible !== false &&
    (!col.options || col.options.length === 0)
  );
}

export function serializeDatabaseConfigYaml(
  schema: DatabaseViewSchema,
  source: DatabaseSource,
): string {
  const normFolder = normalizeSourceFolder(source.folderRel);
  const payload: Record<string, unknown> = {
    source: normFolder === "" ? "." : normFolder,
  };

  if (source.includeSubfolders === false) {
    payload.includeSubfolders = false;
  }

  payload.view = schema.view;

  if (schema.groupBy) {
    payload.groupBy = schema.groupBy;
  }

  payload.columns = schema.columns.map((col) => {
    if (isDefaultCompactColumn(col)) {
      return col.key;
    }
    const out: Record<string, unknown> = {
      key: col.key,
      label: col.label,
      type: col.type,
    };
    if (col.width !== undefined) {
      out.width = col.width;
    }
    if (col.visible === false) {
      out.visible = false;
    }
    if (col.options && col.options.length > 0) {
      out.options = col.options.map((opt) => ({
        value: opt.value,
        color: opt.color,
      }));
    }
    return out;
  });

  if (schema.filters && schema.filters.length > 0) {
    payload.filters = schema.filters;
  }
  if (schema.sort) {
    payload.sort = schema.sort;
  }

  const doc = new Document(payload);
  if (normFolder === "") {
    const srcScalar = new Scalar(".");
    srcScalar.type = Scalar.QUOTE_DOUBLE;
    doc.set("source", srcScalar);
  }
  return doc.toString({ directives: false, lineWidth: 0 }).trimEnd();
}

export function getFrontmatterField(
  fm: Record<string, unknown>,
  field: string,
): unknown {
  if (Object.prototype.hasOwnProperty.call(fm, field)) {
    return fm[field];
  }
  if (field.includes(".")) {
    let cursor: unknown = fm;
    for (const part of field.split(".")) {
      if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) {
        return undefined;
      }
      cursor = (cursor as Record<string, unknown>)[part];
    }
    return cursor;
  }
  return undefined;
}

export function normalizeStringArrayValue(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => (item === null || item === undefined ? "" : String(item).trim()))
      .filter(Boolean);
  }
  if (typeof raw === "string") {
    return raw
      .split(/[,\s]+/)
      .map((item) => item.trim().replace(/^#/, ""))
      .filter(Boolean);
  }
  return [];
}

export function formatScalarLaneValue(raw: unknown): string {
  if (typeof raw === "string") {
    return raw.trim();
  }
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? String(raw) : "";
  }
  if (typeof raw === "boolean") {
    return raw ? "true" : "false";
  }
  return "";
}

export function coerceLaneValueForColumn(
  laneKey: string,
  colType: ColumnType,
): unknown {
  if (laneKey === UNCATEGORIZED_LANE_KEY) {
    return null;
  }
  if (colType === "checkbox") {
    return laneKey.trim().toLowerCase() === "true";
  }
  if (colType === "number") {
    const n = Number(laneKey);
    return Number.isFinite(n) && laneKey.trim() !== "" ? n : laneKey;
  }
  if (colType === "multi_select") {
    return [laneKey];
  }
  return laneKey;
}

export function extractRowFieldValue(row: DatabaseRow, field: string): unknown {
  switch (field) {
    case "title":
      return row.title;
    case "rel_path":
      return row.rel_path;
    case "folder_rel":
      return row.folder_rel;
    case "icon":
      return row.icon;
    case "mtime_ms":
      return row.mtime_ms;
    case "tags": {
      const merged: string[] = [];
      const seen = new Set<string>();
      for (const t of row.tags ?? []) {
        const clean = String(t).trim().replace(/^#/, "").trim();
        if (clean && !seen.has(clean.toLowerCase())) {
          seen.add(clean.toLowerCase());
          merged.push(clean);
        }
      }
      const fmTags = row.frontmatter?.tags;
      for (const t of normalizeStringArrayValue(fmTags)) {
        if (t && !seen.has(t.toLowerCase())) {
          seen.add(t.toLowerCase());
          merged.push(t);
        }
      }
      return merged;
    }
    default:
      return getFrontmatterField(row.frontmatter ?? {}, field);
  }
}

export function discoverColumnOptions(
  col: DatabaseColumnSchema,
  rows: DatabaseRow[],
): SelectOption[] {
  const result: SelectOption[] = [];
  const seenLower = new Set<string>();

  for (const opt of col.options ?? []) {
    const val = opt.value.trim();
    if (!val || seenLower.has(val.toLowerCase())) {
      continue;
    }
    seenLower.add(val.toLowerCase());
    result.push({ value: val, color: normalizeOptionColor(opt.color) });
  }

  for (const row of rows) {
    const raw = extractRowFieldValue(row, col.key);
    if (col.type === "multi_select") {
      for (const item of normalizeStringArrayValue(raw)) {
        if (!seenLower.has(item.toLowerCase())) {
          seenLower.add(item.toLowerCase());
          result.push({
            value: item,
            color: defaultOptionColorForValue(item),
          });
        }
      }
    } else {
      const val = formatScalarLaneValue(raw);
      if (val && !seenLower.has(val.toLowerCase())) {
        seenLower.add(val.toLowerCase());
        result.push({
          value: val,
          color: defaultOptionColorForValue(val),
        });
      }
    }
  }

  return result;
}

function isEmptyJsonValue(val: unknown): boolean {
  if (val === undefined || val === null) {
    return true;
  }
  if (typeof val === "string") {
    return val.trim().length === 0;
  }
  if (Array.isArray(val)) {
    return val.length === 0;
  }
  if (typeof val === "object") {
    return Object.keys(val).length === 0;
  }
  return false;
}

function scalarEq(actual: unknown, expected: unknown): boolean {
  if (typeof actual === "string" && typeof expected === "string") {
    return actual.toLowerCase() === expected.toLowerCase();
  }
  if (typeof actual === "number" && typeof expected === "number") {
    return Math.abs(actual - expected) < 1e-9;
  }
  if (typeof actual === "boolean" && typeof expected === "boolean") {
    return actual === expected;
  }
  if (typeof actual === "boolean" && typeof expected === "string") {
    const lower = expected.trim().toLowerCase();
    if (lower === "true" || lower === "false") {
      return String(actual) === lower;
    }
    return false;
  }
  if (typeof actual === "string" && typeof expected === "boolean") {
    const lower = actual.trim().toLowerCase();
    if (lower === "true" || lower === "false") {
      return lower === String(expected);
    }
    return false;
  }
  if (typeof actual === "number" && typeof expected === "string") {
    const n = Number(expected);
    return Number.isFinite(n) && expected.trim() !== "" && Math.abs(actual - n) < 1e-9;
  }
  if (typeof actual === "string" && typeof expected === "number") {
    const n = Number(actual);
    return Number.isFinite(n) && actual.trim() !== "" && Math.abs(n - expected) < 1e-9;
  }
  return actual === expected;
}

function matchesFilter(row: DatabaseRow, filter: DatabaseFilter): boolean {
  const actual = extractRowFieldValue(row, filter.field);
  const op = filter.op || "eq";

  switch (op) {
    case "is_empty":
      return isEmptyJsonValue(actual);
    case "is_not_empty":
      return !isEmptyJsonValue(actual);
    case "eq": {
      if (actual === undefined || actual === null) {
        return filter.value === undefined || filter.value === null;
      }
      if (Array.isArray(actual)) {
        return actual.some((item) => scalarEq(item, filter.value));
      }
      if (filter.field === "tags" && typeof actual === "string") {
        return normalizeStringArrayValue(actual).some((item) =>
          scalarEq(item, filter.value),
        );
      }
      return scalarEq(actual, filter.value);
    }
    case "neq": {
      if (actual === undefined || actual === null) {
        return filter.value !== undefined && filter.value !== null;
      }
      if (Array.isArray(actual)) {
        return !actual.some((item) => scalarEq(item, filter.value));
      }
      return !scalarEq(actual, filter.value);
    }
    case "contains": {
      const needle =
        typeof filter.value === "string" ? filter.value.toLowerCase() : "";
      if (!needle) {
        return false;
      }
      if (typeof actual === "string") {
        return actual.toLowerCase().includes(needle);
      }
      if (Array.isArray(actual)) {
        return actual.some(
          (item) => typeof item === "string" && item.toLowerCase().includes(needle),
        );
      }
      return false;
    }
    default:
      return true;
  }
}

function valueSortString(v: unknown): string {
  if (typeof v === "string") {
    return v;
  }
  if (typeof v === "number" || typeof v === "boolean") {
    return String(v);
  }
  if (Array.isArray(v)) {
    return v.map(valueSortString).join(", ");
  }
  return JSON.stringify(v) ?? "";
}

function compareSortValues(a: unknown, b: unknown, desc: boolean): number {
  const aEmpty = isEmptyJsonValue(a);
  const bEmpty = isEmptyJsonValue(b);
  if (aEmpty && bEmpty) {
    return 0;
  }
  if (aEmpty) {
    return 1;
  }
  if (bEmpty) {
    return -1;
  }
  let ord = 0;
  if (typeof a === "number" && typeof b === "number") {
    ord = a - b;
  } else if (typeof a === "boolean" && typeof b === "boolean") {
    ord = Number(a) - Number(b);
  } else {
    const sa = valueSortString(a).toLowerCase();
    const sb = valueSortString(b).toLowerCase();
    if (sa < sb) {
      ord = -1;
    } else if (sa > sb) {
      ord = 1;
    }
  }
  return desc ? -ord : ord;
}

export function applyClientFilterAndSort(
  rows: DatabaseRow[],
  schema: DatabaseViewSchema,
): DatabaseRow[] {
  const filters = schema.filters ?? [];
  const filtered =
    filters.length === 0
      ? [...rows]
      : rows.filter((row) => filters.every((f) => matchesFilter(row, f)));

  if (schema.sort) {
    const { field, direction } = schema.sort;
    const desc = direction === "desc";
    filtered.sort((a, b) => {
      const ord = compareSortValues(
        extractRowFieldValue(a, field),
        extractRowFieldValue(b, field),
        desc,
      );
      if (ord !== 0) {
        return ord;
      }
      return a.rel_path < b.rel_path ? -1 : a.rel_path > b.rel_path ? 1 : 0;
    });
  }

  return filtered;
}

export function buildNoteInitialContent(
  title: string,
  prefillProps?: Record<string, unknown>,
): string {
  const cleanTitle = title.trim() || "Untitled";
  const updates: Record<string, unknown> = { title: cleanTitle };
  if (prefillProps) {
    for (const [k, v] of Object.entries(prefillProps)) {
      if (k !== "title" && v !== undefined && v !== null && v !== "") {
        updates[k] = v;
      }
    }
  }
  return `${patchFrontmatter("", updates)}\n`;
}
