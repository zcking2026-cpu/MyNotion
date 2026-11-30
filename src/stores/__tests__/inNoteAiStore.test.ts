import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MAX_IN_NOTE_AI_SESSIONS,
  type SavedInNoteDiscussSession,
  useInNoteAiStore,
} from "../inNoteAiStore";

function makeSession(
  overrides: Partial<SavedInNoteDiscussSession> & { chatId: string },
): SavedInNoteDiscussSession {
  return {
    relPath: "notes/guide.md",
    tabId: "tab-1",
    pane: "primary",
    messages: [
      {
        id: `msg-${overrides.chatId}-1`,
        role: "user",
        text: "Check paragraph 2",
        createdAt: 1000,
      },
      {
        id: `msg-${overrides.chatId}-2`,
        role: "assistant",
        text: "See [[#P2|Missing transition]].",
        createdAt: 1001,
      },
    ],
    lastAnchorBlockId: "P2",
    updatedAt: 1000,
    ...overrides,
  };
}

describe("inNoteAiStore", () => {
  beforeEach(() => {
    useInNoteAiStore.getState().clearAll();
  });

  afterEach(() => {
    useInNoteAiStore.getState().clearAll();
  });

  it("saves and retrieves discuss sessions with normalized paths", () => {
    const session = makeSession({
      chatId: "chat-1",
      relPath: "\\Projects\\Alpha.md",
      pane: "split",
      updatedAt: 5000,
    });

    useInNoteAiStore.getState().saveSession(session);

    const fetched = useInNoteAiStore.getState().getSession("chat-1");
    expect(fetched).toBeDefined();
    expect(fetched?.relPath).toBe("Projects/Alpha.md");
    expect(fetched?.pane).toBe("split");
    expect(fetched?.messages).toHaveLength(2);
    expect(fetched?.lastAnchorBlockId).toBe("P2");
    expect(useInNoteAiStore.getState().getSession("missing")).toBeUndefined();
  });

  it("enforces FIFO cap at 20 sessions ordered by updatedAt", () => {
    expect(MAX_IN_NOTE_AI_SESSIONS).toBe(20);

    for (let i = 1; i <= 20; i += 1) {
      useInNoteAiStore.getState().saveSession(
        makeSession({
          chatId: `chat-${i}`,
          updatedAt: 1000 + i,
        }),
      );
    }

    expect(Object.keys(useInNoteAiStore.getState().sessionsById)).toHaveLength(20);

    // Refresh chat-1 so chat-2 becomes the oldest by updatedAt
    useInNoteAiStore.getState().saveSession(
      makeSession({
        chatId: "chat-1",
        updatedAt: 5000,
      }),
    );

    // Adding chat-21 should evict chat-2 (smallest updatedAt) while preserving chat-1
    useInNoteAiStore.getState().saveSession(
      makeSession({
        chatId: "chat-21",
        updatedAt: 2000,
      }),
    );

    const state = useInNoteAiStore.getState();
    expect(Object.keys(state.sessionsById)).toHaveLength(20);
    expect(state.getSession("chat-2")).toBeUndefined();
    expect(state.getSession("chat-1")?.updatedAt).toBe(5000);
    expect(state.getSession("chat-21")).toBeDefined();

    // Same-millisecond timestamps still evict in FIFO insertion order
    useInNoteAiStore.getState().clearAll();
    for (let i = 1; i <= 22; i += 1) {
      useInNoteAiStore.getState().saveSession(
        makeSession({
          chatId: `${i}`,
          updatedAt: 9999,
        }),
      );
    }
    const tiedState = useInNoteAiStore.getState();
    expect(Object.keys(tiedState.sessionsById)).toHaveLength(20);
    expect(tiedState.getSession("1")).toBeUndefined();
    expect(tiedState.getSession("2")).toBeUndefined();
    expect(tiedState.getSession("3")).toBeDefined();
    expect(tiedState.getSession("22")).toBeDefined();
  });

  it("renames note paths case-insensitively with slash normalization and handles folder prefixes", () => {
    useInNoteAiStore.getState().saveSession(
      makeSession({
        chatId: "chat-exact",
        relPath: "Projects/Q3/NoteA.md",
      }),
    );
    useInNoteAiStore.getState().saveSession(
      makeSession({
        chatId: "chat-sibling",
        relPath: "Projects/Q3-Archive/NoteA.md",
      }),
    );
    useInNoteAiStore.getState().saveSession(
      makeSession({
        chatId: "chat-other",
        relPath: "Other.md",
      }),
    );

    useInNoteAiStore
      .getState()
      .renameNotePath("projects\\q3\\notea.md", "projects\\q3\\Renamed.md");

    expect(useInNoteAiStore.getState().getSession("chat-exact")?.relPath).toBe(
      "projects/q3/Renamed.md",
    );
    expect(useInNoteAiStore.getState().getSession("chat-sibling")?.relPath).toBe(
      "Projects/Q3-Archive/NoteA.md",
    );

    // Folder rename updates nested notes without touching similarly-prefixed folders
    useInNoteAiStore.getState().renameNotePath("projects\\q3", "Archive/Q3");
    expect(useInNoteAiStore.getState().getSession("chat-exact")?.relPath).toBe(
      "Archive/Q3/Renamed.md",
    );
    expect(useInNoteAiStore.getState().getSession("chat-sibling")?.relPath).toBe(
      "Projects/Q3-Archive/NoteA.md",
    );
    expect(useInNoteAiStore.getState().getSession("chat-other")?.relPath).toBe(
      "Other.md",
    );
  });

  it("removes sessions by note or folder path and clears all cleanly", () => {
    useInNoteAiStore.getState().saveSession(
      makeSession({
        chatId: "chat-a",
        relPath: "Folder/NoteA.md",
      }),
    );
    useInNoteAiStore.getState().saveSession(
      makeSession({
        chatId: "chat-b",
        relPath: "Folder/Sub/NoteB.md",
      }),
    );
    useInNoteAiStore.getState().saveSession(
      makeSession({
        chatId: "chat-c",
        relPath: "Folder-Extra/NoteC.md",
      }),
    );

    useInNoteAiStore.getState().removeByNotePath("folder\\notea.md");
    expect(useInNoteAiStore.getState().getSession("chat-a")).toBeUndefined();
    expect(useInNoteAiStore.getState().getSession("chat-b")).toBeDefined();
    expect(useInNoteAiStore.getState().getSession("chat-c")).toBeDefined();

    useInNoteAiStore.getState().removeByNotePath("folder");
    expect(useInNoteAiStore.getState().getSession("chat-b")).toBeUndefined();
    expect(useInNoteAiStore.getState().getSession("chat-c")).toBeDefined();

    useInNoteAiStore.getState().clearAll();
    expect(useInNoteAiStore.getState().sessionsById).toEqual({});
  });
});
