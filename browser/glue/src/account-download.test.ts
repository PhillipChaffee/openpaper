import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openStore, commitRows } from "./storage";
import { showArticles } from "./articles";
import { mountAccountPicker } from "./account-picker";
import type { Controls } from "./account-picker";
import { downloadAction } from "./download-action";
import { downloadArticles } from "./article-download";
import { SessionRejected } from "./session";
import { initializeStore } from "./web";
import * as web from "./web";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
vi.mock("./articles", () => ({ showArticles: vi.fn() }));
vi.mock("./article-download", () => ({ downloadArticles: vi.fn() }));
await initializeStore({ module_or_path: browserStoreBinary() });
const u = "11111111-1111-4111-8111-111111111111";
const library = "library:" + u;
const remote = { server: "server:" + u, account: "account:" + u, library };
const replica = {
  remote,
  epoch: "incarnation:" + u,
  device: "device:" + u,
  incarnation: "incarnation:" + u,
  last_sequence: 0,
};
const empty = "library:22222222-2222-4222-8222-222222222222";
beforeEach(() => {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal(
    "Option",
    class {
      constructor(public value: string) {}
    },
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Seed a current and an older replica sharing one remote library.
 * @param db - Fixture database.
 */
async function seed(db: IDBDatabase) {
  for (const local of [library, empty])
    await commitRows(db, ["library", local], {
      expected: 0,
      rows: [["binding", JSON.stringify({ local, ...replica })]],
    });
}

/**
 * Create the standalone controls used by the download race tests.
 * @returns Observable browser control model.
 */
function makeControls() {
  const create = {
    disabled: true,
    onclick: null as null | (() => Promise<void>),
  };
  return {
    picker: {
      value: "",
      disabled: true,
      add: vi.fn(),
      onchange: async () => {},
    },
    status: { value: "" },
    items: { textContent: "" },
    articles: { replaceChildren: vi.fn() } as unknown as HTMLElement,
    create,
    download: { ...create, isConnected: true },
    downloadStatus: { value: "" } as HTMLOutputElement,
    downloadNotice: { textContent: "" } as HTMLElement,
  };
}

const identity = { ...remote, device: replica.device, epoch: replica.epoch };

/**
 * Exercise the public account controls with a current-device grant and an isolated reader.
 * @param db - Fixture library database.
 * @param favorites - Optional scoped sync consent for the installed reader.
 * @returns Download controls and the in-place repaint callback.
 */
async function downloadControls(
  db: IDBDatabase,
  favorites?: Controls["favorites"],
) {
  const view = makeControls();
  const repaint = vi.fn(async () => {});
  const recheck = vi.fn(async () => {});
  vi.mocked(showArticles).mockResolvedValue(repaint);
  await seed(db);
  await mountAccountPicker(
    db,
    {
      picker: view.picker as unknown as HTMLSelectElement,
      status: view.status as HTMLOutputElement,
      articles: view.articles,
      items: view.items as HTMLElement,
      create: view.create as unknown as HTMLButtonElement,
      download: view.download as unknown as HTMLButtonElement,
      downloadStatus: view.downloadStatus,
      downloadNotice: view.downloadNotice,
      favorites,
    },
    { local: library, destination: remote, identity, recheck },
  );
  expect(vi.mocked(showArticles).mock.lastCall?.[2].bindDownload).toBeDefined();
  return { ...view, repaint, recheck };
}

it("opens the download action only for the current device and refreshes the retained reader", async () => {
  const db = await openStore("picker-download", () => {});
  vi.stubGlobal("localStorage", {
    getItem: () => JSON.stringify({ device: identity.device, csrf: "grant" }),
  });
  try {
    const { download, downloadStatus, downloadNotice, repaint, picker } =
      await downloadControls(db);
    expect(download.disabled).toBe(false);
    vi.mocked(downloadArticles)
      .mockImplementationOnce(async (_db, request) => {
        await Promise.resolve();
        request.check();
        return true;
      })
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(Error())
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new TypeError("Offline"));
    await download.onclick?.();
    expect(downloadStatus.value).toContain("downloaded");
    expect(downloadNotice.textContent).toBe("");
    expect(repaint).toHaveBeenCalledOnce();
    await download.onclick?.();
    expect(downloadStatus.value).toContain("page limit");
    expect(downloadNotice.textContent).toContain("paused");
    await download.onclick?.();
    expect(downloadStatus.value).toContain("Saved articles are retained");
    expect(downloadNotice.textContent).toContain("stopped");
    await download.onclick?.();
    expect(downloadNotice.textContent).toBe("");
    const run = downloadAction(
      db,
      {
        download: download as unknown as HTMLButtonElement,
        downloadStatus,
        downloadNotice,
      },
      {
        binding: { local: library, ...replica },
        identity,
        reader: () => Promise.resolve(repaint),
        current: () => true,
        active: () => true,
        recheck: async () => {},
      },
    );
    expect(await run(new AbortController().signal)).toBe(false);
    expect(downloadNotice.textContent).toContain("stopped");
    expect(download.disabled).toBe(false);
    picker.value = empty;
    await picker.onchange();
    expect(download.disabled).toBe(true);
    expect(downloadNotice.textContent).toBe("");
  } finally {
    db.close();
  }
});

it("retains the download and reader across a local folder write and reconciles a rejected session", async () => {
  const db = await openStore("picker-download-folder", () => {});
  vi.stubGlobal("localStorage", {
    getItem: () => JSON.stringify({ device: identity.device, csrf: "grant" }),
  });
  try {
    const { download, downloadStatus, create, repaint, recheck } =
      await downloadControls(db);
    let release = () => {};
    vi.mocked(downloadArticles).mockImplementationOnce(async (_db, request) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      request.check();
      return true;
    });
    const running = download.onclick?.();
    expect(download.disabled).toBe(true);
    await create.onclick?.();
    expect(download.disabled).toBe(true);
    release();
    await running;
    expect(repaint).toHaveBeenCalledOnce();
    expect(downloadStatus.value).toContain("downloaded");
    vi.mocked(downloadArticles).mockRejectedValueOnce(new TypeError("Offline"));
    await download.onclick?.();
    expect(downloadStatus.value).toContain("Could not contact the server");
    vi.mocked(downloadArticles).mockRejectedValueOnce("Unsupported");
    await download.onclick?.();
    expect(downloadStatus.value).toContain("unsupported");
    vi.mocked(downloadArticles).mockRejectedValueOnce(
      new SessionRejected("Rejected"),
    );
    await download.onclick?.();
    expect(recheck).toHaveBeenCalledOnce();
  } finally {
    db.close();
  }
});

it.each([false, true])(
  "ignores superseded local reads for the same account, failed %s",
  async (failure) => {
    const db = await openStore("picker-overlap-" + String(failure), () => {});
    vi.stubGlobal("localStorage", {
      getItem: () => JSON.stringify({ device: identity.device, csrf: "grant" }),
    });
    const real = web.selectReplica;
    let release = () => {};
    try {
      const { create, status } = await downloadControls(db);
      const archive = vi.mocked(showArticles).mock.calls.at(-1)?.[2].archive;
      if (!archive) throw Error("Missing active library");
      let started = () => {};
      const captured = new Promise<void>((resolve) => {
        started = resolve;
      });
      vi.spyOn(web, "selectReplica").mockImplementationOnce(async (...args) => {
        const previous = await real(...args);
        await new Promise<void>((resolve) => {
          release = resolve;
          started();
        });
        if (failure) throw Error("Superseded read");
        return previous;
      });
      const slow = archive.refresh();
      await captured;
      await create.onclick?.();
      expect(status.value).toContain("Pending edit");
      const latest = status.value;
      release();
      await slow;
      expect(status.value).toBe(latest);
      expect(create.disabled).toBe(false);
      expect(archive.active()).toBe(true);
    } finally {
      release();
      vi.restoreAllMocks();
      db.close();
    }
  },
);

it("discards a late download when the account changes or its grant disappears", async () => {
  const db = await openStore("picker-download-switch", () => {});
  let csrf = "grant";
  vi.stubGlobal("localStorage", {
    getItem: () => JSON.stringify({ device: identity.device, csrf }),
  });
  try {
    const { download, downloadStatus, repaint, picker } =
      await downloadControls(db);
    let release = () => {};
    vi.mocked(downloadArticles).mockImplementationOnce(async (_db, request) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      request.check();
      return true;
    });
    const late = download.onclick?.();
    picker.value = empty;
    await picker.onchange();
    release();
    await late;
    expect(downloadStatus.value).toBe("");
    expect(repaint).not.toHaveBeenCalled();
    picker.value = library;
    await picker.onchange();
    csrf = "changed";
    await download.onclick?.();
    expect(downloadStatus.value).toContain("Download stopped");
    csrf = "";
    await picker.onchange();
    expect(download.disabled).toBe(true);
  } finally {
    db.close();
  }
});

it("retires consent when the selected replica changes", async () => {
  const db = await openStore("picker-favorites-switch", () => {});
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("localStorage", {
    getItem: () => JSON.stringify({ device: identity.device, csrf: "grant" }),
  });
  const checkbox = {
    checked: false,
    disabled: true,
    isConnected: true,
    onchange: null,
  } as unknown as HTMLInputElement;
  const status = { value: "" } as HTMLOutputElement;
  try {
    const { picker } = await downloadControls(db, { checkbox, status });
    await vi.waitFor(() => {
      expect(checkbox.disabled).toBe(false);
    });
    expect(checkbox.checked).toBe(false);
    expect(
      vi.mocked(showArticles).mock.calls.at(-1)?.[2].favorites?.current(),
    ).toBe(true);
    picker.value = empty;
    await picker.onchange();
    expect(checkbox.disabled).toBe(true);
    expect(status.value).toBe("");
  } finally {
    db.close();
  }
});
