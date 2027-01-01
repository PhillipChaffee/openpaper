import { expect, it, vi } from "vitest";
import { article_annotation_local } from "../../../target/browser-store/openpaper_browser";
import { articleAnnotationStore } from "./article-highlight-store";
import {
  add,
  binding,
  db,
  edit,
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
const invalid = "Invalid stored checkpoint";
const raw = () => {
  const tx = db.transaction(["revisions", "rows"]);
  const rows = tx.objectStore("rows");
  const image = rows.getAll([...scope, "image"]);
  const journal = rows.getAll([...scope, "journal"]);
  const revision = tx.objectStore("revisions").getAll(scope);
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => {
      resolve({
        image: image.result,
        journal: journal.result,
        revision: revision.result,
      });
    };
    tx.onabort = () => {
      reject(tx.error ?? Error("Reading stored rows failed"));
    };
  });
};
const replace = (key: string, value: unknown) => {
  db.transaction("rows", "readwrite")
    .objectStore("rows")
    .put(value, [...scope, key]);
};
const interleave = (damage: () => void) => {
  const writes = vi.spyOn(storage, "commitRows");
  const original = db.transaction.bind(db);
  let pending = true;
  vi.spyOn(db, "transaction").mockImplementation((...args) => {
    if (pending && args[1] === "readwrite") {
      pending = false;
      damage();
    }
    return original(...args);
  });
  return writes;
};

it.each(["{", "", null, undefined])(
  "rejects first enrollment over a concurrently inserted journal (%j)",
  async (value) => {
    const writes = interleave(() => {
      replace("journal", value);
    });
    await expect(open().consent(0, enable)).rejects.toThrow(invalid);
    expect(writes).toHaveBeenCalledOnce();
    expect(await raw()).toStrictEqual({
      revision: [],
      image: [],
      journal: [value],
    });
  },
);

it("preserves a replaced journal during reducer publication", async () => {
  const api = open();
  const enabled = await api.consent(0, enable);
  const { image, journal } = JSON.parse(
    article_annotation_local(
      JSON.stringify(binding),
      JSON.stringify(ref),
      text,
      enabled.image,
      enabled.journal,
      JSON.stringify(add),
    ),
  ) as { image: string; journal: string };
  const writes = interleave(() => {
    replace("journal", "{");
  });
  await expect(api.publish(1, token, { image, journal })).rejects.toThrow(
    invalid,
  );
  expect(writes).toHaveBeenCalledOnce();
  expect(await raw()).toStrictEqual({
    revision: [1],
    image: [enabled.image],
    journal: ["{"],
  });
});

it("preserves an image-only replacement during pause even if its content is equivalent", async () => {
  const api = open();
  const enabled = await api.consent(0, enable);
  const replacement = " " + enabled.image;
  const writes = interleave(() => {
    replace("image", replacement);
  });
  await expect(api.consent(1, pause)).rejects.toThrow(invalid);
  expect(writes).toHaveBeenCalledOnce();
  expect(await raw()).toStrictEqual({
    revision: [1],
    image: [replacement],
    journal: [enabled.journal],
  });
});

it.each([undefined, "{"])(
  "rejects a local edit without retry when its valid journal is removed or damaged (%j)",
  async (replacement) => {
    const api = open();
    await store.change(add);
    const enabled = await api.consent(1, enable);
    const reads = vi.spyOn(storage, "readCheckpoint");
    const writes = interleave(() => {
      const rows = db.transaction("rows", "readwrite").objectStore("rows");
      const key = [...scope, "journal"];
      if (replacement === undefined) rows.delete(key);
      else rows.put(replacement, key);
    });
    await expect(store.change(edit)).rejects.toThrow(invalid);
    expect(reads).toHaveBeenCalledOnce();
    expect(writes).toHaveBeenCalledOnce();
    expect(await raw()).toStrictEqual({
      revision: [2],
      image: [enabled.image],
      journal: replacement === undefined ? [] : [replacement],
    });
  },
);

it("accepts exact legacy image bytes for a local edit and first enrollment", async () => {
  await store.change(add);
  const api = open();
  const local = await api.read();
  replace("image", " " + local.image);
  expect(await store.change(edit)).toEqual([
    { ...row, revision: 2, note: edit.note },
  ]);
  const edited = await api.read();
  replace("image", " " + edited.image);
  expect(await api.read()).toEqual(edited);
  expect((await api.consent(edited.generation, enable)).token).toBe(token);
});
