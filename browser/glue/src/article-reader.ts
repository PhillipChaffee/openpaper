import { displayTitle, type ArticleSummary } from "./resources";
import { bindReadingPosition } from "./reading-position";
import { prepareOpening, type ArticleSource } from "./article-opening";
import { label, readingControls } from "./reading-controls";
import { bindArticleEpub, bindArticleExport } from "./article-export";
import { bindArticlePrint } from "./article-print";
import type { folioArticleTags } from "./folio-article-tags";
import type { articleArchive } from "./article-archive";
import type { FolioPreferences } from "./folio-preferences";
import { favoriteButton, folioSource } from "./folio-row";
import { articleHighlights } from "./article-highlights";
import type { AnnotationReader } from "./article-annotation-reader";
import type {
  HighlightRef,
  articleHighlightStore,
} from "./article-highlight-store";

type Summary = ArticleSummary;
export type Article = ArticleSource & {
  preferences?: FolioPreferences | undefined;
  active?: (() => boolean) | undefined;
  leave?: () => void;
  openFavorite?: HTMLButtonElement;
  openLifecycle?: HTMLElement;
  archive: ReturnType<typeof articleArchive> | undefined;
  tags?: ReturnType<typeof folioArticleTags> | undefined;
  highlights?:
    | {
        current: () => boolean;
        annotations?: AnnotationReader | undefined;
        open: (
          ref: HighlightRef,
          text: string,
          guard: () => void,
        ) => ReturnType<typeof articleHighlightStore>;
      }
    | undefined;
  restoreFocus: (returnToResults?: () => void) => void;
};

const unavailable = "This article is unavailable offline.";

/** Reflect lifecycle changes in an existing row or open article marker.
 * @param marker - The visible collection indicator.
 * @param lifecycle - Current confirmed lifecycle, independent of local edits.
 */
export function paintLifecycle(
  marker: HTMLElement,
  lifecycle: Summary["lifecycle"],
) {
  const text = lifecycle === "Trashed" ? "In Trash" : "Archived";
  if (marker.textContent !== text) marker.textContent = text;
  marker.hidden = lifecycle === "Inbox";
}

/** Display a verified collection without changing the article title or body.
 * @param summary - Metadata for the currently selected item.
 * @returns Lifecycle label, hidden for an Inbox article.
 */
export function lifecycleMarker(summary: Summary) {
  const marker = label("small", "");
  marker.className = "article-lifecycle";
  paintLifecycle(marker, summary.lifecycle);
  return marker;
}

/** Place the verified hostname, literal title and full source in reading order.
 * @param panel - Current reading surface.
 * @param article - Selected item and layout preferences.
 * @param heading - Stable keyboard target for the opened article.
 */
function appendTitle(
  panel: HTMLElement,
  article: Article,
  heading: HTMLElement,
) {
  const source = article.preferences && folioSource(article.summary.url);
  if (source) panel.append(source);
  panel.append(heading);
  if (article.summary.url) {
    const url = label("small", article.summary.url, "ltr");
    if (article.preferences) url.className = "folio-url";
    panel.append(url);
  }
}

/** Announce the result of opening or acting on the current article.
 * @returns An initially pending live region.
 */
function actionStatus() {
  const status = label("div", "Opening article…");
  status.setAttribute("role", "status");
  status.setAttribute("aria-label", "Article actions");
  return status;
}

/** Create the announcement for the selected article lifecycle.
 * @param article - Selected item whose collection can change while open.
 * @returns Marker mounted alongside the title.
 */
function openMarker(article: Article) {
  const lifecycle = lifecycleMarker(article.summary);
  lifecycle.setAttribute("role", "status");
  article.openLifecycle = lifecycle;
  return lifecycle;
}

/** Create the focus target for a newly opened article.
 * @param summary - Confirmed title and metadata.
 * @returns Focusable reader heading.
 */
function articleHeading(summary: Summary) {
  const heading = label("h2", displayTitle(summary.title), "auto");
  heading.tabIndex = -1;
  return heading;
}

type Origin = { panel: HTMLElement; list: HTMLElement };

/** Retire controls before returning focus to the originating article row or results.
 * @param article - Article owning the active read and pending actions.
 * @param origin - Original panel and library contents with their filters and scroll state.
 * @param restoreFocus - Optional results page focus target for this opening.
 */
function returnToLibrary(
  article: Article,
  origin: Origin,
  restoreFocus?: () => void,
) {
  const { panel, list } = origin;
  delete article.leave;
  delete article.openFavorite;
  delete article.openLifecycle;
  article.tags?.close();
  article.archive?.close();
  panel.className = "";
  panel.replaceChildren(list);
  article.restoreFocus(restoreFocus);
}

/** Keep focus order aligned with the installed toolbar, body and footer.
 * @param panel - The connected article panel.
 * @param article - The item, including optional local reader preferences.
 * @param active - Whether its local preferences still belong to this item.
 * @returns Controls in their keyboard order for the current layout.
 */
function placeTools(
  panel: HTMLElement,
  article: Article,
  active: () => boolean,
) {
  const controls = readingControls(
    article.preferences ? { target: panel, active } : undefined,
  );
  const { size, share, indicator, estimate, body, style, tools } = controls;
  if (!article.preferences) {
    panel.append(
      size,
      share,
      style.panel,
      tools.panel,
      indicator,
      estimate,
      body,
    );
    return controls;
  }
  const favorite = favoriteButton(article.preferences, active);
  style.panel.name = tools.panel.name;
  article.openFavorite = favorite;
  panel.append(
    style.panel,
    favorite,
    indicator,
    estimate,
    body,
    size,
    share,
    tools.panel,
  );
  return controls;
}

/** Bind the existing reading tools and the exact, device-local highlights independently.
 * @param panel - Reader controls and article viewport.
 * @param article - Selected article and its current replica guard.
 * @param opening - Metadata pinned before reading and the bound reading tools.
 * @param opening.summary - Original article identity and generation.
 * @param opening.result - Verified article body and digest.
 * @param opening.controls - Existing navigation and body controls.
 * @returns Binder sharing the original scalar navigation for this opening.
 */
function navigationTools(
  panel: HTMLElement,
  article: Article,
  opening: {
    summary: Summary;
    result: NonNullable<Awaited<ReturnType<Article["read"]>>>;
    controls: ReturnType<typeof readingControls>;
  },
) {
  const { summary, result, controls } = opening;
  const { id: item, generation } = summary;
  const { digest } = result;
  const source = article.highlights;
  const ref = digest && { item, generation, digest };
  const current = () =>
    !!source?.current() &&
    article.summary.id === item &&
    article.summary.generation === generation;
  const bind: typeof controls.tools.bind = (navigation, words) => {
    const stopTools = controls.tools.bind(navigation, words);
    const stopHighlights =
      source && ref && result.generation === generation && current()
        ? articleHighlights(controls.body, navigation, {
            host: panel,
            title: displayTitle(summary.title),
            current,
            annotations: source.annotations && { ...source.annotations, ref },
            open: (guard) => source.open(ref, navigation.text, guard),
          })
        : undefined;
    return () => {
      try {
        stopHighlights?.();
      } finally {
        stopTools();
      }
    };
  };
  return bind;
}

/**
 * Read the selected body while retaining its original list and focus target.
 * @param panel - Container owned by this selection only.
 * @param list - Original library contents.
 * @param article - Verified item metadata and its scoped read.
 */
export async function openArticle(
  panel: HTMLElement,
  list: HTMLElement,
  article: Article,
) {
  const show = mountArticle({ panel, list }, article);
  show(await prepareOpening(article));
}

/** Give each Folio opening a distinct native fullscreen target.
 * @param host - Account-scoped container retaining the library between openings.
 * @param article - Selected row and its installed reader preferences.
 * @returns Panel containing every control for this opening.
 */
function articlePanel(host: HTMLElement, article: Article) {
  if (!article.preferences) return host;
  const panel = document.createElement("div");
  host.replaceChildren(panel);
  return panel;
}

/** Install the shared article surface for a normal read or a prevalidated passage.
 * @param origin - Selected panel and library contents retained until Back.
 * @param article - Stable row that owns lifecycle and favorite updates.
 * @param passage - Optional local anchor and focus return for this opening only.
 * @param passage.initial - Scalar start validated against the exact body.
 * @param passage.restoreFocus - Return to the results that initiated this read.
 * @returns Presenter for the body and its position subscription.
 */
export function mountArticle(
  origin: Origin,
  article: Article,
  passage?: { initial: number; restoreFocus: () => void },
) {
  const panel = articlePanel(origin.panel, article);
  const back = label("button", "← Back to articles");
  back.type = "button";
  const meter = readingMeter(panel, article, back);
  const heading = articleHeading(article.summary);
  const lifecycle = openMarker(article);
  const status = actionStatus();
  let close = () => {};
  const leave = () => {
    if (article.leave !== leave) return;
    back.onclick = null;
    close();
    returnToLibrary(article, origin, passage?.restoreFocus);
  };
  back.onclick = article.leave = leave;
  const state = article.preferences;
  panel.replaceChildren(back);
  if (meter) panel.append(meter);
  appendTitle(panel, article, heading);
  panel.append(lifecycle, status);
  const active = () =>
    status.isConnected && article.preferences === state && !!article.active?.();
  const controls = placeTools(panel, article, active);
  if (!passage) heading.focus();
  return (opening: Awaited<ReturnType<typeof prepareOpening>>) => {
    if (!status.isConnected) return;
    if (!opening) {
      status.textContent = unavailable;
      return;
    }
    const { summary, result, connection } = opening;
    const { size, indicator, estimate, body, style } = controls;
    revealBody(controls, status, result);
    close = bindReadingPosition(body, result.key, {
      button: size,
      indicator,
      estimate,
      words: result.wordEnds,
      meter,
      onProgress: (percent) => {
        if (active()) state?.record(percent);
      },
      style,
      navigate: navigationTools(panel, article, { summary, result, controls }),
      ...(connection && { connect: connection(panel, body) }),
      ...(passage && { initial: passage.initial }),
    });
    const tags = article.tags?.open(article, result.generation, panel);
    const afterTools = tags ?? (state && controls.tools.panel);
    void article.archive?.open(article, indicator, afterTools);
    if (passage) body.focus();
    else if (document.activeElement === heading)
      panel.scrollIntoView({ block: "start" });
  };
}

/** Reveal the verified text and enable the existing local export and print actions.
 * @param controls - Hidden controls and text viewport for this opening.
 * @param status - Live region for file actions.
 * @param result - Exact body and portable document from one checkpoint.
 */
function revealBody(
  controls: ReturnType<typeof readingControls>,
  status: HTMLElement,
  result: NonNullable<Awaited<ReturnType<Article["read"]>>>,
) {
  status.textContent = "";
  const { size, share, indicator, estimate, body } = controls;
  body.textContent = result.text;
  for (const control of [
    body,
    size,
    share,
    controls.style.panel,
    indicator,
    estimate,
  ])
    control.hidden = false;
  bindArticleExport(controls.save, status, result.portable);
  bindArticlePrint(controls.print, status);
  bindArticleEpub(controls.epub, status, result.portable);
}

/** Add the visual counterpart of the existing non-live progress text.
 * @param panel - The reading surface for this specific selection.
 * @param article - The selected item and its installed library preferences.
 * @param back - Back action for returning to the originating library.
 * @returns A decorative meter for the installed reader.
 */
function readingMeter(
  panel: HTMLElement,
  article: Article,
  back: HTMLButtonElement,
) {
  if (!article.preferences) return undefined;
  panel.className = "folio-reader";
  back.className = "folio-back";
  back.setAttribute("aria-label", "Back to articles in Library");
  const meter = document.createElement("progress");
  meter.className = "folio-progress";
  meter.setAttribute("aria-hidden", "true");
  meter.max = 100;
  meter.value = 0;
  return meter;
}
