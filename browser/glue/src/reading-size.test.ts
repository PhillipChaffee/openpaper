import { afterEach, expect, it, vi } from "vitest";
import { Control } from "./paced-reading-fixture";
import {
  movementSubscriber,
  sizeKey,
  viewport,
} from "./reading-position-fixture";
import { readingStyle } from "./reading-style";

const sizes = ["small", "standard", "larger", "large", "extra-large"];
const titles = ["Small", "Standard", "Slightly larger", "Large", "Extra large"];
const stored = ["small", "false", "larger", "true", "extra-large"];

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
    "aria-pressed",
    String(expected === "large" || expected === "extra-large"),
  );
  expect(view.write).not.toHaveBeenCalled();
});

it("changes size through the anchored viewport and keeps both controls in sync", () => {
  const { view, select, reset, peer, choose, close } = setup(null);
  const original = view.body.firstChild;
  for (const [index, size] of sizes.entries()) {
    choose(size);
    expect(view.write).toHaveBeenLastCalledWith(sizeKey, stored[index]);
    expect(view.body.setAttribute).toHaveBeenCalledWith(
      "data-reading-size",
      size,
    );
    expect(peer.controls().current()).toBe(20);
    const active = size === "large" || size === "extra-large";
    expect(view.button.setAttribute).toHaveBeenLastCalledWith(
      "aria-pressed",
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
  }
  expect(view.body.firstChild).toBe(original);
  expect(peer.move).not.toHaveBeenCalled();
  const stale = select.onchange;
  close();
  expect(select.onchange).toBeNull();
  view.write.mockClear();
  select.value = "small";
  stale?.();
  expect(view.write).not.toHaveBeenCalled();
});

it("changes empty articles with denied storage and ignores detached controls", () => {
  const { view, select, choose, close } = setup(null, true, true);
  choose("extra-large");
  expect(view.button.setAttribute).toHaveBeenLastCalledWith(
    "aria-pressed",
    "true",
  );
  view.button.onclick?.();
  expect(select.value).toBe("standard");
  view.body.isConnected = false;
  choose("large");
  expect(view.button.setAttribute).toHaveBeenLastCalledWith(
    "aria-pressed",
    "false",
  );
  close();
});
