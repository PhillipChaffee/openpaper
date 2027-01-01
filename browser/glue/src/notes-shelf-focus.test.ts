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
  expect(selected?.isConnected).toBe(false);
  expect(selected?.onclick).toBeNull();
  expect(hits()).toHaveLength(0);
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

it("retires the quote, note and accessible name before a stalled Back scan and restores the click viewport", async () => {
  const { shelf, viewport, element, openPassage, hits, status } = setup();
  search.mockResolvedValueOnce(page([first]));
  await shelf.show();
  viewport.scrollX = 12;
  viewport.scrollY = 830;
  openPassage.mockResolvedValueOnce(true);
  const prior = hits()[0];
  const staleJump = prior?.onclick;
  await prior?.onclick();
  viewport.scrollY = 20;
  const reply = deferred();
  openPassage.mock.lastCall?.[0].restoreFocus();
  expect(element.find("blockquote")).toHaveLength(0);
  expect(element.find("p").map((node) => node.textContent)).not.toContain(
    first.highlight.note,
  );
  expect(hits()).toHaveLength(0);
  expect(prior?.onclick).toBeNull();
  await staleJump?.();
  expect(openPassage).toHaveBeenCalledOnce();
  reply.resolve(page([first]));
  await vi.waitFor(() => {
    expect(status()).toBe("Passage 1.");
  });
  expect(doc.activeElement).toBe(hits()[0]);
  expect(viewport.scrollTo).toHaveBeenCalledWith(12, 830);
  expect(hits()[0]?.scrollIntoView).not.toHaveBeenCalled();
});

it.each(["focus", "scroll", "depart"])(
  "honors a newer %s choice during a slow Back",
  async (choice) => {
    const {
      shelf,
      viewport,
      hits,
      openPassage,
      find,
      button,
      current,
      status,
    } = setup();
    search.mockResolvedValueOnce(page([first]));
    await shelf.show();
    openPassage.mockResolvedValueOnce(true);
    await hits()[0]?.onclick();
    const reply = deferred();
    openPassage.mock.lastCall?.[0].restoreFocus();
    const waiting = doc.activeElement;
    if (choice === "focus") {
      find("input").focus();
      find("input").value = "unsent draft";
      waiting?.focus();
    } else if (choice === "scroll") viewport.scrollY = 300;
    else {
      current.mockReturnValue(false);
      button("Clear").focus();
    }
    reply.resolve(page([first]));
    await vi.waitFor(() => {
      expect(status()).toBe(
        choice === "depart" ? "Searching local notes…" : "Passage 1.",
      );
    });
    expect(viewport.scrollTo).not.toHaveBeenCalled();
    expect(hits()[0]?.focus.mock.calls.length ?? 0).toBe(0);
    expect(find("input").value).toBe(choice === "focus" ? "unsent draft" : "");
  },
);

it("distinguishes the height clamp after retirement from user scrolling and reveals an obscured result", async () => {
  const { shelf, hits, viewport, element } = setup();
  search.mockResolvedValueOnce(page([second]));
  await shelf.show();
  hits()[0]?.focus();
  viewport.scrollY = 860;
  const results = element
    .find("div")
    .find((node) => node.className === "folio-notes-results");
  if (!results) throw Error("Missing result container");
  const replace = results.replaceChildren.bind(results);
  vi.spyOn(results, "replaceChildren").mockImplementation((...nodes) => {
    replace(...nodes);
    if (!nodes.length) viewport.scrollY = 65;
  });
  doc.elementFromPoint.mockReturnValueOnce(null);
  const pending = deferred();
  const refresh = shelf.refresh();
  expect(viewport.scrollY).toBe(65);
  pending.resolve(page([second]));
  await refresh;
  expect(doc.activeElement).toBe(hits()[0]);
  expect(viewport.scrollTo).toHaveBeenCalledWith(0, 860);
  expect(hits()[0]?.scrollIntoView).toHaveBeenCalledWith({
    block: "nearest",
    inline: "nearest",
  });
});

it("carries the exact identity through a superseding download", async () => {
  const { shelf, hits, button, openPassage, status } = setup();
  search.mockResolvedValueOnce(page([first], true));
  await shelf.show();
  search.mockResolvedValueOnce(page([second]));
  await button("Next").onclick();
  openPassage.mockResolvedValueOnce(true);
  await hits()[0]?.onclick();
  const old = deferred();
  openPassage.mock.lastCall?.[0].restoreFocus();
  search.mockResolvedValueOnce(
    page([{ ...second, ref: { ...second.ref, digest: "other" } }, second]),
  );
  await shelf.refresh();
  old.resolve(page([]));
  expect(status()).toBe("Passages 1–2.");
  expect(doc.activeElement).toBe(hits()[1]);
});
