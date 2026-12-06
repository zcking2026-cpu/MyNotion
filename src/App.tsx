import { FileText } from "lucide-react";
import { useEffect, useState } from "react";
import { WelcomeScreen } from "./components/workspace/WelcomeScreen";
import { WorkspaceLayout } from "./components/workspace/WorkspaceLayout";
import {
  ackOpenRequests,
  importVaultAssetFromPath,
  listenDropMediaFiles,
  listenExternalFsEvents,
  listenMdDragState,
  listenOpenMarkdownEvents,
  type MdDragState,
  type PendingOpenEnvelope,
  pickAndOpenMarkdownFiles,
  registerOpenListener,
  unregisterOpenListener,
} from "./lib/tauri";
import { useAiStore } from "./stores/aiStore";
import { getTabEditor, useEditorStore } from "./stores/editorStore";
import { useMcpStore } from "./stores/mcpStore";
import { useVaultStore } from "./stores/vaultStore";

let nextOpenSubscriptionGen = 0;

const ERROR_NOTICE_RE =
  /\b(?:fail(?:ed|ure)?|cannot|can't|could not|couldn't|unable|exceed(?:s|ed)?|invalid|error|denied|too large|unreadable|not found)\b/i;

function classifyOpenNoticeKind(message: string): "error" | "info" {
  return ERROR_NOTICE_RE.test(message) ? "error" : "info";
}

export default function App() {
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const openTabsLength = useVaultStore((s) => s.openTabs.length);
  const hydrateUiSettings = useEditorStore((s) => s.hydrateUiSettings);
  const [mdDragState, setMdDragState] = useState<MdDragState>({
    dragging: false,
    count: 0,
  });

  useEffect(() => {
    void hydrateUiSettings();
  }, [hydrateUiSettings]);

  useEffect(() => {
    if (!vaultPath) {
      void useAiStore.getState().syncVaultContext(null);
      void useMcpStore.getState().syncVaultContext(null);
    }
  }, [vaultPath]);

  // StrictMode & remount-safe OS open-request delivery (cold start, warm single-instance, drag-drop)
  useEffect(() => {
    const myGen = ++nextOpenSubscriptionGen;
    let active = true;
    let registeredListenerId: number | null = null;
    let unlistenOpen: (() => void) | null = null;
    const earlyEnvelopes: PendingOpenEnvelope[] = [];

    const handleEnvelope = async (env: PendingOpenEnvelope): Promise<boolean> => {
      if (!active) {
        return false;
      }
      try {
        if (env.targets.length > 0) {
          await useVaultStore
            .getState()
            .openMarkdownTargets(env.targets, { requestId: env.request_id });
        }
        if (!active) {
          return false;
        }
        const notices = (env.notices ?? [])
          .map((rawNotice) => rawNotice.trim())
          .filter((msg) => msg.length > 0);
        if (notices.length > 0) {
          const hasError = notices.some(
            (msg) => classifyOpenNoticeKind(msg) === "error",
          );
          useEditorStore
            .getState()
            .showToast(notices.join(" "), hasError ? "error" : "info");
        }
        return true;
      } catch (err) {
        if (active) {
          useEditorStore
            .getState()
            .showToast(
              err instanceof Error ? err.message : String(err),
              "error",
            );
        }
        return false;
      }
    };

    const processEnvelopes = async (
      listenerId: number,
      envelopes: PendingOpenEnvelope[],
    ) => {
      if (!active || envelopes.length === 0) {
        return;
      }
      const ackedIds: number[] = [];
      for (const env of envelopes) {
        if (!active) {
          return;
        }
        if (await handleEnvelope(env)) {
          ackedIds.push(env.request_id);
        }
      }
      if (active && ackedIds.length > 0) {
        await ackOpenRequests(listenerId, ackedIds).catch(() => {});
      }
    };

    void (async () => {
      try {
        const unlisten = await listenOpenMarkdownEvents((envelope) => {
          if (!active) {
            return;
          }
          if (registeredListenerId === null) {
            earlyEnvelopes.push(envelope);
            return;
          }
          void processEnvelopes(registeredListenerId, [envelope]);
        });
        if (!active) {
          unlisten();
          return;
        }
        unlistenOpen = unlisten;

        const res = await registerOpenListener(myGen);
        if (!active || !res.accepted) {
          unlistenOpen?.();
          unlistenOpen = null;
          return;
        }
        registeredListenerId = res.listener_id;
        const seenRequestIds = new Set<number>();
        const combined: PendingOpenEnvelope[] = [];
        for (const env of [...res.pending, ...earlyEnvelopes]) {
          if (!seenRequestIds.has(env.request_id)) {
            seenRequestIds.add(env.request_id);
            combined.push(env);
          }
        }
        earlyEnvelopes.length = 0;
        if (combined.length > 0) {
          await processEnvelopes(res.listener_id, combined);
        }
      } catch {
        // Ignore listener registration errors outside Tauri runtime
      }
    })();

    return () => {
      active = false;
      unlistenOpen?.();
      void unregisterOpenListener(myGen).catch(() => {});
    };
  }, []);

  // Global external FS watcher, OS drag-state overlay, and OS media-drop handler
  useEffect(() => {
    let active = true;
    const cleanups: Array<() => void> = [];

    void listenExternalFsEvents((event) => {
      if (active) {
        void useVaultStore.getState().handleExternalFileEvent(event);
      }
    })
      .then((fn) => {
        if (active) {
          cleanups.push(fn);
        } else {
          fn();
        }
      })
      .catch(() => {});

    void listenMdDragState((state) => {
      if (active) {
        setMdDragState(state);
      }
    })
      .then((fn) => {
        if (active) {
          cleanups.push(fn);
        } else {
          fn();
        }
      })
      .catch(() => {});

    void listenDropMediaFiles((paths) => {
      if (!active || paths.length === 0) {
        return;
      }
      void (async () => {
        const vs = useVaultStore.getState();
        if (vs.vaultTransitioning) {
          useEditorStore
            .getState()
            .showToast(
              "Wait for Vault switch to finish before dropping media.",
              "info",
            );
          return;
        }
        const isDbView =
          Boolean(vs.activeFolderView) &&
          vs.activeFolderView?.mode !== "documents";
        const pane =
          vs.focusedPane === "split" && vs.splitTabId ? "split" : "primary";
        const tabId = pane === "split" ? vs.splitTabId : vs.activeTabId;
        const activeTab = tabId
          ? vs.openTabs.find((t) => t.id === tabId)
          : undefined;

        if (
          !vs.vaultPath ||
          !vs.vaultHash ||
          vs.aiHubOpen ||
          isDbView ||
          !activeTab ||
          activeTab.isVirtual ||
          activeTab.sourceKind === "external"
        ) {
          useEditorStore
            .getState()
            .showToast(
              "Import file to a Vault to store local image assets, or insert an image URL.",
              "warning",
            );
          return;
        }

        const capturedTabId = activeTab.id;
        const capturedVaultGen = vs.vaultGeneration;
        const capturedVaultHash = vs.vaultHash;
        const capturedNoteRelPath = activeTab.relPath;

        for (const absPath of paths) {
          const beforeImport = useVaultStore.getState();
          const beforeTargetTabId =
            pane === "split" ? beforeImport.splitTabId : beforeImport.activeTabId;
          const beforeIsDbView =
            Boolean(beforeImport.activeFolderView) &&
            beforeImport.activeFolderView?.mode !== "documents";
          if (
            !active ||
            beforeImport.vaultTransitioning ||
            beforeImport.vaultGeneration !== capturedVaultGen ||
            beforeImport.vaultHash !== capturedVaultHash ||
            beforeImport.aiHubOpen ||
            beforeIsDbView ||
            beforeTargetTabId !== capturedTabId
          ) {
            return;
          }
          try {
            const saved = await importVaultAssetFromPath(
              capturedNoteRelPath,
              absPath,
              capturedVaultHash,
            );
            const latest = useVaultStore.getState();
            const latestTargetTabId =
              pane === "split" ? latest.splitTabId : latest.activeTabId;
            const latestIsDbView =
              Boolean(latest.activeFolderView) &&
              latest.activeFolderView?.mode !== "documents";
            if (
              !active ||
              latest.vaultTransitioning ||
              latest.vaultGeneration !== capturedVaultGen ||
              latest.vaultHash !== capturedVaultHash ||
              latest.aiHubOpen ||
              latestIsDbView ||
              latestTargetTabId !== capturedTabId
            ) {
              return;
            }
            const latestTab = latest.openTabs.find(
              (t) =>
                t.id === capturedTabId &&
                !t.isVirtual &&
                t.sourceKind !== "external",
            );
            if (!latestTab) {
              return;
            }
            const editor = getTabEditor(capturedTabId, pane);
            if (editor) {
              if (!editor.isDestroyed && editor.isEditable) {
                editor
                  .chain()
                  .focus()
                  .setImage({ src: saved.markdown_rel_path })
                  .run();
              }
            } else {
              const suffix = latestTab.content.endsWith("\n") ? "" : "\n";
              useVaultStore
                .getState()
                .markTabDirty(
                  latestTab.id,
                  `${latestTab.content}${suffix}![](${saved.markdown_rel_path})\n`,
                );
            }
          } catch (err) {
            const latest = useVaultStore.getState();
            if (
              active &&
              latest.vaultGeneration === capturedVaultGen &&
              latest.vaultHash === capturedVaultHash
            ) {
              useEditorStore
                .getState()
                .showToast(
                  err instanceof Error ? err.message : String(err),
                  "error",
                );
            }
          }
        }
      })();
    })
      .then((fn) => {
        if (active) {
          cleanups.push(fn);
        } else {
          fn();
        }
      })
      .catch(() => {});

    return () => {
      active = false;
      for (const fn of cleanups) {
        fn();
      }
    };
  }, []);

  // Global Ctrl+O shortcut to open standalone .md/.markdown files anywhere
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        !(e.ctrlKey || e.metaKey) ||
        e.shiftKey ||
        e.altKey ||
        e.key.toLowerCase() !== "o"
      ) {
        return;
      }
      if (
        typeof document !== "undefined" &&
        document.querySelector('[data-shortcut-recording="true"]') !== null
      ) {
        return;
      }
      e.preventDefault();
      void (async () => {
        try {
          const targets = await pickAndOpenMarkdownFiles();
          if (targets.length > 0) {
            await useVaultStore.getState().openMarkdownTargets(targets);
          }
        } catch (err) {
          useEditorStore
            .getState()
            .showToast(
              err instanceof Error ? err.message : String(err),
              "error",
            );
        }
      })();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <>
      {vaultPath !== null || openTabsLength > 0 ? (
        <WorkspaceLayout />
      ) : (
        <WelcomeScreen />
      )}

      {mdDragState.dragging && (
        <div
          role="status"
          data-testid="md-drag-overlay"
          className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-[var(--mn-bg)]/75 backdrop-blur-sm"
        >
          <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-[var(--mn-accent)] bg-[var(--mn-glass)] px-8 py-6 text-center shadow-[var(--mn-shadow-lg)]">
            <FileText
              className="h-7 w-7 text-[var(--mn-accent)]"
              strokeWidth={1.6}
            />
            <p className="text-sm font-medium text-[var(--mn-text)]">
              {mdDragState.count > 1
                ? `Drop ${mdDragState.count} .md files to open in MyNotion`
                : "Drop .md file to open in MyNotion"}
            </p>
          </div>
        </div>
      )}
    </>
  );
}
