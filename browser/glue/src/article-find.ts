import { article_phrase_ranges } from "../../../target/browser-store/openpaper_browser";
import type { ReadingNavigation } from "./reading-position";

const highlightName = "openpaper-match";
const pairLength = 2;
const inputLimit = 1024;
const previewLimit = 160;

/** Reveal the matched passage in the scrollport surrounding the article text.
 * @param span - Selected match in the article scroll region.
 * @param panel - Find disclosure in the article holding the match.
 */
function reveal(span: Range, panel: HTMLElement) {
  const owner = document.fullscreenElement;
  const reader =
    owner?.matches(".folio-reader") && owner.contains(panel)
      ? owner
      : undefined;
  const start = reader
    ? reader.getBoundingClientRect().top + reader.clientTop
    : 0;
  const end = start + (reader?.clientHeight ?? window.innerHeight);
  const { top, bottom } = span.getBoundingClientRect();
  const scroller = reader ?? window;
  if (top < start) scroller.scrollBy(0, top - start);
  else if (bottom > end)
    scroller.scrollBy(0, Math.min(top - start, bottom - end));
}

/** Mark one live range without replacing article nodes or changing text selection.
 * @param range - A match in the original text.
 * @returns Cleanup limited to this particular article's mark.
 */
function showMatch(range: Range) {
  if (
    typeof Highlight === "undefined" ||
    typeof CSS === "undefined" ||
    !("highlights" in CSS)
  )
    return {
      suffix:
        " · " + Array.from(range.toString()).slice(0, previewLimit).join(""),
      clear: () => {},
    };
  const mark = new Highlight(range);
  const registry = CSS.highlights;
  registry.set(highlightName, mark);
  return {
    suffix: "",
    clear: () => {
      if (registry.get(highlightName) === mark) registry.delete(highlightName);
    },
  };
}

/** Create a named button that cannot submit an enclosing form by accident.
 * @param text - Visible action.
 * @returns A detached button.
 */
function button(text: string) {
  const control = document.createElement("button");
  control.type = "button";
  control.textContent = text;
  return control;
}

/** Create a local form with no network destination.
 * @returns Disclosure and controls owned by the current article.
 */
function findControls() {
  const panel = document.createElement("details");
  panel.className = "article-find";
  panel.name = "article-reading-mode";
  panel.hidden = true;
  const summary = document.createElement("summary");
  summary.textContent = "Find in article";
  const form = document.createElement("form");
  form.setAttribute("role", "search");
  form.setAttribute("aria-label", "Find in article");
  const label = document.createElement("label");
  label.textContent = "Word or phrase";
  const input = document.createElement("input");
  input.type = "search";
  input.dir = "auto";
  input.maxLength = inputLimit;
  input.autocomplete = "off";
  label.append(input);
  const submit = button("Find");
  submit.type = "submit";
  const previous = button("Previous match");
  const next = button("Next match");
  const output = document.createElement("output");
  output.setAttribute("aria-live", "polite");
  form.append(label, submit, previous, next, output);
  panel.append(summary, form);
  return { panel, summary, form, input, previous, next, output };
}

/** Navigate the Rust search result without rewriting the article text.
 * @param navigation - Scalar offsets and viewport for the current text.
 * @param controls - Inputs and live result count.
 * @returns Search, navigation and result cleanup functions.
 */
function findResults(
  navigation: ReadingNavigation,
  controls: ReturnType<typeof findControls>,
) {
  const { input, panel, output, previous, next } = controls;
  let matches: Uint32Array = new Uint32Array();
  let current = -1;
  let clear = () => {};
  const reset = () => {
    clear();
    matches = new Uint32Array();
    current = -1;
    output.textContent = "";
    previous.disabled = next.disabled = true;
  };
  const visit = (delta: number) => {
    const count = matches.length / pairLength;
    if (!count) return;
    current = (current + delta + count) % count;
    const offset = current * pairLength;
    const start = matches[offset] ?? 0;
    const end = matches[offset + 1] ?? start;
    clear();
    const span = navigation.span(start, end);
    const mark = showMatch(span);
    clear = mark.clear;
    output.textContent =
      `Match ${String(current + 1)} of ${String(count)}` + mark.suffix;
    panel.scrollIntoView({ block: "start" });
    navigation.seek(start);
    reveal(span, panel);
  };
  const run = () => {
    if (matches.length) {
      visit(1);
      return;
    }
    try {
      matches = article_phrase_ranges(navigation.text, input.value);
    } catch {
      output.textContent = "Enter 1 to 32 words, up to 1,024 UTF-8 bytes.";
      return;
    }
    if (!matches.length) {
      output.textContent = "No matches in this article.";
      return;
    }
    previous.disabled = next.disabled = matches.length === pairLength;
    visit(1);
  };

  return { reset, visit, run };
}

/** Find a whole word or phrase in the article currently open, including offline.
 * @returns A disclosure and a binder that owns the current results until close.
 */
export function articleFind() {
  const controls = findControls();
  const { panel, summary, form, input, previous, next } = controls;
  const bind = (navigation: ReadingNavigation) => {
    panel.hidden = false;
    const { reset, visit, run } = findResults(navigation, controls);
    reset();
    input.oninput = reset;
    form.onsubmit = (event) => {
      event.preventDefault();
      run();
    };
    previous.onclick = () => {
      visit(-1);
    };
    next.onclick = () => {
      visit(1);
    };
    panel.ontoggle = () => {
      if (panel.open) input.focus();
      else {
        input.value = "";
        reset();
      }
    };
    panel.onkeydown = (event) => {
      if (event.key !== "Escape" || !panel.open || event.isComposing) return;
      event.preventDefault();
      panel.open = false;
      summary.focus();
    };
    return () => {
      reset();
      panel.hidden = true;
      form.onsubmit = null;
      input.oninput = null;
      previous.onclick = next.onclick = null;
      panel.ontoggle = panel.onkeydown = null;
    };
  };
  return { panel, bind };
}
