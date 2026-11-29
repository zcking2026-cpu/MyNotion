import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as tauriApi from "../../../lib/tauri";
import { useMcpStore } from "../../../stores/mcpStore";
import { useVaultStore } from "../../../stores/vaultStore";
import { McpSettings } from "../McpSettings";
import { SettingsModal } from "../SettingsModal";

describe("McpSettings & useMcpStore", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useMcpStore.getState().resetStore();
    useVaultStore.getState().resetStore();
  });

  it("test_mcp_settings_switches_between_form_and_json_and_masks_secrets", async () => {
    let configJson = JSON.stringify(
      {
        mcpServers: {
          gh: {
            name: "GitHub",
            url: "https://api.example/mcp",
            authType: "headers",
            headers: {
              Authorization: "Bearer ${secret:mcp:gh:header:Authorization}",
            },
            env: {
              GITHUB_TOKEN: "${secret:mcp:gh:env:GITHUB_TOKEN}",
              LOG_LEVEL: "info",
            },
          },
        },
      },
      null,
      2,
    );

    let servers: tauriApi.McpServerStatusInfo[] = [
      {
        id: "gh",
        name: "GitHub",
        transport: "http",
        enabled: true,
        vault_enabled: null,
        effective_enabled: true,
        command: null,
        args: [],
        env: {
          GITHUB_TOKEN: "${secret:mcp:gh:env:GITHUB_TOKEN}",
          LOG_LEVEL: "info",
        },
        url: "https://api.example/mcp",
        headers: {
          Authorization: "Bearer ${secret:mcp:gh:header:Authorization}",
        },
        auth_type: "headers",
        oauth_client_id: null,
        oauth_authenticated: false,
        status: "disconnected",
        error: null,
        protocol_version: null,
        server_info: null,
        tool_count: 0,
        resource_count: 0,
        prompt_count: 0,
      },
    ];

    vi.spyOn(tauriApi, "mcpGetConfigJson").mockImplementation(
      async () => configJson,
    );
    vi.spyOn(tauriApi, "mcpListServers").mockImplementation(async () => servers);
    vi.spyOn(tauriApi, "mcpGetVaultOverrides").mockResolvedValue([]);
    vi.spyOn(tauriApi, "mcpListCapabilities").mockResolvedValue({
      tools: [],
      resources: [],
      resource_templates: [],
      prompts: [],
    });
    vi.spyOn(tauriApi, "listToolApprovalPolicies").mockResolvedValue([]);

    const saveJsonSpy = vi
      .spyOn(tauriApi, "mcpSaveConfigJson")
      .mockImplementation(async (rawJson) => {
        const parsed = JSON.parse(rawJson) as {
          mcpServers: Record<string, Record<string, unknown>>;
        };
        if (!parsed.mcpServers.demo) {
          const ghEntry = parsed.mcpServers.gh as { name?: string };
          servers = servers.map((s) =>
            s.id === "gh" ? { ...s, name: ghEntry.name ?? s.name } : s,
          );
          configJson = rawJson;
          return servers;
        }

        configJson = JSON.stringify(
          {
            mcpServers: {
              ...parsed.mcpServers,
              demo: {
                command: "npx",
                args: ["-y", "demo-mcp"],
                env: {
                  API_KEY: "${secret:mcp:demo:env:API_KEY}",
                },
              },
            },
          },
          null,
          2,
        );
        servers = [
          ...servers,
          {
            id: "demo",
            name: "demo",
            transport: "stdio",
            enabled: true,
            vault_enabled: null,
            effective_enabled: true,
            command: "npx",
            args: ["-y", "demo-mcp"],
            env: {
              API_KEY: "${secret:mcp:demo:env:API_KEY}",
            },
            url: null,
            headers: {},
            auth_type: "none",
            oauth_client_id: null,
            oauth_authenticated: false,
            status: "disconnected",
            error: null,
            protocol_version: null,
            server_info: null,
            tool_count: 0,
            resource_count: 0,
            prompt_count: 0,
          },
        ];
        return servers;
      });

    useVaultStore.setState({
      vaultPath: "D:/VaultA",
      vaultHash: "hash-a",
    });

    const { container } = render(<McpSettings />);

    await waitFor(() => {
      expect(screen.getByText("GitHub")).toBeTruthy();
    });

    // Visual Form masks ${secret:...} placeholders and does NOT render raw placeholder text
    expect(container.textContent).not.toContain("${secret:mcp:gh:env:GITHUB_TOKEN}");
    expect(container.textContent).not.toContain("${secret:mcp:gh:header:Authorization}");
    expect(screen.getAllByText(/Secret Masked/i).length).toBeGreaterThanOrEqual(2);

    // Editing in Visual Form preserves masked input without exposing placeholder
    fireEvent.click(screen.getByRole("button", { name: "Edit GitHub" }));
    const inputs = Array.from(container.querySelectorAll("input"));
    for (const inp of inputs) {
      expect(inp.value).not.toContain("${secret:");
    }

    // Saving in Visual Form without touching masked secret preserves `${secret:...}` placeholder intact
    fireEvent.change(screen.getByLabelText("Display Name"), {
      target: { value: "GitHub Cloud" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Update Server" }));
    });
    expect(saveJsonSpy).toHaveBeenCalledTimes(1);
    const preservedPayload = JSON.parse(saveJsonSpy.mock.calls[0][0]) as {
      mcpServers: Record<string, { env?: Record<string, string>; headers?: Record<string, string>; name?: string }>;
    };
    expect(preservedPayload.mcpServers.gh.name).toBe("GitHub Cloud");
    expect(preservedPayload.mcpServers.gh.env?.GITHUB_TOKEN).toBe(
      "${secret:mcp:gh:env:GITHUB_TOKEN}",
    );
    expect(preservedPayload.mcpServers.gh.headers?.Authorization).toBe(
      "Bearer ${secret:mcp:gh:header:Authorization}",
    );
    saveJsonSpy.mockClear();

    // Switch to Raw JSON editor
    fireEvent.click(screen.getByRole("button", { name: /Raw JSON/i }));
    const jsonEditor = screen.getByLabelText("Raw MCP configuration JSON") as HTMLTextAreaElement;
    expect(jsonEditor.value).toContain('"mcpServers"');
    expect(jsonEditor.value).toContain("${secret:mcp:gh:env:GITHUB_TOKEN}");

    // Update JSON with a new stdio server containing a plaintext secret to be extracted in Rust
    const nextRawJson = JSON.stringify(
      {
        mcpServers: {
          gh: {
            name: "GitHub",
            url: "https://api.example/mcp",
            authType: "headers",
            headers: {
              Authorization: "Bearer ${secret:mcp:gh:header:Authorization}",
            },
            env: {
              GITHUB_TOKEN: "${secret:mcp:gh:env:GITHUB_TOKEN}",
              LOG_LEVEL: "info",
            },
          },
          demo: {
            command: "npx",
            args: ["-y", "demo-mcp"],
            env: {
              API_KEY: "plain_secret_123",
            },
          },
        },
      },
      null,
      2,
    );

    fireEvent.change(jsonEditor, { target: { value: nextRawJson } });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Save JSON/i }));
    });

    expect(saveJsonSpy).toHaveBeenCalledTimes(1);
    expect(saveJsonSpy).toHaveBeenCalledWith(nextRawJson);

    // Raw JSON refreshes to sanitized ${secret:...} placeholder
    await waitFor(() => {
      expect(jsonEditor.value).toContain("${secret:mcp:demo:env:API_KEY}");
    });
    expect(jsonEditor.value).not.toContain("plain_secret_123");

    // Switch back to Visual Form -> demo appears and API_KEY is masked
    fireEvent.click(screen.getByRole("button", { name: /Visual Form/i }));
    await waitFor(() => {
      expect(screen.getByText("demo")).toBeTruthy();
    });
    expect(container.textContent).not.toContain("plain_secret_123");
    expect(container.textContent).not.toContain("${secret:mcp:demo:env:API_KEY}");
  });

  it("handles OAuth login/logout, capability inspector policies, and Vault-switch isolation", async () => {
    let oauthAuthed = false;
    let status: tauriApi.McpConnectionState = "auth_required";
    let vaultOverride: boolean | null = null;
    let currentVault = "A";

    const buildServer = (): tauriApi.McpServerStatusInfo => ({
      id: "linear",
      name: "Linear",
      transport: "http",
      enabled: true,
      vault_enabled: vaultOverride,
      effective_enabled: vaultOverride ?? true,
      command: null,
      args: [],
      env: {},
      url: "https://mcp.linear.app/mcp",
      headers: {},
      auth_type: "oauth",
      oauth_client_id: "cid-1",
      oauth_authenticated: oauthAuthed,
      status,
      error: status === "auth_required" ? "OAuth authorization required" : null,
      protocol_version: status === "connected" ? "2025-03-26" : null,
      server_info: null,
      tool_count: status === "connected" ? 1 : 0,
      resource_count: status === "connected" ? 1 : 0,
      prompt_count: status === "connected" ? 1 : 0,
    });

    const capsSnapshot: tauriApi.McpCapabilitiesSnapshot = {
      tools: [
        {
          server_id: "linear",
          server_name: "Linear",
          name: "create_issue",
          namespaced_name: "mcp__linear__create_issue",
          description: "Create a Linear issue",
          input_schema: { type: "object", properties: { title: { type: "string" } } },
        },
      ],
      resources: [
        {
          server_id: "linear",
          server_name: "Linear",
          uri: "linear://issues/active",
          name: "Active Issues",
          description: "Open sprint issues",
          mime_type: "application/json",
        },
      ],
      resource_templates: [],
      prompts: [
        {
          server_id: "linear",
          server_name: "Linear",
          name: "triage",
          description: "Triage bug report",
          arguments: [{ name: "issue_id", description: "Issue ID", required: true }],
        },
      ],
    };

    vi.spyOn(tauriApi, "mcpGetConfigJson").mockResolvedValue(
      JSON.stringify({
        mcpServers: {
          linear: {
            name: "Linear",
            url: "https://mcp.linear.app/mcp",
            authType: "oauth",
            oauthClientId: "cid-1",
          },
        },
      }),
    );
    vi.spyOn(tauriApi, "mcpListServers").mockImplementation(async () => [buildServer()]);
    vi.spyOn(tauriApi, "mcpGetVaultOverrides").mockImplementation(async () =>
      vaultOverride === null
        ? []
        : [{ server_id: "linear", enabled: vaultOverride, updated_at: 1000 }],
    );
    vi.spyOn(tauriApi, "mcpListCapabilities").mockImplementation(async (onlyVaultEnabled) => {
      if (status !== "connected") {
        return { tools: [], resources: [], resource_templates: [], prompts: [] };
      }
      if (onlyVaultEnabled && vaultOverride === false) {
        return { tools: [], resources: [], resource_templates: [], prompts: [] };
      }
      return capsSnapshot;
    });
    vi.spyOn(tauriApi, "listToolApprovalPolicies").mockImplementation(async () =>
      currentVault === "A"
        ? [{ tool_id: "mcp__linear__create_issue", policy: "ask", updated_at: 1000 }]
        : [
            {
              tool_id: "mcp__linear__create_issue",
              policy: "always_allow",
              updated_at: 2000,
            },
          ],
    );

    const oauthLoginSpy = vi
      .spyOn(tauriApi, "mcpOauthLogin")
      .mockImplementation(async () => {
        oauthAuthed = true;
        status = "connected";
        return buildServer();
      });
    const oauthLogoutSpy = vi
      .spyOn(tauriApi, "mcpOauthLogout")
      .mockImplementation(async () => {
        oauthAuthed = false;
        status = "disconnected";
        return buildServer();
      });
    const disconnectSpy = vi.spyOn(tauriApi, "mcpDisconnect");
    const setOverrideSpy = vi
      .spyOn(tauriApi, "mcpSetVaultOverride")
      .mockImplementation(async (_id, enabled) => {
        vaultOverride = enabled;
      });
    const setPolicySpy = vi
      .spyOn(tauriApi, "setToolApprovalPolicy")
      .mockResolvedValue();

    useVaultStore.setState({ vaultPath: "D:/VaultA", vaultHash: "hash-a" });

    render(<SettingsModal open={true} initialTab="mcp" onClose={vi.fn()} />);

    const authBtn = await screen.findByRole("button", {
      name: /Connect & Authorize/i,
    });
    expect(screen.getByText(/Auth Required/i)).toBeTruthy();

    await act(async () => {
      fireEvent.click(authBtn);
    });
    expect(oauthLoginSpy).toHaveBeenCalledWith("linear");

    await waitFor(() => {
      expect(screen.getByText(/^Connected$/i)).toBeTruthy();
      expect(screen.getByRole("button", { name: /Re-authorize/i })).toBeTruthy();
      expect(screen.getByRole("button", { name: /Sign Out/i })).toBeTruthy();
    });

    // Capability Inspector lists tool, resource, prompt
    expect(screen.getByText("mcp__linear__create_issue")).toBeTruthy();
    expect(screen.getByText("Active Issues")).toBeTruthy();
    expect(screen.getByText("/triage")).toBeTruthy();

    // Update per-vault tool policy
    const policySelect = screen.getByLabelText(
      "Approval policy for mcp__linear__create_issue",
    ) as HTMLSelectElement;
    expect(policySelect.value).toBe("ask");
    await act(async () => {
      fireEvent.change(policySelect, { target: { value: "always_allow" } });
    });
    expect(setPolicySpy).toHaveBeenCalledWith(
      "mcp__linear__create_issue",
      "always_allow",
    );

    // Disable server in Vault A
    const vaultToggle = screen.getByLabelText(
      "Enable Linear in active Vault",
    ) as HTMLInputElement;
    expect(vaultToggle.checked).toBe(true);
    await act(async () => {
      fireEvent.click(vaultToggle);
    });
    expect(setOverrideSpy).toHaveBeenCalledWith("linear", false);
    expect(useMcpStore.getState().activeCapabilities.tools).toHaveLength(0);

    // Switch to Vault B: global server remains connected (disconnect NOT called), Vault B overrides & policies reload!
    currentVault = "B";
    vaultOverride = null;
    await act(async () => {
      useVaultStore.setState({ vaultPath: "D:/VaultB", vaultHash: "hash-b" });
      await useMcpStore.getState().syncVaultContext("hash-b");
    });

    expect(disconnectSpy).not.toHaveBeenCalled();
    expect(useMcpStore.getState().servers[0]?.status).toBe("connected");
    expect(useMcpStore.getState().servers[0]?.effective_enabled).toBe(true);
    expect(useMcpStore.getState().activeCapabilities.tools).toHaveLength(1);
    expect(
      useMcpStore.getState().toolPolicies["mcp__linear__create_issue"],
    ).toBe("always_allow");

    // Sign Out removes OAuth token
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Sign Out/i }));
    });
    expect(oauthLogoutSpy).toHaveBeenCalledWith("linear");
  });

  it("resets loading/saving flags and activeCapabilities cleanly on mid-flight Vault switch or close", async () => {
    const staleTool: tauriApi.McpTool = {
      server_id: "s1",
      server_name: "S1",
      name: "vault_a_tool",
      namespaced_name: "mcp__s1__vault_a_tool",
      description: "Vault A only tool",
      input_schema: { type: "object", properties: {} },
    };

    useMcpStore.setState({
      activeVaultKey: "hash-a",
      activeCapabilities: {
        tools: [staleTool],
        resources: [],
        resource_templates: [],
        prompts: [],
      },
    });

    // 1. Mid-flight loadAll + saveConfigJson interrupted by syncVaultContext("hash-b")
    const pendingLoads: Array<(v: string) => void> = [];
    vi.spyOn(tauriApi, "mcpGetConfigJson").mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          pendingLoads.push(resolve);
        }),
    ).mockResolvedValue('{"mcpServers":{}}');
    vi.spyOn(tauriApi, "mcpListServers").mockResolvedValue([]);
    vi.spyOn(tauriApi, "mcpGetVaultOverrides").mockResolvedValue([]);
    vi.spyOn(tauriApi, "mcpListCapabilities").mockResolvedValue({
      tools: [],
      resources: [],
      resource_templates: [],
      prompts: [],
    });
    vi.spyOn(tauriApi, "listToolApprovalPolicies").mockResolvedValue([]);

    const pendingSaves: Array<(v: tauriApi.McpServerStatusInfo[]) => void> = [];
    vi.spyOn(tauriApi, "mcpSaveConfigJson").mockImplementation(
      () =>
        new Promise((resolve) => {
          pendingSaves.push(resolve);
        }),
    );

    const loadPromise = useMcpStore.getState().loadAll();
    const savePromise = useMcpStore
      .getState()
      .saveConfigJson('{"mcpServers":{}}');
    expect(useMcpStore.getState().isLoading).toBe(true);
    expect(useMcpStore.getState().isSavingConfig).toBe(true);

    // Switch Vault before loadAll & saveConfigJson finish:
    // activeCapabilities must clear immediately before async fetches resolve.
    const switchPromise = useMcpStore.getState().syncVaultContext("hash-b");
    expect(useMcpStore.getState().activeVaultKey).toBe("hash-b");
    expect(useMcpStore.getState().activeCapabilities.tools).toEqual([]);
    expect(useMcpStore.getState().isLoading).toBe(false);

    for (const resolve of pendingLoads) {
      resolve('{"mcpServers":{}}');
    }
    for (const resolve of pendingSaves) {
      resolve([]);
    }
    await Promise.all([loadPromise, savePromise, switchPromise]);

    expect(useMcpStore.getState().isLoading).toBe(false);
    expect(useMcpStore.getState().isSavingConfig).toBe(false);

    // 2. Closing Vault while connectServer capability refresh is in flight never leaks Vault caps into null Vault
    const srvInfo: tauriApi.McpServerStatusInfo = {
      id: "s1",
      name: "S1",
      transport: "stdio",
      enabled: true,
      vault_enabled: null,
      effective_enabled: true,
      command: "node",
      args: [],
      env: {},
      url: null,
      headers: {},
      auth_type: "none",
      oauth_client_id: null,
      oauth_authenticated: false,
      status: "connected",
      error: null,
      protocol_version: "2025-03-26",
      server_info: null,
      tool_count: 1,
      resource_count: 0,
      prompt_count: 0,
    };
    vi.spyOn(tauriApi, "mcpConnect").mockResolvedValue(srvInfo);

    const pendingCaps: Array<(c: tauriApi.McpCapabilitiesSnapshot) => void> = [];
    vi.spyOn(tauriApi, "mcpListCapabilities").mockImplementation(
      async (onlyVaultEnabled) => {
        if (onlyVaultEnabled) {
          return new Promise((resolve) => {
            pendingCaps.push(resolve);
          });
        }
        return {
          tools: [staleTool],
          resources: [],
          resource_templates: [],
          prompts: [],
        };
      },
    );

    const connectPromise = useMcpStore.getState().connectServer("s1");
    await vi.waitFor(() => {
      expect(pendingCaps.length).toBeGreaterThan(0);
    });

    // Close Vault mid-refresh
    const closePromise = useMcpStore.getState().syncVaultContext(null);
    for (const resolve of pendingCaps) {
      resolve({
        tools: [staleTool],
        resources: [],
        resource_templates: [],
        prompts: [],
      });
    }

    await Promise.all([connectPromise, closePromise]);
    expect(useMcpStore.getState().activeVaultKey).toBeNull();
    expect(useMcpStore.getState().activeCapabilities.tools).toEqual([]);
    expect(useMcpStore.getState().busyServerIds).toEqual({});
  });

  it("preserves unsaved Visual Form drafts across server status updates and handles IPC failures without unhandled rejections", async () => {
    const existingServer: tauriApi.McpServerStatusInfo = {
      id: "gh",
      name: "GitHub",
      transport: "stdio",
      enabled: true,
      vault_enabled: null,
      effective_enabled: true,
      command: "npx",
      args: ["-y", "gh-mcp"],
      env: {},
      url: null,
      headers: {},
      auth_type: "none",
      oauth_client_id: null,
      oauth_authenticated: false,
      status: "disconnected",
      error: null,
      protocol_version: null,
      server_info: null,
      tool_count: 0,
      resource_count: 0,
      prompt_count: 0,
    };

    const initialJson = JSON.stringify(
      {
        mcpServers: {
          gh: {
            name: "GitHub",
            command: "npx",
            args: ["-y", "gh-mcp"],
          },
        },
      },
      null,
      2,
    );

    let connected = false;
    vi.spyOn(tauriApi, "mcpGetConfigJson").mockResolvedValue(initialJson);
    vi.spyOn(tauriApi, "mcpListServers").mockImplementation(async () => [
      { ...existingServer, status: connected ? "connected" : "disconnected" },
    ]);
    vi.spyOn(tauriApi, "mcpGetVaultOverrides").mockResolvedValue([]);
    vi.spyOn(tauriApi, "mcpListCapabilities").mockResolvedValue({
      tools: [],
      resources: [],
      resource_templates: [],
      prompts: [],
    });
    vi.spyOn(tauriApi, "listToolApprovalPolicies").mockResolvedValue([]);

    const connectSpy = vi
      .spyOn(tauriApi, "mcpConnect")
      .mockRejectedValueOnce(new Error("Connection refused by demo process"))
      .mockImplementationOnce(async () => {
        connected = true;
        return { ...existingServer, status: "connected" };
      });

    useVaultStore.setState({ vaultPath: "D:/VaultA", vaultHash: "hash-a" });
    render(<McpSettings />);

    await waitFor(() => {
      expect(screen.getByText("GitHub")).toBeTruthy();
    });

    // Switch to Raw JSON, add an unsaved server, and switch back to Visual Form without saving
    fireEvent.click(screen.getByRole("button", { name: /Raw JSON/i }));
    const jsonEditor = screen.getByLabelText(
      "Raw MCP configuration JSON",
    ) as HTMLTextAreaElement;
    fireEvent.change(jsonEditor, {
      target: {
        value: JSON.stringify(
          {
            mcpServers: {
              gh: { name: "GitHub", command: "npx", args: ["-y", "gh-mcp"] },
              unsaved_srv: { name: "Unsaved Draft Server", command: "node" },
            },
          },
          null,
          2,
        ),
      },
    });
    fireEvent.click(screen.getByRole("button", { name: /Visual Form/i }));

    expect(screen.getByText("Unsaved Draft Server")).toBeTruthy();

    // Triggering a failing Connect catches error cleanly into UI alert and preserves unsaved draft!
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: /^Connect$/i })[0]);
    });
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain(
      "Connection refused by demo process",
    );
    expect(screen.getByText("Unsaved Draft Server")).toBeTruthy();

    // Triggering a successful Connect updates status on GitHub and STILL preserves unsaved draft!
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: /^Connect$/i })[0]);
    });
    await waitFor(() => {
      expect(screen.getByText(/^Connected$/i)).toBeTruthy();
    });
    expect(screen.getByText("Unsaved Draft Server")).toBeTruthy();
  });
});
