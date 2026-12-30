import { afterEach, expect, it, vi } from "vitest";
import { text, store, row, add } from "./article-highlight-store-fixture";
import { setup, Plaintext } from "./article-highlights-fixture";
const removalLabel = "Remove highlight";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("offers and saves an exact selection only after a deliberate click, then reopens it", async () => {
  const f = setup();
  await vi.waitFor(() => {
    expect(f.host.get("No highlights yet.")).toBeDefined();
  });
  f.document.dispatchEvent(new Event("selectionchange"));
  expect(await store.read()).toEqual([]);
  f.host.get("Highlight selection").click();
  await vi.waitFor(async () => {
    expect(await store.read()).toEqual([
      expect.objectContaining({ start: 2, end: 8, quote: "repeat", note: "" }),
    ]);
  });
  expect(f.body.firstChild).toEqual(new Plaintext(text));
  expect(f.navigation.seek).not.toHaveBeenCalled();
  f.stop();
  const fresh = setup();
  await vi.waitFor(() => {
    expect(fresh.host.get("repeat")).toBeDefined();
  });
  fresh.host.get("Jump to passage").click();
  expect(fresh.navigation.seek).toHaveBeenCalledWith(2);
  fresh.stop();
});

it("retains exact edited notes and cancels a removal until confirmed", async () => {
  await store.change(add);
  const f = setup();
  await vi.waitFor(() => {
    expect(f.host.get("Edit note")).toBeDefined();
  });
  f.host.get("Edit note").click();
  const input = f.host.get("textarea");
  input.value = "<em>literal</em> 😀\nאב";
  input.dispatchEvent(new Event("input"));
  f.host.get("Save note").click();
  await vi.waitFor(async () => {
    expect(await store.read()).toEqual([
      { ...row, revision: 2, note: input.value },
    ]);
  });
  await vi.waitFor(() => {
    expect(f.host.get(removalLabel)).toBeDefined();
  });
  f.host.get(removalLabel).click();
  f.host.get("Cancel").click();
  expect(await store.read()).toHaveLength(1);
  f.host.get(removalLabel).click();
  f.host.get("Confirm removal").click();
  await vi.waitFor(async () => {
    expect(await store.read()).toEqual([]);
  });
  expect(f.navigation.seek).not.toHaveBeenCalled();
  f.stop();
});
