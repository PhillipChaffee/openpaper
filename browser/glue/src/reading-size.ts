const preference = "openpaper:browser:large-type:1";
export const sizePreset = {
  key: "size",
  label: "Text size",
  choices: [
    ["small", "Small"],
    ["standard", "Standard"],
    ["larger", "Slightly larger"],
    ["large", "Large"],
    ["extra-large", "Extra large"],
  ],
} as const;

type Size = (typeof sizePreset.choices)[number][0];
const stored: Record<Size, string> = {
  small: "small",
  standard: "false",
  larger: "larger",
  large: "true",
  "extra-large": "extra-large",
};

/** Restore only the five known device-local encodings, including the original booleans.
 * @returns The saved size, or Standard if the preference is absent or inaccessible.
 */
function savedSize(): Size {
  try {
    const value = localStorage.getItem(preference);
    return (
      sizePreset.choices.find(([size]) => stored[size] === value)?.[0] ??
      "standard"
    );
  } catch {
    return "standard";
  }
}

/** Apply the size before restoring position and route later changes through the anchor.
 * @param body - The original plaintext viewport.
 * @param button - The quick Large type control.
 * @param select - The full size choice when the reader provides a style panel.
 * @param reflow - Apply a layout change while preserving the current scalar.
 * @returns Cleanup for both input handlers.
 */
export function bindReadingSize(
  body: HTMLElement,
  button: HTMLButtonElement,
  select: HTMLSelectElement | undefined,
  reflow: (change: () => void) => void,
) {
  let size = savedSize();
  const active = () => size === "large" || size === "extra-large";
  const apply = () => {
    body.setAttribute("data-reading-size", size);
    button.setAttribute("aria-pressed", String(active()));
    if (select) select.value = size;
  };
  apply();
  const change = (next: Size) => {
    if (next === size) return;
    reflow(() => {
      size = next;
      apply();
      try {
        localStorage.setItem(preference, stored[size]);
      } catch {
        // The current reader still uses the chosen size.
      }
    });
  };
  button.onclick = () => {
    if (button.isConnected) change(active() ? "standard" : "large");
  };
  if (select)
    select.onchange = () => {
      if (!select.isConnected) return;
      const choice = sizePreset.choices.find(
        ([value]) => select.value === value,
      );
      if (choice) change(choice[0]);
      else select.value = size;
    };
  return () => {
    button.onclick = null;
    if (select) select.onchange = null;
  };
}
