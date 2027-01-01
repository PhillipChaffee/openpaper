import { expect, it, vi } from "vitest";
import {
  another,
  binding,
  deferred,
  doc,
  first,
  page,
  search,
  second,
  setup,
} from "./notes-shelf-fixture";

it("starts only on a deliberate show and groups literal text by exact article reference in feed order", async () => {
  const { shelf, element, hits, status } = setup();
  expect(element.hidden).toBe(true);
  await shelf.refresh();
  expect(search).not.toHaveBeenCalled();
  search.mockResolvedValueOnce(page([first, second, another]));
  await shelf.show();
  expect(search).toHaveBeenCalledWith(
    { database: "reader", binding, query: "", offset: 0 },
    shelf.element,
    expect.any(AbortSignal),
    expect.any(Function),
  );
  expect(element.hidden).toBe(false);
  expect(element.find("h3").map((node) => node.textContent)).toEqual([
    first.title,
    another.title,
  ]);
  expect(element.find("blockquote").map((node) => node.textContent)).toEqual([
    first.highlight.quote,
    second.highlight.quote,
    another.highlight.quote,
  ]);
  expect(element.find("blockquote")[0]?.attributes.get("dir")).toBe("auto");
  expect(
    element
      .find("p")
      .filter((node) => node.textContent === first.highlight.note),
  ).toHaveLength(2);
  expect(element.find("img")).toEqual([]);
  expect(element.find("script")).toEqual([]);
  expect(hits()).toHaveLength(3);
  expect(status()).toContain("3");
});

it("submits explicit queries, aborts old work and ignores its late results and errors", async () => {
  const { shelf, submit, hits, find, status } = setup();
  const initial = deferred();
  const a = shelf.show();
  find("input").value = "unsubmitted";
  expect(search).toHaveBeenCalledTimes(1);
  const outdated = deferred();
  const b = submit("first query");
  expect(search.mock.calls[0]?.[2].aborted).toBe(true);
  search.mockResolvedValueOnce(page([second]));
  await submit("latest query");
  expect(search.mock.calls[1]?.[2].aborted).toBe(true);
  initial.resolve(page([first]));
  outdated.reject(Error("private error"));
  await Promise.all([a, b]);
  expect(hits()).toHaveLength(1);
  expect(status()).not.toContain("private");
  expect(find("blockquote").textContent).toBe(second.highlight.quote);
});

it("retires pending and detached results as well as callbacks from a hidden activation", async () => {
  const { shelf, element, root, hits, current, find, openPassage } = setup();
  search.mockResolvedValueOnce(page());
  await shelf.show();
  const oldHit = hits()[0]?.onclick;
  const oldForm = find("form");
  const oldSubmit = oldForm.onsubmit;
  const waiting = deferred();
  const pending = shelf.refresh();
  shelf.hide();
  expect(search.mock.calls[1]?.[2].aborted).toBe(true);
  expect(element.hidden).toBe(true);
  expect(element.children).toEqual([]);
  expect(oldForm.onsubmit).toBeNull();
  await oldSubmit({ preventDefault: vi.fn() });
  await oldHit?.();
  expect(search).toHaveBeenCalledTimes(2);
  expect(openPassage).not.toHaveBeenCalled();
  waiting.resolve(page());
  await pending;
  const retired = deferred();
  const reopened = shelf.show();
  current.mockReturnValue(false);
  root.replaceChildren();
  retired.resolve(page());
  await reopened;
  expect(hits()).toHaveLength(0);
});

it("distinguishes an empty shelf, no matches, invalid queries, partial results and a retry", async () => {
  const { shelf, submit, status, button } = setup();
  search.mockResolvedValueOnce(page([]));
  await shelf.show();
  expect(status()).toContain("No saved");
  search.mockResolvedValueOnce(page([]));
  await submit("absent");
  expect(status()).toContain("No matching");
  search.mockResolvedValueOnce(undefined);
  await submit('"unclosed');
  expect(status()).toContain("32");
  expect(status()).toContain("1024");
  search.mockRejectedValueOnce(Error("private raw error"));
  await submit("test");
  expect(status()).toContain("unavailable");
  expect(status()).not.toContain("private");
  search.mockResolvedValueOnce(page([first], false, true));
  await button("Retry").onclick();
  expect(status()).toContain("Some");
});

it("pages by the worker's more marker, resets on download and clears the submitted query", async () => {
  const { shelf, button, submit, find, hits } = setup();
  search.mockResolvedValueOnce(page());
  await shelf.show();
  search.mockResolvedValueOnce(
    page(
      Array.from({ length: 24 }, () => first),
      true,
    ),
  );
  await submit("private");
  expect(button("Previous").disabled).toBe(true);
  expect(button("Next").disabled).toBe(false);
  search.mockResolvedValueOnce(page([second]));
  await button("Next").onclick();
  expect(search.mock.lastCall?.[0]).toMatchObject({
    query: "private",
    offset: 24,
  });
  expect(button("Next").disabled).toBe(true);
  search.mockResolvedValueOnce(page([another]));
  await button("Previous").onclick();
  expect(search.mock.lastCall?.[0].offset).toBe(0);
  find("input").value = "draft";
  search.mockResolvedValueOnce(page());
  await shelf.refresh();
  expect(search.mock.lastCall?.[0].query).toBe("private");
  search.mockResolvedValueOnce(page([]));
  await button("Clear").onclick();
  expect(search.mock.lastCall?.[0].query).toBe("");
  expect(find("input").value).toBe("");
  expect(hits()).toHaveLength(0);
});

it("retains results and a generic message after a failed or throwing open", async () => {
  const { shelf, hits, openPassage, status } = setup();
  search.mockResolvedValueOnce(page());
  await shelf.show();
  openPassage.mockResolvedValueOnce(false);
  await hits()[0]?.onclick();
  expect(status()).toContain("unavailable");
  expect(hits()).toHaveLength(1);
  const failed = openPassage.mock.lastCall?.[0];
  expect(failed?.current()).toBe(false);
  failed?.restoreFocus();
  expect(search).toHaveBeenCalledOnce();
  openPassage.mockRejectedValueOnce(Error("private"));
  await hits()[0]?.onclick();
  expect(status()).toContain("unavailable");
  expect(status()).not.toContain("private");
  expect(openPassage.mock.lastCall?.[0]).toMatchObject({
    ref: first.ref,
    id: first.highlight.id,
  });
});

it("fences obsolete opens and rereads the exact hit before returning focus after an edit", async () => {
  const { shelf, element, root, hits, openPassage, status } = setup();
  search.mockResolvedValueOnce(page([first, second]));
  await shelf.show();
  let fail!: (value: boolean) => void;
  openPassage.mockReturnValueOnce(
    new Promise((yes) => {
      fail = yes;
    }),
  );
  const outdated = hits()[0]?.onclick();
  const old = openPassage.mock.lastCall?.[0];
  openPassage.mockResolvedValueOnce(true);
  await hits()[1]?.onclick();
  const latest = openPassage.mock.lastCall?.[0];
  expect(old?.current()).toBe(false);
  expect(latest?.current()).toBe(true);
  root.replaceChildren();
  fail(false);
  await outdated;
  expect(status()).not.toContain("unavailable");
  root.append(element);
  const edited = {
    ...second,
    highlight: { ...second.highlight, note: "Edited" },
  };
  search.mockResolvedValueOnce(page([first, edited]));
  const before = hits()[1];
  latest?.restoreFocus();
  await vi.waitFor(() => {
    expect(hits()[1]).not.toBe(before);
  });
  expect(hits()[1]?.focus).toHaveBeenCalled();
  expect(hits()[1]?.scrollIntoView).not.toHaveBeenCalled();
  expect(search.mock.lastCall?.[0].offset).toBe(0);
});

it("backs out of an emptied last page after a deletion and respects newer focus during the reread", async () => {
  const { shelf, openPassage, button, hits, find } = setup();
  search.mockResolvedValueOnce(
    page(
      Array.from({ length: 24 }, () => first),
      true,
    ),
  );
  await shelf.show();
  search.mockResolvedValueOnce(page([second]));
  await button("Next").onclick();
  openPassage.mockResolvedValueOnce(true);
  await hits()[0]?.onclick();
  const opened = openPassage.mock.lastCall?.[0];
  const reload = deferred();
  search.mockResolvedValueOnce(page([first]));
  opened?.restoreFocus();
  find("input").focus();
  reload.resolve(page([]));
  await vi.waitFor(() => {
    expect(search.mock.lastCall?.[0].offset).toBe(0);
  });
  expect(search.mock.lastCall?.[0].offset).toBe(0);
  expect(doc.activeElement).toBe(find("input"));
  expect(hits()).toHaveLength(1);
});

it("discards overlong and malformed worker pages rather than exposing them", async () => {
  const { shelf, submit, status, hits } = setup();
  search.mockResolvedValueOnce(page(Array.from({ length: 25 }, () => first)));
  await shelf.show();
  expect(status()).toContain("unavailable");
  const oversized = {
    ...first,
    highlight: { ...first.highlight, quote: "a".repeat(16385) },
  };
  search.mockResolvedValueOnce(page([oversized]));
  await submit("test");
  expect(status()).toContain("unavailable");
  expect(hits()).toHaveLength(0);
});

it("renders capture titles at the Unicode scalar limit and annotation fields at their UTF-8 byte limit", async () => {
  const { shelf, element, find, hits, submit, status } = setup();
  const title = "😀".repeat(1024);
  const quote = "😀".repeat(4096);
  const note = "é".repeat(8192);
  const full = {
    ...first,
    title,
    highlight: { ...first.highlight, quote, note },
  };
  search.mockResolvedValueOnce(page([full]));
  await shelf.show();
  expect(find("h3").textContent).toBe(title);
  expect(find("blockquote").textContent).toBe(quote);
  expect(
    element.find("p").some((paragraph) => paragraph.textContent === note),
  ).toBe(true);
  expect(hits()).toHaveLength(1);
  const overQuote = {
    ...first,
    highlight: { ...first.highlight, quote: quote + "😀" },
  };
  const overNote = {
    ...first,
    highlight: { ...first.highlight, note: note + "é" },
  };
  const overTitle = { ...first, title: title + "😀" };
  for (const row of [overQuote, overNote, overTitle]) {
    search.mockResolvedValueOnce(page([row]));
    await submit("oversized");
    expect(status()).toContain("unavailable");
    expect(hits()).toHaveLength(0);
  }
});
