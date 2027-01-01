import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import initializeStore, {
  CapturePlan,
} from "../../../target/browser-store/openpaper_browser";
import type { Intake } from "./capture-integrity";
import { stagePage, resumePages, type Draft } from "./extension-capture";
import type { Wire } from "./generated/wire";
import {
  readSavedPage,
  readSavedPassage,
  savedPageLabel,
} from "./saved-page-store";
import { commitRows, openStore, readRow } from "./storage";

await initializeStore({ module_or_path: browserStoreBinary() });
const library = "library:11111111-1111-4111-8111-111111111111";
const otherLibrary = "library:22222222-2222-4222-8222-222222222222";
const otherItem = "item:33333333-3333-4333-8333-333333333333";
const configuration = ["extension-configuration"];
const scope = ["library", library];
const hostname = "example.test";
const url = "https://example.test/story";
const text = "\ufeff🌕A\n🌕A";
const page = { url, text };
const selected = {
  ...page,
  selections: [{ quote: "🌕A", range: ["4", "6"] as [string, string] }],
};
const pending = "pending";
let db: IDBDatabase;

beforeEach(async () => {
  db = await openStore(crypto.randomUUID(), () => {});
  await commitRows(db, configuration, {
    expected: 0,
    rows: [["library", library]],
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

const replace = (key: string[], value: unknown, store = "rows") =>
  db.transaction(store, "readwrite").objectStore(store).put(value, key);

/** Publish through the extension writer, optionally simulating another version of its manifest.
 * @param source - Input supplied to the extension.
 * @param fields - Begin fields frozen before committing the original receipt.
 * @returns Original evidence and its exact database keys.
 */
async function publish(
  source: Parameters<typeof stagePage>[2] = page,
  fields?: Partial<Wire["CaptureEnvelopeV1"]>,
) {
  const capture = await stagePage(db, library, source);
  const outbox = ["extension-outbox", capture];
  const draft = (await readRow(db, outbox, pending)) as Draft;
  if (fields) {
    const frame = JSON.parse(new TextDecoder().decode(draft.begin)) as {
      payload: { Capture: { Begin: Wire["CaptureEnvelopeV1"] } };
    };
    Object.assign(frame.payload.Capture.Begin, fields);
    draft.begin = new TextEncoder().encode(JSON.stringify(frame));
    replace([...outbox, pending], draft);
  }
  await resumePages(db);
  const ack = await readRow(db, outbox, pending);
  if (!(ack instanceof Uint8Array)) throw Error("Expected a committed receipt");
  const receipt = (
    JSON.parse(new TextDecoder().decode(ack)) as {
      payload: {
        Receipt: Wire["CaptureReceiptV1"] & {
          destination: Draft["destination"];
        };
      };
    }
  ).payload.Receipt;
  const key = "capture/" + capture;
  const intake = (await readRow(db, scope, key)) as Intake;
  const plan = new CapturePlan(draft.begin, JSON.stringify(draft.destination));
  const [blob] = plan.pending_blobs();
  plan.free();
  return {
    capture,
    draft,
    outbox,
    receipt,
    intake,
    ack,
    intakeKey: [...scope, key],
    itemKey: [...scope, "local-item/" + capture],
    blobKey: [...scope, "blob/" + String(blob)],
    pendingKey: [...outbox, pending],
  };
}

it("accepts a titleless original with a literal BOM and selects only the second emoji passage", async () => {
  const { capture, receipt } = await publish(selected);
  const read = vi.spyOn(IDBObjectStore.prototype, "getAll");
  const bytes = vi.spyOn(Blob.prototype, "arrayBuffer");
  const transactions = vi.spyOn(db, "transaction");
  const free = vi.spyOn(CapturePlan.prototype, "free");
  expect(await savedPageLabel(db, receipt)).toBe(hostname);
  expect(read.mock.calls.flat().flat()).not.toContainEqual(
    expect.stringMatching(/^blob\//u),
  );
  expect(bytes).not.toHaveBeenCalled();
  expect(await readSavedPage(db, capture)).toEqual({
    title: null,
    text,
    url,
    selection: { start: 5, end: 8 },
  });
  expect(bytes).toHaveBeenCalledOnce();
  expect(free).toHaveBeenCalledTimes(2);
  expect(
    transactions.mock.calls.every(([, mode]) => mode !== "readwrite"),
  ).toBe(true);
});

it("returns a titled page at the byte limit with no selection", async () => {
  const full = { url: "http://example.test/", text: "a".repeat(262144) };
  const { capture, receipt } = await publish(full, { title: "Paper" });
  expect(await savedPageLabel(db, receipt)).toBe("Paper");
  expect(await readSavedPage(db, capture)).toEqual({
    ...full,
    title: "Paper",
    selection: null,
  });
});

it.each([{ url }, { ...page, file: new Blob(["attachment"]) }])(
  "declines URL and attachment captures",
  async (source) => {
    const { capture, receipt } = await publish(source);
    expect(await savedPageLabel(db, receipt)).toBeNull();
    expect(await readSavedPage(db, capture)).toBeNull();
  },
);

it.each([
  "file:///story",
  "https://alice@example.test/story",
  url + "?",
  url + "#",
  url + "?secret",
  url + "#fragment",
  url + "\n",
  "https://example.test/../story",
  "https://EXAMPLE.test/story",
  "invalid",
])("declines unsafe or noncanonical observed URL %s", async (observed_url) => {
  const { capture, receipt } = await publish(page, { observed_url });
  expect(await savedPageLabel(db, receipt)).toBeNull();
  expect(await readSavedPage(db, capture)).toBeNull();
});

it.each([
  { item: otherItem },
  { capture: "capture:" + crypto.randomUUID() },
  { payload_hash: "0".repeat(64) },
  { destination: { Local: otherLibrary } },
  { destination: { Local: library, Connected: {} } },
  { version: "v2" },
])("requires the exact popup identity %j", async (change) => {
  const { receipt } = await publish();
  expect(await savedPageLabel(db, { ...receipt, ...change })).toBeNull();
});

type Publication = Awaited<ReturnType<typeof publish>>;
const corrupt: Record<string, (saved: Publication) => void> = {
  library: () => replace([...configuration, "library"], otherLibrary),
  draft: ({ pendingKey, draft }) => replace(pendingKey, draft),
  outbox: ({ pendingKey, ack }) => replace(pendingKey, ack.slice(1)),
  receipt: ({ intakeKey, intake }) =>
    replace(intakeKey, { ...intake, receipt: new Uint8Array() }),
  item: ({ itemKey }) => replace(itemKey, otherItem),
  unbound: ({ itemKey }) => {
    db.transaction("rows", "readwrite").objectStore("rows").delete(itemKey);
  },
  queued: ({ intakeKey, intake }) =>
    replace(intakeKey, { ...intake, status: "queued" }),
  hash: ({ intakeKey, intake }) =>
    replace(intakeKey, { ...intake, hash: "a".repeat(64) }),
  manifest: ({ intakeKey, intake }) =>
    replace(intakeKey, { ...intake, begin: intake.begin.slice(1) }),
  unknown: ({ intakeKey, intake }) =>
    replace(intakeKey, { ...intake, native: true }),
  malformed: () => replace(scope, "1", "revisions"),
  missing: () => replace(scope, 0, "revisions"),
  uncommitted: ({ outbox }) => replace(outbox, 1, "revisions"),
};
it.each(Object.entries(corrupt))(
  "declines damaged %s evidence without reading bytes",
  async (_, damage) => {
    const saved = await publish();
    damage(saved);
    const bytes = vi.spyOn(Blob.prototype, "arrayBuffer");
    expect(await savedPageLabel(db, saved.receipt)).toBeNull();
    expect(await readSavedPage(db, saved.capture)).toBeNull();
    expect(bytes).not.toHaveBeenCalled();
  },
);

it.each([new Blob(), new Blob([new Uint8Array(262145)]), text])(
  "bounds the named blob before materializing it",
  async (value) => {
    const { capture, blobKey } = await publish();
    replace(blobKey, value);
    const bytes = vi.spyOn(Blob.prototype, "arrayBuffer");
    expect(await readSavedPage(db, capture)).toBeNull();
    expect(bytes).not.toHaveBeenCalled();
  },
);

it("checks the exact stored bytes even after popup eligibility succeeds", async () => {
  const { capture, receipt, blobKey } = await publish(selected);
  replace(blobKey, new Blob([text.replace("A", "B")]));
  expect(await savedPageLabel(db, receipt)).toBe(hostname);
  const free = vi.spyOn(CapturePlan.prototype, "free");
  expect(await readSavedPage(db, capture)).toBeNull();
  expect(await readSavedPassage(db, receipt)).toBeNull();
  expect(free).toHaveBeenCalledTimes(2);
});

it.each(["item", "library", "draft", "revision", "manifest"])(
  "rejects a changed %s during byte materialization",
  async (name) => {
    const saved = await publish(selected);
    const original = await new Blob([text]).arrayBuffer();
    vi.spyOn(Blob.prototype, "arrayBuffer").mockImplementationOnce(async () => {
      if (name === "revision")
        await commitRows(db, scope, { expected: 1, rows: [] });
      else corrupt[name]?.(saved);
      return original;
    });
    const result =
      name === "manifest"
        ? await readSavedPassage(db, saved.receipt)
        : await readSavedPage(db, saved.capture);
    expect(result).toBeNull();
  },
);

it("fails closed on a closed connection", async () => {
  const { capture, receipt } = await publish();
  db.close();
  expect(await savedPageLabel(db, receipt)).toBeNull();
  expect(await readSavedPage(db, capture)).toBeNull();
});

it("accepts the popup fields without an explicit version and rejects invalid identities", async () => {
  const { receipt } = await publish();
  const { capture, item, destination, payload_hash } = receipt;
  expect(
    await savedPageLabel(db, { capture, item, destination, payload_hash }),
  ).toBe(hostname);
  expect(
    await savedPageLabel(db, null as unknown as typeof receipt),
  ).toBeNull();
  expect(await readSavedPage(db, capture.toUpperCase())).toBeNull();
  replace([...configuration, "library"], null);
  expect(await readSavedPage(db, capture)).toBeNull();
});

it.each([
  { title: 7, url, selection: null },
  { title: null, url: url + "/changed", selection: null },
  { title: null, url, selection: { start: 0, end: text.length + 1 } },
  { title: null, url, selection: null, extra: true },
])(
  "rejects inconsistent details from a mismatched Wasm build",
  async (details) => {
    const { capture } = await publish();
    vi.spyOn(CapturePlan.prototype, "local_page_details").mockReturnValueOnce(
      JSON.stringify(details),
    );
    expect(await readSavedPage(db, capture)).toBeNull();
  },
);

it("rejects a publication copied into a different library", async () => {
  const { capture, receipt, intake } = await publish();
  const foreign = ["library", otherLibrary];
  replace([...configuration, "library"], otherLibrary);
  await commitRows(db, foreign, {
    expected: 0,
    rows: [
      ["capture/" + capture, intake],
      ["local-item/" + capture, receipt.item],
    ],
  });
  expect(
    await savedPageLabel(db, {
      ...receipt,
      destination: { Local: otherLibrary },
    }),
  ).toBeNull();
  expect(await readSavedPage(db, capture)).toBeNull();
});

it("requires the original receipt bytes even for an equivalent wire message", async () => {
  const { capture, receipt, ack, pendingKey } = await publish();
  replace(pendingKey, new Uint8Array([...ack, 32]));
  expect(await savedPageLabel(db, receipt)).toBeNull();
  expect(await readSavedPage(db, capture)).toBeNull();
});

it("labels copies from their own bound titles and falls back to only the hostname", async () => {
  const first = await publish(page, { title: "  First page  " });
  const second = await publish(
    { url: "https://second.test:8443/path", text },
    { title: "  " },
  );
  const bytes = vi.spyOn(Blob.prototype, "arrayBuffer");
  expect(await savedPageLabel(db, first.receipt)).toBe("First page");
  expect(await savedPageLabel(db, second.receipt)).toBe("second.test");
  expect(bytes).not.toHaveBeenCalled();
});

it("rejects a receipt replaced while the active tab is being rechecked", async () => {
  const saved = await publish(selected);
  let resume!: (value: boolean) => void;
  const gate = new Promise<boolean>((resolve) => {
    resume = resolve;
  });
  const current = vi.fn(() => gate);
  const reading = readSavedPassage(db, saved.receipt, current);
  await vi.waitFor(() => {
    expect(current).toHaveBeenCalledOnce();
  });
  replace(saved.pendingKey, new Uint8Array([...saved.ack, 32]));
  resume(true);
  expect(await reading).toBeNull();
});
