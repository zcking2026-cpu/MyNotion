import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as tauriApi from "../../../lib/tauri";
import { useAiStore } from "../../../stores/aiStore";
import { useEditorStore } from "../../../stores/editorStore";
import { useMcpStore } from "../../../stores/mcpStore";
import { useVaultStore } from "../../../stores/vaultStore";
import { WorkspaceLayout } from "../../workspace/WorkspaceLayout";
import { SettingsModal } from "../SettingsModal";

describe("SettingsModal, LlmSettings & aiStore", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useAiStore.getState().resetStore();
    useMcpStore.getState().resetStore();
    useVaultStore.getState().resetStore?.();
    useEditorStore.getState().clearToast();
  });

  it("saves Ollama preset with optional empty API key and tests connection cleanly", async () => {
    const providerRecord: tauriApi.LlmProviderConfig = {
      id: "ollama-1",
      name: "Ollama Local",
      kind: "openai_compatible",
      base_url: "http://localhost:11434/v1",
      model_id: "qwen2.5:14b",
      context_window: 32768,
      temperature: 0.3,
      has_api_key: false,
      is_default: true,
      created_at: 1000,
      updated_at: 1000,
    };

    let stored: tauriApi.LlmProviderConfig[] = [];
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "listLlmProviders").mockImplementation(async () => stored);
    const saveSpy = vi
      .spyOn(tauriApi, "saveLlmProvider")
      .mockImplementation(async (input) => {
        expect(input.name).toBe("Ollama Local");
        expect(input.kind).toBe("openai_compatible");
        expect(input.base_url).toBe("http://localhost:11434/v1");
        expect(input.api_key).toBe("");
        stored = [providerRecord];
        return providerRecord;
      });
    const testSpy = vi
      .spyOn(tauriApi, "llmTestConnection")
      .mockResolvedValue({
        ok: true,
        message: "Connected (3 models listed; 'qwen2.5:14b' verified)",
        latency_ms: 42,
      });

    render(<SettingsModal open={true} onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Ollama (Local)")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("Ollama (Local)"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save Provider" }));
    });

    expect(saveSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.getByText("No API Key")).toBeTruthy();
      expect(screen.getByRole("button", { name: /Test Connection/i })).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Test Connection/i }));
    });

    expect(testSpy).toHaveBeenCalledWith("ollama-1");
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("42ms");
    });

    // Switch to MCP tab
    await act(async () => {
      fireEvent.click(screen.getByRole("tab", { name: "MCP Servers" }));
    });
    expect(screen.getByText(/Global MCP Server configuration/i)).toBeTruthy();
  });

  it("preserves stored API key when editing without entering a new key, and allows switching active provider", async () => {
    const openai: tauriApi.LlmProviderConfig = {
      id: "p-openai",
      name: "OpenAI",
      kind: "openai_compatible",
      base_url: "https://api.openai.com/v1",
      model_id: "gpt-4o",
      context_window: 128000,
      temperature: 0.2,
      has_api_key: true,
      is_default: true,
      created_at: 1000,
      updated_at: 1000,
    };
    const anthropic: tauriApi.LlmProviderConfig = {
      id: "p-ant",
      name: "Anthropic Claude",
      kind: "anthropic",
      base_url: "https://api.anthropic.com",
      model_id: "claude-sonnet-4-20250514",
      context_window: 200000,
      temperature: 0.3,
      has_api_key: true,
      is_default: false,
      created_at: 2000,
      updated_at: 2000,
    };

    let list = [openai, anthropic];
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    const setGlobalSpy = vi
      .spyOn(tauriApi, "setGlobalSetting")
      .mockResolvedValue();
    vi.spyOn(tauriApi, "listLlmProviders").mockImplementation(async () => list);
    const saveSpy = vi
      .spyOn(tauriApi, "saveLlmProvider")
      .mockImplementation(async (input) => {
        const updated: tauriApi.LlmProviderConfig = {
          ...openai,
          model_id: input.model_id,
        };
        list = [updated, anthropic];
        return updated;
      });

    render(<SettingsModal open={true} onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getAllByText("API Key Stored").length).toBe(2);
    });

    // Quick switcher selects Anthropic
    const switcher = screen.getByLabelText("Active LLM provider") as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(switcher, { target: { value: "p-ant" } });
    });
    expect(useAiStore.getState().activeProviderId).toBe("p-ant");
    expect(setGlobalSpy).toHaveBeenCalledWith("ai.active_provider_id", "p-ant");

    // Edit OpenAI without touching API key -> sends api_key: null, clear_api_key: false
    fireEvent.click(screen.getByRole("button", { name: "Edit OpenAI" }));
    const modelInput = screen.getByLabelText("Model ID");
    fireEvent.change(modelInput, { target: { value: "gpt-4.1" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Update Provider" }));
    });

    expect(saveSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "p-openai",
        model_id: "gpt-4.1",
        api_key: null,
        clear_api_key: false,
      }),
    );
  });

  it("opens SettingsModal from Sidebar Settings button inside WorkspaceLayout", async () => {
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});

    render(<WorkspaceLayout />);
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));

    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "Settings" })).toBeTruthy();
      expect(screen.getByRole("tab", { name: "AI Models" })).toBeTruthy();
      expect(screen.getByRole("tab", { name: "MCP Servers" })).toBeTruthy();
    });
  });

  it("resets form state when cancelling edit or deleting the currently edited last provider", async () => {
    const soleProvider: tauriApi.LlmProviderConfig = {
      id: "p-sole",
      name: "OpenAI Sole",
      kind: "openai_compatible",
      base_url: "https://api.openai.com/v1",
      model_id: "gpt-4o",
      context_window: 128000,
      temperature: 0.2,
      has_api_key: true,
      is_default: true,
      created_at: 1000,
      updated_at: 1000,
    };

    let currentList = [soleProvider];
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "listLlmProviders").mockImplementation(
      async () => currentList,
    );
    vi.spyOn(tauriApi, "deleteLlmProvider").mockImplementation(async (id) => {
      currentList = currentList.filter((p) => p.id !== id);
    });

    render(<SettingsModal open={true} onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Edit OpenAI Sole" })).toBeTruthy();
    });

    // 1. Edit, type a secret in API Key, and click Cancel -> form state & apiKey are scrubbed
    fireEvent.click(screen.getByRole("button", { name: "Edit OpenAI Sole" }));
    const apiKeyInput = screen.getByLabelText("API Key") as HTMLInputElement;
    fireEvent.change(apiKeyInput, { target: { value: "sk-temporary-typed" } });
    expect(apiKeyInput.value).toBe("sk-temporary-typed");

    fireEvent.click(screen.getAllByRole("button", { name: "Cancel" })[0]);
    fireEvent.click(screen.getByRole("button", { name: /Add Provider/i }));
    expect((screen.getByLabelText("API Key") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("Profile Name") as HTMLInputElement).value).toBe("");
    expect(screen.getByText("New Provider Profile")).toBeTruthy();

    // 2. Edit the sole remaining provider, then delete it -> auto-shown empty form is clean (not stale edit)
    fireEvent.click(screen.getByRole("button", { name: "Edit OpenAI Sole" }));
    expect(screen.getByText("Edit Provider Profile")).toBeTruthy();
    expect(screen.getByText("Clear stored API key")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Delete OpenAI Sole" }));
    });

    await waitFor(() => {
      expect(screen.getByText("New Provider Profile")).toBeTruthy();
    });
    expect(screen.queryByText("Edit Provider Profile")).toBeNull();
    expect(screen.queryByRole("button", { name: "Update Provider" })).toBeNull();
    expect(screen.queryByText("Clear stored API key")).toBeNull();
    expect(screen.getByText("Quick Presets")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save Provider" })).toBeTruthy();
    expect((screen.getByLabelText("Profile Name") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("API Key") as HTMLInputElement).value).toBe("");
  });
});
