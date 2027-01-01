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
import { first, stage, tagTitles } from "./linked-tagged-test-fixture";
import { linked, source } from "./linked-archive-test-fixture";
import {
  readerTagPage,
  deliverToReader,
  readerSetting,
  readerInvitationMatches,
} from "./extension-reader-link";
import * as captures from "./connected-capture";

const choice = { id: first, title: "Research · Tag 1" };
const page = { choices: [choice], more: true };
const lookup = vi.mocked(readerTagPage);
const detached = "detached popup";
const stopped = "reader stopped";
const firstButton = "#reader-tag-save";

/** Pick a synthetic ID without requesting source access.
 * @returns Controls awaiting a final confirmation.
 */
async function chosen() {
  lookup.mockResolvedValue(page);
  const ui = readerPopupFixture(collect);
  await ui.mount();
  await ui.tags.choose.onclick();
  ui.tags.toggle();
  return ui;
}

/** Stage and clear a different operation while retaining the empty-queue appearance. */
async function advanceQueue() {
  const draft = await captures.stageConnectedCapture(db, linked, source);
  await captures.discardConnectedCapture(db, linked, draft.id);
}

/** Alter the displayed DOM during a synthetic confirmation lookup.
 * @param ui - Mounted popup with a single checked tag.
 * @param scenario - Change injected by this test case.
 */
function changeDisplay(
  ui: Awaited<ReturnType<typeof chosen>>,
  scenario: string,
) {
  const t = ui.tags;
  if (scenario === "replaced container") ui.controls.set("#reader-tags", {});
  if (scenario === "replaced input")
    t.list.children[0]?.replaceChildren(t.row().title);
  if (scenario === "altered text") t.row().title.textContent = "Different";
  if (scenario === "checkbox unchecked") t.toggle();
  if (scenario === "replaced save button") ui.controls.set(firstButton, {});
  if (scenario === detached) ui.panel.isConnected = false;
  if (scenario === "changed destination text")
    ui.target.textContent = "Other account";
  if (scenario === "replaced target") ui.controls.set("#reader-target", {});
  if (scenario === "count changed") t.count.textContent = "0 selected.";
  if (scenario === "tag ID") t.row().input.value = "different";
}

it.each([
  "label renamed",
  "removed",
  "replaced container",
  "replaced input",
  "altered text",
  "checkbox unchecked",
  "replaced save button",
  detached,
  "tag ID",
  "changed destination text",
  "replaced target",
  "count changed",
  "wrong tab",
  "changed nonce",
  stopped,
  "queue cycled",
])(
  "stops before reading the source on %s during tag confirmation",
  async (scenario) => {
    const ui = await chosen();
    const t = ui.tags;
    lookup.mockImplementationOnce(async () => {
      if (scenario === "label renamed")
        return { ...page, choices: [{ ...choice, title: "Renamed · Tag 1" }] };
      if (scenario === "removed") return { ...page, choices: [] };
      changeDisplay(ui, scenario);
      if (scenario === "wrong tab")
        vi.mocked(readerSetting).mockResolvedValue({
          generation: 1,
          link: { ...link, tabId: 9 },
        });
      if (scenario === "changed nonce")
        vi.mocked(readerSetting).mockResolvedValue({
          generation: 1,
          link: { ...link, nonce: "changed" },
        });
      if (scenario === stopped)
        vi.mocked(readerInvitationMatches).mockResolvedValue(false);
      if (scenario === "queue cycled") await advanceQueue();
      return page;
    });
    await t.save.onclick();
    expect(t.picker.hidden).toBe(true);
    expect(collect).not.toHaveBeenCalled();
    expect(deliverToReader).not.toHaveBeenCalled();
    expect(ui.focused()).toBe(
      scenario === stopped
        ? ui.send
        : scenario === detached
          ? ui.message
          : t.choose,
    );
  },
);

it.each(["open", "next", "previous"] as const)(
  "closes the tag picker on a queue change during %s",
  async (action) => {
    const ui = readerPopupFixture(collect);
    await ui.mount();
    lookup.mockResolvedValue(page);
    if (action !== "open") await ui.tags.choose.onclick();
    if (action === "previous") {
      lookup.mockResolvedValueOnce({ choices: [], more: false });
      await ui.tags.next.onclick();
    }
    lookup.mockImplementationOnce(async () => {
      await advanceQueue();
      return page;
    });
    await ui.tags[action === "open" ? "choose" : action].onclick();
    expect(ui.tags.picker.hidden).toBe(true);
    expect(ui.message.textContent).toContain("changed");
    expect(ui.focused()).toBe(ui.tags.choose);
    expect(collect).not.toHaveBeenCalled();
  },
);

it("rejects revocation during the tagged selection lookup before source access", async () => {
  const ui = await chosen();
  vi.stubGlobal("location", firefox);
  request.mockResolvedValue(true);
  getAll.mockResolvedValueOnce(permission).mockResolvedValue({});
  await ui.tags.save.onclick();
  expect(ui.message.textContent).toContain("Firefox");
  expect(collect).not.toHaveBeenCalled();
  expect(deliverToReader).not.toHaveBeenCalled();
});

it("blocks collection and staging when Firefox sharing stops in the final reader invitation check", async () => {
  const ui = await chosen();
  vi.stubGlobal("location", firefox);
  request.mockResolvedValue(true);
  getAll.mockResolvedValue(permission);
  vi.mocked(readerInvitationMatches)
    .mockResolvedValueOnce(true)
    .mockImplementationOnce(() => {
      getAll.mockResolvedValue({});
      return Promise.resolve(true);
    });
  const starting = await captures.readPendingCheckpoint(db, linked);
  const stageCapture = vi.spyOn(captures, "stageConnectedCapture");
  await ui.tags.save.onclick();
  expect(ui.message.textContent).toContain("Firefox");
  expect(stageCapture).not.toHaveBeenCalled();
  expect(collect).not.toHaveBeenCalled();
  expect(deliverToReader).not.toHaveBeenCalled();
  expect(await captures.readPendingCheckpoint(db, linked)).toEqual(starting);
});

it("rejects a checkbox change while the final Firefox grant query completes", async () => {
  const ui = await chosen();
  vi.stubGlobal("location", firefox);
  request.mockResolvedValue(true);
  getAll
    .mockResolvedValueOnce(permission)
    .mockResolvedValueOnce(permission)
    .mockImplementationOnce(() => {
      ui.tags.row().input.checked = false;
      return Promise.resolve(permission);
    });
  await ui.tags.save.onclick();
  expect(ui.message.textContent).toContain("changed");
  expect(collect).not.toHaveBeenCalled();
  expect(deliverToReader).not.toHaveBeenCalled();
});

const pendingChanges = [
  "tag names changed",
  "tag names missing",
  "digest missing",
  "digest changed",
  "label replaced",
];
it.each(
  pendingChanges.flatMap((scenario) =>
    (["send", "remove"] as const).map((action) => ({ scenario, action })),
  ),
)("blocks $action if $scenario", async ({ scenario, action }) => {
  const draft = await stage(db);
  const ui = readerPopupFixture(collect);
  await ui.mount();
  const pending = { ...draft };
  if (scenario === "tag names changed")
    pending.tagTitles = [...tagTitles].reverse();
  if (scenario === "tag names missing")
    Reflect.deleteProperty(pending, "tagTitles");
  if (scenario === "digest missing")
    Reflect.deleteProperty(pending, "beginHash");
  if (scenario === "digest changed") pending.beginHash = "changed";
  vi.spyOn(captures, "readPendingCheckpoint").mockResolvedValueOnce({
    generation: 1,
    pending,
  });
  if (scenario === "label replaced") ui.tags.names.children.splice(0, 1);
  ui.stop.open = true;
  await ui[action].onclick();
  expect(ui.message.textContent).toContain("changed");
  expect(await captures.readPendingCapture(db, linked)).toEqual(draft);
  expect(collect).not.toHaveBeenCalled();
  expect(deliverToReader).not.toHaveBeenCalled();
});

it("ignores earlier picker handlers on another page or after cancellation", async () => {
  const ui = await chosen();
  const stale = ui.tags.row().input.onchange;
  const oldSave = ui.tags.save.onclick;
  lookup.mockResolvedValueOnce({ choices: [], more: false });
  await ui.tags.next.onclick();
  stale();
  await oldSave();
  expect(ui.message.textContent).toContain("changed");
  await ui.tags.cancel.onclick();
  await ui.tags.choose.onclick();
  expect(ui.tags.save.disabled).toBe(true);
  expect(collect).not.toHaveBeenCalled();
});

it("limits selection to 64 and enables an unchecked tag after deselection across pages", async () => {
  lookup.mockImplementation((_link, offset) =>
    Promise.resolve({
      more: offset < 64,
      choices: Array.from({ length: 16 }, (_, i) => ({
        id:
          "tag:" +
          String(offset + i + 1).padStart(8, "0") +
          "-1111-4111-8111-111111111111",
        title: "Tag " + String(offset + i + 1),
      })),
    }),
  );
  const ui = readerPopupFixture(collect);
  await ui.mount();
  const t = ui.tags;
  await t.choose.onclick();
  for (let page = 0; page < 4; page++) {
    for (let i = 0; i < 16; i++) t.toggle(i);
    await t.next.onclick();
  }
  expect(t.row().input.disabled).toBe(true);
  expect(t.count.textContent).toContain("64 selected");
  expect(t.count.textContent).toContain("Uncheck");
  await t.previous.onclick();
  expect(t.row().input.checked).toBe(true);
  t.toggle();
  await t.next.onclick();
  expect(t.row().input.disabled).toBe(false);
  t.toggle();
  expect(t.count.textContent).toContain("64 selected");
  expect(collect).not.toHaveBeenCalled();
});

it("closes a picker when a selected ID reappears under a different ordinal on the next page", async () => {
  const ui = await chosen();
  lookup.mockResolvedValueOnce({
    choices: [{ ...choice, title: "Research · Tag 17" }],
    more: false,
  });
  await ui.tags.next.onclick();
  expect(ui.tags.picker.hidden).toBe(true);
  expect(ui.message.textContent).toContain("changed");
  expect(collect).not.toHaveBeenCalled();
});

it("announces sharing stopping while a page is being fetched", async () => {
  const ui = await chosen();
  lookup.mockImplementationOnce(() => {
    vi.mocked(readerInvitationMatches).mockResolvedValue(false);
    return Promise.resolve({ choices: [], more: false });
  });
  await ui.tags.next.onclick();
  expect(ui.tags.picker.hidden).toBe(true);
  expect(ui.message.textContent).toContain("changed");
  expect(ui.focused()).toBe(ui.send);
  expect(collect).not.toHaveBeenCalled();
});
