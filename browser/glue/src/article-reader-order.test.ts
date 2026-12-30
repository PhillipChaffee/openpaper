import { expect, it, vi } from "vitest";
import { db, first } from "./articles-fixture";
import { articleArchive } from "./article-archive";
import { openArticle } from "./article-reader";
import { binding, identity } from "./favorites-transport-fixture";
import { Element, installed } from "./folio-fixture";
import { folioPreferences } from "./folio-preferences";

vi.mock("./archive-outbox", () => ({
  readPendingArchive: () => Promise.resolve(undefined),
}));

it("keeps Folio filing actions after the text and reading tools in keyboard order", async () => {
  const { root } = installed();
  const view = {
    binding,
    identity,
    active: () => true,
    refresh: vi.fn(),
    download: vi.fn(),
    recheck: vi.fn(),
  };
  const archive = articleArchive(db, view, {
    title: () => first.title,
    folders: () => [{ id: "f", title: "Folder" }],
  });
  await openArticle(
    root as unknown as HTMLElement,
    document.createElement("div"),
    {
      archive,
      summary: first,
      preferences: folioPreferences(binding, first),
      restoreFocus: vi.fn(),
      read: () =>
        Promise.resolve({
          text: "a b",
          key: "local",
          digest: "test",
          generation: first.generation,
          portable: undefined,
          wordEnds: Uint32Array.of(1, 3),
        }),
    },
  );
  const ordered = [
    "article-archive",
    "article-progress",
    "article-estimate",
    "article-text",
    "article-size",
    "article-export",
    "article-find",
    "article-trash",
    "article-placement",
  ];
  expect(
    root.children
      .map((node) => (node as Element).className)
      .filter((name) => ordered.includes(name)),
  ).toEqual(ordered);
});
