import { expect, it, vi } from "vitest";
import { db, first, position } from "./articles-fixture";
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
  const reader = root
    .find("div")
    .find((node) => (node as Element).className === "folio-reader");
  expect(
    reader?.children
      .map((node) => (node as Element).className)
      .filter((name) => ordered.includes(name)),
  ).toEqual(ordered);
});

it("targets only the mounted Folio article and gives each reopened article a fresh target", async () => {
  const { root, doc, button } = installed();
  const request = vi.fn<(target: Element) => void>();
  const create = doc.createElement;
  Object.assign(doc, {
    fullscreenEnabled: true,
    fullscreenElement: null,
    exitFullscreen: vi.fn(),
    createElement: (tag: string) => {
      const node = create(tag);
      return Object.assign(node, {
        requestFullscreen: () => {
          request(node);
          return Promise.resolve();
        },
      });
    },
  });
  position.mockImplementation(
    (_body, _key, { style }) =>
      style?.bind((change) => {
        change();
      }) ?? vi.fn(),
  );
  const list = document.createElement("div");
  const open = () =>
    openArticle(root as unknown as HTMLElement, list, {
      active: () => true,
      archive: undefined,
      preferences: folioPreferences(binding, first),
      summary: first,
      restoreFocus: vi.fn(),
      read: () =>
        Promise.resolve({
          text: "One verified article.",
          key: undefined,
          digest: undefined,
          generation: first.generation,
          portable: undefined,
          wordEnds: new Uint32Array(),
        }),
    });
  const activate = async () => {
    const action = button("Enter full screen") as unknown as HTMLButtonElement;
    await action.onclick?.({ isTrusted: true } as PointerEvent);
  };
  await open();
  await activate();
  const original = request.mock.lastCall?.[0];
  expect(original?.className).toBe("folio-reader");
  expect(original?.contains(root.at("button"))).toBe(true);
  await root.at("button").onclick();
  expect(original?.isConnected).toBe(false);
  await open();
  await activate();
  expect(request.mock.lastCall?.[0]).not.toBe(original);
});

it("uses the fullscreen reader padding for the mobile progress meter bleed", async () => {
  const { readFileSync } = await vi.importActual<{
    readFileSync: (path: URL, encoding: "utf8") => string;
  }>("node:fs");
  const css = readFileSync(
    new URL("../folio-reader.css", import.meta.url),
    "utf8",
  );
  expect(css).toMatch(
    /\.folio-reader:fullscreen\s*\{[^}]*--gutter:\s*var\(--screen-gutter\)/,
  );
  expect(css).toMatch(
    /\.folio-reader:fullscreen\s*\{[^}]*padding:[^;]*var\(--screen-gutter\)/,
  );
  expect(css).toMatch(
    /\.folio-reader > \.folio-progress\s*\{[^}]*margin-inline:\s*calc\(-1 \* var\(--gutter\)\)/,
  );
});
