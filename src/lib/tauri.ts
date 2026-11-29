import { invoke } from "@tauri-apps/api/core";

export interface AppHealthInfo {
  version: string;
  platform: string;
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function getAppHealth(): Promise<AppHealthInfo> {
  return invoke<AppHealthInfo>("app_health");
}
