import type { Editor } from "@tiptap/core";
import { EditorState } from "@tiptap/pm/state";
import { EditorContent, useEditor } from "@tiptap/react";
import "katex/dist/katex.min.css";
import { FileText, Upload } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  parseMarkdownToTiptap,
  serializeTiptapToMarkdown,
} from "../../lib/markdown";
import {
  getFoldState,
  isSafeAssetReference,
  resolveSafeUploadImageExtension,
  saveVaultAsset,
  setFoldState,
} from "../../lib/tauri";
import { InlineAiPopover } from "../ai/InlineAiPopover";
import { BubbleMenuBar } from "./BubbleMenuBar";
import { DragHandleMenu } from "./DragHandleMenu";
import {
  createNotionExtensions,
  HEADING_FOLD_PLUGIN_KEY,
} from "./extensions";
import type { ImageEnhancedStorage } from "./extensions/ImageEnhanced";
import type {
  WikilinkStorage,
  WikilinkSuggestionState,
} from "./extensions/WikilinkNode";
import {
  applyInlineAiToEditor,
  extractInlineAiContext,
} from "./inlineAiApply";
import {
  createSlashCommandExtension,
  SlashMenu,
  type SlashMenuState,
} from "./SlashMenu";
import type { InlineAiTrigger, NotionEditorProps } from "./types";

export type {
  InlineAiTrigger,
  NoteSummary,
  NotionEditorProps,
  TocHeading,
} from "./types";

interface WikilinkSuggestPopoverProps {
  state: WikilinkSuggestionState | null;
  selectedIndex: number;
  onSelectIndex: (idx: number) => void;
}

function WikilinkSuggestPopover({
  state,
  selectedIndex,
  onSelectIndex,
}: WikilinkSuggestPopoverProps) {
  const [coords, setCoords] = useState<{ left: number; top: number }>({
    left: 24,
    top: 80,
  });

  useEffect(() => {
    if (!state?.active || !state.clientRect) {
      return;
    }
    try {
      const rect = state.clientRect();
      if (rect) {
        setCoords({
          left: Math.min(Math.max(12, rect.left), Math.max(12, window.innerWidth - 280)),
          top: Math.min(Math.max(12, rect.bottom + 6), Math.max(12, window.innerHeight - 260)),
        });
      }
    } catch {
      // Ignore layout errors in jsdom.
    }
  }, [state]);

  if (!state?.active) {
    return null;
  }

  return (
    <div
      role="listbox"
      aria-label="Wikilink suggestions"
      style={{ position: "fixed", left: coords.left, top: coords.top }}
      className="z-50 max-h-64 w-72 overflow-y-auto rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-1.5 shadow-[var(--mn-shadow-lg)] backdrop-blur-md"
    >
      {state.items.length === 0 ? (
        <div className="px-3 py-2 text-xs text-[var(--mn-muted)]">
          No matching notes for &ldquo;[[{state.query}&rdquo;
        </div>
      ) : (
        state.items.map((item, idx) => (
          <button
            key={item.note.relPath}
            type="button"
            onMouseEnter={() => onSelectIndex(idx)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => state.selectItem(item)}
            className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
              idx === selectedIndex
                ? "bg-[var(--mn-hover)] text-[var(--mn-text)]"
                : "text-[var(--mn-text)] hover:bg-[var(--mn-hover)]"
            }`}
          >
            <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--mn-muted)]" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-xs font-medium text-[var(--mn-text)]">
                {item.displayLabel}
              </span>
              <span className="block truncate text-[11px] text-[var(--mn-muted)]">
                {item.subtitle}
              </span>
            </span>
          </button>
        ))
      )}
    </div>
  );
}

export function NotionEditor({
  notePath,
  vaultPath = null,
  initialRaw,
  notesCatalog = [],
  onContentChange,
  onOpenWikilink,
  onTriggerInlineAi,
  onHeadingsChange,
  renderDatabaseBlock,
  onEditorReady,
  readOnly = false,
  className = "",
}: NotionEditorProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const notePathRef = useRef(notePath);
  const vaultPathRef = useRef(vaultPath);
  const notesCatalogRef = useRef(notesCatalog);
  const onContentChangeRef = useRef(onContentChange);
  const onOpenWikilinkRef = useRef(onOpenWikilink);
  const onTriggerInlineAiRef = useRef(onTriggerInlineAi);
  const onHeadingsChangeRef = useRef(onHeadingsChange);
  const renderDatabaseBlockRef = useRef(renderDatabaseBlock);
  const onEditorReadyRef = useRef(onEditorReady);

  const originalRawRef = useRef(initialRaw);
  const lastEmittedRawRef = useRef(initialRaw);
  const loadedNotePathRef = useRef(notePath);
  const isExternalSyncRef = useRef(false);
  const userToggledFoldForNoteRef = useRef<string | null>(null);

  notePathRef.current = notePath;
  vaultPathRef.current = vaultPath;
  notesCatalogRef.current = notesCatalog;
  onContentChangeRef.current = onContentChange;
  onOpenWikilinkRef.current = onOpenWikilink;
  onTriggerInlineAiRef.current = onTriggerInlineAi;
  onHeadingsChangeRef.current = onHeadingsChange;
  renderDatabaseBlockRef.current = renderDatabaseBlock;
  onEditorReadyRef.current = onEditorReady;

  const [slashState, setSlashState] = useState<SlashMenuState | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const slashStateRef = useRef<SlashMenuState | null>(null);
  const slashIndexRef = useRef(0);

  const [wikilinkState, setWikilinkState] =
    useState<WikilinkSuggestionState | null>(null);
  const [wikilinkIndex, setWikilinkIndex] = useState(0);
  const wikilinkStateRef = useRef<WikilinkSuggestionState | null>(null);
  const wikilinkIndexRef = useRef(0);

  const [imageModalOpen, setImageModalOpen] = useState(false);
  const [imageUrlDraft, setImageUrlDraft] = useState("");
  const [imageUrlError, setImageUrlError] = useState<string | null>(null);
  const [standaloneInlineAi, setStandaloneInlineAi] = useState<{
    trigger: InlineAiTrigger;
    anchorRect: { left: number; top: number; bottom: number } | null;
    noteContext: string;
  } | null>(null);
  const editorInstanceRef = useRef<Editor | null>(null);

  slashStateRef.current = slashState;
  slashIndexRef.current = slashIndex;
  wikilinkStateRef.current = wikilinkState;
  wikilinkIndexRef.current = wikilinkIndex;

  const handleInlineAiTrigger = useCallback((ctx: InlineAiTrigger) => {
    if (onTriggerInlineAiRef.current) {
      onTriggerInlineAiRef.current(ctx);
      return;
    }
    const { anchorRect, noteContext } = extractInlineAiContext(
      editorInstanceRef.current,
      ctx,
    );
    setStandaloneInlineAi({
      trigger: ctx,
      anchorRect,
      noteContext,
    });
  }, []);
  const handleInlineAiTriggerRef = useRef(handleInlineAiTrigger);
  handleInlineAiTriggerRef.current = handleInlineAiTrigger;

  const initialDoc = useMemo(
    () => parseMarkdownToTiptap(initialRaw).doc,
    // Intentionally computed once for initial editor mount; subsequent syncs update view state directly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const extensions = useMemo(() => {
    const slashExtension = createSlashCommandExtension({
      onStateChange: (next) => {
        setSlashState(next);
        setSlashIndex(0);
      },
      onKeyDown: (event) => {
        const current = slashStateRef.current;
        if (!current?.active || current.items.length === 0) {
          return false;
        }
        if (event.key === "ArrowDown") {
          event.preventDefault();
          setSlashIndex((prev) => (prev + 1) % current.items.length);
          return true;
        }
        if (event.key === "ArrowUp") {
          event.preventDefault();
          setSlashIndex(
            (prev) => (prev - 1 + current.items.length) % current.items.length,
          );
          return true;
        }
        if (event.key === "Enter") {
          event.preventDefault();
          const item = current.items[slashIndexRef.current] ?? current.items[0];
          if (item) {
            current.selectItem(item);
          }
          return true;
        }
        return false;
      },
      onTriggerInlineAi: () => handleInlineAiTriggerRef.current,
      onRequestImageInsert: () => {
        setImageUrlError(null);
        setImageModalOpen(true);
      },
    });

    return createNotionExtensions({
      getNotePath: () => notePathRef.current,
      getVaultPath: () => vaultPathRef.current ?? null,
      getNotesCatalog: () => notesCatalogRef.current,
      onOpenWikilink: (target) => onOpenWikilinkRef.current?.(target),
      onWikilinkSuggestionChange: (next) => {
        setWikilinkState(next);
        setWikilinkIndex(0);
      },
      onWikilinkSuggestionKeyDown: (event) => {
        const current = wikilinkStateRef.current;
        if (!current?.active || current.items.length === 0) {
          return false;
        }
        if (event.key === "ArrowDown") {
          event.preventDefault();
          setWikilinkIndex((prev) => (prev + 1) % current.items.length);
          return true;
        }
        if (event.key === "ArrowUp") {
          event.preventDefault();
          setWikilinkIndex(
            (prev) => (prev - 1 + current.items.length) % current.items.length,
          );
          return true;
        }
        if (event.key === "Enter") {
          event.preventDefault();
          const item =
            current.items[wikilinkIndexRef.current] ?? current.items[0];
          if (item) {
            current.selectItem(item);
          }
          return true;
        }
        return false;
      },
      getRenderDatabaseBlock: () => renderDatabaseBlockRef.current,
      onFoldChange: (collapsedIds) => {
        userToggledFoldForNoteRef.current = notePathRef.current;
        void setFoldState(notePathRef.current, collapsedIds);
      },
      onHeadingsChange: (headings) => {
        onHeadingsChangeRef.current?.(headings);
      },
      slashExtension,
    });
  }, []);

  const editor = useEditor({
    extensions,
    content: initialDoc,
    editable: !readOnly,
    immediatelyRender: true,
    onCreate: ({ editor: created }) => {
      editorInstanceRef.current = created;
      onEditorReadyRef.current?.(created);
    },
    onDestroy: () => {
      editorInstanceRef.current = null;
      onEditorReadyRef.current?.(null);
    },
    onUpdate: ({ editor: updated, transaction }) => {
      if (isExternalSyncRef.current || !transaction.docChanged) {
        return;
      }
      const nextRaw = serializeTiptapToMarkdown(
        updated.getJSON(),
        originalRawRef.current,
      );
      lastEmittedRawRef.current = nextRaw;
      originalRawRef.current = nextRaw;
      onContentChangeRef.current(nextRaw);
    },
  });

  useEffect(() => {
    if (!editor || editor.isDestroyed) {
      return;
    }
    editor.setEditable(!readOnly, false);
  }, [editor, readOnly]);

  // Refresh live wikilink node views whenever notesCatalog updates.
  useEffect(() => {
    if (!editor || editor.isDestroyed) {
      return;
    }
    const storage = editor.storage as unknown as { wikilink?: WikilinkStorage };
    storage.wikilink?.refreshAll();
  }, [editor, notesCatalog]);

  // Refresh live image node views whenever vaultPath or notePath changes.
  useEffect(() => {
    if (!editor || editor.isDestroyed) {
      return;
    }
    const storage = editor.storage as unknown as { image?: ImageEnhancedStorage };
    storage.image?.refreshAll();
  }, [editor, vaultPath, notePath]);

  // Sync note switches (with fresh EditorState/history) or external reloads (addToHistory: false).
  useEffect(() => {
    if (!editor || editor.isDestroyed) {
      return;
    }
    const noteChanged = loadedNotePathRef.current !== notePath;
    const rawChangedExternally = initialRaw !== lastEmittedRawRef.current;
    if (!noteChanged && !rawChangedExternally) {
      return;
    }

    loadedNotePathRef.current = notePath;
    originalRawRef.current = initialRaw;
    lastEmittedRawRef.current = initialRaw;

    if (noteChanged) {
      userToggledFoldForNoteRef.current = null;
      setSlashState(null);
      setSlashIndex(0);
      setWikilinkState(null);
      setWikilinkIndex(0);
      setImageModalOpen(false);
      setImageUrlDraft("");
      setImageUrlError(null);
      setStandaloneInlineAi(null);
    }

    isExternalSyncRef.current = true;
    try {
      const parsed = parseMarkdownToTiptap(initialRaw);
      const nextDoc = editor.schema.nodeFromJSON(parsed.doc);
      if (noteChanged) {
        // Fresh EditorState resets prosemirror-history and heading fold state atomically.
        const freshState = EditorState.create({
          schema: editor.state.schema,
          doc: nextDoc,
          plugins: editor.state.plugins,
        });
        editor.view.updateState(freshState);
      } else {
        const tr = editor.state.tr
          .replaceWith(0, editor.state.doc.content.size, nextDoc.content)
          .setMeta("addToHistory", false)
          .setMeta("preventUpdate", true);
        editor.view.dispatch(tr);
      }
    } finally {
      isExternalSyncRef.current = false;
    }
  }, [editor, notePath, initialRaw]);

  // Hydrate persisted outline heading folds for the active notePath.
  useEffect(() => {
    if (!editor || editor.isDestroyed) {
      return;
    }
    let cancelled = false;
    void getFoldState(notePath)
      .then((collapsedIds) => {
        if (
          cancelled ||
          editor.isDestroyed ||
          notePathRef.current !== notePath ||
          userToggledFoldForNoteRef.current === notePath
        ) {
          return;
        }
        editor.view.dispatch(
          editor.state.tr.setMeta(HEADING_FOLD_PLUGIN_KEY, {
            setIds: collapsedIds,
          }),
        );
      })
      .catch(() => {
        // Ignore IPC errors outside Tauri runtime.
      });

    return () => {
      cancelled = true;
    };
  }, [editor, notePath]);

  const handleInsertImageUrl = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = imageUrlDraft.trim();
    if (!trimmed) {
      setImageUrlError("Enter an image URL or vault-relative path.");
      return;
    }
    if (!isSafeAssetReference(trimmed, notePathRef.current)) {
      setImageUrlError(
        "Only https://, http://, raster data:image/*, or vault-relative paths are allowed.",
      );
      return;
    }
    if (editor) {
      editor.chain().focus().setImage({ src: trimmed }).run();
    }
    setImageUrlDraft("");
    setImageUrlError(null);
    setImageModalOpen(false);
  };

  const handleUploadImageFile = async (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    if (!file || !editor) {
      return;
    }
    const ext = resolveSafeUploadImageExtension(file);
    if (!ext) {
      setImageUrlError(
        "Unsupported image type. Only PNG, JPG, GIF, WebP, AVIF, and BMP are allowed.",
      );
      e.target.value = "";
      return;
    }
    const capturedNotePath = notePathRef.current;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const saved = await saveVaultAsset(capturedNotePath, bytes, ext);
      if (!editor.isDestroyed && notePathRef.current === capturedNotePath) {
        editor
          .chain()
          .focus()
          .setImage({ src: saved.markdown_rel_path, alt: file.name })
          .run();
      }
      setImageUrlError(null);
      setImageModalOpen(false);
    } catch (err) {
      setImageUrlError(err instanceof Error ? err.message : String(err));
    } finally {
      e.target.value = "";
    }
  };

  return (
    <div
      ref={containerRef}
      className={`mynotion-editor-root relative w-full ${className}`}
    >
      <DragHandleMenu
        editor={editor}
        notePath={notePath}
        containerRef={containerRef}
        onTriggerInlineAi={handleInlineAiTrigger}
      />

      <BubbleMenuBar
        editor={editor}
        notePath={notePath}
        onTriggerInlineAi={handleInlineAiTrigger}
      />

      <EditorContent
        editor={editor}
        className="mynotion-prose min-h-[320px] pl-12 pr-6 py-4 focus:outline-none"
      />

      <SlashMenu
        state={slashState}
        selectedIndex={slashIndex}
        onSelectIndex={setSlashIndex}
      />

      <WikilinkSuggestPopover
        state={wikilinkState}
        selectedIndex={wikilinkIndex}
        onSelectIndex={setWikilinkIndex}
      />

      {standaloneInlineAi && editor && (
        <InlineAiPopover
          trigger={standaloneInlineAi.trigger}
          notePath={notePath}
          noteContext={standaloneInlineAi.noteContext}
          anchorRect={standaloneInlineAi.anchorRect}
          onAccept={(text, mode) => {
            applyInlineAiToEditor(
              editor,
              standaloneInlineAi.trigger,
              text,
              mode,
            );
            setStandaloneInlineAi(null);
          }}
          onClose={() => {
            setStandaloneInlineAi(null);
            if (!editor.isDestroyed) {
              editor.view.focus();
            }
          }}
        />
      )}

      {imageModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 backdrop-blur-xs">
          <div className="w-80 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-4 shadow-[var(--mn-shadow-lg)] backdrop-blur-md">
            <h3 className="mb-2.5 text-sm font-semibold text-[var(--mn-text)]">
              Insert Image
            </h3>
            <form onSubmit={handleInsertImageUrl} className="space-y-2.5">
              <input
                type="text"
                aria-label="Image URL or relative path"
                placeholder="Paste image URL or relative path..."
                value={imageUrlDraft}
                onChange={(e) => {
                  setImageUrlDraft(e.target.value);
                  if (imageUrlError) {
                    setImageUrlError(null);
                  }
                }}
                className="w-full rounded-lg border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] px-2.5 py-1.5 text-xs text-[var(--mn-text)] placeholder:text-[var(--mn-muted)] focus:border-[var(--mn-accent)] focus:outline-none"
              />
              {imageUrlError && (
                <p role="alert" className="text-[11px] text-[#d70015] dark:text-[#ff453a]">
                  {imageUrlError}
                </p>
              )}
              <div className="flex items-center justify-between gap-2">
                <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] px-2.5 py-1 text-xs text-[var(--mn-text)] transition-colors hover:bg-[var(--mn-hover)]">
                  <Upload className="h-3.5 w-3.5 text-[var(--mn-muted)]" />
                  <span>Upload File</span>
                  <input
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(e) => void handleUploadImageFile(e)}
                  />
                </label>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setImageUrlError(null);
                      setImageModalOpen(false);
                    }}
                    className="rounded-lg px-2.5 py-1 text-xs text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="rounded-lg bg-[var(--mn-accent)] px-3 py-1 text-xs font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90"
                  >
                    Embed
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

export default NotionEditor;
