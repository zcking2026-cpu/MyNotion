import { mergeAttributes, Node } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from "@tiptap/react";
import { Database } from "lucide-react";
import type { ReactNode } from "react";

const DEFAULT_DATABASE_YAML = [
  'source: "."',
  "view: table",
  "columns:",
  "  - title",
  "  - status",
  "  - priority",
  "  - tags",
].join("\n");

export interface DatabaseEmbedOptions {
  getRenderDatabaseBlock: () =>
    | ((
        configYaml: string,
        onChangeYaml: (y: string) => void,
        options?: { readOnly?: boolean },
      ) => ReactNode)
    | undefined;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    databaseEmbed: {
      insertDatabaseEmbed: (configYaml?: string) => ReturnType;
    };
  }
}

function DatabaseEmbedNodeView({
  node,
  updateAttributes,
  extension,
  editor,
}: ReactNodeViewProps) {
  const configYaml = String(node.attrs.configYaml ?? DEFAULT_DATABASE_YAML);
  const options = extension.options as DatabaseEmbedOptions;
  const renderer = options.getRenderDatabaseBlock?.();

  const handleChangeYaml = (nextYaml: string): void => {
    if (!editor.isEditable) {
      return;
    }
    updateAttributes({ configYaml: nextYaml });
  };

  if (renderer) {
    return (
      <NodeViewWrapper
        className="mynotion-database-embed my-3 overflow-hidden rounded-[10px] border border-[var(--mn-border)] bg-[var(--mn-surface)]"
        data-type="database-embed"
      >
        <div contentEditable={false}>
          {renderer(configYaml, handleChangeYaml, { readOnly: !editor.isEditable })}
        </div>
      </NodeViewWrapper>
    );
  }

  return (
    <NodeViewWrapper
      className="mynotion-database-embed my-3 rounded-[10px] border border-[var(--mn-border)] bg-[var(--mn-elevated)] p-3"
      data-type="database-embed"
    >
      <div contentEditable={false}>
        <div className="mb-2 flex items-center gap-2 text-xs font-medium text-[var(--mn-text)]">
          <Database className="h-3.5 w-3.5 text-[var(--mn-muted)]" />
          <span>Embedded Database View</span>
        </div>
        <textarea
          aria-label="Database config YAML"
          className="min-h-[88px] w-full rounded-lg border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] p-2.5 font-mono text-xs text-[var(--mn-text)] focus:border-[var(--mn-accent)] focus:outline-none"
          value={configYaml}
          readOnly={!editor.isEditable}
          onChange={(e) => handleChangeYaml(e.target.value)}
        />
      </div>
    </NodeViewWrapper>
  );
}

export const DatabaseEmbedNode = Node.create<DatabaseEmbedOptions>({
  name: "databaseEmbed",
  group: "block",
  atom: true,
  selectable: true,

  addOptions() {
    return {
      getRenderDatabaseBlock: () => undefined,
    };
  },

  addAttributes() {
    return {
      configYaml: {
        default: DEFAULT_DATABASE_YAML,
        parseHTML: (element) =>
          element.getAttribute("data-config-yaml") ?? DEFAULT_DATABASE_YAML,
        renderHTML: (attributes) => ({
          "data-config-yaml": String(attributes.configYaml ?? ""),
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="database-embed"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, { "data-type": "database-embed" }),
    ];
  },

  addCommands() {
    return {
      insertDatabaseEmbed:
        (configYaml = DEFAULT_DATABASE_YAML) =>
        ({ commands }) =>
          commands.insertContent({
            type: this.name,
            attrs: { configYaml },
          }),
    };
  },

  addNodeView() {
    return ReactNodeViewRenderer(DatabaseEmbedNodeView);
  },
});
