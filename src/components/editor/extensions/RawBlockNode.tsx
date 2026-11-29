import { mergeAttributes, Node } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from "@tiptap/react";
import { Code, Pencil } from "lucide-react";
import { useState } from "react";

function RawBlockNodeView({ node, updateAttributes, editor }: ReactNodeViewProps) {
  const raw = String(node.attrs.raw ?? "");
  const [editing, setEditing] = useState(false);

  return (
    <NodeViewWrapper
      className="mynotion-raw-block my-2 rounded-lg border border-stone-200 bg-stone-50"
      data-type="raw-block"
    >
      <div
        className="flex items-center justify-between border-b border-stone-200 px-3 py-1 text-[11px] text-stone-500"
        contentEditable={false}
      >
        <span className="inline-flex items-center gap-1 font-medium text-stone-600">
          <Code className="h-3 w-3" />
          Preserved Raw Block
        </span>
        {editor.isEditable && (
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-stone-200/70 hover:text-stone-800"
            onClick={() => setEditing((prev) => !prev)}
          >
            <Pencil className="h-3 w-3" />
            {editing ? "Done" : "Edit"}
          </button>
        )}
      </div>

      <div className="p-2.5" contentEditable={false}>
        {editing ? (
          <textarea
            aria-label="Edit raw block"
            className="min-h-[72px] w-full rounded border border-stone-200 bg-white p-2 font-mono text-xs text-stone-800 focus:border-blue-500 focus:outline-none"
            value={raw}
            onChange={(e) => updateAttributes({ raw: e.target.value })}
          />
        ) : (
          <pre className="m-0 overflow-x-auto whitespace-pre-wrap font-mono text-xs text-stone-600">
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
