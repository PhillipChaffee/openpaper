import { beforeEach, expect, it, vi } from "vitest";
import {
  all,
  archiveName,
  confirmTrash,
  deliver,
  editable,
  folder,
  move,
  start,
  stories,
  trash,
  type Interactive,
} from "./folio-selection-fixture";
import { librarySnapshot, list, type Control } from "./articles-fixture";

beforeEach(() => vi.resetAllMocks());

it.each([archiveName, "Destination folder", move, confirmTrash])(
  "keeps keyboard context on %s across routine checks",
  async (name) => {
    const { doc, button, control, root, refresh } = await editable();
    await button(all).onclick();
    const folderPicker = root.at("select", 3) as Interactive;
    folderPicker.value = folder;
    folderPicker.onchange();
    await button(trash).onclick();
    const action = name === "Destination folder" ? folderPicker : control(name);
    action.focus();
    // Native controls lose focus as soon as their disabled state takes effect.
    let disabled = action.disabled;
    Object.defineProperty(action, "disabled", {
      get: () => disabled,
      set: (value: boolean) => {
        disabled = value;
        if (value && doc.activeElement === action) doc.activeElement = null;
      },
    });
    const checking = refresh();
    expect(action.disabled).toBe(true);
    expect(doc.activeElement?.textContent).toBe("3 selected");
    await control(confirmTrash).onclick();
    await checking;
    expect(action.disabled).toBe(false);
    expect(doc.activeElement).toBe(action);
    expect(action.focus).toHaveBeenLastCalledWith({ preventScroll: true });
    const again = refresh();
    button("Cancel").focus();
    await again;
    expect(doc.activeElement).toBe(button("Cancel"));
    expect(deliver).not.toHaveBeenCalled();
  },
);

it.each([true, false])(
  "retires a changed selection while focus is in the group: %s",
  async (inside) => {
    const { button, control, doc, root, refresh } = await editable();
    await button(all).onclick();
    const archive = control(archiveName);
    const stale = archive.onclick;
    archive.focus();
    list.mockResolvedValueOnce(
      librarySnapshot(
        stories.map((s) => ({ ...s, generation: 2 })),
        [folder],
      ),
    );
    const checking = refresh();
    const outside = root.at("select");
    if (!inside) outside.focus();
    await checking;
    expect(button(start).hidden).toBe(false);
    const fallback = inside ? button("Unread").parent : outside;
    expect(doc.activeElement).toBe(fallback);
    await stale();
    expect(deliver).not.toHaveBeenCalled();
  },
);

it("leaves focus alone when the reader loses window focus during the check", async () => {
  const { button, control, refresh, hasFocus } = await editable();
  await button(all).onclick();
  const archive = control(archiveName);
  archive.focus();
  const checking = refresh();
  hasFocus.mockReturnValue(false);
  await checking;
  expect(archive.focus).toHaveBeenCalledTimes(1);
  expect(deliver).not.toHaveBeenCalled();
});

it.each([true, false])(
  "returns from Keep articles to Trash after checking when focus stays: %s",
  async (stays) => {
    const { button, control, doc, refresh } = await editable();
    await button(all).onclick();
    const trashAction = control(trash);
    await trashAction.onclick();
    const keep = button("Keep articles");
    const stale = control(confirmTrash).onclick;
    expect(doc.activeElement).toBe(keep);
    const snapshot = librarySnapshot(stories, [folder]);
    let finish!: (value: typeof snapshot) => void;
    list.mockReturnValueOnce(
      new Promise<typeof snapshot>((done) => {
        finish = done;
      }),
    );
    const checking = refresh();
    expect(trashAction.disabled).toBe(true);
    await keep.onclick();
    expect(keep.parent?.hidden).toBe(true);
    expect(doc.activeElement?.textContent).toBe("3 selected");
    const cancel = button("Cancel");
    if (!stays) cancel.focus();
    await stale();
    finish(snapshot);
    await checking;
    expect(trashAction.disabled).toBe(false);
    expect(doc.activeElement).toBe(stays ? trashAction : cancel);
    expect(deliver).not.toHaveBeenCalled();
  },
);

it("returns to compact Search when a changed result retires the selected group", async () => {
  const { button, control, doc, root, refresh } = await editable();
  const input = root.at("input");
  input.value = "seabirds";
  const filters = button("Unread").parent;
  if (!filters) throw Error("Missing filter group");
  Object.assign(filters, { getClientRects: () => [] });
  await button(all).onclick();
  const archive = control(archiveName);
  archive.focus();
  list.mockResolvedValueOnce(
    librarySnapshot(
      stories.map((s) => ({ ...s, generation: 2 })),
      [folder],
    ),
  );
  await refresh();
  expect(button(start).hidden).toBe(false);
  expect(input.focus).toHaveBeenLastCalledWith({ preventScroll: true });
  expect(doc.activeElement).toBe(input);
  expect(input.value).toBe("seabirds");
  expect(deliver).not.toHaveBeenCalled();
});

it("keeps Search before filters and places Select beside the menus in reading order", async () => {
  const { root, refresh, button, media, doc } = await editable();
  await button("Cancel").onclick();
  list.mockResolvedValue({
    ...librarySnapshot(stories),
    organization: {
      tags: ["tag:a"],
      memberships: [],
      order: stories.map(({ id }) => id),
    },
  });
  await refresh();
  const select = button(start);
  const filters = ["All saves", "Unread", "In progress"];
  const order = root.at("select");
  const tag = root.at("select", 1);
  expect(tag.children.map((option) => option.textContent)).toContain(
    "All tags",
  );
  const search = root.at("input");
  const controls = [search, ...filters.map(button), select, order, tag];
  const sequence = (node: Control): string[] => {
    if (node === search) return ["Search"];
    if (node === order) return ["Order"];
    if (node === tag) return ["Tag"];
    return controls.includes(node)
      ? [node.textContent]
      : node.children.flatMap(sequence);
  };
  const desktop = ["Search", ...filters, start, "Order", "Tag"];
  expect(sequence(root)).toEqual(desktop);
  select.focus();
  media.matches = true;
  media.dispatchEvent(new Event("change"));
  expect(sequence(root)).toEqual(["Search", ...filters, "Order", "Tag", start]);
  expect(doc.activeElement).toBe(select);
  media.matches = false;
  media.dispatchEvent(new Event("change"));
  expect(sequence(root)).toEqual(desktop);
  expect(doc.activeElement).toBe(select);
});
