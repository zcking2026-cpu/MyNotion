import { describe, expect, it, vi } from "vitest";
import type { WebFetchResponse, WebSearchResponse } from "../../tauri";
import {
  executeWebTool,
  extractDisplayHost,
  formatCurrentDateContext,
  isWebToolName,
  WEB_FETCH_TOOL_NAME,
  WEB_LLM_TOOLS,
  WEB_SEARCH_TOOL_NAME,
  WEB_TOOL_DEFINITIONS,
  WEB_TOOL_NAMES,
} from "../webTools";

describe("webTools", () => {
  it("formatCurrentDateContext formats local YYYY-MM-DD with English and Chinese weekday", () => {
    // Local dates (year, monthIndex, day)
    const jan5 = new Date(2026, 0, 5, 9, 30, 0); // Monday
    expect(formatCurrentDateContext(jan5)).toBe("2026-01-05 (Monday / 星期一)");

    const nov30 = new Date(2026, 10, 30, 18, 0, 0); // Monday
    expect(formatCurrentDateContext(nov30)).toBe("2026-11-30 (Monday / 星期一)");

    const sun = new Date(2026, 10, 29, 12, 0, 0); // Sunday
    expect(formatCurrentDateContext(sun)).toBe("2026-11-29 (Sunday / 星期日)");

    // Invalid date degrades safely to current local date without NaN
    const fallback = formatCurrentDateContext(new Date(Number.NaN));
    expect(fallback).toMatch(/^\d{4}-\d{2}-\d{2} \([A-Z][a-z]+ \/ 星期[日一二三四五六]\)$/);
  });

  it("recognizes web_search and web_fetch only and exposes read-only always_allow definitions", () => {
    expect(WEB_SEARCH_TOOL_NAME).toBe("web_search");
    expect(WEB_FETCH_TOOL_NAME).toBe("web_fetch");
    expect(Array.from(WEB_TOOL_NAMES)).toEqual(["web_search", "web_fetch"]);

    expect(isWebToolName("web_search")).toBe(true);
    expect(isWebToolName("web_fetch")).toBe(true);
    expect(isWebToolName("search_notes")).toBe(false);
    expect(isWebToolName("app_open_note")).toBe(false);
    expect(isWebToolName("propose_note_edit")).toBe(false);
    expect(isWebToolName("")).toBe(false);

    expect(WEB_TOOL_DEFINITIONS).toHaveLength(2);
    for (const def of WEB_TOOL_DEFINITIONS) {
      expect(def.source).toBe("web");
      expect(def.mutating).toBe(false);
      expect(def.default_policy).toBe("always_allow");
    }

    expect(WEB_LLM_TOOLS.map((t) => t.name)).toEqual([
      "web_search",
      "web_fetch",
    ]);
  });

  it("executeWebTool executes valid web_search and web_fetch cleanly", async () => {
    const searchRes: WebSearchResponse = {
      query: "MyNotion release",
      source: "bing_rss",
      results: [
        {
          title: "MyNotion 1.0",
          url: "https://example.com/mynotion",
          snippet: "Local-first workspace",
          published_at: "2026-11-30",
        },
        {
          title: "Release Notes",
          url: "https://example.com/notes",
          snippet: "Changelog details",
          published_at: null,
        },
      ],
    };
    const webSearch = vi.fn().mockResolvedValue(searchRes);

    const outSearch = await executeWebTool(
      "web_search",
      { query: "  MyNotion release  ", limit: 4 },
      { webSearch },
    );
    expect(webSearch).toHaveBeenCalledWith("MyNotion release", 4);
    expect(outSearch.isError).toBe(false);
    expect(outSearch.summary).toBe(
      'Found 2 web result(s) for "MyNotion release"',
    );
    expect(JSON.parse(outSearch.content)).toEqual(searchRes);
    expect(outSearch.data).toEqual(searchRes);

    const fetchRes: WebFetchResponse = {
      url: "https://example.com/article",
      final_url: "https://example.com/article",
      status: 200,
      content_type: "text/html",
      title: "Example Article",
      content: "Readable body text.",
      truncated: false,
    };
    const webFetch = vi.fn().mockResolvedValue(fetchRes);

    const outFetch = await executeWebTool(
      "web_fetch",
      { url: "https://example.com/article", max_chars: 2000 },
      { webFetch },
    );
    expect(webFetch).toHaveBeenCalledWith("https://example.com/article", 2000);
    expect(outFetch.isError).toBe(false);
    expect(outFetch.summary).toBe(
      `Fetched Example Article (${fetchRes.content.length} chars)`,
    );
    expect(JSON.parse(outFetch.content)).toEqual(fetchRes);

    // Falls back to host when response title is null/empty
    const untitledFetch = vi.fn().mockResolvedValue({
      ...fetchRes,
      title: null,
      final_url: "https://docs.example.org/spec",
    });
    const outUntitled = await executeWebTool(
      "web_fetch",
      { url: "https://docs.example.org/spec" },
      { webFetch: untitledFetch },
    );
    expect(outUntitled.isError).toBe(false);
    expect(outUntitled.summary).toBe(
      `Fetched docs.example.org (${fetchRes.content.length} chars)`,
    );
    expect(extractDisplayHost("https://docs.example.org/spec")).toBe(
      "docs.example.org",
    );
  });

  it("executeWebTool validates bad arguments and catches IPC errors without throwing", async () => {
    const webSearch = vi.fn().mockRejectedValue(new Error("Network timeout"));
    const webFetch = vi.fn().mockRejectedValue("SSRF blocked: private IP");

    // Empty/missing query
    const emptyQuery = await executeWebTool(
      "web_search",
      { query: "   " },
      { webSearch },
    );
    expect(emptyQuery.isError).toBe(true);
    expect(JSON.parse(emptyQuery.content).error).toContain("query");
    expect(webSearch).not.toHaveBeenCalled();

    // Non-finite limit
    const badLimit = await executeWebTool(
      "web_search",
      { query: "news", limit: Number.NaN },
      { webSearch },
    );
    expect(badLimit.isError).toBe(true);
    expect(webSearch).not.toHaveBeenCalled();

    // Empty/invalid/disallowed URL
    const emptyUrl = await executeWebTool("web_fetch", {}, { webFetch });
    expect(emptyUrl.isError).toBe(true);
    const badUrl = await executeWebTool(
      "web_fetch",
      { url: "not-a-url" },
      { webFetch },
    );
    expect(badUrl.isError).toBe(true);
    const fileUrl = await executeWebTool(
      "web_fetch",
      { url: "file:///etc/passwd" },
      { webFetch },
    );
    expect(fileUrl.isError).toBe(true);
    const badMaxChars = await executeWebTool(
      "web_fetch",
      { url: "https://example.com", max_chars: "8000" },
      { webFetch },
    );
    expect(badMaxChars.isError).toBe(true);
    expect(webFetch).not.toHaveBeenCalled();

    // Thrown IPC errors return structured error output instead of rejecting
    const searchErr = await executeWebTool(
      "web_search",
      { query: "today" },
      { webSearch },
    );
    expect(searchErr.isError).toBe(true);
    expect(JSON.parse(searchErr.content).error).toContain("Network timeout");

    const fetchErr = await executeWebTool(
      "web_fetch",
      { url: "https://example.com/private" },
      { webFetch },
    );
    expect(fetchErr.isError).toBe(true);
    expect(JSON.parse(fetchErr.content).error).toContain("SSRF blocked");

    // Unknown tool name
    const unknown = await executeWebTool("web_unknown", {});
    expect(unknown.isError).toBe(true);
    expect(JSON.parse(unknown.content).error).toContain("Unknown web tool");
  });
});
