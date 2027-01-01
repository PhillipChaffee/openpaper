import { afterEach, expect, it, vi } from "vitest";
import { article_highlights } from "../../../target/browser-store/openpaper_browser";
import { articleHighlightStore } from "./article-highlight-store";
import {
  binding,
  db,
  digest,
  guard,
  ref,
  scope,
} from "./article-highlight-store-fixture";
import { setup } from "./article-highlights-fixture";
import { commitRows, readCheckpoint } from "./storage";

const bytesMessage =
  "This article has no room for that change. Shorten a note or remove a highlight.";
const countMessage =
  "This article has reached its highlight limit. Remove a highlight to add another.";
const save = "Save note";

/** Seed a valid article exactly at one of the two aggregate limits.
 * @param limit - Number of single-byte excerpts, with notes filling the byte budget for 64.
 * @returns Mounted reader and a probe for changes to the saved image.
 */
async function fullArticle(limit: 64 | 512) {
  const text = "x".repeat(520);
  const reference = { ...ref, digest: await digest(text) };
  const keys = [...scope.slice(0, -1), reference.digest];
  const empty = JSON.parse(
    article_highlights(
      JSON.stringify(binding),
      JSON.stringify(reference),
      text,
      "",
      '{"op":"show"}',
    ),
  ) as { image: string };
  const records = Array.from({ length: limit }, (_, start) => ({
    id: "annotation:" + crypto.randomUUID(),
    revision: 1,
    start,
    end: start + 1,
    note: limit === 64 ? "y".repeat(16383) : "",
  }));
  const image = JSON.stringify({
    ...(JSON.parse(empty.image) as object),
    records,
  });
  await commitRows(db, keys, { expected: 0, rows: [["image", image]] });
  const read = () => readCheckpoint(db, keys, ["image"]);
  const store = articleHighlightStore(db, binding, reference, text, guard);
  const fixture = setup(undefined, { text, ref: reference });
  await vi.waitFor(() => {
    expect(fixture.host.get(String(limit) + " highlights")).toBeDefined();
  });
  return { ...fixture, read, store };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  [512, countMessage],
  [64, bytesMessage],
] as const)(
  "explains a rejected addition at %i highlights in both status regions",
  async (limit, message) => {
    const f = await fullArticle(limit);
    const before = await f.read();
    f.host.get("Highlight selection").click();
    await vi.waitFor(() => {
      expect(f.host.get("article-highlight-context").get("p").textContent).toBe(
        message,
      );
    });
    expect(f.host.get("article-highlights-status").textContent).toBe(message);
    expect(await f.read()).toEqual(before);
    f.stop();
  },
);

it("keeps a draft that exceeds the combined byte limit and accepts an immediate correction", async () => {
  const f = await fullArticle(64);
  const before = await f.read();
  f.host.get("Edit note").click();
  const editor = f.host.get("textarea");
  const draft = "z".repeat(16384);
  editor.value = draft;
  editor.dispatchEvent(new Event("input"));
  f.host.get(save).click();
  await vi.waitFor(() => {
    expect(f.host.get("article-highlights-status").textContent).toBe(
      bytesMessage,
    );
  });
  expect(await f.read()).toEqual(before);
  expect(f.host.get("article-highlight-editor").get("p").textContent).toBe(
    bytesMessage,
  );
  expect(editor.value).toBe(draft);
  expect(editor.readOnly).toBe(false);
  editor.value = "shorter";
  editor.dispatchEvent(new Event("input"));
  f.host.get(save).click();
  await vi.waitFor(() => {
    expect(f.host.get("Changes saved on this device.")).toBeDefined();
  });
  expect((await f.store.read())[0]?.note).toBe("shorter");
  f.stop();
});
