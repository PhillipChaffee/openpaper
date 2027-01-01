import type { FullscreenArticle } from "./article-fullscreen";
import { readingStyle } from "./reading-style";
import { articleFind } from "./article-find";
import { pacedReading } from "./paced-reading";
import { PacedArticle } from "../../../target/browser-store/openpaper_browser";
import type { ReadingNavigation } from "./reading-position";

/**
 * Create a reading control using only literal text from the saved item.
 * @param tag - HTML element to create.
 * @param text - Visible content, never interpreted as markup.
 * @param direction - Text direction when it differs from the reader controls.
 * @returns A detached element.
 */
export function label<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text: string,
  direction?: "auto" | "ltr",
) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (direction) node.setAttribute("dir", direction);
  return node;
}

/**
 * Keep an article action unavailable until the confirmed body is shown.
 * @param name - Accessible action name.
 * @param className - Reader action styling.
 * @returns An initially hidden article button.
 */
function articleControl(name: string, className: string) {
  const button = label("button", name);
  button.type = "button";
  button.className = className;
  button.hidden = true;
  return button;
}

/**
 * Create the named keyboard scroll region before its body is available.
 * @returns A hidden viewport ready to receive literal text.
 */
function articleBody() {
  const body = label("div", "");
  body.className = "article-text";
  body.hidden = true;
  body.tabIndex = 0;
  body.setAttribute("role", "region");
  body.setAttribute("aria-label", "Article text");
  return body;
}

/** Attach local reading modes to the verified article and its scalar anchor.
 * @returns The initial Find disclosure and navigation binder.
 */
function readingTools() {
  const find = articleFind();
  const bind = (navigation: ReadingNavigation, words: Uint32Array) => {
    const stopFind = find.bind(navigation);
    if (!words.length) return stopFind;
    const pace = pacedReading();
    pace.panel.name = find.panel.name;
    find.panel.after(pace.panel);
    const stopPace = pace.bind({
      current: navigation.current,
      seek: navigation.seek,
      advance: navigation.advance,
      open: (anchor) => new PacedArticle(navigation.text, anchor),
    });
    return () => {
      stopPace();
      stopFind();
    };
  };
  return { panel: find.panel, bind };
}

/** Prepare controls that remain hidden until the selected article's body is ready.
 * @param article - Optional Folio target for user-initiated full screen.
 * @returns Reader actions, reading indicators and the text viewport.
 */
export function readingControls(article?: FullscreenArticle) {
  const size = articleControl("Large type", "article-size");
  const save = articleControl("Save article JSON", "article-save");
  const print = articleControl("Print article", "article-print");
  const epub = articleControl("Save EPUB", "article-save");
  const share = document.createElement("details");
  share.className = "article-export";
  share.hidden = true;
  share.append(label("summary", "Export and print"), save, print, epub);
  const indicator = label("p", "");
  indicator.className = "article-progress";
  indicator.hidden = true;
  const estimate = label("p", "");
  estimate.className = "article-estimate";
  estimate.hidden = true;
  const body = articleBody();
  return {
    size,
    share,
    save,
    print,
    epub,
    indicator,
    estimate,
    body,
    style: readingStyle(body, article),
    tools: readingTools(),
  };
}
