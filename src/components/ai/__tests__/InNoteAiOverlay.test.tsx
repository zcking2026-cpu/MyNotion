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
import { PROPOSE_NOTE_EDIT_TOOL_NAME } from "../../../lib/ai/inNoteRouter";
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
  IN_NOTE_QUICK_ACTIONS,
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

function emitProposeEditToolCall(
  onEvent: (event: tauriApi.LlmStreamEvent) => void,
  payload: {
    scope: "selection" | "paragraph" | "cursor" | "block" | "whole_note";
    block_id?: string;
    replacement_markdown: string;
    summary?: string;
  },
  callId = "tc-edit-1",
) {
  const json = JSON.stringify(payload);
  const splitAt = Math.max(1, Math.floor(json.length / 2));
  onEvent({
    type: "tool_call_start",
    id: callId,
    name: PROPOSE_NOTE_EDIT_TOOL_NAME,
  });
  onEvent({
    type: "tool_call_args_delta",
    id: callId,
    args_delta: json.slice(0, splitAt),
  });
  onEvent({
    type: "tool_call_args_delta",
    id: callId,
    args_delta: json.slice(splitAt),
  });
  onEvent({ type: "tool_call_end", id: callId });
  onEvent({ type: "done", stop_reason: "tool_calls" });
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

  it("renders minimal capsule with zero manual mode/scope toggle buttons, conditional pills, and zero emojis", async () => {
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    const emojiRe = /\p{Extended_Pictographic}/u;
    expect(IN_NOTE_QUICK_ACTIONS).toHaveLength(5);
    for (const action of IN_NOTE_QUICK_ACTIONS) {
      expect(emojiRe.test(action.label)).toBe(false);
      expect(emojiRe.test(action.description)).toBe(false);
    }

    let editorInstance: Editor | null = null;
    render(
      <NotionEditor
        notePath="notes/minimal.md"
        initialRaw={"Sample paragraph text\n"}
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

    // Case 1: Unconfigured provider + collapsed cursor -> shows 配置模型, hides 已选 N 字, zero manual toggles
    let rerenderOverlay!: (ui: React.ReactElement) => void;
    await act(async () => {
      const rendered = render(
        <InNoteAiOverlay
          editor={editorInstance}
          trigger={{ selectionText: "", range: { from: 1, to: 1 }, mode: "slash" }}
          notePath="notes/minimal.md"
          onCommitDiff={vi.fn()}
          onClose={vi.fn()}
          onOpenSettings={onOpenSettings}
        />,
      );
      rerenderOverlay = rendered.rerender;
    });

    expect(screen.queryByRole("button", { name: /笔记模式/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /对话模式/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^光标处$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^整篇笔记$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^当前段落$/i })).toBeNull();
    expect(screen.queryByText(/已选 \d+ 字/)).toBeNull();

    const configBtn = screen.getByRole("button", { name: /配置模型/i });
    fireEvent.click(configBtn);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    for (const label of ["扩写润色", "精简提炼", "找出段落问题", "校对语病", "整理成表格"]) {
      expect(screen.getByRole("button", { name: label })).toBeTruthy();
    }
    expect(emojiRe.test(screen.getByRole("dialog", { name: "笔记 AI 助手" }).textContent ?? "")).toBe(false);

    // Case 2: Configured provider + selection -> hides 配置模型, shows 已选 N 字
    await act(async () => {
      seedTestProvider("prov-min");
      rerenderOverlay(
        <InNoteAiOverlay
          editor={editorInstance}
          trigger={{
            selectionText: "Sample paragraph",
            range: { from: 1, to: 17 },
            mode: "selection",
          }}
          notePath="notes/minimal.md"
          onCommitDiff={vi.fn()}
          onClose={vi.fn()}
          onOpenSettings={onOpenSettings}
        />,
      );
    });

    expect(screen.queryByRole("button", { name: /配置模型/i })).toBeNull();
    expect(screen.getByText("已选 15 字")).toBeTruthy();
  });

  it("Flow 1: Turn 1 edit intent calls propose_note_edit -> in-doc red/green diff without mutating doc, commits with pre_ai snapshot & single Ctrl+Z undo, and discards cleanly", async () => {
    mockWorkspaceBaselineApis();
    seedTestProvider("prov-flow1");
    const saveVersionSpy = vi
      .spyOn(tauriApi, "saveNoteVersion")
      .mockResolvedValue(null);

    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (req, onEvent) => {
        expect(req.tools?.map((t) => t.name)).toContain(PROPOSE_NOTE_EDIT_TOOL_NAME);
        queueMicrotask(() => {
          emitProposeEditToolCall(onEvent, {
            scope: "selection",
            replacement_markdown: "Hello shiny new world",
            summary: "润色选中句式",
          });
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

    const from = 1;
    const to = 1 + originalText.length;
    await act(async () => {
      ed.chain().focus().setTextSelection({ from, to }).run();
      fireEvent.keyDown(ed.view.dom, { key: "j", ctrlKey: true });
    });

    const dialog = await screen.findByRole("dialog", { name: "笔记 AI 助手" });
    expect(dialog.getAttribute("aria-modal")).toBe("false");
    expect(screen.getByText(/已选 \d+ 字/)).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "扩写润色" }));
    });

    await waitFor(() => {
      expect(container.querySelectorAll(".mn-ai-diff-del").length).toBeGreaterThan(0);
      expect(container.querySelectorAll(".mn-ai-diff-add").length).toBeGreaterThan(0);
    });
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText("修改预览 · 选中文本")).toBeTruthy();
    expect(screen.getByText("润色选中句式")).toBeTruthy();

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

    // Reopen Ctrl+J -> run -> Escape -> leaves document untouched & clears decorations
    await act(async () => {
      ed.chain().focus().setTextSelection({ from, to }).run();
      fireEvent.keyDown(ed.view.dom, { key: "j", ctrlKey: true });
    });
    await screen.findByRole("dialog", { name: "笔记 AI 助手" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "扩写润色" }));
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

  it("Flow 2: supports whole_note per-hunk accept/reject, isAccepting lock during slow save, and manual-edit invalidation", async () => {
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
        emitProposeEditToolCall(onEvent, {
          scope: "whole_note",
          replacement_markdown: proposedDoc,
          summary: "全文润色",
        });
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

    // User types instruction directly without touching any scope toggle
    const cmdInput = screen.getByLabelText("笔记 AI 指令") as HTMLInputElement;
    fireEvent.change(cmdInput, { target: { value: "帮我润色整篇笔记" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送指令" }));
    });

    await waitFor(() => {
      expect(container.querySelectorAll(".mn-ai-diff-del-block")).toHaveLength(2);
      expect(container.querySelectorAll(".mn-ai-diff-add-block")).toHaveLength(2);
    });
    expect(screen.getByText("修改预览 · 整篇笔记")).toBeTruthy();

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

    fireEvent.click(applySelectedBtn);
    fireEvent.click(applySelectedBtn);
    expect(saveVersionSpy).toHaveBeenCalledTimes(1);
    expect(applySelectedBtn.disabled).toBe(true);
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

    expect(ed.getText()).toContain("First paragraph refined cleanly.");
    expect(ed.getText()).toContain("Second paragraph original.");
    expect(ed.getText()).not.toContain("Second paragraph rewritten heavily.");

    // Reopen, generate diff, and verify manual edit invalidates stale diff cleanly
    await act(async () => {
      ed.chain().focus(1).run();
      fireEvent.keyDown(ed.view.dom, { key: "j", ctrlKey: true });
    });
    await screen.findByRole("dialog", { name: "笔记 AI 助手" });
    const cmdInput2 = screen.getByLabelText("笔记 AI 指令") as HTMLInputElement;
    fireEvent.change(cmdInput2, { target: { value: "润色全文" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送指令" }));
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

  it("Flow 3: Turn 1 diagnostic stays in Discuss with clickable anchors -> Back/Forward restore -> Turn 2 pivots autonomously to block P2 diff", async () => {
    mockWorkspaceBaselineApis();
    seedTestProvider("prov-flow3");

    const scrollSpy = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollSpy;

    try {
      let turn = 0;
      const streamSpy = vi
        .spyOn(tauriApi, "llmStreamChat")
        .mockImplementation(async (req, onEvent) => {
          turn += 1;
          expect(req.system).toContain("[[#P");
          expect(req.tools?.map((t) => t.name)).toContain(PROPOSE_NOTE_EDIT_TOOL_NAME);
          queueMicrotask(() => {
            if (turn === 1) {
              onEvent({
                type: "text_delta",
                text: "第2段逻辑跳跃：[[#P2|第2段：缺少过渡]]，建议补充前后衔接。",
              });
              onEvent({ type: "done", stop_reason: "stop" });
            } else {
              emitProposeEditToolCall(onEvent, {
                scope: "block",
                block_id: "P2",
                replacement_markdown: "承接引言后，这是第二段顺畅过渡的内容。",
                summary: "补充第2段前后过渡",
              });
            }
          });
          return `stream-flow3-${turn}`;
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

      // Turn 1: diagnostic preset -> stays in Discuss without diff dock
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "找出段落问题" }));
      });

      const anchorBtn = await screen.findByRole("button", {
        name: /P2 · 第2段：缺少过渡/i,
      });
      expect(anchorBtn).toBeTruthy();
      expect(screen.queryByRole("button", { name: /采用全部修改/i })).toBeNull();

      // Click anchor pill -> overlay closes, P2 gets .mn-ai-anchor-highlight, return chip appears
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

      // Press Alt+ArrowLeft -> InNoteAiOverlay reopens directly in unified Discuss thread
      await act(async () => {
        fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });
      });

      await waitFor(() => {
        expect(screen.getByRole("dialog", { name: "笔记 AI 助手" })).toBeTruthy();
      });
      expect(screen.queryByTestId("anchor-return-chip")).toBeNull();
      expect(screen.getByRole("button", { name: /P2 · 第2段：缺少过渡/i })).toBeTruthy();

      // Press Alt+ArrowRight -> jumps back to P2 highlight, then Alt+ArrowLeft restores again
      await act(async () => {
        fireEvent.keyDown(window, { key: "ArrowRight", altKey: true });
      });
      await waitFor(() => {
        expect(screen.queryByRole("dialog", { name: "笔记 AI 助手" })).toBeNull();
        expect(container.querySelectorAll(".mn-ai-anchor-highlight")).toHaveLength(1);
      });
      await act(async () => {
        fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });
      });
      await waitFor(() => {
        expect(screen.getByRole("dialog", { name: "笔记 AI 助手" })).toBeTruthy();
      });

      // Turn 2: User confirms edit inside the same conversation -> AI calls propose_note_edit(block P2)
      const cmdInput = screen.getByLabelText("笔记 AI 指令") as HTMLInputElement;
      fireEvent.change(cmdInput, { target: { value: "好，帮我把第2段按你的建议改了" } });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "发送指令" }));
      });

      await waitFor(() => {
        expect(streamSpy).toHaveBeenCalledTimes(2);
        expect(screen.getByText("修改预览 · 第 2 段")).toBeTruthy();
        expect(screen.getByText("补充第2段前后过渡")).toBeTruthy();
        expect(container.querySelectorAll(".mn-ai-diff-del").length).toBeGreaterThan(0);
        expect(container.querySelectorAll(".mn-ai-diff-add").length).toBeGreaterThan(0);
      });

      // Only P2 is edited on commit; P1 and P3 stay completely untouched!
      vi.spyOn(tauriApi, "saveNoteVersion").mockResolvedValue(null);
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /采用全部修改/i }));
      });
      await waitFor(() => {
        expect(screen.queryByRole("dialog", { name: "笔记 AI 助手" })).toBeNull();
      });
      expect(ed.getText()).toContain("引言");
      expect(ed.getText()).toContain("承接引言后，这是第二段顺畅过渡的内容。");
      expect(ed.getText()).toContain("这是第三段收尾。");
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("Flow 4: secondary PenLine anchor action submits targeted edit prompt in unified conversation and enters block P2 diff", async () => {
    seedTestProvider("prov-flow4");

    let turn = 0;
    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (_req, onEvent) => {
        turn += 1;
        queueMicrotask(() => {
          if (turn === 1) {
            onEvent({
              type: "text_delta",
              text: "问题定位：[[#P2|第2段：缺少过渡]]",
            });
            onEvent({ type: "done", stop_reason: "stop" });
          } else {
            emitProposeEditToolCall(onEvent, {
              scope: "block",
              block_id: "P2",
              replacement_markdown: "第2段改进后过渡正文",
              summary: "修改第2段过渡",
            });
          }
        });
        return `stream-flow4-${turn}`;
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
        onCommitDiff={(hunks, applyPending) => {
          applyInNoteDiffHunksToEditor(editorInstance!, hunks, {
            applyPendingAsAccepted: applyPending,
          });
        }}
        onClose={vi.fn()}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "找出段落问题" }));
    });

    const handoffBtn = await screen.findByRole("button", {
      name: "修改此段",
    });
    await act(async () => {
      fireEvent.click(handoffBtn);
    });

    await waitFor(() => {
      expect(streamSpy).toHaveBeenCalledTimes(2);
      expect(screen.getByText("修改预览 · 第 2 段")).toBeTruthy();
      expect(screen.getByRole("button", { name: /采用全部修改/i })).toBeTruthy();
    });

    const secondReq = streamSpy.mock.calls[1]?.[0];
    expect(secondReq?.messages.at(-1)).toMatchObject({
      role: "user",
      content: "请按刚才的建议修改第 2 段（P2 · 第2段：缺少过渡）",
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /采用全部修改/i }));
    });
    expect(editorInstance!.getText()).toContain("第2段改进后过渡正文");
    expect(editorInstance!.getText()).toContain("第3段内容");
  });

  it("supports <mynotion_edit> fallback directive, degrades malformed tool calls safely, handles unchanged diff, IME guard, Stop/unmount abort, and notePath reset", async () => {
    seedTestProvider("prov-misc");

    const abortSpy = vi.spyOn(tauriApi, "llmAbortStream").mockResolvedValue(true);
    let callIdx = 0;
    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (req, onEvent) => {
        callIdx += 1;
        if (callIdx === 1) {
          // 1. Unchanged edit proposal
          queueMicrotask(() => {
            emitProposeEditToolCall(onEvent, {
              scope: "selection",
              replacement_markdown: "Original paragraph text",
            });
          });
        } else if (callIdx === 2) {
          // 2. Malformed tool call + helpful prose -> degrades safely to prose
          queueMicrotask(() => {
            onEvent({ type: "text_delta", text: "我可以帮你直接调整这段表述。" });
            onEvent({
              type: "tool_call_start",
              id: "tc-bad",
              name: PROPOSE_NOTE_EDIT_TOOL_NAME,
            });
            onEvent({
              type: "tool_call_args_delta",
              id: "tc-bad",
              args_delta: "{malformed",
            });
            onEvent({ type: "tool_call_end", id: "tc-bad" });
            onEvent({ type: "done", stop_reason: "stop" });
          });
        } else if (callIdx === 3) {
          // 3. Fallback <mynotion_edit> directive for non-tool-calling models
          queueMicrotask(() => {
            onEvent({
              type: "text_delta",
              text: '<mynotion_edit scope="whole_note" summary="兜底指令润色">Updated paragraph text</mynotion_edit>',
            });
            onEvent({ type: "done", stop_reason: "stop" });
          });
        } else {
          // 4. Leaves stream pending for Stop / unmount abort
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
      fireEvent.click(screen.getByRole("button", { name: "扩写润色" }));
    });
    await waitFor(() => {
      expect(screen.getByText("AI 未提出实质改动")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: /采用全部修改/i })).toBeNull();

    // 2. IME composition Enter does not submit while composing
    const cmdInput = screen.getByLabelText("笔记 AI 指令") as HTMLInputElement;
    fireEvent.compositionStart(cmdInput);
    fireEvent.change(cmdInput, { target: { value: "改成更清晰的表述" } });
    fireEvent.keyDown(cmdInput, { key: "Enter" });
    expect(streamSpy).toHaveBeenCalledTimes(1);
    fireEvent.compositionEnd(cmdInput);

    // 3. Submit receives malformed tool call -> degrades safely to prose without crash or diff,
    // and Turn 2 receives status: "unchanged" for the prior unchanged propose_note_edit tool call
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送指令" }));
    });
    await waitFor(() => {
      expect(screen.getByText("我可以帮你直接调整这段表述。")).toBeTruthy();
    });
    const unchangedToolReply = streamSpy.mock.calls[1]?.[0].messages.find(
      (m) => m.role === "tool",
    );
    expect(unchangedToolReply).toBeTruthy();
    expect(JSON.parse(unchangedToolReply!.content)).toMatchObject({
      status: "unchanged",
      scope: "selection",
    });
    expect(aiDiffDecorationPluginKey.getState(editorInstance!.state)?.hunks.length ?? 0).toBe(0);

    // 4. Fallback <mynotion_edit> directive triggers diff review cleanly
    fireEvent.change(cmdInput, { target: { value: "全文润色" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送指令" }));
    });
    await waitFor(() => {
      expect(screen.getByText("修改预览 · 整篇笔记")).toBeTruthy();
      expect(screen.getByText("兜底指令润色")).toBeTruthy();
      expect(aiDiffDecorationPluginKey.getState(editorInstance!.state)?.hunks.length).toBeGreaterThan(0);
    });

    // 5. Clicking 继续调整 -> Stop aborts pending stream; notePath reset clears decorations & history; unmount aborts active stream
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^继续调整$/i }));
    });
    const followInput = screen.getByLabelText("笔记 AI 指令") as HTMLInputElement;
    fireEvent.change(followInput, { target: { value: "再精简" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送指令" }));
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
    expect(screen.getByRole("button", { name: "扩写润色" })).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "找出段落问题" }));
    });
    unmount();
    expect(abortSpy).toHaveBeenCalledTimes(2);
  });

  it("supports 继续调整 follow-up keeping unified tool history, 重新生成, and cursor insertion via propose_note_edit", async () => {
    seedTestProvider("prov-refine");
    let callNum = 0;
    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (req, onEvent) => {
        callNum += 1;
        queueMicrotask(() => {
          if (callNum === 1) {
            emitProposeEditToolCall(
              onEvent,
              {
                scope: "selection",
                replacement_markdown: "First expanded version",
                summary: "初版扩写",
              },
              "tc-1",
            );
          } else if (callNum === 2) {
            emitProposeEditToolCall(
              onEvent,
              {
                scope: "selection",
                replacement_markdown: "Tighter refined version",
                summary: "精简调整",
              },
              "tc-2",
            );
          } else {
            emitProposeEditToolCall(
              onEvent,
              {
                scope: "cursor",
                replacement_markdown: " and regenerated continuation",
                summary: "光标续写",
              },
              "tc-3",
            );
          }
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
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "扩写润色" }));
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /采用全部修改/i })).toBeTruthy();
    });

    // Follow-up refinement keeps unified conversation history (assistant tool_call + tool result)
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^继续调整$/i }));
    });
    const followInput = screen.getByLabelText("笔记 AI 指令") as HTMLInputElement;
    fireEvent.change(followInput, { target: { value: "再精简一点" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送指令" }));
    });

    await waitFor(() => {
      expect(streamSpy).toHaveBeenCalledTimes(2);
    });
    const secondReq = streamSpy.mock.calls[1]?.[0];
    expect(
      secondReq?.messages.some(
        (m) =>
          m.role === "assistant" &&
          m.tool_calls?.some((tc) => tc.arguments.includes("First expanded version")),
      ),
    ).toBe(true);
    expect(secondReq?.messages.some((m) => m.role === "tool")).toBe(true);
    expect(secondReq?.messages.at(-1)).toMatchObject({
      role: "user",
      content: "再精简一点",
    });

    // Regenerate re-runs cleanly with cursor scope -> renders 修改预览 · 光标处
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^重新生成$/i }));
    });
    await waitFor(() => {
      expect(streamSpy).toHaveBeenCalledTimes(3);
      expect(screen.getByText("修改预览 · 光标处")).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /采用全部修改/i }));
    });
    expect(editorInstance!.getText()).toBe("Seed sentence and regenerated continuation");
  });

  it("resets conversation on manual-edit invalidation so next prompt sends fresh post-edit doc, and keeps isAccepting locked during slow saveNoteVersion", async () => {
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
    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (req, onEvent) => {
        callIdx += 1;
        const replacement =
          callIdx === 1
            ? "Stale proposal before edit"
            : "Fresh proposal after slow save settled";
        queueMicrotask(() => {
          emitProposeEditToolCall(onEvent, {
            scope: "paragraph",
            replacement_markdown: replacement,
          });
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
      fireEvent.click(screen.getByRole("button", { name: "扩写润色" }));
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

    // While saveNoteVersion is still pending, input MUST remain readOnly (never disabled/blurring) & presets disabled
    const inputWhilePending = screen.getByLabelText("笔记 AI 指令") as HTMLInputElement;
    expect(inputWhilePending.readOnly).toBe(true);
    expect(inputWhilePending.disabled).toBe(false);
    expect(
      (screen.getByRole("button", { name: "扩写润色" }) as HTMLButtonElement).disabled,
    ).toBe(true);

    // Settle slow saveNoteVersion -> stale commit aborts cleanly, and isAccepting releases
    await act(async () => {
      resolveSlowSave(null);
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(
        (screen.getByLabelText("笔记 AI 指令") as HTMLInputElement).readOnly,
      ).toBe(false);
    });
    expect(ed.getText()).toBe("Original race paragraph MID_SAVE_EDIT");
    expect(ed.getText()).not.toContain("Stale proposal");

    // Next generation gets fresh post-edit doc in system prompt without stale history
    saveVersionSpy.mockResolvedValueOnce(null);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "扩写润色" }));
    });
    await waitFor(() => {
      expect(streamSpy).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("button", { name: /^采用全部修改$/i })).toBeTruthy();
    });
    const secondReq = streamSpy.mock.calls[1]?.[0];
    expect(secondReq?.system).toContain("MID_SAVE_EDIT");
    expect(secondReq?.messages).toHaveLength(1);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^采用全部修改$/i }));
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "笔记 AI 助手" })).toBeNull();
    });
    expect(ed.getText()).toBe("Fresh proposal after slow save settled");
  });

  it("aborts stale saveNoteVersion commit on mid-flight close/reopen, closes on Folder DB view, guards Escape on modal, and persists partial discuss on error", async () => {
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

    let callSeq = 0;
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(async (req, onEvent) => {
      callSeq += 1;
      queueMicrotask(() => {
        if (callSeq === 2) {
          onEvent({
            type: "text_delta",
            text: "第1段提示：[[#P1|第1段：首段定位]]",
          });
          onEvent({ type: "done", stop_reason: "stop" });
        } else if (callSeq === 4) {
          onEvent({ type: "text_delta", text: "Partial insight [[#P1|首段]]" });
          onEvent({ type: "error", message: "Upstream reset" });
        } else {
          emitProposeEditToolCall(onEvent, {
            scope: "paragraph",
            replacement_markdown: "Updated safe body",
          });
        }
      });
      return req.stream_id ?? `ws-edge-${callSeq}`;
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
      fireEvent.click(screen.getByRole("button", { name: "扩写润色" }));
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

    await act(async () => {
      resolveSaveVersion(null);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ed.getText()).toBe("Original body");
    expect(screen.getByRole("dialog", { name: "笔记 AI 助手" })).toBeTruthy();

    // 2. Anchor jump -> corner return chip -> TabBar Forward -> dismiss chip
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "找出段落问题" }));
    });
    const anchorPill = await screen.findByRole("button", {
      name: /P1 · 第1段：首段定位/i,
    });
    await act(async () => {
      fireEvent.click(anchorPill);
    });
    expect(await screen.findByTestId("anchor-return-chip")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /返回 AI 对话/i }));
    });
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "笔记 AI 助手" })).toBeTruthy();
    });
    expect(screen.getByRole("button", { name: /P1 · 第1段：首段定位/i })).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Go Forward" }));
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "笔记 AI 助手" })).toBeNull();
      expect(container.querySelectorAll(".mn-ai-anchor-highlight")).toHaveLength(1);
    });
    fireEvent.click(screen.getByRole("button", { name: "关闭返回提示" }));
    expect(screen.queryByTestId("anchor-return-chip")).toBeNull();

    // 3. Escape modal guard + Folder DB view auto-close
    await act(async () => {
      fireEvent.keyDown(ed.view.dom, { key: "j", ctrlKey: true });
    });
    await screen.findByRole("dialog", { name: "笔记 AI 助手" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "扩写润色" }));
    });
    await waitFor(() => {
      expect(aiDiffDecorationPluginKey.getState(ed.state)?.hunks.length).toBeGreaterThan(0);
    });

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

    fireEvent.click(screen.getByRole("button", { name: "Page actions for work" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Table view" }));
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "笔记 AI 助手" })).toBeNull();
    });
    expect(aiDiffDecorationPluginKey.getState(ed.state)?.hunks.length ?? 0).toBe(0);

    // 4. Stream error with partial text calls onSaveDiscussSession
    let standaloneEditor: Editor | null = null;
    render(
      <NotionEditor
        notePath="work/demo-error.md"
        initialRaw={"Original body\n"}
        onContentChange={vi.fn()}
        onEditorReady={(ed2) => {
          standaloneEditor = ed2;
        }}
      />,
    );
    await waitFor(() => {
      expect(standaloneEditor).not.toBeNull();
    });
    const onSaveDiscussSession = vi.fn();
    render(
      <InNoteAiOverlay
        editor={standaloneEditor}
        trigger={{ selectionText: "", range: { from: 1, to: 1 }, mode: "slash" }}
        notePath="work/demo-error.md"
        onCommitDiff={vi.fn()}
        onSaveDiscussSession={onSaveDiscussSession}
        onClose={vi.fn()}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "找出段落问题" }));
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

  it("rolls back unanswered user bubble and llmConversationRef on Stop mid-tool-call, and flushes same-tick text_delta via accumulatedTextRef", async () => {
    seedTestProvider("prov-stop-rollback");
    const abortSpy = vi.spyOn(tauriApi, "llmAbortStream").mockResolvedValue(true);
    const onSaveDiscussSession = vi.fn();

    let callCount = 0;
    let captureOnEvent: ((ev: tauriApi.LlmStreamEvent) => void) | null = null;
    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (req, onEvent) => {
        callCount += 1;
        captureOnEvent = onEvent;
        if (callCount === 1) {
          queueMicrotask(() => {
            onEvent({
              type: "tool_call_start",
              id: "tc-stop-1",
              name: PROPOSE_NOTE_EDIT_TOOL_NAME,
            });
            onEvent({
              type: "tool_call_args_delta",
              id: "tc-stop-1",
              args_delta: '{"scope":"whole_note"',
            });
          });
        }
        return req.stream_id ?? `stop-rollback-${callCount}`;
      });

    let editorInstance: Editor | null = null;
    render(
      <NotionEditor
        notePath="notes/stop-rollback.md"
        initialRaw={"Paragraph one\n"}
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
        notePath="notes/stop-rollback.md"
        onCommitDiff={vi.fn()}
        onSaveDiscussSession={onSaveDiscussSession}
        onClose={vi.fn()}
      />,
    );

    // Turn 1: user submits prompt; model streams tool_call_start + args_delta with zero text_delta
    const cmdInput = screen.getByLabelText("笔记 AI 指令") as HTMLInputElement;
    fireEvent.change(cmdInput, { target: { value: "帮我全面重写" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送指令" }));
    });

    await waitFor(() => {
      expect(screen.getByText("正在生成修改预览...")).toBeTruthy();
      expect(screen.getByText("帮我全面重写")).toBeTruthy();
    });

    // User clicks 停止 -> unanswered user bubble & llmConversationRef roll back, restoring quick pills
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "停止生成" }));
    });

    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("帮我全面重写")).toBeNull();
    expect(screen.getByRole("button", { name: "扩写润色" })).toBeTruthy();

    // Turn 2: fresh prompt sends only 1 user message (rolled-back Turn 1 prompt is NOT leaked)
    fireEvent.change(cmdInput, { target: { value: "改为分析结构" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送指令" }));
    });
    await waitFor(() => {
      expect(streamSpy).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("button", { name: "停止生成" })).toBeTruthy();
    });

    expect(streamSpy.mock.calls[1]?.[0].messages).toEqual([
      { role: "user", content: "改为分析结构" },
    ]);

    // Same-tick text_delta immediately followed by Stop click before React flushes streamingText
    await act(async () => {
      const stopBtn = screen.getByRole("button", { name: "停止生成" });
      captureOnEvent?.({ type: "text_delta", text: "同帧保留的部分回复" });
      fireEvent.click(stopBtn);
    });

    await waitFor(() => {
      expect(screen.getByText("同帧保留的部分回复")).toBeTruthy();
    });
    expect(screen.getByText("改为分析结构")).toBeTruthy();
    expect(onSaveDiscussSession).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: expect.arrayContaining([
          expect.objectContaining({ role: "user", text: "改为分析结构" }),
          expect.objectContaining({ role: "assistant", text: "同帧保留的部分回复" }),
        ]),
      }),
    );
  });

  it("guards stale activeProviderId with empty providers, disables MapPin anchors while streaming, and rolls back unanswered user bubble on empty stream error", async () => {
    vi.spyOn(tauriApi, "listLlmProviders").mockResolvedValue([]);
    useAiStore.setState({
      providers: [],
      activeProviderId: "stale-deleted-provider",
    });

    let callIdx = 0;
    let triggerTurn2Error: ((ev: tauriApi.LlmStreamEvent) => void) | null = null;
    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (req, onEvent) => {
        callIdx += 1;
        if (callIdx === 1) {
          queueMicrotask(() => {
            onEvent({
              type: "text_delta",
              text: "请查看 [[#P1|第1段问题]]",
            });
            onEvent({ type: "done", stop_reason: "stop" });
          });
        } else if (callIdx === 2) {
          triggerTurn2Error = onEvent;
        } else {
          queueMicrotask(() => {
            onEvent({ type: "text_delta", text: "恢复后的新回复" });
            onEvent({ type: "done", stop_reason: "stop" });
          });
        }
        return req.stream_id ?? `anchor-guard-${callIdx}`;
      });

    let editorInstance: Editor | null = null;
    render(
      <NotionEditor
        notePath="notes/anchor-guard.md"
        initialRaw={"First paragraph content\n"}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );
    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    const onJumpToAnchor = vi.fn();
    const onOpenSettings = vi.fn();
    const { rerender } = render(
      <InNoteAiOverlay
        editor={editorInstance}
        trigger={{ selectionText: "", range: { from: 1, to: 1 }, mode: "slash" }}
        notePath="notes/anchor-guard.md"
        onCommitDiff={vi.fn()}
        onJumpToAnchor={onJumpToAnchor}
        onOpenSettings={onOpenSettings}
        onClose={vi.fn()}
      />,
    );

    // Stale activeProviderId with empty providers MUST NOT invoke llmStreamChat
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "扩写润色" }));
    });
    expect(streamSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("尚未配置 AI 模型");
    expect(screen.getByRole("button", { name: "前往配置" })).toBeTruthy();

    // Seed valid provider and run Turn 1 diagnostic with clickable MapPin anchor
    await act(async () => {
      seedTestProvider("prov-valid");
      rerender(
        <InNoteAiOverlay
          editor={editorInstance}
          trigger={{ selectionText: "", range: { from: 1, to: 1 }, mode: "slash" }}
          notePath="notes/anchor-guard.md"
          onCommitDiff={vi.fn()}
          onJumpToAnchor={onJumpToAnchor}
          onOpenSettings={onOpenSettings}
          onClose={vi.fn()}
        />,
      );
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "找出段落问题" }));
    });

    const mapPinBtn = (await screen.findByRole("button", {
      name: /P1 · 第1段问题/i,
    })) as HTMLButtonElement;
    expect(mapPinBtn.disabled).toBe(false);

    // Turn 2 starts streaming -> MapPin and PenLine buttons MUST both be disabled while streaming
    const cmdInput = screen.getByLabelText("笔记 AI 指令") as HTMLInputElement;
    fireEvent.change(cmdInput, { target: { value: "未完成的追问" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送指令" }));
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "停止生成" })).toBeTruthy();
    });
    expect(mapPinBtn.disabled).toBe(true);
    expect(
      (screen.getByRole("button", { name: "修改此段" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.click(mapPinBtn);
    expect(onJumpToAnchor).not.toHaveBeenCalled();

    // Empty mid-stream error rolls back unanswered Turn 2 user bubble cleanly
    await act(async () => {
      triggerTurn2Error?.({ type: "error", message: "Stream dropped" });
    });

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Stream dropped");
    });
    expect(screen.queryByText("未完成的追问")).toBeNull();
    expect(mapPinBtn.disabled).toBe(false);

    // Turn 3 sends only Turn 1 messages + Turn 3 (no leaked "未完成的追问")
    fireEvent.change(cmdInput, { target: { value: "重新追问" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送指令" }));
    });
    await waitFor(() => {
      expect(screen.getByText("恢复后的新回复")).toBeTruthy();
    });
    const turn3Msgs = streamSpy.mock.calls[2]?.[0].messages ?? [];
    expect(turn3Msgs.some((m) => m.content === "未完成的追问")).toBe(false);
    expect(turn3Msgs.at(-1)).toEqual({ role: "user", content: "重新追问" });
  });

  it("keeps 笔记 AI 指令 focused (readOnly, not disabled) when submitting via Enter during and after streaming", async () => {
    seedTestProvider("prov-focus");

    let finishStream!: () => void;
    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (req, onEvent) => {
        finishStream = () => {
          onEvent({ type: "text_delta", text: "已经完成回答。" });
          onEvent({ type: "done", stop_reason: "stop" });
        };
        return req.stream_id ?? "stream-focus-1";
      });

    let editorInstance: Editor | null = null;
    render(
      <NotionEditor
        notePath="notes/focus.md"
        initialRaw={"Focus test paragraph.\n"}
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
        notePath="notes/focus.md"
        onCommitDiff={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const cmdInput = screen.getByLabelText("笔记 AI 指令") as HTMLInputElement;
    cmdInput.focus();
    expect(document.activeElement).toBe(cmdInput);

    fireEvent.change(cmdInput, { target: { value: "总结这一段" } });
    await act(async () => {
      fireEvent.keyDown(cmdInput, { key: "Enter" });
    });

    await waitFor(() => {
      expect(streamSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: "停止生成" })).toBeTruthy();
    });

    // While streaming: input is readOnly (NOT disabled) and stays focused!
    expect(cmdInput.readOnly).toBe(true);
    expect(cmdInput.disabled).toBe(false);
    expect(document.activeElement).toBe(cmdInput);

    // Pressing Enter while streaming must NOT trigger a second stream or blur the input
    fireEvent.keyDown(cmdInput, { key: "Enter" });
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(cmdInput);

    // Finish streaming -> input becomes editable again and stays focused!
    await act(async () => {
      finishStream();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByText("已经完成回答。")).toBeTruthy();
      expect(cmdInput.readOnly).toBe(false);
    });
    expect(document.activeElement).toBe(cmdInput);
  });

  it("runs bounded multi-step web tool flow (web_search -> web_fetch -> propose_note_edit) and renders red/green Diff in editor", async () => {
    seedTestProvider("prov-web-diff");

    const webSearchSpy = vi.spyOn(tauriApi, "webSearch").mockResolvedValue({
      query: "Tauri 2 release notes",
      source: "bing_rss",
      results: [
        {
          title: "Tauri 2.0 Release",
          url: "https://v2.tauri.app/release",
          snippet: "Tauri 2 brings mobile and desktop support.",
          published_at: "2026-11-30",
        },
      ],
    });
    const webFetchSpy = vi.spyOn(tauriApi, "webFetch").mockResolvedValue({
      url: "https://v2.tauri.app/release",
      final_url: "https://v2.tauri.app/release",
      status: 200,
      content_type: "text/html",
      title: "Tauri 2.0 Release",
      content: "Tauri 2.0 adds multi-window IPC and hardened permissions.",
      truncated: false,
    });

    let step = 0;
    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (req, onEvent) => {
        step += 1;
        expect(req.system).toMatch(/当前本地日期：\d{4}-\d{2}-\d{2}/);
        expect(req.tools?.map((t) => t.name)).toEqual([
          "propose_note_edit",
          "web_search",
          "web_fetch",
        ]);
        queueMicrotask(() => {
          if (step === 1) {
            onEvent({
              type: "tool_call_start",
              id: "tc-ws-1",
              name: "web_search",
            });
            onEvent({
              type: "tool_call_args_delta",
              id: "tc-ws-1",
              args_delta: JSON.stringify({ query: "Tauri 2 release notes", limit: 3 }),
            });
            onEvent({ type: "tool_call_end", id: "tc-ws-1" });
            onEvent({ type: "done", stop_reason: "tool_calls" });
          } else if (step === 2) {
            const wsToolMsg = req.messages.find(
              (m) => m.role === "tool" && m.tool_call_id === "tc-ws-1",
            );
            expect(wsToolMsg?.content).toContain("https://v2.tauri.app/release");
            onEvent({
              type: "tool_call_start",
              id: "tc-wf-1",
              name: "web_fetch",
            });
            onEvent({
              type: "tool_call_args_delta",
              id: "tc-wf-1",
              args_delta: JSON.stringify({
                url: "https://v2.tauri.app/release",
                max_chars: 4000,
              }),
            });
            onEvent({ type: "tool_call_end", id: "tc-wf-1" });
            onEvent({ type: "done", stop_reason: "tool_calls" });
          } else {
            const wfToolMsg = req.messages.find(
              (m) => m.role === "tool" && m.tool_call_id === "tc-wf-1",
            );
            expect(wfToolMsg?.content).toContain("hardened permissions");
            emitProposeEditToolCall(
              onEvent,
              {
                scope: "cursor",
                replacement_markdown:
                  "Tauri 2.0 重点更新：多窗口 IPC 与强化权限体系（来源：https://v2.tauri.app/release）。",
                summary: "插入 Tauri 2.0 网络调研摘要",
              },
              "tc-edit-after-web",
            );
          }
        });
        return req.stream_id ?? `web-diff-step-${step}`;
      });

    let editorInstance: Editor | null = null;
    const { container } = render(
      <NotionEditor
        notePath="notes/research.md"
        initialRaw={"调研记录：\n"}
        onContentChange={vi.fn()}
        onEditorReady={(ed) => {
          editorInstance = ed;
        }}
      />,
    );
    await waitFor(() => {
      expect(editorInstance).not.toBeNull();
    });

    const endPos = editorInstance!.state.doc.content.size - 1;
    render(
      <InNoteAiOverlay
        editor={editorInstance}
        trigger={{
          selectionText: "",
          range: { from: endPos, to: endPos },
          mode: "slash",
        }}
        notePath="notes/research.md"
        onCommitDiff={(hunks, applyPending) => {
          applyInNoteDiffHunksToEditor(editorInstance!, hunks, {
            applyPendingAsAccepted: applyPending,
          });
        }}
        onClose={vi.fn()}
      />,
    );

    const cmdInput = screen.getByLabelText("笔记 AI 指令") as HTMLInputElement;
    fireEvent.change(cmdInput, {
      target: { value: "帮我查一下 Tauri 2 最新特性并写到光标处" },
    });
    await act(async () => {
      fireEvent.keyDown(cmdInput, { key: "Enter" });
    });

    await waitFor(() => {
      expect(streamSpy).toHaveBeenCalledTimes(3);
      expect(screen.getByText("修改预览 · 光标处")).toBeTruthy();
      expect(screen.getByText("插入 Tauri 2.0 网络调研摘要")).toBeTruthy();
      expect(container.querySelectorAll(".mn-ai-diff-add").length).toBeGreaterThan(0);
    });

    expect(webSearchSpy).toHaveBeenCalledWith("Tauri 2 release notes", 3);
    expect(webFetchSpy).toHaveBeenCalledWith("https://v2.tauri.app/release", 4000);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /采用全部修改/i }));
    });
    expect(editorInstance!.getText()).toContain("多窗口 IPC 与强化权限体系");
  });

  it("handles web_search -> Discuss reply cleanly and cancels cleanly when Stop is clicked while web_search is in flight", async () => {
    seedTestProvider("prov-web-discuss");

    let resolvePendingSearch!: (res: tauriApi.WebSearchResponse) => void;
    const webSearchSpy = vi
      .spyOn(tauriApi, "webSearch")
      .mockResolvedValueOnce({
        query: "today headlines",
        source: "bing_rss",
        results: [
          {
            title: "Daily Tech Digest",
            url: "https://news.example.com/today",
            snippet: "Major open-source milestone announced.",
            published_at: "2026-11-30",
          },
        ],
      })
      .mockImplementationOnce(
        () =>
          new Promise<tauriApi.WebSearchResponse>((resolve) => {
            resolvePendingSearch = resolve;
          }),
      );

    let callNum = 0;
    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (req, onEvent) => {
        callNum += 1;
        queueMicrotask(() => {
          if (callNum === 1) {
            onEvent({
              type: "tool_call_start",
              id: "tc-d-1",
              name: "web_search",
            });
            onEvent({
              type: "tool_call_args_delta",
              id: "tc-d-1",
              args_delta: JSON.stringify({ query: "today headlines" }),
            });
            onEvent({ type: "tool_call_end", id: "tc-d-1" });
            onEvent({ type: "done", stop_reason: "tool_calls" });
          } else if (callNum === 2) {
            onEvent({
              type: "text_delta",
              text: "今日要点：开源里程碑发布（https://news.example.com/today）。",
            });
            onEvent({ type: "done", stop_reason: "stop" });
          } else if (callNum === 3) {
            onEvent({
              type: "tool_call_start",
              id: "tc-cancel-1",
              name: "web_search",
            });
            onEvent({
              type: "tool_call_args_delta",
              id: "tc-cancel-1",
              args_delta: JSON.stringify({ query: "slow pending query" }),
            });
            onEvent({ type: "tool_call_end", id: "tc-cancel-1" });
            onEvent({ type: "done", stop_reason: "tool_calls" });
          }
        });
        return req.stream_id ?? `web-discuss-${callNum}`;
      });

    let editorInstance: Editor | null = null;
    render(
      <NotionEditor
        notePath="notes/news.md"
        initialRaw={"今日笔记\n"}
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
        notePath="notes/news.md"
        onCommitDiff={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // 1. web_search -> Discuss reply
    const cmdInput = screen.getByLabelText("笔记 AI 指令") as HTMLInputElement;
    fireEvent.change(cmdInput, { target: { value: "今天有什么新闻？" } });
    await act(async () => {
      fireEvent.keyDown(cmdInput, { key: "Enter" });
    });

    await waitFor(() => {
      expect(
        screen.getByText(
          "今日要点：开源里程碑发布（https://news.example.com/today）。",
        ),
      ).toBeTruthy();
    });
    expect(streamSpy).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("in-note-web-tool-status")).toBeNull();

    // 2. Click Stop WHILE web_search is in flight -> cancels cleanly & never starts next LLM step
    fireEvent.change(cmdInput, { target: { value: "再查一个慢请求" } });
    await act(async () => {
      fireEvent.keyDown(cmdInput, { key: "Enter" });
    });

    const statusPill = await screen.findByTestId("in-note-web-tool-status");
    expect(statusPill.textContent).toContain("正在搜索网络：slow pending query");
    expect(/\p{Extended_Pictographic}/u.test(statusPill.textContent ?? "")).toBe(
      false,
    );
    expect(streamSpy).toHaveBeenCalledTimes(3);
    expect(webSearchSpy).toHaveBeenCalledTimes(2);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "停止生成" }));
    });

    expect(screen.queryByTestId("in-note-web-tool-status")).toBeNull();
    expect(screen.queryByText("再查一个慢请求")).toBeNull();
    expect(cmdInput.readOnly).toBe(false);

    // Now resolve the late in-flight webSearch -> MUST NOT trigger a 4th llmStreamChat turn!
    await act(async () => {
      resolvePendingSearch({
        query: "slow pending query",
        source: "bing_rss",
        results: [],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(streamSpy).toHaveBeenCalledTimes(3);
  });

  it("enforces Vault disabled policy for web_search in In-Note AI and returns a disabled tool error to the LLM", async () => {
    seedTestProvider("prov-web-disabled");

    vi.spyOn(tauriApi, "getToolApprovalPolicy").mockImplementation(
      async (toolId) => (toolId === "web_search" ? "disabled" : "always_allow"),
    );
    const webSearchSpy = vi.spyOn(tauriApi, "webSearch");

    let step = 0;
    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (req, onEvent) => {
        step += 1;
        queueMicrotask(() => {
          if (step === 1) {
            onEvent({
              type: "tool_call_start",
              id: "tc-dis-1",
              name: "web_search",
            });
            onEvent({
              type: "tool_call_args_delta",
              id: "tc-dis-1",
              args_delta: JSON.stringify({ query: "blocked search" }),
            });
            onEvent({ type: "tool_call_end", id: "tc-dis-1" });
            onEvent({ type: "done", stop_reason: "tool_calls" });
          } else {
            const toolMsg = req.messages.find(
              (m) => m.role === "tool" && m.tool_call_id === "tc-dis-1",
            );
            expect(toolMsg?.is_error).toBe(true);
            expect(JSON.parse(toolMsg!.content)).toEqual({
              disabled: true,
              error: "Tool 'web_search' is disabled in this Vault.",
            });
            onEvent({
              type: "text_delta",
              text: "当前 Vault 已禁用网络搜索工具。",
            });
            onEvent({ type: "done", stop_reason: "stop" });
          }
        });
        return req.stream_id ?? `disabled-web-${step}`;
      });

    let editorInstance: Editor | null = null;
    render(
      <NotionEditor
        notePath="notes/disabled-web.md"
        initialRaw={"Vault policy note\n"}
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
        notePath="notes/disabled-web.md"
        onCommitDiff={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const cmdInput = screen.getByLabelText("笔记 AI 指令") as HTMLInputElement;
    fireEvent.change(cmdInput, { target: { value: "搜一下最新新闻" } });
    await act(async () => {
      fireEvent.keyDown(cmdInput, { key: "Enter" });
    });

    await waitFor(() => {
      expect(screen.getByText("当前 Vault 已禁用网络搜索工具。")).toBeTruthy();
    });
    expect(streamSpy).toHaveBeenCalledTimes(2);
    expect(webSearchSpy).not.toHaveBeenCalled();
  });

  it("handles mixed propose_note_edit + web_search calls cleanly (skipped sibling on valid edit, invalid args error on malformed edit)", async () => {
    seedTestProvider("prov-mixed");

    const webSearchSpy = vi.spyOn(tauriApi, "webSearch").mockResolvedValue({
      query: "follow up query",
      source: "bing_rss",
      results: [],
    });

    let step = 0;
    const streamSpy = vi
      .spyOn(tauriApi, "llmStreamChat")
      .mockImplementation(async (req, onEvent) => {
        step += 1;
        queueMicrotask(() => {
          if (step === 1) {
            // Valid propose_note_edit + sibling web_search in the same step
            onEvent({
              type: "tool_call_start",
              id: "tc-mix-edit",
              name: PROPOSE_NOTE_EDIT_TOOL_NAME,
            });
            onEvent({
              type: "tool_call_args_delta",
              id: "tc-mix-edit",
              args_delta: JSON.stringify({
                scope: "selection",
                replacement_markdown: "Updated mixed text",
                summary: "混合调用修改",
              }),
            });
            onEvent({ type: "tool_call_end", id: "tc-mix-edit" });

            onEvent({
              type: "tool_call_start",
              id: "tc-mix-web",
              name: "web_search",
            });
            onEvent({
              type: "tool_call_args_delta",
              id: "tc-mix-web",
              args_delta: JSON.stringify({ query: "extra search" }),
            });
            onEvent({ type: "tool_call_end", id: "tc-mix-web" });
            onEvent({ type: "done", stop_reason: "tool_calls" });
          } else if (step === 2) {
            // Follow-up sees preview_ready for edit and skipped for web_search;
            // now emits malformed propose_note_edit + valid web_search together
            const editReply = req.messages.find(
              (m) => m.role === "tool" && m.tool_call_id === "tc-mix-edit",
            );
            const webReply = req.messages.find(
              (m) => m.role === "tool" && m.tool_call_id === "tc-mix-web",
            );
            expect(JSON.parse(editReply!.content)).toMatchObject({
              status: "preview_ready",
              scope: "selection",
            });
            expect(JSON.parse(webReply!.content)).toEqual({
              status: "skipped",
              reason: "Skipped because propose_note_edit opened diff preview.",
            });

            onEvent({
              type: "tool_call_start",
              id: "tc-bad-edit",
              name: PROPOSE_NOTE_EDIT_TOOL_NAME,
            });
            onEvent({
              type: "tool_call_args_delta",
              id: "tc-bad-edit",
              args_delta: '{"scope":"invalid_scope"}',
            });
            onEvent({ type: "tool_call_end", id: "tc-bad-edit" });

            onEvent({
              type: "tool_call_start",
              id: "tc-ok-web",
              name: "web_search",
            });
            onEvent({
              type: "tool_call_args_delta",
              id: "tc-ok-web",
              args_delta: JSON.stringify({ query: "follow up query" }),
            });
            onEvent({ type: "tool_call_end", id: "tc-ok-web" });
            onEvent({ type: "done", stop_reason: "tool_calls" });
          } else {
            const badEditReply = req.messages.find(
              (m) => m.role === "tool" && m.tool_call_id === "tc-bad-edit",
            );
            expect(badEditReply?.is_error).toBe(true);
            expect(JSON.parse(badEditReply!.content)).toEqual({
              error: "Invalid arguments for propose_note_edit.",
            });
            onEvent({ type: "text_delta", text: "已处理混合工具调用。" });
            onEvent({ type: "done", stop_reason: "stop" });
          }
        });
        return req.stream_id ?? `mixed-step-${step}`;
      });

    let editorInstance: Editor | null = null;
    render(
      <NotionEditor
        notePath="notes/mixed.md"
        initialRaw={"Original mixed text\n"}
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
        trigger={{
          selectionText: "Original mixed text",
          range: { from: 1, to: 20 },
          mode: "selection",
        }}
        notePath="notes/mixed.md"
        onCommitDiff={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "扩写润色" }));
    });
    await waitFor(() => {
      expect(screen.getByText("混合调用修改")).toBeTruthy();
    });
    expect(webSearchSpy).not.toHaveBeenCalled();

    // Follow-up verifies the skipped reply & malformed propose_note_edit sibling handling
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^继续调整$/i }));
    });
    const followInput = screen.getByLabelText("笔记 AI 指令") as HTMLInputElement;
    fireEvent.change(followInput, { target: { value: "补充核验一下" } });
    await act(async () => {
      fireEvent.keyDown(followInput, { key: "Enter" });
    });

    await waitFor(() => {
      expect(screen.getByText("已处理混合工具调用。")).toBeTruthy();
    });
    expect(streamSpy).toHaveBeenCalledTimes(3);
    expect(webSearchSpy).toHaveBeenCalledTimes(1);
  });

  it("does not steal focus after streaming finishes when an external modal dialog is open", async () => {
    seedTestProvider("prov-modal-focus");

    let finishStream!: () => void;
    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation(
      async (req, onEvent) => {
        finishStream = () => {
          onEvent({ type: "text_delta", text: "后台回复完成。" });
          onEvent({ type: "done", stop_reason: "stop" });
        };
        return req.stream_id ?? "modal-focus-stream";
      },
    );

    let editorInstance: Editor | null = null;
    render(
      <NotionEditor
        notePath="notes/modal-focus.md"
        initialRaw={"Body text\n"}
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
        notePath="notes/modal-focus.md"
        onCommitDiff={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const cmdInput = screen.getByLabelText("笔记 AI 指令") as HTMLInputElement;
    fireEvent.change(cmdInput, { target: { value: "分析这段" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送指令" }));
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "停止生成" })).toBeTruthy();
    });

    // Simulate external modal opening (and document.body as activeElement) while stream completes
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    cmdInput.blur();
    expect(document.activeElement).not.toBe(cmdInput);

    try {
      await act(async () => {
        finishStream();
        await Promise.resolve();
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(screen.getByText("后台回复完成。")).toBeTruthy();
      expect(document.activeElement).not.toBe(cmdInput);
    } finally {
      modal.remove();
    }
  });

  it("ignores late rejection from a stopped run so Run 2 activeStreamIdRef stays intact and Stop aborts Run 2", async () => {
    seedTestProvider("prov-stale-catch");

    const abortSpy = vi.spyOn(tauriApi, "llmAbortStream").mockResolvedValue(true);
    let rejectRun1!: (err: Error) => void;
    let runCount = 0;

    vi.spyOn(tauriApi, "llmStreamChat").mockImplementation((req) => {
      runCount += 1;
      if (runCount === 1) {
        return new Promise<string>((_resolve, reject) => {
          rejectRun1 = reject;
        });
      }
      return Promise.resolve(req.stream_id ?? "run-2-stream");
    });

    let editorInstance: Editor | null = null;
    render(
      <NotionEditor
        notePath="notes/stale-catch.md"
        initialRaw={"Stale catch body\n"}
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
        notePath="notes/stale-catch.md"
        onCommitDiff={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const cmdInput = screen.getByLabelText("笔记 AI 指令") as HTMLInputElement;

    // Start Run 1, then Stop Run 1 before Run 1's llmStreamChat promise settles
    fireEvent.change(cmdInput, { target: { value: "第一次请求" } });
    await act(async () => {
      fireEvent.keyDown(cmdInput, { key: "Enter" });
    });
    const stopBtn1 = await screen.findByRole("button", { name: "停止生成" });
    await act(async () => {
      fireEvent.click(stopBtn1);
    });
    expect(abortSpy).toHaveBeenCalledTimes(1);
    const run1AbortedId = abortSpy.mock.calls[0]?.[0];

    // Start Run 2
    fireEvent.change(cmdInput, { target: { value: "第二次请求" } });
    await act(async () => {
      fireEvent.keyDown(cmdInput, { key: "Enter" });
    });
    const stopBtn2 = await screen.findByRole("button", { name: "停止生成" });

    // Now Run 1's stale promise rejects AFTER Run 2 has started
    await act(async () => {
      rejectRun1(new Error("Run 1 transport reset"));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Clicking Stop on Run 2 MUST still abort Run 2's stream ID!
    await act(async () => {
      fireEvent.click(stopBtn2);
    });
    expect(abortSpy).toHaveBeenCalledTimes(2);
    expect(abortSpy.mock.calls[1]?.[0]).toBeTruthy();
    expect(abortSpy.mock.calls[1]?.[0]).not.toBe(run1AbortedId);
  });
});
