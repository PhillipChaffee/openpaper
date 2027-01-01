import {
  bindArticleFullscreen,
  type FullscreenArticle,
} from "./article-fullscreen";
import { sizePreset } from "./reading-size";

const preference = "openpaper:browser:reading-style:1";
const presets = [
  {
    key: "font",
    label: "Font family",
    choices: [
      ["serif", "Serif"],
      ["sans", "Sans-serif"],
      ["mono", "Monospace"],
    ],
  },
  {
    key: "spacing",
    label: "Line spacing",
    choices: [
      ["standard", "Standard"],
      ["compact", "Compact"],
      ["relaxed", "Relaxed"],
    ],
  },
  {
    key: "width",
    label: "Line width",
    choices: [
      ["standard", "Standard"],
      ["narrow", "Narrow"],
      ["wide", "Wide"],
    ],
  },
  {
    key: "alignment",
    label: "Alignment",
    choices: [
      ["start", "Start"],
      ["justify", "Justified"],
    ],
  },
] as const;

type Preset = (typeof presets)[number] | typeof sizePreset;

/** Read only the known device-local preference record, tolerating blocked storage.
 * @returns The candidate values, individually checked against the available choices.
 */
function savedStyle(): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(
      localStorage.getItem(preference) ?? "null",
    );
    if (value && typeof value === "object")
      return value as Record<string, unknown>;
  } catch {
    // Reading remains available when a display preference cannot be recovered.
  }
  return {};
}

/** Build a labeled native choice with a fixed set of allowed values.
 * @param preset - The setting and its available choices, default first.
 * @param saved - Candidate value from the local device.
 * @returns The control, default and validation callback.
 */
function styleChoice(preset: Preset, saved: unknown) {
  const caption = document.createElement("label");
  caption.textContent = preset.label;
  const select = document.createElement("select");
  select.id = "article-style-" + preset.key;
  for (const [value, title] of preset.choices) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = title;
    select.append(option);
  }
  const initial = preset.choices[0][0];
  const valid = (value: unknown) =>
    preset.choices.some(([choice]) => choice === value);
  select.value = typeof saved === "string" && valid(saved) ? saved : initial;
  caption.append(select);
  return { caption, select, initial, valid, key: preset.key };
}

/** Build the disclosure around the native typography and display controls.
 * @returns The panel, focus target and its scrollable fields.
 */
function stylePanel() {
  const panel = document.createElement("details");
  panel.className = "article-typography";
  panel.hidden = true;
  const summary = document.createElement("summary");
  summary.textContent = "Reading style";
  summary.title = "Reading style";
  const fields = document.createElement("section");
  fields.className = "article-typography-fields";
  panel.append(summary, fields);
  return { panel, summary, fields };
}

/** Create local typography choices for the confirmed article's plaintext viewport.
 * @param body - The article scroll viewport, carrying only validated style attributes.
 * @param article - Full-screen target for this Folio opening, when available.
 * @returns Compact panel and a binder that applies changes through the reading anchor.
 */
export function readingStyle(body: HTMLElement, article?: FullscreenArticle) {
  const { panel, summary, fields } = stylePanel();
  const saved = savedStyle();
  const choices = presets.map((preset) =>
    styleChoice(preset, saved[preset.key]),
  );
  const reset = document.createElement("button");
  reset.type = "button";
  reset.textContent = "Reset reading style";
  const size = styleChoice(sizePreset, "standard");
  fields.append(...choices.map(({ caption }) => caption), size.caption, reset);
  const apply = () => {
    const values: Record<string, string> = {};
    for (const { select, initial, valid, key } of choices) {
      if (!valid(select.value)) select.value = initial;
      body.setAttribute("data-reading-" + key, select.value);
      values[key] = select.value;
    }
    return values;
  };
  apply();
  const persist = () => {
    const values = apply();
    try {
      localStorage.setItem(preference, JSON.stringify(values));
    } catch {
      // The current style works even when storage is blocked.
    }
  };
  const bind = (
    reflow: (change: () => void) => void,
    checkpoint = () => {},
  ) => {
    const stopFullscreen = bindArticleFullscreen(
      article,
      { body, panel, summary, fields },
      checkpoint,
    );
    for (const { select } of choices)
      select.onchange = () => {
        reflow(persist);
      };
    reset.onclick = () => {
      reflow(() => {
        for (const { select, initial } of choices) select.value = initial;
        persist();
      });
    };
    return () => {
      for (const { select } of choices) select.onchange = null;
      reset.onclick = null;
      stopFullscreen?.();
    };
  };
  return { panel, bind, size: size.select };
}
