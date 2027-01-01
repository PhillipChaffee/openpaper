import { expect, it, vi } from "vitest";
import { folder, first, second } from "./archive-group-fixture";
import { binding, change, publish } from "./resource-page-fixture";
import {
  db,
  tagService,
  add,
  create,
  scope,
  guard,
} from "./tag-outbox-fixture";
import { third, read, expected, reply } from "./order-outbox-fixture";
import * as storage from "./storage";
import { resourceCheckpoint } from "./resources";
import { showArticles } from "./articles";
import { installed, type Element } from "./folio-fixture";
import type { Interactive } from "./folio-selection-fixture";

vi.mock("./folder-names", () => ({
  readFolderNames: () => Promise.resolve(new Map()),
  refreshFolderNames: async () => {},
}));
vi.mock("./tag-names", () => ({
  readTagNames: () => Promise.resolve(new Map()),
  refreshTagNames: async () => {},
}));

const library = () =>
  storage.readCheckpoint(db, scope, ["binding", "state", "pending-order"]);
const select = "Select";
const lifecycle = (item: string, state: string) => ({
  command: "SetLifecycle",
  items: [item],
  lifecycle: state,
});

/** Render the verified Inbox through the installed controls with both filters active.
 * @returns Picker, live queue and synthetic transport for this reader.
 */
async function mount() {
  await publish(db, "inbox", [
    await change(5, lifecycle(third, "Inbox"), 8),
    await change(6, { command: "CreateFolder", folder }, 9),
    await change(7, create, 10),
  ]);
  const { root, button, doc, visibility } = installed();
  const service = tagService();
  vi.stubGlobal("navigator", { onLine: true, locks: navigator.locks });
  const archive = {
    ...service.selected,
    active: () => true,
    refresh: async () => {},
    recheck: async () => {},
    download: vi.fn(() => Promise.resolve(true)),
  };
  const refresh = await showArticles(root as unknown as HTMLElement, db, {
    binding,
    archive,
  });
  const choose = (id: string, value: string) => {
    const control = root.find("select").find((n) => (n as Element).id === id);
    if (!control) throw Error("Missing filter");
    control.value = value;
    control.onchange();
  };
  const order = root.at("select");
  order.value = "manual";
  order.onchange();
  choose("article-folder-filter", "root");
  choose("article-tag-filter", "untagged");
  const move = button("Move here") as Interactive;
  const pick = async () => {
    await vi.waitFor(() => {
      expect((button(select) as Interactive).disabled).toBe(false);
    });
    await button(select).onclick();
    await (root.at("ol").at("li", 2).at("button") as Interactive).onclick({});
    const target = move.parent?.at("select");
    if (!target) throw Error("Missing picker");
    target.value = "0";
    target.onchange();
    expect(move.disabled).toBe(false);
  };
  return { service, archive, refresh, pick, move, doc, visibility, button };
}

it.each([
  lifecycle(second, "Trashed"),
  { command: "Move", items: [second], folder },
  { ...add, item: second },
])(
  "rejects a stale filtered move when a peer downloads $command during the session check",
  async (effect) => {
    const { service, archive, refresh, pick, move, doc, visibility, button } =
      await mount();
    expect(visibility()).toEqual([true, true, true]);
    await pick();
    const before = await library();
    const peer = await storage.openStore(db.name, guard);
    let confirmed: Awaited<ReturnType<typeof resourceCheckpoint>> | undefined;
    service.session.mockImplementationOnce(async () => {
      await publish(peer, "hidden", [await change(8, effect, 11)]);
      confirmed = await resourceCheckpoint(peer, binding);
      return Response.json(service.live);
    });
    try {
      await move.onclick();
      expect(confirmed).toBeDefined();
      expect(service.post).not.toHaveBeenCalled();
      expect(archive.download).not.toHaveBeenCalled();
      expect(doc.activeElement?.textContent).toContain(
        "The list changed. Download articles and select again.",
      );
      expect(await library()).toEqual(before);
      expect(await read()).toBeUndefined();
      expect(await resourceCheckpoint(db, binding)).toEqual(confirmed);
      await refresh();
      expect(visibility()).toEqual([true, false, true]);
      await pick();
      await refresh();
      await move.onclick();
      const saved = await read();
      expect(saved).toMatchObject({
        items: [third, second, first],
        expected,
        sequence: 1,
      });
      if (!saved) throw Error("Missing reservation");
      expect(service.post.mock.calls[0]?.[1]?.body).toEqual(saved.bytes);
      await publish(peer, "later", [
        await change(9, lifecycle(first, "Archived"), 12),
      ]);
      service.post.mockResolvedValueOnce(new Response(reply(saved)));
      await button("Retry order change").onclick();
      expect(service.post.mock.calls[1]?.[1]?.body).toEqual(saved.bytes);
      expect(await read()).toBeUndefined();
      expect(archive.download).toHaveBeenCalledOnce();
    } finally {
      peer.close();
    }
  },
);

it.each([
  {
    conflict: "resource",
    cursor: "changed",
    advances: 0,
    message: "The list changed. Download articles and select again.",
  },
  {
    conflict: "library",
    cursor: "inbox",
    advances: 1,
    message: "Could not confirm the order",
  },
])(
  "distinguishes a late $conflict conflict before reserving a fresh order",
  async ({ conflict, cursor, advances, message }) => {
    const { service, archive, pick, move, doc } = await mount();
    await pick();
    const before = await library();
    const peer = await storage.openStore(db.name, guard);
    const commit = storage.commitRows;
    vi.spyOn(storage, "commitRows").mockImplementationOnce(
      async (store, where, action) => {
        if (conflict === "resource") {
          await publish(peer, "changed", [
            await change(8, lifecycle(second, "Trashed"), 11),
          ]);
        } else {
          await commit(peer, scope, { expected: before.generation, rows: [] });
        }
        return commit(store, where, action);
      },
    );
    try {
      await move.onclick();
      expect(service.post).not.toHaveBeenCalled();
      expect(archive.download).not.toHaveBeenCalled();
      expect(await read()).toBeUndefined();
      const after = await library();
      expect(after.values).toEqual(before.values);
      expect(after.generation).toBe(before.generation + advances);
      expect((await resourceCheckpoint(db, binding)).cursor).toBe(cursor);
      expect(doc.activeElement?.textContent).toContain(message);
    } finally {
      peer.close();
    }
  },
);
