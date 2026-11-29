import { mergeAttributes, Node, wrappingInputRule } from "@tiptap/core";
import type { CalloutVariant } from "../../../lib/markdown/types";

const CALLOUT_VARIANTS: CalloutVariant[] = [
  "info",
  "tip",
  "warning",
  "danger",
  "note",
];

const VARIANT_META: Record<
  CalloutVariant,
  { label: string; icon: string }
> = {
  info: { label: "Info", icon: "ℹ️" },
  tip: { label: "Tip", icon: "💡" },
  warning: { label: "Warning", icon: "⚠️" },
  danger: { label: "Danger", icon: "🚨" },
  note: { label: "Note", icon: "📝" },
};

function normalizeVariant(val: unknown): CalloutVariant {
  if (typeof val === "string") {
    const lower = val.toLowerCase() as CalloutVariant;
    if (CALLOUT_VARIANTS.includes(lower)) {
      return lower;
    }
  }
  return "info";
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    callout: {
      setCallout: (attrs?: { variant?: CalloutVariant; title?: string | null }) => ReturnType;
      toggleCallout: (attrs?: { variant?: CalloutVariant; title?: string | null }) => ReturnType;
    };
  }
}

export const CalloutNode = Node.create({
  name: "callout",
  group: "block",
  content: "block+",
  defining: true,

  addAttributes() {
    return {
      variant: {
        default: "info" as CalloutVariant,
        parseHTML: (element) =>
          normalizeVariant(element.getAttribute("data-variant")),
        renderHTML: (attributes) => ({
          "data-variant": normalizeVariant(attributes.variant),
        }),
      },
      title: {
        default: null as string | null,
        parseHTML: (element) => element.getAttribute("data-title") || null,
        renderHTML: (attributes) =>
          attributes.title ? { "data-title": String(attributes.title) } : {},
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="callout"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, { "data-type": "callout" }),
      0,
    ];
  },

  addCommands() {
    return {
      setCallout:
        (attrs) =>
        ({ commands }) =>
          commands.wrapIn(this.name, {
            variant: normalizeVariant(attrs?.variant),
            title: attrs?.title ?? null,
          }),
      toggleCallout:
        (attrs) =>
        ({ commands }) =>
          commands.toggleWrap(this.name, {
            variant: normalizeVariant(attrs?.variant),
            title: attrs?.title ?? null,
          }),
    };
  },

  addInputRules() {
    return [
      wrappingInputRule({
        find: /^>\s*\[!(info|tip|warning|danger|note)\]\s$/i,
        type: this.type,
        getAttributes: (match) => ({
          variant: normalizeVariant(match[1]),
          title: null,
        }),
      }),
    ];
  },

  addKeyboardShortcuts() {
    return {
      "Mod-Enter": () => {
        if (!this.editor.isActive(this.name)) {
          return false;
        }
        return this.editor.commands.exitCode();
      },
    };
  },

  addNodeView() {
    return ({ node: initialNode, getPos, editor }) => {
      let currentNode = initialNode;

      const dom = document.createElement("div");
      dom.className = "mynotion-callout";
      dom.setAttribute("data-type", "callout");

      const header = document.createElement("div");
      header.className = "mynotion-callout-header";
      header.contentEditable = "false";

      const iconSpan = document.createElement("span");
      iconSpan.className = "mynotion-callout-icon";
      iconSpan.setAttribute("aria-hidden", "true");

      const variantSelect = document.createElement("select");
      variantSelect.className = "mynotion-callout-select";
      variantSelect.setAttribute("aria-label", "Callout type");
      for (const v of CALLOUT_VARIANTS) {
        const opt = document.createElement("option");
        opt.value = v;
        opt.textContent = `${VARIANT_META[v].icon} ${VARIANT_META[v].label}`;
        variantSelect.appendChild(opt);
      }

      const titleInput = document.createElement("input");
      titleInput.type = "text";
      titleInput.className = "mynotion-callout-title";
      titleInput.setAttribute("aria-label", "Callout title");
      titleInput.placeholder = "Callout title...";

      header.append(iconSpan, variantSelect, titleInput);

      const contentDOM = document.createElement("div");
      contentDOM.className = "mynotion-callout-content";

      dom.append(header, contentDOM);

      const syncUi = (node: typeof initialNode): void => {
        const variant = normalizeVariant(node.attrs.variant);
        const title = typeof node.attrs.title === "string" ? node.attrs.title : "";
        dom.setAttribute("data-variant", variant);
        iconSpan.textContent = VARIANT_META[variant].icon;
        if (variantSelect.value !== variant) {
          variantSelect.value = variant;
        }
        if (document.activeElement !== titleInput && titleInput.value !== title) {
          titleInput.value = title;
        }
      };

      const updateNodeAttrs = (patch: { variant?: CalloutVariant; title?: string | null }): void => {
        if (typeof getPos !== "function" || !editor.isEditable) {
          return;
        }
        const pos = getPos();
        if (typeof pos !== "number") {
          return;
        }
        const { state, view } = editor;
        const target = state.doc.nodeAt(pos);
        if (!target) {
          return;
        }
        const tr = state.tr.setNodeMarkup(pos, undefined, {
          ...target.attrs,
          ...patch,
        });
        view.dispatch(tr);
      };

      variantSelect.addEventListener("change", () => {
        updateNodeAttrs({ variant: normalizeVariant(variantSelect.value) });
      });

      titleInput.addEventListener("input", () => {
        const val = titleInput.value;
        updateNodeAttrs({ title: val.length > 0 ? val : null });
      });

      syncUi(currentNode);

      return {
        dom,
        contentDOM,
        stopEvent: (event) => {
          const target = event.target as globalThis.Node | null;
          return Boolean(target && header.contains(target));
        },
        ignoreMutation: (mutation) => {
          if (mutation.type === "selection") {
            return false;
          }
          return !contentDOM.contains(mutation.target);
        },
        update: (updatedNode) => {
          if (updatedNode.type !== currentNode.type) {
            return false;
          }
          currentNode = updatedNode;
          syncUi(updatedNode);
          return true;
        },
      };
    };
  },
});
