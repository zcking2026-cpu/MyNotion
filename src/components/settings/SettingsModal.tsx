import { Cpu, Plug, Settings, SlidersHorizontal, X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { GeneralSettings } from "./GeneralSettings";
import { LlmSettings } from "./LlmSettings";
import { McpSettings } from "./McpSettings";

export type SettingsTabId = "general" | "llm" | "mcp";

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
      if (e.defaultPrevented) {
        return;
      }
      if (
        e.key === "Escape" &&
        typeof document !== "undefined" &&
        document.querySelector('[data-shortcut-recording="true"]') !== null
      ) {
        return;
      }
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
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-xs"
    >
      <div className="mn-animate-pop flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-[var(--mn-border-strong)] bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-lg)]">
        {/* Modal Header */}
        <div className="flex items-center justify-between border-b border-[var(--mn-border)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Settings className="h-4 w-4 text-[var(--mn-muted)]" strokeWidth={1.6} />
            <h2 className="text-[14px] font-semibold tracking-[-0.01em]">
              Settings
            </h2>
          </div>
          <button
            type="button"
            aria-label="Close Settings"
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
          >
            <X className="h-4 w-4" strokeWidth={1.6} />
          </button>
        </div>

        {/* Segmented Tab Bar */}
        <div
          role="tablist"
          aria-label="Settings Sections"
          className="flex items-center gap-1 border-b border-[var(--mn-border)] bg-[var(--mn-sidebar)] px-5 py-2"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "general"}
            onClick={() => setActiveTab("general")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors duration-150 ${
              activeTab === "general"
                ? "bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] ring-1 ring-[var(--mn-border)]"
                : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" strokeWidth={1.6} />
            <span>General</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "llm"}
            onClick={() => setActiveTab("llm")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors duration-150 ${
              activeTab === "llm"
                ? "bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] ring-1 ring-[var(--mn-border)]"
                : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            }`}
          >
            <Cpu className="h-3.5 w-3.5" strokeWidth={1.6} />
            <span>AI Models</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "mcp"}
            onClick={() => setActiveTab("mcp")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors duration-150 ${
              activeTab === "mcp"
                ? "bg-[var(--mn-surface)] text-[var(--mn-text)] shadow-[var(--mn-shadow-sm)] ring-1 ring-[var(--mn-border)]"
                : "text-[var(--mn-muted)] hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
            }`}
          >
            <Plug className="h-3.5 w-3.5" strokeWidth={1.6} />
            <span>MCP Servers</span>
          </button>
        </div>

        {/* Tab Body */}
        <div className="flex-1 overflow-y-auto p-5">
          {activeTab === "general" ? (
            <GeneralSettings />
          ) : activeTab === "llm" ? (
            <LlmSettings />
          ) : renderMcpTab ? (
            renderMcpTab()
          ) : (
            <McpSettings />
          )}
        </div>
      </div>
    </div>
  );
}
