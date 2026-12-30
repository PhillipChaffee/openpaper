import { displayTitle, type ArticleSummary } from "./resources";
import { bindReadingPosition } from "./reading-position";
import { positionPrompt, type PositionReader } from "./reading-position-prompt";
import { label, readingControls } from "./reading-controls";
import { bindArticleEpub, bindArticleExport } from "./article-export";
import { bindArticlePrint } from "./article-print";
import type { articleArchive } from "./article-archive";
import type { FolioPreferences } from "./folio-preferences";
import { favoriteButton, folioSource } from "./folio-row";
import { articleHighlights } from "./article-highlights";
import type {
  HighlightRef,
  articleHighlightStore,
} from "./article-highlight-store";

type Summary = ArticleSummary;
export type Article = {
  summary: Summary;
  preferences?: FolioPreferences | undefined;
  active?: (() => boolean) | undefined;
  leave?: () => void;
  openFavorite?: HTMLButtonElement;
  openLifecycle?: HTMLElement;
  archive: ReturnType<typeof articleArchive> | undefined;
  positions?: PositionReader | undefined;
  highlights?:
    | {
        current: () => boolean;
        open: (
          ref: HighlightRef,
          text: string,
          guard: () => void,
        ) => ReturnType<typeof articleHighlightStore>;
      }
    | undefined;
  restoreFocus: () => void;
  read: () => Promise<
    | {
        text: string;
        key: string | undefined;
        digest: string | undefined;
        generation: number | undefined;
        portable: string | undefined;
        wordEnds: Uint32Array;
      }
    | undefined
  >;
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

/** Retire controls before returning focus to the originating article row.
 * @param article - Article owning the active read and pending actions.
 * @param panel - Persistent selection panel.
 * @param list - Original list with the user's filters and scroll state.
 */
function returnToLibrary(
  article: Article,
  panel: HTMLElement,
  list: HTMLElement,
) {
  delete article.leave;
  delete article.openFavorite;
  delete article.openLifecycle;
  article.archive?.close();
  panel.className = "";
  panel.replaceChildren(list);
  article.restoreFocus();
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
  const controls = readingControls();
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
    body,
    size,
    share,
    tools.panel,
    estimate,
  );
  return controls;
}

/** Bind a subscriber only if the body and the currently opened row agree.
 * @param panel - Retained article panel containing the progress readouts.
 * @param article - Selected row, which may have changed during the body read.
 * @param opening - Summary pinned before the read and its verified result.
 * @param opening.summary - Item metadata as it appeared when opened.
 * @param opening.result - Verified immutable body from one checkpoint.
 * @returns Optional connector for the exact immutable content generation.
 */
function positionConnection(
  panel: HTMLElement,
  article: Article,
  opening: {
    summary: Summary;
    result: NonNullable<Awaited<ReturnType<Article["read"]>>>;
  },
) {
  const { id: item, generation } = opening.summary;
  const { digest } = opening.result;
  if (
    !article.positions ||
    !digest ||
    opening.result.generation !== generation ||
    article.summary.generation !== generation
  )
    return {};
  return {
    connect: positionPrompt(
      panel,
      { item, generation, digest },
      article.positions,
    ),
  };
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
  const current = () =>
    !!source?.current() &&
    article.summary.id === item &&
    article.summary.generation === generation;
  const bind: typeof controls.tools.bind = (navigation, words) => {
    const stopTools = controls.tools.bind(navigation, words);
    const stopHighlights =
      source && digest && result.generation === generation && current()
        ? articleHighlights(controls.body, navigation, {
            host: panel,
            title: displayTitle(summary.title),
            current,
            open: (guard) =>
              source.open({ item, generation, digest }, navigation.text, guard),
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
  const back = label("button", "← Back to articles");
  back.type = "button";
  const summary = article.summary;
  const meter = readingMeter(panel, article, back);
  const heading = articleHeading(article.summary);
  const lifecycle = openMarker(article);
  const status = actionStatus();
  let close = () => {};
  back.onclick = article.leave = () => {
    close();
    returnToLibrary(article, panel, list);
  };
  const state = article.preferences;
  panel.replaceChildren(back);
  if (meter) panel.append(meter);
  appendTitle(panel, article, heading);
  panel.append(lifecycle, status);
  const active = () =>
    status.isConnected && article.preferences === state && !!article.active?.();
  const controls = placeTools(panel, article, active);
  const { size, share, indicator, estimate, body, style } = controls;
  heading.focus();
  const result = await article.read().catch(() => undefined);
  if (!status.isConnected) return;
  if (!result) {
    status.textContent = unavailable;
    return;
  }
  status.textContent = "";
  body.textContent = result.text;
  for (const control of [body, size, share, style.panel, indicator, estimate])
    control.hidden = false;
  bindArticleExport(controls.save, status, result.portable);
  bindArticlePrint(controls.print, status);
  bindArticleEpub(controls.epub, status, result.portable);
  void article.archive?.open(article, indicator, state ? estimate : indicator);
  close = bindReadingPosition(body, result.key, {
    button: size,
    indicator,
    estimate,
    words: result.wordEnds,
    onProgress: (percent) => {
      if (meter) meter.value = percent;
      if (active()) state?.record(percent);
    },
    style,
    navigate: navigationTools(panel, article, { summary, result, controls }),
    ...positionConnection(panel, article, { summary, result }),
  });
  if (document.activeElement === heading)
    panel.scrollIntoView({ block: "start" });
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
