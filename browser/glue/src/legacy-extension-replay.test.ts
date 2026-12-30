import "fake-indexeddb/auto";
import { expect, it } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { CapturePlan } from "../../../target/browser-store/openpaper_browser";
import { resumePages, stagePage, type Draft } from "./extension-capture";
import { commitRows, openStore, readCheckpoint, readRow } from "./storage";
import { capture, initializeStore } from "./web";

await initializeStore({ module_or_path: browserStoreBinary() });
const library = "library:11111111-1111-4111-8111-111111111111";
const otherLibrary = "library:22222222-2222-4222-8222-222222222222";
const otherItem = "item:33333333-3333-4333-8333-333333333333";
const scope = ["library", library];
const open = (name: string) => openStore(name, () => {});

/**
 * Simulate publication by the version that committed intake but no item binding.
 * @param name - Isolated fixture database.
 * @returns Interrupted publication and its affected row keys.
 */
async function interrupted(name: string) {
  const db = await open(name);
  const id = await stagePage(db, library, {
    url: "http://127.0.0.1/",
    text: "Fixture",
    file: new Blob(["attachment"], { type: "application/pdf" }),
  });
  const outbox = ["extension-outbox", id];
  const draft = (await readRow(db, outbox, "pending")) as Draft;
  const saved = await capture(db, draft);
  if (!saved.receipt) throw new Error("Expected local receipt");
  const captureKey = "capture/" + id;
  const binding = "local-item/" + id;
  const plan = new CapturePlan(draft.begin, JSON.stringify(draft.destination));
  const blobs = plan.pending_blobs().map((id) => "blob/" + id);
  plan.free();
  db.transaction("rows", "readwrite")
    .objectStore("rows")
    .delete([...scope, binding]);
  const keys = [
    binding,
    captureKey,
    "state",
    "local-receipt/1",
    "local-receipt/2",
    ...blobs,
  ];
  return { db, draft, saved, binding, outbox, captureKey, blobs, keys };
}

it.each([false, true])(
  "recovers an interrupted local publication with pre-native draft %s",
  async (preNative) => {
    const name = "legacy-restart-" + String(preNative);
    const { db, draft, saved, keys, outbox } = await interrupted(name);
    if (preNative) {
      delete draft.native;
      db.transaction("rows", "readwrite")
        .objectStore("rows")
        .put(draft, [...outbox, "pending"]);
    }
    const before = await readCheckpoint(db, scope, keys);
    expect(before.values[0]).toBeUndefined();
    db.close();

    let reopened = await open(name);
    expect(await resumePages(reopened)).toEqual([saved.receipt]);
    const recovered = await readCheckpoint(reopened, scope, keys);
    expect(recovered).toEqual({
      generation: before.generation + 1,
      values: [draft.item, ...before.values.slice(1)],
    });
    expect(await readRow(reopened, outbox, "pending")).toEqual(saved.receipt);
    reopened.close();

    reopened = await open(name);
    expect(await resumePages(reopened)).toEqual([saved.receipt]);
    expect(
      await capture(reopened, { ...draft, item: otherItem, blobs: [] }),
    ).toEqual(saved);
    expect(await readCheckpoint(reopened, scope, keys)).toEqual(recovered);
    reopened.close();
  },
);

it("recovers using the independent staged item even when the retry proposes another item", async () => {
  const { db, draft, saved, binding, keys } =
    await interrupted("independent-item");
  expect(await capture(db, { ...draft, item: otherItem, blobs: [] })).toEqual(
    saved,
  );
  expect(await readRow(db, scope, binding)).toEqual(draft.item);
  const recovered = await readCheckpoint(db, scope, keys);
  expect(await resumePages(db)).toEqual([saved.receipt]);
  expect(await readCheckpoint(db, scope, keys)).toEqual(recovered);
  db.close();
});

/**
 * Alter one record in an otherwise valid interrupted publication.
 * @param fixture - Database and row identities from the legacy fixture.
 * @param damage - Record corruption to simulate.
 */
function damagePublication(
  fixture: Awaited<ReturnType<typeof interrupted>>,
  damage: string,
) {
  const { db, draft, saved, binding, outbox, captureKey, blobs } = fixture;
  const rows = db.transaction("rows", "readwrite").objectStore("rows");
  const pending = [...outbox, "pending"];
  const intake = [...scope, captureKey];
  const attachment = [...scope, blobs.at(-1) ?? ""];
  const encode = (text: string) => new TextEncoder().encode(text);
  switch (damage) {
    case "changed destination":
      rows.put({ ...draft, destination: { Local: otherLibrary } }, pending);
      break;
    case "changed Begin":
      rows.put(
        { ...draft, begin: new Uint8Array([...draft.begin, 32]) },
        pending,
      );
      break;
    case "changed item":
      rows.put({ ...draft, item: otherItem }, pending);
      break;
    case "desktop draft":
      rows.put({ ...draft, native: true }, pending);
      break;
    case "damaged receipt":
      rows.put({ ...saved, receipt: encode("broken") }, intake);
      break;
    case "substituted receipt": {
      const text = new TextDecoder().decode(saved.receipt);
      rows.put(
        { ...saved, receipt: encode(text.replace(draft.item, otherItem)) },
        intake,
      );
      break;
    }
    case "corrupt stored attachment":
      rows.put(new Blob(["changed"]), attachment);
      break;
    case "missing stored attachment":
      rows.delete(attachment);
      break;
    case "malformed binding":
      rows.put(null, [...scope, binding]);
      break;
  }
}

it.each([
  "changed destination",
  "changed Begin",
  "changed item",
  "desktop draft",
  "damaged receipt",
  "substituted receipt",
  "corrupt stored attachment",
  "missing stored attachment",
  "malformed binding",
])("preserves an interrupted publication with %s", async (damage) => {
  const fixture = await interrupted(damage);
  const { db, draft, keys, outbox } = fixture;
  damagePublication(fixture, damage);
  const prior = await readCheckpoint(db, scope, keys);
  const originalDraft = await readCheckpoint(db, outbox, ["pending"]);
  await expect(
    capture(db, { ...draft, item: otherItem }),
  ).rejects.toBeDefined();
  for (let retry = 0; retry < 2; retry++) {
    const failed: string[] = [];
    expect(await resumePages(db, (id) => failed.push(id))).toEqual([]);
    expect(failed).toEqual([outbox[1]]);
    expect(await readCheckpoint(db, scope, keys)).toEqual(prior);
    expect(await readCheckpoint(db, outbox, ["pending"])).toEqual(
      originalDraft,
    );
  }
  db.close();
});

it("cannot restore a legacy binding from an already acknowledged outbox receipt", async () => {
  const { db, draft, saved, outbox, keys } = await interrupted("acknowledged");
  db.transaction("rows", "readwrite")
    .objectStore("rows")
    .put(saved.receipt, [...outbox, "pending"]);
  const prior = await readCheckpoint(db, scope, keys);
  await expect(capture(db, draft)).rejects.toMatchObject({
    name: "UnboundCaptureError",
  });
  expect(await resumePages(db)).toEqual([saved.receipt]);
  expect(await readCheckpoint(db, scope, keys)).toEqual(prior);
  expect(await readRow(db, outbox, "pending")).toEqual(saved.receipt);
  db.close();
});

it("cannot recover from a draft replaced after the original staging generation", async () => {
  const { db, draft, outbox, keys } = await interrupted(
    "replaced-draft-generation",
  );
  await commitRows(db, outbox, { expected: 1, rows: [["pending", draft]] });
  const prior = await readCheckpoint(db, scope, keys);
  const evidence = await readCheckpoint(db, outbox, ["pending"]);
  await expect(capture(db, draft)).rejects.toMatchObject({
    name: "UnboundCaptureError",
  });
  expect(await resumePages(db)).toEqual([]);
  expect(await readCheckpoint(db, scope, keys)).toEqual(prior);
  expect(await readCheckpoint(db, outbox, ["pending"])).toEqual(evidence);
  db.close();
});

it("rejects a pending draft stored under a different capture ID", async () => {
  const { db, draft, outbox, keys } = await interrupted("wrong-outbox-key");
  const wrong = [
    "extension-outbox",
    "capture:33333333-3333-4333-8333-333333333333",
  ];
  const rows = db.transaction("rows", "readwrite").objectStore("rows");
  rows.delete([...outbox, "pending"]);
  rows.put(draft, [...wrong, "pending"]);
  const prior = await readCheckpoint(db, scope, keys);
  const pending = await readCheckpoint(db, wrong, ["pending"]);
  const failed: string[] = [];
  expect(await resumePages(db, (id) => failed.push(id))).toEqual([]);
  expect(failed).toEqual([wrong[1]]);
  expect(await readCheckpoint(db, scope, keys)).toEqual(prior);
  expect(await readCheckpoint(db, wrong, ["pending"])).toEqual(pending);
  db.close();
});

it("fences publication on the generation of independent evidence", async () => {
  const db = await openStore("evidence-generations", () => {});
  const scope = ["library"];
  const evidence = ["outbox"];
  await commitRows(db, evidence, { expected: 0, rows: [["draft", "saved"]] });
  const { generation } = await readCheckpoint(db, evidence, ["draft"]);
  const witness = { scope: evidence, generation };
  await commitRows(db, evidence, {
    expected: generation,
    rows: [["draft", "changed"]],
  });
  await expect(
    commitRows(db, scope, { expected: 0, rows: [["item", "saved"]], witness }),
  ).rejects.toThrow("Storage generation changed");
  expect(await readCheckpoint(db, scope, ["item"])).toEqual({
    generation: 0,
    values: [undefined],
  });
  db.close();
});
