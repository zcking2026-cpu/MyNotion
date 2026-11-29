import Image from "@tiptap/extension-image";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from "@tiptap/react";
import { ImageOff } from "lucide-react";
import { useRef, useState } from "react";
import { saveVaultAsset } from "../../../lib/tauri";

function getImageExtension(file: File): string {
  const nameExt = file.name.split(".").pop()?.toLowerCase();
  if (nameExt && /^[a-z0-9]+$/.test(nameExt)) {
    return nameExt;
  }
  const mimeMap: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/svg+xml": "svg",
  };
  return mimeMap[file.type.toLowerCase()] ?? "png";
}

function ImageNodeView({ node, updateAttributes, selected, editor }: ReactNodeViewProps) {
  const src = String(node.attrs.src ?? "");
  const alt = typeof node.attrs.alt === "string" ? node.attrs.alt : "";
  const title = typeof node.attrs.title === "string" ? node.attrs.title : "";
  const width =
    typeof node.attrs.width === "number" && Number.isFinite(node.attrs.width)
      ? node.attrs.width
      : null;

  const [loadFailed, setLoadFailed] = useState(false);
  const [liveWidth, setLiveWidth] = useState<number | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);

  const displayedWidth = liveWidth ?? width;

  const startResize = (direction: -1 | 1) => (e: React.MouseEvent) => {
    if (!editor.isEditable) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();

    const startX = e.clientX;
    const baseWidth =
      displayedWidth ?? imgRef.current?.getBoundingClientRect().width ?? 400;

    const handleMove = (moveEvt: MouseEvent) => {
      const delta = (moveEvt.clientX - startX) * direction;
      const nextWidth = Math.round(Math.max(80, Math.min(1200, baseWidth + delta)));
      setLiveWidth(nextWidth);
    };

    const handleUp = (upEvt: MouseEvent) => {
      window.removeEventListener("mousemove", handleMove);
      window.removeEventListener("mouseup", handleUp);
      const delta = (upEvt.clientX - startX) * direction;
      const finalWidth = Math.round(Math.max(80, Math.min(1200, baseWidth + delta)));
      setLiveWidth(null);
      updateAttributes({ width: finalWidth });
    };

    window.addEventListener("mousemove", handleMove);
    window.addEventListener("mouseup", handleUp);
  };

  return (
    <NodeViewWrapper
      className={`mynotion-image-node my-3 flex flex-col items-center ${
        selected ? "ring-2 ring-blue-400/70 rounded-lg" : ""
      }`}
      data-type="image"
    >
      <div className="group relative inline-block max-w-full" contentEditable={false}>
        {loadFailed || !src ? (
          <div className="flex items-center gap-2 rounded-lg border border-dashed border-stone-300 bg-stone-50 px-4 py-6 text-xs text-stone-500">
            <ImageOff className="h-4 w-4" />
            <span>{src || "Image source missing"}</span>
          </div>
        ) : (
          <img
            ref={imgRef}
            src={src}
            alt={alt}
            title={title || undefined}
            style={displayedWidth ? { width: `${displayedWidth}px` } : undefined}
            className="max-w-full rounded-md border border-stone-200/80 object-contain"
            onError={() => setLoadFailed(true)}
          />
        )}

        {editor.isEditable && (
          <>
            <div
              role="separator"
              aria-label="Resize image left"
              onMouseDown={startResize(-1)}
              className="absolute top-1/2 left-1.5 h-10 w-1.5 -translate-y-1/2 cursor-ew-resize rounded-full bg-stone-900/50 opacity-0 transition-opacity group-hover:opacity-100"
            />
            <div
              role="separator"
              aria-label="Resize image right"
              onMouseDown={startResize(1)}
              className="absolute top-1/2 right-1.5 h-10 w-1.5 -translate-y-1/2 cursor-ew-resize rounded-full bg-stone-900/50 opacity-0 transition-opacity group-hover:opacity-100"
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
        className="mt-1.5 w-full max-w-md bg-transparent text-center text-xs text-stone-500 placeholder:text-stone-400 focus:text-stone-700 focus:outline-none"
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
}

const IMAGE_PASTE_DROP_KEY = new PluginKey("imageEnhancedPasteDrop");

export const ImageEnhanced = Image.extend<{
  getNotePath: () => string;
}>({
  name: "image",

  addOptions() {
    return {
      ...this.parent?.(),
      inline: false,
      allowBase64: true,
      HTMLAttributes: {},
      resize: false,
      getNotePath: () => "untitled.md",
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

  addProseMirrorPlugins() {
    const getNotePath = () => this.options.getNotePath();
    const nodeType = this.type;

    const saveAndInsertImage = async (
      file: File,
      pos?: number,
    ): Promise<void> => {
      try {
        const buf = await file.arrayBuffer();
        const ext = getImageExtension(file);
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
            const imageFiles = files.filter((f) => f.type.startsWith("image/"));
            if (imageFiles.length === 0) {
              return false;
            }
            event.preventDefault();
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
            const imageFiles = files.filter((f) => f.type.startsWith("image/"));
            if (imageFiles.length === 0) {
              return false;
            }
            event.preventDefault();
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
