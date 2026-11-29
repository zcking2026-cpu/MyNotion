import { mergeAttributes, Node } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from "@tiptap/react";
import { Code, Pencil } from "lucide-react";
import { useState } from "react";

function RawBlockNodeView({ node, updateAttributes, editor }: ReactNodeViewProps) {
  const raw = String(node.attrs.raw ?? "");
  const [editing, setEditing] = useState(false);

  return (
    <NodeViewWrapper
      className="mynotion-raw-block my-2.5 overflow-hidden rounded-[10px] border border-[var(--mn-border)] bg-[var(--mn-elevated)]"
      data-type="raw-block"
    >
      <div
        className="flex items-center justify-between border-b border-[var(--mn-border)] px-3.5 py-1.5 text-[11px] text-[var(--mn-muted)]"
        contentEditable={false}
      >
        <span className="inline-flex items-center gap-1.5 font-medium text-[var(--mn-text-secondary)]">
          <Code className="h-3 w-3" />
          Preserved Raw Block
        </span>
        {editor.isEditable && (
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            onClick={() => setEditing((prev) => !prev)}
          >
            <Pencil className="h-3 w-3" />
            {editing ? "Done" : "Edit"}
          </button>
        )}
      </div>

      <div className="p-3" contentEditable={false}>
        {editing ? (
          <textarea
            aria-label="Edit raw block"
            className="min-h-[72px] w-full rounded-lg border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] p-2.5 font-mono text-xs text-[var(--mn-text)] focus:border-[var(--mn-accent)] focus:outline-none"
            value={raw}
            onChange={(e) => updateAttributes({ raw: e.target.value })}
          />
        ) : (
          <pre className="m-0 overflow-x-auto whitespace-pre-wrap font-mono text-xs text-[var(--mn-text-secondary)]">
            {raw}
          </pre>
        )}
      </div>
    </NodeViewWrapper>
  );
}

export const RawBlockNode = Node.create({
  name: "rawBlock",
  group: "block",
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      raw: {
        default: "",
        parseHTML: (element) =>
          element.getAttribute("data-raw") ?? element.textContent ?? "",
        renderHTML: (attributes) => ({
          "data-raw": String(attributes.raw ?? ""),
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="raw-block"]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, { "data-type": "raw-block" }),
      ["pre", {}, String(node.attrs.raw ?? "")],
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(RawBlockNodeView);
  },
});
