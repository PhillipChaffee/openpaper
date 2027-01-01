import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import { commitRows, openStore, readCheckpoint } from "./storage";
import { readerExample, readerPopupFixture } from "./reader-popup-test-fixture";
import {
  identity,
  linked,
  responses,
  source,
  scope,
} from "./linked-archive-test-fixture";
import { readPendingCapture, stageConnectedCapture } from "./connected-capture";
import {
  readerInvitationMatches,
  inspectReader,
  readerSetting,
  deliverToReader,
} from "./extension-reader-link";
import { openLibrary } from "./client";
import type { CapturePermission } from "./capture-consent";

const { request, getAll } = vi.hoisted(() => ({
  request: vi.fn<(permission: CapturePermission) => Promise<boolean>>(),
  getAll: vi.fn<() => Promise<CapturePermission>>(),
}));
vi.mock("./client", () => ({
  api: { permissions: { request, getAll } },
  openLibrary: vi.fn(),
}));
vi.mock("./extension-reader-link", () => ({
  readerInvitationMatches: vi.fn(),
  inspectReader: vi.fn(),
  readerSetting: vi.fn(),
  deliverToReader: vi.fn(),
  setReaderLink: vi.fn(),
}));

await initializeStore({ module_or_path: browserStoreBinary() });
const link = { ...readerExample.link, identity };
const other = {
  ...link,
  identity: { ...identity, library: "library:other-destination" },
};
const collect = vi.fn((tab: number) => {
  expect(tab).toBe(link.tabId);
  return Promise.resolve({ ...source, selections: [] });
});
const firefox = { protocol: "moz-extension:" };
const permission = { data_collection: ["browsingActivity", "websiteContent"] };
const saved = "Saved to Archive.";
const retryArchive = "Retry archive";
let db: IDBDatabase;

beforeEach(async () => {
  vi.resetAllMocks();
  db = await openStore(crypto.randomUUID(), () => {});
  vi.mocked(openLibrary).mockImplementation(async () => ({
    db: await openStore(db.name, () => {}),
    library: "local",
  }));
  vi.mocked(readerSetting).mockResolvedValue({ generation: 1, link });
  vi.mocked(inspectReader).mockResolvedValue(other);
  vi.mocked(readerInvitationMatches).mockResolvedValue(true);
  vi.stubGlobal("navigator", {
    locks: { request: (_: string, work: () => Promise<void>) => work() },
  });
});
afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
});

it("shows the selected library separately and ignores hidden actions while reviewing another library", async () => {
  const ui = readerPopupFixture(collect);
  await ui.mount();
  expect(ui.archive.hidden).toBe(false);
  const previousArchive = ui.archive.onclick;
  expect(ui.code.textContent).toBe("Library 121212");
  expect(ui.identifier.textContent).toContain(identity.library);
  await ui.connect.onclick();
  expect(ui.target.textContent).toBe(other.origin + " · " + identity.account);
  expect(ui.code.textContent).toBe("Library nation");
  expect(ui.identifier.textContent).toContain(other.identity.library);
  expect(ui.send.hidden).toBe(true);
  expect(ui.archive.hidden).toBe(true);
  vi.stubGlobal("location", firefox);
  await ui.archive.onclick();
  await ui.send.onclick();
  expect(request).not.toHaveBeenCalled();
  expect(collect).not.toHaveBeenCalled();
  expect(ui.connect.textContent).toBe("Confirm link");
  await ui.disconnect.onclick();
  expect(ui.archive.hidden).toBe(false);
  await previousArchive();
  expect(request).not.toHaveBeenCalled();
  expect(collect).not.toHaveBeenCalled();
});

it("asks for sharing on the Archive gesture before staging and guards both choices while waiting", async () => {
  vi.stubGlobal("location", firefox);
  const ui = readerPopupFixture(collect);
  await ui.mount();
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValueOnce(false);
  const denial = ui.archive.onclick();
  expect(request).toHaveBeenCalledExactlyOnceWith(permission);
  expect(
    [ui.send, ui.archive, ui.connect, ui.remove, ui.disconnect].every(
      (b) => b.disabled,
    ),
  ).toBe(true);
  await ui.send.onclick();
  await denial;
  expect(ui.message.textContent).toContain("Firefox data sharing permission");
  expect(ui.message.textContent).toContain("same action");
  expect(collect).not.toHaveBeenCalled();
  expect(await readPendingCapture(db, linked)).toBeUndefined();
});

it("acknowledges a fresh Archive save after its verified receipt", async () => {
  const ui = readerPopupFixture(collect);
  await ui.mount();
  vi.mocked(deliverToReader).mockImplementationOnce(
    async (_link, body) => (await responses(body)).archive,
  );
  await ui.archive.onclick();
  expect(ui.message.textContent).toBe(saved);
  expect(await readPendingCapture(db, linked)).toBeUndefined();
});

it("retains Archive on an ordinary acknowledgement and replays the frozen archive only on explicit retry", async () => {
  const first = readerPopupFixture(collect);
  await first.mount();
  vi.mocked(deliverToReader).mockImplementationOnce(
    async (_link, body) => (await responses(body)).plain,
  );
  await first.archive.onclick();
  expect(first.message.textContent).toBe(
    "Archive save pending. Keep the same reader open or link it again, then retry. An older reader may need an update.",
  );
  expect(first.message.textContent).not.toContain(saved);
  const next = readerPopupFixture(collect);
  await next.mount();
  expect(next.target.textContent).toContain(source.title);
  expect(next.target.textContent).toContain("Archive");
  expect(next.send.textContent).toBe(retryArchive);
  expect(next.archive.hidden).toBe(true);
  expect(next.stop.hidden).toBe(false);
  await next.archive.onclick();
  expect(deliverToReader).toHaveBeenCalledTimes(1);
  vi.stubGlobal("location", firefox);
  request.mockResolvedValueOnce(false);
  await next.send.onclick();
  expect(await readPendingCapture(db, linked)).toMatchObject({
    title: source.title,
    filing: "archive",
  });
  request.mockResolvedValueOnce(true);
  getAll.mockResolvedValueOnce(permission);
  vi.mocked(deliverToReader).mockImplementationOnce(
    async (_link, body) => (await responses(body)).archive,
  );
  await next.send.onclick();
  expect(next.message.textContent).toBe("Original Archive save confirmed.");
  expect(await readPendingCapture(db, linked)).toBeUndefined();
  expect(collect).toHaveBeenCalledOnce();
  const calls = vi.mocked(deliverToReader).mock.calls;
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual(calls[0]);
  expect(next.archive.hidden).toBe(false);
});

it("preserves old untagged drafts and removes only the Archive explicitly reviewed", async () => {
  await stageConnectedCapture(db, linked, source);
  const ui = readerPopupFixture(collect);
  await ui.mount();
  expect(ui.archive.hidden).toBe(true);
  expect(ui.send.textContent).toBe("Retry send");
  await ui.archive.onclick();
  expect(await readPendingCapture(db, linked)).not.toHaveProperty("filing");
  ui.stop.open = true;
  await ui.remove.onclick();
  await stageConnectedCapture(db, linked, source, "archive");
  const next = readerPopupFixture(collect);
  await next.mount();
  await next.remove.onclick();
  expect(await readPendingCapture(db, linked)).toMatchObject({
    filing: "archive",
  });
  next.stop.open = true;
  await next.remove.onclick();
  expect(await readPendingCapture(db, linked)).toBeUndefined();
  expect(collect).not.toHaveBeenCalled();
  expect(deliverToReader).not.toHaveBeenCalled();
});

it("rejects a stale Archive choice after another popup stages an ordinary send", async () => {
  const ui = readerPopupFixture(collect);
  await ui.mount();
  const ordinary = await stageConnectedCapture(db, linked, source);
  await ui.archive.onclick();
  expect(ui.message.textContent).toContain("changed");
  expect(ui.send.textContent).toBe("Retry send");
  expect(await readPendingCapture(db, linked)).toEqual(ordinary);
  expect(collect).not.toHaveBeenCalled();
  expect(deliverToReader).not.toHaveBeenCalled();
});

it.each(["send", "remove"] as const)(
  "rejects %s after the same draft ID changes filing under the lock",
  async (action) => {
    const draft = await stageConnectedCapture(db, linked, source);
    const ui = readerPopupFixture(collect);
    await ui.mount();
    ui.stop.open = true;
    const { generation, values } = await readCheckpoint(db, scope, ["pending"]);
    await commitRows(db, scope, {
      expected: generation,
      rows: [["pending", { filing: "archive", snapshot: values[0] }]],
    });
    await ui[action].onclick();
    expect(ui.message.textContent).toContain("changed");
    expect(ui.send.textContent).toBe(retryArchive);
    expect(await readPendingCapture(db, linked)).toEqual({
      ...draft,
      filing: "archive",
    });
    expect(deliverToReader).not.toHaveBeenCalled();
  },
);

it("keeps Archive unavailable before linking a signed-in reader", async () => {
  vi.mocked(readerSetting).mockResolvedValue({
    generation: 1,
    link: undefined,
  });
  vi.stubGlobal("location", firefox);
  const ui = readerPopupFixture(collect);
  await ui.mount();
  expect(ui.archive.hidden).toBe(true);
  await ui.archive.onclick();
  expect(request).not.toHaveBeenCalled();
  expect(collect).not.toHaveBeenCalled();
});

it("offers fresh Archive only for the live invitation while keeping ordinary send available", async () => {
  vi.mocked(readerInvitationMatches).mockResolvedValue(false);
  const ui = readerPopupFixture(collect);
  await ui.mount();
  expect(readerInvitationMatches).toHaveBeenCalledExactlyOnceWith(link);
  expect(ui.archive.hidden).toBe(true);
  expect(ui.send.hidden).toBe(false);
  expect(ui.connect.disabled).toBe(false);
  expect(collect).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  expect(deliverToReader).not.toHaveBeenCalled();
  await stageConnectedCapture(db, linked, source, "archive");
  const pending = readerPopupFixture(collect);
  await pending.mount();
  expect(pending.send.textContent).toBe(retryArchive);
  expect(pending.stop.hidden).toBe(false);
});

it("rechecks a fresh Archive on click before reading the active article", async () => {
  const ui = readerPopupFixture(collect);
  await ui.mount();
  expect(ui.archive.hidden).toBe(false);
  vi.mocked(readerInvitationMatches).mockResolvedValue(false);
  await ui.archive.onclick();
  expect(collect).not.toHaveBeenCalled();
  expect(await readPendingCapture(db, linked)).toBeUndefined();
  expect(ui.archive.hidden).toBe(true);
  expect(ui.send.hidden).toBe(false);
  expect(ui.message.textContent).toMatch(/reader/i);
});

it("recovers a competing draft before reenabling controls on Firefox denial", async () => {
  vi.stubGlobal("location", firefox);
  const ui = readerPopupFixture(collect);
  await ui.mount();
  request.mockImplementationOnce(async () => {
    await stageConnectedCapture(db, linked, source, "archive");
    return false;
  });
  await ui.archive.onclick();
  expect(ui.message.textContent).toContain("Firefox data sharing permission");
  expect(ui.archive.hidden).toBe(true);
  expect(ui.send.textContent).toBe(retryArchive);
  expect(ui.target.textContent).toContain(source.title);
  expect(ui.stop.hidden).toBe(false);
  expect(collect).not.toHaveBeenCalled();
  expect(deliverToReader).not.toHaveBeenCalled();
});
