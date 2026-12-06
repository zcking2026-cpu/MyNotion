import { ChevronDown, ChevronRight, Plus, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { parseFrontmatter, patchFrontmatter } from "../../lib/markdown";
import { type OpenNoteTab, useVaultStore } from "../../stores/vaultStore";

const CHROME_KEYS = new Set(["title", "icon", "cover", "fullWidth"]);

type NewPropType = "text" | "number" | "checkbox" | "tags";

function toCycleSafeJsonValue(
  value: unknown,
  ancestors: Set<object>,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value !== "object") {
    return value;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  }
  if (ancestors.has(value)) {
    return "[Circular]";
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => toCycleSafeJsonValue(item, ancestors));
    }
    if (value instanceof Map) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of value.entries()) {
        out[String(k)] = toCycleSafeJsonValue(v, ancestors);
      }
      return out;
    }
    if (value instanceof Set) {
      return Array.from(value, (item) => toCycleSafeJsonValue(item, ancestors));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = toCycleSafeJsonValue(v, ancestors);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

export function formatPropertyValue(
  value: unknown,
  ancestors: Set<object> = new Set(),
): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "object") {
    if (ancestors.has(value)) {
      return "[Circular]";
    }
    try {
      return JSON.stringify(toCycleSafeJsonValue(value, ancestors)) ?? "";
    } catch {
      return "[Unserializable]";
    }
  }
  return String(value);
}

export interface PropertiesBarProps {
  tab: OpenNoteTab;
  previewMode?: boolean;
  openAddSignal?: number;
}

export function PropertiesBar({
  tab,
  previewMode = false,
  openAddSignal = 0,
}: PropertiesBarProps) {
  const markTabDirty = useVaultStore((s) => s.markTabDirty);

  const parsed = useMemo(() => parseFrontmatter(tab.content), [tab.content]);
  const isExternal = tab.sourceKind === "external";
  const hasFrontmatter = parsed.frontmatterRaw !== null;
  const propertyEntries = useMemo(
    () =>
      Object.entries(parsed.frontmatter).filter(
        ([key]) => !CHROME_KEYS.has(key),
      ),
    [parsed.frontmatter],
  );

  const [expanded, setExpanded] = useState(propertyEntries.length > 0);
  const [adding, setAdding] = useState(false);
  const [newKey, setNewKey] = useState("");
  const [newType, setNewType] = useState<NewPropType>("text");
  const [newValue, setNewValue] = useState("");
  const [tagDrafts, setTagDrafts] = useState<Record<string, string>>({});

  const lastSignalRef = useRef(0);

  useEffect(() => {
    if (previewMode || (isExternal && !hasFrontmatter)) {
      return;
    }
    if (openAddSignal > lastSignalRef.current) {
      lastSignalRef.current = openAddSignal;
      setExpanded(true);
      setAdding(true);
    }
  }, [openAddSignal, previewMode, isExternal, hasFrontmatter]);

  if (isExternal && !hasFrontmatter) {
    return null;
  }

  if (propertyEntries.length === 0 && (previewMode || !adding)) {
    return null;
  }

  const effectiveFullWidth =
    previewMode &&
    hasFrontmatter &&
    typeof parsed.frontmatter.fullWidth === "boolean"
      ? parsed.frontmatter.fullWidth
      : tab.fullWidth;

  const containerWidthClass = effectiveFullWidth
    ? "w-full px-8 sm:px-14"
    : "mx-auto w-full max-w-[680px] px-8 sm:px-14";

  if (previewMode) {
    return (
      <div
        data-testid="properties-bar"
        className={`${containerWidthClass} pb-4 text-xs`}
      >
        <div className="border-b border-[var(--mn-border)] pb-3">
          <div className="mb-1.5 px-1 py-0.5 text-[11px] font-medium text-[var(--mn-muted)]">
            Properties
          </div>
          <div className="space-y-1">
            {propertyEntries.map(([key, value]) => (
              <div
                key={key}
                className="grid grid-cols-[100px_1fr] items-center gap-2 rounded-[7px] px-1 py-1"
              >
                <span className="truncate text-[12px] text-[var(--mn-muted)]">
                  {key}
                </span>
                <div className="min-w-0">
                  {typeof value === "boolean" ? (
                    <span className="text-[12px] text-[var(--mn-text-secondary)]">
                      {value ? "True" : "False"}
                    </span>
                  ) : typeof value === "number" ? (
                    <span className="px-1 py-0.5 text-[12px] text-[var(--mn-text)] tabular-nums">
                      {Number.isFinite(value) ? value : 0}
                    </span>
                  ) : Array.isArray(value) ? (
                    <div className="flex flex-wrap items-center gap-1">
                      {value.map((item, idx) => {
                        const display = formatPropertyValue(item, new Set([value]));
                        return (
                          <span
                            key={`${display}-${idx}`}
                            className="inline-flex items-center rounded-md bg-[var(--mn-elevated)] px-2 py-0.5 text-[11px] text-[var(--mn-text-secondary)]"
                          >
                            {display}
                          </span>
                        );
                      })}
                    </div>
                  ) : (
                    <span className="block truncate px-1 py-0.5 text-[12px] text-[var(--mn-text)]">
                      {formatPropertyValue(value)}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  const applyPatch = (updates: Record<string, unknown | undefined>) => {
    const nextRaw = patchFrontmatter(tab.content, updates);
    if (nextRaw !== tab.content) {
      markTabDirty(tab.id, nextRaw);
    }
  };

  const handleAddProperty = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanKey = newKey.trim();
    if (!cleanKey || CHROME_KEYS.has(cleanKey)) {
      return;
    }

    let parsedVal: unknown = newValue;
    if (newType === "checkbox") {
      parsedVal = newValue.toLowerCase() === "true" || newValue === "1";
    } else if (newType === "number") {
      const n = Number(newValue);
      parsedVal = Number.isFinite(n) && newValue.trim() !== "" ? n : 0;
    } else if (newType === "tags") {
      parsedVal = newValue
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }

    applyPatch({ [cleanKey]: parsedVal });
    setNewKey("");
    setNewValue("");
    setAdding(false);
    setExpanded(true);
  };

  return (
    <div
      data-testid="properties-bar"
      className={`${containerWidthClass} group/props pb-4 text-xs`}
    >
      <div className="border-b border-[var(--mn-border)] pb-3">
        {propertyEntries.length > 0 && (
          <div className="mb-1.5 flex items-center justify-between">
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-[11px] font-medium text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              {expanded ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
              <span>Properties</span>
            </button>
          </div>
        )}

        {(expanded || adding) && (
          <div className="space-y-1">
            {propertyEntries.map(([key, value]) => (
              <div
                key={key}
                className="group grid grid-cols-[100px_1fr] items-center gap-2 rounded-[7px] px-1 py-1 hover:bg-[var(--mn-hover)]/60"
              >
                <span className="truncate text-[12px] text-[var(--mn-muted)]">
                  {key}
                </span>

                <div className="flex min-w-0 items-center gap-1">
                  <div className="min-w-0 flex-1">
                    {typeof value === "boolean" ? (
                      <label className="inline-flex cursor-pointer items-center gap-2">
                        <input
                          type="checkbox"
                          checked={value}
                          onChange={(e) =>
                            applyPatch({ [key]: e.target.checked })
                          }
                          className="h-3.5 w-3.5 rounded accent-[var(--mn-accent)]"
                        />
                        <span className="text-[12px] text-[var(--mn-text-secondary)]">
                          {value ? "True" : "False"}
                        </span>
                      </label>
                    ) : typeof value === "number" ? (
                      <input
                        type="number"
                        aria-label={`Property ${key}`}
                        value={Number.isFinite(value) ? value : 0}
                        onChange={(e) => {
                          const n = Number(e.target.value);
                          if (Number.isFinite(n)) {
                            applyPatch({ [key]: n });
                          }
                        }}
                        className="w-full rounded bg-transparent px-1 py-0.5 text-[12px] text-[var(--mn-text)] focus:bg-[var(--mn-bg)] focus:outline-none"
                      />
                    ) : Array.isArray(value) ? (
                      <div className="flex flex-wrap items-center gap-1">
                        {value.map((item, idx) => {
                          const display = formatPropertyValue(item, new Set([value]));
                          return (
                            <span
                              key={`${display}-${idx}`}
                              className="inline-flex items-center gap-1 rounded-md bg-[var(--mn-elevated)] px-2 py-0.5 text-[11px] text-[var(--mn-text-secondary)]"
                            >
                              <span>{display}</span>
                              <button
                                type="button"
                                aria-label={`Remove ${display}`}
                                onClick={() => {
                                  const nextArr = value.filter((_, i) => i !== idx);
                                  applyPatch({ [key]: nextArr });
                                }}
                                className="rounded-full text-[var(--mn-muted)] hover:text-red-500"
                              >
                                <X className="h-2.5 w-2.5" />
                              </button>
                            </span>
                          );
                        })}
                        <input
                          type="text"
                          placeholder="+ item"
                          value={tagDrafts[key] ?? ""}
                          onChange={(e) =>
                            setTagDrafts((prev) => ({
                              ...prev,
                              [key]: e.target.value,
                            }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              const nextTag = (tagDrafts[key] ?? "").trim();
                              if (nextTag) {
                                applyPatch({ [key]: [...value, nextTag] });
                                setTagDrafts((prev) => ({ ...prev, [key]: "" }));
                              }
                            }
                          }}
                          className="w-20 bg-transparent px-1 py-0.5 text-[11px] text-[var(--mn-text)] placeholder:text-[var(--mn-muted)] focus:outline-none"
                        />
                      </div>
                    ) : (
                      <input
                        type="text"
                        aria-label={`Property ${key}`}
                        value={formatPropertyValue(value)}
                        onChange={(e) => applyPatch({ [key]: e.target.value })}
                        className="w-full rounded bg-transparent px-1 py-0.5 text-[12px] text-[var(--mn-text)] focus:bg-[var(--mn-bg)] focus:outline-none"
                      />
                    )}
                  </div>

                  <button
                    type="button"
                    aria-label={`Delete property ${key}`}
                    onClick={() => applyPatch({ [key]: undefined })}
                    className="rounded p-1 text-[var(--mn-muted)] opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:bg-[var(--mn-hover)] hover:text-red-600"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              </div>
            ))}

            {!adding && (
              <button
                type="button"
                onClick={() => {
                  setExpanded(true);
                  setAdding(true);
                }}
                className="mt-1 inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-[11px] text-[var(--mn-muted)] opacity-0 transition-opacity group-hover/props:opacity-100 focus-visible:opacity-100 hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
              >
                <Plus className="h-3 w-3" />
                <span>Add property</span>
              </button>
            )}

            {adding && (
              <form
                onSubmit={handleAddProperty}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setAdding(false);
                  }
                }}
                className="mt-1.5 flex flex-wrap items-center gap-1.5 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-elevated)]/65 p-2"
              >
                <input
                  type="text"
                  placeholder="Property key (e.g. status)"
                  aria-label="Property key"
                  value={newKey}
                  onChange={(e) => setNewKey(e.target.value)}
                  className="w-36 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2 py-1 text-xs text-[var(--mn-text)] focus:border-[var(--mn-accent)] focus:outline-none"
                  autoFocus
                />
                <select
                  aria-label="Property type"
                  value={newType}
                  onChange={(e) => setNewType(e.target.value as NewPropType)}
                  className="rounded-lg border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2 py-1 text-xs text-[var(--mn-text)] focus:border-[var(--mn-accent)] focus:outline-none"
                >
                  <option value="text">Text</option>
                  <option value="number">Number</option>
                  <option value="checkbox">Checkbox</option>
                  <option value="tags">Tags / List</option>
                </select>
                <input
                  type="text"
                  aria-label="Property value"
                  placeholder={
                    newType === "tags"
                      ? "tag1, tag2"
                      : newType === "checkbox"
                        ? "true / false"
                        : "Value..."
                  }
                  value={newValue}
                  onChange={(e) => setNewValue(e.target.value)}
                  className="min-w-[120px] flex-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2 py-1 text-xs text-[var(--mn-text)] focus:border-[var(--mn-accent)] focus:outline-none"
                />
                <button
                  type="submit"
                  className="rounded-lg bg-[var(--mn-accent)] px-2.5 py-1 font-medium text-[var(--mn-accent-fg)]"
                >
                  Add
                </button>
                <button
                  type="button"
                  onClick={() => setAdding(false)}
                  className="rounded-lg px-2 py-1 text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                >
                  Cancel
                </button>
              </form>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
