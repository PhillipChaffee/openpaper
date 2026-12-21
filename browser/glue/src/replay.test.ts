import "fake-indexeddb/auto";
import { expect, it } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { loadWireBinary } from "../../../tests/contracts/wasm-wire.mjs";
import { readFixture } from "../../../tests/contracts/read-fixture.mjs";
import { decodeFrame, initializeWire } from "./worker/index";
import { capture, initializeStore } from "./web";
import { openStore, readCheckpoint } from "./storage";

await initializeStore({ module_or_path: browserStoreBinary() });
await initializeWire({ module_or_path: loadWireBinary() });
const bytes = (text: string) => new TextEncoder().encode(text);
const messages = new TextDecoder()
  .decode(readFixture("../fixtures/wire/valid.ndjson"))
  .trim()
  .split("\n")
  .map((line) => decodeFrame(bytes(line))?.payload);
const frame = messages.find((p) => p && "Capture" in p && "Begin" in p.Capture);
const mutation = messages.find((p) => p && "Mutation" in p);
if (
  !frame ||
  !("Capture" in frame) ||
  !("Begin" in frame.Capture) ||
  !mutation ||
  !("Mutation" in mutation) ||
  mutation.Mutation.command.command !== "Add"
)
  throw new Error("Missing capture fixtures");
const manifest = frame.Capture.Begin;
const remote = mutation.Mutation.identity.destination;
const item = mutation.Mutation.command.item;
const key = "capture/" + manifest.capture;
const blobKey = "blob/" + manifest.payload.blob;

it.each([
  { name: "malformed receipt", connected: false },
  { name: "missing receipt", connected: false },
  { name: "missing primary", connected: false },
  { name: "corrupt primary", connected: false },
  { name: "missing queued primary", connected: true },
  { name: "unexpected queued receipt", connected: true },
  { name: "wrong status", connected: false },
])(
  "replays only intact persisted bytes and rejects $name",
  async ({ name, connected }) => {
    const destination = connected
      ? { Connected: remote }
      : manifest.destination;
    const scope =
      "Local" in destination
        ? ["library", destination.Local]
        : ["capture", remote.server, remote.account, remote.library];
    const begin = bytes(
      JSON.stringify({
        version: "v1",
        payload: { Capture: { Begin: { ...manifest, destination } } },
      }),
    );
    const request = { destination, begin, item, blobs: [new Blob(["abc"])] };
    let db = await openStore(name, () => {});
    try {
      const saved = await capture(db, request);
      const checkpoint = () =>
        readCheckpoint(db, scope, [key, blobKey, "state"]);
      const original = await checkpoint();
      db.close();
      db = await openStore(name, () => {});
      expect(await capture(db, { ...request, blobs: [] })).toEqual(saved);
      expect(await checkpoint()).toEqual(original);
      const rows = db.transaction("rows", "readwrite").objectStore("rows");
      if (name.startsWith("missing") && name.endsWith("primary"))
        rows.delete([...scope, blobKey]);
      else if (name === "corrupt primary")
        rows.put(new Blob(["xyz"]), [...scope, blobKey]);
      else if (name === "wrong status")
        rows.put({ ...saved, status: "queued" }, [...scope, key]);
      else
        rows.put(
          {
            ...saved,
            receipt: name === "missing receipt" ? undefined : bytes("broken"),
          },
          [...scope, key],
        );
      const damaged = await checkpoint();
      await expect(capture(db, request)).rejects.toBeDefined();
      expect(await checkpoint()).toEqual(damaged);
    } finally {
      db.close();
    }
  },
);

it("checks each attachment against its own storage key", async () => {
  const destination = manifest.destination;
  if (!("Local" in destination)) throw new Error("Expected local fixture");
  const scope = ["library", destination.Local];
  const attachment = {
    ...manifest.payload,
    blob: "3608bca1e44ea6c4d268eb6db02260269892c0b42b86bbf1e77a6fa16c3c9282",
  };
  const attachmentKey = "blob/" + attachment.blob;
  const begin = bytes(
    JSON.stringify({
      version: "v1",
      payload: {
        Capture: { Begin: { ...manifest, attachments: [attachment] } },
      },
    }),
  );
  const primary = new Blob(["abc"]);
  const file = new Blob(["xyz"]);
  const request = { destination, begin, item, blobs: [primary, file] };
  const db = await openStore("attachment keys", () => {});
  try {
    const saved = await capture(db, request);
    expect(await capture(db, { ...request, blobs: [] })).toEqual(saved);
    const rows = db.transaction("rows", "readwrite").objectStore("rows");
    rows.put(file, [...scope, blobKey]);
    rows.put(primary, [...scope, attachmentKey]);
    await expect(capture(db, request)).rejects.toThrow("switched");
    const repair = db.transaction("rows", "readwrite").objectStore("rows");
    repair.put(primary, [...scope, blobKey]);
    repair.delete([...scope, attachmentKey]);
    await expect(capture(db, request)).rejects.toThrow(
      "Missing stored capture blob",
    );
  } finally {
    db.close();
  }
});
