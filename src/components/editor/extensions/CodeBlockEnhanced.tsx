import CodeBlockLowlight from "@tiptap/extension-code-block-lowlight";
import {
  NodeViewContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type ReactNodeViewProps,
} from "@tiptap/react";
import { common, createLowlight } from "lowlight";
import { Check, Copy, ListOrdered } from "lucide-react";
import { useState } from "react";

const lowlightInstance = createLowlight(common);

const LANGUAGE_OPTIONS = [
  "",
  "typescript",
  "javascript",
  "tsx",
  "jsx",
  "rust",
  "python",
  "json",
  "yaml",
  "bash",
  "sql",
  "html",
  "css",
  "markdown",
  "go",
  "java",
  "c",
  "cpp",
];

function CodeBlockNodeView({ node, updateAttributes, editor }: ReactNodeViewProps) {
  const language = typeof node.attrs.language === "string" ? node.attrs.language : "";
  const title = typeof node.attrs.title === "string" ? node.attrs.title : "";
  const [showLineNumbers, setShowLineNumbers] = useState(false);
  const [copied, setCopied] = useState(false);

  const codeText = node.textContent ?? "";
  const lineCount = Math.max(1, codeText.split("\n").length);
  const options =
    language && !LANGUAGE_OPTIONS.includes(language)
      ? [language, ...LANGUAGE_OPTIONS]
      : LANGUAGE_OPTIONS;

  const handleCopy = async (): Promise<void> => {
    try {
      await navigator.clipboard?.writeText(codeText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Ignore clipboard failures outside secure contexts.
    }
  };

  return (
    <NodeViewWrapper
      className="mynotion-code-block group my-3 overflow-hidden rounded-[10px] border border-[var(--mn-border)] bg-[var(--mn-elevated)] text-[var(--mn-text)]"
      data-type="code-block"
    >
      <div
        className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs"
        contentEditable={false}
      >
        <div className="flex items-center gap-2">
          <select
            aria-label="Code language"
            className="rounded-md border border-transparent bg-transparent px-1.5 py-0.5 text-xs font-medium text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)] focus:border-[var(--mn-border-strong)] focus:bg-[var(--mn-surface)] focus:text-[var(--mn-text)] focus:outline-none"
            value={language}
            disabled={!editor.isEditable}
            onChange={(e) =>
              updateAttributes({
                language: e.target.value ? e.target.value : null,
              })
            }
          >
            {options.map((lang) => (
              <option key={lang || "__plain"} value={lang}>
                {lang || "plaintext"}
              </option>
            ))}
          </select>

          <input
            type="text"
            aria-label="Code filename"
            placeholder="filename (optional)"
            className="w-40 rounded-md border border-transparent bg-transparent px-1.5 py-0.5 font-mono text-xs text-[var(--mn-text-secondary)] placeholder:text-[var(--mn-muted)] hover:border-[var(--mn-border)] focus:border-[var(--mn-accent)] focus:bg-[var(--mn-surface)] focus:text-[var(--mn-text)] focus:outline-none"
            value={title}
            readOnly={!editor.isEditable}
            onChange={(e) =>
              updateAttributes({
                title: e.target.value.length > 0 ? e.target.value : null,
              })
            }
          />
        </div>

        <div className="flex items-center gap-1 opacity-60 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
          <button
            type="button"
            aria-label="Toggle line numbers"
            aria-pressed={showLineNumbers}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors ${
              showLineNumbers
                ? "bg-[var(--mn-active)] text-[var(--mn-text)]"
                : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            }`}
            onClick={() => setShowLineNumbers((prev) => !prev)}
          >
            <ListOrdered className="h-3.5 w-3.5" />
            <span>Lines</span>
          </button>

          <button
            type="button"
            aria-label="Copy code"
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            onClick={() => void handleCopy()}
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-[#248a3d] dark:text-[#30d158]" />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                <span>Copy</span>
              </>
            )}
          </button>
        </div>
      </div>

      <div className="flex overflow-x-auto px-3.5 pb-3.5 pt-1 font-mono text-[13px] leading-relaxed">
        {showLineNumbers && (
          <div
            aria-hidden="true"
            contentEditable={false}
            className="mr-3.5 select-none border-r border-[var(--mn-border)] pr-3 text-right text-[var(--mn-muted)] opacity-60"
          >
            {Array.from({ length: lineCount }, (_, idx) => (
              <div key={idx}>{idx + 1}</div>
            ))}
          </div>
        )}
        <pre className="m-0 min-w-0 flex-1 bg-transparent p-0">
          <NodeViewContent<"code"> as="code" className={language ? `language-${language}` : undefined} />
        </pre>
      </div>
    </NodeViewWrapper>
  );
}

export const CodeBlockEnhanced = CodeBlockLowlight.extend({
  name: "codeBlock",

  addAttributes() {
    return {
      ...this.parent?.(),
      language: {
        default: null,
        parseHTML: (element) => {
          const attr = element.getAttribute("data-language");
          if (attr) {
            return attr;
          }
          const codeEl = element.querySelector("code");
          const cls = Array.from(codeEl?.classList ?? []).find((c) =>
            c.startsWith("language-"),
          );
          return cls ? cls.slice("language-".length) : null;
        },
      },
      title: {
        default: null,
        parseHTML: (element) => element.getAttribute("data-title") || null,
        renderHTML: (attributes) =>
          attributes.title ? { "data-title": String(attributes.title) } : {},
      },
    };
  },

  addNodeView() {
    return ReactNodeViewRenderer(CodeBlockNodeView);
  },
}).configure({
  lowlight: lowlightInstance,
  defaultLanguage: null,
  enableTabIndentation: true,
});
