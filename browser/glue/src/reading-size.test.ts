import { afterEach, expect, it, vi } from "vitest";
import { Control } from "./paced-reading-fixture";
import {
  movementSubscriber,
  sizeKey,
  viewport,
} from "./reading-position-fixture";
import { readingStyle } from "./reading-style";

const extraLarge = "extra-large";
const pressed = "aria-pressed";
const sizes = ["small", "standard", "larger", "large", extraLarge];
const titles = ["Small", "Standard", "Slightly larger", "Large", "Extra large"];
const stored = ["small", "false", "larger", "true", extraLarge];

/** Bind the production style panel and position tracker to a measured viewport.
 * @param saved - Stored size encoding.
 * @param empty - Simulate an article without a text node.
 * @param blocked - Remove access to storage.
 * @returns Controls, tracked position and observable preference writes.
 */
function setup(saved: string | null, empty = false, blocked = false) {
  const view = viewport("20", saved);
  Object.assign(document, { createElement: (tag: string) => new Control(tag) });
  const peer = movementSubscriber();
  view.subscription.connect = peer.connect;
  if (empty) view.body.firstChild = null;
  if (blocked) vi.stubGlobal("localStorage", undefined);
  const style = readingStyle(view.body as unknown as HTMLElement);
  const panel = style.panel as unknown as Control;
  const select = panel
    .find("label")
    .find((label) => label.textContent === "Text size")
    ?.find("select")[0];
  const reset = panel.find("button")[0];
  if (!select || !reset) throw Error("Missing reading style control");
  const close = view.bind("position", style);
  const choose = (size: string) => {
    select.value = size;
    select.onchange?.();
  };
  return { view, peer, select, reset, close, choose };
}

afterEach(() => vi.unstubAllGlobals());

it.each([
  ...stored.map((value, index) => [value, sizes[index]] as const),
  [null, "standard"],
  ["<invalid>", "standard"],
] as const)("restores %s as %s before any edits", (value, expected) => {
  const { view, select } = setup(value ?? null);
  expect(select.find("option").map((option) => option.value)).toEqual(sizes);
  expect(select.find("option").map((option) => option.textContent)).toEqual(
    titles,
  );
  expect(select.value).toBe(expected);
  expect(view.button.setAttribute).toHaveBeenLastCalledWith(
    pressed,
    String(expected === "large" || expected === extraLarge),
  );
  expect(view.write).not.toHaveBeenCalled();
});

it.each(sizes)(
  "selects %s through the anchored viewport and synchronizes the shortcut",
  (size) => {
    const active = size === "large" || size === extraLarge;
    const { view, select, reset, peer, choose, close } = setup(
      size === "standard" ? "true" : "false",
    );
    const original = view.body.firstChild;
    choose(size);
    expect(view.write).toHaveBeenCalledExactlyOnceWith(
      sizeKey,
      stored[sizes.indexOf(size)],
    );
    expect(view.body.setAttribute).toHaveBeenCalledWith(
      "data-reading-size",
      size,
    );
    expect(peer.controls().current()).toBe(20);
    expect(view.button.setAttribute).toHaveBeenLastCalledWith(
      pressed,
      String(active),
    );
    view.write.mockClear();
    choose(size);
    expect(view.write).not.toHaveBeenCalled();
    reset.onclick?.();
    expect(select.value).toBe(size);
    view.button.onclick?.();
    expect(select.value).toBe(active ? "standard" : "large");
    expect(view.body.scrollTop).toBe(active ? 20 : 80);
    expect(view.write).toHaveBeenLastCalledWith(
      sizeKey,
      active ? "false" : "true",
    );
    expect(view.body.firstChild).toBe(original);
    expect(peer.move).not.toHaveBeenCalled();
    const stale = select.onchange;
    close();
    expect(select.onchange).toBeNull();
    view.write.mockClear();
    select.value = "small";
    stale?.();
    expect(view.write).not.toHaveBeenCalled();
  },
);

it("rejects invalid choices and ignores detached inputs while the article stays open", () => {
  const { view, select, choose, close } = setup("larger");
  choose("<invalid>");
  expect(select.value).toBe("larger");
  select.isConnected = false;
  choose("small");
  view.button.isConnected = false;
  view.button.onclick?.();
  expect(view.write).not.toHaveBeenCalled();
  expect(view.body.setAttribute).toHaveBeenLastCalledWith(
    "data-reading-size",
    "larger",
  );
  close();
});

it("changes empty articles with denied storage and ignores detached controls", () => {
  const { view, select, choose, close } = setup(null, true, true);
  choose(extraLarge);
  expect(view.button.setAttribute).toHaveBeenLastCalledWith(pressed, "true");
  view.button.onclick?.();
  expect(select.value).toBe("standard");
  view.body.isConnected = false;
  choose("large");
  expect(view.button.setAttribute).toHaveBeenLastCalledWith(pressed, "false");
  close();
});

it("keeps scalar 20 visible across every adjacent size without saving progress", () => {
  const { view, choose, peer, close } = setup("small");
  expect(view.body.scrollTop).toBe(8);
  for (const [size, top] of [
    ["standard", 20],
    ["larger", 45],
    ["large", 80],
    [extraLarge, 88],
  ] as const) {
    choose(size);
    expect(view.body.scrollTop).toBe(top);
    view.body.dispatchEvent(new Event("scroll"));
    expect(peer.controls().current()).toBe(20);
  }
  close();
  expect(peer.move).not.toHaveBeenCalled();
  expect(view.write.mock.calls).toEqual([
    [sizeKey, "false"],
    [sizeKey, "larger"],
    [sizeKey, "true"],
    [sizeKey, extraLarge],
  ]);
});
