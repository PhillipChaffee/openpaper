import { expect, it, vi } from "vitest";
import {
  add,
  binding,
  db,
  later,
  overwrite,
  ref,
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
} from "./articles-fixture";
import { installed } from "./folio-fixture";
import { showArticles } from "./articles";
import type { LibraryRow } from "./article-library";
import type { FavoriteControls } from "./favorite-controls";
import type { PositionReader } from "./reading-position-prompt";

const summary = { ...first, id: ref.item, lifecycle: "Archived" as const };
const back = "← Back to articles";

/** Mount the installed surface with a real local image and a captured library row.
 * @param offline - Omit the optional position service for local-only reading.
 * @returns The selected replica, hidden source and result ownership controls.
 */
async function library(offline = false) {
  const f = installed();
  await store.change(add);
  const [, original] = await store.change(later);
  expect.assert(original);
  const current = vi.fn(() => true);
  const session = vi.fn(() => true);
  const favorites = {
    current: vi.fn(() => true),
    present: vi.fn<FavoriteControls["present"]>(),
    choose: vi.fn(),
    sync: vi.fn(),
  };
  const replica = structuredClone(binding);
  const connect = vi.fn<PositionReader["connect"]>();
  const prepare = vi.fn(() => Promise.resolve(connect));
  list.mockResolvedValue(librarySnapshot([summary]));
  read.mockResolvedValue({ text, articleGeneration: ref.generation });
  identity.mockResolvedValue({ digest: ref.digest, key: "bookmark" });
  const refresh = await showArticles(f.root as unknown as HTMLElement, db, {
    binding: replica,
    favorites,
    positions: offline ? undefined : { prepare, connect },
    current: session,
  });
  const entry = favorites.present.mock.lastCall?.[0][0] as LibraryRow;
  const request = {
    ref: { ...ref },
    id: later.id,
    current,
    restoreFocus: vi.fn(),
  };
  const open = () => entry.openPassage?.(request);
  return {
    ...f,
    request,
    original,
    session,
    favorites,
    replica,
    refresh,
    entry,
    prepare,
    connect,
    open,
  };
}

it("pins a repeated passage by ID and scalar, focuses it and restores only its own results", async () => {
  const f = await library();
  const original = f.root.at("li").at("button");
  expect(f.visibility()).toEqual([false]);
  const pending = f.open();
  f.request.ref.digest = "changed";
  f.request.id = add.id;
  expect(await pending).toBe(true);
  expect(read).toHaveBeenCalledOnce();
  expect(f.prepare).toHaveBeenCalledExactlyOnceWith({ ...ref, length: 18 });
  const controls = position.mock.lastCall?.[2];
  expect(controls?.initial).toBe(later.start);
  expect(controls?.connect).toBeDefined();
  const body = f.root
    .find("div")
    .find((element) => element.textContent === text);
  expect(body?.focus).toHaveBeenCalledOnce();
  expect(f.root.find("summary").map((s) => s.textContent)).toContain("Tags");
  const prior = f.button(back).onclick;
  await prior();
  expect(f.visibility()).toEqual([false]);
  expect(f.request.restoreFocus).toHaveBeenCalledOnce();
  expect(original.focus).not.toHaveBeenCalled();
  await f.button("Archive").onclick();
  await original.onclick();
  expect(position.mock.lastCall?.[2].initial).toBeUndefined();
  await prior();
  expect(original.isConnected).toBe(false);
  await f.button(back).onclick();
  expect(original.focus).toHaveBeenCalledOnce();
  expect(f.request.restoreFocus).toHaveBeenCalledOnce();
});

it.each([
  "absent reference",
  "absent ID",
  "item",
  "generation",
  "digest",
  "id",
  "body",
  "unavailable",
  "revision",
  "hash",
  "corrupt",
])("retains the results when the %s cannot be verified", async (reason) => {
  const f = await library();
  const request = f.request;
  if (reason === "absent reference") Reflect.deleteProperty(request, "ref");
  if (reason === "absent ID") Reflect.deleteProperty(request, "id");
  if (reason === "item") request.ref.item = "other";
  if (reason === "generation") request.ref.generation++;
  if (reason === "digest") request.ref.digest = "other";
  if (reason === "id") request.id = "other";
  if (reason === "unavailable") read.mockRejectedValueOnce(Error("missing"));
  if (reason === "body") read.mockResolvedValueOnce({});
  if (reason === "revision")
    read.mockResolvedValueOnce({ text, articleGeneration: 2 });
  if (reason === "hash") identity.mockResolvedValueOnce(undefined);
  if (reason === "corrupt") await overwrite("{");
  expect(await f.open()).toBe(false);
  expect(f.entry.row.isConnected).toBe(true);
  expect(position).not.toHaveBeenCalled();
});

it.each(["missing", "replaced", "trash", "unavailable"])(
  "keeps results when the latest article is %s without a row refresh",
  async (reason) => {
    const f = await library();
    if (reason === "missing") list.mockResolvedValueOnce(librarySnapshot([]));
    if (reason === "replaced")
      list.mockResolvedValueOnce(
        librarySnapshot([{ ...summary, generation: 2 }]),
      );
    if (reason === "trash")
      list.mockResolvedValueOnce(
        librarySnapshot([{ ...summary, lifecycle: "Trashed" }]),
      );
    if (reason === "unavailable")
      list.mockRejectedValueOnce(Error("unavailable"));
    expect(await f.open()).toBe(false);
    expect(f.entry.row.isConnected).toBe(true);
    expect(position).not.toHaveBeenCalled();
  },
);

it.each([
  "results",
  "session",
  "replica",
  "active",
  "detach",
  "move",
  "reload",
  "removed",
  "reopened",
])(
  "abandons a pending jump after %s changed during position preparation",
  async (reason) => {
    const f = await library();
    f.prepare.mockImplementationOnce(async () => {
      if (reason === "results") f.request.current.mockReturnValue(false);
      if (reason === "session") f.session.mockReturnValue(false);
      if (reason === "replica") f.replica.remote.account = "other";
      if (reason === "active") f.favorites.current.mockReturnValue(false);
      if (reason === "detach") f.root.replaceChildren();
      if (reason === "move")
        f.entry.update({ ...summary, lifecycle: "Trashed" });
      if (reason === "reload") await f.refresh();
      if (reason === "removed")
        await store.change({ op: "remove", original: f.original });
      if (reason === "reopened") {
        await f.button("Archive").onclick();
        await f.root.at("li").at("button").onclick();
        await f.button(back).onclick();
        position.mockClear();
      }
      return f.connect;
    });
    expect(await f.open()).toBe(false);
    expect(f.prepare).toHaveBeenCalled();
    expect(position).not.toHaveBeenCalled();
    expect(f.request.restoreFocus).not.toHaveBeenCalled();
  },
);

it("opens offline without a position service and lets only the latest request replace the list", async () => {
  const f = await library(true);
  const firstOpen = f.open();
  f.request.id = add.id;
  const secondOpen = f.open();
  expect(await firstOpen).toBe(false);
  expect(await secondOpen).toBe(true);
  expect(position).toHaveBeenCalledOnce();
  expect(position.mock.lastCall?.[2].initial).toBe(add.start);
  expect(position.mock.lastCall?.[2].connect).toBeUndefined();
  expect(f.prepare).not.toHaveBeenCalled();
});

it("checks ownership before reading, including a connected row moved out of its list", async () => {
  const f = await library();
  f.request.current.mockReturnValueOnce(false);
  expect(await f.open()).toBe(false);
  const row = f.root.at("li");
  row.parent?.replaceChildren();
  f.root.append(row);
  expect(row.isConnected).toBe(true);
  expect(await f.open()).toBe(false);
  expect(read).not.toHaveBeenCalled();
});

it("leaves the list untouched when the session expires during the final read", async () => {
  const f = await library();
  list.mockImplementationOnce(() => {
    f.session.mockReturnValue(false);
    return Promise.resolve(librarySnapshot([summary]));
  });
  expect(await f.open()).toBe(false);
  expect(f.entry.row.isConnected).toBe(true);
  expect(position).not.toHaveBeenCalled();
});
