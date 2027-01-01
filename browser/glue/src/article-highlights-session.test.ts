import { afterEach, expect, it, vi } from "vitest";
import { mountSession } from "./session-ui";
import { controls } from "./session-ui-fixture";
import { sessionKey, cacheKey, sessionReplica } from "./session";
import { showArticles } from "./articles";
import { deliverAnnotations } from "./article-annotation-delivery";
import {
  articleAnnotationStore,
  articleHighlightStore,
} from "./article-highlight-store";
import { setup } from "./article-highlights-fixture";
import {
  db,
  binding,
  ref,
  text,
  guard,
  store,
  alternate,
  add,
  row,
} from "./article-highlight-store-fixture";
import * as storage from "./storage";

vi.mock("./articles", () => ({ showArticles: vi.fn() }));
const identity = {
  ...binding.remote,
  device: binding.device,
  epoch: binding.epoch,
};
const editLabel = "Edit note";
const panelClass = "article-highlights";
const exportLabel = "Export notes";

/** Connect the real session and picker to the reader without unrelated sync controls.
 * @param offline - Resolve the cached device instead of a service response.
 * @param active - Identity granted to this synthetic login.
 * @returns The mounted replica guard and a same-device replacement before storage delivery.
 */
async function session(offline = false, active = identity) {
  vi.mocked(showArticles).mockClear();
  const ui = controls(true);
  vi.stubGlobal("Option", vi.fn());
  const fetch = vi.fn<typeof globalThis.fetch>();
  if (offline) fetch.mockRejectedValueOnce(new TypeError("Offline"));
  else fetch.mockResolvedValueOnce(Response.json(active));
  vi.stubGlobal("fetch", fetch);
  ui.grant(active.device);
  ui.memory.set(cacheKey, JSON.stringify(active));
  await mountSession(db);
  const selected = () => {
    const current = vi.mocked(showArticles).mock.lastCall?.[2].current;
    if (!current) throw Error("Missing reader");
    return current;
  };
  const replace = () => {
    ui.memory.set(
      sessionKey,
      JSON.stringify({ csrf: "replacement", device: active.device }),
    );
  };
  return { picker: ui.picker, selected, replace, fetch };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([false, true])(
  "retires pending notes exports before a peer storage event (cached %s)",
  async (offline) => {
    const { selected, replace, fetch } = await session(offline);
    expect(vi.mocked(showArticles).mock.lastCall?.[2].annotations).toEqual({
      identity,
      verified: !offline,
    });
    await store.change(add);
    let finish!: (value: string) => void;
    const f = setup((actual) => ({
      ...actual,
      exportNotes: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    }));
    f.current.mockImplementation(selected());
    await vi.waitFor(() => {
      expect(f.host.get(editLabel)).toBeDefined();
    });
    const create = vi.spyOn(URL, "createObjectURL");
    const pending = f.host.get(exportLabel).onclick?.();
    replace();
    finish("saved notes");
    await pending;
    expect(create).not.toHaveBeenCalled();
    expect(f.body.isConnected).toBe(true);
    expect(f.host.get(panelClass).hidden).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
    f.stop();
  },
);

it("blocks a write inside publication if another tab replaced this session", async () => {
  const { selected, replace } = await session();
  await store.change(add);
  const f = setup();
  f.current.mockImplementation(selected());
  await vi.waitFor(() => {
    expect(f.host.get(editLabel)).toBeDefined();
  });
  f.host.get(editLabel).click();
  f.host.get("textarea").value = "no longer current";
  const commit = storage.commitRows;
  const write = vi
    .spyOn(storage, "commitRows")
    .mockImplementationOnce((...args) => {
      replace();
      return commit(...args);
    });
  f.host.get("Save note").click();
  await vi.waitFor(() => {
    expect(write).toHaveBeenCalledOnce();
  });
  expect(await store.read()).toEqual([row]);
  expect(f.host.get(panelClass).hidden).toBe(true);
  f.stop();
});

it("guards independent saved copies by their selected generation and the original session", async () => {
  const local = await sessionReplica(db, {
    ...identity,
    device: "device:" + alternate,
  });
  const { selected, replace, picker } = await session(true);
  const first = selected();
  expect(first()).toBe(true);
  picker.value = local;
  await picker.onchange();
  const second = selected();
  expect(first()).toBe(false);
  expect(second()).toBe(true);
  expect(vi.mocked(showArticles).mock.lastCall?.[2].binding.local).toBe(local);
  expect(
    vi.mocked(showArticles).mock.lastCall?.[2].annotations,
  ).toBeUndefined();
  replace();
  expect(second()).toBe(false);
});

it.each(["logout", "unreadable"])(
  "retires pending notes reads on %s while the article stays attached",
  async (reason) => {
    const { selected } = await session(true);
    await store.change(add);
    const f = setup();
    f.current.mockImplementation(selected());
    if (reason === "logout") localStorage.setItem(sessionKey, "null");
    else
      vi.spyOn(localStorage, "getItem").mockImplementation(() => {
        throw Error("Browser storage blocked");
      });
    await vi.waitFor(() => {
      expect(f.host.get(panelClass).hidden).toBe(true);
    });
    expect(f.body.isConnected).toBe(true);
    expect(() => f.host.get(editLabel)).toThrow();
    expect(await store.read()).toEqual([row]);
    f.stop();
  },
);

it("retains an independent local-only reader without requiring a browser grant", async () => {
  const local = await sessionReplica(db, identity);
  const ui = controls(true);
  vi.stubGlobal("Option", vi.fn());
  vi.stubGlobal(
    "fetch",
    vi.fn().mockRejectedValueOnce(new TypeError("Offline")),
  );
  await mountSession(db);
  ui.picker.value = local;
  await ui.picker.onchange();
  const current = vi.mocked(showArticles).mock.lastCall?.[2].current;
  expect(current?.()).toBe(true);
  expect(
    vi.mocked(showArticles).mock.lastCall?.[2].annotations,
  ).toBeUndefined();
  ui.grant("unrelated");
  expect(current?.()).toBe(true);
  ui.picker.value = "";
  await ui.picker.onchange();
  expect(current?.()).toBe(false);
});

it("rejects stale editor actions before any pending UI or storage change", async () => {
  const { selected, replace } = await session();
  await store.change(add);
  const f = setup();
  f.current.mockImplementation(selected());
  await vi.waitFor(() => {
    expect(f.host.get(editLabel)).toBeDefined();
  });
  f.host.get(editLabel).click();
  const input = f.host.get("textarea");
  const write = vi.spyOn(storage, "commitRows");
  replace();
  f.host.get("Save note").click();
  expect(input.readOnly).toBe(false);
  expect(f.host.get(panelClass).hidden).toBe(true);
  expect(write).not.toHaveBeenCalled();
  f.stop();
});

it("keeps unsent notes exportable in the older copy after a 401 and a fresh login", async () => {
  const old = await session();
  const sync = articleAnnotationStore(db, binding, ref, text, guard);
  await sync.consent(0, { op: "enable", token: crypto.randomUUID() });
  await store.change(add);
  const checkpoint = await sync.read();
  old.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
  const result = await deliverAnnotations({
    session: {
      identity,
      binding,
      check: guard,
      signal: new AbortController().signal,
    },
    ref,
    text,
    store: sync,
    checkpoint,
    committed: vi.fn(),
  });
  expect(result).toMatchObject({ status: "sign-in", checkpoint });
  expect(old.fetch).toHaveBeenCalledTimes(2);
  const fresh = await session(false, {
    ...identity,
    device: "device:" + alternate,
  });
  const selection = () => vi.mocked(showArticles).mock.lastCall?.[2];
  const current = selection();
  expect.assert(current);
  expect(current.binding.local).not.toBe(binding.local);
  expect(current.annotations).toBeDefined();
  const args = [db, current.binding, ref, text, guard] as const;
  expect(await articleHighlightStore(...args).read()).toEqual([]);
  expect((await articleAnnotationStore(...args).read()).token).toBeNull();
  fresh.picker.value = binding.local;
  await fresh.picker.onchange();
  const previous = selection();
  expect.assert(previous);
  expect(previous.binding.local).toBe(binding.local);
  expect(previous.annotations).toBeUndefined();
  const local = articleHighlightStore(db, previous.binding, ref, text, guard);
  expect(
    JSON.parse(await local.exportNotes("Older copy", "json")),
  ).toMatchObject({ highlights: [row] });
  expect(await sync.read()).toEqual(checkpoint);
  expect(fresh.fetch).toHaveBeenCalledOnce();
});
