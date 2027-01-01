import { articleAnnotationConnection } from "./article-annotation-connection";
import { deliverAnnotations } from "./article-annotation-delivery";
import type { AnnotationOpening } from "./article-annotation-lifetime";
import type { Highlight } from "./article-highlight-store";
import type { articleHighlightsList } from "./article-highlights-list";

export type AnnotationReader = Pick<
  AnnotationOpening,
  "db" | "binding" | "identity" | "verified"
>;
type Source = AnnotationReader & Pick<AnnotationOpening, "ref">;
type View = Pick<AnnotationOpening, "text" | "current" | "refresh"> & {
  status: HTMLElement;
};

/** Mount the article's optional connection only once the checked list is ready.
 * A page restored from the browser cache needs a fresh session and checkpoint check.
 * @param source - Exact replica and verified article reference, if eligible.
 * @param view - Local highlights, their lifetime and their passive repaint.
 * @returns Hooks for hydration, committed edits and retirement.
 */
function annotationReader(source: Source | undefined, view: View) {
  if (!source || !view.text) return undefined;
  const { status, text, current, refresh } = view;
  let suspended = false;
  let hydrated = false;
  let stale = false;
  const invalidate = () => {
    stale = true;
  };
  let connection: ReturnType<typeof articleAnnotationConnection> | undefined;
  const start = () => {
    hydrated = true;
    if (connection || suspended || !current()) return;
    connection = articleAnnotationConnection({
      ...source,
      text,
      current,
      refresh,
      deliver: deliverAnnotations,
    });
    status.after(connection.panel);
    connection.start();
    window.removeEventListener("storage", invalidate);
    if (stale) refresh();
  };
  const suspend = () => {
    suspended = true;
    stale = true;
    connection?.stop();
    connection?.panel.remove();
    connection = undefined;
  };
  const restore = (event: PageTransitionEvent) => {
    if (!event.persisted) return;
    suspended = false;
    if (hydrated) start();
  };
  // Bridge the first local read until the exact article subscription takes over.
  window.addEventListener("storage", invalidate);
  window.addEventListener("pagehide", suspend);
  window.addEventListener("pageshow", restore);
  return {
    start,
    changed: () => connection?.changed(),
    stop() {
      window.removeEventListener("storage", invalidate);
      window.removeEventListener("pagehide", suspend);
      window.removeEventListener("pageshow", restore);
      suspend();
    },
  };
}

type Local = {
  text: string;
  current: () => boolean;
  read: (initial: boolean) => Promise<Highlight[] | string | undefined>;
  repaint: (update: (rows: Highlight[]) => void) => void;
};

/** Only deliberate refresh adopts the latest revision into an open draft.
 * @param source - Optional session for this exact article.
 * @param view - Local list and draft revision owner.
 * @param local - Checked reads serialized with local mutations.
 * @returns Lifecycle and explicit refresh for one reader opening.
 */
export function connectHighlights(
  source: Source | undefined,
  view: ReturnType<typeof articleHighlightsList>,
  local: Local,
) {
  const sync = annotationReader(source, {
    status: view.status,
    text: local.text,
    current: local.current,
    refresh: () => {
      local.repaint(view.update);
    },
  });
  const refresh = async (initial = false) => {
    const accept = view.prepareRefresh();
    const rows = await local.read(initial);
    if (Array.isArray(rows) && local.current()) {
      accept(rows);
      sync?.start();
    }
  };
  return { sync, refresh };
}
