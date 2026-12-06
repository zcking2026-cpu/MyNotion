import type { Editor } from "@tiptap/core";
import { EditorState, Selection, TextSelection } from "@tiptap/pm/state";
import { EditorContent, useEditor } from "@tiptap/react";
import "katex/dist/katex.min.css";
import { FileText, Upload, Video as VideoIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  parseFrontmatter,
  parseMarkdownToTiptap,
  serializeTiptapToMarkdown,
} from "../../lib/markdown";
import { matchesShortcut } from "../../lib/shortcuts";
import {
  getFoldState,
  importVaultAssetFromPath,
  isSafeAssetReference,
  isTauriRuntime,
  pickMediaFile,
  resolveSafeUploadImageExtension,
  resolveSafeUploadVideoExtension,
  saveVaultAsset,
  setFoldState,
} from "../../lib/tauri";
import { applyInNoteDiffHunksToEditor } from "../../lib/ai/inNoteDiff";
import { useEditorStore } from "../../stores/editorStore";
import { InNoteAiOverlay } from "../ai/InNoteAiOverlay";
import { BubbleMenuBar } from "./BubbleMenuBar";
import { DragHandleMenu } from "./DragHandleMenu";
import {
  aiDiffDecorationPluginKey,
  clearAiDiffDecorations,
  clearEditorBlockAnchor,
  createNotionExtensions,
  ensureTrailingParagraphAndFocus,
  HEADING_FOLD_PLUGIN_KEY,
} from "./extensions";
import { extractHeadingsWithFold } from "./extensions/HeadingFold";
import type { ImageEnhancedStorage } from "./extensions/ImageEnhanced";
import type { VideoNodeStorage } from "./extensions/VideoNode";
import type {
  WikilinkStorage,
  WikilinkSuggestionState,
} from "./extensions/WikilinkNode";
import { extractInlineAiContext } from "./inlineAiApply";
import {
  createSlashCommandExtension,
  SlashMenu,
  type SlashMenuState,
} from "./SlashMenu";
import type { InlineAiTrigger, NotionEditorProps, TocHeading } from "./types";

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
  const selectedBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!state?.active) {
      return;
    }
    selectedBtnRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [selectedIndex, state?.active, state?.items]);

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
      className="mn-animate-pop z-50 max-h-64 w-72 overflow-y-auto rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-1.5 shadow-[var(--mn-shadow-lg)] backdrop-blur-md"
    >
      {state.items.length === 0 ? (
        <div className="px-3 py-2 text-xs text-[var(--mn-muted)]">
          No matching notes for &ldquo;[[{state.query}&rdquo;
        </div>
      ) : (
        state.items.map((item, idx) => (
          <button
            key={item.note.relPath}
            ref={idx === selectedIndex ? selectedBtnRef : undefined}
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
  tabId,
  notePath,
  vaultPath = null,
  initialRaw,
  notesCatalog = [],
  onContentChange,
  onOpenWikilink,
  onTriggerInlineAi,
  onHeadingsChange,
  onAiDiffInvalidated,
  renderDatabaseBlock,
  onEditorReady,
  readOnly = false,
  previewMode = false,
  externalId = null,
  onPreviewScrollHandlerReady,
  className = "",
}: NotionEditorProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const notePathRef = useRef(notePath);
  const vaultPathRef = useRef(vaultPath);
  const externalIdRef = useRef(externalId);
  const previewModeRef = useRef(previewMode);
  const notesCatalogRef = useRef(notesCatalog);
  const onContentChangeRef = useRef(onContentChange);
  const onOpenWikilinkRef = useRef(onOpenWikilink);
  const onTriggerInlineAiRef = useRef(onTriggerInlineAi);
  const onHeadingsChangeRef = useRef(onHeadingsChange);
  const onAiDiffInvalidatedRef = useRef(onAiDiffInvalidated);
  const renderDatabaseBlockRef = useRef(renderDatabaseBlock);
  const onEditorReadyRef = useRef(onEditorReady);
  const onPreviewScrollHandlerReadyRef = useRef(onPreviewScrollHandlerReady);

  const originalRawRef = useRef(initialRaw);
  const lastEmittedRawRef = useRef(initialRaw);
  const loadedTabIdRef = useRef<string | undefined>(tabId);
  const loadedNotePathRef = useRef(notePath);
  const isExternalSyncRef = useRef(false);
  const userToggledFoldForNoteRef = useRef<string | null>(null);

  notePathRef.current = notePath;
  vaultPathRef.current = vaultPath;
  externalIdRef.current = externalId;
  previewModeRef.current = previewMode;
  notesCatalogRef.current = notesCatalog;
  onContentChangeRef.current = onContentChange;
  onOpenWikilinkRef.current = onOpenWikilink;
  onTriggerInlineAiRef.current = onTriggerInlineAi;
  onHeadingsChangeRef.current = onHeadingsChange;
  onAiDiffInvalidatedRef.current = onAiDiffInvalidated;
  renderDatabaseBlockRef.current = renderDatabaseBlock;
  onEditorReadyRef.current = onEditorReady;
  onPreviewScrollHandlerReadyRef.current = onPreviewScrollHandlerReady;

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
  const [videoModalOpen, setVideoModalOpen] = useState(false);
  const [videoUrlDraft, setVideoUrlDraft] = useState("");
  const [videoUrlError, setVideoUrlError] = useState<string | null>(null);
  const [videoImporting, setVideoImporting] = useState(false);
  const videoFileInputRef = useRef<HTMLInputElement | null>(null);
  const videoUrlInputRef = useRef<HTMLInputElement | null>(null);
  const [standaloneInlineAi, setStandaloneInlineAi] = useState<{
    sessionId: number;
    trigger: InlineAiTrigger;
    anchorRect: { left: number; top: number; bottom: number } | null;
    noteContext: string;
  } | null>(null);
  const standaloneAiSessionIdRef = useRef(0);
  const [standaloneDiffInvalidatedNonce, setStandaloneDiffInvalidatedNonce] =
    useState(0);
  const editorInstanceRef = useRef<Editor | null>(null);
  const handledTrailingMouseDownRef = useRef(false);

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
    const sessionId = ++standaloneAiSessionIdRef.current;
    setStandaloneInlineAi({
      sessionId,
      trigger: ctx,
      anchorRect,
      noteContext,
    });
  }, []);
  const handleInlineAiTriggerRef = useRef(handleInlineAiTrigger);
  handleInlineAiTriggerRef.current = handleInlineAiTrigger;

  const triggerInlineAiFromEditor = useCallback((ed: Editor) => {
    const { selection } = ed.state;
    if (selection instanceof TextSelection && !selection.empty) {
      handleInlineAiTriggerRef.current({
        selectionText: ed.state.doc.textBetween(
          selection.from,
          selection.to,
          "\n",
        ),
        range: { from: selection.from, to: selection.to },
        mode: "selection",
      });
    } else {
      const pos = selection.from;
      handleInlineAiTriggerRef.current({
        selectionText: "",
        range: { from: pos, to: pos },
        mode: "slash",
      });
    }
  }, []);

  const initialDoc = useMemo(
    () => parseMarkdownToTiptap(initialRaw).doc,
    // Intentionally computed once for initial editor mount; subsequent syncs update view state directly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const extensions = useMemo(() => {
    const slashExtension = previewMode
      ? undefined
      : createSlashCommandExtension({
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
                (prev) =>
                  (prev - 1 + current.items.length) % current.items.length,
              );
              return true;
            }
            if (event.key === "Enter") {
              event.preventDefault();
              const item =
                current.items[slashIndexRef.current] ?? current.items[0];
              if (item) {
                current.selectItem(item);
              }
              return true;
            }
            return false;
          },
          onRequestImageInsert: () => {
            setImageUrlError(null);
            setImageModalOpen(true);
          },
          onRequestVideoInsert: () => {
            setVideoUrlError(null);
            setVideoImporting(false);
            setVideoModalOpen(true);
          },
        });

    return createNotionExtensions({
      getNotePath: () => notePathRef.current,
      getVaultPath: () => vaultPathRef.current ?? null,
      getExternalId: () => externalIdRef.current ?? null,
      getNotesCatalog: () => notesCatalogRef.current,
      onOpenWikilink: (target) => {
        if (!previewModeRef.current) {
          onOpenWikilinkRef.current?.(target);
        }
      },
      onWikilinkSuggestionChange: previewMode
        ? undefined
        : (next) => {
            setWikilinkState(next);
            setWikilinkIndex(0);
          },
      onWikilinkSuggestionKeyDown: previewMode
        ? undefined
        : (event) => {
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
                (prev) =>
                  (prev - 1 + current.items.length) % current.items.length,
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
      getRenderDatabaseBlock: () => {
        const renderer = renderDatabaseBlockRef.current;
        if (!renderer) {
          return undefined;
        }
        if (!previewModeRef.current) {
          return renderer;
        }
        return (
          configYaml: string,
          _onChangeYaml: (y: string) => void,
          options?: { readOnly?: boolean },
        ) =>
          renderer(configYaml, () => {}, {
            readOnly: Boolean(options?.readOnly || previewModeRef.current),
          });
      },
      onFoldChange: previewMode
        ? undefined
        : (collapsedIds) => {
            if (previewModeRef.current || externalIdRef.current) {
              return;
            }
            userToggledFoldForNoteRef.current = notePathRef.current;
            void setFoldState(notePathRef.current, collapsedIds);
          },
      onHeadingsChange: (headings) => {
        onHeadingsChangeRef.current?.(headings);
      },
      onAiDiffInvalidated: previewMode
        ? undefined
        : () => {
            setStandaloneDiffInvalidatedNonce((n) => n + 1);
            onAiDiffInvalidatedRef.current?.();
          },
      slashExtension,
    });
  }, []);

  const editor = useEditor({
    extensions,
    content: initialDoc,
    editable: !readOnly && !previewMode,
    immediatelyRender: true,
    editorProps: {
      handleKeyDown: (_view, event) => {
        const currentEditor = editorInstanceRef.current;
        if (
          previewModeRef.current ||
          event.defaultPrevented ||
          !currentEditor ||
          currentEditor.isDestroyed ||
          !currentEditor.isEditable
        ) {
          return false;
        }
        if (
          typeof document !== "undefined" &&
          document.querySelector(
            '[role="dialog"]:not([data-in-note-ai="true"])',
          ) !== null
        ) {
          return false;
        }
        if (!matchesShortcut(event, useEditorStore.getState().inNoteAiShortcut)) {
          return false;
        }
        event.preventDefault();
        triggerInlineAiFromEditor(currentEditor);
        return true;
      },
    },
    onCreate: ({ editor: created }) => {
      editorInstanceRef.current = created;
      if (!previewModeRef.current) {
        onEditorReadyRef.current?.(created);
      }
    },
    onDestroy: () => {
      editorInstanceRef.current = null;
    },
    onUpdate: ({ editor: updated, transaction }) => {
      if (
        previewModeRef.current ||
        isExternalSyncRef.current ||
        !transaction.docChanged
      ) {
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
    editor.setEditable(!readOnly && !previewMode, false);
  }, [editor, readOnly, previewMode]);

  useEffect(() => {
    if (previewMode || !editor || editor.isDestroyed) {
      return;
    }
    editorInstanceRef.current = editor;
    onEditorReadyRef.current?.(editor);
    return () => {
      if (editorInstanceRef.current === editor) {
        editorInstanceRef.current = null;
      }
      onEditorReadyRef.current?.(null);
    };
  }, [editor, previewMode, tabId]);

  useEffect(() => {
    if (!previewMode || !editor || editor.isDestroyed) {
      return;
    }
    const callback = onPreviewScrollHandlerReadyRef.current;
    if (!callback) {
      return;
    }
    const scrollHandler = (heading: TocHeading) => {
      if (editor.isDestroyed) {
        return;
      }
      let resolvedHeadingPos = heading.pos;
      const foldState = HEADING_FOLD_PLUGIN_KEY.getState(editor.state);
      if (foldState && foldState.collapsedIds.size > 0) {
        const docHeadings = extractHeadingsWithFold(
          editor.state.doc,
          foldState.collapsedIds,
        );
        let targetIdx = docHeadings.findIndex((h) => h.pos === heading.pos);
        if (targetIdx === -1) {
          targetIdx = docHeadings.findIndex((h) => h.id === heading.id);
        }

        const coveringIds: string[] = [];
        if (targetIdx !== -1) {
          resolvedHeadingPos = docHeadings[targetIdx].pos;
          let minLevel = docHeadings[targetIdx].level;
          for (let i = targetIdx - 1; i >= 0; i -= 1) {
            const ancestor = docHeadings[i];
            if (ancestor.level < minLevel) {
              if (ancestor.collapsed) {
                coveringIds.push(ancestor.id);
              }
              minLevel = ancestor.level;
            }
          }
        } else {
          let minLevel = heading.level;
          for (let i = docHeadings.length - 1; i >= 0; i -= 1) {
            const ancestor = docHeadings[i];
            if (ancestor.pos < heading.pos && ancestor.level < minLevel) {
              if (ancestor.collapsed) {
                coveringIds.push(ancestor.id);
              }
              minLevel = ancestor.level;
            }
          }
        }

        if (coveringIds.length > 0) {
          editor.view.dispatch(
            editor.state.tr
              .setMeta(HEADING_FOLD_PLUGIN_KEY, { unfoldIds: coveringIds })
              .setMeta("addToHistory", false),
          );
        }
      }
      const targetPos = Math.min(
        Math.max(0, resolvedHeadingPos + 1),
        editor.state.doc.content.size,
      );
      try {
        const resolved = editor.view.domAtPos(targetPos);
        const target =
          resolved.node instanceof Element
            ? resolved.node
            : resolved.node.parentElement;
        target?.scrollIntoView?.({ behavior: "smooth", block: "start" });
      } catch {
        // Ignore stale heading positions while preview syncs.
      }
    };
    callback(scrollHandler);
    return () => {
      callback(null);
    };
  }, [editor, previewMode, tabId]);

  // Refresh live wikilink node views whenever notesCatalog updates.
  useEffect(() => {
    if (!editor || editor.isDestroyed) {
      return;
    }
    const storage = editor.storage as unknown as { wikilink?: WikilinkStorage };
    storage.wikilink?.refreshAll();
  }, [editor, notesCatalog]);

  // Refresh live image and video node views whenever vaultPath, notePath, or externalId changes.
  useEffect(() => {
    if (!editor || editor.isDestroyed) {
      return;
    }
    const storage = editor.storage as unknown as {
      image?: ImageEnhancedStorage;
      video?: VideoNodeStorage;
    };
    storage.image?.refreshAll();
    storage.video?.refreshAll();
  }, [editor, vaultPath, notePath, externalId]);

  useEffect(() => {
    if (!videoModalOpen) {
      return;
    }
    videoUrlInputRef.current?.focus();
    const rafId = requestAnimationFrame(() => {
      videoUrlInputRef.current?.focus();
    });
    return () => cancelAnimationFrame(rafId);
  }, [videoModalOpen]);

  // Sync note switches (with fresh EditorState/history) or external reloads / in-place renames (addToHistory: false).
  useEffect(() => {
    if (!editor || editor.isDestroyed) {
      return;
    }
    const noteSwitched =
      tabId !== undefined
        ? loadedTabIdRef.current !== tabId
        : loadedTabIdRef.current !== undefined ||
          loadedNotePathRef.current !== notePath;
    const pathChanged = loadedNotePathRef.current !== notePath;
    const prevRaw = lastEmittedRawRef.current;
    const rawChangedExternally = initialRaw !== prevRaw;
    if (!noteSwitched && !pathChanged && !rawChangedExternally) {
      return;
    }

    loadedTabIdRef.current = tabId;
    loadedNotePathRef.current = notePath;
    originalRawRef.current = initialRaw;
    lastEmittedRawRef.current = initialRaw;

    if (noteSwitched) {
      userToggledFoldForNoteRef.current = null;
      setSlashState(null);
      setSlashIndex(0);
      setWikilinkState(null);
      setWikilinkIndex(0);
      setImageModalOpen(false);
      setImageUrlDraft("");
      setImageUrlError(null);
      setVideoModalOpen(false);
      setVideoUrlDraft("");
      setVideoUrlError(null);
      setVideoImporting(false);
      setStandaloneInlineAi(null);
      handledTrailingMouseDownRef.current = false;
    } else {
      const prevParsed = parseFrontmatter(prevRaw);
      const nextParsed = parseFrontmatter(initialRaw);
      if (
        !rawChangedExternally ||
        nextParsed.body === prevParsed.body ||
        ((prevParsed.frontmatterRaw === null || nextParsed.frontmatterRaw === null) &&
          nextParsed.body.replace(/^\r?\n/, "") ===
            prevParsed.body.replace(/^\r?\n/, ""))
      ) {
        return;
      }
    }

    isExternalSyncRef.current = true;
    try {
      const parsed = parseMarkdownToTiptap(initialRaw);
      const nextDoc = editor.schema.nodeFromJSON(parsed.doc);
      if (noteSwitched) {
        clearEditorBlockAnchor(editor);
        const activeDiffState = aiDiffDecorationPluginKey.getState(editor.state);
        if (activeDiffState && activeDiffState.hunks.length > 0) {
          clearAiDiffDecorations(editor);
          onAiDiffInvalidatedRef.current?.();
        }
        // Fresh EditorState resets prosemirror-history and heading fold state atomically.
        const freshState = EditorState.create({
          schema: editor.state.schema,
          doc: nextDoc,
          plugins: editor.state.plugins,
        });
        editor.view.updateState(freshState);
      } else {
        const prevFrom = editor.state.selection.from;
        const prevTo = editor.state.selection.to;
        let tr = editor.state.tr
          .replaceWith(0, editor.state.doc.content.size, nextDoc.content)
          .setMeta("addToHistory", false)
          .setMeta("preventUpdate", true);
        const maxPos = tr.doc.content.size;
        const clampedFrom = Math.min(Math.max(0, prevFrom), maxPos);
        const clampedTo = Math.min(Math.max(0, prevTo), maxPos);
        try {
          tr = tr.setSelection(
            TextSelection.between(
              tr.doc.resolve(clampedFrom),
              tr.doc.resolve(clampedTo),
            ),
          );
        } catch {
          try {
            tr = tr.setSelection(Selection.near(tr.doc.resolve(clampedFrom)));
          } catch {
            // Leave ProseMirror's default post-replace selection if document has no selectable positions.
          }
        }
        editor.view.dispatch(tr);
      }
    } finally {
      isExternalSyncRef.current = false;
    }
  }, [editor, tabId, notePath, initialRaw]);

  // Hydrate persisted outline heading folds for the active notePath.
  useEffect(() => {
    if (previewMode || externalId || !editor || editor.isDestroyed) {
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
  }, [editor, externalId, notePath, previewMode]);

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
    if (externalIdRef.current) {
      setImageUrlError(
        "Import this file into a Vault to upload local images, or embed an image URL.",
      );
      e.target.value = "";
      return;
    }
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

  const handleInsertVideoUrl = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = videoUrlDraft.trim();
    if (!trimmed) {
      setVideoUrlError("Enter a video URL or vault-relative path.");
      return;
    }
    if (
      /^data:/i.test(trimmed) ||
      !isSafeAssetReference(trimmed, notePathRef.current)
    ) {
      setVideoUrlError(
        "Only https://, http://, or vault-relative video paths are allowed.",
      );
      return;
    }
    if (editor) {
      editor.chain().focus().setVideo({ src: trimmed }).run();
    }
    setVideoUrlDraft("");
    setVideoUrlError(null);
    setVideoModalOpen(false);
  };

  const handlePickLocalVideo = async () => {
    if (externalIdRef.current) {
      setVideoUrlError(
        "Import this file into a Vault to upload local videos, or embed a video URL.",
      );
      return;
    }
    if (!editor || videoImporting) {
      return;
    }
    if (!isTauriRuntime()) {
      videoFileInputRef.current?.click();
      return;
    }
    const capturedNotePath = notePathRef.current;
    setVideoImporting(true);
    setVideoUrlError(null);
    try {
      const selectedPath = await pickMediaFile("video");
      if (!selectedPath) {
        return;
      }
      const saved = await importVaultAssetFromPath(capturedNotePath, selectedPath);
      if (!editor.isDestroyed && notePathRef.current === capturedNotePath) {
        editor.chain().focus().setVideo({ src: saved.markdown_rel_path }).run();
      }
      setVideoUrlDraft("");
      setVideoModalOpen(false);
    } catch (err) {
      setVideoUrlError(err instanceof Error ? err.message : String(err));
    } finally {
      setVideoImporting(false);
    }
  };

  const handleUploadVideoFile = async (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    if (externalIdRef.current) {
      setVideoUrlError(
        "Import this file into a Vault to upload local videos, or embed a video URL.",
      );
      e.target.value = "";
      return;
    }
    const file = e.target.files?.[0];
    if (!file || !editor) {
      return;
    }
    const ext = resolveSafeUploadVideoExtension(file);
    if (!ext) {
      setVideoUrlError(
        "Unsupported video type. Only MP4, WebM, MOV, M4V, OGG, and OGV are allowed.",
      );
      e.target.value = "";
      return;
    }
    const capturedNotePath = notePathRef.current;
    setVideoImporting(true);
    setVideoUrlError(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const saved = await saveVaultAsset(capturedNotePath, bytes, ext);
      if (!editor.isDestroyed && notePathRef.current === capturedNotePath) {
        editor.chain().focus().setVideo({ src: saved.markdown_rel_path }).run();
      }
      setVideoUrlDraft("");
      setVideoModalOpen(false);
    } catch (err) {
      setVideoUrlError(err instanceof Error ? err.message : String(err));
    } finally {
      setVideoImporting(false);
      e.target.value = "";
    }
  };

  const handleTrailingZoneMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (
        e.button !== 0 ||
        !editor ||
        editor.isDestroyed ||
        !editor.isEditable
      ) {
        return;
      }
      e.preventDefault();
      handledTrailingMouseDownRef.current = true;
      ensureTrailingParagraphAndFocus(editor);
    },
    [editor],
  );

  const handleTrailingZoneClick = useCallback(() => {
    if (handledTrailingMouseDownRef.current) {
      handledTrailingMouseDownRef.current = false;
      return;
    }
    if (!editor || editor.isDestroyed || !editor.isEditable) {
      return;
    }
    ensureTrailingParagraphAndFocus(editor);
  }, [editor]);

  const handleContainerMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (
        previewMode ||
        e.button !== 0 ||
        e.defaultPrevented ||
        !editor ||
        editor.isDestroyed ||
        !editor.isEditable
      ) {
        return;
      }
      const target = e.target;
      if (!(target instanceof Element)) {
        return;
      }
      if (
        target.closest(
          '[role="dialog"], [role="menu"], [role="listbox"], input, textarea, button, select, a, .mynotion-drag-handle-gutter, [data-testid="editor-trailing-click-zone"]',
        ) !== null
      ) {
        return;
      }
      const proseEl = containerRef.current?.querySelector(".mynotion-prose");
      if (!proseEl || !proseEl.contains(target)) {
        return;
      }
      let lastVisibleEl: Element | null = editor.view.dom.lastElementChild;
      while (
        lastVisibleEl &&
        (lastVisibleEl.classList.contains("mynotion-folded-hidden") ||
          lastVisibleEl.getAttribute("data-folded-hidden") === "true" ||
          lastVisibleEl.classList.contains("hidden"))
      ) {
        lastVisibleEl = lastVisibleEl.previousElementSibling;
      }
      if (!lastVisibleEl) {
        return;
      }
      const lastBottom = lastVisibleEl.getBoundingClientRect().bottom;
      if (lastBottom > 0 && e.clientY > lastBottom + 4) {
        e.preventDefault();
        ensureTrailingParagraphAndFocus(editor);
      }
    },
    [editor, previewMode],
  );

  return (
    <div
      ref={containerRef}
      onMouseDown={handleContainerMouseDown}
      onKeyDown={(e) => {
        if (previewMode) {
          return;
        }
        if (
          e.target instanceof Element &&
          e.target.closest('[role="dialog"], input, textarea') !== null
        ) {
          return;
        }
        if (
          typeof document !== "undefined" &&
          document.querySelector(
            '[role="dialog"]:not([data-in-note-ai="true"])',
          ) !== null
        ) {
          return;
        }
        if (
          !e.defaultPrevented &&
          matchesShortcut(e, useEditorStore.getState().inNoteAiShortcut) &&
          editor &&
          !editor.isDestroyed &&
          editor.isEditable
        ) {
          e.preventDefault();
          triggerInlineAiFromEditor(editor);
        }
      }}
      className={`mynotion-editor-root relative w-full ${className}`}
    >
      {!previewMode && (
        <DragHandleMenu
          editor={editor}
          notePath={notePath}
          containerRef={containerRef}
          onTriggerInlineAi={handleInlineAiTrigger}
        />
      )}

      {!previewMode && (
        <BubbleMenuBar
          editor={editor}
          notePath={notePath}
          onTriggerInlineAi={handleInlineAiTrigger}
        />
      )}

      <EditorContent
        editor={editor}
        className="mynotion-prose min-h-[320px] py-3 focus:outline-none"
      />

      {!previewMode && (
        <div
          data-testid="editor-trailing-click-zone"
          onMouseDown={handleTrailingZoneMouseDown}
          onClick={handleTrailingZoneClick}
          className={`min-h-[140px] w-full ${readOnly ? "cursor-default" : "cursor-text"}`}
        />
      )}

      {!previewMode && (
        <SlashMenu
          state={slashState}
          selectedIndex={slashIndex}
          onSelectIndex={setSlashIndex}
        />
      )}

      {!previewMode && (
        <WikilinkSuggestPopover
          state={wikilinkState}
          selectedIndex={wikilinkIndex}
          onSelectIndex={setWikilinkIndex}
        />
      )}

      {!previewMode && standaloneInlineAi && editor && (
        <InNoteAiOverlay
          key={standaloneInlineAi.sessionId}
          editor={editor}
          trigger={standaloneInlineAi.trigger}
          notePath={notePath}
          noteContext={standaloneInlineAi.noteContext}
          anchorRect={standaloneInlineAi.anchorRect}
          diffInvalidatedNonce={standaloneDiffInvalidatedNonce}
          onCommitDiff={(hunks, applyPendingAsAccepted) => {
            applyInNoteDiffHunksToEditor(editor, hunks, {
              applyPendingAsAccepted,
            });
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

      {!previewMode && imageModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 backdrop-blur-xs"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setImageUrlError(null);
              setImageModalOpen(false);
            }
          }}
        >
          <div className="mn-animate-pop w-80 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-4 shadow-[var(--mn-shadow-lg)] backdrop-blur-md">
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
              {externalId && (
                <p className="text-[11px] leading-snug text-[var(--mn-muted)]">
                  Embed by URL or relative path. Import this file into a Vault
                  to upload local images.
                </p>
              )}
              <div className="flex items-center justify-between gap-2">
                {externalId ? (
                  <span />
                ) : (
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
                )}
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

      {!previewMode && videoModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 backdrop-blur-xs"
          onKeyDown={(e) => {
            if (e.key === "Escape" && !videoImporting) {
              setVideoUrlDraft("");
              setVideoUrlError(null);
              setVideoModalOpen(false);
            }
          }}
        >
          <div
            role="dialog"
            aria-label="Insert Video"
            className="mn-animate-pop w-88 rounded-xl border border-[var(--mn-border-strong)] bg-[var(--mn-glass)] p-4 shadow-[var(--mn-shadow-lg)] backdrop-blur-md"
          >
            <h3 className="mb-2.5 flex items-center gap-2 text-sm font-semibold text-[var(--mn-text)]">
              <VideoIcon className="h-4 w-4 text-[var(--mn-muted)]" />
              <span>Insert Video</span>
            </h3>
            <form onSubmit={handleInsertVideoUrl} className="space-y-2.5">
              <input
                ref={videoUrlInputRef}
                type="text"
                autoFocus
                aria-label="Video URL or relative path"
                placeholder="Paste video URL or relative path..."
                value={videoUrlDraft}
                disabled={videoImporting}
                onChange={(e) => {
                  setVideoUrlDraft(e.target.value);
                  if (videoUrlError) {
                    setVideoUrlError(null);
                  }
                }}
                className="w-full rounded-lg border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] px-2.5 py-1.5 text-xs text-[var(--mn-text)] placeholder:text-[var(--mn-muted)] focus:border-[var(--mn-accent)] focus:outline-none"
              />
              {videoUrlError && (
                <p role="alert" className="text-[11px] text-[#d70015] dark:text-[#ff453a]">
                  {videoUrlError}
                </p>
              )}
              {externalId && (
                <p className="text-[11px] leading-snug text-[var(--mn-muted)]">
                  Embed by URL or relative path. Import this file into a Vault
                  to upload local videos.
                </p>
              )}
              <div className="flex items-center justify-between gap-2">
                <div>
                  {!externalId && (
                    <>
                      <button
                        type="button"
                        disabled={videoImporting}
                        onClick={() => void handlePickLocalVideo()}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] px-2.5 py-1 text-xs text-[var(--mn-text)] transition-colors hover:bg-[var(--mn-hover)] disabled:opacity-50"
                      >
                        <Upload className="h-3.5 w-3.5 text-[var(--mn-muted)]" />
                        <span>
                          {videoImporting
                            ? "Importing..."
                            : "Choose Local Video..."}
                        </span>
                      </button>
                      <input
                        ref={videoFileInputRef}
                        type="file"
                        aria-label="Upload local video"
                        accept="video/mp4,video/webm,video/quicktime,video/x-m4v,video/ogg,.mp4,.webm,.mov,.m4v,.ogg,.ogv"
                        className="hidden"
                        onChange={(e) => void handleUploadVideoFile(e)}
                      />
                    </>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={videoImporting}
                    onClick={() => {
                      setVideoUrlDraft("");
                      setVideoUrlError(null);
                      setVideoModalOpen(false);
                    }}
                    className="rounded-lg px-2.5 py-1 text-xs text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={videoImporting}
                    className="rounded-lg bg-[var(--mn-accent)] px-3 py-1 text-xs font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90 disabled:opacity-50"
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
