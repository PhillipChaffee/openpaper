import "fake-indexeddb/auto";
import { vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import { openStore } from "./storage";
import { first, list } from "./articles-fixture";
import { enableDownload } from "./download-action";
import { showArticles } from "./articles";
import { installed } from "./folio-fixture";
import { binding, identity, remote } from "./favorites-transport-fixture";
import { csrfFor, currentSession } from "./session";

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

const batchSize = 64;
const suffixLength = 12;
const secondOrdinal = 2;
const fixedOptions = 2;
const firstTag = "tag:550e8400-e29b-41d4-a716-000000000001";
const folder = "folder:550e8400-e29b-41d4-a716-000000000002";
const tags = [
  firstTag,
  ...Array.from(
    { length: batchSize },
    (_, i) =>
      "tag:550e8400-e29b-41d4-a716-" +
      String(i + secondOrdinal).padStart(suffixLength, "0"),
  ),
];
const saved = tags.slice(0, batchSize).map((tag, i) => ({
  tag,
  name: "Field " + String(i + 1),
}));

const articles = {
  summaries: [first],
  folders: [folder],
  organization: {
    tags,
    memberships: [
      { item: first.id, tag: firstTag, observed: ["membership:x"] },
    ],
    order: [first.id],
  },
};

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
  list.mockResolvedValue(articles);
  const db = await openStore(database, () => {});
  const active = vi.fn(() => true);
  const recheck = vi.fn(() => {
    root.replaceChildren();
    return Promise.resolve();
  });
  const button = { disabled: true, isConnected: true, onclick: async () => {} };
  const archive = signedIn
    ? enableDownload(
        db,
        {
          download: button as unknown as HTMLButtonElement,
          downloadStatus: { value: "" } as HTMLOutputElement,
        },
        {
          identity,
          binding,
          current: active,
          reader: () => mounted,
          refresh: async () => {},
          recheck,
        },
      )
    : undefined;
  const mounted: ReturnType<typeof showArticles> = showArticles(
    root as unknown as HTMLElement,
    db,
    {
      binding,
      archive,
      bindDownload: archive?.bindDownload,
    },
  );
  const refresh = await mounted;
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
    recheck,
    archive,
    download: button,
    labels: () =>
      picker.children.slice(fixedOptions).map((option) => option.textContent),
  };
}

/** Serve two batches of verified names with an optional final failure.
 * @param status - Optional HTTP failure for the 65th tag.
 * @returns Captured requests across the live and disconnected views.
 */
function tagLookupService(status?: number) {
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
    .mockResolvedValueOnce(
      status
        ? new Response(null, { status })
        : Response.json({
            destination: remote,
            epoch: binding.epoch,
            names: [{ tag: tags.at(-1), name: "Last" }],
          }),
    );
  vi.stubGlobal("fetch", post);
  return post;
}

/** Attach the production download button to the retained offline-hint reader.
 * @param reader - Mounted library and scoped controls.
 * @returns Explicit manual click and internal refresh entry points.
 */
function attachDownload(reader: Awaited<ReturnType<typeof mount>>) {
  if (!reader.archive) throw Error("Missing verified download control");
  return {
    click: () => reader.download.onclick(),
    internal: reader.archive.download,
  };
}

export { mount, attachDownload, tagLookupService, firstTag, tags, saved };
