const preference = "openpaper:browser:appearance:1";

/**
 * Recover a supported device preference, using the system if storage is absent,
 * unavailable or contains a value from another version.
 * @returns The choice represented by the packaged select control.
 */
function savedAppearance() {
  try {
    const saved = localStorage.getItem(preference);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // Browser appearance still follows the system when storage is blocked.
  }
  return "system";
}

/**
 * Keep the browser's origin-scoped appearance choice independent of the
 * account and offline database. CSS handles live system preference changes.
 */
export function mountAppearance() {
  const control = document.querySelector<HTMLSelectElement>("#appearance");
  if (!control) throw Error("Missing appearance control.");
  const root = document.documentElement;
  control.value = root.dataset["appearance"] = savedAppearance();
  control.onchange = () => {
    const choice = control.value;
    root.dataset["appearance"] = choice;
    try {
      localStorage.setItem(preference, choice);
    } catch {
      // The current page retains the choice when persistence is unavailable.
    }
  };
  control.disabled = false;
}
