import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { TocHeading } from "../types";

export const HEADING_FOLD_PLUGIN_KEY = new PluginKey<HeadingFoldState>("headingFold");

export interface HeadingFoldState {
  collapsedIds: Set<string>;
  userTriggered: boolean;
}

export interface HeadingFoldOptions {
  onFoldChange?: (collapsedIds: string[]) => void;
  onHeadingsChange?: (headings: TocHeading[]) => void;
}

/**
 * Deterministic heading slug generator matching Rust `vault::parser::slugify_heading`.
 */
export function slugifyHeading(text: string): string {
  let slug = "";
  let prevDash = false;
  for (const ch of text.trim()) {
    if (/^[\p{L}\p{N}]$/u.test(ch)) {
      slug += ch.toLowerCase();
      prevDash = false;
    } else if (
      (/\s/.test(ch) || ch === "-" || ch === "_") &&
      !prevDash &&
      slug.length > 0
    ) {
      slug += "-";
      prevDash = true;
    }
  }
  const trimmed = slug.replace(/^-+|-+$/g, "");
  return trimmed.length > 0 ? trimmed : "heading";
}

export function extractHeadingsWithFold(
  doc: PMNode,
  collapsedIds: Set<string>,
): TocHeading[] {
  const headings: TocHeading[] = [];
  const slugCounts = new Map<string, number>();

  doc.forEach((node, offset) => {
    if (node.type.name !== "heading") {
      return;
    }
    const level = Math.min(
      6,
      Math.max(1, Number(node.attrs.level ?? 1)),
    ) as 1 | 2 | 3 | 4 | 5 | 6;
    const text = node.textContent.trim();
    const base = slugifyHeading(text);
    const count = slugCounts.get(base) ?? 0;
    const id = count === 0 ? base : `${base}-${count}`;
    slugCounts.set(base, count + 1);

    headings.push({
      id,
      level,
      text,
      pos: offset,
      collapsed: collapsedIds.has(id),
    });
  });

  return headings;
}

function buildFoldDecorations(
  doc: PMNode,
  collapsedIds: Set<string>,
  onToggleId: (id: string) => void,
): DecorationSet {
  const decorations: Decoration[] = [];
  const slugCounts = new Map<string, number>();
  let activeFoldLevel: number | null = null;

  doc.forEach((node, offset) => {
    const nodeEnd = offset + node.nodeSize;

    if (node.type.name === "heading") {
      const level = Math.min(
        6,
        Math.max(1, Number(node.attrs.level ?? 1)),
      ) as 1 | 2 | 3 | 4 | 5 | 6;
      const text = node.textContent.trim();
      const base = slugifyHeading(text);
      const count = slugCounts.get(base) ?? 0;
      const id = count === 0 ? base : `${base}-${count}`;
      slugCounts.set(base, count + 1);

      if (activeFoldLevel !== null && level <= activeFoldLevel) {
        activeFoldLevel = null;
      }

      if (activeFoldLevel !== null) {
        decorations.push(
          Decoration.node(offset, nodeEnd, {
            class: "mynotion-folded-hidden hidden",
            "data-folded-hidden": "true",
          }),
        );
        return;
      }

      const isFolded = collapsedIds.has(id);
      if (isFolded) {
        activeFoldLevel = level;
        decorations.push(
          Decoration.node(offset, nodeEnd, {
            class: "mynotion-heading-folded",
            "data-folded": "true",
          }),
        );
      }

      decorations.push(
        Decoration.widget(
          offset + 1,
          () => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "mynotion-heading-fold-toggle";
            btn.setAttribute(
              "aria-label",
              `Toggle fold ${text || `Heading ${level}`}`,
            );
            btn.setAttribute("aria-expanded", isFolded ? "false" : "true");
            btn.setAttribute("data-heading-id", id);
            btn.setAttribute("data-folded", isFolded ? "true" : "false");
            btn.contentEditable = "false";

            const svg = document.createElementNS(
              "http://www.w3.org/2000/svg",
              "svg",
            );
            svg.setAttribute("viewBox", "0 0 16 16");
            svg.setAttribute("width", "12");
            svg.setAttribute("height", "12");
            svg.setAttribute("aria-hidden", "true");
            svg.classList.add("mynotion-heading-fold-icon");
            if (!isFolded) {
              svg.style.transform = "rotate(90deg)";
            }

            const path = document.createElementNS(
              "http://www.w3.org/2000/svg",
              "path",
            );
            path.setAttribute("d", "M6 4l4 4-4 4");
            path.setAttribute("fill", "none");
            path.setAttribute("stroke", "currentColor");
            path.setAttribute("stroke-width", "1.6");
            path.setAttribute("stroke-linecap", "round");
            path.setAttribute("stroke-linejoin", "round");
            svg.appendChild(path);
            btn.appendChild(svg);

            btn.addEventListener("mousedown", (e) => {
              e.preventDefault();
              e.stopPropagation();
            });
            btn.addEventListener("click", (e) => {
              e.preventDefault();
              e.stopPropagation();
              onToggleId(id);
            });
            return btn;
          },
          {
            key: `fold-${id}-${isFolded ? "closed" : "open"}`,
            side: -1,
            ignoreSelection: true,
            stopEvent: () => true,
          },
        ),
      );
      return;
    }

    if (activeFoldLevel !== null) {
      decorations.push(
        Decoration.node(offset, nodeEnd, {
          class: "mynotion-folded-hidden hidden",
          "data-folded-hidden": "true",
        }),
      );
    }
  });

  return DecorationSet.create(doc, decorations);
}

export const HeadingFold = Extension.create<HeadingFoldOptions>({
  name: "headingFold",

  addOptions() {
    return {
      onFoldChange: undefined,
      onHeadingsChange: undefined,
    };
  },

  addProseMirrorPlugins() {
    const options = this.options;
    const editor = this.editor;

    return [
      new Plugin<HeadingFoldState>({
        key: HEADING_FOLD_PLUGIN_KEY,
        state: {
          init: () => ({
            collapsedIds: new Set<string>(),
            userTriggered: false,
          }),
          apply: (tr, prev) => {
            const meta = tr.getMeta(HEADING_FOLD_PLUGIN_KEY) as
              | { setIds?: string[]; toggleId?: string; unfoldIds?: string[] }
              | undefined;

            if (meta?.setIds !== undefined) {
              return {
                collapsedIds: new Set(meta.setIds),
                userTriggered: false,
              };
            }

            if (meta?.unfoldIds && meta.unfoldIds.length > 0) {
              let changed = false;
              const next = new Set(prev.collapsedIds);
              for (const id of meta.unfoldIds) {
                if (next.delete(id)) {
                  changed = true;
                }
              }
              if (changed) {
                return {
                  collapsedIds: next,
                  userTriggered: true,
                };
              }
            }

            if (meta?.toggleId) {
              const next = new Set(prev.collapsedIds);
              if (next.has(meta.toggleId)) {
                next.delete(meta.toggleId);
              } else {
                next.add(meta.toggleId);
              }
              return {
                collapsedIds: next,
                userTriggered: true,
              };
            }

            if (prev.userTriggered) {
              return {
                collapsedIds: prev.collapsedIds,
                userTriggered: false,
              };
            }
            return prev;
          },
        },
        view: (initialView) => {
          let viewDestroyed = false;
          queueMicrotask(() => {
            if (viewDestroyed || editor.isDestroyed) {
              return;
            }
            const initialState = HEADING_FOLD_PLUGIN_KEY.getState(
              initialView.state,
            );
            const initialIds = initialState?.collapsedIds ?? new Set<string>();
            options.onHeadingsChange?.(
              extractHeadingsWithFold(initialView.state.doc, initialIds),
            );
          });

          return {
            update: (view, prevState) => {
              const prevFold = HEADING_FOLD_PLUGIN_KEY.getState(prevState);
              const nextFold = HEADING_FOLD_PLUGIN_KEY.getState(view.state);
              if (!nextFold) {
                return;
              }
              const foldChanged =
                !prevFold || prevFold.collapsedIds !== nextFold.collapsedIds;
              const docChanged = !prevState.doc.eq(view.state.doc);

              if (foldChanged && nextFold.userTriggered) {
                options.onFoldChange?.(Array.from(nextFold.collapsedIds));
              }
              if (foldChanged || docChanged) {
                options.onHeadingsChange?.(
                  extractHeadingsWithFold(view.state.doc, nextFold.collapsedIds),
                );
              }
            },
            destroy: () => {
              viewDestroyed = true;
            },
          };
        },
        props: {
          decorations: (state) => {
            const pluginState = HEADING_FOLD_PLUGIN_KEY.getState(state);
            const collapsedIds = pluginState?.collapsedIds ?? new Set<string>();
            return buildFoldDecorations(state.doc, collapsedIds, (id) => {
              if (!editor.isDestroyed) {
                editor.view.dispatch(
                  editor.state.tr.setMeta(HEADING_FOLD_PLUGIN_KEY, {
                    toggleId: id,
                  }),
                );
              }
            });
          },
        },
      }),
    ];
  },
});
