import type { ReadingNavigation } from "./reading-position";
import { summaryInWorker } from "./article-summary-client";
import { summaryPassages, type SavePassage } from "./article-summary-passages";
import {
  summaryButton,
  summaryMarks,
  summaryRows,
} from "./article-summary-rows";

type Opening = {
  host: HTMLElement;
  body: HTMLElement;
  navigation: ReadingNavigation;
  current: () => boolean;
  save?: SavePassage | undefined;
};
const mounted = new WeakMap<HTMLElement, () => void>();

/** Construct the footer disclosure without reading or ranking article text.
 * @returns Disclosure, trigger and a status scoped to its contents.
 */
function controls() {
  const panel = document.createElement("details");
  panel.className = "article-summary";
  panel.name = "article-reading-mode";
  const trigger = document.createElement("summary");
  trigger.textContent = "Summary";
  const intro = document.createElement("p");
  intro.textContent =
    "Key sentences from this article, selected on your device.";
  const result = document.createElement("div");
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.setAttribute("aria-label", "Summary status");
  panel.append(trigger, intro, result, status);
  return { panel, trigger, result, status };
}

/** Render a complete set of ranked ranges into the disclosure.
 * @param opening - Revision and optional sentence editor.
 * @param view - Controls that own this presentation.
 * @param currentOpening - Identity of the presently open disclosure, if any.
 * @returns Result renderer and ownership of any temporary paint.
 */
function renderSummary(
  opening: Opening,
  view: ReturnType<typeof controls>,
  currentOpening: () => number | undefined,
) {
  const { body, navigation, save } = opening;
  const { panel, result, status } = view;
  return (pairs: Uint32Array) => {
    let marks: ReturnType<typeof summaryMarks>;
    const rows = summaryPassages(navigation, body, pairs);
    if (rows.length) {
      const list = summaryRows(rows, {
        opening: currentOpening,
        status,
        save,
        jump: ({ start }) => {
          panel.open = false;
          navigation.seek(start);
          body.focus({ preventScroll: true });
          body.scrollIntoView({ block: "nearest" });
        },
      });
      marks = summaryMarks(rows, () => currentOpening() !== undefined);
      result.append(list);
      if (marks) result.append(marks.button);
    }
    status.textContent = rows.length
      ? ""
      : "No key sentences were found in this article.";
    return marks;
  };
}

/** Keep the keyboard in the disclosure when replacing Retry with pending feedback.
 * @param view - Footer result container, live status and stable focus target.
 */
function showLoading(view: ReturnType<typeof controls>) {
  const { result, status } = view;
  if (result.contains(document.activeElement))
    view.trigger.focus({ preventScroll: true });
  status.textContent = "Selecting key sentences…";
  result.replaceChildren();
}

/** Resolve and present a summary only while its article and request are current.
 * @param opening - Exact text, navigation and optional edit callback.
 * @param view - Summary disclosure for that article.
 * @param owns - Synchronous check for the active article.
 * @returns A loader plus cancellation and registration cleanup.
 */
function requestSummary(
  opening: Opening,
  view: ReturnType<typeof controls>,
  owns: () => boolean,
) {
  const { navigation } = opening;
  const { panel, status, result } = view;
  let request: AbortController | undefined;
  let marks: ReturnType<typeof summaryMarks>;
  let ready = false;
  const active = () => panel.open && owns();
  let generation = 0;
  const render = renderSummary(opening, view, () =>
    active() ? generation : undefined,
  );
  const cancel = () => {
    generation++;
    if (ready && result.childElementCount) status.textContent = "";
    request?.abort();
    request = undefined;
  };
  const load = async () => {
    if (request || ready || !active()) return;
    const controller = new AbortController();
    request = controller;
    const live = () => !controller.signal.aborted && active();
    showLoading(view);
    try {
      const pairs = await summaryInWorker(
        navigation.text,
        panel,
        controller.signal,
        live,
      );
      if (!live()) return;
      marks = render(pairs);
      ready = true;
    } catch {
      if (!live()) return;
      status.textContent = "The summary is unavailable for this article.";
      result.replaceChildren(
        summaryButton("Retry", () => {
          void load();
        }),
      );
    } finally {
      if (request === controller) request = undefined;
    }
  };
  return {
    load,
    cancel,
    clear: () => {
      cancel();
      marks?.clear();
      marks = undefined;
      result.replaceChildren();
    },
  };
}

/** Preserve native selection during pointer use and return Escape focus to the trigger.
 * @param view - Footer disclosure and its native Summary control.
 * @param body - Article whose selection may be retained.
 * @param owns - Whether the original article remains current.
 */
function bindInput(
  view: ReturnType<typeof controls>,
  body: HTMLElement,
  owns: () => boolean,
) {
  const { panel, trigger } = view;
  panel.onkeydown = (event) => {
    if (event.key !== "Escape" || event.isComposing || !panel.open || !owns())
      return;
    event.preventDefault();
    panel.open = false;
    trigger.focus({ preventScroll: true });
  };
  panel.onmousedown = (event) => {
    const selection = panel.ownerDocument.getSelection();
    if (
      owns() &&
      selection &&
      !selection.isCollapsed &&
      body.contains(selection.anchorNode) &&
      event.target instanceof HTMLElement &&
      event.target.closest("button,summary")
    ) {
      event.preventDefault();
      event.target.focus({ preventScroll: true });
    }
  };
}

/** Add an on-demand local summary to one article's reading tools.
 * @param opening - Footer host, article viewport, original geometry, ownership and optional save actions.
 * @returns Idempotent cleanup for replacement, account changes or navigation away.
 */
export function mountArticleSummary(opening: Opening): () => void {
  const { host, body, current, navigation } = opening;
  mounted.get(host)?.();
  const view = controls();
  const { panel } = view;
  const adjacent =
    host.querySelector(":scope > .article-pace") ??
    host.querySelector(":scope > .article-find");
  if (adjacent) adjacent.after(panel);
  else host.append(panel);
  const node = body.firstChild;
  const owns = () => {
    try {
      return (
        panel.parentNode === host &&
        panel.isConnected &&
        body.isConnected &&
        body.firstChild === node &&
        !node?.nextSibling &&
        (node?.textContent ?? "") === navigation.text &&
        current()
      );
    } catch {
      return false;
    }
  };
  const requests = requestSummary(opening, view, owns);
  const observer = new MutationObserver((changes) => {
    if (!owns()) {
      stop();
      return;
    }
    const toggles = changes.filter(
      (change) => change.target === panel && change.attributeName === "open",
    );
    if (toggles.some((change) => change.oldValue !== null)) requests.cancel();
    if (toggles.length && panel.open) void requests.load();
  });
  const stop = () => {
    observer.disconnect();
    requests.clear();
    panel.onkeydown = panel.onmousedown = null;
    panel.remove();
    if (mounted.get(host) === stop) mounted.delete(host);
  };
  observer.observe(panel.ownerDocument, { childList: true, subtree: true });
  observer.observe(panel, {
    attributes: true,
    attributeFilter: ["open"],
    attributeOldValue: true,
  });
  if (node) observer.observe(node, { characterData: true });
  bindInput(view, body, owns);
  mounted.set(host, stop);
  return stop;
}
