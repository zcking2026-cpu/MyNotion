import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  applyUnifiedDiff,
  computeDiffStats,
  createUnifiedDiff,
  parseUnifiedDiff,
} from "../../../lib/ai/diff";
import * as tauriApi from "../../../lib/tauri";
import { useAiStore } from "../../../stores/aiStore";
import { useEditorStore } from "../../../stores/editorStore";
import { getTabEditor } from "../../../stores/editorStore";
import { useVaultStore } from "../../../stores/vaultStore";
import { NotionEditor } from "../../editor/NotionEditor";
import { applyInlineAiToEditor } from "../../editor/inlineAiApply";
import type { InlineAiTrigger } from "../../editor/types";
import { WorkspaceLayout } from "../../workspace/WorkspaceLayout";
import { InlineAiPopover } from "../InlineAiPopover";

beforeAll(() => {
  if (typeof Range !== "undefined") {
    if (!Range.prototype.getClientRects) {
      Range.prototype.getClientRects = () =>
        ({
          length: 0,
          item: () => null,
          [Symbol.iterator]: function* () {},
        }) as unknown as DOMRectList;
    }
    if (!Range.prototype.getBoundingClientRect) {
      Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
    }
  }
});

describe("InlineAiPopover & diff utils", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useAiStore.getState().resetStore();
    useVaultStore.getState().resetStore();
    useEditorStore.getState().clearToast();
  });

  it("test_inline_ai_streams_preview_and_replaces_as_single_undo_step", async () => {
    useAiStore.setState({
      providers: [
        {
          id: "prov-1",
          name: "OpenAI",
          kind: "openai_compatible",
          base_url: "https://api.openai.com/v1",
          model_id: "gpt-4o",
          context_window: 128000,
          temperature: 0.3,
          has_api_key: true,
          is_default: true,
          created_at: 1000,
          updated_at: 1000,
        },
      ],
      activeProviderId: "prov-1",
    });

    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (_req, onEvent) => {
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: "shiny " });
        onEvent({ type: "text_delta", text: "new " });
        onEvent({ type: "text_delta", text: "phrase" });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return "stream-1";
    });

    let editorInstance: Editor | null = null;
    const onContentChange = vi.fn();

    render(
      <NotionEditor
        notePath="inline-ai.md"
        initialRaw={"Hello old phrase world\n"}
        onContentChange={onContentChange}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    const fullDocText = editorInstance!.state.doc.textContent;
    const targetStart = fullDocText.indexOf("old phrase");
    expect(targetStart).toBeGreaterThan(0);
    const from = 1 + targetStart;
    const to = from + "old phrase".length;

    const trigger: InlineAiTrigger = {
      selectionText: "old phrase",
      range: { from, to },
      mode: "selection",
    };

    const onAccept = vi.fn((text: string, mode: "replace" | "insert_below") => {
      applyInlineAiToEditor(editorInstance!, trigger, text, mode);
    });
    const onClose = vi.fn();

    render(
      <InlineAiPopover
        trigger={trigger}
        notePath="inline-ai.md"
        onAccept={onAccept}
        onClose={onClose}
      />,
    );

    const rewriteBtn = screen.getByRole("button", { name: /^Rewrite$/i });
    await act(async () => {
      fireEvent.click(rewriteBtn);
    });

    await waitFor(() => {
      expect(screen.getByText(/shiny new phrase/)).toBeTruthy();
    });

    const replaceBtn = screen.getByRole("button", { name: /^Replace$/i });
    await act(async () => {
      fireEvent.click(replaceBtn);
    });

    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(onAccept).toHaveBeenCalledWith("shiny new phrase", "replace");
    expect(editorInstance!.state.doc.textContent).toBe("Hello shiny new phrase world");

    // A single Ctrl+Z / undo must revert the entire AI replacement in one step
    await act(async () => {
      editorInstance!.commands.undo();
    });

    expect(editorInstance!.state.doc.textContent).toBe("Hello old phrase world");
  });

  it("supports Stop/abort, Follow Up multi-turn, and Insert Below as a single undo step", async () => {
    useAiStore.setState({
      providers: [
        {
          id: "prov-1",
          name: "OpenAI",
          kind: "openai_compatible",
          base_url: "https://api.openai.com/v1",
          model_id: "gpt-4o",
          context_window: 128000,
          temperature: 0.3,
          has_api_key: true,
          is_default: true,
          created_at: 1000,
          updated_at: 1000,
        },
      ],
      activeProviderId: "prov-1",
    });

    const abortSpy = vi.spyOn(tauriApi, "llmAbortStream").mockResolvedValue(true);
    let callCount = 0;
    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (req, onEvent) => {
        callCount += 1;
        if (callCount === 1) {
          queueMicrotask(() => {
            onEvent({ type: "text_delta", text: "Partial draft" });
          });
          return req.stream_id ?? "s-1";
        }
        queueMicrotask(() => {
          onEvent({ type: "text_delta", text: "First added paragraph\n\nSecond **bold** paragraph" });
          onEvent({ type: "done", stop_reason: "stop" });
        });
        return req.stream_id ?? "s-2";
      });

    let editorInstance: Editor | null = null;
    render(
      <NotionEditor
        notePath="followup.md"
        initialRaw={"Intro paragraph\n"}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    const trigger: InlineAiTrigger = {
      selectionText: "Intro paragraph",
      range: { from: 1, to: 16 },
      mode: "selection",
    };

    render(
      <InlineAiPopover
        trigger={trigger}
        notePath="followup.md"
        onAccept={(text, mode) => {
          applyInlineAiToEditor(editorInstance!, trigger, text, mode);
        }}
        onClose={vi.fn()}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Summarize$/i }));
    });

    await waitFor(() => {
      expect(screen.getByText(/Partial draft/)).toBeTruthy();
      expect(screen.getByRole("button", { name: /Stop/i })).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Stop/i }));
    });
    expect(abortSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Follow Up/i }));
    });

    const input = screen.getByLabelText("AI instruction") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Expand into two paragraphs" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Send instruction/i }));
    });

    await waitFor(() => {
      expect(screen.getByText(/Second \*\*bold\*\* paragraph/)).toBeTruthy();
    });

    // Follow-up carries previous assistant partial draft + follow-up instruction
    const secondCallReq = streamSpy.mock.calls[1]?.[0];
    expect(secondCallReq?.messages.some((m) => m.role === "assistant" && m.content === "Partial draft")).toBe(true);
    expect(secondCallReq?.messages.at(-1)).toMatchObject({
      role: "user",
      content: "Expand into two paragraphs",
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Insert Below/i }));
    });

    expect(editorInstance!.state.doc.textContent).toContain("Intro paragraph");
    expect(editorInstance!.state.doc.textContent).toContain("First added paragraph");
    expect(editorInstance!.state.doc.textContent).toContain("Second bold paragraph");

    // Single undo removes both inserted paragraphs
    await act(async () => {
      editorInstance!.commands.undo();
    });

    expect(editorInstance!.state.doc.textContent).toBe("Intro paragraph");
  });

  it("wires Ctrl+J shortcut inside WorkspaceLayout to InlineAiPopover end-to-end", async () => {
    vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "getFoldState").mockResolvedValue([]);
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (_req, onEvent) => {
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: "AI drafted section" });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return "ws-stream-1";
    });

    useAiStore.setState({
      providers: [
        {
          id: "prov-ws",
          name: "OpenAI",
          kind: "openai_compatible",
          base_url: "https://api.openai.com/v1",
          model_id: "gpt-4o",
          context_window: 128000,
          temperature: 0.3,
          has_api_key: true,
          is_default: true,
          created_at: 1000,
          updated_at: 1000,
        },
      ],
      activeProviderId: "prov-ws",
    });

    useVaultStore.setState({
      vaultPath: "D:/MockVault",
      vaultHash: "hash-ws",
      openTabs: [
        {
          id: "tab-1",
          relPath: "notes/demo.md",
          title: "Demo",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "Existing line\n",
          savedContent: "Existing line\n",
          diskHash: "h1",
          diskMtimeMs: 1000,
          isDirty: false,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
      activeTabId: "tab-1",
      focusedPane: "primary",
    });

    render(<WorkspaceLayout />);

    await waitFor(() => {
      expect(getTabEditor("tab-1", "primary")).not.toBeNull();
    });
    const ed = getTabEditor("tab-1", "primary")!;

    await act(async () => {
      const endPos = ed.state.doc.content.size;
      ed.chain().focus(endPos).insertContent({ type: "paragraph" }).run();
    });

    await act(async () => {
      fireEvent.keyDown(ed.view.dom, { key: "j", ctrlKey: true });
    });

    const dialog = await screen.findByRole("dialog", { name: "Inline AI assistant" });
    expect(dialog).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Write draft$/i }));
    });

    await waitFor(() => {
      expect(screen.getByText("AI drafted section")).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Insert$/i }));
    });

    expect(ed.state.doc.textContent).toContain("AI drafted section");
    expect(useVaultStore.getState().openTabs[0]?.isDirty).toBe(true);
  });

  it("creates, parses, counts, and applies unified diffs via diff@^9", () => {
    const oldText = "line 1\nline 2\nline 3\n";
    const newText = "line 1\nline 2 updated\nline 3\nline 4\n";
    const patch = createUnifiedDiff("notes/sample.md", oldText, newText);
    expect(patch).toContain("--- a/notes/sample.md");
    expect(patch).toContain("+++ b/notes/sample.md");

    const parsed = parseUnifiedDiff(patch);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].oldFileName).toBe("notes/sample.md");
    expect(parsed[0].newFileName).toBe("notes/sample.md");
    expect(parsed[0].additions).toBe(2);
    expect(parsed[0].deletions).toBe(1);

    expect(computeDiffStats(patch)).toEqual({ additions: 2, deletions: 1 });
    expect(applyUnifiedDiff(oldText, patch)).toBe(newText);
  });

  it("preserves outer list items when /ai replaces a nested empty paragraph with multi-block output", async () => {
    let editorInstance: Editor | null = null;
    render(
      <NotionEditor
        notePath="nested-list.md"
        initialRaw={"- Existing item\n- \n"}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    // Locate the empty paragraph inside the second bullet listItem
    let emptyNestedPos: number | null = null;
    editorInstance!.state.doc.descendants((node, pos) => {
      if (
        node.type.name === "paragraph" &&
        node.content.size === 0 &&
        editorInstance!.state.doc.resolve(pos + 1).depth > 1
      ) {
        emptyNestedPos = pos + 1;
        return false;
      }
      return true;
    });
    expect(emptyNestedPos).not.toBeNull();

    const trigger: InlineAiTrigger = {
      selectionText: "",
      range: { from: emptyNestedPos!, to: emptyNestedPos! },
      mode: "slash",
    };

    await act(async () => {
      applyInlineAiToEditor(
        editorInstance!,
        trigger,
        "First nested paragraph\n\nSecond nested paragraph",
        "replace",
      );
    });

    expect(editorInstance!.state.doc.textContent).toContain("Existing item");
    expect(editorInstance!.state.doc.textContent).toContain("First nested paragraph");
    expect(editorInstance!.state.doc.textContent).toContain("Second nested paragraph");

    // Also verify leading heading inside nested listItem does not wipe Existing item
    await act(async () => {
      editorInstance!.commands.undo();
    });
    expect(editorInstance!.state.doc.textContent).toBe("Existing item");

    await act(async () => {
      applyInlineAiToEditor(
        editorInstance!,
        trigger,
        "## Generated Section\n\nFollow-up body",
        "replace",
      );
    });
    expect(editorInstance!.state.doc.textContent).toContain("Existing item");
    expect(editorInstance!.state.doc.textContent).toContain("Generated Section");
    expect(editorInstance!.state.doc.textContent).toContain("Follow-up body");
  });

  it("does not strip --- delimited AI responses as frontmatter or delete selected text", async () => {
    let editorInstance: Editor | null = null;
    render(
      <NotionEditor
        notePath="hr-replace.md"
        initialRaw={"Keep prefix REPLACE_ME keep suffix\n"}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    const text = editorInstance!.state.doc.textContent;
    const idx = text.indexOf("REPLACE_ME");
    const from = 1 + idx;
    const to = from + "REPLACE_ME".length;

    await act(async () => {
      applyInlineAiToEditor(
        editorInstance!,
        {
          selectionText: "REPLACE_ME",
          range: { from, to },
          mode: "selection",
        },
        "---\nSection\n---",
        "replace",
      );
    });

    const docJson = editorInstance!.getJSON();
    const types = (docJson.content ?? []).map((n) => n.type);
    expect(types).toContain("horizontalRule");
    expect(editorInstance!.state.doc.textContent).toContain("Section");
    expect(editorInstance!.state.doc.textContent).toContain("Keep prefix");
    expect(editorInstance!.state.doc.textContent).toContain("keep suffix");

    await act(async () => {
      editorInstance!.commands.undo();
    });
    expect(editorInstance!.state.doc.textContent).toBe("Keep prefix REPLACE_ME keep suffix");
  });

  it("resets transient state on notePath change and closes when switching to folder Database view", async () => {
    useAiStore.setState({
      providers: [
        {
          id: "prov-reset",
          name: "OpenAI",
          kind: "openai_compatible",
          base_url: "https://api.openai.com/v1",
          model_id: "gpt-4o",
          context_window: 128000,
          temperature: 0.3,
          has_api_key: true,
          is_default: true,
          created_at: 1000,
          updated_at: 1000,
        },
      ],
      activeProviderId: "prov-reset",
    });

    const abortSpy = vi.spyOn(tauriApi, "llmAbortStream").mockResolvedValue(true);
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (req, onEvent) => {
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: "Generated for Note A" });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return req.stream_id ?? "stream-note-a";
    });

    const stableTrigger: InlineAiTrigger = {
      selectionText: "Shared text",
      range: { from: 1, to: 12 },
      mode: "selection",
    };

    const { rerender } = render(
      <InlineAiPopover
        trigger={stableTrigger}
        notePath="note-a.md"
        onAccept={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const input = screen.getByLabelText("AI instruction") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Polish wording" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Rewrite$/i }));
    });
    await waitFor(() => {
      expect(screen.getByText("Generated for Note A")).toBeTruthy();
    });

    // Changing notePath with the exact same trigger fields must reset transient state
    rerender(
      <InlineAiPopover
        trigger={{
          selectionText: "Shared text",
          range: { from: 1, to: 12 },
          mode: "selection",
        }}
        notePath="note-b.md"
        onAccept={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.queryByText("Generated for Note A")).toBeNull();
    });
    expect((screen.getByLabelText("AI instruction") as HTMLInputElement).value).toBe("");

    // Also verify WorkspaceLayout closes InlineAiPopover when switching to Folder Database view
    vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "getFoldState").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getFolderViewSchema").mockResolvedValue(null);
    vi.spyOn(tauriApi, "saveFolderViewSchema").mockResolvedValue();
    vi.spyOn(tauriApi, "queryDatabaseNotes").mockResolvedValue([]);

    cleanup();
    useVaultStore.setState({
      vaultPath: "D:/MockVault",
      vaultHash: "hash-db-close",
      tree: [
        {
          rel_path: "work",
          name: "work",
          is_dir: true,
          mtime_ms: 1000,
          children: [],
        },
      ],
      openTabs: [
        {
          id: "tab-ws",
          relPath: "work/demo.md",
          title: "Demo",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "Existing line\n",
          savedContent: "Existing line\n",
          diskHash: "h1",
          diskMtimeMs: 1000,
          isDirty: false,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
      activeTabId: "tab-ws",
      focusedPane: "primary",
    });

    render(<WorkspaceLayout />);
    await waitFor(() => {
      expect(getTabEditor("tab-ws", "primary")).not.toBeNull();
    });
    const ed = getTabEditor("tab-ws", "primary")!;

    await act(async () => {
      const endPos = ed.state.doc.content.size;
      ed.chain().focus(endPos).insertContent({ type: "paragraph" }).run();
      fireEvent.keyDown(ed.view.dom, { key: "j", ctrlKey: true });
    });
    expect(
      await screen.findByRole("dialog", { name: "Inline AI assistant" }),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Page actions for work" }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Table view" }));
    });
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Inline AI assistant" }),
      ).toBeNull();
    });
    expect(abortSpy).not.toHaveBeenCalled();
  });

  it("test_inline_ai_double_click_accept_is_guarded_and_midflight_close_aborts_stale_apply", async () => {
    useAiStore.setState({
      providers: [
        {
          id: "prov-guard",
          name: "OpenAI",
          kind: "openai_compatible",
          base_url: "https://api.openai.com/v1",
          model_id: "gpt-4o",
          context_window: 128000,
          temperature: 0.3,
          has_api_key: true,
          is_default: true,
          created_at: 1000,
          updated_at: 1000,
        },
      ],
      activeProviderId: "prov-guard",
    });

    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (req, onEvent) => {
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: "Guarded AI output" });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return req.stream_id ?? "stream-guard";
    });

    // Part A: Standalone InlineAiPopover disables Replace/Insert Below while async onAccept is pending
    let resolveStandaloneAccept!: () => void;
    const standaloneOnAccept = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveStandaloneAccept = resolve;
        }),
    );

    const { unmount } = render(
      <InlineAiPopover
        trigger={{ selectionText: "old", range: { from: 1, to: 4 }, mode: "selection" }}
        notePath="guard.md"
        onAccept={standaloneOnAccept}
        onClose={vi.fn()}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Rewrite$/i }));
    });
    await waitFor(() => {
      expect(screen.getByText("Guarded AI output")).toBeTruthy();
    });

    const replaceBtn = screen.getByRole("button", { name: /^Replace$/i }) as HTMLButtonElement;
    const insertBelowBtn = screen.getByRole("button", {
      name: /^Insert Below$/i,
    }) as HTMLButtonElement;

    fireEvent.click(replaceBtn);
    fireEvent.click(replaceBtn);
    fireEvent.click(insertBelowBtn);

    expect(standaloneOnAccept).toHaveBeenCalledTimes(1);
    expect(replaceBtn.disabled).toBe(true);
    expect(insertBelowBtn.disabled).toBe(true);

    await act(async () => {
      resolveStandaloneAccept();
      await Promise.resolve();
    });
    expect(replaceBtn.disabled).toBe(false);
    unmount();

    // Part B: WorkspaceLayout double-click guard + mid-flight close & reopen aborts stale application
    vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "getFoldState").mockResolvedValue([]);

    let resolveSaveVersion!: (val: tauriApi.NoteVersionSummary | null) => void;
    const saveVersionSpy = vi
      .spyOn(tauriApi, "saveNoteVersion")
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveSaveVersion = resolve;
          }),
      );

    useVaultStore.setState({
      vaultPath: "D:/MockVault",
      vaultHash: "hash-guard",
      openTabs: [
        {
          id: "tab-g",
          relPath: "notes/guard.md",
          title: "Guard",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "Original body\n",
          savedContent: "Original body\n",
          diskHash: "hg",
          diskMtimeMs: 1000,
          isDirty: false,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
      activeTabId: "tab-g",
      focusedPane: "primary",
    });

    render(<WorkspaceLayout />);
    await waitFor(() => {
      expect(getTabEditor("tab-g", "primary")).not.toBeNull();
    });
    const ed = getTabEditor("tab-g", "primary")!;

    await act(async () => {
      ed.chain().focus("end").run();
      fireEvent.keyDown(ed.view.dom, { key: "j", ctrlKey: true });
    });
    expect(
      await screen.findByRole("dialog", { name: "Inline AI assistant" }),
    ).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Write draft$/i }));
    });
    await waitFor(() => {
      expect(screen.getByText("Guarded AI output")).toBeTruthy();
    });

    // Double-click Insert while saveNoteVersion is pending -> only 1 saveNoteVersion call
    const wsInsertBtn = screen.getByRole("button", { name: /^Insert$/i });
    fireEvent.click(wsInsertBtn);
    fireEvent.click(wsInsertBtn);
    expect(saveVersionSpy).toHaveBeenCalledTimes(1);

    // Close Inline AI and reopen a new session mid-flight
    fireEvent.click(screen.getByRole("button", { name: "Close Inline AI" }));
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Inline AI assistant" }),
      ).toBeNull();
    });

    await act(async () => {
      fireEvent.keyDown(ed.view.dom, { key: "j", ctrlKey: true });
    });
    expect(
      await screen.findByRole("dialog", { name: "Inline AI assistant" }),
    ).toBeTruthy();

    // Now resolve stale saveNoteVersion -> must NOT apply stale text and must NOT close the new popover
    await act(async () => {
      resolveSaveVersion(null);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ed.state.doc.textContent).toBe("Original body");
    expect(
      screen.getByRole("dialog", { name: "Inline AI assistant" }),
    ).toBeTruthy();

    // Normal accept in new session succeeds once saveNoteVersion resolves
    saveVersionSpy.mockResolvedValueOnce(null);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Write draft$/i }));
    });
    await waitFor(() => {
      expect(screen.getByText("Guarded AI output")).toBeTruthy();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Insert$/i }));
    });
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Inline AI assistant" }),
      ).toBeNull();
    });
    expect(ed.state.doc.textContent).toContain("Guarded AI output");
  });
});
