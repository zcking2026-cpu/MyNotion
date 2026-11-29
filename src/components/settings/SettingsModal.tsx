import { Cpu, Plug, Settings, X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { LlmSettings } from "./LlmSettings";

export type SettingsTabId = "llm" | "mcp";

export interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  initialTab?: SettingsTabId;
  renderMcpTab?: () => ReactNode;
}

export function SettingsModal({
  open,
  onClose,
  initialTab = "llm",
  renderMcpTab,
}: SettingsModalProps) {
  const [activeTab, setActiveTab] = useState<SettingsTabId>(initialTab);

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
    }
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
    >
      <div className="flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-[var(--mn-border)] bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-2xl">
        {/* Modal Header */}
        <div className="flex items-center justify-between border-b border-[var(--mn-border)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Settings className="h-4 w-4 text-[var(--mn-muted)]" />
            <h2 className="text-sm font-semibold">Settings</h2>
          </div>
          <button
            type="button"
            aria-label="Close Settings"
            onClick={onClose}
            className="rounded-md p-1 text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Clean Tab Bar (leaving MCP tab slot ready for Task 12) */}
        <div
          role="tablist"
          aria-label="Settings Sections"
          className="flex items-center gap-1 border-b border-[var(--mn-border)] bg-[var(--mn-sidebar)] px-5 py-2"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "llm"}
            onClick={() => setActiveTab("llm")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
              activeTab === "llm"
                ? "bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-2xs ring-1 ring-[var(--mn-border)]"
                : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            }`}
          >
            <Cpu className="h-3.5 w-3.5" />
            <span>AI Models</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "mcp"}
            onClick={() => setActiveTab("mcp")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
              activeTab === "mcp"
                ? "bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-2xs ring-1 ring-[var(--mn-border)]"
                : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            }`}
          >
            <Plug className="h-3.5 w-3.5" />
            <span>MCP Servers</span>
          </button>
        </div>

        {/* Tab Body */}
        <div className="flex-1 overflow-y-auto p-5">
          {activeTab === "llm" ? (
            <LlmSettings />
          ) : renderMcpTab ? (
            renderMcpTab()
          ) : (
            <div className="rounded-xl border border-dashed border-[var(--mn-border)] px-6 py-10 text-center">
              <Plug className="mx-auto mb-2 h-6 w-6 text-[var(--mn-muted)]" />
              <h3 className="text-xs font-semibold">MCP Servers</h3>
              <p className="mt-1 text-xs text-[var(--mn-muted)]">
                Global MCP Server configuration (stdio, Streamable HTTP, and
                OAuth 2.1) will appear here once the MCP host UI is connected.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
