import { Upload } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { parseFrontmatter, patchFrontmatter } from "../../lib/markdown";
import {
  isSafeAssetReference,
  resolveSafeUploadImageExtension,
  resolveVaultAssetSrc,
  saveVaultAsset,
} from "../../lib/tauri";
import { getTabEditor, useEditorStore } from "../../stores/editorStore";
import { type OpenNoteTab, useVaultStore } from "../../stores/vaultStore";
import {
  isSafeExternalRelativeMediaPath,
  useExternalMediaSrc,
} from "../editor/extensions/ImageEnhanced";

const APPLE_COVER_GRADIENTS: { id: string; label: string; css: string }[] = [
  {
    id: "gradient:mist",
    label: "Mist",
    css: "linear-gradient(135deg, #f2f3f5 0%, #dfe3ea 100%)",
  },
  {
    id: "gradient:dusk",
    label: "Dusk",
    css: "linear-gradient(135deg, #e7e5f8 0%, #f5e6ee 100%)",
  },
  {
    id: "gradient:ocean-soft",
    label: "Ocean",
    css: "linear-gradient(135deg, #dcebfa 0%, #d8f1f5 100%)",
  },
  {
    id: "gradient:sage",
    label: "Sage",
    css: "linear-gradient(135deg, #dfefe6 0%, #eaf2df 100%)",
  },
  {
    id: "gradient:slate-soft",
    label: "Slate",
    css: "linear-gradient(135deg, #3a3d45 0%, #1f2126 100%)",
  },
  {
    id: "gradient:rose",
    label: "Rose",
    css: "linear-gradient(135deg, #f7e4e7 0%, #f5ebe0 100%)",
  },
];

const LEGACY_COVER_GRADIENTS: { id: string; css: string }[] = [
  {
    id: "gradient:sunset",
    css: "linear-gradient(135deg, #f97316 0%, #ec4899 100%)",
  },
  {
    id: "gradient:ocean",
    css: "linear-gradient(135deg, #2563eb 0%, #06b6d4 100%)",
  },
  {
    id: "gradient:forest",
    css: "linear-gradient(135deg, #059669 0%, #84cc16 100%)",
  },
  {
    id: "gradient:lavender",
    css: "linear-gradient(135deg, #7c3aed 0%, #db2777 100%)",
  },
  {
    id: "gradient:amber",
    css: "linear-gradient(135deg, #f59e0b 0%, #ef4444 100%)",
  },
  {
    id: "gradient:slate",
    css: "linear-gradient(135deg, #334155 0%, #0f172a 100%)",
  },
];

const ALL_COVER_GRADIENTS = [...APPLE_COVER_GRADIENTS, ...LEGACY_COVER_GRADIENTS];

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
  const preset = ALL_COVER_GRADIENTS.find((g) => g.id === trimmed);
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
  if (ALL_COVER_GRADIENTS.some((g) => g.id === trimmed)) {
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
    error:
      "Only https://, http://, raster data:image/*, or vault-relative paths are allowed.",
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

export interface PageHeaderProps {
  tab: OpenNoteTab;
  pane?: "primary" | "split";
  previewMode?: boolean;
  onRequestAddProperty?: () => void;
  onRequestExport?: () => void;
}

export function PageHeader({
  tab,
  pane = "primary",
  previewMode = false,
  onRequestAddProperty,
  onRequestExport,
}: PageHeaderProps) {
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const markTabDirty = useVaultStore((s) => s.markTabDirty);
  const syncUntitledFilename = useVaultStore((s) => s.syncUntitledFilename);
  const focusTitleTabId = useEditorStore((s) => s.focusTitleTabId);
  const setFocusTitleTabId = useEditorStore((s) => s.setFocusTitleTabId);

  const parsed = useMemo(() => parseFrontmatter(tab.content), [tab.content]);
  const isExternal = tab.sourceKind === "external";
  const hasFrontmatter = parsed.frontmatterRaw !== null;
  const explicitFmTitle =
    typeof parsed.frontmatter.title === "string" ? parsed.frontmatter.title : "";

  const effectiveCover = useMemo(() => {
    if (previewMode && hasFrontmatter) {
      if (
        typeof parsed.frontmatter.cover === "string" &&
        parsed.frontmatter.cover.trim().length > 0
      ) {
        return parsed.frontmatter.cover.trim();
      }
      if (parsed.frontmatter.cover === undefined) {
        return tab.cover;
      }
    }
    return tab.cover;
  }, [previewMode, hasFrontmatter, parsed.frontmatter.cover, tab.cover]);

  const effectiveFullWidth =
    previewMode &&
    hasFrontmatter &&
    typeof parsed.frontmatter.fullWidth === "boolean"
      ? parsed.frontmatter.fullWidth
      : tab.fullWidth;

  const rawCoverStr = effectiveCover?.trim() ?? "";
  const isExternalRelativeCover = Boolean(
    isExternal &&
      tab.externalId &&
      rawCoverStr &&
      !sanitizeCoverGradient(rawCoverStr) &&
      isSafeExternalRelativeMediaPath(rawCoverStr),
  );
  const {
    externalUrl: externalCoverUrl,
    externalResolveFailed: externalCoverFailed,
  } = useExternalMediaSrc(
    isExternalRelativeCover ? (tab.externalId ?? null) : null,
    rawCoverStr,
    0,
  );

  const [titleDraft, setTitleDraft] = useState(explicitFmTitle || tab.title);
  const [coverMenuOpen, setCoverMenuOpen] = useState(false);
  const [coverUrlDraft, setCoverUrlDraft] = useState("");
  const [coverError, setCoverError] = useState<string | null>(null);
  const [coverImgFailed, setCoverImgFailed] = useState(false);

  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const coverPopoverRef = useRef<HTMLDivElement | null>(null);
  const coverBannerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const coverActionTriggerRef = useRef<HTMLButtonElement | null>(null);
  const lastTabIdRef = useRef(tab.id);

  useEffect(() => {
    setCoverImgFailed(false);
  }, [effectiveCover, tab.id]);

  useEffect(() => {
    const tabChanged = lastTabIdRef.current !== tab.id;
    lastTabIdRef.current = tab.id;
    if (tabChanged || document.activeElement !== titleInputRef.current) {
      setTitleDraft(explicitFmTitle || tab.title);
    }
  }, [tab.id, explicitFmTitle, tab.title]);

  useEffect(() => {
    if (
      previewMode ||
      (isExternal && !hasFrontmatter) ||
      focusTitleTabId !== tab.id
    ) {
      return;
    }
    const input = titleInputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
    setFocusTitleTabId(null);
  }, [
    focusTitleTabId,
    hasFrontmatter,
    isExternal,
    previewMode,
    setFocusTitleTabId,
    tab.id,
  ]);

  useEffect(() => {
    if (previewMode || !coverMenuOpen) {
      return;
    }
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        coverPopoverRef.current &&
        !coverPopoverRef.current.contains(target) &&
        !coverBannerTriggerRef.current?.contains(target) &&
        !coverActionTriggerRef.current?.contains(target)
      ) {
        setCoverMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setCoverMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [coverMenuOpen]);

  if (isExternal && !hasFrontmatter) {
    return null;
  }

  const applyFrontmatterPatch = (
    updates: Record<string, unknown | undefined>,
  ) => {
    if (previewMode) {
      return;
    }
    const nextRaw = patchFrontmatter(tab.content, updates);
    if (nextRaw !== tab.content) {
      markTabDirty(tab.id, nextRaw);
    }
  };

  const handleTitleChange = (value: string) => {
    if (previewMode) {
      return;
    }
    setTitleDraft(value);
    const trimmed = value.trim();
    applyFrontmatterPatch({
      title: trimmed.length > 0 ? value : undefined,
    });
  };

  const handleUploadCover = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (previewMode || isExternal) {
      e.target.value = "";
      return;
    }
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

  const coverRender = !effectiveCover
    ? null
    : isExternalRelativeCover
      ? externalCoverFailed
        ? ({ kind: "error" } as const)
        : externalCoverUrl
          ? ({ kind: "image", src: externalCoverUrl } as const)
          : null
      : resolveCoverStyle(
          effectiveCover,
          isExternal ? null : vaultPath,
          isExternal ? "untitled.md" : tab.relPath,
        );

  const containerWidthClass = effectiveFullWidth
    ? "w-full px-8 sm:px-14"
    : "mx-auto w-full max-w-[680px] px-8 sm:px-14";

  const renderCoverMedia = () => {
    if (!coverRender) {
      return null;
    }
    if (coverRender.kind === "gradient") {
      return (
        <div
          className="h-full w-full"
          style={{ background: coverRender.css }}
        />
      );
    }
    if (coverRender.kind === "invalid" || coverRender.kind === "error" || coverImgFailed) {
      return (
        <div className="flex h-full w-full items-center justify-center bg-[var(--mn-elevated)] text-xs text-[var(--mn-muted)]">
          {coverRender.kind === "invalid"
            ? "Blocked unsafe cover source"
            : `Unable to load cover: ${effectiveCover}`}
        </div>
      );
    }
    return (
      <img
        src={coverRender.src}
        alt="Page cover"
        onError={() => setCoverImgFailed(true)}
        className="h-full w-full object-cover"
      />
    );
  };

  if (previewMode) {
    const displayTitle = explicitFmTitle || tab.title;
    return (
      <div className="w-full">
        {coverRender && (
          <div className="relative h-44 w-full overflow-hidden border-b border-[var(--mn-border)]">
            {renderCoverMedia()}
          </div>
        )}

        <div className={`${containerWidthClass} pt-10 pb-2`}>
          <h1
            className={`w-full text-[32px] leading-[1.2] font-bold tracking-[-0.032em] ${
              displayTitle
                ? "text-[var(--mn-text)]"
                : "text-[var(--mn-muted)]/45"
            }`}
          >
            {displayTitle || "Untitled"}
          </h1>
        </div>
      </div>
    );
  }

  return (
    <div className="w-full">
      {/* Cover Banner */}
      {coverRender && (
        <div className="group relative h-44 w-full overflow-hidden border-b border-[var(--mn-border)]">
          {renderCoverMedia()}

          <div className="absolute right-4 bottom-3 flex items-center gap-1.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100">
            <button
              ref={coverBannerTriggerRef}
              type="button"
              onClick={() => setCoverMenuOpen((v) => !v)}
              className="rounded-lg border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] px-2.5 py-1 text-xs font-medium text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] backdrop-blur-md hover:bg-[var(--mn-surface)]"
            >
              Change cover
            </button>
            <button
              type="button"
              onClick={() => applyFrontmatterPatch({ cover: undefined })}
              className="rounded-lg border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] px-2.5 py-1 text-xs text-[var(--mn-text-secondary)] shadow-[var(--mn-shadow-sm)] backdrop-blur-md hover:bg-[var(--mn-surface)] hover:text-[var(--mn-text)]"
            >
              Remove
            </button>
          </div>
        </div>
      )}

      {/* Hover-Reveal Page Controls + 32px Title */}
      <div className={`${containerWidthClass} pt-10 pb-2`}>
        <div className="group relative">
          <div
            className={`mb-2 flex items-center gap-1 text-[12px] text-[var(--mn-muted)] transition-opacity duration-150 ${
              coverMenuOpen
                ? "opacity-100"
                : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"
            }`}
          >
            <button
              ref={coverActionTriggerRef}
              type="button"
              onClick={() => setCoverMenuOpen((v) => !v)}
              className="rounded-md px-2 py-0.5 transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              {tab.cover ? "Change cover" : "Add cover"}
            </button>
            <button
              type="button"
              onClick={() => onRequestAddProperty?.()}
              className="rounded-md px-2 py-0.5 transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              Add property
            </button>
            <button
              type="button"
              onClick={() =>
                applyFrontmatterPatch({
                  fullWidth: tab.fullWidth ? undefined : true,
                })
              }
              aria-label={tab.fullWidth ? "Standard width" : "Full width"}
              className="rounded-md px-2 py-0.5 transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              {tab.fullWidth ? "Standard width" : "Full width"}
            </button>
            {onRequestExport && !tab.isVirtual && !isExternal && (
              <button
                type="button"
                onClick={() => onRequestExport()}
                className="rounded-md px-2 py-0.5 transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
              >
                Export
              </button>
            )}
          </div>

          {coverMenuOpen && (
            <div
              ref={coverPopoverRef}
              className="mn-animate-pop absolute top-7 left-0 z-30 w-72 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-3 shadow-[var(--mn-shadow-lg)] backdrop-blur-md"
            >
              <div className="mb-2 flex items-center justify-between text-xs font-medium text-[var(--mn-text)]">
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
                {APPLE_COVER_GRADIENTS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    title={preset.label}
                    aria-label={`${preset.label} cover`}
                    onClick={() => {
                      applyFrontmatterPatch({ cover: preset.id });
                      setCoverMenuOpen(false);
                    }}
                    style={{ background: preset.css }}
                    className="h-10 rounded-lg border border-[var(--mn-border)] transition-transform hover:scale-[1.03]"
                  />
                ))}
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const validation = validateCoverInput(
                    coverUrlDraft,
                    isExternal ? "untitled.md" : tab.relPath,
                  );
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
                    placeholder={
                      isExternal
                        ? "Paste https:// URL or relative image path..."
                        : "Paste https:// URL or vault path..."
                    }
                    aria-label="Cover image URL"
                    className="min-w-0 flex-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2 py-1 text-xs text-[var(--mn-text)] focus:border-[var(--mn-accent)] focus:outline-none"
                  />
                  <button
                    type="submit"
                    className="rounded-lg bg-[var(--mn-accent)] px-2.5 py-1 text-xs font-medium text-[var(--mn-accent-fg)]"
                  >
                    Apply
                  </button>
                </div>
                {coverError && (
                  <p
                    role="alert"
                    className="text-[11px] text-red-600 dark:text-red-400"
                  >
                    {coverError}
                  </p>
                )}
              </form>

              {!isExternal && (
                <label className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2.5 py-1.5 text-xs text-[var(--mn-text-secondary)] hover:bg-[var(--mn-hover)]">
                  <Upload className="h-3.5 w-3.5" />
                  <span>Upload Local Image to assets/</span>
                  <input
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(e) => void handleUploadCover(e)}
                  />
                </label>
              )}
            </div>
          )}

          <input
            ref={titleInputRef}
            type="text"
            aria-label="Page title"
            placeholder="Untitled"
            value={titleDraft}
            onChange={(e) => handleTitleChange(e.target.value)}
            onBlur={() => {
              if (!isExternal) {
                void syncUntitledFilename(tab.id, titleDraft.trim());
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                if (!isExternal) {
                  void syncUntitledFilename(tab.id, titleDraft.trim());
                }
                const editor = getTabEditor(tab.id, pane);
                if (editor && !editor.isDestroyed) {
                  editor.commands.focus("start");
                }
              }
            }}
            className="w-full bg-transparent text-[32px] leading-[1.2] font-bold tracking-[-0.032em] text-[var(--mn-text)] placeholder:text-[var(--mn-muted)]/45 focus:outline-none"
          />
        </div>
      </div>
    </div>
  );
}
