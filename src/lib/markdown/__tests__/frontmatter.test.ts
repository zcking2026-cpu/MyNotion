import { describe, expect, it } from "vitest";
import { parseFrontmatter, patchFrontmatter } from "../frontmatter";

describe("YAML Frontmatter parser and non-destructive patcher", () => {
  it("parses standard, empty, missing, unclosed, BOM, and dot-delimited frontmatter", () => {
    const standard = [
      "---",
      "title: My Note",
      "tags:",
      "  - rust",
      "  - tauri",
      "done: false",
      "count: 3",
      "---",
      "",
      "# Heading",
      "",
    ].join("\n");

    const parsed = parseFrontmatter(standard);
    expect(parsed.frontmatter).toEqual({
      title: "My Note",
      tags: ["rust", "tauri"],
      done: false,
      count: 3,
    });
    expect(parsed.frontmatterRaw).toBe(
      "title: My Note\ntags:\n  - rust\n  - tauri\ndone: false\ncount: 3",
    );
    expect(parsed.body).toBe("\n# Heading\n");

    const emptyFm = "---\n---\n\nBody\n";
    expect(parseFrontmatter(emptyFm)).toEqual({
      frontmatter: {},
      frontmatterRaw: "",
      body: "\nBody\n",
    });

    const noFm = "# Plain Heading\n\nText\n";
    expect(parseFrontmatter(noFm)).toEqual({
      frontmatter: {},
      frontmatterRaw: null,
      body: noFm,
    });

    const unclosed = "---\n\nJust a horizontal rule\n";
    expect(parseFrontmatter(unclosed)).toEqual({
      frontmatter: {},
      frontmatterRaw: null,
      body: unclosed,
    });

    const bomAndDots = "\uFEFF---\ntitle: BOM Note\n...\nBody\n";
    expect(parseFrontmatter(bomAndDots)).toEqual({
      frontmatter: { title: "BOM Note" },
      frontmatterRaw: "title: BOM Note",
      body: "Body\n",
    });
  });

  it("preserves unknown keys, key order, formatting, and comments when patching", () => {
    const raw = [
      "---",
      "# Leading comment",
      "custom_key: keep-me",
      'title: "HTTP/2 vs gRPC: 性能对比?"',
      "nested:",
      "  alpha: 1",
      "  beta: keep",
      "status: Todo",
      "remove_me: bye",
      "---",
      "",
      "# Body",
      "",
    ].join("\n");

    const patched = patchFrontmatter(raw, {
      status: "Done",
      remove_me: undefined,
      priority: "High",
    });

    const parsed = parseFrontmatter(patched);
    expect(parsed.frontmatter).toEqual({
      custom_key: "keep-me",
      title: "HTTP/2 vs gRPC: 性能对比?",
      nested: { alpha: 1, beta: "keep" },
      status: "Done",
      priority: "High",
    });

    const customIdx = patched.indexOf("custom_key: keep-me");
    const titleIdx = patched.indexOf('title: "HTTP/2 vs gRPC: 性能对比?"');
    const nestedIdx = patched.indexOf("nested:");
    const statusIdx = patched.indexOf("status: Done");
    const priorityIdx = patched.indexOf("priority: High");

    expect(patched).toContain("# Leading comment");
    expect(patched).not.toContain("remove_me");
    expect(customIdx).toBeGreaterThan(-1);
    expect(titleIdx).toBeGreaterThan(customIdx);
    expect(nestedIdx).toBeGreaterThan(titleIdx);
    expect(statusIdx).toBeGreaterThan(nestedIdx);
    expect(priorityIdx).toBeGreaterThan(statusIdx);
    expect(patched.endsWith("\n---\n\n# Body\n")).toBe(true);
  });

  it("quotes programming titles with : / ? and quotes safely", () => {
    const titles = [
      "HTTP/2 vs gRPC: 性能对比?",
      'Say "Hello": C++/Rust? a/b',
      "API v2: /users?active=true&sort=desc",
      'Leading ? and "quotes" and: colons',
      "true",
      "123",
    ];

    let doc = "---\nstatus: Draft\n---\n\nBody\n";
    for (const title of titles) {
      doc = patchFrontmatter(doc, { title });
      const parsed = parseFrontmatter(doc);
      expect(parsed.frontmatter.title).toBe(title);
      expect(parsed.frontmatter.status).toBe("Draft");
    }
  });

  it("handles CRLF and LF line endings cleanly without mixing", () => {
    const crlf = "---\r\ncustom: keep\r\nstatus: Todo\r\n---\r\n\r\n# Hello\r\n";
    const patchedCrlf = patchFrontmatter(crlf, { status: "Done", extra: "enabled" });
    expect(patchedCrlf).not.toMatch(/[^\r]\n/);
    expect(patchedCrlf).toContain("\r\ncustom: keep\r\n");
    expect(patchedCrlf).toContain("\r\nstatus: Done\r\n");
    expect(patchedCrlf).toContain("\r\nextra: enabled\r\n");
    expect(parseFrontmatter(patchedCrlf).frontmatter).toEqual({
      custom: "keep",
      status: "Done",
      extra: "enabled",
    });

    const lf = "---\ncustom: keep\nstatus: Todo\n---\n\n# Hello\n";
    const patchedLf = patchFrontmatter(lf, { status: "Done" });
    expect(patchedLf).not.toContain("\r\n");
  });

  it("adds frontmatter when absent and removes empty frontmatter on full deletion", () => {
    const plain = "# No Frontmatter\n\nParagraph.\n";

    // Deleting non-existent keys on a note without frontmatter is a no-op
    expect(patchFrontmatter(plain, { missing: undefined })).toBe(plain);

    const added = patchFrontmatter(plain, {
      title: "Docs: /api/v1?q=1",
      tags: ["docs"],
    });
    expect(added.startsWith("---\n")).toBe(true);
    expect(parseFrontmatter(added).frontmatter).toEqual({
      title: "Docs: /api/v1?q=1",
      tags: ["docs"],
    });
    expect(added).toContain("# No Frontmatter\n\nParagraph.\n");

    const cleared = patchFrontmatter(added, {
      title: undefined,
      tags: undefined,
    });
    expect(parseFrontmatter(cleared).frontmatter).toEqual({});
    expect(cleared).toBe("# No Frontmatter\n\nParagraph.\n");
  });

  it("does not clobber malformed or non-map frontmatter and preserves unmodified arrays/objects AST formatting", () => {
    const malformed = [
      "---",
      "title: [unclosed",
      "custom: keep",
      "---",
      "",
      "# Body",
      "",
    ].join("\n");
    expect(patchFrontmatter(malformed, { status: "Done" })).toBe(malformed);

    const scalarFm = "---\njust a scalar string\n---\n\n# Body\n";
    expect(patchFrontmatter(scalarFm, { status: "Done" })).toBe(scalarFm);

    const withFlowCollection = [
      "---",
      "tags: [ alpha, beta ] # inline flow tags",
      "meta: { owner: dev, tier: 1 }",
      "status: Todo",
      "---",
      "",
      "# Body",
      "",
    ].join("\n");

    const patched = patchFrontmatter(withFlowCollection, {
      tags: ["alpha", "beta"],
      meta: { owner: "dev", tier: 1 },
      status: "Done",
    });

    expect(patched).toContain("tags: [ alpha, beta ] # inline flow tags");
    expect(patched).toContain("meta: { owner: dev, tier: 1 }");
    expect(patched).toContain("status: Done");
  });
});
