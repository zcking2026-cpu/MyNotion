import { Minus, Square, X } from "lucide-react";
import { useEffect, useState } from "react";
import {
  closeWindow,
  isTauriRuntime,
  isWindowMaximized,
  minimizeWindow,
  toggleMaximizeWindow,
} from "../../lib/tauri";

export interface WindowControlsProps {
  showDivider?: boolean;
}

export function WindowControls({ showDivider = false }: WindowControlsProps) {
  const inTauri = isTauriRuntime();
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!inTauri) {
      return;
    }
    let cancelled = false;

    const syncMaximized = () => {
      void isWindowMaximized()
        .then((val) => {
          if (!cancelled) {
            setMaximized(Boolean(val));
          }
        })
        .catch(() => {});
    };

    syncMaximized();
    window.addEventListener("resize", syncMaximized);
    return () => {
      cancelled = true;
      window.removeEventListener("resize", syncMaximized);
    };
  }, [inTauri]);

  if (!inTauri) {
    return null;
  }

  const handleToggleMaximize = async () => {
    try {
      await toggleMaximizeWindow();
      const next = await isWindowMaximized();
      setMaximized(Boolean(next));
    } catch {
      // Ignore window maximize errors outside desktop runtime
    }
  };

  return (
    <div
      className="flex shrink-0 items-center"
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {showDivider && (
        <span
          aria-hidden="true"
          className="mx-1.5 h-3.5 w-px bg-[var(--mn-border)]"
        />
      )}

      <button
        type="button"
        aria-label="Minimize window"
        title="Minimize"
        onClick={() => void minimizeWindow().catch(() => {})}
        className="inline-flex h-[30px] w-8 items-center justify-center rounded-md text-[var(--mn-muted)] transition-colors duration-150 hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
      >
        <Minus className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
      </button>

      <button
        type="button"
        aria-label={maximized ? "Restore window" : "Maximize window"}
        title={maximized ? "Restore" : "Maximize"}
        onClick={() => void handleToggleMaximize()}
        className="inline-flex h-[30px] w-8 items-center justify-center rounded-md text-[var(--mn-muted)] transition-colors duration-150 hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
      >
        {maximized ? (
          <svg
            viewBox="0 0 12 12"
            fill="none"
            className="h-3 w-3"
            aria-hidden="true"
          >
            <rect
              x="2"
              y="3.5"
              width="6.5"
              height="6.5"
              rx="1"
              stroke="currentColor"
              strokeWidth="1.25"
            />
            <path
              d="M4 3.5V2.75C4 2.34 4.34 2 4.75 2H9.25C9.66 2 10 2.34 10 2.75V7.25C10 7.66 9.66 8 9.25 8H8.5"
              stroke="currentColor"
              strokeWidth="1.25"
            />
          </svg>
        ) : (
          <Square className="h-2.5 w-2.5" strokeWidth={1.6} aria-hidden="true" />
        )}
      </button>

      <button
        type="button"
        aria-label="Close window"
        title="Close"
        onClick={() => void closeWindow().catch(() => {})}
        className="inline-flex h-[30px] w-8 items-center justify-center rounded-md text-[var(--mn-muted)] transition-colors duration-150 hover:bg-red-500/15 hover:text-red-600 dark:hover:bg-red-500/20 dark:hover:text-red-400"
      >
        <X className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
      </button>
    </div>
  );
}
