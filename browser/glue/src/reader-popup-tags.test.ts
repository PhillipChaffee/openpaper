import { expect, it, vi } from "vitest";
import {
  collect,
  db,
  firefox,
  getAll,
  link,
  permission,
  request,
} from "./reader-popup-folder-test-setup";
import { readerPopupFixture } from "./reader-popup-test-fixture";
import { first, last, taggedReceipt } from "./linked-tagged-test-fixture";
import { linked, source } from "./linked-archive-test-fixture";
import {
  readerTagPage,
  deliverToReader,
  readerInvitationMatches,
} from "./extension-reader-link";
import { readPendingCapture } from "./connected-capture";

const name = "<b>فقرة 🧪</b>" + "ø".repeat(40);
const pageOne = { id: last, title: name + " · Tag 1" };
const pageTwo = { id: first, title: name + " · Tag 17" };
const saved = "Saved with tags.";
const retry = "Retry tagged save";
const lookup = vi.mocked(readerTagPage);

/** Open the first synthetic page from a fresh, linked popup.
 * @returns Live chooser ready for toggling.
 */
async function open() {
  lookup.mockImplementation((_link, offset) =>
    Promise.resolve({ choices: [offset ? pageTwo : pageOne], more: !offset }),
  );
  const ui = readerPopupFixture(collect);
  await ui.mount();
  expect(lookup).not.toHaveBeenCalled();
  await ui.tags.choose.onclick();
  return ui;
}

it("preserves explicit choices across pages and submits tagged Inbox IDs in one consent gesture", async () => {
  vi.stubGlobal("location", firefox);
  const ui = await open();
  const t = ui.tags;
  expect(t.save.disabled).toBe(true);
  expect(t.row().title.textContent).toBe(pageOne.title);
  expect(t.row().input.value).toBe(last);
  expect([ui.choose, ui.send, ui.archive].every((b) => b.hidden)).toBe(true);
  t.toggle();
  await t.next.onclick();
  expect(t.row().title.textContent).toBe(pageTwo.title);
  t.toggle();
  expect(t.count.textContent).toMatch(/2 selected/u);
  await t.previous.onclick();
  expect(t.row().input.checked).toBe(true);
  t.toggle();
  expect(t.count.textContent).toMatch(/1 selected/u);
  t.toggle();
  expect(request).not.toHaveBeenCalled();
  expect(collect).not.toHaveBeenCalled();
  lookup.mockClear();
  request.mockResolvedValue(true);
  getAll.mockResolvedValue(permission);
  vi.mocked(deliverToReader).mockImplementation((_link, body) =>
    taggedReceipt(body),
  );
  const saving = t.save.onclick();
  expect(request).toHaveBeenCalledExactlyOnceWith(permission);
  await saving;
  expect(
    lookup.mock.calls.map(([reader, offset]) => ({ reader, offset })),
  ).toEqual(
    expect.arrayContaining([
      { reader: link, offset: 0 },
      { reader: link, offset: 16 },
    ]),
  );
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(collect).toHaveBeenCalledOnce();
  const body = vi.mocked(deliverToReader).mock.calls[0]?.[1] ?? "";
  expect(JSON.parse(body)).toMatchObject({
    filing: "inbox",
    tags: [first, last],
  });
  expect(body).not.toContain(name);
  expect(ui.message.textContent).toBe(saved);
  expect(await readPendingCapture(db, linked)).toBeUndefined();
  expect(ui.focused()).toBe(t.choose);
});

it("starts empty after cancellation and returns focus on denial and an empty reader", async () => {
  vi.stubGlobal("location", firefox);
  const ui = await open();
  const t = ui.tags;
  t.toggle();
  await t.cancel.onclick();
  expect(ui.focused()).toBe(t.choose);
  await t.choose.onclick();
  expect(t.save.disabled).toBe(true);
  expect(t.row().input.checked).toBe(false);
  t.toggle();
  request.mockResolvedValue(false);
  await t.save.onclick();
  expect(ui.focused()).toBe(t.save);
  expect(ui.message.textContent).toContain("Firefox");
  await t.cancel.onclick();
  lookup.mockResolvedValue({ choices: [], more: false });
  await t.choose.onclick();
  expect(t.count.textContent).toContain("Download articles");
  expect(ui.focused()).toBe(t.cancel);
  expect(collect).not.toHaveBeenCalled();
});

it.each(["retry", "remove"])(
  "discloses the frozen tags after reopening and supports explicit %s",
  async (action) => {
    const ui = await open();
    ui.tags.toggle();
    await ui.tags.next.onclick();
    ui.tags.toggle();
    vi.mocked(deliverToReader).mockRejectedValueOnce(Error("interrupted"));
    await ui.tags.save.onclick();
    expect(ui.message.textContent).toMatch(/tagged inbox save pending/i);
    expect(ui.message.textContent).toContain(
      "older reader or server may need an update",
    );
    const draft = await readPendingCapture(db, linked);
    expect(draft?.tagTitles).toEqual([pageTwo.title, pageOne.title]);
    const next = readerPopupFixture(collect);
    await next.mount();
    expect(next.tags.pending.hidden).toBe(false);
    expect(next.tags.pending.open).toBe(false);
    expect(next.tags.names.children.map((n) => n.textContent)).toEqual(
      draft?.tagTitles,
    );
    expect(next.send.textContent).toBe(retry);
    expect(next.target.textContent).toContain(source.title);
    expect(next.tags.choose.hidden).toBe(true);
    lookup.mockClear();
    vi.mocked(readerInvitationMatches).mockResolvedValue(false);
    vi.mocked(deliverToReader).mockImplementation((_link, body) =>
      taggedReceipt(body),
    );
    next.stop.open = action === "remove";
    await (action === "retry" ? next.send : next.remove).onclick();
    const calls = vi.mocked(deliverToReader).mock.calls;
    expect(calls.slice(1)).toEqual(action === "retry" ? [calls[0]] : []);
    expect(next.message.textContent).toBe(
      action === "retry"
        ? "Original tagged save confirmed."
        : "Pending copy removed.",
    );
    expect(next.focused()).toBe(next.send);
    expect(next.tags.pending.hidden).toBe(true);
    expect(lookup).not.toHaveBeenCalled();
    expect(collect).toHaveBeenCalledOnce();
  },
);

it("rereads each selected page once and rejects a change on a previously visited page", async () => {
  const ui = await open();
  ui.tags.toggle();
  await ui.tags.next.onclick();
  ui.tags.toggle();
  lookup.mockClear().mockImplementation((_link, offset) =>
    Promise.resolve({
      choices: [offset ? pageTwo : { ...pageOne, title: "Other · Tag 1" }],
      more: !offset,
    }),
  );
  await ui.tags.save.onclick();
  expect(ui.message.textContent).toContain("changed");
  expect(collect).not.toHaveBeenCalled();
  expect(deliverToReader).not.toHaveBeenCalled();
});

it("rechecks two choices on the same page in a single lookup", async () => {
  const ui = await open();
  await ui.tags.cancel.onclick();
  lookup.mockResolvedValue({
    choices: [pageOne, { ...pageTwo, title: name + " · Tag 2" }],
    more: false,
  });
  await ui.tags.choose.onclick();
  ui.tags.toggle(0);
  ui.tags.toggle(1);
  lookup.mockClear();
  vi.mocked(deliverToReader).mockImplementation((_link, body) =>
    taggedReceipt(body),
  );
  await ui.tags.save.onclick();
  expect(lookup).toHaveBeenCalledExactlyOnceWith(link, 0);
  expect(ui.message.textContent).toBe(saved);
});

it("saves two fresh tagged articles in the same popup, resetting choices between saves", async () => {
  const ui = await open();
  const delivery = vi.mocked(deliverToReader);
  delivery.mockImplementationOnce((_link, body) => taggedReceipt(body, [last]));
  ui.tags.toggle();
  await ui.tags.save.onclick();
  expect(ui.message.textContent).toBe(saved);
  await ui.tags.choose.onclick();
  expect(ui.tags.row().input.checked).toBe(false);
  expect(ui.tags.save.disabled).toBe(true);
  await ui.tags.next.onclick();
  ui.tags.toggle();
  collect.mockResolvedValueOnce({
    ...source,
    title: "Another article",
    selections: [],
  });
  delivery.mockImplementationOnce((_link, body) =>
    taggedReceipt(body, [first]),
  );
  await ui.tags.save.onclick();
  expect(ui.message.textContent).toBe(saved);
  expect(collect).toHaveBeenCalledTimes(2);
  expect(
    delivery.mock.calls.map(([, body]): unknown => JSON.parse(body)),
  ).toMatchObject([
    { filing: "inbox", tags: [last] },
    { filing: "inbox", tags: [first] },
  ]);
  expect(await readPendingCapture(db, linked)).toBeUndefined();
});
