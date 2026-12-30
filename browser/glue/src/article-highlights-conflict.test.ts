import { afterEach, expect, it, vi } from "vitest";
import { add, edit, store, first } from "./article-highlight-store-fixture";
import { setup } from "./article-highlights-fixture";

const conflict =
  "This highlight changed in another opening. Refresh highlights and review the latest note before continuing.";
const draftText = "note from this opening";

/** Add the second exact passage while a different row is being edited.
 * @param fixture - Active reader still owning the original draft revision.
 */
async function addUnrelated(fixture: ReturnType<typeof setup>) {
  fixture.range.startOffset = 13;
  fixture.range.endOffset = 19;
  fixture.document.dispatchEvent(new Event("selectionchange"));
  fixture.host.get("Highlight selection").click();
  await vi.waitFor(() => {
    expect(fixture.host.get(conflict)).toBeDefined();
  });
  expect(await store.read()).toHaveLength(2);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("does not silently rebase a note draft when an unrelated add discovers a concurrent edit", async () => {
  await store.change({ ...add, note: "" });
  const f = setup();
  await vi.waitFor(() => {
    expect(f.host.get("Add note")).toBeDefined();
  });
  f.host.get("Add note").click();
  const original = f.host.get("textarea");
  original.value = draftText;
  original.dispatchEvent(new Event("input"));
  await store.change(edit);
  await addUnrelated(f);
  expect(f.host.get("textarea").value).toBe(draftText);
  const save = f.host.get("Save note");
  expect(save.disabled).toBe(true);
  save.click();
  expect((await store.read()).find((row) => row.id === first)?.note).toBe(
    edit.note,
  );
  f.host.get("Refresh highlights").click();
  await vi.waitFor(() => {
    expect(f.host.get("Save note").disabled).toBe(false);
  });
  expect(f.host.get(edit.note)).toBeDefined();
  expect(f.host.get("textarea").value).toBe(draftText);
  f.host.get("Save note").click();
  await vi.waitFor(async () => {
    expect((await store.read()).find((row) => row.id === first)?.note).toBe(
      draftText,
    );
  });
  f.stop();
});

it("does not silently rebase removal confirmation when an unrelated add discovers a concurrent edit", async () => {
  await store.change(add);
  const f = setup();
  await vi.waitFor(() => {
    expect(f.host.get("Remove highlight")).toBeDefined();
  });
  f.host.get("Remove highlight").click();
  await store.change(edit);
  await addUnrelated(f);
  const confirm = f.host.get("Confirm removal");
  expect(confirm.disabled).toBe(true);
  confirm.click();
  expect(await store.read()).toHaveLength(2);
  f.host.get("Refresh highlights").click();
  await vi.waitFor(() => {
    expect(f.host.get("Confirm removal").disabled).toBe(false);
  });
  expect(f.host.get(edit.note)).toBeDefined();
  f.host.get("Confirm removal").click();
  await vi.waitFor(async () => {
    expect(await store.read()).toHaveLength(1);
  });
  expect((await store.read())[0]?.start).toBe(12);
  f.stop();
});
