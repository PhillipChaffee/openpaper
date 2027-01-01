import { expect, it, vi } from "vitest";
import {
  first,
  identity,
  list,
  librarySnapshot,
  position,
  read,
} from "./articles-fixture";
import { installed } from "./folio-fixture";
import type { ReadingNavigation } from "./reading-position";
import type { articleHighlights } from "./article-highlights";
import type { articleHighlightStore } from "./article-highlight-store";

const { mount, close, open } = vi.hoisted(() => {
  const close = vi.fn();
  return {
    mount: vi.fn<typeof articleHighlights>(() => close),
    close,
    open: vi.fn<typeof articleHighlightStore>(),
  };
});
vi.mock("./article-highlights", () => ({ articleHighlights: mount }));
vi.mock("./article-highlight-store", () => ({ articleHighlightStore: open }));

const body = "The original passage 😀";
const navigation: ReadingNavigation = {
  text: body,
  span: vi.fn(),
  seek: vi.fn(),
  current: () => 0,
};

/** Open the real installed library through its row before binding navigation.
 * @returns Retained Folio surface and its reading-position controls.
 */
async function reader() {
  const f = installed();
  list.mockResolvedValue(librarySnapshot([first]));
  const refresh = await f.show();
  const openRow = f.root.at("li").at("button").onclick;
  return {
    ...f,
    refresh,
    openRow,
    controls: () => position.mock.lastCall?.[2],
  };
}

it("binds exact Folio highlights through the shared navigation independently of position consent", async () => {
  const f = await reader();
  read.mockResolvedValueOnce({
    text: body,
    articleGeneration: first.generation,
  });
  await f.openRow();
  const controls = f.controls();
  expect(controls?.connect).toBeUndefined();
  const stop = controls?.navigate?.(navigation, new Uint32Array());
  expect(mount).toHaveBeenCalledOnce();
  const scope = mount.mock.lastCall?.[2];
  expect(scope?.title).toBe(first.title);
  expect(scope?.current()).toBe(true);
  const guard = vi.fn();
  scope?.open(guard);
  expect(open).toHaveBeenCalledWith(
    expect.anything(),
    expect.anything(),
    { item: first.id, generation: first.generation, digest: "test-digest" },
    body,
    guard,
  );
  stop?.();
  expect(close).toHaveBeenCalledOnce();
  f.root.replaceChildren();
  expect(scope?.current()).toBe(false);
});

it.each(["generation", "digest"])(
  "does not attach notes to a mismatched %s",
  async (mismatch) => {
    const f = await reader();
    if (mismatch === "digest") identity.mockResolvedValueOnce(undefined);
    read.mockResolvedValueOnce({
      text: body,
      articleGeneration:
        mismatch === "generation" ? first.generation + 1 : first.generation,
    });
    await f.openRow();
    const stop = f.controls()?.navigate?.(navigation, new Uint32Array());
    expect(mount).not.toHaveBeenCalled();
    stop?.();
  },
);

it("refuses late binding after the article generation is replaced", async () => {
  const f = await reader();
  read.mockResolvedValueOnce({
    text: body,
    articleGeneration: first.generation,
  });
  await f.openRow();
  const controls = f.controls();
  list.mockResolvedValue(
    librarySnapshot([{ ...first, generation: first.generation + 1 }]),
  );
  await f.refresh();
  const stop = controls?.navigate?.(navigation, new Uint32Array());
  expect(mount).not.toHaveBeenCalled();
  stop?.();
});
