import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import { openStore } from "./storage";
import { first, list } from "./articles-fixture";
import { showArticles } from "./articles";
import { installed, type Element } from "./folio-fixture";
import { binding, identity, remote } from "./favorites-transport-fixture";
import { csrfFor, currentSession } from "./session";

vi.mock("./session", () => ({
  csrfFor: vi.fn(),
  currentSession: vi.fn(),
  SessionRejected: class extends Error {},
}));
await initializeStore({ module_or_path: browserStoreBinary() });

const firstTag = "tag:550e8400-e29b-41d4-a716-000000000001";
const tags = [
  firstTag,
  ...Array.from(
    { length: 64 },
    (_, i) => "tag:550e8400-e29b-41d4-a716-" + String(i + 2).padStart(12, "0"),
  ),
];
const saved = tags.slice(0, 64).map((tag, i) => ({
  tag,
  name: "Field " + String(i + 1),
}));

/** Open a new Folio reader on the same saved library, including without a session.
 * @param database - Local store retained across reader mounts.
 * @param online - Whether a signed-in editor is available.
 * @returns Visible tag options and the story list.
 */
async function mount(database: string, online: boolean) {
  const { root, visibility } = installed();
  vi.stubGlobal("navigator", { onLine: online });
  list.mockResolvedValue({
    summaries: [first],
    folders: [],
    organization: {
      tags,
      memberships: [
        { item: first.id, tag: firstTag, observed: ["membership:x"] },
      ],
      order: [first.id],
    },
  });
  const db = await openStore(database, () => {});
  const archive = {
    binding,
    identity,
    active: () => true,
    refresh: vi.fn(async () => {}),
    download: vi.fn(() => Promise.resolve(true)),
    recheck: vi.fn(() => {
      root.replaceChildren();
      return Promise.resolve();
    }),
  };
  await showArticles(root as unknown as HTMLElement, db, {
    binding,
    archive: online ? archive : undefined,
  });
  const picker = root
    .find("select")
    .find((node) => (node as Element).id === "article-tag-filter");
  if (!picker) throw Error("Missing tag menu");
  return {
    db,
    visibility,
    picker,
    recheck: archive.recheck,
    labels: () => picker.children.slice(2).map((option) => option.textContent),
  };
}

/** Respond to the first lookup, then interrupt the last batch.
 * @param status - Failure returned for the 65th tag.
 * @returns Captured requests across the live and disconnected views.
 */
function interruptedLookup(status: number) {
  vi.mocked(currentSession)
    .mockResolvedValueOnce(identity)
    .mockResolvedValue(null);
  vi.mocked(csrfFor).mockReturnValue("grant");
  const post = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({
        destination: remote,
        epoch: binding.epoch,
        names: saved,
      }),
    )
    .mockResolvedValueOnce(new Response(null, { status }));
  vi.stubGlobal("fetch", post);
  return post;
}

it("paints the first verified batch when the next lookup fails and reopens it offline", async () => {
  const database = "folio-tags-" + crypto.randomUUID();
  const post = interruptedLookup(503);
  const expected = [
    ...saved.map(({ name }, i) => name + " · Tag " + String(i + 1)),
    "Tag 65",
  ];
  for (const online of [true, false]) {
    const { db, picker, labels, visibility } = await mount(database, online);
    try {
      picker.value = firstTag;
      picker.onchange();
      await vi.waitFor(() => {
        expect(labels()).toEqual(expected);
      });
      expect(picker.value).toBe(firstTag);
      expect(visibility()).toEqual([true]);
      expect(post).toHaveBeenCalledTimes(2);
    } finally {
      db.close();
    }
  }
});

it("rechecks a rejected session and leaves the retired picker unchanged", async () => {
  const post = interruptedLookup(401);
  const { db, picker, labels, recheck } = await mount(
    "rejected-" + crypto.randomUUID(),
    true,
  );
  try {
    await vi.waitFor(() => {
      expect(recheck).toHaveBeenCalledOnce();
    });
    expect(post).toHaveBeenCalledTimes(2);
    expect(picker.isConnected).toBe(false);
    expect(labels()[0]).toBe("Tag 1");
  } finally {
    db.close();
  }
});
