import { mergeAttributes, Node } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from "@tiptap/react";
import { Check, Code2, Copy, Eye } from "lucide-react";
import mermaid from "mermaid";
import { useEffect, useId, useState } from "react";

let initializedMermaidTheme: "default" | "dark" | null = null;

function isDarkThemeActive(): boolean {
  if (typeof document === "undefined") {
    return false;
  }
  return document.documentElement.getAttribute("data-theme") === "dark";
}

function ensureMermaidInit(theme: "default" | "dark"): void {
  if (initializedMermaidTheme === theme) {
    return;
  }
  initializedMermaidTheme = theme;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme,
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
  const [isDarkTheme, setIsDarkTheme] = useState<boolean>(() => isDarkThemeActive());
  const reactId = useId();
  const safeDomId = `mynotion-mermaid-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`;

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
      return;
    }
    const root = document.documentElement;
    setIsDarkTheme(isDarkThemeActive());
    const observer = new MutationObserver(() => {
      setIsDarkTheme(isDarkThemeActive());
    });
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const trimmed = code.trim();
    if (!trimmed) {
      setSvgHtml("");
      setRenderError(null);
      return;
    }

    const mermaidTheme = isDarkTheme ? "dark" : "default";
    const timer = window.setTimeout(async () => {
      try {
        ensureMermaidInit(mermaidTheme);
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
  }, [code, isDarkTheme, safeDomId]);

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
      className="mynotion-mermaid-block my-3 overflow-hidden rounded-[10px] border border-[var(--mn-border)] bg-[var(--mn-elevated)]"
      data-type="mermaid-block"
    >
      <div
        className="flex items-center justify-between border-b border-[var(--mn-border)] px-3.5 py-2 text-xs text-[var(--mn-muted)]"
        contentEditable={false}
      >
        <span className="font-medium tracking-tight text-[var(--mn-text)]">Mermaid Diagram</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors ${
              viewMode === "preview"
                ? "bg-[var(--mn-active)] font-medium text-[var(--mn-text)]"
                : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            }`}
            onClick={() => setViewMode("preview")}
          >
            <Eye className="h-3.5 w-3.5" />
            Preview
          </button>
          <button
            type="button"
            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors ${
              viewMode === "code"
                ? "bg-[var(--mn-active)] font-medium text-[var(--mn-text)]"
                : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            }`}
            onClick={() => setViewMode("code")}
          >
            <Code2 className="h-3.5 w-3.5" />
            Code
          </button>
          <button
            type="button"
            className={`rounded-md px-2 py-0.5 transition-colors ${
              viewMode === "split"
                ? "bg-[var(--mn-active)] font-medium text-[var(--mn-text)]"
                : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            }`}
            onClick={() => setViewMode("split")}
          >
            Split
          </button>
          <button
            type="button"
            aria-label="Copy Mermaid source"
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            onClick={() => void handleCopy()}
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-[#248a3d] dark:text-[#30d158]" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
      </div>

      <div
        className={viewMode === "split" ? "grid grid-cols-1 gap-2.5 p-3 md:grid-cols-2" : "p-3"}
        contentEditable={false}
      >
        {(viewMode === "code" || viewMode === "split") && (
          <textarea
            aria-label="Mermaid diagram code"
            className="min-h-[120px] w-full rounded-lg border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] p-2.5 font-mono text-xs text-[var(--mn-text)] focus:border-[var(--mn-accent)] focus:outline-none"
            value={code}
            readOnly={!editor.isEditable}
            onChange={(e) => updateAttributes({ code: e.target.value })}
          />
        )}
        {(viewMode === "preview" || viewMode === "split") && (
          <div className="min-h-[80px] rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] p-3">
            {renderError ? (
              <div
                role="alert"
                className="rounded-lg border border-[#b25000]/25 bg-[#b25000]/10 p-2.5 text-xs text-[#b25000] dark:border-[#ff9f0a]/30 dark:bg-[#ff9f0a]/10 dark:text-[#ff9f0a]"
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
              <pre className="whitespace-pre-wrap font-mono text-xs text-[var(--mn-muted)]">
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
