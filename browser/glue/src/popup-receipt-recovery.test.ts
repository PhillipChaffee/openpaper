import { IDBFactory, IDBDatabase as Database } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  fixture,
  library,
  desktop,
  replay,
  stagePage,
} from "./popup-test-fixture";
import type { savedPageLabel, savedPageSummary } from "./saved-page-store";

const { label, summary } = vi.hoisted(() => ({
  label: vi.fn<typeof savedPageLabel>(),
  summary: vi.fn<typeof savedPageSummary>(),
}));
vi.mock("./saved-page-store", () => ({
  savedPageLabel: label,
  savedPageSummary: summary,
}));

const capture = "capture:" + crypto.randomUUID();
const title = "א <b>Literal</b>";
const receipt = {
  version: "v1",
  capture,
  item: "item:" + crypto.randomUUID(),
  destination: { Local: library },
  payload_hash: "0".repeat(64),
};
const bytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));
const encode = (value: unknown = receipt) =>
  bytes({ version: "v1", payload: { Receipt: value } });
const expectedLink = {
  tag: "a",
  href: "./saved-page.html#" + capture,
  target: "_blank",
  rel: "noopener noreferrer",
};
const primary = "#read-saved-page";
const closed = { hidden: true, href: "" };
const success = "Saved in extension library.";

beforeEach(() => {
  stagePage.mockResolvedValue(capture);
  label.mockResolvedValue(title);
  summary.mockResolvedValue({ label: title, hasPassage: false });
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Supply acknowledgement bytes that cannot be displayed as local receipt rows.
 * @returns Damaged or unsupported frames, including otherwise valid nonlocal messages.
 */
function damagedFrames() {
  const malformedEncoding = new Uint8Array([
    ...new TextEncoder().encode('{"version":"'),
    0xff,
    ...new TextEncoder().encode('",'),
    ...encode().subarray(1),
  ]);
  const duplicateKey = new Uint8Array([
    ...new TextEncoder().encode('{"version":"v1",'),
    ...encode().subarray(1),
  ]);
  return [
    malformedEncoding,
    duplicateKey,
    new TextEncoder().encode("{"),
    bytes(null),
    bytes({ version: "v1", payload: { Capture: { Status: capture } } }),
    bytes({ version: "v2", payload: { Receipt: receipt } }),
    encode({ ...receipt, version: "v2" }),
    encode({ ...receipt, item: "item:private-invalid" }),
    encode({
      ...receipt,
      capture: "capture:00000000-0000-0000-0000-000000000000",
    }),
    encode({ ...receipt, destination: { Local: "library:invalid" } }),
    encode({
      ...receipt,
      destination: {
        Connected: {
          server: "server:11111111-1111-4111-8111-111111111111",
          account: "account:22222222-2222-4222-8222-222222222222",
          library,
        },
      },
    }),
    encode({ ...receipt, payload_hash: "wrong" }),
    encode({ ...receipt, unexpected: "private-invalid" }),
    bytes({ version: "v1", payload: { Receipt: receipt, Capture: {} } }),
  ];
}

/** Establish an existing extension library for lazy history title reads.
 * @returns Observer for the history connection's eventual closure.
 */
async function openHistoryDatabase() {
  vi.stubGlobal("indexedDB", new IDBFactory());
  await new Promise<void>((resolve) => {
    const opening = indexedDB.open("openpaper-extension");
    opening.onsuccess = () => {
      opening.result.close();
      resolve();
    };
  });
  return vi.spyOn(Database.prototype, "close");
}

it("keeps verified local links available alongside damaged acknowledgements during startup and saving", async () => {
  const close = await openHistoryDatabase();
  const view = fixture();
  const other = {
    ...receipt,
    capture: "capture:" + crypto.randomUUID(),
    item: "item:" + crypto.randomUUID(),
  };
  const damaged = damagedFrames();
  replay.mockResolvedValueOnce([encode(other), ...damaged, encode()]);
  await import("./popup");
  expect(view.retry.hidden).toBe(true);
  expect(view.page.disabled).toBe(false);
  expect(view[primary]).toMatchObject(closed);
  expect(view.receipts.entries).toMatchObject([
    { entries: [{ textContent: other.item + " · " + library }] },
    { entries: [{ textContent: receipt.item + " · " + library }] },
    { textContent: "Some saved receipts could not be read." },
  ]);
  expect(summary).not.toHaveBeenCalled();
  view["#receipt-details"].open = true;
  view["#receipt-details"].ontoggle();
  await vi.waitFor(() => {
    expect(close).toHaveBeenCalledOnce();
  });
  expect(summary).toHaveBeenCalledTimes(2);
  expect(label).not.toHaveBeenCalled();
  expect(view.receipts.entries[0]?.entries[0]).toMatchObject({
    ...expectedLink,
    href: "./saved-page.html#" + other.capture,
    textContent: title,
  });
  expect(view.receipts.entries[1]?.entries[0]).toMatchObject({
    ...expectedLink,
    textContent: title,
  });
  view["#receipt-details"].open = false;
  view["#receipt-details"].ontoggle();
  label.mockClear();

  replay.mockResolvedValueOnce([...damaged, encode()]);
  await view.page.onclick();
  expect(view.output.textContent).toBe(success);
  expect(view[primary]).toMatchObject({ ...expectedLink, hidden: false });
  expect(label).toHaveBeenCalledExactlyOnceWith(view.db, receipt);
  expect(view.receipts.entries).toHaveLength(2);

  replay.mockResolvedValueOnce([encode(other), ...damaged]);
  await view.page.onclick();
  expect(view.output.textContent).not.toContain("Saved in extension");
  expect(view[primary]).toMatchObject(closed);
  expect(label).toHaveBeenCalledOnce();

  replay.mockResolvedValueOnce([encode()]);
  await view.page.onclick();
  expect(view.receipts.entries).toHaveLength(1);
  expect(view[primary]).toMatchObject({ ...expectedLink, hidden: false });
});

it("never confirms the requested desktop capture from a receipt naming another library", async () => {
  const view = fixture();
  await import("./popup");
  view.target.value = desktop;
  replay.mockResolvedValueOnce([encode()]);
  await view.page.onclick();
  expect(view.output.textContent).toContain("has no confirmed receipt");
  expect(view.retry.hidden).toBe(false);
  expect(view[primary]).toMatchObject(closed);
  replay.mockResolvedValueOnce([
    encode({ ...receipt, destination: { Local: desktop } }),
  ]);
  await view.retry.onclick();
  expect(view.output.textContent).toBe(
    "Saved in desktop library " + desktop + ".",
  );
  expect(view.retry.hidden).toBe(true);
});

it("offers the healthy matching receipt even after a damaged duplicate", async () => {
  const view = fixture();
  await import("./popup");
  const wrongItem = { ...receipt, item: "item:" + crypto.randomUUID() };
  const wrongHash = { ...receipt, payload_hash: "f".repeat(64) };
  const unrelated = { ...receipt, capture: "capture:" + crypto.randomUUID() };
  label
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(title);
  replay.mockResolvedValueOnce([
    encode(wrongItem),
    encode(unrelated),
    encode(wrongHash),
    encode(),
    encode(wrongItem),
  ]);
  await view.page.onclick();
  expect(view[primary]).toMatchObject({ ...expectedLink, hidden: false });
  expect(label.mock.calls).toEqual([
    [view.db, wrongItem],
    [view.db, wrongHash],
    [view.db, receipt],
  ]);

  label.mockClear();
  label.mockResolvedValue(null);
  replay.mockResolvedValueOnce([encode(wrongHash), encode(wrongItem)]);
  await view.page.onclick();
  expect(view[primary]).toMatchObject(closed);
  expect(label.mock.calls).toEqual([
    [view.db, wrongHash],
    [view.db, wrongItem],
  ]);
});
