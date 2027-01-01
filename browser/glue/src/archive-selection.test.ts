import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import {
  binding,
  downloadChange,
  downloadGroup,
  first,
  folder,
  items,
} from "./archive-group-fixture";
import { deliverArchive } from "./archive-delivery";
import { readPendingArchive, stageArchive } from "./archive-outbox";
import { listResourceSummaries } from "./resources";
import { openStore, commitRows, readCheckpoint } from "./storage";
import { currentSession, csrfFor } from "./session";
import { initializeStore } from "./web";

vi.mock("./session", async (load) => ({
  ...(await load<typeof import("./session")>()),
  currentSession: vi.fn(),
  csrfFor: vi.fn(),
}));
await initializeStore({ module_or_path: browserStoreBinary() });
const scope = ["library", binding.local];
const guard = () => {};
const identity = {
  ...binding.remote,
  epoch: binding.epoch,
  device: binding.device,
};
const session = { binding, identity, check: guard };
const post = vi.fn<typeof fetch>();
const group = { items, target: "Trashed" } as const;
const stale = "selection changed";
let tab: IDBDatabase;
let other: IDBDatabase;
const shown = async () => (await listResourceSummaries(tab, binding)).reverse();
const library = () =>
  readCheckpoint(tab, scope, ["binding", "state", "pending-archive"]);

beforeEach(async () => {
  tab = await openStore(crypto.randomUUID(), guard);
  await commitRows(tab, scope, {
    expected: 0,
    rows: [["binding", JSON.stringify(binding)]],
  });
  await downloadGroup(tab);
  other = await openStore(tab.name, guard);
  vi.mocked(currentSession).mockResolvedValue(identity);
  vi.mocked(csrfFor).mockReturnValue("test-grant");
  post.mockRejectedValue(Error("A stale request was posted."));
  vi.stubGlobal("fetch", post);
});
afterEach(() => {
  tab.close();
  other.close();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const move = { command: "Move", items: [first], folder };
it.each([
  move,
  { command: "SetLifecycle", items: [first], lifecycle: "Archived" },
])(
  "rejects a stale selection after another tab downloads $command before reservation",
  async (effect) => {
    const displayed = await shown();
    const before = await library();
    await downloadChange(other, effect);
    const updated = await shown();
    expect(updated).not.toEqual(displayed);
    const sending = deliverArchive(tab, session, { ...group, displayed });
    displayed.splice(0, displayed.length, ...updated);
    await expect(sending).rejects.toThrow(stale);
    expect(post).not.toHaveBeenCalled();
    expect(await library()).toEqual(before);
    const fresh = await stageArchive(tab, binding, {
      ...group,
      displayed: updated,
      guard,
    });
    expect(fresh.sequence).toBe(1);
    expect(fresh.items).toEqual(items);
  },
);

it("requires the selected rows in the right order and at the confirmed generation", async () => {
  const rows = await shown();
  const before = await library();
  for (const displayed of [
    undefined,
    [],
    rows.slice(1),
    [...rows].reverse(),
    rows.map((row) => ({ ...row, generation: 2 })),
  ]) {
    await expect(
      stageArchive(tab, binding, { ...group, displayed, guard }),
    ).rejects.toThrow(stale);
  }
  expect(await library()).toEqual(before);
});

it("keeps exact retries independent of another reader's subsequent move", async () => {
  const displayed = await shown();
  const pending = await stageArchive(tab, binding, {
    ...group,
    displayed,
    guard,
  });
  await downloadChange(other, move);
  expect(await shown()).not.toEqual(displayed);
  post.mockRejectedValueOnce(Error("lost"));
  await expect(
    deliverArchive(tab, session, { ...group, retry: pending.operation }),
  ).rejects.toThrow("lost");
  expect(post).toHaveBeenCalledOnce();
  expect(post.mock.calls[0]?.[1]?.body).toEqual(pending.bytes);
  expect(await readPendingArchive(tab, binding, guard)).toEqual(pending);
});

it("checks the displayed single selection and leaves unrelated rows and stored intents alone", async () => {
  const [unchanged, moved] = await shown();
  if (!unchanged || !moved) throw Error("Missing group members");
  await downloadChange(other, move);
  const select = (row: typeof unchanged) =>
    stageArchive(tab, binding, {
      item: row.id,
      target: "Trashed",
      displayed: [row],
      guard,
    });
  await expect(select(moved)).rejects.toThrow(stale);
  const saved = await select(unchanged);
  expect(saved.sequence).toBe(1);
  const {
    values: [marker],
  } = await readCheckpoint(tab, scope, ["pending-archive"]);
  expect(marker).toEqual({
    item: unchanged.id,
    target: saved.target,
    operation: saved.operation,
    sequence: saved.sequence,
  });
});
