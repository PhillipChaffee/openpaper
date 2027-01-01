import type { ArchiveAction } from "./archive-delivery";
import {
  isMoveTarget,
  type ArchiveTarget,
  type PendingArchive,
} from "./archive-outbox-store";
import { option } from "./folder-filter";
import { label } from "./reading-controls";
import type { ArticleSummary } from "./resources";

type Folder = Readonly<{ id: string; title: string }>;
type Send = (action: ArchiveAction) => Promise<void>;
const root = "Root";
const noFolder = "No folder";
const ariaLabel = "aria-label";
const limit = 256;

/** Keep the visible label and native button behavior together.
 * @param name - Displayed action.
 * @returns A button that cannot submit a surrounding form.
 */
export function command(name: string) {
  const button = label("button", name);
  button.type = "button";
  return button;
}

/** Replace the previous intent when the user changes a choice or the list changes.
 * @param button - Native action being painted.
 * @param enabled - Whether the current selection permits this command.
 * @param run - Action restricted to this presentation.
 */
function arm(
  button: HTMLButtonElement,
  enabled: boolean,
  run: () => void | Promise<void>,
) {
  button.disabled = !enabled;
  const click = () => {
    if (button.onclick !== click || button.disabled || !button.isConnected)
      return;
    return run();
  };
  button.onclick = click;
}

/** Require an explicit move to a currently displayed, different destination.
 * @param send - Shared selection dispatcher.
 * @returns Destination controls and an updater preserving the draft until selection ends.
 */
function filing(send: Send) {
  const group = document.createElement("div");
  const select = document.createElement("select");
  select.setAttribute(ariaLabel, "Destination folder");
  const move = command("Move to folder");
  group.className = "article-order";
  group.append(select, move);
  let previous: readonly Folder[] | undefined;
  const paint = (
    stories: ArticleSummary[],
    folders: readonly Folder[],
    enabled: boolean,
  ) => {
    group.hidden =
      !folders.length || stories.some((s) => s.lifecycle === "Trashed");
    if (previous !== folders) {
      const placeholder = option("", "Choose folder");
      placeholder.disabled = true;
      select.replaceChildren(
        placeholder,
        option(root, noFolder),
        ...folders.map((f) => option(f.id, f.title)),
      );
      select.value = "";
      previous = folders;
    }
    select.disabled = group.hidden || !enabled;
    const bind = () => {
      if (select.onchange !== bind) return;
      const target = select.value;
      const different = stories.some((s) => (s.folder ?? root) !== target);
      const known = target === root || folders.some((f) => f.id === target);
      arm(move, !select.disabled && different && known, () => {
        if (select.value !== target || !isMoveTarget(target)) return;
        return send(choice(stories, target));
      });
    };
    select.onchange = bind;
    bind();
  };
  return {
    group,
    controls: [select, move],
    paint,
    reset: () => {
      select.value = "";
    },
  };
}

/** Preserve visible order while using the existing single-item representation for one story.
 * @param stories - Checked selection in current display order.
 * @param target - Explicitly chosen destination.
 * @returns Intent for the shared article coordinator.
 */
function choice(
  stories: ArticleSummary[],
  target: ArchiveTarget,
): ArchiveAction {
  const items = stories.map((s) => s.id);
  const [item] = items;
  const displayed = stories.map(({ id, generation, lifecycle, folder }) => ({
    id,
    generation,
    lifecycle,
    folder,
  }));
  return items.length === 1 && item
    ? { item, target, displayed }
    : { items, target, displayed };
}

/** Build a distinct step for destructive moves and retire its action on every change.
 * @param send - Shared selection dispatcher.
 * @param returnFocus - Focus the Trash action after dismissing its prompt.
 * @returns Trash action and confirmation controls.
 */
function trashActions(
  send: Send,
  returnFocus: (trash: HTMLButtonElement) => void,
) {
  const trash = command("Move to Trash");
  const confirm = command("Confirm move to Trash");
  const keep = command("Keep articles");
  const question = label("span", "");
  question.id = "folio-trash-question";
  for (const button of [keep, confirm])
    button.setAttribute("aria-describedby", question.id);
  const prompt = document.createElement("div");
  prompt.className = "folio-confirm";
  prompt.append(question, keep, confirm);
  const dismiss = () => {
    prompt.hidden = true;
    confirm.onclick = null;
    keep.onclick = null;
  };
  const paint = (stories: ArticleSummary[], enabled: boolean) => {
    confirm.disabled = !enabled;
    trash.hidden = stories.some((s) => s.lifecycle === "Trashed");
    arm(trash, enabled && !trash.hidden, () => {
      const count = stories.length;
      question.textContent = `Move ${String(count)} ${count === 1 ? "article" : "articles"} to Trash?`;
      prompt.hidden = false;
      arm(keep, true, () => {
        dismiss();
        returnFocus(trash);
      });
      arm(confirm, true, () => send(choice(stories, "Trashed")));
      keep.focus();
    });
  };
  return { trash, confirm, prompt, paint, dismiss };
}

/** Hold focus on the visible count while verification disables a native control.
 * @param count - Stable selection summary outside the tab order.
 * @returns Focus handling scoped to the current selection.
 */
function verificationFocus(count: HTMLElement) {
  count.tabIndex = -1;
  type ActionControl = HTMLButtonElement | HTMLSelectElement;
  let previous: ActionControl | undefined;
  const clear = () => {
    previous = undefined;
  };
  const hold = (target: ActionControl) => {
    if (!document.hasFocus()) return;
    previous = target;
    count.focus({ preventScroll: true });
  };
  count.onblur = clear;
  return {
    clear,
    pause: (controls: ActionControl[]) => {
      const focused = controls.find((node) => node === document.activeElement);
      if (focused) hold(focused);
    },
    returnTo: (target: ActionControl) => {
      if (target.disabled) hold(target);
      else target.focus({ preventScroll: true });
    },
    resume: () => {
      if (
        previous &&
        document.activeElement === count &&
        document.hasFocus() &&
        !previous.disabled &&
        previous.getClientRects().length
      )
        previous.focus({ preventScroll: true });
      clear();
    },
  };
}

/** Present only meaningful commands for selected live or trashed stories.
 * @param send - Explicit request after the selection has been checked again.
 * @returns Stable controls and updater for the current display order.
 */
export function selectionActions(send: Send) {
  const archive = command("Archive");
  const inbox = command("Move to Inbox");
  const folder = filing(send);
  const count = label("span", "");
  count.setAttribute("role", "status");
  const focus = verificationFocus(count);
  const { trash, confirm, prompt, paint, dismiss } = trashActions(
    send,
    focus.returnTo,
  );
  const commands = [archive, inbox, trash, confirm, ...folder.controls];
  let verified = false;
  let repaint: (() => void) | undefined;
  const render = (stories: ArticleSummary[], folders: readonly Folder[]) => {
    const size = stories.length;
    const valid = size > 0 && size <= limit;
    const enabled = valid && verified;
    count.textContent =
      String(size) +
      " selected" +
      (size > limit ? " · Choose up to 256 at a time." : "");
    const restoring = stories.some((s) => s.lifecycle === "Trashed");
    archive.hidden =
      restoring || (valid && stories.every((s) => s.lifecycle === "Archived"));
    inbox.hidden = stories.every((s) => s.lifecycle === "Inbox");
    inbox.textContent = restoring ? "Restore to Inbox" : "Move to Inbox";
    arm(archive, enabled && !archive.hidden, () =>
      send(choice(stories, "Archived")),
    );
    arm(inbox, enabled && !inbox.hidden, () => send(choice(stories, "Inbox")));
    paint(stories, enabled);
    folder.paint(stories, folders, enabled);
  };
  return {
    count,
    elements: [archive, inbox, trash, folder.group, prompt],
    update: (stories: ArticleSummary[], folders: readonly Folder[]) => {
      focus.clear();
      dismiss();
      repaint = () => {
        render(stories, folders);
      };
      repaint();
    },
    ready: (value: boolean) => {
      if (!value) focus.pause(commands);
      verified = value;
      repaint?.();
      if (value) focus.resume();
    },
    reset: () => {
      focus.clear();
      repaint = undefined;
      dismiss();
      folder.reset();
    },
  };
}

const destinations = {
  Inbox: "Inbox",
  Archived: "Archive",
  Trashed: "Trash",
  Root: noFolder,
};

/** Retain access to an uncertain group after all of its stories have left the shelf.
 * @param names - Lookups for this verified library.
 * @param names.title - User-facing title with the normal unnamed article fallback.
 * @param names.folders - Current confirmed folder labels.
 * @param send - Manual retry through the existing operation-aware coordinator.
 * @returns List-level notice and the renderer for a verified pending operation.
 */
export function groupRecovery(
  names: { title: (id: string) => string; folders: () => readonly Folder[] },
  send: Send,
) {
  const notice = document.createElement("div");
  notice.className = "folio-recovery";
  notice.hidden = true;
  const message = label("span", "");
  message.setAttribute("role", "status");
  const review = document.createElement("details");
  const titles = document.createElement("ul");
  review.append(label("summary", "Review articles"), titles);
  let retry = command("Retry");
  let previous: PendingArchive | undefined;
  const paint = (pending?: PendingArchive) => {
    retry.onclick = null;
    notice.hidden = !pending?.items;
    const changed =
      previous?.operation !== pending?.operation ||
      previous?.target !== pending?.target ||
      JSON.stringify(previous?.items) !== JSON.stringify(pending?.items);
    previous = pending;
    if (!pending?.items) return;
    if (changed) {
      retry = command("Retry");
      review.open = false;
      notice.replaceChildren(message, review, retry);
    }
    const { items, target, operation } = pending;
    const destination =
      isMoveTarget(target) && target !== root
        ? (names.folders().find((f) => f.id === target)?.title ??
          "the selected folder")
        : destinations[target];
    message.textContent = `Waiting for confirmation · ${String(items.length)} articles → ${destination}`;
    titles.replaceChildren(
      ...items.map((id) => label("li", names.title(id), "auto")),
    );
    arm(retry, true, () => send({ items, target, retry: operation }));
  };
  const renew = () => {
    if (!previous?.items) return;
    const pending = previous;
    previous = undefined;
    paint(pending);
  };
  return { notice, paint, renew };
}
