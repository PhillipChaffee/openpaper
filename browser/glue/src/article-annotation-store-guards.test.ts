import { expect, it, vi } from "vitest";
import { article_annotation_local } from "../../../target/browser-store/openpaper_browser";
import {
  AnnotationCheckpointChanged,
  articleAnnotationStore,
  articleHighlightStore,
} from "./article-highlight-store";
import {
  add,
  alternate,
  binding,
  later,
  row,
  db,
  guard,
  ref,
  scope,
  store,
  text,
} from "./article-highlight-store-fixture";
import * as storage from "./storage";

const open = (fence = guard) =>
  articleAnnotationStore(db, binding, ref, text, fence);
const token = crypto.randomUUID();
const enable = { op: "enable", token } as const;
const pause = { op: "pause", token } as const;
const saved = () => storage.readCheckpoint(db, scope, ["image", "journal"]);

it("pins ownership, confirmation and token witnesses independently of caller mutation", async () => {
  const replica = structuredClone(binding);
  const reference = { ...ref };
  const api = articleAnnotationStore(db, replica, reference, text, guard);
  replica.device = "device:" + alternate;
  reference.generation++;
  const action = { ...enable };
  const result = api.consent(0, action);
  action.token = alternate;
  const enabled = await result;
  expect(enabled.token).toBe(token);
  enabled.token = alternate;
  await expect(api.check(1, alternate)).rejects.toBeInstanceOf(
    AnnotationCheckpointChanged,
  );
  await api.check(1, token);
  const foreign = articleAnnotationStore(db, replica, ref, text, guard);
  const other = await foreign.consent(0, action);
  await expect(foreign.check(1, token)).rejects.toBeInstanceOf(
    AnnotationCheckpointChanged,
  );
  await expect(
    api.publish(1, token, { image: other.image, journal: other.journal }),
  ).rejects.toBeDefined();
  expect((await api.read()).token).toBe(token);
});

it("rejects missing, ill-typed or additional proposal fields without invoking accessors", async () => {
  const api = open();
  const getter = vi.fn(() => token);
  for (const wrong of [
    { op: "show" },
    add,
    { ...enable, extra: 1 },
    new Date(0),
    { ...enable, token: "\ud800" },
    { op: "enable", token: 1 },
    Object.create(enable) as object,
    Object.defineProperty({ op: "enable" }, "token", {
      enumerable: true,
      get: getter,
    }),
  ]) {
    await expect(api.consent(0, wrong as typeof enable)).rejects.toBeDefined();
  }
  const enabled = await api.consent(0, enable);
  for (const wrong of [
    {},
    enabled,
    { ...enabled, image: null },
    { image: "", journal: "" },
    { image: enabled.image, journal: "\udfff" },
    { image: enabled.image, journal: "{}" },
    Object.defineProperty({ image: enabled.image }, "journal", {
      enumerable: true,
      get: getter,
    }),
  ]) {
    await expect(
      api.publish(1, token, wrong as typeof enabled),
    ).rejects.toBeDefined();
  }
  expect(getter).not.toHaveBeenCalled();
  expect(await api.read()).toEqual(enabled);
  const same = { image: enabled.image, journal: enabled.journal };
  for (const wrong of [
    NaN,
    Infinity,
    -1,
    0.1,
    Number.MAX_SAFE_INTEGER + 1,
    undefined,
  ]) {
    await expect(
      api.publish(wrong as number, token, same),
    ).rejects.toBeDefined();
    await expect(api.check(wrong as number, token)).rejects.toBeDefined();
    await expect(api.consent(wrong as number, pause)).rejects.toBeDefined();
  }
  await expect(api.check(1, null as unknown as string)).rejects.toBeDefined();
});

it("aborts atomic writes and preserves distinct retirement, quota and stale errors", async () => {
  let retired = false;
  const denied = Error("Storage generation changed");
  const api = open(() => {
    if (retired) throw denied;
  });
  const real = storage.commitRows;
  const writes = vi.spyOn(storage, "commitRows");
  writes.mockImplementationOnce((...args) => {
    retired = true;
    return real(...args);
  });
  await expect(api.consent(0, enable)).rejects.toBe(denied);
  retired = false;
  expect((await saved()).generation).toBe(0);
  const quota = new DOMException(
    "Storage generation changed",
    "QuotaExceededError",
  );
  const fail = vi
    .spyOn(IDBObjectStore.prototype, "put")
    .mockImplementationOnce(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      return this.add(value, key);
    })
    .mockImplementationOnce(() => {
      throw quota;
    });
  await expect(api.consent(0, enable)).rejects.toBe(quota);
  expect(await saved()).toEqual({
    generation: 0,
    values: [undefined, undefined],
  });
  fail.mockRestore();
  const other = open();
  const competing = await Promise.allSettled([
    api.consent(0, enable),
    other.consent(0, { ...enable, token: alternate }),
  ]);
  expect(competing.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(competing.find((r) => r.status === "rejected")?.reason).toBeInstanceOf(
    AnnotationCheckpointChanged,
  );
});

it("rejects absent images, invalid revision types and exhausted generation counters", async () => {
  const api = open();
  for (const damaged of [
    null,
    undefined,
    "0",
    -1,
    0.25,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    const tx = db.transaction("revisions", "readwrite");
    tx.objectStore("revisions").put(damaged, scope);
    await expect(api.read()).rejects.toBeDefined();
    await expect(api.consent(0, enable)).rejects.toBeDefined();
  }
  const tx = db.transaction("revisions", "readwrite");
  tx.objectStore("revisions").put(1, scope);
  await expect(api.read()).rejects.toBeDefined();
  const reset = db.transaction("revisions", "readwrite");
  reset.objectStore("revisions").delete(scope);
  await store.change(add);
  const full = db.transaction("revisions", "readwrite");
  full.objectStore("revisions").put(Number.MAX_SAFE_INTEGER, scope);
  expect((await api.read()).generation).toBe(Number.MAX_SAFE_INTEGER);
  const before = await saved();
  await expect(api.consent(Number.MAX_SAFE_INTEGER, enable)).rejects.toThrow(
    "Invalid storage generation",
  );
  expect(await saved()).toEqual(before);
});

it("cannot combine an earlier observed generation with a concurrently resumed token", async () => {
  const api = open();
  await api.consent(0, enable);
  const read = storage.readCheckpoint;
  vi.spyOn(storage, "readCheckpoint").mockImplementationOnce(
    async (...args) => {
      const before = await read(...args);
      await api.consent(1, pause);
      await api.consent(2, { ...enable, token: alternate });
      return before;
    },
  );
  await expect(api.check(1, alternate)).rejects.toBeInstanceOf(
    AnnotationCheckpointChanged,
  );
});

it("keeps a racing local edit and rejects a losing reducer publication without replay", async () => {
  const api = open();
  const enabled = await api.consent(0, enable);
  const proposed = JSON.parse(
    article_annotation_local(
      JSON.stringify(binding),
      JSON.stringify(ref),
      text,
      enabled.image,
      enabled.journal,
      JSON.stringify(later),
    ),
  ) as { image: string; journal: string };
  const real = storage.commitRows;
  const writes = vi
    .spyOn(storage, "commitRows")
    .mockImplementationOnce(async (...args) => {
      await store.change(add);
      return real(...args);
    });
  await expect(
    api.publish(1, token, { image: proposed.image, journal: proposed.journal }),
  ).rejects.toBeInstanceOf(AnnotationCheckpointChanged);
  expect(writes).toHaveBeenCalledTimes(2);
  expect((await api.read()).generation).toBe(2);
  expect(await store.read()).toEqual([row]);
});

it("checks exact durable journal identity on every streaming check", async () => {
  const api = open();
  const foreign = articleAnnotationStore(
    db,
    { ...binding, device: "device:" + alternate },
    ref,
    text,
    guard,
  );
  const other = await foreign.consent(0, enable);
  const enabled = await api.consent(0, enable);
  for (const replacement of [other.journal, "broken", null, undefined]) {
    const tx = db.transaction("rows", "readwrite");
    tx.objectStore("rows").put(replacement, [...scope, "journal"]);
    await expect(api.check(enabled.generation, token)).rejects.toBeDefined();
  }
  const tx = db.transaction("rows", "readwrite");
  tx.objectStore("rows").put(" " + enabled.journal, [...scope, "journal"]);
  await api.read();
  await expect(api.check(enabled.generation, token)).resolves.toBeUndefined();
});

it.each([0, 1])(
  "rejects damaged CAS revisions after reading generation %i",
  async (expected) => {
    if (expected) await store.change(add);
    const before = await saved();
    const api = open();
    const real = storage.commitRows;
    for (const corrupt of [null, undefined, -1, "0", 0.5]) {
      vi.spyOn(storage, "commitRows").mockImplementationOnce((...args) => {
        const tx = db.transaction("revisions", "readwrite");
        tx.objectStore("revisions").put(corrupt, scope);
        return real(...args);
      });
      await expect(api.consent(expected, enable)).rejects.toThrow(
        "Invalid storage generation",
      );
      expect((await saved()).values).toEqual(before.values);
      const restore = db.transaction("revisions", "readwrite");
      restore.objectStore("revisions").put(expected, scope);
    }
  },
);

it("preserves Rust errors and the retirement fence for unknown local actions", async () => {
  const unknown = { op: "other" } as unknown as typeof add;
  await expect(store.change(unknown)).rejects.toBe(
    "Invalid article highlights",
  );
  const retired = Error("Retired");
  const closed = articleHighlightStore(db, binding, ref, text, () => {
    throw retired;
  });
  await expect(closed.change(unknown)).rejects.toBe(retired);
  expect((await saved()).generation).toBe(0);
  await open().consent(0, enable);
  await expect(store.change(pause as unknown as typeof add)).rejects.toThrow(
    "Invalid article highlights",
  );
  await expect(open().check(1, token)).resolves.toBeUndefined();
});
