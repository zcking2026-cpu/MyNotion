export const DEFAULT_AI_WORKSPACE_SHORTCUT = "Ctrl+Shift+I";
export const DEFAULT_IN_NOTE_AI_SHORTCUT = "Ctrl+J";

export interface ParsedShortcut {
  ctrlOrMeta: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
}

export interface ShortcutEventLike {
  key?: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  getModifierState?: (keyArg: "AltGraph") => boolean;
}

export interface ShortcutValidationResult {
  valid: boolean;
  normalized: string | null;
  error?: string;
}

const RESERVED_SYSTEM_SHORTCUTS = new Set([
  "Ctrl+C",
  "Ctrl+V",
  "Ctrl+X",
  "Ctrl+Z",
  "Ctrl+A",
]);

const FUNCTION_KEY_RE = /^F([1-9]|1[0-2])$/i;

const BARE_MODIFIER_KEYS = new Set([
  "control",
  "ctrl",
  "shift",
  "alt",
  "option",
  "opt",
  "meta",
  "cmd",
  "command",
  "mod",
  "cmdorctrl",
  "os",
  "altgraph",
  "capslock",
  "numlock",
  "scrolllock",
  "fn",
  "fnlock",
  "super",
  "hyper",
  "symbol",
  "win",
]);

const NON_KEY_TOKENS = new Set(["dead", "unidentified", "process"]);

const BARE_MODIFIER_CODES = new Set([
  "ShiftLeft",
  "ShiftRight",
  "ControlLeft",
  "ControlRight",
  "AltLeft",
  "AltRight",
  "MetaLeft",
  "MetaRight",
  "OSLeft",
  "OSRight",
  "CapsLock",
  "NumLock",
  "ScrollLock",
]);

const NAMED_KEY_ALIASES: Record<string, string> = {
  " ": "Space",
  space: "Space",
  spacebar: "Space",
  esc: "Escape",
  escape: "Escape",
  enter: "Enter",
  return: "Enter",
  tab: "Tab",
  backspace: "Backspace",
  del: "Delete",
  delete: "Delete",
  ins: "Insert",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pgup: "PageUp",
  pagedown: "PageDown",
  pgdn: "PageDown",
  arrowup: "ArrowUp",
  up: "ArrowUp",
  arrowdown: "ArrowDown",
  down: "ArrowDown",
  arrowleft: "ArrowLeft",
  left: "ArrowLeft",
  arrowright: "ArrowRight",
  right: "ArrowRight",
  plus: "Plus",
  "+": "Plus",
};

const CODE_PUNCTUATION_MAP: Record<string, string> = {
  Slash: "/",
  Backslash: "\\",
  Comma: ",",
  Period: ".",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
};

function isCtrlModifierToken(lower: string): boolean {
  return (
    lower === "ctrl" ||
    lower === "control" ||
    lower === "cmd" ||
    lower === "command" ||
    lower === "meta" ||
    lower === "mod" ||
    lower === "cmdorctrl" ||
    lower === "super" ||
    lower === "win"
  );
}

function isAltModifierToken(lower: string): boolean {
  return lower === "alt" || lower === "option" || lower === "opt";
}

function isShiftModifierToken(lower: string): boolean {
  return lower === "shift";
}

function normalizeKeyToken(rawToken: string): string | null {
  const token = rawToken === " " ? " " : rawToken.trim();
  if (!token) {
    return null;
  }
  const lower = token.toLowerCase();

  if (BARE_MODIFIER_KEYS.has(lower) || NON_KEY_TOKENS.has(lower)) {
    return null;
  }

  if (lower in NAMED_KEY_ALIASES) {
    return NAMED_KEY_ALIASES[lower];
  }

  const keyCodeMatch = /^Key([A-Z])$/i.exec(token);
  if (keyCodeMatch) {
    return keyCodeMatch[1].toUpperCase();
  }

  const digitCodeMatch = /^Digit([0-9])$/i.exec(token);
  if (digitCodeMatch) {
    return digitCodeMatch[1];
  }

  const fnMatch = FUNCTION_KEY_RE.exec(token);
  if (fnMatch) {
    return `F${fnMatch[1]}`;
  }

  if (/^[a-z]$/i.test(token)) {
    return token.toUpperCase();
  }

  if (/^[0-9]$/.test(token)) {
    return token;
  }

  if (token.length === 1) {
    const code = token.charCodeAt(0);
    if (code >= 33 && code <= 126) {
      return token;
    }
    return null;
  }

  return null;
}

function splitShortcutTokens(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed === "+") {
    return ["+"];
  }
  const hasTrailingLiteralPlus = trimmed.endsWith("++");
  const base = hasTrailingLiteralPlus ? trimmed.slice(0, -1) : trimmed;
  const parts = base.split("+").map((p) => p.trim());
  if (hasTrailingLiteralPlus) {
    if (parts.length > 0 && parts[parts.length - 1] === "") {
      parts[parts.length - 1] = "+";
    } else {
      parts.push("+");
    }
  }
  if (parts.some((p) => p.length === 0)) {
    return null;
  }
  return parts;
}

function formatParsedShortcut(parsed: ParsedShortcut): string {
  const parts: string[] = [];
  if (parsed.ctrlOrMeta) parts.push("Ctrl");
  if (parsed.alt) parts.push("Alt");
  if (parsed.shift) parts.push("Shift");
  parts.push(parsed.key);
  return parts.join("+");
}

function extractKeyFromKeyboardEvent(event: ShortcutEventLike): string | null {
  const rawKey = typeof event.key === "string" ? event.key : "";
  const rawCode = typeof event.code === "string" ? event.code : "";

  if (
    BARE_MODIFIER_CODES.has(rawCode) ||
    BARE_MODIFIER_KEYS.has(rawKey.trim().toLowerCase())
  ) {
    return null;
  }

  // Normalize Shift+digit ("!" -> "1") and macOS Option+digit via physical Digit* code
  const digitCodeMatch = /^Digit([0-9])$/.exec(rawCode);
  if (digitCodeMatch) {
    return digitCodeMatch[1];
  }

  if (
    rawCode === "Space" ||
    rawKey === " " ||
    rawKey.toLowerCase() === "spacebar"
  ) {
    return "Space";
  }

  // Prefer ASCII letter when available (respects layouts while uppercasing Shift+letter),
  // and fall back to physical Key* code when macOS Option/IME emits non-ASCII glyphs.
  if (/^[a-z]$/i.test(rawKey)) {
    return rawKey.toUpperCase();
  }
  const keyCodeMatch = /^Key([A-Z])$/i.exec(rawCode);
  if (keyCodeMatch) {
    return keyCodeMatch[1].toUpperCase();
  }

  const fnMatch =
    FUNCTION_KEY_RE.exec(rawKey.trim()) ?? FUNCTION_KEY_RE.exec(rawCode);
  if (fnMatch) {
    return `F${fnMatch[1]}`;
  }

  const normalizedKey = normalizeKeyToken(rawKey);
  if (normalizedKey) {
    return normalizedKey;
  }

  if (rawCode in CODE_PUNCTUATION_MAP) {
    return CODE_PUNCTUATION_MAP[rawCode];
  }

  const numpadMatch = /^Numpad([0-9])$/.exec(rawCode);
  if (numpadMatch) {
    return numpadMatch[1];
  }

  return null;
}

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") {
    return false;
  }
  const platform = (
    navigator.platform ||
    navigator.userAgent ||
    ""
  ).toLowerCase();
  return (
    platform.includes("mac") ||
    platform.includes("iphone") ||
    platform.includes("ipad")
  );
}

export function parseShortcut(shortcut: string): ParsedShortcut | null {
  if (typeof shortcut !== "string") {
    return null;
  }
  const tokens = splitShortcutTokens(shortcut);
  if (!tokens || tokens.length === 0) {
    return null;
  }

  let ctrlOrMeta = false;
  let alt = false;
  let shift = false;
  let key: string | null = null;

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (isCtrlModifierToken(lower)) {
      ctrlOrMeta = true;
      continue;
    }
    if (isAltModifierToken(lower)) {
      alt = true;
      continue;
    }
    if (isShiftModifierToken(lower)) {
      shift = true;
      continue;
    }
    if (key !== null) {
      return null;
    }
    const normalized = normalizeKeyToken(token);
    if (!normalized) {
      return null;
    }
    key = normalized;
  }

  if (key === null) {
    return null;
  }

  return { ctrlOrMeta, alt, shift, key };
}

export function normalizeShortcut(shortcut: string): string | null {
  const parsed = parseShortcut(shortcut);
  return parsed ? formatParsedShortcut(parsed) : null;
}

const DISPLAY_KEY_LABELS: Record<string, string> = {
  Plus: "+",
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
};

export function formatShortcutLabel(
  shortcut: string,
  options?: { mac?: boolean },
): string {
  const parsed = parseShortcut(shortcut);
  if (!parsed) {
    return shortcut.trim();
  }

  const useMac = options?.mac ?? isMacPlatform();
  const displayKey = DISPLAY_KEY_LABELS[parsed.key] ?? parsed.key;

  if (useMac) {
    let label = "";
    if (parsed.ctrlOrMeta) label += "⌘";
    if (parsed.alt) label += "⌥";
    if (parsed.shift) label += "⇧";
    label += displayKey;
    return label;
  }

  const parts: string[] = [];
  if (parsed.ctrlOrMeta) parts.push("Ctrl");
  if (parsed.alt) parts.push("Alt");
  if (parsed.shift) parts.push("Shift");
  parts.push(displayKey);
  return parts.join("+");
}

function shouldIgnoreKeyboardEvent(event: ShortcutEventLike): boolean {
  const rawKey =
    typeof event.key === "string" ? event.key.trim().toLowerCase() : "";
  if (
    Boolean(event.isComposing) ||
    event.keyCode === 229 ||
    rawKey === "process"
  ) {
    return true;
  }
  if (Boolean(event.getModifierState?.("AltGraph"))) {
    return true;
  }
  return false;
}

export function shortcutFromKeyboardEvent(
  event: ShortcutEventLike,
): string | null {
  if (shouldIgnoreKeyboardEvent(event)) {
    return null;
  }
  const key = extractKeyFromKeyboardEvent(event);
  if (!key) {
    return null;
  }
  return formatParsedShortcut({
    ctrlOrMeta: Boolean(event.ctrlKey || event.metaKey),
    alt: Boolean(event.altKey),
    shift: Boolean(event.shiftKey),
    key,
  });
}

export function matchesShortcut(
  event: ShortcutEventLike,
  shortcut: string,
): boolean {
  if (shouldIgnoreKeyboardEvent(event)) {
    return false;
  }
  const parsed = parseShortcut(shortcut);
  if (!parsed) {
    return false;
  }
  if (
    Boolean(event.ctrlKey || event.metaKey) !== parsed.ctrlOrMeta ||
    Boolean(event.altKey) !== parsed.alt ||
    Boolean(event.shiftKey) !== parsed.shift
  ) {
    return false;
  }
  const eventKey = extractKeyFromKeyboardEvent(event);
  return eventKey !== null && eventKey === parsed.key;
}

export function validateAiShortcut(
  shortcut: string,
  otherShortcut?: string,
): ShortcutValidationResult {
  const parsed = parseShortcut(shortcut);
  if (!parsed) {
    return {
      valid: false,
      normalized: null,
      error: "Invalid keyboard shortcut.",
    };
  }

  const normalized = formatParsedShortcut(parsed);
  const isFunctionKey = FUNCTION_KEY_RE.test(parsed.key);

  if (!parsed.ctrlOrMeta && !parsed.alt && !isFunctionKey) {
    return {
      valid: false,
      normalized: null,
      error: "Include Ctrl or Alt (or use F1–F12).",
    };
  }

  if (parsed.key === "Escape") {
    return {
      valid: false,
      normalized: null,
      error: "Escape cannot be bound as an AI shortcut.",
    };
  }

  if (RESERVED_SYSTEM_SHORTCUTS.has(normalized)) {
    return {
      valid: false,
      normalized: null,
      error: `${normalized} is reserved for system editing.`,
    };
  }

  if (otherShortcut) {
    const otherNormalized = normalizeShortcut(otherShortcut);
    if (otherNormalized && normalized === otherNormalized) {
      return {
        valid: false,
        normalized: null,
        error: "Conflicts with the other AI shortcut.",
      };
    }
  }

  return {
    valid: true,
    normalized,
  };
}
