import { expect, it, vi } from "vitest";
import { collect } from "./reader-popup-folder-test-setup";
import { readerPopupFixture } from "./reader-popup-test-fixture";
import { readerTagPage } from "./extension-reader-link";
import { first } from "./linked-tagged-test-fixture";

it.each([
  { name: "clipped bottom", keyboard: true, top: 81, height: 80, delta: 26 },
  { name: "clipped top", keyboard: true, top: -17, height: 80, delta: -17 },
  {
    name: "fully visible label",
    keyboard: true,
    top: 25,
    height: 80,
    delta: 0,
  },
  {
    name: "label fits exactly",
    keyboard: true,
    top: 20,
    height: 135,
    delta: 20,
  },
  {
    name: "active pointer label",
    keyboard: true,
    top: 81,
    height: 80,
    delta: 0,
  },
  { name: "pointer press", keyboard: false, top: 81, height: 80, delta: 0 },
  {
    name: "oversized label with visible checkbox",
    keyboard: true,
    top: -30,
    height: 200,
    delta: 0,
  },
  {
    name: "oversized label with clipped checkbox outline",
    keyboard: true,
    top: 39,
    height: 200,
    delta: 18,
  },
])(
  "reveals only the needed vertical extent on $name",
  async ({ name, keyboard, top, height, delta }) => {
    vi.mocked(readerTagPage).mockResolvedValue({
      choices: [{ id: first, title: "بحث · Tag 3" }],
      more: false,
    });
    vi.stubGlobal("getComputedStyle", () => ({ scrollPaddingTop: "5px" }));
    const ui = readerPopupFixture(collect);
    await ui.mount();
    await ui.tags.choose.onclick();
    const list = ui.tags.list;
    list.bounds = { top: 0, bottom: 135, height: 135 };
    list.scrollTop = 50;
    const { label, input } = ui.tags.row();
    label.bounds = { top, bottom: top + height, height };
    const center = top + height / 2;
    input.bounds = { top: center - 9, bottom: center + 9, height: 18 };
    input.pseudoClass = keyboard ? ":focus-visible" : "";
    label.pseudoClass = name === "active pointer label" ? ":active" : "";
    input.onfocus();
    expect(list.scrollTop).toBe(50 + delta);
    expect(input.checked).toBe(false);
    ui.tags.toggle();
    expect(ui.tags.count.textContent).toBe("1 selected.");
    expect(collect).not.toHaveBeenCalled();
  },
);
