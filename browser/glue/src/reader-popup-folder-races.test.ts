import {
  chosen,
  collect,
  db,
  firefox,
  getAll,
  page,
  permission,
  request,
} from "./reader-popup-folder-test-setup";
import { expect, it, vi } from "vitest";
import { readerPopupFixture } from "./reader-popup-test-fixture";
import {
  readPendingCheckpoint,
  sendLinkedCapture,
  stageConnectedCapture,
  discardConnectedCapture,
} from "./connected-capture";
import { commitRows, readCheckpoint } from "./storage";
import { folder } from "./linked-folder-test-fixture";
import { linked, source, scope } from "./linked-archive-test-fixture";
import {
  deliverToReader,
  readerFolderPage,
  readerInvitationMatches,
} from "./extension-reader-link";

/** Advance the queue twice while leaving its pending slot empty. */
async function cycleQueue() {
  const draft = await stageConnectedCapture(db, linked, source);
  await discardConnectedCapture(db, linked, draft.id);
}

it.each(["before save", "during consent", "during review", "late invitation"])(
  "rejects an invisible queue change %s",
  async (when) => {
    const ui = await chosen();
    if (when === "before save") await cycleQueue();
    if (when === "during consent") {
      vi.stubGlobal("location", firefox);
      request.mockImplementationOnce(async () => {
        await cycleQueue();
        return true;
      });
      getAll.mockResolvedValueOnce(permission);
    }
    if (when === "during review")
      vi.mocked(readerFolderPage).mockImplementationOnce(async () => {
        await cycleQueue();
        return page;
      });
    if (when === "late invitation")
      vi.mocked(readerInvitationMatches)
        .mockResolvedValueOnce(true)
        .mockImplementationOnce(async () => {
          await cycleQueue();
          return true;
        });
    await ui.save.onclick();
    expect(collect).not.toHaveBeenCalled();
    expect(deliverToReader).not.toHaveBeenCalled();
    expect(ui.picker.hidden).toBe(true);
    expect(ui.message.textContent).toContain("changed");
    expect(ui.focused()).toBe(ui.choose);
  },
);

it.each(["choose", "next", "previous"] as const)(
  "closes the picker when queue changes during %s lookup",
  async (action) => {
    const ui = readerPopupFixture(collect);
    await ui.mount();
    if (action !== "choose") {
      vi.mocked(readerFolderPage).mockResolvedValueOnce({
        ...page,
        more: true,
      });
      await ui.choose.onclick();
    }
    if (action === "previous") await ui.next.onclick();
    vi.mocked(readerFolderPage).mockImplementationOnce(async () => {
      await cycleQueue();
      return page;
    });
    await ui[action].onclick();
    expect(ui.picker.hidden).toBe(true);
    expect(ui.message.textContent).toContain("changed");
    expect(ui.focused()).toBe(ui.choose);
    expect(collect).not.toHaveBeenCalled();
  },
);

it("returns focus to the reviewed save on denial and to Choose folder after a lookup failure", async () => {
  const ui = await chosen();
  expect(ui.focused()).toBe(ui.select);
  vi.stubGlobal("location", firefox);
  request.mockResolvedValueOnce(false);
  await ui.save.onclick();
  expect(ui.message.textContent).toContain("Firefox");
  expect(ui.focused()).toBe(ui.save);
  await ui.cancel.onclick();
  vi.mocked(readerFolderPage).mockRejectedValueOnce(
    Error("Folders unavailable"),
  );
  await ui.choose.onclick();
  expect(ui.focused()).toBe(ui.choose);
  expect(ui.message.textContent).toBe("Folders unavailable");
});

it("reads the article and revision together, and fences mutations at their storage checkpoint", async () => {
  const original = await readPendingCheckpoint(db, linked);
  const reviewed = { ...linked, expectedQueueGeneration: original.generation };
  const draft = await stageConnectedCapture(
    db,
    reviewed,
    source,
    folder,
    "Folder 1",
  );
  const staged = await readPendingCheckpoint(db, linked);
  expect(staged).toEqual({
    generation: original.generation + 1,
    pending: draft,
  });
  const deliver = vi.fn<(body: string) => Promise<Uint8Array>>();
  await expect(
    sendLinkedCapture(db, reviewed, { ...draft, deliver }),
  ).rejects.toThrow("changed");
  await expect(
    discardConnectedCapture(db, reviewed, draft.id, folder, draft.beginHash),
  ).rejects.toThrow("changed");
  expect(deliver).not.toHaveBeenCalled();
  await discardConnectedCapture(
    db,
    { ...linked, expectedQueueGeneration: staged.generation },
    draft.id,
    folder,
    draft.beginHash,
  );
  expect(await readPendingCheckpoint(db, linked)).toEqual({
    generation: staged.generation + 1,
    pending: undefined,
  });
  await expect(stageConnectedCapture(db, reviewed, source)).rejects.toThrow(
    "changed",
  );
});

it.each(["send", "remove"] as const)(
  "rejects stale %s after the identical pending row was written again",
  async (action) => {
    const draft = await stageConnectedCapture(
      db,
      linked,
      source,
      folder,
      "Folder 1",
    );
    const ui = readerPopupFixture(collect);
    await ui.mount();
    const { generation, values } = await readCheckpoint(db, scope, ["pending"]);
    await commitRows(db, scope, {
      expected: generation,
      rows: [["pending", values[0]]],
    });
    ui.stop.open = true;
    await ui[action].onclick();
    expect(ui.message.textContent).toContain("changed");
    expect((await readPendingCheckpoint(db, linked)).pending).toEqual(draft);
    expect(deliverToReader).not.toHaveBeenCalled();
  },
);
