import type { ArchiveAction } from "./archive-delivery";
import { isMoveTarget, type PendingArchive } from "./archive-outbox-store";
import { option } from "./folder-filter";
import type { ArticleSummary } from "./resources";

type Folder = Readonly<{ id: string; title: string }>;
type Article = { summary: ArticleSummary };
type Send = (action: ArchiveAction) => Promise<void>;
type Status = {
  busy: boolean;
  unavailable: boolean;
  pending?: PendingArchive | undefined;
};
const root = "Root";
const move = "Move article";

/** Keep the user's draft if a background update leaves membership intact.
 * @param select - Stable picker for this open article.
 * @returns A function to reconcile the latest verified choices.
 */
function choices(select: HTMLSelectElement) {
  let previous: string | undefined;
  let rendered: readonly Folder[] | undefined;
  return (folders: readonly Folder[], current: string, retry?: string) => {
    const draft = select.value;
    if (rendered !== folders) {
      select.replaceChildren(
        option(root, "No folder"),
        ...folders.map(({ id, title }) => option(id, title)),
      );
      rendered = folders;
    }
    const known = draft === root || folders.some(({ id }) => id === draft);
    select.value = retry ?? (previous === current && known ? draft : current);
    previous = retry === undefined ? current : undefined;
  };
}

/** Bind a single click to the displayed destination and operation.
 * @param controls - Connected native controls for this reading session.
 * @param controls.select - Folder choice from the verified library.
 * @param controls.button - Explicit move or retry button.
 * @param context - Confirmed article and the specific pending operation.
 * @param context.article - Open article whose summary can change in place.
 * @param context.folders - Available confirmed folders.
 * @param context.retry - Immutable pending operation, if present.
 * @param send - Shared article delivery path.
 */
function arm(
  controls: { select: HTMLSelectElement; button: HTMLButtonElement },
  context: {
    article: Article;
    folders: readonly Folder[];
    retry?: PendingArchive | undefined;
  },
  send: Send,
) {
  const { select, button } = controls;
  const { article, folders, retry } = context;
  const { id: item, folder } = article.summary;
  const target = select.value;
  button.onclick = null;
  if (
    !isMoveTarget(target) ||
    (retry ? retry.target !== target : target === (folder ?? root)) ||
    (target !== root && !folders.some(({ id }) => id === target))
  ) {
    button.disabled = true;
    return;
  }
  button.disabled = false;
  const click = () => {
    if (
      !button.isConnected ||
      button.disabled ||
      button.onclick !== click ||
      target !== select.value ||
      folder !== article.summary.folder
    )
      return;
    return send(
      retry ? { item, target, retry: retry.operation } : { item, target },
    );
  };
  button.onclick = click;
}

/** Place folder moves in the same single-operation queue as archive actions.
 * @param before - Reading toolbar insertion point.
 * @param source - Live article and confirmed folder lookup.
 * @param source.article - Article whose placement comes only from the feed.
 * @param source.folders - Current folders, including empty ones.
 * @param send - Explicit article action.
 * @returns A refresh callback for this open article only.
 */
export function articleMove(
  before: HTMLElement,
  source: { article: Article; folders: () => readonly Folder[] },
  send: Send,
) {
  const group = document.createElement("div");
  group.className = "article-placement";
  group.hidden = true;
  const label = document.createElement("label");
  label.textContent = "Folder";
  label.className = "article-order";
  const select = document.createElement("select");
  select.id = "article-move-target";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "article-move";
  label.append(select);
  group.append(label, button);
  before.before(group);
  const refresh = choices(select);
  let restoreFocus = false;
  return ({ busy, unavailable, pending }: Status) => {
    const { article } = source;
    const folders = source.folders();
    const retry =
      pending &&
      isMoveTarget(pending.target) &&
      pending.item === article.summary.id
        ? pending
        : undefined;
    group.hidden = unavailable || !folders.length || (!!pending && !retry);
    button.onclick = null;
    select.onchange = null;
    if (group.hidden || busy) {
      restoreFocus = busy && document.activeElement === button;
      button.disabled = true;
      select.disabled = true;
      return;
    }
    refresh(folders, article.summary.folder ?? root, retry?.target);
    button.textContent = retry ? "Retry folder move" : move;
    select.disabled = !!retry;
    const bind = () => {
      if (!retry && select.onchange !== bind) return;
      arm({ select, button }, { article, folders, retry }, send);
    };
    if (!retry) select.onchange = bind;
    bind();
    if (
      restoreFocus &&
      document.activeElement === document.body &&
      button.isConnected
    )
      (button.disabled ? select : button).focus();
    restoreFocus = false;
  };
}
