import { afterEach, expect, it, vi } from "vitest";
import {
  add,
  checkpoint,
  edit,
  row,
  store,
} from "./article-highlight-store-fixture";
import { setup } from "./article-highlights-fixture";

const first = { start: 2, end: 8, quote: "repeat" };
const second = { start: 12, end: 18, quote: "repeat" };
const emoji = { start: 0, end: 1, quote: "😀" };
const disclosure = "article-highlights";
const saveNote = "Save note";
const refresh = "Refresh highlights";
const status = "article-highlights-status";
const draft = "<b>my literal note 😀</b>";

/** Wait for initial hydration of the local highlight image.
 * @param fixture - Reader and store for the current test.
 */
async function ready(fixture: ReturnType<typeof setup>) {
  await vi.waitFor(() => {
    expect(fixture.host.get("article-highlights-count").textContent).not.toBe(
      "",
    );
  });
}

/** Enter a literal draft through the editor's usual input event.
 * @param fixture - Reader with a note draft open.
 * @param value - Unsaved text to enter.
 */
function typeNote(fixture: ReturnType<typeof setup>, value: string) {
  const input = fixture.host.get("textarea");
  input.value = value;
  input.dispatchEvent(new Event("input"));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("adds the supplied scalar span independently of native selection and deduplicates it", async () => {
  const f = setup();
  await ready(f);
  const selection = vi.spyOn(f.document, "getSelection");
  expect(await f.stop.save(second, "highlight")).toContain("saved");
  expect(await f.stop.save(emoji, "highlight")).toContain("saved");
  const saved = await checkpoint();
  expect(await f.stop.save(second, "highlight")).toContain(
    "Already highlighted",
  );
  expect(await checkpoint()).toEqual(saved);
  expect(await store.read()).toMatchObject([emoji, second]);
  expect(selection).not.toHaveBeenCalled();
  expect(f.selection.removeAllRanges).not.toHaveBeenCalled();
  expect(f.navigation.seek).not.toHaveBeenCalled();
  f.stop();
});

it("rejects invalid ranges and mismatched literal text before opening a note or writing", async () => {
  const f = setup();
  await ready(f);
  const before = await checkpoint();
  for (const span of [
    { ...first, start: -1 },
    { ...first, start: 2.5 },
    { ...first, end: Number.NaN },
    { ...first, end: Number.MAX_SAFE_INTEGER + 1 },
    { ...second, end: 19 },
    { ...first, end: 2, quote: "" },
    { ...first, start: 8, end: 2 },
    { ...first, quote: "Repeat" },
    { ...emoji, end: 2 },
    { ...emoji, quote: "\ud83d" },
  ]) {
    for (const kind of ["highlight", "note"] as const)
      expect(await f.stop.save(span, kind)).toMatch(/passage/i);
  }
  expect(() => f.host.get("textarea")).toThrow();
  expect(await checkpoint()).toEqual(before);
  f.stop();
});

it("keeps a fresh note local across refresh and cancel, then commits it with the highlight once", async () => {
  const f = setup();
  await ready(f);
  const before = await checkpoint();
  await f.stop.save(second, "note");
  expect(f.host.get(disclosure).open).toBe(true);
  expect(f.host.get("blockquote").textContent).toBe(second.quote);
  expect(f.document.activeElement).toBe(f.host.get("textarea"));
  typeNote(f, draft);
  f.host.get(disclosure).open = false;
  f.body.focus();
  await f.stop.save(second, "note");
  expect(f.host.get(disclosure).open).toBe(true);
  expect(f.document.activeElement).toBe(f.host.get("textarea"));
  expect(f.host.get("textarea").value).toBe(draft);
  expect(await f.stop.save(first, "note")).toMatch(/draft|finish/i);
  f.host.get(refresh).click();
  await vi.waitFor(() => {
    expect(f.host.get(status).textContent).toContain("refreshed");
  });
  expect(f.host.get("textarea").value).toBe(draft);
  expect(await checkpoint()).toEqual(before);
  f.host.get("Cancel").click();
  expect(() => f.host.get("textarea")).toThrow();
  expect(await checkpoint()).toEqual(before);
  await f.stop.save(second, "note");
  typeNote(f, draft);
  f.host.get(saveNote).click();
  f.host.get(saveNote).click();
  await vi.waitFor(() => {
    expect(f.host.get(draft)).toBeDefined();
  });
  expect(await store.read()).toMatchObject([
    { ...second, note: draft, revision: 1 },
  ]);
  expect((await checkpoint()).generation).toBe(before.generation + 1);
  f.stop();
});

it("opens a saved note from another tab and retains its original revision through a conflicting save", async () => {
  const f = setup();
  await ready(f);
  await store.change(add);
  await f.stop.save(first, "note");
  expect(f.host.get("textarea").value).toBe(row.note);
  expect(f.document.activeElement).toBe(f.host.get("textarea"));
  typeNote(f, draft);
  await store.change(edit);
  f.host.get(saveNote).click();
  await vi.waitFor(() => {
    expect(f.host.get(status).textContent).toContain("out of date");
  });
  expect((await store.read())[0]?.note).toBe(edit.note);
  expect(f.host.get("textarea").value).toBe(draft);
  f.stop();
});

it("keeps the fresh draft's passage unsaved through selection and summary highlight actions", async () => {
  const f = setup();
  await ready(f);
  await f.stop.save(first, "note");
  typeNote(f, draft);
  const before = await checkpoint();
  expect(await f.stop.save(first, "highlight")).toMatch(/draft|finish/i);
  f.host.get("Highlight selection").click();
  await vi.waitFor(() => {
    expect(
      f.host.get("article-highlight-context").get("p").textContent,
    ).toMatch(/draft|finish/i);
  });
  expect(f.host.get("textarea").value).toBe(draft);
  expect(await checkpoint()).toEqual(before);
  f.stop();
});

it("keeps a fresh draft when another tab saves the span so explicit refresh can show the saved note", async () => {
  const f = setup();
  await ready(f);
  await f.stop.save(first, "note");
  typeNote(f, draft);
  await store.change(add);
  const before = await checkpoint();
  f.host.get(saveNote).click();
  await vi.waitFor(() => {
    expect(f.host.get(status).textContent).toContain("out of date");
  });
  expect(await checkpoint()).toEqual(before);
  f.host.get(refresh).click();
  await vi.waitFor(() => {
    expect(f.host.get(row.note)).toBeDefined();
  });
  expect(f.host.get("textarea").value).toBe(draft);
  expect(await checkpoint()).toEqual(before);
  f.host.get(saveNote).click();
  await vi.waitFor(async () => {
    expect(await store.read()).toEqual([{ ...row, revision: 2, note: draft }]);
  });
  f.stop();
});

it("requires explicit review when a passive list update finds a duplicate of the draft", async () => {
  const f = setup();
  await ready(f);
  await f.stop.save(first, "note");
  typeNote(f, draft);
  await store.change(add);
  expect(await f.stop.save(second, "highlight")).toContain("saved");
  expect(f.host.get(saveNote).disabled).toBe(true);
  expect(f.host.get("textarea").value).toBe(draft);
  const before = await checkpoint();
  f.host.get(saveNote).click();
  expect(await checkpoint()).toEqual(before);
  f.host.get(refresh).click();
  await vi.waitFor(() => {
    expect(f.host.get(saveNote).disabled).toBe(false);
  });
  expect(f.host.get(row.note)).toBeDefined();
  expect(f.host.get("textarea").value).toBe(draft);
  expect(await checkpoint()).toEqual(before);
  f.stop();
});

it.each(["body", "scope", "navigation", "stop"])(
  "rejects retained summary actions after retiring the %s",
  async (retirement) => {
    const f = setup();
    await ready(f);
    const before = await checkpoint();
    if (retirement === "body") f.body.firstChild = {};
    if (retirement === "navigation") f.navigation.text = "another article";
    if (retirement === "scope") f.current.mockReturnValue(false);
    if (retirement === "stop") f.stop();
    expect(await f.stop.save(first, "note")).toMatch(/article|passage/i);
    expect(await f.stop.save(first, "highlight")).toMatch(/article|passage/i);
    expect(() => f.host.get("textarea")).toThrow();
    expect(await checkpoint()).toEqual(before);
    f.stop();
  },
);

it("pins the caller's coordinates across the note lookup and refuses actions during the read", async () => {
  let reads = 0;
  let finish!: () => void;
  const f = setup((actual) => ({
    ...actual,
    read: async () => {
      if (reads++)
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      return actual.read();
    },
  }));
  await ready(f);
  const span = { ...first };
  const opening = f.stop.save(span, "note");
  Object.assign(span, second);
  expect(await f.stop.save(second, "highlight")).toMatch(/loading|saving/i);
  finish();
  await opening;
  typeNote(f, draft);
  f.host.get(saveNote).click();
  await vi.waitFor(async () => {
    expect(await store.read()).toMatchObject([{ ...first, note: draft }]);
  });
  f.stop();
});

it("keeps a fresh draft editable after it exceeds the individual UTF-8 note limit", async () => {
  const f = setup();
  await ready(f);
  await f.stop.save(emoji, "note");
  const before = await checkpoint();
  const long = "😀".repeat(4097);
  typeNote(f, long);
  f.host.get(saveNote).click();
  await vi.waitFor(() => {
    expect(f.host.get(status).textContent).toContain("Shorten the note");
  });
  expect(f.host.get("textarea").value).toBe(long);
  expect(await checkpoint()).toEqual(before);
  typeNote(f, draft);
  f.host.get(saveNote).click();
  await vi.waitFor(async () => {
    expect(await store.read()).toMatchObject([{ ...emoji, note: draft }]);
  });
  f.stop();
});
