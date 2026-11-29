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
      className="mynotion-code-block my-2 overflow-hidden rounded-lg border border-stone-200 bg-stone-900 text-stone-100"
      data-type="code-block"
    >
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-800 bg-stone-950/70 px-3 py-1.5 text-xs"
        contentEditable={false}
      >
        <div className="flex items-center gap-2">
          <select
            aria-label="Code language"
            className="rounded border border-stone-700 bg-stone-900 px-2 py-0.5 text-xs text-stone-200 focus:border-blue-500 focus:outline-none"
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
            className="w-40 rounded border border-transparent bg-transparent px-1.5 py-0.5 font-mono text-xs text-stone-300 placeholder:text-stone-500 hover:border-stone-700 focus:border-blue-500 focus:bg-stone-900 focus:outline-none"
            value={title}
            readOnly={!editor.isEditable}
            onChange={(e) =>
              updateAttributes({
                title: e.target.value.length > 0 ? e.target.value : null,
              })
            }
          />
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label="Toggle line numbers"
            aria-pressed={showLineNumbers}
            className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-stone-300 ${
              showLineNumbers ? "bg-stone-700 text-white" : "hover:bg-stone-800"
            }`}
            onClick={() => setShowLineNumbers((prev) => !prev)}
          >
            <ListOrdered className="h-3.5 w-3.5" />
            <span>Lines</span>
          </button>

          <button
            type="button"
            aria-label="Copy code"
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-stone-300 hover:bg-stone-800"
            onClick={() => void handleCopy()}
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-400" />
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

      <div className="flex overflow-x-auto p-3 font-mono text-[13px] leading-relaxed">
        {showLineNumbers && (
          <div
            aria-hidden="true"
            contentEditable={false}
            className="mr-3 select-none border-r border-stone-800 pr-3 text-right text-stone-500"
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
