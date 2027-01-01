import { expect, it, vi } from "vitest";
import {
  deferred,
  doc,
  first,
  page,
  search,
  second,
  setup,
} from "./notes-shelf-fixture";

it("ignores disabled and in-flight paging controls and restores keyboard focus to the next page", async () => {
  const { shelf, button, hits } = setup();
  search.mockResolvedValueOnce(page([first], true));
  await shelf.show();
  await button("Previous").onclick();
  await button("Retry").onclick();
  expect(search).toHaveBeenCalledOnce();
  button("Next").focus();
  const loading = deferred();
  const next = button("Next").onclick();
  await button("Next").onclick();
  await button("Previous").onclick();
  await button("Retry").onclick();
  expect(search).toHaveBeenCalledTimes(2);
  loading.resolve(page([second]));
  await next;
  expect(doc.activeElement).toBe(hits()[0]);
});

it("returns focus to the search field if a focused note was deleted or the reread fails", async () => {
  const { shelf, openPassage, hits, find, status } = setup();
  search.mockResolvedValueOnce(page([first]));
  await shelf.show();
  openPassage.mockResolvedValueOnce(true);
  await hits()[0]?.onclick();
  search.mockResolvedValueOnce(page([], false, true));
  openPassage.mock.lastCall?.[0].restoreFocus();
  await vi.waitFor(() => {
    expect(status()).toContain("Some");
  });
  expect(status()).toContain("No available");
  expect(doc.activeElement).toBe(find("input"));
  search.mockResolvedValueOnce(page([first]));
  await shelf.refresh();
  openPassage.mockResolvedValueOnce(true);
  await hits()[0]?.onclick();
  search.mockRejectedValueOnce(Error("private"));
  openPassage.mock.lastCall?.[0].restoreFocus();
  await vi.waitFor(() => {
    expect(status()).toContain("unavailable");
  });
  expect(doc.activeElement).toBe(find("input"));
});

it("never starts or reuses an activation after losing connected ownership", async () => {
  const { shelf, current, root, element, button } = setup();
  current.mockReturnValue(false);
  await shelf.show();
  current.mockImplementationOnce(() => {
    throw Error("private");
  });
  await shelf.show();
  root.replaceChildren();
  current.mockReturnValue(true);
  await shelf.show();
  expect(search).not.toHaveBeenCalled();
  root.append(element);
  search.mockResolvedValueOnce(page([first]));
  await shelf.show();
  await shelf.show();
  current.mockReturnValue(false);
  await button("Clear").onclick();
  await button("Next").onclick();
  await button("Previous").onclick();
  await button("Retry").onclick();
  await shelf.refresh();
  expect(search).toHaveBeenCalledOnce();
});
