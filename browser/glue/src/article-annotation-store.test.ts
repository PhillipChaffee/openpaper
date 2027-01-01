import { expect, it, vi } from "vitest";
import {
  AnnotationCheckpointChanged,
  articleAnnotationStore,
  searchStoredHighlights,
  type HighlightAction,
} from "./article-highlight-store";
import { prepare_highlight_search } from "../../../target/browser-store/openpaper_browser";
import {
  add,
  alternate,
  binding,
  db,
  digest,
  edit,
  first,
  guard,
  ref,
  row,
  scope,
  store,
  text,
} from "./article-highlight-store-fixture";
import * as storage from "./storage";

const open = () => articleAnnotationStore(db, binding, ref, text, guard);
const token = crypto.randomUUID();
const enable = { op: "enable", token } as const;
const pause = { op: "pause", token } as const;
const rows = () => storage.readCheckpoint(db, scope, ["image", "journal"]);
const pair = ({ image, journal }: { image: string; journal: string }) => ({
  image,
  journal,
});

it("keeps unused and local-only v1 storage free of enrollment writes", async () => {
  const api = open();
  const empty = await api.read();
  expect(empty.image.length).toBeGreaterThan(0);
  expect(empty).toEqual({
    image: empty.image,
    journal: "",
    token: null,
    generation: 0,
  });
  expect(await rows()).toEqual({
    generation: 0,
    values: [undefined, undefined],
  });
  await expect(api.check(0, token)).rejects.toBeInstanceOf(
    AnnotationCheckpointChanged,
  );
  await expect(api.publish(0, token, pair(empty))).rejects.toBeInstanceOf(
    AnnotationCheckpointChanged,
  );
  await store.change(add);
  const local = await api.read();
  expect(await rows()).toEqual({
    generation: 1,
    values: [local.image, undefined],
  });
  await expect(
    store.change(enable as unknown as HighlightAction),
  ).rejects.toBeDefined();
  expect(await api.read()).toEqual(local);
});

it("fences stale confirmations and resumes only with fresh article consent", async () => {
  const api = open();
  await store.change(add);
  await expect(api.consent(0, enable)).rejects.toBeInstanceOf(
    AnnotationCheckpointChanged,
  );
  const enabled = await api.consent(1, enable);
  expect(enabled.token).toBe(token);
  expect(await rows()).toEqual({
    generation: 2,
    values: [enabled.image, enabled.journal],
  });
  const other = open();
  await expect(other.check(2, token)).resolves.toBeUndefined();
  const reads = vi.spyOn(storage, "readCheckpoint");
  await other.check(2, token);
  expect(reads.mock.calls.at(-1)?.[2]).toEqual(["journal"]);
  await expect(api.consent(2, enable)).rejects.toBeInstanceOf(
    AnnotationCheckpointChanged,
  );
  await expect(
    api.consent(2, { ...pause, token: alternate }),
  ).rejects.toBeInstanceOf(AnnotationCheckpointChanged);
  const paused = await api.consent(2, pause);
  expect(paused.token).toBeNull();
  expect(paused.journal).not.toBe("");
  await expect(other.check(2, token)).rejects.toBeInstanceOf(
    AnnotationCheckpointChanged,
  );
  await expect(other.check(3, token)).rejects.toBeInstanceOf(
    AnnotationCheckpointChanged,
  );
  await expect(other.publish(3, token, pair(enabled))).rejects.toBeInstanceOf(
    AnnotationCheckpointChanged,
  );
  await expect(api.consent(3, enable)).rejects.toBeInstanceOf(
    AnnotationCheckpointChanged,
  );
  const resumed = await api.consent(3, { ...enable, token: alternate });
  expect(await other.read()).toEqual(resumed);
  await expect(other.check(4, token)).rejects.toBeInstanceOf(
    AnnotationCheckpointChanged,
  );
  await other.check(4, alternate);
  expect(await store.read()).toEqual([row]);
});

it("publishes a validated assignment and keeps its removal intent through paused edits", async () => {
  const api = open();
  await store.change(add);
  const enabled = await api.consent(1, enable);
  const tracked = {
    id: first,
    start: add.start,
    end: add.end,
    removed: false,
    base: { revision: 7, hash: await digest(add.note) },
    sent: null,
  };
  const proposal = {
    image: enabled.image,
    journal: JSON.stringify({
      ...(JSON.parse(enabled.journal) as object),
      tracked: [tracked],
    }),
  };
  const publishing = api.publish(2, token, proposal);
  proposal.journal = "";
  const updated = await publishing;
  expect(updated.generation).toBe(3);
  await api.consent(3, pause);
  await store.change(edit);
  expect(JSON.parse((await api.read()).journal)).toMatchObject({
    tracked: [tracked],
  });
  await store.change({
    op: "remove",
    original: { ...row, revision: 2, note: edit.note },
  });
  const removed = await api.read();
  expect(removed.token).toBeNull();
  expect(JSON.parse(removed.journal)).toMatchObject({
    tracked: [{ ...tracked, removed: true }],
  });
  expect(await store.read()).toEqual([]);
  await expect(store.change(add)).rejects.toBeDefined();
  expect(await api.read()).toEqual(removed);
});

it("fails closed on damaged metadata while retaining local read, search and export", async () => {
  const api = open();
  await store.change(add);
  const search = prepare_highlight_search("repeat");
  if (!search) throw Error("Expected a compiled query");
  try {
    for (const journal of ["", "{", "\ud800", null, undefined, 1]) {
      const generation = (await rows()).generation + 1;
      await storage.commitRows(db, scope, {
        expected: generation - 1,
        rows: [["journal", journal]],
      });
      const saved = await rows();
      await expect(api.read()).rejects.toBeDefined();
      await expect(api.check(generation, token)).rejects.toBeDefined();
      await expect(api.consent(generation, enable)).rejects.toBeDefined();
      await expect(
        api.publish(generation, token, { image: "x", journal: "x" }),
      ).rejects.toBeDefined();
      await expect(store.change(edit)).rejects.toBeDefined();
      expect(await store.read()).toEqual([row]);
      expect(
        await searchStoredHighlights(db, binding, ref, text, search),
      ).toEqual([row]);
      expect(await store.exportNotes("Title", "text")).toContain(add.note);
      expect(await rows()).toEqual(saved);
    }
  } finally {
    search.free();
  }
});

it("validates proposed consent and preserves the generation on an identical publication", async () => {
  const api = open();
  const enabled = await api.consent(0, enable);
  const other = open();
  const unchanged = await other.publish(1, token, pair(enabled));
  expect(unchanged).toEqual(enabled);
  const meta = JSON.parse(enabled.journal) as object;
  for (const journal of [
    JSON.stringify({ ...meta, enabled: false }),
    JSON.stringify({ ...meta, token: alternate }),
  ]) {
    await expect(
      api.publish(1, token, { image: enabled.image, journal }),
    ).rejects.toBeInstanceOf(AnnotationCheckpointChanged);
    expect(await api.read()).toEqual(enabled);
  }
});

it("retries a local edit against consent paused by a competing tab", async () => {
  const api = open();
  await api.consent(0, enable);
  const actual = storage.commitRows;
  const writes = vi
    .spyOn(storage, "commitRows")
    .mockImplementationOnce(async (...args) => {
      await api.consent(1, pause);
      return actual(...args);
    });
  expect(await store.change(add)).toEqual([row]);
  expect(writes).toHaveBeenCalledTimes(3);
  const paused = await api.read();
  expect(paused.generation).toBe(3);
  expect(paused.token).toBeNull();
  await expect(api.check(3, token)).rejects.toBeInstanceOf(
    AnnotationCheckpointChanged,
  );
});

it("discards the witness if a fresh read discovers damage at the same generation", async () => {
  const api = open();
  const enabled = await api.consent(0, enable);
  const tx = db.transaction("rows", "readwrite");
  tx.objectStore("rows").put("broken", [...scope, "journal"]);
  await expect(api.read()).rejects.toBeDefined();
  await expect(api.check(enabled.generation, token)).rejects.toBeDefined();
});
