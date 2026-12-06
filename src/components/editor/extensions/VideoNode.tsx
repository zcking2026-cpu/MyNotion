import { mergeAttributes, Node } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from "@tiptap/react";
import { VideoOff } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { resolveVaultAssetSrc } from "../../../lib/tauri";
import { useExternalMediaSrc } from "./ImageEnhanced";
import { insertOrFocusParagraphAfter } from "./TrailingBlockInteraction";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    video: {
      setVideo: (options: {
        src: string;
        width?: number | null;
        title?: string | null;
      }) => ReturnType;
    };
  }
}

export interface VideoNodeOptions {
  HTMLAttributes: Record<string, any>;
  getNotePath: () => string;
  getVaultPath: () => string | null;
  getExternalId?: () => string | null;
}

export interface VideoNodeStorage {
  refreshListeners: Set<() => void>;
  refreshAll: () => void;
}

function resolveSafeVideoSrc(
  vaultPath: string | null,
  notePath: string,
  src: string,
): string {
  const trimmed = src.trim();
  if (!trimmed || /^data:/i.test(trimmed)) {
    return "";
  }
  return resolveVaultAssetSrc(vaultPath, notePath, trimmed);
}

function VideoNodeView({
  node,
  updateAttributes,
  selected,
  editor,
  extension,
  getPos,
}: ReactNodeViewProps) {
  const src = String(node.attrs.src ?? "");
  const title = typeof node.attrs.title === "string" ? node.attrs.title : "";
  const width =
    typeof node.attrs.width === "number" &&
    Number.isFinite(node.attrs.width) &&
    node.attrs.width > 0
      ? node.attrs.width
      : null;

  const [loadFailed, setLoadFailed] = useState(false);
  const [liveWidth, setLiveWidth] = useState<number | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  const options = extension.options as VideoNodeOptions;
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
      ? resolveSafeVideoSrc(null, "untitled.md", src)
      : resolveSafeVideoSrc(vaultPath, notePath, src);

  useEffect(() => {
    setLoadFailed(false);
  }, [resolvedSrc]);

  useEffect(() => {
    const storage = extension.storage as VideoNodeStorage | undefined;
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
      displayedWidth ?? frameRef.current?.getBoundingClientRect().width ?? 560;

    const handleMove = (moveEvt: MouseEvent) => {
      const delta = (moveEvt.clientX - startX) * direction;
      const nextWidth = Math.round(Math.max(240, Math.min(1200, baseWidth + delta)));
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
      const finalWidth = Math.round(Math.max(240, Math.min(1200, baseWidth + delta)));
      setLiveWidth(null);
      updateAttributes({ width: finalWidth });
    };

    resizeCleanupRef.current = cleanup;
    window.addEventListener("mousemove", handleMove);
    window.addEventListener("mouseup", handleUp);
  };

  return (
    <NodeViewWrapper
      className={`mynotion-video-node group/video flex flex-col items-center ${
        selected ? "rounded-xl ring-2 ring-[var(--mn-accent)]/60" : ""
      }`}
      data-type="video"
    >
      <div
        ref={frameRef}
        contentEditable={false}
        style={
          displayedWidth
            ? { width: `${displayedWidth}px`, maxWidth: "100%" }
            : { width: "100%" }
        }
        className="group relative max-w-full overflow-hidden rounded-xl border border-[var(--mn-border)] bg-[var(--mn-elevated)]"
      >
        {isExternalResolving ? (
          <div className="flex items-center justify-center gap-2 px-4 py-6 text-xs text-[var(--mn-muted)]">
            <span>Loading {src}...</span>
          </div>
        ) : loadFailed || externalResolveFailed || !resolvedSrc ? (
          <div className="flex items-center justify-center gap-2 px-4 py-6 text-xs text-[var(--mn-muted)]">
            <VideoOff className="h-4 w-4 shrink-0" />
            <span>
              {!src
                ? "Video source missing"
                : !resolvedSrc && !externalResolveFailed
                  ? "Blocked unsafe video source"
                  : src}
            </span>
          </div>
        ) : (
          <video
            src={resolvedSrc}
            title={title || undefined}
            controls
            preload="metadata"
            className="block max-h-[540px] w-full bg-black/90"
            onError={() => setLoadFailed(true)}
          />
        )}

        {editor.isEditable && (
          <>
            <div
              role="separator"
              aria-label="Resize video left"
              onMouseDown={startResize(-1)}
              className="absolute top-1/2 left-1.5 h-10 w-1.5 -translate-y-1/2 cursor-ew-resize rounded-full bg-white/65 opacity-0 transition-opacity group-hover:opacity-100"
            />
            <div
              role="separator"
              aria-label="Resize video right"
              onMouseDown={startResize(1)}
              className="absolute top-1/2 right-1.5 h-10 w-1.5 -translate-y-1/2 cursor-ew-resize rounded-full bg-white/65 opacity-0 transition-opacity group-hover:opacity-100"
            />
          </>
        )}
      </div>

      <input
        type="text"
        aria-label="Video caption"
        placeholder="Add a caption..."
        contentEditable={false}
        readOnly={!editor.isEditable}
        value={title}
        onChange={(e) =>
          updateAttributes({
            title: e.target.value.length > 0 ? e.target.value : null,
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
        className={`mt-1.5 w-full max-w-md bg-transparent text-center text-xs text-[var(--mn-muted)] transition-opacity placeholder:text-[var(--mn-muted)]/70 focus:text-[var(--mn-text)] focus:opacity-100 focus:outline-none ${
          title || selected
            ? "opacity-100"
            : "opacity-0 group-hover/video:opacity-100"
        }`}
      />
    </NodeViewWrapper>
  );
}

export const VideoNode = Node.create<VideoNodeOptions, VideoNodeStorage>({
  name: "video",
  group: "block",
  atom: true,
  draggable: true,
  selectable: true,

  addOptions() {
    return {
      HTMLAttributes: {},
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
      width: {
        default: null,
        parseHTML: (element) => {
          const raw = element.getAttribute("width");
          if (!raw) {
            return null;
          }
          const parsed = Number.parseInt(raw, 10);
          return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
        },
      },
      title: { default: null },
    };
  },

  parseHTML() {
    return [{ tag: "video[src]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "video",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        controls: "",
      }),
    ];
  },

  addCommands() {
    return {
      setVideo:
        (options) =>
        ({ commands }) => {
          return commands.insertContent({
            type: this.name,
            attrs: {
              src: options.src,
              width: options.width ?? null,
              title: options.title ?? null,
            },
          });
        },
    };
  },

  addNodeView() {
    return ReactNodeViewRenderer(VideoNodeView);
  },
});
