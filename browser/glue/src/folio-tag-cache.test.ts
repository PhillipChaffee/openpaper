import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import { openStore } from "./storage";
import { first, list, search } from "./articles-fixture";
import { downloadArticles } from "./article-download";
import { enableDownload } from "./download-action";
import { showArticles } from "./articles";
import { installed } from "./folio-fixture";
import { binding, identity, remote } from "./favorites-transport-fixture";
import { csrfFor, currentSession } from "./session";
import * as tagNames from "./tag-names";

vi.mock("./article-download", () => ({ downloadArticles: vi.fn() }));
vi.mock("./folder-names", async (original) => ({
  ...(await original<typeof import("./folder-names")>()),
  refreshFolderNames: async () => {},
}));
vi.mock("./session", () => ({
  csrfFor: vi.fn(),
  currentSession: vi.fn(),
  SessionRejected: class extends Error {},
}));
await initializeStore({ module_or_path: browserStoreBinary() });

const firstTag = "tag:550e8400-e29b-41d4-a716-000000000001";
const folder = "folder:550e8400-e29b-41d4-a716-000000000002";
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
 * @param signedIn - Whether a signed-in editor is available.
 * @param online - Browser connectivity hint independent of the session.
 * @returns Visible tag options and the story list.
 */
async function mount(database: string, signedIn: boolean, online = signedIn) {
  const ui = installed();
  const { root } = ui;
  vi.stubGlobal("navigator", { onLine: online });
  list.mockResolvedValue({
    summaries: [first],
    folders: [folder],
    organization: {
      tags,
      memberships: [
        { item: first.id, tag: firstTag, observed: ["membership:x"] },
      ],
      order: [first.id],
    },
  });
  const db = await openStore(database, () => {});
  const active = vi.fn(() => true);
  const archive = {
    binding,
    identity,
    active,
    refresh: vi.fn(async () => {}),
    download: vi.fn(() => Promise.resolve(true)),
    recheck: vi.fn(() => {
      root.replaceChildren();
      return Promise.resolve();
    }),
  };
  const refresh = await showArticles(root as unknown as HTMLElement, db, {
    binding,
    archive: signedIn ? archive : undefined,
  });
  const picker = ui.filter("tag");
  return {
    ...ui,
    db,
    refresh,
    active,
    picker,
    choose(filter: string, reset = false) {
      if (filter !== "folder" && filter !== "tag")
        return ui.button(filter).onclick();
      const select = ui.filter(filter);
      select.value = reset ? "all" : filter === "tag" ? firstTag : folder;
      select.onchange();
    },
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

/** Attach the production download button to the retained offline-hint reader.
 * @param reader - Mounted library and scoped controls.
 * @returns Explicit manual click and internal refresh entry points.
 */
function attachDownload(reader: Awaited<ReturnType<typeof mount>>) {
  const button = { disabled: true, isConnected: true, onclick: async () => {} };
  const view = enableDownload(
    reader.db,
    {
      download: button as unknown as HTMLButtonElement,
      downloadStatus: { value: "" } as HTMLOutputElement,
    },
    {
      identity,
      binding,
      current: reader.active,
      reader: () => Promise.resolve(reader.refresh),
      refresh: async () => {},
      recheck: reader.recheck,
    },
  );
  if (!view) throw Error("Missing verified download control");
  return { click: () => button.onclick(), internal: view.download };
}

it("keeps passive, failed, incomplete, automatic and filtered offline reads local", async () => {
  const reads = vi.spyOn(tagNames, "readTagNames");
  const lookup = vi.spyOn(tagNames, "refreshTagNames");
  const post = interruptedLookup(503);
  const reader = await mount("local-reads-" + crypto.randomUUID(), true, false);
  const local = async () => {
    await reads.mock.results.at(-1)?.value;
    expect(lookup).not.toHaveBeenCalled();
  };
  try {
    await local();
    const action = attachDownload(reader);
    vi.mocked(downloadArticles)
      .mockRejectedValueOnce(new TypeError("Offline"))
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    await action.click();
    await local();
    await action.click();
    await local();
    await action.internal();
    await local();
    await action.internal(new AbortController().signal);
    await local();
    reader.root.at("input").value = "filtered";
    search.mockResolvedValue({
      summaries: [first],
      folders: [],
      organization: { tags, memberships: [], order: [first.id] },
      matches: [],
    });
    await reader.root.at("form").onsubmit({ preventDefault() {} });
    await action.click();
    await local();
    search.mockRejectedValueOnce(Error("Unavailable"));
    await action.click();
    await local();
    expect(post).not.toHaveBeenCalled();
    expect(currentSession).not.toHaveBeenCalled();
  } finally {
    reads.mockRestore();
    lookup.mockRestore();
    reader.db.close();
  }
});

it("gets missing names after an explicit LAN download and reopens the cache signed out", async () => {
  const database = "lan-tags-" + crypto.randomUUID();
  const post = interruptedLookup(503);
  const reader = await mount(database, true, false);
  try {
    vi.mocked(downloadArticles).mockResolvedValue(true);
    await attachDownload(reader).click();
    await vi.waitFor(() => {
      expect(reader.labels()[0]).toBe("Field 1 · Tag 1");
    });
    expect(post.mock.calls.map(([url]) => url)).toEqual([
      "/v2/tags/names",
      "/v2/tags/names",
    ]);
  } finally {
    reader.db.close();
  }
  const reopened = await mount(database, false);
  try {
    await vi.waitFor(() => {
      expect(reopened.labels()[0]).toBe("Field 1 · Tag 1");
    });
    expect(post).toHaveBeenCalledTimes(2);
    expect(currentSession).toHaveBeenCalledOnce();
  } finally {
    reopened.db.close();
  }
});

it.each(["tag", "folder", "Archive", "Unread", "Notes"])(
  "uses cached labels when %s is selected before the LAN download",
  async (filter) => {
    const post = interruptedLookup(503);
    const reader = await mount("filtered-" + crypto.randomUUID(), true, false);
    try {
      await reader.choose(filter);
      vi.mocked(downloadArticles).mockResolvedValue(true);
      await attachDownload(reader).click();
      expect(currentSession).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    } finally {
      reader.db.close();
    }
  },
);

it.each([
  "offline transition",
  "retired selection",
  "new search",
  "tag",
  "folder",
])(
  "retires a LAN name lookup during session verification on %s",
  async (reason) => {
    const post = interruptedLookup(503);
    const reader = await mount("retire-" + crypto.randomUUID(), true, false);
    let release!: () => void;
    const pending = new Promise<typeof identity>((resolve) => {
      release = () => {
        resolve(identity);
      };
    });
    vi.mocked(currentSession).mockReset().mockReturnValueOnce(pending);
    vi.mocked(downloadArticles).mockResolvedValue(true);
    try {
      const clicking = attachDownload(reader).click();
      await vi.waitFor(() => {
        expect(currentSession).toHaveBeenCalledOnce();
      });
      if (reason === "offline transition")
        reader.events.dispatchEvent(new Event("offline"));
      else if (reason === "retired selection")
        reader.active.mockReturnValue(false);
      else if (reason === "new search") {
        reader.root.at("input").value = "filtered";
        search.mockResolvedValueOnce(undefined);
        await reader.root.at("form").onsubmit({ preventDefault() {} });
      } else {
        await reader.choose(reason);
        await reader.choose(reason, true);
      }
      release();
      await clicking;
      expect(post).not.toHaveBeenCalled();
      expect(reader.labels()[0]).toBe("Tag 1");
    } finally {
      release();
      reader.db.close();
    }
  },
);
