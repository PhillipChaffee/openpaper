import { expect, it, vi } from "vitest";
import {
  articleHighlightStore,
  type NoteFormat,
} from "./article-highlight-store";
import * as storage from "./storage";
import {
  add,
  alternate,
  binding,
  checkpoint,
  db,
  edit,
  guard,
  overwrite,
  ref,
  row,
  store,
  text,
} from "./article-highlight-store-fixture";

const title = "Saved article";

it("exports all four formats from the latest verified image without changing storage", async () => {
  await store.change(add);
  const initial = await checkpoint();
  const writes = vi.spyOn(storage, "commitRows");
  expect(await store.exportNotes(title, "text")).toBe(
    `${title}\n\nExcerpt\nrepeat\n\nNote\n${row.note}\n`,
  );
  expect(await checkpoint()).toEqual(initial);
  const markdown = await store.exportNotes(title, "markdown");
  expect(markdown).toBe(
    `# Article notes\n\n\`\`\`\n${title}\n\`\`\`\n\n## Excerpt\n\n\`\`\`\nrepeat\n\`\`\`\n\n### Note\n\n\`\`\`\n${row.note}\n\`\`\`\n`,
  );
  const html = await store.exportNotes(title, "html");
  expect(html).toContain('<h1 dir="auto">Saved article</h1>');
  expect(html).toContain('<blockquote dir="auto">repeat</blockquote>');
  expect(html).toContain('<p dir="auto">literal 🌱 &lt;b&gt;\nאב�</p>');
  expect(html).not.toContain("<b>");
  expect(await checkpoint()).toEqual(initial);
  expect(writes).not.toHaveBeenCalled();
  await store.change(edit);
  const updated = await checkpoint();
  const output = await store.exportNotes(title, "json");
  expect(JSON.parse(output)).toEqual({
    version: 1,
    title,
    article: ref,
    highlights: [{ ...row, note: edit.note, revision: 2 }],
  });
  for (const secret of [
    binding.local,
    binding.remote.server,
    binding.remote.account,
    binding.remote.library,
    binding.device,
    binding.incarnation,
    text,
    row.note,
  ]) {
    expect(output).not.toContain(secret);
  }
  expect(await checkpoint()).toEqual(updated);
  expect(writes).toHaveBeenCalledOnce();
});

it("rejects empty, foreign, corrupt and malformed exports without changing a checkpoint", async () => {
  await expect(store.exportNotes(title, "json")).rejects.toBeDefined();
  await store.change(add);
  const saved = await checkpoint();
  const other = articleHighlightStore(
    db,
    binding,
    { ...ref, item: "item:" + alternate },
    text,
    guard,
  );
  await expect(other.exportNotes(title, "json")).rejects.toBeDefined();
  for (const args of [
    ["\ud800", "text"],
    [title, "\udc00"],
    [title, "pdf"],
    [title, 42],
    [42, "text"],
  ]) {
    await expect(
      store.exportNotes(...(args as [string, NoteFormat])),
    ).rejects.toBeDefined();
    expect(await checkpoint()).toEqual(saved);
  }
  const corrupt = String(saved.values[0]).replace(
    ref.item,
    "item:" + alternate,
  );
  await overwrite(corrupt);
  const damaged = await checkpoint();
  await expect(store.exportNotes(title, "json")).rejects.toBeDefined();
  expect(await checkpoint()).toEqual(damaged);
});

it("guards the scoped read before and after awaiting storage", async () => {
  await store.change(add);
  let active = true;
  const selected = articleHighlightStore(db, binding, ref, text, () => {
    if (!active) throw Error("Retired");
  });
  const realRead = storage.readCheckpoint;
  const reads = vi.spyOn(storage, "readCheckpoint");
  active = false;
  await expect(selected.exportNotes(title, "text")).rejects.toThrow("Retired");
  expect(reads).not.toHaveBeenCalled();
  active = true;
  reads.mockImplementationOnce(async (...args) => {
    const result = await realRead(...args);
    active = false;
    return result;
  });
  await expect(selected.exportNotes(title, "text")).rejects.toThrow("Retired");
  expect(reads).toHaveBeenCalledOnce();
  active = true;
  expect(await selected.exportNotes(title, "text")).toContain(row.note);
});
