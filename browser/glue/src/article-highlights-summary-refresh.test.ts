import { afterEach, expect, it, vi } from "vitest";
import { add, checkpoint, row, store } from "./article-highlight-store-fixture";
import { setup } from "./article-highlights-fixture";

const refresh = "Refresh highlights";
const passage = { start: row.start, end: row.end, quote: row.quote };
const draft = "my note 😀";

/** Begin a refresh and leave it waiting while the user can still edit or move focus.
 * @returns Reader with a fresh draft and a concurrent saved note at the same span.
 */
async function refreshing() {
  let pause = false;
  let resume!: () => void;
  const f = setup((actual) => ({
    ...actual,
    read: async () => {
      if (pause)
        await new Promise<void>((resolve) => {
          resume = resolve;
        });
      return actual.read();
    },
  }));
  await vi.waitFor(() => {
    expect(f.host.get("No highlights yet.")).toBeDefined();
  });
  await f.stop.save(passage, "note");
  await store.change(add);
  const before = await checkpoint();
  const input = f.host.get("textarea");
  pause = true;
  const refreshButton = f.host.get(refresh);
  refreshButton.click();
  const finish = async () => {
    resume();
    await vi.waitFor(() => {
      expect(f.host.get(row.note)).toBeDefined();
    });
    expect(await checkpoint()).toEqual(before);
    return f.host.get("textarea");
  };
  return { ...f, input, refreshButton, finish };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("adopts the saved note in an untouched fresh editor without taking focus back from Refresh", async () => {
  const f = await refreshing();
  f.refreshButton.focus();
  const editor = await f.finish();
  expect(f.document.activeElement).toBe(f.refreshButton);
  expect(editor.value).toBe(row.note);
  f.host.get("Save note").click();
  await vi.waitFor(() => {
    expect(f.host.get("Changes saved on this device.")).toBeDefined();
  });
  expect((await store.read())[0]?.note).toBe(row.note);
  f.stop();
});

it.each([draft, ""])(
  "retains an intentional edit %j and live textarea selection through the identity change",
  async (value) => {
    const f = await refreshing();
    f.input.value = draft;
    f.input.dispatchEvent(new Event("input"));
    f.input.value = value;
    f.input.dispatchEvent(new Event("input"));
    const start = Math.min(1, value.length);
    f.input.setSelectionRange(start, value.length, "backward");
    f.input.scrollTop = 7;
    const editor = await f.finish();
    expect(editor.value).toBe(value);
    expect(f.document.activeElement).toBe(editor);
    expect(editor.setSelectionRange).toHaveBeenCalledWith(
      start,
      value.length,
      "backward",
    );
    expect(editor.scrollTop).toBe(7);
    expect(f.host.get(row.note)).toBeDefined();
    f.host.get("Save note").click();
    await vi.waitFor(async () => {
      expect((await store.read())[0]?.note).toBe(value);
    });
    f.stop();
  },
);
