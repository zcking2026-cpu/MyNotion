import type { VaultTreeNode } from "./tauri";

export interface PageTreeNode {
  id: string;
  slug: string;
  title: string;
  noteRelPath: string | null;
  childDirRel: string;
  hasCompanionDir: boolean;
  children: PageTreeNode[];
}

const FORBIDDEN_FILENAME_CHARS = new Set([
  ":",
  "/",
  "\\",
  "?",
  "*",
  "<",
  ">",
  "|",
  '"',
]);

const WINDOWS_RESERVED_STEMS = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

function normalizePageRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function comparePageNodes(a: PageTreeNode, b: PageTreeNode): number {
  const titleBaseCmp = a.title.localeCompare(b.title, undefined, {
    sensitivity: "base",
  });
  if (titleBaseCmp !== 0) {
    return titleBaseCmp;
  }
  const titleExactCmp = a.title.localeCompare(b.title);
  if (titleExactCmp !== 0) {
    return titleExactCmp;
  }
  return a.slug.localeCompare(b.slug);
}

/**
 * Project a raw filesystem `VaultTreeNode[]` tree into Notion-style nested `PageTreeNode[]`
 * by merging sibling `<Stem>.md` notes and `<Stem>/` companion directories case-insensitively.
 */
export function buildPageTree(
  tree: VaultTreeNode[],
  catalogMap: Map<string, { title: string }>,
): PageTreeNode[] {
  const lowerTitleByRel = new Map<string, string>();
  for (const [key, value] of catalogMap.entries()) {
    const cleanTitle = value?.title?.trim();
    if (cleanTitle) {
      lowerTitleByRel.set(normalizePageRelPath(key).toLowerCase(), cleanTitle);
    }
  }

  function buildLevel(nodes: VaultTreeNode[]): PageTreeNode[] {
    const notesByLowerStem = new Map<
      string,
      { relPath: string; stem: string }
    >();
    const dirsByLowerName = new Map<
      string,
      { relPath: string; name: string; children: VaultTreeNode[] }
    >();

    for (const node of nodes) {
      const relPath = normalizePageRelPath(node.rel_path);
      if (!relPath) {
        continue;
      }
      if (node.is_dir) {
        const name = node.name || relPath.split("/").pop() || relPath;
        dirsByLowerName.set(name.toLowerCase(), {
          relPath,
          name,
          children: node.children ?? [],
        });
      } else {
        const fileName = node.name || relPath.split("/").pop() || relPath;
        if (!fileName.toLowerCase().endsWith(".md")) {
          continue;
        }
        const stem = fileName.slice(0, -3);
        if (!stem) {
          continue;
        }
        notesByLowerStem.set(stem.toLowerCase(), {
          relPath,
          stem,
        });
      }
    }

    const keys = new Set<string>([
      ...notesByLowerStem.keys(),
      ...dirsByLowerName.keys(),
    ]);

    const levelNodes: PageTreeNode[] = [];
    for (const key of keys) {
      const note = notesByLowerStem.get(key) ?? null;
      const dir = dirsByLowerName.get(key) ?? null;
      const noteRelPath = note ? note.relPath : null;
      const hasCompanionDir = dir !== null;
      const childDirRel = dir
        ? dir.relPath
        : noteRelPath!.replace(/\.md$/i, "");
      const slug = note?.stem ?? dir!.name;

      const catalogTitle = noteRelPath
        ? (
            catalogMap.get(noteRelPath)?.title?.trim() ||
            lowerTitleByRel.get(noteRelPath.toLowerCase()) ||
            ""
          )
        : "";
      const title = catalogTitle || slug;

      levelNodes.push({
        id: childDirRel,
        slug,
        title,
        noteRelPath,
        childDirRel,
        hasCompanionDir,
        children: dir ? buildLevel(dir.children) : [],
      });
    }

    levelNodes.sort(comparePageNodes);
    return levelNodes;
  }

  return buildLevel(tree);
}

/**
 * Resolve the ordered ancestor-to-target `PageTreeNode[]` chain for breadcrumbs.
 * Matches both `noteRelPath` (e.g. `"Architecture/Storage & Sync.md"`) and
 * `childDirRel` (including virtual parent tab paths like `"Docs.md"`).
 */
export function getPageAncestors(
  relPathOrChildDir: string,
  pages: PageTreeNode[],
): PageTreeNode[] {
  const norm = normalizePageRelPath(relPathOrChildDir);
  if (!norm) {
    return [];
  }
  const targetLower = norm.toLowerCase();
  const targetNoMdLower = norm.replace(/\.md$/i, "").toLowerCase();

  function walk(nodes: PageTreeNode[]): PageTreeNode[] | null {
    for (const node of nodes) {
      const noteMatches =
        node.noteRelPath !== null &&
        normalizePageRelPath(node.noteRelPath).toLowerCase() === targetLower;
      const dirLower = normalizePageRelPath(node.childDirRel).toLowerCase();
      const dirMatches =
        dirLower === targetLower || dirLower === targetNoMdLower;

      if (noteMatches || dirMatches) {
        return [node];
      }
      if (node.children.length > 0) {
        const nested = walk(node.children);
        if (nested) {
          return [node, ...nested];
        }
      }
    }
    return null;
  }

  return walk(pages) ?? [];
}

/**
 * Return `true` when `dirRel` resides inside the reserved Vault-root `assets/` directory
 * (case-insensitive). Nested subdirectories such as `"Guides/assets"` are allowed.
 */
export function isReservedAssetsChildDir(dirRel: string): boolean {
  const segments = dirRel
    .replace(/\\/g, "/")
    .split("/")
    .filter((seg) => seg.length > 0 && seg !== ".");
  if (segments.length === 0) {
    return false;
  }
  return segments[0].toLowerCase() === "assets";
}

/**
 * Return `true` when `candidateDirRel` equals `ancestorDirRel` or is nested beneath it
 * (case-insensitive segment-prefix check to prevent drag-to-nest cycles).
 */
export function isDescendantPath(
  ancestorDirRel: string,
  candidateDirRel: string,
): boolean {
  const ancestor = normalizePageRelPath(ancestorDirRel).toLowerCase();
  const candidate = normalizePageRelPath(candidateDirRel).toLowerCase();
  if (!ancestor || !candidate) {
    return false;
  }
  return candidate === ancestor || candidate.startsWith(`${ancestor}/`);
}

/**
 * Count all recursive descendant sub-pages under `node`.
 */
export function countDescendantPages(node: PageTreeNode): number {
  let total = 0;
  for (const child of node.children) {
    total += 1 + countDescendantPages(child);
  }
  return total;
}

function trimEdgeChars(value: string): string {
  return value.replace(/^[\s.-]+|[\s.-]+$/g, "");
}

/**
 * Sanitize a page title into a cross-platform safe filename/folder slug (without `.md`),
 * matching Rust `VaultFs::sanitize_filename`.
 */
export function sanitizePageSlug(title: string): string {
  let mapped = "";
  let lastWasDash = false;
  let lastWasSpace = false;

  for (const ch of title) {
    const code = ch.codePointAt(0) ?? 0;
    const isControl = code < 0x20 || code === 0x7f;
    if (FORBIDDEN_FILENAME_CHARS.has(ch) || isControl) {
      if (!lastWasDash) {
        mapped += "-";
        lastWasDash = true;
        lastWasSpace = false;
      }
    } else if (/\s/.test(ch)) {
      if (!lastWasSpace) {
        mapped += " ";
        lastWasSpace = true;
        lastWasDash = false;
      }
    } else {
      mapped += ch;
      lastWasDash = false;
      lastWasSpace = false;
    }
  }

  const trimmed = trimEdgeChars(mapped);
  const limited = Array.from(trimmed).slice(0, 120).join("");
  let stem = trimEdgeChars(limited);

  if (!stem) {
    return "Untitled";
  }

  const upperBase = (stem.split(".")[0] ?? stem).toUpperCase();
  if (WINDOWS_RESERVED_STEMS.has(upperBase)) {
    stem = `${stem}-note`;
  }

  return stem;
}
