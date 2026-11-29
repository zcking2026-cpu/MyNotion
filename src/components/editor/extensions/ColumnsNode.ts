import { mergeAttributes, Node } from "@tiptap/core";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    columns: {
      insertColumns: (count?: 2 | 3) => ReturnType;
    };
  }
}

export const ColumnNode = Node.create({
  name: "column",
  content: "block+",
  isolating: true,
  defining: true,

  parseHTML() {
    return [{ tag: 'div[data-type="column"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, {
        "data-type": "column",
        class: "mynotion-column",
      }),
      0,
    ];
  },
});

export const ColumnsNode = Node.create({
  name: "columns",
  group: "block",
  content: "column+",
  isolating: true,
  defining: true,

  parseHTML() {
    return [{ tag: 'div[data-type="columns"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, { "data-type": "columns" }),
      0,
    ];
  },

  addCommands() {
    return {
      insertColumns:
        (count = 2) =>
        ({ commands }) => {
          const clamped = count === 3 ? 3 : 2;
          return commands.insertContent({
            type: this.name,
            content: Array.from({ length: clamped }, () => ({
              type: "column",
              content: [{ type: "paragraph" }],
            })),
          });
        },
    };
  },

  addNodeView() {
    return ({ node: initialNode, getPos, editor }) => {
      let currentNode = initialNode;

      const dom = document.createElement("div");
      dom.className = "mynotion-columns group";
      dom.setAttribute("data-type", "columns");

      const toolbar = document.createElement("div");
      toolbar.className = "mynotion-columns-toolbar";
      toolbar.contentEditable = "false";

      const addColBtn = document.createElement("button");
      addColBtn.type = "button";
      addColBtn.className = "mynotion-columns-btn";
      addColBtn.textContent = "+ Column";
      addColBtn.setAttribute("aria-label", "Add column");

      const removeColBtn = document.createElement("button");
      removeColBtn.type = "button";
      removeColBtn.className = "mynotion-columns-btn";
      removeColBtn.textContent = "- Column";
      removeColBtn.setAttribute("aria-label", "Remove column");

      toolbar.append(addColBtn, removeColBtn);

      const contentDOM = document.createElement("div");
      contentDOM.className = "mynotion-columns-grid";

      dom.append(toolbar, contentDOM);

      const syncLayout = (node: typeof initialNode): void => {
        const count = Math.max(1, node.childCount);
        contentDOM.style.gridTemplateColumns = `repeat(${count}, minmax(0, 1fr))`;
        addColBtn.disabled = count >= 3 || !editor.isEditable;
        removeColBtn.disabled = count <= 1 || !editor.isEditable;
      };

      addColBtn.addEventListener("mousedown", (e) => e.preventDefault());
      addColBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (typeof getPos !== "function" || !editor.isEditable) {
          return;
        }
        const pos = getPos();
        if (typeof pos !== "number") {
          return;
        }
        const target = editor.state.doc.nodeAt(pos);
        if (!target || target.childCount >= 3) {
          return;
        }
        const columnType = editor.state.schema.nodes.column;
        const paragraphType = editor.state.schema.nodes.paragraph;
        if (!columnType || !paragraphType) {
          return;
        }
        const newCol = columnType.create(null, paragraphType.create());
        const insertPos = pos + target.nodeSize - 1;
        editor.view.dispatch(editor.state.tr.insert(insertPos, newCol));
      });

      removeColBtn.addEventListener("mousedown", (e) => e.preventDefault());
      removeColBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (typeof getPos !== "function" || !editor.isEditable) {
          return;
        }
        const pos = getPos();
        if (typeof pos !== "number") {
          return;
        }
        const target = editor.state.doc.nodeAt(pos);
        if (!target || target.childCount <= 1) {
          return;
        }
        const lastChild = target.lastChild;
        if (!lastChild) {
          return;
        }
        const from = pos + target.nodeSize - 1 - lastChild.nodeSize;
        const to = pos + target.nodeSize - 1;
        editor.view.dispatch(editor.state.tr.delete(from, to));
      });

      syncLayout(currentNode);

      return {
        dom,
        contentDOM,
        stopEvent: (event) => {
          const target = event.target as globalThis.Node | null;
          return Boolean(target && toolbar.contains(target));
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
          syncLayout(updatedNode);
          return true;
        },
      };
    };
  },
});
