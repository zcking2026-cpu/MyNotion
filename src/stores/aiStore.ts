import { create } from "zustand";
import {
  deleteLlmProvider,
  getGlobalSetting,
  listLlmProviders,
  type LlmConnectionTestResult,
  type LlmProviderConfig,
  llmTestConnection,
  type SaveLlmProviderInput,
  saveLlmProvider,
  setGlobalSetting,
} from "../lib/tauri";

const ACTIVE_PROVIDER_SETTING_KEY = "ai.active_provider_id";

function pickActiveProviderId(
  providers: LlmProviderConfig[],
  preferredId: string | null,
): string | null {
  if (providers.length === 0) {
    return null;
  }
  if (preferredId && providers.some((p) => p.id === preferredId)) {
    return preferredId;
  }
  const def = providers.find((p) => p.is_default);
  return def ? def.id : providers[0].id;
}

export interface AiState {
  providers: LlmProviderConfig[];
  activeProviderId: string | null;
  isLoadingProviders: boolean;
  isSavingProvider: boolean;
  testingProviderId: string | null;
  providerError: string | null;
  testResultsByProvider: Record<string, LlmConnectionTestResult>;

  loadProviders: () => Promise<void>;
  saveProvider: (input: SaveLlmProviderInput) => Promise<LlmProviderConfig>;
  deleteProvider: (id: string) => Promise<void>;
  setActiveProviderId: (id: string) => Promise<void>;
  setDefaultProvider: (id: string) => Promise<void>;
  testProviderConnection: (id: string) => Promise<LlmConnectionTestResult>;
  clearProviderError: () => void;
  resetStore: () => void;
}

export const useAiStore = create<AiState>((set, get) => ({
  providers: [],
  activeProviderId: null,
  isLoadingProviders: false,
  isSavingProvider: false,
  testingProviderId: null,
  providerError: null,
  testResultsByProvider: {},

  loadProviders: async () => {
    set({ isLoadingProviders: true, providerError: null });
    try {
      const [providers, savedActiveId] = await Promise.all([
        listLlmProviders(),
        getGlobalSetting(ACTIVE_PROVIDER_SETTING_KEY).catch(() => null),
      ]);
      const nextActive = pickActiveProviderId(
        providers,
        get().activeProviderId ?? savedActiveId,
      );
      set({
        providers,
        activeProviderId: nextActive,
        isLoadingProviders: false,
      });
    } catch (err) {
      set({
        isLoadingProviders: false,
        providerError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  saveProvider: async (input: SaveLlmProviderInput) => {
    set({ isSavingProvider: true, providerError: null });
    try {
      const saved = await saveLlmProvider(input);
      const providers = await listLlmProviders();
      const currentList = providers.length > 0 ? providers : [saved];
      const nextActive = saved.is_default
        ? saved.id
        : pickActiveProviderId(currentList, get().activeProviderId ?? saved.id);

      set((state) => {
        const nextResults = { ...state.testResultsByProvider };
        delete nextResults[saved.id];
        return {
          providers: currentList,
          activeProviderId: nextActive,
          isSavingProvider: false,
          testResultsByProvider: nextResults,
        };
      });
      return saved;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ isSavingProvider: false, providerError: message });
      throw err;
    }
  },

  deleteProvider: async (id: string) => {
    set({ providerError: null });
    try {
      await deleteLlmProvider(id);
      const remaining = await listLlmProviders();
      set((state) => {
        const nextResults = { ...state.testResultsByProvider };
        delete nextResults[id];
        const nextActive = pickActiveProviderId(
          remaining,
          state.activeProviderId === id ? null : state.activeProviderId,
        );
        return {
          providers: remaining,
          activeProviderId: nextActive,
          testResultsByProvider: nextResults,
        };
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ providerError: message });
      throw err;
    }
  },

  setActiveProviderId: async (id: string) => {
    const exists = get().providers.some((p) => p.id === id);
    if (!exists) {
      return;
    }
    set({ activeProviderId: id });
    try {
      await setGlobalSetting(ACTIVE_PROVIDER_SETTING_KEY, id);
    } catch {
      // Ignore persistence error outside Tauri
    }
  },

  setDefaultProvider: async (id: string) => {
    const target = get().providers.find((p) => p.id === id);
    if (!target) {
      return;
    }
    await get().saveProvider({
      id: target.id,
      name: target.name,
      kind: target.kind,
      base_url: target.base_url,
      model_id: target.model_id,
      context_window: target.context_window,
      temperature: target.temperature,
      api_key: null,
      clear_api_key: false,
      is_default: true,
    });
    await get().setActiveProviderId(id);
  },

  testProviderConnection: async (id: string) => {
    set({ testingProviderId: id, providerError: null });
    try {
      const res = await llmTestConnection(id);
      set((state) => ({
        testingProviderId: null,
        testResultsByProvider: {
          ...state.testResultsByProvider,
          [id]: res,
        },
      }));
      return res;
    } catch (err) {
      const res: LlmConnectionTestResult = {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
        latency_ms: 0,
      };
      set((state) => ({
        testingProviderId: null,
        testResultsByProvider: {
          ...state.testResultsByProvider,
          [id]: res,
        },
      }));
      return res;
    }
  },

  clearProviderError: () => set({ providerError: null }),

  resetStore: () =>
    set({
      providers: [],
      activeProviderId: null,
      isLoadingProviders: false,
      isSavingProvider: false,
      testingProviderId: null,
      providerError: null,
      testResultsByProvider: {},
    }),
}));
