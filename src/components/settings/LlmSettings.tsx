import {
  AlertCircle,
  Check,
  CheckCircle2,
  Cpu,
  KeyRound,
  Loader2,
  Pencil,
  PlugZap,
  Plus,
  Star,
  Trash2,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { LlmProviderConfig, LlmProviderKind } from "../../lib/tauri";
import { useAiStore } from "../../stores/aiStore";

interface ProviderPreset {
  id: string;
  label: string;
  name: string;
  kind: LlmProviderKind;
  baseUrl: string;
  modelId: string;
  contextWindow: number;
  temperature: number;
  requiresKey: boolean;
}

const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    name: "OpenAI",
    kind: "openai_compatible",
    baseUrl: "https://api.openai.com/v1",
    modelId: "gpt-4o",
    contextWindow: 128000,
    temperature: 0.3,
    requiresKey: true,
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    name: "DeepSeek",
    kind: "openai_compatible",
    baseUrl: "https://api.deepseek.com/v1",
    modelId: "deepseek-chat",
    contextWindow: 64000,
    temperature: 0.3,
    requiresKey: true,
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    name: "OpenRouter",
    kind: "openai_compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    modelId: "anthropic/claude-3.7-sonnet",
    contextWindow: 200000,
    temperature: 0.3,
    requiresKey: true,
  },
  {
    id: "siliconflow",
    label: "SiliconFlow",
    name: "SiliconFlow",
    kind: "openai_compatible",
    baseUrl: "https://api.siliconflow.cn/v1",
    modelId: "Qwen/Qwen2.5-72B-Instruct",
    contextWindow: 32768,
    temperature: 0.3,
    requiresKey: true,
  },
  {
    id: "ollama",
    label: "Ollama (Local)",
    name: "Ollama Local",
    kind: "openai_compatible",
    baseUrl: "http://localhost:11434/v1",
    modelId: "qwen2.5:14b",
    contextWindow: 32768,
    temperature: 0.3,
    requiresKey: false,
  },
  {
    id: "lmstudio",
    label: "LM Studio (Local)",
    name: "LM Studio",
    kind: "openai_compatible",
    baseUrl: "http://localhost:1234/v1",
    modelId: "local-model",
    contextWindow: 32768,
    temperature: 0.3,
    requiresKey: false,
  },
  {
    id: "anthropic",
    label: "Anthropic",
    name: "Anthropic Claude",
    kind: "anthropic",
    baseUrl: "https://api.anthropic.com",
    modelId: "claude-sonnet-4-20250514",
    contextWindow: 200000,
    temperature: 0.3,
    requiresKey: true,
  },
];

interface ProviderFormState {
  editingId: string | null;
  name: string;
  kind: LlmProviderKind;
  baseUrl: string;
  modelId: string;
  apiKey: string;
  clearStoredKey: boolean;
  hasExistingKey: boolean;
  contextWindow: string;
  temperature: string;
  isDefault: boolean;
}

function emptyForm(isDefault = false): ProviderFormState {
  return {
    editingId: null,
    name: "",
    kind: "openai_compatible",
    baseUrl: "https://api.openai.com/v1",
    modelId: "gpt-4o",
    apiKey: "",
    clearStoredKey: false,
    hasExistingKey: false,
    contextWindow: "128000",
    temperature: "0.3",
    isDefault,
  };
}

function formFromProvider(p: LlmProviderConfig): ProviderFormState {
  return {
    editingId: p.id,
    name: p.name,
    kind: p.kind,
    baseUrl: p.base_url,
    modelId: p.model_id,
    apiKey: "",
    clearStoredKey: false,
    hasExistingKey: p.has_api_key,
    contextWindow: p.context_window != null ? String(p.context_window) : "",
    temperature: p.temperature != null ? String(p.temperature) : "",
    isDefault: p.is_default,
  };
}

export function LlmSettings() {
  const providers = useAiStore((s) => s.providers);
  const activeProviderId = useAiStore((s) => s.activeProviderId);
  const isLoadingProviders = useAiStore((s) => s.isLoadingProviders);
  const isSavingProvider = useAiStore((s) => s.isSavingProvider);
  const testingProviderId = useAiStore((s) => s.testingProviderId);
  const providerError = useAiStore((s) => s.providerError);
  const testResultsByProvider = useAiStore((s) => s.testResultsByProvider);

  const loadProviders = useAiStore((s) => s.loadProviders);
  const saveProvider = useAiStore((s) => s.saveProvider);
  const deleteProvider = useAiStore((s) => s.deleteProvider);
  const setActiveProviderId = useAiStore((s) => s.setActiveProviderId);
  const setDefaultProvider = useAiStore((s) => s.setDefaultProvider);
  const testProviderConnection = useAiStore((s) => s.testProviderConnection);
  const clearProviderError = useAiStore((s) => s.clearProviderError);

  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<ProviderFormState>(() => emptyForm(true));
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    void loadProviders();
  }, [loadProviders]);

  useEffect(() => {
    if (
      form.editingId &&
      !providers.some((provider) => provider.id === form.editingId)
    ) {
      setForm(emptyForm(providers.length === 0));
      setFormOpen(false);
    }
  }, [form.editingId, providers]);

  const showForm = formOpen || (!isLoadingProviders && providers.length === 0);

  const closeForm = (nextIsDefault = false) => {
    setFormOpen(false);
    setForm(emptyForm(nextIsDefault));
    setLocalError(null);
    clearProviderError();
  };

  const applyPreset = (preset: ProviderPreset) => {
    setLocalError(null);
    clearProviderError();
    setForm((prev) => ({
      ...prev,
      name: preset.name,
      kind: preset.kind,
      baseUrl: preset.baseUrl,
      modelId: preset.modelId,
      contextWindow: String(preset.contextWindow),
      temperature: String(preset.temperature),
    }));
  };

  const openNewForm = () => {
    setLocalError(null);
    clearProviderError();
    setForm(emptyForm(providers.length === 0));
    setFormOpen(true);
  };

  const openEditForm = (provider: LlmProviderConfig) => {
    setLocalError(null);
    clearProviderError();
    setForm(formFromProvider(provider));
    setFormOpen(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    clearProviderError();

    const name = form.name.trim();
    const baseUrl = form.baseUrl.trim();
    const modelId = form.modelId.trim();
    if (!name || !baseUrl || !modelId) {
      setLocalError("Provider name, Base URL, and Model ID are required.");
      return;
    }

    const parsedCw = form.contextWindow.trim()
      ? Number.parseInt(form.contextWindow.trim(), 10)
      : null;
    if (parsedCw !== null && (!Number.isFinite(parsedCw) || parsedCw <= 0)) {
      setLocalError("Context window must be a positive integer.");
      return;
    }

    const parsedTemp = form.temperature.trim()
      ? Number.parseFloat(form.temperature.trim())
      : null;
    if (
      parsedTemp !== null &&
      (!Number.isFinite(parsedTemp) || parsedTemp < 0 || parsedTemp > 2)
    ) {
      setLocalError("Temperature must be between 0.0 and 2.0.");
      return;
    }

    const trimmedKey = form.apiKey.trim();
    const apiKeyPayload = form.clearStoredKey
      ? ""
      : trimmedKey.length > 0
        ? trimmedKey
        : form.editingId
          ? null
          : "";

    try {
      await saveProvider({
        id: form.editingId,
        name,
        kind: form.kind,
        base_url: baseUrl,
        model_id: modelId,
        context_window: parsedCw,
        temperature: parsedTemp,
        api_key: apiKeyPayload,
        clear_api_key: form.clearStoredKey,
        is_default: form.isDefault || providers.length === 0,
      });
      closeForm(false);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const displayError = localError ?? providerError;

  return (
    <div className="space-y-5">
      {/* Header & Provider Quick Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold">AI Model Profiles</h3>
          <p className="text-xs text-[var(--mn-muted)]">
            Global across all Vaults. API keys are stored in the OS Credential
            Manager and never saved in Vault files.
          </p>
        </div>

        <div className="flex items-center gap-2">
          {providers.length > 0 && (
            <label className="flex items-center gap-1.5 text-xs">
              <span className="text-[var(--mn-muted)]">Active:</span>
              <select
                aria-label="Active LLM provider"
                value={activeProviderId ?? ""}
                onChange={(e) => void setActiveProviderId(e.target.value)}
                className="rounded-lg border border-[var(--mn-border)] bg-[var(--mn-bg)] px-2.5 py-1 text-xs transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
              >
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.model_id})
                  </option>
                ))}
              </select>
            </label>
          )}

          {!showForm && (
            <button
              type="button"
              onClick={openNewForm}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--mn-accent)] px-3 py-1.5 text-xs font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Add Provider</span>
            </button>
          )}
        </div>
      </div>

      {displayError && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-xl border border-red-500/20 bg-red-500/8 px-3 py-2 text-xs text-red-700 dark:text-red-300"
        >
          <AlertCircle className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
          <span>{displayError}</span>
        </div>
      )}

      {/* Configured Providers List */}
      {isLoadingProviders ? (
        <div className="flex items-center gap-2 py-6 text-xs text-[var(--mn-muted)]">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>Loading configured providers...</span>
        </div>
      ) : (
        providers.length > 0 && (
          <div className="space-y-2.5">
            {providers.map((provider) => {
              const testRes = testResultsByProvider[provider.id];
              const isTesting = testingProviderId === provider.id;
              const isActive = activeProviderId === provider.id;

              return (
                <div
                  key={provider.id}
                  data-provider-id={provider.id}
                  className={`rounded-xl border p-3.5 transition-colors ${
                    isActive
                      ? "border-[var(--mn-accent)]/40 bg-[var(--mn-accent-soft)]/50"
                      : "border-[var(--mn-border)] bg-[var(--mn-elevated)]/40"
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Cpu className="h-3.5 w-3.5 text-[var(--mn-muted)]" />
                        <span className="text-xs font-semibold">
                          {provider.name}
                        </span>
                        <span className="rounded-md bg-[var(--mn-hover)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--mn-muted)]">
                          {provider.kind === "anthropic"
                            ? "Anthropic"
                            : "OpenAI Compatible"}
                        </span>
                        {provider.is_default && (
                          <span className="inline-flex items-center gap-0.5 rounded-md bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                            <Star className="h-2.5 w-2.5 fill-current" />
                            <span>Default</span>
                          </span>
                        )}
                        <span
                          className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
                            provider.has_api_key
                              ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                              : "bg-[var(--mn-hover)] text-[var(--mn-muted)]"
                          }`}
                        >
                          <KeyRound className="h-2.5 w-2.5" />
                          <span>
                            {provider.has_api_key
                              ? "API Key Stored"
                              : "No API Key"}
                          </span>
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-[var(--mn-muted)]">
                        <span className="font-mono">{provider.model_id}</span>
                        <span className="truncate">{provider.base_url}</span>
                        {provider.context_window && (
                          <span>
                            {provider.context_window.toLocaleString()} ctx
                          </span>
                        )}
                        {provider.temperature != null && (
                          <span>temp {provider.temperature}</span>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={isTesting}
                        onClick={() => void testProviderConnection(provider.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--mn-hover)] disabled:opacity-50"
                      >
                        {isTesting ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <PlugZap className="h-3 w-3" />
                        )}
                        <span>
                          {isTesting ? "Testing..." : "Test Connection"}
                        </span>
                      </button>

                      {!provider.is_default && (
                        <button
                          type="button"
                          onClick={() => void setDefaultProvider(provider.id)}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2 py-1 text-[11px] transition-colors hover:bg-[var(--mn-hover)]"
                        >
                          <Check className="h-3 w-3" />
                          <span>Set Default</span>
                        </button>
                      )}

                      <button
                        type="button"
                        aria-label={`Edit ${provider.name}`}
                        onClick={() => openEditForm(provider)}
                        className="rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] p-1.5 text-[var(--mn-muted)] transition-colors hover:bg-[var(--mn-hover)] hover:text-[var(--mn-text)]"
                      >
                        <Pencil className="h-3 w-3" />
                      </button>

                      <button
                        type="button"
                        aria-label={`Delete ${provider.name}`}
                        onClick={() => {
                          const wasEditingDeleted =
                            form.editingId === provider.id;
                          const willBeEmpty = providers.length <= 1;
                          void deleteProvider(provider.id)
                            .then(() => {
                              if (wasEditingDeleted) {
                                closeForm(willBeEmpty);
                              }
                            })
                            .catch(() => {});
                        }}
                        className="rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] p-1.5 text-[var(--mn-muted)] transition-colors hover:border-red-500/30 hover:bg-red-500/10 hover:text-red-600 dark:hover:text-red-400"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  </div>

                  {testRes && (
                    <div
                      role="status"
                      className={`mt-2.5 flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] ${
                        testRes.ok
                          ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                          : "bg-red-500/10 text-red-700 dark:text-red-300"
                      }`}
                    >
                      {testRes.ok ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                      ) : (
                        <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                      )}
                      <span>
                        {testRes.message}
                        {testRes.latency_ms > 0
                          ? ` (${testRes.latency_ms}ms)`
                          : ""}
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )
      )}

      {/* Add / Edit Provider Form */}
      {showForm && (
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="space-y-4 rounded-xl border border-[var(--mn-border)] bg-[var(--mn-elevated)]/50 p-4"
        >
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-semibold">
              {form.editingId ? "Edit Provider Profile" : "New Provider Profile"}
            </h4>
            {providers.length > 0 && (
              <button
                type="button"
                onClick={() => closeForm(false)}
                className="text-xs text-[var(--mn-muted)] transition-colors hover:text-[var(--mn-text)]"
              >
                Cancel
              </button>
            )}
          </div>

          {!form.editingId && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-[var(--mn-muted)]">
                Quick Presets
              </div>
              <div className="flex flex-wrap gap-1.5">
                {PROVIDER_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => applyPreset(preset)}
                    className="rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1 text-[11px] transition-colors hover:border-[var(--mn-border-strong)] hover:bg-[var(--mn-hover)]"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block space-y-1 text-xs">
              <span className="font-medium">Profile Name</span>
              <input
                type="text"
                value={form.name}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, name: e.target.value }))
                }
                placeholder="e.g. DeepSeek Chat"
                required
                className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1.5 text-xs transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
              />
            </label>

            <label className="block space-y-1 text-xs">
              <span className="font-medium">API Format</span>
              <select
                value={form.kind}
                onChange={(e) => {
                  const nextKind = e.target.value as LlmProviderKind;
                  setForm((prev) => ({ ...prev, kind: nextKind }));
                }}
                className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1.5 text-xs transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
              >
                <option value="openai_compatible">OpenAI Compatible</option>
                <option value="anthropic">Anthropic Messages</option>
              </select>
            </label>

            <label className="block space-y-1 text-xs sm:col-span-2">
              <span className="font-medium">Base URL</span>
              <input
                type="url"
                value={form.baseUrl}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, baseUrl: e.target.value }))
                }
                placeholder="https://api.openai.com/v1"
                required
                className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1.5 font-mono text-xs transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
              />
            </label>

            <label className="block space-y-1 text-xs">
              <span className="font-medium">Model ID</span>
              <input
                type="text"
                value={form.modelId}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, modelId: e.target.value }))
                }
                placeholder="gpt-4o"
                required
                className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1.5 font-mono text-xs transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
              />
            </label>

            <div className="space-y-1 text-xs">
              <label className="block space-y-1">
                <span className="font-medium">API Key</span>
                <input
                  type="password"
                  autoComplete="off"
                  disabled={form.clearStoredKey}
                  value={form.apiKey}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, apiKey: e.target.value }))
                  }
                  placeholder={
                    form.hasExistingKey && !form.clearStoredKey
                      ? "•••••••• (leave blank to keep stored key)"
                      : form.kind === "openai_compatible"
                        ? "Optional for local Ollama / LM Studio"
                        : "sk-ant-..."
                  }
                  className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1.5 font-mono text-xs transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none disabled:opacity-50"
                />
              </label>
              {form.hasExistingKey && (
                <label className="inline-flex items-center gap-1.5 text-[11px] text-[var(--mn-muted)]">
                  <input
                    type="checkbox"
                    checked={form.clearStoredKey}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        clearStoredKey: e.target.checked,
                        apiKey: e.target.checked ? "" : prev.apiKey,
                      }))
                    }
                    className="accent-[var(--mn-accent)]"
                  />
                  <span>Clear stored API key</span>
                </label>
              )}
            </div>

            <label className="block space-y-1 text-xs">
              <span className="font-medium">Context Window (optional)</span>
              <input
                type="number"
                min={1024}
                step={1024}
                value={form.contextWindow}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, contextWindow: e.target.value }))
                }
                placeholder="128000"
                className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1.5 text-xs transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
              />
            </label>

            <label className="block space-y-1 text-xs">
              <span className="font-medium">Temperature (optional)</span>
              <input
                type="number"
                min={0}
                max={2}
                step={0.1}
                value={form.temperature}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, temperature: e.target.value }))
                }
                placeholder="0.3"
                className="w-full rounded-lg border border-[var(--mn-border)] bg-[var(--mn-surface)] px-2.5 py-1.5 text-xs transition-colors focus:border-[var(--mn-accent)] focus:ring-2 focus:ring-[var(--mn-accent)]/15 focus:outline-none"
              />
            </label>
          </div>

          <div className="flex items-center justify-between pt-1">
            <label className="inline-flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={form.isDefault}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, isDefault: e.target.checked }))
                }
                className="accent-[var(--mn-accent)]"
              />
              <span>Set as default provider</span>
            </label>

            <div className="flex items-center gap-2">
              {providers.length > 0 && (
                <button
                  type="button"
                  onClick={() => closeForm(false)}
                  className="rounded-lg border border-[var(--mn-border)] px-3 py-1.5 text-xs transition-colors hover:bg-[var(--mn-hover)]"
                >
                  Cancel
                </button>
              )}
              <button
                type="submit"
                disabled={isSavingProvider}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--mn-accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--mn-accent-fg)] transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {isSavingProvider && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                )}
                <span>
                  {form.editingId ? "Update Provider" : "Save Provider"}
                </span>
              </button>
            </div>
          </div>
        </form>
      )}
    </div>
  );
}
