import { useEffect } from "react";
import { WelcomeScreen } from "./components/workspace/WelcomeScreen";
import { WorkspaceLayout } from "./components/workspace/WorkspaceLayout";
import { useAiStore } from "./stores/aiStore";
import { useEditorStore } from "./stores/editorStore";
import { useMcpStore } from "./stores/mcpStore";
import { useVaultStore } from "./stores/vaultStore";

export default function App() {
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const hydrateUiSettings = useEditorStore((s) => s.hydrateUiSettings);

  useEffect(() => {
    void hydrateUiSettings();
  }, [hydrateUiSettings]);

  useEffect(() => {
    if (!vaultPath) {
      void useAiStore.getState().syncVaultContext(null);
      void useMcpStore.getState().syncVaultContext(null);
    }
  }, [vaultPath]);

  if (!vaultPath) {
    return <WelcomeScreen />;
  }

  return <WorkspaceLayout />;
}
