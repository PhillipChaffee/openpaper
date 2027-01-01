import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readerExample, readerPopupFixture } from "./reader-popup-test-fixture";
import { CaptureConsentError, type CapturePermission } from "./capture-consent";
import { openLibrary } from "./client";
import {
  readerSetting,
  setReaderLink,
  inspectReader,
  deliverToReader,
  type ReaderLink,
} from "./extension-reader-link";
import {
  readPendingCheckpoint,
  sendLinkedCapture,
  stageConnectedCapture,
  discardConnectedCapture,
  type ConnectedPendingCapture,
} from "./connected-capture";

const { request, getAll } = vi.hoisted(() => ({
  request: vi.fn<(permission: CapturePermission) => Promise<boolean>>(),
  getAll: vi.fn<() => Promise<CapturePermission>>(),
}));
vi.mock("./client", () => ({
  openLibrary: vi.fn(),
  api: { permissions: { request, getAll } },
}));
vi.mock("./extension-reader-link", () => ({
  readerSetting: vi.fn(),
  setReaderLink: vi.fn(),
  inspectReader: vi.fn(),
  readerInvitationMatches: () => Promise.resolve(true),
  deliverToReader: vi.fn(),
}));
vi.mock("./connected-capture", () => ({
  readPendingCheckpoint: vi.fn(),
  sendLinkedCapture: vi.fn(),
  stageConnectedCapture: vi.fn(),
  discardConnectedCapture: vi.fn(),
}));

const { link, page, draft } = readerExample;
const collect = vi.fn((tab: number) => {
  expect(tab).toBe(link.tabId);
  return Promise.resolve(page);
});
const close = vi.fn();
const db = { close } as unknown as IDBDatabase;
const retry = "Retry send";
const saved = "Saved to your reader.";
const changed = "changed";
let pending: ConnectedPendingCapture | undefined;
let destination: ReaderLink | undefined;
let generation: number;

/** Mount a popup with the shared source fixture.
 * @returns Controls bound to the current profile mocks.
 */
function fixture() {
  return readerPopupFixture(collect);
}

beforeEach(() => {
  vi.resetAllMocks();
  pending = undefined;
  generation = 1;
  destination = link;
  vi.stubGlobal("navigator", {
    locks: {
      request: (name: string, work: () => Promise<void>) => {
        expect(name).toBe("openpaper-linked-reader");
        return work();
      },
    },
  });
  vi.mocked(openLibrary).mockResolvedValue({ db, library: "example" });
  vi.mocked(readerSetting).mockImplementation(() =>
    Promise.resolve({ generation, link: destination }),
  );
  vi.mocked(setReaderLink).mockImplementation((_db, expected, value) => {
    expect(expected).toBe(generation);
    generation++;
    destination = value ?? undefined;
    return Promise.resolve();
  });
  vi.mocked(inspectReader).mockResolvedValue(link);
  vi.mocked(readPendingCheckpoint).mockImplementation(() =>
    Promise.resolve({ generation: 0, pending }),
  );
  vi.mocked(stageConnectedCapture).mockImplementation((_db, view) => {
    view.check();
    pending = draft;
    return Promise.resolve(pending);
  });
  vi.mocked(sendLinkedCapture).mockImplementation(
    async (_db, selected, action) => {
      expect(selected).toMatchObject({
        identity: link.identity,
        linkedOrigin: link.origin,
      });
      expect(action.id).toBe(draft.id);
      await action.deliver("frozen");
      pending = undefined;
      return "item:1";
    },
  );
  vi.mocked(discardConnectedCapture).mockImplementation(() => {
    pending = undefined;
    return Promise.resolve();
  });
});
afterEach(() => vi.unstubAllGlobals());

it("requires confirmation of the displayed destination and allows cancellation and unlinking", async () => {
  destination = undefined;
  const ui = fixture();
  await ui.mount();
  expect(ui.send.hidden).toBe(true);
  await ui.connect.onclick();
  expect(ui.target.textContent).toContain(link.origin);
  expect(ui.connect.textContent).toBe("Confirm link");
  expect(setReaderLink).not.toHaveBeenCalled();
  await ui.disconnect.onclick();
  expect(setReaderLink).not.toHaveBeenCalled();
  await ui.connect.onclick();
  await ui.connect.onclick();
  expect(destination).toEqual(link);
  expect(ui.send.hidden).toBe(false);
  await ui.disconnect.onclick();
  expect(destination).toBeUndefined();
  expect(ui.message.textContent).toBe("Reader disconnected.");
  expect(close).toHaveBeenCalledTimes(6);
  await ui.send.onclick();
  expect(ui.message.textContent).toContain(changed);
});

it("rejects a changed document at confirmation and a stale destination before capture", async () => {
  const ui = fixture();
  await ui.mount();
  for (const next of [
    { tabId: 9 },
    { documentId: "new" },
    { origin: "https://other.example" },
    { marker: "replacement" },
  ]) {
    await ui.connect.onclick();
    vi.mocked(inspectReader).mockResolvedValueOnce({ ...link, ...next });
    await ui.connect.onclick();
    expect(ui.message.textContent).toContain(changed);
  }
  generation++;
  await ui.send.onclick();
  expect(collect).not.toHaveBeenCalled();
  pending = draft;
  await ui.send.onclick();
  expect(sendLinkedCapture).not.toHaveBeenCalled();
  expect(ui.send.textContent).toBe(retry);
  expect(setReaderLink).not.toHaveBeenCalled();
});

it("stages once, preserves a failed send across a reopen and retries without reading another page", async () => {
  const first = fixture();
  await first.mount();
  vi.mocked(deliverToReader).mockRejectedValueOnce(Error());
  const attempt = first.send.onclick();
  await first.send.onclick();
  await attempt;
  expect(first.message.textContent).toContain("Save not confirmed");
  expect(first.target.textContent).toContain(page.title);
  expect(stageConnectedCapture).toHaveBeenCalledExactlyOnceWith(
    db,
    expect.anything(),
    {
      title: page.title,
      text: page.text,
      url: page.url,
    },
  );
  const next = fixture();
  await next.mount();
  expect(next.stop.hidden).toBe(false);
  expect(next.disconnect.hidden).toBe(true);
  expect(collect).toHaveBeenCalledOnce();
  await next.send.onclick();
  expect(collect).toHaveBeenCalledOnce();
  expect(next.message.textContent).toBe(saved);
  expect(deliverToReader).toHaveBeenCalledTimes(2);
  expect(deliverToReader).toHaveBeenLastCalledWith(link, "frozen");
  expect(next.stop.hidden).toBe(true);
});

it("announces a send outcome only after the pending article has been reread", async () => {
  const ui = fixture();
  await ui.mount();
  vi.mocked(deliverToReader).mockRejectedValueOnce(Error());
  const observed: string[] = [];
  vi.mocked(readPendingCheckpoint).mockImplementation(() => {
    observed.push(ui.message.textContent);
    return Promise.resolve({ generation: 0, pending });
  });
  await ui.send.onclick();
  expect(ui.message.textContent).toContain("Save not confirmed");
  expect(ui.send.textContent).toBe(retry);
  await ui.send.onclick();
  expect(ui.message.textContent).toBe(saved);
  expect(ui.send.textContent).toBe("Send page text to reader");
  expect(new Set(observed)).toEqual(new Set(["Sending…"]));
});

it("keeps a pending article in its original library until an explicit removal", async () => {
  pending = draft;
  const ui = fixture();
  await ui.mount();
  const other = { ...link, identity: { ...link.identity, account: "other" } };
  vi.mocked(inspectReader).mockResolvedValue(other);
  await ui.connect.onclick();
  await ui.connect.onclick();
  expect(ui.message.textContent).toContain("before switching libraries");
  await ui.disconnect.onclick();
  expect(ui.message.textContent).toContain("before switching libraries");
  expect(setReaderLink).not.toHaveBeenCalled();
  vi.mocked(inspectReader).mockResolvedValue(link);
  await ui.connect.onclick();
  await ui.connect.onclick();
  expect(setReaderLink).toHaveBeenCalledOnce();
  ui.stop.open = true;
  await ui.remove.onclick();
  expect(discardConnectedCapture).toHaveBeenCalledExactlyOnceWith(
    db,
    expect.anything(),
    draft.id,
  );
  expect(ui.message.textContent).toBe("Pending copy removed.");
  await ui.remove.onclick();
  expect(ui.message.textContent).toContain(changed);
  expect(sendLinkedCapture).not.toHaveBeenCalled();
});

it("uses the source hostname when the article has no title and fences a closed popup", async () => {
  const ui = fixture();
  await ui.mount();
  collect.mockResolvedValueOnce({ ...page, title: "" });
  await ui.send.onclick();
  expect(stageConnectedCapture).toHaveBeenCalledWith(
    db,
    expect.anything(),
    expect.objectContaining({ title: "article.example" }),
  );
  expect(ui.message.textContent).toBe(saved);
  ui.panel.isConnected = false;
  await ui.send.onclick();
  expect(ui.message.textContent).toContain("popup closed");
  expect(sendLinkedCapture).toHaveBeenCalledOnce();
});

it("disables stale actions if the queue cannot be reread after sending", async () => {
  const ui = fixture();
  await ui.mount();
  vi.mocked(readPendingCheckpoint)
    .mockResolvedValueOnce({ generation: 0, pending: undefined })
    .mockRejectedValueOnce(Error("Could not refresh the outbox."));
  await ui.send.onclick();
  expect(ui.message.textContent).toContain("refresh the outbox");
  expect(ui.send.disabled).toBe(true);
  expect(ui.connect.disabled).toBe(true);
  expect(close).toHaveBeenCalledTimes(2);
});

it("leaves the linked controls unavailable if their profile cannot be read", async () => {
  vi.mocked(readerSetting).mockRejectedValueOnce(null);
  const ui = fixture();
  await ui.mount();
  expect(ui.message.textContent).toContain("Could not open");
  expect(ui.connect.disabled).toBe(true);
  expect(close).toHaveBeenCalledOnce();
});

it("asks for Firefox opt-in only on Send or Retry, retaining just an already frozen draft", async () => {
  vi.stubGlobal("location", { protocol: "moz-extension:" });
  const ui = fixture();
  await ui.mount();
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValueOnce(false);
  const denial = ui.send.onclick();
  expect(request).toHaveBeenCalledExactlyOnceWith({
    data_collection: ["browsingActivity", "websiteContent"],
  });
  await denial;
  expect(ui.message.textContent).toContain("Firefox data sharing permission");
  expect(collect).not.toHaveBeenCalled();
  expect(stageConnectedCapture).not.toHaveBeenCalled();
  expect(sendLinkedCapture).not.toHaveBeenCalled();
  pending = draft;
  generation++;
  const reopened = fixture();
  await reopened.mount();
  request.mockResolvedValueOnce(false);
  await reopened.send.onclick();
  expect(reopened.send.textContent).toBe(retry);
  expect(pending).toEqual(draft);
  expect(collect).not.toHaveBeenCalled();
  request.mockResolvedValue(true);
  getAll.mockResolvedValue({
    data_collection: ["browsingActivity", "websiteContent"],
  });
  vi.mocked(deliverToReader).mockRejectedValueOnce(
    new CaptureConsentError("Firefox grant revoked"),
  );
  await reopened.send.onclick();
  expect(reopened.message.textContent).toContain("Firefox grant revoked");
  expect(pending).toEqual(draft);
  await reopened.send.onclick();
  expect(reopened.message.textContent).toBe(saved);
  expect(pending).toBeUndefined();
  expect(collect).not.toHaveBeenCalled();
});
