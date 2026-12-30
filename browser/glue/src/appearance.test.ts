import { afterEach, expect, it, vi } from "vitest";
import { mountAppearance } from "./appearance";

const preference = "openpaper:browser:appearance:1";

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Supply controls and a preference store without a browser DOM.
 * @param saved - Value present before the reader is opened.
 * @returns Probes for persisted choices and the root's current appearance.
 */
function reader(saved: string | null) {
  const root = { dataset: { appearance: "" } };
  const control = {
    value: "",
    disabled: true,
    onchange: () => {},
  };
  const querySelector = vi.fn(() => control);
  const getItem = vi.fn(() => saved);
  const setItem = vi.fn();
  vi.stubGlobal("document", { documentElement: root, querySelector });
  vi.stubGlobal("localStorage", { getItem, setItem });
  return { root, control, getItem, setItem };
}

it.each([null, "unknown", "system", "light", "dark"])(
  "restores a supported saved appearance or the system for %s",
  (saved) => {
    const { root, control, getItem, setItem } = reader(saved);
    mountAppearance();
    const expected = saved === "light" || saved === "dark" ? saved : "system";
    expect(root.dataset.appearance).toBe(expected);
    expect(control.value).toBe(expected);
    expect(control.disabled).toBe(false);
    expect(getItem).toHaveBeenCalledWith(preference);
    expect(setItem).not.toHaveBeenCalled();
    for (const choice of ["dark", "light", "system"]) {
      control.value = choice;
      control.onchange();
      expect(root.dataset.appearance).toBe(choice);
      expect(setItem).toHaveBeenLastCalledWith(preference, choice);
    }
  },
);

it("uses system and retains a page choice with blocked preference storage", () => {
  const { control, root, getItem, setItem } = reader(null);
  getItem.mockImplementation(() => {
    throw Error("Storage blocked");
  });
  setItem.mockImplementation(() => {
    throw Error("Storage blocked");
  });
  mountAppearance();
  expect(root.dataset.appearance).toBe("system");
  expect(control.value).toBe("system");
  control.value = "dark";
  control.onchange();
  expect(root.dataset.appearance).toBe("dark");
});

it("requires the packaged appearance selector", () => {
  reader(null);
  vi.stubGlobal("document", { querySelector: () => null });
  expect(() => {
    mountAppearance();
  }).toThrow("Missing appearance control.");
});
