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
import { mountListDensity } from "./folio-preferences";

beforeEach(() => vi.resetAllMocks());

it("keeps focused selected stories and their accessible names intact across list density choices", async () => {
  const { story, root, doc, events } = await editable();
  const row = story();
  await row.onclick({});
  row.focus();
  const rows = root.at("ol").children.slice();
  expect(row.setAttribute).toHaveBeenCalledWith("aria-pressed", "true");
  expect(row.setAttribute).toHaveBeenCalledWith(
    "aria-label",
    expect.any(String),
  );
  const writes = row.setAttribute.mock.calls.length;
  const checkbox = { checked: false, isConnected: true, onchange: () => {} };
  const settings = { querySelector: () => checkbox };
  mountListDensity(settings as unknown as HTMLElement);
  for (const choice of [true, false]) {
    checkbox.checked = choice;
    checkbox.onchange();
    events.dispatchEvent(
      Object.assign(new Event("storage"), {
        key: "openpaper:browser:condensed-list:1",
        storageArea: localStorage,
      }),
    );
    expect(story()).toBe(row);
    expect(root.at("ol").children).toEqual(rows);
    expect(doc.activeElement).toBe(row);
    expect(row.setAttribute).toHaveBeenCalledTimes(writes);
  }
  expect(deliver).not.toHaveBeenCalled();
});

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
  const rows = root.at("ol");
  const lifecycle = root.at("select", 2);
  const picker = root.at("select", 3);
  const sequence = (node: Control): string[] => {
    if (node === rows) return ["Stories"];
    if (node === lifecycle) return ["Lifecycle"];
    if (node === picker) return ["Folder"];
    if (node === search) return ["Search"];
    if (node === order) return ["Order"];
    if (node === tag) return ["Tag"];
    return controls.includes(node)
      ? [node.textContent]
      : node.children.flatMap(sequence);
  };
  const header = ["Search", ...filters];
  const menus = ["Order", "Tag"];
  const scopes = ["Lifecycle", "Folder"];
  const desktop = [...header, start, ...menus, ...scopes, "Stories"];
  expect(sequence(root)).toEqual(desktop);
  select.focus();
  media.matches = true;
  media.dispatchEvent(new Event("change"));
  const compact = [...header, "Stories", ...menus, start, ...scopes];
  expect(sequence(root)).toEqual(compact);
  expect(doc.activeElement).toBe(select);
  media.matches = false;
  media.dispatchEvent(new Event("change"));
  expect(sequence(root)).toEqual(desktop);
  expect(doc.activeElement).toBe(select);
  tag.focus();
  media.matches = true;
  media.dispatchEvent(new Event("change"));
  expect(sequence(root)).toEqual(compact);
  expect(tag.focus).toHaveBeenCalledWith({ preventScroll: true });
  order.focus();
  media.matches = false;
  media.dispatchEvent(new Event("change"));
  expect(order.focus).toHaveBeenCalledWith({ preventScroll: true });
});
