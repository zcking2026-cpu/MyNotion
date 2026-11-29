import {
  applyPatch,
  type Change,
  createTwoFilesPatch,
  diffWordsWithSpace,
  parsePatch,
} from "diff";
import type {
  ParsedDiffHunk,
  ParsedDiffLine,
  ParsedUnifiedDiff,
} from "./types";

export type { Change };

/**
 * Generate a standard unified diff string between `oldText` and `newText`.
 */
export function createUnifiedDiff(
  filePath: string,
  oldText: string,
  newText: string,
  options?: { newFilePath?: string; context?: number },
): string {
  if (oldText === newText) {
    return "";
  }
  const cleanOld = filePath.replace(/^\/+/, "");
  const cleanNew = (options?.newFilePath ?? filePath).replace(/^\/+/, "");
  return createTwoFilesPatch(
    `a/${cleanOld}`,
    `b/${cleanNew}`,
    oldText,
    newText,
    undefined,
    undefined,
    { context: options?.context ?? 3 },
  );
}

/**
 * Parse a unified diff string using `diff@^9` into structured hunks with line numbers.
 */
export function parseUnifiedDiff(unifiedDiff: string): ParsedUnifiedDiff[] {
  if (!unifiedDiff.trim()) {
    return [];
  }
  const patches = parsePatch(unifiedDiff);
  return patches.map((patch) => {
    let additions = 0;
    let deletions = 0;
    const hunks: ParsedDiffHunk[] = patch.hunks.map((hunk) => {
      let oldLine = hunk.oldStart;
      let newLine = hunk.newStart;
      const lines: ParsedDiffLine[] = [];

      for (const rawLine of hunk.lines) {
        if (rawLine.startsWith("\\")) {
          continue;
        }
        const marker = rawLine[0];
        const text = rawLine.slice(1);
        if (marker === "+") {
          additions += 1;
          lines.push({
            type: "add",
            text,
            oldLineNumber: null,
            newLineNumber: newLine,
          });
          newLine += 1;
        } else if (marker === "-") {
          deletions += 1;
          lines.push({
            type: "del",
            text,
            oldLineNumber: oldLine,
            newLineNumber: null,
          });
          oldLine += 1;
        } else {
          lines.push({
            type: "context",
            text,
            oldLineNumber: oldLine,
            newLineNumber: newLine,
          });
          oldLine += 1;
          newLine += 1;
        }
      }

      return {
        header: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
        oldStart: hunk.oldStart,
        oldLines: hunk.oldLines,
        newStart: hunk.newStart,
        newLines: hunk.newLines,
        lines,
      };
    });

    return {
      oldFileName: (patch.oldFileName ?? "").replace(/^a\//, ""),
      newFileName: (patch.newFileName ?? "").replace(/^b\//, ""),
      hunks,
      additions,
      deletions,
    };
  });
}

/**
 * Compute added and deleted line counts from a unified diff string.
 */
export function computeDiffStats(unifiedDiff: string): {
  additions: number;
  deletions: number;
} {
  const parsed = parseUnifiedDiff(unifiedDiff);
  let additions = 0;
  let deletions = 0;
  for (const file of parsed) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return { additions, deletions };
}

/**
 * Compute word-level inline diff tokens between two strings.
 */
export function computeWordDiff(oldText: string, newText: string): Change[] {
  return diffWordsWithSpace(oldText, newText);
}

/**
 * Apply a unified diff patch to `source`, returning `false` on conflict.
 */
export function applyUnifiedDiff(
  source: string,
  unifiedDiff: string,
): string | false {
  return applyPatch(source, unifiedDiff);
}
