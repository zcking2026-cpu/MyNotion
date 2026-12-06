import { mergeAttributes, Node } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from "@tiptap/react";
import { ExternalLink, Globe, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  fetchBookmarkMetadata,
  sanitizeRemoteImageSrc,
} from "../../../lib/tauri";

export interface BookmarkOptions {
  getNotePath: () => string;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    bookmark: {
      insertBookmark: (url?: string) => ReturnType;
    };
  }
}

function getHostnameLabel(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname || rawUrl;
  } catch {
    return rawUrl;
  }
}

function BookmarkNodeView({
  node,
  updateAttributes,
  editor,
  extension,
}: ReactNodeViewProps) {
  const url = String(node.attrs.url ?? "");
  const title = typeof node.attrs.title === "string" ? node.attrs.title : null;
  const description =
    typeof node.attrs.description === "string" ? node.attrs.description : null;
  const favicon = typeof node.attrs.favicon === "string" ? node.attrs.favicon : null;

  const [draftUrl, setDraftUrl] = useState(url);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [faviconBroken, setFaviconBroken] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const options = extension.options as BookmarkOptions;
  const safeFavicon = sanitizeRemoteImageSrc(favicon);

  const hydrateUrl = async (targetUrl: string): Promise<void> => {
    if (!editor.isEditable) {
      return;
    }
    const trimmed = targetUrl.trim();
    if (!trimmed) {
      return;
    }
    const capturedNotePath = options.getNotePath();
    setLoading(true);
    setErrorMsg(null);
    setFaviconBroken(false);
    try {
      const meta = await fetchBookmarkMetadata(trimmed);
      if (
        !mountedRef.current ||
        editor.isDestroyed ||
        options.getNotePath() !== capturedNotePath
      ) {
        return;
      }
      updateAttributes({
        url: meta.url || trimmed,
        title: meta.title || getHostnameLabel(trimmed),
        description: meta.description ?? null,
        favicon: sanitizeRemoteImageSrc(meta.favicon),
      });
    } catch (err) {
      if (
        !mountedRef.current ||
        editor.isDestroyed ||
        options.getNotePath() !== capturedNotePath
      ) {
        return;
      }
      setErrorMsg(err instanceof Error ? err.message : String(err));
      updateAttributes({
        url: trimmed,
        title: getHostnameLabel(trimmed),
        description: null,
        favicon: null,
      });
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  };

  if (!url) {
    return (
      <NodeViewWrapper
        className="mynotion-bookmark-card my-2.5 rounded-[10px] border border-[var(--mn-border)] bg-[var(--mn-elevated)] p-3"
        data-type="bookmark"
      >
        <form
          contentEditable={false}
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!editor.isEditable) {
              return;
            }
            void hydrateUrl(draftUrl);
          }}
        >
          <Globe className="h-4 w-4 shrink-0 text-[var(--mn-muted)]" />
          <input
            type="url"
            aria-label="Bookmark URL"
            placeholder="https://example.com..."
            value={draftUrl}
            readOnly={!editor.isEditable}
            disabled={!editor.isEditable}
            onChange={(e) => {
              if (!editor.isEditable) {
                return;
              }
              setDraftUrl(e.target.value);
            }}
            className="min-w-0 flex-1 rounded-lg border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] px-2.5 py-1 text-xs text-[var(--mn-text)] placeholder:text-[var(--mn-muted)] focus:border-[var(--mn-accent)] focus:outline-none"
          />
          <button
            type="submit"
            disabled={!editor.isEditable || loading || !draftUrl.trim()}
            className="rounded-lg bg-[var(--mn-accent)] px-3 py-1 text-xs font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {loading ? "Fetching..." : "Create Bookmark"}
          </button>
        </form>
      </NodeViewWrapper>
    );
  }

  return (
    <NodeViewWrapper
      className="mynotion-bookmark-card my-2.5 rounded-[10px] border border-[var(--mn-border)] bg-[var(--mn-surface)] transition-colors hover:bg-[var(--mn-hover)]"
      data-type="bookmark"
    >
      <div
        className="flex items-center justify-between gap-3 p-3"
        contentEditable={false}
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            {safeFavicon && !faviconBroken ? (
              <img
                src={safeFavicon}
                alt=""
                className="h-4 w-4 shrink-0 rounded-sm object-contain"
                onError={() => setFaviconBroken(true)}
              />
            ) : (
              <Globe className="h-4 w-4 shrink-0 text-[var(--mn-muted)]" />
            )}
            <span className="truncate text-[13.5px] font-medium text-[var(--mn-text)]">
              {title || getHostnameLabel(url)}
            </span>
          </div>
          {description && (
            <p className="mt-1 line-clamp-2 text-xs text-[var(--mn-text-secondary)]">{description}</p>
          )}
          <div className="mt-1.5 flex items-center gap-2 text-[11px] text-[var(--mn-muted)]">
            <span className="truncate">{url}</span>
            {errorMsg && (
              <span className="rounded-md bg-[#b25000]/10 px-1.5 py-0.5 text-[#b25000] dark:bg-[#ff9f0a]/15 dark:text-[#ff9f0a]">
                Offline card
              </span>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {editor.isEditable && (
            <button
              type="button"
              aria-label="Refresh bookmark metadata"
              disabled={loading}
              onClick={() => void hydrateUrl(url)}
              className="rounded-md p-1.5 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
          )}
          {/^https?:\/\//i.test(url.trim()) && (
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Open bookmark URL"
              className="rounded-md p-1.5 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            >
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          )}
        </div>
      </div>
    </NodeViewWrapper>
  );
}

const STANDALONE_URL_RE = /^https?:\/\/[^\s<>"]+$/i;
const BOOKMARK_PASTE_KEY = new PluginKey("bookmarkUrlPaste");

export const BookmarkNode = Node.create<BookmarkOptions>({
  name: "bookmark",
  group: "block",
  atom: true,
  selectable: true,

  addOptions() {
    return {
      getNotePath: () => "untitled.md",
    };
  },

  addAttributes() {
    return {
      url: { default: "" },
      title: { default: null },
      description: { default: null },
      favicon: { default: null },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="bookmark"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, { "data-type": "bookmark" }),
    ];
  },

  addCommands() {
    return {
      insertBookmark:
        (url = "") =>
        ({ commands, editor }) => {
          const trimmed = url.trim();
          const capturedNotePath = this.options.getNotePath();
          const inserted = commands.insertContent({
            type: this.name,
            attrs: {
              url: trimmed,
              title: trimmed ? getHostnameLabel(trimmed) : null,
              description: null,
              favicon: null,
            },
          });
          if (inserted && trimmed) {
            void fetchBookmarkMetadata(trimmed)
              .then((meta) => {
                if (
                  editor.isDestroyed ||
                  this.options.getNotePath() !== capturedNotePath
                ) {
                  return;
                }
                const { doc } = editor.state;
                doc.descendants((n, pos) => {
                  if (n.type.name === this.name && n.attrs.url === trimmed) {
                    editor.view.dispatch(
                      editor.state.tr.setNodeMarkup(pos, undefined, {
                        url: meta.url || trimmed,
                        title: meta.title || getHostnameLabel(trimmed),
                        description: meta.description ?? null,
                        favicon: sanitizeRemoteImageSrc(meta.favicon),
                      }),
                    );
                    return false;
                  }
                  return true;
                });
              })
              .catch(() => {
                // Keep offline fallback card cleanly.
              });
          }
          return inserted;
        },
    };
  },

  addProseMirrorPlugins() {
    const nodeType = this.type;
    const options = this.options;
    return [
      new Plugin({
        key: BOOKMARK_PASTE_KEY,
        props: {
          handlePaste: (view, event) => {
            const plain = event.clipboardData?.getData("text/plain")?.trim() ?? "";
            if (!STANDALONE_URL_RE.test(plain)) {
              return false;
            }
            const { state } = view;
            const { selection } = state;
            if (!selection.empty) {
              return false;
            }
            const parent = selection.$from.parent;
            if (parent.type.name !== "paragraph" || parent.textContent.trim().length > 0) {
              return false;
            }
            event.preventDefault();
            const capturedNotePath = options.getNotePath();
            const from = selection.$from.before();
            const to = selection.$from.after();
            const node = nodeType.create({
              url: plain,
              title: getHostnameLabel(plain),
              description: null,
              favicon: null,
            });
            view.dispatch(state.tr.replaceWith(from, to, node));
            void fetchBookmarkMetadata(plain)
              .then((meta) => {
                if (
                  this.editor.isDestroyed ||
                  options.getNotePath() !== capturedNotePath
                ) {
                  return;
                }
                this.editor.state.doc.descendants((n, pos) => {
                  if (n.type.name === nodeType.name && n.attrs.url === plain) {
                    this.editor.view.dispatch(
                      this.editor.state.tr.setNodeMarkup(pos, undefined, {
                        url: meta.url || plain,
                        title: meta.title || getHostnameLabel(plain),
                        description: meta.description ?? null,
                        favicon: sanitizeRemoteImageSrc(meta.favicon),
                      }),
                    );
                    return false;
                  }
                  return true;
                });
              })
              .catch(() => {
                // Keep offline card on SSRF rejection or network failure.
              });
            return true;
          },
        },
      }),
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(BookmarkNodeView);
  },
});
