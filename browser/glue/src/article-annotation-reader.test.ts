import { expect, it, vi } from "vitest";
import {
  browser,
  enable,
  identity,
  off,
  recipient,
  sync,
  unavailable,
} from "./article-annotation-connection-fixture";
import {
  capabilities,
  mockAnnotationService,
  pause,
} from "./article-annotation-transport-fixture";
import {
  add,
  binding,
  db,
  edit,
  first,
  ref,
  store,
  text,
} from "./article-highlight-store-fixture";
import { setup } from "./article-highlights-fixture";
import * as storage from "./storage";

const disclosure = "article-annotation-controls";
const panel = "article-highlights";
const highlight = "Highlight selection";
const save = "Save note";
const refresh = "Refresh highlights";
const editor = "textarea";
const editNote = "Edit note";
const draft = "Only on this page";
const empty = "No highlights yet.";
const download = "highlight-download";

/** Simulate the sibling storage signal that prompts a checked lookup.
 * @param key - Exact article notification key or null for a storage clear.
 */
function signal(key: string | null = null) {
  window.dispatchEvent(Object.assign(new Event("storage"), { key }));
}

/** Attach the real reader to the Wasm-backed store with an independent delivery scope.
 * @param decorate - Optional delay or failure of the local view's reads or changes.
 * @returns Mounted notes and a wait for a visible label in this opening.
 */
function reader(decorate?: Parameters<typeof setup>[0]) {
  const f = setup(
    decorate,
    { text, ref },
    { db, binding, ref, identity, verified: true },
  );
  const see = (label: string) =>
    vi.waitFor(() => f.host.get(label), { interval: 2 });
  return { ...f, see };
}

it("places one closed consent disclosure after hydration, retires it on exit and rechecks a restored page", async () => {
  browser();
  const delay = pause();
  const f = reader((local) => ({
    ...local,
    read: async () => {
      await delay.pending;
      return local.read();
    },
  }));
  expect(() => f.host.get(disclosure)).toThrow();
  window.dispatchEvent(new Event("pageshow"));
  delay.finish();
  await f.see(off);
  const controls = f.host.get(panel);
  const details = controls.get(disclosure);
  expect(details.open).toBe(false);
  expect(controls.children.indexOf(details)).toBeLessThan(
    controls.children.indexOf(controls.get("ol")),
  );
  expect(controls.children.indexOf(details)).toBeGreaterThan(
    controls.children.indexOf(controls.get(refresh)),
  );
  controls.get(refresh).click();
  await f.see("Highlights refreshed. Review any unsaved draft.");
  expect(
    controls.children.filter((item) => item.className === disclosure),
  ).toEqual([details]);
  window.dispatchEvent(new Event("pagehide"));
  expect(details.isConnected).toBe(false);
  await store.change(add);
  window.dispatchEvent(
    Object.assign(new Event("pageshow"), { persisted: true }),
  );
  await f.see(off);
  await f.see(editNote);
  expect(controls.get(disclosure)).not.toBe(details);
  f.stop();
  expect(controls.hidden).toBe(true);
});

it("notifies only after a successful add, note edit or removal and permits recovery from denied writes", async () => {
  const { memory } = browser();
  const notify = vi.spyOn(memory, "setItem");
  const delay = pause();
  let denied = true;
  const f = reader((local) => ({
    ...local,
    change: async (action) => {
      if (denied) throw Error("quota");
      await delay.pending;
      return local.change(action);
    },
  }));
  await f.see(off);
  f.host.get(highlight).click();
  await f.see("Could not save highlight. Refresh highlights before retrying.");
  expect(notify).not.toHaveBeenCalled();
  f.host.get(refresh).click();
  await f.see("Highlights refreshed. Review any unsaved draft.");
  denied = false;
  f.host.get(highlight).click();
  expect(notify).not.toHaveBeenCalled();
  delay.finish();
  (await f.see("Add note")).click();
  expect(notify).toHaveBeenCalledOnce();
  const field = f.host.get(editor);
  field.value = draft;
  field.dispatchEvent(new Event("input"));
  expect(notify).toHaveBeenCalledOnce();
  f.host.get(save).click();
  await f.see(editNote);
  expect(notify).toHaveBeenCalledTimes(2);
  expect((await store.read())[0]?.note).toBe(draft);
  f.host.get("Remove highlight").click();
  f.host.get("Confirm removal").click();
  await f.see(empty);
  expect(notify).toHaveBeenCalledTimes(3);
  expect(await store.read()).toEqual([]);
  f.stop();
});

it("keeps notes usable if the browser cannot construct a sync connection", async () => {
  browser().values.clear();
  const f = reader();
  await f.see(unavailable);
  f.host.get(highlight).click();
  await f.see("Add note");
  expect(await store.read()).toHaveLength(1);
  f.stop();
});

it.each(["local", "connection"])(
  "sees a sibling commit while the first %s checkpoint is pending",
  async (stage) => {
    const shared = browser();
    const sibling = shared.mount();
    await sibling.see(off);
    const delayed = pause();
    const captured = pause();
    const read = storage.readCheckpoint;
    const reads = vi.spyOn(storage, "readCheckpoint");
    if (stage === "connection") reads.mockImplementationOnce(read);
    reads.mockImplementationOnce(async (...args) => {
      const rows = await read(...args);
      captured.finish();
      await delayed.pending;
      return rows;
    });
    const f = reader();
    await captured.pending;
    expect(f.host.get(download).hidden).toBe(true);
    expect(
      f.host.get(panel).children.some((item) => item.className === disclosure),
    ).toBe(stage === "connection");
    await store.change(add);
    sibling.changed();
    signal(recipient(shared.values, "article-annotations:"));
    delayed.finish();
    await f.see(off);
    await f.see(add.note);
    expect(f.host.get(download).hidden).toBe(false);
    f.stop();
  },
);

it("defers mounting through page suspension and discards a retired opening", async () => {
  browser();
  const f = reader();
  const restore = () =>
    window.dispatchEvent(
      Object.assign(new Event("pageshow"), { persisted: true }),
    );
  window.dispatchEvent(new Event("pagehide"));
  restore();
  expect(() => f.host.get(disclosure)).toThrow();
  window.dispatchEvent(new Event("pagehide"));
  await f.see(empty);
  expect(() => f.host.get(disclosure)).toThrow();
  restore();
  await f.see(off);
  f.current.mockReturnValue(false);
  f.notify();
  restore();
  expect(() => f.host.get(disclosure)).toThrow();
  expect(f.host.get(panel).hidden).toBe(true);
  f.stop();
});

it("queues a checked repaint when another browser saves while a stale edit is being committed", async () => {
  const { memory } = browser();
  const notify = vi.spyOn(memory, "setItem");
  await store.change(add);
  const held = pause();
  const f = reader((local) => ({
    ...local,
    change: async (action) => {
      await held.pending;
      return local.change(action);
    },
  }));
  await f.see(off);
  f.host.get(editNote).click();
  const field = f.host.get(editor);
  field.value = draft;
  field.dispatchEvent(new Event("input"));
  f.host.get(save).click();
  expect(field.readOnly).toBe(true);
  await store.change(edit);
  signal();
  await f.see("Checking note sync…");
  await vi.waitFor(() => {
    expect(() => f.host.get("Checking note sync…")).toThrow();
  });
  expect(field.readOnly).toBe(true);
  held.finish();
  await f.see(edit.note);
  expect(f.host.get(editor).value).toBe(draft);
  expect(f.host.get(save).disabled).toBe(true);
  expect(notify).not.toHaveBeenCalled();
  expect((await store.read())[0]?.note).toBe(edit.note);
  f.stop();
});

/** Supply two complete synthetic pulls of the same note to the real delivery driver.
 * @returns Network request history and the first note.
 */
function revisions() {
  const service = mockAnnotationService();
  browser();
  service.live.identity = identity;
  const { server, library, epoch } = identity;
  service.capability.mockImplementation(() =>
    Promise.resolve(Response.json({ ...capabilities, server, library, epoch })),
  );
  const entry = {
    id: first,
    revision: 1,
    start: add.start,
    end: add.end,
    note: "other browser",
  };
  const scope = { ...ref, destination: binding.remote, epoch, more: false };
  service.post
    .mockResolvedValueOnce(
      Response.json({ ...scope, after: 0, entries: [entry] }),
    )
    .mockResolvedValueOnce(
      Response.json({
        ...scope,
        after: 0,
        entries: [{ ...entry, revision: 2, note: edit.note }],
      }),
    );
  return { service, entry };
}

it("repaints a pulled revision under a focused draft without rebasing or uploading it", async () => {
  const { service, entry } = revisions();
  const f = reader();
  await f.see(off);
  expect(f.host.get(download).hidden).toBe(true);
  expect(service.fetcher).not.toHaveBeenCalled();
  f.host.get(panel).open = f.host.get(disclosure).open = true;
  f.host.get(enable).click();
  await f.see(entry.note);
  const synced = "Notes are up to date.";
  await f.see(synced);
  expect(f.host.get(download).hidden).toBe(false);
  f.host.get(editNote).click();
  const input = f.host.get(editor);
  input.value = draft;
  input.dispatchEvent(new Event("input"));
  input.focus();
  input.setSelectionRange(1, 4, "backward");
  input.scrollTop = 12;
  f.body.scrollTop = 75;
  f.host.get(sync).click();
  await f.see(edit.note);
  await f.see(synced);
  const retained = f.host.get(editor);
  expect(f.document.activeElement).toBe(retained);
  expect(retained.value).toBe(draft);
  expect([
    retained.selectionStart,
    retained.selectionEnd,
    retained.selectionDirection,
    retained.scrollTop,
  ]).toEqual([1, 4, "backward", 12]);
  expect(retained.scrollIntoView).not.toHaveBeenCalled();
  expect(f.body.scrollTop).toBe(75);
  expect(f.navigation.seek).not.toHaveBeenCalled();
  expect(f.host.get(save).disabled).toBe(true);
  f.host.get(save).click();
  expect((await store.read())[0]?.note).toBe(edit.note);
  expect(service.posts()).toHaveLength(2);
  expect(JSON.stringify(service.bodies())).not.toContain(draft);
  f.stop();
});
