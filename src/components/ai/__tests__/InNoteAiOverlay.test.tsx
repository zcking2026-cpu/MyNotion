import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  applyUnifiedDiff,
  computeDiffStats,
  computeWordDiff,
  createUnifiedDiff,
  parseUnifiedDiff,
} from "../../../lib/ai/diff";
import {
  applyInNoteDiffHunksToEditor,
  computeInNoteDiffHunks,
  resolveEditTargetRange,
} from "../../../lib/ai/inNoteDiff";
import * as tauriApi from "../../../lib/tauri";
import { useAiStore } from "../../../stores/aiStore";
import { getTabEditor, useEditorStore } from "../../../stores/editorStore";
import { useInNoteAiStore } from "../../../stores/inNoteAiStore";
import { useVaultStore } from "../../../stores/vaultStore";
import { aiDiffDecorationPluginKey } from "../../editor/extensions/AiDiffDecoration";
import { NotionEditor } from "../../editor/NotionEditor";
import type { InlineAiTrigger } from "../../editor/types";
import { WorkspaceLayout } from "../../workspace/WorkspaceLayout";
import {
  IN_NOTE_DISCUSS_PRESETS,
  IN_NOTE_EDIT_PRESETS,
  IN_NOTE_WHOLE_NOTE_PRESETS,
  InNoteAiOverlay,
} from "../InNoteAiOverlay";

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

function seedTestProvider(id = "prov-1") {
  useAiStore.setState({
    providers: [
      {
        id,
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
    activeProviderId: id,
  });
}

function mockWorkspaceBaselineApis() {
  vi.spyOn(tauriApi, "listenVaultFsEvents").mockResolvedValue(() => {});
  vi.spyOn(tauriApi, "registerWindowCloseFlush").mockResolvedValue(() => {});
  vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
  vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
  vi.spyOn(tauriApi, "getFoldState").mockResolvedValue([]);
  vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([]);
  vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
}

describe("InNoteAiOverlay & diff utils", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useAiStore.getState().resetStore();
    useVaultStore.getState().resetStore();
    useInNoteAiStore.getState().clearAll();
    useEditorStore.getState().clearToast();
  });

  it("creates, parses, counts, word-diffs, and applies unified diffs via diff@^9", () => {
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

    const wordChanges = computeWordDiff("Hello old world", "Hello new world");
    expect(wordChanges.some((c) => c.removed && c.value === "old")).toBe(true);
    expect(wordChanges.some((c) => c.added && c.value === "new")).toBe(true);
  });

  it("preserves outer list items and --- horizontal rules in applyInNoteDiffHunksToEditor", async () => {
    let editorInstance: Editor | null = null;
    const { rerender } = render(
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

    const nestedTarget = resolveEditTargetRange(
      editorInstance!,
      {
        selectionText: "",
        range: { from: emptyNestedPos!, to: emptyNestedPos! },
        mode: "slash",
      },
      "cursor",
    );
    const nestedDiff = computeInNoteDiffHunks(
      editorInstance!,
      nestedTarget,
      "## Generated Section\n\nFollow-up body",
    );

    await act(async () => {
      applyInNoteDiffHunksToEditor(editorInstance!, nestedDiff.hunks, {
        applyPendingAsAccepted: true,
      });
    });
    expect(editorInstance!.state.doc.textContent).toContain("Existing item");
    expect(editorInstance!.state.doc.textContent).toContain("Generated Section");
    expect(editorInstance!.state.doc.textContent).toContain("Follow-up body");

    rerender(
      <NotionEditor
        tabId="tab-hr"
        notePath="hr-replace.md"
        initialRaw={"Keep prefix REPLACE_ME keep suffix\n"}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );
    await waitFor(() => {
      expect(editorInstance!.state.doc.textContent).toContain("REPLACE_ME");
    });

    const text = editorInstance!.state.doc.textContent;
    const idx = text.indexOf("REPLACE_ME");
    const from = 1 + idx;
    const to = from + "REPLACE_ME".length;

    const hrTarget = resolveEditTargetRange(
      editorInstance!,
      { selectionText: "REPLACE_ME", range: { from, to }, mode: "selection" },
      "selection",
    );
    const hrDiff = computeInNoteDiffHunks(
      editorInstance!,
      hrTarget,
      "---\nSection\n---",
    );

    await act(async () => {
      applyInNoteDiffHunksToEditor(editorInstance!, hrDiff.hunks, {
        applyPendingAsAccepted: true,
      });
    });

    const types = (editorInstance!.getJSON().content ?? []).map((n) => n.type);
    expect(types).toContain("horizontalRule");
    expect(editorInstance!.state.doc.textContent).toContain("Keep prefix");
    expect(editorInstance!.state.doc.textContent).toContain("keep suffix");

    await act(async () => {
      editorInstance!.commands.undo();
    });
    expect(editorInstance!.state.doc.textContent).toBe(
      "Keep prefix REPLACE_ME keep suffix",
    );
  });

  it("Flow 1: renders in-document red/green diff without mutating doc, commits with pre_ai snapshot & single Ctrl+Z undo, and discards cleanly", async () => {
    mockWorkspaceBaselineApis();
    seedTestProvider("prov-flow1");
    const saveVersionSpy = vi
      .spyOn(tauriApi, "saveNoteVersion")
      .mockResolvedValue(null);

    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (_req, onEvent) => {
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: "Hello shiny new world" });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return "stream-flow1";
    });

    useVaultStore.setState({
      vaultPath: "D:/MockVault",
      vaultHash: "hash-flow1",
      openTabs: [
        {
          id: "tab-1",
          relPath: "notes/flow1.md",
          title: "Flow 1",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "Hello old phrase world\n",
          savedContent: "Hello old phrase world\n",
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

    const { container } = render(<WorkspaceLayout />);
    await waitFor(() => {
      expect(getTabEditor("tab-1", "primary")).not.toBeNull();
    });
    const ed = getTabEditor("tab-1", "primary")!;
    const originalText = ed.getText();
    expect(originalText).toBe("Hello old phrase world");

    // Select the sentence and press Ctrl+J
    const from = 1;
    const to = 1 + originalText.length;
    await act(async () => {
      ed.chain().focus().setTextSelection({ from, to }).run();
      fireEvent.keyDown(ed.view.dom, { key: "j", ctrlKey: true });
    });

    const dialog = await screen.findByRole("dialog", { name: "笔记 AI 助手" });
    expect(dialog.getAttribute("aria-modal")).toBe("false");

    // Run 扩写内容 preset
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /扩写内容/i }));
    });

    // Wait for ProseMirror red/green diff decorations directly inside editor
    await waitFor(() => {
      expect(container.querySelectorAll(".mn-ai-diff-del").length).toBeGreaterThan(0);
      expect(container.querySelectorAll(".mn-ai-diff-add").length).toBeGreaterThan(0);
    });

    // Underlying document MUST NOT change before confirmation
    expect(ed.getText()).toBe("Hello old phrase world");
    expect(useVaultStore.getState().openTabs[0]?.isDirty).toBe(false);
    expect(saveVersionSpy).not.toHaveBeenCalled();

    // Commit via 采用全部修改 -> saves pre_ai snapshot FIRST, applies edit, clears decorations
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /采用全部修改/i }));
    });

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "笔记 AI 助手" })).toBeNull();
    });
    expect(saveVersionSpy).toHaveBeenCalledTimes(1);
    expect(saveVersionSpy).toHaveBeenCalledWith(
      "notes/flow1.md",
      "pre_ai",
      "Hello old phrase world\n",
    );
    expect(ed.getText()).toBe("Hello shiny new world");
    expect(container.querySelectorAll(".mn-ai-diff-del").length).toBe(0);
    expect(container.querySelectorAll(".mn-ai-diff-add").length).toBe(0);

    // Single undo reverts completely
    await act(async () => {
      ed.commands.undo();
    });
    expect(ed.getText()).toBe("Hello old phrase world");

    // Reopen Ctrl+J -> run -> click 放弃 / Escape -> leaves document untouched & clears decorations
    await act(async () => {
      ed.chain().focus().setTextSelection({ from, to }).run();
      fireEvent.keyDown(ed.view.dom, { key: "j", ctrlKey: true });
    });
    await screen.findByRole("dialog", { name: "笔记 AI 助手" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /扩写内容/i }));
    });
    await waitFor(() => {
      expect(container.querySelectorAll(".mn-ai-diff-del").length).toBeGreaterThan(0);
    });

    await act(async () => {
      fireEvent.keyDown(screen.getByRole("dialog", { name: "笔记 AI 助手" }), {
        key: "Escape",
      });
    });
    expect(screen.queryByRole("dialog", { name: "笔记 AI 助手" })).toBeNull();
    expect(ed.getText()).toBe("Hello old phrase world");
    expect(container.querySelectorAll(".mn-ai-diff-del").length).toBe(0);
    expect(container.querySelectorAll(".mn-ai-diff-add").length).toBe(0);
  });

  it("Flow 2: supports per-hunk accept/reject on multi-block edits, double-click & re-submit guard during slow save, and stale diff cancellation", async () => {
    mockWorkspaceBaselineApis();
    seedTestProvider("prov-flow2");

    let resolveSaveVersion!: (val: tauriApi.NoteVersionSummary | null) => void;
    const saveVersionSpy = vi
      .spyOn(tauriApi, "saveNoteVersion")
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveSaveVersion = resolve;
          }),
      );

    const proposedDoc = [
      "# Title",
      "",
      "First paragraph refined cleanly.",
      "",
      "Middle unchanged bridge.",
      "",
      "Second paragraph rewritten heavily.",
    ].join("\n");

    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (_req, onEvent) => {
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text: proposedDoc });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return "stream-flow2";
    });

    const initialContent = [
      "# Title",
      "",
      "First paragraph original.",
      "",
      "Middle unchanged bridge.",
      "",
      "Second paragraph original.",
      "",
    ].join("\n");

    useVaultStore.setState({
      vaultPath: "D:/MockVault",
      vaultHash: "hash-flow2",
      openTabs: [
        {
          id: "tab-2",
          relPath: "notes/flow2.md",
          title: "Flow 2",
          icon: null,
          cover: null,
          fullWidth: false,
          content: initialContent,
          savedContent: initialContent,
          diskHash: "h2",
          diskMtimeMs: 1000,
          isDirty: false,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
      activeTabId: "tab-2",
      focusedPane: "primary",
    });

    const { container } = render(<WorkspaceLayout />);
    await waitFor(() => {
      expect(getTabEditor("tab-2", "primary")).not.toBeNull();
    });
    const ed = getTabEditor("tab-2", "primary")!;

    await act(async () => {
      ed.chain().focus(1).run();
      fireEvent.keyDown(ed.view.dom, { key: "j", ctrlKey: true });
    });

    await screen.findByRole("dialog", { name: "笔记 AI 助手" });

    // Switch to whole-note scope and run 润色全文
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^整篇笔记$/i }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^润色全文$/i }));
    });

    // Two block hunks render in the editor
    await waitFor(() => {
      expect(container.querySelectorAll(".mn-ai-diff-del-block")).toHaveLength(2);
      expect(container.querySelectorAll(".mn-ai-diff-add-block")).toHaveLength(2);
    });

    // Reject the second hunk; primary button switches to 应用已选修改
    const rejectBtns = screen.getAllByRole("button", { name: /拒绝修改/i });
    expect(rejectBtns).toHaveLength(2);
    await act(async () => {
      fireEvent.click(rejectBtns[1]);
    });

    expect(container.querySelectorAll(".mn-ai-diff-del-block")).toHaveLength(1);
    const applySelectedBtn = screen.getByRole("button", {
      name: /应用已选修改/i,
    }) as HTMLButtonElement;

    // Click twice while saveNoteVersion is deferred -> only 1 call, all controls disabled
    fireEvent.click(applySelectedBtn);
    fireEvent.click(applySelectedBtn);
    expect(saveVersionSpy).toHaveBeenCalledTimes(1);
    expect(applySelectedBtn.disabled).toBe(true);
    expect(
      (screen.getByRole("button", { name: /^对话模式$/i }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: /^继续调整$/i }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: /^重新生成$/i }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    await act(async () => {
      resolveSaveVersion(null);
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "笔记 AI 助手" })).toBeNull();
    });

    // Only hunk 0 was applied; hunk 1 remained original!
    expect(ed.getText()).toContain("First paragraph refined cleanly.");
    expect(ed.getText()).toContain("Second paragraph original.");
    expect(ed.getText()).not.toContain("Second paragraph rewritten heavily.");

    // Reopen, generate diff, and verify manual edit invalidates stale diff cleanly
    await act(async () => {
      ed.chain().focus(1).run();
      fireEvent.keyDown(ed.view.dom, { key: "j", ctrlKey: true });
    });
    await screen.findByRole("dialog", { name: "笔记 AI 助手" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^整篇笔记$/i }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^润色全文$/i }));
    });
    await waitFor(() => {
      expect(container.querySelectorAll(".mn-ai-diff-add-block").length).toBeGreaterThan(0);
    });

    await act(async () => {
      ed.chain().focus("end").insertContent(" manual edit").run();
    });

    await waitFor(() => {
      expect(screen.getByText(/文档已手动修改，AI 建议已重置/)).toBeTruthy();
      expect(container.querySelectorAll(".mn-ai-diff-add-block")).toHaveLength(0);
    });
  });

  it("Flow 3: supports 对话模式 paragraph anchor jump, Back-to-Chat restore (Alt+ArrowLeft / ‹), and Forward-to-Anchor (Alt+ArrowRight / ›)", async () => {
    mockWorkspaceBaselineApis();
    seedTestProvider("prov-flow3");

    const scrollSpy = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollSpy;

    try {
      vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (req, onEvent) => {
        expect(req.system).toContain("[[#P");
        queueMicrotask(() => {
          onEvent({
            type: "text_delta",
            text: "第2段逻辑跳跃：[[#P2|第2段：缺少过渡]]，建议补充前后衔接。",
          });
          onEvent({ type: "done", stop_reason: "stop" });
        });
        return "stream-flow3";
      });

      const content = [
        "# 引言",
        "",
        "这是第二段存在逻辑跳跃的内容。",
        "",
        "这是第三段收尾。",
        "",
      ].join("\n");

      useVaultStore.setState({
        vaultPath: "D:/MockVault",
        vaultHash: "hash-flow3",
        openTabs: [
          {
            id: "tab-3",
            relPath: "notes/flow3.md",
            title: "Flow 3",
            icon: null,
            cover: null,
            fullWidth: false,
            content,
            savedContent: content,
            diskHash: "h3",
            diskMtimeMs: 1000,
            isDirty: false,
            isSaving: false,
            lastSavedAt: null,
            saveError: null,
            conflict: null,
            deletedOnDisk: false,
          },
        ],
        activeTabId: "tab-3",
        focusedPane: "primary",
        navCurrent: { kind: "note", relPath: "notes/flow3.md" },
      });

      const { container } = render(<WorkspaceLayout />);
      await waitFor(() => {
        expect(getTabEditor("tab-3", "primary")).not.toBeNull();
      });
      const ed = getTabEditor("tab-3", "primary")!;

      await act(async () => {
        ed.chain().focus(1).run();
        fireEvent.keyDown(ed.view.dom, { key: "j", ctrlKey: true });
      });

      await screen.findByRole("dialog", { name: "笔记 AI 助手" });

      // Switch to 对话模式
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /^对话模式$/i }));
      });

      // Run 找出段落问题 preset
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /找出段落问题/i }));
      });

      const anchorBtn = await screen.findByRole("button", {
        name: /P2 · 第2段：缺少过渡/i,
      });
      expect(anchorBtn).toBeTruthy();

      // Click anchor pill -> overlay closes, P2 gets .mn-ai-anchor-highlight, return chip appears, navBackStack has in_note_ai_chat
      await act(async () => {
        fireEvent.click(anchorBtn);
      });

      await waitFor(() => {
        expect(screen.queryByRole("dialog", { name: "笔记 AI 助手" })).toBeNull();
      });
      await waitFor(() => {
        const highlighted = container.querySelectorAll(".mn-ai-anchor-highlight");
        expect(highlighted).toHaveLength(1);
        expect(highlighted[0].textContent).toContain("这是第二段存在逻辑跳跃的内容。");
      });
      expect(scrollSpy).toHaveBeenCalled();
      expect(screen.getByTestId("anchor-return-chip")).toBeTruthy();
      expect(useVaultStore.getState().navBackStack).toContainEqual(
        expect.objectContaining({
          kind: "in_note_ai_chat",
          relPath: "notes/flow3.md",
        }),
      );

      // Press Alt+ArrowLeft -> InNoteAiOverlay reopens in 对话模式 with exact preserved user + assistant messages
      await act(async () => {
        fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });
      });

      await waitFor(() => {
        expect(screen.getByRole("dialog", { name: "笔记 AI 助手" })).toBeTruthy();
      });
      expect(screen.queryByTestId("anchor-return-chip")).toBeNull();
      expect(
        screen.getByRole("button", { name: /^对话模式$/i }).getAttribute("aria-pressed"),
      ).toBe("true");
      expect(screen.getByText("找出段落问题")).toBeTruthy();
      expect(screen.getByRole("button", { name: /P2 · 第2段：缺少过渡/i })).toBeTruthy();

      // Press Alt+ArrowRight -> closes overlay and jumps back to P2 with highlight again
      await act(async () => {
        fireEvent.keyDown(window, { key: "ArrowRight", altKey: true });
      });

      await waitFor(() => {
        expect(screen.queryByRole("dialog", { name: "笔记 AI 助手" })).toBeNull();
        expect(container.querySelectorAll(".mn-ai-anchor-highlight")).toHaveLength(1);
      });
      expect(screen.getByTestId("anchor-return-chip")).toBeTruthy();
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("Flow 4: hands off from 对话模式 anchor to 笔记模式 targeted at block P2 with issue pre-filled", async () => {
    seedTestProvider("prov-flow4");

    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (_req, onEvent) => {
      queueMicrotask(() => {
        onEvent({
          type: "text_delta",
          text: "问题定位：[[#P2|第2段：缺少过渡]]",
        });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return "stream-flow4";
    });

    let editorInstance: Editor | null = null;
    render(
      <NotionEditor
        notePath="notes/handoff.md"
        initialRaw={"# 标题\n\n第2段原始正文\n\n第3段内容\n"}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );

    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    render(
      <InNoteAiOverlay
        editor={editorInstance}
        trigger={{ selectionText: "", range: { from: 1, to: 1 }, mode: "slash" }}
        notePath="notes/handoff.md"
        initialMode="discuss"
        onCommitDiff={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /找出段落问题/i }));
    });

    const handoffBtn = await screen.findByRole("button", {
      name: /在笔记模式中修改此段/i,
    });
    await act(async () => {
      fireEvent.click(handoffBtn);
    });

    // Switched to 笔记模式, targeted at P2, and instruction input pre-filled with anchor issue
    expect(
      screen.getByRole("button", { name: /^笔记模式$/i }).getAttribute("aria-pressed"),
    ).toBe("true");
    const editInput = screen.getByLabelText("笔记修改指令") as HTMLInputElement;
    expect(editInput.value).toContain("第2段：缺少过渡");

    // Visible scope pill 当前段落 is active (aria-pressed="true") and toggling 整篇笔记 <-> 当前段落 works
    const paraPill = screen.getByRole("button", { name: /^当前段落$/i });
    const wholePill = screen.getByRole("button", { name: /^整篇笔记$/i });
    expect(paraPill.getAttribute("aria-pressed")).toBe("true");
    expect(wholePill.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      fireEvent.click(wholePill);
    });
    expect(wholePill.getAttribute("aria-pressed")).toBe("true");
    expect(paraPill.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      fireEvent.click(paraPill);
    });
    expect(paraPill.getAttribute("aria-pressed")).toBe("true");
    expect(wholePill.getAttribute("aria-pressed")).toBe("false");

    // Editor selection now spans P2 content
    const { from, to } = editorInstance!.state.selection;
    expect(editorInstance!.state.doc.textBetween(from, to)).toBe("第2段原始正文");
  });

  it("handles unchanged diff notice, Stop/abort, mode switch clearing decorations, IME guard, and notePath reset", async () => {
    seedTestProvider("prov-misc");

    const abortSpy = vi.spyOn(tauriApi, "llmAbortStream").mockResolvedValue(true);
    let callIdx = 0;
    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (req, onEvent) => {
        callIdx += 1;
        if (callIdx === 1) {
          queueMicrotask(() => {
            onEvent({ type: "text_delta", text: "Original paragraph text" });
            onEvent({ type: "done", stop_reason: "stop" });
          });
        } else if (callIdx === 2) {
          queueMicrotask(() => {
            onEvent({ type: "text_delta", text: "Updated paragraph text" });
            onEvent({ type: "done", stop_reason: "stop" });
          });
        } else {
          // Leaves stream pending so Stop/unmount abort can be verified
          queueMicrotask(() => {
            onEvent({ type: "text_delta", text: "Partial stream..." });
          });
        }
        return req.stream_id ?? `stream-${callIdx}`;
      });

    let editorInstance: Editor | null = null;
    render(
      <NotionEditor
        notePath="notes/misc.md"
        initialRaw={"Original paragraph text\n"}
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
      selectionText: "Original paragraph text",
      range: { from: 1, to: 24 },
      mode: "selection",
    };

    const { rerender, unmount } = render(
      <InNoteAiOverlay
        editor={editorInstance}
        trigger={trigger}
        notePath="notes/misc.md"
        onCommitDiff={(hunks, applyPending) => {
          applyInNoteDiffHunksToEditor(editorInstance!, hunks, {
            applyPendingAsAccepted: applyPending,
          });
        }}
        onClose={vi.fn()}
      />,
    );

    // 1. Unchanged output shows calm notice instead of entering empty diff review
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /润色改写/i }));
    });
    await waitFor(() => {
      expect(screen.getByText("AI 未提出实质改动")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: /采用全部修改/i })).toBeNull();

    // 2. IME composition Enter does not submit while composing
    const editInput = screen.getByLabelText("笔记修改指令") as HTMLInputElement;
    fireEvent.compositionStart(editInput);
    fireEvent.change(editInput, { target: { value: "改成更清晰的表述" } });
    fireEvent.keyDown(editInput, { key: "Enter" });
    expect(streamSpy).toHaveBeenCalledTimes(1);
    fireEvent.compositionEnd(editInput);

    // 3. Submit produces diff decoration; switching to 对话模式 clears AiDiffDecoration cleanly
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送修改指令" }));
    });
    await waitFor(() => {
      expect(
        aiDiffDecorationPluginKey.getState(editorInstance!.state)?.hunks.length,
      ).toBeGreaterThan(0);
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^对话模式$/i }));
    });
    expect(
      aiDiffDecorationPluginKey.getState(editorInstance!.state)?.hunks.length ?? 0,
    ).toBe(0);

    // 4. Start pending stream in 对话模式, then Stop aborts it; rerender with new notePath resets state; unmount aborts active stream
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /找出段落问题/i }));
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "停止生成" })).toBeTruthy();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "停止生成" }));
    });
    expect(abortSpy).toHaveBeenCalledTimes(1);

    rerender(
      <InNoteAiOverlay
        editor={editorInstance}
        trigger={trigger}
        notePath="notes/other.md"
        onCommitDiff={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.queryByText(/Partial stream/)).toBeNull();
    expect(
      screen.getByRole("button", { name: /^笔记模式$/i }).getAttribute("aria-pressed"),
    ).toBe("true");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^对话模式$/i }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /找出段落问题/i }));
    });
    unmount();
    expect(abortSpy).toHaveBeenCalledTimes(2);
  });

  it("supports 继续调整 follow-up, 重新生成, provider settings shortcut, and zero decorative emojis across presets", async () => {
    // Zero decorative emojis across all preset definitions
    const emojiRe = /\p{Extended_Pictographic}/u;
    for (const p of [...IN_NOTE_EDIT_PRESETS, ...IN_NOTE_WHOLE_NOTE_PRESETS]) {
      expect(emojiRe.test(p.label)).toBe(false);
      expect(emojiRe.test(p.description)).toBe(false);
    }
    for (const p of IN_NOTE_DISCUSS_PRESETS) {
      expect(emojiRe.test(p.label)).toBe(false);
      expect(emojiRe.test(p.description)).toBe(false);
    }

    seedTestProvider("prov-refine");
    let callNum = 0;
    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (req, onEvent) => {
        callNum += 1;
        const text =
          callNum === 1
            ? "First expanded version"
            : callNum === 2
              ? "Tighter refined version"
              : "Regenerated final version";
        queueMicrotask(() => {
          onEvent({ type: "text_delta", text });
          onEvent({ type: "done", stop_reason: "stop" });
        });
        return req.stream_id ?? `s-${callNum}`;
      });

    let editorInstance: Editor | null = null;
    render(
      <NotionEditor
        notePath="notes/refine.md"
        initialRaw={"Seed sentence\n"}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );
    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    const onOpenSettings = vi.fn();
    render(
      <InNoteAiOverlay
        editor={editorInstance}
        trigger={{
          selectionText: "Seed sentence",
          range: { from: 1, to: 14 },
          mode: "selection",
        }}
        notePath="notes/refine.md"
        onCommitDiff={(hunks, applyPending) => {
          applyInNoteDiffHunksToEditor(editorInstance!, hunks, {
            applyPendingAsAccepted: applyPending,
          });
        }}
        onClose={vi.fn()}
        onOpenSettings={onOpenSettings}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /当前模型：gpt-4o/i }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /扩写内容/i }));
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /采用全部修改/i })).toBeTruthy();
    });

    // Follow-up refinement keeps conversation history
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^继续调整$/i }));
    });
    const followInput = screen.getByLabelText("笔记修改指令") as HTMLInputElement;
    fireEvent.change(followInput, { target: { value: "再精简一点" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送修改指令" }));
    });

    await waitFor(() => {
      expect(streamSpy).toHaveBeenCalledTimes(2);
    });
    const secondReq = streamSpy.mock.calls[1]?.[0];
    expect(
      secondReq?.messages.some(
        (m) => m.role === "assistant" && m.content === "First expanded version",
      ),
    ).toBe(true);
    expect(secondReq?.messages.at(-1)).toMatchObject({
      role: "user",
      content: "再精简一点",
    });

    // Regenerate re-runs cleanly and updates the diff preview
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^重新生成$/i }));
    });
    await waitFor(() => {
      expect(streamSpy).toHaveBeenCalledTimes(3);
      expect(
        aiDiffDecorationPluginKey.getState(editorInstance!.state)?.hunks[0]
          ?.insertedText,
      ).toContain("Regenerated");
    });

    // Commit applies final refined version while doc stayed untouched during review
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /采用全部修改/i }));
    });
    expect(editorInstance!.getText()).toBe("Regenerated final version");
  });

  it("aborts stale saveNoteVersion commit on mid-flight close/reopen, closes on Folder DB view, and supports return chip & TabBar ‹/› navigation", async () => {
    mockWorkspaceBaselineApis();
    vi.spyOn(tauriApi, "getFolderViewSchema").mockResolvedValue(null);
    vi.spyOn(tauriApi, "saveFolderViewSchema").mockResolvedValue();
    vi.spyOn(tauriApi, "queryDatabaseNotes").mockResolvedValue([]);
    seedTestProvider("prov-ws-edge");

    let resolveSaveVersion!: (val: tauriApi.NoteVersionSummary | null) => void;
    const saveVersionSpy = vi
      .spyOn(tauriApi, "saveNoteVersion")
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveSaveVersion = resolve;
          }),
      );

    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (req, onEvent) => {
      queueMicrotask(() => {
        if (req.system?.includes("[[#P")) {
          onEvent({
            type: "text_delta",
            text: "第1段提示：[[#P1|第1段：首段定位]]",
          });
        } else {
          onEvent({ type: "text_delta", text: "Updated safe body" });
        }
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return req.stream_id ?? "ws-edge";
    });

    useVaultStore.setState({
      vaultPath: "D:/MockVault",
      vaultHash: "hash-ws-edge",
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
          id: "tab-edge",
          relPath: "work/demo.md",
          title: "Demo",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "Original body\n",
          savedContent: "Original body\n",
          diskHash: "he",
          diskMtimeMs: 1000,
          isDirty: false,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
      activeTabId: "tab-edge",
      focusedPane: "primary",
      navCurrent: { kind: "note", relPath: "work/demo.md" },
    });

    const { container } = render(<WorkspaceLayout />);
    await waitFor(() => {
      expect(getTabEditor("tab-edge", "primary")).not.toBeNull();
    });
    const ed = getTabEditor("tab-edge", "primary")!;

    // 1. Mid-flight close & reopen aborts stale commit
    await act(async () => {
      ed.chain().focus(1).run();
      fireEvent.keyDown(ed.view.dom, { key: "j", ctrlKey: true });
    });
    await screen.findByRole("dialog", { name: "笔记 AI 助手" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^扩写内容$/i }));
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /采用全部修改/i })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /采用全部修改/i }));
    expect(saveVersionSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "关闭笔记 AI" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "笔记 AI 助手" })).toBeNull();
    });

    await act(async () => {
      fireEvent.keyDown(ed.view.dom, { key: "j", ctrlKey: true });
    });
    await screen.findByRole("dialog", { name: "笔记 AI 助手" });

    // Resolving stale saveNoteVersion must NOT mutate doc or close new overlay
    await act(async () => {
      resolveSaveVersion(null);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ed.getText()).toBe("Original body");
    expect(screen.getByRole("dialog", { name: "笔记 AI 助手" })).toBeTruthy();

    // 2. Test anchor jump -> corner return chip click -> TabBar Forward button -> dismiss chip
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^对话模式$/i }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /找出段落问题/i }));
    });
    const anchorPill = await screen.findByRole("button", {
      name: /P1 · 第1段：首段定位/i,
    });
    await act(async () => {
      fireEvent.click(anchorPill);
    });

    const chip = await screen.findByTestId("anchor-return-chip");
    expect(chip).toBeTruthy();

    // Click corner return chip -> restores 对话模式
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /返回 AI 对话/i }));
    });
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "笔记 AI 助手" })).toBeTruthy();
    });
    expect(screen.getByRole("button", { name: /P1 · 第1段：首段定位/i })).toBeTruthy();

    // Click TabBar Go Forward (›) button -> returns to P1 highlight & shows chip again
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Go Forward" }));
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "笔记 AI 助手" })).toBeNull();
      expect(container.querySelectorAll(".mn-ai-anchor-highlight")).toHaveLength(1);
      expect(screen.getByTestId("anchor-return-chip")).toBeTruthy();
    });

    // Dismiss chip via X button
    fireEvent.click(screen.getByRole("button", { name: "关闭返回提示" }));
    expect(screen.queryByTestId("anchor-return-chip")).toBeNull();

    // 3. Switching to Folder Database view closes open InNoteAiOverlay and clears diff decorations
    await act(async () => {
      fireEvent.keyDown(ed.view.dom, { key: "j", ctrlKey: true });
    });
    await screen.findByRole("dialog", { name: "笔记 AI 助手" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^扩写内容$/i }));
    });
    await waitFor(() => {
      expect(aiDiffDecorationPluginKey.getState(ed.state)?.hunks.length).toBeGreaterThan(0);
    });

    fireEvent.click(screen.getByRole("button", { name: "Page actions for work" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Table view" }));
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "笔记 AI 助手" })).toBeNull();
    });
    expect(aiDiffDecorationPluginKey.getState(ed.state)?.hunks.length ?? 0).toBe(0);
  });

  it("resets editConversationRef on manual-edit invalidation so next prompt sends fresh post-edit document text", async () => {
    mockWorkspaceBaselineApis();
    seedTestProvider("prov-fresh-ctx");

    let callCount = 0;
    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (req, onEvent) => {
        callCount += 1;
        const text =
          callCount === 1 ? "First AI draft" : "Second AI draft after manual edit";
        queueMicrotask(() => {
          onEvent({ type: "text_delta", text });
          onEvent({ type: "done", stop_reason: "stop" });
        });
        return req.stream_id ?? `ctx-${callCount}`;
      });

    useVaultStore.setState({
      vaultPath: "D:/MockVault",
      vaultHash: "hash-fresh-ctx",
      openTabs: [
        {
          id: "tab-ctx",
          relPath: "notes/ctx.md",
          title: "Ctx",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "Initial paragraph\n",
          savedContent: "Initial paragraph\n",
          diskHash: "hc",
          diskMtimeMs: 1000,
          isDirty: false,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
      activeTabId: "tab-ctx",
      focusedPane: "primary",
    });

    render(<WorkspaceLayout />);
    await waitFor(() => {
      expect(getTabEditor("tab-ctx", "primary")).not.toBeNull();
    });
    const ed = getTabEditor("tab-ctx", "primary")!;

    await act(async () => {
      ed.chain().focus(1).run();
      fireEvent.keyDown(ed.view.dom, { key: "j", ctrlKey: true });
    });
    await screen.findByRole("dialog", { name: "笔记 AI 助手" });

    // Generate initial diff
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^扩写内容$/i }));
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^采用全部修改$/i })).toBeTruthy();
    });

    // Manually edit the document while diff is open -> invalidates diff and clears editConversationRef
    await act(async () => {
      ed.chain().focus("end").insertContent(" EXTRA_USER_TEXT").run();
    });
    await waitFor(() => {
      expect(screen.getByText(/文档已手动修改，AI 建议已重置/)).toBeTruthy();
    });

    // Submit a new instruction -> must NOT send stale First AI draft as assistant history,
    // and must include fresh post-edit EXTRA_USER_TEXT in the new single-turn prompt.
    const editInput = screen.getByLabelText("笔记修改指令") as HTMLInputElement;
    fireEvent.change(editInput, { target: { value: "根据最新内容润色" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送修改指令" }));
    });

    await waitFor(() => {
      expect(streamSpy).toHaveBeenCalledTimes(2);
    });
    const secondReq = streamSpy.mock.calls[1]?.[0];
    expect(secondReq?.messages).toHaveLength(1);
    expect(secondReq?.messages[0]?.role).toBe("user");
    expect(secondReq?.messages[0]?.content).toContain("EXTRA_USER_TEXT");
    expect(secondReq?.messages[0]?.content).not.toContain("First AI draft");
  });

  it("keeps isAccepting locked during slow saveNoteVersion even if manual edit invalidates diff, releases cleanly on settle, and allows next generation", async () => {
    mockWorkspaceBaselineApis();
    seedTestProvider("prov-race");

    let resolveSlowSave!: (val: tauriApi.NoteVersionSummary | null) => void;
    const saveVersionSpy = vi
      .spyOn(tauriApi, "saveNoteVersion")
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveSlowSave = resolve;
          }),
      );

    let callIdx = 0;
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (req, onEvent) => {
      callIdx += 1;
      const text =
        callIdx === 1
          ? "Stale proposal before edit"
          : "Fresh proposal after slow save settled";
      queueMicrotask(() => {
        onEvent({ type: "text_delta", text });
        onEvent({ type: "done", stop_reason: "stop" });
      });
      return req.stream_id ?? `race-${callIdx}`;
    });

    useVaultStore.setState({
      vaultPath: "D:/MockVault",
      vaultHash: "hash-race",
      openTabs: [
        {
          id: "tab-race",
          relPath: "notes/race.md",
          title: "Race",
          icon: null,
          cover: null,
          fullWidth: false,
          content: "Original race paragraph\n",
          savedContent: "Original race paragraph\n",
          diskHash: "hr",
          diskMtimeMs: 1000,
          isDirty: false,
          isSaving: false,
          lastSavedAt: null,
          saveError: null,
          conflict: null,
          deletedOnDisk: false,
        },
      ],
      activeTabId: "tab-race",
      focusedPane: "primary",
    });

    render(<WorkspaceLayout />);
    await waitFor(() => {
      expect(getTabEditor("tab-race", "primary")).not.toBeNull();
    });
    const ed = getTabEditor("tab-race", "primary")!;

    await act(async () => {
      ed.chain().focus(1).run();
      fireEvent.keyDown(ed.view.dom, { key: "j", ctrlKey: true });
    });
    await screen.findByRole("dialog", { name: "笔记 AI 助手" });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^扩写内容$/i }));
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^采用全部修改$/i })).toBeTruthy();
    });

    // Click 采用全部修改 -> saveNoteVersion is now pending
    fireEvent.click(screen.getByRole("button", { name: /^采用全部修改$/i }));
    expect(saveVersionSpy).toHaveBeenCalledTimes(1);

    // Manually edit doc WHILE saveNoteVersion is still pending
    await act(async () => {
      ed.chain().focus("end").insertContent(" MID_SAVE_EDIT").run();
    });

    await waitFor(() => {
      expect(screen.getByText(/文档已手动修改，AI 建议已重置/)).toBeTruthy();
    });

    // Crucial: while saveNoteVersion is still pending, submit & presets MUST remain disabled (isAccepting still locked)
    const editInputWhilePending = screen.getByLabelText("笔记修改指令") as HTMLInputElement;
    expect(editInputWhilePending.disabled).toBe(true);
    expect(
      (screen.getByRole("button", { name: /^扩写内容$/i }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    // Settle slow saveNoteVersion -> stale commit aborts cleanly, and isAccepting releases
    await act(async () => {
      resolveSlowSave(null);
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(
        (screen.getByLabelText("笔记修改指令") as HTMLInputElement).disabled,
      ).toBe(false);
    });
    expect(ed.getText()).toBe("Original race paragraph MID_SAVE_EDIT");
    expect(ed.getText()).not.toContain("Stale proposal");

    // Subsequent generation succeeds cleanly and commits with a fresh saveNoteVersion
    saveVersionSpy.mockResolvedValueOnce(null);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^扩写内容$/i }));
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^采用全部修改$/i })).toBeTruthy();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^采用全部修改$/i }));
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "笔记 AI 助手" })).toBeNull();
    });
    expect(ed.getText()).toBe("Fresh proposal after slow save settled");
  });

  it("shows pressed 光标处 pill on 续写下文 from selection, closes via window Escape on ProseMirror focus, persists partial discuss on error, and resets standalone NotionEditor sessions", async () => {
    seedTestProvider("prov-polish");

    let streamSeq = 0;
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (req, onEvent) => {
      streamSeq += 1;
      if (streamSeq === 1) {
        queueMicrotask(() => {
          onEvent({ type: "text_delta", text: " continued text" });
          onEvent({ type: "done", stop_reason: "stop" });
        });
      } else {
        queueMicrotask(() => {
          onEvent({ type: "text_delta", text: "Partial insight [[#P1|首段]]" });
          onEvent({ type: "error", message: "Upstream reset" });
        });
      }
      return req.stream_id ?? `pol-${streamSeq}`;
    });

    let editorInstance: Editor | null = null;
    render(
      <NotionEditor
        notePath="notes/polish.md"
        initialRaw={"Seed phrase\n"}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );
    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    // 1. Standalone NotionEditor Ctrl+J opens InNoteAiOverlay and resets cleanly across triggers
    await act(async () => {
      editorInstance!.chain().focus().setTextSelection({ from: 1, to: 12 }).run();
      fireEvent.keyDown(editorInstance!.view.dom, { key: "j", ctrlKey: true });
    });
    await screen.findByRole("dialog", { name: "笔记 AI 助手" });
    expect(
      screen.getByRole("button", { name: /选中文本/i }).getAttribute("aria-pressed"),
    ).toBe("true");

    // Run 续写下文 from selection -> switches activeTrigger/editScope so 光标处 pill is visible and pressed
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^续写下文$/i }));
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^采用全部修改$/i })).toBeTruthy();
    });
    const cursorPill = screen.getByRole("button", { name: /^光标处$/i });
    expect(cursorPill.getAttribute("aria-pressed")).toBe("true");

    // Re-triggering standalone Ctrl+J while focus is on ProseMirror resets via key={sessionId}
    editorInstance!.view.dom.focus();
    await act(async () => {
      editorInstance!.chain().focus().setTextSelection({ from: 1, to: 12 }).run();
      fireEvent.keyDown(editorInstance!.view.dom, { key: "j", ctrlKey: true });
    });
    expect(screen.queryByRole("button", { name: /^采用全部修改$/i })).toBeNull();
    expect(
      screen.getByRole("button", { name: /选中文本/i }).getAttribute("aria-pressed"),
    ).toBe("true");

    // 2. Pressing Escape when a modal [aria-modal="true"] is open does NOT close InNoteAiOverlay;
    //    without a modal open, Escape on ProseMirror closes overlay and clears diff decorations.
    const modalStub = document.createElement("div");
    modalStub.setAttribute("role", "dialog");
    modalStub.setAttribute("aria-modal", "true");
    document.body.appendChild(modalStub);
    try {
      await act(async () => {
        fireEvent.keyDown(window, { key: "Escape" });
      });
      expect(screen.getByRole("dialog", { name: "笔记 AI 助手" })).toBeTruthy();
    } finally {
      modalStub.remove();
    }

    editorInstance!.view.dom.focus();
    await act(async () => {
      fireEvent.keyDown(editorInstance!.view.dom, { key: "Escape" });
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "笔记 AI 助手" })).toBeNull();
    });
    expect(
      aiDiffDecorationPluginKey.getState(editorInstance!.state)?.hunks.length ?? 0,
    ).toBe(0);

    // 3. Discuss stream error with partial text calls onSaveDiscussSession
    const onSaveDiscussSession = vi.fn();
    render(
      <InNoteAiOverlay
        editor={editorInstance}
        trigger={{ selectionText: "", range: { from: 1, to: 1 }, mode: "slash" }}
        notePath="notes/polish.md"
        initialMode="discuss"
        onCommitDiff={vi.fn()}
        onSaveDiscussSession={onSaveDiscussSession}
        onClose={vi.fn()}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /找出段落问题/i }));
    });

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Upstream reset");
    });
    expect(onSaveDiscussSession).toHaveBeenCalledTimes(1);
    expect(onSaveDiscussSession).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: expect.arrayContaining([
          expect.objectContaining({
            role: "assistant",
            text: "Partial insight [[#P1|首段]]",
          }),
        ]),
      }),
    );
  });
});
