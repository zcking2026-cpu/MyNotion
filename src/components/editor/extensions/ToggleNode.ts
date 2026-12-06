import { mergeAttributes, Node } from "@tiptap/core";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    toggle: {
      setToggle: (attrs?: { summary?: string }) => ReturnType;
    };
  }
}

export const ToggleNode = Node.create({
  name: "toggle",
  group: "block",
  content: "block+",
  defining: true,

  addAttributes() {
    return {
      summary: {
        default: "Toggle",
        parseHTML: (element) => {
          const attr = element.getAttribute("data-summary");
          if (attr !== null) {
            return attr;
          }
          const summaryEl = element.querySelector("summary");
          return summaryEl?.textContent ?? "Toggle";
        },
        renderHTML: (attributes) => ({
          "data-summary": String(attributes.summary ?? "Toggle"),
        }),
      },
    };
  },

  parseHTML() {
    return [
      { tag: 'details[data-type="toggle"]' },
      {
        tag: "details",
        contentElement: (element) => {
          const div = element.querySelector<HTMLElement>(":scope > div");
          return div ?? element;
        },
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      "details",
      mergeAttributes(HTMLAttributes, { "data-type": "toggle" }),
      ["summary", {}, String(node.attrs.summary ?? "Toggle")],
      ["div", 0],
    ];
  },

  addCommands() {
    return {
      setToggle:
        (attrs) =>
        ({ commands }) =>
          commands.insertContent({
            type: this.name,
            attrs: { summary: attrs?.summary ?? "Toggle" },
            content: [{ type: "paragraph" }],
          }),
    };
  },

  addNodeView() {
    return ({ node: initialNode, getPos, editor }) => {
      let currentNode = initialNode;
      let isOpen = true;

      const dom = document.createElement("div");
      dom.className = "mynotion-toggle";
      dom.setAttribute("data-type", "toggle");
      dom.setAttribute("data-open", "true");

      const header = document.createElement("div");
      header.className = "mynotion-toggle-header";
      header.contentEditable = "false";

      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = "mynotion-toggle-btn";
      toggleBtn.setAttribute("aria-label", "Toggle details");
      toggleBtn.setAttribute("aria-expanded", "true");

      const chevronSvg = document.createElementNS(
        "http://www.w3.org/2000/svg",
        "svg",
      );
      chevronSvg.setAttribute("viewBox", "0 0 16 16");
      chevronSvg.setAttribute("width", "12");
      chevronSvg.setAttribute("height", "12");
      chevronSvg.setAttribute("aria-hidden", "true");
      chevronSvg.classList.add("mynotion-toggle-chevron");

      const chevronPath = document.createElementNS(
        "http://www.w3.org/2000/svg",
        "path",
      );
      chevronPath.setAttribute("d", "M6 4l4 4-4 4");
      chevronPath.setAttribute("fill", "none");
      chevronPath.setAttribute("stroke", "currentColor");
      chevronPath.setAttribute("stroke-width", "1.6");
      chevronPath.setAttribute("stroke-linecap", "round");
      chevronPath.setAttribute("stroke-linejoin", "round");
      chevronSvg.appendChild(chevronPath);
      toggleBtn.appendChild(chevronSvg);

      const summaryInput = document.createElement("input");
      summaryInput.type = "text";
      summaryInput.className = "mynotion-toggle-summary";
      summaryInput.setAttribute("aria-label", "Toggle summary");
      summaryInput.placeholder = "Toggle title...";

      header.append(toggleBtn, summaryInput);

      const contentDOM = document.createElement("div");
      contentDOM.className = "mynotion-toggle-content";

      dom.append(header, contentDOM);

      const applyOpenState = (): void => {
        dom.setAttribute("data-open", isOpen ? "true" : "false");
        toggleBtn.setAttribute("aria-expanded", isOpen ? "true" : "false");
        contentDOM.classList.toggle("hidden", !isOpen);
      };

      const syncSummary = (node: typeof initialNode): void => {
        summaryInput.readOnly = !editor.isEditable;
        const summary =
          typeof node.attrs.summary === "string" ? node.attrs.summary : "";
        if (document.activeElement !== summaryInput && summaryInput.value !== summary) {
          summaryInput.value = summary;
        }
      };

      toggleBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
      });
      toggleBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        isOpen = !isOpen;
        applyOpenState();
      });

      summaryInput.addEventListener("input", () => {
        if (typeof getPos !== "function" || !editor.isEditable) {
          return;
        }
        const pos = getPos();
        if (typeof pos !== "number") {
          return;
        }
        const target = editor.state.doc.nodeAt(pos);
        if (!target) {
          return;
        }
        const tr = editor.state.tr.setNodeMarkup(pos, undefined, {
          ...target.attrs,
          summary: summaryInput.value,
        });
        editor.view.dispatch(tr);
      });

      applyOpenState();
      syncSummary(currentNode);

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
          syncSummary(updatedNode);
          return true;
        },
      };
    };
  },
});
