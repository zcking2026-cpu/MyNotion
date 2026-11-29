import { InputRule, mergeAttributes, Node, type Range } from "@tiptap/core";
import { PluginKey } from "@tiptap/pm/state";
import Suggestion, { type SuggestionProps } from "@tiptap/suggestion";
import type { NoteSummary } from "../types";

export interface WikilinkCandidate {
  note: NoteSummary;
  insertTarget: string;
  displayLabel: string;
  subtitle: string;
}

export interface WikilinkSuggestionState {
  active: boolean;
  query: string;
  range: Range;
  items: WikilinkCandidate[];
  clientRect: (() => DOMRect | null) | null;
  selectItem: (item: WikilinkCandidate) => void;
}

export const WIKILINK_SUGGESTION_KEY = new PluginKey("wikilinkSuggestion");

function stripMdExt(relPath: string): string {
  const norm = relPath.replace(/\\/g, "/");
  return norm.toLowerCase().endsWith(".md") ? norm.slice(0, -3) : norm;
}

export function splitWikilinkTarget(rawTarget: string): {
  notePart: string;
  section: string | null;
} {
  const trimmed = rawTarget.trim();
  const hashIdx = trimmed.indexOf("#");
  if (hashIdx === -1) {
    return { notePart: trimmed, section: null };
  }
  const notePart = trimmed.slice(0, hashIdx).trim();
  const sec = trimmed.slice(hashIdx + 1).trim();
  return {
    notePart,
    section: sec.length > 0 ? sec : null,
  };
}

export function getNoteStem(relPath: string): string {
  const noExt = stripMdExt(relPath);
  const idx = noExt.lastIndexOf("/");
  return idx === -1 ? noExt : noExt.slice(idx + 1);
}

export function resolveWikilinkNote(
  target: string,
  catalog: NoteSummary[],
): NoteSummary | null {
  const { notePart } = splitWikilinkTarget(target);
  const clean = stripMdExt(notePart);
  if (!clean) {
    return null;
  }
  const lower = clean.toLowerCase();

  // 1. Exact relative path match (without .md)
  const byPath = catalog.find(
    (n) => stripMdExt(n.relPath).toLowerCase() === lower,
  );
  if (byPath) {
    return byPath;
  }

  // 2. Stem match (if target has no slash)
  if (!lower.includes("/")) {
    const byStem = catalog.find(
      (n) => (n.fileStem ?? getNoteStem(n.relPath)).toLowerCase() === lower,
    );
    if (byStem) {
      return byStem;
    }
  }

  // 3. Frontmatter title match
  const byTitle = catalog.find((n) => n.title.trim().toLowerCase() === lower);
  return byTitle ?? null;
}

export function buildWikilinkCandidates(
  catalog: NoteSummary[],
  query: string,
): WikilinkCandidate[] {
  const stemCounts = new Map<string, number>();
  for (const note of catalog) {
    const stem = (note.fileStem ?? getNoteStem(note.relPath)).toLowerCase();
    stemCounts.set(stem, (stemCounts.get(stem) ?? 0) + 1);
  }

  const needle = query.trim().toLowerCase();
  const matches = catalog.filter((note) => {
    if (!needle) {
      return true;
    }
    const stem = (note.fileStem ?? getNoteStem(note.relPath)).toLowerCase();
    const pathNoExt = stripMdExt(note.relPath).toLowerCase();
    return (
      note.title.toLowerCase().includes(needle) ||
      stem.includes(needle) ||
      pathNoExt.includes(needle)
    );
  });

  return matches.slice(0, 12).map((note) => {
    const stem = note.fileStem ?? getNoteStem(note.relPath);
    const hasCollision = (stemCounts.get(stem.toLowerCase()) ?? 0) > 1;
    const insertTarget = hasCollision ? stripMdExt(note.relPath) : stem;
    return {
      note,
      insertTarget,
      displayLabel: note.title || stem,
      subtitle: note.relPath,
    };
  });
}

export interface WikilinkOptions {
  getNotesCatalog: () => NoteSummary[];
  onOpenWikilink: (target: string) => void;
  onSuggestionStateChange?: (state: WikilinkSuggestionState | null) => void;
  onSuggestionKeyDown?: (event: KeyboardEvent) => boolean;
}

export interface WikilinkStorage {
  refreshListeners: Set<() => void>;
  refreshAll: () => void;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    wikilink: {
      insertWikilink: (attrs: { target: string; alias?: string | null }) => ReturnType;
    };
  }
}

export const WikilinkNode = Node.create<WikilinkOptions, WikilinkStorage>({
  name: "wikilink",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,

  addOptions() {
    return {
      getNotesCatalog: () => [],
      onOpenWikilink: () => {},
      onSuggestionStateChange: undefined,
      onSuggestionKeyDown: undefined,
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
      target: {
        default: "",
        parseHTML: (element) => element.getAttribute("data-target") ?? "",
        renderHTML: (attributes) => ({
          "data-target": String(attributes.target ?? ""),
        }),
      },
      alias: {
        default: null,
        parseHTML: (element) => element.getAttribute("data-alias") || null,
        renderHTML: (attributes) =>
          attributes.alias
            ? { "data-alias": String(attributes.alias) }
            : {},
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-type="wikilink"]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    const target = String(node.attrs.target ?? "");
    const alias =
      typeof node.attrs.alias === "string" && node.attrs.alias.length > 0
        ? node.attrs.alias
        : null;
    return [
      "span",
      mergeAttributes(HTMLAttributes, { "data-type": "wikilink" }),
      alias ?? target,
    ];
  },

  renderText({ node }) {
    const target = String(node.attrs.target ?? "");
    const alias = node.attrs.alias;
    return alias ? `[[${target}|${String(alias)}]]` : `[[${target}]]`;
  },

  addCommands() {
    return {
      insertWikilink:
        ({ target, alias = null }) =>
        ({ commands }) =>
          commands.insertContent([
            {
              type: this.name,
              attrs: { target, alias },
            },
            { type: "text", text: " " },
          ]),
    };
  },

  addInputRules() {
    return [
      new InputRule({
        find: /\[\[([^[\]|\n]+?)(?:\|([^[\]\n]+?))?\]\]$/,
        handler: ({ state, range, match }) => {
          const target = match[1]?.trim();
          if (!target) {
            return null;
          }
          const alias = match[2]?.trim() || null;
          const node = this.type.create({ target, alias });
          state.tr.replaceWith(range.from, range.to, node);
        },
      }),
    ];
  },

  addNodeView() {
    const storage = this.storage;

    return ({ node: initialNode }) => {
      let currentNode = initialNode;

      const dom = document.createElement("span");
      dom.className = "mynotion-wikilink";
      dom.setAttribute("data-type", "wikilink");
      dom.setAttribute("role", "link");
      dom.tabIndex = 0;
      dom.contentEditable = "false";

      const renderContent = (node: typeof initialNode): void => {
        const target = String(node.attrs.target ?? "");
        const alias =
          typeof node.attrs.alias === "string" && node.attrs.alias.trim().length > 0
            ? node.attrs.alias.trim()
            : null;
        const catalog = this.options.getNotesCatalog();
        const { section } = splitWikilinkTarget(target);
        const matched = resolveWikilinkNote(target, catalog);
        const resolvedBase = matched
          ? section
            ? `${matched.title}#${section}`
            : matched.title
          : target;
        const label = alias ?? resolvedBase;

        dom.setAttribute("data-target", target);
        if (alias) {
          dom.setAttribute("data-alias", alias);
        } else {
          dom.removeAttribute("data-alias");
        }
        dom.dataset.resolved = matched ? "true" : "false";
        dom.textContent = label;
        dom.title = matched
          ? `Open note: ${matched.relPath}${section ? `#${section}` : ""}`
          : `Open or create: ${target}`;
      };

      const refreshListener = (): void => {
        renderContent(currentNode);
      };
      storage.refreshListeners.add(refreshListener);

      const triggerOpen = (e: Event): void => {
        e.preventDefault();
        e.stopPropagation();
        const target = String(currentNode.attrs.target ?? "").trim();
        if (target) {
          this.options.onOpenWikilink(target);
        }
      };

      dom.addEventListener("mousedown", (e) => {
        e.preventDefault();
      });
      dom.addEventListener("click", triggerOpen);
      dom.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          triggerOpen(e);
        }
      });

      renderContent(currentNode);

      return {
        dom,
        stopEvent: (event) =>
          event.type === "click" || event.type === "mousedown",
        ignoreMutation: () => true,
        update: (updatedNode) => {
          if (updatedNode.type !== currentNode.type) {
            return false;
          }
          currentNode = updatedNode;
          renderContent(updatedNode);
          return true;
        },
        destroy: () => {
          storage.refreshListeners.delete(refreshListener);
        },
      };
    };
  },

  addProseMirrorPlugins() {
    const nodeType = this.type;
    const options = this.options;

    const emitSuggestion = (
      props: SuggestionProps<WikilinkCandidate, WikilinkCandidate>,
      active: boolean,
    ): void => {
      if (!active) {
        options.onSuggestionStateChange?.(null);
        return;
      }
      const catalog = options.getNotesCatalog();
      const items =
        props.items.length > 0
          ? props.items
          : buildWikilinkCandidates(catalog, props.query);
      options.onSuggestionStateChange?.({
        active: true,
        query: props.query,
        range: props.range,
        items,
        clientRect: props.clientRect ?? null,
        selectItem: (item) => props.command(item),
      });
    };

    return [
      Suggestion<WikilinkCandidate, WikilinkCandidate>({
        pluginKey: WIKILINK_SUGGESTION_KEY,
        editor: this.editor,
        char: "[[",
        allowedPrefixes: null,
        allowSpaces: true,
        findSuggestionMatch: ({ $position }) => {
          const nodeBefore = $position.nodeBefore;
          if (!nodeBefore?.isText || !nodeBefore.text) {
            return null;
          }
          const text = nodeBefore.text;
          const match = text.match(/\[\[([^[\]\n]*)$/);
          if (!match || match.index === undefined) {
            return null;
          }
          const textFrom = $position.pos - text.length;
          const from = textFrom + match.index;
          const to = $position.pos;
          return {
            range: { from, to },
            query: match[1] ?? "",
            text: match[0],
          };
        },
        items: ({ query }) =>
          buildWikilinkCandidates(options.getNotesCatalog(), query),
        command: ({ editor, range, props: item }) => {
          editor
            .chain()
            .focus()
            .deleteRange(range)
            .insertContent([
              {
                type: nodeType.name,
                attrs: { target: item.insertTarget, alias: null },
              },
              { type: "text", text: " " },
            ])
            .run();
        },
        render: () => ({
          onStart: (props) => emitSuggestion(props, true),
          onUpdate: (props) => emitSuggestion(props, true),
          onExit: (props) => emitSuggestion(props, false),
          onKeyDown: ({ event }) =>
            options.onSuggestionKeyDown?.(event) ?? false,
        }),
      }),
    ];
  },
});
