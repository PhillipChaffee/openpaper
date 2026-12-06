import "fake-indexeddb/auto";
import { expect, it } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { resumePages, stagePage } from "./extension-capture";
import { openStore, readRow } from "./storage";
import { capture, initializeStore } from "./web";

await initializeStore({ module_or_path: browserStoreBinary() });
const library = "library:11111111-1111-4111-8111-111111111111";
const address = "https://example.org";
const open = (name: string) => openStore(name, () => {});

it("reopens after staging, publication, and acknowledgement across 100 captures", async () => {
  for (let trial = 0; trial < 100; trial++) {
    const name = "restart-" + String(trial);
    let db = await open(name);
    const page =
      trial % 2
        ? { url: "https://example.org/?token=private#fragment" }
        : {
            url: address,
            text: "hi",
            selections: [
              { quote: "hi", range: ["0", "2"] as [string, string] },
            ],
          };
    const id = await stagePage(db, library, page);
    const draft = (await readRow(
      db,
      ["extension-outbox", id],
      "pending",
    )) as Parameters<typeof capture>[1];
    expect(new TextDecoder().decode(draft.begin)).not.toContain("private");
    if (trial % 2) await capture(db, draft);
    db.close();
    db = await open(name);
    const receipts = await resumePages(db);
    expect(
      (
        JSON.parse(new TextDecoder().decode(receipts[0])) as {
          payload: { Receipt: unknown };
        }
      ).payload.Receipt,
    ).toMatchObject({
      capture: id,
      destination: { Local: library },
      item: draft.item,
    });
    db.close();
    db = await open(name);
    expect(await resumePages(db)).toEqual(receipts);
    db.close();
  }
});

it("rejects restricted URLs, credentials, malformed destinations and failed staging", async () => {
  const db = await open("failures");
  for (const url of ["about:blank", "https://user:secret@example.org/"])
    await expect(stagePage(db, library, { url })).rejects.toThrow(
      "without credentials",
    );
  await expect(
    stagePage(db, "invalid", { url: address }),
  ).rejects.toBeDefined();
  expect(await resumePages(db)).toEqual([]);
  db.close();
  await expect(stagePage(db, library, { url: address })).rejects.toBeDefined();
});

it("hashes and commits a 100 MiB user-supplied PDF in bounded slices", async () => {
  const block = new Uint8Array(1024 * 1024);
  block.set(new TextEncoder().encode("%PDF-1.7\n"));
  const file = new Blob(
    Array.from({ length: 100 }, () => block),
    { type: "application/pdf" },
  );
  const db = await open("large-file");
  const id = await stagePage(db, library, { url: address, file });
  const [receipt] = await resumePages(db);
  expect(new TextDecoder().decode(receipt)).toContain(id);
  const draft = (await readRow(db, ["library", library], "capture/" + id)) as {
    begin: Uint8Array;
  };
  const begin = (
    JSON.parse(new TextDecoder().decode(draft.begin)) as {
      payload: {
        Capture: {
          Begin: {
            attachments: { blob: string; length: number; mime: string }[];
          };
        };
      };
    }
  ).payload.Capture.Begin;
  const [descriptor] = begin.attachments;
  expect(descriptor).toMatchObject({
    mime: "application/pdf",
    length: file.size,
  });
  const stored = (await readRow(
    db,
    ["library", library],
    "blob/" + String(descriptor?.blob),
  )) as Blob;
  expect(stored.size).toBe(file.size);
  db.close();
});

it("rejects an unreadable selected attachment before publishing a draft", async () => {
  class Revoked extends Blob {
    override slice(): Blob {
      throw new DOMException("Revoked", "NotReadableError");
    }
  }
  const db = await open("revoked");
  await expect(
    stagePage(db, library, { url: address, file: new Revoked(["private"]) }),
  ).rejects.toThrow("Revoked");
  expect(await resumePages(db)).toEqual([]);
  db.close();
});
