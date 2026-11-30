import type { NoteSummary } from "../../components/editor/types";
import type { VaultTreeNode } from "../tauri";
import type { ExternalToolExecutionOutput } from "./agentLoop";
import type { ToolDefinition } from "./types";

export const ALWAYS_CONFIRM_TOOL_NAMES: ReadonlySet<string> = new Set([
  "delete_note",
]);

export const APP_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "app_get_workspace_state",
    description:
      "Inspect live MyNotion workspace state: active vault name/path, open tabs, active note, favorites, root folders, theme, tabs mode, version retention limit, drawer state, and active folder view.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    mutating: false,
    default_policy: "always_allow",
    source: "app",
  },
  {
    name: "app_open_note",
    description:
      "Open a note in the editor after the current AI turn finishes. Validates the note exists in the active Vault immediately while preserving AI Hub in navigation history.",
    parameters: {
      type: "object",
      properties: {
        rel_path: {
          type: "string",
          description:
            "Vault-relative .md path, note stem, or [[wikilink]] of the note to open.",
        },
        pane: {
          type: "string",
          enum: ["primary", "split"],
          description: "Target editor pane (default 'primary').",
        },
      },
      required: ["rel_path"],
      additionalProperties: false,
    },
    mutating: false,
    default_policy: "always_allow",
    source: "app",
  },
  {
    name: "app_open_folder_view",
    description:
      "Open a folder's Table or Kanban database view after the current AI turn finishes (use '' for Vault root).",
    parameters: {
      type: "object",
      properties: {
        folder_rel: {
          type: "string",
          description:
            "Vault-relative folder path (e.g. 'Projects/Q3' or '' for Vault root).",
        },
        mode: {
          type: "string",
          enum: ["table", "kanban"],
          description: "Database layout mode to open.",
        },
      },
      required: ["folder_rel", "mode"],
      additionalProperties: false,
    },
    mutating: false,
    default_policy: "always_allow",
    source: "app",
  },
  {
    name: "app_toggle_favorite",
    description:
      "Star or unstar a note in the active Vault favorites list immediately (idempotent when 'favorite' boolean is provided).",
    parameters: {
      type: "object",
      properties: {
        rel_path: {
          type: "string",
          description: "Vault-relative .md path of the note to star/unstar.",
        },
        favorite: {
          type: "boolean",
          description:
            "Optional target state: true to star, false to unstar. Omit to toggle.",
        },
      },
      required: ["rel_path"],
      additionalProperties: false,
    },
    mutating: false,
    default_policy: "always_allow",
    source: "app",
  },
  {
    name: "app_set_ui_preferences",
    description:
      "Update MyNotion appearance and layout preferences immediately (theme, tabs mode, left sidebar, right drawer, or version retention limit).",
    parameters: {
      type: "object",
      properties: {
        theme: {
          type: "string",
          enum: ["light", "dark"],
          description: "Application theme.",
        },
        tabs_enabled: {
          type: "boolean",
          description: "Enable or disable multi-tab editor strip.",
        },
        sidebar_open: {
          type: "boolean",
          description: "Show or collapse the left navigation sidebar.",
        },
        right_drawer: {
          type: "string",
          enum: ["outline", "backlinks", "closed"],
          description: "Control the editor right utility drawer.",
        },
        version_retention_limit: {
          type: "integer",
          minimum: 5,
          maximum: 200,
          description: "Maximum saved note versions kept per note (5-200).",
        },
      },
      additionalProperties: false,
    },
    mutating: false,
    default_policy: "always_allow",
    source: "app",
  },
  {
    name: "app_open_modal",
    description:
      "Open the Version History, Export, or Settings modal after the current AI turn finishes.",
    parameters: {
      type: "object",
      properties: {
        modal: {
          type: "string",
          enum: ["version_history", "export", "settings"],
          description: "Modal dialog to open.",
        },
        rel_path: {
          type: "string",
          description:
            "Target note path for 'version_history' or 'export' (defaults to active note if open).",
        },
        settings_tab: {
          type: "string",
          enum: ["general", "llm", "mcp"],
          description: "Initial tab when opening Settings.",
        },
      },
      required: ["modal"],
      additionalProperties: false,
    },
    mutating: false,
    default_policy: "always_allow",
    source: "app",
  },
  {
    name: "app_navigate",
    description:
      "Navigate Back or Forward in workspace history after the current AI turn finishes.",
    parameters: {
      type: "object",
      properties: {
        direction: {
          type: "string",
          enum: ["back", "forward"],
          description: "Navigation direction.",
        },
      },
      required: ["direction"],
      additionalProperties: false,
    },
    mutating: false,
    default_policy: "always_allow",
    source: "app",
  },
];

const APP_TOOL_NAME_SET = new Set(APP_TOOL_DEFINITIONS.map((t) => t.name));

export function isAppToolName(name: string): boolean {
  return APP_TOOL_NAME_SET.has(name);
}

export type PendingPostTurnAction =
  | {
      kind: "open_note";
      relPath: string;
      title?: string;
      pane?: "primary" | "split";
    }
  | {
      kind: "open_folder_view";
      folderRel: string;
      mode: "table" | "kanban";
    }
  | {
      kind: "open_modal";
      modal: "version_history" | "export" | "settings";
      relPath?: string;
      settingsTab?: "general" | "llm" | "mcp";
    }
  | {
      kind: "navigate";
      direction: "back" | "forward";
    };

export interface AppWorkspaceStateSnapshot {
  vaultPath: string | null;
  vaultName?: string | null;
  openTabs: Array<{
    id: string;
    relPath: string;
    title: string;
    isDirty?: boolean;
  }>;
  activeTabId: string | null;
  splitTabId?: string | null;
  favorites: string[];
  notesCatalog: NoteSummary[];
  tree: VaultTreeNode[];
  activeFolderView: {
    folderRel: string;
    mode: "documents" | "table" | "kanban";
  } | null;
  aiHubOpen?: boolean;
  canNavigateBack?: boolean;
  canNavigateForward?: boolean;
  ui: {
    theme: "light" | "dark";
    tabsEnabled: boolean;
    sidebarOpen: boolean;
    rightDrawerOpen: boolean;
    rightDrawerTab: "outline" | "backlinks";
    versionRetentionLimit: number;
  };
}

export interface AppToolHost {
  getWorkspaceState: () => AppWorkspaceStateSnapshot;
  toggleFavorite: (relPath: string) => Promise<void>;
  setTheme: (theme: "light" | "dark") => Promise<void>;
  setTabsEnabled: (enabled: boolean) => Promise<void>;
  setSidebarOpen: (open: boolean) => void;
  setRightDrawerOpen: (open: boolean) => void;
  setRightDrawerTab: (tab: "outline" | "backlinks") => void;
  setVersionRetentionLimit: (limit: number) => Promise<void>;
  queuePostTurnAction: (action: PendingPostTurnAction) => void;
}

function okResult(
  summary: string,
  data: Record<string, unknown>,
): ExternalToolExecutionOutput {
  return {
    isError: false,
    summary,
    content: JSON.stringify(data),
    data,
  };
}

function errorResult(
  message: string,
  summary?: string,
): ExternalToolExecutionOutput {
  return {
    isError: true,
    summary: summary ?? message,
    content: JSON.stringify({ error: message }),
    data: { error: message },
  };
}

function normalizeRelPath(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").trim();
}

function deriveVaultName(state: AppWorkspaceStateSnapshot): string | null {
  if (state.vaultName && state.vaultName.trim()) {
    return state.vaultName.trim();
  }
  if (!state.vaultPath) {
    return null;
  }
  const clean = state.vaultPath.replace(/\\/g, "/").replace(/\/+$/g, "");
  const parts = clean.split("/").filter(Boolean);
  return parts.at(-1) ?? clean;
}

function buildWorkspaceStatePayload(
  state: AppWorkspaceStateSnapshot,
): Record<string, unknown> {
  const activeTab = state.activeTabId
    ? state.openTabs.find((t) => t.id === state.activeTabId) ?? null
    : null;
  const splitTab = state.splitTabId
    ? state.openTabs.find((t) => t.id === state.splitTabId) ?? null
    : null;

  return {
    vault_name: deriveVaultName(state),
    vault_path: state.vaultPath,
    open_tabs: state.openTabs.map((t) => ({
      id: t.id,
      rel_path: t.relPath,
      title: t.title,
      is_dirty: Boolean(t.isDirty),
    })),
    active_note: activeTab
      ? {
          rel_path: activeTab.relPath,
          title: activeTab.title,
          is_dirty: Boolean(activeTab.isDirty),
        }
      : null,
    split_note: splitTab
      ? {
          rel_path: splitTab.relPath,
          title: splitTab.title,
          is_dirty: Boolean(splitTab.isDirty),
        }
      : null,
    favorites: [...state.favorites],
    root_folders: state.tree.filter((n) => n.is_dir).map((n) => n.rel_path),
    total_notes: state.notesCatalog.length,
    active_folder_view: state.activeFolderView
      ? {
          folder_rel: state.activeFolderView.folderRel,
          mode: state.activeFolderView.mode,
        }
      : null,
    ai_hub_open: Boolean(state.aiHubOpen),
    can_navigate_back: Boolean(state.canNavigateBack),
    can_navigate_forward: Boolean(state.canNavigateForward),
    theme: state.ui.theme,
    tabs_enabled: state.ui.tabsEnabled,
    sidebar_open: state.ui.sidebarOpen,
    right_drawer: state.ui.rightDrawerOpen
      ? state.ui.rightDrawerTab
      : "closed",
    version_retention_limit: state.ui.versionRetentionLimit,
  };
}

function cleanNoteQuery(raw: string): string {
  let clean = raw.trim();
  if (clean.startsWith("[[") && clean.endsWith("]]") && clean.length >= 4) {
    clean = clean.slice(2, -2).trim();
  }
  const pipeIdx = clean.indexOf("|");
  if (pipeIdx >= 0) {
    clean = clean.slice(0, pipeIdx).trim();
  }
  const hashIdx = clean.indexOf("#");
  if (hashIdx >= 0) {
    clean = clean.slice(0, hashIdx).trim();
  }
  return normalizeRelPath(clean);
}

function resolveNoteFromState(
  rawInput: string,
  state: AppWorkspaceStateSnapshot,
):
  | { ok: true; note: { relPath: string; title: string } }
  | { ok: false; error: string } {
  const cleaned = cleanNoteQuery(rawInput);
  if (!cleaned) {
    return { ok: false, error: "Note path must not be empty." };
  }

  const candidates = new Map<string, { relPath: string; title: string; fileStem?: string }>();
  for (const item of state.notesCatalog) {
    const norm = normalizeRelPath(item.relPath);
    if (norm) {
      candidates.set(norm.toLowerCase(), {
        relPath: norm,
        title: item.title,
        fileStem: item.fileStem,
      });
    }
  }
  for (const tab of state.openTabs) {
    const norm = normalizeRelPath(tab.relPath);
    if (norm && !candidates.has(norm.toLowerCase())) {
      candidates.set(norm.toLowerCase(), {
        relPath: norm,
        title: tab.title,
      });
    }
  }

  const lower = cleaned.toLowerCase();
  const exact = candidates.get(lower);
  if (exact) {
    return { ok: true, note: exact };
  }

  if (!lower.endsWith(".md")) {
    const withMd = candidates.get(`${lower}.md`);
    if (withMd) {
      return { ok: true, note: withMd };
    }
  }

  if (!cleaned.includes("/")) {
    const stemTarget = lower.endsWith(".md") ? lower.slice(0, -3) : lower;
    const matches = Array.from(candidates.values()).filter((entry) => {
      const base = entry.relPath.split("/").at(-1)?.toLowerCase() ?? "";
      const baseNoExt = base.endsWith(".md") ? base.slice(0, -3) : base;
      const stem = entry.fileStem?.toLowerCase();
      return (
        base === lower ||
        baseNoExt === stemTarget ||
        stem === stemTarget ||
        entry.title.toLowerCase() === lower
      );
    });
    if (matches.length === 1) {
      return { ok: true, note: matches[0] };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        error: `Ambiguous note reference '${rawInput}'. Matches: ${matches
          .slice(0, 5)
          .map((m) => m.relPath)
          .join(", ")}.`,
      };
    }
  }

  return {
    ok: false,
    error: `Note '${rawInput}' was not found in the active Vault.`,
  };
}

function findFolderInTree(
  nodes: VaultTreeNode[],
  targetLower: string,
): string | null {
  for (const node of nodes) {
    if (!node.is_dir) {
      continue;
    }
    const norm = normalizeRelPath(node.rel_path);
    if (norm.toLowerCase() === targetLower) {
      return norm;
    }
    if (node.children.length > 0) {
      const nested = findFolderInTree(node.children, targetLower);
      if (nested !== null) {
        return nested;
      }
    }
  }
  return null;
}

export async function executeAppTool(
  name: string,
  args: Record<string, unknown>,
  host: AppToolHost,
): Promise<ExternalToolExecutionOutput> {
  const state = host.getWorkspaceState();

  switch (name) {
    case "app_get_workspace_state": {
      const payload = buildWorkspaceStatePayload(state);
      return okResult(
        `Inspected workspace state (${String(payload.vault_name ?? "no vault")})`,
        payload,
      );
    }

    case "app_open_note": {
      const rawPath = typeof args.rel_path === "string" ? args.rel_path : "";
      if (!rawPath.trim()) {
        return errorResult("Missing required string argument 'rel_path'.");
      }
      const paneArg = args.pane;
      if (
        paneArg !== undefined &&
        paneArg !== "primary" &&
        paneArg !== "split"
      ) {
        return errorResult(
          `Invalid pane '${String(paneArg)}'. Expected 'primary' or 'split'.`,
        );
      }
      const resolved = resolveNoteFromState(rawPath, state);
      if (!resolved.ok) {
        return errorResult(resolved.error);
      }
      const pane = paneArg ?? "primary";
      host.queuePostTurnAction({
        kind: "open_note",
        relPath: resolved.note.relPath,
        title: resolved.note.title,
        pane,
      });
      return okResult(`Queued opening note '${resolved.note.relPath}'`, {
        ok: true,
        queued: true,
        rel_path: resolved.note.relPath,
        title: resolved.note.title,
        pane,
      });
    }

    case "app_open_folder_view": {
      if (typeof args.folder_rel !== "string") {
        return errorResult(
          "Missing required string argument 'folder_rel' (use '' for Vault root).",
        );
      }
      const mode = args.mode;
      if (mode !== "table" && mode !== "kanban") {
        return errorResult(
          `Invalid folder view mode '${String(mode)}'. Expected 'table' or 'kanban'.`,
        );
      }
      const trimmed = args.folder_rel.trim();
      const normFolder =
        trimmed === "" || trimmed === "." || trimmed === "/"
          ? ""
          : normalizeRelPath(trimmed);

      let canonicalFolder = normFolder;
      if (normFolder !== "") {
        const matched = findFolderInTree(state.tree, normFolder.toLowerCase());
        if (matched === null) {
          return errorResult(
            `Folder '${normFolder}' was not found in the active Vault.`,
          );
        }
        canonicalFolder = matched;
      }

      host.queuePostTurnAction({
        kind: "open_folder_view",
        folderRel: canonicalFolder,
        mode,
      });
      return okResult(
        `Queued opening ${mode} view for '${canonicalFolder || "Vault root"}'`,
        {
          ok: true,
          queued: true,
          folder_rel: canonicalFolder,
          mode,
        },
      );
    }

    case "app_toggle_favorite": {
      const rawPath = typeof args.rel_path === "string" ? args.rel_path : "";
      if (!rawPath.trim()) {
        return errorResult("Missing required string argument 'rel_path'.");
      }
      if (args.favorite !== undefined && typeof args.favorite !== "boolean") {
        return errorResult("Argument 'favorite' must be a boolean if provided.");
      }
      const resolved = resolveNoteFromState(rawPath, state);
      if (!resolved.ok) {
        return errorResult(resolved.error);
      }
      const currentlyFavorited = state.favorites.some(
        (f) =>
          normalizeRelPath(f).toLowerCase() ===
          resolved.note.relPath.toLowerCase(),
      );
      const targetFavorite =
        typeof args.favorite === "boolean" ? args.favorite : !currentlyFavorited;

      if (targetFavorite === currentlyFavorited) {
        return okResult(
          `Note '${resolved.note.relPath}' favorite state unchanged (${currentlyFavorited})`,
          {
            ok: true,
            rel_path: resolved.note.relPath,
            favorite: currentlyFavorited,
            changed: false,
          },
        );
      }

      await host.toggleFavorite(resolved.note.relPath);
      return okResult(
        `${targetFavorite ? "Starred" : "Unstarred"} '${resolved.note.relPath}'`,
        {
          ok: true,
          rel_path: resolved.note.relPath,
          favorite: targetFavorite,
          changed: true,
        },
      );
    }

    case "app_set_ui_preferences": {
      const hasTheme = args.theme !== undefined;
      const hasTabs = args.tabs_enabled !== undefined;
      const hasSidebar = args.sidebar_open !== undefined;
      const hasDrawer = args.right_drawer !== undefined;
      const hasLimit = args.version_retention_limit !== undefined;

      if (!hasTheme && !hasTabs && !hasSidebar && !hasDrawer && !hasLimit) {
        return errorResult("Provide at least one UI preference to update.");
      }
      if (hasTheme && args.theme !== "light" && args.theme !== "dark") {
        return errorResult(
          `Invalid theme '${String(args.theme)}'. Expected 'light' or 'dark'.`,
        );
      }
      if (hasTabs && typeof args.tabs_enabled !== "boolean") {
        return errorResult("Argument 'tabs_enabled' must be a boolean.");
      }
      if (hasSidebar && typeof args.sidebar_open !== "boolean") {
        return errorResult("Argument 'sidebar_open' must be a boolean.");
      }
      if (
        hasDrawer &&
        args.right_drawer !== "outline" &&
        args.right_drawer !== "backlinks" &&
        args.right_drawer !== "closed"
      ) {
        return errorResult(
          `Invalid right_drawer '${String(args.right_drawer)}'. Expected 'outline', 'backlinks', or 'closed'.`,
        );
      }
      if (
        hasLimit &&
        (typeof args.version_retention_limit !== "number" ||
          !Number.isFinite(args.version_retention_limit) ||
          args.version_retention_limit < 5 ||
          args.version_retention_limit > 200)
      ) {
        return errorResult(
          "Argument 'version_retention_limit' must be a number between 5 and 200.",
        );
      }

      if (hasTheme) {
        await host.setTheme(args.theme as "light" | "dark");
      }
      if (hasTabs) {
        await host.setTabsEnabled(args.tabs_enabled as boolean);
      }
      if (hasSidebar) {
        host.setSidebarOpen(args.sidebar_open as boolean);
      }
      if (hasDrawer) {
        if (args.right_drawer === "closed") {
          host.setRightDrawerOpen(false);
        } else {
          host.setRightDrawerTab(args.right_drawer as "outline" | "backlinks");
          host.setRightDrawerOpen(true);
        }
      }
      if (hasLimit) {
        await host.setVersionRetentionLimit(
          Math.round(args.version_retention_limit as number),
        );
      }

      const updated = host.getWorkspaceState().ui;
      return okResult("Updated UI preferences", {
        ok: true,
        theme: updated.theme,
        tabs_enabled: updated.tabsEnabled,
        sidebar_open: updated.sidebarOpen,
        right_drawer: updated.rightDrawerOpen
          ? updated.rightDrawerTab
          : "closed",
        version_retention_limit: updated.versionRetentionLimit,
      });
    }

    case "app_open_modal": {
      const modal = args.modal;
      if (
        modal !== "version_history" &&
        modal !== "export" &&
        modal !== "settings"
      ) {
        return errorResult(
          `Invalid modal '${String(modal)}'. Expected 'version_history', 'export', or 'settings'.`,
        );
      }

      if (
        args.settings_tab !== undefined &&
        args.settings_tab !== "general" &&
        args.settings_tab !== "llm" &&
        args.settings_tab !== "mcp"
      ) {
        return errorResult(
          `Invalid settings_tab '${String(args.settings_tab)}'. Expected 'general', 'llm', or 'mcp'.`,
        );
      }
      const settingsTab = args.settings_tab as
        | "general"
        | "llm"
        | "mcp"
        | undefined;

      let resolvedRelPath: string | undefined;
      if (modal === "version_history" || modal === "export") {
        const rawRel = typeof args.rel_path === "string" ? args.rel_path : "";
        if (rawRel.trim()) {
          const resolved = resolveNoteFromState(rawRel, state);
          if (!resolved.ok) {
            return errorResult(resolved.error);
          }
          resolvedRelPath = resolved.note.relPath;
        } else {
          const activeTab = state.activeTabId
            ? state.openTabs.find((t) => t.id === state.activeTabId) ?? null
            : null;
          if (!activeTab) {
            return errorResult(
              `Specify 'rel_path' or open a note before opening '${modal}'.`,
            );
          }
          resolvedRelPath = activeTab.relPath;
        }
      }

      host.queuePostTurnAction({
        kind: "open_modal",
        modal,
        relPath: resolvedRelPath,
        settingsTab,
      });
      return okResult(`Queued opening '${modal}' modal`, {
        ok: true,
        queued: true,
        modal,
        rel_path: resolvedRelPath ?? null,
        settings_tab: settingsTab ?? null,
      });
    }

    case "app_navigate": {
      const direction = args.direction;
      if (direction !== "back" && direction !== "forward") {
        return errorResult(
          `Invalid direction '${String(direction)}'. Expected 'back' or 'forward'.`,
        );
      }
      if (direction === "back" && state.canNavigateBack === false) {
        return errorResult("Cannot navigate back: navigation history is empty.");
      }
      if (direction === "forward" && state.canNavigateForward === false) {
        return errorResult(
          "Cannot navigate forward: forward history is empty.",
        );
      }
      host.queuePostTurnAction({ kind: "navigate", direction });
      return okResult(`Queued navigating ${direction}`, {
        ok: true,
        queued: true,
        direction,
      });
    }

    default:
      return errorResult(`Unknown app control tool '${name}'.`);
  }
}

export function createAppToolExecutor(
  host: AppToolHost,
): (
  name: string,
  args: Record<string, unknown>,
) => Promise<ExternalToolExecutionOutput> {
  return (name, args) => executeAppTool(name, args, host);
}
