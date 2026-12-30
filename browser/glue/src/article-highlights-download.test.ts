import { afterEach, expect, it, vi } from "vitest";
import { add, edit, first, store } from "./article-highlight-store-fixture";
import { Plaintext, setup } from "./article-highlights-fixture";

const downloadClass = "highlight-download";
const exportLabel = "Export notes";
const failure = "Unable to export notes. Please try again.";
const title = "Saved study title 😀";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("shows download controls with saved rows, exports fresh notes only and preserves the format", async () => {
  const create = vi.spyOn(URL, "createObjectURL");
  const f = setup();
  await vi.waitFor(() => {
    expect(f.host.get("No highlights yet.")).toBeDefined();
  });
  const panel = f.host.get(downloadClass);
  expect(panel.hidden).toBe(true);
  f.host.get("Highlight selection").click();
  await vi.waitFor(() => {
    expect(panel.hidden).toBe(false);
  });
  const format = panel.get("select");
  format.value = "json";
  f.host.get("Add note").click();
  const draft = f.host.get("textarea");
  draft.value = "Unsaved draft";
  draft.dispatchEvent(new Event("input"));
  expect(f.host.get("Exports include only saved notes.")).toBeDefined();
  const saved = (await store.read())[0];
  if (!saved) throw Error("Missing saved highlight");
  await store.change({ ...edit, id: saved.id });
  expect(create).not.toHaveBeenCalled();
  await panel.get(exportLabel).onclick?.();
  const blob = create.mock.calls[0]?.[0] as Blob;
  expect(await blob.text()).toBe(await store.exportNotes(title, "json"));
  expect(await blob.text()).not.toContain(draft.value);
  f.host.get("Refresh highlights").click();
  await vi.waitFor(() => {
    expect(f.host.get(edit.note)).toBeDefined();
  });
  expect(format.value).toBe("json");
  f.host.get("Cancel").click();
  f.host.get("Remove highlight").click();
  f.host.get("Confirm removal").click();
  await vi.waitFor(() => {
    expect(panel.hidden).toBe(true);
  });
  expect(format.value).toBe("json");
  f.stop();
});

it("announces only an export failure and retries with the checked store", async () => {
  await store.change(add);
  const create = vi.spyOn(URL, "createObjectURL");
  const exportNotes = vi
    .fn(store.exportNotes)
    .mockRejectedValueOnce(Error("private scope"));
  const f = setup((actual) => ({ ...actual, exportNotes }));
  await vi.waitFor(() => {
    expect(f.host.get("Edit note")).toBeDefined();
  });
  const panel = f.host.get(downloadClass);
  await vi.waitFor(() => {
    expect(panel.hidden).toBe(false);
  });
  await panel.get(exportLabel).onclick?.();
  expect(panel.get(failure)).toBeDefined();
  expect(f.host.get("article-highlights-status").textContent).toBe("");
  expect(create).not.toHaveBeenCalled();
  await panel.get(exportLabel).onclick?.();
  expect(() => panel.get(failure)).toThrow();
  expect(create).toHaveBeenCalledOnce();
  expect(exportNotes).toHaveBeenLastCalledWith(title, "text");
  await store.change({ op: "remove", id: first, revision: 1 });
  await panel.get(exportLabel).onclick?.();
  expect(panel.get(failure)).toBeDefined();
  expect(create).toHaveBeenCalledOnce();
  f.stop();
});

it.each(["retire", "replace", "stop"])(
  "discards a pending download if the article changes (%s)",
  async (kind) => {
    await store.change(add);
    const create = vi.spyOn(URL, "createObjectURL");
    let resolve!: (value: string) => void;
    const f = setup((actual) => ({
      ...actual,
      exportNotes: () =>
        new Promise((complete) => {
          resolve = complete;
        }),
    }));
    await vi.waitFor(() => {
      expect(f.host.get("Edit note")).toBeDefined();
    });
    const panel = f.host.get(downloadClass);
    await vi.waitFor(() => {
      expect(panel.hidden).toBe(false);
    });
    const pending = panel.get(exportLabel).onclick?.();
    if (kind === "retire") f.current.mockReturnValue(false);
    if (kind === "replace")
      f.body.firstChild = new Plaintext(f.body.textContent);
    if (kind === "stop") f.stop();
    resolve("stale notes");
    await pending;
    expect(create).not.toHaveBeenCalled();
    f.stop();
  },
);
