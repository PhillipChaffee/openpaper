import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openStore, commitRows } from "./storage";
import { showArticles } from "./articles";
import { mountAccountPicker } from "./account-picker";
import { settingsPicker } from "./saved-library-picker-fixture";

import { applyPage, initializeStore } from "./web";
import { readFixture } from "../../../tests/contracts/read-fixture.mjs";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
vi.mock("./articles", () => ({ showArticles: vi.fn() }));
await initializeStore({ module_or_path: browserStoreBinary() });
const u = "11111111-1111-4111-8111-111111111111";
const library = "library:" + u;
const remote = { server: "server:" + u, account: "account:" + u, library };
const operation = "operation:test";
const pending = "Pending edit";
const unverifiable = "Pending edit. Reopen the library to verify the change.";
const replica = {
  remote,
  epoch: "incarnation:" + u,
  device: "device:" + u,
  incarnation: "incarnation:" + u,
  last_sequence: 0,
};
const binding = JSON.stringify({ local: library, ...replica });
const empty = "library:22222222-2222-4222-8222-222222222222";
beforeEach(() => {
  vi.stubGlobal(
    "Option",
    class {
      constructor(
        public text: string,
        public value: string,
      ) {}
    },
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Seed stored bindings and one queued edit for the selector.
 * @param db - Browser fixture database.
 */
async function seed(db: IDBDatabase) {
  await commitRows(db, ["library", library], {
    expected: 0,
    rows: [
      ["binding", binding],
      ["outbox/" + operation, { destination: remote }],
    ],
  });

  await commitRows(db, ["library", empty], {
    expected: 0,
    rows: [["binding", JSON.stringify({ local: empty, ...replica })]],
  });
  await commitRows(db, ["library", "unbound"], {
    expected: 0,
    rows: [["binding", "null"]],
  });
  await commitRows(
    db,
    ["library", "library:33333333-3333-4333-8333-333333333333"],
    { expected: 0, rows: [["binding", "{"]] },
  );
  await commitRows(
    db,
    ["library", "library:44444444-4444-4444-8444-444444444444"],
    {
      expected: 0,
      rows: [
        [
          "binding",
          JSON.stringify({
            local: "library:44444444-4444-4444-8444-444444444444",
            remote: { account: "a" },
          }),
        ],
      ],
    },
  );
  await commitRows(db, ["library", "missing"], { expected: 0, rows: [] });
}

/**
 * Supply a minimal model of the packaged controls for deterministic race tests.
 * @returns Isolated controls and their observed options.
 */
function makeControls() {
  const { picker, added, details } = settingsPicker();
  const status = { value: "" };
  const create = {
    disabled: true,
    onclick: null as null | (() => Promise<void>),
  };
  const download = { ...create, isConnected: true };
  const downloadStatus = { value: "" } as HTMLOutputElement;
  const clearArticles = vi.fn();
  const articles = { replaceChildren: clearArticles } as unknown as HTMLElement;
  const items = { textContent: "" };
  return {
    picker,
    added,
    details,
    status,
    items,
    articles,
    create,
    clearArticles,
    download,
    downloadStatus,
  };
}

/** Mount the picker from its observable controls and an optional session choice.
 * @param db - Browser fixture database.
 * @param view - Retained settings controls.
 * @param active - Independently scoped account and replica.
 * @returns Discovery and selection completion.
 */
function mountPicker(
  db: IDBDatabase,
  view: ReturnType<typeof makeControls>,
  active?: Parameters<typeof mountAccountPicker>[2],
) {
  return mountAccountPicker(
    db,
    {
      picker: view.picker as unknown as HTMLSelectElement,
      status: view.status as HTMLOutputElement,
      articles: view.articles,
      items: view.items as HTMLElement,
      create: view.create as unknown as HTMLButtonElement,
      download: view.download as unknown as HTMLButtonElement,
      downloadStatus: view.downloadStatus,
    },
    active,
  );
}

/**
 * Seed a real confirmed item to exercise visible projection reads.
 * @param db - Fixture DB.
 */
async function publish(db: IDBDatabase) {
  const lines = new TextDecoder()
    .decode(readFixture("../fixtures/wire/valid.ndjson"))
    .trim()
    .split("\n");
  const first = lines.find((line) => line.includes('"Changes"'));
  if (!first) throw Error("Missing page");
  // Fixture IDs share one canonical UUID across these separate kinds.
  const localPage = first.replaceAll("550e8400-e29b-41d4-a716-446655440000", u);
  await applyPage(db, {
    binding: { local: library, ...replica },
    expectedCursor: null,
    frame: new TextEncoder().encode(localPage),
  });
}

/**
 * Complete an in-flight edit after the user clears the selection.
 * @param controls - Simulated reader controls.
 */
async function switchDuringCommit(
  controls: Pick<
    ReturnType<typeof makeControls>,
    "create" | "picker" | "status"
  >,
) {
  const { create, picker, status } = controls;
  const inFlight = create.onclick?.();
  const superseded = picker.onchange();
  picker.value = "";
  await picker.onchange();
  await superseded;
  await inFlight;
  expect(status.value).toBe("");
}

/** Check the compact choices before any full identifiers are selected.
 * @param view - Unselected settings controls.
 */
function expectSavedLabels(view: ReturnType<typeof makeControls>) {
  expect([...view.added.keys()].sort()).toEqual([empty, library].sort());
  expect(view.added.get(library)).toBe("Library 111111 · 111111");
  expect(view.added.get(empty)).toBe("Library 111111 · 222222");
  expect(view.details().hidden).toBe(true);
}

it("shows the pending edit only for the account selected in the reader", async () => {
  const db = await openStore("picker", () => {});
  const view = makeControls();
  const { picker, details, status, items, create } = view;
  try {
    await seed(db);
    await publish(db);
    await mountPicker(db, view);
    expect(picker.disabled).toBe(false);
    expectSavedLabels(view);
    picker.value = library;
    await picker.onchange();
    expect(details().values()).toEqual([
      remote.account,
      remote.server,
      library,
      library,
    ]);
    expect(status.value).toBe(unverifiable);
    expect(items.textContent).toBe("item:" + u);
    await commitRows(db, ["library", library], { expected: 1, rows: [] });
    await create.onclick?.();
    expect(status.value).toContain("Selected replica changed");
    await picker.onchange();
    await switchDuringCommit({ create, picker, status });
    picker.value = empty;
    await picker.onchange();
    expect(status.value).toContain("No pending edits");
    await create.onclick?.();
    expect(status.value).toContain(pending);
    await commitRows(db, ["library", library], {
      expected: 3,
      rows: [["binding", "null"]],
    });
    picker.value = library;
    await picker.onchange();
    expect(status.value).toContain("selected destination");
    expect(details().hidden).toBe(true);
    const staleError = picker.onchange();
    picker.value = empty;
    await picker.onchange();
    await staleError;
    expect(status.value).toContain(pending);
    expect(details().values()?.at(-1)).toBe(empty);
    picker.value = "";
    await picker.onchange();
    expect(status.value).toBe("");
    expect(details().values()).toEqual([]);
  } finally {
    db.close();
  }
});

it("preserves the reader subtree while a folder write refreshes its library", async () => {
  const db = await openStore("picker-reader", () => {});
  const view = makeControls();
  const { picker, status, create, clearArticles } = view;
  try {
    await seed(db);
    await mountPicker(db, view);
    picker.value = empty;
    await picker.onchange();
    clearArticles.mockClear();
    vi.mocked(showArticles).mockClear();
    const creating = create.onclick?.();
    expect(create.disabled).toBe(true);
    await creating;
    expect(status.value).toContain(pending);
    expect(create.disabled).toBe(false);
    expect(clearArticles).not.toHaveBeenCalled();
    expect(showArticles).not.toHaveBeenCalled();
    picker.value = library;
    await picker.onchange();
    expect(clearArticles).toHaveBeenCalledOnce();
    expect(showArticles).toHaveBeenCalledOnce();
  } finally {
    db.close();
  }
});

it("scopes authenticated choices to the server, account and library and fences previous devices", async () => {
  const db = await openStore("picker-scope", () => {});
  const view = makeControls();
  try {
    await seed(db);
    const another = "33333333-3333-4333-8333-333333333333";
    for (const [index, kind] of (
      ["server", "account", "library"] as const
    ).entries()) {
      const local = "library:" + another.replace(/.$/, String(index));
      const other = {
        ...replica,
        local,
        remote: { ...remote, [kind]: kind + ":" + another },
      };
      await commitRows(db, ["library", local], {
        expected: 0,
        rows: [["binding", JSON.stringify(other)]],
      });
    }
    await mountPicker(db, view, { local: empty, destination: remote });
    expect([...view.added.keys()].sort()).toEqual([empty, library].sort());
    expect(view.picker.value).toBe(empty);
    expect(view.details().values()?.at(-1)).toBe(empty);
    expect(view.create.disabled).toBe(false);
    view.picker.value = library;
    await view.picker.onchange();
    expect(view.create.disabled).toBe(true);
    expect(vi.mocked(showArticles).mock.calls.at(-1)).toMatchObject([
      view.articles,
      db,
      { binding: { local: library } },
    ]);
    expect(view.status.value).toBe(unverifiable);
    expect(view.details().values()?.at(-1)).toBe(library);
  } finally {
    db.close();
  }
});

it("clears previously revealed identifiers before checking a replaced binding", async () => {
  const db = await openStore("picker-invalid-details", () => {});
  const view = makeControls();
  const { picker, details } = view;
  try {
    await seed(db);
    await mountPicker(db, view);
    picker.value = library;
    await picker.onchange();
    expect(details().hidden).toBe(false);
    details().open = true;
    const invalid = { local: library, ...replica, last_sequence: null };
    await commitRows(db, ["library", library], {
      expected: 1,
      rows: [["binding", JSON.stringify(invalid)]],
    });
    const changed = picker.onchange();
    expect(details().values()).toEqual([]);
    expect(details().open).toBe(false);
    await changed;
    expect(details().hidden).toBe(true);
  } finally {
    db.close();
  }
});
