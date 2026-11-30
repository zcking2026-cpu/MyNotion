import { describe, expect, it } from "vitest";
import {
  DEFAULT_AI_WORKSPACE_SHORTCUT,
  DEFAULT_IN_NOTE_AI_SHORTCUT,
  formatShortcutLabel,
  matchesShortcut,
  normalizeShortcut,
  parseShortcut,
  shortcutFromKeyboardEvent,
  validateAiShortcut,
} from "../shortcuts";

describe("shortcuts engine", () => {
  it("exposes expected defaults and parses/normalizes across aliases and casing", () => {
    expect(DEFAULT_AI_WORKSPACE_SHORTCUT).toBe("Ctrl+Shift+I");
    expect(DEFAULT_IN_NOTE_AI_SHORTCUT).toBe("Ctrl+J");

    expect(parseShortcut("shift+ctrl+i")).toEqual({
      ctrlOrMeta: true,
      alt: false,
      shift: true,
      key: "I",
    });
    expect(parseShortcut("Option+Alt+KeyJ")).toEqual({
      ctrlOrMeta: false,
      alt: true,
      shift: false,
      key: "J",
    });
    expect(parseShortcut("cmd+shift+Digit1")).toEqual({
      ctrlOrMeta: true,
      alt: false,
      shift: true,
      key: "1",
    });

    expect(normalizeShortcut("shift+ctrl+i")).toBe("Ctrl+Shift+I");
    expect(normalizeShortcut("alt+shift+ctrl+a")).toBe("Ctrl+Alt+Shift+A");
    expect(normalizeShortcut("cmd+j")).toBe("Ctrl+J");
    expect(normalizeShortcut("option+a")).toBe("Alt+A");
    expect(normalizeShortcut("f8")).toBe("F8");
    expect(normalizeShortcut("ctrl+space")).toBe("Ctrl+Space");

    expect(parseShortcut("")).toBeNull();
    expect(parseShortcut("   ")).toBeNull();
    expect(parseShortcut("Ctrl+Shift")).toBeNull();
    expect(parseShortcut("Ctrl+A+B")).toBeNull();
    expect(parseShortcut("Ctrl+UnknownMultiKey")).toBeNull();
  });

  it("formats shortcut labels cleanly for Windows/Linux and macOS", () => {
    expect(formatShortcutLabel("Ctrl+Shift+I", { mac: false })).toBe(
      "Ctrl+Shift+I",
    );
    expect(formatShortcutLabel("Alt+J", { mac: false })).toBe("Alt+J");

    expect(formatShortcutLabel("Ctrl+Shift+I", { mac: true })).toBe("⌘⇧I");
    expect(formatShortcutLabel("Ctrl+J", { mac: true })).toBe("⌘J");
    expect(formatShortcutLabel("Alt+J", { mac: true })).toBe("⌥J");
    expect(formatShortcutLabel("Ctrl+Alt+Shift+1", { mac: true })).toBe(
      "⌘⌥⇧1",
    );
  });

  it("extracts and matches KeyboardEvents across Windows and macOS layouts", () => {
    // Shift+letter uppercase "I" and lowercase "i"
    expect(
      shortcutFromKeyboardEvent({
        key: "I",
        code: "KeyI",
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
        metaKey: false,
      }),
    ).toBe("Ctrl+Shift+I");
    expect(
      shortcutFromKeyboardEvent({
        key: "i",
        code: "",
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
        metaKey: false,
      }),
    ).toBe("Ctrl+Shift+I");

    // macOS Option+letter produces special unicode glyph/Dead while event.code carries KeyI/KeyJ
    expect(
      shortcutFromKeyboardEvent({
        key: "∆",
        code: "KeyJ",
        ctrlKey: false,
        shiftKey: false,
        altKey: true,
        metaKey: false,
      }),
    ).toBe("Alt+J");
    expect(
      shortcutFromKeyboardEvent({
        key: "Dead",
        code: "KeyI",
        ctrlKey: false,
        shiftKey: true,
        altKey: true,
        metaKey: false,
      }),
    ).toBe("Alt+Shift+I");

    // Shift+Digit1 produces "!" in event.key while event.code is "Digit1"
    expect(
      shortcutFromKeyboardEvent({
        key: "!",
        code: "Digit1",
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
        metaKey: false,
      }),
    ).toBe("Ctrl+Shift+1");

    // Bare modifier keys must return null while recording
    for (const modKey of ["Control", "Shift", "Alt", "Meta", "CapsLock"]) {
      expect(
        shortcutFromKeyboardEvent({
          key: modKey,
          code: "",
          ctrlKey: modKey === "Control",
          shiftKey: modKey === "Shift",
          altKey: modKey === "Alt",
          metaKey: modKey === "Meta",
        }),
      ).toBeNull();
    }

    // Matching semantics
    expect(
      matchesShortcut(
        {
          key: "I",
          code: "KeyI",
          ctrlKey: true,
          shiftKey: true,
          altKey: false,
          metaKey: false,
        },
        "Ctrl+Shift+I",
      ),
    ).toBe(true);
    expect(
      matchesShortcut(
        {
          key: "i",
          code: "KeyI",
          ctrlKey: true,
          shiftKey: false,
          altKey: false,
          metaKey: false,
        },
        "Ctrl+Shift+I",
      ),
    ).toBe(false);
    expect(
      matchesShortcut(
        {
          key: "∆",
          code: "KeyJ",
          ctrlKey: false,
          shiftKey: false,
          altKey: true,
          metaKey: false,
        },
        "Alt+J",
      ),
    ).toBe(true);
    expect(
      matchesShortcut(
        {
          key: "!",
          code: "Digit1",
          ctrlKey: true,
          shiftKey: true,
          altKey: false,
          metaKey: false,
        },
        "Ctrl+Shift+1",
      ),
    ).toBe(true);
  });

  it("validates modifiers, function keys, bare keys, reserved system combos, and duplicates", () => {
    expect(validateAiShortcut("Ctrl+Shift+I")).toEqual({
      valid: true,
      normalized: "Ctrl+Shift+I",
    });
    expect(validateAiShortcut("alt+j", "Ctrl+Shift+I")).toEqual({
      valid: true,
      normalized: "Alt+J",
    });
    expect(validateAiShortcut("f8", "Ctrl+Shift+I")).toEqual({
      valid: true,
      normalized: "F8",
    });
    expect(validateAiShortcut("ctrl+i", "Ctrl+Shift+I")).toEqual({
      valid: true,
      normalized: "Ctrl+I",
    });

    // Rejects bare letters/digits/Space/Enter/Escape/Tab and Shift-only combos
    for (const invalid of [
      "a",
      "1",
      "Space",
      "Enter",
      "Escape",
      "Tab",
      "Shift+A",
      "Shift+Space",
      "Ctrl+Escape",
    ]) {
      const res = validateAiShortcut(invalid);
      expect(res.valid, `expected ${invalid} to be invalid`).toBe(false);
      expect(res.normalized).toBeNull();
      expect(res.error).toBeTruthy();
    }

    // Rejects reserved system editing shortcuts
    for (const reserved of [
      "Ctrl+C",
      "ctrl+v",
      "cmd+x",
      "Ctrl+Z",
      "Ctrl+A",
    ]) {
      const res = validateAiShortcut(reserved);
      expect(res.valid, `expected ${reserved} to be rejected`).toBe(false);
      expect(res.error).toMatch(/reserved/i);
    }
    expect(validateAiShortcut("Ctrl+Shift+C").valid).toBe(true);
    expect(validateAiShortcut("Alt+C").valid).toBe(true);

    // Rejects collisions with the other AI shortcut
    const dup = validateAiShortcut("shift+ctrl+i", "Ctrl+Shift+I");
    expect(dup.valid).toBe(false);
    expect(dup.error).toBeTruthy();
  });
});
