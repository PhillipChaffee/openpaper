import { expect, it, vi } from "vitest";
import { browser, enable, off } from "./article-annotation-connection-fixture";
import { deliveryFixture } from "./article-annotation-delivery-fixture";
import { article, entry } from "./article-annotation-transport-fixture";
import { setup } from "./article-highlights-fixture";
import { sessionKey } from "./session";
import * as storage from "./storage";
import type { AnnotationCheckpoint } from "./article-annotation-store";

const accepted = "Accepted from the other device";
const draft = "A different unsaved draft";
const save = "Save note";
const editor = "textarea";
const remove = "Remove highlight";
const confirm = "Confirm removal";

/** Open the reader and import a server note through its consent controls.
 * @returns A shared replica and a second opening's removal and conflict resolution.
 */
async function imported() {
  const f = await deliveryFixture();
  const { memory } = browser();
  const { binding, identity } = f.service.selected;
  memory.setItem(
    sessionKey,
    JSON.stringify({ device: identity.device, csrf: "test" }),
  );
  f.model.save(entry);
  const reader = setup(() => f.notes, article, {
    db: f.db,
    binding,
    identity,
    ref: article.ref,
    verified: true,
  });
  const { host } = reader;
  const see = (label: string) =>
    vi.waitFor(() => host.get(label), { interval: 2 });
  await see(off);
  host.get("article-highlights").open = host.get(
    "article-annotation-controls",
  ).open = true;
  host.get(enable).click();
  await see("Notes are up to date.");
  await see(entry.note);
  const [original] = await f.notes.read();
  expect.assert(original);
  const replace = async () => {
    await f.notes.change({ op: "remove", original });
    f.model.save({ ...entry, revision: 2, note: accepted });
    const [review] = (await f.run()).conflicts;
    expect.assert(review);
    expect(review).toMatchObject({ local: null, remote: accepted });
    const resolved = await f.run({
      op: "resolve",
      key: review.key,
      choice: "remote",
    });
    expect(resolved.status).toBe("synced");
    expect(await f.notes.read()).toEqual([{ ...original, note: accepted }]);
    return resolved.checkpoint;
  };
  const repaint = () => {
    window.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
    return see(accepted);
  };
  const type = (value: string) => {
    const input = host.get(editor);
    input.value = value;
    input.dispatchEvent(new Event("input"));
  };
  return { ...f, ...reader, see, replace, repaint, memory, type };
}

it.each([
  ["Edit note", save],
  [remove, confirm],
] as const)(
  "keeps %s bound to the displayed version through a passive repaint",
  async (open, submit) => {
    const f = await imported();
    f.host.get(open).click();
    if (submit === save) f.type(accepted);
    const old = f.host.get(submit);
    const saved = await f.replace();
    await f.repaint();
    expect(f.host.get(submit).disabled).toBe(true);
    f.host.get(submit).click();
    f.host.get("Refresh highlights").click();
    await f.see("Highlights refreshed. Review any unsaved draft.");
    expect(f.host.get(submit).disabled).toBe(false);
    const changes = vi.spyOn(f.notes, "change");
    old.click();
    expect(changes).not.toHaveBeenCalled();
    expect(await f.store.read()).toEqual(saved);
    expect(f.model.set).not.toHaveBeenCalled();
    if (submit === save) f.type(draft);
    f.host.get(submit).click();
    await vi.waitFor(() => {
      expect(f.model.set).toHaveBeenCalledOnce();
    });
    expect(f.model.set.mock.calls[0]?.[0]).toMatchObject({
      expected_revision: 2,
      note: submit === save ? draft : null,
    });
    await f.see("Notes are up to date.");
    f.stop();
  },
);

it.each([
  ["Edit note", save, "before"],
  [remove, confirm, "before"],
  ["Edit note", save, "during"],
  [remove, confirm, "during"],
] as const)(
  "rejects %s via %s when a sibling restores the same revision %s the write",
  async (open, submit, when) => {
    const f = await imported();
    f.host.get(open).click();
    if (submit === save) f.type(draft);
    const notify = vi.spyOn(f.memory, "setItem");
    let saved: AnnotationCheckpoint | undefined;
    if (when === "before") saved = await f.replace();
    else {
      const commit = storage.commitRows;
      vi.spyOn(storage, "commitRows").mockImplementationOnce(
        async (...args) => {
          saved = await f.replace();
          return commit(...args);
        },
      );
    }
    f.host.get(submit).click();
    await vi.waitFor(
      () => {
        expect(f.host.get("article-highlights-status").textContent).toContain(
          "out of date",
        );
      },
      { interval: 2 },
    );
    expect(await f.store.read()).toEqual(saved);
    expect(notify).not.toHaveBeenCalled();
    expect(f.model.set).not.toHaveBeenCalled();
    await f.repaint();
    expect(f.host.get(submit).disabled).toBe(true);
    const retained =
      submit === save
        ? f.host.get(editor).value
        : f.host.get(confirm).textContent;
    expect(retained).toBe(submit === save ? draft : confirm);
    f.stop();
  },
);
