const extraLarge = "extra-large";
const preference = "openpaper:browser:large-type:1";
export const sizePreset = {
  key: "size",
  label: "Text size",
  choices: [
    ["small", "Small"],
    ["standard", "Standard"],
    ["larger", "Slightly larger"],
    ["large", "Large"],
    [extraLarge, "Extra large"],
  ],
} as const;

type Size = (typeof sizePreset.choices)[number][0];
const stored: Record<Size, string> = {
  small: "small",
  standard: "false",
  larger: "larger",
  large: "true",
  [extraLarge]: extraLarge,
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
 * @param controls - Display controls for this viewport.
 * @param controls.button - The quick Large type control.
 * @param controls.select - The full size choice when the reader provides a style panel.
 * @param reflow - Apply a layout change while preserving the current scalar.
 * @returns Cleanup for both input handlers.
 */
export function bindReadingSize(
  body: HTMLElement,
  controls: {
    button: HTMLButtonElement;
    select: HTMLSelectElement | undefined;
  },
  reflow: (change: () => void) => void,
) {
  const { button, select } = controls;
  let size = savedSize();
  const active = () => size === "large" || size === extraLarge;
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
