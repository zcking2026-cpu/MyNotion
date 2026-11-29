import { mergeAttributes, Node, nodeInputRule } from "@tiptap/core";
import katex from "katex";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    mathInline: {
      insertMathInline: (latex?: string) => ReturnType;
    };
    mathBlock: {
      insertMathBlock: (latex?: string) => ReturnType;
    };
  }
}

function renderKatexHtml(latex: string, displayMode: boolean): string {
  const source = latex.trim().length > 0 ? latex : displayMode ? "\\sum_{i=1}^n x_i" : "x";
  return katex.renderToString(source, {
    displayMode,
    throwOnError: false,
    strict: false,
  });
}

export const MathInlineNode = Node.create({
  name: "mathInline",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      latex: {
        default: "",
        parseHTML: (element) => element.getAttribute("data-latex") ?? "",
        renderHTML: (attributes) => ({
          "data-latex": String(attributes.latex ?? ""),
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-type="math-inline"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, { "data-type": "math-inline" }),
    ];
  },

  addCommands() {
    return {
      insertMathInline:
        (latex = "E = mc^2") =>
        ({ commands }) =>
          commands.insertContent({
            type: this.name,
            attrs: { latex },
          }),
    };
  },

  addInputRules() {
    return [
      nodeInputRule({
        find: /\$([^$\s][^$]*)\$$/,
        type: this.type,
        getAttributes: (match) => ({
          latex: (match[1] ?? "").trim(),
        }),
      }),
    ];
  },

  addNodeView() {
    return ({ node: initialNode, getPos, editor }) => {
      let currentNode = initialNode;
      let isEditing = false;

      const dom = document.createElement("span");
      dom.className = "mynotion-math-inline";
      dom.setAttribute("data-type", "math-inline");
      dom.contentEditable = "false";

      const previewEl = document.createElement("span");
      previewEl.className = "mynotion-math-inline-preview";
      previewEl.setAttribute("role", "button");
      previewEl.tabIndex = 0;

      const editorPopover = document.createElement("span");
      editorPopover.className = "mynotion-math-inline-editor hidden";

      const input = document.createElement("input");
      input.type = "text";
      input.className = "mynotion-math-inline-input";
      input.setAttribute("aria-label", "Edit inline LaTeX");
      input.placeholder = "LaTeX...";

      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "mynotion-math-save-btn";
      saveBtn.textContent = "✓";
      saveBtn.setAttribute("aria-label", "Save LaTeX");

      editorPopover.append(input, saveBtn);
      dom.append(previewEl, editorPopover);

      const renderPreview = (latex: string): void => {
        previewEl.innerHTML = renderKatexHtml(latex, false);
        if (!latex.trim()) {
          previewEl.classList.add("is-placeholder");
        } else {
          previewEl.classList.remove("is-placeholder");
        }
      };

      const commitLatex = (nextLatex: string): void => {
        if (typeof getPos === "function" && editor.isEditable) {
          const pos = getPos();
          if (typeof pos === "number") {
            const target = editor.state.doc.nodeAt(pos);
            if (target) {
              editor.view.dispatch(
                editor.state.tr.setNodeMarkup(pos, undefined, {
                  ...target.attrs,
                  latex: nextLatex,
                }),
              );
            }
          }
        }
        isEditing = false;
        editorPopover.classList.add("hidden");
        previewEl.classList.remove("hidden");
      };

      const openEditor = (): void => {
        if (!editor.isEditable) {
          return;
        }
        isEditing = true;
        input.value = String(currentNode.attrs.latex ?? "");
        previewEl.classList.add("hidden");
        editorPopover.classList.remove("hidden");
        requestAnimationFrame(() => {
          input.focus();
          input.select();
        });
      };

      previewEl.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        openEditor();
      });

      previewEl.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openEditor();
        }
      });

      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commitLatex(input.value);
        } else if (e.key === "Escape") {
          e.preventDefault();
          isEditing = false;
          editorPopover.classList.add("hidden");
          previewEl.classList.remove("hidden");
        }
      });

      saveBtn.addEventListener("mousedown", (e) => e.preventDefault());
      saveBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        commitLatex(input.value);
      });

      renderPreview(String(currentNode.attrs.latex ?? ""));

      return {
        dom,
        stopEvent: () => isEditing,
        ignoreMutation: () => true,
        update: (updatedNode) => {
          if (updatedNode.type !== currentNode.type) {
            return false;
          }
          currentNode = updatedNode;
          renderPreview(String(updatedNode.attrs.latex ?? ""));
          return true;
        },
      };
    };
  },
});

export const MathBlockNode = Node.create({
  name: "mathBlock",
  group: "block",
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      latex: {
        default: "",
        parseHTML: (element) => element.getAttribute("data-latex") ?? "",
        renderHTML: (attributes) => ({
          "data-latex": String(attributes.latex ?? ""),
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="math-block"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, { "data-type": "math-block" }),
    ];
  },

  addCommands() {
    return {
      insertMathBlock:
        (latex = "\\sum_{i=1}^{n} x_i") =>
        ({ commands }) =>
          commands.insertContent({
            type: this.name,
            attrs: { latex },
          }),
    };
  },

  addInputRules() {
    return [
      nodeInputRule({
        find: /^\$\$\s$/,
        type: this.type,
        getAttributes: () => ({ latex: "" }),
      }),
    ];
  },

  addNodeView() {
    return ({ node: initialNode, getPos, editor }) => {
      let currentNode = initialNode;
      let isEditing = false;

      const dom = document.createElement("div");
      dom.className = "mynotion-math-block";
      dom.setAttribute("data-type", "math-block");
      dom.contentEditable = "false";

      const previewEl = document.createElement("div");
      previewEl.className = "mynotion-math-block-preview";
      previewEl.setAttribute("role", "button");
      previewEl.tabIndex = 0;

      const editorPanel = document.createElement("div");
      editorPanel.className = "mynotion-math-block-editor hidden";

      const textarea = document.createElement("textarea");
      textarea.className = "mynotion-math-block-textarea";
      textarea.rows = 3;
      textarea.setAttribute("aria-label", "Edit block LaTeX");
      textarea.placeholder = "Enter LaTeX equation...";

      const footer = document.createElement("div");
      footer.className = "mynotion-math-block-footer";

      const doneBtn = document.createElement("button");
      doneBtn.type = "button";
      doneBtn.className = "mynotion-math-done-btn";
      doneBtn.textContent = "Done";

      footer.appendChild(doneBtn);
      editorPanel.append(textarea, footer);
      dom.append(previewEl, editorPanel);

      const renderPreview = (latex: string): void => {
        previewEl.innerHTML = renderKatexHtml(latex, true);
      };

      const updateLatexAttr = (nextLatex: string): void => {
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
        editor.view.dispatch(
          editor.state.tr.setNodeMarkup(pos, undefined, {
            ...target.attrs,
            latex: nextLatex,
          }),
        );
      };

      const toggleEdit = (open: boolean): void => {
        if (open && !editor.isEditable) {
          return;
        }
        isEditing = open;
        if (open) {
          textarea.value = String(currentNode.attrs.latex ?? "");
          editorPanel.classList.remove("hidden");
          requestAnimationFrame(() => textarea.focus());
        } else {
          editorPanel.classList.add("hidden");
        }
      };

      previewEl.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleEdit(!isEditing);
      });

      textarea.addEventListener("input", () => {
        renderPreview(textarea.value);
        updateLatexAttr(textarea.value);
      });

      textarea.addEventListener("keydown", (e) => {
        if (e.key === "Escape" || (e.key === "Enter" && (e.ctrlKey || e.metaKey))) {
          e.preventDefault();
          toggleEdit(false);
        }
      });

      doneBtn.addEventListener("mousedown", (e) => e.preventDefault());
      doneBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleEdit(false);
      });

      renderPreview(String(currentNode.attrs.latex ?? ""));

      return {
        dom,
        stopEvent: (event) => {
          const target = event.target as globalThis.Node | null;
          return Boolean(target && editorPanel.contains(target));
        },
        ignoreMutation: () => true,
        update: (updatedNode) => {
          if (updatedNode.type !== currentNode.type) {
            return false;
          }
          currentNode = updatedNode;
          const latex = String(updatedNode.attrs.latex ?? "");
          renderPreview(latex);
          if (document.activeElement !== textarea && textarea.value !== latex) {
            textarea.value = latex;
          }
          return true;
        },
      };
    };
  },
});
