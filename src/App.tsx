import { BookOpen } from "lucide-react";
import { useEffect, useState } from "react";
import { type AppHealthInfo, getAppHealth, isTauriRuntime } from "./lib/tauri";

export default function App() {
  const [health, setHealth] = useState<AppHealthInfo | null>(null);

  useEffect(() => {
    if (!isTauriRuntime()) {
      return;
    }

    let cancelled = false;
    getAppHealth()
      .then((info) => {
        if (!cancelled) {
          setHealth(info);
        }
      })
      .catch(() => {
        // Ignore IPC errors outside a live Tauri window.
      });

    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-stone-50 px-6 text-stone-900">
      <div className="w-full max-w-md rounded-xl border border-stone-200 bg-white p-8 shadow-sm">
        <div className="mb-4 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-stone-900 text-white">
            <BookOpen className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-xl font-semibold tracking-tight">MyNotion</h1>
            <p className="text-xs text-stone-500">Local Markdown Workspace</p>
          </div>
        </div>
        <p className="text-sm leading-relaxed text-stone-600">
          Open or create a local Vault folder to start writing Markdown notes, organizing databases, and collaborating with AI and MCP tools.
        </p>
        {health ? (
          <p className="mt-4 text-xs text-stone-400">
            v{health.version} · {health.platform}
          </p>
        ) : null}
      </div>
    </main>
  );
}
