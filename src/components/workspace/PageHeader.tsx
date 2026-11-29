import {
  BookOpen,
  Check,
  ChevronRight,
  ImagePlus,
  ListTree,
  Maximize2,
  Minimize2,
  Smile,
  Trash2,
  Upload,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { parseFrontmatter, patchFrontmatter } from "../../lib/markdown";
import {
  isSafeAssetReference,
  resolveSafeUploadImageExtension,
  resolveVaultAssetSrc,
  saveVaultAsset,
} from "../../lib/tauri";
import { useEditorStore } from "../../stores/editorStore";
import { type OpenNoteTab, useVaultStore } from "../../stores/vaultStore";

const EMOJI_PRESETS = [
  "📝",
  "🧱",
  "📊",
  "💡",
  "🚀",
  "📚",
  "⚙️",
  "🐛",
  "✅",
  "🔥",
  "📌",
  "🗂️",
  "🧪",
  "🔒",
  "🌐",
  "🎯",
  "📅",
  "💬",
  "🎨",
  "✨",
];

const COVER_GRADIENTS: { id: string; label: string; css: string }[] = [
  {
    id: "gradient:sunset",
    label: "Sunset",
    css: "linear-gradient(135deg, #f97316 0%, #ec4899 100%)",
  },
  {
    id: "gradient:ocean",
    label: "Ocean",
    css: "linear-gradient(135deg, #2563eb 0%, #06b6d4 100%)",
  },
  {
    id: "gradient:forest",
    label: "Forest",
    css: "linear-gradient(135deg, #059669 0%, #84cc16 100%)",
  },
  {
    id: "gradient:lavender",
    label: "Lavender",
    css: "linear-gradient(135deg, #7c3aed 0%, #db2777 100%)",
  },
  {
    id: "gradient:amber",
    label: "Amber",
    css: "linear-gradient(135deg, #f59e0b 0%, #ef4444 100%)",
  },
  {
    id: "gradient:slate",
    label: "Slate",
    css: "linear-gradient(135deg, #334155 0%, #0f172a 100%)",
  },
];

const ALLOWED_GRADIENT_FUNCS = new Set([
  "linear-gradient",
  "radial-gradient",
  "rgb",
  "rgba",
  "hsl",
  "hsla",
]);

/**
 * Strictly validate a CSS cover gradient against injection (`url(...)`, `;`, `expression(...)`,
 * trailing declarations after closing paren, etc.). Returns normalized gradient CSS or `null`.
 */
export function sanitizeCoverGradient(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const preset = COVER_GRADIENTS.find((g) => g.id === trimmed);
  if (preset) {
    return preset.css;
  }
  if (!/^(?:linear|radial)-gradient\(/i.test(trimmed)) {
    return null;
  }
  // Reject dangerous chars, CSS escapes, quotes, semicolons, comments, or at-rules
  if (/[;{}'"\\@]|\/\*/.test(trimmed)) {
    return null;
  }
  if (!/^[a-zA-Z0-9\s,#%().+-]+$/.test(trimmed)) {
    return null;
  }
  // Ensure every CSS function invocation is in the strict allowlist
  const funcMatches = trimmed.matchAll(/([a-zA-Z-]+)\s*\(/g);
  for (const match of funcMatches) {
    if (!ALLOWED_GRADIENT_FUNCS.has(match[1].toLowerCase())) {
      return null;
    }
  }
  // Verify balanced parentheses where depth reaches 0 ONLY at the final character
  let depth = 0;
  const openIdx = trimmed.indexOf("(");
  for (let i = openIdx; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth < 0) {
        return null;
      }
      if (depth === 0 && i !== trimmed.length - 1) {
        return null;
      }
    }
  }
  return depth === 0 ? trimmed : null;
}

export function validateCoverInput(
  raw: string,
  noteRelPath: string,
): { valid: boolean; value?: string; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, error: "Enter an image URL, vault path, or gradient." };
  }
  if (COVER_GRADIENTS.some((g) => g.id === trimmed)) {
    return { valid: true, value: trimmed };
  }
  if (/^(?:linear|radial)-gradient\(/i.test(trimmed)) {
    const safeGrad = sanitizeCoverGradient(trimmed);
    return safeGrad
      ? { valid: true, value: safeGrad }
      : { valid: false, error: "Unsafe or malformed CSS gradient." };
  }
  if (isSafeAssetReference(trimmed, noteRelPath)) {
    return { valid: true, value: trimmed };
  }
  return {
    valid: false,
    error: "Only https://, http://, raster data:image/*, or vault-relative paths are allowed.",
  };
}

export function resolveCoverStyle(
  cover: string,
  vaultPath: string | null,
  noteRelPath: string,
):
  | { kind: "gradient"; css: string }
  | { kind: "image"; src: string }
  | { kind: "invalid" } {
  const trimmed = cover.trim();
  if (!trimmed) {
    return { kind: "invalid" };
  }
  const safeGradient = sanitizeCoverGradient(trimmed);
  if (safeGradient) {
    return { kind: "gradient", css: safeGradient };
  }
  if (/^(?:gradient:|(?:linear|radial)-gradient\()/i.test(trimmed)) {
    return { kind: "invalid" };
  }
  const resolvedSrc = resolveVaultAssetSrc(vaultPath, noteRelPath, trimmed);
  if (!resolvedSrc) {
    return { kind: "invalid" };
  }
  return { kind: "image", src: resolvedSrc };
}

function computeBodyStats(body: string): { words: number; chars: number } {
  const trimmed = body.trim();
  if (!trimmed) {
    return { words: 0, chars: 0 };
  }
  const words = trimmed.split(/\s+/).filter(Boolean).length;
  return { words, chars: trimmed.length };
}

export interface PageHeaderProps {
  tab: OpenNoteTab;
}

export function PageHeader({ tab }: PageHeaderProps) {
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const markTabDirty = useVaultStore((s) => s.markTabDirty);
  const openFolderView = useVaultStore((s) => s.openFolderView);

  const rightDrawerOpen = useEditorStore((s) => s.rightDrawerOpen);
  const toggleRightDrawer = useEditorStore((s) => s.toggleRightDrawer);

  const parsed = useMemo(() => parseFrontmatter(tab.content), [tab.content]);
  const explicitFmTitle =
    typeof parsed.frontmatter.title === "string" ? parsed.frontmatter.title : "";
  const stats = useMemo(() => computeBodyStats(parsed.body), [parsed.body]);

  const [titleDraft, setTitleDraft] = useState(explicitFmTitle || tab.title);
  const [emojiMenuOpen, setEmojiMenuOpen] = useState(false);
  const [customEmoji, setCustomEmoji] = useState("");
  const [coverMenuOpen, setCoverMenuOpen] = useState(false);
  const [coverUrlDraft, setCoverUrlDraft] = useState("");
  const [coverError, setCoverError] = useState<string | null>(null);
  const [coverImgFailed, setCoverImgFailed] = useState(false);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const lastTabIdRef = useRef(tab.id);

  useEffect(() => {
    setCoverImgFailed(false);
  }, [tab.cover, tab.id]);

  useEffect(() => {
    const tabChanged = lastTabIdRef.current !== tab.id;
    lastTabIdRef.current = tab.id;
    if (tabChanged || document.activeElement !== titleInputRef.current) {
      setTitleDraft(explicitFmTitle || tab.title);
    }
  }, [tab.id, explicitFmTitle, tab.title]);

  const applyFrontmatterPatch = (
    updates: Record<string, unknown | undefined>,
  ) => {
    const nextRaw = patchFrontmatter(tab.content, updates);
    if (nextRaw !== tab.content) {
      markTabDirty(tab.id, nextRaw);
    }
  };

  const handleTitleChange = (value: string) => {
    setTitleDraft(value);
    const trimmed = value.trim();
    applyFrontmatterPatch({
      title: trimmed.length > 0 ? value : undefined,
    });
  };

  const handleUploadCover = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) {
      return;
    }
    const ext = resolveSafeUploadImageExtension(file);
    if (!ext) {
      setCoverError(
        "Unsupported image type. Only PNG, JPG, GIF, WebP, AVIF, and BMP are allowed.",
      );
      e.target.value = "";
      return;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const saved = await saveVaultAsset(tab.relPath, bytes, ext);
      setCoverError(null);
      applyFrontmatterPatch({ cover: saved.markdown_rel_path });
      setCoverMenuOpen(false);
    } catch (err) {
      setCoverError(err instanceof Error ? err.message : String(err));
    } finally {
      e.target.value = "";
    }
  };

  const pathSegments = tab.relPath.split("/").filter(Boolean);
  const folderSegments = pathSegments.slice(0, -1);
  const fileName = pathSegments[pathSegments.length - 1] ?? tab.relPath;
  const coverRender = tab.cover
    ? resolveCoverStyle(tab.cover, vaultPath, tab.relPath)
    : null;

  const containerWidthClass = tab.fullWidth
    ? "w-full px-8 sm:px-12"
    : "mx-auto w-full max-w-3xl px-6 sm:px-10";

  return (
    <div className="w-full">
      {/* Top Utility Bar: Breadcrumbs, Save Status, Stats, Full-width, Outline */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--mn-border)]/60 px-4 py-1.5 text-[11px] text-[var(--mn-muted)]">
        <nav aria-label="Note breadcrumbs" className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            onClick={() => openFolderView("", "table")}
            className="inline-flex items-center gap-1 rounded px-1 py-0.5 hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          >
            <BookOpen className="h-3 w-3" />
            <span>Vault</span>
          </button>
          {folderSegments.map((seg, idx) => {
            const folderRel = folderSegments.slice(0, idx + 1).join("/");
            return (
              <span key={folderRel} className="flex items-center gap-1">
                <ChevronRight className="h-3 w-3 opacity-50" />
                <button
                  type="button"
                  onClick={() => openFolderView(folderRel, "table")}
                  className="rounded px-1 py-0.5 hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                >
                  {seg}
                </button>
              </span>
            );
          })}
          <ChevronRight className="h-3 w-3 opacity-50" />
          <span className="truncate font-medium text-[var(--mn-text)]">
            {fileName}
          </span>
        </nav>

        <div className="flex items-center gap-3">
          <span
            aria-live="polite"
            className={`inline-flex items-center gap-1 ${
              tab.conflict
                ? "text-amber-600 dark:text-amber-400"
                : tab.saveError
                  ? "text-red-600 dark:text-red-400"
                  : tab.isDirty
                    ? "text-blue-600 dark:text-blue-400"
                    : "text-[var(--mn-muted)]"
            }`}
          >
            {tab.conflict
              ? "Conflict"
              : tab.isSaving
                ? "Saving..."
                : tab.isDirty
                  ? "Unsaved"
                  : tab.lastSavedAt
                    ? (
                        <>
                          <Check className="h-3 w-3" />
                          <span>Saved</span>
                        </>
                      )
                    : "Synced"}
          </span>

          <span className="hidden sm:inline">
            {stats.words} {stats.words === 1 ? "word" : "words"} · {stats.chars} chars
          </span>

          <button
            type="button"
            onClick={() =>
              applyFrontmatterPatch({
                fullWidth: tab.fullWidth ? undefined : true,
              })
            }
            aria-label={tab.fullWidth ? "Exit full width" : "Full width"}
            title={tab.fullWidth ? "Switch to standard width" : "Switch to full width"}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          >
            {tab.fullWidth ? (
              <Minimize2 className="h-3 w-3" />
            ) : (
              <Maximize2 className="h-3 w-3" />
            )}
            <span className="hidden md:inline">
              {tab.fullWidth ? "Standard" : "Full width"}
            </span>
          </button>

          <button
            type="button"
            onClick={() => toggleRightDrawer("outline")}
            aria-label="Toggle Outline"
            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] ${
              rightDrawerOpen ? "bg-[var(--mn-hover)] text-[var(--mn-text)]" : ""
            }`}
          >
            <ListTree className="h-3 w-3" />
            <span className="hidden md:inline">Outline</span>
          </button>
        </div>
      </div>

      {/* Cover Banner */}
      {coverRender && (
        <div className="group relative h-40 w-full overflow-hidden border-b border-[var(--mn-border)]/50">
          {coverRender.kind === "gradient" ? (
            <div
              className="h-full w-full"
              style={{ background: coverRender.css }}
            />
          ) : coverRender.kind === "invalid" || coverImgFailed ? (
            <div className="flex h-full w-full items-center justify-center bg-[var(--mn-surface)] text-xs text-[var(--mn-muted)]">
              {coverRender.kind === "invalid"
                ? "Blocked unsafe cover source"
                : `Unable to load cover: ${tab.cover}`}
            </div>
          ) : (
            <img
              src={coverRender.src}
              alt="Page cover"
              onError={() => setCoverImgFailed(true)}
              className="h-full w-full object-cover"
            />
          )}

          <div className="absolute right-4 bottom-3 flex items-center gap-1.5 opacity-0 transition-opacity group-hover:opacity-100">
            <button
              type="button"
              onClick={() => setCoverMenuOpen((v) => !v)}
              className="rounded-md bg-black/65 px-2.5 py-1 text-xs font-medium text-white backdrop-blur-xs hover:bg-black/80"
            >
              Change cover
            </button>
            <button
              type="button"
              onClick={() => applyFrontmatterPatch({ cover: undefined })}
              className="rounded-md bg-black/65 px-2 py-1 text-xs text-white backdrop-blur-xs hover:bg-black/80"
            >
              Remove
            </button>
          </div>
        </div>
      )}

      {/* Title, Icon, & Quick Add Controls */}
      <div className={`${containerWidthClass} pt-7 pb-2`}>
        <div className="group relative">
          <div className="mb-2 flex items-center gap-2 text-xs text-[var(--mn-muted)] opacity-80 transition-opacity group-hover:opacity-100">
            <button
              type="button"
              onClick={() => setEmojiMenuOpen((v) => !v)}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              <Smile className="h-3.5 w-3.5" />
              <span>{tab.icon ? "Change icon" : "Add icon"}</span>
            </button>
            <button
              type="button"
              onClick={() => setCoverMenuOpen((v) => !v)}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              <ImagePlus className="h-3.5 w-3.5" />
              <span>{tab.cover ? "Change cover" : "Add cover"}</span>
            </button>
          </div>

          {/* Emoji Picker Popover */}
          {emojiMenuOpen && (
            <div className="absolute left-0 top-7 z-30 w-64 rounded-xl border border-[var(--mn-border)] bg-[var(--mn-surface)] p-3 shadow-xl">
              <div className="mb-2 flex items-center justify-between text-xs font-medium">
                <span>Choose Page Icon</span>
                {tab.icon && (
                  <button
                    type="button"
                    onClick={() => {
                      applyFrontmatterPatch({ icon: undefined });
                      setEmojiMenuOpen(false);
                    }}
                    className="inline-flex items-center gap-1 text-[11px] text-red-600 hover:underline dark:text-red-400"
                  >
                    <Trash2 className="h-3 w-3" />
                    <span>Remove</span>
                  </button>
                )}
              </div>
              <div className="grid grid-cols-5 gap-1">
                {EMOJI_PRESETS.map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    onClick={() => {
                      applyFrontmatterPatch({ icon: emoji });
                      setEmojiMenuOpen(false);
                    }}
                    className="flex h-8 items-center justify-center rounded-md text-lg hover:bg-[var(--mn-hover)]"
                  >
                    {emoji}
                  </button>
                ))}
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const val = customEmoji.trim();
                  if (val) {
                    applyFrontmatterPatch({ icon: val });
                    setCustomEmoji("");
                  }
                  setEmojiMenuOpen(false);
                }}
                className="mt-2 flex gap-1.5"
              >
                <input
                  type="text"
                  value={customEmoji}
                  onChange={(e) => setCustomEmoji(e.target.value)}
                  placeholder="Custom emoji..."
                  className="min-w-0 flex-1 rounded border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2 py-1 text-xs focus:outline-none"
                />
                <button
                  type="submit"
                  className="rounded bg-[var(--mn-accent)] px-2 py-1 text-xs text-[var(--mn-accent-fg)]"
                >
                  Set
                </button>
              </form>
            </div>
          )}

          {/* Cover Picker Popover */}
          {coverMenuOpen && (
            <div className="absolute left-24 top-7 z-30 w-72 rounded-xl border border-[var(--mn-border)] bg-[var(--mn-surface)] p-3 shadow-xl">
              <div className="mb-2 flex items-center justify-between text-xs font-medium">
                <span>Page Cover</span>
                {tab.cover && (
                  <button
                    type="button"
                    onClick={() => {
                      applyFrontmatterPatch({ cover: undefined });
                      setCoverMenuOpen(false);
                    }}
                    className="text-[11px] text-red-600 hover:underline dark:text-red-400"
                  >
                    Remove
                  </button>
                )}
              </div>

              <div className="mb-2.5 grid grid-cols-3 gap-1.5">
                {COVER_GRADIENTS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    title={preset.label}
                    onClick={() => {
                      applyFrontmatterPatch({ cover: preset.id });
                      setCoverMenuOpen(false);
                    }}
                    style={{ background: preset.css }}
                    className="h-10 rounded-md border border-black/10 transition-transform hover:scale-[1.03]"
                  />
                ))}
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const validation = validateCoverInput(coverUrlDraft, tab.relPath);
                  if (!validation.valid || !validation.value) {
                    setCoverError(validation.error ?? "Invalid cover URL.");
                    return;
                  }
                  setCoverError(null);
                  applyFrontmatterPatch({ cover: validation.value });
                  setCoverUrlDraft("");
                  setCoverMenuOpen(false);
                }}
                className="mb-2 space-y-1.5"
              >
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={coverUrlDraft}
                    onChange={(e) => {
                      setCoverUrlDraft(e.target.value);
                      if (coverError) {
                        setCoverError(null);
                      }
                    }}
                    placeholder="Paste https:// URL or vault path..."
                    aria-label="Cover image URL"
                    className="min-w-0 flex-1 rounded border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2 py-1 text-xs focus:outline-none"
                  />
                  <button
                    type="submit"
                    className="rounded bg-[var(--mn-accent)] px-2 py-1 text-xs text-[var(--mn-accent-fg)]"
                  >
                    Apply
                  </button>
                </div>
                {coverError && (
                  <p role="alert" className="text-[11px] text-red-600 dark:text-red-400">
                    {coverError}
                  </p>
                )}
              </form>

              <label className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-md border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2.5 py-1.5 text-xs hover:bg-[var(--mn-hover)]">
                <Upload className="h-3.5 w-3.5" />
                <span>Upload Local Image to assets/</span>
                <input
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(e) => void handleUploadCover(e)}
                />
              </label>
            </div>
          )}

          {/* Icon + Frontmatter Title Input */}
          <div className="flex items-center gap-3">
            {tab.icon && (
              <button
                type="button"
                onClick={() => setEmojiMenuOpen((v) => !v)}
                aria-label="Edit page icon"
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-3xl hover:bg-[var(--mn-hover)]"
              >
                {tab.icon}
              </button>
            )}
            <input
              ref={titleInputRef}
              type="text"
              aria-label="Page title"
              placeholder="Untitled"
              value={titleDraft}
              onChange={(e) => handleTitleChange(e.target.value)}
              className="w-full bg-transparent text-3xl font-bold tracking-tight text-[var(--mn-text)] placeholder:text-[var(--mn-muted)]/50 focus:outline-none"
            />
          </div>
        </div>
      </div>
    </div>
  );
}
