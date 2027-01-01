import { expect, it, vi } from "vitest";
import {
  add,
  binding,
  db,
  ref,
  row,
  store,
  text,
} from "./article-highlight-store-fixture";
import {
  first,
  identity,
  librarySnapshot,
  list,
  position,
  read,
  search,
  setup,
} from "./articles-fixture";
import { installed } from "./folio-fixture";
import { showArticles } from "./articles";
import { searchNotesInWorker, type NotePage } from "./notes-library-client";
import type { FavoriteControls } from "./favorite-controls";

vi.mock("./notes-library-client", () => ({ searchNotesInWorker: vi.fn() }));
const notes = vi.mocked(searchNotesInWorker);
const summary = { ...first, id: ref.item, lifecycle: "Archived" as const };
const hit = { ref, title: first.title, highlight: row };
const page = { rows: [hit], more: false, partial: false };
const jump = "Open passage";
const query = "private annotation";
const submit = { preventDefault: vi.fn() };

/** Mount the actual shelf and local jump with a controlled worker reply.
 * @returns Account guards, installed controls and the retained list and section.
 */
async function library() {
  const f = installed();
  const replica = structuredClone(binding);
  const current = vi.fn(() => true);
  const active = vi.fn(() => true);
  const favorites: FavoriteControls = {
    current: active,
    present: vi.fn(),
    choose: vi.fn(),
    sync: vi.fn(),
  };
  list.mockResolvedValue(librarySnapshot([summary]));
  notes.mockResolvedValue(page);
  const refresh = await showArticles(f.root as unknown as HTMLElement, db, {
    binding: replica,
    current,
    favorites,
  });
  const section = f.root.at("section");
  const nav = f.root.at("nav");
  const tab = f.button("Notes");
  const select = async () => {
    await tab.onclick();
  };
  return { ...f, replica, current, active, refresh, section, nav, tab, select };
}

it("keeps private search out of the compact reader", async () => {
  const { root, show } = setup();
  list.mockResolvedValue(librarySnapshot([]));
  await show();
  expect(root.find("section")).toHaveLength(0);
  expect(notes).not.toHaveBeenCalled();
});

it("loads only on selection, isolates slash and query state, and clears the shelf on exit", async () => {
  const f = await library();
  const ordinary = f.root.at("input");
  ordinary.value = "public";
  search.mockResolvedValue({ ...librarySnapshot([summary]), matches: [] });
  await f.root.at("form").onsubmit(submit);
  expect(notes).not.toHaveBeenCalled();
  expect(f.section.hidden).toBe(true);
  expect(f.section.parent).toBe(f.nav.parent);
  await f.select();
  expect(f.tab.setAttribute).toHaveBeenLastCalledWith("aria-pressed", "true");
  expect(notes.mock.lastCall?.[0]).toEqual({
    database: db.name,
    binding,
    query: "",
    offset: 0,
  });
  const field = f.section.at("input");
  const slash = f.doc.addEventListener.mock.lastCall?.[1] as (
    event: unknown,
  ) => void;
  slash({ key: "/", preventDefault: vi.fn() });
  expect(field.focus).toHaveBeenCalledOnce();
  expect(ordinary.focus).not.toHaveBeenCalled();
  field.value = query;
  await f.section.at("form").onsubmit(submit);
  await f.select();
  expect(notes).toHaveBeenCalledTimes(2);
  expect(notes.mock.lastCall?.[0].query).toBe(query);
  expect(search).toHaveBeenCalledOnce();
  expect(f.section.at("input")).toBe(field);
  await f.button("Archive").onclick();
  expect(f.section.hidden).toBe(true);
  expect(f.section.children).toHaveLength(0);
  expect(field.value).toBe("");
  expect(ordinary.value).toBe("public");
  expect(f.root.at("nav")).toBe(f.nav);
  slash({ key: "/", preventDefault: vi.fn() });
  expect(ordinary.focus).toHaveBeenCalledOnce();
});

it("opens a filtered archived row by exact passage and restores the retained query on Back", async () => {
  const f = await library();
  const source = f.root.at("li");
  expect(source.hidden).toBe(true);
  await store.change(add);
  read.mockResolvedValue({ text, articleGeneration: ref.generation });
  identity.mockResolvedValue({ digest: ref.digest, key: "bookmark" });
  await f.select();
  const input = f.section.at("input");
  input.value = query;
  await f.section.at("form").onsubmit(submit);
  const result = f.button(jump);
  await result.onclick();
  expect(position.mock.lastCall?.[2].initial).toBe(row.start);
  f.removed();
  expect(f.section.isConnected).toBe(false);
  await f.refresh();
  expect(notes).toHaveBeenCalledTimes(2);
  await f.button("← Back to articles").onclick();
  expect(source.isConnected).toBe(true);
  expect(source.hidden).toBe(true);
  expect(f.section.at("input")).toBe(input);
  expect(input.value).toBe(query);
  expect(result.focus).not.toHaveBeenCalled();
  expect(f.button(jump).focus).toHaveBeenCalledOnce();
  expect(notes).toHaveBeenCalledTimes(3);
});

it("leaves results usable on a missing row and reconciles a new download before refreshing Notes", async () => {
  const f = await library();
  notes.mockResolvedValueOnce({
    ...page,
    rows: [{ ...hit, ref: { ...ref, item: "missing" } }],
  });
  await f.select();
  await f.button(jump).onclick();
  expect(f.section.isConnected).toBe(true);
  expect(f.section.at("p", 1).textContent).toContain("unavailable");
  const field = f.section.at("input");
  field.value = query;
  await f.section.at("form").onsubmit(submit);
  f.doc.activeElement = f.button(jump);
  list.mockResolvedValueOnce(librarySnapshot([summary, first]));
  await f.refresh();
  expect(f.root.at("ol").find("li")).toHaveLength(2);
  expect(notes.mock.lastCall?.[0].query).toBe(query);
  expect(f.button(jump).focus).toHaveBeenCalledOnce();
  expect(field.value).toBe(query);
});

it.each(["session", "grant", "replica", "replacement"])(
  "retires private controls and a late worker result on %s change",
  async (cause) => {
    const f = await library();
    let resolve!: (value: NotePage) => void;
    notes.mockReturnValueOnce(
      new Promise((yes) => {
        resolve = yes;
      }),
    );
    await f.select();
    const field = f.section.at("input");
    field.value = query;
    if (cause === "session") f.current.mockReturnValue(false);
    if (cause === "grant") f.active.mockReturnValue(false);
    if (cause === "replica") f.replica.remote.account = "other";
    if (cause === "replacement") await f.show();
    expect(notes.mock.lastCall?.[3]()).toBe(false);
    f.removed();
    resolve(page);
    await f.refresh();
    expect(field.value).toBe("");
    expect(f.section.children).toHaveLength(0);
    expect(notes).toHaveBeenCalledOnce();
    expect(notes.mock.lastCall?.[2].aborted).toBe(true);
  },
);

it.each(["invalid", "unavailable"])(
  "reconciles newly downloaded sources even when the retained article query is %s",
  async (cause) => {
    const f = await library();
    const ordinary = f.root.at("input");
    ordinary.value = "retained search";
    if (cause === "invalid") search.mockResolvedValue(undefined);
    else search.mockRejectedValue(Error("worker failure"));
    await f.root.at("form").onsubmit(submit);
    await f.select();
    list.mockResolvedValueOnce(librarySnapshot([summary, first]));
    await f.refresh();
    expect(notes).toHaveBeenCalledTimes(2);
    expect(f.root.at("ol").find("li")).toHaveLength(2);
    expect(ordinary.value).toBe("retained search");
  },
);
