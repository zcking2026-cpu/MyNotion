import { describe, expect, it } from "vitest";
import {
  buildPageTree,
  countDescendantPages,
  getPageAncestors,
  isDescendantPath,
  isReservedAssetsChildDir,
  sanitizePageSlug,
} from "../pageTree";
import type { VaultTreeNode } from "../tauri";

describe("pageTree projection and path guards", () => {
  it("test_pairs_companion_md_and_dir_case_insensitively", () => {
    const tree: VaultTreeNode[] = [
      {
        rel_path: "Architecture",
        name: "Architecture",
        is_dir: true,
        mtime_ms: 1000,
        children: [
          {
            rel_path: "Architecture/Storage & Sync.md",
            name: "Storage & Sync.md",
            is_dir: false,
            mtime_ms: 1000,
            children: [],
          },
        ],
      },
      {
        rel_path: "Architecture.md",
        name: "Architecture.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
      {
        rel_path: "Docs",
        name: "Docs",
        is_dir: true,
        mtime_ms: 1000,
        children: [
          {
            rel_path: "Docs/Intro.md",
            name: "Intro.md",
            is_dir: false,
            mtime_ms: 1000,
            children: [],
          },
        ],
      },
      {
        rel_path: "docs.md",
        name: "docs.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
    ];

    const catalogMap = new Map<string, { title: string }>([
      ["Architecture.md", { title: "Architecture" }],
      ["Architecture/Storage & Sync.md", { title: "Storage & Sync" }],
      ["docs.md", { title: "Docs Overview" }],
      ["Docs/Intro.md", { title: "Introduction" }],
    ]);

    const pages = buildPageTree(tree, catalogMap);
    expect(pages).toHaveLength(2);

    const arch = pages[0];
    expect(arch.title).toBe("Architecture");
    expect(arch.noteRelPath).toBe("Architecture.md");
    expect(arch.childDirRel).toBe("Architecture");
    expect(arch.hasCompanionDir).toBe(true);
    expect(arch.children).toHaveLength(1);
    expect(arch.children[0].title).toBe("Storage & Sync");
    expect(arch.children[0].noteRelPath).toBe("Architecture/Storage & Sync.md");
    expect(arch.children[0].hasCompanionDir).toBe(false);

    const docs = pages[1];
    expect(docs.title).toBe("Docs Overview");
    expect(docs.noteRelPath).toBe("docs.md");
    expect(docs.childDirRel).toBe("Docs");
    expect(docs.hasCompanionDir).toBe(true);
    expect(docs.children).toHaveLength(1);
    expect(docs.children[0].title).toBe("Introduction");
    expect(docs.children[0].noteRelPath).toBe("Docs/Intro.md");
  });

  it("test_sorts_pages_uniformly_without_folder_first_split", () => {
    const tree: VaultTreeNode[] = [
      {
        rel_path: "Beta",
        name: "Beta",
        is_dir: true,
        mtime_ms: 1000,
        children: [],
      },
      {
        rel_path: "Gamma.md",
        name: "Gamma.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
      {
        rel_path: "Alpha.md",
        name: "Alpha.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
    ];

    const pages = buildPageTree(tree, new Map());
    expect(pages.map((p) => p.title)).toEqual(["Alpha", "Beta", "Gamma"]);
  });

  it("test_external_plain_folder_has_null_noteRelPath", () => {
    const tree: VaultTreeNode[] = [
      {
        rel_path: "Docs",
        name: "Docs",
        is_dir: true,
        mtime_ms: 1000,
        children: [
          {
            rel_path: "Docs/Guide.md",
            name: "Guide.md",
            is_dir: false,
            mtime_ms: 1000,
            children: [],
          },
        ],
      },
    ];

    const pages = buildPageTree(tree, new Map());
    expect(pages).toHaveLength(1);
    expect(pages[0]).toMatchObject({
      slug: "Docs",
      title: "Docs",
      noteRelPath: null,
      childDirRel: "Docs",
      hasCompanionDir: true,
    });
    expect(countDescendantPages(pages[0])).toBe(1);
  });

  it("test_getPageAncestors_resolves_titles_without_md_suffix", () => {
    const tree: VaultTreeNode[] = [
      {
        rel_path: "Architecture.md",
        name: "Architecture.md",
        is_dir: false,
        mtime_ms: 1000,
        children: [],
      },
      {
        rel_path: "Architecture",
        name: "Architecture",
        is_dir: true,
        mtime_ms: 1000,
        children: [
          {
            rel_path: "Architecture/Storage & Sync.md",
            name: "Storage & Sync.md",
            is_dir: false,
            mtime_ms: 1000,
            children: [],
          },
        ],
      },
      {
        rel_path: "Docs",
        name: "Docs",
        is_dir: true,
        mtime_ms: 1000,
        children: [],
      },
    ];

    const catalogMap = new Map<string, { title: string }>([
      ["Architecture.md", { title: "Architecture" }],
      ["Architecture/Storage & Sync.md", { title: "Storage & Sync" }],
    ]);

    const pages = buildPageTree(tree, catalogMap);
    const ancestors = getPageAncestors("Architecture/Storage & Sync.md", pages);
    expect(ancestors.map((n) => n.title)).toEqual([
      "Architecture",
      "Storage & Sync",
    ]);
    expect(ancestors[0].noteRelPath).toBe("Architecture.md");
    expect(ancestors[1].noteRelPath).toBe("Architecture/Storage & Sync.md");

    // Virtual parent tab path (<childDirRel>.md) also resolves to its PageTreeNode
    const virtualAncestors = getPageAncestors("Docs.md", pages);
    expect(virtualAncestors).toHaveLength(1);
    expect(virtualAncestors[0].childDirRel).toBe("Docs");
    expect(virtualAncestors[0].noteRelPath).toBeNull();
  });

  it("test_blocks_reserved_root_assets_and_descendant_cycles", () => {
    expect(isReservedAssetsChildDir("assets")).toBe(true);
    expect(isReservedAssetsChildDir("Assets/sub")).toBe(true);
    expect(isReservedAssetsChildDir("Guides/assets")).toBe(false);
    expect(isReservedAssetsChildDir("")).toBe(false);

    expect(isDescendantPath("A", "A")).toBe(true);
    expect(isDescendantPath("A", "A/B")).toBe(true);
    expect(isDescendantPath("a", "A/B")).toBe(true);
    expect(isDescendantPath("A", "AB")).toBe(false);
    expect(isDescendantPath("A", "")).toBe(false);

    expect(sanitizePageSlug("Q4: Plan / Draft")).toBe("Q4- Plan - Draft");
    expect(sanitizePageSlug("CON")).toBe("CON-note");
    expect(sanitizePageSlug("   ::   ")).toBe("Untitled");
  });
});
