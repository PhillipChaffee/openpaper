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

it("preserves a newer pager focus during rereads after returning from the reader", async () => {
  const { shelf, button, hits, openPassage, status } = setup();
  search.mockResolvedValueOnce(page([first], true));
  await shelf.show();
  search.mockResolvedValueOnce(page([second], true));
  await button("Next").onclick();
  openPassage.mockResolvedValueOnce(true);
  await hits()[0]?.onclick();
  const firstReload = deferred();
  openPassage.mock.lastCall?.[0].restoreFocus();
  button("Previous").focus();
  firstReload.resolve(page([second], true));
  await vi.waitFor(() => {
    expect(status()).toContain("Passage 25");
  });
  expect(doc.activeElement).toBe(button("Previous"));
  openPassage.mockResolvedValueOnce(true);
  await hits()[0]?.onclick();
  const secondReload = deferred();
  openPassage.mock.lastCall?.[0].restoreFocus();
  button("Next").focus();
  secondReload.resolve(page([second]));
  await vi.waitFor(() => {
    expect(button("Next").disabled).toBe(true);
  });
  expect(doc.activeElement).toBe(button("Previous"));
});

it("keeps the focused note across a download refresh and honors a subsequent focus change", async () => {
  const { shelf, hits, find } = setup();
  search.mockResolvedValueOnce(page([first, second]));
  await shelf.show();
  const selected = hits()[1];
  selected?.focus();
  const firstReload = deferred();
  const firstRefresh = shelf.refresh();
  expect(selected?.isConnected).toBe(true);
  expect(doc.activeElement).toBe(selected);
  firstReload.resolve(page([second, first]));
  await firstRefresh;
  expect(doc.activeElement).toBe(hits()[0]);
  const secondReload = deferred();
  const secondRefresh = shelf.refresh();
  find("input").focus();
  secondReload.resolve(page([first, second]));
  await secondRefresh;
  expect(doc.activeElement).toBe(find("input"));
  hits()[1]?.focus();
  search.mockResolvedValueOnce(page([first]));
  await shelf.refresh();
  expect(doc.activeElement).toBe(find("input"));
});

it("does not redirect focus when a user moves away and returns to an activating pager", async () => {
  const { shelf, button, find } = setup();
  search.mockResolvedValueOnce(page([first], true));
  await shelf.show();
  button("Next").focus();
  const pending = deferred();
  const next = button("Next").onclick();
  find("input").focus();
  button("Next").focus();
  pending.resolve(page([second], true));
  await next;
  expect(doc.activeElement).toBe(button("Next"));
});

it("preserves a newer Retry focus until it ceases to be available", async () => {
  const { shelf, button, hits, openPassage, find } = setup();
  search.mockResolvedValueOnce(page([first], false, true));
  await shelf.show();
  openPassage.mockResolvedValueOnce(true);
  await hits()[0]?.onclick();
  const firstReload = deferred();
  openPassage.mock.lastCall?.[0].restoreFocus();
  button("Retry").focus();
  const old = hits()[0];
  firstReload.resolve(page([first], false, true));
  await vi.waitFor(() => {
    expect(hits()[0]).not.toBe(old);
  });
  expect(doc.activeElement).toBe(button("Retry"));
  openPassage.mockResolvedValueOnce(true);
  await hits()[0]?.onclick();
  const secondReload = deferred();
  openPassage.mock.lastCall?.[0].restoreFocus();
  button("Retry").focus();
  secondReload.resolve(page([first]));
  await vi.waitFor(() => {
    expect(button("Retry").hidden).toBe(true);
  });
  expect(doc.activeElement).toBe(find("input"));
});
