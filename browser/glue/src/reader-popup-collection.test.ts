import { expect, it, vi } from "vitest";
import {
  db,
  firefox,
  getAll,
  permission,
  request,
  query,
  executeScript,
} from "./reader-popup-folder-test-setup";
import { readerPopupFixture } from "./reader-popup-test-fixture";
import { collectPage } from "./popup-collect-page";
import { linked, source } from "./linked-archive-test-fixture";
import { deliverToReader, readerTagPage } from "./extension-reader-link";
import { folder } from "./linked-folder-test-fixture";
import { first } from "./linked-tagged-test-fixture";
import * as captures from "./connected-capture";

type Action = "send" | "archive" | "folder" | "tags";

/** Prepare a fresh linked action without substituting the real active-page collector.
 * @param action - Toolbar filing path under test.
 * @returns Displayed button for the final save gesture and its live feedback.
 */
async function prepare(action: Action) {
  const ui = readerPopupFixture(collectPage);
  await ui.mount();
  if (action === "folder") {
    await ui.choose.onclick();
    ui.select.value = folder;
    ui.select.onchange();
    return { button: ui.save, message: ui.message };
  }
  if (action === "tags") {
    vi.mocked(readerTagPage).mockResolvedValue({
      choices: [{ id: first, title: "Tag 1" }],
      more: false,
    });
    await ui.tags.choose.onclick();
    ui.tags.toggle();
    return { button: ui.tags.save, message: ui.message };
  }
  return { button: ui[action], message: ui.message };
}

const tabLookup = "tab lookup";
const actions: Action[] = ["send", "archive", "folder", "tags"];
it.each(
  actions.flatMap((action) =>
    ([tabLookup, "page read"] as const).map((when) => ({ action, when })),
  ),
)(
  "stops $action when Firefox sharing is revoked during $when",
  async ({ action, when }) => {
    vi.stubGlobal("location", firefox);
    getAll.mockResolvedValue(permission);
    request.mockResolvedValue(true);
    const view = await prepare(action);
    const tabs = [{ id: 42 }];
    const frames = [{ result: { ...source, selections: [] } }];
    let release = () => {};
    const suspended = new Promise<void>((resolve) => {
      release = resolve;
    });
    query.mockImplementationOnce(async () => {
      if (when === tabLookup) await suspended;
      return tabs;
    });
    executeScript.mockImplementationOnce(async () => {
      if (when === "page read") await suspended;
      return frames;
    });
    const starting = await captures.readPendingCheckpoint(db, linked);
    const stage = vi.spyOn(captures, "stageConnectedCapture");
    const saving = view.button.onclick();
    await vi.waitFor(() => {
      expect(when === tabLookup ? query : executeScript).toHaveBeenCalledOnce();
    });
    getAll.mockResolvedValue({});
    release();
    await saving;
    expect(executeScript).toHaveBeenCalledTimes(when === tabLookup ? 0 : 1);
    expect(stage).not.toHaveBeenCalled();
    expect(deliverToReader).not.toHaveBeenCalled();
    expect(await captures.readPendingCheckpoint(db, linked)).toEqual(starting);
    expect(view.message.textContent).toContain(
      "Firefox data sharing permission",
    );
    expect(request).toHaveBeenCalledOnce();
  },
);
