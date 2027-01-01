import { afterEach, expect, it, vi } from "vitest";
import { readingStyle } from "./reading-style";

const key = "openpaper:browser:reading-style:1";
const defaults = {
  font: "serif",
  spacing: "standard",
  width: "standard",
  alignment: "start",
};
const custom = {
  font: "mono",
  spacing: "relaxed",
  width: "narrow",
  alignment: "justify",
};

class Control {
  children: Control[] = [];
  value = "";
  textContent = "";
  hidden = false;
  id = "";
  onclick: (() => void) | null = null;
  onchange: (() => void) | null = null;
  setAttribute = vi.fn();
  append(...children: Control[]) {
    this.children.push(...children);
  }
  constructor(public tag: string) {}
  find(tag: string): Control[] {
    return [
      ...(this.tag === tag ? [this] : []),
      ...this.children.flatMap((child) => child.find(tag)),
    ];
  }
}

/** Mount the real preference logic with a synthetic native-control surface.
 * @param value - Existing device-local preference, if any.
 * @returns Controls and instrumented preference storage.
 */
function setup(value: string | null) {
  const read = vi.fn(() => value);
  const write = vi.fn();
  vi.stubGlobal("document", {
    createElement: (tag: string) => new Control(tag),
  });
  vi.stubGlobal("localStorage", { getItem: read, setItem: write });
  const body = new Control("div");
  const style = readingStyle(body as unknown as HTMLElement);
  const panel = style.panel as unknown as Control;
  const selects = panel
    .find("select")
    .filter(({ id }) => id !== "article-style-size");
  const reset = panel.find("button")[0];
  if (!reset) throw Error("Missing reset button");
  const reflow = vi.fn((change: () => void) => {
    change();
  });
  return { style, panel, selects, reset, body, read, write, reflow };
}

afterEach(() => vi.unstubAllGlobals());

it("applies only the validated native choices, persists changes and resets through the reading anchor", () => {
  const { style, panel, selects, reset, body, write, reflow } = setup(null);
  expect(panel.hidden).toBe(true);
  expect(panel.find("summary")[0]?.textContent).toBe("Reading style");
  expect(selects.map(({ value }) => value)).toEqual(Object.values(defaults));
  expect(selects.map(({ id }) => id)).toEqual(
    Object.keys(defaults).map((name) => "article-style-" + name),
  );
  expect(write).not.toHaveBeenCalled();
  const stop = style.bind(reflow);
  selects.forEach((select, index) => {
    select.value = Object.values(custom)[index] ?? "";
    select.onchange?.();
  });
  expect(write).toHaveBeenLastCalledWith(key, JSON.stringify(custom));
  for (const [name, value] of Object.entries(custom))
    expect(body.setAttribute).toHaveBeenCalledWith(
      "data-reading-" + name,
      value,
    );
  const font = selects[0];
  if (!font) throw Error("Missing font select");
  font.value = "unsupported";
  font.onchange?.();
  expect(font.value).toBe("serif");
  reset.onclick?.();
  expect(selects.map(({ value }) => value)).toEqual(Object.values(defaults));
  expect(write).toHaveBeenLastCalledWith(key, JSON.stringify(defaults));
  expect(reflow).toHaveBeenCalledTimes(6);
  stop();
  expect(selects.every(({ onchange }) => onchange === null)).toBe(true);
  expect(reset.onclick).toBeNull();
});

it("restores valid saved choices and defaults unsupported fields without rewriting storage", () => {
  const valid = setup(JSON.stringify(custom));
  expect(valid.selects.map(({ value }) => value)).toEqual(
    Object.values(custom),
  );
  expect(valid.write).not.toHaveBeenCalled();
  const mixed = setup(
    JSON.stringify({
      font: "sans",
      spacing: false,
      width: "bad",
      alignment: "justify",
      unexpected: true,
    }),
  );
  expect(mixed.selects.map(({ value }) => value)).toEqual([
    "sans",
    "standard",
    "standard",
    "justify",
  ]);
  expect(mixed.write).not.toHaveBeenCalled();
});

it.each(["null", "5", "{broken"])(
  "uses defaults for malformed preference %s",
  (value) => {
    const { selects } = setup(value);
    expect(selects.map(({ value }) => value)).toEqual(Object.values(defaults));
  },
);

it("remains usable when reading or writing preferences is blocked", () => {
  const { read, write, body } = setup(null);
  const denied = () => {
    throw Error("Storage blocked");
  };
  read.mockImplementation(denied);
  write.mockImplementation(denied);
  const style = readingStyle(body as unknown as HTMLElement);
  const panel = style.panel as unknown as Control;
  style.bind((change) => {
    change();
  });
  const font = panel.find("select")[0];
  if (!font) throw Error("Missing font select");
  expect(font.value).toBe("serif");
  font.value = "sans";
  font.onchange?.();
  expect(body.setAttribute).toHaveBeenCalledWith("data-reading-font", "sans");
});
