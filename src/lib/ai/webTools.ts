import * as tauriApi from "../tauri";
import type { LlmToolDefinition } from "../tauri";
import type { ExternalToolExecutionOutput } from "./agentLoop";
import type { ToolDefinition } from "./types";

export const WEB_SEARCH_TOOL_NAME = "web_search";
export const WEB_FETCH_TOOL_NAME = "web_fetch";

export const WEB_TOOL_NAMES: ReadonlySet<string> = new Set([
  WEB_SEARCH_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
]);

export function isWebToolName(name: string): boolean {
  return WEB_TOOL_NAMES.has(name);
}

const EN_WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

const ZH_WEEKDAYS = [
  "星期日",
  "星期一",
  "星期二",
  "星期三",
  "星期四",
  "星期五",
  "星期六",
] as const;

/**
 * Format the user's local calendar date and weekday clearly for both English and Chinese prompts.
 * Example: `2026-11-30 (Monday / 星期一)`
 */
export function formatCurrentDateContext(now: Date = new Date()): string {
  const effective =
    now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const year = effective.getFullYear();
  const month = String(effective.getMonth() + 1).padStart(2, "0");
  const day = String(effective.getDate()).padStart(2, "0");
  const weekdayIdx = effective.getDay();
  return `${year}-${month}-${day} (${EN_WEEKDAYS[weekdayIdx]} / ${ZH_WEEKDAYS[weekdayIdx]})`;
}

export const WEB_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: WEB_SEARCH_TOOL_NAME,
    description:
      "Search the public web for current news, real-time facts, documentation, and external references. Read-only and auto-executed. Returns result titles, URLs, snippets, and optional published timestamps.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query keywords or natural-language question.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 10,
          description:
            "Optional maximum number of search results to return (1-10, default 6).",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    mutating: false,
    default_policy: "always_allow",
    source: "web",
  },
  {
    name: WEB_FETCH_TOOL_NAME,
    description:
      "Fetch and extract readable text content from a public http:// or https:// URL (SSRF-hardened; localhost, private, and internal network addresses are blocked). Read-only and auto-executed.",
    parameters: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Public http:// or https:// URL to fetch and read.",
        },
        max_chars: {
          type: "integer",
          minimum: 500,
          maximum: 24000,
          description:
            "Optional maximum extracted character count to return (500-24000, default 8000).",
        },
      },
      required: ["url"],
      additionalProperties: false,
    },
    mutating: false,
    default_policy: "always_allow",
    source: "web",
  },
];

export const WEB_LLM_TOOLS: LlmToolDefinition[] = WEB_TOOL_DEFINITIONS.map(
  (tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }),
);

export interface WebToolExecutionResult {
  isError: boolean;
  summary: string;
  content: string;
  data?: unknown;
}

export interface WebToolDeps {
  webSearch?: typeof tauriApi.webSearch;
  webFetch?: typeof tauriApi.webFetch;
}

function errorResult(
  message: string,
  summary?: string,
): WebToolExecutionResult {
  return {
    isError: true,
    summary: summary ?? message,
    content: JSON.stringify({ error: message }),
    data: { error: message },
  };
}

export function extractDisplayHost(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname || rawUrl;
  } catch {
    return rawUrl;
  }
}

export async function executeWebTool(
  name: string,
  args: Record<string, unknown>,
  deps?: WebToolDeps,
): Promise<WebToolExecutionResult & ExternalToolExecutionOutput> {
  const safeArgs =
    args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const webSearchFn = deps?.webSearch ?? tauriApi.webSearch;
  const webFetchFn = deps?.webFetch ?? tauriApi.webFetch;

  switch (name) {
    case WEB_SEARCH_TOOL_NAME: {
      const query =
        typeof safeArgs.query === "string" ? safeArgs.query.trim() : "";
      if (!query) {
        return errorResult("Missing required non-empty string argument 'query'.");
      }

      let limit: number | undefined;
      if (safeArgs.limit !== undefined && safeArgs.limit !== null) {
        if (
          typeof safeArgs.limit !== "number" ||
          !Number.isFinite(safeArgs.limit)
        ) {
          return errorResult(
            "Argument 'limit' must be a finite number between 1 and 10.",
          );
        }
        limit = safeArgs.limit;
      }

      try {
        const res = await webSearchFn(query, limit);
        const count = Array.isArray(res.results) ? res.results.length : 0;
        const displayQuery = res.query?.trim() || query;
        return {
          isError: false,
          summary: `Found ${count} web result(s) for "${displayQuery}"`,
          content: JSON.stringify(res),
          data: res,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return errorResult(message, `Web search failed: ${message}`);
      }
    }

    case WEB_FETCH_TOOL_NAME: {
      const rawUrl =
        typeof safeArgs.url === "string" ? safeArgs.url.trim() : "";
      if (!rawUrl) {
        return errorResult("Missing required non-empty string argument 'url'.");
      }

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        return errorResult(
          `Invalid URL '${rawUrl}'. Expected a public http:// or https:// URL.`,
        );
      }
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        return errorResult(
          `Unsupported URL scheme '${parsedUrl.protocol}'. Only http:// and https:// URLs are allowed.`,
        );
      }

      let maxChars: number | undefined;
      if (safeArgs.max_chars !== undefined && safeArgs.max_chars !== null) {
        if (
          typeof safeArgs.max_chars !== "number" ||
          !Number.isFinite(safeArgs.max_chars)
        ) {
          return errorResult(
            "Argument 'max_chars' must be a finite number between 500 and 24000.",
          );
        }
        maxChars = safeArgs.max_chars;
      }

      try {
        const res = await webFetchFn(rawUrl, maxChars);
        const label =
          res.title?.trim() ||
          extractDisplayHost(res.final_url || res.url || rawUrl);
        const charLen = typeof res.content === "string" ? res.content.length : 0;
        return {
          isError: false,
          summary: `Fetched ${label} (${charLen} chars)`,
          content: JSON.stringify(res),
          data: res,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return errorResult(message, `Web fetch failed: ${message}`);
      }
    }

    default:
      return errorResult(`Unknown web tool '${name}'.`);
  }
}
