import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as tauriApi from "../../../lib/tauri";
import { useVaultStore } from "../../../stores/vaultStore";
import { WorkspaceLayout } from "../../workspace/WorkspaceLayout";
import {
  DatabaseView,
  EmbeddedDatabaseView,
  FolderDatabaseView,
} from "../DatabaseView";
import { applyClientFilterAndSort, type DatabaseViewSchema } from "../types";

beforeAll(() => {
  if (typeof globalThis.PointerEvent === "undefined") {
    class MockPointerEvent extends MouseEvent {
      pointerId: number;
      pointerType: string;
      isPrimary: boolean;
      constructor(type: string, params: PointerEventInit = {}) {
        super(type, { bubbles: true, cancelable: true, ...params });
        this.pointerId = params.pointerId ?? 1;
        this.pointerType = params.pointerType ?? "mouse";
        this.isPrimary = params.isPrimary ?? true;
      }
    }
    globalThis.PointerEvent = MockPointerEvent as unknown as typeof PointerEvent;
  }
});

const SAMPLE_ROWS = [
  {
    rel_path: "work/alpha.md",
    title: "Alpha Task",
    icon: null,
    folder_rel: "work",
    tags: ["rust", "backend"],
    frontmatter: {
      title: "Alpha Task",
      status: "Todo",
      tags: ["rust", "backend"],
    },
    mtime_ms: 1000,
  },
  {
    rel_path: "work/zeta.md",
    title: "Zeta Design",
    icon: null,
    folder_rel: "work",
    tags: ["ui"],
    frontmatter: {
      title: "Zeta Design",
      status: "In Progress",
      tags: ["ui"],
    },
    mtime_ms: 2000,
  },
  {
    rel_path: "work/beta.md",
    title: "Beta Sync",
    icon: null,
    folder_rel: "work",
    tags: ["rust"],
    frontmatter: {
      title: "Beta Sync",
      status: "Todo",
      tags: ["rust"],
    },
    mtime_ms: 3000,
  },
];

describe("DatabaseView Table and Kanban views", () => {
  beforeEach(() => {
    useVaultStore.getState().resetStore?.();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useVaultStore.getState().resetStore?.();
  });

  it("test_adding_column_and_empty_kanban_lane_does_not_mutate_markdown_files", async () => {
    const initialSchema: DatabaseViewSchema = {
      view: "table",
      groupBy: "status",
      columns: [
        { key: "title", label: "Title", type: "title" },
        {
          key: "status",
          label: "Status",
          type: "select",
          options: [
            { value: "Todo", color: "gray" },
            { value: "In Progress", color: "blue" },
            { value: "Done", color: "green" },
          ],
        },
        { key: "tags", label: "Tags", type: "multi_select" },
      ],
      filters: [],
      sort: null,
    };

    vi.spyOn(tauriApi, "getFolderViewSchema").mockResolvedValue(initialSchema);
    const saveSchemaSpy = vi
      .spyOn(tauriApi, "saveFolderViewSchema")
      .mockResolvedValue();
    vi.spyOn(tauriApi, "queryDatabaseNotes").mockResolvedValue(SAMPLE_ROWS);
    const patchSpy = vi.spyOn(tauriApi, "patchNoteFrontmatter");

    render(
      <FolderDatabaseView
        folderRel="work"
        onOpenNote={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Alpha Task")).toBeTruthy();
    });

    // Add a new `priority` column in Table mode
    fireEvent.click(screen.getByRole("button", { name: "Add column" }));
    fireEvent.change(screen.getByLabelText("Column name"), {
      target: { value: "priority" },
    });
    fireEvent.change(screen.getByLabelText("Column type"), {
      target: { value: "select" },
    });
    await act(async () => {
      fireEvent.submit(screen.getByLabelText("Column name").closest("form")!);
    });

    await waitFor(() => {
      expect(saveSchemaSpy).toHaveBeenCalled();
    });
    const afterColSchema = saveSchemaSpy.mock.calls.at(-1)?.[1] as DatabaseViewSchema;
    expect(afterColSchema.columns.some((c) => c.key === "priority")).toBe(true);
    expect(patchSpy).toHaveBeenCalledTimes(0);

    // Switch to Kanban mode and add an empty `Blocked` lane
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Kanban" }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Add lane" }));
    fireEvent.change(screen.getByLabelText("Lane name"), {
      target: { value: "Blocked" },
    });
    await act(async () => {
      fireEvent.submit(screen.getByLabelText("Lane name").closest("form")!);
    });

    await waitFor(() => {
      expect(screen.getByText("Blocked")).toBeTruthy();
    });
    const afterLaneSchema = saveSchemaSpy.mock.calls.at(-1)?.[1] as DatabaseViewSchema;
    const statusCol = afterLaneSchema.columns.find((c) => c.key === "status");
    expect(statusCol?.options?.some((opt) => opt.value === "Blocked")).toBe(true);
    expect(patchSpy).toHaveBeenCalledTimes(0);
  });

  it("test_editing_table_cell_and_dragging_kanban_card_patches_only_target_note", async () => {
    const schema: DatabaseViewSchema = {
      view: "table",
      groupBy: "status",
      columns: [
        { key: "title", label: "Title", type: "title" },
        {
          key: "status",
          label: "Status",
          type: "select",
          options: [
            { value: "Todo", color: "gray" },
            { value: "In Progress", color: "blue" },
            { value: "Done", color: "green" },
          ],
        },
        { key: "priority", label: "Priority", type: "text" },
      ],
      filters: [],
      sort: null,
    };

    let rowsState = SAMPLE_ROWS.map((r) => ({
      ...r,
      frontmatter: { ...r.frontmatter, priority: "Medium" },
    }));

    vi.spyOn(tauriApi, "getFolderViewSchema").mockResolvedValue(schema);
    vi.spyOn(tauriApi, "saveFolderViewSchema").mockResolvedValue();
    vi.spyOn(tauriApi, "queryDatabaseNotes").mockImplementation(async () => rowsState);
    const patchSpy = vi
      .spyOn(tauriApi, "patchNoteFrontmatter")
      .mockImplementation(async (relPath, updates) => {
        rowsState = rowsState.map((r) =>
          r.rel_path === relPath
            ? { ...r, frontmatter: { ...r.frontmatter, ...updates } }
            : r,
        );
        return { rel_path: relPath, hash: "h-updated", mtime_ms: 5000 };
      });

    const { container } = render(
      <FolderDatabaseView folderRel="work" onOpenNote={vi.fn()} />,
    );

    await waitFor(() => {
      expect(screen.getByText("Alpha Task")).toBeTruthy();
    });

    // 1. Edit priority cell on Alpha Task only
    const alphaPriorityInput = screen.getByLabelText("Priority for Alpha Task");
    fireEvent.change(alphaPriorityInput, { target: { value: "Urgent" } });
    await act(async () => {
      fireEvent.blur(alphaPriorityInput);
    });

    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledTimes(1);
    });
    expect(patchSpy).toHaveBeenNthCalledWith(1, "work/alpha.md", {
      priority: "Urgent",
    });

    // 2. Switch to Kanban and drag Beta Sync card into the Done lane
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Kanban" }));
    });

    await waitFor(() => {
      expect(container.querySelector('[data-lane-key="Done"]')).toBeTruthy();
    });

    // Provide deterministic geometry in jsdom so @dnd-kit pointer drag detects the Done lane
    const laneEls = Array.from(
      container.querySelectorAll<HTMLElement>("[data-lane-key]"),
    );
    laneEls.forEach((el, idx) => {
      const x = idx * 300;
      el.getBoundingClientRect = () =>
        ({
          left: x,
          top: 0,
          right: x + 260,
          bottom: 500,
          width: 260,
          height: 500,
          x,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;
    });
    const betaCard = container.querySelector<HTMLElement>(
      '[data-card-rel="work/beta.md"]',
    )!;
    betaCard.getBoundingClientRect = () =>
      ({
        left: 10,
        top: 60,
        right: 250,
        bottom: 140,
        width: 240,
        height: 80,
        x: 10,
        y: 60,
        toJSON: () => ({}),
      }) as DOMRect;

    const doneLane = container.querySelector<HTMLElement>(
      '[data-lane-key="Done"]',
    )!;
    const doneCenterX = doneLane.getBoundingClientRect().left + 100;

    await act(async () => {
      fireEvent.pointerDown(betaCard, {
        button: 0,
        isPrimary: true,
        clientX: 40,
        clientY: 80,
        pointerId: 1,
      });
    });
    await act(async () => {
      // First move > 5px activates PointerSensor distance constraint
      fireEvent.pointerMove(document, {
        isPrimary: true,
        clientX: 60,
        clientY: 80,
        pointerId: 1,
      });
    });
    await act(async () => {
      // Second move positions dragged card over the Done lane
      fireEvent.pointerMove(document, {
        isPrimary: true,
        clientX: doneCenterX,
        clientY: 120,
        pointerId: 1,
      });
    });
    await act(async () => {
      fireEvent.pointerUp(document, {
        button: 0,
        isPrimary: true,
        clientX: doneCenterX,
        clientY: 120,
        pointerId: 1,
      });
    });

    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledTimes(2);
    });
    expect(patchSpy).toHaveBeenNthCalledWith(2, "work/beta.md", {
      status: "Done",
    });
  });

  it("test_filter_and_sort_narrow_displayed_rows", async () => {
    const schema: DatabaseViewSchema = {
      view: "table",
      groupBy: "status",
      columns: [
        { key: "title", label: "Title", type: "title" },
        { key: "status", label: "Status", type: "select" },
        { key: "tags", label: "Tags", type: "multi_select" },
      ],
      filters: [],
      sort: null,
    };

    vi.spyOn(tauriApi, "getFolderViewSchema").mockResolvedValue(schema);
    vi.spyOn(tauriApi, "saveFolderViewSchema").mockResolvedValue();
    const querySpy = vi
      .spyOn(tauriApi, "queryDatabaseNotes")
      .mockImplementation(async (q) => {
        let out = [...SAMPLE_ROWS];
        for (const f of q.filters) {
          if (f.field === "tags" && f.op === "eq" && typeof f.value === "string") {
            const needle = f.value.toLowerCase();
            out = out.filter((r) =>
              r.tags.some((t) => t.toLowerCase() === needle),
            );
          }
        }
        if (q.sort?.field === "title") {
          const dir = q.sort.direction === "desc" ? -1 : 1;
          out.sort((a, b) => a.title.localeCompare(b.title) * dir);
        }
        return out;
      });

    const { container } = render(
      <FolderDatabaseView folderRel="work" onOpenNote={vi.fn()} />,
    );

    await waitFor(() => {
      expect(screen.getByText("Zeta Design")).toBeTruthy();
    });

    // Apply tag == "rust" filter
    fireEvent.click(screen.getByRole("button", { name: "Add filter" }));
    fireEvent.change(screen.getByLabelText("Filter field"), {
      target: { value: "tags" },
    });
    fireEvent.change(screen.getByLabelText("Filter operator"), {
      target: { value: "eq" },
    });
    fireEvent.change(screen.getByLabelText("Filter value"), {
      target: { value: "rust" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Apply filter" }));
    });

    await waitFor(() => {
      expect(screen.queryByText("Zeta Design")).toBeNull();
    });
    expect(screen.getByText("Alpha Task")).toBeTruthy();
    expect(screen.getByText("Beta Sync")).toBeTruthy();

    // Sort by title descending -> Beta Sync before Alpha Task
    fireEvent.change(screen.getByLabelText("Sort field"), {
      target: { value: "title" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Sort direction" }));
    });

    await waitFor(() => {
      const rows = Array.from(
        container.querySelectorAll<HTMLElement>("[data-row-rel]"),
      ).map((el) => el.getAttribute("data-row-rel"));
      expect(rows).toEqual(["work/beta.md", "work/alpha.md"]);
    });

    expect(querySpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        source_folder: "work",
        filters: [{ field: "tags", op: "eq", value: "rust" }],
        sort: { field: "title", direction: "desc" },
      }),
    );
  });

  it("test_new_card_in_kanban_lane_creates_note_with_prefilled_property_and_syncs_open_tab", async () => {
    vi.spyOn(tauriApi, "openVault").mockResolvedValue({
      root_path: "D:/vault",
      vault_hash: "vh-db",
      app_data_dir: "D:/appdata/vh-db",
    });
    vi.spyOn(tauriApi, "listVaultTree").mockResolvedValue([
      {
        rel_path: "work",
        name: "work",
        is_dir: true,
        mtime_ms: 1000,
        children: [
          {
            rel_path: "work/alpha.md",
            name: "alpha.md",
            is_dir: false,
            mtime_ms: 1000,
            children: [],
          },
        ],
      },
    ]);
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);
    vi.spyOn(tauriApi, "getGlobalSetting").mockResolvedValue(null);
    vi.spyOn(tauriApi, "readNoteFile").mockResolvedValue({
      rel_path: "work/alpha.md",
      content: "---\ntitle: Alpha Task\nstatus: Todo\n---\n\nOriginal body\n",
      hash: "h-a1",
      mtime_ms: 1000,
    });
    vi.spyOn(tauriApi, "getFolderViewSchema").mockResolvedValue({
      view: "kanban",
      groupBy: "status",
      columns: [
        { key: "title", label: "Title", type: "title" },
        {
          key: "status",
          label: "Status",
          type: "select",
          options: [
            { value: "Todo", color: "gray" },
            { value: "Blocked", color: "red" },
          ],
        },
        { key: "done", label: "Done", type: "checkbox" },
      ],
      filters: [],
      sort: null,
    });
    vi.spyOn(tauriApi, "saveFolderViewSchema").mockResolvedValue();
    vi.spyOn(tauriApi, "queryDatabaseNotes").mockResolvedValue([
      {
        rel_path: "work/alpha.md",
        title: "Alpha Task",
        icon: null,
        folder_rel: "work",
        tags: [],
        frontmatter: { title: "Alpha Task", status: "Todo", done: false },
        mtime_ms: 1000,
      },
    ]);

    const createNoteSpy = vi
      .spyOn(tauriApi, "createNoteFile")
      .mockResolvedValue({
        rel_path: "work/Fix CI.md",
        content: "---\ntitle: Fix CI\nstatus: Blocked\n---\n\n",
        hash: "h-ci",
        mtime_ms: 2000,
      });
    const patchSpy = vi
      .spyOn(tauriApi, "patchNoteFrontmatter")
      .mockResolvedValue({
        rel_path: "work/alpha.md",
        hash: "h-a2",
        mtime_ms: 3000,
      });

    await act(async () => {
      await useVaultStore.getState().openVault("D:/vault");
    });

    // Make open tab dirty with unsaved body edit before patching via DatabaseView
    const openTab = useVaultStore.getState().openTabs[0];
    act(() => {
      useVaultStore
        .getState()
        .markTabDirty(
          openTab.id,
          "---\ntitle: Alpha Task\nstatus: Todo\n---\n\nUnsaved body edit\n",
        );
    });

    // Patch frontmatter via vaultStore.patchNoteProperties -> preserves dirty body edit!
    await act(async () => {
      await useVaultStore
        .getState()
        .patchNoteProperties("work/alpha.md", { status: "Blocked" });
    });

    expect(patchSpy).toHaveBeenCalledWith("work/alpha.md", { status: "Blocked" });
    const syncedTab = useVaultStore.getState().openTabs[0];
    expect(syncedTab.isDirty).toBe(true);
    expect(syncedTab.content).toContain("status: Blocked");
    expect(syncedTab.content).toContain("Unsaved body edit");

    // Switch folder "work" to Kanban in Sidebar via WorkspaceLayout
    render(<WorkspaceLayout />);
    fireEvent.click(
      screen.getByRole("button", { name: "Page actions for work" }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Board view" }));
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "New card in Blocked" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "New card in Blocked" }));
    fireEvent.change(screen.getByLabelText("New card title in Blocked"), {
      target: { value: "Fix CI" },
    });
    await act(async () => {
      fireEvent.submit(
        screen.getByLabelText("New card title in Blocked").closest("form")!,
      );
    });

    await waitFor(() => {
      expect(createNoteSpy).toHaveBeenCalledWith(
        "work",
        "Fix CI",
        expect.stringContaining("status: Blocked"),
      );
    });
    // Creating a card in Kanban keeps the user inside the Kanban view
    expect(useVaultStore.getState().activeFolderView?.folderRel).toBe("work");
  });

  it("test_embedded_database_block_parses_yaml_and_updates_yaml_without_patching_notes", async () => {
    const initialYaml = [
      'source: "."',
      "view: table",
      "groupBy: status",
      "columns:",
      "  - title",
      "  - status",
      "  - tags",
    ].join("\n");

    vi.spyOn(tauriApi, "queryDatabaseNotes").mockResolvedValue(SAMPLE_ROWS);
    const patchSpy = vi.spyOn(tauriApi, "patchNoteFrontmatter");
    const onChangeYaml = vi.fn();

    render(
      <EmbeddedDatabaseView
        configYaml={initialYaml}
        onChangeYaml={onChangeYaml}
        onOpenNote={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Alpha Task")).toBeTruthy();
    });

    // Switch embedded block from Table to Kanban -> updates block YAML only, 0 note patches
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Kanban" }));
    });

    expect(onChangeYaml).toHaveBeenCalledTimes(1);
    const updatedYaml = onChangeYaml.mock.calls[0]?.[0] as string;
    expect(updatedYaml).toContain("view: kanban");
    expect(updatedYaml).toContain('source: "."');
    expect(patchSpy).toHaveBeenCalledTimes(0);
  });

  it("test_embedded_column_label_allows_backspacing_and_spaces_before_commit", async () => {
    const initialYaml = [
      'source: "."',
      "view: table",
      "columns:",
      "  - title",
      "  - status",
    ].join("\n");

    vi.spyOn(tauriApi, "queryDatabaseNotes").mockResolvedValue(SAMPLE_ROWS);
    const onChangeYaml = vi.fn();

    render(
      <EmbeddedDatabaseView
        configYaml={initialYaml}
        onChangeYaml={onChangeYaml}
        onOpenNote={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Alpha Task")).toBeTruthy();
    });

    // Open Status column header menu
    fireEvent.click(screen.getByRole("button", { name: "Status" }));
    const labelInput = screen.getByLabelText("Column label for status") as HTMLInputElement;

    // Backspace to empty and type "Due Date" with spaces — must NOT commit or reset mid-typing
    fireEvent.change(labelInput, { target: { value: "" } });
    expect(labelInput.value).toBe("");
    expect(onChangeYaml).toHaveBeenCalledTimes(0);

    fireEvent.change(labelInput, { target: { value: "Due " } });
    expect(labelInput.value).toBe("Due ");
    expect(onChangeYaml).toHaveBeenCalledTimes(0);

    fireEvent.change(labelInput, { target: { value: "Due Date" } });
    expect(labelInput.value).toBe("Due Date");
    expect(onChangeYaml).toHaveBeenCalledTimes(0);

    // Commits once on blur
    await act(async () => {
      fireEvent.blur(labelInput);
    });
    expect(onChangeYaml).toHaveBeenCalledTimes(1);
    expect(onChangeYaml.mock.calls[0]?.[0]).toContain("label: Due Date");
  });

  it("test_kanban_group_by_handles_boolean_and_number_fields_and_excludes_multi_select", async () => {
    const rows = [
      {
        rel_path: "work/a.md",
        title: "Card True",
        icon: null,
        folder_rel: "work",
        tags: ["alpha", "inline_tag"],
        frontmatter: {
          title: "Card True",
          status: "Todo",
          done: true,
          points: 5,
          tags: "alpha, #beta",
        },
        mtime_ms: 1000,
      },
      {
        rel_path: "work/b.md",
        title: "Card False",
        icon: null,
        folder_rel: "work",
        tags: ["gamma"],
        frontmatter: {
          title: "Card False",
          status: "Done",
          done: false,
          points: 2,
          tags: ["gamma"],
        },
        mtime_ms: 2000,
      },
    ];

    vi.spyOn(tauriApi, "queryDatabaseNotes").mockResolvedValue(rows);
    const patchNote = vi.fn(async () => {});
    const createNote = vi.fn(async () => {});

    let currentSchema: DatabaseViewSchema = {
      view: "kanban",
      groupBy: "status",
      columns: [
        { key: "title", label: "Title", type: "title" },
        { key: "status", label: "Status", type: "select" },
        { key: "done", label: "Done", type: "checkbox" },
        { key: "points", label: "Points", type: "number" },
        { key: "tags", label: "Tags", type: "multi_select" },
      ],
      filters: [],
      sort: null,
    };

    const { container, rerender } = render(
      <DatabaseView
        source={{ folderRel: "work", includeSubfolders: true }}
        mode="folder"
        schema={currentSchema}
        onSchemaChange={(next) => {
          currentSchema = next;
        }}
        onOpenNote={vi.fn()}
        onPatchNote={patchNote}
        onCreateNote={createNote}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Card True")).toBeTruthy();
    });

    // Multi-select `tags` must NOT be offered as single-lane Kanban Group by option
    const groupSelect = screen.getByLabelText("Group by") as HTMLSelectElement;
    const optionValues = Array.from(groupSelect.options).map((o) => o.value);
    expect(optionValues).not.toContain("tags");
    expect(optionValues).toContain("done");
    expect(optionValues).toContain("points");

    // Switch Group by to boolean `done` -> cards land in `true` and `false` lanes (not uncategorized)
    rerender(
      <DatabaseView
        source={{ folderRel: "work", includeSubfolders: true }}
        mode="folder"
        schema={{ ...currentSchema, groupBy: "done" }}
        onSchemaChange={(next) => {
          currentSchema = next;
        }}
        onOpenNote={vi.fn()}
        onPatchNote={patchNote}
        onCreateNote={createNote}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-lane-key="true"]')).toBeTruthy();
      expect(container.querySelector('[data-lane-key="false"]')).toBeTruthy();
    });
    expect(container.querySelector('[data-lane-key="__uncategorized__"]')).toBeNull();

    // Creating a card in `true` lane passes typed boolean `true`
    fireEvent.click(screen.getByRole("button", { name: "New card in true" }));
    fireEvent.change(screen.getByLabelText("New card title in true"), {
      target: { value: "Typed Bool Card" },
    });
    await act(async () => {
      fireEvent.submit(screen.getByLabelText("New card title in true").closest("form")!);
    });
    expect(createNote).toHaveBeenCalledWith("work", "Typed Bool Card", { done: true });

    // Switch Group by to numeric `points` -> cards land in `5` and `2` lanes, move patches number `5`
    rerender(
      <DatabaseView
        source={{ folderRel: "work", includeSubfolders: true }}
        mode="folder"
        schema={{ ...currentSchema, groupBy: "points" }}
        onSchemaChange={(next) => {
          currentSchema = next;
        }}
        onOpenNote={vi.fn()}
        onPatchNote={patchNote}
        onCreateNote={createNote}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-lane-key="5"]')).toBeTruthy();
      expect(container.querySelector('[data-lane-key="2"]')).toBeTruthy();
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText("Move Card False to lane"), {
        target: { value: "5" },
      });
    });
    expect(patchNote).toHaveBeenCalledWith("work/b.md", { points: 5 });

    // Client filter parity: string tags ("alpha, #beta") + inline tag + scalar coercion (`done == "true"`)
    rerender(
      <DatabaseView
        source={{ folderRel: "work", includeSubfolders: true }}
        mode="folder"
        schema={{
          ...currentSchema,
          groupBy: "status",
          filters: [
            { field: "tags", op: "eq", value: "alpha" },
            { field: "done", op: "eq", value: "true" },
          ],
        }}
        onSchemaChange={(next) => {
          currentSchema = next;
        }}
        onOpenNote={vi.fn()}
        onPatchNote={patchNote}
        onCreateNote={createNote}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Card True")).toBeTruthy();
      expect(screen.queryByText("Card False")).toBeNull();
    });
  });

  it("test_table_view_escape_cancels_column_label_and_cell_edits_without_committing", async () => {
    const schema: DatabaseViewSchema = {
      view: "table",
      columns: [
        { key: "title", label: "Title", type: "title" },
        { key: "priority", label: "Priority", type: "text" },
        { key: "points", label: "Points", type: "number" },
      ],
      filters: [],
      sort: null,
    };

    const rows = [
      {
        rel_path: "work/alpha.md",
        title: "Alpha Task",
        icon: null,
        folder_rel: "work",
        tags: [],
        frontmatter: { title: "Alpha Task", priority: "Medium", points: 3 },
        mtime_ms: 1000,
      },
    ];

    vi.spyOn(tauriApi, "queryDatabaseNotes").mockResolvedValue(rows);
    const onSchemaChange = vi.fn();
    const onPatchNote = vi.fn(async () => {});

    render(
      <DatabaseView
        source={{ folderRel: "work", includeSubfolders: true }}
        mode="folder"
        schema={schema}
        onSchemaChange={onSchemaChange}
        onOpenNote={vi.fn()}
        onPatchNote={onPatchNote}
        onCreateNote={vi.fn(async () => {})}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Alpha Task")).toBeTruthy();
    });

    // 1. ColumnLabelInput Escape reverts without committing
    fireEvent.click(screen.getByRole("button", { name: "Priority" }));
    const colInput = screen.getByLabelText(
      "Column label for priority",
    ) as HTMLInputElement;
    fireEvent.change(colInput, { target: { value: "Urgency" } });
    await act(async () => {
      fireEvent.keyDown(colInput, { key: "Escape" });
    });
    expect(colInput.value).toBe("Priority");
    expect(onSchemaChange).not.toHaveBeenCalled();

    // 2. Text cell Escape reverts without calling onPatchNote
    const textCell = screen.getByLabelText(
      "Priority for Alpha Task",
    ) as HTMLInputElement;
    fireEvent.focus(textCell);
    fireEvent.change(textCell, { target: { value: "CancelledText" } });
    await act(async () => {
      fireEvent.keyDown(textCell, { key: "Escape" });
    });
    expect(textCell.value).toBe("Medium");
    expect(onPatchNote).not.toHaveBeenCalled();

    // 3. Number cell Escape reverts without calling onPatchNote
    const numCell = screen.getByLabelText(
      "Points for Alpha Task",
    ) as HTMLInputElement;
    fireEvent.focus(numCell);
    fireEvent.change(numCell, { target: { value: "99" } });
    await act(async () => {
      fireEvent.keyDown(numCell, { key: "Escape" });
    });
    expect(numCell.value).toBe("3");
    expect(onPatchNote).not.toHaveBeenCalled();

    // 4. Subsequent normal edit + Enter still commits cleanly
    fireEvent.focus(textCell);
    fireEvent.change(textCell, { target: { value: "High" } });
    await act(async () => {
      fireEvent.keyDown(textCell, { key: "Enter" });
      fireEvent.blur(textCell);
    });
    expect(onPatchNote).toHaveBeenCalledWith("work/alpha.md", {
      priority: "High",
    });
  });

  it("test_patch_note_properties_refreshes_secondary_database_view_and_sorts_empty_values_last", async () => {
    const rows = [
      {
        rel_path: "work/low.md",
        title: "Low",
        icon: null,
        folder_rel: "work",
        tags: ["alpha"],
        frontmatter: { title: "Low", points: 2, tags: ["alpha"] },
        mtime_ms: 1000,
      },
      {
        rel_path: "work/high.md",
        title: "High",
        icon: null,
        folder_rel: "work",
        tags: ["zeta"],
        frontmatter: { title: "High", points: 10, tags: ["zeta"] },
        mtime_ms: 2000,
      },
      {
        rel_path: "work/empty.md",
        title: "Empty",
        icon: null,
        folder_rel: "work",
        tags: [],
        frontmatter: { title: "Empty", points: "" },
        mtime_ms: 3000,
      },
      {
        rel_path: "work/null.md",
        title: "Null",
        icon: null,
        folder_rel: "work",
        tags: [],
        frontmatter: { title: "Null" },
        mtime_ms: 4000,
      },
    ];

    const sortBaseSchema: DatabaseViewSchema = {
      view: "table",
      columns: [
        { key: "title", label: "Title", type: "title" },
        { key: "points", label: "Points", type: "number" },
        { key: "tags", label: "Tags", type: "multi_select" },
      ],
      filters: [],
      sort: { field: "points", direction: "desc" },
    };
    expect(
      applyClientFilterAndSort(rows, sortBaseSchema).map((r) => r.rel_path),
    ).toEqual(["work/high.md", "work/low.md", "work/empty.md", "work/null.md"]);

    expect(
      applyClientFilterAndSort(rows, {
        ...sortBaseSchema,
        sort: { field: "tags", direction: "desc" },
      }).map((r) => r.rel_path),
    ).toEqual(["work/high.md", "work/low.md", "work/empty.md", "work/null.md"]);

    const querySpy = vi
      .spyOn(tauriApi, "queryDatabaseNotes")
      .mockResolvedValue(rows);
    vi.spyOn(tauriApi, "patchNoteFrontmatter").mockResolvedValue({
      rel_path: "work/low.md",
      hash: "h-patched",
      mtime_ms: 5000,
    });
    vi.spyOn(tauriApi, "searchNotes").mockResolvedValue([]);

    render(
      <EmbeddedDatabaseView
        configYaml={'source: "work"\nview: table\ncolumns:\n  - title\n  - points\n'}
        onChangeYaml={vi.fn()}
        onOpenNote={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(querySpy).toHaveBeenCalledTimes(1);
    });

    const prevSyncAt = useVaultStore.getState().lastFsSyncAt;
    await act(async () => {
      await useVaultStore
        .getState()
        .patchNoteProperties("work/low.md", { points: 99 });
    });

    expect(useVaultStore.getState().lastFsSyncAt).toBeGreaterThan(prevSyncAt);
    await waitFor(() => {
      expect(querySpy).toHaveBeenCalledTimes(2);
    });
  });

  it("test_table_and_kanban_render_zero_emoji_even_when_row_has_icon", async () => {
    const iconRow = {
      rel_path: "work/rocket.md",
      title: "Rocket Launch",
      icon: "🚀",
      folder_rel: "work",
      tags: ["release"],
      frontmatter: {
        title: "Rocket Launch",
        icon: "🚀",
        status: "Todo",
        tags: ["release"],
      },
      mtime_ms: 1000,
    };

    const schema: DatabaseViewSchema = {
      view: "table",
      groupBy: "status",
      columns: [
        { key: "title", label: "Title", type: "title" },
        { key: "status", label: "Status", type: "select" },
        { key: "tags", label: "Tags", type: "multi_select" },
      ],
      filters: [],
      sort: null,
    };

    vi.spyOn(tauriApi, "queryDatabaseNotes").mockResolvedValue([iconRow]);

    const { rerender } = render(
      <DatabaseView
        source={{ folderRel: "work", includeSubfolders: true }}
        mode="folder"
        schema={schema}
        onSchemaChange={vi.fn()}
        onOpenNote={vi.fn()}
        onPatchNote={vi.fn(async () => {})}
        onCreateNote={vi.fn(async () => {})}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Rocket Launch")).toBeTruthy();
    });
    expect(screen.queryByText("🚀")).toBeNull();

    rerender(
      <DatabaseView
        source={{ folderRel: "work", includeSubfolders: true }}
        mode="folder"
        schema={{ ...schema, view: "kanban" }}
        onSchemaChange={vi.fn()}
        onOpenNote={vi.fn()}
        onPatchNote={vi.fn(async () => {})}
        onCreateNote={vi.fn(async () => {})}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Rocket Launch")).toBeTruthy();
    });
    expect(screen.queryByText("🚀")).toBeNull();
  });
});
