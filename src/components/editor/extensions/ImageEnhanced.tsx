import { convertFileSrc } from "@tauri-apps/api/core";
import Image from "@tiptap/extension-image";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from "@tiptap/react";
import { ImageOff } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  isTauriRuntime,
  resolveExternalMediaAsset,
  resolveSafeUploadImageExtension,
  resolveSafeVaultRelativePath,
  resolveVaultAssetSrc,
  saveVaultAsset,
} from "../../../lib/tauri";
import { useEditorStore } from "../../../stores/editorStore";
import { insertOrFocusParagraphAfter } from "./TrailingBlockInteraction";

const EXTERNAL_MEDIA_CACHE = new Map<string, string>();
const EXTERNAL_MEDIA_CACHE_GEN = new Map<string, number>();
let externalMediaGlobalClearGen = 0;

/**
 * Clears cached external media asset URLs for a given `externalId`, or all entries when omitted.
 */
export function clearExternalMediaCache(externalId?: string): void {
  if (externalId === undefined) {
    externalMediaGlobalClearGen += 1;
    EXTERNAL_MEDIA_CACHE.clear();
    EXTERNAL_MEDIA_CACHE_GEN.clear();
    return;
  }
  EXTERNAL_MEDIA_CACHE_GEN.set(
    externalId,
    (EXTERNAL_MEDIA_CACHE_GEN.get(externalId) ?? 0) + 1,
  );
  const prefix = `${externalId}\0`;
  for (const key of EXTERNAL_MEDIA_CACHE.keys()) {
    if (key.startsWith(prefix)) {
      EXTERNAL_MEDIA_CACHE.delete(key);
    }
  }
}

export function isSafeExternalRelativeMediaPath(src: string): boolean {
  const trimmed = src.trim();
  if (
    !trimmed ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    trimmed.startsWith("//") ||
    /^data:/i.test(trimmed) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  ) {
    return false;
  }
  return resolveSafeVaultRelativePath("untitled.md", trimmed) !== null;
}

export function getCachedExternalMediaUrl(
  externalId: string,
  src: string,
): string | null {
  return EXTERNAL_MEDIA_CACHE.get(`${externalId}\0${src.trim()}`) ?? null;
}

export async function fetchAndCacheExternalMediaUrl(
  externalId: string,
  src: string,
): Promise<string> {
  const trimmed = src.trim();
  const cacheKey = `${externalId}\0${trimmed}`;
  const cached = EXTERNAL_MEDIA_CACHE.get(cacheKey);
  if (cached) {
    return cached;
  }
  const capturedGlobalGen = externalMediaGlobalClearGen;
  const capturedIdGen = EXTERNAL_MEDIA_CACHE_GEN.get(externalId) ?? 0;
  const resolvedPath = await resolveExternalMediaAsset(externalId, trimmed);
  if (!resolvedPath) {
    throw new Error("Resolved external media path is empty.");
  }
  const finalUrl = isTauriRuntime()
    ? convertFileSrc(resolvedPath)
    : resolvedPath;
  if (
    externalMediaGlobalClearGen === capturedGlobalGen &&
    (EXTERNAL_MEDIA_CACHE_GEN.get(externalId) ?? 0) === capturedIdGen
  ) {
    EXTERNAL_MEDIA_CACHE.set(cacheKey, finalUrl);
  }
  return finalUrl;
}

export function useExternalMediaSrc(
  externalId: string | null,
  src: string,
  refreshTick: number,
): {
  isRelativeExternal: boolean;
  externalUrl: string | null;
  isExternalResolving: boolean;
  externalResolveFailed: boolean;
} {
  const trimmedSrc = src.trim();
  const isRelativeExternal = Boolean(
    externalId && isSafeExternalRelativeMediaPath(trimmedSrc),
  );
  const externalCacheKey =
    externalId && isRelativeExternal ? `${externalId}\0${trimmedSrc}` : "";
  const [externalUrlState, setExternalUrlState] = useState<{
    key: string;
    url: string | null;
    failed: boolean;
  }>({ key: "", url: null, failed: false });

  useEffect(() => {
    if (!isRelativeExternal || !externalId || !trimmedSrc) {
      return;
    }
    const cacheKey = `${externalId}\0${trimmedSrc}`;
    const cached = getCachedExternalMediaUrl(externalId, trimmedSrc);
    if (cached) {
      setExternalUrlState({ key: cacheKey, url: cached, failed: false });
      return;
    }
    let cancelled = false;
    void fetchAndCacheExternalMediaUrl(externalId, trimmedSrc)
      .then((url) => {
        if (!cancelled) {
          setExternalUrlState({ key: cacheKey, url, failed: false });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setExternalUrlState({ key: cacheKey, url: null, failed: true });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isRelativeExternal, externalId, trimmedSrc, refreshTick]);

  const cachedExternalUrl =
    externalId && isRelativeExternal
      ? getCachedExternalMediaUrl(externalId, trimmedSrc)
      : null;
  const externalUrl =
    cachedExternalUrl ??
    (externalUrlState.key === externalCacheKey ? externalUrlState.url : null);
  const externalResolveFailed = Boolean(
    isRelativeExternal &&
      externalUrlState.key === externalCacheKey &&
      externalUrlState.failed,
  );
  const isExternalResolving = Boolean(
    isRelativeExternal && !externalUrl && !externalResolveFailed,
  );

  return {
    isRelativeExternal,
    externalUrl,
    isExternalResolving,
    externalResolveFailed,
  };
}

export interface ImageEnhancedStorage {
  refreshListeners: Set<() => void>;
  refreshAll: () => void;
}

function ImageNodeView({
  node,
  updateAttributes,
  selected,
  editor,
  extension,
  getPos,
}: ReactNodeViewProps) {
  const src = String(node.attrs.src ?? "");
  const alt = typeof node.attrs.alt === "string" ? node.attrs.alt : "";
  const title = typeof node.attrs.title === "string" ? node.attrs.title : "";
  const width =
    typeof node.attrs.width === "number" && Number.isFinite(node.attrs.width)
      ? node.attrs.width
      : null;

  const [loadFailed, setLoadFailed] = useState(false);
  const [liveWidth, setLiveWidth] = useState<number | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  const options = extension.options as ImageEnhancedOptions;
  const notePath = options.getNotePath?.() ?? "untitled.md";
  const vaultPath = options.getVaultPath?.() ?? null;
  const externalId = options.getExternalId?.() ?? null;
  const {
    isRelativeExternal,
    externalUrl,
    isExternalResolving,
    externalResolveFailed,
  } = useExternalMediaSrc(externalId, src, refreshTick);

  const resolvedSrc = isRelativeExternal
    ? externalUrl ?? ""
    : externalId
      ? resolveVaultAssetSrc(null, "untitled.md", src)
      : resolveVaultAssetSrc(vaultPath, notePath, src);

  useEffect(() => {
    setLoadFailed(false);
  }, [resolvedSrc]);

  useEffect(() => {
    const storage = extension.storage as ImageEnhancedStorage | undefined;
    const listeners = storage?.refreshListeners;
    if (!listeners) {
      return;
    }
    const bump = () => setRefreshTick((t) => t + 1);
    listeners.add(bump);
    return () => {
      listeners.delete(bump);
    };
  }, [extension.storage]);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    };
  }, []);

  const displayedWidth = liveWidth ?? width;

  const startResize = (direction: -1 | 1) => (e: React.MouseEvent) => {
    if (!editor.isEditable) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();

    resizeCleanupRef.current?.();

    const startX = e.clientX;
    const baseWidth =
      displayedWidth ?? imgRef.current?.getBoundingClientRect().width ?? 400;

    const handleMove = (moveEvt: MouseEvent) => {
      const delta = (moveEvt.clientX - startX) * direction;
      const nextWidth = Math.round(Math.max(80, Math.min(1200, baseWidth + delta)));
      setLiveWidth(nextWidth);
    };

    const cleanup = () => {
      window.removeEventListener("mousemove", handleMove);
      window.removeEventListener("mouseup", handleUp);
      if (resizeCleanupRef.current === cleanup) {
        resizeCleanupRef.current = null;
      }
    };

    const handleUp = (upEvt: MouseEvent) => {
      cleanup();
      const delta = (upEvt.clientX - startX) * direction;
      const finalWidth = Math.round(Math.max(80, Math.min(1200, baseWidth + delta)));
      setLiveWidth(null);
      updateAttributes({ width: finalWidth });
    };

    resizeCleanupRef.current = cleanup;
    window.addEventListener("mousemove", handleMove);
    window.addEventListener("mouseup", handleUp);
  };

  return (
    <NodeViewWrapper
      className={`mynotion-image-node flex flex-col items-center ${
        selected ? "rounded-[10px] ring-2 ring-[var(--mn-accent)]/60" : ""
      }`}
      data-type="image"
    >
      <div className="group relative inline-block max-w-full" contentEditable={false}>
        {isExternalResolving ? (
          <div className="flex items-center gap-2 rounded-[10px] border border-dashed border-[var(--mn-border-strong)] bg-[var(--mn-elevated)] px-4 py-6 text-xs text-[var(--mn-muted)]">
            <span>Loading {src}...</span>
          </div>
        ) : loadFailed || externalResolveFailed || !resolvedSrc ? (
          <div className="flex items-center gap-2 rounded-[10px] border border-dashed border-[var(--mn-border-strong)] bg-[var(--mn-elevated)] px-4 py-6 text-xs text-[var(--mn-muted)]">
            <ImageOff className="h-4 w-4" />
            <span>
              {!src
                ? "Image source missing"
                : !resolvedSrc && !externalResolveFailed
                  ? "Blocked unsafe image source"
                  : src}
            </span>
          </div>
        ) : (
          <img
            ref={imgRef}
            src={resolvedSrc}
            alt={alt}
            title={title || undefined}
            style={displayedWidth ? { width: `${displayedWidth}px` } : undefined}
            className="max-w-full rounded-[10px] border border-[var(--mn-border)] object-contain"
            onError={() => setLoadFailed(true)}
          />
        )}

        {editor.isEditable && (
          <>
            <div
              role="separator"
              aria-label="Resize image left"
              onMouseDown={startResize(-1)}
              className="absolute top-1/2 left-1.5 h-10 w-1.5 -translate-y-1/2 cursor-ew-resize rounded-full bg-[var(--mn-text)]/45 opacity-0 transition-opacity group-hover:opacity-100"
            />
            <div
              role="separator"
              aria-label="Resize image right"
              onMouseDown={startResize(1)}
              className="absolute top-1/2 right-1.5 h-10 w-1.5 -translate-y-1/2 cursor-ew-resize rounded-full bg-[var(--mn-text)]/45 opacity-0 transition-opacity group-hover:opacity-100"
            />
          </>
        )}
      </div>

      <input
        type="text"
        aria-label="Image caption"
        placeholder="Add a caption..."
        contentEditable={false}
        readOnly={!editor.isEditable}
        value={alt}
        onChange={(e) =>
          updateAttributes({
            alt: e.target.value.length > 0 ? e.target.value : null,
          })
        }
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229 || e.key === "Process") {
            return;
          }
          if (e.key === "Enter") {
            if (!editor.isEditable) {
              return;
            }
            e.preventDefault();
            e.stopPropagation();
            const pos = typeof getPos === "function" ? getPos() : undefined;
            if (typeof pos === "number") {
              insertOrFocusParagraphAfter(editor, pos, node.nodeSize);
            }
          }
        }}
        className="mt-1.5 w-full max-w-md bg-transparent text-center text-xs text-[var(--mn-muted)] placeholder:text-[var(--mn-muted)]/70 focus:text-[var(--mn-text)] focus:outline-none"
      />
    </NodeViewWrapper>
  );
}

export interface ImageEnhancedOptions {
  inline: boolean;
  allowBase64: boolean;
  HTMLAttributes: Record<string, any>;
  resize: false;
  getNotePath: () => string;
  getVaultPath: () => string | null;
  getExternalId?: () => string | null;
}

const IMAGE_PASTE_DROP_KEY = new PluginKey("imageEnhancedPasteDrop");

export const ImageEnhanced = Image.extend<
  {
    getNotePath: () => string;
    getVaultPath: () => string | null;
    getExternalId: () => string | null;
  },
  ImageEnhancedStorage
>({
  name: "image",

  addOptions() {
    return {
      ...this.parent?.(),
      inline: false,
      allowBase64: true,
      HTMLAttributes: {},
      resize: false,
      getNotePath: () => "untitled.md",
      getVaultPath: () => null,
      getExternalId: () => null,
    };
  },

  addStorage() {
    const refreshListeners = new Set<() => void>();
    return {
      refreshListeners,
      refreshAll: () => {
        for (const listener of refreshListeners) {
          listener();
        }
      },
    };
  },

  addAttributes() {
    return {
      src: { default: null },
      alt: { default: null },
      title: { default: null },
      width: {
        default: null,
        parseHTML: (element) => {
          const raw = element.getAttribute("width");
          if (!raw) {
            return null;
          }
          const parsed = Number.parseInt(raw, 10);
          return Number.isFinite(parsed) ? parsed : null;
        },
      },
    };
  },

  addNodeView() {
    return ReactNodeViewRenderer(ImageNodeView);
  },

  addInputRules() {
    return [];
  },

  addProseMirrorPlugins() {
    const getNotePath = () => this.options.getNotePath();
    const getExternalId = () => this.options.getExternalId?.() ?? null;
    const nodeType = this.type;

    const showExternalUploadBlockedToast = () => {
      useEditorStore
        .getState()
        .showToast(
          "Import file to a Vault to store local image assets, or insert an image URL.",
          "warning",
        );
    };

    const saveAndInsertImage = async (
      file: File,
      pos?: number,
    ): Promise<void> => {
      if (getExternalId()) {
        return;
      }
      const ext = resolveSafeUploadImageExtension(file);
      if (!ext) {
        return;
      }
      try {
        const buf = await file.arrayBuffer();
        const saved = await saveVaultAsset(getNotePath(), new Uint8Array(buf), ext);
        if (this.editor.isDestroyed) {
          return;
        }
        const imageNode = nodeType.create({
          src: saved.markdown_rel_path,
          alt: file.name || null,
          title: null,
          width: null,
        });
        const { state, view } = this.editor;
        const tr =
          typeof pos === "number"
            ? state.tr.insert(Math.min(pos, state.doc.content.size), imageNode)
            : state.tr.replaceSelectionWith(imageNode);
        view.dispatch(tr);
      } catch {
        // Ignore asset save failures cleanly without unhandled rejections.
      }
    };

    return [
      ...(this.parent?.() ?? []),
      new Plugin({
        key: IMAGE_PASTE_DROP_KEY,
        props: {
          handlePaste: (_view, event) => {
            const files = Array.from(event.clipboardData?.files ?? []);
            const imageFiles = files.filter(
              (f) => resolveSafeUploadImageExtension(f) !== null,
            );
            if (imageFiles.length === 0) {
              return false;
            }
            event.preventDefault();
            if (getExternalId()) {
              showExternalUploadBlockedToast();
              return true;
            }
            for (const file of imageFiles) {
              void saveAndInsertImage(file);
            }
            return true;
          },
          handleDrop: (view, event, _slice, moved) => {
            if (moved) {
              return false;
            }
            const files = Array.from(event.dataTransfer?.files ?? []);
            const imageFiles = files.filter(
              (f) => resolveSafeUploadImageExtension(f) !== null,
            );
            if (imageFiles.length === 0) {
              return false;
            }
            event.preventDefault();
            if (getExternalId()) {
              showExternalUploadBlockedToast();
              return true;
            }
            let dropPos: number | undefined;
            try {
              const coords = view.posAtCoords({
                left: event.clientX,
                top: event.clientY,
              });
              dropPos = coords?.pos;
            } catch {
              dropPos = undefined;
            }
            for (const file of imageFiles) {
              void saveAndInsertImage(file, dropPos);
            }
            return true;
          },
        },
      }),
    ];
  },
});
