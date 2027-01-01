import { afterEach, expect, it, vi } from "vitest";
import {
  store,
  row,
  add,
  edit,
  first,
} from "./article-highlight-store-fixture";
import { setup } from "./article-highlights-fixture";
import type { Highlight } from "./article-highlight-store";

const actionLabel = "Highlight selection";
const emptyLabel = "No highlights yet.";
const refreshLabel = "Refresh highlights";
const editLabel = "Edit note";
const saveLabel = "Save note";
const draftText = "My unsaved draft 😀";
const saveFailure =
  "Could not save highlights. Your changes may be out of date. Use Refresh highlights before retrying.";
const refreshSuccess = "Highlights refreshed. Review any unsaved draft.";
const unavailable =
  "Could not load highlights. Use Refresh highlights to try again.";

/** Enter a draft through the actual multiline editor without submitting it.
 * @param fixture - Mounted reader with one checked saved highlight.
 * @param value - Literal unsaved user text.
 * @returns The original editable control.
 */
async function draft(fixture: ReturnType<typeof setup>, value: string) {
  await vi.waitFor(() => {
    expect(fixture.host.get(editLabel)).toBeDefined();
  });
  fixture.host.get(editLabel).click();
  const input = fixture.host.get("textarea");
  input.value = value;
  input.dispatchEvent(new Event("input"));
  return input;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("does not report a save or publish marks before the local transaction settles", async () => {
  let finish!: () => void;
  const f = setup((actual) => ({
    ...actual,
    change: async (action) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return actual.change(action);
    },
  }));
  await vi.waitFor(() => {
    expect(f.host.get(emptyLabel)).toBeDefined();
  });
  const action = f.host.get(actionLabel);
  action.click();
  expect(f.host.get("Saving highlight…")).toBeDefined();
  action.click();
  expect(await store.read()).toEqual([]);
  f.host.get(refreshLabel).click();
  expect(
    f.host.get("Highlights are loading or saving. Try again shortly."),
  ).toBeDefined();
  finish();
  await vi.waitFor(() => {
    expect(f.host.get("Highlight saved on this device.")).toBeDefined();
  });
  expect(await store.read()).toHaveLength(1);
  f.stop();
});

it("retains a stale draft and only adopts the fresh revision after explicit refresh", async () => {
  await store.change(add);
  const f = setup();
  const input = await draft(f, draftText);
  await store.change(edit);
  f.host.get(saveLabel).click();
  await vi.waitFor(() => {
    expect(f.host.get(saveFailure)).toBeDefined();
  });
  expect(input.value).toBe(draftText);
  expect((await store.read())[0]?.note).toBe(edit.note);
  f.host.get(saveLabel).click();
  await vi.waitFor(() => {
    expect(
      f.host.get("Refresh highlights before making another change."),
    ).toBeDefined();
  });
  f.host.get(refreshLabel).click();
  await vi.waitFor(() => {
    expect(f.host.get(refreshSuccess)).toBeDefined();
  });
  expect(f.host.get(edit.note)).toBeDefined();
  expect(f.host.get("textarea").value).toBe(draftText);
  f.host.get(saveLabel).click();
  await vi.waitFor(async () => {
    expect(await store.read()).toEqual([
      { ...row, revision: 3, note: draftText },
    ]);
  });
  f.stop();
});

it("keeps a draft copyable if the highlighted passage was removed in another opening", async () => {
  await store.change(add);
  const f = setup();
  await draft(f, draftText);
  await store.change({ op: "remove", id: first, revision: 1 });
  f.host.get(refreshLabel).click();
  await vi.waitFor(() => {
    expect(
      f.host.get(
        "This highlight was removed. You can copy your draft or cancel.",
      ),
    ).toBeDefined();
  });
  expect(f.host.get("textarea").value).toBe(draftText);
  expect(f.host.get(saveLabel).disabled).toBe(true);
  f.host.get("Cancel").click();
  expect(f.host.get("Highlights and notes").focus).toHaveBeenCalled();
  expect(await store.read()).toEqual([]);
  f.stop();
});

it("recovers from unavailable storage without treating the failed load as an empty image", async () => {
  let fail = true;
  const f = setup((actual) => {
    if (fail) throw Error("Storage unavailable");
    return actual;
  });
  await vi.waitFor(() => {
    expect(f.host.get(unavailable)).toBeDefined();
  });
  f.host.get(actionLabel).click();
  await vi.waitFor(() => {
    expect(
      f.host.get("Refresh highlights before making another change."),
    ).toBeDefined();
  });
  expect(await store.read()).toEqual([]);
  fail = false;
  f.host.get(refreshLabel).click();
  await vi.waitFor(() => {
    expect(f.host.get(refreshSuccess)).toBeDefined();
  });
  expect(f.host.get(emptyLabel)).toBeDefined();
  f.stop();
});

it("reports a rejected add and keeps the previous article readable", async () => {
  const f = setup((actual) => ({
    ...actual,
    change: () => Promise.reject(Error("quota")),
  }));
  await vi.waitFor(() => {
    expect(f.host.get(emptyLabel)).toBeDefined();
  });
  f.host.get(actionLabel).click();
  await vi.waitFor(() => {
    expect(
      f.host.get(
        "Could not save highlight. Refresh highlights before retrying.",
      ),
    ).toBeDefined();
  });
  expect(await store.read()).toEqual([]);
  expect(f.navigation.seek).not.toHaveBeenCalled();
  f.stop();
});

it("retires a delayed read before it can publish notes to an expired opening", async () => {
  await store.change(add);
  let finish!: (value: Highlight[]) => void;
  const f = setup((actual) => ({
    ...actual,
    read: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  }));
  expect(f.host.get("Loading highlights…")).toBeDefined();
  f.current.mockReturnValue(false);
  finish([row]);
  await vi.waitFor(() => {
    expect(() => f.host.get(editLabel)).toThrow();
  });
  f.stop();
  expect(f.host.get("article-highlights").hidden).toBe(true);
  expect(await store.read()).toEqual([row]);
});

it("does not commit a delayed write after the selected account is retired", async () => {
  let finish!: () => void;
  const f = setup((actual) => ({
    ...actual,
    change: async (action) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return actual.change(action);
    },
  }));
  await vi.waitFor(() => {
    expect(f.host.get(emptyLabel)).toBeDefined();
  });
  f.host.get(actionLabel).click();
  f.current.mockReturnValue(false);
  f.stop();
  finish();
  await vi.waitFor(async () => {
    expect(await store.read()).toEqual([]);
  });
});

it("clears a note without removing its highlight and cancels without another write", async () => {
  await store.change(add);
  const f = setup();
  await draft(f, "");
  f.host.get(saveLabel).click();
  await vi.waitFor(async () => {
    expect(await store.read()).toEqual([{ ...row, revision: 2, note: "" }]);
  });
  await vi.waitFor(() => {
    expect(f.host.get("Add note")).toBeDefined();
  });
  f.host.get("Add note").click();
  f.host.get("Cancel").click();
  expect(await store.read()).toEqual([{ ...row, revision: 2, note: "" }]);
  expect(f.navigation.seek).not.toHaveBeenCalled();
  f.stop();
});
