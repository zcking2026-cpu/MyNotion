import { ChevronDown, ChevronRight, Plus, Tag, Trash2, X } from "lucide-react";
import { useMemo, useState } from "react";
import { parseFrontmatter, patchFrontmatter } from "../../lib/markdown";
import { type OpenNoteTab, useVaultStore } from "../../stores/vaultStore";

const CHROME_KEYS = new Set(["title", "icon", "cover", "fullWidth"]);

type NewPropType = "text" | "number" | "checkbox" | "tags";

export interface PropertiesBarProps {
  tab: OpenNoteTab;
}

export function PropertiesBar({ tab }: PropertiesBarProps) {
  const markTabDirty = useVaultStore((s) => s.markTabDirty);

  const parsed = useMemo(() => parseFrontmatter(tab.content), [tab.content]);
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

  const containerWidthClass = tab.fullWidth
    ? "w-full px-8 sm:px-12"
    : "mx-auto w-full max-w-3xl px-6 sm:px-10";

  return (
    <div className={`${containerWidthClass} pb-2 text-xs`}>
      <div className="rounded-lg border border-transparent hover:border-[var(--mn-border)]/70">
        <div className="flex items-center justify-between py-1">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          >
            {expanded ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
            <span>Properties ({propertyEntries.length})</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setExpanded(true);
              setAdding((v) => !v);
            }}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          >
            <Plus className="h-3 w-3" />
            <span>Add property</span>
          </button>
        </div>

        {expanded && (
          <div className="space-y-1.5 border-t border-[var(--mn-border)]/60 pt-2 pb-2">
            {propertyEntries.length === 0 && !adding && (
              <p className="px-2 py-1 text-[11px] text-[var(--mn-muted)]">
                No YAML Frontmatter properties yet. Add tags, status, priority, or custom fields.
              </p>
            )}

            {propertyEntries.map(([key, value]) => (
              <div
                key={key}
                className="group flex items-center gap-2 rounded-md px-2 py-1 hover:bg-[var(--mn-hover)]/50"
              >
                <span className="w-28 shrink-0 truncate font-medium text-[var(--mn-muted)]">
                  {key}
                </span>

                <div className="min-w-0 flex-1">
                  {typeof value === "boolean" ? (
                    <label className="inline-flex cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={value}
                        onChange={(e) =>
                          applyPatch({ [key]: e.target.checked })
                        }
                        className="h-3.5 w-3.5 rounded border-[var(--mn-border)]"
                      />
                      <span className="text-[11px] text-[var(--mn-muted)]">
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
                      className="w-full rounded border border-transparent bg-transparent px-1.5 py-0.5 text-[var(--mn-text)] focus:border-[var(--mn-border)] focus:bg-[var(--mn-bg)] focus:outline-none"
                    />
                  ) : Array.isArray(value) ? (
                    <div className="flex flex-wrap items-center gap-1">
                      {value.map((item, idx) => (
                        <span
                          key={`${String(item)}-${idx}`}
                          className="inline-flex items-center gap-1 rounded-full bg-[var(--mn-hover)] px-2 py-0.5 text-[11px] text-[var(--mn-text)]"
                        >
                          <Tag className="h-2.5 w-2.5 opacity-60" />
                          <span>{String(item)}</span>
                          <button
                            type="button"
                            aria-label={`Remove ${String(item)}`}
                            onClick={() => {
                              const nextArr = value.filter((_, i) => i !== idx);
                              applyPatch({ [key]: nextArr });
                            }}
                            className="rounded-full hover:text-red-500"
                          >
                            <X className="h-2.5 w-2.5" />
                          </button>
                        </span>
                      ))}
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
                        className="w-20 bg-transparent px-1 py-0.5 text-[11px] placeholder:text-[var(--mn-muted)] focus:outline-none"
                      />
                    </div>
                  ) : (
                    <input
                      type="text"
                      aria-label={`Property ${key}`}
                      value={
                        value === null || value === undefined
                          ? ""
                          : typeof value === "object"
                            ? JSON.stringify(value)
                            : String(value)
                      }
                      onChange={(e) => applyPatch({ [key]: e.target.value })}
                      className="w-full rounded border border-transparent bg-transparent px-1.5 py-0.5 text-[var(--mn-text)] focus:border-[var(--mn-border)] focus:bg-[var(--mn-bg)] focus:outline-none"
                    />
                  )}
                </div>

                <button
                  type="button"
                  aria-label={`Delete property ${key}`}
                  onClick={() => applyPatch({ [key]: undefined })}
                  className="rounded p-1 text-[var(--mn-muted)] opacity-0 transition-opacity group-hover:opacity-100 hover:bg-[var(--mn-hover)] hover:text-red-600"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            ))}

            {adding && (
              <form
                onSubmit={handleAddProperty}
                className="flex flex-wrap items-center gap-1.5 rounded-md border border-[var(--mn-border)] bg-[var(--mn-surface)] p-2"
              >
                <input
                  type="text"
                  placeholder="Property key (e.g. status)"
                  value={newKey}
                  onChange={(e) => setNewKey(e.target.value)}
                  className="w-36 rounded border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2 py-1 text-xs focus:outline-none"
                  autoFocus
                />
                <select
                  value={newType}
                  onChange={(e) => setNewType(e.target.value as NewPropType)}
                  className="rounded border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2 py-1 text-xs focus:outline-none"
                >
                  <option value="text">Text</option>
                  <option value="number">Number</option>
                  <option value="checkbox">Checkbox</option>
                  <option value="tags">Tags / List</option>
                </select>
                <input
                  type="text"
                  placeholder={
                    newType === "tags"
                      ? "tag1, tag2"
                      : newType === "checkbox"
                        ? "true / false"
                        : "Value..."
                  }
                  value={newValue}
                  onChange={(e) => setNewValue(e.target.value)}
                  className="min-w-[120px] flex-1 rounded border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2 py-1 text-xs focus:outline-none"
                />
                <button
                  type="submit"
                  className="rounded bg-[var(--mn-accent)] px-2.5 py-1 font-medium text-[var(--mn-accent-fg)]"
                >
                  Add
                </button>
                <button
                  type="button"
                  onClick={() => setAdding(false)}
                  className="rounded px-2 py-1 text-[var(--mn-muted)] hover:bg-[var(--mn-hover)]"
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
