import { articleHighlights } from "./article-highlights";
import type { Article } from "./article-reader";
import { mountArticleSummary } from "./article-summary";
import type { readingControls } from "./reading-controls";
import { displayTitle } from "./resources";

type Opening = {
  summary: Article["summary"];
  result: NonNullable<Awaited<ReturnType<Article["read"]>>>;
  controls: ReturnType<typeof readingControls>;
  active: () => boolean;
};

/** Share the original scalar navigation between Find, Pace, local highlights and Summary.
 * @param panel - Footer containing the current reader's controls.
 * @param article - Stable row with live metadata and its optional local highlight store.
 * @param opening - Verified read, navigation controls and the opening's ownership check.
 * @returns Position binder that releases each tool when navigation ends.
 */
export function navigationTools(
  panel: HTMLElement,
  article: Article,
  opening: Opening,
) {
  const { summary, result, controls, active } = opening;
  const { id: item, generation } = summary;
  const source = article.highlights;
  const ref = result.digest && { item, generation, digest: result.digest };
  let phase: "new" | "bound" | "retired" = "new";
  const current = () =>
    phase === "bound" &&
    active() &&
    result.generation === generation &&
    article.summary.id === item &&
    article.summary.generation === generation &&
    (source?.current() ?? true);
  const bind: typeof controls.tools.bind = (navigation, words) => {
    if (phase !== "new") return () => {};
    phase = "bound";
    const stopTools = controls.tools.bind(navigation, words);
    if (!current()) return stopTools;
    const highlights =
      source && ref
        ? articleHighlights(controls.body, navigation, {
            host: panel,
            title: displayTitle(summary.title),
            current,
            annotations: source.annotations && { ...source.annotations, ref },
            open: (guard) => source.open(ref, navigation.text, guard),
          })
        : undefined;
    const stopSummary = mountArticleSummary({
      host: panel,
      body: controls.body,
      navigation,
      current,
      save: highlights?.save,
    });
    return () => {
      if (phase === "retired") return;
      phase = "retired";
      try {
        stopSummary();
      } finally {
        try {
          highlights?.();
        } finally {
          stopTools();
        }
      }
    };
  };
  return bind;
}
