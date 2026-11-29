import { mergeAttributes, Node } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from "@tiptap/react";
import { Check, Code2, Copy, Eye } from "lucide-react";
import mermaid from "mermaid";
import { useEffect, useId, useState } from "react";

let mermaidInitialized = false;

function ensureMermaidInit(): void {
  if (mermaidInitialized) {
    return;
  }
  mermaidInitialized = true;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: "default",
    suppressErrorRendering: true,
    logLevel: "fatal",
  });
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    mermaidBlock: {
      insertMermaidBlock: (code?: string) => ReturnType;
    };
  }
}

function MermaidNodeView({ node, updateAttributes, editor }: ReactNodeViewProps) {
  const code = String(node.attrs.code ?? "");
  const [viewMode, setViewMode] = useState<"preview" | "code" | "split">("preview");
  const [svgHtml, setSvgHtml] = useState<string>("");
  const [renderError, setRenderError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const reactId = useId();
  const safeDomId = `mynotion-mermaid-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`;

  useEffect(() => {
    let cancelled = false;
    const trimmed = code.trim();
    if (!trimmed) {
      setSvgHtml("");
      setRenderError(null);
      return;
    }

    const timer = window.setTimeout(async () => {
      try {
        ensureMermaidInit();
        const result = await mermaid.render(`${safeDomId}-${Date.now()}`, trimmed);
        if (!cancelled) {
          setSvgHtml(result.svg);
          setRenderError(null);
        }
      } catch (err) {
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : String(err);
          setSvgHtml("");
          setRenderError(msg);
        }
      }
    }, 200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [code, safeDomId]);

  const handleCopy = async (): Promise<void> => {
    try {
      await navigator.clipboard?.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  };

  return (
    <NodeViewWrapper
      className="mynotion-mermaid-block my-2 rounded-lg border border-stone-200 bg-stone-50/70"
      data-type="mermaid-block"
    >
      <div
        className="flex items-center justify-between border-b border-stone-200 px-3 py-1.5 text-xs text-stone-600"
        contentEditable={false}
      >
        <span className="font-medium tracking-wide text-stone-700">Mermaid Diagram</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            className={`inline-flex items-center gap-1 rounded px-2 py-0.5 ${
              viewMode === "preview" ? "bg-stone-200 text-stone-900" : "hover:bg-stone-200/60"
            }`}
            onClick={() => setViewMode("preview")}
          >
            <Eye className="h-3.5 w-3.5" />
            Preview
          </button>
          <button
            type="button"
            className={`inline-flex items-center gap-1 rounded px-2 py-0.5 ${
              viewMode === "code" ? "bg-stone-200 text-stone-900" : "hover:bg-stone-200/60"
            }`}
            onClick={() => setViewMode("code")}
          >
            <Code2 className="h-3.5 w-3.5" />
            Code
          </button>
          <button
            type="button"
            className={`rounded px-2 py-0.5 ${
              viewMode === "split" ? "bg-stone-200 text-stone-900" : "hover:bg-stone-200/60"
            }`}
            onClick={() => setViewMode("split")}
          >
            Split
          </button>
          <button
            type="button"
            aria-label="Copy Mermaid source"
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 hover:bg-stone-200/60"
            onClick={() => void handleCopy()}
          >
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>

      <div
        className={viewMode === "split" ? "grid grid-cols-1 gap-2 p-3 md:grid-cols-2" : "p-3"}
        contentEditable={false}
      >
        {(viewMode === "code" || viewMode === "split") && (
          <textarea
            aria-label="Mermaid diagram code"
            className="min-h-[120px] w-full rounded border border-stone-200 bg-white p-2 font-mono text-xs text-stone-800 focus:border-blue-500 focus:outline-none"
            value={code}
            readOnly={!editor.isEditable}
            onChange={(e) => updateAttributes({ code: e.target.value })}
          />
        )}
        {(viewMode === "preview" || viewMode === "split") && (
          <div className="min-h-[80px] rounded border border-stone-200/80 bg-white p-3">
            {renderError ? (
              <div
                role="alert"
                className="rounded border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800"
              >
                <div className="font-medium">Mermaid render preview unavailable</div>
                <pre className="mt-1 whitespace-pre-wrap font-mono text-[11px]">{renderError}</pre>
              </div>
            ) : svgHtml ? (
              <div
                className="flex justify-center overflow-x-auto"
                dangerouslySetInnerHTML={{ __html: svgHtml }}
              />
            ) : (
              <pre className="whitespace-pre-wrap font-mono text-xs text-stone-500">
                {code || "Empty Mermaid diagram"}
              </pre>
            )}
          </div>
        )}
      </div>
    </NodeViewWrapper>
  );
}

export const MermaidNode = Node.create({
  name: "mermaidBlock",
  group: "block",
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      code: {
        default: "flowchart LR\n  A[Start] --> B[End]",
        parseHTML: (element) => element.getAttribute("data-code") ?? "",
        renderHTML: (attributes) => ({
          "data-code": String(attributes.code ?? ""),
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="mermaid-block"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, { "data-type": "mermaid-block" }),
    ];
  },

  addCommands() {
    return {
      insertMermaidBlock:
        (code = "flowchart LR\n  A[Start] --> B[End]") =>
        ({ commands }) =>
          commands.insertContent({
            type: this.name,
            attrs: { code },
          }),
    };
  },

  addNodeView() {
    return ReactNodeViewRenderer(MermaidNodeView);
  },
});
