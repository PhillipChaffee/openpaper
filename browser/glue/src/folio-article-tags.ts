import type { ArchiveState } from "./folio-edit-head";
import type { articleArchive } from "./article-archive";
import { validTagName } from "./article-tag-action";
import { articleTags, type TagPanelChoice } from "./article-tags";
import type { LibraryView } from "./article-transport";
import { confirmedScope, type Binding } from "./confirmed";
import type { folioOrganization } from "./folio-organization";
import { retryTag, tagRecovery } from "./folio-tag-recovery";
import type { ArticleSummary, ArticleSnapshot } from "./resources";

type Selection = {
  binding: Binding;
  archive?: (LibraryView & { signal?: AbortSignal }) | undefined;
  current?: (() => boolean) | undefined;
};
type Source = {
  panel: HTMLElement;
  rows: HTMLElement;
  archive: ReturnType<typeof articleArchive> | undefined;
  tags: ReturnType<typeof folioOrganization>;
  title: (id: string) => string;
  listCurrent: () => boolean;
  reload: () => Promise<void>;
};
type Story = { summary: ArticleSummary };

/** Check both the selected local replica and its independently granted remote account.
 * @param selection - Reader scope at installation time.
 * @param panel - Root retired on a picker or session change.
 * @returns Current replica predicate, ignoring sequence advances.
 */
export function folioLifetime(selection: Selection, panel: HTMLElement) {
  const { archive } = selection;
  const signal = archive?.signal;
  const scope = JSON.stringify(confirmedScope(selection.binding));
  const matches = (binding: Binding) =>
    JSON.stringify(confirmedScope(binding)) === scope;
  return () => {
    if (
      !panel.isConnected ||
      selection.archive !== archive ||
      signal?.aborted ||
      signal !== archive?.signal ||
      selection.current?.() === false ||
      !matches(selection.binding)
    )
      return false;
    if (!archive) return true;
    const { identity, binding } = archive;
    return (
      archive.active() &&
      matches(binding) &&
      identity.account === binding.remote.account &&
      identity.server === binding.remote.server &&
      identity.library === binding.remote.library &&
      identity.device === binding.device &&
      identity.epoch === binding.epoch
    );
  };
}

/** Explain why the article is read-only without displacing its confirmed list.
 * @param queue - Latest verified queue head for this signed-in reader.
 * @param article - Live row and its presence in the last successful snapshot.
 * @param article.summary - Current article metadata.
 * @param article.verified - Whether the open body still belongs to the selection.
 * @param signedIn - Whether the selection owns a verified editor.
 * @returns Recovery instructions, or an empty string when editing is permitted.
 */
function restriction(
  queue: ArchiveState | undefined,
  article: { summary: ArticleSummary; verified: boolean },
  signedIn: boolean,
) {
  if (!navigator.onLine) return "Offline. Reconnect to edit tags.";
  if (!signedIn) return "Sign in to edit tags.";
  if (!article.verified)
    return "Download again to verify this article before editing tags.";
  if (article.summary.lifecycle === "Trashed")
    return "Restore this article to edit tags.";
  if (!queue) return "Checking saved changes…";
  if (queue.unavailable)
    return "Could not verify saved changes. Reopen the library.";
  if (queue.order) return queue.message;
  if (queue.tag) return "Return to the list and choose " + retryTag + ".";
  if (queue.folder)
    return "Finish the queued folder change in Library settings.";
  if (queue.pending)
    return "Finish the pending article move before editing tags.";
  return "";
}

/** Include only the fields checked by the shared device reservation.
 * @param summary - Latest row paired with the mounted body.
 * @returns Detached article witness for one explicit choice.
 */
function witness(summary: ArticleSummary) {
  const { id, generation, lifecycle, folder } = summary;
  return { id, generation, lifecycle, folder };
}

/** Keep permission to submit distinct from the lifetime of an already accepted result.
 * @param article - Row retained during refreshes of this opening.
 * @param generation - Generation of the displayed body.
 * @returns Revisions for the mounted witness and uninterrupted delivery.
 */
function openingChecks(article: Story, generation: number | undefined) {
  let revision = 0;
  let permission = 0;
  let previous = "";
  let present = true;
  return {
    revision: () => revision,
    permission: () => permission,
    retire: () => {
      revision++;
    },
    verify(snapshot?: ArticleSnapshot) {
      present = !!snapshot?.summaries.some((s) => s.id === article.summary.id);
    },
    check() {
      const { summary } = article;
      const verified = present && summary.generation === generation;
      const key = JSON.stringify(witness(summary));
      if (!verified || !navigator.onLine) permission++;
      const changed = key !== previous;
      if (changed) {
        revision++;
        previous = key;
      }
      return { summary, verified, revision, changed };
    },
  };
}

/** Retain a single disclosure and draft for exactly one opening.
 * @param article - Stable row underlying both normal and passage entry.
 * @param generation - Generation of the verified article body.
 * @param view - Library-scope controls and session guard.
 * @returns Mounted controls, snapshot painter and in-flight retirement fence.
 */
function opening(
  article: Story,
  generation: number | undefined,
  view: Source & { active: () => boolean; binding: Binding },
) {
  const { archive, active, tags } = view;
  const { id } = article.summary;
  const checks = openingChecks(article, generation);
  let feedback = "";
  let queue: ArchiveState | undefined;
  const mounted = () =>
    editor.panel.isConnected && active() && article.summary.id === id;
  const choose = dispatch(article, {
    ...view,
    mounted,
    ...checks,
    report: (message) => {
      feedback = message;
      paint();
    },
  });
  const editor = articleTags({
    choose,
    validName: (name) => validTagName(view.binding, name),
  });
  view.panel.append(editor.panel);
  const paint = (state = queue) => {
    queue = state;
    if (!mounted()) return;
    const { summary, verified, revision, changed } = checks.check();
    if (changed) feedback = "";
    const reason = restriction(queue, { summary, verified }, !!archive);
    const message = [queue?.busy ? queue.message : feedback, reason]
      .filter(Boolean)
      .join(" ");
    editor.paint({
      entries: tags.entries(id),
      revision,
      editable: !reason,
      busy: !!queue?.busy,
      message,
    });
  };
  const verify = (snapshot?: ArticleSnapshot) => {
    checks.verify(snapshot);
    paint();
  };
  return { panel: editor.panel, paint, verify, retire: checks.retire };
}

/** Keep list and article recovery in sync while retaining the verified offline reader.
 * @param selection - Account, replica and optional live editor.
 * @param source - Retained Folio list, controls and shared queue.
 * @returns Connection shared by all rows in this library.
 */
export function folioArticleTags(selection: Selection, source: Source) {
  const { panel, archive, rows, tags } = source;
  const active = folioLifetime(selection, panel);
  const recovery =
    archive &&
    tagRecovery(rows, {
      current: () => active() && source.listCurrent(),
      send: archive.performTag,
      tag: tags.title,
      title: source.title,
    });
  let reader: ReturnType<typeof opening> | undefined;
  let queue: ArchiveState | undefined;
  const paint = (state = queue) => {
    queue = state;
    if (!active()) return;
    recovery?.paint(queue);
    reader?.paint(queue);
  };
  archive?.watch(paint);
  const change = () => {
    if (!navigator.onLine) recovery?.leave();
    paint();
  };
  window.addEventListener("online", change);
  window.addEventListener("offline", change);
  const observer = new MutationObserver(() => {
    if (panel.isConnected) return;
    observer.disconnect();
    window.removeEventListener("online", change);
    window.removeEventListener("offline", change);
  });
  observer.observe(document.body, { subtree: true, childList: true });
  return {
    open(article: Story, generation: number | undefined, host = panel) {
      recovery?.leave();
      reader = opening(article, generation, {
        ...source,
        panel: host,
        active,
        binding: selection.binding,
      });
      reader.paint(queue);
      return reader.panel;
    },
    close() {
      reader?.retire();
      reader = undefined;
    },
    verify(snapshot?: ArticleSnapshot) {
      reader?.verify(snapshot);
    },
    leave: recovery?.leave,
    paint,
  };
}

type Dispatch = Source & {
  mounted: () => boolean;
  revision: () => number;
  permission: () => number;
  report: (message: string) => void;
};
/** Pin one mounted witness through every step, including a cache-only name refresh.
 * @param article - Stable displayed row, updated in place.
 * @param view - Current editor callbacks and shared queue owner.
 * @returns Submission callback for this opening only.
 */
function dispatch(article: Story, view: Dispatch) {
  return async (choice: TagPanelChoice) => {
    const displayed = witness(article.summary);
    const version = view.revision();
    const permission = view.permission();
    const sameOpening = () =>
      view.mounted() &&
      version === view.revision() &&
      JSON.stringify(witness(article.summary)) === JSON.stringify(displayed);
    const current = () =>
      sameOpening() && navigator.onLine && permission === view.permission();
    if (!view.archive || !current()) return false;
    const reload =
      choice.kind === "name"
        ? async () => {
            if (!sameOpening()) return false;
            await view.reload();
            return view.tags.named(choice.tag);
          }
        : undefined;
    view.report("");
    const result = await view.archive
      .performTag({ current, choice, displayed }, reload)
      .catch(() => undefined);
    // A committed creation or label may survive a failed download that barred subsequent writes.
    const savedName = result?.confirmed && "name" in choice;
    if (!(savedName ? sameOpening() : current())) return false;
    view.report(
      result?.message ??
        "Tag change unconfirmed. Check the library and try again.",
    );
    return !!result?.confirmed;
  };
}
