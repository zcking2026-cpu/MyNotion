import { create } from "zustand";
import type { InNoteChatMessage } from "../lib/ai/types";

export const MAX_IN_NOTE_AI_SESSIONS = 20;

export interface SavedInNoteDiscussSession {
  chatId: string;
  relPath: string;
  tabId: string;
  pane: "primary" | "split";
  messages: InNoteChatMessage[];
  lastAnchorBlockId?: string;
  updatedAt: number;
}

export interface InNoteAiState {
  sessionsById: Record<string, SavedInNoteDiscussSession>;
  saveSession: (session: SavedInNoteDiscussSession) => void;
  getSession: (chatId: string) => SavedInNoteDiscussSession | undefined;
  renameNotePath: (fromRel: string, toRel: string) => void;
  removeByNotePath: (relPath: string) => void;
  clearAll: () => void;
}

const saveOrderByChatId = new Map<string, number>();
let saveSeq = 0;

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").trim();
}

function remapPathPrefix(
  path: string,
  fromRel: string,
  toRel: string,
): string {
  const normPath = normalizeRelPath(path);
  const normFrom = normalizeRelPath(fromRel);
  const normTo = normalizeRelPath(toRel);
  if (!normFrom || !normTo) {
    return normPath;
  }
  const pathLower = normPath.toLowerCase();
  const fromLower = normFrom.toLowerCase();
  if (pathLower === fromLower) {
    return normTo;
  }
  if (pathLower.startsWith(`${fromLower}/`)) {
    return `${normTo}${normPath.slice(normFrom.length)}`;
  }
  return normPath;
}

export const useInNoteAiStore = create<InNoteAiState>((set, get) => ({
  sessionsById: {},

  saveSession: (session: SavedInNoteDiscussSession) => {
    const chatId = session.chatId.trim();
    const relPath = normalizeRelPath(session.relPath);
    if (!chatId || !relPath) {
      return;
    }

    saveSeq += 1;
    saveOrderByChatId.set(chatId, saveSeq);

    const normalized: SavedInNoteDiscussSession = {
      ...session,
      chatId,
      relPath,
      messages: session.messages.map((m) => ({ ...m })),
      updatedAt: Number.isFinite(session.updatedAt)
        ? session.updatedAt
        : Date.now(),
    };

    set((state) => {
      const merged = [
        ...Object.values(state.sessionsById).filter((s) => s.chatId !== chatId),
        normalized,
      ];

      merged.sort((a, b) => {
        if (a.updatedAt !== b.updatedAt) {
          return a.updatedAt - b.updatedAt;
        }
        return (
          (saveOrderByChatId.get(a.chatId) ?? 0) -
          (saveOrderByChatId.get(b.chatId) ?? 0)
        );
      });

      const excess = merged.length - MAX_IN_NOTE_AI_SESSIONS;
      if (excess > 0) {
        for (const evicted of merged.slice(0, excess)) {
          saveOrderByChatId.delete(evicted.chatId);
        }
      }

      const kept = excess > 0 ? merged.slice(excess) : merged;
      const nextById: Record<string, SavedInNoteDiscussSession> = {};
      for (const item of kept) {
        nextById[item.chatId] = item;
      }
      return { sessionsById: nextById };
    });
  },

  getSession: (chatId: string) => {
    return get().sessionsById[chatId];
  },

  renameNotePath: (fromRel: string, toRel: string) => {
    const normFrom = normalizeRelPath(fromRel);
    const normTo = normalizeRelPath(toRel);
    if (!normFrom || !normTo) {
      return;
    }
    set((state) => {
      let changed = false;
      const nextById: Record<string, SavedInNoteDiscussSession> = {};
      for (const [id, session] of Object.entries(state.sessionsById)) {
        const remapped = remapPathPrefix(session.relPath, normFrom, normTo);
        if (remapped !== session.relPath) {
          changed = true;
          nextById[id] = { ...session, relPath: remapped };
        } else {
          nextById[id] = session;
        }
      }
      return changed ? { sessionsById: nextById } : state;
    });
  },

  removeByNotePath: (relPath: string) => {
    const normTarget = normalizeRelPath(relPath).toLowerCase();
    if (!normTarget) {
      return;
    }
    const prefix = `${normTarget}/`;
    set((state) => {
      let removed = false;
      const nextById: Record<string, SavedInNoteDiscussSession> = {};
      for (const [id, session] of Object.entries(state.sessionsById)) {
        const sessionLower = normalizeRelPath(session.relPath).toLowerCase();
        if (sessionLower === normTarget || sessionLower.startsWith(prefix)) {
          removed = true;
          saveOrderByChatId.delete(id);
        } else {
          nextById[id] = session;
        }
      }
      return removed ? { sessionsById: nextById } : state;
    });
  },

  clearAll: () => {
    saveOrderByChatId.clear();
    set({ sessionsById: {} });
  },
}));
